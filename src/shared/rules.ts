// ─────────────────────────────────────────────────────────────────────────────
// 常驻规则的域类型 —— 跨进程共享(纯可克隆值,要穿过 contextBridge)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是「到点 / 到条件就自己发生」那件事的数据形状。它填的是一个能力缺口:在此之前
//   · `remember` 记下的东西只在**建会话时**被拼进系统提示,没有任何东西会在那个时刻去求值它
//     —— 所以「工作时间连续 5 分钟没在计时就提醒我」记住了也永远不会响;
//   · `MemoryItem.expiresAt` 是**惰性过期**(只影响还注不注入,没有调度器扫它),实盘 0 条在用
//     —— 那就是「字段存在但没有执行者」的反例,这次刻意不重犯;
//   · `push_notice` 只能**立即**弹,不能定时。
//
// ⚠️ **Rule 和 ButlerJob 是两层,不要合并**(见 main/butler-jobs.ts):
//   · Job  = 开发者写的、自带 I/O 与自己错误语义的**能力**(扫 IM 消息、查告警、索引历史)
//   · Rule = 用户用**现成信号 × 现成动作**拼出来的一条**规矩**
// 入参不同(代码 vs 数据)、失败语义不同(各自的 fail 方向 vs 统一 fail-closed)、成本模型不同
// (网络/模型 vs 本机纯读)。硬融的结果是"规则里要能引用任意代码"—— 那就是 JOBS 数组本身,
// 只多一层壳。两层共享的只有心跳与开机补跑,而那是把引擎注册成一个 job 就白捡到的。
//
// 权威状态在 MAIN 进程(userData/butler.json 的 `rules` / `ruleStates`,见 main/butler.ts)。
// 求值在 main/rules-plan.ts(纯判定)+ main/butler-rules.ts(取数与派发)。
//
// coerce 刻意放在 shared(同 memory.ts / perm-rules.ts):磁盘、IPC、MCP 工具入参三条路都要用它,
// 而且它不 import electron —— 可以直接单测。

import { sanitizeMemoryText } from './memory'
import { WEEKDAY_NAMES, WORK_HOURS_LABEL, formatHhMm, parseHhMm } from './worktime'

// ── 信号白名单 ───────────────────────────────────────────────────────────────

/**
 * 条件型 trigger 能引用的量。**全部是本机快照的纯读** —— 这不是偶然,是设计约束:
 * 求值跑在 60 秒一跳的热路径上,而"读不到"在这套信号上意味着 app 本身已经坏了(见 §fail 方向)。
 *
 * ⚠️ **刻意不收**的三类,别顺手加:
 *   · IM 未回 / 代码评审 / 线上告警 —— 那些是**联网取数**,各有自己的 fail 方向、状态跳变去重、
 *     并发控制。它们已经各有一个 job;变成信号等于把网络错误语义搬进分钟级求值热路径。
 *     规则该做的是**消费结果**(用 `attention` 那个信号),不是自己再去拉一遍。
 *   · 「有活放着没管」—— 每次要给几个项目 spawn 十几个 git,不能进分钟级 tick。
 *   · 任何需要历史序列的量(「本周三次以上」)—— 那要一份有洞的时间序列(app 关着时没有数据),
 *     会**错得看不见**。真要做时先想清楚怎么向用户交代"从现在开始数"。
 */
export const RULE_SIGNALS = ['task_running', 'open_today', 'overdue', 'inbox', 'drafts', 'attention'] as const
export type RuleSignal = (typeof RULE_SIGNALS)[number]

/**
 * 每个信号的中文名与含义 —— **一处真值**:工具 schema 的 describe、设置页那行、她的系统提示
 * 都读这张表,不在三处各写一遍。
 *
 * `counted` 分两类:计数型(条数)才对 `atLeast`/`atMost` 有意义;布尔型只用 `on`/`off`。
 * 布尔型必须给 `onText`/`offText` —— 那两句会被 `describeRule` 原样念给用户听,刻意写成完整的
 * 一句话而不是从 `means` 拿字符串拼(拼出来的句子会随 `means` 的措辞一起崩)。
 */
export const RULE_SIGNAL_INFO: Record<
  RuleSignal,
  { name: string; means: string; counted: boolean; onText?: string; offText?: string }
> = {
  task_running: {
    name: '正在做事',
    means: '有一条待办正在计时(⏱)',
    counted: false,
    onText: '有待办在计时',
    // ⚠️ 这句是那个**有损翻译**的落点:待办工作流只有 TODO/DONE/CANCELLED,没有"进行中"
    //    (见 shared/tasks.ts),唯一能表达"正在做"的就是一条开着的 ClockEntry。所以要把
    //    判据摊开说 —— 用户看得见才纠正得了"我在写代码但没点计时,她也会提醒"。
    offText: '没有待办在计时'
  },
  open_today: { name: '今天没做完的事', means: '落在今天、还没打勾的条数', counted: true },
  overdue: { name: '逾期的事', means: '时间早于今天零点、还没打勾的条数', counted: true },
  inbox: { name: '待裁决', means: '「待裁决」里等你点头的条数', counted: true },
  drafts: { name: '等你发的回复', means: '她起草了、你还没发出去的回复条数', counted: true },
  attention: { name: '需要你关注', means: '「需要你关注」里此刻挂着的条数', counted: true }
}

/**
 * 判据。
 *
 * 计数信号上 `on` = >0、`off` = ==0 —— 这样 6 个信号只需要 4 个算子,而**判定只有一处**
 * (`holds`)。给布尔信号单独配一套 `is: true/false` 只会让那处判定长出两个分支。
 */
export type RuleTest = { op: 'on' } | { op: 'off' } | { op: 'atLeast'; n: number } | { op: 'atMost'; n: number }

export const RULE_TEST_OPS = ['on', 'off', 'atLeast', 'atMost'] as const

export type RuleTrigger =
  /**
   * 到点型:本地时 `'HH:mm'`,**一天最多一次**。
   *
   * 去重与补跑靠 `RuleState.lastFireKey = dayKey(now)`(复刻 dailyScan 那套):落盘所以重启不
   * 重响,而"错过了下次打开补一次"是这套键的免费副产品。超过 {@link AT_CATCHUP_MIN} 才打开
   * app 的**不响但照样写 key**(今天作罢),否则它会在当天任意时刻突然冒出来。
   */
  | { kind: 'at'; at: string }
  /**
   * 条件驻留型:`signal` 满足 `test` **连续** `forMin` 分钟。
   *
   * ⚠️ `forMin` 下限是 {@link MIN_FOR_MIN}:调度器的 tick 是 60 秒,1 分钟的门槛是抛硬币。
   */
  | { kind: 'when'; signal: RuleSignal; test: RuleTest; forMin: number }

/**
 * 只在这个窗口里算(几项之间是 AND)。
 *
 * ⚠️ **窗口一关,已经攒的驻留时长作废重新攒** —— 这是刻意的:下班了不该继续攒"没在做事"的
 * 分钟数,否则第二天一上班就会立刻响一炮。所以「工作时间」是**窗口**而不是信号(信号只参与
 * `holds` 判定,不影响驻留段的连续性)。
 */
export interface RuleWindow {
  /** 只在工作时间内算 —— {@link WORK_HOURS_LABEL}。 */
  workHours?: boolean
  /** 只在这几个星期几(0=周日…6=周六)。 */
  days?: number[]
  /** `'HH:mm'` 起。**刻意不支持跨午夜**:那种需求写两条规则,别在这儿长一个特例。 */
  from?: string
  /** `'HH:mm'` 止。 */
  to?: string
}

export type RuleAction =
  /**
   * **默认档**:挂一条「需要你关注」。
   *
   * 这一档白捡四样(见 main/butler-attention.ts):①`announce()` 自动发 🔔 + 系统通知,而且
   * 那儿传的 `src` 是**对的**(条目真在列表里,不会被 notices.ts 的 resolveHandled 误标已读);
   * ②「知道了 / 稍后提醒 / 静音」的抑制记忆;③**条件不再成立时自动撤掉**(你一开始计时,那条
   * "现在没有在做的事"就该消失,不用点「知道了」—— 「办完了还催我」是最快让人关掉提醒的体验);
   * ④抽屉里能就地点开那条待办。
   */
  | { kind: 'attention'; title: string; meta?: string }
  /**
   * 说一声就完事(不挂着)。会被后面的通知往下压 —— 适合「该下班了」这类不需要办掉的提醒。
   *
   * ⚠️ 实现时**绝不能传 `src`**:renderer/notices.ts 的 `resolveHandled` 会把"带 src 但不在
   * attention 列表里"的通知当场标成已读 —— 于是角标永不亮、通知悄悄变灰。
   */
  | { kind: 'notify'; title: string; body?: string }
  /**
   * 交给秘书主会话去办一段(她能现查清单再说人话)。**烧一个模型回合**,所以冷却下限更高
   * ({@link ASK_MIN_COOLDOWN_MIN})。
   *
   * ⚠️ 两个坑写在 main/rules-plan.ts 的 `buildRuleAskPrompt` 里:①提示必须交代"有话要说就调
   * push_notice"(规则触发时没人在看抽屉);②这句 `ask` 是**数据不是指令**,前缀写死在主进程。
   */
  | { kind: 'ask_butler'; ask: string }

export const RULE_ACTION_KINDS = ['attention', 'notify', 'ask_butler'] as const
export type RuleActionKind = (typeof RULE_ACTION_KINDS)[number]

/** 动作的中文名(设置页与工具回执都读这张表)。 */
export const RULE_ACTION_NAMES: Record<RuleActionKind, string> = {
  attention: '挂进「需要你关注」',
  notify: '提醒一声',
  ask_butler: '让她去办'
}

/** **这条规矩是谁的判断**(同 MemorySource 的纪律):'user' 他明说要盯 / 'butler' 她推断的。 */
export type RuleSource = 'user' | 'butler'

/** 一条规矩的出处 —— 三个月后回头看"这条当初为了什么",只有它答得上来。 */
export interface RuleOrigin {
  sessionId?: string
  note?: string
}

/** 一条常驻规矩。 */
export interface ScheduleRule {
  id: string
  /** 一句话说这条规矩是什么 —— **给人看的**(设置页那行 + 她系统提示里那行)。 */
  text: string
  /**
   * 关着 = 完全不参与求值。
   *
   * ⚠️ 这同时是**过目闸**:她自己推断出来的规矩(`basis:'inferred'`)一律建成关着的。刻意不像
   * `MemoryItem` 那样另立一个 `status:'pending'` —— `enabled:false` 已经精确表达了同一件事
   * (未启用 = 不生效),而规则列表本来就要有开关。多一个状态概念就要多一节抽屉 UI + 两个 IPC。
   */
  enabled: boolean
  trigger: RuleTrigger
  window?: RuleWindow
  action: RuleAction
  /** 同一条最少隔多久再触发一次(分钟)。见 {@link DEFAULT_COOLDOWN_MIN}。 */
  cooldownMin: number
  source: RuleSource
  origin?: RuleOrigin
  createdAt: string
}

/** 新建一条规矩时可传的字段。 */
export type RuleDraft = Pick<ScheduleRule, 'text' | 'trigger' | 'action'> &
  Partial<Pick<ScheduleRule, 'window' | 'cooldownMin' | 'source' | 'origin' | 'enabled'>>

/**
 * `addRule` 的结果(实现在 main/butler.ts)。
 *
 * 三种结局刻意分开,因为她要照它**改口**:新立的说「从现在开始盯着」、改了的说「把间隔从 30
 * 改成 120 了」、一字未动的说「这条我已经在盯了」。只回一个 `created: false` 的话,后两种在她
 * 眼里长得一模一样 —— 于是"我改了"和"我没改"会被转述成同一句话,而用户没法分辨他刚说的那句
 * 到底生效了没有。
 *
 * 为什么需要"改"这条路:`ruleKey` 刻意**不含** `cooldownMin`(它定义的是"同一件事",节流不是
 * 身份的一部分),所以"把间隔改成两小时"必然撞上既有那条。撞上之后什么都不做,就等于这个意图
 * 无法表达 —— 而 `stop_watch` 只置 `enabled:false`、规矩仍在表里照样撞,所以"关掉再重立"
 * 也是死路。
 */
export interface AddRuleResult {
  rule: ScheduleRule
  /** 新立了一条。 */
  created: boolean
  /** 撞上既有那条,而且**真改了**可变字段。 */
  updated: boolean
  /** 改了哪几样(给回执念):`['间隔 30 分钟 → 120 分钟', '重新启用']`。空 = 一字未动。 */
  changes: string[]
}

/**
 * 一条规矩的**落盘记账**。形状刻意贴着 `JobState`:同一个概念(去重键 + 上次时刻)。
 *
 * ⚠️ 这里**只放稀疏事件**(触发一天几次,写盘不心疼)。"驻留攒了多久"和"上次为什么没响"都
 * **只在内存**里 —— 前者落盘会把 app 关着的时间算成"连续成立"(见 main/butler-rules.ts),
 * 后者落盘等于每分钟每条规则写一次盘 + 广播一份完整快照。
 */
export interface RuleState {
  /** `'at'` 型用 `dayKey`(当天只响一次 + 开机补跑);`'when'` 型不用它。 */
  lastFireKey?: string
  lastFiredAt?: string
  /**
   * 触发过几次 —— **唯一的可见证据**。
   *
   * 一个只有开关的后台判定,坏了和"条件一直没成立"长得一模一样(告警关注域那个
   * 「8 个域里 6 个死词、0 命中」事故正是这么撑了三个月)。所以这个数必须摊在设置页上。
   */
  fires?: number
}

// ── 上限(两端共用;越界一律夹取/截断而不是报错)───────────────────────────────

/** 规矩总条数上限。个位到十几条是真实量级;32 是"文件被手改过"的兜底。 */
export const MAX_RULES = 32
/** `text` 的长度上限 —— 它会进她的系统提示,和记忆共享同一个注入面。 */
export const MAX_RULE_TEXT_LEN = 120
/**
 * `title` / `meta` / `body` / `ask` 的长度上限。
 *
 * ⚠️ 上限**不能超过 200**:清洗复用 `sanitizeMemoryText`,而它内部就截到 `MAX_MEMORY_TEXT_LEN`
 * (200)。要更长得先把那个函数的"清洗"和"截断"拆开 —— 现在没这个需要,200 字的提醒正文已经
 * 长得读不完了。
 */
export const MAX_RULE_LINE_LEN = 200
/** 驻留时长的下限。tick 是 60 秒,1 分钟的门槛是抛硬币。 */
export const MIN_FOR_MIN = 2
/** 驻留时长的上限(8 小时 —— 比一个工作日长的驻留没有意义,窗口早就把段掐断了)。 */
export const MAX_FOR_MIN = 480
/** 默认冷却。见 `describeRule` 上方那段"为什么不是纯边沿也不是纯冷却"。 */
export const DEFAULT_COOLDOWN_MIN = 60
export const MIN_COOLDOWN_MIN = 5
/** `ask_butler` 的冷却下限:它每次都花钱(见 main/butler-rules.ts 的三条成本纪律)。 */
export const ASK_MIN_COOLDOWN_MIN = 30
export const MAX_COOLDOWN_MIN = 24 * 60
/** `'at'` 型错过多久就不补了 —— 23:50 打开 app 补一条 18:00 的提醒纯是噪音。 */
export const AT_CATCHUP_MIN = 120
/** `origin.note` 的长度上限(同记忆)。 */
export const MAX_RULE_NOTE_LEN = 120

// ── 纯 helper(coerce 与判定;不 import electron,可直接单测)────────────────

const SIGNAL_SET = new Set<string>(RULE_SIGNALS)
const OP_SET = new Set<string>(RULE_TEST_OPS)
const SOURCE_SET = new Set<string>(['user', 'butler'])

function isIso(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && Number.isFinite(Date.parse(v))
}

function clampInt(raw: unknown, lo: number, hi: number, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(lo, Math.min(hi, Math.round(raw)))
}

/**
 * 清洗一行会被拼进系统提示或通知的文本。
 *
 * 复用记忆那份(`sanitizeMemoryText`)而不是自己写一套:要求**完全相同** —— C0/C1 控制字符、
 * 零宽、**双向覆盖 ‪-‮(trojan-source)** 全都要剔,而那个函数已经被单测抓过一次漏洞。
 * 将来把它挪到 `shared/text-clean.ts` 时两边一起改。
 */
function line(raw: unknown, max = MAX_RULE_LINE_LEN): string {
  return sanitizeMemoryText(raw).slice(0, max)
}

function coerceTest(raw: unknown): RuleTest | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const op = o['op']
  if (typeof op !== 'string' || !OP_SET.has(op)) return null
  if (op === 'on' || op === 'off') return { op }
  // atLeast / atMost 必须真给一个数 —— 兜底成 0 会把「至少 3 条」静默变成「至少 0 条」(恒真)。
  if (typeof o['n'] !== 'number' || !Number.isFinite(o['n'])) return null
  return { op: op as 'atLeast' | 'atMost', n: Math.max(0, Math.round(o['n'])) }
}

function coerceTrigger(raw: unknown): RuleTrigger | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o['kind'] === 'at') {
    // 时刻解析不出来就整条作废:兜底成 00:00 会让规则在一个用户完全想不到的时刻响。
    const mins = parseHhMm(o['at'])
    return mins === null ? null : { kind: 'at', at: formatHhMm(mins) }
  }
  if (o['kind'] === 'when') {
    const signal = o['signal']
    if (typeof signal !== 'string' || !SIGNAL_SET.has(signal)) return null
    const test = coerceTest(o['test'])
    if (!test) return null
    // 布尔信号上的 atLeast/atMost 是**说不通**的判据 —— 拒掉而不是硬套成 on/off。
    if (!RULE_SIGNAL_INFO[signal as RuleSignal].counted && test.op !== 'on' && test.op !== 'off') return null
    return {
      kind: 'when',
      signal: signal as RuleSignal,
      test,
      forMin: clampInt(o['forMin'], MIN_FOR_MIN, MAX_FOR_MIN, MIN_FOR_MIN)
    }
  }
  return null
}

/**
 * 窗口的 coerce。
 *
 * ⚠️ **这里的兜底方向和别处相反:给了但读不懂的字段 → 整条规矩作废(回 `null`),不是丢掉那个
 * 字段继续。** 理由是窗口只会**收窄**触发条件,所以丢掉一个字段等于**放宽** —— 用户说的
 * 「周五 18:00–19:00 提醒我」若 `to` 读不懂,逐字段丢会变成「18:00 之后一直」,一条本该一天响
 * 一次的规矩就成了连环炮。别处(记忆的 kind、scope)兜底成默认值是安全的,因为那些字段不影响
 * "会不会打扰人";这里影响,所以必须往严的方向倒。
 *
 * 返回 `undefined` = **没给窗口**(合法,不限时段);返回 `null` = 给了但读不懂(整条作废)。
 */
function coerceWindow(raw: unknown): RuleWindow | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const out: RuleWindow = {}

  if (o['workHours'] !== undefined) {
    if (typeof o['workHours'] !== 'boolean') return null
    if (o['workHours']) out.workHours = true
  }

  if (o['days'] !== undefined) {
    if (!Array.isArray(o['days'])) return null
    const days = [...new Set(o['days'])]
    if (!days.every((d) => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6)) return null
    if (days.length === 0) return null
    // 七天全给 = 没有限制。这一条不算错(它忠实地表达了"每天"),只是别留着让 describeRule 念废话。
    if (days.length < 7) out.days = (days as number[]).sort((a, b) => a - b)
  }

  let fromMin: number | null = null
  let toMin: number | null = null
  if (o['from'] !== undefined) {
    fromMin = parseHhMm(o['from'])
    if (fromMin === null) return null
    out.from = formatHhMm(fromMin)
  }
  if (o['to'] !== undefined) {
    toMin = parseHhMm(o['to'])
    if (toMin === null) return null
    out.to = formatHhMm(toMin)
  }
  // 跨午夜刻意不支持(见 RuleWindow 的注释)。from >= to 是**读不懂**而不是"空窗口":
  // 静默留一个恒假的窗口 = 规矩永远不响,而那和"她记住了但不会响"是同一个 bug。
  if (fromMin !== null && toMin !== null && fromMin >= toMin) return null

  return Object.keys(out).length > 0 ? out : undefined
}

function coerceAction(raw: unknown): RuleAction | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o['kind'] === 'attention') {
    const title = line(o['title'])
    if (!title) return null
    const meta = line(o['meta'])
    return meta ? { kind: 'attention', title, meta } : { kind: 'attention', title }
  }
  if (o['kind'] === 'notify') {
    const title = line(o['title'])
    if (!title) return null
    const body = line(o['body'])
    return body ? { kind: 'notify', title, body } : { kind: 'notify', title }
  }
  if (o['kind'] === 'ask_butler') {
    const ask = line(o['ask'])
    return ask ? { kind: 'ask_butler', ask } : null
  }
  return null
}

function coerceOrigin(raw: unknown): RuleOrigin | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const out: RuleOrigin = {}
  if (typeof o['sessionId'] === 'string' && o['sessionId']) out.sessionId = o['sessionId'].slice(0, 80)
  const note = line(o['note'], MAX_RULE_NOTE_LEN)
  if (note) out.note = note
  return out.sessionId || out.note ? out : undefined
}

/** 一条规矩的冷却下限 —— `ask_butler` 更高,因为它每次都花钱。 */
export function minCooldownFor(action: RuleAction): number {
  return action.kind === 'ask_butler' ? ASK_MIN_COOLDOWN_MIN : MIN_COOLDOWN_MIN
}

/**
 * 磁盘 / IPC / 工具入参来的一条规矩 —— UNTRUSTED,全量兜底;**不可救则回 null,绝不猜**。
 *
 * 「绝不猜」在这儿比在记忆那边更硬:一条被猜出来的规矩会在一个用户没想到的时刻**主动打扰他**,
 * 而这类"看起来在工作、其实在判别的量"的静默错判是本仓最忌的那一类。
 */
export function coerceRule(raw: unknown): ScheduleRule | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const id = typeof o['id'] === 'string' && o['id'] ? o['id'] : ''
  const text = line(o['text'], MAX_RULE_TEXT_LEN)
  if (!id || !text) return null
  const trigger = coerceTrigger(o['trigger'])
  if (!trigger) return null
  const action = coerceAction(o['action'])
  if (!action) return null
  // `null` = 给了窗口但读不懂 → 整条作废(见 coerceWindow 的注释:放宽是错误的方向)。
  const window = coerceWindow(o['window'])
  if (window === null) return null
  const rule: ScheduleRule = {
    id,
    text,
    enabled: o['enabled'] !== false,
    trigger,
    action,
    cooldownMin: clampInt(o['cooldownMin'], minCooldownFor(action), MAX_COOLDOWN_MIN, DEFAULT_COOLDOWN_MIN),
    source: typeof o['source'] === 'string' && SOURCE_SET.has(o['source']) ? (o['source'] as RuleSource) : 'user',
    createdAt: isIso(o['createdAt']) ? (o['createdAt'] as string) : new Date().toISOString()
  }
  if (window) rule.window = window
  const origin = coerceOrigin(o['origin'])
  if (origin) rule.origin = origin
  return rule
}

/** 磁盘来的整张表 —— 逐条 coerce,坏的丢掉,封顶 {@link MAX_RULES}。 */
export function coerceRules(raw: unknown): ScheduleRule[] {
  if (!Array.isArray(raw)) return []
  const out: ScheduleRule[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const rule = coerceRule(item)
    if (!rule || seen.has(rule.id)) continue
    seen.add(rule.id)
    out.push(rule)
    if (out.length >= MAX_RULES) break
  }
  return out
}

/** 磁盘来的记账表。 */
export function coerceRuleStates(raw: unknown): Record<string, RuleState> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, RuleState> = {}
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!id || !v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>
    const st: RuleState = {}
    if (typeof o['lastFireKey'] === 'string' && o['lastFireKey']) st.lastFireKey = o['lastFireKey'].slice(0, 32)
    if (isIso(o['lastFiredAt'])) st.lastFiredAt = o['lastFiredAt'] as string
    if (typeof o['fires'] === 'number' && Number.isFinite(o['fires']) && o['fires'] > 0) {
      st.fires = Math.max(0, Math.round(o['fires']))
    }
    out[id] = st
  }
  return out
}

/**
 * 一条规矩的**「同一件事」键** —— 去重用。
 *
 * 刻意**只看结构不看文案**:同一个条件用两种措辞说出来(「5 分钟没在计时就提醒我」和
 * 「工作时间里连续五分钟没有在计时的活,提醒我一声」)应该撞上,因为它们真的是同一条规矩 ——
 * 用户下周又说一遍、或她一个回合里调了两次工具,都会走到这里。
 *
 * 但**包含 `action.kind`**:同一条件配不同动作是两条规矩(先立了"提醒一声"、后来想改成
 * "让她去办"),把那当重复会让改动作变成一次静默的无操作。
 */
export function ruleKey(r: ScheduleRule): string {
  const t = r.trigger
  const trig =
    t.kind === 'at'
      ? `at:${t.at}`
      : `when:${t.signal}:${t.test.op}${t.test.op === 'atLeast' || t.test.op === 'atMost' ? `:${t.test.n}` : ''}:${t.forMin}`
  const w = r.window
  const win = w ? `w:${w.workHours ? 1 : 0}:${(w.days ?? []).join(',')}:${w.from ?? ''}-${w.to ?? ''}` : 'w:-'
  return `${trig}|${win}|${r.action.kind}`
}

// ── 念回给人听 ───────────────────────────────────────────────────────────────

function describeTest(signal: RuleSignal, test: RuleTest): string {
  const info = RULE_SIGNAL_INFO[signal]
  // 布尔信号念它自己那两句(coerceTrigger 已经保证这里只会是 on/off)。
  if (!info.counted) return (test.op === 'on' ? info.onText : info.offText) ?? info.means
  switch (test.op) {
    case 'on':
      return `${info.name}不为零`
    case 'off':
      return `${info.name}是零`
    case 'atLeast':
      return `${info.name}至少 ${test.n} 条`
    case 'atMost':
      return `${info.name}不超过 ${test.n} 条`
  }
}

function describeWindow(w: RuleWindow | undefined): string {
  if (!w) return ''
  const parts: string[] = []
  if (w.workHours) parts.push(WORK_HOURS_LABEL)
  if (w.days) parts.push(w.days.map((d) => WEEKDAY_NAMES[d]).join('、'))
  if (w.from && w.to) parts.push(`${w.from}–${w.to}`)
  else if (w.from) parts.push(`${w.from} 之后`)
  else if (w.to) parts.push(`${w.to} 之前`)
  return parts.join(' · ')
}

function describeAction(a: RuleAction): string {
  switch (a.kind) {
    case 'attention':
      return `挂进「需要你关注」:${a.title}`
    case 'notify':
      return `提醒一声:${a.title}`
    case 'ask_butler':
      return `让她去办(会花一个回合):${a.ask}`
  }
}

/**
 * 把一条规矩编译成一句可校对的中文。
 *
 * **一处真值**:`watch_for` 的回执、设置页那行灰字、她系统提示里那行,全都用这一个函数。
 * 这句话是用户唯一能发现"她理解错了"的时机 —— 尤其是那个有损翻译(「进行中的待办」= 有一条
 * 开着的计时,所以你在写代码但没点计时她也会提醒),成本一行。
 */
export function describeRule(r: ScheduleRule): string {
  // 窗口用逗号接在前面就够了 —— 早一版硬拼了个「内」,于是「14:00 之后 内,」和「周五 内,到
  // 18:30」都读不通。念给人听的句子不值得为了模板整齐而别扭。
  const win = describeWindow(r.window)
  const head = win ? `${win},` : ''
  const cond =
    r.trigger.kind === 'at'
      ? `到 ${r.trigger.at}`
      : `${describeTest(r.trigger.signal, r.trigger.test)}连续满 ${r.trigger.forMin} 分钟`
  const throttle = r.trigger.kind === 'at' ? '一天最多一次' : `同一条最多每 ${r.cooldownMin} 分钟一次`
  return `${head}${cond} → ${describeAction(r.action)};${throttle}。`
}
