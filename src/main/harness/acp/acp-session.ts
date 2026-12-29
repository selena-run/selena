// ─────────────────────────────────────────────────────────────────────────────
// ACP 的一段会话(多引擎 P2-1d,§4.2 那张 AgentSession 对照表)
// ─────────────────────────────────────────────────────────────────────────────
//
// 挂在 AcpEngine 上(进程共享,一段会话只认领自己的 sessionId)。翻译交给 acp-translate,审批交给
// ApprovalBroker —— 这个文件只管时序:
//
//   send(第一次)  → session/new(带 resume 时先 attach 再 session/load:历史在回包之前就重放过来)
//                 → 同步模式 / 模型 → session/prompt
//   send(回合中)  → 排队。ACP 没有「往正在跑的一轮里插话」,这一轮结束后合成一句发出去
//   interrupt     → session/cancel(通知),同时让还挂着的审批立即按「取消」回
//   setModel / setMode → 只改本地,下一次 prompt 前对齐(session/set_config_option / set_mode)
//   审批          → request_permission 的 toolCall 并上缓存的 tool_call → canonCallsOf → Broker
//
// R2:引擎一律跑 profile 里最严的那档(`modes.strict`),Selena 的模式在 Broker 里自己模拟;plan
// 另外打开 agent 原生的方案模式(profile 的 `planConfig` 或 `modes.plan`)。
//
// 方案模式的进出以 agent 报来的状态为准(同 Claude 的 `modeFromSdk`):agent 自己从方案模式出来
// (codex-acp 批了 plan-review 就切回 default 接着干)→ 本地跟到 edit 并告诉界面(`onModeChanged`)。
//
// busy 的两条边沿:send 时 true;prompt 返回、出错、进程没了时 false(turnEnd)。
//
// MCP(P3):`deps.mcp` 给了、且 agent 报 `mcpCapabilities.http`,开会话前向 McpHttpBridge 登记,
// session/new|load 的 `mcpServers` 带 http 端点和 token。闸在 bridge;agent 自己来要 MCP 审批
// (`_meta.is_mcp_tool_approval`)且是 bridge 托管的 server → 直接放行,别的 server 走 Broker。
//
// R7:不许 import electron。碰设置 / 审计 / 子进程 / 渲染层广播的东西都由 acp-driver 的调用方注入。

import type { AgentEffort, AgentEvent, AgentMode, ForkResult, ImageInput, ModelChoice, RawLogEntry, RewindPreview, RewindResult } from '../../../shared/agent'
import type { ApprovalBroker } from '../../approval-broker'
import type { AgentSession, SessionConfig, SessionHandlers } from '../driver'
import { brokerAuthorize, type SessionMcp, type SessionMcpOpener } from '../session-mcp'
import { EngineCrashedError, EngineRpcError, type EngineExitInfo } from '../engine-connection'
import type { AcpEngine, AcpSessionSink } from './acp-engine'
import type {
  AcpConfigOption,
  AcpContentBlock,
  AcpHttpMcpServer,
  AcpLoadSessionResponse,
  AcpNewSessionResponse,
  AcpPermissionOption,
  AcpPromptResponse,
  AcpRequestPermissionParams,
  AcpRequestPermissionResponse,
  AcpSessionModelState
} from './acp-protocol'
import { canonCallsOf, createAcpTranslator } from './acp-translate'

export interface AcpSessionDeps {
  engine: AcpEngine
  broker: ApprovalBroker
  /** agent 自己进出了方案模式(批了 plan-review、或用 /plan 进去)—— 告诉界面,同 agent.ts 的 noteModeChanged。 */
  onModeChanged?: (mode: AgentMode) => void
  now?: () => number
  /** Selena 的 MCP 工具(P3)。缺席 = 不挂。 */
  mcp?: SessionMcpOpener
}

/** SessionMcp → session/new|load 的 `mcpServers`。 */
export function acpMcpServers(mcp: SessionMcp | null): AcpHttpMcpServer[] {
  return (mcp?.servers ?? []).map((s) => ({ type: 'http', name: s.key, url: s.url, headers: Object.entries(s.headers).map(([name, value]) => ({ name, value })) }))
}

const RAW_LOG_MAX = 300
const RAW_JSON_CAP = 8_000
/** rawLog 不记逐字的文字块(一轮几百条,会把有用的挤掉)。 */
const RAW_SKIP = new Set(['agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk'])

/** ACP 规范的「需要登录」错误码(`RequestError.authRequired`)。 */
const ACP_AUTH_REQUIRED = -32000

export function createAcpSession(config: SessionConfig, handlers: SessionHandlers, deps: AcpSessionDeps): AgentSession {
  const { runId, cwd } = config
  const { engine, broker } = deps
  const profile = engine.profile
  const label = profile.label
  const now = deps.now ?? Date.now
  const emit = (e: AgentEvent): void => handlers.onEvent(e)

  let model = config.model
  let effort = config.effort
  let ultra = config.ultracode === true
  let mode: AgentMode | undefined = config.mode

  let sessionId: string | null = null
  let opening: Promise<string | null> | null = null
  let detach: (() => void) | null = null
  /** session/load 期间:历史回放只进 rawLog,不翻译(历史由 store 读,不在活会话里重画一遍)。 */
  let loading = false
  let busy = false
  let alive = true
  let ended = false
  /** 这一轮的 prompt 已经发出去了(cancel 才有意义)。 */
  let promptInFlight = false
  /** 会话还没开好时就按了停:开好后不发 prompt。 */
  let cancelBeforePrompt = false
  /** 回合中追加的话:这一轮结束后合成一句。 */
  const queued: Array<{ text: string; images: ImageInput[] }> = []
  /** 一轮一个:interrupt / end 时 abort,让挂着的审批立即回「取消」。 */
  let turnAbort = new AbortController()

  // agent 那边此刻的状态(session/new|load 的回包 + current_mode_update / config_option_update 跟踪)。
  let agentModeId: string | undefined
  let availableModeIds: string[] = []
  let configOptions: AcpConfigOption[] = []
  let models: AcpSessionModelState | null = null
  /** agent 是否在方案模式(undefined = 还不知道)。只认「已知值 → 另一个值」的跳变,见 noteAgentPlan。 */
  let agentPlan: boolean | undefined
  const warnedOnce = new Set<string>()
  /** 向 bridge 登记的这一份(开会话前登记一次,end / 进程没了时作废)。 */
  let mcp: SessionMcp | null = null
  /** bridge 托管的 server 名:agent 来要审批时直接放行(闸在 bridge 上)。 */
  const bridged = new Set<string>()

  const translator = createAcpTranslator({
    runId,
    ...(profile.toolKindMap ? { toolKindMap: profile.toolKindMap } : {}),
    onUnknown: (what) => recordRaw({ unknownUpdate: what })
  })

  const rawLog: RawLogEntry[] = []
  function recordRaw(v: unknown): void {
    let json: string
    try {
      json = JSON.stringify(v)
    } catch {
      return
    }
    if (json.length > RAW_JSON_CAP) json = `${json.slice(0, RAW_JSON_CAP)}…(截断,共 ${json.length} 字符)`
    rawLog.push({ ts: now(), json })
    if (rawLog.length > RAW_LOG_MAX) rawLog.splice(0, rawLog.length - RAW_LOG_MAX)
  }

  const releaseTicket = engine.acquire()

  function warnOnce(key: string, text: string): void {
    if (warnedOnce.has(key)) return
    warnedOnce.add(key)
    emit({ kind: 'notice', runId, level: 'warn', text })
  }

  function setIdle(): void {
    promptInFlight = false
    cancelBeforePrompt = false
    if (busy) {
      busy = false
      emit({ kind: 'busy', runId, busy: false, turnEnd: true })
    }
  }

  function noteModeChanged(next: AgentMode): void {
    if (next === mode) return
    mode = next
    deps.onModeChanged?.(next)
  }

  // ── agent 状态跟踪 ──────────────────────────────────────────────────────────

  function planOnOf(opts: AcpConfigOption[], modeId: string | undefined): boolean | undefined {
    if (profile.planConfig) {
      const v = opts.find((o) => o.id === profile.planConfig!.configId)?.currentValue
      return v === undefined ? undefined : v === profile.planConfig.on
    }
    if (profile.modes.plan) return modeId === undefined ? undefined : modeId === profile.modes.plan
    return undefined
  }

  /**
   * agent 报来新的方案模式状态。只有从**已知**值跳到另一个值才算「agent 自己切了」—— 开会话后
   * 我们自己 set_mode 时 codex-acp 也会推一条 config_option_update,那时本地是 plan 而 agent 还
   * 没进方案模式,不能把它读成「agent 退出了方案模式」。
   */
  function noteAgentPlan(next: boolean | undefined): void {
    const prev = agentPlan
    agentPlan = next
    if (prev === undefined || next === undefined || prev === next) return
    if (prev && !next && mode === 'plan') noteModeChanged('edit')
    else if (!prev && next && mode !== 'plan') noteModeChanged('plan')
  }

  function absorbState(r: Partial<AcpNewSessionResponse>): void {
    if (r.modes) {
      agentModeId = r.modes.currentModeId
      availableModeIds = (r.modes.availableModes ?? []).map((m) => m.id)
    }
    if (Array.isArray(r.configOptions)) configOptions = r.configOptions
    if (r.models) models = r.models
    // 开会话 / 接会话时的初值:直接记,不当成跳变。
    agentPlan = planOnOf(configOptions, agentModeId)
  }

  function trackUpdate(u: Record<string, unknown>): void {
    if (u['sessionUpdate'] === 'current_mode_update' && typeof u['currentModeId'] === 'string') {
      agentModeId = u['currentModeId']
      if (profile.modes.plan) noteAgentPlan(planOnOf(configOptions, agentModeId))
    } else if (u['sessionUpdate'] === 'config_option_update' && Array.isArray(u['configOptions'])) {
      configOptions = u['configOptions'] as AcpConfigOption[]
      if (profile.planConfig) noteAgentPlan(planOnOf(configOptions, agentModeId))
    }
  }

  // ── 引擎 → 会话 ─────────────────────────────────────────────────────────────

  const sink: AcpSessionSink = {
    onUpdate(u) {
      if (ended) return
      const kind = String(u['sessionUpdate'] ?? '')
      if (!RAW_SKIP.has(kind)) recordRaw({ update: u })
      trackUpdate(u)
      if (loading) return
      for (const e of translator.update(u as { sessionUpdate: string })) emit(e)
    },
    async onServerRequest(method, params, signal) {
      recordRaw({ serverRequest: method, params })
      if (ended) throw new EngineRpcError(method, -32000, '会话已关闭')
      if (method === 'session/request_permission') return approve(params as unknown as AcpRequestPermissionParams, signal)
      // profile 声明了、但这一期还没实现的扩展请求:回错误 = 不批(fail-closed)。
      emit({ kind: 'notice', runId, level: 'warn', text: `${label} 请求了 Selena 还不支持的操作(${method}),已拒绝。` })
      throw new EngineRpcError(method, -32601, 'Selena 不支持这个请求')
    },
    onEngineExit(info: EngineExitInfo) {
      if (ended) return
      alive = false
      detach?.()
      detach = null
      closeMcp()
      turnAbort.abort()
      if (busy) for (const e of translator.finish(null)) emit(e)
      if (!info.expected) {
        emit({
          kind: 'notice',
          runId,
          level: 'error',
          text: `${label} 进程意外退出了。再发一句会重新启动它并接着这段会话。`,
          ...(info.stderrTail || info.error ? { detail: info.error?.message ?? info.stderrTail } : {})
        })
      }
      setIdle()
    },
    onUnhandledRequest(method) {
      emit({ kind: 'notice', runId, level: 'warn', text: `${label} 发来了 Selena 不认识的请求(${method}),已拒绝。可能是它升级了,Selena 还没跟上。` })
    }
  }

  // ── 开会话 / 同步 ────────────────────────────────────────────────────────────

  async function ensureSession(): Promise<string | null> {
    if (sessionId) return sessionId
    if (opening) return opening
    opening = (async () => {
      await openMcp()
      if (ended) return null
      const mcpServers = acpMcpServers(mcp)
      if (config.resume) {
        // load 的历史在回包之前就作为 session/update 推过来:先认领,回放期间不翻译。
        const id = config.resume
        detach = engine.attach(id, sink)
        loading = true
        try {
          const r = await engine.request<AcpLoadSessionResponse>('session/load', { sessionId: id, cwd, mcpServers })
          absorbState(r ?? {})
        } catch (err) {
          detach?.()
          detach = null
          throw err
        } finally {
          loading = false
        }
        if (ended) return null
        sessionId = id
      } else {
        const r = await engine.request<AcpNewSessionResponse>('session/new', { cwd, mcpServers })
        // 等回包期间会话被关了:不认领(否则 sink 挂在引擎上没人撤)。
        if (ended) return null
        sessionId = r.sessionId
        absorbState(r)
        detach = engine.attach(r.sessionId, sink)
      }
      emit({ kind: 'session', runId, sessionId, procStart: true })
      return sessionId
    })()
    try {
      return await opening
    } finally {
      opening = null
    }
  }

  async function setConfig(configId: string, value: string): Promise<void> {
    const r = await engine.request<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', { sessionId, configId, value })
    if (Array.isArray(r?.configOptions)) configOptions = r.configOptions
    else configOptions = configOptions.map((o) => (o.id === configId ? { ...o, currentValue: value } : o))
  }

  /** prompt 之前把 agent 对齐到本地的模式和模型。只在不一致时发请求。 */
  async function sync(): Promise<void> {
    const plan = mode === 'plan'
    // 1) 档位:plan 走 modes.plan 时就是那一档,否则一律最严的那档。
    const wantMode = plan && profile.modes.plan && !profile.planConfig ? profile.modes.plan : profile.modes.strict
    if (agentModeId !== wantMode) {
      if (availableModeIds.length && !availableModeIds.includes(wantMode)) {
        warnOnce(`mode:${wantMode}`, `${label} 没有「${wantMode}」这一档,Selena 没法让它每步都来问,审批可能不完整。`)
      } else {
        await engine.request('session/set_mode', { sessionId, modeId: wantMode })
        agentModeId = wantMode
      }
    }
    // 2) 方案模式开关(config option 那种)。
    if (profile.planConfig && agentPlan !== plan) {
      const pc = profile.planConfig
      if (configOptions.some((o) => o.id === pc.configId)) {
        await setConfig(pc.configId, plan ? pc.on : pc.off)
        agentPlan = plan
      } else if (plan) {
        warnOnce('plan', `${label} 这个版本没有方案模式,只能靠 Selena 拦下改文件的操作。`)
      }
    }
    // 3) 模型:优先 category=model 的 config option,其次(不稳定的)session/set_model。
    if (model) {
      const opt = configOptions.find((o) => o.category === 'model')
      if (opt) {
        if (opt.currentValue !== model) await setConfig(opt.id, model)
      } else if (models && models.currentModelId !== model) {
        await engine.request('session/set_model', { sessionId, modelId: model })
        models = { ...models, currentModelId: model }
      }
    }
  }

  function promptBlocks(text: string, images: ImageInput[]): AcpContentBlock[] {
    const blocks: AcpContentBlock[] = text ? [{ type: 'text', text }] : []
    const canImage = engine.info()?.agentCapabilities?.promptCapabilities?.image === true
    for (const im of images) {
      if (canImage && typeof im.dataBase64 === 'string' && im.dataBase64) blocks.push({ type: 'image', data: im.dataBase64, mimeType: im.mediaType })
    }
    if (images.length && !canImage) warnOnce('image', `${label} 不收图片,这次只发了文字。`)
    return blocks
  }

  async function runTurn(text: string, images: ImageInput[]): Promise<void> {
    let sid: string | null
    try {
      sid = await ensureSession()
    } catch (err) {
      failTurn(err, config.resume && !sessionId ? `接不上上一段 ${label} 会话:` : `${label} 没能开始这一轮:`)
      return
    }
    if (ended || !sid) return
    if (cancelBeforePrompt) {
      emit({ kind: 'notice', runId, level: 'info', text: '已停止。' })
      setIdle()
      return drainQueue()
    }
    try {
      await sync()
    } catch (err) {
      failTurn(err, `${label} 没能切换模式 / 模型:`)
      return
    }
    if (ended) return
    if (cancelBeforePrompt) {
      emit({ kind: 'notice', runId, level: 'info', text: '已停止。' })
      setIdle()
      return drainQueue()
    }
    promptInFlight = true
    let r: AcpPromptResponse
    try {
      r = await engine.request<AcpPromptResponse>('session/prompt', { sessionId: sid, prompt: promptBlocks(text, images) })
    } catch (err) {
      // 进程崩了:EngineConnection 先同步 reject 在等的请求、再同步通知退出,所以走到这儿时
      // onEngineExit 已经收口过工具、报过崩溃了 —— 不再叠一条。
      if (ended || !alive) return
      for (const e of translator.finish(null)) emit(e)
      failTurn(err, '')
      return
    }
    if (ended) return
    recordRaw({ promptResult: r })
    for (const e of translator.finish(r?.stopReason ?? 'end_turn', r?.usage)) emit(e)
    setIdle()
    drainQueue()
  }

  function failTurn(err: unknown, prefix: string): void {
    // !alive:onEngineExit 已经报过崩溃、收过 busy(开会话 / 切模式途中崩了也走这儿)。
    if (ended || !alive) return
    const detail = err instanceof Error ? err.message : String(err)
    emit({ kind: 'notice', runId, level: 'error', text: `${prefix}${friendlyError(err, label)}`, detail })
    if (err instanceof EngineRpcError && err.code === ACP_AUTH_REQUIRED && /auth/i.test(err.message)) emit({ kind: 'auth-required', runId, runtime: profile.runtime })
    setIdle()
    // 这一轮没跑成,排着的话不自动发(多半也会失败);留给用户重发。
    if (queued.length) {
      queued.length = 0
      emit({ kind: 'notice', runId, level: 'warn', text: '这一轮没跑成,排在后面的话没有发出去,请再发一次。' })
    }
  }

  /** 这一轮结束了:排着的话合成一句,开下一轮。 */
  function drainQueue(): void {
    if (ended || !alive || queued.length === 0) return
    const batch = queued.splice(0)
    const text = batch.map((q) => q.text).filter(Boolean).join('\n\n')
    const images = batch.flatMap((q) => q.images)
    startTurn(text, images)
  }

  function startTurn(text: string, images: ImageInput[]): void {
    busy = true
    turnAbort = new AbortController()
    emit({ kind: 'busy', runId, busy: true })
    void runTurn(text, images)
  }

  // ── MCP(P3)─────────────────────────────────────────────────────────────────

  async function openMcp(): Promise<void> {
    if (!deps.mcp || mcp) return
    // 能力在握手回包里:先把进程拉起来握完手再看(起不来就让后面的 session/new 报那个错)。
    try {
      await engine.conn.ensure()
    } catch {
      return
    }
    if (ended) return
    if (engine.info()?.agentCapabilities?.mcpCapabilities?.http !== true) {
      warnOnce('mcp-http', `${label} 不接受 http 方式的 MCP 服务器,Selena 的工具这段会话里用不了。`)
      return
    }
    try {
      const authorize = brokerAuthorize((tool, input, signal) => broker.decide({ tool, input, mode: mode ?? 'edit', signal }))
      const got = await deps.mcp(authorize)
      if (!got) return
      if (ended) return got.close()
      mcp = got
      for (const s of got.servers) bridged.add(s.key)
    } catch (err) {
      warnOnce('mcp-open', `Selena 的工具这次没挂上(${err instanceof Error ? err.message : String(err)}),这段会话里用不了。`)
    }
  }

  function closeMcp(): void {
    mcp?.close()
    mcp = null
  }

  /** agent 来要的是 bridge 托管的 MCP 工具的审批:闸在 bridge 的 tools/call 上,这里再问就是两张卡。 */
  function bridgedMcpApproval(p: AcpRequestPermissionParams, merged: { rawInput?: unknown }, calls: Array<{ tool: string }>): boolean {
    if (p._meta?.['is_mcp_tool_approval'] !== true || calls.length !== 1) return false
    const raw = merged.rawInput && typeof merged.rawInput === 'object' ? (merged.rawInput as Record<string, unknown>) : {}
    const server = raw['server']
    return typeof server === 'string' && bridged.has(server) && calls[0].tool.startsWith(`mcp__${server}__`)
  }

  // ── 审批 ────────────────────────────────────────────────────────────────────

  async function approve(p: AcpRequestPermissionParams, signal: AbortSignal): Promise<AcpRequestPermissionResponse> {
    const options = Array.isArray(p.options) ? p.options : []
    const tc = p.toolCall && typeof p.toolCall === 'object' ? p.toolCall : { toolCallId: '' }
    translator.seed(tc)
    const merged = (tc.toolCallId && translator.toolCall(tc.toolCallId)) || tc
    const calls = canonCallsOf(merged, profile.toolKindMap)
    const sig = AbortSignal.any([signal, turnAbort.signal])
    const reject = (message: string): AcpRequestPermissionResponse => {
      if (tc.toolCallId) translator.noteDenied(tc.toolCallId, message)
      return rejectOutcome(options)
    }
    if (!calls || calls.length === 0) {
      emit({ kind: 'notice', runId, level: 'warn', text: `${label} 要做一个操作(${merged.title || merged.kind || '未知'}),但没给出足够的内容让 Selena 判断,已拒绝。` })
      return reject('Selena 看不出这个操作具体要做什么,没有放行。')
    }
    if (bridgedMcpApproval(p, merged, calls)) return allowOutcome(options)
    // 命令不在会话目录里跑:edit 模拟的路径判断是相对会话目录的,这时不让它放(按 manual 判),同 codex-session。
    const raw = merged.rawInput && typeof merged.rawInput === 'object' ? (merged.rawInput as Record<string, unknown>) : {}
    const elsewhere = typeof raw['cwd'] === 'string' && raw['cwd'] !== '' && raw['cwd'] !== cwd
    let planApprovedByCard = false
    for (const call of calls) {
      const r = await broker.decide({ tool: call.tool, input: call.input, mode: elsewhere ? 'manual' : (mode ?? 'edit'), signal: sig, foreignCwd: elsewhere })
      if (r.behavior === 'deny') return sig.aborted ? { outcome: { outcome: 'cancelled' } } : reject(r.message)
      if (call.tool === 'ExitPlanMode' && r.via === 'card' && r.card?.behavior === 'allow') planApprovedByCard = true
    }
    if (sig.aborted) return { outcome: { outcome: 'cancelled' } }
    // 同 agent.ts:人点了「允许」的方案卡 = 离开方案模式。agent 随后推的 config_option_update 是权威来源,
    // 这里只是早一点;两条都收口到 noteModeChanged,幂等。
    if (planApprovedByCard) noteModeChanged('edit')
    return allowOutcome(options)
  }

  // ── AgentSession ────────────────────────────────────────────────────────────

  return {
    send(prompt, images) {
      const text = prompt.trim()
      const imgs = (Array.isArray(images) ? images : []).filter((im) => typeof im.dataBase64 === 'string' && im.dataBase64.length > 0)
      if (!text && imgs.length === 0) {
        emit({ kind: 'notice', runId, level: 'warn', text: '请先输入你想做的事情。' })
        return
      }
      if (!alive || ended) {
        emit({ kind: 'notice', runId, level: 'error', text: `${label} 进程已经退出了,这一句没有发出去。再发一次会重新启动它。` })
        return
      }
      if (busy) {
        queued.push({ text, images: imgs })
        warnOnce('queue', `${label} 不支持往正在进行的这一轮里插话,这句会在这一轮结束后发出。`)
        return
      }
      startTurn(text, imgs)
    },
    async interrupt() {
      if (!busy) return
      turnAbort.abort()
      if (promptInFlight && sessionId) {
        await engine.notify('session/cancel', { sessionId }).catch(() => undefined)
      } else {
        cancelBeforePrompt = true
      }
    },
    async setModel(m) {
      model = m || undefined
    },
    async setEffort(e, u) {
      // ACP 没有统一的推理强度参数(各家是自己的 config option),第一期只记下;caps.setEffort = false。
      effort = e
      ultra = u
    },
    async setMode(m) {
      mode = m
    },
    isAlive: () => alive && !ended,
    resumeId: () => sessionId ?? config.resume,
    sessionId: () => sessionId,
    currentEffort: () => effort as AgentEffort | undefined,
    currentUltra: () => ultra,
    currentMode: () => mode,
    getUsage: async () => null,
    async supportedModels(): Promise<ModelChoice[] | null> {
      const opt = configOptions.find((o) => o.category === 'model')
      const list: ModelChoice[] = []
      if (opt) {
        for (const o of flattenOptions(opt.options)) list.push({ id: o.value, name: o.name || o.value, desc: o.description ?? '' })
      } else if (models?.availableModels?.length) {
        for (const m of models.availableModels) list.push({ id: m.modelId, name: m.name || m.modelId, desc: m.description ?? '' })
      } else {
        return null
      }
      return [{ id: '', name: '默认', desc: `${label} 当前配置的默认模型` }, ...list]
    },
    rawLog: () => rawLog.slice(),
    rewind: async (): Promise<RewindResult> => ({ ok: false, filesChanged: 0, error: `${label} 会话不支持回退。` }),
    rewindPreview: async (): Promise<RewindPreview> => ({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: `${label} 会话不支持回退。` }),
    fork: async (): Promise<ForkResult> => ({ ok: false, error: `${label} 会话不支持分叉。` }),
    end() {
      if (ended) return
      ended = true
      turnAbort.abort()
      queued.length = 0
      // 回合在跑就停掉它(cancel 是通知,不等回包);会话本身留在 agent 的盘上,下次 resume 接得上。
      if (promptInFlight && sessionId) void engine.notify('session/cancel', { sessionId }).catch(() => undefined)
      detach?.()
      detach = null
      closeMcp()
      releaseTicket()
      if (busy) {
        busy = false
        emit({ kind: 'busy', runId, busy: false, turnEnd: true })
      }
    }
  }
}

/** 放行:优先 allow_once(每次都问的语义;「总是允许」由 Selena 自己的名单管,不交给 agent 记)。 */
function allowOutcome(options: AcpPermissionOption[]): AcpRequestPermissionResponse {
  const o = options.find((x) => x.kind === 'allow_once') ?? options.find((x) => x.kind === 'allow_always')
  // agent 没给任何 allow 选项:没法表达「批」,按取消回(fail-closed)。
  return o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : { outcome: { outcome: 'cancelled' } }
}

/** 不批:优先 reject_once(codex-acp 只有这一个,选了会结束这一轮 —— 它自己的行为,见 acp-profile)。 */
function rejectOutcome(options: AcpPermissionOption[]): AcpRequestPermissionResponse {
  const o = options.find((x) => x.kind === 'reject_once') ?? options.find((x) => x.kind === 'reject_always')
  return o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : { outcome: { outcome: 'cancelled' } }
}

function flattenOptions(opts: AcpConfigOption['options']): Array<{ value: string; name?: string; description?: string | null }> {
  const out: Array<{ value: string; name?: string; description?: string | null }> = []
  for (const o of opts ?? []) {
    if (o && typeof o === 'object' && 'options' in o && Array.isArray((o as { options: unknown }).options)) out.push(...flattenOptions((o as { options: AcpConfigOption['options'] }).options))
    else if (o && typeof (o as { value?: unknown }).value === 'string') out.push(o as { value: string; name?: string; description?: string | null })
  }
  return out
}

function friendlyError(err: unknown, label: string): string {
  if (err instanceof EngineCrashedError) return `${label} 进程没起来或者退出了:${err.message}`
  if (err instanceof EngineRpcError) {
    // codex-acp 的 -32603 原话在 data.details 里(「no rollout found…」),message 只是 Internal error。
    const d = err.data && typeof err.data === 'object' ? (err.data as Record<string, unknown>)['details'] : undefined
    return typeof d === 'string' && d ? `${err.message}(${d})` : err.message
  }
  return err instanceof Error ? err.message : String(err)
}
