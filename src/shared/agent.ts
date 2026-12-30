// Plain, JSON-serializable IPC payload types shared across
// main <-> preload <-> renderer.
//
// These are Selena's OWN wire contract. They are intentionally decoupled from the
// Claude Agent SDK's `SDKMessage` union so the sandboxed renderer never has to
// import (or even know about) the SDK. The main process is responsible for
// translating `SDKMessage` variants into these events (see src/main/agent.ts,
// `translateSdkMessage`). Keep every field cloneable — contextBridge only proxies
// plain values, not class instances / prototypes / symbols.
//
// The AgentEvent stream union + its exclusive payload types (SessionMeta,
// ToolFileChange, TodoItem) live in ./agent-events.ts — re-exported below so this
// file stays the single import surface. This file holds the remaining request/reply
// and account/config wire types.

import type { AgentEvent, BgNotePlace, TodoItem, ToolFileChange } from './agent-events'
import type { BgNote } from './bg-note'
import type { PermissionRules } from './perm-rules'
import type { ResetVouchers } from './reset-vouchers'
import type { CredentialKind, CredentialTarget } from './sudo-target'

export type { CredentialKind, CredentialTarget } from './sudo-target'

export type {
  AgentEvent,
  NoticeKind,
  NoticeMeta,
  SessionMeta,
  SlashCommandInfo,
  SubagentEntry,
  ToolFileChange,
  ToolFileRef,
  ToolTaskChange,
  TodoItem
} from './agent-events'
export { AGENT_EVENT_KINDS, dedupeSlashCommands } from './agent-events'

/** One raw `SDKMessage` captured for the「技术信息」panel (E17). `json` is capped in main. */
export interface RawLogEntry {
  /** ms since epoch, stamped when the message arrived in main. */
  ts: number
  /** The message serialized to (possibly truncated) JSON. */
  json: string
}

/** One selectable model, as reported by the live session (`supportedModels`, E14).
 *  `id: ''` is Selena's "Default" row — no explicit model is sent. */
export interface ModelChoice {
  id: string
  name: string
  desc: string
  /**
   * 2026-08-30:SDK 的 `ModelInfo.resolvedModel` 原样转发,答的是"这个 id/alias 解析成哪个
   * canonical 模型"(SDK 类型注释原话:"Canonical wire model id this row's value resolves to")。
   * 今天它只剩**一个**消费者:`findModelChoice` 靠它跨「canonical id / SDK alias」两套命名
   * 空间做身份匹配(`tab.model` 记的是前者,活单子答的是后者,字面比永远对不上)。
   *
   * ⚠️ 2026-10-23 之前还有第二个消费者 —— `resolveDefaultRow` 拿它把「默认」那一行的展示名
   * 换成「默认(Opus)」这种**算出来**的样子。那一层连同整个翻译/合成层一起删了(理由见
   * `agent-choices.ts` 文件头),所以**别**再因为"反正也只有默认行用"就把这个字段在哪条路上
   * 省掉:它现在管的是全部行的打勾。`main/models-cache.ts` 的 `coerce` 专门为它留了一行注释。
   *
   * ⚠️ 2026-08-31 用 dev-02(真账号)实测推翻了这条注释原来写的"只有 `id: ''` 才有意义"——
   * 具体模型行(比如 `opus[1m]`)**也**带这个字段,详见 `agent-choices.ts` 里 `findModelChoice`
   * 的函数头注。
   */
  resolvedModel?: string
  /**
   * 这个模型有「Fast」(同一个模型,花更多额度换更快的输出)。值是引擎自己的说明,原样显示;缺席 = 没有,
   * 界面就不画那颗开关。今天只有 Codex 填(`model/list` 的 serviceTiers)。
   */
  fast?: string
}

/**
 * One replayed entry from a PAST session's transcript (JSONL), for the history
 * browser's「继续」so the user SEES the prior conversation before continuing. A
 * readable subset of the live ChatItem model (no per-turn summary — that's a live
 * construct). The renderer assigns ids + maps to ChatItem.
 *
 * ⚠️ 这几个字段不是"锦上添花" —— 会话导航条(`<TurnHud>`)的四格**全靠它们**:
 *    `rewindUuid` 撑 ↩ 回退和 ✎ 改写、`change` 撑 ⛁ 文件(`turnChanges` 只认它)、
 *    `todos` 撑 ○ 进度。少一个,恢复出来的历史会话上就少一格,而实时会话上有 ——
 *    2026-08-19 用户报的就是这个。
 */
export type TranscriptItem = {
  /** 产出这一条的那行 jsonl 自带的 `timestamp`(epoch ms)。读不出来就缺席 —— 渲染层不画时间。
   *  对正文来说那行是**整条消息写完**时落的,所以渲染层把它同时当作开始和说完(`endAt`)。 */
  at?: number
} & (
  | {
      kind: 'user'
      text: string
      /**
       * ⚠️ **只在图片没能取出来时才用**(边车写盘失败 / 格式不认)—— 它是那个
       * 「🖼 ×N」占位。取到了就走 `imageData`,渲染层优先它。
       */
      images?: number
      /**
       * 这条提问带的图,已经落进内容寻址的边车库(`saveImageBytes`),只留引用。
       * 刻意**不**回传 base64:一条会话里的图加起来能有好几 MB,而渲染层拿 id
       * 经 `selena-img://` 取图那条路本来就在(实时会话持久化之后走的也是它)。
       */
      imageData?: ImageRef[]
      /**
       * S6 的回退目标(= JSONL 里这条 user 行的 `uuid`)。**只有真是检查点的那些才带**:
       * 判据是同一个 uuid 出现在某条 `file-history-snapshot` 行的 `messageId` 上 ——
       * 一条会话里的 user 行还包括 task-notification、compact 续接、`[Request
       * interrupted]`,那些回退不了,带上就是四颗点不动的按钮。
       */
      rewindUuid?: string
    }
  | { kind: 'assistant'; text: string }
  | { kind: 'thinking'; text: string }
  | {
      kind: 'tool'
      toolUseId: string
      tool: string
      argSummary?: string
      output?: string
      isError?: boolean
      /** Edit/Write/MultiEdit 的 old→new(同实时:`fileChangeFor` 一个函数两处用)。 */
      change?: ToolFileChange
    }
  | { kind: 'todos'; todos: TodoItem[] }
  /** 后台任务回报(实时那条是 AgentEvent `bg-note`,形状一致)。相邻同处的已合并成一条。 */
  | { kind: 'bgnote'; place: BgNotePlace; notes: BgNote[] }
)

/**
 * 「把这段历史读出来」的结果 —— **三态**,因为界面上要说三句不同的话。
 *
 * ⚠️ 为什么不直接回 `TranscriptItem[]`(它原来就是):对远程项目,那份 jsonl 在跑它的机器上。
 *    「引擎够不着」和「这段记录已经不在了」都会得到一个空数组,而屏幕上原来那句
 *    「没找到这次对话的历史记录」把两者说成了同一件事 —— 前一种时它是**假话**,记录就在 VM 里
 *    躺着,人会以为自己聊过的东西丢了。
 *
 *   · `items` 非空          ⇒ 画出来
 *   · `items: []`           ⇒ 有这份记录,只是没有可读内容(刚建的会话)
 *   · `items: null`         ⇒ 那台机器上确实没有这个 id
 *   · `error`               ⇒ 读不到那台引擎(原话来自 `SessionsUnreachable`,含引擎名和修法)
 */
export interface TranscriptLoad {
  items: TranscriptItem[] | null
  error?: string
}

/**
 * A tool call that needs the user's plain-language approval. Built in the main
 * process from `canUseTool`; only "dangerous tier" calls reach here (safe reads
 * and in-sandbox edits are auto-approved upstream — see 设计文档 §7.2).
 *
 * Deliberately carries NO raw command as the primary text: `summary` is the
 * consequence sentence shown to the user; `technical` is the raw detail for an
 * opt-in "view technical details" disclosure.
 */
export interface PermissionRequest {
  runId: string
  /** Correlates the request with its `respondPermission` reply. Unique per run. */
  requestId: string
  /** The SDK tool name (e.g. 'Bash'). For debugging / grouping — not for display. */
  tool: string
  /** Friendly one-line title, e.g. "运行安装命令". */
  title: string
  /** Plain-language consequence sentence. No raw command. */
  summary: string
  /** 'irreversible' → hard to undo / costs money / goes public → UI flags it in red. */
  danger: 'normal' | 'irreversible'
  /** Raw technical detail (command / args), for the collapsible disclosure only. */
  technical: string
  /**
   * True → this is a recognized, reversible, narrowly-scoped operation for which
   * the UI may offer "always allow". False for irreversible / generic / unrecognized
   * / MCP tools, so one click can't blanket-approve a whole class (review must-fix M1).
   */
  allowAlways: boolean
  /**
   * 「本次运行始终允许」记在哪个键上(`bash:install`、`mcp:github:create_issue` …)。只有
   * `allowAlways` 为真时才有。
   *
   * 本机会话**不带**它 —— 本机的 ApprovalBroker 在弹卡之前已经查过那张表,走到弹卡这一步就说明没命中。
   * 远程会话的节点刻意无状态,于是由**控制面**(ipc-context 的 requestPermission)按「哪台
   * 引擎 + 这个键」查同一张表(main/always-allowed.ts),下一张同键的卡直接代答 allow、不再弹。
   * 2026-11-15 之前这个字段不存在,远程会话里这个按钮点了等于「允许这一次」。
   */
  allowKey?: string
  /**
   * The allow-list rule that「永久允许」would write into 设置→模型 →
   * 「额外放行的工具」(e.g. `WebSearch`, `Bash(curl*)`). Present ⇒ the UI may offer
   * the durable option; absent ⇒ it must not (irreversible / external non-readonly).
   * Computed in main so the card can name the rule and the renderer never invents one.
   *
   * ⚠️ 多段 Bash 命令(`git add -A && git commit …`)会写**多条**规则:这时这里是给卡片显示的
   * 「、」连接串,真正写进设置的是 {@link persistRules}。写设置的代码一律读
   * `persistRules ?? [persistRule]`。
   */
  persistRule?: string
  /** 「永久允许」实际写进设置的规则(多段 Bash 命令每段一条)。缺席 = 就是 `persistRule` 那一条。 */
  persistRules?: string[]
  /**
   * 本来能给「永久允许」,但「额外放行」已经存满、这条记不进去 —— 控制面(ipc-context)弹卡前判的,
   * 这时 `persistRule`/`persistRules` 已被摘掉(没有按钮),这一句替它站在原处,告诉人为什么没有、
   * 去哪儿腾地方。不说的话"这张卡怎么没有永久允许"和"点了没用"一样让人摸不着头脑。
   */
  persistBlocked?: string
  /**
   * ④: for Edit/Write/MultiEdit, the concrete old→new change so the permission card can
   * show the real diff at approval time (not just a plain-language summary). Absent for
   * other tools. Only fires when an edit actually reaches the card — i.e. "谨慎"(manual)
   * mode or an out-of-sandbox write; the default acceptEdits mode auto-applies edits.
   */
  change?: ToolFileChange
}

/**
 * The user's answer to a {@link PermissionRequest}:
 *  - `allow`        — permit this one call.
 *  - `allow-always` — permit and remember this KIND of operation so Selena stops
 *                     asking for it (offered only for reversible `normal` actions).
 *                     Lives in memory only — forgotten when the app quits. 本机会话记在
 *                     agent.ts,远程会话记在控制面(按引擎分开,见 `PermissionRequest.allowKey`)。
 *  - `allow-persist`— permit AND write `persistRule` into the user's settings, so
 *                     every future conversation (and every future app run) skips the
 *                     prompt. Only valid when the request carried a `persistRule`;
 *                     main ignores it otherwise (fail-closed).
 *  - `allow-all`    — permit this AND stop asking for every *reversible* operation
 *                     for the rest of THIS conversation. Irreversible actions
 *                     (deploy / push / delete-folder) still prompt; tier-3 redlines
 *                     (sudo, `curl|sh`, `rm -rf /` …) are always enforced regardless.
 *  - `deny`         — refuse. `message` is an optional plain-language redirect
 *                     ("do this instead") passed back to Claude so it can adapt.
 * Anything malformed = deny (fail-closed).
 *
 * `via: 'session-allow-all'` —— 这条 allow 不是人点的,是会话级「全放行」开关批的
 * (main/session-allow-all.ts)。审计靠它区分"人批的"和"开关批的";
 * 和上面那个卡片上的 `allow-all`(只管可逆操作、点一次生效)是两回事。
 */
export type PermissionDecision =
  | { behavior: 'allow'; via?: 'session-allow-all' }
  | { behavior: 'allow-always' }
  | { behavior: 'allow-persist' }
  | { behavior: 'allow-all' }
  | { behavior: 'deny'; message?: string }

/** One claude.ai plan rate-limit window (account usage bar). `utilization` is 0-100. */
export interface UsageWindow {
  /** Stable key, e.g. 'five_hour' | 'seven_day' | 'model:Fable'. */
  key: string
  /** Human label, e.g. 'Session · 5 小时'. */
  label: string
  /** Percentage of the window used, 0-100. */
  utilization: number
  /** ISO-8601 reset time, or null. */
  resetsAt: string | null
}

/** Account plan usage snapshot (the data behind Claude Code's `/usage`). */
export interface AccountUsage {
  /** False for API-key / Bedrock / Vertex sessions where plan limits don't apply. */
  available: boolean
  /** 'pro' | 'max' | 'team' | 'enterprise' | null. */
  subscriptionType: string | null
  windows: UsageWindow[]
  /**
   * Claude Code 查到并记进 `.claude.json` 的那一刻(ms epoch,见 main/reset-vouchers.ts)。有这一格 = 权威快照;
   * 没有 = 某段会话的 get_usage 答的(可能是它内存里几小时前的响应头,见 shared/usage.ts
   * `compareUsageRecency` 的第 0 级)。
   */
  fetchedAt?: number
}

/**
 * 问一次「引擎自己的账号还剩多少额度」的回答。三种情况分开说,渲染层的处理不同:
 *  · `usage.available`          —— 有窗口,画;
 *  · `usage.available === false` —— 问到了,这个账号就是没有套餐额度(API key / 没登录),不画;
 *  · `usage === null`            —— 此刻不知道(引擎还没起过 / 这次没读到),用上一次记下的那份。
 */
export interface EngineUsageReading {
  /** 是哪个账号的(`<引擎>:<账号 id>`,引擎自己的登录是 `:own`)。渲染层按它分开存上一次的值和 7 天曲线。 */
  account: string
  usage: AccountUsage | null
  /**
   * `usage` 是什么时候从引擎读到的(epoch ms;`usage` 为 null 时是 0)。引擎进程空闲退出后回的一直是退出前那份,
   * 同一个账号还可能挂在两台节点上 —— 渲染层靠它认新旧,旧的不盖新的,也不往曲线里记。
   */
  at: number
  /** 这个账号的重置券(标题栏礼盒)。null = 此刻不知道,用上一次记下的那份;新旧看它自己的 `fetchedAt`。 */
  vouchers: ResetVouchers | null
}

/** 引擎账号某一天的 token 总数。`date` = 引擎那边的日期(YYYY-MM-DD)。 */
export interface EngineUsageDay {
  date: string
  tokens: number
}

/**
 * 「记忆」那颗上下文表点开后的分项 —— 这段对话此刻的上下文窗口被谁占着
 * (SDK `q.getContextUsage({ detail: 'full' })` 的收窄版,渲染层不许 import SDK)。
 *
 * 和 `shared/mcp.ts` 的 `ContextCost` 是**同一个回包的两种收法**,口径刻意不同:
 *  · `ContextCost` 只收**逐项**(技能 / MCP 工具),走 `'summary'` —— 那几项 summary 与 full 逐条一致;
 *  · 这份收的是**聚合类别**(系统提示 / 工具 / 对话 …),必须走 `'full'` —— summary 的聚合值
 *    实测偏差到 +56%(System tools 11377 vs 7299,见 ContextCost 头注)。给一个会被误读的数
 *    不如不给,所以宁可让人等几秒。
 */
export interface ContextBreakdown {
  /** 这次测量对着的模型 id。 */
  model: string
  /** 真正进了窗口的总量(SDK 口径,**不含** deferred)。 */
  totalTokens: number
  /** 窗口大小(SDK 报的有效上限)。 */
  maxTokens: number
  /** 自动压缩触发点(token)。CLI 没报、或自动压缩关着 → null。 */
  autoCompactAt: number | null
  /**
   * 引擎会自动整理、但不报触发点(Codex)。有它时 `autoCompactAt: null` 的意思是「没报」,
   * 不是「关着」—— 界面别写成「自动整理已关」。
   */
  autoCompactUnreported?: true
  /**
   * 聚合类别,保持 CLI 给的顺序。`id` 是 SDK 的稳定键(system_prompt / system_tools / messages …),
   * 老 CLI 不带就是 null —— 按 `id` 认行,别按 `name`(英文名会改)。
   * `kind`:used = 占着窗口;free = 剩余;buffer = 压缩预留;deferred = 没进窗口的工具 schema(不计入 total)。
   */
  rows: { id: string | null; name: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' }[]
  /** 「对话」那一行再拆一层。CLI 没报 → null(界面就不画这一段,不拿 0 充数)。 */
  messages: {
    toolCalls: number
    toolResults: number
    attachments: number
    assistant: number
    user: number
    /** CLI 归不了类的(unattributed + redirected)。不收它,拆开的几项就加不回「对话」那一行。 */
    other: number
    /** 按工具名合计(调用 + 结果),降序,最多 8 个。 */
    byTool: { name: string; tokens: number }[]
  } | null
  /** 记忆文件(CLAUDE.md 等)逐个,降序。 */
  memoryFiles: { path: string; tokens: number }[]
  /** MCP 按服务器合计 —— 只算**已经进了窗口**的工具(isLoaded),降序。 */
  mcpServers: { name: string; tokens: number; tools: number }[]
}

/**
 * 「岔开问一句」的一轮问答(CLI 的 `/btw`,SDK `q.askSideQuestion`)。续问时把之前几轮按这个
 * 形状原样交回去 —— CLI 那侧的校验原话是 "history an array of {question, response} strings"。
 */
export interface SideQaTurn {
  question: string
  response: string
}

/** 侧问上限:问句 / 历史条数 / 历史里单条回答。wire 和 IPC 两道入口按同一组数拒。 */
export const SIDE_QUESTION_MAX = 8000
export const SIDE_HISTORY_MAX = 20
export const SIDE_RESPONSE_MAX = 40000

/**
 * 侧问的回答。**driver 契约是绝不抛** —— 失败也落成这一份。
 *  · `text: null`:CLI 明说"这次没有答案"(response === null),不是空串;界面照实说,不编一句。
 *  · `synthetic`:这句不是模型答的,是 CLI 兜底塞的一段话(比如出错时的说明)—— 界面压成次要色。
 *  · `cancelled`:是人自己关掉/停掉的,不是失败,界面不该把它画成红字。
 */
export type SideAnswer =
  | { ok: true; text: string | null; synthetic: boolean }
  | { ok: false; error: string; cancelled?: true }

/** 侧问入参的形状校验(IPC 与 wire 共用)。不合法 → null,调用方据此拒。 */
export function coerceSideHistory(raw: unknown): SideQaTurn[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > SIDE_HISTORY_MAX) return null
  const out: SideQaTurn[] = []
  for (const h of raw) {
    if (!h || typeof h !== 'object') return null
    const { question, response } = h as Record<string, unknown>
    if (typeof question !== 'string' || typeof response !== 'string') return null
    if (question.length > SIDE_QUESTION_MAX || response.length > SIDE_RESPONSE_MAX) return null
    out.push({ question, response })
  }
  return out
}

// ⚠️ 这里原先有 `DevStatus` / `DevStatusEvent` —— 主进程那个 DevServerManager 的状态线。
//    **2026-08-18(I4)连同它一起删掉了**:dev server 不再由主进程 spawn,而是「项目工具条」
//    上那条命令自己在 pty 里跑,地址由 main/dev-url.ts 从输出里嗅出来,顺着 `run:url`
//    (shared/api/run.ts)走。要找"服务起来没有"的真相,看那条命令的 pty 是不是还活着。

/**
 * A runtime error observed in the embedded preview (DESIGN §7.4 self-heal). Captured
 * from the preview webContents (console errors / load failures / renderer crash). The
 * `message` is UNTRUSTED page output — the renderer wraps it as data (never as an
 * instruction) before offering to feed it to the agent.
 */
export interface PreviewError {
  /** Which preview view (right-pane site tab) raised it. */
  viewId: string
  kind: 'console' | 'load' | 'crash'
  /** Human-readable error text (trimmed + capped). */
  message: string
}

/**
 * 「在这一屏里找」在**预览容器**里的战果 —— Chromium `found-in-page` 的回执(2026-09-04)。
 *
 * 为什么这条必须存在:那块 `WebContentsView` 里的文档不在渲染进程里,渲染层既数不出命中、
 * 也画不了高亮 —— 高亮是 Chromium 自己在那个页面上画的,渲染层能拿到的只有这两个数字。
 * 查找栏上那个 `3/17` 就是它们。
 *
 * ⚠️ `ordinal` 是**从 1 数**的(Chromium 的 activeMatchOrdinal 语义),一个命中都没有时是 0。
 *    照着数组下标去写 `ordinal + 1` 会得到 `4/17`,而那种错没有任何报错。
 */
export interface PreviewFindResult {
  /** 哪一块预览视图报的(右侧那个 site 标签)。 */
  viewId: string
  /** 总命中数。 */
  matches: number
  /** 此刻停在第几个,**从 1 起**;没有命中时 0。 */
  ordinal: number
}

/** One multiple-choice option in an {@link AgentQuestion}. */
export interface QuestionOption {
  label: string
  description: string
}

/** One question within an {@link AgentQuestion}. */
export interface AgentQuestionItem {
  question: string
  /** Short chip label, e.g. "删除范围". */
  header: string
  /** True → the user may pick several options. */
  multiSelect: boolean
  options: QuestionOption[]
}

/**
 * Claude's multiple-choice clarification (the SDK `AskUserQuestion` tool). Unlike
 * a {@link PermissionRequest} this isn't allow/deny — the user PICKS answers, which
 * flow back to Claude. 设计文档 §7.2 mandates rendering it as a friendly card.
 */
export interface AgentQuestion {
  runId: string
  requestId: string
  questions: AgentQuestionItem[]
}

/**
 * The user's reply to an {@link AgentQuestion}. `answer` carries a
 * `question-text → chosen-label(s)` map (multi-select comma-joined); `cancel`
 * skips the question (Claude adapts). Anything malformed = cancel (fail-closed).
 */
export type AgentAnswer =
  | { kind: 'answer'; answers: Record<string, string> }
  | { kind: 'cancel' }

/**
 * A live `sudo` invocation is waiting for its password (SUDO_ASKPASS helper has connected).
 * Deliberately NOT a {@link PermissionRequest} or {@link AgentQuestion} — this never travels
 * through the Agent SDK transcript (see sudo-askpass.ts header). `commandPreview` follows the same
 * "show the full command, don't truncate" discipline as describeBash.
 */
export interface SudoAskpassRequest {
  runId: string
  requestId: string
  commandPreview: string
  attempt: number
  maxAttempts: number
  /**
   * 要的是哪一类凭据。缺席按 `'sudo'` 读(老客户端发来的包没有这个字段)。
   * `'mfa'` 等几档是给插件的输入步骤(`askpass.provider`)用的(需求文档 §2「凭据种类」)。
   */
  kind?: CredentialKind
  /**
   * **这次凭据发往哪台机器**(需求文档 §6.1,硬性)。
   *
   * 不是装饰字段:7 个场景里的密码分属不同主体(这台 Mac / VM / 线上机器 / NAS),
   * 卡片不说清目标,用户就会把 Mac 的密码输给一台第三方机器。缺席 ⇒ UI 必须显示
   * 「目标机器未知」,**不许默认当成本机**。
   */
  target?: CredentialTarget
  /**
   * `kind: 'secret'` 才有:规范化后的密钥名(环境变量 `SELENA_SECRET_<名字>` 的后半截)。
   * 这时 `commandPreview` 装的是 agent 写的用途说明,不是命令。
   */
  secretName?: string
}

/** One append-only audit record of a tool-permission decision (§4.2). Desensitized —
 *  carries the consequence sentence, never raw secrets/args. */
export interface AuditEntry {
  /** ISO timestamp. */
  ts: string
  runId: string
  /** Tool name (e.g. 'Bash', 'mcp__mcp-1__send_message'). */
  tool: string
  /** MCP server display name, if this was an MCP tool. */
  server?: string
  danger: 'normal' | 'irreversible'
  /** 'allow' | 'allow-always' | 'deny' | 'redline-deny' | 'force-ask'. */
  decision: string
  /** Plain-language consequence sentence (already safe to store). */
  title: string
}

/** Result of rolling files back to a checkpoint (S6). */
export interface RewindResult {
  ok: boolean
  /** Number of files changed by the rewind. */
  filesChanged: number
  /** 撤销这次回退用的凭据(见 {@link RewindPreview.undo})。失败时也可能有:动了一半又没能放回去。 */
  undo?: string
  /** 见 {@link RewindPreview.undoGone}。 */
  undoGone?: true
  /** Friendly error text if the rewind couldn't run. */
  error?: string
}

/** Result of forking the conversation into a new branch session (S6). The branch ends at
 *  a checkpoint (a user-message uuid); the original session/files are untouched. The new
 *  session id is resumed in a fresh tab (reusing the history「继续」path). */
export interface ForkResult {
  ok: boolean
  /** New forked session id to resume in a fresh tab. */
  sessionId?: string
  /** `ok` 但没有 `sessionId`:切到「改写的那条之前」时它已经是第一条,前面没有可抄的历史 ——
   *  渲染层该开一个**空白**标签直接问改写后的那句(见 main/fork-point.ts)。 */
  fresh?: true
  /** Friendly error text if the fork couldn't run. */
  error?: string
}

/**
 * 「这个标签还没有活会话,但它认识一段历史会话」—— 回退 / 分叉在**历史标签**上的全部依据。
 *
 * 一个标签的 SDK 会话是**第一句话**才建的(`runTurn`)。从历史侧栏点「继续」开出来、还没
 * 发话的标签,主进程那边 `sessions.get(tabId)` 是空的,但进度点其实全在那段会话的 JSONL 里
 * 躺着(`file-history-snapshot` 行)。把这对值带过去,主进程就能起一个用完就扔的瘦会话去
 * 还原文件(分叉更省:抄一份 JSONL,连进程都不用起)。
 *
 * ⚠️ **有活会话时这个字段被忽略** —— 那条路走会话自己的 `q`,不该被渲染层的入参左右。
 */
export interface RewindContext {
  /** 这个标签接着聊的那段会话 id(= `Tab.sessionId`)。 */
  resume: string
  /** 它属于哪个项目 —— 决定 CLI 去哪个目录找 JSONL、把文件还原到哪。省略 ⇒ 当前项目。 */
  projectId?: string
}

/** Dry-run preview of a rewind (S6): what WOULD change if the user confirms. Drives the
 *  VS Code-style「回退代码」confirmation — file list + line stats — before any file moves. */
export interface RewindPreview {
  /** False → this point can't be rewound to (nothing to preview). */
  canRewind: boolean
  /** Project-relative paths that would be restored. */
  filesChanged: string[]
  /** Lines that would be ADDED by the rewind (git-style insertions). */
  insertions: number
  /** Lines that would be REMOVED by the rewind (git-style deletions). */
  deletions: number
  /** 按整个项目目录的快照还原(Codex):不认是谁改的,手动改的、命令改的也会一起回去。
   *  缺席 = 只还原它自己记着的那些文件(Claude 的检查点)。 */
  wholeTree?: true
  /** 有变化、但不跟着回退的目录:里面是另一个 git 仓库(子模块、clone 下来的、worktree),快照只记得它的提交号。 */
  nested?: string[]
  /** 不跟着回退的文件:那一刻就在盘上,只是没存进快照(被 .gitignore 忽略、太大、太多),退不了也不许当新建的删。 */
  kept?: string[]
  /** 拿它当 userMessageId 再调一次 rewind,就是撤销一次回退,只能用一次。真回退之后给;预览里也可能有:
   *  文件已经是那时的样子了,而退到这儿的那次还没撤销过(那次的回包可能半路丢了,他得有地方再拿到);
   *  或者还有文件要改,因为退到这儿的那次半路断了(Selena 退出、节点重启)。 */
  undo?: string
  /** 拿来的撤销凭据作废了(用过了、过期了、快照被回收了):再点也没用,按钮该收走。 */
  undoGone?: true
  /** Friendly error text if the preview couldn't run. */
  error?: string
}

/** 撤销凭据长这样。它归**发它的那张回退点表**管,和当前会话是谁的没关系 —— 标签可能已经换了引擎。 */
export const REWIND_UNDO_PREFIX = 'undo:'
export const isRewindUndo = (id: string): boolean => id.startsWith(REWIND_UNDO_PREFIX)

/** 真回退的回包:干跑那份的清单换成个数。 */
export function rewindResultOf(r: RewindPreview): RewindResult {
  return {
    ok: r.canRewind,
    filesChanged: r.filesChanged.length,
    ...(r.undo ? { undo: r.undo } : {}),
    ...(r.undoGone ? { undoGone: true as const } : {}),
    ...(r.error ? { error: r.error } : {})
  }
}

/** One past session as shown in the history browser (newest first). Single source of
 *  truth for the shape — main (listProjectSessions), preload, and the renderer hook all
 *  use it so adding a field here doesn't drift across layers. */
export interface SessionSummary {
  id: string
  mtime: number
  title: string
  /** True when `title` is a REAL title — the CLI's AI-generated summary, or a user rename —
   *  rather than the raw first-prompt fallback. Lets an open tab adopt authoritative titles
   *  (staying consistent with this list) without clobbering its short first-message
   *  placeholder while the AI title is still pending. */
  realTitle: boolean
  /** Auto-assigned (classifier) + user-adjusted tags, for classification/filtering. */
  tags: string[]
  /**
   * 这份记录的 jsonl 在**跑这段会话那台机器**上的绝对路径。**远程项目没有这个字段**
   * (控制面算不出对面的 home,见 main/session-repo.ts 的 `transcriptPathAt`)。
   *
   * 唯一的消费者是 `@` 引用:正文里给路径,主对话才有办法把那段会话真的读回来 ——
   * 它手里只有 Read/Grep/Glob,没有任何能吃 sessionId 的工具。
   */
  transcriptPath?: string
}

/**
 * 一次「列这个项目的历史」的结果 —— 列表 **+ 读不到时的人话**。  (§5.6 / B4.5)
 *
 * ⚠️ 为什么不能只回 `SessionSummary[]`:会话记录躺在**跑它的那台机器**上,而远程引擎那侧
 *    读不到(隧道断 / 节点没起来)时,一个空数组在屏幕上就是「暂无历史对话」——
 *    和「这个项目真的还没聊过」一模一样。231 段会话在 VM 里躺着,界面说没有,没有任何报错。
 *    所以「读不到」必须有自己的形状,一路带到侧栏说出口。
 * ⚠️ `error` 在时 `sessions` 一定是空的;但反过来不成立(空且无 error = 真的没聊过)。
 */
export interface SessionListing {
  sessions: SessionSummary[]
  /** 读不到时给人看的一句话。 */
  error?: string
  /** 有一个引擎的记录没读到、其余照列时的那句话。`error` 和它都缺席 = 这一份是完整的。 */
  partial?: string
}

/** Reasoning effort the user can pick per run (mirrors the SDK's EffortLevel). */
export type AgentEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

// Permission mode —— 定义和四档说明在叶子 engine-types.ts(留在这里 engines.ts 一 import 就成环)。
export type { AgentMode } from './engine-types'
import type { AgentMode, HarnessRuntime } from './engine-types'

/** An image the user pasted/dropped into the composer, sent as a message content block. */
export interface ImageInput {
  /** e.g. 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'. */
  mediaType: string
  /**
   * Base64 (no data: prefix). Present for a live/just-pasted image; ABSENT on a
   * restored image, which carries only `id` and is fetched via the selena-img:
   * protocol. The SDK send path uses this and skips ref-only images.
   */
  dataBase64?: string
  /**
   * Content-addressed id (`<sha256>.<ext>`) in the on-disk sidecar store, set once
   * `images.save` persists the image. Lets a restored conversation re-render the
   * thumbnail/lightbox without bloating the JSON state blob with base64.
   */
  id?: string
}

/** A persisted reference to a stored image (no base64 — resolved via selena-img:). */
export interface ImageRef {
  mediaType: string
  /** `<sha256>.<ext>` — the sidecar filename in userData/images. */
  id: string
}

/** Per-run knobs the renderer can set. Omitted → SDK defaults. */
export interface AgentRunOptions {
  model?: string
  /**
   * 思考强度。
   *
   * ⚠️ **缺席 ≠ 重置为默认**。会话已经存在时,缺席表示"别动这个字段"。手机那条路
   * (remote-chat → runTurn)本来就不带这些字段,按默认值处理的话,手机发一句就会把电脑上
   * 刚调好的会话打回 high。model / ultracode / mode 同理。
   */
  effort?: AgentEffort
  /** Ultracode mode (xhigh + workflow orchestration). Implies effort 'xhigh'. */
  ultracode?: boolean
  /** Fast 档开没开(见 `ModelChoice.fast`)。同样是缺席 = 别动它;关掉要明着给 `false`。 */
  fast?: boolean
  /** Permission mode. */
  mode?: AgentMode
  /**
   * SDK session id to resume. Consumed only when the tab's session is first
   * created (e.g. after an app restart); ignored once a live session exists.
   * Lets a restored conversation continue where it left off (S1).
   */
  resume?: string
  /**
   * Project id whose directory becomes the session cwd (S3). Consumed at session
   * creation; main maps id→dir authoritatively (unknown id → current project).
   */
  projectId?: string
  /**
   * 这一句只对这个引擎聊的那段说(回退 / 撤销之后自动补的那句)。没有活着的会话、项目又已经换了别的引擎
   * ⇒ 不发:原来那段接不上,发出去就是替他另开一段新对话。
   */
  engine?: HarnessRuntime
  /** Images pasted/dropped into the composer, sent with this turn as content blocks. */
  images?: ImageInput[]
  /**
   * 会话层覆盖(§6.5.7,`PersistedTab.layer`)。和 `resume`/`projectId` 同一条规矩:
   * **只在建会话那一刻读一次**——已经活着的会话上,MCP 走专门的 `agent.setMcp`
   * 单独热切换(有自己的控制协议,不像权限名单能"下次现读就是最新"),放行名单这层
   * 今天没有会话内的编辑入口(还没有 UI 会写它),但解析链已经认这个字段。
   */
  layer?: { mcp?: Record<string, boolean>; perm?: PermissionRules }
  /**
   * 本端已经乐观画出来的那个用户气泡的标记。main 把它带回 `user` 事件里,本端见到同 id
   * 就跳过、别的屏幕(另一个窗口 / 手机)照常画。见 AgentEvent 的 `'user'`。
   */
  echoId?: string
  /**
   * 广播给别的屏幕的**显示文本**。
   *
   * ⚠️ 和 `prompt` 刻意分开:`prompt` 是 wire 文本,附件已经织成「参考文件(请查看):…」
   * 那一大段 —— 那是给模型看的,不是用户打的字。缺省时退回 `prompt`(总比不显示强)。
   */
  displayText?: string
}

/** The value returned by a completed `agent:run` invocation. */
export interface AgentRunResult {
  runId: string
  /** The resumable session id, or null if the run failed before `init`. */
  sessionId: string | null
  /** True only when the SDK result subtype is `success`. */
  ok: boolean
  summary: string
}

// ── P1-5:main handler 契约类型(shared/api/agent.ts 与 main/agent-ipc.ts 各标一次同一个
// 具名类型,而不是各写一份长得一样的内联字面量)——4 个高频域的一部分,见
// 设计文档。

/** `agent:set-mcp` 的返回。永远不会因为下游 reject 而失败(见 agent-ipc.ts 里的注释),
 *  所以只有单一 ok 位,没有 error。 */
export interface SetMcpResult {
  ok: boolean
}

/** `agent:catch-up` 的返回——窗口关着那段时间(手机可能一直在用)攒下的事件。
 *  `gap` 为真 = 中间有一段连环里都没有了,不是"补全了但为空"。 */
export interface CatchUpResult {
  events: AgentEvent[]
  gap: boolean
}

/** `agent:session-rename` 的返回。`title` 是应用后的值(空字符串输入 ⇒ 清空 ⇒ null)。 */
export interface RenameSessionResult {
  ok: boolean
  title: string | null
}

/** `agent:session-delete` 的返回。`error` 说明没删掉的原因(引擎够不着这台机器,或删除本身
 *  失败)——`ok: false` 但没有 `error` 时是「sessionId 参数本身不对」这种更早的失败。 */
export interface DeleteSessionResult {
  ok: boolean
  error?: string
}

// ── AskUserQuestion 的答案:一套只能有一份 ──────────────────────────────────
//
// 桌面向导和手机那张卡都走下面这两个函数。**它们此前各写了一遍,而手机那份的键是错的**
// (见 `answersForQuestions` 的警告)。

/**
 * 「哪一题选了什么」→ SDK 认的那张表。
 *
 * ⚠️ **键必须是题目原文(`question`),不是 `header`。** SDK 是按原文匹配的;拿 header
 * 当键的后果不是报错,是**一题都对不上** —— 工具于是回一句"用户没有回答"、模型按没答
 * 继续走,而人明明点了。手机端曾经就是 `header || question`(用户实测两次都被判成没答),
 * 这也正是为什么这段逻辑不许再有第二份。
 *
 * 多选用 `', '` 连(桌面向导的既有行为)。**没选的那题整条不写**,不写空串 —— 空串在
 * SDK 那边是"答了个空答案",而事实是没答;两者对模型的含义完全不同。
 */
export function answersForQuestions(
  questions: ReadonlyArray<{ question: string }>,
  pickedAt: (index: number) => string | readonly string[] | undefined
): Record<string, string> {
  const out: Record<string, string> = {}
  questions.forEach((q, i) => {
    const picked = pickedAt(i)
    const text = (typeof picked === 'string' ? picked : (picked ?? []).join(', ')).trim()
    if (text) out[q.question] = text
  })
  return out
}

/** 一张答案表最多认这么多题 / 每条答案最多这么长 —— 网络那头给什么都不该原样进 SDK。 */
const MAX_ANSWERS = 8
const MAX_ANSWER_LEN = 2000

/**
 * 把**网络上收来的**答案夹成 `AgentAnswer`。认不出来的一律当「跳过」(fail-closed)。
 *
 * 为什么必须有这一层:远程那条路上,`answer` 原来是整个对象直接透传、最后成为
 * `updatedInput.answers` 交给 SDK —— 嵌套对象/超长文本/几百个键都进得去。
 * `REMOTE_OPS` 的门槛之一正是"入参窄到只够办这一件事"。
 */
export function coerceAgentAnswer(raw: unknown): AgentAnswer {
  if (!raw || typeof raw !== 'object') return { kind: 'cancel' }
  const o = raw as Record<string, unknown>
  if (o['kind'] !== 'answer') return { kind: 'cancel' }
  const src = o['answers']
  if (!src || typeof src !== 'object' || Array.isArray(src)) return { kind: 'cancel' }
  const answers: Record<string, string> = {}
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    if (typeof k !== 'string' || !k || typeof v !== 'string' || !v) continue
    if (Object.keys(answers).length >= MAX_ANSWERS) break
    answers[k.slice(0, MAX_ANSWER_LEN)] = v.slice(0, MAX_ANSWER_LEN)
  }
  // 一条都认不出来 = 没答,别拿一张空表去冒充"答了"。
  return Object.keys(answers).length > 0 ? { kind: 'answer', answers } : { kind: 'cancel' }
}
