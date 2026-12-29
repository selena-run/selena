// The conversation/tab model types shared across the chat UI. Extracted from App.tsx
// (P-step 9) so the discriminated unions every timeline / per-conversation / preview
// feature extends (ChatItem, RightTab, Tab) live in a tiny stable file instead of
// colliding inside App.tsx alongside ~5000 unrelated lines.

import type {
  AgentMode,
  AgentQuestion,
  ImageInput,
  NoticeKind,
  NoticeMeta,
  PermissionRequest,
  SessionMeta,
  SlashCommandInfo,
  SubagentEntry,
  TodoItem,
  ToolFileChange,
  ToolFileRef,
  ToolTaskChange
} from '../../shared/agent'
import type { BgNotePlace } from '../../shared/agent-events'
import type { HarnessRuntime } from '../../shared/harness'
import type { ExitReason } from '../../shared/api/terminal'
import type { BgNote } from '../../shared/bg-note'
import type { HostSyncPhase } from '../../shared/host-exec'
import type { PluginPanelAt } from '../../shared/plugins'
import type { EffortChoice, TabLayer } from '../../shared/store'
import type { MdLevel } from './md-detect'

/**
 * 一次 `run_on_host` 的**实时输出**在时间线上的落点 —— 就是那张工具卡自己。
 *
 * 为什么不新造一张卡:这次调用在时间线里**本来就有身份**(`toolUseId`),再造一个浮窗/
 * 面板就是再造一份身份,而"那段输出没有身份"正是第一版浮窗方案被否掉的理由(见
 * main/harness/host-term.ts 的头注)。挂在卡上,关掉再展开还是同一路,刷新也不会变孤儿。
 *
 * **瞬时字段**:`sealLog` 存盘/读盘都会剥掉(同 `heartbeat` 的待遇)。理由是这一路的输出
 * 活在主进程的 pty 表里(`terminal.ts` 的 `finished` 只留最近 20 条),重开窗口之后那个
 * termId 多半已经不在了 —— 存下来只会画一块永远黑着的终端。刷新后卡上退回 tail 文本,
 * 那份是**真的**存在会话记录里的。
 *
 * ⚠️ 刷新时**还在跑**的那一路不会失联:⌘R 不换 webContents.id ⇒ main 那张 pty 表原样活着,
 *    App 挂载时从 `terminal.list()` 重建底部面板的 tab,而宿主执行那一路带着 `commandId`
 *    (= termId,见 host-term.ts),所以它会以一条 dock tab 的形态回来,停止按钮照旧够得着。
 */
export interface HostRunView {
  /** 命令全文——卡上那行标题读它,也是配对时的键(见 host-run-claim.ts)。 */
  command: string
  /**
   * 那一路 pty 的 id(`hostexec-<runId>-<seq>`)。`<TerminalPanel mode="attached">` 直接接它。
   *
   * **可选,而且常常晚到**:这张卡的宿主执行状态从**同步**那一刻就开始了,而 pty 要等同步
   * 拉完才起得来(rsync 带 `--delete`,进不了那条脚本,只能跑在 pty 之外)。缺席 = 还在同步,
   * 或者同步失败了 —— 那正是以前界面上那段黑洞。
   */
  termId?: string
  /**
   * 同步那一步到哪儿了({@link HostSyncPhase})。缺席 = 老接线/没人报。
   *
   * 它回答的是三个一眼要看到的问题:这趟**做没做**同步(`reused` = 没做)、**完没完**
   * (`syncing` vs `synced`)、**花了多久**(`ms`)。
   */
  sync?: HostSyncPhase
  /** pty 结束了。缺席 = 还在跑。判成功只能是 `reason === 'exit' && code === 0`(见 ExitReason)。 */
  exit?: { code: number; reason: ExitReason }
  /**
   * 这一路已经**转后台**了(超过 20 秒还没完,工具先返回了 tail)。卡还接着这一路,
   * 所以输出继续往下流 —— 比"工具返回了 tail、真输出在别的地方"连贯。
   */
  detached?: boolean
}

/**
 * 一条从 main 来的宿主执行消息:**两个配对键 + 要合并进卡里的那一小块状态**。
 *
 * 一路宿主执行会发好几条(开始同步 → 同步完 → pty 起来了),它们走**两条不同的通道**
 * (`host-exec:sync` / `host-exec:tab`),但落到同一张卡上。收成同一个形状,是为了让
 * "认哪张卡"这件事只有一份实现 —— 见 host-run-claim.ts 的头注。
 */
export interface HostRunSignal {
  /** 哪段对话(= tab id / 事件流里的 runId)。 */
  runId: string
  /** 命令全文。配对键,也是卡上那行标题。 */
  command: string
  /** 要合并进 `ChatItem.hostRun` 的那一块。`command` 不在里面:它是键,不是状态。 */
  patch: Partial<Omit<HostRunView, 'command'>>
}

/**
 * A file attached to a user turn as context (composer 附件 / @ 引用). Persisted as
 * METADATA only — a project file is referenced by `path` (the agent Reads it), and an
 * uploaded text file's inlined content is dropped after send (only its `name` remains),
 * so the state blob never bloats.
 */
export interface ChatAttachment {
  kind: 'project-file' | 'project-dir' | 'upload-text'
  /** Project-relative path — set for 'project-file' / 'project-dir'. */
  path?: string
  /** Basename — set for 'upload-text'. */
  name?: string
  /** True when an uploaded text file was inlined truncated. */
  truncated?: boolean
}

/**
 * A file STAGED in the composer for the next turn (「+」菜单 / @ 引用). Richer than the
 * persisted {@link ChatAttachment}: an uploaded text file also carries its `content`,
 * which is woven into the wire message on send and then dropped (never persisted).
 */
export type Attachment =
  | { kind: 'project-file'; path: string }
  /** 一个**文件夹**(`@` 的文件夹源)。和 project-file 一样只传路径、不内联内容 —— 引擎
   *  自己 Glob/LS 进去;chip 上画的是文件夹图标,不能长得和文件一样(不然读的人以为
   *  附的是一个文件)。 */
  | { kind: 'project-dir'; path: string }
  | { kind: 'upload-text'; name: string; content: string; truncated: boolean }

/**
 * 一条对话没发出去的东西。存在 App 的 draftsRef 里,活得比 <Composer> 的挂载久。
 * 2026-11-07 从 chat-views.tsx 挪到这里:blank-tab.ts(⌘⇧T 判空,B13)要读它的字段全集,
 * 而 chat-views 又要调 blank-tab 的 draftHasContent —— 类型留在 chat-views 就成了
 * blank-tab ↔ chat-views 的环(import-cycles 卫兵连 `import type` 也算边,见那份测试的说明)。
 */
export interface ComposerDraft {
  input: string
  images: ImageInput[]
  atts: Attachment[]
}

/**
 * 每一条都可能带的时刻(epoch ms)—— 聊天里「提问 / 回复」挂的那几个时间就从这儿来(渲染见
 * chat-time.ts)。**缺席 = 不知道**,渲染层就不画,绝不拿别的时刻(读盘时间、文件 mtime)去凑:
 * 这个字段 2026-12-09 才有,之前存下的冷底稿全都没有。
 *
 * 来源只有三处,都是"那件事真正发生的时刻",不是"这个窗口看见它的时刻":
 *  · 实时事件:main 在广播口(fanout.ts 的 `broadcast`)盖的 `ts`,reducer 建条目时抄过来 ——
 *    补齐 backlog 重放的那一段也拿到原始时刻,而不是重放那一刻的 `Date.now()`;
 *  · 本端乐观画的提问气泡:按下发送那一刻(App.tsx);
 *  · 历史回放:jsonl 每行自带的 `timestamp`(transcript-parse.ts)。
 */
export interface ChatItemStamp {
  at?: number
}

export type ChatItem = ChatItemStamp & (
  | {
      id: number
      kind: 'user'
      text: string
      images?: number
      imageData?: ImageInput[]
      /** Files attached as context for this turn (metadata only — see ChatAttachment). */
      attachments?: ChatAttachment[]
      /** S6 file-rewind target for this turn (the CLI's replayed-user-message uuid), if
       *  captured — drives the 「恢复到此处」affordance on the bubble. */
      rewindUuid?: string
      /**
       * 这个气泡是本端乐观画出来的,`echoId` 是它的标记。main 广播回来的 `user` 事件
       * 带着同一个 id ⇒ 跳过,不画第二遍;别的屏幕没有这个标记,照常画。
       */
      echoId?: string
      /**
       * 这一轮开始 / 结束时的工作区快照(AgentEvent `turn-snapshot`,挂法见 turn-snap.ts)。
       * 只有 git 项目、只有这个功能上线之后发的话才有 —— 没有就是没有,入口不出现。
       */
      snap?: TurnSnapMark
      snapEnd?: TurnSnapMark
    }
  // `sourceUuid` = 产出这条气泡的那条 SDK assistant 消息自己的 uuid(设计文档
  // §2/C 批)——不进画面,只给 `retract` 事件(见 shared/agent-events.ts)按 uuid 撤回用。
  /**
   * `orphaned` —— **这段话只有屏幕上有,模型那头没有**。
   *
   * 她的正文有两条来源:流式 delta(一个字一个字)和随后那条完整的 SDK 消息(权威版本)。
   * 只有权威版本会进 jsonl,而下一轮的上下文正是从 jsonl 重建的。权威版本永远不来的那些
   * 场合,那段话就留在 Selena 自己的冷底稿里、模型一个字都看不见(2026-09-18 实测:用户
   * 接着打「继续」,她换了一套说法重答,因为她根本不知道自己说过什么)。
   *
   * ⚠️ **「按停止」不在此列**,别照直觉把它算进来。2026-09-19 用 e2e/labs/_interrupt-trace.mjs
   *    抓过真实事件流:CLI 在 `interrupt()` 之后会**补一条完整的 assistant 消息**(text 和
   *    已流出的一字不差)并落盘,所以那段正文是**在**上下文里的。差别在于中断是 CLI 本地
   *    感知得到的事(补得了),而断网是连接断了(补不了)。命中这个标的是:断网、关窗口时
   *    正在流的那一段 —— 判据统一在 `sealItem`,不按原因分叉。
   *
   * 不标的后果不是"少个提示",是**用户会按错误的前提往下问** —— 以为她记得刚才那段,
   * 于是只说"就按你上面说的第二条来"。渲染层据此加一行灰字说明(chat-views 的
   * 'assistant' 分支)。打标的地方只有一处:`sealItem` 在没拿到权威版本时封口(chat-log.ts)。
   */
  //
  // `endAt` —— 这一段**说完**的时刻:权威版本(`assistant-text`)到达时盖。`at` 是它开始出字的
  // 时刻。回复上挂的「09:18 · 用时 3 分钟」认的是一轮最后一段的 `endAt`;没有它(被中途封口、
  // 老存档)就只写 `at`、不写用时 —— 拿开始时刻充当完成时刻会把用时报少。
  | {
      id: number
      kind: 'assistant'
      text: string
      streaming?: boolean
      sourceUuid?: string
      orphaned?: boolean
      endAt?: number
    }
  // `startedAt`/`tokenStart` (transient) are stamped when the streamed thinking bubble
  // opens; `seconds` and `tokens` are derived on seal — drive the VS Code CC-style
  //「思考了 Ns · Nk tokens」label (tokens = output generated while thinking).
  // `sourceUuid` 同上一条。
  | {
      id: number
      kind: 'thinking'
      text: string
      streaming?: boolean
      startedAt?: number
      seconds?: number
      tokenStart?: number
      tokens?: number
      sourceUuid?: string
      /** 这个还开着的节点归哪一次 thinking-start(渲染层自己盖的戳,见 chat-log.ts 的
       *  `StampedAgentEvent` / `thinkStamper`)。只活在 streaming 期间,封口时摘掉、不落盘。 */
      thinkSeq?: number
    }
  | {
      id: number
      kind: 'tool'
      toolUseId: string
      label: string
      tool: string
      detail?: string
      done: boolean
      /** The model's one-line description of the call (Bash/Task `description`). */
      brief?: string
      /** VS Code-style arg digest shown after the tool name (Read → "App.tsx (lines …)"). */
      argSummary?: string
      /** Structured Edit/Write change → red/green diff card. */
      change?: ToolFileChange
      /** File + line span a Read touched → the row becomes a click-to-open-and-select link. */
      fileRef?: ToolFileRef
      /** 结构化待办改动(mcp__selena__* 待办工具)→ 秘书时间线渲染成领域卡而非通用工具卡。 */
      taskChange?: ToolTaskChange
      /** Trimmed tool_result text → the OUT row (Bash/MCP; errors always). */
      output?: string
      isError?: boolean
      /**
       * 长调用的"还活着"心跳 / 子代理重试(`tool-heartbeat` 事件,设计文档
       * §1.2 A 批)。**瞬时**——`chat-log.ts` 的 `sealLog` 在存盘/读盘时都会把它剥掉
       * (同 `streaming` 那批字段的待遇),刷新后这行标记自然消失,不是"数据丢了"。
       */
      heartbeat?: { elapsedSeconds: number; retry?: { attempt: number; maxRetries: number; errorCategory: string } }
      /**
       * 这次调用**内部**那个子代理说的话和它自己调的工具(`subagent` 事件,§7 A′ 批)。
       * 只有 `Task`/`Agent` 这类派子代理的工具卡会有。
       *
       * 和 `heartbeat` 相反,这个**要存盘**:它是子代理这段工作的唯一记录(SDK 不把子代理
       * 对话写进会话 JSONL,刷新之后没有第二个地方能重新拿到)。
       */
      nested?: SubagentEntry[]
      /**
       * 这次调用是一次**宿主执行**,而且那一路 pty 就接在这张卡上(见 {@link HostRunView})。
       * 只有 `mcp__selena_host__run_on_host` 的卡会有,而且只有短命令会有 —— 长跑的仍然去
       * 底部面板(那儿才有停止按钮和 `watchUrl` 开预览)。同 `heartbeat`,**瞬时,不存盘**。
       */
      hostRun?: HostRunView
      /** 同 'assistant'/'thinking' 上的 `sourceUuid`——只在 start 事件带了 `uuid` 时才有。 */
      sourceUuid?: string
    }
  // A TodoWrite snapshot inline in the timeline (VS Code CC「Update Todos」).
  | { id: number; kind: 'todos'; todos: TodoItem[] }
  // `detail` = 机器原文(节点侧 stderr 尾巴),折叠在「详情」里;见 agent-events.ts 上那段。
  // `noticeKind` / `meta` = 这句话是哪一类 + `guard` 那档的结构化字段,两者的语义同样在
  // agent-events.ts 上(这里是它在渲染层的镜像,字段名刻意一字不差)。
  | {
      id: number
      kind: 'notice'
      level: 'info' | 'warn' | 'error'
      text: string
      detail?: string
      noticeKind?: NoticeKind
      meta?: NoticeMeta[]
      /** 回退那条通知才有:撤销凭据(`RewindResult.undo`),在就画「撤销这次回退」。撤销成了就摘掉。 */
      undo?: string
      /** 正在撤销(瞬时,不存盘)。 */
      undoing?: boolean
    }
  | { id: number; kind: 'result'; ok: boolean; summary: string }
  // Q2: a compact "本轮小结" inserted at the turn boundary (what the agent just did).
  | { id: number; kind: 'summary'; text: string }
  // S6: a restore point — roll files back to here. `uuid` → agent.rewind.
  // `files` = 这一轮落盘的文件绝对路径(D 组的地面真相,比工具卡全 —— 见 agent-events.ts
  // 上那段注释)。**可选**:2026-08-18 之前存下来的会话历史里没有它。
  | {
      id: number
      kind: 'checkpoint'
      uuid: string
      fileCount: number
      files?: string[]
      restoring?: boolean
      restored?: boolean
    }
  // A mid-conversation model change → a centered wavy divider marking the switch.
  | { id: number; kind: 'model-switch'; model: string }
  /**
   * 会话分隔线(秘书):上面那些话模型已经不记得了(`new`),或者这一段接着上面继续(`resumed`)。
   *
   * 它标的是**模型侧**的边界,不是画面上的 —— 画面从来没断过(历史一直在),断的是她的记性。
   * 秘书默认不 resume,所以这条线在她那儿是常客。
   */
  | { id: number; kind: 'boundary'; mode: 'new' | 'resumed' }
  /**
   * 子代理进度面板(设计文档 §1.2 A 批)——一个 `taskId → SubtaskView` 的表,
   * 每来一条 `subtask` 事件就按 `taskId` 合并进这张表(不是替换整个 `tasks`,单个 task 内部
   * 的字段也是合并不是替换,见 chat-log.ts 的 `applySubtaskEvent`)。跟 `todos` 面板一个位置
   * (紧跟在触发它的那次工具调用附近),但语义不同:`todos` 是"她自己列的计划"(全量替换),
   * 这个是"引擎报的客观进度"(增量合并),两者不共用同一个 reducer。
   */
  | { id: number; kind: 'subtasks'; tasks: Record<string, SubtaskView> }
  /**
   * 后台任务回报 —— 时间线上的小铃铛(AgentEvent `bg-note` / 历史的 `bgnote`)。
   * `wake` 那枚开启新的一段(她是被它叫醒的),画在那一轮回复的名字旁;`mid` 那枚就地画在
   * 它到达的位置。相邻同处的多条合并进同一个 `notes`(标签上 ×N)。**要存盘**:历史回放也
   * 只能从 jsonl 里重新解析出同样的东西,两边一致才是用户要的。
   */
  | { id: number; kind: 'bgnote'; place: BgNotePlace; notes: BgNote[] }
)

export type UserChatItem = Extract<ChatItem, { kind: 'user' }>

/** 一张工作区快照的结果 —— `sha` 和 `error` 二选一。`skipped` = 没拍进来的未跟踪文件个数。 */
export interface TurnSnapMark {
  sha?: string
  skipped?: number
  error?: string
}

/** 子代理进度面板里的一行——字段含义见 shared/agent-events.ts 上 `subtask` 事件的注释。 */
export interface SubtaskView {
  taskId: string
  description?: string
  /** 只有 `Task` 工具派出去的真子代理才有(SDK 原话:Subagent type for Task tool subagents)。 */
  subagentType?: string
  /** `local_agent` / `local_bash` / `local_workflow` / `mcp_task` …… SDK 侧是个开放字符串。 */
  taskType?: string
  /** workflow 脚本 `meta.name`,只在 `taskType === 'local_workflow'` 时有。 */
  workflowName?: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'killed' | 'paused' | 'stopped'
  totalTokens?: number
  toolUses?: number
  durationMs?: number
  lastToolName?: string
  summary?: string
  error?: string
  isBackgrounded?: boolean
  outputFile?: string
  skipTranscript?: boolean
  /** 杂务任务(秘书巡检那类)。不计进标签上的后台点 —— 理由见 agent-events.ts 同名字段。 */
  ambient?: boolean
}

/**
 * Full content of a tool card's detail body, shown in a wide Monaco modal when the
 * inline card is clipped (inline cards never scroll — that would hijack the
 * conversation's wheel scroll; 「点击展开」opens this instead, VS Code style).
 * `diff` → a side-by-side Monaco diff (before/after joined from the edit hunks);
 * `io` → IN(着色的命令/参数)在上、OUT 在下(Monaco 原文,或判别为 md 时可切「渲染」)。
 */
export interface ToolDetail {
  variant: 'diff' | 'io'
  /** 哪张卡 —— io 弹窗按卡记住「原文 / 渲染」选了哪档(会话内)。 */
  toolUseId: string
  title: string
  /** 模型给这次调用写的一句话描述(Bash/Task 的 `description`),进标题栏。 */
  brief?: string
  /** File path shown in the modal header (diff). */
  fileName?: string
  /** For Monaco language detection (diff → by extension). */
  path?: string
  /** Monaco language id (io → 'plaintext'). */
  language?: string
  added?: number
  removed?: number
  failed?: boolean
  /** diff variant: original / modified reconstructed from the hunks. */
  before?: string
  after?: string
  /** io variant: IN(Bash 命令 / MCP 参数)。 */
  inText?: string
  /** IN 的着色语言:Bash → 'shell',MCP 参数是 JSON → 'json',其余 'plaintext'。 */
  inLanguage?: string
  /** io variant: OUT,**已剥掉**开头的 `Exit code N`(进 `exitCode`)。 */
  outText?: string
  /** 从 OUT 开头剥出来的退出码;没有就是 null。 */
  exitCode?: number | null
  /** OUT 像不像 md(md-detect.ts):none 不出切换,weak 默认原文,strong 默认渲染。 */
  md?: MdLevel
}

// EffortChoice ('low'|…|'max'|'ultracode') is defined in ../../shared/store and
// imported — the slider adds an 'ultracode' position beyond the SDK levels.

/** A Plan-Mode proposal awaiting review, shown in the preview「方案」tab (C6).
 *  ⚠️ 它挂在 `Tab.plan` 上,**不挂在那个 doc 右标签里** —— 标签只是"这会儿在看它"的一个
 *  视图,× 掉不该把方案本身销毁:没决定的方案一旦丢了,SDK 那一端还卡在等回答,而这边既
 *  没有卡片也没有 tab,那一轮就再也点不动了(只能中断)。 */
export interface PlanDoc {
  requestId: string
  markdown: string
  /** Set once the user approves/adjusts — hides the action buttons, keeps the doc. */
  decided?: 'allow' | 'deny'
}

/**
 * 这份方案还在等人表态 —— 和 `t.perms.length>0 || t.asks.length>0` 同一个"球在用户脚下"的信号,
 * 但 `ExitPlanMode` 的请求从不进 `t.perms`(见 App.tsx 里 `req.tool === 'ExitPlanMode'` 那段:
 * 正文直接写进了 `tab.plan`)。任何判"这条标签要不要等用户"的地方(project-signals.ts 的
 * `tabFacts` / TabStrip / StatusBar)都要把这一条算进去,否则等方案确认期间标签会一直显示成
 * "AI 还在自己跑"的转圈,而不是"球在你脚下"的琥珀点。
 */
export function planPending(t: Pick<Tab, 'plan'>): boolean {
  return !!t.plan && !t.plan.decided
}

/** 一件转到后台、还在跑的活 —— `Tab.bgTasks` 的元素,字段原样取自 `bg-tasks` 快照。 */
export interface BgTask {
  taskId: string
  taskType: string
  description: string
}

/**
 * 后台还有几件活在跑。**只从 `bgTasks` 算,不存** —— 理由见 `Tab.bgTasks` 上那条 ⚠️。
 * 标签第三档状态位、⌘W 宽限期、项目条的 busy 都认这一个函数。
 */
export function bgCountOf(t: Pick<Tab, 'bgTasks'>): number {
  return t.bgTasks?.length ?? 0
}

/**
 * One right-pane tab. A `site` tab owns a native WebContentsView (id === tab id);
 * a `doc` tab renders in the DOM (today: a Plan-Mode proposal). Multiple may be
 * open at once per conversation; the engine shows only the active one.
 */
export type RightTab =
  | {
      id: string
      kind: 'site'
      title: string
      /** 工具条上显示的那行 —— 已经掐短了(见 shortRelPath),不是原始值。 */
      loadedName: string | null
      /** 掐短之前的全路径,只用来做 title。URL 来源的没有(label 本身就够短)。 */
      loadedFull?: string | null
      /**
       * I 组:这个预览是某一路长跑命令探到端口后自动开的,值 = 那一路 pty 的 termId。
       *
       * 它同时买到两件事:① **复用** —— termId 的编法是 `run-<项目>-<命令>`(确定、无自增),
       * 所以"同一条命令停掉再跑"天然落回同一个 tab,而不是每跑一次多攒一个;
       * ② **标「已停」** —— 命令退出时那条 `terminal:exit` 带的就是 termId,认得出是哪个 tab。
       *
       * 手动开的 / 载入产物的 site tab 没有这个字段。
       */
      termId?: string
      /** 那一路命令已经退出了 —— 标题后面缀「(已停)」。页面内容留着,人还看得见最后一屏。 */
      stopped?: boolean
    }
  /** 一个"摊开文档"的视图。今天只有方案一种,正文读 `Tab.plan`(见那条注释)。 */
  | { id: string; kind: 'doc'; title: string }
  /** 单独摊开一个文件(2026-08-20):从文件树拖到标签条 / 右键「在新标签页中打开」——
   *  比在「代码」tab 里选中它多占的是**整块右侧面板的宽度**。`path` 是项目相对路径,项目按
   *  这条会话自己的 `Tab.projectId` 解析(同 openInEditor 的算法),不单独存一份。只读:
   *  跟着磁盘改动自动刷新(FilePreviewPane 订阅 fs.onChanged),但没有编辑能力 —— 要改
   *  内容得点头上那颗「在编辑器中打开」跳回「代码」tab。 */
  | { id: string; kind: 'file'; title: string; path: string }
  /**
   * 插件的面板。只待在常驻区(`pinnedTabs`),来去由 `reconcilePluginTabs` 对账。
   * `manual` = 他从 M-x 或插件详情页打开的:判为不适用时不撤。
   */
  | { id: string; kind: 'plugin'; title: string; glyph: string; at: PluginPanelAt; manual?: boolean }

/** One conversation tab — its own session (runId === tab id), log, and settings. */
export interface Tab {
  id: string
  /** The project this conversation belongs to; the tab bar shows only the current project's tabs. */
  projectId: string
  title: string | null
  /**
   * ⚠️ **只读,只许换引用**:更新一律先 slice/map 出新数组再整个换掉。持久化靠「引用变没变」判断
   * 这个 tab 的日志要不要重发(chat-log.ts 的 persistTabsDelta)—— 原地 push/splice 不换引用,
   * 这次改动就**静默落不了盘**,不报任何错。所以这里用类型挡住,不靠人记。
   */
  items: ReadonlyArray<Readonly<ChatItem>>
  perms: PermissionRequest[]
  asks: AgentQuestion[]
  running: boolean
  model: string
  effort: EffortChoice
  mode: AgentMode
  /** Live/last token + cost usage for the status line + turn summary (C1). */
  usage: {
    turnTokens: number
    thinkingTokens?: number
    sessionTokens: number
    turnCostUsd: number
    sessionCostUsd: number
    /** Input-side context size of the latest turn (③ memory meter). Forward-filled across
     *  mid-stream frames that don't carry it. */
    contextTokens?: number
  } | null
  /** Wall-clock start of the current turn (ms) — drives the elapsed timer (C1). */
  startedAt: number | null
  /** This conversation's right-pane tabs (site previews + doc views) and the active one. */
  rightTabs: RightTab[]
  activeRightId: string
  /** 这个会话最近一份 Plan-Mode 方案(C6)。活在会话上而不是那个 doc 标签里,所以关掉标签
   *  还能再打开;让 AI 调整之后到来的新方案会覆盖它(旧的那份已经作废)。 */
  plan: PlanDoc | null
  /** SDK session id (from the `session` event); persisted so the tab resumes after restart (S1). */
  sessionId: string | null
  /** 这段对话建出来的时间(ISO)。手机端排序的兜底:刚建的会话还没有会话文件、
   *  读不到 mtime 时,`listChats` 拿它顶上,别让新对话排到时间轴的最后面。 */
  createdAt: string
  /** 色签 0..4(手账皮的索引贴按它上色)。建标签时分配、之后固定,见 tab-tint.ts。
   *  缺席只在"刚 emptyTab 出来、还没进 tabs[]"那一刻 —— 进数组的路都过 `fillTints`。 */
  tint?: number
  /**
   * 这段会话**此刻绑着的账号 id** —— 主进程在 `session` 事件上盖的章(建会话那一刻解析的结果,
   * 见 `AgentEvent.session` 的 `accountId`)。缺席 = 还没建过会话 / 老存档。
   *
   * 为什么必须是"章"而不是渲染层自己算:账号连同 baseUrl/令牌是建会话那一刻组进子进程 env 的,
   * **没有热切换机制**。项目改绑账号之后,渲染层现算的答案立刻变成新账号,而这段对话还在烧旧的
   * (2026-09-04 那次 chip 显示错账号的根因)。composer 的 AccountChip、「默认」模型行、活会话
   * 模型单子这三处缓存都以它为准 —— 会话被改绑重建(agent-ipc 那条 b 方案的路)时它会换一个值,
   * 三处于是天然一起失效。
   */
  acctId?: string
  /** 这段会话是哪个引擎写的(主进程盖的章,见 `PersistedTab.runtime`)。缺席 = Claude Code。 */
  runtime?: HarnessRuntime
  /**
   * 这个 CLI 进程的上下文天花板(`context-ceiling` 事件,CLI 自己算的)——「记忆」条的分母。
   * `autoCompact` 时是自动压缩触发点,关着时是窗口上限。缺席 = 还没问到(新进程开场那几十毫秒 /
   * 老 CLI / 老节点),条子显示「—」,不猜。
   * ⚠️ **刻意不落盘**:重启后是新进程,天花板要它自己报;换进程(`session.procStart`)时清掉。
   */
  ctxCeiling?: { ceiling: number; autoCompact: boolean }
  /** 这段对话自己的 MCP / 放行名单覆盖(§6.5.7)。缺席 = 没有会话级覆盖。 */
  layer?: TabLayer
  /** Fast 档开着(见 `PersistedTab.fast`)。 */
  fast?: boolean
  /** Init facts for the「技术信息」panel (E17). Transient — not persisted. */
  meta?: SessionMeta
  /**
   * 这段会话能用的斜杠命令全集 —— 输入框 `/` 菜单的数据源(见 `AgentEvent.commands`)。
   *
   * **Transient,不持久化。** 命令集是"这条引擎此刻有什么"的事实,不是这段对话的内容:
   * 存档里冻着一份三周前的清单,重开时会在菜单里列出早就删掉的技能,而用户点了才发现没有。
   * 冷启动(还没发第一句话、事件还没来)的兜底另走一路,见方案稿 §3.4。
   *
   * 缺席 = 还没收到过 `commands` 事件。⚠️ 和"空数组"不是一回事:空数组是引擎真的报了
   * 一份空清单。菜单对这两种都是不弹,但兜底逻辑只该对前者出手。
   */
  commands?: SlashCommandInfo[]
  /**
   * 「她猜你下一句」—— 输入框空着时画成灰字(见 `AgentEvent['prompt-suggestion']`)。
   * **Transient,不持久化**(`toPersistedTab` 是白名单)。新一轮一开跑就清(chat-log 的
   * applyEvent + App 的发送那一下各清一次),所以它只可能是**最近一轮之后**那一条。
   */
  suggestion?: string
  /**
   * 这段会话的 CLI 进程起来时灰字开没开(`session` 事件上的章,额度闸见 shared/prompt-suggest-gate.ts)。
   * `'off'` 时输入框要说「这段对话开始时额度紧张,新开对话后恢复」—— 否则额度回落之后灰字照样
   * 不出,看起来又是「坏了」。**不落盘**,理由同 `ctxCeiling`:重启后的进程吃的是那时的用量。
   */
  suggestGate?: 'on' | 'off'
  /**
   * 会话级「全放行」开着(设计文档)。真值在主进程
   * (main/session-allow-all.ts),这里只是镜像:`session-allow-all` 事件改它,hydrate 后
   * `allowAllList()` 补一次全量。**Transient,不持久化** —— 重启清零是定了的(D4),
   * `toPersistedTab` 是白名单,别把它加进去。
   */
  allowAll?: boolean
  /**
   * 撞 5 小时额度后,预计自动续跑的时刻(unix 毫秒)。真值在主进程(main/limit-resume.ts,落盘、
   * 重启后接着等),这里只是镜像:`auto-resume` 事件改它,hydrate 后 `autoResumeList()` 补一次全量。
   * **不进 `toPersistedTab`**(白名单)—— 主进程那份才是权威,渲染层存一份只会在重启后显示过期的倒计时。
   */
  autoResumeAt?: number
  /** Latest agent task list (SDK TodoWrite), shown as a collapsed checklist panel (Q1). */
  todos: TodoItem[]
  /** Tool tally for the current turn (base label → count); feeds the「本轮小结」card (Q2). Transient. */
  turnActivity: Record<string, number>
  /**
   * 转到后台、此刻还在跑的那几件活(子代理 / 后台 bash / workflow …),**非 ambient** 的。
   * 缺席 = 没有(空集一律存成缺席,不存 `[]`)。Transient。只要个数的地方用 {@link bgCountOf}。
   *
   * **为什么必须和 `running` 分开一个字段**:`running` 是**一轮 turn 的电平**(busy 事件的
   * 边沿),而后台任务的生命周期天然**跨轮** —— 主循环把活儿转到后台之后这一轮就收工了,
   * `running` 落回 false,可那几件活还在跑。把它们塞进 `running` 会连带污染挂在同一个电平上
   * 的三件事:计时器(startedAt)、「本轮小结」卡、以及 App.tsx 跟的那个「任务完成」下降沿。
   *
   * 它买到的是标签上的第三档状态位(见 chat-views 的 `.tab__loader--bg`):在这之前
   * "主循环闲着 + 后台还在跑"的标签和真空闲的标签**长得一模一样**,于是随手 ⌘W 关掉 ——
   * 而 `closeTab` 是直接掐 session 的,那几件后台活跟着一起死。
   *
   * **为什么存清单、不只存个数**(2026-11-20):只给一个数的话,点一直亮着时人和 agent 都只能
   * 去猜"是哪件",而猜的方向往往是 OS 进程(pgrep/端口)—— 那天真机上那边的 agent 杀了两个
   * 不相干的孤儿进程,宣布"清完了",真正挂着的是一条子代理留下、21 小时没退的 `rg`
   * (b0vfrtbt6),名字里一个关键字都对不上。标签 tooltip 把清单列出来(subtask-view.ts 的
   * `bgTabHint`),一句 `TaskStop <id>` 就能结掉。
   *
   * ⚠️ **别在旁边再存一格个数。** 两格只能靠"同一处一起写"的约定维持一致 —— 将来有人加一个
   *    清零点、只清了其中一格,点和 tooltip 就对不上,而测试只覆盖已有的写入点。个数就是
   *    `bgCountOf(t)`,不存。
   *
   * ── 值从哪来:**只认 `bg-tasks` 那条电平** ──────────────────────────────────
   * 每条 `background_tasks_changed` 整盘替换一次,不看 `subtask` 的 `isBackgrounded`。
   * 第一版正是按后者(边沿)数的,结果 2026-09-29 真机复现了 SDK 类型注释里预告的那个坏法:
   * 某一轮子代理的收边没到,这个数就永远下不来,标签上那颗点再也灭不掉 —— 连带 ⌘W 每次都
   * 要走一遍 8 秒宽限期。纪律和理由写在 agent-events.ts 的 `bg-tasks` 上,改这里之前先读它。
   *
   * 归零:`session` 事件(= CLI 进程起了一个新的,只认 `procStart !== false`),以及 App.tsx
   * 关标签确认子进程真死了那一处。这条电平按进程算、启动时不发,所以必须由消费方自己清,
   * 等下一次成员变化填回来。
   *
   * ⓘ 电平自己丢一帧(最后那份空快照没到)时,这份清单会一直停在非空 —— 渲染层这边**没有也不该
   *   有**自愈逻辑(那就等于拿边沿去纠正电平,正是上面那条禁令)。纠正在主进程:
   *   `main/agent-bg-resync.ts` 在会话彻底静默够久时重发一次 `initialize`,CLI 回一份新快照,
   *   顺着上面同一条路把它冲正。所以这里要做的事没变:照收快照,别自作主张。
   */
  bgTasks?: BgTask[]
  /**
   * 刚才那次 `running: true → false` 是**整理记忆的收尾**,不是一轮干完了。Transient。
   *
   * 自动压缩发生在一轮中间,它的收尾必须清 running(否则输入框卡着转圈),于是伪造出一个
   * "轮结束"的边沿 —— App.tsx 跟的正是这个边沿,不区分的话每次整理记忆都弹一条「任务完成」。
   * 这个标就是让那一头认得出来。下一次真开跑(busy:true / 自愈抬回 running)时清掉。
   */
  endedByCompact?: boolean
  /**
   * 她**最后一次在产出**的时刻(ms)。`null`/缺席 = 这一轮已经权威地结束了,或者还没开始过。
   * Transient(不持久化:`toPersistedTab` 是白名单,重启之后那一轮早就不在了)。
   *
   * **为什么不能拿 `running` 代替**:`running` 是喂输入框的电平,而它**刻意宁可误清** ——
   * 一轮中途至少有三条路会把它打成 false(自动压缩的 `compact_result`、SDK 的
   * `session_state_changed: idle`、关项目那次兜底),靠"下一条产出事件把它抬回来"自愈
   * (见 chat-log 的 `applyEvent`)。对一个只是"转不转圈"的电平来说这个取舍是对的:
   * 误清只是噪音,卡住不动才是查不出来的失效。
   *
   * 但**宽限期那道闸不能共用它** —— 那是个不可逆的动作(掐 session),而误清的那一瞬间
   * 正好就是人看着「思考中…」伸手去关的那一瞬间(2026-10-21 用户实测:关掉一条正在
   * 输出的对话,连浮条都没有)。所以这里换一枚**不会塌陷的**信号:时刻只往前走,只有
   * 权威收工清得掉它 —— 带 `turnEnd` 的 `busy:false`(主进程收到 SDK `result` 帧 / 流结束
   * 时打的标),以及报错收场的 `result` 事件。消费方见 close-grace 的 `needsCloseGrace`。
   * ⚠️ 成功收工**没有** `result` 事件(翻译层只给报错冒泡),别再把清零只挂在它上面
   *    (2026-10-30:聊完 5 分钟内关任何一条对话都被报成「正在跑」)。
   *
   * 「压缩的假收尾」也算一次 —— 那一刻这一轮并没有完,而它恰恰是最容易误判的那一瞬。
   */
  lastLiveAt?: number | null
  /**
   * 正在整理记忆 —— 值 = 开跑的时刻(ms),`null`/缺席 = 没在整理。Transient(不持久化:
   * 重启后那次压缩早就结束了,留着只会画一根从"已经等了三天"起步的条子)。
   *
   * 记的是**时刻**而不是一个布尔:那根进度条的读数完全由"已经等了多久"算出来
   * (shared/compact-progress —— 压缩过程中 SDK 不上报任何进度,只能这么估),所以起点
   * 必须活在状态里,而不能是组件挂载的那一刻:切走再切回来,条子会从头再走一遍。
   */
  compactingSince?: number | null
  /**
   * 这次整理**预计**要多久(ms)。主进程按本机学到的耗时下发(见 main/compact-eta.ts),
   * 缺席时读数退回 DEFAULT_COMPACT_ETA_MS。同样 transient,跟着 `compactingSince` 走。
   *
   * 为什么这个数必须活在状态里而不是渲染时算:条子的读数完全由它标定(eta 处读 90%),
   * 而它只在开跑那一条事件上出现一次 —— 不存下来,切走再切回来就只能退回默认值。
   */
  compactingEtaMs?: number | null
  /**
   * 上一次整理**成功**收工的时刻(ms)。只为了让条子走完最后那一段:收工时推满 100%、
   * 停一下再收(见 App.tsx 的 `useCompactBar`)。压缩失败(`ok:false`)不记 —— 那会是句假话。
   *
   * 靠时间戳自己过期(超过 HOLD 就不显示),所以不需要谁去清它;transient,不落盘。
   */
  compactDoneAt?: number | null
  /**
   * 已经收到广播、但那张工具卡**还没画出来**的宿主执行消息 —— 等着被认领(host-run-claim.ts)。
   *
   * 为什么需要这个队列:两边不是一条流。工具卡来自 `agent:event`,那条链在 App 里**攒批**
   * 之后才 reduce;而这些广播是另一条 IPC,收到就立刻 setState。所以"广播先到"是常态而非
   * 边角情况 —— 赌时序会让实时输出随机地接不上。
   *
   * Transient(`toPersistedTab` 逐字段挑,挑不到它)。里面的东西最多活到那张卡出现为止。
   */
  pendingHostRuns?: HostRunSignal[]
}
