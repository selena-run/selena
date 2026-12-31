// ─────────────────────────────────────────────────────────────────────────────
// Cursor 的一段会话(@cursor/sdk 那条路)
// ─────────────────────────────────────────────────────────────────────────────
//
// 挂在 CursorEngine 上(宿主进程共享,一段会话只认领自己的 agentId)。翻译交给 cursor-translate,审批交给
// ApprovalBroker,这个文件只管时序:
//
//   send(第一次)  → agent/open(新开 create,接着聊 resume)→ 拍工作区快照 → turn/start
//   send(回合中)  → turn/steer;引擎不收就排队,这一轮结束后当下一句发
//   interrupt     → turn/cancel,同时让挂着的审批立即有结论
//   模型 / 强度 / 模式 → 只改本地,跟着下一次 turn/start 带过去
//   MCP 开关      → 关在 bridge 的闸上立即生效;开一台没挂过的,下一句之前重开 agent(上下文还在)
//
// agentId 和 turnId 都是 Selena 起的:回包到之前就知道自己是谁,不会和先到的通知对不上号。
//
// 系统提示(`systemAppend`)要账号开通了才能用。没开通时第一句会报错,那时不带它重开,把说明放在这句话前面重发。
//
// R7:不许 import electron。碰设置 / 审计 / 盘的都由调用方注入。

import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { AgentEffort, AgentEvent, AgentMode, ForkResult, ImageInput, ModelChoice, RawLogEntry, RewindPreview, RewindResult, SlashCommandInfo } from '../../../shared/agent'
import { createStallWatchdog } from '../../agent-stall'
import type { ApprovalBroker } from '../../approval-broker'
import { expandUserCommand, type CodexUserCommand } from '../codex/codex-commands'
import type { CodexCheckpoints } from '../codex/codex-fork'
import { bashSecretRefs } from '../../secret-vault'
import { createCodexHeartbeat } from '../codex/codex-heartbeat'
import type { AgentSession, SessionConfig, SessionHandlers } from '../driver'
import { EngineCrashedError, EngineRpcError } from '../engine-connection'
import { brokerAuthorize, type SessionMcp, type SessionMcpOpener } from '../session-mcp'
import { sdkErrorOf, type CursorEngine, type CursorSink } from './cursor-engine'
import type { CursorLog, CursorLogLine } from './cursor-log'
import { createCursorSecretGate, type CursorSecretGate, type CursorSessionSecrets } from './cursor-secrets'
import { cursorModelChoices, cursorModelRef } from './cursor-models'
import { CURSOR_RPC, type CursorAgentDef, type CursorApprovalAsk, type CursorApprovalReply, type CursorErrorInfo, type CursorMcpServer, type CursorModelItem, type CursorSettingSource, type CursorTurnResult, type CursorUpdate } from './cursor-protocol'
import { approvalCallOf } from './cursor-tools'
import { createCursorTranslator } from './cursor-translate'

/** 这段会话在盘上的那一份(cursor-store.ts)。 */
export interface CursorRecord {
  /** SDK 自己的存储目录,绝对路径。 */
  storeDir: string
  log: CursorLog
  /** 用户说了一句:标题和「最近更新」跟着变。 */
  noteUser(text: string): void
  /** 从某一轮分叉出另一段会话。永不抛。 */
  fork(turnId: string, title?: string, before?: boolean): Promise<ForkResult>
}

export interface CursorSessionDeps {
  engine: CursorEngine
  broker: ApprovalBroker
  record: (agentId: string, cwd: string) => CursorRecord
  /** Selena 的系统提示。缺席 = 不带。 */
  systemAppend?: string
  now?: () => number
  newId?: () => string
  /** Selena 的 MCP 工具。缺席 = 不挂。 */
  mcp?: SessionMcpOpener
  /** 会话开出来了:历史侧栏 / 按 id 寻址才认得它。 */
  onThread?: (id: string, cwd: string) => void
  /** API key 账号的 key;缺席 = Cursor 自己的登录。 */
  apiKey?: string
  /** 密钥注入 / 遮挡 + sudo 密码卡(cursor-secrets.ts)。缺席 = 不接,引用了密钥的命令一律拒。 */
  secrets?: CursorSessionSecrets
  /** 用户在设置里配的子代理、关掉的联网工具。 */
  agents?: Record<string, CursorAgentDef>
  disallowedTools?: string[]
  /** 读哪几处的 Cursor 配置(cursor-launch.ts 按目录判断),以及要告诉用户的那句。 */
  settings?: { sources: CursorSettingSource[]; notice?: string }
  /** 每轮开头的工作区快照(和 Codex 同一张表)。 */
  checkpoints?: CodexCheckpoints
  commands?: readonly CodexUserCommand[]
  compactTiming?: { etaMs: () => number; note: (ms: number) => void }
  stallMs?: number
  heartbeatMs?: number
}

const RAW_LOG_MAX = 300
const RAW_JSON_CAP = 8_000
/** 一轮几百条,会把有用的挤掉。 */
const RAW_SKIP = /-delta$|^partial-/
/** 开会话前等模型目录的上限。拿不到不碍事:没选模型用保底的,强度参数不带。 */
const MODELS_WAIT_MS = 8_000
const RELEASE_WAIT_MS = 5_000

const CRASH_TEXT = 'Grok Build 进程意外退出了。再发一句会重新启动它并接着这段会话。'
const UNASKED_TEXT = '没有先来问过 Selena,确认卡和「永不允许」都没能管到它。这不正常,多半是这一版 Grok Build SDK 的做法变了;要紧的话先停下来,看看它改了什么。'
const DEAD_TEXT = 'Grok Build 进程已经退出了,这一句没有发出去。再发一次会重新启动它。'
export const CURSOR_NO_REWIND = 'Grok Build 会话的回退没有接上快照(这是装配的问题,不是你的对话)。'
const NO_APPEND_RE = /system prompt is not enabled/i

const COMPACT: SlashCommandInfo = { name: 'compact', description: '整理记忆:把前面的对话压缩成摘要,腾出上下文', argumentHint: '' }

/** 正在关的会话:马上重开同一段时要排在后面,不然宿主会说「还在跑」。跟着引擎走,因为新旧两段只共用这个。 */
const releasing = new WeakMap<CursorEngine, Map<string, Promise<unknown>>>()
/** 哪些账号没开通系统提示(按引擎 + key 记,省得每段对话都先撞一次)。 */
const noAppend = new WeakMap<CursorEngine, Set<string>>()

interface Turn {
  id: string
  kind: 'chat' | 'compact'
  text: string
  images: ImageInput[]
  /** 请求已经写出去了(停止才有东西可停)。 */
  sent: boolean
  cancelled: boolean
  /** 引擎回过内容了。 */
  output: boolean
  abort: AbortController
  toldReconnect: boolean
  /** 工作区里的写入:批过几次。改成了一次减一,减不动 = 有一次没来问。 */
  writes: { approved: number; paths: Map<string, string> }
}

export function createCursorSession(config: SessionConfig, handlers: SessionHandlers, deps: CursorSessionDeps): AgentSession {
  const { runId, cwd } = config
  const { engine, broker } = deps
  const now = deps.now ?? Date.now
  const newId = deps.newId ?? randomUUID
  const agentId = config.resume ?? `agent-${newId()}`
  const account = deps.apiKey ?? ''
  const commands = (deps.commands ?? []).filter((c) => c.slug !== COMPACT.name)

  let model = config.model
  let effort = config.effort
  let ultra = config.ultracode === true
  let mode: AgentMode | undefined = config.mode
  let overrides: Record<string, boolean> = { ...(config.mcpOverrides ?? {}) }

  let record: CursorRecord | null = null
  /** 宿主里开着(有值就能发话)。 */
  let opened = false
  /** 开过就算(宿主手里有一份要关),重开的间隙里也是 true。 */
  let held = false
  /** 要换一份 MCP 登记,下一轮之前重开。 */
  let remount = false
  /** SDK 那边已经有这个 agent 了:再开要用 resume。 */
  let exists = config.resume !== undefined
  let opening: Promise<void> | null = null
  let detach: (() => void) | null = null
  let busy = false
  let alive = true
  let ended = false
  let turn: Turn | null = null
  /** 说明没能走系统提示,要放在下一句话前面。 */
  let prefix = false
  const queued: Array<{ text: string; images: ImageInput[] }> = []
  /** 请求还没有回包时插的话,回来了再插。 */
  let early: string[] = []
  let catalog: CursorModelItem[] | undefined
  let mcp: SessionMcp | null = null
  const bridged = new Set<string>()
  const warned = new Set<string>()
  let compactingSince: number | null = null

  const stall = createStallWatchdog((sec) => {
    emit({ kind: 'notice', runId, level: 'warn', text: `等了 ${sec} 秒还没开始回。这段时间里 Grok Build 没报错,多半还在服务端排队。要中断就点停止。` })
  }, deps.stallMs)
  // 直接出站:自己数的秒不是引擎的动静,不能摘看门狗的弦。
  const heartbeat = createCodexHeartbeat({ runId, now, emit: (e) => handlers.onEvent(e), everyMs: deps.heartbeatMs })

  /** 所有出站事件的唯一出口。 */
  function emit(e: AgentEvent): void {
    // 这两种是 Selena 自己发的,不是引擎有回音。
    if (e.kind !== 'rewindPoint' && e.kind !== 'commands') stall.note(e)
    if (e.kind === 'compacting') {
      if (e.active) {
        // 点下去时已经报过一次,引擎真开始时还会再报。
        if (compactingSince !== null) return
        compactingSince = now()
        const etaMs = deps.compactTiming?.etaMs()
        if (etaMs !== undefined) e = { ...e, etaMs }
      } else {
        if (compactingSince === null) return
        if (e.ok !== false) deps.compactTiming?.note(now() - compactingSince)
        compactingSince = null
      }
    }
    handlers.onEvent(e)
    heartbeat.note(e)
  }

  const say = (level: 'info' | 'warn' | 'error', text: string, detail?: string): void => emit({ kind: 'notice', runId, level, text, ...(detail && detail !== text ? { detail } : {}) })

  function sayOnce(key: string, level: 'info' | 'warn', text: string): void {
    if (warned.has(key)) return
    warned.add(key)
    say(level, text)
  }

  const gate: CursorSecretGate | null = deps.secrets ? createCursorSecretGate({ ...deps.secrets, runId, cwd }) : null

  const translator = createCursorTranslator({ runId, now, onUnknown: (what) => recordRaw({ unknownUpdate: what }) })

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

  const log = (line: CursorLogLine): void => record?.log.add(line)

  const releaseTicket = engine.acquire()

  // ── 引擎 → 会话 ─────────────────────────────────────────────────────────────

  const sink: CursorSink = {
    onDelta(id, u) {
      if (ended || turn?.id !== id) return
      if (!RAW_SKIP.test(u.type)) recordRaw({ update: u })
      if (turn.kind === 'chat') log({ t: 'up', turn: id, at: now(), u })
      auditWrite(turn, u.type === 'tool-call-delta' ? u.taskUpdate : u)
      const events = translator.update(u)
      if (events.length) turn.output = true
      for (const e of events) emit(e)
    },
    onStatus(id, status, message) {
      if (ended || turn?.id !== id) return
      recordRaw({ status, message })
      if (/reconnecting/i.test(status) && !turn.toldReconnect) {
        turn.toldReconnect = true
        say('warn', '和 Grok Build 的连接断了,正在重连…')
      }
    },
    onEnded(id, result) {
      recordRaw({ ended: result })
      if (ended || turn?.id !== id) return
      if (retryWithoutAppend(turn, result.error)) return
      settle(turn, result)
    },
    onApproval: approve,
    onShellEnded: (id) => gate?.ended(id),
    onEngineExit(info) {
      if (ended) return
      alive = false
      opened = false
      detach?.()
      detach = null
      closeMcp()
      gate?.dispose()
      const t = turn
      if (t) {
        t.abort.abort()
        closeTurn(t, null)
      }
      queued.length = 0
      if (info.startError) say('error', `Grok Build 没能启动:${info.startError}`, info.stderrTail || undefined)
      else if (!info.expected) say('error', CRASH_TEXT, info.error?.message ?? (info.stderrTail || undefined))
      setIdle()
      heartbeat.close()
      void record?.log.flush()
      // 重建会话时直接扔掉这个对象,不会再来 end():不还票的话,新进程永远不会被闲置回收。
      releaseTicket()
      handlers.onStateChange?.()
    }
  }

  // ── 开会话 ──────────────────────────────────────────────────────────────────

  async function loadCatalog(): Promise<void> {
    if (catalog) return
    // 选了模型、没选强度时用不上目录,不等它。
    const needed = !model || effort !== undefined || ultra
    const got = engine.models(deps.apiKey).then(
      (m) => void (catalog = m),
      () => undefined // 没登录 / 断网:后面 agent/open、turn/start 会报同一个错,在那儿说
    )
    if (needed) await atMost(got, MODELS_WAIT_MS)
  }

  function open(resume: boolean, mcpServers: Record<string, CursorMcpServer>, append: string | undefined): Promise<unknown> {
    return engine.request('agent/open', {
      agentId,
      resume,
      cwd,
      storeDir: (record as CursorRecord).storeDir,
      ...(deps.apiKey ? { apiKey: deps.apiKey } : {}),
      model: cursorModelRef(catalog, model, effort, ultra),
      ...(append ? { systemAppend: append } : {}),
      ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
      ...(deps.agents ? { agents: deps.agents } : {}),
      ...(deps.disallowedTools?.length ? { disallowedTools: deps.disallowedTools } : {}),
      settingSources: deps.settings?.sources ?? []
    })
  }

  async function doOpen(): Promise<void> {
    await atMost(releasing.get(engine)?.get(agentId), RELEASE_WAIT_MS)
    if (ended) return
    record ??= deps.record(agentId, cwd)
    detach ??= engine.attach(agentId, sink)
    await Promise.all([loadCatalog(), openMcp()])
    if (ended) return
    const servers = Object.fromEntries((mcp?.servers ?? []).map((s): [string, CursorMcpServer] => [s.key, { type: 'http', url: s.url, headers: { ...s.headers } }]))
    const append = noAppend.get(engine)?.has(account) ? undefined : deps.systemAppend?.trim() || undefined
    const fresh = !exists
    try {
      await open(exists, servers, append)
    } catch (err) {
      const e = sdkErrorOf(err)
      if (exists && (e?.code === 'agent_not_found' || e?.name === 'AgentNotFoundError')) {
        await open(false, servers, append)
        prefix = !append && !!deps.systemAppend
        say('warn', '上一段的上下文找不到了,Grok Build 从头开始(前面的记录还在)。')
      } else if (!exists && /already exists/i.test(e?.message ?? '')) {
        await open(true, servers, append)
      } else throw err
    }
    exists = true
    opened = true
    held = true
    if (fresh && !append && deps.systemAppend) prefix = true
    // 开的时候被关掉了:宿主里那份没人管,关掉。
    if (ended) return closeAgent()
    if (!warned.has('session')) {
      warned.add('session')
      deps.onThread?.(agentId, cwd)
      emit({ kind: 'session', runId, sessionId: agentId, procStart: true })
      emit({ kind: 'commands', runId, commands: [COMPACT, ...commands.map((c): SlashCommandInfo => ({ name: c.slug, description: c.description, argumentHint: '' }))] })
      if (deps.settings?.notice) say('info', deps.settings.notice)
    }
  }

  function ensureOpen(): Promise<void> {
    if (opened && remount) {
      closeMcp()
      opened = false
    }
    remount = false
    if (opened) return Promise.resolve()
    opening ??= doOpen().finally(() => (opening = null))
    return opening
  }

  function closeAgent(): void {
    // 进程已经没了就别为了关它再起一个。
    if (!held || !alive) return
    held = false
    opened = false
    const map = releasing.get(engine) ?? new Map<string, Promise<unknown>>()
    releasing.set(engine, map)
    const done: Promise<unknown> = engine.request('agent/close', { agentId }).then(
      () => undefined,
      () => undefined
    ).then(() => {
      if (map.get(agentId) === done) map.delete(agentId)
    })
    map.set(agentId, done)
  }

  // ── 一轮 ────────────────────────────────────────────────────────────────────

  function begin(kind: Turn['kind'], text: string, images: ImageInput[]): void {
    const t: Turn = { id: `turn-${newId()}`, kind, text, images, sent: false, cancelled: false, output: false, abort: new AbortController(), toldReconnect: false, writes: { approved: 0, paths: new Map() } }
    turn = t
    busy = true
    emit({ kind: 'busy', runId, busy: true })
    stall.arm()
    void run(t)
  }

  async function run(t: Turn): Promise<void> {
    try {
      await ensureOpen()
    } catch (err) {
      return fail(t, err, config.resume && !warned.has('session') ? '接不上上一段 Grok Build 会话:' : 'Grok Build 没能开始这一轮:')
    }
    if (gone(t)) return
    if (t.kind === 'chat') {
      // 先拍完再开这一轮:模型动第一个文件之前,「发这句话之前」的样子要已经在对象库里。
      const snap = deps.checkpoints ? await deps.checkpoints.snap(cwd) : null
      if (gone(t)) return
      if (snap) deps.checkpoints?.note(t.id, snap, cwd)
      log({ t: 'user', turn: t.id, at: now(), text: t.text, ...(t.images.length ? { images: t.images.length } : {}), model: cursorModelRef(catalog, model, effort, ultra).id })
      record?.noteUser(t.text)
      emit({ kind: 'rewindPoint', runId, uuid: t.id })
    } else {
      emit({ kind: 'compacting', runId, active: true })
    }
    await start(t)
  }

  async function start(t: Turn): Promise<void> {
    try {
      t.sent = true
      if (t.kind === 'compact') {
        await engine.request('agent/compact', { agentId, turnId: t.id })
      } else {
        const text = prefix && deps.systemAppend ? `<system-reminder>\n${deps.systemAppend.trim()}\n</system-reminder>\n\n${expand(t.text)}` : expand(t.text)
        const images = t.images.map((im) => ({ data: im.dataBase64 as string, mimeType: im.mediaType }))
        const { runId: run } = await engine.request('turn/start', {
          agentId,
          turnId: t.id,
          text,
          ...(images.length ? { images } : {}),
          model: cursorModelRef(catalog, model, effort, ultra),
          mode: mode === 'plan' ? 'plan' : 'agent'
        })
        log({ t: 'run', turn: t.id, at: now(), run })
      }
    } catch (err) {
      if (turn !== t || ended || !alive) return
      // 宿主说没有这段会话:下一句重开(上下文在盘上)。
      if (err instanceof EngineRpcError && err.code === CURSOR_RPC.noAgent) opened = false
      if (retryWithoutAppend(t, sdkErrorOf(err) ?? undefined)) return
      return fail(t, err, t.kind === 'compact' ? 'Grok Build 没能整理这段对话的记忆:' : 'Grok Build 没能开始这一轮:')
    }
    const pending = early
    early = []
    for (const s of pending) await steer(s)
  }

  /** 准备的这段时间里会话关了,或者点了停止。 */
  function gone(t: Turn): boolean {
    if (ended || !alive || turn !== t) return true
    if (!t.cancelled) return false
    settle(t, { status: 'cancelled' })
    return true
  }

  function retryWithoutAppend(t: Turn, error: CursorErrorInfo | undefined): boolean {
    if (!error || !NO_APPEND_RE.test(error.message) || t.output || t.cancelled || t.kind !== 'chat') return false
    const known = noAppend.get(engine) ?? new Set<string>()
    if (known.has(account) && prefix) return false // 已经不带了还报,别转圈
    noAppend.set(engine, known.add(account))
    prefix = true
    opened = false
    t.sent = false
    void (async () => {
      try {
        await ensureOpen()
      } catch (err) {
        return fail(t, err, 'Grok Build 没能开始这一轮:')
      }
      if (gone(t)) return
      await start(t)
    })()
    return true
  }

  /** 收掉这一轮画出来的东西,记进历史。 */
  function closeTurn(t: Turn, result: CursorTurnResult | null): void {
    turn = null
    for (const e of translator.finish(result)) emit(e)
    if (t.kind === 'chat') log({ t: 'end', turn: t.id, at: now(), result: result ? { status: result.status, ...(result.usage ? { usage: result.usage } : {}) } : null, ...(result?.error ? { error: result.error.message } : {}), ...(result?.runId ? { run: result.runId } : {}) })
    else if (result?.usage) log({ t: 'compact', at: now(), model: cursorModelRef(catalog, model, effort, ultra).id, usage: result.usage })
    if (compactingSince !== null) emit({ kind: 'compacting', runId, active: false, ok: t.kind === 'compact' && result?.status === 'finished' })
  }

  function settle(t: Turn, result: CursorTurnResult): void {
    t.abort.abort()
    closeTurn(t, result)
    const bad = result.status === 'error'
    // 没跑完的那一轮不进 SDK 的上下文,说明要跟着下一句再带一次。
    if (t.kind === 'chat' && result.status === 'finished') prefix = false
    if (bad) report(result.error ?? { message: 'Grok Build 没有说原因。' }, t.kind === 'compact' ? 'Grok Build 没能整理这段对话的记忆:' : '')
    // 没来得及插进去的,当下一句。
    queued.unshift(...early.splice(0).map((text) => ({ text, images: [] })))
    setIdle()
    if (bad) dropQueue()
    else drain()
  }

  function fail(t: Turn, err: unknown, what: string): void {
    // 进程崩了:onEngineExit 已经报过、收过 busy。
    if (ended || !alive || turn !== t) return
    if (t.cancelled) return settle(t, { status: 'cancelled' })
    const info = sdkErrorOf(err) ?? { message: err instanceof EngineCrashedError ? `进程没起来或者退出了:${err.message}` : err instanceof Error ? err.message : String(err) }
    t.abort.abort()
    closeTurn(t, { status: 'error', error: info })
    report(info, what)
    queued.unshift(...early.splice(0).map((text) => ({ text, images: [] })))
    setIdle()
    dropQueue()
  }

  function report(e: CursorErrorInfo, what: string): void {
    const f = cursorErrorText(e, !!deps.apiKey)
    say('error', `${what}${f.text}`, e.message)
    if (f.login) emit({ kind: 'auth-required', runId, runtime: 'cursor' })
  }

  function setIdle(): void {
    if (!busy) return
    busy = false
    emit({ kind: 'busy', runId, busy: false, turnEnd: true })
  }

  function drain(): void {
    if (ended || !alive || busy || queued.length === 0) return
    const batch = queued.splice(0)
    begin('chat', batch.map((q) => q.text).filter(Boolean).join('\n\n'), batch.flatMap((q) => q.images))
  }

  /** 这一轮没跑成:排着的多半也会失败,留给用户重发。 */
  function dropQueue(): void {
    if (queued.length === 0) return
    queued.length = 0
    say('warn', '这一轮没跑成,排在后面的话没有发出去,请再发一次。')
  }

  /** 点停止时还没送到的话:不自动另起一轮(他刚让它停),也不能悄悄没了。 */
  function dropUnsent(n: number): void {
    if (n > 0) sayOnce(`unsent-${turn?.id ?? ''}`, 'info', '点停止的时候还有话没送到 Grok Build,没有发出去。需要的话再发一次。')
  }

  async function steer(text: string): Promise<void> {
    const t = turn
    const later = (): void => {
      queued.push({ text, images: [] })
      drain()
    }
    if (t?.cancelled) return dropUnsent(1)
    if (!t || !t.sent) return later()
    try {
      const r = await engine.request('turn/steer', { agentId, turnId: t.id, text: expand(text) })
      if (ended || !alive) return
      if (r.outcome === 'followup') return t.cancelled ? dropUnsent(1) : later()
      log({ t: 'steer', turn: t.id, at: now(), text })
    } catch (err) {
      if (ended || !alive) return
      recordRaw({ steerError: err instanceof Error ? err.message : String(err) })
      if (t.cancelled) dropUnsent(1)
      else later()
    }
  }

  function expand(text: string): string {
    const m = /^\/(\S+)([\s\S]*)$/.exec(text)
    const c = m ? commands.find((x) => x.slug === m[1]) : undefined
    return m && c ? expandUserCommand(c, m[2].trim()) : text
  }

  // ── MCP ─────────────────────────────────────────────────────────────────────

  async function openMcp(): Promise<void> {
    if (!deps.mcp || mcp) return
    try {
      const got = await deps.mcp(
        brokerAuthorize((tool, input, signal) => broker.decide({ tool, input, mode: mode ?? 'edit', signal })),
        overrides
      )
      if (!got) return
      if (ended) return got.close()
      mcp = got
      for (const s of got.servers) bridged.add(s.key)
    } catch (err) {
      sayOnce('mcp', 'warn', `Selena 的工具这次没挂上(${err instanceof Error ? err.message : String(err)}),这段会话里用不了。`)
    }
  }

  function closeMcp(): void {
    mcp?.close()
    mcp = null
    bridged.clear()
  }

  // ── 审批 ────────────────────────────────────────────────────────────────────

  async function approve(ask: CursorApprovalAsk, signal: AbortSignal): Promise<CursorApprovalReply> {
    const r = ask.request
    recordRaw({ approval: r })
    const t = turn
    if (ended || !t || t.id !== ask.turnId || t.cancelled) return { kind: 'rejected', reason: '这一轮已经停了。' }
    const id = r.toolCallId
    const call = approvalCallOf(r)
    const reject = (reason: string): CursorApprovalReply => {
      if (id) translator.noteDenied(id, reason)
      log({ t: 'ask', turn: t.id, id: id ?? '', call: call ?? { tool: `cursor:${String(r.kind)}`, input: {} }, denied: reason })
      return { kind: 'rejected', reason }
    }
    if (!call) {
      say('warn', `Grok Build 要做一个操作(${String(r.kind) || '未知'}),但没给出足够的内容让 Selena 判断,已拒绝。`)
      return reject('Selena 看不出这个操作具体要做什么,没有放行。')
    }
    const command = r.kind === 'shell' ? r.command : null
    const cannot = (): string | null => {
      if (command !== null) return gate ? gate.problem(command) : bashSecretRefs(command).length > 0 ? '这段对话里用不了 Selena 的密钥。' : null
      return r.kind === 'read' ? (gate?.readProblem(r.path) ?? null) : null
    }
    const no = cannot()
    if (no) return reject(no)
    // bridge 托管的:闸在 bridge 的 tools/call 上,这里再问就是两张卡。
    if (r.kind === 'mcp' && bridged.has(r.serverName)) return { kind: 'approved' }
    // 改动内容在审批里最全:压着的那张改文件的卡现在可以画了。
    if (id) for (const e of translator.noteApproval(id, call)) emit(e)
    const elsewhere = r.kind === 'shell' && !!r.workingDirectory && !sameDir(r.workingDirectory, cwd)
    const sig = AbortSignal.any([signal, t.abort.signal])
    stall.clear()
    const resume = heartbeat.hold(id ? { itemId: id } : { tool: call.tool })
    try {
      const d = await broker.decide({ tool: call.tool, input: call.input, mode: elsewhere ? 'manual' : (mode ?? 'edit'), signal: sig, foreignCwd: elsewhere })
      if (sig.aborted) return { kind: 'rejected', reason: '这一轮已经停了。' }
      if (d.behavior === 'deny') return reject(d.message?.trim() || '用户没有允许。')
      if (id && r.kind === 'write') log({ t: 'ask', turn: t.id, id, call })
      if (r.kind === 'write' && within(cwd, r.path)) t.writes.approved++
      if (command === null || !gate) return { kind: 'approved' }
      const gone = cannot()
      if (gone) return reject(gone)
      try {
        const shell = gate.grant(id, command, d)
        return { kind: 'approved', ...(shell ? { shell } : {}) }
      } catch (err) {
        if (id) gate.ended(id)
        const why = err instanceof Error ? err.message : String(err)
        say('warn', '密钥或 sudo 密码没能接给这条命令,已拒绝。', why)
        return reject(`Selena 没能把密钥或密码接给这条命令:${why}`)
      }
    } finally {
      resume()
    }
  }

  /** 对账:工作区里改成了一个文件,就该有一次批过的审批(为什么要对:host/ask-gates.ts)。 */
  function auditWrite(t: Turn, u: CursorUpdate | undefined): void {
    const tc = u?.toolCall
    if (!u?.callId || (tc?.type !== 'edit' && tc?.type !== 'write')) return
    const p = tc.args?.['path']
    if (typeof p === 'string' && p) t.writes.paths.set(u.callId, p)
    if (u.type !== 'tool-call-completed' || tc.result?.status !== 'success') return
    const path = t.writes.paths.get(u.callId) ?? ''
    // 临时目录之类的地方 SDK 自己放行,不算。
    if (!within(cwd, path)) return
    if (t.writes.approved > 0) t.writes.approved--
    else if (!warned.has('unasked')) {
      warned.add('unasked')
      say('error', `Grok Build 改了 ${path || '一个文件'},${UNASKED_TEXT}`)
    }
  }

  // ── AgentSession ────────────────────────────────────────────────────────────

  return {
    send(prompt, images) {
      const text = prompt.trim()
      const imgs = (Array.isArray(images) ? images : []).filter((im) => typeof im.dataBase64 === 'string' && im.dataBase64.length > 0)
      if (!text && imgs.length === 0) return say('warn', '请先输入你想做的事情。')
      if (!alive || ended) {
        say('error', DEAD_TEXT)
        // 死讯和这一句在路上擦肩而过时,那边已经替它亮了转圈。
        emit({ kind: 'busy', runId, busy: false, turnEnd: true })
        return
      }
      const compact = imgs.length === 0 ? /^\/compact(?:\s+([\s\S]+))?$/.exec(text) : null
      if (compact) {
        if (busy) return say('warn', '这一轮还在跑,等它结束再整理记忆。')
        if (compact[1]) say('info', 'Grok Build 整理记忆时不收额外说明,按它自己的方式整理。')
        return begin('compact', '', [])
      }
      if (!busy) return begin('chat', text, imgs)
      if (imgs.length) {
        queued.push({ text, images: imgs })
        sayOnce('steer-image', 'info', '图片插不进正在进行的这一轮,这句会在它结束后发出。')
      } else if (turn?.sent && !turn.cancelled) void steer(text)
      else early.push(text)
    },
    async interrupt() {
      stall.clear()
      const t = turn
      if (!t || t.cancelled) return
      t.cancelled = true
      dropUnsent(queued.splice(0).length + early.splice(0).length)
      t.abort.abort()
      if (t.sent) await engine.request('turn/cancel', { agentId, turnId: t.id }).catch(() => undefined)
    },
    async setModel(m) {
      model = m || undefined
    },
    async setEffort(e, u) {
      effort = e
      ultra = u
    },
    async setMode(m) {
      mode = m
    },
    async setMcp(id, enabled, all) {
      overrides = { ...all }
      if (!mcp) return // 还没开:开的时候按 overrides 挂
      if (mcp.setEnabled?.(id, enabled) || !enabled) return
      // 开会话时没挂上的那台:下一句之前重开一次 agent,上下文在 SDK 的存储里,接得上。
      remount = true
    },
    isAlive: () => alive && !ended,
    resumeId: () => (exists ? agentId : undefined),
    sessionId: () => (exists ? agentId : null),
    currentEffort: (): AgentEffort | undefined => effort,
    currentUltra: () => ultra,
    currentMode: () => mode,
    getUsage: async () => null,
    async supportedModels(): Promise<ModelChoice[] | null> {
      try {
        return cursorModelChoices(await engine.models(deps.apiKey))
      } catch {
        return null
      }
    },
    rawLog: () => rawLog.slice(),
    stopTask: async () => ({ ok: false, error: 'Grok Build 不支持单独停一个子代理,点停止会把这一轮整个停下。' }),
    async rewind(id): Promise<RewindResult> {
      if (!deps.checkpoints) return { ok: false, filesChanged: 0, error: CURSOR_NO_REWIND }
      const r = await deps.checkpoints.rewind(id, false)
      return { ok: r.canRewind, filesChanged: r.filesChanged.length, ...(r.undo ? { undo: r.undo } : {}), ...(r.error ? { error: r.error } : {}) }
    },
    async rewindPreview(id): Promise<RewindPreview> {
      if (!deps.checkpoints) return { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: CURSOR_NO_REWIND }
      return deps.checkpoints.rewind(id, true)
    },
    async fork(turnId, title, before): Promise<ForkResult> {
      if (!exists) return { ok: false, error: '这个对话还没有可分叉的进度点 —— 发一句话之后才会有。' }
      record ??= deps.record(agentId, cwd)
      return record.fork(turnId, title, before)
    },
    end() {
      if (ended) return
      const t = turn
      if (t) {
        t.abort.abort()
        closeTurn(t, { status: 'cancelled' })
      }
      ended = true
      queued.length = 0
      early = []
      closeAgent() // 宿主会先停掉在跑的那一轮
      detach?.()
      detach = null
      closeMcp()
      gate?.dispose()
      releaseTicket()
      stall.clear()
      heartbeat.close()
      void record?.log.flush()
      if (busy) {
        busy = false
        emit({ kind: 'busy', runId, busy: false, turnEnd: true })
      }
    }
  }
}

// 发话那一步出错时 SDK 抛的是带类名的错;跑到一半出错,只剩 run 结果里的 code(后端的枚举名,或连接层的小写名)。
const LOGIN_RE = /^(NOT_LOGGED_IN|AGENT_REQUIRES_LOGIN|AUTH_TOKEN_NOT_FOUND|AUTH_TOKEN_EXPIRED|INVALID_AUTH_ID|UNAUTHORIZED|unauthenticated)$/
const BAD_KEY_RE = /^BAD_(USER_)?API_KEY$/
const LIMIT_RE = /RATE_LIMIT|USAGE_LIMIT|^(RESOURCE_EXHAUSTED|resource_exhausted|USAGE_PRICING_REQUIRED|USAGE_PRICING_REQUIRED_CHANGEABLE)$/
const PLAN_RE = /^(PRO_USER_ONLY|FREE_TIER_UPGRADE_REQUIRED|MAX_MODE_REQUIRED|NOT_HIGH_ENOUGH_PERMISSIONS)$/
const NETWORK_RE = /^(TIMEOUT|NETWORK_ERROR|unavailable|deadline_exceeded)$/

/** SDK 的错误 → 给人看的一句。原话由调用方放进 detail。`login` = 重新登录就能好。 */
export function cursorErrorText(e: CursorErrorInfo, hasKey: boolean): { text: string; login: boolean } {
  const code = e.code ?? ''
  if (e.name === 'AuthenticationError' || e.status === 401 || LOGIN_RE.test(code) || BAD_KEY_RE.test(code) || /not logged in|unauthenticated/i.test(e.message)) {
    return hasKey ? { text: 'Grok Build 不认这个账号的 API key,去「设置 → 模型」里核对一下。', login: false } : { text: 'Grok Build 还没登录,或者登录过期了。', login: true }
  }
  if (PLAN_RE.test(code)) return { text: `你的 Grok Build 套餐或权限用不了这个。Grok Build 的原话:${e.message}`, login: false }
  if (e.name === 'RateLimitError' || e.status === 429 || LIMIT_RE.test(code)) return { text: 'Grok Build 说请求太多或者额度用完了,过一会儿再试。', login: false }
  if (e.name === 'NetworkError' || NETWORK_RE.test(code)) return { text: '连不上 Grok Build 的服务,或者它一直没回。检查一下网络再试。', login: false }
  return { text: e.message, login: false }
}

/** `p` 在 `dir` 里面(相对路径算在里面)。 */
function within(dir: string, p: string): boolean {
  const from = relative(dir, resolve(dir, p))
  return from !== '..' && !from.startsWith('../') && !isAbsolute(from)
}

/** 同一个目录。引擎可能给解开软链接之后的写法(mac 的 /tmp → /private/tmp)。 */
function sameDir(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

/** 出错和超时都算等完了。 */
function atMost(p: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!p) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    const done = (): void => {
      clearTimeout(timer)
      resolve()
    }
    p.then(done, done)
  })
}
