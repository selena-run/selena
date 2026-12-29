// ─────────────────────────────────────────────────────────────────────────────
// 远程协议的**形状表** —— 每条 `RemoteOp` 的入参和回包各是什么类型。
// ─────────────────────────────────────────────────────────────────────────────
//
// `remote.ts` 定的是「有哪些 op」(白名单 + 准入门槛),这份定的是「每条 op 长什么样」。
// 拆开是因为两者变化的理由不同:加一条 op 要过那三条门槛(是治理问题),而改一条 op 的
// 形状是纯工程问题 —— 混在一个文件里,后者会把前者那几段必须被读到的论证冲淡。
//
// ── 它要解决的问题 ──────────────────────────────────────────────────────────
// 在这份表之前,整条远程通道上**回包是 `unknown`**:`ask(op, arg): Promise<unknown>`。
// 于是每个调用点各自写一遍 `as Opened`、`as Summary[]`,而主进程那头的真实返回类型
// (`OpenedChat` 在 main/phone-chat.ts、`listHistory` 的行是个匿名内联类型)**压根不在
// 共享层**。结果就是仓里已经发生的那件事:`src/mobile/src/chat-view.ts` 里的 `Summary`
// `Opened` `Hist` 三个 interface 是三份手抄件 —— 而这个文件自己的注释里已经为同一类问题
// 写过三遍「键名由这一个类型说了算,两边都引它」。
//
// ── 为什么现在非做不可 ──────────────────────────────────────────────────────
// Swift 要 `Codable`,而 `Codable` 要确定的形状。手抄件在 TypeScript 里只是"改了一边
// 另一边静默读到 undefined",在 Swift 里是**整条响应解码失败** —— 一个字段对不上,
// 那一屏直接空白。所以这份表同时是 `scripts/gen-swift-proto.mjs` 的输入。
//
// ⚠️ 这份表是**唯一真相**。新加一条 op 而不在这儿登记,`tsc` 会当场报红(见文件末那条
//    穷尽性断言)—— 那是故意的:漏登记 = Swift 侧生成不出来 = 手机上那个功能静默不存在。

import type { ReconcileApplyResult, ReconcileCard, ReconcileDecision, ReconcilePending } from './activity'
import type { AccountUsage, ModelChoice } from './agent'
import type { AgentMode } from './agent'
import type { HarnessRuntime } from './engine-types'
import type { AttentionActionResult, AttentionItem, Briefing, ButlerSnapshot, OkResult, SendReplyResult } from './butler'
import type { Line } from './chat-lines'
import type { ChatSummary } from './chat-lines'
import type {
  ButlerHistoryReply,
  ChatOptions,
  FileOpenReply,
  HarnessBrief,
  MentionResolveReply,
  PhoneProjectsReply,
  PreviewGrantReply,
  RemoteOp,
  RemotePushSubscription,
  RunsBusyReply
} from './remote'
import type { EffortChoice } from './store'
import type { ClockEntry, OrgTask, RecurrenceUnit, TasksSnapshot } from './tasks'

// ── 原来散在别处、现在归位的几份线上形状 ──────────────────────────────────────
// 下面三个此前住在 `src/main/phone-chat.ts`(主进程私有)或者被手机端照着抄了一份。
// 它们是**线格式**,线格式属于共享层 —— 那条规矩这个仓已经写过三遍了。

/**
 * `chat.open` / `chat.open-session` 的回包 —— 一段对话的冷底稿 + 当前状态。
 *
 * (原 `main/phone-chat.ts` 的 `OpenedChat`,2026-10-09 搬到共享层。搬的理由:手机端
 * `chat-view.ts` 为同一份形状另写了一个叫 `Opened` 的 interface,而 Swift 还要第三份。)
 */
export interface OpenedChat {
  id: string
  title: string
  lines: Line[]
  /** 冷底稿和实时之间断了一段,而且**不知道断了多少** —— 界面必须说出来(K2)。 */
  gap: boolean
  /** 这段对话此刻在不在跑(手机据此显示"正在办…"和那颗停止键)。 */
  busy: boolean
  /**
   * 「猜你下一句」—— 上一轮结束后 CLI 给的那条 `prompt-suggestion`,新一轮一有动静就作废
   * (主进程 `run-suggestion.ts` 记的电平)。手机把它画成输入框上方那枚胶囊。
   *
   * 为什么打底要带:这条事件一轮只有一条、在 `result` 之后到 —— 一轮跑完了才拿起手机的人
   * 永远等不到它的实时广播。缺席 = 此刻没有(或老电脑不认这个字段),两者在手机上一个样:不画。
   */
  suggestion?: string
  /**
   * 此刻的档位。**历史那一段(只读)不给** —— 那儿改不了,所以是可选的。
   * 读的是渲染层 `tabs[]` 里那一条,不是活会话(见 `ChatOptions` 的头注)。
   */
  options?: ChatOptions
  /** 下一句由哪个引擎跑、它有哪几个编辑模式。历史那一段不给;缺席也可能是老电脑 —— 按 Claude、四档全有画。 */
  engine?: ChatEngine
  /** 这一页从冷底稿的第几条起 —— 往前翻的游标。`0` = 前面没有了。 */
  cursor: number
  /**
   * `cursor` 这个数到底是哪一个数组的下标 —— **主对话权威日志**(`Line[]`,方案 §7)
   * 还是**冷底稿**(`tabs[].log`,`ChatItem[]`)。两个数组的下标**不可比较、不可互换**,
   * 手机侧必须原样存着、原样带在下一次 `chat.earlier` 请求里(见 `ChatEarlierArg.isLogCursor`)——
   * 不能自己猜,猜错的后果是把冷底稿下标当日志下标切,要么切出不存在的位置,要么
   * 切出**已经在屏幕上的那一页**(`pushEvent` 不幂等,重复的内容不会自愈)。
   *
   * 同理,`ChatModel.swift` 的 `earlierGap` 判据(`got.cursor > seam`)也只有在两者
   * 同一个空间时才成立 —— 空间不一致时**不比较**,直接当"翻不准"处理(见该文件 ⚠️)。
   *
   * ⚠️ 缺席 = `false`(当冷底稿空间)—— 这是改这个字段之前仅有的那一种空间,老行为的默认值。
   */
  isLogCursor?: boolean
  /**
   * 这份 `lines` **已经把广播补到哪个序号为止** —— 手机拿它当接缝,序号不比它大的实时事件
   * 必须丢掉(`pushEvent` 不幂等,折两遍就是"我问的那句显示了两遍")。
   *
   * ⚠️ 老电脑给不出它(`undefined`)⇒ 退回不去重的旧行为。**Swift 侧必须按可选解**,
   *    按必填解的话连一台没升级的电脑都连不上,而症状是整屏空白、不是一句"版本太老"。
   */
  seq?: number
  /**
   * 这段对话属于哪个项目(给人看的名字)—— 会话页标题下那一行的打头。理由同
   * `ChatSummary.projectName`:手机是平列表,点进来以后就看不出是哪个项目了。
   * 缺席 = 认不出来 / 老电脑不给,手机上那一格就不画。
   */
  projectName?: string
  /**
   * 「记忆」读数的初值(主进程 `run-context.ts` 记的电平)—— 会话页标题下的「记忆 N%」。
   * 为什么打底要带:`usage` / `context-ceiling` 都只在跑的时候才发,一轮跑完了才拿起手机的人
   * 永远等不到。缺席 = 这次启动以来还没读到过(或老电脑),手机那一格就不画,**不猜**。
   */
  context?: RunContext
}

/** 一段对话的引擎。换项目的引擎、会话被回收之后都可能变,所以每次打开都重新给。 */
export interface ChatEngine {
  runtime: HarnessRuntime
  /**
   * 这个引擎提供的编辑模式(`AgentMode` 的值)。`ChatOptions.mode` 一定在里面:标签上存着引擎没有的那档时,
   * 回包里给的是实际会跑的那档(`modeForEngine`)。
   *
   * ⚠️ 写成 `string[]` 是故意的:Swift 那边 `AgentMode` 是严格枚举,以后加第五档时,按它解会让旧手机包
   *    每段对话都打不开;收字符串就只是少列一档。
   */
  modes: string[]
}

/**
 * 一段对话此刻的「记忆」读数 —— 桌面 `ContextGauge` 那根条的分子和分母。两样**各自可缺**:
 * 分子来自 `usage.contextTokens`(整理之后清掉,下一轮补回来),分母来自 `context-ceiling`
 * (按 CLI 进程,换进程清掉)。只有两样都在,百分比才算得出来;缺一样手机就不画百分比。
 */
export interface RunContext {
  tokens?: number
  ceiling?: number
  autoCompact?: boolean
}

/** `chat.earlier` 的回包。`cursor` 是**这一页的起点**,再往前就拿它当终点接着要。 */
export interface EarlierChat {
  lines: Line[]
  cursor: number
  /** 同 `OpenedChat.isLogCursor` —— 这次给的 `cursor` 是哪个空间的,原样带去下一次请求。 */
  isLogCursor?: boolean
}

/**
 * `chat.history` 回包里的一行 —— 一段**历史会话**(`~/.claude/projects` 里的 JSONL),
 * 和 `chat.list` 给的"电脑上开着的标签页"是两回事。
 *
 * (原来是 `listHistory` 签名上的一个匿名内联类型 + 手机端一个叫 `Hist` 的手抄件。)
 */
export interface ChatHistoryEntry {
  id: string
  title: string
  /** 哪个项目的 —— 筛是在电脑那头做的,这个字段只用来在界面上标出来。 */
  projectId: string
  projectName: string
  /** 最后动过的时间(epoch ms)。 */
  at: number
}

/** `chat.new` 的回包 —— 刚开出来那一段。 */
export interface NewChatReply {
  id: string
  projectId: string
  projectName: string
}

/**
 * 「办成了」。**不是空对象** —— 一个空的 `{}` 在 Swift 里解不出"这次成没成",
 * 而 `res.ok` 那一层说的是"这次请求有没有抛",两件事。
 */
export interface OkReply {
  ok: true
}

/** `prompt.answer` 的回包。`outcome: 'stale'` = **别的屏幕先答了**,那不是错误。 */
export interface PromptAnswerReply {
  ok: true
  /** `'ok'` | `'stale'`。界面上 stale 要静默收起那张卡,不要报错。 */
  outcome: string
}

/**
 * `prompt.live` 的回包:此刻还在等人答的卡号。
 *
 * ⚠️ 这是**权威全量**,不是增量。客户端据此**只撤不加** —— 加是 `livePrompts()` 推送
 * 那条路的事。只撤不加的理由是竞态:发这条请求和收到回包之间可能新来一张卡,它不在
 * 这份名单里,照着名单做减法就会把刚到的那张误撤掉。所以客户端要先记下"问之前我有哪些",
 * 只在那个集合里做减法。
 */
export interface PromptLiveReply {
  ids: string[]
}

/** `chat.default-model` / 其它只回一个 id 的 op。 */
export interface IdReply {
  id: string
}

/** `push.key` 的回包。`null`(整个回包)= **这台电脑上开不了推送**,不是"你还没允许"。 */
export interface PushKeyReply {
  publicKey: string
}

/**
 * `stt.creds` 的回包 —— 手机直连火山识别要的那几样。
 *
 * ⚠️ `appId`/`accessToken` 是**长期密钥**。手机端只放内存、不落盘(见 remote.ts 上
 *    这条 op 的破例说明)。Swift 侧同理:**不进 Keychain、不进 UserDefaults**,
 *    断线重连重新取一次 —— 识别出来的字最终要走这条 WS 发回电脑,WS 断了直连也没意义,
 *    所以"刷新就得重取"是零功能损失的。
 */
export interface SttCredsReply {
  appId: string
  accessToken: string
  resourceId: string
  /** 热词。**必须一起给** —— 没有它手机识别出来的东西和电脑上不一样。 */
  hotwords: string[]
}

// ── 入参 ──────────────────────────────────────────────────────────────────────
// 全部按 `remote.ts` 门槛③(「入参形状窄到只够办这一件事」)写:一条 op 一个入参类型,
// 不复用、不继承出一个通用的 patch。看着啰嗦是对的 —— 那正是门槛③要的效果。

/** 只带 id 的入参(对应 `argId`)。 */
export interface IdArg {
  id: string
}

export interface TasksAddArg {
  title: string
}

export interface TasksSetStateArg {
  id: string
  state: string
}

/**
 * 改时间。**给哪个字段就只动哪个**,一个都没给服务端会拒。
 *
 * ⚠️ `null` 是"清除",`undefined`(字段缺席)是"别动它" —— 这两件事在这条 op 上后果
 *    完全不同,所以**必须显式传 `null`**。Swift 侧要当心:合成的 `encode(to:)` 对
 *    `Optional` 用的是 `encodeIfPresent`,`nil` 会被**整个键省掉** —— 那就变成了"别动它"。
 *    要表达"清除"得用 `.some(nil)` 那种双层可选,所以这里拆成两个显式字段。
 */
export interface TasksRescheduleArg {
  id: string
  /** 给了就改。`null` = 清除。 */
  scheduled?: string | null
  deadline?: string | null
}

export interface TasksSetTitleArg {
  id: string
  title: string
}

export interface TasksSetNotesArg {
  id: string
  /**
   * 备注正文。空串**合法**(人真的删空了),但**非字符串一律被拒** ——
   * 备注是这份数据里唯一不可再生的东西,不能让一次字段丢失静默把它清掉。
   */
  notes: string
}

export interface TasksSetTagsArg {
  id: string
  tags: string[]
  /**
   * 写哪个数组。缺席 = `userTags`(人自己的标签)。
   * 只有"删掉手动待办上一枚已有的标签"才传 `'tags'` —— 少了它,点那个 ✕ 会变成
   * 「把 userTags 整片覆写成剩下的 tags」:那枚没删掉,人自己的标签反而没了。
   */
  field?: 'tags' | 'userTags'
}

export interface TasksSetWaitingArg {
  id: string
  waiting: boolean
}

/**
 * 标优先级。**只收字母**,不收"清除"——清除是另一条 op(`tasks.clear-priority`,入参只有
 * `id`)。拆成两条而不是让 `priority` 可空:同一个字段上「缺席=别动它」「显式 null=清除」
 * 这两件事已经在 `TasksRescheduleArg` 上让 Swift 侧吃过一次亏(合成的 `Encodable` 对
 * `Optional` 用 `encodeIfPresent`,`nil` 会把键整个省掉),拆开就不会再掉进同一个坑。
 * 也正好对应桌面 UI 的形状:「不标」本来就是和 A/B/C 并排的第四颗按钮,不是某个值的 toggle。
 */
export interface TasksSetPriorityArg {
  id: string
  /** 'A' | 'B' | 'C'——服务端过 `coercePriority()`,认不出就拒。 */
  priority: string
}

/**
 * 设重复。**拍平** `RecurrenceRule` 而不是传一个嵌套对象——和这张表里其它 op 的入参风格一致
 * (`id` 之外全是基本类型),也省得再判一层"这个对象是不是 null"。清除走 `tasks.clear-recurrence`
 * (入参只有 `id`),理由同 `TasksSetPriorityArg`。
 */
export interface TasksSetRecurrenceArg {
  id: string
  every: number
  unit: RecurrenceUnit
  from: 'scheduled' | 'completion'
  catchUp?: boolean
  weekdays?: number[]
}

/** `tasks.accept-auto-tag` / `tasks.reject-auto-tag` / `tasks.unreject-auto-tag` 共用的入参——
 *  三条都是「对一枚自动标签做一个动作」,形状完全一样。 */
export interface TaskTagArg {
  id: string
  tag: string
}

export interface ChatHistoryArg {
  /** 要几条。服务端夹在 [10, 300];缺席 = 30。 */
  limit?: number
  /** 只翻这个项目的。缺席/认不出 = 全部(那只是没筛,不是错误)。 */
  projectId?: string
}

export interface ChatNewArg {
  /** 开在哪个项目。缺席/认不出 = 落到日常工作台。 */
  projectId?: string
}

export interface ChatEarlierArg {
  id: string
  /** 上一页的起点(原样还回来)。负数和小数一律当 0,而 0 的语义是"前面没有了"。 */
  cursor: number
  /**
   * `cursor` 是哪个空间的下标 —— 原样回传上一次 `OpenedChat.cursor` 或
   * `EarlierChat.cursor` 带的那个 `isLogCursor`。服务端**只认这个标记**来决定怎么解读
   * `cursor`,不会自己重新判断"日志这会儿是不是有效"——那样会把两个数组的下标搞混
   * (见 `OpenedChat.isLogCursor` 的完整说明)。
   */
  isLogCursor?: boolean
  /** 这是历史会话那条路(id 是 sessionId,日志在 CLI 的 JSONL 里)。 */
  history?: boolean
}

export interface ChatSendArg {
  id: string
  /** 可以是空串 —— **只有图没有字也算数**(一张截图配一句"你看"很常见)。 */
  text: string
  /**
   * 图片的 content-id,**先 `POST /img` 传字节换来的**,不是 base64(K5)。
   * WS 单帧超 `MAX_WS_FRAME` 会被掐断整条连接,不是丢一帧那么轻。
   */
  imageIds?: string[]
}

export interface ButlerSendArg {
  text: string
  imageIds?: string[]
}

export interface ChatModelsArg {
  /** 哪一段对话。缺席 = 老手机包:随便挑一个活会话答,可能是另一个引擎的单子。 */
  id?: string
}

/** `chat.set-options`:**缺席 = 别动这个字段**,一个都没给服务端会拒。 */
export interface ChatSetOptionsArg {
  id: string
  model?: string
  effort?: EffortChoice
  mode?: AgentMode
  /** 会话级「全放行」。只进主进程内存、不落盘(见 `ChatOptions.allowAll`)。 */
  allowAll?: boolean
}

export interface FilesOpenArg {
  /** 必须**逐字**已经在授权集合里(事件流里出现过的那些绝对路径)。 */
  path: string
}

export interface PreviewGrantArg {
  path: string
}

export interface MentionResolveArg {
  /** 哪段对话(决定查哪个项目)。 */
  id: string
  /** 正文里那个文件名。要先过 `parseFileMention`(扩展名白名单),不是任意字符串。 */
  mention: string
}

/** 答一张权限卡 / 她问的那一句。 */
export interface PromptAnswerArg {
  id: string
  /** `'perm'`(权限卡)或 `'ask'`(她问的那一句)。认不出当 `'perm'`。 */
  kind?: string
  /**
   * `kind: 'perm'` 时的回答。四档(含「永久允许」)服务端都照收,认不出的当拒绝
   * (`clampRemoteDecision`,2026-08-03 用户拍板放开「永久允许」)。
   */
  behavior?: string
  /**
   * `kind: 'ask'` 时的回答。服务端会再夹一遍形状(`coerceAgentAnswer`),认不出当「跳过」
   * (fail-closed)—— 所以这儿是 `unknown` 不是疏漏:形状由那头说了算,这儿只负责运过去。
   *
   * @swift JSONValue
   */
  answer?: unknown
}

/**
 * 答一张 sudo 密码卡(设计文档)。
 *
 * `password: null` = 用户取消,和本地 IPC(`agent-ipc.ts` 的 `normalizePassword`)的返回值
 * 语义一致。**没有 `behavior`/`answer` 这类字段**——密码不是一个需要夹取的"决策",它只路过
 * `resolvePending` 交给 `sudo-askpass.ts`,原样用完就扔。
 */
export interface AskpassAnswerArg {
  id: string
  password: string | null
  /**
   * 只对密钥卡(`kind:'secret'`,设计文档)有意义:勾了「记住」,
   * 电脑那头把值加密存下来,以后同名直接用。别的卡带了也被忽略。
   */
  remember?: boolean
}

/** 按提醒条目上的一颗按钮:条目 id + 按钮 id(`AttentionAction.id`)。 */
export interface AttentionActionArg {
  id: string
  action: string
}

export interface ButlerSendReplyArg {
  id: string
  text: string
}

/** 对账卡的哪一天,本地 `YYYY-MM-DD`。只认最近 30 天(`isCardDay`),别的一律空卡 / 全失败。 */
export interface ActivityDayArg {
  day: string
}

/**
 * `presence.report` 的入参。`fg` = app 此刻在前台;`chatId` = 正打开着的那段对话的 id(对话列表 /
 * 待办 / 秘书屏上是 `''`)。
 *
 * ⚠️ `chatId` **不是可选**:用 `''` 表示"没开对话",不用缺省。Swift 合成的 `Encodable` 对
 *    `Optional` 用 `encodeIfPresent`,`nil` 会把键整个省掉 —— 同 `tasks.set-priority` 那段的教训,
 *    这里直接从形状上不给它机会。
 */
export interface PresenceReportArg {
  fg: boolean
  chatId: string
}

export interface ActivityApplyArg {
  day: string
  /** 每段一条。`bind` 手机传了也会被剥掉(见 shared/remote.ts 里 `activity.*` 那段)。 */
  decisions: ReconcileDecision[]
}

// ── 表 ────────────────────────────────────────────────────────────────────────

/**
 * 每条 op 的入参和回包。**`arg: null` 表示这条 op 不收入参**(不是"收一个 null")。
 *
 * ⚠️ `result` 写的是**成功时 `res.data` 里那个东西**,不是整条 `RemoteServerMsg`。
 *    失败走的是 `{ok:false,error}` 那一支,和这张表无关。
 */
export interface RemoteOpShapes {
  // ── 待办 ──
  'tasks.list': { arg: null; result: TasksSnapshot }
  'tasks.add': { arg: TasksAddArg; result: OrgTask }
  'tasks.complete': { arg: IdArg; result: OrgTask }
  'tasks.set-state': { arg: TasksSetStateArg; result: OrgTask }
  'tasks.reschedule': { arg: TasksRescheduleArg; result: OrgTask }
  'tasks.set-title': { arg: TasksSetTitleArg; result: OrgTask }
  'tasks.set-notes': { arg: TasksSetNotesArg; result: OrgTask }
  'tasks.set-tags': { arg: TasksSetTagsArg; result: OrgTask }
  'tasks.set-waiting': { arg: TasksSetWaitingArg; result: OrgTask }
  'tasks.set-priority': { arg: TasksSetPriorityArg; result: OrgTask }
  'tasks.clear-priority': { arg: IdArg; result: OrgTask }
  'tasks.set-recurrence': { arg: TasksSetRecurrenceArg; result: OrgTask }
  'tasks.clear-recurrence': { arg: IdArg; result: OrgTask }
  'tasks.accept-auto-tag': { arg: TaskTagArg; result: OrgTask }
  'tasks.reject-auto-tag': { arg: TaskTagArg; result: OrgTask }
  'tasks.unreject-auto-tag': { arg: TaskTagArg; result: OrgTask }
  /** `null` = 这条待办不在了 / 已经在计时。**不是错误**。 */
  'tasks.clock-in': { arg: IdArg; result: ClockEntry | null }
  'tasks.clock-out': { arg: IdArg; result: ClockEntry | null }

  // ── 对账卡 ──
  /** 最近 3 天里还有没对上的段的那些天。没有 ⇒ 空数组。不调模型。 */
  'activity.pending': { arg: null; result: ReconcilePending[] }
  /** 会问一次模型给建议,可能要十几秒。永不报错:读不到就是空卡。 */
  'activity.reconcile': { arg: ActivityDayArg; result: ReconcileCard }
  /** 每段独立成败,失败的带一句人话回来。 */
  'activity.apply': { arg: ActivityApplyArg; result: ReconcileApplyResult }

  // ── 主对话 ──
  'chat.projects': { arg: null; result: PhoneProjectsReply }
  'harness.list': { arg: null; result: HarnessBrief[] }
  'chat.list': { arg: null; result: ChatSummary[] }
  'chat.history': { arg: ChatHistoryArg; result: ChatHistoryEntry[] }
  'chat.open-session': { arg: IdArg; result: OpenedChat }
  'chat.new': { arg: ChatNewArg; result: NewChatReply }
  'chat.open': { arg: IdArg; result: OpenedChat }
  'chat.earlier': { arg: ChatEarlierArg; result: EarlierChat }
  'chat.send': { arg: ChatSendArg; result: OkReply }
  'chat.interrupt': { arg: IdArg; result: OkReply }
  'chat.close': { arg: IdArg; result: OkReply }
  /**
   * 这段对话能选哪些模型。`null` = **现在问不出来**,不是"没有模型":手机端退回 `FALLBACK_MODELS`
   * (那几行是 Claude 的模型,对话是别的引擎就只给「默认」)。
   */
  'chat.models': { arg: ChatModelsArg; result: ModelChoice[] | null }
  /** `id: ''` = 没配(订阅账号留空跟随 CLI 内置默认时的常态)。 */
  'chat.default-model': { arg: null; result: IdReply }
  'chat.set-options': { arg: ChatSetOptionsArg; result: OkReply }
  'runs.busy': { arg: null; result: RunsBusyReply }
  /** `null` = 窗口没起来过,问不出这个数。**沿用上一次的,别清空**。 */
  'account.usage': { arg: null; result: AccountUsage | null }

  // ── 会话里的文件 ──
  'files.open': { arg: FilesOpenArg; result: FileOpenReply }
  'mention.resolve': { arg: MentionResolveArg; result: MentionResolveReply }
  'preview.grant': { arg: PreviewGrantArg; result: PreviewGrantReply }

  // ── 权限卡 ──
  'prompt.answer': { arg: PromptAnswerArg; result: PromptAnswerReply }
  'prompt.live': { arg: null; result: PromptLiveReply }
  // 复用 PromptAnswerReply——回包形状(`{ok:true, outcome}`)完全一样,不用另开一个。
  'askpass.answer': { arg: AskpassAnswerArg; result: PromptAnswerReply }

  // ── 秘书 ──
  'butler.snapshot': { arg: null; result: ButlerSnapshot }
  'butler.briefing': { arg: null; result: Briefing }
  'butler.history': { arg: null; result: ButlerHistoryReply }
  'butler.send': { arg: ButlerSendArg; result: OkReply }
  /** 回包是 `undefined`(那条 op 什么都不返回)⇒ `data` 字段整个缺席。 */
  'butler.interrupt': { arg: null; result: null }
  'butler.attention': { arg: null; result: AttentionItem[] }
  'butler.dismiss-attention': { arg: IdArg; result: AttentionItem[] }
  'butler.dismiss-all-attention': { arg: null; result: AttentionItem[] }
  'butler.attention-action': { arg: AttentionActionArg; result: AttentionActionResult }
  'butler.accept-proposal': { arg: IdArg; result: OkResult }
  'butler.dismiss-proposal': { arg: IdArg; result: OkResult }
  'butler.send-reply': { arg: ButlerSendReplyArg; result: SendReplyResult }
  'butler.discard-reply': { arg: IdArg; result: OkResult }

  // ── 通知 ──
  /** `id` 这里是 **eventKey**(沿用 `argId` 的字段名)。 */
  'notify.ack': { arg: IdArg; result: OkReply }
  /** `null` = 这台电脑上开不了推送(safeStorage 不可用)。**别画成"你还没允许"**。 */
  'push.key': { arg: null; result: PushKeyReply | null }
  'push.subscribe': { arg: RemotePushSubscription; result: OkReply }
  'push.unsubscribe': { arg: null; result: OkReply }

  // ── 语音 ──
  /** `null` = 设置里 `mobileDirect` 关着 / 没配凭据 ⇒ 安静退回「录音传电脑」那条老路。 */
  'stt.creds': { arg: null; result: SttCredsReply | null }

  // ── 手机在不在前台(工时统计用)──
  'presence.report': { arg: PresenceReportArg; result: OkReply }
}

/** 这条 op 的入参类型。`null` = 不收入参。 */
export type ArgOf<O extends RemoteOp> = O extends keyof RemoteOpShapes ? RemoteOpShapes[O]['arg'] : never

/** 这条 op 成功时 `res.data` 里那个东西。 */
export type ResultOf<O extends RemoteOp> = O extends keyof RemoteOpShapes ? RemoteOpShapes[O]['result'] : never

// ── 穷尽性 ────────────────────────────────────────────────────────────────────
// 两个方向都要钉死,而且**必须是编译期**:
//  · 漏登记一条 op → Swift 侧生成不出来 → 手机上那个功能静默不存在(没有任何报错);
//  · 多登记一条(op 删了表没删)→ 生成一份调不通的 Swift API,错误要等到真机上才出现。
// 写成两个类型别名 + 两个 `const`,是因为**只有 `const` 这一行会真的触发检查** ——
// 光写别名 tsc 不会去求值它。

type MissingFromShapes = Exclude<RemoteOp, keyof RemoteOpShapes>
type ExtraInShapes = Exclude<keyof RemoteOpShapes, RemoteOp>

/**
 * ⚠️ **别写成 `const x: Missing[] = []`。** 那个版本在这儿活过一次,而它是**空的**:
 *    空数组是任何数组类型的合法值,所以漏登记一条 op 它照样编得过 —— 一道一个字都不说的
 *    护栏,比没有护栏更坏(它让人以为这件事已经有人管了)。写这一版的时候真删了一行
 *    `notify.ack` 验过:旧写法 tsc 一声不吭。
 *
 * 现在的写法:条件类型求值出来要么是 `true`(没缺)、要么是一个**元组**(缺了) ——
 * 而 `= true` 对元组不可赋值,于是当场报红,错误信息里还原样印着缺的是哪几条。
 */
const _noMissing: MissingFromShapes extends never ? true : ['⚠️ 这几条 op 没登记形状:', MissingFromShapes] = true
/** 登记了一条根本不存在的 op(op 删了、表忘了删)—— 会生成一份调不通的 Swift API。 */
const _noExtra: ExtraInShapes extends never ? true : ['⚠️ 表里这几条 op 已经不存在了:', ExtraInShapes] = true
void _noMissing
void _noExtra
