import { describe, it, expect } from 'vitest'
import { addInterval, daysInMonth, nextScheduled, advanceOnComplete, occurrencesIn } from './recurrence'
import type { OrgTask, RecurrenceRule } from './tasks'

// Assert on LOCAL date parts so tests are timezone-independent (toISOString is UTC).
function parts(iso: string): [number, number, number, number, number] {
  const d = new Date(iso)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]
}
function local(y: number, mo: number, d: number, h = 9, mi = 0): string {
  return new Date(y, mo - 1, d, h, mi).toISOString()
}

describe('daysInMonth', () => {
  it('handles leap February', () => {
    expect(daysInMonth(2024, 1)).toBe(29)
    expect(daysInMonth(2026, 1)).toBe(28)
  })
})

describe('addInterval', () => {
  it('adds days/weeks preserving time-of-day', () => {
    expect(parts(addInterval(local(2026, 7, 20, 9, 30), 3, 'day'))).toEqual([2026, 7, 23, 9, 30])
    expect(parts(addInterval(local(2026, 7, 20, 9, 30), 2, 'week'))).toEqual([2026, 8, 3, 9, 30])
  })
  it('clamps the day on month overflow (Jan 31 +1mo → Feb 28)', () => {
    expect(parts(addInterval(local(2026, 1, 31), 1, 'month'))).toEqual([2026, 2, 28, 9, 0])
    expect(parts(addInterval(local(2024, 1, 31), 1, 'month'))).toEqual([2024, 2, 29, 9, 0])
  })
  it('adds years', () => {
    expect(parts(addInterval(local(2026, 7, 20), 1, 'year'))).toEqual([2027, 7, 20, 9, 0])
  })
  it('guards every < 1 against a zero step', () => {
    expect(parts(addInterval(local(2026, 7, 20), 0, 'day'))).toEqual([2026, 7, 21, 9, 0])
  })
})

describe('nextScheduled', () => {
  const weekly: RecurrenceRule = { every: 1, unit: 'week', from: 'scheduled' }

  it('org + : one interval past scheduled when not overdue', () => {
    const r: RecurrenceRule = { every: 1, unit: 'week', from: 'scheduled', catchUp: false }
    expect(parts(nextScheduled(r, local(2026, 7, 20), local(2026, 7, 20, 10)))).toEqual([2026, 7, 27, 9, 0])
  })
  it('org ++ : catches up to the next FUTURE occurrence when overdue', () => {
    // scheduled Jul 1, now Jul 20 → Jul 8, 15, 22 … first > now is Jul 22
    expect(parts(nextScheduled(weekly, local(2026, 7, 1), local(2026, 7, 20, 10)))).toEqual([2026, 7, 22, 9, 0])
  })
  it('org .+ : from completion is handled by the caller passing base=now', () => {
    const r: RecurrenceRule = { every: 3, unit: 'day', from: 'completion' }
    expect(parts(nextScheduled(r, local(2026, 7, 20, 14), local(2026, 7, 20, 14)))).toEqual([2026, 7, 23, 14, 0])
  })
  it('weekly-on-weekdays lands on a listed weekday strictly after base, in the future', () => {
    const r: RecurrenceRule = { every: 1, unit: 'week', from: 'scheduled', weekdays: [1, 3, 5] }
    const base = local(2026, 7, 1) // whatever weekday it is
    const out = new Date(nextScheduled(r, base, local(2026, 7, 15, 10)))
    expect([1, 3, 5]).toContain(out.getDay())
    expect(out.getTime()).toBeGreaterThan(Date.parse(local(2026, 7, 15, 10)))
  })

  // every>1 + weekdays used to be silently dropped (「每两周的周一」ran every Monday).
  it('every 2 weeks on Monday skips the in-between week', () => {
    const r: RecurrenceRule = { every: 2, unit: 'week', from: 'scheduled', weekdays: [1], catchUp: false }
    // Jul 6 2026 is a Monday → NOT Jul 13, but Jul 20
    expect(parts(nextScheduled(r, local(2026, 7, 6), local(2026, 7, 6, 10)))).toEqual([2026, 7, 20, 9, 0])
  })
  it('the rest of the anchor week still fires (Mon–Fri every 2 weeks = 5 in a row, then a week off)', () => {
    const r: RecurrenceRule = { every: 2, unit: 'week', from: 'scheduled', weekdays: [1, 2, 3, 4, 5], catchUp: false }
    const wed = local(2026, 8, 5, 18, 45) // Wednesday
    const thu = nextScheduled(r, wed, wed)
    expect(parts(thu)).toEqual([2026, 8, 6, 18, 45])
    const fri = nextScheduled(r, thu, thu)
    expect(parts(fri)).toEqual([2026, 8, 7, 18, 45])
    // Fri → the whole week of Aug 10 is skipped, next is Mon Aug 17
    expect(parts(nextScheduled(r, fri, fri))).toEqual([2026, 8, 17, 18, 45])
  })
  it('catch-up honours the interval: the result is a listed weekday in an allowed week', () => {
    const r: RecurrenceRule = { every: 2, unit: 'week', from: 'scheduled', weekdays: [1] }
    const base = local(2026, 7, 6) // Monday, an occurrence
    const now = local(2026, 8, 4, 10)
    const out = new Date(nextScheduled(r, base, now))
    expect(out.getDay()).toBe(1)
    expect(out.getTime()).toBeGreaterThan(Date.parse(now))
    // Jul 6 + k*14d ⇒ Jul 20, Aug 3, Aug 17 … first strictly after Aug 4 is Aug 17
    expect(parts(out.toISOString())).toEqual([2026, 8, 17, 9, 0])
  })
  it('every < 1 with weekdays does not hang (guarded like addInterval)', () => {
    const r: RecurrenceRule = { every: 0, unit: 'week', from: 'scheduled', weekdays: [1], catchUp: false }
    expect(parts(nextScheduled(r, local(2026, 7, 6), local(2026, 7, 6, 10)))).toEqual([2026, 7, 13, 9, 0])
  })
})

describe('advanceOnComplete', () => {
  const base = (over: Partial<OrgTask> = {}): OrgTask => ({
    id: 't1',
    title: 'x',
    state: 'TODO',
    tags: [],
    recurrence: null,
    createdAt: local(2026, 7, 1),
    source: { kind: 'manual' },
    ...over
  })

  it('closes a one-time task', () => {
    const out = advanceOnComplete(base(), local(2026, 7, 20, 12), 'DONE', 'TODO')
    expect(out.state).toBe('DONE')
    expect(out.closedAt).toBe(local(2026, 7, 20, 12))
    expect(out.completions).toHaveLength(1)
  })

  it('advances a recurring task and reopens it', () => {
    const t = base({
      scheduled: local(2026, 7, 20),
      recurrence: { every: 1, unit: 'week', from: 'scheduled', catchUp: false }
    })
    const out = advanceOnComplete(t, local(2026, 7, 20, 12), 'DONE', 'TODO')
    expect(out.state).toBe('TODO')
    expect(out.closedAt).toBeUndefined()
    expect(parts(out.scheduled!)).toEqual([2026, 7, 27, 9, 0])
    expect(out.completions).toHaveLength(1)
  })

  it('moves deadline in lockstep with scheduled', () => {
    const t = base({
      scheduled: local(2026, 7, 20),
      deadline: local(2026, 7, 22),
      recurrence: { every: 1, unit: 'week', from: 'scheduled', catchUp: false }
    })
    const out = advanceOnComplete(t, local(2026, 7, 20, 12), 'DONE', 'TODO')
    expect(parts(out.scheduled!)).toEqual([2026, 7, 27, 9, 0])
    expect(parts(out.deadline!)).toEqual([2026, 7, 29, 9, 0]) // gap of 2 days preserved
  })

  it('completion-based recurrence measures from the completion instant', () => {
    const t = base({
      scheduled: local(2026, 7, 20),
      recurrence: { every: 3, unit: 'day', from: 'completion' }
    })
    const out = advanceOnComplete(t, local(2026, 7, 25, 15), 'DONE', 'TODO')
    expect(parts(out.scheduled!)).toEqual([2026, 7, 28, 15, 0])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// occurrencesIn —— 往后投影。这是「翻到后天看不见巡检」那个 bug 的判据层:清单里一条重复
// 待办只有一个 scheduled(下一次),所以后面那几次必须现算出来。
// ─────────────────────────────────────────────────────────────────────────────
describe('occurrencesIn', () => {
  const task = (over: Partial<OrgTask> = {}): OrgTask => ({
    id: 't1',
    title: '巡检',
    state: 'TODO',
    tags: [],
    recurrence: null,
    createdAt: local(2026, 8, 1),
    source: { kind: 'manual' },
    ...over
  })
  const daily = task({
    scheduled: local(2026, 8, 3, 10, 0),
    recurrence: { every: 1, unit: 'day', from: 'scheduled' }
  })
  const dayOf = (ms: number): number => new Date(ms).getDate()

  it('每天重复:后天那一格里有它(这就是用户报的那条)', () => {
    const from = new Date(2026, 7, 5).getTime()
    const to = from + 86400000 - 1
    expect(occurrencesIn(daily, from, to).map(parts0)).toEqual([[2026, 8, 5, 10, 0]])
  })

  it('一周的窗口里给出每一天,而且**不含**当前 scheduled 那一次(清单里已经有它了)', () => {
    const from = new Date(2026, 7, 3).getTime()
    const to = from + 7 * 86400000 - 1
    expect(occurrencesIn(daily, from, to).map(dayOf)).toEqual([4, 5, 6, 7, 8, 9])
  })

  it('过去的窗口一律为空 —— 历史在 completions 里,倒着推等于编', () => {
    const from = new Date(2026, 6, 20).getTime()
    expect(occurrencesIn(daily, from, from + 86400000 - 1)).toEqual([])
  })

  it('「每两周的周一」隔周才有:下周一没有,再一周的周一才有', () => {
    // 8/3 是周一。每 2 周的周一 ⇒ 8/17、8/31…(8/10 那周整周休)
    const biweekly = task({
      scheduled: local(2026, 8, 3, 10, 0),
      recurrence: { every: 2, unit: 'week', from: 'scheduled', weekdays: [1] }
    })
    const mon = (d: number): number[] => {
      const f = new Date(2026, 7, d).getTime()
      return occurrencesIn(biweekly, f, f + 86400000 - 1)
    }
    expect(mon(10)).toEqual([])
    expect(mon(17).map(parts0)).toEqual([[2026, 8, 17, 10, 0]])
    expect(mon(24)).toEqual([])
    expect(mon(31).map(parts0)).toEqual([[2026, 8, 31, 10, 0]])
  })

  // ⚠️ 用户机器上那条真规则(2026-08-05 用户报「明天还是不显示」时的那条):
  // 「巡检(早)」每 2 周的周一到周五、计划在**今天**(周三)10:00。锚点周里剩下的那几天
  // (周四、周五)必须照样投出来 —— 隔的是整周,不是"下一次直接跳两周后"。
  it('「每 2 周的周一到周五」:锚点周里剩下的周四周五照样有,下一周整周没有', () => {
    const patrol = task({
      title: '巡检(早)',
      scheduled: local(2026, 8, 5, 10, 0), // 2026-08-05 是周三
      recurrence: { every: 2, unit: 'week', from: 'scheduled', weekdays: [1, 2, 3, 4, 5] }
    })
    const day = (mo: number, d: number): number[] => {
      const f = new Date(2026, mo - 1, d).getTime()
      return occurrencesIn(patrol, f, f + 86400000 - 1)
    }
    expect(day(8, 6).map(parts0)).toEqual([[2026, 8, 6, 10, 0]]) // 周四 = 明天,就是他说没显示的那格
    expect(day(8, 7).map(parts0)).toEqual([[2026, 8, 7, 10, 0]]) // 周五
    expect(day(8, 8)).toEqual([]) // 周六不在名单里
    expect(day(8, 10)).toEqual([]) // 下周一:隔周,整周休
    expect(day(8, 17).map(parts0)).toEqual([[2026, 8, 17, 10, 0]]) // 再一周的周一
  })

  it('不重复 / 没排期 / 排期非法的都投不出东西', () => {
    const from = new Date(2026, 7, 5).getTime()
    const to = from + 86400000 - 1
    expect(occurrencesIn(task({ scheduled: local(2026, 8, 3) }), from, to)).toEqual([])
    expect(occurrencesIn(task({ recurrence: { every: 1, unit: 'day', from: 'scheduled' } }), from, to)).toEqual([])
    expect(occurrencesIn(task({ scheduled: 'ㄨ', recurrence: { every: 1, unit: 'day', from: 'scheduled' } }), from, to)).toEqual([])
  })

  it('无界的 to(「全部」那一档)不投影 —— 否则是一列无穷', () => {
    expect(occurrencesIn(daily, -Infinity, Infinity)).toEqual([])
  })

  it('catchUp 不参与投影:它是"完成时跳到未来",投影要的是完整节奏', () => {
    const t = task({
      scheduled: local(2026, 8, 3, 10, 0),
      recurrence: { every: 1, unit: 'day', from: 'scheduled', catchUp: true }
    })
    const from = new Date(2026, 7, 4).getTime()
    expect(occurrencesIn(t, from, from + 2 * 86400000 - 1).map(dayOf)).toEqual([4, 5])
  })
})

/** 毫秒 → 本地年月日时分(上面那组用的都是 ms,不是 ISO)。 */
function parts0(ms: number): [number, number, number, number, number] {
  const d = new Date(ms)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]
}

// ─────────────────────────────────────────────────────────────────────────────
// 锚定日 —— 按月 / 按年重复**连走多步**(B5 / B12,2026-11-07)。
//
// 上面那组 `addInterval` 只钉了**一步**(1/31 +1 月 → 2/28),而这个 bug 从**第二步**才开始:
// 每一步都拿上一步已经钳过的日期当基准,2/28 再 +1 月就是 3/28,从此永远是 28 号;按年的
// 2/29 更糟,year 分支压根没钳位,直接滚成 3/1。所以这一组每条都至少连走两步,而且三条
// 用户路径各走一遍:按时完成、提前完成、完全不完成只看预告(`occurrencesIn`)。
//
// 每一步之间都过一次 JSON(`roundTrip`)—— 落盘再读回来就是这个形状;锚点要是只活在内存里、
// 没写进返回的那条待办,第二步就会退回从 28 号起算,这里会红。主进程白名单(coerce)那一跳
// 在 src/main/tasks-recurrence.test.ts 里走真盘。
// ─────────────────────────────────────────────────────────────────────────────
describe('按月 / 按年重复:锚定日(连走多步)', () => {
  const task = (scheduled: string, rule: RecurrenceRule, over: Partial<OrgTask> = {}): OrgTask => ({
    id: 'r1',
    title: '交房租',
    state: 'TODO',
    tags: [],
    recurrence: rule,
    createdAt: local(2025, 12, 1),
    source: { kind: 'manual' },
    scheduled,
    ...over
  })
  const monthly = (every = 1): RecurrenceRule => ({ every, unit: 'month', from: 'scheduled' })
  const yearly = (every = 1): RecurrenceRule => ({ every, unit: 'year', from: 'scheduled' })
  const roundTrip = (t: OrgTask): OrgTask => JSON.parse(JSON.stringify(t)) as OrgTask
  /** 本地 `YYYY-MM-DD HH:mm` —— 失败时 diff 一眼看得出差在哪一天。 */
  const ymd = (iso: string | number | undefined): string => {
    const d = new Date(iso ?? NaN) // 缺 scheduled 就是 NaN-NaN…,断言照样红,不用 `!`
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }
  /** 连着完成 n 次,`at(scheduled)` 决定每次在什么时刻点的完成。返回每次推进后的 scheduled。 */
  const chain = (t0: OrgTask, n: number, at: (scheduled: Date) => Date): { scheduled: string[]; last: OrgTask } => {
    let t = t0
    const out: string[] = []
    for (let i = 0; i < n; i += 1) {
      t = roundTrip(advanceOnComplete(t, at(new Date(t.scheduled ?? NaN)).toISOString(), 'DONE', 'TODO'))
      out.push(ymd(t.scheduled))
    }
    return { scheduled: out, last: t }
  }
  const onTime = (s: Date): Date => new Date(s.getTime() + 3600_000) // 当天、计划时刻后一小时
  const dayEarly = (s: Date): Date => new Date(s.getTime() - 86400_000 + 3600_000) // 提前一天

  it('每月 31 号、按时完成:短月钳到月末,长月回到 31 号(不是从此停在 28 号)', () => {
    const { scheduled, last } = chain(task(local(2026, 1, 31), monthly()), 8, onTime)
    expect(scheduled).toEqual([
      '2026-02-28 09:00',
      '2026-03-31 09:00',
      '2026-04-30 09:00',
      '2026-05-31 09:00',
      '2026-06-30 09:00',
      '2026-07-31 09:00',
      '2026-08-31 09:00',
      '2026-09-30 09:00'
    ])
    // 锚点写进了规则本身 —— 原始的「31 号」不能只活在这一次调用里。
    expect(last.recurrence?.anchorDay).toBe(31)
  })

  it('每月 31 号、每次都提前一天完成:同样回得到 31 号', () => {
    const { scheduled } = chain(task(local(2026, 1, 31), monthly()), 5, dayEarly)
    expect(scheduled).toEqual(['2026-02-28 09:00', '2026-03-31 09:00', '2026-04-30 09:00', '2026-05-31 09:00', '2026-06-30 09:00'])
  })

  it('完全不完成、只看预告:往后投影也回得到 31 号(旧数据没有锚点,从当前 scheduled 推)', () => {
    const t = task(local(2026, 1, 31), monthly())
    expect(t.recurrence?.anchorDay).toBeUndefined() // 前提:这正是老版本落盘的形状
    const got = occurrencesIn(t, new Date(2026, 1, 1).getTime(), new Date(2026, 6, 31, 23).getTime()).map(ymd)
    expect(got).toEqual(['2026-02-28 09:00', '2026-03-31 09:00', '2026-04-30 09:00', '2026-05-31 09:00', '2026-06-30 09:00', '2026-07-31 09:00'])
  })

  it('29 / 30 号也一样:平年 2 月钳到 28,3 月回到原来那天', () => {
    for (const day of [29, 30]) {
      const t = task(local(2027, 1, day), monthly())
      const got = occurrencesIn(t, 0, new Date(2027, 4, 31, 23).getTime()).map(ymd)
      expect(got, `每月 ${day} 号 · 预告`).toEqual(['2027-02-28 09:00', `2027-03-${day} 09:00`, `2027-04-${day} 09:00`, `2027-05-${day} 09:00`])
      expect(chain(t, 3, onTime).scheduled, `每月 ${day} 号 · 完成`).toEqual(['2027-02-28 09:00', `2027-03-${day} 09:00`, `2027-04-${day} 09:00`])
    }
  })

  it('每 2 个月、从 12/31 起:2/28 之后回到 4/30、6/30、8/31', () => {
    const t = task(local(2025, 12, 31), monthly(2))
    expect(occurrencesIn(t, 0, new Date(2026, 7, 31, 23).getTime()).map(ymd)).toEqual([
      '2026-02-28 09:00',
      '2026-04-30 09:00',
      '2026-06-30 09:00',
      '2026-08-31 09:00'
    ])
    expect(chain(t, 4, onTime).scheduled).toEqual(['2026-02-28 09:00', '2026-04-30 09:00', '2026-06-30 09:00', '2026-08-31 09:00'])
  })

  it('逾期很久一次追上(++):追赶循环里的每一小步也认锚点', () => {
    // 1/31 的那次拖到 4/15 才点完成 → 追赶 2/28 → 3/31 → 4/30,停在第一个将来的。
    const out = advanceOnComplete(task(local(2026, 1, 31), monthly()), local(2026, 4, 15, 12), 'DONE', 'TODO')
    expect(ymd(out.scheduled)).toBe('2026-04-30 09:00')
  })

  it('截止日跟着锚定后的计划日走(同一天的截止时刻不漂)', () => {
    let cur = task(local(2026, 1, 31), monthly(), { deadline: local(2026, 1, 31, 18) })
    const deadlines: string[] = []
    for (let i = 0; i < 4; i += 1) {
      cur = roundTrip(advanceOnComplete(cur, onTime(new Date(cur.scheduled ?? NaN)).toISOString(), 'DONE', 'TODO'))
      deadlines.push(ymd(cur.deadline))
    }
    expect(deadlines).toEqual(['2026-02-28 18:00', '2026-03-31 18:00', '2026-04-30 18:00', '2026-05-31 18:00'])
  })

  it('按年、2028-02-29:平年钳到 2/28,闰年回到 2/29(不是滚成 3/1 再也回不来)', () => {
    const t = task(local(2028, 2, 29), yearly(), { deadline: local(2028, 2, 29, 18) })
    const { scheduled, last } = chain(t, 5, onTime)
    expect(scheduled).toEqual(['2029-02-28 09:00', '2030-02-28 09:00', '2031-02-28 09:00', '2032-02-29 09:00', '2033-02-28 09:00'])
    expect(ymd(last.deadline)).toBe('2033-02-28 18:00')
    expect(occurrencesIn(t, 0, new Date(2032, 11, 31).getTime()).map(ymd)).toEqual([
      '2029-02-28 09:00',
      '2030-02-28 09:00',
      '2031-02-28 09:00',
      '2032-02-29 09:00'
    ])
  })

  it('按年、每 2 年从 2/29:2030 钳到 2/28,2032 回到 2/29', () => {
    expect(chain(task(local(2028, 2, 29), yearly(2)), 2, onTime).scheduled).toEqual(['2030-02-28 09:00', '2032-02-29 09:00'])
  })

  it('按年、每 4 年从 2/29:原来就是对的(每次都落在闰年),别改坏', () => {
    expect(chain(task(local(2028, 2, 29), yearly(4)), 2, onTime).scheduled).toEqual(['2032-02-29 09:00', '2036-02-29 09:00'])
  })

  it('真心定在 28 号的不会被猜成月末:没有锚点就照 scheduled 那天(已经漂到 28 号的旧数据也因此救不回来)', () => {
    const t = task(local(2026, 2, 28), monthly())
    expect(chain(t, 3, onTime).scheduled).toEqual(['2026-03-28 09:00', '2026-04-28 09:00', '2026-05-28 09:00'])
  })

  it('只改了时刻(还在钳过的 2/28 上):锚点照旧,下一次回到 31 号', () => {
    const t = task(local(2026, 2, 28, 14), { ...monthly(), anchorDay: 31 })
    const out = advanceOnComplete(t, local(2026, 2, 28, 15), 'DONE', 'TODO')
    expect(ymd(out.scheduled)).toBe('2026-03-31 14:00')
    expect(out.recurrence?.anchorDay).toBe(31)
  })

  it('人把日子改到了别处(3/15):旧锚点不再解释得通 → 以新的那天为准,并改写锚点', () => {
    const t = task(local(2026, 3, 15), { ...monthly(), anchorDay: 31 })
    const out = advanceOnComplete(t, local(2026, 3, 15, 10), 'DONE', 'TODO')
    expect(ymd(out.scheduled)).toBe('2026-04-15 09:00')
    expect(out.recurrence?.anchorDay).toBe(15)
    expect(occurrencesIn(t, 0, new Date(2026, 5, 30).getTime()).map(ymd)).toEqual(['2026-04-15 09:00', '2026-05-15 09:00', '2026-06-15 09:00'])
  })

  it('天 / 周不受影响,也不往规则里写锚点', () => {
    const everyTwoDays: RecurrenceRule = { every: 2, unit: 'day', from: 'scheduled' }
    const r1 = chain(task(local(2026, 1, 31), everyTwoDays), 3, onTime)
    expect(r1.scheduled).toEqual(['2026-02-02 09:00', '2026-02-04 09:00', '2026-02-06 09:00'])
    expect(r1.last.recurrence).toEqual(everyTwoDays)
    const weekly: RecurrenceRule = { every: 1, unit: 'week', from: 'scheduled' }
    const r2 = chain(task(local(2026, 1, 31), weekly), 2, onTime)
    expect(r2.scheduled).toEqual(['2026-02-07 09:00', '2026-02-14 09:00'])
    expect(r2.last.recurrence).toEqual(weekly)
  })

  it('从完成日算(.+)的不挂锚点:语义就是「做完之后再过 N 个月」', () => {
    const rule: RecurrenceRule = { every: 1, unit: 'month', from: 'completion' }
    const out = advanceOnComplete(task(local(2026, 1, 31), rule), local(2026, 1, 31, 10), 'DONE', 'TODO')
    expect(ymd(out.scheduled)).toBe('2026-02-28 10:00')
    expect(out.recurrence).toEqual(rule)
  })
})
