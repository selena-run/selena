// SDKMessage → friendly AgentEvent translation. Pure given its ctx: it reads and
// MUTATES the per-session TranslateCtx (accumulators) but closes over nothing else, so
// it lives apart from createSession (agent.ts). Split out (P-step 8) so timeline/event-
// rendering edits and session-control edits touch different files. createSession still
// owns and mutates the ctx it passes in.

import type { SDKMessage, SlashCommand } from '@anthropic-ai/claude-agent-sdk'
import type { AgentEvent, SlashCommandInfo } from '../shared/agent'
import { dedupeSlashCommands } from '../shared/agent'
import { isTaskNotificationText, parseTaskNotification } from '../shared/bg-note'
// electron-free core (NOT ./permission, which loads electron via ./mcp): this module is
// bundled into the headless colima VM node too. The MCP trust-tier lookup rides in as
// `ctx.gate` — mac passes Selena's real registry, the VM omits it → the core's STRICT_GATE.
import { describeToolCall, type McpGate } from './permission-core'
import {
  AUTH_EXPIRED_TEXT,
  CONNECT_FAILED_TEXT,
  gatewayAuthText,
  friendlyResultError,
  isAuthExpiredText,
  isAuthMessage,
  isOwnerBlocked,
  OWNER_BLOCKED_TEXT,
  isBlankText,
  isConnectFailedText,
  LOGIN_GUIDANCE
} from './agent-helpers'

export interface TranslateCtx {
  runId: string
  /**
   * How to resolve an MCP server's plain-language name + trust tier for tool cards. On mac
   * createSession passes Selena's real registry gate (permission.mcpGate); the colima VM
   * node omits it, so {@link describeToolCall} falls back to the fail-closed STRICT_GATE
   * (harmless there — the VM has no MCP tools). See 设计文档 §H4.
   */
  gate?: McpGate
  /**
   * 这段会话解析出来的服务地址(`model-config.ts` 的 `effectiveBaseUrl`),只在账号真的配了
   * 自建网关时非空。两个用途:
   *  · 请求根本没送到服务器时(`api_retry` 分支,见下面),把这个地址和「测试连接」一起报给用户
   *    ——不然"连不上"这句话不说清是哪个地址连不上,用户没处下手;
   *  · 认证 / 账单出错时,话指向这个账号的密钥和这家服务,不说成 Claude 登录过期,也不发 `auth-required`。
   * 订阅账号(没有 baseUrl)下留空,不在消息里瞎猜地址。
   */
  gatewayBaseUrl?: string
  /** tool_use_id → friendly label + raw tool name, so the matching tool_result can
   *  close it out (and decide whether its output is worth carrying to the UI). */
  toolLabels: Map<string, { title: string; name: string }>
  /**
   * Mutable per-session accumulators (C1). `session`/`costUsd` sum across turns for
   * `sessionTokens`/`sessionCostUsd`. The `live*` fields track the in-progress turn's
   * *generated output* tokens during streaming (Claude-Code-style progress counter):
   * the API streams a growing cumulative `output_tokens` via `message_delta`, and a
   * turn can span several model requests (tool loops), so we sum finished requests'
   * output with the current request's. Reset to 0 at each turn boundary.
   */
  usage: {
    session: number
    costUsd: number
    /**
     * Last `total_cost_usd` seen on a result message. The SDK reports that field
     * SESSION-CUMULATIVE (each turn already includes every turn before it), while
     * `result.usage` is per-turn — so the turn's own cost is the delta against this,
     * and only the delta may be added to `costUsd`. Adding `total_cost_usd` itself
     * would compound triangularly (~(N+1)/2× over N turns).
     */
    costCum: number
    /**
     * Last `modelUsage` token total seen on a result message — the counterpart of
     * `costCum` for tokens. Also session-cumulative, and unlike `result.usage` it is
     * the only field that includes subagent (Task/Agent tool) tokens.
     */
    tokCum: number
    /** Output tokens from model requests already finished this turn. */
    liveOutputDone: number
    /** Latest cumulative output_tokens of the in-progress request. */
    liveOutput: number
    /** Thinking tokens (output_tokens_details.thinking_tokens) from finished requests
     *  this turn. The raw thinking TEXT is hidden by the CLI, but this COUNT is reported
     *  per request in `message_delta` — it's the real "tokens spent thinking". */
    thinkingDone: number
    /** Latest thinking_tokens of the in-progress request (only known at its message_delta). */
    thinkingLive: number
    /**
     * ③ 轮中间的「记忆」读数:**主线**最近一个请求 `message_start` 上的输入侧总量
     * (input + cache_creation + cache_read)。没有它的话条子只在 result 帧才动,一轮
     * 几十次工具往返期间整轮冻住 —— 2026-12-04 实测条子停在 68%(上一轮末的 147.6K),
     * CLI 在 216.8K/217K 照常自动压缩,看着像「68% 就压了」。
     * 可选:四处 usageAcc 字面量不用跟着改;缺席 = 这一轮还没有读数,不往 live 帧上带。
     */
    liveContext?: number
  }
  /** tool_use_ids rendered specially (e.g. TodoWrite → todos panel), so their
   *  tool_result closes out silently instead of adding a stray "✓" tool line (Q1). */
  suppressed: Set<string>
  /**
   * Q1 (task family): the current SDK exposes the task list as TaskCreate/TaskUpdate/
   * TaskList instead of the old single-shot TodoWrite. We accumulate those calls into a
   * live list here and emit `todos` snapshots so they render as the same VS Code-style
   * checklist — not one stray tool line per mutation. Ordered by creation; mutate in
   * place (the ctx object itself is rebuilt per message, so reassigning wouldn't persist).
   */
  tasks: TaskAccum[]
  /** TaskCreate tool_use_id → its subject/activeForm, held until the tool_result reveals
   *  the assigned "#N" id (TaskUpdate later references that id). */
  pendingCreates: Map<string, { content: string; activeForm?: string }>
  /** Persistent cross-message state: whether a `thinking` content block is currently open
   *  (to pair content_block_start/stop), and the last rate-limit status surfaced (so a
   *  standing warning isn't re-emitted every turn). */
  stream: {
    thinkingOpen: boolean
    /**
     * 当前 text 块开头还没放出去的那几个字 —— 见 {@link isBlankText}。`undefined` = 不在扣:
     * 要么没见过 text 块的 content_block_start,要么这块已经出过一个有效字。
     */
    textHold?: string
    /** 顶层那一句的边沿键 `status|rateLimitType`(字段名是历史,装的已不只是 status)。 */
    lastRateStatus?: string
    /**
     * `rate_limit_info.unifiedWindows` 里每个窗口上一次**说过**的签名(`status|surpassedThreshold|resetsAt`)。
     * 同一档阈值同一个周期只说一次;越过更高一档、或进了新周期,再说一次。见 {@link rateWindowNotices}。
     */
    rateWindows?: Record<string, string>
    /**
     * 最近一次 `rate_limit_event status:'rejected'` 带的窗口和 resetsAt(unix 秒)。
     * 唯一用途:一轮被 `<synthetic>` 的 `error:'rate_limit'` 掐断时,那条消息只有一句英文
     * ("resets 6:40am"),没有结构化的恢复时刻 —— 停车要的 resetsAt 从这儿取。见断流占位那段。
     */
    lastRejected?: { window: string; resetsAt: number }
    lastRetryError?: string
    /**
     * 这个 CLI 进程的 `system/init` 已经来过一条了。`init` 是**每一轮**开头都发
     * (`sdk.d.ts` 的 SDKSystemMessage:"emits at the start of each turn"),不是一个进程一条 ——
     * 只有第一条才是"进程起来了",见 `session` 事件的 `procStart`。
     * 一个 driver 会话 = 一次 `query()` = 一个 CLI 进程,所以这格跟着 `stream` 整段会话共用正好。
     */
    initSeen?: boolean
    /**
     * 主线模型 id(最近一条 `system/init` 的 `model`;init 每轮都发,所以 `/model` 中途换了
     * 也跟得上)。只用来给限流 notice 的「详情」记一笔是哪个模型撞的。
     */
    mainModel?: string
  }
  /**
   * 斜杠命令那一路的会话级状态 —— 全是开场 `init` 说过、而后面那条推送**不再说**的事。
   *
   * 为什么非得记:中途那条 `system/commands_changed`(`sdk.d.ts:3385`)**只带 commands**,
   * 不带 `terminal_slash_commands`、不带 `skills`、不带 `plugins`。而 `commands` 事件的语义
   * 是整体替换 —— 不把开场那一份留着,一次中途推送就会让 `/exit`、`/statusline` 重新出现在
   * 输入框菜单里,并且让所有行的来源标签一起消失。
   *
   * ⚠️ 和 `toolLabels`/`suppressed` 一样:**整段会话共用同一个对象**,原地改。
   * 它是 TranslateCtx 的必填字段 —— 这样两条驱动漏建一个,tsc 当场就红(本机 / 远程
   * 两边平价靠的就是编译器,不是注释)。建它请用 {@link newSlashState}。
   */
  slash: SlashSessionState
}

/** {@link TranslateCtx.slash} 的形状。三个字段都是"开场记一次,整段会话复用"。 */
export interface SlashSessionState {
  /** 绑死在本地终端上的命令名(`init.terminal_slash_commands`)。 */
  terminal: Set<string>
  /** 这段会话加载到的技能名(`init.skills`,`sdk.d.ts:5110`)—— 来源标签「技能」的唯一依据。 */
  skills: Set<string>
  /** 这段会话加载到的插件名(`init.plugins[].name`)。插件带来的命令叫 `<插件名>:<命令名>`。 */
  plugins: string[]
}

/** 建一份空的 {@link SlashSessionState}。四个构造点(本机 / 远程 / 秘书 / 测试)共用一支,
 *  免得日后加字段时漏掉其中一条驱动 —— 漏掉的症状是"那条引擎的菜单少一截信息",没有报错。 */
export function newSlashState(): SlashSessionState {
  return { terminal: new Set<string>(), skills: new Set<string>(), plugins: [] }
}

/** One entry of the accumulated task list (Q1 task family). `id` is the SDK's "#N". */
export interface TaskAccum {
  id: string
  content: string
  status: import('../shared/agent').TodoItem['status']
  activeForm?: string
}

/**
 * The bit of state the Q1 task-family folding needs — shared by the live stream
 * (`translateSdkMessage`'s `ctx`) and the on-disk transcript replay (`transcript-parse.ts`,
 * which has no `ctx` of its own). Keeping the folding logic itself in one place (below)
 * is what stops the two call sites from drifting apart again — that drift is exactly why
 * history replay used to render flat "TaskUpdate" tool cards instead of a checklist panel
 * while a TodoWrite-less SDK was already live-streaming one correctly.
 */
export interface TaskFoldState {
  tasks: TaskAccum[]
  pendingCreates: Map<string, { content: string; activeForm?: string }>
}

/** `true` for the three Q1 task-family tool names (TaskCreate/TaskUpdate/TaskList). */
export function isTaskTool(name: string): boolean {
  return name === 'TaskCreate' || name === 'TaskUpdate' || name === 'TaskList'
}

/**
 * `rate_limit_event` 的窗口 → 人话里的窗口名。**只看 `rateLimitType`,不看会话模型。**
 *
 * 有模型口径的周额度各有自己的 type(opus/sonnet/Fable 三档,名字照 CLI 自己的标签表),
 * 不带后缀的 `seven_day` 就是总的周额度(和顶部 pill 的 All models 同一份)—— 哪怕会话跑的是 Fable。
 */
export function rateLimitWindowName(rlType: string): string {
  if (rlType === 'five_hour') return '当前 5 小时'
  if (rlType === 'overage') return '额度包'
  if (rlType === 'seven_day_opus') return '本周 Opus 额度'
  if (rlType === 'seven_day_sonnet') return '本周 Sonnet 额度'
  // CLI 自己的标签表(0.3.332 的 `WUe`)里这一档就叫 "Fable limit"。
  if (rlType === 'seven_day_overage_included') return '本周 Fable 额度'
  if (rlType.startsWith('seven_day')) return '本周'
  return '当前'
}

/** Relative "约 N 分钟/小时/天 后" for a rate-limit reset (unix seconds). An absolute HH:MM
 *  misleads: a 7-day-window reset that's days out renders as a same-day time (e.g. "20:00")
 *  and reads as an imminent 5-hour-cap reset. Relative wording is unambiguous. */
function formatResetRelative(unixSec: number): string {
  const diffMs = unixSec * 1000 - Date.now()
  if (diffMs <= 0) return '很快'
  const mins = diffMs / 60000
  if (mins < 60) return `约 ${Math.max(1, Math.round(mins))} 分钟后`
  const hrs = mins / 60
  if (hrs < 24) return `约 ${Math.round(hrs)} 小时后`
  return `约 ${Math.round(hrs / 24)} 天后`
}

/** 一句额度提示。顶层那一组和 `unifiedWindows` 里的单个窗口共用同一套措辞。 */
function rateNotice(
  runId: string,
  ctx: TranslateCtx,
  r: { source: 'top' | 'window'; status: string; window: string; utilization?: number; surpassedThreshold?: number; resetsAt: number }
): AgentEvent {
  // `utilization` here is a 0-1 fraction (observed: 0.81 for 81%), UNLIKE the account
  // usage windows (getUsage) which are already 0-100. Scale it, guarding a 0-100 variant.
  const raw = r.utilization ?? 0
  const util = raw > 1 ? Math.round(raw) : Math.round(raw * 100)
  // Name the window so a weekly (seven_day) warning at 75% isn't mistaken for the
  // imminent 5-hour cap. Relative reset ("约 3 天后") — never a bare HH:MM.
  const windowName = rateLimitWindowName(r.window)
  const when = r.resetsAt ? formatResetRelative(r.resetsAt) : ''
  // Only 'allowed' is confirmed empirically; treat any block-like status as an error and
  // everything else non-allowed (e.g. 'allowed_warning') as an approaching-limit warning.
  const rejected = /reject|exceed|block|limit_reached/i.test(r.status)
  const text = rejected
    ? `已达到${windowName}用量上限${when ? `,${when}恢复` : ',请稍后再试'}。`
    : `${windowName}用量已用到 ${util ? `${util}%` : '较多'}${when ? `,${when}重置` : ''}。`
  // 机器串进「详情」:原始字段留着才对得了账 —— 2026-12-07 那次「本周 75%」和 pill 对不上,
  // 就是因为这几样当时一个都没记下来。`source` 区分是顶层那组还是 unifiedWindows 里的某一格。
  const detail = [
    `rate_limit source=${r.source}`,
    `status=${r.status}`,
    `type=${r.window || '(无)'}`,
    `utilization=${r.utilization !== undefined ? String(r.utilization) : '(无)'}`,
    ...(r.surpassedThreshold !== undefined ? [`surpassedThreshold=${r.surpassedThreshold}`] : []),
    `resetsAt=${r.resetsAt || '(无)'}`,
    `model=${ctx.stream.mainModel || '(未知)'}`
  ].join(' ')
  return { kind: 'notice', runId, level: rejected ? 'error' : 'warn', text, detail }
}

/** `unifiedWindows` 里认得的窗口,顺序就是同一个事件里几句话的先后。 */
const RATE_WINDOWS = ['five_hour', 'seven_day', 'seven_day_overage_included'] as const

/**
 * 按窗口逐个补提示 —— 顶层只挑一个窗口说,全量周额度和 Fable 周额度同时越线时 Fable 那句
 * 永远轮不到(见 rate_limit_event 分支开头)。
 *
 * 每个窗口记一个签名 `status|surpassedThreshold|resetsAt`,签名变了才说:同一档阈值同一周期
 * 只说一次,越过更高一档(0.75 → 0.9)或进了新周期再说。窗口回到 allowed 就清掉记忆。
 * `spokenWindow` = 顶层这一回刚说过的那个窗口 —— 记下签名但不重复说。
 *
 * 只认服务端给的窗口状态(`status`,缺省时有 `surpassedThreshold` 就算 warning)。顶层那句还会
 * 包含 CLI 自己按「用得快」算出来的提前预警(`ki`),那种窗口状态仍是 allowed,这里不插手。
 */
function rateWindowNotices(runId: string, ctx: TranslateCtx, info: Record<string, unknown> | undefined, spokenWindow: string | undefined): AgentEvent[] {
  const wins = info?.unifiedWindows
  if (!wins || typeof wins !== 'object') return []
  const seen = (ctx.stream.rateWindows ??= {})
  const out: AgentEvent[] = []
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  for (const w of RATE_WINDOWS) {
    const r = (wins as Record<string, unknown>)[w]
    // 缺席 = 账号没有这一格,或者 CLI 把已过期的那格滤掉了;记忆留着,新周期的 resetsAt 自然不同。
    if (!r || typeof r !== 'object') continue
    const rec = r as Record<string, unknown>
    const thr = num(rec.surpassedThreshold)
    const resetsAt = num(rec.resetsAt) ?? 0
    const st = rec.status === 'allowed_warning' || rec.status === 'rejected' ? rec.status : thr !== undefined ? 'allowed_warning' : 'allowed'
    if (st === 'allowed') {
      delete seen[w]
      continue
    }
    const sig = `${st}|${thr ?? ''}|${resetsAt}`
    if (seen[w] === sig) continue
    seen[w] = sig
    if (w === spokenWindow) continue
    out.push(rateNotice(runId, ctx, { source: 'window', status: st, window: w, utilization: num(rec.utilization), surpassedThreshold: thr, resetsAt }))
  }
  return out
}

/**
 * `api_retry.error` 那 11 个枚举值(SDKAssistantMessageError)各自该说什么话。
 *
 * ⚠️ 分档的判据**不是严重程度,是「下一步该干什么」**:带 `act` 的那几种**重试一万次也好不
 *    了**,必须人去动手(改账单 / 换模型 / 重登),所以话里必须带上去哪儿动手、并且明说"等
 *    下去不会自己好";不带 `act` 的等就完了(限流 / 过载 / 服务端抖动)。
 *
 *    此前这 11 种**全部**只能落到首响应看门狗那句猜测「可能是网络不通或服务暫时不可用」——
 *    对 `account_on_hold` / `billing_error` 这两种来说那是纯误导:跟网络毫无关系,而且用户按
 *    那句话去查网络,永远查不出东西来。
 */
type RetryReason = { text: string; act?: string }
const RETRY_REASONS: Record<string, RetryReason> = {
  authentication_failed: { text: '登录过期了(认证失败)', act: '登录窗口已经打开,重新登录之后这一轮要重新发一次。' },
  oauth_org_not_allowed: { text: '这个账号所属的组织没被授权用这个服务', act: '换一个账号登录,或者找组织管理员开权限。' },
  account_on_hold: { text: '账号被暂停了', act: '去 Anthropic 控制台的账单页处理 —— 这跟网络无关,等下去不会自己好。' },
  billing_error: { text: '账单出了问题', act: '去 Anthropic 控制台的账单页处理 —— 这跟网络无关,等下去不会自己好。' },
  model_not_found: { text: '这个模型现在用不了', act: '在「设置 → 模型」里换一个 —— 也可能是这个账号没有它的权限。' },
  // ⚠️ 别在这儿断言「是 Selena 的 bug」(2026-11-24 改掉的原话就是这么说的):CLI 把图片过大、
  //    上下文超长、PDF 过大、出口网络被拦(HTTP 403)这些**全**归进 invalid_request,哪一种
  //    只有原文说得清 —— 所以这里只指路去看原文(detail),不替它下结论。
  invalid_request: { text: '请求被服务端拒了', act: '具体原因见原始报错(详情)。' },
  rate_limit: { text: '用量到限了' },
  overloaded: { text: '服务正忙(过载)' },
  server_error: { text: '服务端出错了' },
  max_output_tokens: { text: '这次的输出超过了长度上限' }
}

/** 网关账号上要换掉的几条:上面那几句指的是 Claude 登录和 Anthropic 的账单页,网关账号两样都没有。 */
const GATEWAY_BILLING_ACT = '去这个服务的账单页处理 —— 这跟网络无关,等下去不会自己好。'
const GATEWAY_RETRY_REASONS: Record<string, RetryReason> = {
  authentication_failed: { text: '账号的密钥没通过认证', act: '去「设置 → 模型」检查这个账号的密钥,改好之后这一轮要重新发一次。' },
  oauth_org_not_allowed: { text: '这个账号没被授权用这个服务', act: '去「设置 → 模型」换一个账号,或者找这个服务的管理员开权限。' },
  account_on_hold: { text: '账号被暂停了', act: GATEWAY_BILLING_ACT },
  billing_error: { text: '账单出了问题', act: GATEWAY_BILLING_ACT }
}

function retryReason(err: string, gatewayBaseUrl: string | undefined): RetryReason | undefined {
  return (gatewayBaseUrl ? GATEWAY_RETRY_REASONS[err] : undefined) ?? RETRY_REASONS[err]
}

/** 认证挂了的第四种形态(前三种见 agent-helpers 的 isAuthExpiredText / isAuthMessage 与
 *  result.errors 那一路)。这两个枚举值都该把登录窗口弹出来。 */
const RETRY_AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed'])

/**
 * 请求在**到 Anthropic 之前**就被出口网络拦掉(HTTP 403)。
 *
 * CLI 给这种情况的粗分类是 `invalid_request`,细分类 `apiError: 'network_edge_blocked'` 只写进
 * jsonl,**SDK 消息上没有这个字段**(sdk.d.ts 的 SDKAssistantMessage 只有 `error`)。所以只能从
 * 那句原文认。2026-11-24 实测原文(会话 1a21eb5e 第 28/47 行):
 *   "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this
 *    request came from isn't allowed: usually an unsupported region, or a VPN, proxy or hosting network · …"
 * 原文哪天改了措辞,退回的是 invalid_request 那句中性话 + 原文详情 —— 不会说错,只是没这么具体。
 */
const EDGE_BLOCKED_RE = /blocked before it reached/i
const EDGE_BLOCKED = {
  text: '请求在到达 Anthropic 之前被网络拦下了,HTTP 403',
  act: '出口网络不被允许 —— 通常是 VPN / 代理 / 所在地区的问题,重新登录没用。换个网络或检查代理之后,说一声「继续」她就接着往下走。'
}

/**
 * Session-cumulative token total across every model the run touched, read off a result
 * message's `modelUsage` — the only SDK field that also counts subagent work. Returns 0
 * when the field is missing or unusable, which the caller reads as "fall back to `usage`"
 * (older SDKs, and any future shape drift — DESIGN §10).
 */
function sumModelUsageTokens(message: unknown): number {
  const mu = (message as { modelUsage?: unknown }).modelUsage
  if (!mu || typeof mu !== 'object') return 0
  let total = 0
  for (const entry of Object.values(mu as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    for (const k of ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'])
      if (typeof e[k] === 'number') total += e[k] as number
  }
  return total
}


/** Build a live `usage` event from the in-progress turn's generated-output count (C1),
 *  the Claude-Code-style progress number. Cost is unknown mid-stream, so it carries only
 *  the session cost so far; the turn's authoritative token+cost totals arrive with the
 *  `result` message (and the idle summary shows the full real total including input+cache). */
function liveUsage(runId: string, ctx: TranslateCtx): import('../shared/agent').AgentEvent {
  const turnTokens = ctx.usage.liveOutputDone + ctx.usage.liveOutput
  return {
    kind: 'usage',
    runId,
    turnTokens,
    thinkingTokens: ctx.usage.thinkingDone + ctx.usage.thinkingLive,
    sessionTokens: ctx.usage.session + turnTokens,
    turnCostUsd: 0,
    sessionCostUsd: ctx.usage.costUsd,
    // 没读数时**不带这个键**(不是带 0):渲染层是 `ev.contextTokens ?? 旧值`,带 0 会把条子清空。
    ...(ctx.usage.liveContext ? { contextTokens: ctx.usage.liveContext } : {})
  }
}

// ── VS Code CC-style tool IO (diff cards + IN/OUT boxes) ─────────────────────
// Caps keep IPC payloads and the persisted chat log bounded: a huge Write/命令输出
// gets truncated here, before it ever crosses to the renderer.
const CHANGE_TEXT_CAP = 12_000
const OUTPUT_TEXT_CAP = 4_000
// 子代理正文(§7 A′)。比 OUTPUT_TEXT_CAP 更紧:一次子代理动辄几十条消息,而嵌套区是摘要级
// 呈现——这些文本还要跟着会话记录一起存盘,放开了就是几十倍于主线的日志体积。
const SUBAGENT_TEXT_CAP = 2_000
/** 一条检查点事件最多带多少个文件名(D 组)。同理由:它会随聊天记录一起落盘。 */
const CHECKPOINT_FILES_CAP = 200

function capText(s: string, cap: number): string {
  return s.length > cap ? `${s.slice(0, cap)}\n…(过长已截断,共 ${s.length} 字符)` : s
}

/** Structured old→new change for Edit/Write/MultiEdit, feeding the diff card. Exported so
 *  the permission card (④) can show the real change at approval time, not just after. */
export function fileChangeFor(tool: string, input: Record<string, unknown>): import('../shared/agent').ToolFileChange | undefined {
  const path = typeof input['file_path'] === 'string' ? (input['file_path'] as string) : ''
  const s = (v: unknown): string => (typeof v === 'string' ? v : '')
  if (tool === 'Write') {
    return { filePath: path, created: true, hunks: [{ oldText: '', newText: capText(s(input['content']), CHANGE_TEXT_CAP) }] }
  }
  if (tool === 'Edit') {
    return {
      filePath: path,
      hunks: [{ oldText: capText(s(input['old_string']), CHANGE_TEXT_CAP), newText: capText(s(input['new_string']), CHANGE_TEXT_CAP) }]
    }
  }
  if (tool === 'MultiEdit' && Array.isArray(input['edits'])) {
    const hunks = (input['edits'] as unknown[])
      .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
      .slice(0, 20)
      .map((e) => ({ oldText: capText(s(e['old_string']), CHANGE_TEXT_CAP), newText: capText(s(e['new_string']), CHANGE_TEXT_CAP) }))
    if (hunks.length) return { filePath: path, hunks }
  }
  return undefined
}

/**
 * 待办类工具(`mcp__selena__*`)的结构化改动 → 渲染层的领域卡。仿 {@link fileChangeFor}:
 * 只从**入参**提炼(纯函数、start 事件就能下发),不去读快照 —— 标题/时间由渲染层配着它订阅的
 * 待办快照补全。非待办工具返回 undefined,卡片就退回通用样式。
 */
export function taskChangeFor(
  tool: string,
  input: Record<string, unknown>
): import('../shared/agent').ToolTaskChange | undefined {
  if (!tool.startsWith('mcp__selena__')) return undefined
  const s = (k: string): string | undefined => {
    const v = input[k]
    return typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : undefined
  }
  const id = s('id')
  switch (tool.slice('mcp__selena__'.length)) {
    case 'add_task': {
      const title = s('title')
      if (!title) return undefined
      const change: import('../shared/agent').ToolTaskChange = { op: 'add', title }
      const scheduled = s('scheduled')
      const deadline = s('deadline')
      if (scheduled) change.scheduled = scheduled
      if (deadline) change.deadline = deadline
      if (input['recurrence'] && typeof input['recurrence'] === 'object') change.repeat = true
      return change
    }
    case 'complete_task':
      return id ? { op: 'complete', taskId: id } : undefined
    case 'reschedule_task': {
      if (!id) return undefined
      const change: import('../shared/agent').ToolTaskChange = { op: 'reschedule', taskId: id }
      const scheduled = s('scheduled')
      const deadline = s('deadline')
      if (scheduled) change.scheduled = scheduled
      if (deadline) change.deadline = deadline
      return change
    }
    case 'set_task_state': {
      const state = s('state')
      return id && state ? { op: 'state', taskId: id, state } : undefined
    }
    case 'clock_in':
      return id ? { op: 'clock-in', taskId: id } : undefined
    case 'clock_out':
      return { op: 'clock-out' }
    default:
      return undefined
  }
}

/** The file + line span a Read touched, so the renderer's timeline row can be a
 *  click-to-open link that jumps the editor to (and selects) that exact range. Lines are
 *  1-based inclusive; `Read` offset/limit map to start = offset, end = offset+limit-1. */
export function fileRefFor(tool: string, input: Record<string, unknown>): import('../shared/agent').ToolFileRef | undefined {
  if (tool !== 'Read') return undefined
  const filePath = typeof input['file_path'] === 'string' ? (input['file_path'] as string) : ''
  if (!filePath) return undefined
  const num = (k: string): number | undefined => (typeof input[k] === 'number' ? (input[k] as number) : undefined)
  const off = num('offset')
  const lim = num('limit')
  if (off != null && lim != null) return { filePath, startLine: off, endLine: off + lim - 1 }
  if (off != null) return { filePath, startLine: off }
  if (lim != null) return { filePath, startLine: 1, endLine: lim }
  return { filePath }
}

/** Extract the human text of a tool_result content block (string or text-block array),
 *  strip ANSI escapes (terminal output), and cap it for the OUT box. */
function extractResultText(raw: unknown): string {
  let text = ''
  if (typeof raw === 'string') text = raw
  else if (Array.isArray(raw)) {
    text = raw
      .filter(
        (b): b is { type: 'text'; text: string } =>
          !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string'
      )
      .map((b) => b.text)
      .join('\n')
  }
  // eslint-disable-next-line no-control-regex
  text = text.replace(/\x1b\[[0-9;]*m/g, '').trim()
  return capText(text, OUTPUT_TEXT_CAP)
}

/**
 * 抢救「参数闭合标签写错」的工具调用 —— 模型偶尔把 `<parameter name="subject">` 用
 * `</subject>` 收尾(正确的是 `</parameter>`),CLI 的解析器于是一路吞到真正那个闭合标签,
 * 把后面 description / activeForm **整段塞进 subject**。实测(用户 2026-08-24 的截图,
 * 原始数据在会话 9e455eac 第 36 行)一条 TaskCreate 的 subject 长这样:
 *   `B1 引擎实例表持久化</subject>\n<parameter name="description">…</description>\n
 *    <parameter name="activeForm">实施 B1 实例表持久化`
 * 于是会话导航条那格和步骤清单里躺着一大片 XML —— 那不是渲染坏了,是**数据被污染**,
 * 所以在进 wire 之前就切掉。
 *
 * ⚠️ 判据是「出现了 `<parameter` 」而**不是**「出现了任何 `</xxx>`」:正经的步骤名里完全
 *    可能写着 `把 </div> 删掉`,只按闭合标签切会把好数据也切了。确认是泄漏之后,才顺手把
 *    紧贴在 `<parameter` 前面的那个错闭合标签(`</subject>`)一起去掉。
 * 顺带把误吞的 activeForm 捞回来 —— 横条上显示的正是它(`doing.activeForm || content`)。
 */
export function salvageParamLeak(raw: string): { text: string; activeForm?: string } {
  const at = raw.search(/<parameter\b/)
  if (at < 0) return { text: raw }
  const text = raw.slice(0, at).replace(/<\/[A-Za-z_][\w.-]*>\s*$/, '').trim()
  const af = /<parameter\s+name=["']activeForm["']\s*>([\s\S]*?)(?:<\/[A-Za-z_][\w.-]*>|$)/.exec(raw)?.[1]?.trim()
  return { text, ...(af ? { activeForm: af } : {}) }
}

/** 一个只取正文的 salvageParamLeak(用在 activeForm、TaskUpdate 的 subject 这些单字段上)。 */
const cleanTaskText = (raw: string): string => salvageParamLeak(raw).text

/** Defensively parse the SDK `TodoWrite` input into our wire shape (Q1). */
function parseTodos(raw: unknown): import('../shared/agent').TodoItem[] {
  if (!Array.isArray(raw)) return []
  const out: import('../shared/agent').TodoItem[] = []
  for (const t of raw) {
    if (!t || typeof t !== 'object') continue
    const tt = t as Record<string, unknown>
    // 同 TaskCreate:TodoWrite 的 content 也可能吞了后面的参数(同一个错闭合标签的毛病)。
    const leak = typeof tt['content'] === 'string' ? salvageParamLeak(tt['content']) : { text: '' }
    const content = leak.text
    if (!content) continue
    const s = tt['status']
    const status = s === 'in_progress' || s === 'completed' ? s : 'pending'
    const activeForm = typeof tt['activeForm'] === 'string' ? cleanTaskText(tt['activeForm']) || undefined : leak.activeForm
    out.push({ content, status, activeForm })
  }
  return out
}

/** `TaskAccum[]` → the checklist panel's `TodoItem[]` shape — shared by the live snapshot
 *  below and by `transcript-parse.ts`'s history replay. */
export function taskAccumToTodos(tasks: readonly TaskAccum[]): import('../shared/agent').TodoItem[] {
  return tasks.map((t) => ({ content: t.content, status: t.status, ...(t.activeForm ? { activeForm: t.activeForm } : {}) }))
}

/**
 * Fold one task-family `tool_use` block into `state` (mutates `state.tasks` /
 * `state.pendingCreates` in place). Returns `true` if `state.tasks` changed, i.e. the
 * caller should re-render the checklist panel.
 *
 * `TaskCreate` only stashes a pending entry here — its assigned "#N" id only appears in
 * the matching `tool_result`, resolved by {@link foldTaskResult}. `TaskList` is read-only
 * (nothing to fold). `TaskUpdate` whose `taskId` isn't in `state.tasks` synthesizes a
 * placeholder entry instead of doing nothing: an id can go missing because the live
 * accumulator was rebuilt empty (process/session restart — `state.tasks` doesn't survive
 * that, the SDK's own task list does) or because history replay started mid-task-list.
 * Either way, silently dropping the update is worse — it freezes the panel on a stale
 * snapshot forever with no visible sign anything is wrong (实测:会话「磁盘问题」
 * 2026-10-14,面板停在重连前的状态,3 条早已完成的任务永远显示未勾选)。
 */
export function foldTaskUse(state: TaskFoldState, toolUseId: string, name: string, input: Record<string, unknown>): boolean {
  if (name === 'TaskCreate') {
    // subject 可能吞了后面几个参数(见 salvageParamLeak 头注) —— 切干净再进 wire。
    const leak = salvageParamLeak(typeof input['subject'] === 'string' ? (input['subject'] as string) : '')
    const content = leak.text
    const activeForm = typeof input['activeForm'] === 'string' ? cleanTaskText(input['activeForm'] as string) || undefined : leak.activeForm
    if (content) state.pendingCreates.set(toolUseId, { content, ...(activeForm ? { activeForm } : {}) })
    return false
  }
  if (name !== 'TaskUpdate') return false // TaskList: read-only
  const taskId = input['taskId'] != null ? String(input['taskId']) : ''
  if (!taskId) return false
  let t = state.tasks.find((x) => x.id === taskId)
  if (!t) {
    t = { id: taskId, content: `任务 ${taskId}`, status: 'pending' }
    state.tasks.push(t)
  }
  const s = input['status']
  if (s === 'deleted') {
    const idx = state.tasks.indexOf(t)
    if (idx >= 0) state.tasks.splice(idx, 1)
  } else {
    if (s === 'in_progress' || s === 'completed' || s === 'pending') t.status = s
    if (typeof input['subject'] === 'string' && input['subject']) {
      const leak = salvageParamLeak(input['subject'] as string)
      if (leak.text) t.content = leak.text
      if (leak.activeForm) t.activeForm = leak.activeForm
    }
    if (typeof input['activeForm'] === 'string') t.activeForm = cleanTaskText(input['activeForm'] as string)
  }
  return true
}

/** Resolve a pending `TaskCreate` once its `tool_result` reveals the assigned "#N" id.
 *  Returns `true` if it resolved one (caller should re-render the checklist panel). */
export function foldTaskResult(state: TaskFoldState, toolUseId: string, resultText: string): boolean {
  const pending = state.pendingCreates.get(toolUseId)
  if (!pending) return false
  state.pendingCreates.delete(toolUseId)
  const m = /#(\d+)/.exec(resultText)
  const taskId = m ? m[1] : `t${state.tasks.length + 1}`
  // 撞号 = CLI 那边换了一张新表。同一张表里编号只增不复用(全完成后清表也会把最大号记进
  // `.highwatermark`,接着往上编),所以撞上只可能是表本身换了 —— 典型是分叉:CLI 的任务表按
  // 会话 id 分目录、forkSession 不抄它。旧的那几条属于上一张表,留着的话之后的 TaskUpdate
  // 会按 find() 落到旧条目上(张冠李戴)。整张清掉,从新表重新攒。
  if (state.tasks.some((t) => t.id === taskId)) state.tasks.length = 0
  state.tasks.push({ id: taskId, content: pending.content, status: 'pending', ...(pending.activeForm ? { activeForm: pending.activeForm } : {}) })
  return true
}

/** Build a `todos` snapshot event from the accumulated task list (Q1 task family). */
function taskSnapshot(ctx: TranslateCtx): import('../shared/agent').AgentEvent {
  return {
    kind: 'todos',
    runId: ctx.runId,
    todos: taskAccumToTodos(ctx.tasks)
  }
}

/**
 * SDK 的 `SlashCommand` → 线上那份 `SlashCommandInfo`。
 *
 * 两件事:字段一律**正规化成字符串**(SDK 的类型说是 string,但这是跨进程来的数据,
 * 而菜单那边 `description.toLowerCase()` 一碰到 undefined 就是整个菜单白屏),
 * 以及按开场记下的那几张表贴 `terminal` / `source`。
 */
function toCommandInfo(c: SlashCommand, st: SlashSessionState): SlashCommandInfo {
  const name = String(c.name ?? '')
  const aliases = Array.isArray(c.aliases) ? c.aliases.filter((a): a is string => typeof a === 'string' && !!a) : []
  const source = sourceOf(name, aliases, st)
  return {
    name,
    description: String(c.description ?? ''),
    argumentHint: String(c.argumentHint ?? ''),
    ...(aliases.length ? { aliases } : {}),
    // 主名或任何一个同义名命中都算 —— SDK 那份 `terminal_slash_commands` 报的是名字,
    // 而同义名指向同一条命令(`/cost` → `/usage`),漏判会让它从另一个名字漏进菜单。
    ...(st.terminal.has(name) || aliases.some((a) => st.terminal.has(a)) ? { terminal: true as const } : {}),
    ...(source ? { source } : {})
  }
}

/**
 * 这条命令的来源 —— 见 {@link SlashCommandInfo.source}:**只认证得出来的两样,其余不给**。
 *
 * 插件优先于技能:插件带来的技能两边都命中(名字在 `init.skills` 里、前缀又是插件名),
 * 而「这是某个插件装进来的」是更靠外、信息量更大的那一句。
 */
function sourceOf(name: string, aliases: string[], st: SlashSessionState): SlashCommandInfo['source'] {
  const colon = name.indexOf(':')
  if (colon > 0 && st.plugins.includes(name.slice(0, colon))) return 'plugin'
  if (st.skills.has(name) || aliases.some((a) => st.skills.has(a))) return 'skill'
  return undefined
}

/**
 * 向控制通道要一份**带描述**的命令清单,翻成一条 `commands` 事件。
 *
 * 为什么要这一趟:`system/init` 的 `slash_commands` 只有名字(`sdk.d.ts:5100`),
 * 而菜单第二行要画的正是 `description`。带描述的那份只有两个地方拿得到 ——
 * `q.supportedCommands()`(`sdk.d.ts:2732`,并且它**跟踪最新一次推送**)和
 * `q.initializationResult()`(只有开场那一份)。这里用前者。
 *
 * ⚠️ **两条驱动都必须调这一支**(本机 agent.ts / 远程 harness/node/headless-query-driver.ts)。
 * 只有一边调的后果是"远程引擎的 `/` 菜单只有名字没有说明",而且看不出是漏了 ——
 * 菜单照样弹、命令照样能发。`agent-helpers.test.ts` 那条卫生闸钉的就是这件事。
 *
 * 失败**不吭声**:此时开场那份只有名字的清单已经在界面上了,菜单是可用的。
 * 为了一行描述弹一条报错,是把一件用户根本不在乎的事推到他脸上。
 */
export async function commandsFromQuery(
  q: { supportedCommands(): Promise<SlashCommand[]> },
  ctx: Pick<TranslateCtx, 'runId' | 'slash'>
): Promise<AgentEvent[]> {
  try {
    const list = await q.supportedCommands()
    if (!Array.isArray(list) || list.length === 0) return []
    return [
      { kind: 'commands', runId: ctx.runId, commands: dedupeSlashCommands(list.map((c) => toCommandInfo(c, ctx.slash))) }
    ]
  } catch {
    return []
  }
}

/**
 * 问 CLI「这个进程的上下文天花板在哪」,翻成一条 `context-ceiling` 事件 ——「记忆」条的分母。
 *
 * 天花板 = 开着自动压缩时的 `autoCompactThreshold`(到这儿就会被压),关着时的 `maxTokens`。
 * 两个数都是 CLI 自己按「模型窗口 × 注入的 AUTO_COMPACT_WINDOW × 预留」算好的,所以渲染层
 * 不再仿写那套规则 —— 此前仿写了两回,两回都和 CLI 对不上(11-24 设置值 vs 进程实际值;
 * 12-13 按名字把原生 1M 的 `claude-opus-5-5` 猜成 200K,168.9K 时条子顶到 100%,
 * CLI 自己说还有 48.1K 才整理)。
 *
 * 走 `detail:'summary'`:2026-12-13 实测(e2e/labs/_context-usage-timing.mjs)首问约 30ms、
 * 之后 6–12ms,idle 会话 / resume 的 168K 会话一样快,回合进行中问也立刻回、不排队;
 * 回包里的 max / threshold 与 `'full'`(2.6–3.6s)逐字相同。
 *
 * 每条 `system/init` 都问(init 每轮开头都发):天花板跟着模型走,`/model` 中途换了下一轮就跟上。
 *
 * ⚠️ **两条驱动都必须调这一支**(同 {@link commandsFromQuery},卫生闸在 agent-helpers.test.ts)。
 * 失败 / 老 CLI 没有 `autoCompactThreshold` → 不发。渲染层那时显示「—」,不猜。
 */
export async function contextCeilingFromQuery(
  q: { getContextUsage(opts?: { detail?: 'summary' | 'full' }): Promise<unknown> },
  runId: string
): Promise<AgentEvent[]> {
  try {
    const ev = toContextCeiling(await q.getContextUsage({ detail: 'summary' }), runId)
    return ev ? [ev] : []
  } catch {
    return []
  }
}

/** {@link contextCeilingFromQuery} 的纯函数那半:回包 → 事件,读不出来 → null。 */
export function toContextCeiling(raw: unknown, runId: string): AgentEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as { maxTokens?: unknown; autoCompactThreshold?: unknown; isAutoCompactEnabled?: unknown }
  const pos = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)
  // 「开没开」认不出就不发 —— 拿 maxTokens 冒充开着时的天花板会低报。
  if (typeof r.isAutoCompactEnabled !== 'boolean') return null
  const ceiling = r.isAutoCompactEnabled ? pos(r.autoCompactThreshold) : pos(r.maxTokens)
  return ceiling ? { kind: 'context-ceiling', runId, ceiling, autoCompact: r.isAutoCompactEnabled } : null
}

/** `prompt-suggestion` 的长度封顶(字符)。见 translateSdkMessage 里那一支。 */
export const PROMPT_SUGGESTION_MAX = 300

/**
 * Translate one `SDKMessage` into zero or more friendly wire events.
 * (M1-BACKLOG B4: a `result` is only `ok` when its subtype is `success`.)
 */
export function translateSdkMessage(message: SDKMessage, ctx: TranslateCtx): AgentEvent[] {
  const { runId, toolLabels } = ctx

  /**
   * 这条消息是不是**子代理内部**产生的(设计文档 §7 A′ 批)。
   *
   * SDK 原话:`parent_tool_use_id` is non-null when the message was produced inside a
   * subagent started by that tool_use —— 值就是派出它的那次 `Task`/`Agent` 调用的 id,
   * 和 Selena 主线上那张工具卡的 `toolUseId` 是同一个。
   *
   * ⚠️ 这个字段在 `assistant` / `user` / `stream_event` / `tool_progress` 上**一直都在**,
   * 而接收侧此前一次都没读过。后果不是"少了个功能"而是一条既有的串味:`forwardSubagentText`
   * 关着的时候 SDK 仍然会转发子代理的 `tool_use`/`tool_result`(它只压住 text/thinking),
   * 于是子代理内部的每一次工具调用都被当成主线调用,平铺进了主时间线;子代理里的 TodoWrite /
   * TaskCreate 还会顺手改掉**主线**那块待办面板。下面几处分流同时把这条堵上。
   */
  const parentToolUseId = ((): string => {
    const p = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id
    return typeof p === 'string' && p ? p : ''
  })()

  // 「猜你下一句」(`promptSuggestions: true`)。每轮最多一条、在 result 之后到(sdk.d.ts)。
  // 只做两件清洗:去首尾空白(空的不发),封顶长度 —— 它要原样摆进输入框当灰字,一大段
  // 塞进去既读不了,Tab 一下又会整段落进框里。正常长度是一句话,封顶只防异常。
  if (message.type === 'prompt_suggestion') {
    const text = typeof message.suggestion === 'string' ? message.suggestion.trim() : ''
    return text ? [{ kind: 'prompt-suggestion', runId, text: text.length > PROMPT_SUGGESTION_MAX ? text.slice(0, PROMPT_SUGGESTION_MAX) : text }] : []
  }

  if (message.type === 'system' && message.subtype === 'init') {
    // E17: carry the init facts the「技术信息」panel surfaces. Plain strings only.
    const meta = {
      apiKeySource: String(message.apiKeySource ?? ''),
      model: String(message.model ?? ''),
      cwd: String(message.cwd ?? ''),
      claudeCodeVersion: String((message as { claude_code_version?: unknown }).claude_code_version ?? ''),
      permissionMode: String(message.permissionMode ?? '')
    }
    if (meta.model) ctx.stream.mainModel = meta.model
    // 输入框 `/` 菜单的第一口数据。⚠️ `init` 的 `slash_commands` 只是**一串名字**
    // (`sdk.d.ts:5100` 是 `string[]`),没有描述、没有参数提示 —— 带描述的那份要单独问
    // `q.supportedCommands()`,见 {@link commandsFromQuery}。这里先把名字发出去是为了
    // **菜单立刻可用**:控制通道那一问是异步的,而用户按下 `/` 可能就在下一帧。
    const terminal = new Set(
      (message as { terminal_slash_commands?: unknown }).terminal_slash_commands instanceof Array
        ? ((message as { terminal_slash_commands: unknown[] }).terminal_slash_commands.filter(
            (n): n is string => typeof n === 'string'
          ) as string[])
        : []
    )
    // 会话级的记忆:`commands_changed` 那条推送**不带**这几样(`sdk.d.ts:3385` 只有
    // `commands`),而 `/exit`、`/statusline` 这类是否绑终端不会中途改变 —— 开场记下来,
    // 后面每次替换都按它重新贴标。不记的话,一次中途推送就会把 `/exit` 放回菜单。
    ctx.slash.terminal = terminal
    // 来源标签的两样依据(见 SlashCommandInfo.source)。同理:只有开场这一条消息说得出。
    // ⚠️ 技能清单**会**中途变(AI 干到某个子目录才发现新技能,那正是 commands_changed 的
    //    由来),但那条推送不重报 `skills` —— 所以新发现的技能这一段会话里标不出「技能」,
    //    只能不标。标错比不标坏,这里的取舍和 `source` 字段头注是同一条。
    ctx.slash.skills = new Set(
      Array.isArray((message as { skills?: unknown }).skills)
        ? ((message as { skills: unknown[] }).skills.filter((s): s is string => typeof s === 'string' && !!s))
        : []
    )
    ctx.slash.plugins = Array.isArray((message as { plugins?: unknown }).plugins)
      ? ((message as { plugins: unknown[] }).plugins
          .map((p) => (p && typeof p === 'object' ? String((p as { name?: unknown }).name ?? '') : ''))
          .filter((n) => !!n))
      : []
    const names = Array.isArray(message.slash_commands)
      ? message.slash_commands.filter((n): n is string => typeof n === 'string' && !!n)
      : []
    // 进程的第一条 init 才算"CLI 进程(重)启"—— 后台电平清零只能挂在这一条上(见 agent-events
    // 的 `session.procStart`)。之后每一轮的 init 都是同一个进程,后台活还在跑。
    const procStart = !ctx.stream.initSeen
    ctx.stream.initSeen = true
    return [
      { kind: 'session', runId, sessionId: message.session_id, meta, procStart },
      // ⚠️ 一条都没有就**不发这条事件**,而不是发一个空清单。渲染层把"没收到过"
      // (`tab.commands === undefined`)和"引擎报了一份空的"(`[]`)分开对待:只有前者才走
      // 冷启动兜底那一路。老 CLI 不带 `slash_commands` 字段,发个空清单等于告诉界面
      // "这台引擎没有任何命令" —— 于是兜底被关掉,菜单永远是空的。
      ...(names.length
        ? [
            {
              kind: 'commands' as const,
              runId,
              commands: dedupeSlashCommands(names.map((name) => toCommandInfo({ name, description: '', argumentHint: '' }, ctx.slash)))
            }
          ]
        : [])
    ]
  }

  if (message.type === 'system' && message.subtype === 'commands_changed') {
    // 中途变化(技能是"AI 干到某个子目录才发现"的)。SDK 原话是整体替换,这里照办。
    // 这一条**带描述**,所以它顺带把开场那份只有名字的清单升级了。
    return [
      {
        kind: 'commands',
        runId,
        commands: dedupeSlashCommands((message.commands ?? []).map((c) => toCommandInfo(c, ctx.slash)))
      }
    ]
  }

  if (message.type === 'system' && message.subtype === 'session_state_changed') {
    return [{ kind: 'busy', runId, busy: message.state !== 'idle' }]
  }

  // A model request is starting (fires ~0.3s after send / after each tool result, while
  // message_start — the first byte — can lag 3-6s behind). Open the「思考中…」node NOW:
  // that first-byte wait is exactly when the model reasons server-side, and it's when the
  // user stares at an otherwise-empty timeline. If the request then streams a real
  // thinking block, its thinking-start dedupes into this node; if it has none, the first
  // text/tool block seals the node into「思考了 Ns」(renderer side).
  if (message.type === 'system' && (message as { subtype?: string }).subtype === 'status') {
    const status = (message as { status?: unknown }).status
    // Compaction completion signal. A manual /compact finishes via this status message
    // (compact_result), NOT necessarily a compact_boundary — clear `busy` here too so the
    // composer doesn't stay stuck "思考中" forever. On failure, say so plainly.
    const compactResult = (message as { compact_result?: unknown }).compact_result
    if (compactResult === 'success' || compactResult === 'failed') {
      // Success notice is emitted by the compact_boundary handler; here we just guarantee
      // `busy` clears (safety net if no boundary fires). Failure has no boundary, so speak up.
      //
      // ⚠️ `reason:'compact'` 不能省。**自动压缩发生在一轮中间**,这一下清 busy 只是为了让
      // 输入框别卡着(手动 `/compact` 没有后续 result,不清就永远转圈);它**不是**一轮的终点。
      // 不打这个标的话,渲染层会在这儿落一张「本轮小结」卡、再弹一条「任务完成」——而她马上
      // 就接着干了(2026-08-17 用户实测截图)。判据的另一头在 chat-log.ts 的 busy 分支。
      // `compacting:false` 必须排在 busy 前面:agent.ts 收到它会把首响应看门狗**重新上弦**
      // (压缩之后这一轮可能还要接着跑),而紧随其后的 busy:false 又把它摘掉 —— 手动 `/compact`
      // 到此为止,不该再等一个永远不会来的回应。顺序反了就会在手动整理之后凭空多一条误报。
      // `ok` 只在失败时打上(缺席 = 成功)。它管两件事:失败那次的耗时不记进"压一次要多久"
      // 的历史(agent.ts 的 emit),以及收工时不把进度条推满 100%(App.tsx)——见 agent-events。
      const events: AgentEvent[] = [
        { kind: 'compacting', runId, active: false, ...(compactResult === 'failed' ? { ok: false } : {}) },
        { kind: 'busy', runId, busy: false, reason: 'compact' }
      ]
      if (compactResult === 'failed') {
        // 原文带出来(截断到一行)。「这次整理没成功」是句安慰话,排错时一个字都用不上 ——
        // 而 `compact_error` 正是 CLI 唯一说明白为什么的地方(模型策略不允许、被 PreCompact
        // hook 挡了、上下文超限……见 CLI 里那组 "Compaction unavailable/blocked" 串)。
        const err = (message as { compact_error?: unknown }).compact_error
        const oneLine = typeof err === 'string' ? err.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
        const detail = oneLine ? `(${oneLine})` : ''
        events.unshift({ kind: 'notice', runId, level: 'warn', text: `这次整理没成功,我们照常继续。${detail}` })
      }
      return events
    }
    // 整理记忆开跑。**只有这一条**告诉外面"接下来这几十秒里没有消息是正常的"——
    // 压缩期间 SDK 一条都不发,而 150K 窗口压一次实测能跑过一分钟(理由与后果见
    // shared/agent-events 的 `compacting`)。
    if (status === 'compacting') return [{ kind: 'compacting', runId, active: true }]
    if (status === 'requesting') return [{ kind: 'thinking-start', runId }]
    return []
  }

  // Live thinking-token counter: during extended thinking Claude Code streams
  // `system`/`thinking_tokens` messages (~1.5s apart) carrying a growing *estimated*
  // thinking-token count — the raw thinking text stays hidden, but this number ticks up
  // in real time (verified empirically). We feed it into `thinkingLive` (the in-progress
  // request's thinking count); the exact value from `message_delta` reconciles it, and
  // `message_start` banks it into `thinkingDone` for the next request in a tool loop.
  if (message.type === 'system' && (message as { subtype?: string }).subtype === 'thinking_tokens') {
    const est = (message as { estimated_tokens?: unknown }).estimated_tokens
    if (typeof est === 'number') {
      ctx.usage.thinkingLive = est
      return [liveUsage(runId, ctx)]
    }
    return []
  }

  // ①: the SDK compacted the conversation because context was filling up (or the user
  // invoked it). This otherwise happens SILENTLY — the user just sees the AI seem to
  // "forget" earlier details. Surface a plain-language notice so it's understood, not
  // mysterious. `trigger: 'auto'` is the silent case; 'manual' is a user-invoked compact.
  if (message.type === 'system' && (message as { subtype?: string }).subtype === 'compact_boundary') {
    const meta = (message as { compact_metadata?: { trigger?: unknown } }).compact_metadata
    const manual = meta?.trigger === 'manual'
    // 压缩前的轮中读数作废(同下面 `compacted` 让渲染层丢掉旧读数):不清的话压缩后、下一个
    // message_start 之前的任何 live 帧都会把压缩前那个接近 100% 的数原样带回去。
    ctx.usage.liveContext = undefined
    const events: AgentEvent[] = [
      // 进度条收工。**放在最前面**,而且不能只靠上面 compact_result 那一路:两条消息谁先到
      // 没有保证(自动压缩这一路实测只有 boundary),少了这条就会留一根卡在 95% 的条子。
      // 重复收工是幂等的(渲染层只是把 compactingSince 置空)。
      { kind: 'compacting', runId, active: false },
      {
        kind: 'notice',
        runId,
        level: 'info',
        text: manual
          ? '已整理好这个对话的记忆,保留了要点,我们继续。'
          : '这个对话有点长了,我整理了一下记忆(保留了要点),我们继续。'
      },
      // Drop the stale pre-compact context reading so the memory gauge (③) reflects the new,
      // smaller post-compact size instead of showing a false "still ~full" right after 整理.
      { kind: 'compacted', runId }
    ]
    // A manual /compact is a slash command with NO following `result` message, so the turn's
    // `busy` would never clear → the composer stays "running" and the 整理记忆 button stays
    // disabled ("点不动"). Clear it here. Auto-compaction happens mid-turn and IS followed by
    // a result, so leave its busy state alone.
    //
    // 同样带 `reason:'compact'`:整理记忆**不是一件办完的活**,不该报「任务完成」。手动这条
    // 平时躲过一劫只是因为 turnEndNotice 要"你当时没看到"才记(人刚敲完命令、还在屏幕前),
    // 但上下文很大时整理本身能跑过 30 秒,那条 LONG_TURN_MS 一样会把它记成一次完成。
    if (manual) events.push({ kind: 'busy', runId, busy: false, reason: 'compact' })
    return events
  }

  // S6: a checkpoint — files were persisted after a turn. Its `uuid` is the user-message
  // id to pass to rewindFiles(). Surface it as a restore point in the UI.
  if (message.type === 'system' && (message as { subtype?: string }).subtype === 'files_persisted') {
    const m = message as { uuid?: unknown; files?: unknown }
    const uuid = typeof m.uuid === 'string' ? m.uuid : ''
    // SDK 给的是 `{ filename, file_id }[]`(sdk.d.ts:3868)。D 组只要 filename ——
    // file_id 是检查点内部的键,渲染层拿它没用,而它跟着 IPC 和聊天记录一路存下去。
    // 也认裸字符串:这个字段的形状是 CLI 那边的实现细节,换个版本变回字符串数组的话,
    // 不认就会静默地把整份名单丢掉(fileCount 照样对,于是没人发现)。
    const files = Array.isArray(m.files)
      ? m.files
          .map((f) => (typeof f === 'string' ? f : f && typeof f === 'object' ? (f as { filename?: unknown }).filename : undefined))
          .filter((n): n is string => typeof n === 'string' && n.length > 0)
          // 一轮几百个文件的情形是有的(跑一次格式化)。列表本来就不该摊那么长,
          // 而这个数组会进持久化的聊天记录 —— 在这儿封顶,别让它随会话一起长。
          .slice(0, CHECKPOINT_FILES_CAP)
      : []
    const fileCount = Array.isArray(m.files) ? m.files.length : 0
    if (uuid && fileCount > 0) return [{ kind: 'checkpoint', runId, uuid, fileCount, files }]
    return []
  }

  // ── 磁盘满,会话记录没写进去(SDK 0.3.322 起,2026-11-11 补)─────────────────────
  // (判别函数和 detail 前缀在文件末尾:isWritesLostNotice / WRITES_LOST_DETAIL_PREFIX。)
  // 病:CLI 往 transcript(~/.claude/projects/…/<sid>.jsonl)追加失败时**照常回 success**,界面上
  // 一切正常,几天后 resume 才发现对话少了一截 —— 正是「静默假成功」。这台节点真被 vitest 残留
  // 撑到过 98%(vitest-tmp-dirs-fill-disk)。
  //
  // ⚠️ 这条消息**只在 CLI 以退出码 0 自己退出时**发,每个进程最多一条,所以它到得**晚**:写失败
  //    发生在中途,消息要等进程退出才来。实测(2026-11-11,transcript 换成指向 /dev/full 的符号链接):
  //      · 关 stdin → 0.9 秒后退出码 0,这条在 stdout 上;
  //      · 直接对 CLI 发 SIGTERM → 退出码 143,一个字都没有;
  //      · **但 Selena 的 `end()` 不是后者**:SDK 的 abort 先关 stdin、等 2 秒(sdk.mjs 的 `jXe=2000`)
  //        才 SIGTERM,空闲的 CLI 0.9 秒就自己退了 —— 真 SDK 跑过,abort 那一路照样收得到这条,
  //        然后迭代器才抛 "Operation aborted"。正在跑一轮时 abort 则 2 秒内退不掉,收不到(认了)。
  //    所以"到的时候标签往往已经关了"才是要处理的事,见 isWritesLostNotice 的两个调用点。
  //
  // 文档原话「More codes may be added」「More values may be added」:认不出的 code / lost 值
  // 不能吞掉,原样落进人话里 —— 这条消息的全部意义就是别再沉默。
  if (message.type === 'system' && (message as { subtype?: string }).subtype === 'session_writes_lost') {
    const m = message as { error_code?: unknown; lost?: unknown; transcript_session_ids?: unknown }
    const code = typeof m.error_code === 'string' ? m.error_code : ''
    const lost = Array.isArray(m.lost) ? m.lost.filter((x): x is string => typeof x === 'string') : []
    const sids = Array.isArray(m.transcript_session_ids) ? m.transcript_session_ids.filter((x): x is string => typeof x === 'string') : []
    const why = code === 'ENOSPC' ? '磁盘满了' : code === 'EDQUOT' ? '磁盘配额用完了' : `磁盘写入失败(${code || '原因不明'})`
    const what: string[] = []
    if (lost.includes('transcript')) what.push('这段对话的会话记录有一部分没存下来,之后接着这段对话聊时前面可能缺一截')
    if (lost.includes('global_config')) what.push('Claude Code 的全局配置(~/.claude.json)这次的改动没存上')
    const other = lost.filter((x) => x !== 'transcript' && x !== 'global_config')
    if (other.length > 0 || what.length === 0) what.push(`有东西没存上(${other.join('、') || '没说是什么'})`)
    return [
      {
        kind: 'notice',
        runId,
        level: 'error',
        // ⚠️ 纯文本(同 api_retry):notice 在渲染层是 `{item.text}` 直出。
        // 「运行 Claude Code 的那台机器」而不是「这台」:远程项目写盘的是执行节点,不是这台 mac。
        text: `运行 Claude Code 的那台机器${why}:${what.join(';')}。先腾出磁盘空间,不然后面的对话还会接着丢。`,
        // 前缀是 isWritesLostNotice 的判据(会话拆掉后改发系统通知靠它认),别改措辞。
        detail: `${WRITES_LOST_DETAIL_PREFIX}error_code=${code || '(无)'} lost=${lost.join(',') || '(无)'}${sids.length > 0 ? ` sessions=${sids.join(',')}` : ''}`
      }
    ]
  }

  // 设计文档 §1.2/C 批:模型拒答之后 SDK 换了个模型静默重试一次。这是一个
  // **正确性**问题,不只是可观测性——SDK 原话:"Emitted AFTER the retraction, so this is a
  // resolution-time eviction signal: remove these messages from transcript state on receipt"。
  // 不接的话,被拒答那半句还留在界面上,新答案又追加在后面,看起来像她自己重复了一遍。
  // `retracted_message_uuids` 是**收尾时的完整审计记录**——跟 assistant.supersedes(见下方
  // `message.type === 'assistant'` 分支)描述的是同一批 uuid,SDK 原话两者"幂等"(找不到/已经
  // 撤过的 uuid 是空操作),所以这里放心再撤一遍,不会撤重。
  //
  // model_refusal_no_fallback 没有 retracted_message_uuids 字段(没有可降级的目标可重试,
  // 没有"换个答案"这回事,自然没有要撤的旧消息)——刻意不处理,不在 C 批范围内。
  if (message.type === 'system' && (message as { subtype?: string }).subtype === 'model_refusal_fallback') {
    const m = message as { retracted_message_uuids?: unknown; fallback_model?: unknown }
    const uuids = Array.isArray(m.retracted_message_uuids) ? m.retracted_message_uuids.filter((u): u is string => typeof u === 'string') : []
    const events: AgentEvent[] = []
    if (uuids.length > 0) events.push({ kind: 'retract', runId, uuids })
    // 一句旁白,别让用户以为屏幕上的内容凭空消失了——原答案被拒答之后已经换模型重新问过。
    const fallback = typeof m.fallback_model === 'string' ? m.fallback_model : ''
    events.push({ kind: 'notice', runId, level: 'info', text: fallback ? `模型拒答了这次请求,已经换成 ${fallback} 重新问了一次。` : '模型拒答了这次请求,已经换个模型重新问了一次。' })
    return events
  }

  // ── API 层重试(2026-09-10 补)──────────────────────────────────────────────────
  // 病:`agent-stall.ts` 的立论是「CLI 会**活着静默重试**:不吐消息、不退出、stderr 一个字
  // 不写」。对现在这版 SDK **已经不成立** —— 每次重试它都发一条带类型的 `api_retry`
  // (SDKAPIRetryMessage,在 SDKMessage 联合里),而这里此前一条都没接。代价是所有"连不上"
  // 的形态都只能等首响应看门狗那句**猜测**,包括压根不是网络问题的账单/权限/模型不存在。
  //
  // ⓘ 这条同时**关掉那句猜测**:`notice` 在 isSubstantiveEvent 里算实质事件,于是 stallAction
  //   返回 'clear'(见 agent-stall.ts)。真话已经说了,后面再补一句猜的就是废话 —— 这不是
  //   巧合,是这里选 `notice`(而不是新造一种事件)的**理由**。
  //
  // ⚠️ 只在**错误类型变化**时说话(同下面 rate_limit_event 那条的纪律):`max_retries` 能到
  //    10,一串 529 会刷十行一模一样的话。清标志的地方在 `message_start` 那支 —— 一个请求
  //    终于通了,之后再卡住该重新说。**不能**改成按轮清:一轮里有好几个请求(工具循环每迭代
  //    一次就是一个),按轮清的话同一轮里第二次卡死就没人说话了。
  if (message.type === 'system' && (message as { subtype?: string }).subtype === 'api_retry') {
    const m = message as { attempt?: unknown; max_retries?: unknown; retry_delay_ms?: unknown; error_status?: unknown; error?: unknown }
    const err = typeof m.error === 'string' ? m.error : 'unknown'
    if (err === ctx.stream.lastRetryError) return []
    ctx.stream.lastRetryError = err
    const known = retryReason(err, ctx.gatewayBaseUrl)
    // `error_status` 为 null = 连接层错误(超时 / DNS / TLS),请求**根本没送到服务器**
    // (SDK 文档原话)。这是「可能是网络不通」那句猜测**唯一真正成立**的场景 —— 拿到这一格
    // 就能确定地说出来,而不是每次都猜。有 HTTP 状态码就说明服务器答了,那就不是网络的事。
    const reachedServer = typeof m.error_status === 'number'
    const reason = !reachedServer && (err === 'unknown' || err === 'server_error') ? '请求没送到服务器(连接超时或网络不通)' : (known?.text ?? '请求失败了(说不清原因)')
    const attempt = typeof m.attempt === 'number' ? m.attempt : 0
    const max = typeof m.max_retries === 'number' ? m.max_retries : 0
    const delayMs = typeof m.retry_delay_ms === 'number' ? m.retry_delay_ms : 0
    // 这两个数字回答的正是用户此刻唯一想问的「我该等,还是该点停止」。
    const nth = attempt > 0 && max > 0 ? `第 ${attempt}/${max} 次` : ''
    const wait = delayMs > 0 ? `约 ${Math.max(1, Math.round(delayMs / 1000))} 秒后` : ''
    const bracket = [nth, wait].filter(Boolean).join(',')
    const act = known?.act ?? ''
    // 请求根本没到服务器、且这段会话配的是自建网关(有 baseUrl)时,把地址和「测试连接」
    // 一起报出来——不然"连不上"三个字不说是哪个地址连不上,用户没处下手(这条曾经是首响应
    // 看门狗那句话的一部分,2026-09-10 那次改动把"连不上"的判定挪到这里之后漏带了,直到
    // e2e check 7 发现看门狗那句话在有重试时压根不会触发,才补回来)。
    const addrHint = !reachedServer && ctx.gatewayBaseUrl ? `你在「设置 → 模型」里把服务地址设成了 ${ctx.gatewayBaseUrl}——先确认这个地址能访问(设置里有「测试连接」)。` : ''
    const events: AgentEvent[] = [
      {
        kind: 'notice',
        runId,
        // 能动手修的算 error(要抓住眼睛),等就完了的算 warn。
        level: act ? 'error' : 'warn',
        // ⚠️ 纯文本,不能写 markdown:notice 在渲染层是 `{item.text}` 直出(App.tsx 的
        //    'notice' 分支),星号会原样露在脸上。
        text: `${reason}。正在自动重试${bracket ? `(${bracket})` : ''}。${addrHint}${act}`,
        // 机器串折在「详情」里 —— 人话独占一行(见 agent-events 上 `detail` 那段的分工)。
        detail: `api_retry error=${err} http=${reachedServer ? String(m.error_status) : '(无响应)'} attempt=${attempt}/${max} delay=${delayMs}ms`
      }
    ]
    if (RETRY_AUTH_ERRORS.has(err) && !ctx.gatewayBaseUrl) events.push({ kind: 'auth-required', runId })
    return events
  }

  // Plan-usage rate limit. `rate_limit_event` fires on every turn (usually status
  // 'allowed'), so we stay silent unless the status turns non-normal — and only on the
  // edge into a new status, so a standing warning doesn't repeat each turn.
  //
  // ⚠️ 顶层那一组字段(status / rateLimitType / utilization)只描述**一个**窗口:CLI 按
  // five_hour → seven_day → seven_day_overage_included 的顺序挑第一个越过阈值的(0.3.332 的 `Ci`)。
  // 全量周额度和 Fable 周额度同时越线时,顶层永远是 seven_day,Fable 那份从来轮不到。
  // 每个窗口各自的读数在 `unifiedWindows` 里(sdk.d.ts 没声明,CLI 的 schema 标 @internal),
  // 所以顶层说完它那一句之后,再按窗口逐个补:见下面 {@link rateWindowNotices}。
  if (message.type === 'rate_limit_event') {
    const info = (message as { rate_limit_info?: Record<string, unknown> }).rate_limit_info
    const status = info && typeof info.status === 'string' ? info.status : 'allowed'
    const resetsAt = info && typeof info.resetsAt === 'number' ? (info.resetsAt as number) : 0
    const rlType = info && typeof info.rateLimitType === 'string' ? (info.rateLimitType as string) : ''
    // 边沿键带上窗口:状态没变、但越线的窗口从全量换成了 5 小时,也是一句新话。
    const edge = `${status}|${rlType}`
    const changed = edge !== ctx.stream.lastRateStatus
    ctx.stream.lastRateStatus = edge
    // 撞墙的结构化信号(main/limit-resume.ts 据此停车、到点续跑)。⚠️ **不走上面那道边沿闸**:
    // 到点续跑那一句如果又被拒(服务端的 resetsAt 偶尔偏早),状态还是 rejected、和上一次没变,
    // 走边沿闸就一声不吭 —— 停车表收不到第二次信号,这段任务就永远停在那儿了。
    // 只认 SDK 枚举里的 'rejected'(sdk.d.ts 的 SDKRateLimitInfo;2026-11-14 / 11-28 的真实
    // jsonl 样本也是这个值),不吃下面那条宽口径正则:那条只决定一句话的轻重,这条决定会不会
    // 几小时后替人自动发一句话。
    const limitEv: AgentEvent[] = status === 'rejected' && rlType && resetsAt > 0 ? [{ kind: 'rate-limited', runId, window: rlType, resetsAt }] : []
    if (limitEv.length > 0) ctx.stream.lastRejected = { window: rlType, resetsAt }
    else if (status === 'allowed') ctx.stream.lastRejected = undefined
    const out: AgentEvent[] = [...limitEv]
    const topSpoke = status !== 'allowed' && changed
    if (topSpoke) {
      const surpassed = info && typeof info.surpassedThreshold === 'number' ? (info.surpassedThreshold as number) : undefined
      const util = info && typeof info.utilization === 'number' ? (info.utilization as number) : undefined
      out.push(rateNotice(runId, ctx, { source: 'top', status, window: rlType, utilization: util, surpassedThreshold: surpassed, resetsAt }))
    }
    out.push(...rateWindowNotices(runId, ctx, info, topSpoke ? rlType : undefined))
    return out
  }

  // C1: partial stream events (includePartialMessages). Drive live token-by-token
  // text/thinking and a live token counter. The full `assistant`/`result` messages
  // below still arrive and are authoritative — the renderer reconciles the streamed
  // bubble against them. Access defensively: partial shapes drift across versions.
  if ((message as { type?: string }).type === 'stream_event') {
    // 子代理的流式帧**整条丢掉**(A′ 批最要紧的一条护栏)。这里不做"转成嵌套的流式"是三条
    // 独立的理由,任一条都足够:
    //  · `assistant-delta` / `thinking-delta` 在渲染层的语义是"往**主线**那个正在流的气泡里
    //    追字"——子代理的 delta 走这条路,屏幕上就是子代理说的话一个字一个字长在主气泡里。
    //  · `ctx.stream.thinkingOpen` 是**单个**布尔,靠"同一时刻只有一个 thinking 块开着"成立。
    //    子代理和主线是两条并行的对话,各自开合会把这个标志配对错乱,主线的「思考中…」节点
    //    就再也关不上。
    //  · `message_start` / `message_delta` 会把 `ctx.usage.liveOutput` 冲成子代理这一请求的
    //    计数,状态栏那个"本轮生成了多少 token"当场跳水。
    // 代价:嵌套区里的子代理正文不是逐字流式的,要等它那条完整 `assistant` 消息到齐才出现。
    // 这是刻意的取舍——嵌套区本来就是摘要级呈现,不值得为它把主线三处状态机改成多路。
    if (parentToolUseId) return []
    const ev = (message as { event?: unknown }).event as
      | {
          type?: string
          delta?: { type?: string; text?: unknown; thinking?: unknown }
          content_block?: { type?: string }
          message?: { usage?: Record<string, unknown> }
          usage?: Record<string, unknown>
        }
      | undefined
    if (!ev || typeof ev !== 'object') return []
    // A `thinking` content block opening/closing bounds the reasoning phase precisely —
    // open a live「思考中…」node on start, seal it to「思考了 Ns」on stop. Blocks never
    // interleave (one is open at a time), so a single `thinkingOpen` flag pairs them.
    // text 块开头的废字(空白 / U+FFFD)先扣着,等到第一个有效字再连同它一起放出去;整块到
    // stop 都没等到 = 整块是废字,扣着的直接扔。不扣的话那个 `\uFFFD` 已经流进一个新气泡,定稿那
    // 头再怎么不发 assistant-text 也收不回来(见 isBlankText)。
    // 只在亲眼见过 text 块 start 时才扣 —— 没见过就照旧逐字放,不赌 partial 帧的形状。
    if (ev.type === 'content_block_start') {
      ctx.stream.textHold = ev.content_block?.type === 'text' ? '' : undefined
    }
    if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
      ctx.stream.thinkingOpen = true
      return [{ kind: 'thinking-start', runId }]
    }
    if (ev.type === 'content_block_stop' && ctx.stream.textHold !== undefined) {
      ctx.stream.textHold = undefined
      return []
    }
    if (ev.type === 'content_block_stop' && ctx.stream.thinkingOpen) {
      ctx.stream.thinkingOpen = false
      return [{ kind: 'thinking-stop', runId }]
    }
    if (ev.type === 'content_block_delta' && ev.delta) {
      if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string' && ev.delta.text) {
        const held = ctx.stream.textHold
        if (held === undefined) return [{ kind: 'assistant-delta', runId, text: ev.delta.text }]
        const text = held + ev.delta.text
        if (isBlankText(text)) {
          ctx.stream.textHold = text
          return []
        }
        ctx.stream.textHold = undefined
        return [{ kind: 'assistant-delta', runId, text }]
      }
      if (ev.delta.type === 'thinking_delta' && typeof ev.delta.thinking === 'string' && ev.delta.thinking) {
        return [{ kind: 'thinking-delta', runId, text: ev.delta.thinking }]
      }
      return []
    }
    const usageNum = (u: Record<string, unknown> | undefined, k: string): number =>
      u && typeof u[k] === 'number' ? (u[k] as number) : 0
    // thinking_tokens lives nested under output_tokens_details (only present on message_delta).
    const thinkingNum = (u: Record<string, unknown> | undefined): number => {
      const d = u?.['output_tokens_details']
      return d && typeof d === 'object' ? usageNum(d as Record<string, unknown>, 'thinking_tokens') : 0
    }
    // Claude-Code-style progress counter: show the output tokens generated so far this
    // turn. A turn can span several model requests (tool loops), so each `message_start`
    // banks the previous request's output and starts a fresh cumulative count; the
    // server streams the growing `output_tokens` via `message_delta`.
    if (ev.type === 'message_start') {
      ctx.usage.liveOutputDone += ctx.usage.liveOutput
      ctx.usage.liveOutput = usageNum(ev.message?.usage, 'output_tokens')
      // Bank the previous request's thinking tokens; a fresh request starts at 0
      // (message_start carries no thinking breakdown — it arrives at message_delta).
      ctx.usage.thinkingDone += ctx.usage.thinkingLive
      ctx.usage.thinkingLive = thinkingNum(ev.message?.usage)
      // ③ 这个请求的输入侧 = 模型此刻看到的整段上下文,口径同 result 帧取 iterations 末条那三项。
      // 子代理的 stream_event 在上面已整条丢掉,所以这里只会是主线 —— 子代理跑在自己的窗口里,
      // 它的输入量混进来条子会虚高。
      const reqCtx =
        usageNum(ev.message?.usage, 'input_tokens') +
        usageNum(ev.message?.usage, 'cache_creation_input_tokens') +
        usageNum(ev.message?.usage, 'cache_read_input_tokens')
      if (reqCtx > 0) ctx.usage.liveContext = reqCtx
      // 首字节到了 = 这个请求**终于通了**,重试那一串到此结束。清掉"上次报的是哪种错",
      // 好让**下一个**请求卡住时重新说一次(见上面 api_retry 那支的 ⚠️:一轮里有好几个请求)。
      ctx.stream.lastRetryError = undefined
      const answering = (ev.message as { model?: unknown } | undefined)?.model
      return [{ ...liveUsage(runId, ctx), ...(typeof answering === 'string' && answering ? { model: answering } : {}) }]
    }
    if (ev.type === 'message_delta' && ev.usage) {
      // Cumulative output-so-far + thinking-so-far for the in-progress request.
      ctx.usage.liveOutput = usageNum(ev.usage, 'output_tokens')
      ctx.usage.thinkingLive = thinkingNum(ev.usage)
      return [liveUsage(runId, ctx)]
    }
    return []
  }

  // 子代理说的话 / 它自己调的工具(§7 A′)。**排在主线 assistant 分支之前**,整段独立:
  // 主线那段牵着流式气泡的收敛、拒答撤回、待办面板、检查点 uuid 好几套状态,子代理的消息
  // 一条都不该碰它们。分流之后顺带修掉两处既有串味:
  //  · 子代理内部的工具调用不再平铺进主时间线(它们现在挂到派出它的那张卡下面);
  //  · 子代理里的 TodoWrite / TaskCreate 不再改写**主线**那块待办面板(下面不碰 ctx.tasks)。
  if (message.type === 'assistant' && parentToolUseId) {
    const out: AgentEvent[] = []
    for (const block of message.message.content) {
      if (block.type === 'text') {
        const text = block.text.trim()
        if (!isBlankText(text)) out.push({ kind: 'subagent', runId, parentToolUseId, entry: { kind: 'text', text: capText(text, SUBAGENT_TEXT_CAP) } })
      } else if (block.type === 'tool_use') {
        const input = (block.input ?? {}) as Record<string, unknown>
        const desc = describeToolCall(block.name, input, ctx.gate)
        // 照样登记标签:下面那条 tool_result(同样带 parent_tool_use_id)要靠它拼出「… ✓」。
        toolLabels.set(block.id, { title: desc.title, name: block.name })
        out.push({ kind: 'subagent', runId, parentToolUseId, entry: { kind: 'tool', toolUseId: block.id, label: `${desc.title}…` } })
      } else if ((block as { type: string }).type === 'thinking') {
        const thought = (block as { thinking?: unknown }).thinking
        if (typeof thought === 'string' && thought.trim())
          out.push({ kind: 'subagent', runId, parentToolUseId, entry: { kind: 'thinking', text: capText(thought.trim(), SUBAGENT_TEXT_CAP) } })
      }
    }
    return out
  }

  // 子代理内部工具的结果(§7 A′)——同上,排在主线 user 分支之前。
  if (message.type === 'user' && parentToolUseId) {
    const content = message.message.content
    if (!Array.isArray(content)) return []
    const out: AgentEvent[] = []
    for (const block of content) {
      if (block && typeof block === 'object' && (block as { type?: string }).type === 'tool_result') {
        const id = String((block as { tool_use_id?: unknown }).tool_use_id ?? '')
        const isError = (block as { is_error?: unknown }).is_error === true
        const label = toolLabels.get(id)?.title ?? '操作'
        out.push({
          kind: 'subagent',
          runId,
          parentToolUseId,
          entry: { kind: 'tool', toolUseId: id, label: `${label} ${isError ? '✗' : '✓'}`, done: true, ...(isError ? { isError: true } : {}) }
        })
      }
    }
    return out
  }

  if (message.type === 'assistant') {
    const out: AgentEvent[] = []
    // 设计文档 §2/C 批:`supersedes` = 这条消息取代掉的旧消息 uuid ——
    // 拒答重试(refusal-fallback)的**实时**信号(SDK 原话:"Evict the named messages on
    // arrival and treat this frame as their canonical replacement")。跟上面
    // `model_refusal_fallback.retracted_message_uuids` 描述的是同一批 uuid、彼此幂等
    // (SDK 原话),两条哪条先到都不影响结果——这里排在 `out` 最前面,保证"先撤旧的、
    // 再补这条消息自己的新内容"这个顺序,不会出现新内容先画出来、旧内容才被撤掉的闪烁。
    const supersedes = (message as { supersedes?: unknown }).supersedes
    if (Array.isArray(supersedes) && supersedes.length > 0) {
      const uuids = supersedes.filter((u): u is string => typeof u === 'string')
      if (uuids.length > 0) out.push({ kind: 'retract', runId, uuids })
    }
    // 这条 SDK 消息自己的 uuid——贴在它产出的每个聊天项上(assistant-text/thinking/
    // tool 起手),好让**将来**别的消息把它列进自己的 `supersedes`/`retracted_message_uuids`
    // 时,渲染层知道该撤哪几项。一条消息可能有好几个 block,共用同一个 uuid
    // (`message.uuid` 是整条消息级别的字段,不是逐 block)。
    const uuid = typeof message.uuid === 'string' ? message.uuid : ''
    // ⚠️ 断流占位消息 —— 一轮**说到一半**断掉时,SDK 自己造一条 assistant 消息塞进来:
    //    `model: '<synthetic>'`、`error: <SDKAssistantMessageError>`,正文只有一句
    //    「API Error: The response stopped arriving. The response above may be incomplete.」。
    //
    //    它**不能**走下面那条 `assistant-text`:那条的语义是"权威版本盖掉流式气泡"(见紧接着
    //    的登录过期那段注释),而此刻气泡里装的是她**已经流出来、用户已经读到**的正文 ——
    //    `finalizeStream`(chat-log.ts:407)会倒着找到那个还在 streaming 的气泡,把整段正文
    //    换成这一行报错。2026-09-18 实测的原始现场(会话 f540b161 第 129→136 条):jsonl 里
    //    那一轮只剩 thinking 块(partial text 根本不落盘),屏幕上只剩这一行,而它自己那句
    //    "The response above may be incomplete" 指的东西正好被它吃掉了。
    //
    //    改走 notice:渲染层 'notice' 分支头一件事就是 `sealStreaming`(chat-log.ts:731),
    //    流出来的正文原样封口留在时间线上。Selena 存的是自己的冷底稿(ChatItem[]),不靠
    //    jsonl 恢复,所以只要不被盖掉,这段内容刷新后仍在。
    //
    //  · 判据是 `<synthetic>` **和**错误标志两个都成立,缺一不可:只看 `error` 会误伤真模型的
    //    消息(`max_output_tokens` 截断那种也带它,而那条的正文是真内容,吞掉就又丢一次);
    //    只看 `<synthetic>` 也不行 —— CLI 造的占位消息不止报错这一种。
    //  · `error` 是 SDK 的 typed 字段(`SDKAssistantMessage.error`),`isApiErrorMessage` 是
    //    落盘那一侧的老字段;两条取或,是为了不赌某个 SDK 版本只给其中一个。
    const apiErr = (message as { error?: unknown; isApiErrorMessage?: unknown }).error
    const errKind = typeof apiErr === 'string' ? apiErr : ''
    const truncated =
      message.message.model === '<synthetic>' &&
      (errKind !== '' || (message as { isApiErrorMessage?: unknown }).isApiErrorMessage === true)
    if (truncated) {
      const raw = message.message.content
        .map((b) => (b.type === 'text' ? b.text.trim() : ''))
        .filter(Boolean)
        .join(' ')
      // 归属账号对不上:请求根本没发,不能套下面那句「说到一半断了……上面可能不完整」。
      if (isOwnerBlocked(raw)) {
        out.push({ kind: 'notice', runId, level: 'error', text: OWNER_BLOCKED_TEXT, detail: raw })
        return out
      }
      const known = EDGE_BLOCKED_RE.test(raw) ? EDGE_BLOCKED : retryReason(errKind, ctx.gatewayBaseUrl)
      out.push({
        kind: 'notice',
        runId,
        level: 'error',
        // ⚠️ 纯文本,不能写 markdown(同 api_retry 那条的理由:渲染层 `{item.text}` 直出)。
        text: `这一轮说到一半断了${known ? `(${known.text})` : ''}。上面是断掉之前收到的,可能不完整。${known?.act ?? '说一声「继续」她就接着往下走。'}`,
        // 机器串折进「详情」—— 人话独占一行。
        detail: `assistant error=${errKind || '(未给)'} model=<synthetic>${raw ? ` raw=${raw}` : ''}`
      })
      if (RETRY_AUTH_ERRORS.has(errKind) && !ctx.gatewayBaseUrl) out.push({ kind: 'auth-required', runId })
      // 被额度掐断的这一轮也要交给停车(main/limit-resume.ts)。2026-12-11 03:42 Orbit 那段:
      // 主线说完「等子代理回报」收了尾,26 秒后**后台子代理**撞墙 —— 唯一那条 rate_limit_event
      // 到的时候主线是空闲的,停车按「空闲撞墙不算打断」扔了;紧接着子代理失败的通知把她叫醒,
      // 叫醒那一轮 0.3 秒就死在这条占位消息上,却没有第二条 rate_limit_event。没人停车,
      // 06:40 额度恢复了也没人接着跑。
      //  · `cutTurn`:这条消息本身就证明"有一轮正在跑、被掐了",停车别再去查 busy 电平 ——
      //    后台任务叫醒的那一轮不走 runTurn,电平上可能根本没有 `busy:true`。
      //  · resetsAt 只认还没过去的:过去的那个是上一窗口的旧账,拿它停车等于立刻续跑、立刻再撞。
      //  · 没有可用的 resetsAt(这个进程从没收到过 rejected)就不发 —— 不去解析 "resets 6:40am"
      //    这句英文:它没有日期、时区写法也没有契约,而这条信号决定的是几小时后替人发一句话。
      const rej = ctx.stream.lastRejected
      if (errKind === 'rate_limit' && rej && rej.resetsAt * 1000 > Date.now()) {
        out.push({ kind: 'rate-limited', runId, window: rej.window, resetsAt: rej.resetsAt, cutTurn: true })
      }
      return out
    }
    for (const block of message.message.content) {
      if (block.type === 'text') {
        // 登录过期 —— CLI 把它当**一句普通正文**发出来(见 isAuthExpiredText 的实测记录)。
        // 顶成中文再补一条信号:
        //  · 仍然发 `assistant-text` 而不是干脆吞掉,是因为流式那条路可能已经把这句英文一个字
        //    一个字画进气泡里了 —— 权威版本会**盖掉**那条流式气泡(见 chat-lines 的 'assistant-text'
        //    分支和渲染层的同款收敛),吞掉的话留在屏幕上的反而是英文。
        //  · 手机端也就跟着看得懂了(它认 assistant-text,不认新加的 auth-required)。
        if (isAuthExpiredText(block.text) && ctx.gatewayBaseUrl) {
          out.push({ kind: 'assistant-text', runId, text: gatewayAuthText(ctx.gatewayBaseUrl) })
          continue
        }
        if (isAuthExpiredText(block.text)) {
          out.push({ kind: 'assistant-text', runId, text: AUTH_EXPIRED_TEXT })
          out.push({ kind: 'auth-required', runId })
          continue
        }
        // 连不上服务 —— 同一种形态(CLI 把机器串当正文发),同一种处理:顶成中文、仍走
        // `assistant-text` 好盖掉可能已经流式画出来的那句英文。见 isConnectFailedText 的实测记录。
        // 引擎侧的原始报错(stderr 尾巴)由 driver 在这条之后补一条 notice.detail —— 翻译层拿不到
        // 它,也不该拿:这里是纯函数。
        if (isConnectFailedText(block.text)) {
          out.push({ kind: 'assistant-text', runId, text: CONNECT_FAILED_TEXT })
          continue
        }
        if (!isBlankText(block.text)) out.push({ kind: 'assistant-text', runId, text: block.text, ...(uuid ? { uuid } : {}) })
      } else if (block.type === 'tool_use') {
        // Q1: TodoWrite drives a dedicated checklist panel, not a tool line. Emit a
        // `todos` snapshot and suppress the matching tool_result's "✓" line.
        if (block.name === 'TodoWrite') {
          ctx.suppressed.add(block.id)
          out.push({ kind: 'todos', runId, todos: parseTodos((block.input as { todos?: unknown } | undefined)?.todos) })
          continue
        }
        // Q1 (task family): TaskCreate/TaskUpdate/TaskList replace TodoWrite in the
        // current SDK. Fold them into the same live checklist (a `todos` snapshot) and
        // suppress the per-call tool line so the timeline shows one panel, not a row per
        // mutation. Folding itself lives in `foldTaskUse` (shared with transcript-parse.ts).
        if (isTaskTool(block.name)) {
          ctx.suppressed.add(block.id)
          const input = (block.input ?? {}) as Record<string, unknown>
          if (foldTaskUse(ctx, block.id, block.name, input)) out.push(taskSnapshot(ctx))
          continue
        }
        const input = (block.input ?? {}) as Record<string, unknown>
        const desc = describeToolCall(block.name, input, ctx.gate)
        toolLabels.set(block.id, { title: desc.title, name: block.name })
        const change = fileChangeFor(block.name, input)
        const fileRef = fileRefFor(block.name, input)
        const taskChange = taskChangeFor(block.name, input)
        // The model's own `description` input (Bash/Task) is the best one-line
        // "what am I doing" summary — surface it as the header subtitle. The label
        // stays the category title so the Q2 turn tally still groups by kind.
        const briefRaw = typeof input['description'] === 'string' ? (input['description'] as string) : ''
        const brief = briefRaw.replace(/\s+/g, ' ').trim().slice(0, 120)
        out.push({
          kind: 'tool',
          runId,
          toolUseId: block.id,
          tool: block.name,
          status: 'start',
          label: `${desc.title}…`,
          detail: desc.technical,
          ...(brief ? { brief } : {}),
          ...(desc.argSummary ? { argSummary: desc.argSummary } : {}),
          ...(change ? { change } : {}),
          ...(fileRef ? { fileRef } : {}),
          ...(taskChange ? { taskChange } : {}),
          ...(uuid ? { uuid } : {})
        })
      } else if ((block as { type: string }).type === 'thinking') {
        // Extended-thinking block (C2). Cast defensively: the exact block shape can
        // drift across SDK versions; we only need its prose.
        const thought = (block as { thinking?: unknown }).thinking
        if (typeof thought === 'string' && thought.trim()) out.push({ kind: 'thinking', runId, text: thought, ...(uuid ? { uuid } : {}) })
      }
    }
    return out
  }

  if (message.type === 'user') {
    // S6 file-rewind: the CLI replays each user prompt (with replay-user-messages on) as
    // a user message carrying `uuid` — the rewindFiles() target. Surface it so the renderer
    // can offer 「恢复到此处」on that bubble. (Replays carry the prompt, not tool_result.)
    const rep = message as { isReplay?: boolean; uuid?: unknown; origin?: { kind?: unknown }; timestamp?: unknown }
    // 插队型后台回报(她正忙时到的 `<task-notification>`):CLI 把它当一条 user replay 送回来 ——
    // 它**不是**用户的提问,当 rewindPoint 会把「恢复到此处」挂到上一个真提问的气泡上(2026-12-10
    // 之前就是这样)。改发 `bg-note`,和历史那边 attachment 行解析出来的东西同形(shared/bg-note.ts)。
    if (rep.isReplay === true) {
      const raw = message.message.content
      const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('') : ''
      if (rep.origin?.kind === 'task-notification' || isTaskNotificationText(text)) {
        const at = typeof rep.timestamp === 'string' ? Date.parse(rep.timestamp) : NaN
        const notes = parseTaskNotification(text, Number.isFinite(at) ? at : undefined)
        return notes.length ? [{ kind: 'bg-note', runId, place: 'mid', notes }] : []
      }
    }
    if (rep.isReplay === true && typeof rep.uuid === 'string' && rep.uuid) {
      return [{ kind: 'rewindPoint', runId, uuid: rep.uuid }]
    }
    const content = message.message.content
    if (!Array.isArray(content)) return []
    const out: AgentEvent[] = []
    for (const block of content) {
      if (block && typeof block === 'object' && (block as { type?: string }).type === 'tool_result') {
        const id = String((block as { tool_use_id?: unknown }).tool_use_id ?? '')
        // Q1 (task family): a TaskCreate has resolved — its result text carries the
        // assigned "#N" id (which future TaskUpdates reference). `foldTaskResult` appends
        // it to the live list; emit the updated checklist snapshot.
        if (ctx.pendingCreates.has(id)) {
          const resultText = extractResultText((block as { content?: unknown }).content)
          if (foldTaskResult(ctx, id, resultText)) out.push(taskSnapshot(ctx))
          continue
        }
        if (ctx.suppressed.has(id)) continue // e.g. TodoWrite — rendered as a panel (Q1)
        const meta = toolLabels.get(id)
        const label = meta?.title ?? '操作'
        const isError = (block as { is_error?: unknown }).is_error === true
        // Carry the result text only where the UI shows an OUT box (Bash / MCP tools) —
        // Read/Grep results are file dumps that would bloat the log for nothing. Errors
        // are always carried so the failure reason is visible whatever the tool.
        const wantsOutput = isError || meta?.name === 'Bash' || (meta?.name.startsWith('mcp__') ?? false)
        const output = wantsOutput ? extractResultText((block as { content?: unknown }).content) : ''
        out.push({
          kind: 'tool',
          runId,
          toolUseId: id,
          tool: meta?.name ?? label,
          status: 'done',
          label: `${label} ${isError ? '✗' : '✓'}`,
          ...(output ? { output } : {}),
          ...(isError ? { isError } : {})
        })
      }
    }
    return out
  }

  if (message.type === 'result') {
    const out: AgentEvent[] = []
    // C1: surface token usage at the turn boundary (success AND error). Defensive
    // field access — the SDK usage shape can drift across versions (DESIGN §10).
    const usage = (message as { usage?: Record<string, unknown> }).usage ?? {}
    const num = (k: string): number => (typeof usage[k] === 'number' ? (usage[k] as number) : 0)
    // Every category the API actually processed: new input + output + cache reads +
    // cache writes. Cache tokens dominate for a coding agent (whole context re-fed each
    // turn), so including them makes the number match reality instead of under-reporting
    // by an order of magnitude. NOTE: this counts the MAIN LINE only — see below.
    const mainTurnTokens =
      num('input_tokens') +
      num('output_tokens') +
      num('cache_creation_input_tokens') +
      num('cache_read_input_tokens')
    // ③ memory meter: the input side alone (everything fed IN, minus this turn's output) is
    // the size of the live context — the number that fills toward the model's window and
    // triggers auto-compaction. Drives the "how full is this conversation" indicator.
    // Deliberately stays on `usage`: the meter is about THIS conversation's context, and a
    // subagent's tokens never sit in it (they run in their own window and are thrown away).
    //
    // ⚠️ 分子必须来自 `usage.iterations` 的**最后一条**,不能来自 `usage` 顶层字段。地面
    // 真相(2026-08-20,加 [sdk:result-usage] 调试日志实测,见提交说明):`@anthropic-ai/sdk`
    // 的 BetaUsage 文档写得很白 —— 顶层 input_tokens/cache_creation_input_tokens/
    // cache_read_input_tokens 都标了「cumulative」,是这一轮工具往返循环里**全部采样迭代
    // 累加**的花费口径(算钱用,对应界面上「本次」那个 $ 数字),不是"当前上下文占了多少"。
    // `iterations` 字段的官方注释直接给了对策:"Calculate the true context window size
    // from the last iteration."。实测一个新会话第一轮打了 5 次工具往返,顶层累加口径读到
    // 904,859,但那不是真实上下文——之前拿顶层字段当分子,数字系统性偏高(偏高倍数 ≈ 这一轮
    // 的工具往返次数),这才是「新会话一轮就冲到 100%」「记忆卡在 100% 好几轮」这两个现象的
    // 真正根因,不是自动压缩失效。iterations 缺失(老版本 SDK / 单迭代轮次)时退回顶层字段。
    const iterations = Array.isArray((usage as { iterations?: unknown }).iterations)
      ? ((usage as { iterations: unknown[] }).iterations as Record<string, unknown>[])
      : []
    const lastIter = iterations.length > 0 ? iterations[iterations.length - 1] : null
    const iterNum = (k: string): number => (lastIter && typeof lastIter[k] === 'number' ? (lastIter[k] as number) : 0)
    const contextTokens = lastIter
      ? iterNum('input_tokens') + iterNum('cache_creation_input_tokens') + iterNum('cache_read_input_tokens')
      : num('input_tokens') + num('cache_creation_input_tokens') + num('cache_read_input_tokens')
    // `result.usage` covers the main line ONLY — subagent (Task/Agent tool) tokens are
    // invisible to it, while their COST still lands in `total_cost_usd`. Measured on a
    // one-subagent session: usage saw 409,194 tokens, `modelUsage` had 654,121 — the
    // missing 244,927 (37.4% of the run) were the subagent's, and the $0.293136 they cost
    // showed up in `total_cost_usd` all the same. Counting from `usage` therefore inflates
    // the apparent $/token exactly when the agent delegates most. `modelUsage` is the only
    // complete ledger, and like `total_cost_usd` it is SESSION-CUMULATIVE (measured across
    // 3 turns: 134,714 → 272,940 → 411,135), so it takes the same delta treatment.
    const cumTokens = sumModelUsageTokens(message)
    const turnTokens = cumTokens > 0 ? Math.max(0, cumTokens - ctx.usage.tokCum) : mainTurnTokens
    if (cumTokens > 0) ctx.usage.tokCum = cumTokens
    ctx.usage.session += turnTokens
    // Authoritative cost (cache read/write already priced correctly by the SDK) — but
    // unlike `usage`, which is per-turn, `total_cost_usd` is SESSION-CUMULATIVE. Measured
    // on a live 3-turn session: 0.018668 / 0.025074 / 0.030157, where each value is the
    // previous one plus that turn's own cost recomputed from its `usage`. So the turn's
    // cost is the delta, and only the delta accumulates; `+= total_cost_usd` compounded
    // triangularly and showed ~15-20× the real spend on a long session.
    const cumCostUsd = (message as { total_cost_usd?: number }).total_cost_usd ?? 0
    // Clamp: if the CLI subprocess ever restarts under us the cumulative restarts at 0 —
    // one turn then reads as free, which beats the total lurching backwards.
    const turnCostUsd = Math.max(0, cumCostUsd - ctx.usage.costCum)
    ctx.usage.costCum = cumCostUsd
    ctx.usage.costUsd += turnCostUsd
    // Final thinking total for the turn (result usage carries no thinking breakdown, so
    // read it off the accumulators before they reset).
    const turnThinking = ctx.usage.thinkingDone + ctx.usage.thinkingLive
    // Turn is over — reset the live output counter so the next turn starts fresh
    // (the authoritative total above supersedes the live progress number).
    ctx.usage.liveOutputDone = 0
    ctx.usage.liveOutput = 0
    ctx.usage.thinkingDone = 0
    ctx.usage.thinkingLive = 0
    // 本轮权威读数(下面的 contextTokens)已经到了;不清的话下一轮第一个 message_start 之前的
    // live 帧会把上一轮的中途值盖回去。
    ctx.usage.liveContext = undefined
    out.push({
      kind: 'usage',
      runId,
      turnTokens,
      thinkingTokens: turnThinking,
      sessionTokens: ctx.usage.session,
      turnCostUsd,
      sessionCostUsd: ctx.usage.costUsd,
      contextTokens
    })

    // Success: `.result` duplicates the final assistant message (already shown as an
    // assistant-text bubble), so we emit no content bubble here — just usage + the
    // turn/`busy` boundary. Only errors get a bubble.
    if (message.subtype === 'success') return out
    // A user-initiated interrupt ends the turn as an "aborted" result — show a
    // neutral "已停止", not a scary error.
    const reason = (message as { terminal_reason?: string }).terminal_reason ?? ''
    if (reason.startsWith('aborted')) {
      out.push({ kind: 'notice', runId, level: 'info', text: '已停止。' })
      return out
    }
    const authHint = message.errors?.some((e) => isAuthMessage(e))
    out.push({
      kind: 'result',
      runId,
      ok: false,
      summary: authHint ? (ctx.gatewayBaseUrl ? gatewayAuthText(ctx.gatewayBaseUrl) : LOGIN_GUIDANCE) : friendlyResultError(message.subtype)
    })
    // 认证挂了的另一条形态:错误进了 `result.errors`(不是上面那句正文)。同样要把登录框弹出来 ——
    // 这里的 `errors` 是 SDK 给的机器串,不是模型写的话,所以用宽口径的 isAuthMessage 是安全的。
    if (authHint && !ctx.gatewayBaseUrl) out.push({ kind: 'auth-required', runId })
    return out
  }

  // 子代理进度(设计文档 §1.2 A 批)。四条消息统一并成一个 `subtask` 事件,
  // 渲染层按 `task_id` 合并——这里只负责"从 SDK 的字段名(下划线)翻成 Selena 的字段名
  // (驼峰)",不做任何状态归并(归并是渲染层的事,主进程这条纯是无状态翻译)。
  if (message.type === 'system' && message.subtype === 'task_started') {
    const m = message
    return [
      {
        kind: 'subtask',
        runId,
        taskId: m.task_id,
        phase: 'started',
        ...(m.tool_use_id ? { toolUseId: m.tool_use_id } : {}),
        description: m.description,
        ...(m.subagent_type ? { subagentType: m.subagent_type } : {}),
        ...(m.task_type ? { taskType: m.task_type } : {}),
        ...(m.workflow_name ? { workflowName: m.workflow_name } : {}),
        status: 'running',
        // ⚠️ `is_backgrounded` 的**首发在这儿**,不在 task_updated 上:SDK 的原话是
        //    "whether the task was **registered** in the background… a **later move** to the
        //    background arrives as task_updated patch.is_backgrounded"。而"一起手就在后台"
        //    才是常态(子代理默认后台派出),那种情况下 task_updated 压根不会为它发一条。
        //    只接 updated 那一支的话,标签上那颗后台点永远不亮 —— 2026-09-29 真机就是这么红的。
        ...(typeof m.is_backgrounded === 'boolean' ? { isBackgrounded: m.is_backgrounded } : {}),
        ...(m.skip_transcript ? { skipTranscript: true } : {}),
        ...(m.ambient ? { ambient: true } : {})
      }
    ]
  }
  if (message.type === 'system' && message.subtype === 'task_progress') {
    const m = message
    return [
      {
        kind: 'subtask',
        runId,
        taskId: m.task_id,
        phase: 'progress',
        ...(m.tool_use_id ? { toolUseId: m.tool_use_id } : {}),
        description: m.description,
        ...(m.subagent_type ? { subagentType: m.subagent_type } : {}),
        totalTokens: m.usage.total_tokens,
        toolUses: m.usage.tool_uses,
        durationMs: m.usage.duration_ms,
        ...(m.last_tool_name ? { lastToolName: m.last_tool_name } : {}),
        // `summary` 只在开了 `agentProgressSummaries` 时才有内容(见 agent.ts/
        // headless-query-driver.ts 里那个选项)——没开就是 undefined,合并层不该拿它覆盖
        // 上一条已经有内容的 summary,这里如实转发缺席即可。
        ...(m.summary ? { summary: m.summary } : {})
      }
    ]
  }
  if (message.type === 'system' && message.subtype === 'task_updated') {
    const m = message
    const p = m.patch
    return [
      {
        kind: 'subtask',
        runId,
        taskId: m.task_id,
        phase: 'updated',
        ...(p.status ? { status: p.status } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(typeof p.total_paused_ms === 'number' ? { durationMs: p.total_paused_ms } : {}),
        ...(p.error ? { error: p.error } : {}),
        ...(typeof p.is_backgrounded === 'boolean' ? { isBackgrounded: p.is_backgrounded } : {})
      }
    ]
  }
  if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
    // 电平:此刻还活着的全部后台任务,**整盘替换**。和上面那几条边沿是两套东西,
    // 别合并、别对账 —— 理由(以及 2026-09-29 那次"点灭不掉")写在 agent-events.ts
    // 的 `bg-tasks` 注释里。
    const m = message
    return [
      {
        kind: 'bg-tasks',
        runId,
        tasks: (Array.isArray(m.tasks) ? m.tasks : []).map((t) => ({
          taskId: t.task_id,
          taskType: t.task_type,
          description: t.description,
          ...(t.ambient ? { ambient: true } : {})
        }))
      }
    ]
  }
  if (message.type === 'system' && message.subtype === 'task_notification') {
    const m = message
    return [
      {
        kind: 'subtask',
        runId,
        taskId: m.task_id,
        phase: 'notification',
        ...(m.tool_use_id ? { toolUseId: m.tool_use_id } : {}),
        status: m.status,
        summary: m.summary,
        outputFile: m.output_file,
        ...(m.usage
          ? { totalTokens: m.usage.total_tokens, toolUses: m.usage.tool_uses, durationMs: m.usage.duration_ms }
          : {}),
        ...(m.skip_transcript ? { skipTranscript: true } : {})
      }
    ]
  }

  // 长工具调用的"还活着"心跳 / 子代理重试(同一批,§1.2)。瞬时事件——不归并任何状态,
  // 每条原样转发,渲染层拿 `toolUseId` 去找已经在时间线上的那张卡贴一个活体标记。
  if (message.type === 'tool_progress') {
    const m = message
    return [
      {
        kind: 'tool-heartbeat',
        runId,
        toolUseId: m.tool_use_id,
        elapsedSeconds: m.elapsed_time_seconds,
        ...(m.heartbeat ? { heartbeat: true } : {}),
        ...(m.subagent_retry
          ? {
              retry: {
                attempt: m.subagent_retry.attempt,
                maxRetries: m.subagent_retry.max_retries,
                errorCategory: m.subagent_retry.error_category
              }
            }
          : {})
      }
    ]
  }

  return []
}

/** 翻译层给 `session_writes_lost` 那条 notice 的 detail 前缀 —— isWritesLostNotice 的判据,别改措辞。 */
export const WRITES_LOST_DETAIL_PREFIX = 'session_writes_lost '

/**
 * 这条 notice 是不是"会话记录没存下来"。CLI 只在退出时说这件事,而退出多半是因为标签关了 ——
 * 那时对话里已经没处显示,调用方(agent.ts 的消费循环、remote-client 的迟到事件)据此改发通知。
 */
export function isWritesLostNotice(ev: AgentEvent): ev is Extract<AgentEvent, { kind: 'notice' }> {
  return ev.kind === 'notice' && typeof ev.detail === 'string' && ev.detail.startsWith(WRITES_LOST_DETAIL_PREFIX)
}
