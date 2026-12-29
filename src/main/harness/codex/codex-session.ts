// ─────────────────────────────────────────────────────────────────────────────
// Codex 的一段会话 = 一个 thread(多引擎 P1b-3,§4.2 那张 AgentSession 对照表)
// ─────────────────────────────────────────────────────────────────────────────
//
// 挂在 CodexEngine 上(进程是共享的,一段会话只认领自己的 threadId)。翻译交给 codex-translate,
// 审批交给 ApprovalBroker —— 这个文件只管时序:
//
//   send(第一次)  → thread/start(或带 resume 时 thread/resume;换过账号则 thread/fork,见 codex-provider.ts)→ attach → turn/start
//   send(回合中)  → turn/steer(回合还没激活就先排着,turn/started 到了补发)
//   interrupt     → turn/interrupt(回合还没激活就记下,turn/started 到了补发)
//
// 「激活」= 收到 turn/started 通知。实测 0.179.0:turn/start 的回包里已经有 turnId(status
// inProgress),但这时发 turn/interrupt 会被拒「no active turn to interrupt」,整轮照跑 ——
// 所以只认 turnId 不够,挂起的停 / 插话都等 turn/started。
//   setModel / setEffort / setFast / setMode → 只改本地状态,下一次 turn/start 带上(Codex 的覆盖参数是按回合的)
//   审批          → 从 item/started 缓存的条目拼 CanonToolCall → Broker → accept / decline
//
// 引擎一律跑最严的 `approvalPolicy: untrusted`,Selena 的模式在 Broker 第 6 步自己模拟(R2,§4.4);
// plan 另外开 read-only 沙箱 + 原生 collaborationMode plan。
//
// busy 的两条边沿:send 时 true(引擎自己开的回合在 turn/started 时);turn/completed、出错、进程没了时 false(turnEnd)。
//
// MCP(P3)在 codex-mcp.ts,侧问在 codex-side.ts。
//
// 斜杠命令(12-23,codex-commands.ts):`/review` = review/start、`/goal` = thread/goal/*(codex-goal.ts)、`/技能名` = 技能输入。
// 目标会让 Codex **自己**开回合,所以 busy 不再只由 send 点亮:turn/started 到了而没在忙,也亮。
//
// R7:不许 import electron。真正碰设置 / 审计 / 子进程的东西都由 codex-driver 的调用方注入。

import type {
  AgentEvent,
  AgentMode,
  AgentQuestionItem,
  ContextBreakdown,
  ForkResult,
  ImageInput,
  ModelChoice,
  RawLogEntry,
  RewindPreview,
  RewindResult
} from '../../../shared/agent'
import { rewindResultOf } from '../../../shared/agent'
import type { ApprovalBroker } from '../../approval-broker'
import type { CanonToolCall } from '../../permission-core'
import type { AgentSession, SessionConfig, SessionHandlers } from '../driver'
import type { SessionMcpOpener } from '../session-mcp'
import { EngineCrashedError, EngineRpcError, type EngineExitInfo } from '../engine-connection'
import type { CodexEngine, CodexThreadSink } from './codex-engine'
import type {
  CommandExecutionRequestApprovalParams,
  FileChangeRequestApprovalParams,
  ModelListResponse,
  ReviewStartResponse,
  ReviewTarget,
  SandboxMode,
  SandboxPolicy,
  SkillMetadata,
  SkillsListResponse,
  ThreadForkResponse,
  ThreadItem,
  ThreadResumeResponse,
  ThreadStartResponse,
  ThreadTokenUsage,
  McpServerElicitationRequestParams,
  ToolRequestUserInputParams,
  TurnStartResponse,
  UserInput
} from './codex-protocol.gen'
import { createCodexTranslator, fileCallsOf, unwrapShellCommand } from './codex-translate'
import { CODEX_PROVIDER_SWITCH_NOTICE, codexProviderSwitch } from './codex-provider'
import { CODEX_START_SANDBOX, codexUntrustedNotice, codexWritablePolicy } from './codex-trust'
import { codexFork, NO_REWIND_CHECKPOINTS, type CodexCheckpoints } from './codex-fork'
import { codexContextBreakdown } from './codex-extras'
import { createCodexSideAsk } from './codex-side'
import { createCodexSessionMcp, type CodexMcpControl } from './codex-mcp'
import { createCodexSubagents } from './codex-subagents'
import { createCodexBackground, stopCodexTurn } from './codex-background'
import { createCodexHeartbeat } from './codex-heartbeat'
import { codexCommandList, codexSkillsOf, codexTextInput, parseCodexCommand, type CodexCommand, type CodexUserCommand } from './codex-commands'
import { createCodexGoal, GOAL_GAP_MS, GOAL_START_MS } from './codex-goal'
import { codexEffort, codexModelChoices, codexModels, effortNeedsModel, fastTierOf, findModel, settled, supportedEfforts } from './codex-models'
import { createCodexSecretGate, type CodexHookPlan, type CodexSecretGate, type CodexSessionSecrets } from './codex-secrets'
import { codexHookEventsOf, createCodexUserHooks, type CodexSessionUserHooks } from './codex-user-hooks'
import type { CodexPlans } from './codex-store'
import { bashSecretRefs } from '../../secret-vault'
import { createStallWatchdog } from '../../agent-stall'

export interface CodexSessionDeps {
  engine: CodexEngine
  broker: ApprovalBroker
  /** 给 thread/start 的 developerInstructions(Selena 的系统提示,§4.8)。缺席 = 不带。 */
  developerInstructions?: string
  /** 请求 id 生成(卡片 / 提问的 requestId)。 */
  promptId?: (kind: 'perm' | 'ask' | 'askpass') => string
  now?: () => number
  /** Selena 的 MCP 工具(P3)。缺席 = 不挂。 */
  mcp?: SessionMcpOpener
  /** thread 开出来了(start 或 resume):会话记录那边记进索引,历史侧栏 / 按 id 寻址才认得它。 */
  onThread?: (id: string, cwd: string, path: string | null) => void
  /** 账号说了算的模型单子(网关账号,`codexAccountModels`)。回非 null 就用它、不问 `model/list`。 */
  models?: () => ModelChoice[] | null
  /** 每轮开头的工作区快照(回退用,codex-fork.ts)。缺席 = 不拍,↩ 回退那一项照实说接不上。 */
  checkpoints?: CodexCheckpoints
  /** 密钥注入 / 遮挡 + 本机 sudo(codex-secrets.ts)。缺席 = 不挂 hook,引用了密钥的命令一律拒。 */
  secrets?: CodexSessionSecrets
  /** 用户在设置里配的那些(子代理、工具开关、整理窗口)换成的逐线程 config(codex-user-setup.ts)。 */
  threadConfig?: Record<string, unknown>
  /** 不许它用提问卡:一律按「没回答」回。 */
  noAsk?: boolean
  /** 用户自定义的斜杠命令。 */
  commands?: readonly CodexUserCommand[]
  /** 用户自定义的 hook(codex-user-hooks.ts)。一条都没配就别给。 */
  userHooks?: CodexSessionUserHooks
  /** 待办清单的留底,历史里要用。 */
  plans?: Pick<CodexPlans, 'note'>
  /** 这个账号配的服务地址(网关);等太久没回音时那句话里要点名。没配 = 官方地址。 */
  baseUrl?: () => string | undefined
  /** 「整理一次要多久」的估计和学习(main/compact-eta.ts,碰磁盘,所以注入)。缺席 = 进度条用默认值。 */
  compactTiming?: { etaMs: () => number; note: (ms: number) => void }
  /** 等多久没回音才说一声(测试用;缺席 = agent-stall 的默认)。 */
  stallMs?: number
  /** 长工具多久报一次还在跑(测试用;缺席 = HEARTBEAT_MS)。 */
  heartbeatMs?: number
  /** 接回对话前等收尾的上限(测试用;缺席 = RELEASE_WAIT_MS)。 */
  releaseWaitMs?: number
  /** 目标两轮之间等多久(测试用;缺席 = GOAL_GAP_MS)。 */
  goalGapMs?: number
}

export type { CodexMcpControl } from './codex-mcp'
export type CodexSession = AgentSession & { mcpControl: CodexMcpControl }

const RAW_LOG_MAX = 300
const RAW_JSON_CAP = 8_000
/** rawLog 不记这些(一轮几百条,会把有用的挤掉;同 agent.ts 跳过 stream_event)。 */
const RAW_SKIP = /\/delta$|Delta$|\/outputDelta$/

/** 接回一段对话前,等上一次关它的那两个请求、等放线程的上限。超了照样接,别让他一直等。 */
const RELEASE_WAIT_MS = 5_000

/**
 * 正在收尾(停回合、放线程)的线程。关掉马上重开同一段时,resume 要排在它们后面:先接上的话,晚到的 unsubscribe
 * 会把新会话的订阅退掉。跟着引擎走,因为新旧两段会话只共用这个。
 */
const releasing = new WeakMap<CodexEngine, Map<string, Promise<unknown>>>()

function noteReleasing(engine: CodexEngine, threadId: string, done: Promise<unknown>): void {
  const map = releasing.get(engine) ?? new Map<string, Promise<unknown>>()
  releasing.set(engine, map)
  const all: Promise<unknown> = Promise.allSettled([map.get(threadId), done]).then(() => {
    if (map.get(threadId) === all) map.delete(threadId)
  })
  map.set(threadId, all)
}

/** 出错和超时都算等完了。 */
function atMost(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    const done = (): void => {
      clearTimeout(timer)
      resolve()
    }
    p.then(done, done)
  })
}

const DEAD_TEXT = 'Codex 进程已经退出了,这一句没有发出去。再发一次会重新启动它。'
const CRASH_TEXT = 'Codex 进程意外退出了。再发一句会重新启动它并接着这段会话。'

/** 模式 → 线程该在的沙箱档。开新线程不用它(见 codex-trust.ts)。 */
export function sandboxModeFor(mode: AgentMode | undefined): SandboxMode {
  return mode === 'plan' ? 'read-only' : 'workspace-write'
}

const READ_ONLY: SandboxPolicy = { type: 'readOnly', networkAccess: false }

export function createCodexSession(config: SessionConfig, handlers: SessionHandlers, deps: CodexSessionDeps): CodexSession {
  const { runId, cwd } = config
  const { engine, broker } = deps
  const now = deps.now ?? Date.now
  let seq = 0
  const promptId = deps.promptId ?? ((k: string) => `${k}-${runId}-${++seq}`)
  /** 发出去之后一直没动静就说一声(判据和 Claude 共用,agent-stall.ts)。只提醒,不替他停。 */
  const stall = createStallWatchdog((sec) => {
    const url = deps.baseUrl?.()
    const text = url
      ? `等了 ${sec} 秒还没开始回。这个 Codex 账号的服务地址是 ${url} —— 先确认它能访问。要中断就点停止。`
      : `等了 ${sec} 秒还没开始回。这段时间里 Codex 没报重试也没报错,多半是上下文比较大、还在服务端排队。要中断就点停止。`
    emit({ kind: 'notice', runId, level: 'warn', text })
  }, deps.stallMs)
  /** 长工具「还在跑」的秒数(codex-heartbeat.ts)。直接出站:自己数的秒不是引擎的动静,不能摘看门狗的弦。 */
  const heartbeat = createCodexHeartbeat({ runId, now, emit: (e) => handlers.onEvent(e), everyMs: deps.heartbeatMs })
  /** 正在整理记忆(从什么时候开始的)。 */
  let compactingSince: number | null = null
  /** 所有出站事件的唯一出口。 */
  function emit(e: AgentEvent): void {
    // 回退点和 `/` 菜单是 Selena 自己发的(turn/start、skills/list 一回来就发),不是模型有回音:别拿它们摘弦。
    if (e.kind !== 'rewindPoint' && e.kind !== 'commands') stall.note(e)
    if (e.kind === 'compacting') {
      if (e.active) {
        compactingSince ??= now()
        const etaMs = deps.compactTiming?.etaMs()
        if (etaMs !== undefined) e = { ...e, etaMs }
      } else {
        if (compactingSince !== null && e.ok !== false) deps.compactTiming?.note(now() - compactingSince)
        compactingSince = null
      }
    }
    handlers.onEvent(e)
    heartbeat.note(e)
  }

  let model = config.model
  /** thread/start 回来的实际模型名(collaborationMode 的 settings.model 必填)。 */
  let resolvedModel: string | undefined
  /** 线程上现在是哪个模型(turn/start 的 model 会一直留在线程上,见 turnSettings)。 */
  let threadModel: string | undefined
  /** 没选模型时 Codex 会用的那个(只有新开、且没指定模型时才知道)。 */
  let defaultModel: string | undefined
  let effort = config.effort
  let ultra = config.ultracode === true
  let fast = config.fast
  /** 线程上**现在**的 service tier(同 threadModel:turn/start 带过一次就留着)。 */
  let threadTier: string | null = null
  let mode: AgentMode | undefined = config.mode
  /** 线程上**现在**的沙箱档;和这一轮要的不一样,turn/start 才带 sandboxPolicy 覆盖。 */
  let threadSandbox: SandboxMode | null = null
  /** 上一轮是不是按 plan 开的(离开 plan 时要显式切回 default)。 */
  let lastTurnPlan = false

  let threadId: string | null = null
  let threadStarting: Promise<string> | null = null
  let detach: (() => void) | null = null
  let turnId: string | null = null
  /** 评审那一轮的另一个 id:条目和 turn/completed 报的是它,turn/started 报的是 turnId(见 startReview)。 */
  let turnAlias: string | null = null
  /** turn/start、review/start 的回包还没处理到:这时对不上号的收尾先留着,知道了 id 再认(见 onStartReply)。 */
  let startReplyPending = false
  const early: Array<{ method: string; params: Record<string, unknown> }> = []
  /** 收过几轮了。回包处理到时变了 = 那一轮已经跑完,别再把它的 id 记成当前回合。 */
  let settledTurns = 0
  /** 收到了这一轮的 turn/started(之前 interrupt / steer 会被 Codex 拒)。 */
  let turnActive = false
  /** end() 时回合还没激活:sink 先不撤,等 turn/started 停掉它再撤(不然 Codex 在后台把这一轮跑完)。 */
  let lingerToInterrupt = false
  /** 留着等的那一轮有结果了(停掉放完线程、或者不会来了)。 */
  let lingerDone: (() => void) | null = null
  /** send 已经亮了 busy、但 turn/start 还没回来。 */
  let turnStarting = false
  let busy = false
  let alive = true
  let ended = false
  let interruptPending = false
  /** turnId 还没到时追加的输入,拿到 turnId 后用 turn/steer 补发。 */
  const pendingSteer: UserInput[][] = []
  /** 本轮条目(审批要从 started 的条目里拿命令 / 改动)。 */
  const items = new Map<string, ThreadItem>()
  /** 最近一条 thread/tokenUsage/updated(上下文占用弹窗用)。 */
  let tokenUsage: ThreadTokenUsage | null = null
  /** 最近结束的一轮(侧问的锚点:thread/sample 只认最新一轮)。 */
  let lastTurnId: string | null = null
  /** 目标进行中、一轮刚结束:等 Codex 自己开下一轮(这段时间 busy 不灭)。 */
  let goalGap: ReturnType<typeof setTimeout> | null = null
  /** 刚定了目标 / 让它接着做:等第一轮开始。 */
  let goalStart: ReturnType<typeof setTimeout> | null = null
  /** 目标的第一轮开始时要挂的回退点。 */
  let goalAnchor: { snap: Awaited<ReturnType<CodexCheckpoints['snap']>> | null } | null = null
  /** 在两轮之间按了停止:这个时刻之前引擎自己又开了一轮的话,停掉它。 */
  let stopUninvitedUntil = 0
  /** 他给这条线程选过模型(选回「默认」时要明着换回去)。 */
  let modelPicked = config.model !== undefined
  let skills: SkillMetadata[] = []
  let skillsReady: Promise<void> = Promise.resolve()

  /** 密钥 / sudo 的那道 hook(codex-secrets.ts):开 thread 前建,开出来按 threadId 登记。 */
  const gate: CodexSecretGate | null = deps.secrets
    ? createCodexSecretGate({
        ...deps.secrets,
        runId,
        cwd,
        judge: (command, signal, foreignCwd) => judge({ tool: 'Bash', input: { command } }, signal, foreignCwd),
        onDenied: showDenied
      })
    : null
  const displayCommand = (itemId: string, command: string): string => gate?.display(itemId, command) ?? command
  /** 用户自定义的 hook:和 gate 同一台 host、各走各的通道。 */
  const userHooks = deps.userHooks ? createCodexUserHooks({ list: deps.userHooks.list, run: deps.userHooks.run, cwd, originalCommand: displayCommand }) : null
  const hookHost = deps.secrets?.host ?? deps.userHooks?.host ?? null
  const unregisterHooks: Array<() => void> = []

  const translator = createCodexTranslator({
    runId,
    displayCommand,
    onUnknown: (m) => recordRaw({ unknownNotification: m }),
    rateLimits: () => engine.rateLimits()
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

  /** 会话 / 进程没了:hook 不再认这个 thread,没跑完的一次性文件、密码卡全收掉。 */
  function closeGate(): void {
    for (const off of unregisterHooks.splice(0)) off()
    gate?.dispose()
  }

  /**
   * 这段会话接不下去了(进程没了,或者压根没起来):下一句由控制面重建会话、带 resumeId() 接上。
   * 票也还掉:本机重建时直接扔掉这个对象,不会再来 end(),不还的话新进程永远不会被闲置回收。
   */
  function die(): void {
    alive = false
    detach?.()
    detach = null
    mcp.close()
    closeGate()
    heartbeat.close()
    releaseTicket()
  }

  function clearGoalTimers(): void {
    if (goalGap) clearTimeout(goalGap)
    if (goalStart) clearTimeout(goalStart)
    goalGap = null
    goalStart = null
  }

  /** 一轮的状态收干净(busy 不动)。 */
  function settleTurn(): void {
    // 整理到一半这一轮没了(停了、出错、进程退了):Codex 不会再发完成,条子由这里收。
    if (compactingSince !== null) emit({ kind: 'compacting', runId, active: false, ok: false })
    if (turnId) gate?.settle(turnId)
    turnId = null
    turnAlias = null
    turnActive = false
    turnStarting = false
    interruptPending = false
    startReplyPending = false
    early.length = 0
    settledTurns++
    items.clear()
  }

  function setIdle(): void {
    clearGoalTimers()
    goalAnchor = null
    settleTurn()
    pendingSteer.length = 0
    if (busy) {
      busy = false
      emit({ kind: 'busy', runId, busy: false, turnEnd: true })
    }
  }

  /** 目标进行中,一轮正常结束:Codex 会自己接着开下一轮,先不报空闲(codex-goal.ts 文件头)。 */
  function holdForGoal(): void {
    clearGoalTimers()
    settleTurn()
    goalGap = setTimeout(() => {
      goalGap = null
      if (pendingSteer.length === 0) return setIdle()
      // 等的这一下里他又说了话、而目标没续上:开一轮把话带过去。
      turnStarting = true
      void startTurn(pendingSteer.splice(0).flat())
    }, deps.goalGapMs ?? GOAL_GAP_MS)
  }

  /** turn/started:可能是 Codex 自己开的(目标续轮),那时 busy 得在这里点亮。 */
  function onTurnStarted(id: string): void {
    const uninvited = !busy
    clearGoalTimers()
    if (uninvited) {
      busy = true
      emit({ kind: 'busy', runId, busy: true })
    }
    if (goalAnchor) {
      if (goalAnchor.snap) deps.checkpoints?.note(id, goalAnchor.snap, cwd)
      goalAnchor = null
      emit({ kind: 'rewindPoint', runId, uuid: id })
    }
    // 目标续的那一轮不经过 send;他自己发的,从真的开跑起重新计时。
    stall.arm()
    onTurnId(id, true)
    if (uninvited && now() < stopUninvitedUntil) void doInterrupt()
  }

  function failTurn(err: unknown, prefix: string): void {
    if (ended) return
    // 没装、版本太旧、账号缺东西:引擎是建会话时就定下的,他照提示装好了这段会话也看不见。当成死了,下一句重新找。
    if (err instanceof EngineCrashedError) die()
    const detail = err instanceof Error ? err.message : String(err)
    emit({ kind: 'notice', runId, level: 'error', text: `${prefix}${friendlyRpcError(err)}`, detail })
    setIdle()
  }

  /**
   * 回合的收尾 / 用量是不是别的回合的。关掉再开同一段时,旧会话停掉的那一轮会晚到(turn/interrupt 的回包比
   * turn/completed 先来);resume 之后 Codex 还会重报一次旧回合的用量。没带 id 的当成当前的。
   */
  function ofOtherTurn(method: string, params: Record<string, unknown>): boolean {
    let id: unknown
    if (method === 'turn/completed') id = (params['turn'] as { id?: unknown } | undefined)?.id
    else if (method === 'thread/tokenUsage/updated') id = params['turnId']
    return typeof id === 'string' && id !== turnId && id !== turnAlias
  }

  const sink: CodexThreadSink = {
    onNotification(method, params) {
      if (ended) {
        if (lingerToInterrupt) lingerAfterEnd(method, params)
        return
      }
      if (!RAW_SKIP.test(method)) recordRaw({ method, params })
      const stale = ofOtherTurn(method, params)
      if (stale && startReplyPending) early.push({ method, params })
      if (method === 'item/started') {
        const it = params['item'] as ThreadItem | undefined
        if (it && typeof it.id === 'string') items.set(it.id, it)
        // 模型开始想了就算有回音:思考内容不一定给看(没有事件可发),但不是没连上。
        if (it && it.type !== 'userMessage') stall.clear()
      } else if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
        goal.onNotification(method, params)
      } else if (method === 'turn/started') {
        const t = params['turn'] as { id?: unknown } | undefined
        if (t && typeof t.id === 'string') onTurnStarted(t.id)
      } else if (method === 'thread/tokenUsage/updated') {
        const u = params['tokenUsage'] as ThreadTokenUsage | undefined
        if (u && typeof u === 'object' && u.last) tokenUsage = u
      } else if (method === 'turn/completed') {
        const t = params['turn'] as { id?: unknown } | undefined
        if (t && typeof t.id === 'string') lastTurnId = t.id
        if (stale) {
          // 别的回合结束了:不能把正在跑的这一轮当成结束。
          if (t && typeof t.id === 'string') gate?.settle(t.id)
          return
        }
      } else if (method === 'mcpServer/startupStatus/updated') {
        mcp.onStatus(params)
      }
      for (const e of translator.translate(method, params, stale)) {
        if (e.kind === 'todos' && typeof params['turnId'] === 'string') deps.plans?.note(params['turnId'], e.todos)
        emit(e)
      }
      // spawn 完成时才有子线程 id:挂上子 sink(它在缓冲里的通知随之回放)。放在 translate 之后 ——
      // Agent 卡先画出来,子线程的嵌套记录才找得到父卡(chat-log 找不到父卡就丢)。
      if (method === 'item/started' || method === 'item/completed') {
        const it = params['item'] as ThreadItem | undefined
        if (it && (it.type === 'collabAgentToolCall' || it.type === 'subAgentActivity')) subagents.onCollabItem(it)
        if (it) background.onItem(method, it)
      }
      if (method === 'turn/completed') {
        background.onTurnEnd()
        const status = (params['turn'] as { status?: unknown } | undefined)?.status
        // 计划模式下 Codex 不续目标。
        if (status === 'completed' && goal.active() && mode !== 'plan') holdForGoal()
        else setIdle()
      }
    },
    onServerRequest(method, params, signal) {
      return serverRequest(method, params, signal, items)
    },
    onEngineExit(info: EngineExitInfo) {
      subagents.onEngineExit(info)
      background.onEngineExit()
      // 进程没了:thread 还在盘上,下一句由 agent-ipc 重建会话、带 resumeId() 接上。
      if (ended) {
        stopLingering()
        return
      }
      die()
      if (!info.expected) {
        emit({ kind: 'notice', runId, level: 'error', text: CRASH_TEXT, ...(info.stderrTail || info.error ? { detail: info.error?.message ?? info.stderrTail } : {}) })
      }
      setIdle()
      // 空闲着退的(登录后换进程)一个字都没说,控制面不知道它死了,下一句会发给一段死会话。
      handlers.onStateChange?.()
    },
    onUnhandledRequest(method) {
      emit({ kind: 'notice', runId, level: 'warn', text: `Codex 发来了 Selena 不认识的请求(${method}),已拒绝。可能是 Codex 升级了,Selena 还没跟上。` })
    }
  }

  /** 父线程和子代理线程的服务端请求走同一套(同一个 Broker);`its` 是那条线程自己的条目缓存。 */
  async function serverRequest(method: string, params: Record<string, unknown>, signal: AbortSignal, its: Map<string, ThreadItem>): Promise<unknown> {
    recordRaw({ serverRequest: method, params })
    if (ended) throw new EngineRpcError(method, -32000, '会话已关闭')
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return { decision: await approveCommand(params as unknown as CommandExecutionRequestApprovalParams, signal, its) }
      case 'item/fileChange/requestApproval':
        return { decision: await approveFileChange(params as unknown as FileChangeRequestApprovalParams, signal, its) }
      case 'item/tool/requestUserInput':
        return askUser(params as unknown as ToolRequestUserInputParams, signal)
      case 'mcpServer/elicitation/request':
        return mcp.elicit(params as unknown as McpServerElicitationRequestParams, signal)
      default:
        // 权限提升 / 动态工具:第一期不支持。回错误 = 不批(fail-closed),并说一声。
        emit({ kind: 'notice', runId, level: 'warn', text: `Codex 请求了 Selena 还不支持的操作(${method}),已拒绝。` })
        throw new EngineRpcError(method, -32601, 'Selena 不支持这个请求')
    }
  }

  /** 子代理(spawn_agent 派出的子线程):挂在这段会话下,审批走同一个 Broker(codex-subagents.ts)。 */
  const subagents = createCodexSubagents({
    engine,
    runId,
    emit: (e) => emit(e),
    serverRequest,
    onTurnEnd: (id) => gate?.settle(id),
    extraBg: () => background.tasks(),
    now,
    // v2 子代理被面板停下:往父那一轮插一句,父的 wait 才会返回(codex-subagents.ts 文件头)。父没在跑就不用插。
    steerParent: (text) => {
      if (!threadId || !turnId || !turnActive || ended) return
      void engine.request('turn/steer', { threadId, input: [{ type: 'text', text, text_elements: [] }], expectedTurnId: turnId }).catch(() => undefined)
    }
  })

  const mcp = createCodexSessionMcp({
    engine,
    runId,
    opener: deps.mcp,
    overrides: config.mcpOverrides,
    judge: (tool, input, signal) => judge({ tool, input }, signal),
    emit,
    threadId: () => threadId,
    ended: () => ended
  })

  const askSide = createCodexSideAsk({
    engine,
    live: () => alive && !ended,
    // 恢复出来还没说过话的标签:先接上线程(同「整理记忆」)。新标签一句都没说过 ⇒ 没东西可问。
    thread: async () => threadId ?? (config.resume ? await ensureThread() : null),
    turn: () => (turnActive && turnId ? { turnId, running: true } : lastTurnId ? { turnId: lastTurnId, running: false } : null),
    describe: friendlyRpcError
  })

  const goal = createCodexGoal({ engine, runId, threadId: () => threadId, emit, describe: friendlyRpcError })

  /** 回合结束了还在跑的命令(codex-background.ts)。 */
  const background = createCodexBackground({ engine, runId, threadId: () => threadId, emit, changed: () => subagents.refreshBg(), displayCommand })

  /** `started`:来自 turn/started 通知(回合激活);否则来自 turn/start 的回包(只是知道了 id)。 */
  function onTurnId(id: string, started: boolean): void {
    if (turnId !== id) {
      turnId = id
      turnStarting = false
      turnActive = false
    }
    if (!started || turnActive) return
    turnActive = true
    if (interruptPending) {
      interruptPending = false
      void doInterrupt()
      return
    }
    for (const input of pendingSteer.splice(0)) void steer(input)
  }

  /**
   * turn/start、review/start 的回包处理到了。引擎同步分发一整块,所以这一轮的通知可能都排在回包前面处理过了:
   * 已经收尾的就不再认;还没有 turn/started 就先到的收尾(当时对不上号)补上。
   */
  function onStartReply(before: number, learn: () => void): void {
    if (before !== settledTurns) return
    startReplyPending = false
    learn()
    for (const n of early.splice(0)) if (!ofOtherTurn(n.method, n.params)) sink.onNotification(n.method, n.params)
  }

  /**
   * 先把线程从 app-server 里放掉再 resume。它还装着时 thread/resume 会忽略新带的配置(实测 0.179.0 / 0.180.0:
   * 回包正常,但 MCP 地址还是上一次的)—— 而那个端点关标签时就作废了,工具会全部失败。developerInstructions
   * 放了也不换:它记在对话历史里,接着用第一次那份。
   * 没装着的回 notLoaded,不碍事;出错也照样去 resume。
   */
  async function unloadThread(id: string): Promise<void> {
    await atMost(engine.request('thread/unsubscribe', { threadId: id }), deps.releaseWaitMs ?? RELEASE_WAIT_MS)
  }

  async function ensureThread(): Promise<string> {
    if (threadId) return threadId
    if (threadStarting) return threadStarting
    threadStarting = (async () => {
      const [hooks] = await Promise.all([openHooks(), mcp.open()])
      if (ended) throw new EngineRpcError('thread/start', -32000, '会话已关闭')
      const mcpServers = mcp.threadConfig()
      const threadConfig = { ...deps.threadConfig, ...(mcpServers ? { mcp_servers: mcpServers } : {}), ...(hooks ? { hooks: hooks.config } : {}) }
      // 新线程一律只读开、可写的由第一轮带:可写着开,Codex 会顺手把目录记成受信任(codex-trust.ts)。
      const sandbox = config.resume ? sandboxModeFor(mode) : CODEX_START_SANDBOX
      const common = {
        cwd,
        approvalPolicy: 'untrusted' as const,
        // 审批一律交给 Selena。实测 0.180.0(订阅,12-23):用户 ~/.codex/config.toml 里写了
        // `approvals_reviewer = "auto_review"` 时,不显式传这一项,审批就交给 Codex 自己的审查子代理了,
        // 一条都不发过来 —— 红线、名单、确认卡全部失效。显式传 'user' 压得住。
        approvalsReviewer: 'user' as const,
        sandbox,
        ...(model ? { model } : {}),
        ...(deps.developerInstructions ? { developerInstructions: deps.developerInstructions } : {}),
        ...(Object.keys(threadConfig).length > 0 ? { config: threadConfig } : {})
      }
      const prior = config.resume ? releasing.get(engine)?.get(config.resume) : undefined
      if (prior) await atMost(prior, deps.releaseWaitMs ?? RELEASE_WAIT_MS)
      const modelProvider = config.resume ? await codexProviderSwitch(engine, config.resume, cwd) : undefined
      // 分叉出来的是新线程,配置是新的,不用放旧的。
      if (config.resume && !modelProvider) await unloadThread(config.resume)
      if (ended) throw new EngineRpcError('thread/resume', -32000, '会话已关闭')
      const r = !config.resume
        ? await engine.request<ThreadStartResponse>('thread/start', common)
        : modelProvider
          ? await engine.request<ThreadForkResponse>('thread/fork', { threadId: config.resume, ...common, modelProvider, excludeTurns: true })
          : await engine.request<ThreadResumeResponse>('thread/resume', { threadId: config.resume, ...common, excludeTurns: true })
      const id = r.thread.id
      // 等回包期间会话被关了:不认领、不出声(否则 sink 挂在引擎上没人撤)。
      if (ended) return id
      threadId = id
      deps.onThread?.(id, r.thread.cwd || cwd, r.thread.path ?? null)
      threadSandbox = sandbox
      // 接上的线程记着它上次的协作模式:停在计划模式里关掉的,这次不在计划模式就要明着切回去。
      // 分叉的回包里没有这一格:当它可能停在计划模式,第一轮明着切一次。
      if (config.resume) lastTurnPlan = modelProvider ? true : (r as ThreadResumeResponse).collaborationMode?.mode === 'plan'
      resolvedModel = r.model
      threadModel = r.model
      threadTier = r.serviceTier ?? null
      if (!model && !config.resume) defaultModel = r.model
      if (hookHost && hooks) {
        // hook 报的 session_id 是整棵线程树共用的那个(子代理报的也是它),平时就等于 thread id。
        const sid = r.thread.sessionId || id
        const { plan } = hooks
        if (gate && plan.gate) unregisterHooks.push(hookHost.register(sid, 'gate', gate.handle))
        if (userHooks && plan.events.length > 0) unregisterHooks.push(hookHost.register(sid, 'user', userHooks.handle))
        // 不挡这一轮:没受信的 hook 不会跑,引用了密钥的命令由 approveCommand 拒掉。
        void hookHost.verify(engine, id, plan).then(
          (ok) => (ok ? undefined : warnNoHooks(plan, 'Codex 没有信任 Selena 的 hook')),
          (err: unknown) => warnNoHooks(plan, friendlyRpcError(err))
        )
      }
      detach = engine.attach(id, sink)
      // 一个会话只开一次 thread(进程崩了由 agent-ipc 重建会话),所以这条 session 事件总是「新进程」。
      emit({ kind: 'session', runId, sessionId: id, procStart: true })
      if (modelProvider) emit({ kind: 'notice', runId, level: 'info', text: CODEX_PROVIDER_SWITCH_NOTICE })
      // 直接出站,不走 emit:这句是自己问出来的,不是模型有回音,不能摘看门狗的弦。
      if (!config.resume) void codexUntrustedNotice(engine, cwd).then((text) => (text && !ended ? handlers.onEvent({ kind: 'notice', runId, level: 'info', text }) : undefined))
      skillsReady = loadSkills()
      return id
    })()
    try {
      return await threadStarting
    } finally {
      threadStarting = null
    }
  }

  /** 技能单子 → `/` 菜单。问不到(老版本)就只列内置那几条。 */
  async function loadSkills(): Promise<void> {
    try {
      skills = codexSkillsOf(await engine.request<SkillsListResponse>('skills/list', { cwds: [cwd] }))
    } catch (err) {
      if (!(err instanceof EngineRpcError)) return // 进程没了:有别的话要说,菜单不急
    }
    if (!ended) emit({ kind: 'commands', runId, commands: codexCommandList(skills, deps.commands) })
  }

  /** 正文里的 `/技能名` 换成技能输入,自定义命令展开。线程刚开出来时技能单子可能还没到,只有像命令的才等它。 */
  async function withSkills(input: UserInput[]): Promise<UserInput[]> {
    if (!input.some((x) => x.type === 'text' && x.text.startsWith('/'))) return input
    await settled(skillsReady)
    return expandSkills(input)
  }

  const expandSkills = (input: UserInput[]): UserInput[] => input.flatMap((x) => (x.type === 'text' ? codexTextInput(x.text, skills, deps.commands) : [x]))

  async function effortFor(m: string | undefined): Promise<string | undefined> {
    // 网关账号的 model/list 是 Codex 内置的 OpenAI 目录,和网关上的模型对不上:当不知道。
    if (!effortNeedsModel(effort, ultra) || deps.models?.()) return codexEffort(effort, ultra)
    const models = await settled(codexModels(engine))
    return codexEffort(effort, ultra, models && supportedEfforts(models, m))
  }

  /** 他把模型选回「默认」:线程上还留着上一个,得明着换回去。不知道默认是哪个就不动。 */
  async function modelToSend(): Promise<string | undefined> {
    if (model || !modelPicked) return model
    if (defaultModel) return defaultModel
    if (deps.models?.()) return undefined
    return (await settled(codexModels(engine)))?.find((m) => m.isDefault)?.model
  }

  /**
   * Fast 档要不要改线程上的 tier;`undefined` = 不用动。
   *
   * 实测 0.180.0(订阅,12-23):带一次 `priority` 就留在线程上,之后不带、换进程 thread/resume 回来都还是它,
   * 而它是多扣额度的 —— 所以关掉必须明着发 `default`(发 `null` 结果一样,线程上都变成 `default`)。
   * 只收回 Fast:他自己在 config.toml 里配的别的 tier(flex)不碰。
   */
  async function tierToSend(m: string | undefined): Promise<string | undefined> {
    if (fast === undefined) return undefined
    let want: string | undefined
    // 网关账号没有这一档(目录是 Codex 内置的,对不上网关)。
    if (fast && !deps.models?.()) {
      const models = await settled(codexModels(engine))
      if (!models) return undefined // 目录没问到:先不动,下一轮再说
      want = fastTierOf(findModel(models, m))?.id
    }
    if (want) return want === threadTier ? undefined : want
    return threadTier === 'priority' || threadTier === 'fast' ? 'default' : undefined
  }

  /**
   * 这一轮的模式 / 模型 / 档位。turn/start 和 thread/settings/update 收同一组字段。
   *
   * ⚠️ 覆盖是**留在线程上**的(协议注释「for this turn and subsequent turns」;12-23 实测 0.180.0:一轮带了 readOnly,
   *    下一轮不带,thread/resume 回的仍是 readOnly)。所以要跟「线程上现在是什么」比,不能跟开线程时比 —— 12-23 之前
   *    就是后一种:计划 → 编辑之后一直停在只读,计划模式开的对话切出去再切回来,计划回合反而可写。
   *    `applied` 在请求成功之后调,记下线程现在的样子。
   */
  async function turnSettings(): Promise<{ params: Record<string, unknown>; applied: () => void }> {
    const plan = mode === 'plan'
    const sandbox = sandboxModeFor(mode)
    const m = await modelToSend()
    const effective = m ?? threadModel ?? resolvedModel
    const eff = await effortFor(effective)
    const tier = await tierToSend(effective)
    const params: Record<string, unknown> = {
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      ...(m ? { model: m } : {}),
      ...(eff ? { effort: eff } : {}),
      ...(tier ? { serviceTier: tier } : {}),
      // 只在和线程现在的不同时带(整份覆盖,所以可写的要照用户配的填)。
      ...(sandbox !== threadSandbox ? { sandboxPolicy: plan ? READ_ONLY : await codexWritablePolicy(engine, cwd) } : {})
    }
    // 实测 0.179.0(经 litellm,12-22):thread 记住 collaborationMode —— thread/settings/updated 报 plan,
    // thread/resume 回的有效值也是 plan;离开时带一次 default,之后不带也一直是 default。
    // plan 期间仍然每轮都带(不赌它在 resume / 换进程之后还记得)。
    if ((plan || lastTurnPlan) && effective) {
      params['collaborationMode'] = { mode: plan ? 'plan' : 'default', settings: { model: effective, reasoning_effort: eff ?? null, developer_instructions: null } }
    }
    return {
      params,
      applied: () => {
        threadSandbox = sandbox
        lastTurnPlan = plan
        if (m) threadModel = m
        if (tier) threadTier = tier
        modelPicked = model !== undefined
      }
    }
  }

  /** 目标进行中改了模式 / 模型 / 档位:下一轮是 Codex 自己开的,没有 turn/start 可以带,先推给线程。 */
  async function pushSettings(): Promise<void> {
    if (!threadId || ended || !goal.active()) return
    try {
      const { params, applied } = await turnSettings()
      await engine.request('thread/settings/update', { threadId, ...params })
      applied()
    } catch (err) {
      emit({ kind: 'notice', runId, level: 'warn', text: `新的模式 / 模型没能告诉正在做目标的 Codex:${friendlyRpcError(err)} 停下来再继续会重新带上。` })
    }
  }

  async function startTurn(raw: UserInput[]): Promise<void> {
    try {
      const tid = await ensureThread()
      if (ended) return stopLingering()
      const input = await withSkills(raw)
      const { params: settings, applied } = await turnSettings()
      const params: Record<string, unknown> = { threadId: tid, input, ...settings }
      // 回退点:**先拍完再开这一轮**(热快照 ~10ms)—— 这样模型动第一个文件之前,「发这句话之前」
      // 的样子一定已经在对象库里了。拍不成(不是 git 仓库)也照开,原因记进表里,回退时照实说。
      const snap = deps.checkpoints ? await deps.checkpoints.snap(cwd) : null
      // 拍的这一下里会话被关了:这一轮不开了,等 turn/started 的那条 sink 也撤掉(不会来了)。
      if (ended) return stopLingering()
      startReplyPending = true
      const before = settledTurns
      const r = await engine.request<TurnStartResponse>('turn/start', params)
      applied()
      if (r?.turn?.id) {
        if (snap) deps.checkpoints?.note(r.turn.id, snap, cwd)
        // ↩ / ✎ 的锚点:挂到刚发的那个气泡上(chat-log 的 rewindPoint)。分叉不靠快照,所以总是发。
        emit({ kind: 'rewindPoint', runId, uuid: r.turn.id })
        onStartReply(before, () => onTurnId(r.turn.id, false))
      }
    } catch (err) {
      // end() 后还在等 turn/started 的那条 sink:turn/start 失败了就不会再来,直接撤。
      if (ended) stopLingering()
      failTurn(err, config.resume && !threadId ? '接不上上一段 Codex 会话:' : 'Codex 没能开始这一轮:')
    }
  }

  /**
   * 实测 0.179.0(经 litellm,12-22):回包是 `{}`,之后照常一轮 turn/started → contextCompaction 条目
   * → turn/completed(没有单独的 thread/compacted),所以 busy / 收尾都走普通回合那条路。
   * 还没开过 thread(新标签、或刚恢复还没说过话)也先接上:resume 的会话照样能压。
   */
  async function startCompact(): Promise<void> {
    try {
      const tid = await ensureThread()
      if (ended) return stopLingering()
      await engine.request('thread/compact/start', { threadId: tid })
    } catch (err) {
      if (ended) stopLingering()
      failTurn(err, 'Codex 没能整理这段对话的记忆:')
    }
  }

  /**
   * `/review`。实测(12-23,0.180.0 订阅):评审里的命令**不发审批**,而且沿用线程的沙箱 —— workspace-write 下它能
   * 直接改文件。所以先把线程切到只读(实测切完之后写操作回 Operation not permitted),下一轮由 turnSettings 切回来。
   * review/start 回包里的 turn id 和 turn/started 报的不是同一个:停止要用后者,而条目和 turn/completed 报的是
   * 前者(12-23 实测 0.179.0 / 0.180.0,停掉的也一样)。所以回包那个只记成别名。
   */
  async function startReview(target: ReviewTarget): Promise<void> {
    try {
      const tid = await ensureThread()
      if (ended) return stopLingering()
      const { params, applied } = await turnSettings()
      await engine.request('thread/settings/update', { threadId: tid, ...params, sandboxPolicy: READ_ONLY })
      applied()
      threadSandbox = 'read-only'
      if (ended) return stopLingering()
      startReplyPending = true
      const before = settledTurns
      const r = await engine.request<ReviewStartResponse>('review/start', { threadId: tid, target })
      onStartReply(before, () => {
        turnAlias = r?.turn?.id ?? null
      })
    } catch (err) {
      if (ended) stopLingering()
      failTurn(err, 'Codex 没能开始评审:')
    }
  }

  /** `/goal …`(`null` = 接着做上次那个):定好之后回合由 Codex 自己开,这里等它的 turn/started。 */
  async function startGoal(objective: string | null): Promise<void> {
    try {
      const tid = await ensureThread()
      if (ended) return stopLingering()
      const { params, applied } = await turnSettings()
      await engine.request('thread/settings/update', { threadId: tid, ...params })
      applied()
      const snap = deps.checkpoints ? await deps.checkpoints.snap(cwd) : null
      if (ended) return stopLingering()
      goalAnchor = { snap }
      const ok = await goal.start(objective)
      if (ended) {
        goal.halt()
        return
      }
      if (!ok) return setIdle()
      if (turnActive || !busy) return
      goalStart = setTimeout(() => {
        goalStart = null
        emit({ kind: 'notice', runId, level: 'warn', text: '目标定好了,但 Codex 一直没开始做。发 /goal resume 再试一次。' })
        setIdle()
      }, GOAL_START_MS)
    } catch (err) {
      if (ended) stopLingering()
      failTurn(err, '目标没定成:')
    }
  }

  /** 看状态 / 暂停 / 清除:不开回合,忙着也能用。 */
  async function goalAside(op: 'show' | 'pause' | 'clear'): Promise<void> {
    try {
      // 恢复出来还没说过话的标签:先接上线程,才看得到它的目标。
      if (!threadId && config.resume) await ensureThread()
    } catch (err) {
      emit({ kind: 'notice', runId, level: 'warn', text: `接不上上一段 Codex 会话:${friendlyRpcError(err)}` })
      return
    }
    if (!ended) await goal[op]()
  }

  function runCommand(cmd: CodexCommand): void {
    if (cmd.kind === 'goal' && (cmd.op === 'show' || cmd.op === 'pause' || cmd.op === 'clear')) {
      void goalAside(cmd.op)
      return
    }
    const refuse = (text: string): void => emit({ kind: 'notice', runId, level: 'warn', text })
    if (busy) return refuse(`这一轮还在跑,等它结束再${cmd.kind === 'compact' ? '整理记忆' : cmd.kind === 'review' ? '评审' : '定目标'}。`)
    // 计划模式里 Codex 不续目标(只会空等)。
    if (cmd.kind === 'goal' && mode === 'plan') return refuse('计划模式下只看不改,做不了目标。先切到别的模式再发一次。')
    if (cmd.kind === 'compact' && cmd.extra) emit({ kind: 'notice', runId, level: 'info', text: 'Codex 整理记忆时不收额外说明,按它自己的方式整理。' })
    busy = true
    turnStarting = true
    emit({ kind: 'busy', runId, busy: true })
    if (cmd.kind !== 'goal') stall.arm() // 目标等第一轮有自己的钟(goalStart)
    if (cmd.kind === 'compact') void startCompact()
    else if (cmd.kind === 'review') void startReview(cmd.target)
    else void startGoal(cmd.op === 'set' ? cmd.objective : null)
  }

  async function steer(raw: UserInput[]): Promise<void> {
    if (!threadId || !turnId) return
    const input = expandSkills(raw)
    try {
      await engine.request('turn/steer', { threadId, input, expectedTurnId: turnId })
    } catch (err) {
      // 回合恰好在这时结束了:这句话没插进去,说一声,不静默吞掉。
      emit({ kind: 'notice', runId, level: 'warn', text: `这句话没能插进正在进行的这一轮:${friendlyRpcError(err)} 请再发一次。` })
    }
  }

  async function doInterrupt(): Promise<void> {
    if (!threadId || !turnId) return
    try {
      await engine.request('turn/interrupt', { threadId, turnId })
    } catch {
      // 回合已经结束 / 进程没了:没有东西可停。
    }
  }

  /** 停掉那一轮,停完再放线程。反过来的话 Codex 先没了订阅者,停不停得下说不准。 */
  async function stopAndUnload(tid: string, id: string): Promise<void> {
    if (!(await stopCodexTurn(engine, tid, id))) return
    await engine.request('thread/unsubscribe', { threadId: tid }).catch(() => undefined)
  }

  /** end() 之后只做一件事:等那一轮激活就停掉它,然后撤 sink。不再往外发任何事件。 */
  function lingerAfterEnd(method: string, params: Record<string, unknown>): void {
    if (method === 'turn/started' && threadId) {
      const t = params['turn'] as { id?: unknown } | undefined
      const done = lingerDone
      if (t && typeof t.id === 'string') {
        // 等着接回这段对话的,要等到放完线程,不是等到这条 sink 撤掉。
        lingerDone = null
        void stopAndUnload(threadId, t.id).finally(() => done?.())
      }
    }
    if (method === 'turn/started' || method === 'turn/completed') stopLingering()
  }

  function stopLingering(): void {
    if (!lingerToInterrupt) return
    lingerToInterrupt = false
    lingerDone?.()
    lingerDone = null
    detach?.()
    detach = null
  }

  // ── 密钥 / sudo(B7)────────────────────────────────────────────────────────

  async function openHooks(): Promise<{ plan: CodexHookPlan; config: Record<string, unknown> } | null> {
    if (!hookHost) return null
    const gatePlan: CodexHookPlan = { gate: gate !== null, events: [] }
    const events = codexHookEventsOf(deps.userHooks?.list ?? [])
    const tryPlan = async (plan: CodexHookPlan): Promise<{ plan: CodexHookPlan; config: Record<string, unknown> } | null> => {
      if (!plan.gate && plan.events.length === 0) return null
      try {
        return { plan, config: await hookHost.hooksConfig(engine, cwd, plan) }
      } catch (err) {
        // 进程没起来:下面的 thread/start 会报同一件事,别说两遍。
        if (err instanceof EngineCrashedError) return null
        // 多半是这一版 Codex 不认得某个事件:别让用户的 hook 把密钥那一对也拖下水,去掉它们再挂一次。
        warnNoHooks(plan.events.length > 0 ? { gate: false, events: plan.events } : plan, friendlyRpcError(err))
        return plan.events.length > 0 ? tryPlan(gatePlan) : null
      }
    }
    return tryPlan({ ...gatePlan, events })
  }

  function warnNoHooks(plan: CodexHookPlan, why: string): void {
    if (ended || !alive) return
    const warn = (text: string): void => emit({ kind: 'notice', runId, level: 'warn', text, detail: why })
    if (plan.gate) warn('这段对话里用不了密钥和 sudo 密码卡:Selena 的命令 hook 没挂上。引用了密钥的命令会被拒绝。')
    if (plan.events.length > 0) warn('设置里配的用户 hooks 在这段对话里不会跑:没能挂到 Codex 上。')
  }

  /** hook 里拒掉的命令:Codex 不发条目,补一张「拒绝了」的工具卡(子代理的进它自己的嵌套记录)。 */
  function showDenied(itemId: string, command: string, at: string, forTurn: string | undefined): void {
    if (ended) return
    const params = {
      item: { type: 'commandExecution', id: itemId, command, cwd: at, status: 'declined', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null }
    }
    if (forTurn && forTurn !== turnId && subagents.feed(forTurn, 'item/completed', params)) return
    for (const e of translator.translate('item/completed', params)) emit(e)
  }

  // ── 审批 ────────────────────────────────────────────────────────────────────

  /** Broker 的整份判决(bridge 要拿不批的原话给模型)。 */
  async function judge(call: CanonToolCall, signal: AbortSignal, foreignCwd = false, itemId?: string) {
    stall.clear() // 在等的是人,不是模型
    // 密钥 hook 那条路两样都没有,也不用停表:那时条目还没 started。
    const resume = itemId ? heartbeat.hold({ itemId }) : call.tool.startsWith('mcp__') ? heartbeat.hold({ tool: call.tool }) : undefined
    try {
      return await broker.decide({ tool: call.tool, input: call.input, mode: foreignCwd ? 'manual' : (mode ?? 'edit'), signal, foreignCwd })
    } finally {
      resume?.()
    }
  }

  async function decide(call: CanonToolCall, signal: AbortSignal, foreignCwd = false, itemId?: string): Promise<boolean> {
    return (await judge(call, signal, foreignCwd, itemId)).behavior === 'allow'
  }

  async function approveCommand(p: CommandExecutionRequestApprovalParams, signal: AbortSignal, its: Map<string, ThreadItem> = items): Promise<'accept' | 'decline'> {
    const it = its.get(p.itemId)
    const raw = p.command ?? (it && it.type === 'commandExecution' ? it.command : null)
    if (!raw) {
      emit({ kind: 'notice', runId, level: 'warn', text: 'Codex 要执行一条命令,但没给出命令内容,已拒绝。' })
      return 'decline'
    }
    // 解不开外壳就按原文判(fail-closed):红线 / 名单看到的是整串,edit 子集也不会认它。
    const command = unwrapShellCommand(raw) ?? raw
    // 命令不在会话目录里跑:edit / 只读快放的路径判断是相对会话目录的,这时不让它放(按 manual 判)。
    const elsewhere = typeof p.cwd === 'string' && p.cwd !== '' && p.cwd !== cwd
    // hook 里已经判过的那一条:不再问第二遍。沙箱外重跑(同一个条目又来一次)不算,按原命令重新判。
    const mine = p.itemId ? (gate?.claim(p.itemId, command, elsewhere) ?? null) : null
    if (mine?.fresh && !p.approvalId) return 'accept'
    if (!mine && bashSecretRefs(command).length > 0) {
      // 没经过 hook 就引用了密钥:值没注入、输出也没人遮(变量是空的,跑了也是错的)。
      emit({ kind: 'notice', runId, level: 'warn', text: '这条命令引用了密钥,但没经过 Selena 的注入,已拒绝。', detail: command })
      return 'decline'
    }
    const shown = mine ? mine.original : command
    const ok = await decide({ tool: 'Bash', input: { command: shown, ...(p.reason ? { description: p.reason } : {}) } }, signal, elsewhere, p.itemId)
    if (!mine) return ok ? 'accept' : 'decline'
    if (ok) {
      try {
        gate?.renew(p.itemId)
        return 'accept'
      } catch (err) {
        emit({ kind: 'notice', runId, level: 'warn', text: '密钥没能再次写给这条命令,已拒绝。', detail: err instanceof Error ? err.message : String(err) })
      }
    }
    gate?.drop(p.itemId)
    return 'decline'
  }

  async function approveFileChange(p: FileChangeRequestApprovalParams, signal: AbortSignal, its: Map<string, ThreadItem> = items): Promise<'accept' | 'decline'> {
    const it = its.get(p.itemId)
    if (!it || it.type !== 'fileChange' || it.changes.length === 0) {
      emit({ kind: 'notice', runId, level: 'warn', text: 'Codex 要改文件,但 Selena 没拿到改动内容,已拒绝。' })
      return 'decline'
    }
    const calls = it.changes.flatMap(fileCallsOf)
    // 要扩大可写根目录:当成一次往那里的写,项目外就会弹卡。
    if (p.grantRoot) calls.push({ tool: 'Write', input: { file_path: p.grantRoot, content: '' } })
    // 逐个判,一个不批就整条不批(Codex 的审批是按条目的)。
    for (const call of calls) if (!(await decide(call, signal, false, p.itemId))) return 'decline'
    return 'accept'
  }

  async function askUser(p: ToolRequestUserInputParams, signal: AbortSignal): Promise<{ answers: Record<string, { answers: string[] }> }> {
    if (deps.noAsk) return { answers: {} }
    const mapped: Array<{ id: string; item: AgentQuestionItem }> = []
    const secret: string[] = []
    for (const q of p.questions) {
      // 密文:提问卡的答案会进聊天记录和手机,不收 —— 不回答(Codex 按没答处理),但要说出来,
      // 不然用户只看到 Codex 自己接着往下走、不知道它问过(0-6)。
      if (q.isSecret) {
        secret.push(q.header || q.question)
        continue
      }
      // 没有选项 = 自由输入:卡上只剩「其他(自己说)」那一栏,照样能答。
      const options = (q.options ?? []).map((o) => ({ label: o.label, description: o.description }))
      mapped.push({ id: q.id, item: { question: q.question, header: q.header, multiSelect: false, options } })
    }
    if (secret.length) {
      emit({ kind: 'notice', runId, level: 'warn', text: `Codex 要你输入密文(${secret.join('、')}),Selena 不在聊天里收密文,这一问已跳过。需要的话请在终端里自己配好再让它继续。` })
    }
    if (mapped.length === 0) return { answers: {} }
    const a = await handlers.requestAnswer({ runId, requestId: promptId('ask'), questions: mapped.map((m) => m.item) }, signal)
    if (a.kind !== 'answer') return { answers: {} }
    const out: Record<string, { answers: string[] }> = {}
    for (const m of mapped) {
      const v = a.answers[m.item.question]
      if (typeof v === 'string' && v) out[m.id] = { answers: [v] }
    }
    return { answers: out }
  }

  // ── AgentSession ────────────────────────────────────────────────────────────

  return {
    send(prompt, images) {
      const text = prompt.trim()
      const imgs = (Array.isArray(images) ? images : []).filter((im): im is ImageInput & { dataBase64: string } => typeof im.dataBase64 === 'string' && im.dataBase64.length > 0)
      if (!text && imgs.length === 0) {
        emit({ kind: 'notice', runId, level: 'warn', text: '请先输入你想做的事情。' })
        return
      }
      if (!alive || ended) {
        emit({ kind: 'notice', runId, level: 'error', text: DEAD_TEXT })
        // 正常到不了:发之前会先问 isAlive。兜的是死讯和这一句在路上擦肩而过 —— 那边已经替这一句亮了转圈。
        emit({ kind: 'busy', runId, busy: false, turnEnd: true })
        return
      }
      // 斜杠命令:app-server 不认,当正文发过去就成了一句「/compact」的提问(0-7)—— 换成对应的 RPC。
      // `/compact` 也是「整理记忆」那颗按钮发的(渲染层对所有引擎都发这几个字)。
      const cmd = imgs.length === 0 ? parseCodexCommand(text) : null
      if (cmd) return runCommand(cmd)
      const input: UserInput[] = [
        ...(text ? [{ type: 'text' as const, text, text_elements: [] }] : []),
        // data URL Codex 收(12-22 经 litellm 实测:视觉模型分得清红 / 蓝纯色图,纯文本模型答「无法确定」)。
        ...imgs.map((im) => ({ type: 'image' as const, url: `data:${im.mediaType};base64,${im.dataBase64}` }))
      ]
      if (busy) {
        if (turnActive) void steer(input)
        else pendingSteer.push(input)
        return
      }
      busy = true
      turnStarting = true
      emit({ kind: 'busy', runId, busy: true })
      stall.arm()
      void startTurn(input)
    },
    async interrupt() {
      stall.clear()
      // 停父那一轮不会连带停子代理(实测):「停止」= 这一摊都停。
      subagents.interruptAll()
      gate?.settle()
      // 只停这一轮的话目标还是「进行中」,Codex 之后会接着做(codex-goal.ts):一并暂停。
      if (goal.halt()) emit({ kind: 'notice', runId, level: 'info', text: '目标也暂停了。发 /goal resume 接着做。' })
      if (!busy) return
      if (goalGap) {
        // 正好在两轮之间:没有回合可停。它可能已经在开下一轮了,来了就停(onTurnStarted)。
        stopUninvitedUntil = now() + (deps.goalGapMs ?? GOAL_GAP_MS)
        setIdle()
        return
      }
      if (turnActive) await doInterrupt()
      else interruptPending = true
    },
    async setModel(m) {
      model = m || undefined
      await pushSettings()
    },
    async setEffort(e, u) {
      effort = e
      ultra = u
      await pushSettings()
    },
    async setFast(on) {
      fast = on
      await pushSettings()
    },
    async setMode(m) {
      mode = m
      await pushSettings()
    },
    // composer 的 MCP 开关(codex-mcp.ts)。
    async setMcp(id, enabled, allOverrides) {
      mcp.setEnabled(id, enabled, allOverrides)
    },
    mcpControl: mcp.control,
    isAlive: () => alive && !ended,
    resumeId: () => threadId ?? config.resume,
    sessionId: () => threadId,
    currentEffort: () => effort,
    currentUltra: () => ultra,
    currentMode: () => mode,
    // getUsage 是 Claude 账号那条(agent-ipc 的 readUsage 问遍所有会话合并):Codex 不答,免得两个账号的数混在
    // 一颗条上。Codex 自己的额度按项目走 agent:engine-usage(codex-local 的 codexEngineUsage)。
    getUsage: async () => null,
    async supportedModels(): Promise<ModelChoice[] | null> {
      const pinned = deps.models?.()
      if (pinned) return pinned
      try {
        const r = await engine.request<ModelListResponse>('model/list', { limit: 100 })
        return codexModelChoices(r.data)
      } catch {
        return null
      }
    },
    rawLog: () => rawLog.slice(),
    async getContextUsage(): Promise<ContextBreakdown | null> {
      return codexContextBreakdown(tokenUsage, resolvedModel ?? model ?? '')
    },
    askSide,
    stopTask: (taskId) => (background.has(taskId) ? background.stop(taskId) : subagents.stop(taskId)),
    async rewind(turnId): Promise<RewindResult> {
      if (!deps.checkpoints) return { ok: false, filesChanged: 0, error: NO_REWIND_CHECKPOINTS }
      const r = await deps.checkpoints.rewind(turnId, false)
      return rewindResultOf(r)
    },
    async rewindPreview(turnId): Promise<RewindPreview> {
      if (!deps.checkpoints) return { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: NO_REWIND_CHECKPOINTS }
      return deps.checkpoints.rewind(turnId, true)
    },
    async fork(turnId, title, before): Promise<ForkResult> {
      // 还没开 thread 的恢复标签:源线程就是要恢复的那个(fork 不需要先 load)。
      const tid = threadId ?? config.resume
      if (!tid) return { ok: false, error: '这个对话还没有可分叉的进度点 —— 发一句话之后才会有。' }
      return codexFork(engine, { threadId: tid, turnId, cwd, ...(title ? { title } : {}), ...(before ? { before: true } : {}), ...(deps.onThread ? { onThread: deps.onThread } : {}) })
    },
    end() {
      if (ended) return
      goal.halt()
      subagents.stopAndDetachAll()
      background.close()
      ended = true
      if (threadId && turnId && turnActive) {
        noteReleasing(engine, threadId, stopAndUnload(threadId, turnId))
      } else if (threadId && (turnId || turnStarting)) {
        // 回合已经发出去但还没激活:现在停会被拒,留着 sink 等 turn/started(lingerAfterEnd)。
        lingerToInterrupt = true
      } else if (goalGap) {
        // 目标的两轮之间:下一轮可能已经在路上了。等一小会儿,来了就停。
        lingerToInterrupt = true
        setTimeout(stopLingering, deps.goalGapMs ?? GOAL_GAP_MS)
      }
      clearGoalTimers()
      // 等那一轮的这段时间也算在收尾:重开的会话要是先接上,会顶掉这条 sink,那一轮就没人停了。
      if (lingerToInterrupt && threadId) noteReleasing(engine, threadId, new Promise<void>((done) => (lingerDone = done)))
      if (!lingerToInterrupt) {
        detach?.()
        detach = null
      }
      releaseTicket()
      mcp.close()
      closeGate()
      if (threadId) userHooks?.sessionEnd(threadId)
      stall.clear()
      heartbeat.close()
      if (compactingSince !== null) emit({ kind: 'compacting', runId, active: false, ok: false })
      if (busy) {
        busy = false
        emit({ kind: 'busy', runId, busy: false, turnEnd: true })
      }
    }
  }
}

function friendlyRpcError(err: unknown): string {
  if (err instanceof EngineCrashedError) return `Codex 进程没起来或者退出了:${err.message}`
  if (err instanceof EngineRpcError) return err.message
  return err instanceof Error ? err.message : String(err)
}
