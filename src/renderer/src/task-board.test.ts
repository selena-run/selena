// 看板的摆法和写盘补丁(设计稿 设计文档 §7)。
//
// 历史:带钟点的待办 2026-11-09 先是锁死,后来拖了就落成「只有日期」;2026-11-11 §7 推翻 —— 钟点写进
// scheduled、另加 pinned。钉住的 AI / 重排不挪,拖了照落点算钟点、仍钉住;没钉住的在人动手时整列重写。

import { describe, expect, it } from 'vitest'
import type { OrgTask } from '../../shared/tasks'
import { DEFAULT_WORK_SPANS, blockCounts, blockIvsOn } from '../../shared/task-capacity'
import { clockLabel, doneOnDay, draftPatches, type BoardDraft } from './task-board'
import { layColumn, makeCard, realPosOf, restampColumn, type Card, type LayCtx } from './task-board-lay'

const at = (d: number, h: number, mi = 0): string => new Date(2026, 10, d, h, mi).toISOString()
const ms = (d: number, h: number, mi = 0): number => new Date(2026, 10, d, h, mi).getTime()
const day = (d: number): number => new Date(2026, 10, d).getTime()
const dateOnly = (d: number): string => new Date(day(d)).toISOString()
const spans = DEFAULT_WORK_SPANS // 10:00–12:30 · 14:00–19:00

function task(id: string, p: Partial<OrgTask> = {}): OrgTask {
  return { id, title: id, state: 'TODO', tags: [], recurrence: null, createdAt: at(1, 0), source: { kind: 'manual' }, ...p } as OrgTask
}
const cardsOf = (ts: OrgTask[]): Card[] => ts.filter((t) => !t.scheduledEnd).map((t) => makeCard(t, realPosOf(t)))
const ctxOf = (ts: OrgTask[], nowMs?: number): LayCtx => ({
  spans,
  ...(nowMs !== undefined ? { nowMs } : {}),
  blocksOn: (d) => blockIvsOn(ts, d, blockCounts)
})
const byId = (ps: { id: string; patch: Record<string, unknown> }[]): Map<string, Record<string, unknown>> => new Map(ps.map((p) => [p.id, p.patch]))

describe('layColumn(显示)', () => {
  it('带钟点的当锚;只有日期的按 rank 填空,绕开锚和会议;显示顺序按开始时刻', () => {
    const ts = [
      task('pin', { scheduled: at(12, 10, 0), effortMin: 60, pinned: true }),
      task('a', { scheduled: dateOnly(12), effortMin: 90, rank: 1024 }),
      task('b', { scheduled: dateOnly(12), effortMin: 60, rank: 2048 }),
      task('meet', { scheduled: at(12, 14, 0), scheduledEnd: at(12, 14, 30) })
    ]
    const { items, slots } = layColumn(cardsOf(ts), day(12), ctxOf(ts))
    expect(items.map((c) => c.t.id)).toEqual(['pin', 'a', 'b'])
    expect(slots.get('pin')).toMatchObject({ anchor: true, segs: [[ms(12, 10), ms(12, 11)]] })
    // a 90m:11:00–12:30;b 60m:午休 + 会议之后 14:30–15:30
    expect(slots.get('a')?.segs).toEqual([[ms(12, 11), ms(12, 12, 30)]])
    expect(slots.get('b')?.segs).toEqual([[ms(12, 14, 30), ms(12, 15, 30)]])
  })

  it('跨天的续段先占第二天的开头', () => {
    const ts = [task('long', { scheduled: dateOnly(11), effortMin: 240, spanDays: 2 }), task('x', { scheduled: dateOnly(12), effortMin: 30 })]
    const { conts, slots } = layColumn(cardsOf(ts), day(12), ctxOf(ts))
    expect(conts.map((c) => c.t.id)).toEqual(['long'])
    expect(slots.get('long')?.segs).toEqual([[ms(12, 10), ms(12, 12)]])
    expect(slots.get('x')?.segs).toEqual([[ms(12, 12), ms(12, 12, 30)]])
  })
})

describe('restampColumn(拖动 / 按现在重排)', () => {
  it('拖未钉住的:整列未钉住的按看见的先后重写钟点(§7.4-2);钉住的不写钟点', () => {
    const ts = [
      task('old', { scheduled: at(12, 15, 0), effortMin: 60, rank: 1024 }),
      task('pin', { scheduled: at(12, 11, 0), effortMin: 60, pinned: true }),
      task('new', { scheduled: dateOnly(10), effortMin: 30 })
    ]
    const cards = cardsOf(ts)
    const ctx = ctxOf(ts)
    const col = layColumn(cards, day(12), ctx) // 显示:pin 11:00, old 15:00
    const moved = cards.find((c) => c.t.id === 'new') as Card
    const list = [{ ...moved, pos: { day: day(12), span: 1, rank: undefined } }, ...col.items]
    const out = byId(restampColumn({ day: day(12), conts: [], list, moved: 'new', ctx }).patches)
    expect(out.get('new')).toMatchObject({ scheduled: at(12, 10, 0) })
    // pin 是锚、在列表里经过它游标跳到 12:00 → old 12:00–12:30 · 14:00–14:30,写开始时刻
    expect(out.get('old')).toMatchObject({ scheduled: at(12, 12, 0) })
    expect(out.get('pin')).toBeUndefined()
  })

  it('拖钉住的:钟点 = 落点前一条的结束,仍钉住(不写 pinned)(§7.4-1)', () => {
    const ts = [task('a', { scheduled: at(12, 10, 0), effortMin: 120 }), task('p', { scheduled: at(12, 16, 0), effortMin: 60, pinned: true })]
    const cards = cardsOf(ts)
    const ctx = ctxOf(ts)
    const [a, p] = cards as [Card, Card]
    const list = [a, { ...p, pos: { day: day(12), span: 1, rank: undefined } }]
    const out = byId(restampColumn({ day: day(12), conts: [], list, moved: 'p', ctx }).patches)
    expect(out.get('p')).toMatchObject({ scheduled: at(12, 12, 0) })
    expect(out.get('p')).not.toHaveProperty('pinned')
  })

  it('按现在重排今天:从此刻往后;过了钟点没做完的未钉住那条排到最前', () => {
    const ts = [task('stale', { scheduled: at(12, 10, 0), effortMin: 30 }), task('d', { scheduled: dateOnly(12), effortMin: 30 })]
    const ctx = ctxOf(ts, ms(12, 15, 2))
    const col = layColumn(cardsOf(ts), day(12), ctx)
    const out = byId(restampColumn({ day: day(12), conts: col.conts, list: col.items, ctx }).patches)
    expect(out.get('stale')).toMatchObject({ scheduled: at(12, 15, 5) })
    expect(out.get('d')).toMatchObject({ scheduled: at(12, 15, 35) })
  })

  it('锁死的(重复)什么都不碰', () => {
    const ts = [task('r', { scheduled: dateOnly(12), effortMin: 60, rank: 7, recurrence: { kind: 'daily' } as unknown as OrgTask['recurrence'] })]
    const col = layColumn(cardsOf(ts), day(12), ctxOf(ts))
    expect(restampColumn({ day: day(12), conts: [], list: col.items, ctx: ctxOf(ts) }).patches).toEqual([])
  })
})

describe('clockLabel', () => {
  const slot = (a: number, b: number, anchor: boolean) => ({ segs: [[a, b]] as [number, number][], over: false, anchor })
  it('锚照写;没钉住且过了钟点 → 原定;钉住的过了也不警示', () => {
    const t = task('x')
    const pos = { day: day(12), span: 1, rank: undefined, at: ms(12, 10) }
    expect(clockLabel({ t, pos, pin: false }, slot(ms(12, 10), ms(12, 11), true), false, ms(12, 9), false)?.text).toBe('10:00–11:00')
    expect(clockLabel({ t, pos, pin: false }, slot(ms(12, 10), ms(12, 11), true), false, ms(12, 12), false)).toMatchObject({ text: '原定 10:00', warn: true })
    expect(clockLabel({ t, pos, pin: true }, slot(ms(12, 10), ms(12, 11), true), false, ms(12, 12), false)?.warn).toBeUndefined()
  })
  it('估计的带 ≈;超出;过去那天只有日期的不估', () => {
    const t = task('y')
    const pos = { day: day(12), span: 1, rank: undefined }
    expect(clockLabel({ t, pos, pin: false }, slot(ms(12, 14), ms(12, 15), false), false, 0, false)?.text).toBe('≈ 14:00–15:00')
    expect(clockLabel({ t, pos, pin: false }, { segs: [], over: true, anchor: false }, false, 0, false)?.text).toBe('超出')
    expect(clockLabel({ t, pos, pin: false }, slot(ms(12, 14), ms(12, 15), false), true, 0, false)).toBeNull()
  })
})

describe('draftPatches(应用 AI 草案)', () => {
  const opts = { spans, doneStates: ['DONE'], at: '2026-11-09T08:00:00.000Z' }
  it('模型排的写钟点 + rank;📌 带钟点的当锚不动;📌 只有日期的也给钟点;拖过的 📌 按新位置算', () => {
    const tasks = [
      task('k', { scheduled: at(10, 10, 30), effortMin: 60 }),
      task('s', { scheduled: at(11, 15), effortMin: 60 }),
      task('f', { scheduled: dateOnly(11), effortMin: 60 }),
      task('ai', { scheduled: at(10, 9), effortMin: 60 })
    ]
    const draft: BoardDraft = {
      status: 'ready',
      days: [day(10), day(11), day(12)],
      pos: new Map([
        ['k', { day: day(12), span: 1, ord: 0, moved: true }],
        ['s', { day: day(11), span: 1, ord: 0, fixed: true }],
        ['f', { day: day(11), span: 1, ord: 1, fixed: true }],
        ['ai', { day: day(12), span: 1, ord: 1 }]
      ]),
      reserve: new Map()
    }
    const out = byId(draftPatches(draft, tasks, opts))
    expect(out.get('k')).toEqual({ rank: 1024, scheduled: at(12, 10) })
    expect(out.get('s')).toBeUndefined()
    expect(out.get('f')).toEqual({ rank: 1024, scheduled: at(11, 10) })
    expect(out.get('ai')).toEqual({ rank: 2048, scheduled: at(12, 11) })
  })

  it('钉住的不在草案里,但占着时间;草案里的绕开它', () => {
    const tasks = [task('p', { scheduled: at(12, 10), effortMin: 60, pinned: true }), task('a', { effortMin: 60 })]
    const draft: BoardDraft = { status: 'ready', days: [day(12)], pos: new Map([['a', { day: day(12), span: 1, ord: 0 }]]), reserve: new Map() }
    expect(byId(draftPatches(draft, tasks, opts)).get('a')).toEqual({ rank: 1024, scheduled: at(12, 11) })
  })
})

// 用户 2026-11-09:「点『应用』之后,把 AI 理由存下来吧,我希望后续可以看到」。
describe('应用排期时留下 AI 理由(planNote)', () => {
  const AT = '2026-11-09T08:00:00.000Z'
  const mk = (pos: [string, { day: number; span: number; ord: number; why?: string; fixed?: boolean; moved?: boolean }][]): BoardDraft => ({
    status: 'ready',
    days: [day(10), day(11), day(12)],
    pos: new Map(pos),
    reserve: new Map()
  })

  it('模型排的、带理由的 → 写 { why, at, day(本地日期) };📌 不写', () => {
    const tasks = [task('a'), task('f', { scheduled: new Date(day(11)).toISOString() })]
    const out = new Map(
      draftPatches(mk([['a', { day: day(10), span: 1, ord: 0, why: ' 演练前要定稿 ' }], ['f', { day: day(11), span: 1, ord: 0, why: '钉住', fixed: true }]]), tasks, { spans, doneStates: ['DONE'], at: AT }).map(
        (x) => [x.id, x.patch]
      )
    )
    expect(out.get('a')?.['planNote']).toEqual({ why: '演练前要定稿', at: AT, day: '2026-11-10' })
    expect(out.get('f')).not.toHaveProperty('planNote')
  })

  it('人在草案上亲手挪过的不写(理由说的是模型排的那天);旧理由一并清掉', () => {
    const old = { why: '上一次的', at: '2026-11-01T00:00:00.000Z', day: '2026-11-03' }
    const tasks = [task('m', { planNote: old }), task('n', { planNote: old, scheduled: new Date(day(11)).toISOString() })]
    const out = new Map(
      draftPatches(mk([['m', { day: day(12), span: 1, ord: 0, why: '模型的理由', moved: true }], ['n', { day: -1, span: 1, ord: 0, moved: true }]]), tasks, { spans, doneStates: ['DONE'], at: AT }).map(
        (x) => [x.id, x.patch]
      )
    )
    expect(out.get('m')?.['planNote']).toBeNull()
    expect(out.get('n')).toEqual({ scheduled: null, spanDays: null, rank: null, planNote: null })
  })

  it('同一条理由、同一天已经存着 → 不重写(不然每次应用都给每条记一笔改动)', () => {
    const tasks = [task('s', { scheduled: at(10, 10), rank: 1024, planNote: { why: '同一句', at: '2026-11-08T00:00:00.000Z', day: '2026-11-10' } })]
    expect(draftPatches(mk([['s', { day: day(10), span: 1, ord: 0, why: '同一句' }]]), tasks, { spans, doneStates: ['DONE'], at: AT })).toEqual([])
  })
})

describe('doneOnDay(看板「显示已完成」)', () => {
  const WFD = ['DONE', 'CANCELLED']
  it('只认 scheduled 落在这天的已完成;跨天只在第一天;会议、回收站、没完成的都不算;按 rank 排', () => {
    const tasks = [
      task('b', { state: 'DONE', scheduled: new Date(day(10)).toISOString(), rank: 2048 }),
      task('a', { state: 'DONE', scheduled: at(10, 15), rank: 1024 }),
      task('open', { scheduled: new Date(day(10)).toISOString() }),
      task('span', { state: 'DONE', scheduled: new Date(day(9)).toISOString(), spanDays: 3 }),
      task('meet', { state: 'DONE', scheduled: at(10, 10), scheduledEnd: at(10, 11) }),
      task('trash', { state: 'DONE', scheduled: new Date(day(10)).toISOString(), deletedAt: at(10, 12) }),
      task('closedToday', { state: 'DONE', scheduled: new Date(day(3)).toISOString(), closedAt: at(10, 9) })
    ]
    expect(doneOnDay(tasks, WFD, day(10)).map((t) => t.id)).toEqual(['a', 'b'])
    expect(doneOnDay(tasks, WFD, day(9)).map((t) => t.id)).toEqual(['span'])
    expect(doneOnDay(tasks, [], day(10))).toEqual([])
  })
})
