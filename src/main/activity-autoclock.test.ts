import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ─────────────────────────────────────────────────────────────────────────────
// P5 实时开钟:连续 3 分钟开 / 切钟、10 分钟没人指向就停、人开的钟不碰、给 P0 让路。
// ─────────────────────────────────────────────────────────────────────────────
//
// 前半是纯函数 `planAutoclock` 的规则表;后半接**真的** tasks 引擎(只 mock 磁盘 / electron /
// 通知 / 项目表),从 onMinute 的订阅者那一头喂行,钉住落到引擎上的结果:start 回填到这一串的
// 第一分钟、origin 是 inferred、切钟时旧钟截在新钟开始处、manual 钟在走时一动不动。

const notified: Array<Record<string, unknown>> = []
const minuteListeners: Array<(l: unknown) => void> = []

vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
  readFileSync: () => {
    throw new Error('ENOENT')
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test' },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  powerMonitor: { getSystemIdleTime: () => 0, getSystemIdleState: () => 'active' }
}))
vi.mock('./notify-event', () => ({
  notifyEvent: (e: Record<string, unknown>) => notified.push(e)
}))
vi.mock('./projects', () => ({
  listProjects: () => ({ projects: [{ id: 'pA', name: '沙丘' }] }),
  currentProjectId: () => 'pA'
}))
vi.mock('./activity-sampler', async (orig) => ({
  ...(await orig<typeof import('./activity-sampler')>()),
  onMinute: (fn: (l: unknown) => void) => {
    minuteListeners.push(fn)
    return () => {
      const i = minuteListeners.indexOf(fn)
      if (i >= 0) minuteListeners.splice(i, 1)
    }
  }
}))

import {
  STALE_MIN,
  STREAK_MIN,
  _resetAutoclockForTest,
  initialAutoclockState,
  planAutoclock,
  startActivityAutoclock,
  type AutoclockState
} from './activity-autoclock'
import type { MinuteLine } from './activity-sampler'
import { _resetForTest as resetAutopilot, hasPendingResume, noteMeetingPreempt } from './clock-autopilot'
import { addTask, clockIn, clockOut, getSnapshot, importTasks } from './tasks'
import type { ClockEntry, OrgTask, TasksSnapshot } from '../shared/tasks'

const CALENDAR_SOURCE_KIND = 'feishu-calendar'
const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

const p2 = (n: number): string => String(n).padStart(2, '0')
/** 本地时间 2026-10-27 的第 x 分钟(从 0 点数)。 */
const at = (x: number, s = 0): number => new Date(2026, 9, 27, 0, x, s).getTime()
const mk = (x: number): string => `2026-10-27T${p2(Math.floor(x / 60))}:${p2(x % 60)}`
const sel = (x: number, p: string): MinuteLine => ({ m: mk(x), k: 'selena', p })
const H = (h: number, mi = 0): number => h * 60 + mi

// ── 纯函数 ──────────────────────────────────────────────────────────────────

const task = (id: string, projectId?: string): OrgTask =>
  ({ id, title: id, state: 'TODO', tags: [], recurrence: null, createdAt: '', source: { kind: 'manual' }, ...(projectId ? { projectId } : {}) }) as OrgTask
const TASKS = [task('T', 'p1'), task('U', 'p2'), task('free')]
const snap = (clocks: ClockEntry[] = []): TasksSnapshot => ({ version: 2, tasks: TASKS, clocks, workflow: { active: ['TODO'], done: ['DONE'] } })
const running = (taskId: string, origin?: ClockEntry['origin']): ClockEntry => ({
  id: 'c',
  taskId,
  start: new Date(at(0)).toISOString(),
  end: null,
  ...(origin ? { origin } : {})
})

/** 依次喂一串行,返回每一行的计划。`clocks` 每行都一样,除非传函数按行给。 */
function feed(lines: MinuteLine[], clocks: ClockEntry[] | ((i: number) => ClockEntry[]) = [], o: { pending?: boolean; state?: AutoclockState } = {}) {
  let state = o.state ?? initialAutoclockState()
  return lines.map((line, i) => {
    const plan = planAutoclock({ line, snap: snap(typeof clocks === 'function' ? clocks(i) : clocks), state, pendingResume: o.pending ?? false })
    state = plan.state
    return plan
  })
}
const range = (from: number, n: number, f: (x: number) => MinuteLine): MinuteLine[] => Array.from({ length: n }, (_, i) => f(from + i))

describe('planAutoclock', () => {
  it(`没钟在走:连续 ${STREAK_MIN} 分钟指向同一件 ⇒ 开它,回填到这一串的第一分钟;少一分钟不开`, () => {
    const plans = feed(range(H(10), STREAK_MIN, (x) => sel(x, 'p1')))
    expect(plans.slice(0, -1).every((p) => !p.start && !p.stop)).toBe(true)
    expect(plans[STREAK_MIN - 1].start).toMatchObject({ taskId: 'T', at: at(H(10)), projectId: 'p1' })
    expect(plans[STREAK_MIN - 1].start?.from).toBeUndefined()
  })
  it('分钟不连续就重新数', () => {
    const plans = feed([sel(H(10), 'p1'), sel(H(10, 1), 'p1'), sel(H(10, 3), 'p1'), sel(H(10, 4), 'p1')])
    expect(plans.some((p) => p.start)).toBe(false)
  })
  it('没绑定的上下文(浏览器 / 没绑的项目)不指向任何待办,打断连击', () => {
    const b: MinuteLine = { m: mk(H(10, 1)), k: 'browser', app: 'Chrome', host: 'github.com' }
    expect(feed([sel(H(10), 'p1'), b, sel(H(10, 2), 'p1'), sel(H(10, 3), 'p1')]).some((p) => p.start)).toBe(false)
    expect(feed(range(H(10), 5, (x) => sel(x, 'p-unbound'))).some((p) => p.start)).toBe(false)
  })
  it('人开的 / 会议开的钟在走 ⇒ 什么都不做,连击清零', () => {
    for (const origin of [undefined, 'manual', 'meeting'] as const) {
      const plans = feed(range(H(10), 5, (x) => sel(x, 'p1')), [running('free', origin)])
      expect(plans.some((p) => p.start || p.stop)).toBe(false)
      expect(plans[4].state.recent).toEqual([])
    }
  })
  it('k=clock / away 清零连击', () => {
    const lines = [sel(H(10), 'p1'), sel(H(10, 1), 'p1'), { m: mk(H(10, 2)), k: 'away' } as MinuteLine, sel(H(10, 3), 'p1'), sel(H(10, 4), 'p1')]
    expect(feed(lines).some((p) => p.start)).toBe(false)
    const withClock = [sel(H(10), 'p1'), sel(H(10, 1), 'p1'), { m: mk(H(10, 2)), k: 'clock', task: 'x', origin: 'manual' } as MinuteLine, sel(H(10, 3), 'p1')]
    expect(feed(withClock).some((p) => p.start)).toBe(false)
  })
  it('P0 手里有待接回的那件 ⇒ 不开钟', () => {
    expect(feed(range(H(10), 5, (x) => sel(x, 'p1')), [], { pending: true }).some((p) => p.start)).toBe(false)
  })
  it(`inferred 钟挂在 T 上,连续 ${STREAK_MIN} 分钟指向 U ⇒ 切到 U(带上 from)`, () => {
    const plans = feed(range(H(10), STREAK_MIN, (x) => sel(x, 'p2')), [running('T', 'inferred')])
    expect(plans[STREAK_MIN - 1].start).toMatchObject({ taskId: 'U', at: at(H(10)), from: 'T' })
    expect(plans[STREAK_MIN - 1].stop).toBeUndefined()
  })
  it('inferred 钟挂着的那件被继续指向 ⇒ 不重复开', () => {
    expect(feed(range(H(10), 5, (x) => sel(x, 'p1')), [running('T', 'inferred')]).some((p) => p.start || p.stop)).toBe(false)
  })
  it(`inferred 钟挂在 T 上,连续 ${STALE_MIN} 分钟没一行指向 T ⇒ 停在这串的第一分钟;${STALE_MIN - 1} 分钟不停`, () => {
    const b = (x: number): MinuteLine => ({ m: mk(x), k: 'browser', app: 'Chrome', host: 'news.com' })
    const plans = feed(range(H(10), STALE_MIN, b), [running('T', 'inferred')])
    expect(plans.slice(0, -1).some((p) => p.stop)).toBe(false)
    expect(plans[STALE_MIN - 1].stop).toEqual({ taskId: 'T', at: at(H(10)) })
  })
  it('停表和切钟同时成立:先停在 10 分钟前,再从 3 分钟前开新的(不带 from)', () => {
    const lines = [...range(H(10), STALE_MIN - STREAK_MIN, (x) => ({ m: mk(x), k: 'im' }) as MinuteLine), ...range(H(10, 7), STREAK_MIN, (x) => sel(x, 'p2'))]
    const last = feed(lines, [running('T', 'inferred')])[STALE_MIN - 1]
    expect(last.stop).toEqual({ taskId: 'T', at: at(H(10)) })
    expect(last.start).toMatchObject({ taskId: 'U', at: at(H(10, 7)) })
    expect(last.start?.from).toBeUndefined()
  })
  it('他亲手停掉的那件,人还在那个项目里就不再自动开;离开 / 去了另一件有绑定的事才解禁', () => {
    // 前 3 行钟在走(inferred T),第 4 行起钟没了 —— 不是我们停的。
    const clocks = (i: number): ClockEntry[] => (i < 3 ? [running('T', 'inferred')] : [])
    const plans = feed(range(H(10), 8, (x) => sel(x, 'p1')), clocks)
    expect(plans.some((p) => p.start)).toBe(false)
    expect(plans[7].state.vetoed).toBe('T')

    // 去了另一件有绑定的事 ⇒ T 解禁
    const after = feed([sel(H(10, 8), 'p2')], [], { state: plans[7].state })
    expect(after[0].state.vetoed).toBeNull()
    // 离开 ⇒ 解禁
    expect(feed([{ m: mk(H(10, 8)), k: 'away' }], [], { state: plans[7].state })[0].state.vetoed).toBeNull()
    // 去浏览器查一分钟不算
    const b: MinuteLine = { m: mk(H(10, 8)), k: 'browser', app: 'Chrome', host: 'github.com' }
    expect(feed([b], [], { state: plans[7].state })[0].state.vetoed).toBe('T')
  })

  // ★ 手机那一分钟 = 人不在电脑前(2026-11-22)。按离开处理:不开钟、清连击、解禁 ——
  //   哪怕手机上开着的正是有绑定的项目。开了 clock-autopilot 也会立刻把它当"离开"停掉。
  it('手机那一分钟按离开处理:有绑定的项目也不开钟,清零连击,解禁', () => {
    const ph = (x: number, p?: string): MinuteLine => ({ m: mk(x), k: 'phone', ...(p ? { p } : {}) })
    expect(feed(range(H(10), 5, (x) => ph(x, 'p1'))).some((p) => p.start || p.stop)).toBe(false)
    expect(feed([sel(H(10), 'p1'), sel(H(10, 1), 'p1'), ph(H(10, 2), 'p1'), sel(H(10, 3), 'p1'), sel(H(10, 4), 'p1')]).some((p) => p.start)).toBe(false)
    const clocks = (i: number): ClockEntry[] => (i < 3 ? [running('T', 'inferred')] : [])
    const vetoed = feed(range(H(10), 8, (x) => sel(x, 'p1')), clocks)[7].state
    expect(vetoed.vetoed).toBe('T')
    expect(feed([ph(H(10, 8), 'p1')], [], { state: vetoed })[0].state.vetoed).toBeNull()
  })
})

// ── 接真引擎 ────────────────────────────────────────────────────────────────

describe('接真引擎(从 onMinute 订阅者喂行)', () => {
  /** 每条用例用自己的一个小时,免得上一条留下的闭合钟把回填的下限顶住。 */
  let hour = 8
  let base = 0
  const emit = (x: number, line: MinuteLine): void => {
    // 采样器在下一分钟的第一跳(≤20s)才把这一行定下来
    vi.setSystemTime(at(x + 1, 5))
    for (const fn of [...minuteListeners]) fn(line)
  }
  const selAt = (dx: number, p: string): [number, MinuteLine] => [base + dx, sel(base + dx, p)]
  const open = (): ClockEntry | undefined => getSnapshot().clocks.find((c) => c.end === null)

  beforeEach(() => {
    vi.useFakeTimers()
    hour += 1
    base = H(hour)
    vi.setSystemTime(at(base))
    clockOut()
    resetAutopilot()
    _resetAutoclockForTest()
    notified.length = 0
    startActivityAutoclock()
  })
  afterEach(() => vi.useRealTimers())

  it('订阅是幂等的:调两次也只挂一个订阅者', () => {
    startActivityAutoclock()
    expect(minuteListeners).toHaveLength(1)
  })

  it('有绑定的项目里待满 3 分钟 ⇒ 开钟,start 回填到 3 分钟前,origin 是 inferred,发一条 info 通知', () => {
    const t = addTask({ title: '写沙丘的方案', projectId: 'pA' })
    for (let i = 0; i < 2; i++) emit(...selAt(i, 'pA'))
    expect(open()).toBeUndefined()
    emit(...selAt(2, 'pA'))
    const c = open()
    expect(c).toMatchObject({ taskId: t.id, origin: 'inferred', start: new Date(at(base)).toISOString() })
    expect(Date.now() - Date.parse(c?.start ?? '')).toBe(3 * 60_000 + 5_000)
    expect(notified).toHaveLength(1)
    const n = notified[0]
    expect(n).toMatchObject({ key: `autoclock:${t.id}:${c?.start}`, level: 'info', title: '已自动开始计时', target: { kind: 'tasks', taskId: t.id } })
    expect(n).not.toHaveProperty('attentionItem')
    expect(n.body).toContain('写沙丘的方案')
    expect(n.body).toContain('沙丘')
    expect(n.body).toContain('3 分钟')
  })

  it('manual 钟在走时一动不动(D6),哪怕人一直在另一件绑定的项目里', () => {
    const mine = addTask({ title: '我自己开的' })
    addTask({ title: '绑着的', projectId: 'pA' })
    clockIn(mine.id)
    const before = open()
    for (let i = 0; i < 12; i++) emit(...selAt(i, 'pA'))
    expect(open()).toEqual(before)
    expect(notified).toHaveLength(0)
  })

  it('inferred 钟在 T 上,3 分钟都在 U 的项目里 ⇒ 切到 U;T 截在 U 开始那一刻', () => {
    const t = addTask({ title: 'T', projectId: 'pT' })
    const u = addTask({ title: 'U', projectId: 'pU' })
    for (let i = 0; i < 3; i++) emit(...selAt(i, 'pT'))
    expect(open()?.taskId).toBe(t.id)
    for (let i = 3; i < 6; i++) emit(...selAt(i, 'pU'))
    const now = open()
    expect(now).toMatchObject({ taskId: u.id, origin: 'inferred', start: new Date(at(base + 3)).toISOString() })
    const tClosed = getSnapshot().clocks.filter((c) => c.taskId === t.id)
    expect(tClosed).toHaveLength(1)
    expect(tClosed[0].end).toBe(now?.start)
    expect(notified[1].body).toContain('「T」停在同一刻')
  })

  it('inferred 钟挂着的那件 10 分钟没人指向 ⇒ 停在 10 分钟前,不发通知', () => {
    const t = addTask({ title: '会被停的', projectId: 'pS' })
    for (let i = 0; i < 3; i++) emit(...selAt(i, 'pS'))
    for (let i = 3; i < 3 + STALE_MIN; i++) emit(base + i, { m: mk(base + i), k: 'app', app: 'Xcode' })
    expect(open()).toBeUndefined()
    const c = getSnapshot().clocks.filter((x) => x.taskId === t.id)
    expect(c[0].end).toBe(new Date(at(base + 3)).toISOString())
    expect(notified).toHaveLength(1) // 只有开钟那一条
  })

  it('他手动停了自动开的钟,人还在项目里 ⇒ 不会下一分钟又开起来', () => {
    const t = addTask({ title: '停了别再开', projectId: 'pV' })
    for (let i = 0; i < 3; i++) emit(...selAt(i, 'pV'))
    expect(open()?.taskId).toBe(t.id)
    clockOut(t.id)
    for (let i = 3; i < 10; i++) emit(...selAt(i, 'pV'))
    expect(open()).toBeUndefined()
  })

  it('会议抢了钟、会后 P0 有待接回的那件 ⇒ P5 不开钟,让 P0 接', () => {
    const x = addTask({ title: '会前在做的' })
    addTask({ title: '绑着的', projectId: 'pW' })
    importTasks([
      {
        source: { kind: CALENDAR_SOURCE_KIND, externalId: `ev-${hour}` },
        mirror: MEETING_MIRROR,
        title: '站会',
        tags: [],
        scheduled: new Date(at(base)).toISOString(),
        scheduledEnd: new Date(at(base + 30)).toISOString()
      } as never
    ])
    const meet = getSnapshot().tasks.find((t) => t.title === '站会' && t.source.externalId === `ev-${hour}`) as OrgTask
    clockIn(x.id)
    noteMeetingPreempt()
    clockIn(meet.id, { origin: 'meeting' })
    clockOut(meet.id) // 会结束,P0 还没来得及跑
    expect(hasPendingResume()).toBe(true)
    for (let i = 0; i < 5; i++) emit(...selAt(i, 'pW'))
    expect(open()).toBeUndefined()
  })
})
