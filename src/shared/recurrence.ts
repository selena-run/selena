// Recurrence (org repeater) engine — PURE functions, no Electron imports, so the date
// math is unit-testable without booting the app (see recurrence.test.ts). The repo has
// no date library; this is hand-rolled over the native Date in LOCAL time (a desktop
// app schedules in the user's wall-clock: "every day at 9am" means their 9am).
//
// 2026-08-04 从 `src/main/` 搬到 `src/shared/`:待办面板要把重复往后**投影**(翻到后天得看得见
// 那天的巡检,见 `occurrencesIn` 与 renderer/task-scope.ts 的 `ghostsIn`),而渲染层不许 import
// 主进程的模块。**一套步进只能有一份** —— 上一次「每两周的 2 被三处一起吞掉」正是同一件事
// 在引擎/输入框/摘要里各写一遍的下场。落盘推进(completeTask)仍只由主进程做。

import type { OrgTask, RecurrenceRule, RecurrenceUnit } from './tasks'

/** Days in a given (0-based) month, honouring leap years. */
export function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate()
}

/** 星期格子的显示顺序(周一起头,中文习惯)与它对应的 `getDay()`。 */
const WD_LABEL = ['一', '二', '三', '四', '五', '六', '日']
const WD_VALUE = [1, 2, 3, 4, 5, 6, 0]

/**
 * 「每周一、三、五」/「每 2 周的周一」/「每 2 周」—— 一条规则念成一句人话。
 *
 * 两端共用(桌面详情面板的摘要行 + 手机详情那一屏)。**别在任何一端再写一遍**:文件头那条
 * 「一套步进只能有一份」讲的就是这件事 —— 上一次 `every=2` 被三处一起吞掉,落盘写着隔周、
 * 摘要念着「每周」,和真实行为差一倍。
 *
 * 间隔必须出现在这句里(它以前被吞掉过);选了具体星期时以星期为主语,因为那才是人排事情
 * 时看的东西。
 */
export function describeRecurrence(r: RecurrenceRule): string {
  if (r.unit === 'week' && r.weekdays && r.weekdays.length > 0) {
    const names = WD_VALUE.map((v, i) => (r.weekdays?.includes(v) ? WD_LABEL[i] : null)).filter(Boolean)
    return r.every > 1 ? `每 ${r.every} 周的周${names.join('、')}` : `每周${names.join('、')}`
  }
  const u = { day: '天', week: '周', month: '个月', year: '年' }[r.unit]
  return r.every > 1 ? `每 ${r.every} ${u}` : `每${r.unit === 'month' ? '月' : u}`
}

/** Add `every` units to an ISO stamp, preserving time-of-day. Month/year clamp the day
 *  so Jan 31 + 1 month → Feb 28/29 rather than rolling into March.
 *
 *  `anchorDay`(month/year 才看):钳位拿**它**当目标日,而不是 `iso` 自己的那一天。不传就是
 *  `iso` 的那天 —— 单步没区别,区别全在第二步:2/28 是「31 号钳出来的」还是「本来就是 28 号」,
 *  光看日期分不出来,所以以前 2/28 +1 月 = 3/28,从此永远是 28 号(B5)。锚点从哪儿来见 `pinAnchor`。 */
export function addInterval(iso: string, every: number, unit: RecurrenceUnit, anchorDay?: number): string {
  const d = new Date(iso)
  const n = Math.max(1, Math.floor(every)) // guard: every ≥ 1 (else an infinite catch-up loop)
  if (unit === 'day') d.setDate(d.getDate() + n)
  else if (unit === 'week') d.setDate(d.getDate() + 7 * n)
  else {
    // year = 12n 个月,和 month 走同一条钳位。year 原先是裸 `setFullYear`,上面那句「Month/year
    // clamp」对它是假话:2/29 + 1 年滚成 3/1,之后每步都从 3/1 起算,闰年也回不到 2 月(B12)。
    const day = anchorDay ?? d.getDate()
    d.setDate(1) // avoid rollover while changing the month
    d.setMonth(d.getMonth() + (unit === 'year' ? 12 * n : n))
    d.setDate(Math.min(day, daysInMonth(d.getFullYear(), d.getMonth())))
  }
  return d.toISOString()
}

/** 锚点只对「按月 / 按年 + 从计划日算」有意义:天和周没有「几号」;从完成日算(org `.+`)的语义
 *  本来就是「做完之后再过 N 个月」,1/31 做完 → 2/28,2/28 做完 → 3/28 是对的。 */
function anchorable(rule: RecurrenceRule): boolean {
  return (rule.unit === 'month' || rule.unit === 'year') && rule.from === 'scheduled'
}

/** `d` 这一天能不能由锚定日 `anchor` 解释:就是那天,或者这个月没有那天、被钳到了月末。 */
function anchorFits(anchor: number, d: Date): boolean {
  const day = d.getDate()
  return day === anchor || (day < anchor && day === daysInMonth(d.getFullYear(), d.getMonth()))
}

/**
 * 这条规则此刻**实际**的锚定日;不适用(天 / 周 / 从完成日算 / 没有合法 scheduled)→ undefined。
 *
 *  - 规则上记着、且还解释得通 `scheduled`(就是那天,或被钳到了月末)→ 用它。所以停在 2/28 上
 *    只改时刻,锚点照旧;
 *  - 记着但解释不通(人把日子挪到了 3/15)→ 以 scheduled 为准:人的改动优先于旧锚点;
 *  - 没记(旧数据)→ 从 scheduled 推。⚠️ 已经漂到 28 号的旧数据**救不回来**:它和「真心定在
 *    28 号」长得一模一样,这里宁可不猜 —— 猜成月末会把后者推到 3/31,那是新造一个错。
 */
export function recurrenceAnchor(rule: RecurrenceRule, scheduled: string | undefined): number | undefined {
  if (!anchorable(rule) || !scheduled) return undefined
  const d = new Date(scheduled)
  if (!Number.isFinite(d.getTime())) return undefined
  const a = rule.anchorDay
  if (typeof a === 'number' && Number.isInteger(a) && a >= 1 && a <= 31 && anchorFits(a, d)) return a
  return d.getDate()
}

/**
 * 把锚点**写进规则**(返回新规则;没变就原样返回同一个对象)。不适用的规则上残留的锚点一并去掉。
 *
 * 落盘的写入点:主进程的 updateTask(设重复、改计划时间)与这里的 `advanceOnComplete`(第一次
 * 推进 —— 旧数据、以及带着重复新建的待办都是在这一刻补上锚点的)。只在投影里现算是不够的:
 * 推进一次以后 scheduled 上已经没有原始的「31」了。addTask 刻意不钉:新建那一刻 scheduled
 * 还没被钳过,现推和钉住的结果一模一样,多一个写入点只多一处要维护。
 */
export function pinAnchor(rule: RecurrenceRule, scheduled: string | undefined): RecurrenceRule {
  const a = recurrenceAnchor(rule, scheduled)
  if (a === rule.anchorDay) return rule
  const out: RecurrenceRule = { ...rule }
  if (a === undefined) delete out.anchorDay
  else out.anchorDay = a
  return out
}

/** Local midnight of the Monday opening `d`'s week (WKST=MO, the Chinese/ISO habit). */
function mondayOf(d: Date): Date {
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  m.setDate(m.getDate() - ((m.getDay() + 6) % 7))
  return m
}

/** Whole weeks from `a`'s week to `b`'s week. round() absorbs the ±1h a DST edge adds. */
function weeksBetween(a: Date, b: Date): number {
  return Math.round((mondayOf(b).getTime() - mondayOf(a).getTime()) / 604800000)
}

/**
 * ONE step: the next occurrence strictly after `base`, **without catch-up**. Honours
 * weekly-on-weekdays (rule.weekdays): the listed weekdays, but only inside every
 * `every`-th week counted from base's own week — iCal's `FREQ=WEEKLY;INTERVAL=n;BYDAY=…`,
 * same as a Feishu/Google 每 N 周的重复会议.
 *
 * ⚠️ Re-anchoring on every call is safe *because* an occurrence always lands in an
 * in-phase week: weeksBetween(anchor, base) ≡ 0 (mod n) ⇒ counting from `base` instead of
 * from the original anchor gives the same residue class. That's what lets both the
 * catch-up loop below and `occurrencesIn` just iterate this.
 *
 * ⚠️ 上面那条「每步重新以 base 为锚是安全的」**只对按周成立**。按月 / 按年不成立:2/28 是
 * 钳出来的,以它为锚就丢了 31(B5/B12 正是这么来的)。所以 month/year 的锚定日由调用方**解析
 * 一次**(`recurrenceAnchor`)、经 `anchorDay` 一路传进每一小步,别在这里逐步从 base 重推。
 */
function stepOnce(rule: RecurrenceRule, base: string, anchorDay?: number): string {
  if (rule.unit === 'week' && rule.weekdays && rule.weekdays.length > 0) {
    const set = new Set(rule.weekdays.filter((w) => Number.isInteger(w) && w >= 0 && w <= 6))
    if (set.size > 0) {
      // `every` used to be ignored here, so 「每两周的周一」silently ran every Monday and the
      // stored 2 was a dead field. n=1 ⇒ `% 1 === 0` always ⇒ the old every-week behaviour.
      // Anchor is base's week, NOT base's weekday: the rest of the anchor week still fires
      // (每 2 周的周一到周五 = five days in a row, then a whole week off).
      const n = Math.max(1, Math.floor(rule.every))
      const anchor = new Date(base)
      const d = new Date(base)
      do {
        d.setDate(d.getDate() + 1)
      } while (!set.has(d.getDay()) || weeksBetween(anchor, d) % n !== 0)
      return d.toISOString()
    }
  }
  return addInterval(base, rule.every, rule.unit, anchorDay)
}

/**
 * The next occurrence strictly after `base`, with catch-up (org `++`, scheduled-based
 * only, default on): keep advancing until the occurrence is in the future (past `now`),
 * so an overdue task doesn't pile up.
 */
export function nextScheduled(rule: RecurrenceRule, base: string, now: string): string {
  const nowT = Date.parse(now)
  const catchUp = rule.from === 'scheduled' && rule.catchUp !== false
  // 锚点在这儿解析**一次**:追赶循环里 1/31 → 2/28 → 3/31 的每一小步都得认同一个 31。
  // (from:'completion' 时 base 是完成时刻,recurrenceAnchor 对它恒回 undefined。)
  const anchorDay = recurrenceAnchor(rule, base)
  let next = stepOnce(rule, base, anchorDay)
  if (catchUp) while (Date.parse(next) <= nowT) next = stepOnce(rule, next, anchorDay)
  return next
}

/** 死循环保险,不是显示策略:每天重复也够走 50 多年。走到这儿只可能是规则畸形。 */
const MAX_STEPS = 20000

/**
 * 一条重复待办**往后**投影出的发生时刻(ms,升序),取落在 `[from, to]` 里的那些。
 *
 * 待办清单里一条重复待办只有**一个** `scheduled`(= 下一次),所以翻到后天时"每天巡检"根本
 * 不在那一格里 —— 界面读作"后天没安排",而它显然有。这个函数把后面的那几次算出来,由渲染层
 * 画成**预告**行(见 renderer/task-scope.ts 的 `ghostsIn`)。
 *
 * 三条边界:
 *  - **不含当前 `scheduled` 那一次**(严格往后走):那一次是真数据,清单里由 `inScope` 管,
 *    两边都出就重了;
 *  - **只往后不往前**:过去那几次记在 `completions` 里,而 `scheduled` 已被追赶推到未来,
 *    倒着推等于凭规则编一段没发生过的历史;
 *  - `catchUp` **刻意不参与**:它是"完成时跳到未来"的语义,投影要的是完整的节奏。
 *
 * `from: 'completion'` 的规则也照样投影 —— 那是"最早可能"的日子(真实日期取决于哪天做完),
 * 渲染层负责把这层不确定说出来,别在这儿悄悄返回空数组。
 */
export function occurrencesIn(task: OrgTask, from: number, to: number): number[] {
  const rule = task.recurrence
  if (!rule || !task.scheduled) return [] // 没排期的重复根本不会推进(见 advanceOnComplete)
  const anchor = Date.parse(task.scheduled)
  if (!Number.isFinite(anchor) || !Number.isFinite(to) || to <= anchor) return []
  const out: number[] = []
  // 和 nextScheduled 同理:锚点只从当前 scheduled 解析一次,预告的每一格都认它 —— 否则预告里
  // 也是 2/28 → 3/28 → 4/28,和真推进出来的 3/31 对不上。
  const anchorDay = recurrenceAnchor(rule, task.scheduled)
  let cur = task.scheduled
  for (let i = 0; i < MAX_STEPS; i += 1) {
    cur = stepOnce(rule, cur, anchorDay)
    const ms = Date.parse(cur)
    if (!Number.isFinite(ms) || ms > to) break
    if (ms >= from) out.push(ms)
  }
  return out
}

/**
 * The post-completion task. One-time (or unscheduled) → close it (state=doneState,
 * closedAt set). Recurring → advance scheduled (and deadline in lockstep), reopen to
 * reopenState, clear closedAt, and log the completion either way.
 *
 * The returned rule carries the pinned `anchorDay` (month/year): this is where data written
 * before the anchor existed gets one — from the CURRENT scheduled, before it's clamped away.
 */
export function advanceOnComplete(
  task: OrgTask,
  now: string,
  doneState: string,
  reopenState: string
): OrgTask {
  const completions = [...(task.completions ?? []), now]
  if (!task.recurrence || !task.scheduled) {
    return { ...task, state: doneState, closedAt: now, completions }
  }
  const rule = pinAnchor(task.recurrence, task.scheduled)
  const base = rule.from === 'completion' ? now : task.scheduled
  const newScheduled = nextScheduled(rule, base, now)
  // 截止按**毫秒差**平移,所以它跟着锚定后的 scheduled 走(同一天的 18:00 截止 → 3/31 18:00)。
  // ⚠️ 已知不覆盖:截止本身另有月末语义(计划 1 号、截止 31 号)时,固定毫秒差过短月会错开
  // 几天 —— 那要给截止单独一个锚点,这一轮没做(B5 修的是 scheduled 永久漂移)。
  let newDeadline = task.deadline
  if (task.deadline) {
    const gap = Date.parse(task.deadline) - Date.parse(task.scheduled)
    if (Number.isFinite(gap)) newDeadline = new Date(Date.parse(newScheduled) + gap).toISOString()
  }
  return {
    ...task,
    state: reopenState,
    scheduled: newScheduled,
    deadline: newDeadline,
    recurrence: rule,
    closedAt: undefined,
    completions
  }
}
