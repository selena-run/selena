// @vitest-environment jsdom
//
// 待办页右侧的时间栏(activity-timecol.tsx)。
//
// 纯函数钉形状(块怎么切、撞了怎么并排、轴多长);组件真渲染、mock `window.api.activity`,钉的是
// **落出去的 decision 形状**和人看得到的字 —— 点块 → 浮层 → 确认/改/新建/丢掉、拖起一块、
// 「按秘书猜的确认」。还有成本那条:画块只读 `timeline(day)`,**不点就不调 `reconcile`(模型)**。
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ActivityTimelineView, ReconcileApplyResult, ReconcileCard, ReconcileSegment, ReconcileSlot } from '../../shared/activity'
import type { ClockEntry, OrgTask, TasksSnapshot } from '../../shared/tasks'

vi.useFakeTimers({ toFake: ['Date'] })
vi.setSystemTime(new Date(2026, 9, 27, 12, 0, 0))
afterAll(() => {
  vi.useRealTimers()
})
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
const {
  TimeColumn,
  ledgerBlocks,
  packColumns,
  axisRange,
  axisScale,
  fitPpm,
  workRange,
  PPM,
  clockedMinutes,
  guessDecisions,
  clusterSlots,
  offLabel,
  SEG_MIME,
  viaLabel,
  ignoredLabel
} = await import('./activity-timecol')
const { _resetPendingForTest } = await import('./activity-pending')

const DAY = '2026-10-26'
const at = (h: number, m: number, d = 26): string => new Date(2026, 9, d, h, m).toISOString()
const ms = (h: number, m: number, d = 26): number => new Date(2026, 9, d, h, m).getTime()
const NOW = new Date(2026, 9, 27, 12, 0).getTime()

const task = (id: string, title: string, over: Partial<OrgTask> = {}): OrgTask => ({
  id,
  title,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  source: { kind: 'manual' },
  ...over
})
const TASKS = [task('t1', '巡检 nginx'), task('t2', '写周报'), task('t3', '整理 LSP 方案'), task('tdone', '早办完了', { state: 'DONE' })]
const clock = (id: string, taskId: string, start: string, end: string | null, over: Partial<ClockEntry> = {}): ClockEntry => ({ id, taskId, start, end, ...over })
const snap = (over: Partial<TasksSnapshot> = {}): TasksSnapshot => ({
  version: 2,
  tasks: TASKS,
  clocks: [],
  workflow: { active: ['TODO'], done: ['DONE', 'CANCELLED'] },
  ...over
})

const seg = (id: string, over: Partial<ReconcileSegment>): ReconcileSegment => ({
  id,
  start: at(14, 5),
  end: at(14, 50),
  minutes: 45,
  context: { kind: 'app', app: 'Xcode' },
  titles: [],
  lark: [],
  suggestion: null,
  ...over
})
/** A:selena 段,绑定来源。B:selena 段,秘书猜的。C:浏览器,没建议。D:IM,没建议。 */
const SEGS: ReconcileSegment[] = [
  seg('A', { context: { kind: 'selena', projectId: 'p1', projectName: 'selena' }, suggestion: { taskId: 't1', by: 'binding' } }),
  seg('B', { start: at(15, 0), end: at(15, 30), minutes: 30, context: { kind: 'selena', projectId: 'p2' }, suggestion: { taskId: 't2', by: 'model' } }),
  seg('C', {
    start: at(16, 0),
    end: at(16, 20),
    minutes: 20,
    context: { kind: 'browser', app: 'Chrome', host: 'grafana.example.com' },
    titles: ['nginx 5xx 面板', 'upstream 延迟']
  }),
  seg('D', {
    start: at(17, 0),
    end: at(17, 10),
    minutes: 10,
    context: { kind: 'im', label: '某某 IM' },
    lark: [
      { at: at(17, 2), kind: 'msg', label: '张三' },
      { at: at(17, 6), kind: 'doc', label: 'Q4 规划' }
    ]
  })
]
const slotOf = (s: ReconcileSegment): ReconcileSlot => ({
  id: s.id,
  start: s.start,
  end: s.end,
  minutes: s.minutes,
  context: s.context,
  titles: s.titles,
  ...(s.drop ? { drop: s.drop } : {})
})
const SLOTS = SEGS.map(slotOf)

/** 默认工作时间:10:00–12:30、14:00–19:00。 */
const SPANS = [
  { start: 600, end: 750 },
  { start: 840, end: 1140 }
]
const RULE_DROP = { by: 'rule' as const, why: '下班后离开电脑' }
/** 下班后零散的三段:E1 离开(规则建议丢)、E2 IM、E3 离开(规则建议丢)。两两隔 < 1 小时。 */
const EVE: ReconcileSegment[] = [
  seg('E1', { start: at(19, 10), end: at(19, 20), minutes: 10, context: { kind: 'away' }, drop: RULE_DROP }),
  seg('E2', { start: at(19, 40), end: at(19, 50), minutes: 10, context: { kind: 'im' } }),
  seg('E3', { start: at(20, 30), end: at(20, 35), minutes: 5, context: { kind: 'away' }, drop: RULE_DROP })
]
const EVE_SLOTS = EVE.map(slotOf)

// ── 纯函数 ──────────────────────────────────────────────────────────────────

describe('ledgerBlocks', () => {
  const done = new Set(['DONE', 'CANCELLED'])
  it('关上的钟 = clock,开着的 = run(收到 now),会议待办的钟 = meet;跨天的截到这一天', () => {
    const meet = task('m1', '周会', { source: { kind: 'feishu-calendar' } as OrgTask['source'], mirror: { event: true } })
    const b = ledgerBlocks(
      '2026-10-27',
      [
        clock('c1', 't1', at(23, 30, 26), at(0, 30, 27)),
        clock('c2', 'm1', at(9, 0, 27), at(9, 30, 27), { origin: 'meeting' }),
        clock('c3', 't2', at(11, 0, 27), null)
      ],
      [...TASKS, meet],
      [],
      done,
      NOW
    )
    expect(b.map((x) => [x.kind, x.taskId])).toEqual([
      ['clock', 't1'],
      ['meet', 'm1'],
      ['run', 't2']
    ])
    expect(b[0].start).toBe(ms(0, 0, 27))
    expect(b[0].end).toBe(ms(0, 30, 27))
    expect(b[1].origin).toBe('meeting')
    expect(b[2].end).toBe(NOW)
  })
  it('待对账的段 = pend,带着 slot', () => {
    const b = ledgerBlocks(DAY, [], TASKS, SLOTS, done, NOW)
    expect(b.map((x) => x.kind)).toEqual(['pend', 'pend', 'pend', 'pend'])
    expect(b[0].slot?.id).toBe('A')
  })
  it('计划:带钟点的时间盒只画 now 之后的部分;不到 5 分钟、办完的、只有日期的都不画', () => {
    const tasks = [
      task('p1', '下午评审', { scheduled: at(11, 0, 27), scheduledEnd: at(13, 0, 27) }),
      task('p2', '太短', { scheduled: at(12, 0, 27), scheduledEnd: at(12, 3, 27) }),
      task('p3', '办完了', { state: 'DONE', scheduled: at(14, 0, 27), scheduledEnd: at(15, 0, 27) }),
      task('p4', '过去了', { scheduled: at(9, 0, 27), scheduledEnd: at(10, 0, 27) })
    ]
    const b = ledgerBlocks('2026-10-27', [], tasks, [], done, NOW)
    expect(b.map((x) => [x.kind, x.taskId])).toEqual([['plan', 'p1']])
    expect(b[0].start).toBe(NOW)
    expect(b[0].end).toBe(ms(13, 0, 27))
  })
  it('删掉的待办的钟照画,标题写明', () => {
    const b = ledgerBlocks(DAY, [clock('c', 'gone', at(9, 0), at(9, 30))], TASKS, [], done, NOW)
    expect(b[0].title).toBe('(已删除的待办)')
  })
})

describe('packColumns', () => {
  const blk = (s: number, e: number) => ({ kind: 'clock' as const, start: s, end: e, col: 0, cols: 1 })
  it('撞在一起的并排,一簇共享列数;不挨着的另起一簇', () => {
    const r = packColumns([blk(0, 10), blk(5, 15), blk(20, 30)])
    expect(r.map((b) => [b.col, b.cols])).toEqual([
      [0, 2],
      [1, 2],
      [0, 1]
    ])
  })
  it('前一列空出来了就复用,不无限加列', () => {
    const r = packColumns([blk(0, 20), blk(2, 6), blk(8, 12)])
    expect(r.map((b) => [b.col, b.cols])).toEqual([
      [0, 2],
      [1, 2],
      [1, 2]
    ])
  })
})

describe('axisRange', () => {
  const h = (ms: number): number => new Date(ms).getHours()
  it('至少 09–18', () => {
    const r = axisRange(DAY, [], NOW)
    expect([h(r.from), h(r.to)]).toEqual([9, 18])
  })
  it('更早/更晚的东西按整点往外顶', () => {
    const r = axisRange(DAY, [{ start: ms(7, 20), end: ms(8, 0) }, { start: ms(20, 10), end: ms(20, 40) }], NOW)
    expect([h(r.from), h(r.to)]).toEqual([7, 21])
  })
  it('今天至少顶到此刻;截在这一天以内', () => {
    const late = new Date(2026, 9, 27, 22, 30).getTime()
    const r = axisRange('2026-10-27', [], late)
    expect(h(r.to)).toBe(23)
    const r2 = axisRange(DAY, [{ start: ms(22, 0), end: ms(1, 0, 27) }], NOW)
    expect(r2.to).toBe(ms(0, 0, 27))
  })
})

describe('workRange / axisScale / fitPpm(工作时间铺满一屏,两头折起来)', () => {
  const SPANS = [
    { start: 600, end: 750 },
    { start: 840, end: 1140 }
  ]
  const H = 3_600_000
  it('工作时间段 → 按整点往外取;没有段 → 09–18', () => {
    const w = workRange(DAY, SPANS)
    expect([w.from, w.to]).toEqual([ms(10, 0), ms(19, 0)])
    const w2 = workRange(DAY, [{ start: 570, end: 1110 }])
    expect([w2.from, w2.to]).toEqual([ms(9, 0), ms(19, 0)])
    expect(workRange(DAY, [])).toEqual({ from: ms(9, 0), to: ms(18, 0) })
  })
  it('axisRange 以工作时间为底,不再硬给 09:00', () => {
    const r = axisRange(DAY, [], NOW, workRange(DAY, SPANS))
    expect([r.from, r.to]).toEqual([ms(10, 0), ms(19, 0)])
  })
  it('00:00 起有东西:前面 10h 折成一条,工作时间按 ppm,钟点只标折段两头', () => {
    const full = { from: ms(0, 0), to: ms(19, 0) }
    const s = axisScale(full, workRange(DAY, SPANS), 1, false)
    expect(s.foldable).toBe(true)
    expect(s.folds).toEqual([{ from: ms(0, 0), to: ms(10, 0), top: 0, h: 48 }])
    expect(s.height).toBe(48 + 9 * 60)
    expect(s.px(ms(10, 0))).toBe(48)
    expect(s.px(ms(5, 0))).toBe(24)
    expect(s.px(ms(12, 30))).toBe(48 + 150)
    expect(s.ticks[0]).toBe(ms(0, 0))
    expect(s.ticks[1]).toBe(ms(10, 0))
    expect(s.ticks.length).toBe(2 + 9)
  })
  it('展开全天:不折,工作时间那段比例不变', () => {
    const full = { from: ms(0, 0), to: ms(19, 0) }
    const s = axisScale(full, workRange(DAY, SPANS), 1, true)
    expect(s.folds).toEqual([])
    expect(s.foldable).toBe(true)
    expect(s.px(ms(12, 30)) - s.px(ms(10, 0))).toBe(150)
    expect(s.ticks.length).toBe(20)
  })
  it('多出来不到 2h 不折,并进正常比例', () => {
    const s = axisScale({ from: ms(9, 0), to: ms(20, 0) }, workRange(DAY, SPANS), 1, false)
    expect(s.foldable).toBe(false)
    expect(s.folds).toEqual([])
    expect(s.height).toBe(11 * 60)
  })
  it('晚上的尾巴也折(今天顶到此刻 23:00)', () => {
    const s = axisScale({ from: ms(10, 0), to: ms(23, 0) }, workRange(DAY, SPANS), 1, false)
    expect(s.folds).toEqual([{ from: ms(19, 0), to: ms(23, 0), top: 540, h: 20 }])
    expect(s.px(ms(23, 0))).toBe(560)
  })
  it('fitPpm:工作时间铺满量到的高度(先扣折段),夹在上下限里;量不到回 PPM', () => {
    expect(fitPpm(48 + 540, 9 * H, 48)).toBe(1)
    expect(fitPpm(0, 9 * H, 0)).toBe(PPM)
    expect(fitPpm(100, 9 * H, 0)).toBe(0.6)
    expect(fitPpm(5000, 9 * H, 0)).toBe(2.4)
  })
})

describe('clockedMinutes / guessDecisions', () => {
  it('截到这一天,开着的按 now 收', () => {
    const clocks = [clock('a', 't1', at(23, 30, 25), at(0, 30)), clock('b', 't2', at(9, 0), at(9, 45)), clock('c', 't3', at(11, 0, 27), null)]
    expect(clockedMinutes(DAY, clocks, NOW)).toBe(30 + 45)
    expect(clockedMinutes('2026-10-27', clocks, NOW)).toBe(60)
  })
  it('只收猜了、而且猜的那件还没办完的', () => {
    const guesses = new Map(SEGS.map((s) => [s.id, s]))
    guesses.set('C', seg('C', { suggestion: { taskId: 'tdone', by: 'model' } }))
    expect(guessDecisions(SLOTS, guesses, new Set(['t1', 't2', 't3']))).toEqual([
      { segmentId: 'A', action: 'assign', taskId: 't1' },
      { segmentId: 'B', action: 'assign', taskId: 't2' }
    ])
  })
})

describe('clusterSlots / offLabel(下班后零散的段并成一块)', () => {
  const ids = (gs: ReconcileSlot[][]): string[][] => gs.map((g) => g.map((s) => s.id))
  it('工作时间外相邻、隔 ≤ 1 小时的并;工作时间里的一段一块', () => {
    expect(ids(clusterSlots([...SLOTS, ...EVE_SLOTS], SPANS, []))).toEqual([['A'], ['B'], ['C'], ['D'], ['E1', 'E2', 'E3']])
  })
  it('隔超过 1 小时断开', () => {
    const late = slotOf(seg('E4', { start: at(21, 40), end: at(21, 50), minutes: 10, context: { kind: 'away' } }))
    expect(ids(clusterSlots([...EVE_SLOTS, late], SPANS, []))).toEqual([['E1', 'E2', 'E3'], ['E4']])
  })
  it('中间隔着一块钟就断开 —— 并起来会把那块钟盖住', () => {
    expect(ids(clusterSlots(EVE_SLOTS, SPANS, [{ start: ms(19, 55), end: ms(20, 10) }]))).toEqual([['E1', 'E2'], ['E3']])
  })
  it('没有工作时间(没设)⇒ 谁也不并', () => {
    expect(ids(clusterSlots(EVE_SLOTS, [], []))).toEqual([['E1'], ['E2'], ['E3']])
  })
  it('跨下班线那一段(大半在里面)不并进下班后那块', () => {
    const edge = slotOf(seg('X', { start: at(18, 20), end: at(19, 5), minutes: 45 }))
    expect(ids(clusterSlots([edge, ...EVE_SLOTS], SPANS, []))).toEqual([['X'], ['E1', 'E2', 'E3']])
  })
  it('offLabel:下班后 / 上班前 / 夜里 / 午饭那种夹在中间的叫工作时间外', () => {
    expect(offLabel(EVE_SLOTS, SPANS)).toBe('下班后')
    expect(offLabel([slotOf(seg('m', { start: at(8, 0), end: at(8, 30), minutes: 30 }))], SPANS)).toBe('上班前')
    expect(offLabel([slotOf(seg('n', { start: at(22, 30), end: at(23, 30), minutes: 60 }))], SPANS)).toBe('夜里')
    expect(offLabel([slotOf(seg('l', { start: at(12, 40), end: at(13, 30), minutes: 50 }))], SPANS)).toBe('工作时间外')
  })
  it('guessDecisions:建议丢掉的(规则自带 / 秘书说的)进这一批成 drop;猜了算给谁的优先', () => {
    const guesses = new Map<string, ReconcileSegment>([
      ['E2', seg('E2', { drop: { by: 'model', why: '助理看着不像工作' } })],
      ['E3', seg('E3', { suggestion: { taskId: 't1', by: 'model' }, drop: RULE_DROP })]
    ])
    // E1 没猜过 ⇒ 用 slot 上的规则 drop;E2 秘书说丢;E3 猜了 t1 ⇒ 算给 t1
    expect(guessDecisions(EVE_SLOTS, guesses, new Set(['t1']))).toEqual([
      { segmentId: 'E1', action: 'drop' },
      { segmentId: 'E2', action: 'drop' },
      { segmentId: 'E3', action: 'assign', taskId: 't1' }
    ])
  })
})

// ── 组件 ────────────────────────────────────────────────────────────────────

type Api = {
  timeline: ReturnType<typeof vi.fn>
  reconcile: ReturnType<typeof vi.fn>
  apply: ReturnType<typeof vi.fn>
  pending: ReturnType<typeof vi.fn>
  onPendingChanged: ReturnType<typeof vi.fn>
  undo: ReturnType<typeof vi.fn>
  editClock: ReturnType<typeof vi.fn>
}
let api: Api
let host: HTMLDivElement
let root: Root
const VIEW = (day: string): ActivityTimelineView => ({
  day,
  runs: [{ start: at(14, 0), end: at(15, 0), minutes: 60, kind: 'selena', label: 'selena', titles: [] }],
  totals: { selena: 60 },
  pending: { segments: 4, minutes: 105 },
  slots: day === DAY ? viewSlots : [],
  ...(day === DAY && viewIgnored.length ? { ignored: viewIgnored } : {})
})
let viewSlots: ReconcileSlot[] = SLOTS
let viewIgnored: Array<{ start: string; end: string }> = []
function install(card: ReconcileCard = { day: DAY, segments: SEGS }): void {
  api = {
    timeline: vi.fn(async (day: string) => VIEW(day)),
    reconcile: vi.fn(async () => card),
    apply: vi.fn(async (): Promise<ReconcileApplyResult> => ({ applied: 1, failed: [] })),
    pending: vi.fn(async () => [{ day: DAY, segments: 4, minutes: 105 }]),
    onPendingChanged: vi.fn(() => () => {}),
    undo: vi.fn(async () => ({ ok: true, failed: [] })),
    editClock: vi.fn(async () => ({ ok: true }))
  }
  ;(window as unknown as { api: unknown }).api = { platform: 'darwin', activity: api }
}
const flush = async (): Promise<void> => {
  await act(async () => {})
}
const cb = {
  onDay: vi.fn(),
  onLinkTask: vi.fn(),
  onFocusTask: vi.fn(),
  onDragSlot: vi.fn(),
  onToast: vi.fn()
}
async function render(s: TasksSnapshot = snap(), day = DAY, workSpans: typeof SPANS = []): Promise<void> {
  act(() =>
    root.render(
      <TimeColumn
        active
        snapshot={s}
        day={day}
        workSpans={workSpans}
        totals={{ from: at(0, 0), to: at(23, 59), label: '昨天' }}
        projects={[]}
        linkedTask={null}
        {...cb}
      />
    )
  )
  await flush()
  await flush()
}
const $ = <T extends Element = HTMLElement>(sel: string, in_: ParentNode = document): T | null => in_.querySelector<T>(sel)
const block = (id: string): HTMLButtonElement => {
  const el = $<HTMLButtonElement>(`.tc-b.is-pend[data-slot="${id}"]`)
  if (!el) throw new Error(`轴上没有段 ${id}`)
  return el
}
const pop = (): HTMLElement => {
  const el = $('.tc-pop')
  if (!el) throw new Error('浮层没开')
  return el
}
const btn = (label: RegExp, in_: ParentNode = document): HTMLButtonElement => {
  const b = [...in_.querySelectorAll('button')].find((x) => label.test(x.getAttribute('aria-label') ?? x.textContent ?? ''))
  if (!b) throw new Error(`找不到按钮 ${label}`)
  return b
}
const click = async (el: HTMLElement): Promise<void> => {
  act(() => el.click())
  await flush()
  await flush()
}
function type(input: HTMLInputElement, value: string): void {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  act(() => {
    set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const key = (el: HTMLElement, k: string): void => {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
  })
}

beforeEach(() => {
  _resetPendingForTest()
  viewSlots = SLOTS
  viewIgnored = []
  for (const f of Object.values(cb)) f.mockReset()
  install()
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('时间栏', () => {
  it('画块只读 timeline(day),不调模型;每段一块,摘要写着段数和时长', async () => {
    await render()
    expect(api.timeline).toHaveBeenCalledWith(DAY)
    expect(api.reconcile).not.toHaveBeenCalled()
    expect([...document.querySelectorAll<HTMLElement>('.tc-b.is-pend')].map((b) => b.dataset.slot)).toEqual(['A', 'B', 'C', 'D'])
    expect($('.tc-sum')?.textContent).toContain('待对账 4 段 · 1 小时 45 分')
    expect(block('A').getAttribute('aria-label')).toBe('待对账 14:05–14:50,45 分钟,selena')
  })

  it('桥不存在 ⇒ 只画钟,不炸', async () => {
    ;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
    await render(snap({ clocks: [clock('c', 't1', at(9, 0), at(10, 0))] }))
    expect(document.querySelectorAll('.tc-b.is-clock')).toHaveLength(1)
    expect(document.querySelectorAll('.tc-b.is-pend')).toHaveLength(0)
  })

  it('钟块:悬停点亮清单那一行,点一下把光标挪过去', async () => {
    await render(snap({ clocks: [clock('c', 't1', at(9, 0), at(10, 0))] }))
    const b = $<HTMLButtonElement>('.tc-b.is-clock')!
    act(() => {
      b.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(cb.onLinkTask).toHaveBeenCalledWith('t1')
    await click(b)
    expect(cb.onFocusTask).toHaveBeenCalledWith('t1', expect.any(HTMLElement))
  })

  it('翻天按钮给出前后一天', async () => {
    await render()
    await click(btn(/^前一天$/))
    expect(cb.onDay).toHaveBeenLastCalledWith('2026-10-25')
    await click(btn(/^后一天$/))
    expect(cb.onDay).toHaveBeenLastCalledWith('2026-10-27')
    await click(btn(/^回今天$/))
    expect(cb.onDay).toHaveBeenLastCalledWith('2026-10-27')
  })
})

describe('点开一块', () => {
  it('第一次点才调 reconcile(那一天);猜回来前写「秘书在看…」', async () => {
    let resolve: (c: ReconcileCard) => void = () => {}
    api.reconcile.mockImplementationOnce(() => new Promise<ReconcileCard>((r) => (resolve = r)))
    await render()
    await click(block('B'))
    expect(api.reconcile).toHaveBeenCalledWith(DAY)
    expect($('.tc-pop-out', pop())?.textContent).toContain('助理在看')
    act(() => resolve({ day: DAY, segments: SEGS }))
    await flush()
    expect($('.tc-pop-out', pop())?.textContent).toBe('算给 写周报助理猜的')
    // 再点别的块不再调一次
    await click(block('C'))
    expect(api.reconcile).toHaveBeenCalledTimes(1)
  })

  it('已绑定的:确认 ⇒ assign 不带 bind,不出勾选项;落完收浮层、喊 toast、重读', async () => {
    await render()
    await click(block('A'))
    expect($('.tc-pop-out', pop())?.textContent).toBe('算给 巡检 nginx已绑定')
    expect($('.tc-pop-bind', pop())).toBeNull()
    const n = api.timeline.mock.calls.length
    await click(btn(/^确认/, pop()))
    expect(api.apply).toHaveBeenCalledWith(DAY, [{ segmentId: 'A', action: 'assign', taskId: 't1' }])
    expect(cb.onToast).toHaveBeenCalledWith('45 分钟算给了「巡检 nginx」')
    expect($('.tc-pop')).toBeNull()
    expect(api.timeline.mock.calls.length).toBeGreaterThan(n)
  })

  it('秘书猜的 selena 段:出勾选项默认不勾;勾上 ⇒ bind:true', async () => {
    await render()
    await click(block('B'))
    const box = $<HTMLInputElement>('.tc-pop-bind input', pop())
    expect(box?.checked).toBe(false)
    await click(box!)
    await click(btn(/^确认/, pop()))
    expect(api.apply).toHaveBeenCalledWith(DAY, [{ segmentId: 'B', action: 'assign', taskId: 't2', bind: true }])
  })

  it('没建议:确认是灰的;改 ⇒ 搜 + Enter 挑一件(办完的不在候选里)', async () => {
    await render()
    await click(block('C'))
    expect(btn(/^确认/, pop()).disabled).toBe(true)
    expect($('.tc-pop-out', pop())?.textContent).toContain('猜不出来')
    await click(btn(/^改/, pop()))
    const input = $<HTMLInputElement>('.tv-rc-pick__input', pop())!
    expect(document.activeElement).toBe(input)
    expect([...pop().querySelectorAll('.tv-rc-pick__opt')].map((o) => o.textContent)).not.toContain('早办完了')
    type(input, 'LSP')
    key(input, 'Enter')
    await flush()
    expect(api.apply).toHaveBeenCalledWith(DAY, [{ segmentId: 'C', action: 'assign', taskId: 't3' }])
    expect(cb.onToast).toHaveBeenCalledWith('20 分钟算给了「整理 LSP 方案」')
  })

  it('改:这天开完的会(到点自动 DONE)能挑,按标签「会议」也搜得到;别的天办完的仍不列', async () => {
    const meet = task('m1', '对下进度', { state: 'DONE', tags: ['会议'], scheduled: at(11, 0), closedAt: at(11, 15) })
    const old = task('m0', '上周的会', { state: 'DONE', tags: ['会议'], scheduled: at(11, 0, 19), closedAt: at(11, 30, 19) })
    const trashed = task('m2', '删掉的会', { state: 'DONE', tags: ['会议'], scheduled: at(10, 0), deletedAt: at(12, 0) })
    await render(snap({ tasks: [...TASKS, meet, old, trashed] }))
    await click(block('C'))
    await click(btn(/^改/, pop()))
    const input = $<HTMLInputElement>('.tv-rc-pick__input', pop())!
    const opts = (): (string | null)[] => [...pop().querySelectorAll('.tv-rc-pick__opt')].map((o) => o.textContent)
    type(input, '会议')
    expect(opts()).toEqual(['对下进度'])
    type(input, '进度')
    key(input, 'Enter')
    await flush()
    expect(api.apply).toHaveBeenCalledWith(DAY, [{ segmentId: 'C', action: 'assign', taskId: 'm1' }])
  })

  it('建议指向已办完的 ⇒ 当没建议', async () => {
    install({ day: DAY, segments: [seg('A', { suggestion: { taskId: 'tdone', by: 'model' } })] })
    await render()
    await click(block('A'))
    expect(btn(/^确认/, pop()).disabled).toBe(true)
  })

  it('新建:默认标题带上 IM 证据,可改;提交 { action: new }', async () => {
    await render()
    await click(block('D'))
    await click(btn(/^新建/, pop()))
    const input = $<HTMLInputElement>('.tc-pop-new input', pop())!
    expect(input.value).toBe('和 张三 沟通')
    expect(document.activeElement).toBe(input)
    type(input, ' Q4 规划对齐 ')
    await click(btn(/^建并记上$/, pop()))
    expect(api.apply).toHaveBeenCalledWith(DAY, [{ segmentId: 'D', action: 'new', title: 'Q4 规划对齐' }])
  })

  it('丢掉 ⇒ { action: drop }', async () => {
    await render()
    await click(block('C'))
    await click(btn(/^丢掉/, pop()))
    expect(api.apply).toHaveBeenCalledWith(DAY, [{ segmentId: 'C', action: 'drop' }])
    expect(cb.onToast).toHaveBeenCalledWith('16:00–16:20 这段不算了')
  })

  it('落账失败 ⇒ 浮层留着,就地写原因,不喊 toast', async () => {
    api.apply.mockResolvedValueOnce({ applied: 0, failed: [{ segmentId: 'A', reason: '和已有的钟重叠' }] })
    await render()
    await click(block('A'))
    await click(btn(/^确认/, pop()))
    expect($('[role="alert"]', pop())?.textContent).toBe('没落上:和已有的钟重叠')
    expect(cb.onToast).not.toHaveBeenCalled()
  })

  it('模型没猜成 ⇒ 浮层照样能挑;摘要那颗按钮变「再试一次」', async () => {
    api.reconcile.mockRejectedValueOnce(new Error('模型超时'))
    await render()
    await click(block('C'))
    expect($('.tc-pop-out', pop())?.textContent).toContain('助理没猜成')
    expect(btn(/没猜成,再试一次/).disabled).toBe(false)
  })
})

describe('批量与拖', () => {
  const bulkPop = (): HTMLElement => {
    const el = $('.tc-bulk')
    if (!el) throw new Error('核对浮层没开')
    return el
  }
  const rowsText = (): string[] => [...bulkPop().querySelectorAll('.tc-bulk-list > li')].map((li) => li.textContent?.replace(/\s+/g, ' ').trim() ?? '')

  it('让秘书猜 ⇒「核对秘书猜的 2 段」⇒ 先列出来、不落账;「全部记上」才一次落 A、B', async () => {
    await render()
    await click(btn(/^让助理猜$/))
    await click(btn(/^核对助理猜的 2 段$/))
    // 点开只是看:一行一段,时间 · 分钟 · 来源 → 算给谁
    expect(api.apply).not.toHaveBeenCalled()
    const rows = rowsText()
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('14:05–14:50')
    expect(rows[0]).toContain('→ 巡检 nginx')
    expect(rows[1]).toContain('15:00–15:30')
    expect(rows[1]).toContain('→ 写周报')
    // 没进这一批的 C、D 说出来,不然 4 段只列 2 段读着像漏了
    expect(bulkPop().textContent).toContain('另外 2 段')
    await click(btn(/^全部记上/, bulkPop()))
    expect(api.apply).toHaveBeenCalledWith(DAY, [
      { segmentId: 'A', action: 'assign', taskId: 't1' },
      { segmentId: 'B', action: 'assign', taskId: 't2' }
    ])
    expect($('.tc-bulk')).toBeNull()
  })

  it('取消勾选一段 ⇒ 只落勾着的;全取消 ⇒ 按钮不能点', async () => {
    await render()
    await click(btn(/^让助理猜$/))
    await click(btn(/^核对助理猜的 2 段$/))
    const boxes = (): HTMLInputElement[] => [...bulkPop().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    await click(boxes()[0])
    expect(btn(/^记上勾着的 1 段/, bulkPop()).disabled).toBe(false)
    await click(boxes()[1])
    expect(btn(/^记上勾着的 0 段/, bulkPop()).disabled).toBe(true)
    await click(boxes()[1])
    await click(btn(/^记上勾着的 1 段/, bulkPop()))
    expect(api.apply).toHaveBeenCalledWith(DAY, [{ segmentId: 'B', action: 'assign', taskId: 't2' }])
  })

  it('悬停浮层里一行 ⇒ 轴上那一块亮(只亮那一块),移出列表就灭', async () => {
    await render()
    await click(btn(/^让助理猜$/))
    await click(btn(/^核对助理猜的 2 段$/))
    const li = bulkPop().querySelector<HTMLElement>('li[data-slot="B"]')
    if (!li) throw new Error('没有 B 那一行')
    act(() => {
      li.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    await flush()
    expect(block('B').classList.contains('is-hot')).toBe(true)
    expect(block('A').classList.contains('is-hot')).toBe(false)
    act(() => {
      bulkPop().querySelector('.tc-bulk-list')?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
    })
    await flush()
    expect(block('B').classList.contains('is-hot')).toBe(false)
  })

  it('拖起一块:dataTransfer 带着这一段,告诉清单拖的是哪一段;放下喊 null', async () => {
    await render()
    const setData = vi.fn()
    const ev = new Event('dragstart', { bubbles: true })
    Object.defineProperty(ev, 'dataTransfer', { value: { setData, effectAllowed: '' } })
    act(() => {
      block('B').dispatchEvent(ev)
    })
    expect(setData).toHaveBeenCalledWith(SEG_MIME, JSON.stringify({ day: DAY, id: 'B' }))
    expect(cb.onDragSlot).toHaveBeenLastCalledWith({ day: DAY, slot: SLOTS[1] })
    act(() => {
      block('B').dispatchEvent(new Event('dragend', { bubbles: true }))
    })
    expect(cb.onDragSlot).toHaveBeenLastCalledWith(null)
  })
})

describe('丢掉的建议 / 并块 / 改已记的', () => {
  const UNDO = { removeClocks: [], unignore: [{ day: DAY, start: at(19, 10), end: at(19, 20) }], trashTasks: [] }

  it('规则建议丢掉的段:块上写「建议丢掉」,浮层主按钮是「确认丢掉」⇒ drop;toast 带撤销,点了调 undo', async () => {
    viewSlots = [slotOf(EVE[0])]
    install({ day: DAY, segments: [EVE[0]] })
    api.apply.mockResolvedValueOnce({ applied: 1, failed: [], undo: UNDO })
    await render()
    // 10 分钟的块画不下字,提示走 aria / title
    expect(block('E1').getAttribute('aria-label')).toBe('待对账 19:10–19:20,10 分钟,离开电脑,建议丢掉(下班后离开电脑)')
    await click(block('E1'))
    expect($('.tc-pop-out', pop())?.textContent).toContain('建议丢掉')
    expect($('.tc-pop-out', pop())?.textContent).toContain('下班后离开电脑')
    // 主按钮已经是丢掉,不再单出一颗「丢掉」
    expect(() => btn(/^丢掉/, pop())).toThrow()
    expect(btn(/^确认:丢掉\(下班后离开电脑\)$/, pop()).textContent).toBe('确认丢掉')
    await click(btn(/^确认:丢掉/, pop()))
    expect(api.apply).toHaveBeenCalledWith(DAY, [{ segmentId: 'E1', action: 'drop' }])
    expect(cb.onToast).toHaveBeenCalledWith('19:10–19:20 这段不算了', expect.any(Function))
    const undo = cb.onToast.mock.calls[0][1] as () => Promise<unknown>
    await act(async () => {
      await undo()
    })
    await flush()
    expect(api.undo).toHaveBeenCalledWith(UNDO)
    expect(cb.onToast).toHaveBeenLastCalledWith('撤回了')
  })

  it('下班后三段并成一块:aria 写段数、合计和「其中 2 段建议丢掉」;点开逐行列出,整块丢掉 ⇒ 三条 drop 一次落', async () => {
    viewSlots = [...SLOTS, ...EVE_SLOTS]
    install({ day: DAY, segments: [...SEGS, ...EVE] })
    api.apply.mockResolvedValueOnce({ applied: 3, failed: [] })
    await render(snap(), DAY, SPANS)
    const g = $<HTMLButtonElement>('.tc-b.is-group')!
    expect(g.dataset.group).toBe('E1 E2 E3')
    expect(g.getAttribute('aria-label')).toBe('待对账 下班后 3 段,19:10–20:35,共 25 分钟,其中 2 段建议丢掉')
    // 工作时间里的照旧一段一块
    expect(document.querySelectorAll('.tc-b.is-pend:not(.is-group)')).toHaveLength(4)
    await click(g)
    expect(api.reconcile).toHaveBeenCalledWith(DAY)
    const rows = [...pop().querySelectorAll('.tc-bulk-list > li')].map((li) => li.textContent?.replace(/\s+/g, ' ').trim())
    expect(rows).toHaveLength(3)
    expect(rows[0]).toContain('建议丢掉 · 下班后离开电脑')
    expect(rows[1]).toContain('—')
    await click(btn(/^整块丢掉$/, pop()))
    expect(api.apply).toHaveBeenCalledWith(DAY, [
      { segmentId: 'E1', action: 'drop' },
      { segmentId: 'E2', action: 'drop' },
      { segmentId: 'E3', action: 'drop' }
    ])
    expect(cb.onToast).toHaveBeenCalledWith('19:10–20:35 这 3 段不算了')
    expect($('.tc-pop')).toBeNull()
  })

  it('整块算给… ⇒ 挑一件,三段都 assign 给它', async () => {
    viewSlots = EVE_SLOTS
    install({ day: DAY, segments: EVE })
    api.apply.mockResolvedValueOnce({ applied: 3, failed: [] })
    await render(snap(), DAY, SPANS)
    await click($<HTMLButtonElement>('.tc-b.is-group')!)
    await click(btn(/^整块算给/, pop()))
    const input = $<HTMLInputElement>('.tv-rc-pick__input', pop())!
    type(input, '周报')
    key(input, 'Enter')
    await flush()
    expect(api.apply).toHaveBeenCalledWith(DAY, ['E1', 'E2', 'E3'].map((id) => ({ segmentId: id, action: 'assign', taskId: 't2' })))
    expect(cb.onToast).toHaveBeenCalledWith('25 分钟算给了「写周报」')
  })

  it('点并块里一行的时间 ⇒ 换成那一段自己的浮层', async () => {
    viewSlots = EVE_SLOTS
    install({ day: DAY, segments: EVE })
    await render(snap(), DAY, SPANS)
    await click($<HTMLButtonElement>('.tc-b.is-group')!)
    await click([...pop().querySelectorAll<HTMLButtonElement>('.tc-bulk-when')][1])
    expect($('.tc-bulk')).toBeNull()
    await click(btn(/^丢掉/, pop()))
    expect(api.apply).toHaveBeenCalledWith(DAY, [{ segmentId: 'E2', action: 'drop' }])
  })

  it('并块主按钮是照办:没去向的段勾不上,勾满了也不写「全部」;只落有去向的', async () => {
    viewSlots = EVE_SLOTS
    install({ day: DAY, segments: EVE })
    api.apply.mockResolvedValueOnce({ applied: 2, failed: [] })
    await render(snap(), DAY, SPANS)
    await click($<HTMLButtonElement>('.tc-b.is-group')!)
    const boxes = [...pop().querySelectorAll<HTMLInputElement>('.tc-bulk-list input[type="checkbox"]')]
    expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([
      [true, false],
      [false, true],
      [true, false]
    ])
    const primary = $<HTMLButtonElement>('.tc-act.is-primary', pop())!
    expect(primary.textContent).toBe('丢掉勾着的 2 段')
    await click(primary)
    expect(api.apply).toHaveBeenCalledWith(DAY, [
      { segmentId: 'E1', action: 'drop' },
      { segmentId: 'E3', action: 'drop' }
    ])
    expect(cb.onToast).toHaveBeenCalledWith('丢掉了 2 段')
  })

  it('并块里部分照办:秘书猜了 E2 ⇒ 全部照办;取消 E3 ⇒ 只落 E1 丢 + E2 算给', async () => {
    const guessed = EVE.map((s) => (s.id === 'E2' ? { ...s, suggestion: { taskId: 't2', by: 'model' as const } } : s))
    viewSlots = EVE_SLOTS
    install({ day: DAY, segments: guessed })
    api.apply.mockResolvedValueOnce({ applied: 2, failed: [] })
    await render(snap(), DAY, SPANS)
    await click($<HTMLButtonElement>('.tc-b.is-group')!)
    const primary = (): HTMLButtonElement => $<HTMLButtonElement>('.tc-act.is-primary', pop())!
    expect(primary().textContent).toBe('全部照办 · 记 10 分钟 · 丢 2 段')
    // 次要的两颗还在
    expect(btn(/^整块丢掉$/, pop()).classList.contains('is-primary')).toBe(false)
    btn(/^整块算给/, pop())
    await click(pop().querySelector<HTMLInputElement>('li[data-slot="E3"] input')!)
    expect(pop().querySelector('li[data-slot="E3"]')!.classList.contains('is-off')).toBe(true)
    expect(primary().textContent).toBe('照办勾着的 2 段 · 记 10 分钟 · 丢 1 段')
    await click(primary())
    expect(api.apply).toHaveBeenCalledWith(DAY, [
      { segmentId: 'E1', action: 'drop' },
      { segmentId: 'E2', action: 'assign', taskId: 't2' }
    ])
    expect(cb.onToast).toHaveBeenCalledWith('按助理猜的处理了 2 段(丢掉 1 段)')
  })

  it('批量核对把建议丢掉的也列进来:按钮写「全部照办 · 记 X · 丢 N 段」,一次落 assign + drop', async () => {
    viewSlots = [...SLOTS, ...EVE_SLOTS]
    install({ day: DAY, segments: [...SEGS, ...EVE] })
    await render()
    await click(btn(/^让助理猜$/))
    await click(btn(/^核对助理猜的 4 段$/))
    const rows = [...$('.tc-bulk')!.querySelectorAll('.tc-bulk-list > li')].map((li) => li.textContent?.replace(/\s+/g, ' ').trim())
    expect(rows[2]).toContain('→ 丢掉 · 下班后离开电脑')
    await click(btn(/^全部照办 · 记 1 小时 15 分 · 丢 2 段/, $('.tc-bulk')!))
    expect(api.apply).toHaveBeenCalledWith(DAY, [
      { segmentId: 'A', action: 'assign', taskId: 't1' },
      { segmentId: 'B', action: 'assign', taskId: 't2' },
      { segmentId: 'E1', action: 'drop' },
      { segmentId: 'E3', action: 'drop' }
    ])
  })

  it('已记的钟:左键照旧挪光标;「改」⇒ 改算给… 挑另一件(当前那件不在候选里)⇒ editClock reassign,toast 带撤销', async () => {
    api.editClock.mockResolvedValueOnce({ ok: true, undo: { reassign: [{ clockId: 'c', taskId: 't1' }] } })
    await render(snap({ clocks: [clock('c', 't1', at(9, 0), at(10, 0))] }))
    await click($<HTMLButtonElement>('.tc-b.is-clock')!)
    expect(cb.onFocusTask).toHaveBeenCalledWith('t1', expect.any(HTMLElement))
    expect($('.tc-pop')).toBeNull()
    await click(btn(/^改这段工时/))
    expect($('.tc-pop-h', pop())?.textContent).toContain('记在「巡检 nginx」')
    await click(btn(/^改算给/, pop()))
    const input = $<HTMLInputElement>('.tv-rc-pick__input', pop())!
    expect([...pop().querySelectorAll('.tv-rc-pick__opt')].map((o) => o.textContent)).not.toContain('巡检 nginx')
    type(input, 'LSP')
    key(input, 'Enter')
    await flush()
    await flush()
    expect(api.editClock).toHaveBeenCalledWith({ clockId: 'c', op: 'reassign', taskId: 't3' })
    expect(cb.onToast).toHaveBeenCalledWith('09:00–10:00 改算给了「整理 LSP 方案」', expect.any(Function))
  })

  it('右键钟块 ⇒ 同一个浮层;退回待对账 ⇒ editClock unclock;失败就地写原因', async () => {
    api.editClock.mockResolvedValueOnce({ ok: false, reason: '这段钟还在走' })
    await render(snap({ clocks: [clock('c', 't1', at(9, 0), at(10, 0))] }))
    act(() => {
      $<HTMLButtonElement>('.tc-b.is-clock')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    })
    await flush()
    await click(btn(/^退回待对账$/, pop()))
    expect(api.editClock).toHaveBeenCalledWith({ clockId: 'c', op: 'unclock' })
    expect($('[role="alert"]', pop())?.textContent).toBe('没改成:这段钟还在走')
    expect(cb.onToast).not.toHaveBeenCalled()
  })

  it('会议同步来的钟(id 带 #)和在走的钟没有「改」', async () => {
    await render(snap({ clocks: [clock('t1#0', 't1', at(9, 0), at(10, 0)), clock('r', 't2', at(10, 30), null)] }))
    expect(document.querySelectorAll('.tc-b-edit')).toHaveLength(0)
  })
})

describe('第二轮:不等秘书先丢 / 已丢掉找回 / 建议的来由 / 退回回来几分钟', () => {
  it('规则建议丢掉的段不用等秘书:「核对建议丢掉的 2 段」只列这两段,一次落 drop,不调 reconcile', async () => {
    viewSlots = [...SLOTS, ...EVE_SLOTS]
    install({ day: DAY, segments: [...SEGS, ...EVE] })
    api.apply.mockResolvedValueOnce({ applied: 2, failed: [] })
    await render()
    await click(btn(/^核对建议丢掉的 2 段$/))
    const b = $('.tc-bulk')!
    expect($('.tc-pop-h', b)?.textContent).toContain('建议丢掉的')
    expect(b.querySelectorAll('.tc-bulk-list > li')).toHaveLength(2)
    expect(b.textContent).toContain('另外 5 段还没让助理看')
    await click(btn(/^全部丢掉 · 2 段$/, b))
    expect(api.apply).toHaveBeenCalledWith(DAY, [
      { segmentId: 'E1', action: 'drop' },
      { segmentId: 'E3', action: 'drop' }
    ])
    expect(api.reconcile).not.toHaveBeenCalled()
    expect(cb.onToast.mock.calls[0][0]).toBe('丢掉了 2 段')
    // 「让秘书猜」照旧在(还有 5 段要猜)
    expect(btn(/^让助理猜$/)).toBeTruthy()
  })

  it('全是建议丢掉的:没有「让秘书猜」', async () => {
    viewSlots = [slotOf(EVE[0])]
    install({ day: DAY, segments: [EVE[0]] })
    await render()
    expect(btn(/^核对建议丢掉的 1 段$/)).toBeTruthy()
    expect(() => btn(/^让助理猜$/)).toThrow()
  })

  it('已丢掉:摘要写段数和合计;点开逐段列出,「找回」⇒ undo({ unignore }),toast 说回来了', async () => {
    viewIgnored = [
      { start: at(14, 0), end: at(14, 30) },
      { start: at(20, 0), end: at(20, 10) }
    ]
    await render()
    const link = btn(/^已丢掉 2 段 · 40 分钟$/)
    await click(link)
    const p = pop()
    const rows = [...p.querySelectorAll('.tc-bulk-list > li')].map((li) => li.textContent?.replace(/\s+/g, ' ').trim())
    expect(rows[0]).toContain('30 分钟 · selena') // 时间线 14:00–15:00 那段 selena
    expect(rows[1]).toContain('采样器没记到')
    await click(btn(/^找回 20:00–20:10 这段$/, p))
    expect(api.undo).toHaveBeenCalledWith({ unignore: [{ day: DAY, start: at(20, 0), end: at(20, 10) }] })
    expect(cb.onToast).toHaveBeenCalledWith('20:00–20:10 找回来了,重新进了待对账')
  })

  it('全部找回 ⇒ 一次 undo 带上所有区间;找回失败就地写原因', async () => {
    viewIgnored = [
      { start: at(14, 0), end: at(14, 30) },
      { start: at(20, 0), end: at(20, 10) }
    ]
    api.undo.mockResolvedValueOnce({ ok: false, failed: ['写不进去'] })
    await render()
    await click(btn(/^已丢掉 2 段/))
    await click(btn(/^全部找回$/, pop()))
    expect(api.undo).toHaveBeenCalledWith({
      unignore: [
        { day: DAY, start: at(14, 0), end: at(14, 30) },
        { day: DAY, start: at(20, 0), end: at(20, 10) }
      ]
    })
    expect($('[role="alert"]', pop())?.textContent).toContain('写不进去')
    expect(cb.onToast).not.toHaveBeenCalled()
  })

  it('没丢过的天没有「已丢掉」', async () => {
    await render()
    expect($('.tc-ign')).toBeNull()
  })

  it('viaLabel / ignoredLabel', () => {
    expect(viaLabel({ taskId: 't', by: 'binding' })).toBe('已绑定')
    expect(viaLabel({ taskId: 't', by: 'model' })).toBe('助理猜的')
    expect(viaLabel({ taskId: 't', by: 'model', via: 'neighbor' })).toBe('紧挨着的钟')
    expect(viaLabel({ taskId: 't', by: 'model', via: 'project' })).toBe('提到了项目')
    const runs = [
      { start: at(9, 0), end: at(9, 30), minutes: 30, kind: 'browser' as const, label: 'github.com', titles: [] },
      { start: at(9, 30), end: at(9, 40), minutes: 10, kind: 'gap' as const, label: '', titles: [] },
      { start: at(9, 40), end: at(10, 0), minutes: 20, kind: 'im' as const, label: '某某 IM', titles: [] }
    ]
    expect(ignoredLabel({ start: at(9, 20), end: at(9, 50) }, runs)).toBe('github.com、某某 IM')
    expect(ignoredLabel({ start: at(9, 31), end: at(9, 39) }, runs)).toBe('采样器没记到')
  })

  it('启发式补的建议:浮层写来由和理由;批量核对里那一行也带理由', async () => {
    const why = '只有 10 分钟,紧挨着后面的「写周报」—— 多半是忘了开钟'
    const segs = SEGS.map((x) => (x.id === 'D' ? { ...x, suggestion: { taskId: 't2', by: 'model' as const, via: 'neighbor' as const, why } } : x))
    install({ day: DAY, segments: segs })
    await render()
    await click(block('D'))
    expect($('.tc-via', pop())?.textContent).toBe('紧挨着的钟')
    expect($('.tc-why', pop())?.textContent).toBe(why)
    await click(btn(/^核对助理猜的 3 段$/))
    const row = [...$('.tc-bulk')!.querySelectorAll('.tc-bulk-list > li')].find((li) => li.getAttribute('data-slot') === 'D')!
    expect($('.tc-bulk-why', row)?.textContent).toBe(why)
  })

  it('退回待对账只回来一部分 ⇒ toast 写回来几分钟', async () => {
    api.editClock.mockResolvedValueOnce({ ok: true, returned: 30, undo: { addClocks: [{ taskId: 't1', start: at(9, 0), end: at(10, 0) }] } })
    await render(snap({ clocks: [clock('c', 't1', at(9, 0), at(10, 0))] }))
    await click(btn(/^改这段工时/))
    await click(btn(/^退回待对账$/, pop()))
    expect(cb.onToast.mock.calls[0][0]).toBe('09:00–10:00 退回待对账了(回来 30 分钟,其余采样器没记到)')
  })
})

// 量轴的 top 要读 getBoundingClientRect,在 layout effect 里读 = 一次整页强制重排(2026-12-21 切项目
// trace 里单次 1.0s)。这组钉"什么时候量":挂上、露面、错误条进出才量;跟着父组件白重渲不量;藏着不量。
describe('量轴的时机', () => {
  const measures = (spy: { mock: { calls: unknown[] } }): number => spy.mock.calls.length / 2 // 一次量读两个元素
  function tc(active: boolean, linkedTask: string | null = null): React.JSX.Element {
    return (
      <TimeColumn
        active={active}
        snapshot={snap()}
        day={DAY}
        workSpans={[]}
        totals={{ from: at(0, 0), to: at(23, 59), label: '昨天' }}
        projects={[]}
        linkedTask={linkedTask}
        {...cb}
      />
    )
  }

  it('父组件重渲(props 换了新引用)不量;露面量一次', async () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    try {
      act(() => root.render(tc(false)))
      await flush()
      await flush()
      expect(measures(spy)).toBe(0) // 藏着:挂上也不量
      act(() => root.render(tc(false, 't1')))
      act(() => root.render(tc(false, 't2')))
      expect(measures(spy)).toBe(0)
      act(() => root.render(tc(true, 't2')))
      expect(measures(spy)).toBe(1) // 露面那一下量
      await flush()
      await flush()
      spy.mockClear()
      act(() => root.render(tc(true, 't1')))
      act(() => root.render(tc(true, null)))
      expect(measures(spy)).toBe(0) // 白重渲:轴上面的行没变,不量
    } finally {
      spy.mockRestore()
    }
  })

  it('错误条出现(轴被往下推,ResizeObserver 收不到)⇒ 再量一次', async () => {
    api.timeline.mockImplementation(async () => {
      throw new Error('读盘失败')
    })
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    try {
      act(() => root.render(tc(true)))
      expect(measures(spy)).toBe(1) // 挂上
      await flush()
      await flush()
      expect($('.tc-err')?.textContent).toContain('读盘失败')
      expect(measures(spy)).toBe(2) // 错误条进来
    } finally {
      spy.mockRestore()
    }
  })
})
