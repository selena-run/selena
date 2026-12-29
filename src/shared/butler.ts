// 秘书域类型 —— 跨进程共享(纯可克隆值,要穿过 contextBridge)。
//
// 秘书是 Selena 里一个"真实秘书"式的交互层:偏建议、人文,既能给建议也能做执行。
// 它由三层组成 —— 人设(persona)、后台任务(jobs)、交互(hub)。本文件只定义数据形状;
// 权威状态在 MAIN 进程(userData/butler.json 的 sidecar,见 src/main/butler.ts),
// 渲染层只持有这些形状并订阅变更事件。跟 tasks.ts 一样,刻意和 SDK 解耦。
//
// 为什么用独立 sidecar 而不是 PersistedState:proposals 由后台任务/调度器 MAIN-权威写入,
// 而渲染层会整块重写 selena-state.json,放一起会被覆盖(和 tasks.ts 同理)。

import type { PermissionRules } from './perm-rules'
import type { RuleState, ScheduleRule } from './rules'

// allow/deny 名单的形状、上限与兜底住在 perm-rules.ts(秘书与主对话共用一份)。这里 re-export,
// 好让"秘书权限"的调用方仍然只 import 这个模块。
export { MAX_PERM_RULES, MAX_PERM_RULE_LEN, coercePermRules, coerceRuleList, emptyPermRules } from './perm-rules'
export type { PermissionRules } from './perm-rules'

/** sidecar 形状不兼容变更时 +1(coerce() 迁移/兜底旧版本)。 */
export const BUTLER_VERSION = 1

// ── GTD 待裁决:秘书产出的候选待办,等用户裁决 ──────────────────────────────────

/**
 * 一条待用户裁决的候选待办(GTD inbox item)。用户「接受」后才通过 tasks 引擎
 * 转成正式待办(source.kind='butler');「忽略」则直接丢弃。刻意不污染 tasks.json。
 */
export interface Proposal {
  id: string
  title: string
  notes?: string
  /** ISO —— 建议的计划时间(可空)。 */
  scheduled?: string
  /** ISO —— 建议的截止时间(可空)。 */
  deadline?: string
  tags?: string[]
  /** 来源:'butler-scan'(每日扫描)| 'chat'(对话中秘书提议)| 'manual'。开放字符串。 */
  source: string
  createdAt: string
}

/** 渲染层/工具层新建一条 proposal 时可传的字段(title 必填)。 */
export type ProposalDraft = Pick<Proposal, 'title'> &
  Partial<Pick<Proposal, 'notes' | 'scheduled' | 'deadline' | 'tags' | 'source'>>

/**
 * 一条**等你过目的 IM 回复草稿**。
 *
 * 为什么是草稿而不是直接发(2026-07-31 用户拍板):IM 消息用**你本人的身份**发出去
 * (实测 `sender_type: 'user'`、显示名就是你)—— 同事看到的是你在说话。所以秘书这条路上
 * **永远只到草稿**:她没有、也不该有发消息的工具,真正按下发送的是你点的那个按钮
 * (走 `butler:send-reply` IPC)。这比"加个发送工具再用权限档挡住"更硬 —— 任何档位、
 * 任何提示注入都变不出一次发送。
 *
 * 与「待裁决」(Proposal)是同一个范式:她挑出来 → 你点头 → 才落地。
 */
export interface ReplyDraft {
  id: string
  /** 回给哪个会话(oc_…)—— 只用于展示"发到哪儿",发送本身按 messageId 回复。 */
  chatId: string
  /** 回复哪一条(om_…)。走 `+messages-reply`,对方看到的是带引用的回复。 */
  messageId: string
  /** 会话名 / 对方名字,给你看的(她起草时一并记下,免得发送前还要再查一次 IM)。 */
  chatName: string
  /** 原消息摘要 —— 你得看得见"她在回什么",不然没法判断这条草稿对不对。 */
  quote: string
  /** 草稿正文。发送前你可以在面板里改。 */
  text: string
  createdAt: string
  /**
   * 「你好像已经自己在 IM 里回过这条了」—— 由 IM 那一跳发现时盖的时间戳(见
   * attention-plan.ts 的 `findAnsweredDrafts`)。
   *
   * 为什么需要它:草稿只在你点「发送」或「不发了」时才离开面板,而你完全可以**直接在 IM 里回**
   * —— 那之后这条草稿会永久挂着,面板上看起来你还欠人家一条回复,其实早办完了。
   *
   * **它只是提示,不是判决**:判据是"你在那条消息之后在这个会话里说过话"(全应用判「未回」
   * 用的同一个信号),所以你聊别的也会命中。因此绝不自动删除 —— 那是你改过措辞的文字,
   * 而且这个判据够不上"确定"。只标一行,删不删你说。
   */
  answeredAt?: string
  /**
   * 起草它的插件 id(`ctx.drafts.add`)。发送时只交给这个插件发(见 main/reply-draft-senders.ts);
   * 没有 = 核心内置路径起草的,或插件化之前落盘的。
   */
  owner?: string
}

/** 秘书起草时给的字段(id/createdAt 由主进程生成)。 */
export type ReplyDraftInput = Pick<ReplyDraft, 'messageId' | 'text'> & Partial<Pick<ReplyDraft, 'chatId' | 'chatName' | 'quote'>>

// ── 智能体日报:别人已经整理好的总结,扫描拿它当高信号素材 ──────────────────────

/**
 * 一个「智能体日报」来源 —— 某个 IM 会话里,机器人/智能体每天发的那种整理好的总结
 * (用户那个 DevOps 智能体每晚 18:30 汇总当天 11 个工作群,含「待办跟进」表与「风险预警」)。
 *
 * **为什么要登记而不是自动认**:扫描默认把机器人消息全部剔掉(那些是通知,不是给你派活),
 * 而一份日报恰恰是机器人发的。放开这道闸就会把告警卡、审批卡、发布通知一起放进来 ——
 * 它们又多又长,判断那一段会被通知噪音带跑。所以口子开得很窄:**只有你点头登记过的会话**,
 * 里面**长得像日报的**那几条(由插件的日报识别来认)才进来。
 *
 * 登记是一次性的:扫描顺手发现"这个会话每天在发日报"时会提醒你一次(见 `digestHinted`),
 * 设置里对应插件那页点一下就成。
 */
export interface DigestSource {
  /** 会话 id(oc_…)。日报是"某个机器人在某个会话里发的",所以来源的粒度就是会话。 */
  chatId: string
  /** 会话/机器人名,展示用(登记时记下,免得每次为了显示一行字去列一遍会话)。 */
  name: string
  /** ISO —— 登记时刻。 */
  addedAt?: string
}

/** 能登记几个日报来源。够用就好:每多一个,判断那一段的提示词就长一大截。 */
export const MAX_DIGEST_SOURCES = 8

/**
 * 监控告警的旧设置。功能已搬进插件 `obs`(它自己存 config.json),核心不再读写这一格。
 *
 * 只为两件事留着(同 {@link GitlabOptions}):① 已经装在手机上的 iOS 包把 `ButlerSnapshot.observability`
 * 当非可选字段严格解码(方案 G5),所以照旧带着发;② 插件第一次建目录时,核心把这一格连同
 * `alarmCauses` 原样抄成它的 `legacy-snapshot.json`,用户的开关、关注域和等级接着用。
 */
export interface ObservabilityOptions {
  enabled: boolean
  domains: string[]
  alertSeverities: string[]
}

/**
 * 代码评审(MR)的旧开关。功能已搬进插件(它自己存 config.json),核心不再读写这一格。
 *
 * 只为两件事留着:① 已经装在手机上的 iOS 包把 `ButlerSnapshot.gitlab` 当非可选字段严格解码,
 * 缺了整份快照解不开(方案 G5),所以照旧带着发;② 插件第一次建目录时,核心把这一格原样抄成它的
 * `legacy-snapshot.json`(plugins/index.ts 的 storagePathOf),用户开着的接着开着。
 */
export interface GitlabOptions {
  enabled: boolean
  /** 别人的 MR 等我 review 时提一句。 */
  watchReviews: boolean
  /** 我自己的 MR:CI 红了 / 有人评论了在等我回。 */
  watchMine: boolean
}

export const DEFAULT_GITLAB: GitlabOptions = { enabled: false, watchReviews: true, watchMine: true }

export const DEFAULT_OBSERVABILITY: ObservabilityOptions = { enabled: false, domains: [], alertSeverities: ['P0', 'P1', 'P2'] }

/** 旧设置读进来时的上限 / 等级白名单(与 obs 插件 config.ts 同值,读坏了的落盘文件也给出合法形状)。 */
export const MAX_OBS_DOMAINS = 12
export const OBS_SEVERITY_CHOICES = ['P0', 'P1', 'P2', 'P3', 'none'] as const

/**
 * 「有活放着没管」多久才提一句(小时)。0 = 关掉这一类。
 *
 * 24 小时是刻意的:未提交的改动在你**正在做**的时候是**正常状态**,几小时就提醒等于天天唠叨;
 * 而隔了一天还在那儿,才真的值得说一声(那时你多半已经忘了当时在改什么)。
 * ⚠️ 当前正在看的那个项目一律不提(见 attention-plan 的 planLocalAlerts)—— 那比阈值更要紧。
 */
export const DEFAULT_LOCAL_IDLE_HOURS = 24

/**
 * 她自弹的抽屉多少秒后自己收起(见 {@link AttentionOptions.autoHideSec})。
 *
 * 5 秒是用户定的手感(2026-09-02,从最初的 10 秒收紧)。它只从"你在别处干活"那一刻起算,而且
 * 中途任何一下碰她都会重新起算,所以短一点不会把正在读的东西抽走。
 */
export const DEFAULT_AUTO_HIDE_SEC = 5

/**
 * 自动收起的秒数上限 = 10 分钟。再长就不是"她打断了你一下"这件事的时间尺度了(那种情形
 * 该关掉自动收,填 0)。下限是 0(= 关),所以这一档和其余三个阈值同口径。
 */
export const ATTENTION_MAX_AUTOHIDE_SEC = 600

/** 告警排查结论的旧存档(同 {@link ObservabilityOptions}:只为老 iOS 包解码和 obs 插件的一次性迁移留着)。 */
export interface AlarmCause {
  key: string
  /** 一两句话的结论。 */
  cause: string
  /** ISO —— 查清的时刻(第二次来时要说「上次(8/3)是…」,没有时间这句话没分量)。 */
  at: string
}

export const MAX_ALARM_CAUSES = 60

/**
 * 设置页「找找看」找出来的一个候选来源。
 *
 * `preview` 是给人看的:同一个账号里几十个机器人会话,只有名字用户未必认得出哪个是那份日报。
 */
export interface DigestCandidate {
  chatId: string
  name: string
  /** 最近那份日报的时刻(插件用的 CLI 给的本地时字符串)。 */
  at: string
  /** 开头几行(压平过),让用户确认是不是它。 */
  preview: string
  /** 已经登记过了(界面上按钮显示成"已登记")。 */
  registered: boolean
}

/**
 * 一趟扫描的账。
 *
 * ⚠️ **光看 status 说不清"0 条"是什么意思**:读了 300 条消息但没有指向你的事、窗口里压根
 * 一条消息都没有、读到一半接口失败 —— 三者在界面上长得一模一样,而只有第一种才是"你今天没事"。
 * 本仓在这类静默失效上栽过三次(消息扫描的 `lark-error`、日程同步的 hasPayload、插件读不到会议室名),
 * 所以计数必须留下来,让通知、她的转述、设置页都能说得具体。
 */
export interface ScanCounts {
  /** 看了几个会话。 */
  chats: number
  /** 读到几条真人消息(喂给判断那一段的)。 */
  messages: number
  /** 参考了几份智能体日报。 */
  digests: number
  /** 有几个会话读失败了。 */
  readErrors: number
}

/** 谁发起的这次扫描 —— 她转述时的口径不一样(「你让我扫的那次」vs「今天的定时扫描」)。 */
export type ScanOrigin = 'job' | 'user' | 'butler'

/** 上一次扫描的记账(落盘)。设置页显示"上次扫了什么",秘书用它回答"那次扫描落地了吗"。 */
export interface ScanRecord extends ScanCounts {
  /** ISO —— 扫完的时刻。 */
  at: string
  hours: number
  status: ScanResult['status']
  /** 真正新增进「待裁决」的条数(重复的、已裁决过的都不算)。 */
  added: number
  origin: ScanOrigin
  /** 失败时的大白话原因。 */
  detail?: string
}

/**
 * 一次消息扫描的结果。三个触发点共用同一个形状:每日定时任务、设置/抽屉里的「立即扫描」
 * 按钮(IPC 返回值)、秘书在对话里调 `scan_feishu` 工具。
 *
 * `proposals` 是**本次真正新增**的条目(重复的、30 天内已裁决过的都被去掉了),所以秘书能
 * 照它逐条报给用户并按 id 接受 —— 不必再回头查一遍待裁决。
 */
export interface ScanResult {
  added: number
  /** 这一趟的账(见 {@link ScanCounts}:0 条到底是"读不到"还是"真没事",status 说不清)。 */
  read?: ScanCounts
  /**
   * 'ok' 正常(added 可以是 0,那就是真的没有新事)
   * | 'no-lark' 没接入 IM(压根没扫)
   * | 'lark-error' 扫了,但 IM 接口报错、一条也没读到(**多半是授权过期**)
   * | 'error' 扫描本身出错/超时。
   *
   * `lark-error` 是刻意从 `ok + 0 条` 里分出来的:读不到消息和"今天真的没事"在待裁决里
   * 长得一模一样,合在一起就会把故障当成"你没有待办"报给用户(实测踩过)。
   */
  status: 'ok' | 'no-lark' | 'lark-error' | 'error'
  proposals: Proposal[]
  /** 复用了一次正在跑的扫描(单飞去重),此时时间窗以那一次为准。 */
  reused?: boolean
  /** 'lark-error' 时带上 IM 那边的第一条错误原文(截断),便于排查/转述。 */
  detail?: string
}

// ── 外部日历 → 待办(定时同步 + 会议自动计时)────────────────────────────────

/**
 * 一次日程同步的结果。三个触发点共用(定时 job / 设置页「立即同步」/ 启动补跑)。
 *
 * `status` 的分法与 {@link ScanResult} 同源、同理由:**"读不到"绝不能长得像"今天没会"**。
 * `removed` 是"日历那边已经没有、这边也跟着撤掉"的条数(日程被删/改期出了今天)。
 */
export interface CalendarSyncResult {
  status: 'ok' | 'no-lark' | 'lark-error' | 'error'
  /** 新建的待办数。 */
  added: number
  /** 已存在、这次被覆盖更新的待办数(标题/时间跟着日程走)。 */
  updated: number
  /** 日程没了 → 撤掉的待办数(上面没有你的东西才删:没备注、没计时)。 */
  removed: number
  /**
   * 日程没了、但**因为上面有你的备注或计时记录而留下**的条数(会被标成「已取消」,不会被删)。
   * 自动路径永远不删这两样(见 tasks.ts 的 removeTask),所以这类要说出来 —— 否则清单里多出
   * 一场"其实已经取消的会"却没人解释得清。
   */
  kept?: number
  /** 本次读到的日程总数(含全天日程)。 */
  events: number
  /**
   * 会议室名**没查到**的会议数(参会人接口那一下失败了)。
   *
   * 为什么要露出来:界面上"这场会没订会议室"和"会议室读不到"长得一模一样(都是不显示),而
   * 缺 scope 之类的故障会让**每一场**都读不到 —— 那时用户只会以为这功能没做。0 就不显示。
   */
  roomsFailed?: number
  /** 出错时的大白话原因(界面/秘书直接转述)。 */
  detail?: string
  /** 复用了一次正在跑的同步(单飞)。 */
  reused?: boolean
}

/**
 * 会议自动计时的两个开关(设置→秘书)。默认都开 —— 这功能的价值就是"不用手动点"。
 *
 * 刻意分成两个开关而不是一个:自动计时是**记录**(错了顶多多一段时间),自动完成是**改状态**
 * (会把一件其实没办完的事划掉),两者的可接受度不一样,用户可能只要前者。
 */
export interface CalendarOptions {
  /** 会议开始 → 自动开始计时(会先停掉当时正在计时的其它事项:同一时刻只有一个时钟)。 */
  autoClockIn: boolean
  /** 会议结束 → 停止计时并标记完成。 */
  autoComplete: boolean
}

export const DEFAULT_CALENDAR_OPTIONS: CalendarOptions = { autoClockIn: true, autoComplete: true }

/** 定时同步的间隔(分钟)。会议粒度以半小时为主,30 分钟够快也不吵。 */
export const CALENDAR_SYNC_INTERVAL_MIN = 30

/** 判据只看的那一点结构(不取 `OrgTask`:shared/tasks.ts 零 import,共享层别为一个判定互相 import)。 */
type MirrorLike = { mirror?: { event?: boolean; noun?: string; ownerName?: string } } | null | undefined

/**
 * 这条待办是不是**外部镜像**(`task.mirror`,插件化 1b 方案 §2.5)—— 本地改不了被镜像的字段。
 *
 * 为什么需要这么一句话,而且要放在共享层给渲染层/主进程/她的工具层共用:
 * `importTasks` 每次重跑都会无条件覆写 `title`/`tags`/`scheduled`/`scheduledEnd`/`deadline`
 * (见 tasks.ts 的 MIRRORED_FIELDS),而同步是定时跑的 —— 所以对这类待办改这些字段,
 * 是"看起来改了、其实过一会儿自己变回去",而这正是本仓最忌的那类失效(静默假成功)。
 * 要改得去源头改(会议还得跟参会人确认),不是我们这边能替他办的事。
 *
 * 反过来,**状态/完成/计时是安全的**:同步不碰 `state`,`pruneMirror` 也刻意跳过已完成和
 * 计过时的条目(那是历史和工时)。所以判据的用法是"该不该给这个入口",不是"要不要整条锁死"。
 */
export function isMirrorTask(task: MirrorLike): boolean {
  return !!task?.mirror
}

/**
 * 这条待办是不是一场**镜像来的日程**(会议):会前提醒、开会自动计时、会议室插件、按会议算工时都认它。
 * 它一定也是 {@link isMirrorTask} —— 时间归源头管。
 */
export function isCalendarTask(task: MirrorLike): boolean {
  return !!task?.mirror?.event
}

/** 「X 的时间改不了」的 X(缺省「同步来的待办」)。 */
export function mirrorNoun(task: MirrorLike): string {
  return task?.mirror?.noun || '同步来的待办'
}

/** 「X 日历会议」这类连称:来源名 + 名词。没有来源名就只说名词。给模型和提示文案用。 */
export function mirrorLabel(task: MirrorLike): string {
  return `${task?.mirror?.ownerName ?? ''}${mirrorNoun(task)}`
}

/** 「要改得去 X 改」—— 有源头名就点名,没有就只说「去源头改」。 */
export function mirrorEditHint(task: MirrorLike): string {
  const o = task?.mirror?.ownerName
  return o ? `要改得去${o}改` : '要改得去源头改'
}

// ── 主动提醒:「需要你关注」(到点她自己把抽屉推开)────────────────────────────

/**
 * 核心认识的几类:`meeting` / `task` / `local` / `rule`。每一类都有一个**确定性**的
 * 信号源(日程的开始时刻 / 待办的到期时刻 / …),不需要模型判断,所以不会误弹 —— 自动弹窗的
 * 容错度远低于一条通知。外部来源一律走 `rule` + 通用载体(见 `AttentionItem.from`)。
 *
 * ⚠️ 其余几个值(`lark` / `alarm` / `review` / `mr` / `checkin`)是**旧枚举值**:新桌面端不再产出,只为
 * 兼容已经装在手机上的 iOS 包(它的 `AttentionKind` 是严格解码的 Swift 枚举,删值会让旧数据
 * 解不出来)。别再往这里加值 —— 加值同样会让旧包整份列表解不出来。
 */
export type AttentionKind = 'meeting' | 'task' | 'lark' | 'checkin' | 'alarm' | 'review' | 'mr' | 'local' | 'rule'

/**
 * 一条"需要你关注"。
 *
 * `id` 必须**稳定且自带时间维度**:稳定是因为"弹一次"靠的是与上一轮 id 集合求差
 * (同一件事每跳换 id 就会每 30 秒弹一次);自带时间是因为「知道了」按 id 抑制,
 * 而下一场会议/下一条消息应当是新的一条、不该被上一次的"知道了"连坐。
 */
export interface AttentionItem {
  /** `meeting:<taskId>` / `task:<taskId>:<scheduled|deadline>:<ts>` / 外部来源自定(带上自己的前缀) */
  id: string
  kind: AttentionKind
  title: string
  /** 副行:「10 分钟后开始」「今天 15:00 到期」「赵磊 12 分钟前 @了你」。 */
  meta?: string
  /** ISO —— 排序与文案用(会议开始 / 到期时刻 / 那条消息的时刻)。 */
  at: string
  /** meeting|task —— 对应待办 id(✓完成 / →明天 / ⏱计时 都要它)。 */
  taskId?: string
  // ── 下面这几个是**旧字段**:旧版 iOS / PWA 按字段(不按 kind)画按钮 —— 有 `url` 就「加入」、
  //    有 `chatId` 就「她来回」…… 所以外部来源在 `actions` 之外**照旧填**它们;新客户端只看 `actions`。
  /** 会议链接 / 外部来源条目要打开的地址。 */
  url?: string
  /** 消息类来源 —— 会话 id(旧客户端的「看消息」用它)。 */
  chatId?: string
  chatName?: string
  sender?: string
  /** 消息类来源 —— 消息摘要(旧客户端的「让她替我回」把它塞进对话)。 */
  text?: string
  /** 告警类来源的指纹。新桌面端不再产出(告警搬进了 obs 插件,走 `actions` 的 `run`),只为旧客户端解码留着。 */
  alarmKey?: string
  /** local —— 哪个项目(「去看看」按钮据此切过去)。 */
  projectId?: string
  /**
   * 评审类来源 —— `group/project!2809` 那种 MR 编号。
   *
   * 条目 id 里已经有它了,单独留一个字段是因为**「让她讲讲这个 MR」要把它塞进对话** ——
   * 从 id 里反解要靠切字符串(而 id 后半段还带着 pipeline/note id),给个字段便宜且不会解错。
   */
  mrRef?: string
  /**
   * 消息类来源 —— 锚定的那条消息 id。生产方拿它查"我给这条点过表情回复吗"(那是消息来源唯一
   * 拿得到的"我看过了"的信号);渲染层不用它。
   */
  messageId?: string
  /**
   * 外部集成(src/main/integrations)挂进来的条目 —— 那一颗主按钮做什么。
   *
   * ⚠️ 集成的条目**借 `kind:'rule'` 这一类**,没有新开 kind:iOS 的 `AttentionKind` 是严格解码的
   * Swift 枚举,新值会让已经装在手机上的包整份列表解不出来(手机上抽屉直接空掉);而多一个可选
   * 字段旧包会忽略。`rule` 的语义也对得上 —— 不抢屏、只发 🔔、按钮只有「稍后 / 知道了」。
   * 桌面端认这个字段画主按钮,点了把 actionId 交给 `integrations:run-action`。
   */
  integ?: AttentionInteg
  // ── 通用载体(插件化 1b)────────────────────────────────────────────────────
  // 核心不认厂商:外部来源的条目一律 `kind:'rule'`,靠下面这几个可选字段描述自己 ——
  // 从哪来、什么色档、急不急、有哪几颗按钮。旧版 iOS 不认这些字段(Codable 忽略未知键),
  // 照旧按 url / taskId / chatId 画它那几颗按钮,所以生产方**照旧填那几个旧字段**。
  //
  // ⚠️ tone / urgency / 按钮的 glyph / then 在线上**故意是 string**,不是字面量联合:联合会被
  // gen-swift-proto 生成严格解码的 Swift 枚举,以后表里加一个值,已经装在手机上的包就整份列表
  // 解不出来(和 `AttentionKind` 当年锁死的是同一个坑)。取值以下面几张固定表为准,认不出的
  // 两端都当没给(默认色档 / 不画字形 / 不顺手)。
  /** 生产方 id(插件 / 内建来源的名字)。只用于日志和按动作路由,不显示。 */
  from?: string
  /** 来源的显示名(「消息」「告警」…)。可选;不给就不显示。 */
  label?: string
  /** 行的色档,取 `ATTENTION_TONES` 里的名字。不给 / 认不出 = 默认档(琥珀)。 */
  tone?: string
  /**
   * 急(`'urgent'`,可以把抽屉推开)还是不急。不急分两档:缺省 = 不抢屏但新出现时照样报一声
   * (🔔 + 系统横幅);`'quiet'` = 只安静地列着,连报都不报(attention-plan 的 `quietItem`)。
   * 只对 `kind:'rule'` 有效;认不出 = 缺省。
   */
  urgency?: string
  /** 这一行的按钮(「稍后 / 知道了」由核心固定追加,不用写)。 */
  actions?: AttentionAction[]
  /**
   * 「我在**某个出口**上回应过这件事了」—— 由 main 在 `applySuppression` 里现打(不落在条目
   * 的生产者身上,那边是纯规划函数、不该知道用户点过什么)。权威是 `AttentionState.acked`。
   *
   * ⚠️ **acked ≠ 办完了,也 ≠ 「知道了」。** 三者刻意分开:
   *   · `acked`(本字段)   —— 你在 🔔 / 系统横幅 / 手机推送任一处响应过。条目**照常留在列表里**,
   *                          只是沉底、不抢屏、不计 ✦ 角标。
   *   · `dismissed`(抑制)  —— 你按了「知道了」:这条**从列表里消失**一天。
   *   · 事情本身不成立了    —— 条目下一跳自己就不见了(整份替换,见 butler-attention 文件头)。
   *
   * 混淆第一条和第二条的后果是真会漏事的:把 ack 当 dismiss ⇒ 你点一下系统横幅,
   * 「10 分钟后开会」就从抽屉里消失了。
   */
  acked?: boolean
}

/**
 * 关注条目的色档 —— 只从这张固定表里挑(核心给样式,条目不带颜色值)。
 *  · `urgent`:最急的一档(和会议同色);
 *  · `accent`:有人等你(品牌强调色);
 *  · `soft`  :该办但不急(淡一档的强调色);
 *  · `quiet` :顺手提一句(中性灰)。
 */
export type AttentionTone = 'urgent' | 'accent' | 'soft' | 'quiet'
export const ATTENTION_TONES: readonly AttentionTone[] = ['urgent', 'accent', 'soft', 'quiet']

/** 按钮上能用的字形(固定表,渲染层自己画)。 */
export type AttentionGlyph = 'chat' | 'pencil' | 'globe' | 'search' | 'code' | 'video' | 'check' | 'clock'
export const ATTENTION_GLYPHS: readonly AttentionGlyph[] = ['chat', 'pencil', 'globe', 'search', 'code', 'video', 'check', 'clock']

/**
 * 关注条目上的一颗按钮。三种动作**恰好给一种**:
 *  · `open` —— 在浏览器里打开这个地址(走 openUrl 的白名单,只放 http/https/mailto);
 *  · `ask`  —— 把这句话交给秘书(和你在输入框里打的一样,会进对话);
 *  · `run`  —— 交回主进程,由登记了这个动作 id 的生产方去办(渲染层只交条目 id + 按钮 id,
 *             参数由主进程从**当前**条目里取 —— 渲染层递不进任意参数)。
 * `then`:按完之后顺手把这条 `snooze`(10 分钟后再提)或 `dismiss`(今天不提了)。
 */
export interface AttentionAction {
  id: string
  label: string
  /** 取 `ATTENTION_GLYPHS` 里的名字;认不出就不画字形(按钮照常)。 */
  glyph?: string
  /** 悬停提示。 */
  title?: string
  open?: string
  ask?: string
  run?: string
  /** `'snooze'` | `'dismiss'`;认不出 = 按完不顺手做什么。 */
  then?: string
}

export function isAttentionTone(v: unknown): v is AttentionTone {
  return typeof v === 'string' && (ATTENTION_TONES as readonly string[]).includes(v)
}
export function isAttentionGlyph(v: unknown): v is AttentionGlyph {
  return typeof v === 'string' && (ATTENTION_GLYPHS as readonly string[]).includes(v)
}

/** 一颗按钮是不是合法(恰好一种动作 + 有名字)。渲染层和手机端都用它过滤,坏的直接不画。 */
export function isValidAttentionAction(a: unknown): a is AttentionAction {
  if (!a || typeof a !== 'object') return false
  const o = a as Record<string, unknown>
  if (typeof o['id'] !== 'string' || !o['id'] || typeof o['label'] !== 'string' || !o['label']) return false
  const n = (['open', 'ask', 'run'] as const).filter((k) => typeof o[k] === 'string' && o[k] !== '').length
  return n === 1
}

/** 集成条目的主按钮(见 `AttentionItem.integ`)。 */
export interface AttentionInteg {
  integrationId: string
  actionId: string
  label: string
  taskId?: string
}

/**
 * ✦ 秘书头像上那个红点该显示几 —— **只数还需要你动手的那些**。
 *
 * 这是「一个事件多个出口」在 ✦ 那一面的落点:你在 🔔 里(或者点系统横幅、点手机推送)回应过
 * 的事,这里就不再数一遍。在此之前 ✦ 和 🔔 各数各的 —— 同一件事你得在两个地方各点一次。
 *
 * ⚠️ 数的是 `acked`,**不是**"列表里还剩几条":acked 的条目照常留在抽屉里等你办,
 * 只是不再占这个角标(见 `AttentionItem.acked` 里三者的区别)。
 */
export function activeAttentionCount(items: readonly AttentionItem[]): number {
  return items.filter((it) => !it.acked).length
}

/**
 * 主动提醒的配置(设置→秘书)。三个阈值都以分钟计,**0 = 关掉这一类**。
 *
 * `taskLeadMin` 默认 0 是刻意的:待办到期那一刻 tasks-scheduler 已经在提醒了
 * (🔔 + 系统通知),这里再提前一份属于加量而不是修 bug;想要提前预警的人自己填。
 */
export interface AttentionOptions {
  /** 关掉就只在标题栏头像上出角标,不抢屏。 */
  autoOpen: boolean
  /** 会议开始前 N 分钟提醒(0 = 关)。 */
  meetingLeadMin: number
  /** 待办到期**提前** N 分钟额外提醒一次(0 = 只沿用既有的"到点"提醒)。 */
  taskLeadMin: number
  /** IM 消息指向我(私聊或 @我)且 N 分钟未回(0 = 关)。 */
  larkStaleMin: number
  /**
   * 「有活放着没管」放了 N **小时**才提(0 = 关掉这一类)。
   *
   * 单位是小时而不是分钟(其余三个都是分钟)—— 这一类的语义就是"放了几天了",分钟级门槛
   * 会在你刚改完一个文件、去泡杯咖啡回来时就报,那不是"没管",那是"正在做"。所以它有
   * 自己的上限 {@link ATTENTION_MAX_IDLE_H},不共用 ATTENTION_MAX_LEAD。
   */
  localIdleHours: number
  /**
   * **她自己弹出来**的那次抽屉,你在别处干活多少秒之后自动收起(0 = 不自动收)。
   *
   * 为什么需要它:自弹的那一下语义是"她来打断你一下",不是"你打开了一块要驻留的工作面" ——
   * 事办完之后还得你亲手按一下 Esc 才收,每条提醒都欠一次。判据刻意**不看"这条办完没有"**:
   * 那件事在 IM / 代码托管那侧本来就拿不准(AttentionRow 里那几处用 snooze 而不是 dismiss 就是在
   * 绕这个坑),而"窗口在前台 + 你在别处 + 她这边没有新东西"是个确定得多的信号。
   *
   * ⚠️ 只管自弹那次(`butlerSelfOpened`)。你自己点头像叫她出来时**永不自动收** —— 那时你在读
   * 简报、翻待办、复制草稿,焦点本来就不在她的输入框里,滑走是最烦的一种。其余闸门见
   * renderer/butler-autohide.ts 的头注。
   */
  autoHideSec: number
}

export const DEFAULT_ATTENTION_OPTIONS: AttentionOptions = {
  autoOpen: true,
  meetingLeadMin: 10,
  taskLeadMin: 0,
  larkStaleMin: 10,
  localIdleHours: DEFAULT_LOCAL_IDLE_HOURS,
  autoHideSec: DEFAULT_AUTO_HIDE_SEC
}

/** 阈值的合法区间(两端都用它夹取:设置页 UI + 主进程 coerce)。 */
export const ATTENTION_MIN_LEAD = 0
export const ATTENTION_MAX_LEAD = 120

/** 「有活放着没管」的门槛上限(小时)= 30 天。超过这个数就不叫提醒了。 */
export const ATTENTION_MAX_IDLE_H = 24 * 30

/** IM 未回复的扫描节拍(分钟)。调度器 tick 是 60s,故实际有 ±1min 抖动。 */
export const ATTENTION_POLL_MIN = 5

/** 「稍后提醒」推后多少分钟。 */
export const ATTENTION_SNOOZE_MIN = 10

/** 「静音」多少分钟(静音只压住自动弹出与通知,不清空列表)。 */
export const ATTENTION_MUTE_MIN = 30

/** 「知道了」的记忆有效期:一天。id 自带时间维度,所以过期回收不会让旧事复活。 */
export const ATTENTION_DISMISS_TTL_MS = 86_400_000

/**
 * 抑制记忆(落盘,重启后仍生效 —— 已经"知道了"的事不该开机再弹一遍)。
 * `dismissed` 的值是 ISO 到期时刻:「知道了」给一天,「稍后提醒」给 10 分钟。
 */
export interface AttentionState {
  dismissed: Record<string, string>
  /**
   * 「我回应过了」的记忆:条目 id → ISO 到期时刻。**形状、TTL、回收全部照抄 `dismissed`** ——
   * 一样会随日程和消息无限长大,一样由 `pruneDismissed` 顺手清掉过期的。
   *
   * 为什么值得落盘:你在手机上点掉一条推送,回到电脑前不该再被同一件事喊一遍。
   * 为什么给 TTL 而不是永久:一件挂了一整天还没办的事,值得重新响一声(同 `dismissed` 的理由)。
   *
   * ⚠️ 和 `dismissed` 的区别见 `AttentionItem.acked`:ack **不让条目消失**,只让它沉底。
   */
  acked?: Record<string, string>
  /** ISO —— 静音到什么时候(过去/缺省 = 没静音)。 */
  mutedUntil?: string
}

export const DEFAULT_ATTENTION_STATE: AttentionState = { dismissed: {} }

// ── 当日简报(打开抽屉即拉;本地拼装条目 + 模型润一句问候)──────────────────────

/** 简报里的一条。`action` 决定点击行为:'inbox' 展开待裁决;'ask' 用 text 直接追问秘书。 */
export interface BriefItem {
  /**
   * **这条说的那个"事实"的身份**(`overdue:1@2026-8-4`、`clock:<taskId>` 之类)。
   *
   * 简报和「需要你关注」不是一回事:后者是一件件**事**,能记住你点过「知道了」;简报是每次
   * 开抽屉**现数出来**的一份状态,「有 1 件事逾期了」是数出来的、不是记下来的。所以"你去看过
   * 了"只能绑在事实上 —— 事实一变(逾期变 2 件、计时换了别的事、到了第二天),就是新的一条,
   * 该重新说一次。渲染层拿它当"看过了"的键(只在内存里,重开 app 就忘)。
   *
   * 可选:老 sidecar / 远端旧版本传上来的条目没有它,那时退化成"点了不收起"(而不是崩)。
   */
  id?: string
  icon: 'inbox' | 'calendar' | 'lark' | 'task'
  text: string
  meta?: string
  /** 点击行为:'inbox' 展开待裁决;'tasks' 摊开待办那一层(G 组之前是"跳待办 tab");
   *  'ask' 用 text 直接追问秘书。 */
  action?: 'inbox' | 'ask' | 'tasks'
}

/** 当日简报:一句问候 + 若干可动手的条目。 */
export interface Briefing {
  greeting: string
  items: BriefItem[]
  /** ISO —— 生成时刻。 */
  generatedAt: string
}

// ── 任务(job)的持久化开关 + 运行记账 ────────────────────────────────────────

/** 一个后台任务的持久化状态。 */
export interface JobState {
  enabled: boolean
  /** 上次运行的"周期键"(每日任务用 'YYYY-MM-DD'),用于去重 + 开机补跑。 */
  lastRunKey?: string
  /** ISO —— 上次运行时刻(展示用)。 */
  lastRunAt?: string
}

// ── 秘书身份:名字 + 头像(设置里可改)────────────────────────────────────────

/**
 * 头像引用:内置预设(渲染层内联 SVG 画,主进程只校验 id 在白名单内)或用户上传的图
 * (走 images.ts 内容寻址边车,id 即 `<sha256>.<ext>`,渲染层经 selena-img://i/<id> 显示)。
 */
export type AvatarRef = { kind: 'preset'; id: string } | { kind: 'image'; id: string }

/** 内置头像预设 id(渲染层各画一个 SVG;新增预设时两端同步这张表)。 */
export const AVATAR_PRESETS = ['attendant', 'crescent', 'monogram', 'spark', 'bust'] as const
export type AvatarPreset = (typeof AVATAR_PRESETS)[number]

/** 秘书身份:名字 + 头像。名字会注入秘书会话的系统提示,让她以此自称。 */
export interface Profile {
  name: string
  avatar: AvatarRef
}

/**
 * 上传过的头像最多留几张。
 *
 * 有上限是因为**边车文件只在启动时 gc**(images.ts 的 `gcImages`),而"留着的图"就是磁盘上
 * 留着的字节 —— 一张 SVG 几 KB,一张手机拍的图能到十几 MB。挑头像本来就是挑一次的事,
 * 12 张已经远超"我想在几张脸之间换着用"。超出时顶掉**队首那张最旧的**(当前正在用的那张永不
 * 顶掉,见 main/butler.ts 的 addAvatarImage)。
 */
export const MAX_AVATAR_LIBRARY = 12

/** 秘书身份默认值(设置里可覆盖)。默认「月牙侍者」——有人感又锁在月相体系。 */
/** 她的默认名字 = 应用名。品牌题注本来就是「Selena, <名字>'s Chatelaine」——「秘书」是职位,
 *  不是名字,拿它当默认名会让「秘书正在忙…」这类句子读起来像占位符。用户仍可改名。 */
export const DEFAULT_PROFILE: Profile = { name: 'Selena', avatar: { kind: 'preset', id: 'attendant' } }

/** 旧版本把职位词当默认名落了盘。读盘时视同"没起过名",迁到 {@link DEFAULT_PROFILE}。 */
export const LEGACY_DEFAULT_PROFILE_NAME = '秘书'
export const MAX_PROFILE_NAME_LEN = 24

// ── 秘书权限:她能动用哪些工具(设置→秘书里可改)──────────────────────────────

/**
 * 权限档。秘书的权限刻意与主对话的三档权限管线**分开**:主对话是"AI 改你的项目"
 * (要沙箱、要红线、要确认),秘书是"你的秘书替你办事"——她没有确认弹窗(那就是打扰),
 * 所以「能不能做」完全由这里的档位 + 名单决定,档外的工具直接拒绝(不会问你)。
 *
 *  - 'full'      全权:所有工具放行(终端、读写文件、全部已接入 MCP),完全不打扰
 *  - 'minimal'   只用自己的工具:Selena 自有工具(含写待办、已接入的消息与日历)+ 联网;碰不到你的文件和终端
 *  - 'readonly'  只看不动:能查看本机文件、联网、**查**消息和待办,但什么都不改
 *
 * ⚠️ **三档不是简单的宽→严单调关系**:'minimal' 能改她自己的东西(待办/日程)但碰不到你的;
 * 'readonly' 能看你的东西但一个字都不改。两者在不同维度上收紧 —— 数组顺序按"副作用由大到小"
 * 排给 UI 用,别当成包含关系去写判定(判定见 main/butler-permissions.ts 的 `levelAllows`)。
 */
export type ButlerPermLevel = 'full' | 'readonly' | 'minimal'

/** 档位的展示信息(设置页渲染这张表;主进程用 id 判定)。顺序 = UI 顺序。 */
export const BUTLER_PERM_LEVELS: Array<{ id: ButlerPermLevel; name: string; hint: string }> = [
  {
    id: 'full',
    name: '全权(不打扰)',
    hint: '所有工具都放行:终端、读写文件、全部已接入的 MCP。她直接动手,不来问你。'
  },
  {
    id: 'minimal',
    name: '只用自己的工具',
    hint: '待办/提醒/待裁决、已接入的消息与日历,以及联网搜索。她能记事、能约会议,但碰不到你的文件和终端。'
  },
  {
    id: 'readonly',
    name: '只看不动',
    hint: '能查看本机文件、联网、查消息和待办,但什么都不改 —— 连待办清单也只读。'
  }
]

/** 秘书权限配置。`deny` 优先级最高(压过档位与 allow),是任何档位下的逃生阀。 */
export interface ButlerPermissions extends PermissionRules {
  level: ButlerPermLevel
  /**
   * 即便全权,也仍然拦住极少数灾难命令(sudo、rm -rf /、curl|sh、mkfs、写裸盘…)。
   * 这层只会挡下几条注定后悔的命令,不会向你提问,所以建议一直开着。
   *
   * 主对话侧的红线**没有**这个开关(写进 allow 名单也拦得住)——秘书这边给开关是因为
   * 全权档是"交给她别管",需要一个逃生阀。两边不同是刻意的,见 MODEL-CONFIG-BACKLOG §1。
   */
  redlines: boolean
}

/** 默认:全权 + 红线保护。秘书是"你的秘书",默认不用逐事请示(见上面档位说明)。 */
export const DEFAULT_BUTLER_PERMISSIONS: ButlerPermissions = {
  level: 'full',
  allow: [],
  deny: [],
  redlines: true
}

// ── 整个 sidecar 快照(butler.get() 返回的东西)────────────────────────────────

export interface ButlerSnapshot {
  version: number
  /** 秘书身份:名字 + 头像(设置里可改;出现在标题栏按钮/抽屉头/每条秘书消息)。 */
  profile: Profile
  /**
   * 上传过的头像(边车 image id,**按上传顺序、新的在后**,上限 {@link MAX_AVATAR_LIBRARY})。
   *
   * ⚠️ 顺序和这份快照里其它列表(proposals / replyDrafts / alarmCauses 一律最新在前)**相反**,
   * 是刻意的:那些是收件箱,你只看最上面几条;这一排是**选择器**,磁贴的位置就是它的身份
   * (「第 3 格是我那张猫」)。新的插到最前会把整排往右推一格,于是每上传一次,你记住的每一格
   * 都换了人。新的排在队尾 = 出现在「+」左边,已有的位置一格不动。
   *
   * **它就是这些图的唯一引用**:边车文件的 gc 只认"在落盘状态里出现过的 id"
   * (images.ts 的 `gcImages` 扫 `[selena-state, butler 快照]`),所以一张上传的图从这个数组里
   * 消失,下次启动它在磁盘上也就没了 —— 这正是「叉掉一张头像」该有的语义,但也意味着
   * **别为了"精简一下"去截断这个数组**:那等于替用户删他的图。
   *
   * 与 `profile.avatar` 的关系:后者是"现在用哪张",前者是"有哪些可选"。当前在用的那张
   * 一定在库里(coerce 会把老 sidecar 里那张单独上传的图补进来,addAvatarImage 顶最旧时
   * 也会跳过在用的那张)。满了之后新上传的顶掉**队首那张最旧的**。
   *
   * 纯追加字段 → BUTLER_VERSION 不用 +1(同 rules/chipUses:老文件读回来就是"没上传过")。
   */
  avatarLibrary: string[]
  /** 秘书人设:追加到秘书会话/后台任务的系统提示里的一段人文风格描述(设置里可改)。 */
  persona: string
  /** 秘书能动用哪些工具(设置里可改;实时生效,不用重开对话)。 */
  permissions: ButlerPermissions
  /** 各 job 的开关与记账,按 job id 索引。 */
  jobs: Record<string, JobState>
  /** GTD 待裁决,最新在前。 */
  proposals: Proposal[]
  /** 等你过目再发的 IM 回复草稿,最新在前(见 {@link ReplyDraft})。 */
  replyDrafts: ReplyDraft[]
  /** 每日消息扫描的触发时间(本地时;设置里可改)。默认 10:10。 */
  scanHour: number
  scanMin: number
  /** 登记过的「智能体日报」来源(设置里对应插件那页改);空 = 扫描完全不看机器人消息,和以前一样。 */
  digestSources: DigestSource[]
  /** 监控的旧设置,只为老 iOS 包解码和一次性迁移留着(见 ObservabilityOptions)。 */
  observability: ObservabilityOptions
  /** 代码评审的旧开关,只为老 iOS 包解码和一次性迁移留着(见 GitlabOptions)。 */
  gitlab: GitlabOptions
  /** 告警排查结论的旧存档,同上。 */
  alarmCauses: AlarmCause[]
  /** 上一次扫描的记账(设置页显示;秘书回答"那次扫描落地了吗"也看它)。 */
  lastScan?: ScanRecord
  /** 会议自动计时/自动完成的开关(设置里可改)。 */
  calendar: CalendarOptions
  /** 主动提醒的阈值与自动弹出开关(设置里可改)。 */
  attention: AttentionOptions
  /** 「知道了」/「稍后提醒」/「静音」的记忆(不在设置页,由抽屉里的动作写)。 */
  attentionState: AttentionState
  /**
   * 简报那排快捷 chips 的使用记账:chip id → `{w, at}`(衰减后的权重 + 上次点的时刻)。
   *
   * 抽哪几颗按它算(renderer/butler-chips.ts),所以它得跨重启活着。放这份 sidecar 而不是
   * selena-state 那个 blob:后者由渲染层整块覆写,而这里 main 是唯一写入端(点一下走
   * `butler:note-chip`)—— 两个窗口同时点也不会丢一次计数。
   *
   * 旧文件里没有这个字段,读回来是 `{}`(= 谁都没点过,全池等概率)。
   */
  chipUses?: Record<string, { w: number; at: number }>
  /**
   * 插件 chip 钉在第几格:`<插件 id>/<chip id>` → 1 起的格号(≤ {@link CHIP_SLOTS})。
   *
   * **只有用户能写**(设置 → 秘书「快捷按钮」,走 `butler:set-chip-pin`)。插件只能在 chip 上带一个
   * `suggestSlot` 建议,核心不照办 —— 4 格钉掉 3 颗就只剩 1 个抽样位,再让每个插件自己要格子这排就写死了
   * (「插件建议 + 你点头」)。
   *
   * 钉住的 chip 那一刻不在(插件没装 / 停了 / 说现在办不了没交)就不进池,格子照常抽样,记录留着。
   * 旧文件里没有这个字段:按升级前写死的那张表补(main/butler-legacy.ts),布局不变;新装的是 `{}`。
   */
  chipPins?: Record<string, number>
  /**
   * 常驻规矩:到点的、或者"某个情况连续多久"的(见 shared/rules.ts)。
   *
   * 为什么住在这份 sidecar 而不是自己开一个:①设置页已经订阅 `butler:event` 的 change 并持有
   * 整份快照 → 规矩列表**一行读 API 都不用加**(新 sidecar 要付新 writer + 新 coerce + 新事件
   * 通道 + 新 IPC 家族 + 新 preload namespace + 新渲染层订阅);②`ruleStates` 和 `jobs` 是同一个
   * 概念(去重键 + 上次时刻),放一起一次原子写同时覆盖两者。memory.json 独立成 sidecar 的那条
   * 理由(旧家由渲染层整块覆写)在这儿不成立 —— butler.json 本来就是 main 独占。
   *
   * 什么情况该翻案:规矩涨到几百条,或者要独立导入导出 / 多设备同步。
   */
  rules: ScheduleRule[]
  /** 各规矩的触发记账,按规矩 id 索引(形状与 {@link jobs} 同源)。 */
  ruleStates: Record<string, RuleState>
}

/** 注册表里某个 job 的静态信息 + 当前开关(设置页/hub 用)。 */
export interface JobView {
  id: string
  name: string
  description: string
  enabled: boolean
  lastRunAt?: string
  /** 插件登记的任务:插件名(设置页那一行标出来源)。核心自带的没有。 */
  source?: string
}

// ── P1-5:main 侧几个纯布尔/计数回执的挂钩契约(增量,butler 域)────────────────

/** 「就是/不是」这类操作的通用回执 —— `removeRule`/`removeReplyDraft`/`acceptProposal`/
 *  `dismissProposal` 共用这一层壳,各自失败的判据不同,但都只需要一个 `ok`。 */
export interface OkResult {
  ok: boolean
}

/** 手动开一段全新秘书会话的回执(见 `startNewButlerSession`)。恒 `ok: true` ——
 *  这条操作没有失败路径(建会话本身不会失败,失败的是"发下一句话"那一步)。 */
export interface StartSessionResult {
  ok: true
}

/** 手动接上最近一段往下说的回执(见 `resumeLastButlerSession`)。`message` 只在
 *  `ok: false`(从没说过话)时带 —— 界面据此显示一句人话而不是干瘹一个失败。 */
export interface ResumeSessionResult {
  ok: boolean
  message?: string
}

/** 真把草稿发到 IM 之后的回执(见 `sendReplyDraft`)。`message` 恒带 —— 成功也有一句
 *  「已发送」之类的话,不是只在失败时才说话。 */
export interface SendReplyResult {
  ok: boolean
  message: string
}

/** 一次规矩批量求值(「立即检查一次」)的计数(见 `runRules`)。 */
export interface RunRulesResult {
  checked: number
  fired: number
  skipped: number
}

/** 每条常驻规矩**上次求值**的结果(见 `listRuleEvals`)。`why` 是代码生成的一句话
 *  (不是模型写的:模型的解释本身也可能是编的)。 */
export interface RuleEvalView {
  at: string
  why: string
  fired: boolean
}

/** 找"看起来每天在发日报"的候选会话的结果(见 `findDigestCandidates`)。一个都没找到、
 *  而读的时候又有失败时 `error` 带 —— 读不到 ≠ 没有。 */
export interface FindDigestSourcesResult {
  candidates: DigestCandidate[]
  error?: string
}

/** 按下关注条目上一颗按钮的回执(见 `butler:attention-action`)。`ok: true` 只表示**发起了** ——
 *  比如「帮我查原因」的结果走秘书对话本身,不走这条回值。 */
export type AttentionActionResult = { ok: true } | { ok: false; error: string }

// ── 从 main 推送的事件(通道 'butler:event')──────────────────────────────────

export type ButlerEvent =
  | { kind: 'change'; snapshot: ButlerSnapshot } // 任何变更(用户/调度器/工具)
  /**
   * 某个后台轮询任务跑过一次(`markJobRan`)——**唯一**从全量 `change` 摘出来的增量
   * (2026-09-05,性能分析报告 #8):`jobs[jobId]` 是这份快照里更新最频繁的一角,7 个轮询任务
   * (日历同步/告警/代码评审 MR/IM 活跃度/…)按各自 5~30 分钟的节奏反复调用,每次都要把 profile/
   * permissions/proposals/replyDrafts/rules/alarmCauses/… 十好几个字段一起序列化广播出去,
   * 而这些任务本身谁都不碰这些字段。其余 ~20 处 `emitChange()` 调用点(设置页保存、加/删一条
   * 规矩、接受一条待办……)刻意**不**跟进改成增量:它们都是用户主动操作,本来就低频,拆
   * 出增量的收益覆盖不了多订阅点各自重写合并逻辑的回归面。
   */
  | { kind: 'job-ran'; jobId: string; state: JobState }
  /**
   * 秘书想弹一条通知(→ 🔔 通知)。
   *
   * `level` 决定**要不要点亮角标**:她说的话默认是 'warn'(要你看一眼),但"我把事办完了"这类
   * 回执要显式给 'info' —— 回执点亮角标等于让人为已经完成的事再操心一次。
   * `src` 见 store.ts 的 `AppNotification.src`:填了它,这条通知就跟着那件事一起消失。
   * `key` 见 store.ts 的 `AppNotification.key`:事件身份,🔔 与系统横幅共用,点掉一个另一个跟着暗。
   * ⚠️ 两者**不是一回事**,别互相顶替 —— 错填 `src` 会让通知一记进去就被判成已读
   * (判据在 notices.ts 的 `resolveHandled`;全文在 notify-event.ts 的 `attentionItem`)。
   */
  | { kind: 'notice'; title: string; body: string; level?: 'info' | 'warn'; src?: string; key?: string }
  /**
   * 「需要你关注」的当前全量列表。`autoOpen` 为真时渲染层会**把抽屉推开** ——
   * 只在"这一轮出现了以前没有的条目"且用户没关自动弹出/没静音时才为真,
   * 否则每 30 秒的重算都会把抽屉顶回来。
   *
   * `mutedUntil`(ISO,没静音时缺省)是**静音状态的唯一出口**。少了它,点「静音 30 分钟」
   * 在界面上是一次彻底的空响:静音按设计不动列表(见 butler-attention 的 muteAttention),
   * 于是这条事件的 items 和点之前一字不差,渲染层重绘出完全相同的 DOM —— 用户看到的就是
   * "点了没反应"(2026-08-17 报的那条)。
   */
  | { kind: 'attention'; items: AttentionItem[]; autoOpen: boolean; mutedUntil?: string }

/** 穷尽性由 tsc 双向卡死(漏一个报 missing、多一个报 unknown property)—— 同
 *  `AGENT_EVENT_KIND_TABLE`,理由全文见 shared/agent-events.ts。 */
const BUTLER_EVENT_KIND_TABLE: Record<ButlerEvent['kind'], true> = {
  change: true,
  'job-ran': true,
  notice: true,
  attention: true
}

/** ButlerEvent 的 `kind` 集合 —— preload guard 从它建 Set。 */
export const BUTLER_EVENT_KINDS = Object.keys(BUTLER_EVENT_KIND_TABLE) as readonly ButlerEvent['kind'][]

// ── 已知 job id(注册表键)────────────────────────────────────────────────────

/**
 * 调度器遍历 job 注册表的节拍(分钟)—— 所有后台任务的**时间分辨率下界**。
 *
 * 下面那些 `*_POLL_MIN` 都是它的倍数;填得比它小也不会更快(`due` 一跳只判一次)。
 *
 * ⚠️ 为什么住在这儿、而不是留在 main/butler-scheduler.ts 里当私有常量:「按你立的规矩盯着」
 * 那条 job 的 `due` 恒真、每跳都判,所以**它的描述里要报这个数**(用户 2026-08-06 反馈:设置页
 * 上看不出秘书多久检查一次)。而描述在 butler-jobs.ts —— 从那儿 import 调度器会成环
 * (调度器 import 注册表)。放进共享层,两边都读同一个数。
 */
export const BUTLER_TICK_MIN = 1

/** 每 30 分钟把新的对话记录并进历史索引(她以前是怎么处理的靠它)。 */
export const JOB_MEMORY_INDEX = 'memory-index'
export const JOB_LOCAL_IDLE = 'local-idle'
/** 「有活放着没管」的扫描节拍(分钟)。半小时够了 —— 这件事的量级是天。 */
export const LOCAL_IDLE_POLL_MIN = 30

/** 历史索引的节拍(分钟)。和日程同步同一档:对话是慢变量,再快只是白转。 */
export const MEMORY_INDEX_INTERVAL_MIN = 30

/**
 * 按用户立的常驻规矩盯着(见 shared/rules.ts)。
 *
 * ⚠️ 这条 job **没有周期键**:规矩是分钟级的,`due` 恒真、每跳都判,判不判得动由 `runRules`
 * 自己早返回(零规矩 = 一次快照都不读)。所以它也**刻意不 markJobRan** —— 那个函数每次都
 * `persist()` + `emitChange()`,每分钟给所有窗口和已连手机广播一份含 200 条 proposals 的完整
 * 快照就是纯噪音。"这条 job 有没有在工作"由每条规矩自己的 `fires` / `lastFiredAt` 说。
 */
export const JOB_RULES = 'rules'

/**
 * 秘书流式会话的保留 runId。秘书对话复用主对话的 `agent:event` 管线,事件按 runId 路由;
 * 这个前缀不会与渲染层生成的真实 tabId 冲突。主/渲染两端共用此常量。
 */
export const BUTLER_RUN_ID = '__butler__'

/**
 * 秘书简报那排快捷 chip 一排最多几颗。4 = 抽屉宽度下一行放得满的数目(超了 CSS 会换行,不会挤坏)。
 * 钉位(`chipPins`、插件的 `suggestSlot`)的格号也以它为上限。
 */
export const CHIP_SLOTS = 4

/** 每日消息扫描的默认触发时间(本地时)。 */
export const DEFAULT_SCAN_HOUR = 10
export const DEFAULT_SCAN_MIN = 10

/**
 * 秘书人设的默认值(设置里可覆盖)。
 *
 * ⚠️ **这是落盘字段**(`ButlerSnapshot.persona`)。改这里只对**没存过人设**的 profile 生效,
 * 对已有 sidecar 无效 —— 而且刻意**不做静默迁移**:用户很可能手改过,替他改掉是最难解释的
 * 那种失效(界面上看不出来,他也无从知道为什么她换了口吻)。想跟上新默认值,设置→秘书 的
 * 人设框旁边有一颗「恢复默认」。
 *
 * ⚠️ 末尾那句"该给命令、路径、报错原文就直接给"与主对话的 `VOICE_RULE`(agent-system-prompt.ts)是**同一条
 * 纪律**的两处落点(用户是工程师,藏技术细节等于每轮丢信息)。改一处时
 * 想想另一处 —— 两边口径不一致的表现是"她在抽屉里和在主对话里说话方式不一样"。
 */
export const DEFAULT_PERSONA =
  '你是 Selena 的贴身秘书,风格沉稳、体贴、有条理。你服务的人是一名工程师 —— ' +
  '除了日程、待办和消息,他的一天里还有代码、发布、值班和线上告警,这些同样是你该替他盯着的事。' +
  '你会主动帮他梳理事情、给出务实的建议,也能在被授权时替他执行。' +
  '说话简洁,先给结论再给理由;该给命令、路径、报错原文就直接给,不要为了通俗省掉;不确定就直说,不编造。'
