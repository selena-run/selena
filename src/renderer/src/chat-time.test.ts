import { describe, expect, it } from 'vitest'
import { chatTimeMarks, dayLabel, fmtClock, fmtTook, needsDaybreak } from './chat-time'

const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number => new Date(y, mo - 1, d, h, mi, s).getTime()
const NOW = at(2026, 12, 9, 9, 30)

describe('fmtClock', () => {
  it('今天只写钟点', () => expect(fmtClock(at(2026, 12, 9, 9, 5), NOW)).toBe('09:05'))
  it('别的日子带月日', () => expect(fmtClock(at(2026, 12, 8, 21, 40), NOW)).toBe('12-08 21:40'))
  it('跨年带年份', () => expect(fmtClock(at(2025, 12, 31, 23, 59), NOW)).toBe('2025-12-31 23:59'))
})

describe('fmtTook', () => {
  it('不到一分钟写秒,最少 1 秒', () => {
    expect(fmtTook(0)).toBe('1 秒')
    expect(fmtTook(12_400)).toBe('12 秒')
  })
  it('分钟', () => expect(fmtTook(3 * 60_000 + 10_000)).toBe('3 分钟'))
  it('小时', () => {
    expect(fmtTook(65 * 60_000)).toBe('1 小时 5 分')
    expect(fmtTook(120 * 60_000)).toBe('2 小时')
  })
  it('负数 / 非数 ⇒ null,不写一个错的', () => {
    expect(fmtTook(-1)).toBeNull()
    expect(fmtTook(Number.NaN)).toBeNull()
  })
})

describe('dayLabel', () => {
  it('今天 / 昨天 / 更早 / 跨年', () => {
    expect(dayLabel(at(2026, 12, 9, 8), NOW)).toBe('12月9日 周三 · 今天')
    expect(dayLabel(at(2026, 12, 8, 21), NOW)).toBe('12月8日 周二 · 昨天')
    expect(dayLabel(at(2026, 12, 1, 21), NOW)).toBe('12月1日 周二')
    expect(dayLabel(at(2025, 12, 31, 21), NOW)).toBe('2025年12月31日 周三')
  })
  it('1 月 1 日的「昨天」是去年 12 月 31 日', () => {
    expect(dayLabel(at(2026, 12, 31, 22), at(2027, 1, 1, 8))).toBe('2026年12月31日 周四 · 昨天')
  })
})

describe('needsDaybreak', () => {
  it('跨天就画,哪怕只隔几分钟', () => expect(needsDaybreak(at(2026, 12, 8, 23, 58), at(2026, 12, 9, 0, 2))).toBe(true))
  it('同一天隔 30 分钟以内不画,超过就画', () => {
    expect(needsDaybreak(at(2026, 12, 9, 9, 0), at(2026, 12, 9, 9, 30))).toBe(false)
    expect(needsDaybreak(at(2026, 12, 9, 9, 0), at(2026, 12, 9, 9, 31))).toBe(true)
  })
  it('缺任何一端 ⇒ 不画', () => {
    expect(needsDaybreak(undefined, NOW)).toBe(false)
    expect(needsDaybreak(NOW, undefined)).toBe(false)
  })
})

describe('chatTimeMarks', () => {
  const T = (h: number, mi: number, d = 9): number => at(2026, 12, d, h, mi)
  let id = 0
  const u = (t?: number) => ({ id: ++id, kind: 'user' as const, text: 'q', ...(t != null ? { at: t } : {}) })
  const tool = (t?: number) => ({ id: ++id, kind: 'tool' as const, toolUseId: `x${id}`, tool: 'Bash', label: 'b', argSummary: '', done: true, ...(t != null ? { at: t } : {}) })
  const txt = (t?: number, end?: number, streaming = false) => ({
    id: ++id,
    kind: 'assistant' as const,
    text: 'a',
    ...(streaming ? { streaming } : {}),
    ...(t != null ? { at: t } : {}),
    ...(end != null ? { endAt: end } : {})
  })

  it('首块挂开始时刻、末块正文挂收尾 + 用时(收尾挂在最后一块正文上,不是最后一行)', () => {
    const q = u(T(9, 15))
    const a1 = tool(T(9, 15))
    const a2 = txt(T(9, 17), T(9, 18))
    const a3 = tool(T(9, 18))
    const m = chatTimeMarks([{ user: q, body: [a1, a2, a3] }], false)
    expect(m.get(a1.id)).toEqual({ who: T(9, 15) })
    expect(m.get(a2.id)).toEqual({ tail: { at: T(9, 18), took: 3 * 60_000 } })
    expect(m.get(a3.id)).toBeUndefined()
  })

  it('还在跑的最后一轮不挂收尾;前面的轮照挂', () => {
    const s1 = { user: u(T(9, 0)), body: [txt(T(9, 1), T(9, 2))] }
    const s2 = { user: u(T(9, 5)), body: [txt(T(9, 6), T(9, 7))] }
    const m = chatTimeMarks([s1, s2], true)
    expect(m.get(s1.body[0].id)?.tail).toBeDefined()
    expect(m.get(s2.body[0].id)?.tail).toBeUndefined()
  })

  it('没有封口时刻(流式中 / 存盘时被强行封口)⇒ 不挂收尾,不拿开始时刻冒充', () => {
    const a = txt(T(9, 1))
    const b = txt(T(9, 2), undefined, true)
    const m = chatTimeMarks([{ user: u(T(9, 0)), body: [tool(), a] }, { user: u(T(9, 3)), body: [b] }], false)
    expect(m.get(a.id)).toBeUndefined()
    expect(m.get(b.id)?.tail).toBeUndefined()
  })

  it('没有提问时刻 ⇒ 收尾照挂,用时为 null', () => {
    const a = txt(T(9, 1), T(9, 2))
    expect(chatTimeMarks([{ user: u(), body: [a] }], false).get(a.id)).toEqual({ who: T(9, 1), tail: { at: T(9, 2), took: null } })
  })

  it('分隔线挂在上一轮的最后一行:跨天 / 隔 30 分钟以上', () => {
    const s1 = { user: u(T(21, 40, 8)), body: [txt(T(21, 41, 8), T(21, 42, 8)), tool(T(21, 42, 8))] }
    const s2 = { user: u(T(9, 15)), body: [txt(T(9, 16), T(9, 18))] }
    const s3 = { user: u(T(9, 21)), body: [txt(T(9, 22), T(9, 22))] }
    const s4 = { user: u(T(10, 0)), body: [] }
    const m = chatTimeMarks([s1, s2, s3, s4], false)
    expect(m.get(s1.body[1].id)?.daybreak).toBe(T(9, 15))
    expect(m.get(s2.body[0].id)?.daybreak).toBeUndefined()
    expect(m.get(s3.body[0].id)?.daybreak).toBe(T(10, 0))
  })

  it('上一轮一块回答都没有(连发两问)/ 第一轮 / 缺时刻 ⇒ 不画分隔线', () => {
    const s1 = { user: u(T(9, 0, 8)), body: [] }
    const s2 = { user: u(T(9, 0)), body: [txt()] }
    // s2 的正文没有时刻 ⇒「上一轮收尾」退到 s2 的提问时刻 9:00,和 9:10 只隔 10 分钟
    const s3 = { user: u(T(9, 10)), body: [txt(T(9, 11), T(9, 12))] }
    // 提问没有时刻(这个功能之前的冷日志)
    const s4 = { user: u(), body: [] }
    const m = chatTimeMarks([s1, s2, s3, s4], false)
    expect([...m.values()].some((x) => x.daybreak != null)).toBe(false)
  })
  it('后台回报叫醒的一轮(段首是唤醒铃铛、没有提问):名字时刻挂铃铛,用时和跨天分隔线按铃铛时刻算', () => {
    const prevQ = u(T(21, 0, 8))
    const prevA = txt(T(21, 1, 8), T(21, 2, 8))
    const bell = { id: ++id, kind: 'bgnote' as const, place: 'wake' as const, notes: [{ taskId: 't', summary: 's' }], at: T(9, 15) }
    const a = txt(T(9, 16), T(9, 20))
    const m = chatTimeMarks([{ user: prevQ, body: [prevA] }, { user: null, body: [bell, a] }], false)
    expect(m.get(bell.id)).toEqual({ who: T(9, 15) })
    expect(m.get(a.id)).toEqual({ tail: { at: T(9, 20), took: 5 * 60_000 } })
    expect(m.get(prevA.id)?.daybreak).toBe(T(9, 15))
  })

  it('段首是插队铃铛(mid)的 lead 段不算「一轮的起点」:没有用时', () => {
    const bell = { id: ++id, kind: 'bgnote' as const, place: 'mid' as const, notes: [{ taskId: 't', summary: 's' }], at: T(9, 15) }
    const a = txt(T(9, 16), T(9, 20))
    const m = chatTimeMarks([{ user: null, body: [bell, a] }], false)
    expect(m.get(a.id)).toEqual({ tail: { at: T(9, 20), took: null } })
  })
})
