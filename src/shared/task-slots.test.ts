import { describe, expect, it } from 'vitest'
import { DEFAULT_WORK_SPANS, RANK_STEP, dayLoads, type Iv } from './task-capacity'
import type { OrgTask } from './tasks'
import { fmtSegs, layDay, needOn, stampDay, takeFrom } from './task-slots'

const DAY = new Date(2026, 10, 12).getTime() // 2026-11-12 周四
const at = (h: number, m = 0): number => new Date(2026, 10, 12, h, m).getTime()
const iv = (h1: number, m1: number, h2: number, m2: number): Iv => [at(h1, m1), at(h2, m2)]
const spans = DEFAULT_WORK_SPANS
const iso = (ms: number): string => new Date(ms).toISOString()

function task(id: string, p: Partial<OrgTask> = {}): OrgTask {
  return { id, title: id, state: 'TODO', tags: [], recurrence: null, createdAt: iso(at(1)), source: { kind: 'manual' }, ...p } as OrgTask
}

describe('takeFrom', () => {
  it('当前块放不下就拆到下一块', () => {
    const free = [iv(10, 0, 12, 30), iv(14, 0, 19, 0)]
    expect(takeFrom(free, at(11, 30), 120)).toEqual([iv(11, 30, 12, 30), iv(14, 0, 15, 0)])
  })
  it('全部放不下回 null', () => {
    expect(takeFrom([iv(18, 0, 19, 0)], -Infinity, 61)).toBeNull()
  })
})

describe('layDay', () => {
  it('按先后从第一段开头往下填,跨午休拆两段(§7.1-9)', () => {
    const s = layDay({ day: DAY, spans, blocks: [], entries: [{ id: 'a', need: 90 }, { id: 'b', need: 120 }] })
    expect(s.get('a')?.segs).toEqual([iv(10, 0, 11, 30)])
    expect(s.get('b')?.segs).toEqual([iv(11, 30, 12, 30), iv(14, 0, 15, 0)])
    expect(fmtSegs(s.get('b')?.segs ?? [])).toBe('11:30–12:30 · 14:00–15:00')
  })

  it('会议切在中间也拆段(§7.4-3)', () => {
    const s = layDay({ day: DAY, spans, blocks: [iv(10, 30, 11, 0)], entries: [{ id: 'a', need: 60 }] })
    expect(s.get('a')?.segs).toEqual([iv(10, 0, 10, 30), iv(11, 0, 11, 30)])
  })

  it('今天从此刻往后,取整到 5 分钟(§7.1-10 / §7.4-5)', () => {
    const s = layDay({ day: DAY, spans, nowMs: at(10, 3), blocks: [], entries: [{ id: 'a', need: 30 }] })
    expect(s.get('a')?.segs).toEqual([iv(10, 5, 10, 35)])
  })

  it('超出:不给钟点,后面的一律超出(保住先后)', () => {
    const s = layDay({
      day: DAY,
      spans,
      blocks: [],
      entries: [
        { id: 'big', need: 400 },
        { id: 'huge', need: 120 },
        { id: 'tiny', need: 10 }
      ]
    })
    expect(s.get('big')?.over).toBe(false)
    expect(s.get('huge')?.over).toBe(true)
    expect(s.get('huge')?.segs).toEqual([])
    expect(s.get('tiny')?.over).toBe(true)
  })

  it('锚照它的钟点占,别的绕开;显示模式不跳游标', () => {
    const s = layDay({
      day: DAY,
      spans,
      blocks: [],
      entries: [
        { id: 'pin', need: 60, at: at(10, 30) },
        { id: 'a', need: 60 }
      ]
    })
    expect(s.get('pin')?.segs).toEqual([iv(10, 30, 11, 30)])
    expect(s.get('pin')?.anchor).toBe(true)
    // 10:00–10:30 先用掉,剩下的接到锚后面
    expect(s.get('a')?.segs).toEqual([iv(10, 0, 10, 30), iv(11, 30, 12, 0)])
  })

  it('重写模式:列表里排在锚后面的,从锚结束后开始(§7.4-1)', () => {
    const s = layDay({
      day: DAY,
      spans,
      blocks: [],
      jump: true,
      entries: [
        { id: 'pin', need: 60, at: at(15, 0) },
        { id: 'a', need: 30 }
      ]
    })
    expect(s.get('a')?.segs).toEqual([iv(16, 0, 16, 30)])
  })

  it('锚落在工作时间外:按字面占,不挪它', () => {
    const s = layDay({ day: DAY, spans, blocks: [], entries: [{ id: 'late', need: 60, at: at(19, 30) }] })
    expect(s.get('late')?.segs).toEqual([iv(19, 30, 20, 30)])
  })
})

describe('needOn', () => {
  it('没估时按 1h;跨天按均分取那一份', () => {
    expect(needOn(undefined, 1, 0)).toBe(60)
    expect(needOn(180, 2, 0)).toBe(90)
    expect(needOn(181, 2, 1)).toBe(90)
  })
})

describe('stampDay', () => {
  it('写开始时刻、按先后重编 rank、超出的落回只有日期、清掉 scheduledEnd', () => {
    const a = task('a', { scheduled: iso(DAY), rank: 5 })
    const b = task('b', { scheduled: iso(at(16, 0)), effortMin: 60 })
    const c = task('c', { scheduled: iso(at(9, 0)), scheduledEnd: undefined })
    const { patches } = stampDay({
      day: DAY,
      spans: [{ start: 600, end: 720 }],
      blocks: [],
      entries: [
        { t: a, need: 60, write: true },
        { t: b, need: 60, write: true },
        { t: c, need: 60, write: true }
      ]
    })
    const by = new Map(patches.map((p) => [p.id, p.patch]))
    expect(by.get('a')).toEqual({ rank: RANK_STEP, scheduled: iso(at(10, 0)) })
    expect(by.get('b')).toEqual({ rank: 2 * RANK_STEP, scheduled: iso(at(11, 0)) })
    // 放不下 → 只有日期
    expect(by.get('c')).toEqual({ rank: 3 * RANK_STEP, scheduled: iso(DAY) })
  })

  it('钉住的锚不写;没变的字段不出补丁', () => {
    const pin = task('p', { scheduled: iso(at(10, 0)), pinned: true, rank: 1 })
    const a = task('a', { scheduled: iso(at(11, 0)), rank: RANK_STEP })
    const { patches } = stampDay({
      day: DAY,
      spans,
      blocks: [],
      entries: [
        { t: pin, need: 60, at: at(10, 0), write: false },
        { t: a, need: 60, write: true }
      ]
    })
    expect(patches).toEqual([])
  })
})

describe('dayLoads 按工作时间段算容量(§7.1-2)', () => {
  it('容量 = 时间段总长;会议只扣落在时间段里的;今天从此刻往后', () => {
    const meet = task('m', { scheduled: iso(at(12, 0)), scheduledEnd: iso(at(14, 30)) }) // 午休里那段不算
    const evening = task('e', { scheduled: iso(at(19, 30)), scheduledEnd: iso(at(20, 30)) })
    const { loads } = dayLoads({ days: [DAY], tasks: [], blocks: [meet, evening], spans })
    expect(loads[0]?.capMin).toBe(450)
    expect(loads[0]?.blockMin).toBe(60) // 12:00–12:30 + 14:00–14:30
    const { loads: now } = dayLoads({ days: [DAY], tasks: [], blocks: [], spans, nowMs: at(15, 2) })
    expect(now[0]?.capMin).toBe(235) // 15:05–19:00
  })

  it('带钟点的未钉住待办也能跨天分摊', () => {
    const t = task('t', { scheduled: iso(at(14, 0)), effortMin: 120, spanDays: 2 })
    const next = new Date(2026, 10, 13).getTime()
    const { loads } = dayLoads({ days: [DAY, next], tasks: [t], blocks: [], spans })
    expect(loads.map((l) => l.workMin)).toEqual([60, 60])
  })
})
