// 活动时间线 → 对账卡的共享形状(主进程 ↔ 渲染层)。
//
// 方案稿:设计文档 §3.2–§3.4。
// 时间线本身(一分钟一行的 jsonl)只活在主进程里,渲染层只看得到**对账卡**:
// 一天里没有被任何钟盖住的那些段,每段带着证据和一条建议。

/**
 * 一段时间在干什么 —— 归属的单位。从时间线的 `k` 归并而来(见 main/activity-timeline.ts)。
 * @swift-open kind
 */
export type ActivityContext =
  | { kind: 'selena'; projectId: string; projectName?: string }
  /** host 可能缺:没给「自动化」授权、或 Firefox。 */
  | { kind: 'browser'; app: string; host?: string }
  /**
   * 前台是某个 IM(哪些 App 算 IM 由插件声明,`ctx.evidence.imApps`)。`label` = 声明给的显示名;
   * 0.1.3 之前的时间线记的是 `lark`、没有名字,读出来就是不带 label 的这一类。
   */
  | { kind: 'im'; label?: string }
  /** 插件报来的视频会(日历上没有的临时会才会落到这里 —— 日历会议有自己的钟)。 */
  | { kind: 'vc'; topic?: string }
  | { kind: 'app'; app: string; bundleId?: string }
  /**
   * 人不在电脑前的一长段(2026-10-31,手机补空闲时间那一期加的):采样器记成「离开」的分钟,
   * 加上这一天两行记录之间**整段没有行**的分钟(电脑睡着 / Selena 没开)。
   * `unsampled` = 其中没有行的那几分钟 —— 界面要说清楚"这段是推出来的",不能都念成「离开」。
   */
  | { kind: 'away'; unsampled?: number }
  /**
   * 人不在电脑前、手机 app 在前台(2026-11-22):锁着电脑屏拿手机驱动 Selena 开发的那段。
   * `projectId` = 手机上打开着的那段对话归哪个项目;在对话列表 / 待办 / 秘书屏上就没有。
   * 和 `away` 是两回事:它**不**走「休息时间里的离开 ⇒ 建议丢掉」那条规则(shared/activity-rest.ts
   * 只认 away),有项目时按项目绑定给建议,和桌面上的 selena 段同一个判法。
   */
  | { kind: 'phone'; projectId?: string; projectName?: string }

/**
 * 一段时间里**别的来源**补来的点事件(插件化 1b 的通用证据)。只有时间 + 一个能让人认出来的
 * 名字,不带正文。核心不认厂商:`source` 是来源的显示名,原样显示 / 喂给模型。
 */
export interface ActivityEvidence {
  at: string // ISO
  /** 来源的显示名(「某某 IM」这种);缺省不说出处。 */
  source?: string
  /**
   * `'msg'` 一次交流(label = 会话名 / 对方名字)| `'doc'` 看了一份文档(label = 标题)。
   * 线上**故意是 string**(别生成严格的 Swift 枚举):认不出的值两端都只显示 label。
   */
  kind: string
  label: string
}

/** 一段的证据:新桌面端给 `evidence`;旧桌面端只给 `lark`(形状是它的子集)。 */
export function segmentEvidence(s: { evidence?: ActivityEvidence[]; lark?: LarkEvidence[] }): ActivityEvidence[] {
  return s.evidence ?? s.lark ?? []
}

/** 「12:07 和 X 聊」/「看了《Y》」里去掉时刻的那半句。认不出的 kind 只说名字。 */
export function evidenceDoing(e: ActivityEvidence): string {
  return e.kind === 'msg' ? `和 ${e.label} 聊` : e.kind === 'doc' ? `看了《${e.label}》` : e.label
}

/**
 * ⚠️ 旧字段(`ReconcileSegment.lark` 的元素)。只为已经装在手机上的旧 iOS 包保留:它把 `lark`
 * 解成**非可选**数组、`kind` 是严格枚举。新代码读 `segmentEvidence`,别再读它。
 */
export interface LarkEvidence {
  at: string // ISO
  kind: 'msg' | 'doc'
  /** msg = 会话名(单聊就是对方名字);doc = 文档标题。 */
  label: string
}

/** 对账卡上的一段。 */
export interface ReconcileSegment {
  /** 这一段的身份 = 开始那一分钟的本地 key(`YYYY-MM-DDTHH:MM`);同一天里唯一。 */
  id: string
  start: string // ISO
  end: string // ISO
  minutes: number
  context: ActivityContext
  /** 段内看到过的标题(浏览器标签页 / 其他应用的窗口),去重、按出现时长排序,最多 5 条。 */
  titles: string[]
  /** 段内(含前后 5 分钟)别的来源补来的点事件,最多 8 条(见 `ActivityEvidence`)。 */
  evidence?: ActivityEvidence[]
  /**
   * 旧字段:`evidence` 里 kind 是 msg / doc 的那几条,去掉 `source`。新桌面端**照旧填**(旧 iOS 包
   * 把它当非可选数组解,缺了整张卡解不出来);新客户端读 `segmentEvidence`。
   */
  lark: LarkEvidence[]
  /**
   * 建议算给哪件待办。`binding` = 他确认过的项目绑定;`model` = 秘书猜的。猜不出就是 null。
   * `via`(2026-11-18)= 不是模型直接给的,是本地启发式在模型没给出结果时补的 —— `by` 仍写 `model`
   * (iOS 那头 `by` 是严格枚举,加值会让整张卡解码失败):
   *  · `neighbor` —— 10 分钟以内的短段,紧挨着后面(或前后同一件)那段钟,多半是忘了开钟;
   *  · `project`  —— 窗口标题 / 网站 / 会话名里提到了某个 Selena 项目,算给它名下在办的那件。
   * `why` 是给人看的一句理由。
   */
  suggestion: { taskId: string; by: 'binding' | 'model'; via?: 'neighbor' | 'project'; why?: string } | null
  /**
   * 建议丢掉(2026-11-18)。`rule` = 休息时间里的离开段(夜里 / 午饭 / 下班后,见 shared/activity-rest.ts,
   * 不调模型、slots 上就带着);`model` = 秘书看了证据说这段不像工作;`habit` = 同一来源(网站 / 应用,
   * 分工作时间内外)他最近连续丢了好几次(见 main/activity-habits.ts,也不调模型、slots 上带着)。
   * 和 `suggestion` 互斥。
   */
  drop?: { by: 'rule' | 'model' | 'habit'; why: string }
}

export interface ReconcileCard {
  day: string // YYYY-MM-DD(本地)
  segments: ReconcileSegment[]
}

/** 某天还有多少没对上 —— 给横幅用,**不调模型**,便宜。 */
export interface ReconcilePending {
  day: string
  segments: number
  minutes: number
  /**
   * 其中**本地就判定建议丢掉**的那部分(休息时间里的离开 / 习惯性丢掉的来源)。提醒和琥珀点只按
   * 扣掉它之后的数说话 —— 夜里锁屏 8 小时不该让人觉得"还有 8 小时没记"。没有就不带。
   */
  suggestDrop?: { segments: number; minutes: number }
}

// ── 时间线查看(只读)──────────────────────────────────────────────────────────
// 给他核对采样器判得准不准:一天的分钟行折成连续的「一段一个状态」。和对账卡不同,这里**不去掉**
// 离开 / 已有钟 / 已丢弃的分钟 —— 要看的恰恰是它们。

export type TimelineKind = 'away' | 'phone' | 'selena' | 'browser' | 'im' | 'vc' | 'app' | 'clock' | 'unknown' | 'gap'

/** 连续同一个状态的若干分钟。`gap` = 文件里这几分钟根本没有行(采样器没在跑 / 机器睡着 / 漏采)。 */
export interface TimelineRun {
  start: string // ISO
  end: string // ISO(开区间)
  minutes: number
  kind: TimelineKind
  /** 给人认的那一句:项目名 / host / 应用名 / 待办标题 / 「离开」…… */
  label: string
  /** 浏览器标签页 / 应用窗口的标题(去重,最多 3 条)。 */
  titles: string[]
  /** 只有 clock:这个钟是谁开的。 */
  origin?: 'manual' | 'meeting' | 'inferred'
  /** 只有能对账的那几种(selena / browser / im / vc / app):按对账卡的口径,这一段去哪儿了。 */
  ledger?: TimelineLedger
}

/**
 * 时间线上一段在对账口径下的去向(口径见 main/activity-timeline.ts 的 `segmentDay`)。
 * 一段跨了几种时按 card > clocked > ignored > short 取第一个 —— 只要有一分钟还能对,就该让他去对。
 */
export type TimelineLedger =
  /** 有分钟落在对账卡的某一段里,等他对。 */
  | { k: 'card' }
  /** 被钟盖住了(人开的 / 会议 / 推断开的都算),已经算给这件。 */
  | { k: 'clocked'; task: string }
  /** 对账时点过「丢」。 */
  | { k: 'ignored' }
  /** 合并相邻段后仍不到 5 分钟、或前后都不挨着,平滑时丢掉了,不上卡。 */
  | { k: 'short' }

export interface ActivityTimelineView {
  day: string // YYYY-MM-DD(本地)
  runs: TimelineRun[]
  /** 各状态的总分钟数(只含有的)。 */
  totals: Partial<Record<TimelineKind, number>>
  /** 这一天对账卡上会有几段、共几分钟(和横幅的 `pending()` 同一口径)。算不出来时不带。 */
  pending?: { segments: number; minutes: number }
  /**
   * 卡上那几段本身(位置 + 上下文 + 标题),给待办页时间栏画「待对账」块、拖到待办上落账用。
   * 和 `pending` 同一口径、同样**不调模型** —— 要建议得另调 `reconcile(day)`。算不出来时不带。
   */
  slots?: ReconcileSlot[]
  /** 这一天点过「丢掉」的区间(时间栏「已丢掉」里列出来,可以找回)。算不出来时不带。 */
  ignored?: Array<{ start: string; end: string }>
}

/** 对账卡上一段去掉证据和建议之后的样子(见 `ActivityTimelineView.slots`)。 */
export type ReconcileSlot = Pick<ReconcileSegment, 'id' | 'start' | 'end' | 'minutes' | 'context' | 'titles' | 'drop'>

export type ReconcileDecision =
  /** 算给这件待办。`bind` = 顺手把这一段的 Selena 项目绑到这件待办上(只对 selena 段有意义)。 */
  | { segmentId: string; action: 'assign'; taskId: string; bind?: boolean }
  /** 新建一条待办再算给它。 */
  | { segmentId: string; action: 'new'; title: string }
  /** 不算(摸鱼 / 私事 / 采错了)—— 记下来,以后这段不再出现。 */
  | { segmentId: string; action: 'drop' }

export interface ReconcileApplyResult {
  applied: number
  failed: Array<{ segmentId: string; reason: string }>
  /** 落上的那几条怎么撤回(原样送给 `activity.undo`)。一条都没落上时不带。 */
  undo?: LedgerUndo
}

/**
 * 撤回一次落账 / 一次改钟要做的事(2026-11-18,用户:「分配一项后没有改的入口」)。
 * 每一项都是**具体的** id / 区间,主进程照单执行、逐项成败;不认识的忽略。
 */
export interface LedgerUndo {
  /** 删掉这几条已结束的钟(撤销「算给」)。 */
  removeClocks?: string[]
  /** 重新记上这几段(撤销「退回待对账」)。 */
  addClocks?: Array<{ taskId: string; start: string; end: string }>
  /** 从「丢掉」里拿回来(撤销「丢掉」)。 */
  unignore?: Array<{ day: string; start: string; end: string }>
  /** 这几条刚新建的待办挪进回收站(撤销「新建并记上」,先删钟再删它)。 */
  trashTasks?: string[]
  /** 钟挪回原来那件(撤销「改算给」)。 */
  reassign?: Array<{ clockId: string; taskId: string }>
}

export interface LedgerUndoResult {
  ok: boolean
  /** 没撤成的那几项,一句人话。 */
  failed: string[]
}

/** 时间栏上对一块已记的钟动手:改算给另一件 / 退回待对账(删掉这条钟)。 */
export type ClockEdit = { clockId: string; op: 'reassign'; taskId: string } | { clockId: string; op: 'unclock' }

export interface ClockEditResult {
  ok: boolean
  reason?: string
  undo?: LedgerUndo
  /**
   * 只有 unclock、而且**没能全部**回到待对账时带:回来了几分钟(其余采样器没记到,或者短到被平滑掉)。
   * 一分钟都回不来的,主进程直接拒绝(那是删除,不是退回)。
   */
  returned?: number
}
