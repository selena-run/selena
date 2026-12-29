// 待办排期的确定性算术 —— 容量、跨天分摊、同日先后(rank)、估时的读写格式。
//
// 设计稿:设计文档 §1.2 / §1.4 / §1.5;比稿页
// 比稿页的 `allocate()` / `dayOrder()` 是这里的参考实现,
// 比稿自检里那六步拖动的期望值照搬进了 task-capacity.test.ts。
//
// ⚠️ 全部是**纯函数**、只吃本地时区的日历日:主进程(AI 排期组装输入 / 校验草案)和渲染层
//    (清单容量条 / 排期看板)用的是**同一份**算法 —— 两边各写一份的话,"看板上说放得下、
//    模型拿到的可排时长却是另一个数"这种错没有任何报错。
// ⚠️ 这里刻意**不**认识"会议"这个来源概念:判据就是形状 —— 有 `scheduled` 带钟点、且有
//    `scheduledEnd` 的条目就是占用时段的(外部日历同步来的全是这个形状;人手建的待办没有
//    `scheduledEnd`)。按来源判的话,以后接第二个日历源就得回来改这里。

import type { OrgTask } from './tasks'
import { priorityRank } from './tasks'
import { isWorkday } from './workcal'

export const DAY_MS = 86_400_000

// ── 工作时间段(§7:容量由它算,取代原来的「每天容量」) ─────────────────────────

/** 一段工作时间:当天 0 点起的分钟数,`[start, end)`。 */
export interface WorkSpan {
  start: number
  end: number
}

/** 默认两段:10:00–12:30、14:00–19:00(用户 2026-11-11 定)。 */
export const DEFAULT_WORK_SPANS: readonly WorkSpan[] = [
  { start: 600, end: 750 },
  { start: 840, end: 1140 }
]

/** 最多几段(设置页的上限;再多也排不出什么区别)。 */
export const MAX_WORK_SPANS = 8

/**
 * 任意输入 → 规整的时间段:丢掉读不懂 / 空的、钳到 [0, 1440]、取整、按开始排序、**重叠或相接的合并**。
 * 一段都不剩时回默认值 —— 「没有工作时间」会让每天容量都是 0,整张看板全红,不是一个有意义的设置。
 */
export function normalizeSpans(raw: unknown): WorkSpan[] {
  const out: WorkSpan[] = []
  if (Array.isArray(raw)) {
    for (const s of raw) {
      if (!s || typeof s !== 'object') continue
      const a = Number((s as Record<string, unknown>)['start'])
      const b = Number((s as Record<string, unknown>)['end'])
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue
      const start = Math.max(0, Math.min(1440, Math.round(a)))
      const end = Math.max(0, Math.min(1440, Math.round(b)))
      if (end > start) out.push({ start, end })
    }
  }
  out.sort((x, y) => x.start - y.start)
  const merged: WorkSpan[] = []
  for (const s of out) {
    const last = merged.at(-1)
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end)
    else merged.push({ ...s })
  }
  return merged.length ? merged.slice(0, MAX_WORK_SPANS) : DEFAULT_WORK_SPANS.map((s) => ({ ...s }))
}

/** 分钟数 → `HH:MM`。 */
export function fmtClockMin(min: number): string {
  const m = Math.max(0, Math.round(min))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** `HH:MM` / `H:MM` / `HHMM` → 分钟数(允许 24:00);读不懂 null。 */
export function parseClockMin(raw: string): number | null {
  const m = /^\s*(\d{1,2})[:：]?(\d{2})\s*$/.exec(raw)
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (mi > 59 || h > 24 || (h === 24 && mi > 0)) return null
  return h * 60 + mi
}

/** 时间段总长(分钟)。 */
export function spansTotal(spans: readonly WorkSpan[]): number {
  return spans.reduce((a, s) => a + (s.end - s.start), 0)
}

// ── 时间区间(ms) ──────────────────────────────────────────────────────────

/** 一段时间 `[a, b)`,ms。 */
export type Iv = [number, number]

/** 「今天从此刻往后」的起点向上取整到几分钟(§7.4-5:10:03 → 10:05)。 */
export const SLOT_ROUND_MIN = 5

/** `day` 那天的第 `min` 分钟(按本地钟面算,不是 +min×60000 —— 夏令时那天不是 24 小时)。 */
export function atMin(day: number, min: number): number {
  const d = new Date(dayStart(day))
  d.setHours(0, min, 0, 0)
  return d.getTime()
}

/** 此刻向上取整到 SLOT_ROUND_MIN 分钟。 */
export function roundUpNow(nowMs: number): number {
  const step = SLOT_ROUND_MIN * 60_000
  return Math.ceil(nowMs / step) * step
}

/** 合并重叠 / 相接的区间(结果按开始排序)。 */
export function mergeIvs(ivs: readonly Iv[]): Iv[] {
  const s = ivs.filter(([a, b]) => b > a).map(([a, b]): Iv => [a, b]).sort((x, y) => x[0] - y[0])
  const out: Iv[] = []
  for (const iv of s) {
    const last = out.at(-1)
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1])
    else out.push(iv)
  }
  return out
}

/** `base` 减掉 `cut`(两边都可以无序 / 重叠)。 */
export function subtractIvs(base: readonly Iv[], cut: readonly Iv[]): Iv[] {
  const c = mergeIvs(cut)
  const out: Iv[] = []
  for (const [a0, b] of mergeIvs(base)) {
    let a = a0
    for (const [ca, cb] of c) {
      if (cb <= a || ca >= b) continue
      if (ca > a) out.push([a, ca])
      a = Math.max(a, cb)
      if (a >= b) break
    }
    if (a < b) out.push([a, b])
  }
  return out
}

/** 两组区间的交。 */
export function intersectIvs(x: readonly Iv[], y: readonly Iv[]): Iv[] {
  const out: Iv[] = []
  for (const [a, b] of mergeIvs(x)) {
    for (const [c, d] of mergeIvs(y)) {
      const lo = Math.max(a, c)
      const hi = Math.min(b, d)
      if (hi > lo) out.push([lo, hi])
    }
  }
  return mergeIvs(out)
}

/** 区间总长(分钟,四舍五入)。 */
export function ivMinutes(ivs: readonly Iv[]): number {
  return Math.round(mergeIvs(ivs).reduce((a, [x, y]) => a + (y - x), 0) / 60_000)
}

/**
 * `day` 那天的工作时间(ms 区间)。**今天**(`nowMs` 落在这天)砍掉此刻(取整后)之前的部分 ——
 * §7.1-10「今天从此刻往后排」;容量账也用同一份,所以「剩」说的是今天**还**能排多少。
 * 过去的日子不砍(看板上那几列照旧显示当天的账,只是标「已过」)。
 */
export function workIntervals(day: number, spans: readonly WorkSpan[], nowMs?: number): Iv[] {
  const ivs = spans.map((s): Iv => [atMin(day, s.start), atMin(day, s.end)])
  if (nowMs === undefined || dayStart(nowMs) !== dayStart(day)) return ivs
  const from = roundUpNow(nowMs)
  return ivs.map(([a, b]): Iv => [Math.max(a, from), b]).filter(([a, b]) => b > a)
}

/** 当天被会议形状的条目占掉的区间(合并过)。`include` 同 blockedMinutes。 */
export function blockIvsOn(tasks: readonly OrgTask[], day: number, include: (t: OrgTask) => boolean = () => true): Iv[] {
  const lo = dayStart(day)
  const hi = addDays(lo, 1)
  const iv: Iv[] = []
  for (const t of tasks) {
    if (!isBlockTask(t) || !include(t)) continue
    const a = Math.max(lo, Date.parse(t.scheduled as string))
    const b = Math.min(hi, Date.parse(t.scheduledEnd as string))
    if (b > a) iv.push([a, b])
  }
  return mergeIvs(iv)
}

// ── 日期 ────────────────────────────────────────────────────────────────────

/** 本地日历日的 0 点(ms)。 */
export function dayStart(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 加 n 个日历日(按本地日期加,不是 +n×86400000 —— 夏令时那天不是 24 小时)。 */
export function addDays(ms: number, n: number): number {
  const d = new Date(dayStart(ms))
  d.setDate(d.getDate() + n)
  return d.getTime()
}

/**
 * **日历上的**周六 / 周日 —— 只管版面(看板的周末列放在哪儿)。「这天上不上班」一律问 `isWorkday`
 * (法定节假日 + 调休,shared/workcal.ts)。
 */
export function isWeekend(ms: number): boolean {
  const w = new Date(ms).getDay()
  return w === 0 || w === 6
}

export { isWorkday }

/** 一年多一点:防人手覆盖把往后所有日子都标成休息时死循环。 */
const WORKDAY_SCAN_MAX = 400

/**
 * 从 `fromMs` 那天起(含)往后数 `n` 个工作日(按 workcal:放假的跳过、调休补班的周末算),返回每天的 0 点。
 * 起点不上班就从下一个上班日开始数 —— 「未来两周」= 从今天起 10 个工作日(§0 第 6 条)。
 */
export function workdaysFrom(fromMs: number, n: number): number[] {
  const out: number[] = []
  let d = dayStart(fromMs)
  for (let i = 0; out.length < n && i < WORKDAY_SCAN_MAX; i++) {
    if (isWorkday(d)) out.push(d)
    d = addDays(d, 1)
  }
  return out
}

/** `ms` 所在那一周的周一 0 点。 */
export function mondayOf(ms: number): number {
  const t = dayStart(ms)
  return addDays(t, -((new Date(t).getDay() + 6) % 7))
}

/** `[from, to]`(都含)里上班的日子。 */
export function workdaysBetween(fromMs: number, toMs: number): number[] {
  const out: number[] = []
  for (let d = dayStart(fromMs), i = 0; d <= toMs && i < WORKDAY_SCAN_MAX; d = addDays(d, 1), i++) if (isWorkday(d)) out.push(d)
  return out
}

/**
 * `fromMs` 所在那一周(周一起、到周日)从今天起还上班的日子 —— 「本周」。一天都不剩(周末 / 剩下的全放假)
 * 就给下一周的;下一周也整周放假(春节那种)就从下周一起数 5 个工作日。`next` 说的是给的是不是下一周。
 */
export function restOfWeekInfo(fromMs: number): { days: number[]; next: boolean } {
  const start = dayStart(fromMs)
  const mon = mondayOf(start)
  const rest = workdaysBetween(start, addDays(mon, 6))
  if (rest.length) return { days: rest, next: false }
  const nextMon = addDays(mon, 7)
  const nextWeek = workdaysBetween(nextMon, addDays(nextMon, 6))
  return { days: nextWeek.length ? nextWeek : workdaysFrom(nextMon, 5), next: true }
}

/** 「本周」剩下的工作日(见 restOfWeekInfo)。 */
export function restOfWeek(fromMs: number): number[] {
  return restOfWeekInfo(fromMs).days
}

/** 这个时刻是不是"只有日期"(本地 0:00)—— 同 task-types 的 daypartAt 的判据。 */
export function isDateOnlyMs(ms: number): boolean {
  const d = new Date(ms)
  return Number.isFinite(d.getTime()) && d.getHours() === 0 && d.getMinutes() === 0
}

/** 一条待办是不是"只排到某一天、没有钟点"的那种(排期板上能拖、能排先后的就是它)。 */
export function isDateOnlyTask(t: Pick<OrgTask, 'scheduled'>): boolean {
  if (!t.scheduled) return false
  const ms = Date.parse(t.scheduled)
  return Number.isFinite(ms) && isDateOnlyMs(ms)
}

/** 占用时段的条目(会议形状):`scheduled` 带钟点 + 有 `scheduledEnd` 且晚于开始。 */
export function isBlockTask(t: Pick<OrgTask, 'scheduled' | 'scheduledEnd'>): boolean {
  if (!t.scheduled || !t.scheduledEnd) return false
  const a = Date.parse(t.scheduled)
  const b = Date.parse(t.scheduledEnd)
  return Number.isFinite(a) && Number.isFinite(b) && b > a && !isDateOnlyMs(a)
}

/**
 * 钉住的(§7):会议形状的恒钉住,其余看 `pinned` 字段。钉住 = AI 排期 / 「重排」不挪它。
 * ⚠️ 这里刻意**不**认识日历来源 / 重复(同文件头:只看形状和字段);那两类「锁死、根本拖不动」由调用方
 *    另外判(看板的 `locked`、AI 排期的 `partition`)。
 */
export function isPinnedTask(t: Pick<OrgTask, 'scheduled' | 'scheduledEnd' | 'pinned'>): boolean {
  return t.pinned === true || isBlockTask(t)
}

/** 排在某一天的「一件活」:有 `scheduled`(只有日期或带钟点都算)、不是会议形状的。 */
export function isPlacedTask(t: Pick<OrgTask, 'scheduled' | 'scheduledEnd'>): boolean {
  if (!t.scheduled || isBlockTask(t)) return false
  return Number.isFinite(Date.parse(t.scheduled))
}

// ── 估时的读写格式 ──────────────────────────────────────────────────────────

/**
 * 分钟 → `45m` / `2h` / `2h30m`。**不写 `2:30`**:那读着像钟点(§0 第 2 条)。
 * 负数(超出)按绝对值写,符号交给调用方("超 1h")。
 */
export function fmtEffort(min: number): string {
  const m = Math.round(Math.abs(min))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  const r = m % 60
  return r ? `${h}h${String(r).padStart(2, '0')}m` : `${h}h`
}

/**
 * 人写的估时 → 分钟。认:`2h` `1.5h` `30m` `90` (裸数 = 分钟) `1:30` `2h30m` `2h30`。
 * 读不懂给 `null`(调用方据此标红,不是兜底成 0)。
 *
 * ⚠️ 裸数按**分钟**而不是小时:详情里那个自由输入框旁边的预设全是分钟口径(15m 30m…),
 *    而 `~2` 这种在录入语法里本来就该写 `~2h`。比稿页把裸数当小时是早期版本,这里改了。
 */
export function parseEffort(raw: string): number | null {
  const s = raw.trim().toLowerCase()
  if (!s) return null
  let m = s.match(/^(\d+(?:\.\d+)?)\s*h(?:\s*(\d{1,2})\s*m?)?$/)
  if (m) return roundPositive(Number(m[1]) * 60 + (m[2] ? Number(m[2]) : 0))
  m = s.match(/^(\d+(?:\.\d+)?)\s*m(?:in)?$/)
  if (m) return roundPositive(Number(m[1]))
  m = s.match(/^(\d+):([0-5]\d)$/)
  if (m) return roundPositive(Number(m[1]) * 60 + Number(m[2]))
  m = s.match(/^(\d+)$/)
  if (m) return roundPositive(Number(m[1]))
  return null
}

function roundPositive(n: number): number | null {
  const r = Math.round(n)
  return Number.isFinite(r) && r > 0 ? r : null
}

/** 详情 / `e` 弹层里那排预设(分钟)。 */
export const EFFORT_PRESETS = [15, 30, 60, 120, 240] as const

// ── 会议占用 ────────────────────────────────────────────────────────────────

/**
 * 某一天被"占用时段的条目"吃掉多少分钟 —— 区间**先合并再求和**(两场重叠的会只算一次),
 * 只算落在当天 [day, day+1) 里的那部分。
 *
 * `include` 让调用方决定哪些算(回收站里的、取消了的通常不算)—— 这里不认识工作流。
 */
export function blockedMinutes(
  tasks: readonly OrgTask[],
  day: number,
  include: (t: OrgTask) => boolean = () => true
): number {
  const lo = dayStart(day)
  const hi = addDays(lo, 1)
  const iv: [number, number][] = []
  for (const t of tasks) {
    if (!isBlockTask(t) || !include(t)) continue
    const a = Math.max(lo, Date.parse(t.scheduled as string))
    const b = Math.min(hi, Date.parse(t.scheduledEnd as string))
    if (b > a) iv.push([a, b])
  }
  iv.sort((x, y) => x[0] - y[0])
  let sum = 0
  let curA = -1
  let curB = -1
  for (const [a, b] of iv) {
    if (a > curB) {
      if (curB > curA) sum += curB - curA
      curA = a
      curB = b
    } else if (b > curB) curB = b
  }
  if (curB > curA) sum += curB - curA
  return Math.round(sum / 60_000)
}

/**
 * 会议算不算进容量:回收站里的、取消了的不算(做完的照算 —— 那段时间确实被占了)。
 * 主进程(AI 排期的可排时长)和渲染层(看板列头 / 清单容量条)共用这一条,两边口径不同的话
 * 「看板说剩 3h、模型拿到 4h」没有任何报错。
 */
export function blockCounts(t: { deletedAt?: string; state: string }): boolean {
  return !t.deletedAt && !/^CANCEL/i.test(t.state)
}

/** 当天的占用条目(按开始时刻排) —— 看板列头那行"会议折叠摘要"用。 */
export function blocksOn(tasks: readonly OrgTask[], day: number, include: (t: OrgTask) => boolean = () => true): OrgTask[] {
  const lo = dayStart(day)
  const hi = addDays(lo, 1)
  return tasks
    .filter((t) => isBlockTask(t) && include(t))
    .filter((t) => {
      const a = Date.parse(t.scheduled as string)
      const b = Date.parse(t.scheduledEnd as string)
      return b > lo && a < hi
    })
    .sort((a, b) => Date.parse(a.scheduled as string) - Date.parse(b.scheduled as string))
}

// ── 跨天分摊 ────────────────────────────────────────────────────────────────

/** 排期板上一件事的位置:在第几列起(`day` 是 `days` 数组的下标)、跨几列、估多少。 */
export interface Placed {
  id: string
  day: number
  span: number
  effortMin: number
  rank: number
}

/**
 * 跨几天就均分成几份:整数分钟,除不尽多出来的那几分钟给前几天。各份加起来恰好等于 `effortMin`。
 * 看板分摊(`allocate`)和「期间之前起头」那条路(`dayLoads`)都走它,两处口径一致。
 */
export function splitEven(effortMin: number, span: number): number[] {
  const n = Math.max(1, Math.floor(span))
  const total = Math.max(0, Math.round(effortMin))
  const base = Math.floor(total / n)
  const extra = total - base * n
  return Array.from({ length: n }, (_, k) => base + (k < extra ? 1 : 0))
}

/**
 * 跨天分摊(§1.5,确定性规则,不交给模型):**按天均分**(`splitEven`)。
 *
 * 跨天的事多半是「每天都要做一点」(灰度上线那种),所以每天都占 1/N,不看那天还剩多少空。某天放不下
 * 就是那天超出(`left` 变负、列头变红)—— 那正是要被看见的,不替人悄悄挪到别的天去。也因此同日先后
 * (rank)不影响分摊量。
 *
 * `free[i]` = 第 i 天可排(容量 − 会议 − 留出)。返回每件事在每天分到多少,以及扣完之后每天还剩多少。
 * 跨出期间的那几段(`day + k >= free.length`)不算进本期 —— 它们属于期间外的那几天。
 */
export function allocate(
  items: readonly Placed[],
  free: readonly number[]
): { share: Map<string, Map<number, number>>; left: number[] } {
  const n = free.length
  const left = free.slice()
  const share = new Map<string, Map<number, number>>()
  for (const t of items) {
    if (t.day < 0 || t.day >= n) continue
    const m = new Map<number, number>()
    splitEven(t.effortMin, t.span).forEach((a, k) => {
      const d = t.day + k
      if (d >= n) return
      m.set(d, a)
      left[d] = (left[d] ?? 0) - a
    })
    share.set(t.id, m)
  }
  return { share, left }
}

// ── 同日先后 ────────────────────────────────────────────────────────────────

/**
 * 同一天里只有日期的待办的先后:有 rank 的按 rank 升序在前;没 rank 的排在后面,
 * 按原来的规矩(优先级 → 创建时间)。
 *
 * ⚠️ 没 rank 的排在**后面**而不是前面:一条刚建的待办还没被人排过,不该跳到人亲手排好的
 *    那几条前面去。
 */
export function compareInDay(
  a: Pick<OrgTask, 'rank' | 'priority' | 'createdAt'>,
  b: Pick<OrgTask, 'rank' | 'priority' | 'createdAt'>
): number {
  const ra = a.rank
  const rb = b.rank
  if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb
  if (ra !== undefined && rb === undefined) return -1
  if (ra === undefined && rb !== undefined) return 1
  return priorityRank(a) - priorityRank(b) || Date.parse(a.createdAt) - Date.parse(b.createdAt)
}

/** rank 间隙小于它就整天重编号(§1.2)。 */
export const RANK_EPS = 1e-6
/** 重编号的步长 —— 留足中点插入的余地(1024 → 二分 30 次才到 1e-6)。 */
export const RANK_STEP = 1024

/**
 * 插到 `prev` 和 `next` 之间的 rank(都可缺:插在最前 / 最后 / 空列)。
 * 间隙不够(< RANK_EPS)回 `null` —— 调用方要整天重编号(`renumber`)再插。
 */
export function rankBetween(prev: number | undefined, next: number | undefined): number | null {
  if (prev === undefined && next === undefined) return 0
  if (prev === undefined) return (next as number) - RANK_STEP
  if (next === undefined) return prev + RANK_STEP
  if (next - prev < RANK_EPS) return null
  return (prev + next) / 2
}

/**
 * 把一天里的待办(已按目标顺序排好)放进去 `moved`,插在 `index` 处,算出要写盘的补丁。
 *
 * 正常情况下只写**被拖的那一条**(§1.2:三方合并是整条记录粒度,改得越少越不撞);
 * 两种情况要多写:
 *  ① 邻居里有没 rank 的 —— 它们的位置是"派生出来"的(优先级→创建时间),不给它们钉一个
 *     rank 的话,插进去的那条会被排到它们前面去(有 rank 的恒在前,见 compareInDay);
 *  ② 间隙耗尽(rankBetween 回 null)—— 整天重编号。
 * 返回 id → rank 的补丁表(只含真的要改的)。
 */
export function rankPatches(
  dayList: readonly Pick<OrgTask, 'id' | 'rank'>[],
  movedId: string,
  index: number
): Map<string, number> {
  const others = dayList.filter((t) => t.id !== movedId)
  const at = Math.max(0, Math.min(index, others.length))
  const out = new Map<string, number>()
  const needFull = others.some((t) => t.rank === undefined)
  if (!needFull) {
    const r = rankBetween(others[at - 1]?.rank, others[at]?.rank)
    if (r !== null) {
      out.set(movedId, r)
      return out
    }
  }
  const order = [...others.slice(0, at).map((t) => t.id), movedId, ...others.slice(at).map((t) => t.id)]
  const prevRank = new Map(dayList.map((t) => [t.id, t.rank]))
  order.forEach((id, i) => {
    const r = (i + 1) * RANK_STEP
    if (prevRank.get(id) !== r || id === movedId) out.set(id, r)
  })
  return out
}

// ── 排期板的摆放 ────────────────────────────────────────────────────────────

/**
 * 一条待办落在 `days`(工作日 0 点数组)的第几列。不在期间里 / 没排期 / 会议形状的 → -1。
 * 排在周末的(人手动挪过去的)也算 -1:看板周末是窄列,不放卡。
 * §7 之后带钟点的也算(排期会给它写钟点);2026-11-11 之前这里只认只有日期的。
 */
export function dayIndexOf(t: Pick<OrgTask, 'scheduled' | 'scheduledEnd'>, days: readonly number[]): number {
  if (!isPlacedTask(t)) return -1
  return days.indexOf(dayStart(Date.parse(t.scheduled as string)))
}

/** 跨天数(缺省 1)。 */
export function spanOf(t: Pick<OrgTask, 'spanDays'>): number {
  return t.spanDays && t.spanDays > 1 ? t.spanDays : 1
}

/**
 * 从某一天起数 `span` 个工作日,落在哪一天(用于"跨天的事最后一天是哪天",和截止比)。
 */
export function spanEndDay(startMs: number, span: number): number {
  if (span <= 1) return dayStart(startMs)
  return workdaysFrom(startMs, span)[span - 1] as number
}

/**
 * 某天被一件跨天的事的哪一段占着(0 = 起始日),不占回 -1。期间外的起始日也能算(上周起、
 * 跨到本周一的那种续段要画在本周一列的最上面)。
 */
export function spanSegmentOn(t: Pick<OrgTask, 'scheduled' | 'scheduledEnd' | 'spanDays'>, day: number): number {
  if (!isPlacedTask(t)) return -1
  const span = spanOf(t)
  const start = dayStart(Date.parse(t.scheduled as string))
  if (span <= 1) return start === dayStart(day) ? 0 : -1
  const run = workdaysFrom(start, span)
  return run.indexOf(dayStart(day))
}

/** 一天的容量账:总量、会议、留出、已排、剩下(可负)。 */
export interface DayLoad {
  day: number
  capMin: number
  blockMin: number
  reserveMin: number
  workMin: number
  freeMin: number
}

/**
 * 一组日子的容量账 —— 清单"今天"那条容量条、看板每一列的列头、AI 排期的输入,都走这一个。
 *
 * `tasks` 传**未完成、没进回收站**的(调用方筛);`blockInclude` 决定哪些占用条目算数
 * (调用方一般传"没进回收站";已开完的会照样算 —— 那段时间确实已经没了)。
 * 已排待办 = 排在这些天里的待办(只有日期的、带钟点的都算 —— 会议形状的走 `blocks`,不在这儿重复算),
 * 按 `allocate` 分摊,可以跨天。期间之前起头的跨天事,在期间里的那几段也算进去(同 `allocate` 的均分,
 * 按段号取那一份)。
 *
 * 容量(§7.1-2,2026-11-11):= 工作时间段的总长,**今天从此刻往后**(`nowMs`);会议只扣落在工作时间
 * 里的那部分(19:30 的会不吃白天的容量)。原来的「每天容量」常量已经去掉。
 */
export function dayLoads(opts: {
  days: readonly number[]
  tasks: readonly OrgTask[]
  blocks: readonly OrgTask[]
  spans: readonly WorkSpan[]
  /** 给了就把今天砍到此刻往后(见 workIntervals)。 */
  nowMs?: number
  reserve?: ReadonlyMap<number, number>
  blockInclude?: (t: OrgTask) => boolean
}): { loads: DayLoad[]; share: Map<string, Map<number, number>> } {
  const { days, tasks, blocks, spans } = opts
  const inc = opts.blockInclude ?? (() => true)
  const base = days.map((d) => {
    const work = workIntervals(d, spans, opts.nowMs)
    const capMin = ivMinutes(work)
    const blockMin = ivMinutes(intersectIvs(work, blockIvsOn(blocks, d, inc)))
    const reserveMin = opts.reserve?.get(d) ?? 0
    return { day: d, capMin, blockMin, reserveMin, workMin: 0, freeMin: capMin - blockMin - reserveMin }
  })
  const placed: Placed[] = []
  const carry = new Map<number, number>()
  for (const t of tasks) {
    if (!t.effortMin || !isPlacedTask(t)) continue
    const i = dayIndexOf(t, days)
    if (i >= 0) {
      placed.push({ id: t.id, day: i, span: spanOf(t), effortMin: t.effortMin, rank: t.rank ?? 0 })
      continue
    }
    // 期间之前起头、跨进期间的。
    const span = spanOf(t)
    if (span <= 1) continue
    const parts = splitEven(t.effortMin, span)
    for (const d of days) {
      const k = spanSegmentOn(t, d)
      if (k > 0) carry.set(d, (carry.get(d) ?? 0) + (parts[k] ?? 0))
    }
  }
  const free = base.map((b) => b.freeMin - (carry.get(b.day) ?? 0))
  const { share, left } = allocate(placed, free)
  const loads = base.map((b, i) => ({
    ...b,
    workMin: b.freeMin - (left[i] as number),
    freeMin: left[i] as number
  }))
  return { loads, share }
}
