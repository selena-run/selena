// Task-manager domain types — shared across processes (plain, cloneable values only,
// since they cross the contextBridge). The org-mode → Selena GTD engine lives in the
// MAIN process (userData/tasks.json sidecar + recurrence/clock engines); the renderer
// only ever holds these shapes. Kept decoupled from the SDK, like the rest of shared/.
//
// Why a dedicated sidecar (not PersistedState): clock in/out, recurrence advancing, and
// external imports are MAIN-authoritative writes, and the renderer rewrites the whole
// selena-state.json blob on every change — so task state must live outside it to avoid
// being clobbered. See src/main/tasks.ts.

/** Bump when the sidecar shape changes incompatibly (coerce() migrates/defaults older).
 *  2 = 状态从 GTD 六档收成两档 + 「等别人」变成 `waiting` 旗标(见 DEFAULT_WORKFLOW 与
 *  main/tasks.ts 的 `migrateLegacyGtd`)。 */
export const TASKS_VERSION = 2

// ── recurrence (org repeater) ────────────────────────────────────────────────

export type RecurrenceUnit = 'day' | 'week' | 'month' | 'year'
export const RECURRENCE_UNITS = ['day', 'week', 'month', 'year'] as const

/**
 * A structured repeater ≈ org `+` / `.+` / `++`.
 *  - from:'scheduled'  → next cycle is measured from the current SCHEDULED stamp
 *                        (fixed cadence; preserves time-of-day). org `+`.
 *  - from:'completion' → measured from the moment it was actually completed. org `.+`.
 *  - catchUp (scheduled only): true ≈ org `++` — advance repeatedly until the next
 *    FUTURE occurrence, so a long-overdue task doesn't pile up. Default true.
 *  - weekdays (weekly only, optional): 0=Sun..6=Sat → "next listed weekday" instead of
 *    +7·every days (covers "every Mon/Wed/Fri"). Empty/absent → plain weekly.
 *  - anchorDay (month/year + from:'scheduled' only): see the field.
 */
export interface RecurrenceRule {
  every: number // ≥1
  unit: RecurrenceUnit
  from: 'scheduled' | 'completion'
  catchUp?: boolean
  weekdays?: number[]
  /**
   * 锚定日:这条按月 / 按年重复**原本**定在几号(1–31,本地日历)。短月钳到月末,长月回到这一天
   * (Outlook 的口径;RFC 5545 / Google 日历是**跳过**没有这一天的月份,不采用)。
   *
   * 为什么非得落盘(2026-11-07,B5/B12):1/31 推进一次之后 scheduled 就是 2/28,原始的「31」
   * 在待办上再也找不到了 —— 以前每一步都从上一步钳过的日子接着算,于是从此永远是 28 号;按年的
   * 2/29 滚成 3/1 后也再回不到 2 月。只改投影救不回来,这个数必须记在规则上。
   *
   * 由主进程维护,**谁都不用手填**:设重复 / 改计划时间 / 第一次推进时按当前 scheduled 写入
   * (见 shared/recurrence.ts 的 `pinAnchor`);旧数据没有它就从当前 scheduled 推。它解释不通
   * 当前 scheduled 时(人把日子挪到了别处)以 scheduled 为准。天 / 周、从完成日算的规则不带它。
   */
  anchorDay?: number
}

// ── provenance (pluggable importers) ─────────────────────────────────────────

/** Where a task came from. `kind` is an open string so future sources need no schema
 *  change; the dedupe key for imports is `${kind}:${externalId}`. */
export interface TaskSource {
  /** 核心自己的来源:'manual' | 'butler' | 'ai-daily';外部来源的 kind 由生产方自定(不透明)。 */
  kind: string
  externalId?: string
  /**
   * 外部来源的**自描述**(插件化 1b,方案 §2.5)。核心只登记自己的那几种 kind(shared/task-sources.ts
   * 的 `SOURCE_KINDS`),别的来源怎么叫、画哪枚图标、什么色档,由生产方在导入时盖在这里 ——
   * 核心不认识任何厂商的 kind。`glyph` / `tone` 只能取核心固定表里的名字(不认识的回落成 dot / muted),
   * 插件塞不进自己的图形。
   */
  label?: string
  glyph?: string
  tone?: string
}

/**
 * 「被外部镜像的待办」(插件化 1b 的 `task.mirror` 契约)。
 *
 * 有它 = 外部是真相源:`importTasks` 每次重跑覆写 `MIRRORED_FIELDS`(main/tasks.ts),本地改这些
 * 字段会被整条拒掉。锁哪些字段由**核心**定(就是 importTasks 覆写的那张表),不由生产方声明 ——
 * 让生产方自报"锁哪几个",闸就成了数据说了算。
 */
export interface TaskMirror {
  /** 镜像的是一场日程(有起止时刻):会前提醒、开会自动计时这类「按日程办」的功能都认它。 */
  event?: boolean
  /** 给人看的名词(「会议」);界面上「X 的时间改不了」的 X。缺省「同步来的待办」。 */
  noun?: string
  /** 改它得去哪儿(来源应用的名字)—— 「要改得去 X 改」的 X。缺省不说。 */
  ownerName?: string
}

// ── the task ─────────────────────────────────────────────────────────────────

/** AI 排期留下的一条理由 —— 见 `OrgTask.planNote`。 */
export interface TaskPlanNote {
  /** 模型给的那句话(validatePlan 已截到 80 字)。 */
  why: string
  /** 「应用排期」那一刻(ISO)。 */
  at: string
  /** AI 把它排在哪天(本地日期 YYYY-MM-DD)—— 和它现在的 scheduled 比,看后来有没有被挪。 */
  day: string
}

export interface OrgTask {
  id: string
  title: string
  /**
   * 备注 —— **只有人写**。任何自动路径都不许改它,更不许连它一起删掉(见 removeTask 的
   * `auto` 与 hasUserNotes)。同步来的说明走 `sourceInfo`,两个字段的归属不重叠。
   */
  notes?: string
  /**
   * 外部数据源带来的说明(会议的地点 / 会议链接 / 日程说明)——**只读的镜像**,每次同步覆写。
   *
   * 为什么不复用 `notes`:2026-07-31 之前会议的这段文字就是写在 `notes` 里的,于是同步每 30
   * 分钟把用户可能写下的会前笔记抹掉一次 —— 一个"人写的东西被机器悄悄覆盖"的洞。分成两个字段
   * 之后,归属是一句话能说清的:`sourceInfo` 源头说了算(界面只读),`notes` 只有人能写。
   */
  sourceInfo?: string
  /**
   * 会议室的**完整**名字(如 `3层-NO.307 青松厅(6) Acme-A座`)——只读的镜像,同 `sourceInfo`。
   *
   * 为什么单独一个字段、不并进 `sourceInfo`:后者是拼成一行的自由文本(地点 · 链接 · 说明),
   * 行内取不出"哪间房"这一项;而"是哪间会议室"恰恰是开会前最想一眼看见的。行内显示的短名由
   * `shortRoomName()` 现算(见 shared/meeting-room.ts)——**存完整名**,因为缩名的规则以后还会调,
   * 而落盘的东西不该跟着一条显示规则漂移。
   *
   * 没有这个字段 = 这场会没订会议室,**或者**参会人接口那一下读失败了(两种都不显示;同步日志
   * 与 `CalendarSyncResult.roomsFailed` 里能分开看)。
   */
  room?: string
  /** A workflow keyword (see TaskWorkflow). Active keywords are open; done keywords close. */
  state: string
  /**
   * 标签 —— **外部数据源那一份的镜像**(在 `MIRRORED_FIELDS` 名单里,`importTasks` 每次整片覆写)。
   *
   * ⚠️ 2026-09-18 起这个字段不再是"这条待办的全部标签":人自己加的在 `userTags`。
   * **读**一律走 `taskTags()`,别直接读这里 —— 直接读的话,92/93 条日历待办上用户自己打的
   * 标签会在筛选/facet/`perTag` 里全部消失。
   */
  tags: string[]
  /**
   * 人自己加的标签 —— **同步一个字都不碰**,和 `notes` 是同一个归属原则(`notes` vs `sourceInfo`)。
   *
   * 为什么非要单开一个字段,而不是往 `tags` 里加:`tags` 是镜像,写进去的东西
   * ① 被 `updateTask` 的 `MIRRORED_FIELDS` 闸整条拒掉(main/tasks.ts:537),
   * ② 就算绕过去也活不过下一跳 `importTasks` 的整片覆写(:829)。
   * 也就是说在这个字段出现之前,**给一场同步来的会打标签这件事根本做不到**,而界面上
   * 没有任何反馈 —— 输入框收下了,刷新一下就没了。
   *
   * 删除的不对称是刻意的:`userTags` 里的能删,`tags` 里的删不掉(删了下一跳同步又回来),
   * 所以界面上只给 `userTags` 那几枚 `×`。
   */
  userTags?: string[]
  /**
   * 秘书按语义猜的标签 —— **还没被人认领,所以不算标签**,单独渲染(虚线描边)。
   * 收下 = 搬进 `userTags` 并从这里删掉;否掉 = 进 `autoTagsRejected`。
   *
   * 见 设计文档。
   */
  autoTags?: string[]
  /** 被人否掉过的自动标签 —— 下一轮不再打(没有这个就记不住"人删过",分类器会一直贴回去)。 */
  autoTagsRejected?: string[]
  /** ISO — the planned / next-cycle time. Drives agenda grouping. */
  scheduled?: string
  /**
   * ISO — the END of a scheduled time RANGE (org `<... 10:00-11:00>`), when the task
   * occupies a block rather than a moment. Only calendar-synced meetings set it today.
   *
   * Deliberately NOT `deadline`: the reminder scheduler fires "截止时间到了" on deadline,
   * and a meeting's end time is not a deadline — it would ring a second bell at the exact
   * moment the meeting (and its auto-clock) ends. Nothing reminds on `scheduledEnd`; it is
   * read by the calendar auto-clock (see main/meeting-clock.ts) and shown as a range.
   */
  scheduledEnd?: string
  /** ISO — advances in lockstep with `scheduled` when a recurring task repeats. */
  deadline?: string
  /** null = one-time; otherwise the repeater. */
  recurrence: RecurrenceRule | null
  createdAt: string
  /** ISO — set for a one-time completion or any move to a done state; cleared on repeat. */
  closedAt?: string
  /** ISO stamps of each completion (a recurring task's occurrence count). */
  completions?: string[]
  source: TaskSource
  /** 被外部镜像的待办(见 {@link TaskMirror});只由 `importTasks` 按导入时带的 `mirror` 写。 */
  mirror?: TaskMirror
  projectId?: string
  /**
   * 「等别人」——**旗标,不是状态**(2026-08-03,原先是工作流里的 `WAITING` 关键词)。
   * 语义照 GTD 的 **Waiting For**:球在别人手上(已交办 / 等回话 / 等审批 / 等交付),你要做的只是跟进。
   *
   * 为什么搬出状态机:它和"做完了没有"是两个正交的轴。一件在等别人的事仍然是一条待办
   * (该出现在今天的清单里、该被提醒),只是卡住了;塞进同一列关键词就得二选一。
   * 真实数据也是这么说的 —— 54 条待办里 `WAITING` 用过 **0** 次,而"刚发完消息、顺手标一下"
   * 这个动作要点两下进下拉才办得到;做成行上一点即得的旗子,它才可能真被用起来。
   *
   * ⚠️ 刻意**不用标签**表达(`#等别人`):标签是用户自己的内容,而这是系统语义 —— 本仓已经
   * 因为往标签里塞系统词吃过一次亏(见 task-types.ts 的 `isProvenanceTag`:33 个标签里 31 个
   * 是来源词)。也刻意不进 `MIRRORED_FIELDS`:它是人标的,同步不该碰。
   *
   * 想记"在等谁"的话,以后加一个 `waitingOn?: string` 即可,这个布尔位不用动。
   */
  waiting?: boolean
  /**
   * 优先级 —— org 的那枚 cookie(`** TODO [#A] 交周报`)。`'A'` | `'B'` | `'C'`,**缺省 = 没标**。
   *
   * ⚠️ **存字母,不存数字**。两个理由,都不是风格问题:
   *  ① 落盘的东西该和人看见的一致 —— org 的 cookie 就是字母,以后要导入/导出 org 文本时
   *     这一列是直通的;存 0/1/2 的话两边各有一套映射,而映射是会漂的。
   *  ② `org-priority-lowest` 以后想放宽到 D/E(org 自己就是可配的)时不用迁移数据。
   *
   * ⚠️ 刻意**不在** `MIRRORED_FIELDS` 名单里:优先级是**人的判断**,外部日历那边压根没有这个
   *    概念,同步一个字都不该碰它 —— 同 `waiting` 那条,同一个归属原则。
   *
   * 排序/比较一律走 `priorityRank()`,别直接比字母:「没标」的语义不是"最低"(见那个函数)。
   */
  priority?: string
  /**
   * 估时(整数分钟)—— 排期板/容量条拿它算"这一天塞不塞得下"。缺省 = 没估。
   *
   * ⚠️ 叫 `effortMin` 而不叫 org 的 `Effort`/`effort`:remote-proto 里 `ChatSetOptionsArg.effort`
   *    已经是"推理档位"(low/high…)了,同一条线上两个 `effort` 一个是字符串一个是分钟数,
   *    iOS 生成代码里会撞成同名不同型。带单位的名字也省得每个读者去猜是分钟还是小时。
   * ⚠️ 不在 `MIRRORED_FIELDS` 里:估时是人的判断,同 `priority`。
   */
  effortMin?: number
  /**
   * 跨几个**工作日**(≥2 才落盘;1 = 不跨 = 缺省)。从 `scheduled` 那天起算,周末跳过。
   *
   * 刻意不复用 `scheduledEnd`:那个字段是会议的结束时刻,会议自动计时(main/meeting-clock.ts)按它
   * 收钟,还在 `MIRRORED_FIELDS` 里归日历管 —— 给待办写一个"三天后"的 scheduledEnd 等于让自动
   * 计时以为有场三天长的会。跨天只是"这件事的估时分摊到几天上",不是时间区间(见
   * shared/task-capacity.ts 的 allocate)。
   */
  spanDays?: number
  /**
   * 同一天内的先后(浮点,越小越前)。只在**同一天、都只有日期没有时刻**的待办之间比较 ——
   * 带时刻的(会议)照旧按时刻排,rank 碰不到它们。缺省 = 按原来的 优先级→创建时间 排在有
   * rank 的后面。
   *
   * 浮点 + 取中点插入:拖一条进两条之间只改被拖的那**一条**(三方合并是整条记录级的,改得
   * 越少越不容易撞),只有间隙 <1e-6 时才整天重排(`rankBetween` 回 `null` 的那一下)。
   */
  rank?: number
  /**
   * 钉住(只有 `true` 才落盘;缺省 = 未钉住)。设计稿 设计文档 §7。
   *
   * 钉住 = 它的日子 / 钟点**不由 AI 排期和「重排」自动挪**,到点提醒也只给钉住的。人手拖动照样能挪,
   * 拖完仍然钉住(钉不钉是事情本身的性质)。会议形状的(`isBlockTask`)恒视为钉住,不看这个字段。
   * ⚠️ 缺省是**未钉住**(用户 2026-11-11:现有带钟点的非会议待办一律算未钉住,不迁移)。
   * ⚠️ 不在 `MIRRORED_FIELDS` 里:钉不钉是人的判断。
   */
  pinned?: boolean
  /**
   * AI 排期留下的理由(用户 2026-11-09:「点『应用』之后,把 AI 理由存下来,我希望后续可以看到」)。
   * 只在「应用排期」那一下写;人后来再拖它**不清**—— 看板气泡按 `day` 和现在排的那天比,
   * 对不上就说「AI 当时排在 X,后来挪了」,理由本身仍然是那次排期的事实。
   *
   * ⚠️ 这是**模型输出**,和 notes / sourceInfo 一样不进下一次排期的请求(main/task-plan.ts 的
   *    字段白名单只挑标题/估时/项目那几样,这个字段不在里面 —— 也不该加:模型自己的旧理由回喂
   *    给它只会让它照抄)。
   * ⚠️ 不在 `MIRRORED_FIELDS` 里;会议是 📌 不挪的,应用排期本来也碰不到它们。
   */
  planNote?: TaskPlanNote
  /**
   * 软删除标记(ISO)——设了这个字段就是"在回收站里",清单/已完成段都要把它滤掉,只有
   * 回收站视图按它显示、排序。清掉这个字段 = 恢复。
   *
   * 手动删除(`removeTask` 不传 `auto`)只打这个标记,不碰数组——真正从数组里摘掉、连
   * clock 记录一起删的是回收站的"彻底删除"/"清空"(`removeTaskPermanently`/`emptyTrash`),
   * 那才是不可逆的一步。日历同步的自动清理(`auto:true`)不走这条,还是原来的硬删除。
   */
  deletedAt?: string
}

// ── 优先级(org priority)─────────────────────────────────────────────────────
//
// 照搬 org 的三个变量(`org-priority-highest` / `-lowest` / `-default`)。org 里它们可配,
// 这里先写死三档 —— 真实数据是 93 条待办,分到四档以上人自己就记不住哪档是哪档了。
// 要放宽的话只动这三个常量,下面的函数都是照它们算的。

/** 最高档。org `org-priority-highest`,默认 ?A。 */
export const PRIORITY_HIGHEST = 'A'
/** 最低档。org `org-priority-lowest`,默认 ?C。 */
export const PRIORITY_LOWEST = 'C'
/**
 * **默认档** —— org `org-priority-default`,默认 ?B。
 *
 * 这个常量的全部重量在 `priorityRank()` 那条注释里:它不是"新建时填什么",而是
 * **「没标」这件事在排序里等于哪一档**。
 */
export const PRIORITY_DEFAULT = 'B'
/** 从高到低。界面上那排按钮、`,` 弹层的顺序都取它,别各排各的。 */
export const PRIORITIES = ['A', 'B', 'C'] as const

/**
 * 筛选面板里「没标优先级」那一档(同 `WAITING_FACET` 的用法:它是个 facet 取值,不是优先级)。
 *
 * ⚠️ **筛选里它和 `[#B]` 是两档,尽管排序里两者等价**(见 `priorityRank` 那颗 ★)。
 *    合成一档的话会有两个说不通的后果:B 后面那个计数会突然变成"几乎全部"(93 条里带 cookie
 *    的只有个位数),而点下 B 筛出来的行上大多**看不见 `#B`** —— 用户是照着行上那枚 cookie
 *    点的筛选,筛出一堆没有 cookie 的东西读起来就是面板在撒谎。排序问的是"这条该排多前",
 *    筛选问的是"这条标没标",两个问题本来就不同。
 */
export const NO_PRIORITY_FACET = '没标'

/**
 * 这条待办排序时算第几档 —— 数字**越小越靠前**(A=0 < B=1 < C=2),同 org 的字符码序。
 *
 * ★ **没标优先级 ≡ 默认档(B),不是"最低"。** 这是 org 的 `org-get-priority`
 *   (「If the priority cookie is absent, return `org-priority-default`」),也是这一整套
 *   里最容易做错的一条 —— 直觉会把没标的排到最后,但那样的后果是:**你每标一条 A,
 *   就等于把其余没标的全部降了一级**。93 条待办里只会有个位数带 cookie,按直觉做的话
 *   一标 A 就把清单翻了个个儿,而那不是你按下那一下想要的。
 *   反过来说,标一个显式的 `[#B]` 在**排序上**和不标完全等价(只是行上多一枚 cookie)——
 *   org 就是这样,不是这儿偷懒。
 */
export function priorityRank(t: Pick<OrgTask, 'priority'>): number {
  const p = t.priority ?? PRIORITY_DEFAULT
  return p.charCodeAt(0) - PRIORITY_HIGHEST.charCodeAt(0)
}

/**
 * 归一化一个外来的优先级值 → 合法字母,或者 `undefined`(= 没标)。
 *
 * 大小写一并收(`'a'` → `'A'`):这个值会从她的工具、IPC 补丁那边进来,那些路径上手写
 * 小写字母是很自然的事,而"写进去了、界面上没有"是最难查的一种失败。
 */
export function coercePriority(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const p = raw.trim().toUpperCase()
  return (PRIORITIES as readonly string[]).includes(p) ? p : undefined
}

/** 估时上限:一条待办最多估 5 个工作日 × 8h。再大就该拆了,而且大概率是手滑(`~400h`)。 */
export const EFFORT_MAX_MIN = 5 * 8 * 60
/** 跨天上限 —— 排期板一屏最多两周(10 个工作日)。 */
export const SPAN_MAX_DAYS = 10

/** 外来估时 → 正整数分钟(钳到上限)或 `undefined`(= 没估 / 抹掉)。 */
export function coerceEffortMin(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  const m = Math.round(raw)
  if (m <= 0) return undefined
  return Math.min(m, EFFORT_MAX_MIN)
}

/** 外来跨天数 → 2..SPAN_MAX_DAYS 的整数,或 `undefined`(1 天 = 不跨 = 不落盘)。 */
export function coerceSpanDays(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  const d = Math.round(raw)
  if (d < 2) return undefined
  return Math.min(d, SPAN_MAX_DAYS)
}

/** 理由的长度上限 —— 模型那边 validatePlan 截 80 字;这里放宽一点只为不误伤,防的是脏盘撑爆。 */
export const PLAN_NOTE_MAX = 200

/** 外来 planNote → 合法的三件套,或 `undefined`(任一缺 / 形状不对 = 整条不要)。 */
export function coercePlanNote(raw: unknown): TaskPlanNote | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const why = typeof o['why'] === 'string' ? o['why'].trim().slice(0, PLAN_NOTE_MAX) : ''
  const at = typeof o['at'] === 'string' && !Number.isNaN(Date.parse(o['at'])) ? o['at'] : ''
  const day = typeof o['day'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o['day']) ? o['day'] : ''
  return why && at && day ? { why, at, day } : undefined
}

/** 外来 rank → 有限数,或 `undefined`。 */
export function coerceRank(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

/**
 * 升 / 降一档 —— org 的 `org-priority` 带 `'up` / `'down`(agenda 里的 `+` / `-`)。
 *
 * 照搬 org 的两条,两条都反直觉,所以都钉在测试里:
 *
 * ★ **环绕**。org 那段注释写得很直白:「normal cycling: `new' is beyond highest/lowest
 *   priority and is wrapped around」。所以 A 再按 `+` 回到 C,C 再按 `-` 回到 A。
 *   —— 这不是手滑,是"一个键循环一圈"的设计:三档的轮盘,单手一记键就能走遍。
 *
 * ★ **没标时的起手不是默认档**,是 `default ∓ 1`:`+` 直接给 A、`-` 直接给 C
 *   (org: `(1- org-priority-default)` / `(1+ org-priority-default)`)。理由同
 *   `priorityRank`:没标在排序上已经**就是** B 了,让 `+` 先给一个 B 等于按了一记没有
 *   任何效果的键。
 *
 * ⚠️ 这条路**回不到"没标"** —— org 也回不去,清除只能走 `,` 然后空格。这是刻意的:
 *    循环里塞一个"空档"的话,连按三下 `+` 会在某一下静静地把你刚标的 A 抹掉。
 */
export function cyclePriority(cur: string | undefined, dir: 'up' | 'down'): string {
  const hi = PRIORITY_HIGHEST.charCodeAt(0)
  const lo = PRIORITY_LOWEST.charCodeAt(0)
  const step = dir === 'up' ? -1 : 1
  const from = coercePriority(cur)
  const next = (from ? from.charCodeAt(0) : PRIORITY_DEFAULT.charCodeAt(0)) + step
  if (next < hi) return PRIORITY_LOWEST
  if (next > lo) return PRIORITY_HIGHEST
  return String.fromCharCode(next)
}

/**
 * 这条待办**显示 / 筛选 / 统计**意义上的全部标签 = 源头镜像的 ∪ 人自己加的。
 *
 * 口径只此一处。筛选一个标签时不该因为"那条是同步来的"或"那枚是人自己加的"而漏掉 ——
 * **会低报的计数比没有计数更坏**。`autoTags` 刻意**不**并进来:那些还没被人认领,
 * 并进来就等于机器替人做了决定。
 */
export function taskTags(task: Pick<OrgTask, 'tags' | 'userTags'>): string[] {
  if (!task.userTags?.length) return task.tags
  const out = [...task.tags]
  for (const t of task.userTags) if (!out.includes(t)) out.push(t)
  return out
}

/**
 * **搜索**用的标签口径 = `taskTags()` ∪ `autoTags`。
 *
 * 和 `taskTags()` 的差别只在 `autoTags`,而这个差别是**故意的**,两个口径各管一件事:
 *  * `taskTags()` —— "这条待办的标签是什么"。秘书还没被认领的猜测不算,所以筛选面板那排
 *    facet 和它后面的条数都不吃 `autoTags`(吃了的话,46 个还没人点过头的词会把那张表挤爆)。
 *  * `searchTags()` —— "屏幕上看得见的词"。2026-09-18 起自动标签**在清单行里就显示**
 *    (L1 档,用户挑的),那么"看见 `#网关` → 搜 `#网关` → 这条消失"就是个说不通的行为。
 *    搜索是"把刚才看见的那条再找出来",口径必须跟显示走。
 */
export function searchTags(task: Pick<OrgTask, 'tags' | 'userTags' | 'autoTags'>): string[] {
  if (!task.autoTags?.length) return taskTags(task)
  const out = taskTags(task).slice()
  for (const t of task.autoTags) if (!out.includes(t)) out.push(t)
  return out
}

/**
 * 「收下」一枚自动标签 —— 从 `autoTags` **搬进** `userTags`,一次原子搬运。
 *
 * 搬完就不再记"它当初是 AI 建议的"(方案稿 §5.3):用户按下那一下之后,它就是用户的内容了,
 * 再记一笔来源只会造出第二种二等标签。
 *
 * ⚠️ 返回的是**补丁**不是新 task:这三个字段都不在 `MIRRORED_FIELDS` 名单里,所以这个补丁
 * 对日历同步来的会议同样能落下去(整条链路的前提,见 main/tasks.ts 的 `updateTask`)。
 */
export function acceptAutoTag(
  task: Pick<OrgTask, 'tags' | 'userTags' | 'autoTags'>,
  tag: string
): Pick<OrgTask, 'userTags' | 'autoTags'> {
  const auto = (task.autoTags ?? []).filter((t) => t !== tag)
  const user = task.userTags ?? []
  // 已经在 `tags`(镜像)里的词不要再往 `userTags` 塞一份 —— `taskTags()` 会去重,
  // 但存两份之后"删掉人打的那枚"会变成删不干净。
  const dup = taskTags(task).includes(tag)
  return { autoTags: auto, userTags: dup ? user : [...user, tag] }
}

/**
 * 「否掉」一枚自动标签 —— 出 `autoTags`、进 `autoTagsRejected`。
 *
 * ⚠️ 进 `autoTagsRejected` 而不是直接丢掉:`pendingGroups`(main/task-autotag.ts)拿这个字段
 * 区分"人否掉了全部建议"和"从没判过" —— 直接丢掉的话这两者在数据上一模一样,下一趟又贴回来。
 */
export function rejectAutoTag(
  task: Pick<OrgTask, 'autoTags' | 'autoTagsRejected'>,
  tag: string
): Pick<OrgTask, 'autoTags' | 'autoTagsRejected'> {
  const rejected = task.autoTagsRejected ?? []
  return {
    autoTags: (task.autoTags ?? []).filter((t) => t !== tag),
    autoTagsRejected: rejected.includes(tag) ? rejected : [...rejected, tag]
  }
}

/**
 * 「否掉」的反悔 —— 出 `autoTagsRejected`、回 `autoTags`。
 *
 * ⚠️ 回的是 `autoTags` 而**不是** `userTags`:撤销要回到按下 `×` 之前那一刻,不是替他猜
 * "你其实是想收下吧"。收下多点一下就是了;猜错则是把一个没人点过头的词写进他自己的标签里。
 *
 * ⚠️ 这**不是**「让秘书重判一次」。两件事的区别在 `pendingGroups`(main/task-autotag.ts):
 * 它按"这一组有没有 autoTags / autoTagsRejected"判要不要再判,所以撤销之后这组照旧算判过 ——
 * 词回来了,但不会触发一次新的模型调用。想要重判是另一件事(方案稿 §7 的「手动重判」)。
 */
export function unrejectAutoTag(
  task: Pick<OrgTask, 'autoTags' | 'autoTagsRejected'>,
  tag: string
): Pick<OrgTask, 'autoTags' | 'autoTagsRejected'> {
  const auto = task.autoTags ?? []
  return {
    autoTags: auto.includes(tag) ? auto : [...auto, tag],
    autoTagsRejected: (task.autoTagsRejected ?? []).filter((t) => t !== tag)
  }
}

/**
 * 喂回 prompt 的「已有标签」最多几个。
 *
 * ⚠️ 这个数是**量出来的,不是猜的**:只喂 top-14 高频词时逐条重跑一致性卡在 64–65% 上不去,
 * 因为飘的是尾巴(`审计合规` ↔ `合规审计` 这种字序颠倒,而它俩谁都没进过 top-14,软复用
 * 够不着)——73% 的标签都是只出现 1 次的尾巴词。所以这里喂**全部**用过的词,只在真的太长时
 * 才按词频砍掉最冷的那些。待办正文本来就两三行,这点 prompt 长度换得起。
 */
export const SUGGEST_CAP = 80

/**
 * 「已有标签」清单 —— 这个人这套库里已经在用的词,按词频从高到低。
 *
 * 取 `userTags`(他收下的)**和** `autoTags`(上一轮猜的、还没裁的)两份:
 *  * 只取 `userTags` 的话冷启动永远是空的(93 条待办里手动建的只有 1 条,他不会去手敲词表),
 *    自养成闭环根本转不起来;
 *  * bench 里量出 65% 一致性的那几轮,喂回去的正是"上一轮自己的产出",口径得对上,
 *    否则这里的行为和那些数不是一回事。
 *
 * `tags` 刻意**不算**:那是源头镜像,里面 92/93 条都是 `#会议` —— 正要被 forbid 毙掉的词。
 *
 * ⚠️ 住在 shared 而不是 main/task-autotag.ts(2026-09-19 搬的):详情面板那排「+词」按钮
 * 要用的就是这张表。在那之前它喂的是**会话**的 `presetTags`,于是同一个面板上秘书猜的词
 * 和给你点的词来自两张互不相干的表 —— 点一个"建议"反而是在给词表添乱。
 */
export function suggestTags(tasks: readonly OrgTask[], cap = SUGGEST_CAP): string[] {
  const n = new Map<string, number>()
  for (const t of tasks) {
    for (const g of [...(t.userTags ?? []), ...(t.autoTags ?? [])]) n.set(g, (n.get(g) ?? 0) + 1)
  }
  return [...n.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, cap)
    .map(([g]) => g)
}

/** 这条待办是不是卡在等别人。判据只此一处(渲染层三处 + 主进程筛选共用)。 */
export function isWaitingTask(task: Pick<OrgTask, 'waiting'>): boolean {
  return task.waiting === true
}

/**
 * 这条待办是不是躺在回收站里(软删除,见 `OrgTask.deletedAt`)。判据只此一处。
 *
 * ⚠️ 2026-11-07 加的:`removeTask` 改成软删除之后,任务仍留在 `getSnapshot().tasks` 里、
 *    `state` 也还是 TODO —— 于是一切只看 `workflow.active.includes(state)` 的读者(到点提醒、
 *    秘书「今天」、简报计数、`list_tasks`、手机那一屏……)都把回收站里的当成活的。凡是
 *    "这件事还要不要人管"的判断,都要先过这一道;只有回收站页本身和"钟/记账"这类**已发生的事实**
 *    (计时在跑、报表里的时长)才该看见它们。
 */
export function isTrashedTask(task: Pick<OrgTask, 'deletedAt'>): boolean {
  return !!task.deletedAt
}

/**
 * 从会议信息里抓会议链接(日历同步把 `vchat.meeting_url` 拼进了 `sourceInfo`,居首)。
 *
 * 仍然回落到 `notes`:2026-07-31 之前那段文字是写在 `notes` 里的,而还没被重新同步过的旧待办
 * 就长那样 —— 少了这一句,升级后到下一次同步之前,「加入会议」按钮会凭空消失。
 *
 * ⚠️ 2026-10-09 从 `main/attention-plan.ts` 搬到共享层:手机那一屏原来另写了一份
 *    `/(https?:\/\/[^\s|]+)/.exec(t.sourceInfo ?? '')`,**少了 `notes` 那一路** —— 于是同一条
 *    老会议,电脑上有「加入」按钮、手机上没有,而两块屏都不会说任何话。参数写成 `Pick<…>`
 *    是为了手机端那份**全可选**的 `PhoneTask` 也喂得进来(见 task-sheet.ts 的头注)。
 */
export function meetingUrlOf(task: Pick<OrgTask, 'sourceInfo' | 'notes'>): string | undefined {
  const m = /https?:\/\/[^\s·]+/.exec(task.sourceInfo ?? task.notes ?? '')
  return m ? m[0] : undefined
}

/**
 * 「等别人」在筛选面板里占一档,和状态并排显示 —— 但它不是 workflow 里的关键词。
 *
 * ⚠️ 用词是「等别人」而不是「等回复」:这个旗标承载的是 GTD 整个 **Waiting For** ——
 * 委派出去的活、等审批、等对方交付都算(迁移也是把**任何** `WAITING` 映射过来的),
 * 「等回复」只说得上其中一种。而且「等别人」把方向说明白了 —— GTD 的 WAITING 是「你在等
 * 别人」,不是「别人在等你」(后者在 GTD 里压根不是一档:那就是你自己欠的一件事,
 * 本来就该在你的下一步行动清单上)。
 */
export const WAITING_FACET = '等别人'

/** One clock interval (org CLOCK line). `end===null` ⇒ currently running. */
export interface ClockEntry {
  id: string
  taskId: string
  start: string // ISO
  end: string | null // ISO or null (open)
  /**
   * 这段钟是谁开的。**缺省(含全部老数据)= `'manual'`**,而且 manual 刻意不落字段 —— 老数据
   * 一个字都不用迁,形状也和以前一样。
   *  - `'manual'`:他自己开的(待办面板、手机、小组件),或秘书按他的话开的;
   *  - `'meeting'`:会议自动开的(meeting-clock 的 `tickMeetingClock`);
   *  - `'inferred'`:活动采样器根据他在干什么推断着开的。
   * 用途是 D6(设计文档 §3.0):钟在走时采样器要不要做外部探测
   * (读浏览器标题、调 IM)。人开的/会议开的,"这段算谁的"答案已经有了,探测换回来的信息用不上,
   * 只白花权限和隐私 ⇒ 不探;只有 inferred 是靠探测决定要不要切钟的,才继续。
   * 读的时候一律过 {@link clockOrigin},别直接拿这个字段比。
   */
  origin?: 'manual' | 'meeting' | 'inferred'
}

export type ClockOrigin = NonNullable<ClockEntry['origin']>

/** `origin` 归一化:缺省、老数据、手改坏的值一律当 `'manual'` —— 判不清时宁可不探测。 */
export function clockOrigin(c: Pick<ClockEntry, 'origin'>): ClockOrigin {
  const o = (c as { origin?: unknown }).origin
  return o === 'meeting' || o === 'inferred' ? o : 'manual'
}

// ── configurable status workflow (org TODO keyword sequence) ──────────────────

/** The keyword sequence, split at org's `|` bar. `active` = open states, `done` =
 *  terminal states. Completing (the ✓ action) moves to done[0] and, if recurring,
 *  reopens to active[0]. Moving directly to a done state via setState just closes. */
export interface TaskWorkflow {
  active: string[]
  done: string[]
}

/**
 * 默认工作流 —— **两态**(仍可在设置里自定义)。
 *
 * 2026-08-03 从 GTD 六档(`TODO/NEXT/WAITING/SOMEDAY | DONE/CANCELLED`)收到这里,依据是真实
 * 数据:54 条待办里 `WAITING`/`SOMEDAY`/`CANCELLED` 各用过 **0** 次、`NEXT` 1 次。而其中两档
 * 本来就是**别的字段在说的话** —— `SOMEDAY` = 没填 `scheduled`(清单已经把它们归进「随时」),
 * `NEXT` = 排在最近(日期已经排好了)。同一个事实由两处表达,就是本仓在「来源」上刚收掉的那件事
 * (色条 + emoji + 标签说三遍 → 一枚图标)。`WAITING` 是唯一真有内容的一档,它改成了
 * `OrgTask.waiting` 旗标(理由见那儿)。
 *
 * ⚠️ `CANCELLED` **必须留着**,即使用户一次没点过:它有个系统用户 —— 日历那边被删掉的会议若已经
 * 有备注/工时,同步会把它标成"已取消"而不是删掉(见 main/task-mirror.ts 的 `cancelledState`)。
 * 那儿标成「已完成」是撒谎。删掉这一档,`cancelledState` 会回落到 `done[0]` = DONE。
 */
export const DEFAULT_WORKFLOW: TaskWorkflow = {
  active: ['TODO'],
  done: ['DONE', 'CANCELLED']
}

/** 升级前的默认工作流。`migrateLegacyGtd` 只在存盘的工作流**逐字等于**它时才改写 ——
 *  自己配过状态的人不该被一次升级抹掉(见 main/tasks.ts)。 */
export const LEGACY_GTD_WORKFLOW: TaskWorkflow = {
  active: ['TODO', 'NEXT', 'WAITING', 'SOMEDAY'],
  done: ['DONE', 'CANCELLED']
}

/** Guard rails for a user-edited workflow. */
export const MAX_WORKFLOW_STATES = 12
export const MAX_STATE_LEN = 16

// ── the whole sidecar snapshot (what tasks.list() returns) ────────────────────

export interface TasksSnapshot {
  version: number
  tasks: OrgTask[]
  clocks: ClockEntry[]
  workflow: TaskWorkflow
  /** ISO of the last time the app was demonstrably alive while a clock ran — used to cap
   *  a dangling clock on restart so app-closed time isn't counted. */
  heartbeatAt?: string
}

// ── import hook (pluggable data sources; Phase 2+) ────────────────────────────

/** One imported item. The engine upserts by `${source.kind}:${source.externalId}` and
 *  materializes `clockIntervals` into ClockEntry rows, so re-import is idempotent. */
export interface TaskImport {
  source: TaskSource // kind + externalId REQUIRED for dedupe
  /** 带上 = 这批是外部镜像(每次重跑覆写);不带 = 一次性导入,之后归人管(秘书接受候选就是这种)。 */
  mirror?: TaskMirror
  title: string
  tags?: string[]
  scheduled?: string
  /** End of the scheduled range (see OrgTask.scheduledEnd) — meetings sync it. */
  scheduledEnd?: string
  deadline?: string
  /**
   * **只在创建那一次**落到任务的 `notes` 上(之后再也不覆写)——importTasks 是可重跑的,而
   * `notes` 是人的地盘。想让每次同步都更新的说明请用 `sourceInfo`。
   */
  notes?: string
  /** 源头带来的只读说明(会议的地点/链接/说明),每次重跑覆写。见 OrgTask.sourceInfo。 */
  sourceInfo?: string
  /** 会议室完整名,每次重跑覆写(空 = 没订房 / 读不到)。见 OrgTask.room。 */
  room?: string
  state?: string
  clockIntervals?: { start: string; end: string }[]
}

/**
 * 这条待办有没有**人写的**备注。删除的判据只此一处 —— 渲染层拿它决定确认文案要不要提"连备注
 * 一起删",主进程拿它挡住自动删除。空白字符串不算(编辑器留下的空行不是内容)。
 */
export function hasUserNotes(task: Pick<OrgTask, 'notes'>): boolean {
  return typeof task.notes === 'string' && task.notes.trim().length > 0
}

// ── events pushed FROM main (channel 'tasks:event') ───────────────────────────

/**
 * `'change'` 是全量:调用点自己也不知道改了哪条(`reloadFromDisk` 读盘回来的是全新对象,
 * `importTasks` 一次能批量增删改、逐条上报的价值配不上复杂度)时的兜底。其余几种都是
 * 调用点手里现成就有的那份增量——`addTask`/`updateTask`/`completeTask` 等本来就返回被改的
 * 那一条 `OrgTask`,`clockIn`/`clockOut` 本来就返回被动的那条 `ClockEntry`,原样带出来广播
 * 就行,不需要额外的 diff 引擎(2026-09-05,性能分析报告 #8:`markJobRan` 那类高频调用点
 * 每次都广播几百~几千条待办的整份快照，纯属白噪音)。
 */
export type TaskEvent =
  | { kind: 'change'; snapshot: TasksSnapshot } // any mutation (user / scheduler / import) — 全量兜底
  | { kind: 'dangling-clock'; entry: ClockEntry } // an open clock was recovered on restart
  | { kind: 'due'; taskId: string; which: 'scheduled' | 'deadline' } // scheduler reminder
  | { kind: 'task-changed'; task: OrgTask } // upsert：add/update/complete/setState 等改了一条
  // removeTask 连它的 clock 行一起删——removedClockIds 让渲染层的 clocks 缓存跟着摘掉，
  // 不然被删任务如果正开着钟，「计时中」药丸会一直指着一条不存在的任务。
  | { kind: 'task-removed'; taskId: string; removedClockIds?: string[] }
  // clockIn 切换任务时可能同时"关掉上一条、开一条新的"，甚至把零时长的上一条整条删掉——
  // 一次广播要能表达这三种，所以是"要更新哪些 + 可选的要删哪些"，不是单条。
  | { kind: 'clocks-changed'; upserts: ClockEntry[]; removed?: string[] }
  | { kind: 'workflow-changed'; workflow: TaskWorkflow } // setWorkflow

/** 穷尽性由 tsc 双向卡死(漏一个报 missing、多一个报 unknown property)—— 同
 *  `AGENT_EVENT_KIND_TABLE`,理由全文见 shared/agent-events.ts。 */
const TASK_EVENT_KIND_TABLE: Record<TaskEvent['kind'], true> = {
  change: true,
  'dangling-clock': true,
  due: true,
  'task-changed': true,
  'task-removed': true,
  'clocks-changed': true,
  'workflow-changed': true
}

/** The `kind`s of TaskEvent — the preload guard builds its Set from this. */
export const TASK_EVENT_KINDS = Object.keys(TASK_EVENT_KIND_TABLE) as readonly TaskEvent['kind'][]

function upsertById(tasks: OrgTask[], task: OrgTask): OrgTask[] {
  const i = tasks.findIndex((t) => t.id === task.id)
  if (i < 0) return [...tasks, task]
  const next = tasks.slice()
  next[i] = task
  return next
}

function upsertClock(clocks: ClockEntry[], entry: ClockEntry): ClockEntry[] {
  const i = clocks.findIndex((c) => c.id === entry.id)
  if (i < 0) return [...clocks, entry]
  const next = clocks.slice()
  next[i] = entry
  return next
}

/** `clocks-changed` 先按 id upsert,再摘掉 `removed` 里那几条——顺序不能反,不然一条
 *  「关掉又立刻被摘」的 clock(clockIn 切任务时零时长那种)会先摘完又被 upsert 加回来。 */
function mergeClocks(clocks: ClockEntry[], upserts: ClockEntry[], removed?: string[]): ClockEntry[] {
  let next = clocks
  for (const entry of upserts) next = upsertClock(next, entry)
  if (removed && removed.length > 0) next = next.filter((c) => !removed.includes(c.id))
  return next
}

/**
 * 把一个 `TaskEvent` 折进已有的 snapshot——**渲染层每一处订阅 `tasks:event` 的地方都该走
 * 这一个函数**,而不是各自照着 `TaskEvent` 的形状再写一遍合并逻辑:两份手写的合并迟早会在
 * 某个字段上悄悄漂开(这正是这份协议从"全量"改成"增量"要新引入的风险,单独抽出来钉死)。
 *
 * `dangling-clock`/`due` 是纯信号,不带 snapshot 差量——原样把 `s` 传回去(引用不变,调用方
 * 用 `setState` 接的话不会白触发一次重渲染),它们该怎么处理(比如弹一条通知)是调用方自己的
 * `onSignal` 回调的事,不在这个函数的职责里。
 */
export function applyTaskEvent(s: TasksSnapshot, e: TaskEvent): TasksSnapshot {
  switch (e.kind) {
    case 'change':
      return e.snapshot
    case 'task-changed':
      return { ...s, tasks: upsertById(s.tasks, e.task) }
    case 'task-removed': {
      const removedClockIds = e.removedClockIds
      return {
        ...s,
        tasks: s.tasks.filter((t) => t.id !== e.taskId),
        clocks: removedClockIds ? s.clocks.filter((c) => !removedClockIds.includes(c.id)) : s.clocks
      }
    }
    case 'clocks-changed':
      return { ...s, clocks: mergeClocks(s.clocks, e.upserts, e.removed) }
    case 'workflow-changed':
      return { ...s, workflow: e.workflow }
    case 'dangling-clock':
    case 'due':
      return s
  }
}

// ── clocktable report (computed in the renderer from a snapshot) ──────────────

export interface ClockReport {
  from: string
  to: string
  /** Honest total (each interval counted once). */
  grandTotalMs: number
  perTask: { taskId: string; title: string; ms: number }[]
  /** A task's time counts into EACH of its tags (org clocktable-by-tag), so
   *  Σ perTag ≥ grandTotalMs when tasks are multi-tagged. */
  perTag: { tag: string; ms: number }[]
  running: { taskId: string; sinceMs: number } | null
}
