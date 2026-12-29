import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ─────────────────────────────────────────────────────────────────────────────
// 计时自动挡:会后接回 + 离开停表、回来续上。
// ─────────────────────────────────────────────────────────────────────────────
//
// 前半是纯函数 `planStep` 的规则表;后半接**真的** tasks 引擎(只 mock 掉磁盘和 powerMonitor),
// 钉住"钟真的停在了最后一次输入那一刻 / 真的接回了同一件"—— 规则对、落到引擎上错位一截,
// 是这类功能最容易出的错(停在了 now 而不是离开那一刻,离开的时间就被算进了工时)。

let idleS = 0
let idleState = 'active'
const notified: Array<{ title: string; body: string }> = []

vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
  readFileSync: () => {
    throw new Error('ENOENT')
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test' },
  BrowserWindow: { getAllWindows: () => [] },
  powerMonitor: {
    getSystemIdleTime: () => idleS,
    getSystemIdleState: () => idleState
  }
}))
vi.mock('./notify-event', () => ({
  notifyEvent: (e: { title: string; body: string }) => notified.push(e)
}))

import {
  AWAY_IDLE_S,
  AWAY_LOCKED_S,
  MAX_RESUME_AGE_MS,
  _pendingForTest,
  _resetForTest,
  noteMeetingPreempt,
  planStep,
  presenceOf,
  tickClockAutopilot,
  type StepInput
} from './clock-autopilot'
import { addTask, clockIn, clockOut, getSnapshot, importTasks } from './tasks'
import type { ClockEntry, OrgTask } from '../shared/tasks'

const CALENDAR_SOURCE_KIND = 'feishu-calendar'
const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

const active = new Set(['TODO'])
const task = (id: string, extra: Partial<OrgTask> = {}): OrgTask =>
  ({ id, title: id, state: 'TODO', tags: [], recurrence: null, createdAt: '', source: { kind: 'manual' }, ...extra }) as OrgTask
const meeting = (id: string): OrgTask => task(id, { source: { kind: CALENDAR_SOURCE_KIND } as OrgTask['source'], mirror: MEETING_MIRROR })
const open = (taskId: string, start = 0): ClockEntry => ({ id: `c-${taskId}`, taskId, start: new Date(start).toISOString(), end: null })
const NOW = Date.parse('2026-10-27T15:00:00+08:00')
const base = (o: Partial<StepInput>): StepInput => ({
  tasks: [task('x'), meeting('m')],
  clocks: [],
  activeStates: active,
  pending: null,
  now: NOW,
  idleSeconds: 0,
  presence: 'here',
  ...o
})

describe('presenceOf', () => {
  it('锁屏要满 5 分钟才算离开 —— 倒杯水不切钟', () => {
    expect(presenceOf(AWAY_LOCKED_S - 1, 'locked')).toBe('unclear')
    expect(presenceOf(AWAY_LOCKED_S, 'locked')).toBe('away')
  })
  it('没锁屏要 15 分钟没输入才算离开;回来要求一分钟内有输入', () => {
    expect(presenceOf(AWAY_IDLE_S - 1, 'idle')).toBe('unclear')
    expect(presenceOf(AWAY_IDLE_S, 'idle')).toBe('away')
    expect(presenceOf(5, 'active')).toBe('here')
    expect(presenceOf(120, 'active')).toBe('unclear')
  })
})

describe('planStep', () => {
  it('离开时停的是非会议的钟,停在最后一次输入那一刻', () => {
    const s = planStep(base({ clocks: [open('x')], presence: 'away', idleSeconds: 600 }))
    expect(s).toEqual({ kind: 'pause', taskId: 'x', awaySince: NOW - 600_000 })
  })
  it('会议的钟离开也不停(人在会议室,电脑锁着是正常的),槽位留着', () => {
    const pending = { taskId: 'x', at: NOW - 60_000, reason: 'meeting' as const, origin: 'manual' as const }
    expect(planStep(base({ clocks: [open('m')], presence: 'away', idleSeconds: 9999, pending }))).toEqual({ kind: 'none' })
  })
  it('没有钟 + 人在 + 槽位有 ⇒ 接回', () => {
    const pending = { taskId: 'x', at: NOW - 60_000, reason: 'meeting' as const, origin: 'manual' as const }
    expect(planStep(base({ pending }))).toEqual({ kind: 'resume', taskId: 'x' })
  })
  it('人还不在(或说不清)就先不接,槽位留着', () => {
    const pending = { taskId: 'x', at: NOW - 60_000, reason: 'away' as const, origin: 'manual' as const }
    expect(planStep(base({ pending, presence: 'away' }))).toEqual({ kind: 'none' })
    expect(planStep(base({ pending, presence: 'unclear' }))).toEqual({ kind: 'none' })
  })
  it('他自己开了一个非会议的钟 ⇒ 槽位作废(手动永远优先)', () => {
    const pending = { taskId: 'x', at: NOW - 60_000, reason: 'meeting' as const, origin: 'manual' as const }
    expect(planStep(base({ pending, tasks: [task('x'), task('y')], clocks: [open('y')] }))).toEqual({ kind: 'drop' })
  })
  it('太久了 / 那件已完成或进了回收站 ⇒ 不接', () => {
    const old = { taskId: 'x', at: NOW - MAX_RESUME_AGE_MS - 1, reason: 'away' as const, origin: 'manual' as const }
    expect(planStep(base({ pending: old }))).toEqual({ kind: 'drop' })
    const p = { taskId: 'x', at: NOW - 60_000, reason: 'away' as const, origin: 'manual' as const }
    expect(planStep(base({ pending: p, tasks: [task('x', { state: 'DONE' })] }))).toEqual({ kind: 'drop' })
    expect(planStep(base({ pending: p, tasks: [task('x', { deletedAt: 'z' })] }))).toEqual({ kind: 'drop' })
  })
})

describe('接真引擎', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    _resetForTest()
    notified.length = 0
    idleS = 0
    idleState = 'active'
    clockOut()
  })
  afterEach(() => vi.useRealTimers())

  it('离开 → 钟截在最后一次输入那一刻;回来 → 同一件接着计,离开那段不算', () => {
    const x = addTask({ title: '写方案' })
    clockIn(x.id)
    vi.setSystemTime(NOW + 30 * 60_000)
    idleState = 'locked'
    idleS = 20 * 60 // 锁屏 20 分钟了 ⇒ 离开时刻是 NOW+10min
    tickClockAutopilot()
    const closed = getSnapshot().clocks.filter((c) => c.taskId === x.id)
    expect(closed).toHaveLength(1)
    expect(closed[0].end).toBe(new Date(NOW + 10 * 60_000).toISOString())

    vi.setSystemTime(NOW + 40 * 60_000)
    idleState = 'active'
    idleS = 2
    tickClockAutopilot()
    const running = getSnapshot().clocks.find((c) => c.end === null)
    expect(running?.taskId).toBe(x.id)
    expect(running?.start).toBe(new Date(NOW + 40 * 60_000).toISOString())
    expect(notified[0].body).toContain('30 分钟')
  })

  it('会议抢钟 → 会结束 → 接回会前那件', () => {
    const x = addTask({ title: '改 bug' })
    importTasks([
      {
        source: { kind: CALENDAR_SOURCE_KIND, externalId: 'ev-a' }, mirror: MEETING_MIRROR,
        title: '早会',
        tags: [],
        scheduled: new Date(NOW).toISOString(),
        scheduledEnd: new Date(NOW + 3600_000).toISOString()
      } as never
    ])
    const m = getSnapshot().tasks.find((t) => t.title === '早会') as OrgTask
    clockIn(x.id)
    vi.setSystemTime(NOW + 60_000)
    noteMeetingPreempt()
    clockIn(m.id)
    expect(_pendingForTest()?.taskId).toBe(x.id)

    // 开会期间(会议在计)人锁屏走了:不停会议的钟,也不接
    idleState = 'locked'
    idleS = 30 * 60
    tickClockAutopilot()
    expect(getSnapshot().clocks.find((c) => c.end === null)?.taskId).toBe(m.id)

    // 会结束(calendar-sync 收掉会议的钟),人回到电脑前
    vi.setSystemTime(NOW + 3600_000 + 60_000)
    clockOut(m.id)
    idleState = 'active'
    idleS = 0
    tickClockAutopilot()
    const resumed = getSnapshot().clocks.find((c) => c.end === null)
    expect(resumed?.taskId).toBe(x.id)
    // 人开的钟接回来仍是人开的 —— manual 不落字段,和老数据同一个形状。
    expect(resumed).not.toHaveProperty('origin')
    expect(notified[0].title).toBe('接着计时:改 bug')
    expect(_pendingForTest()).toBeNull()
  })

  // D6:采样器只在 inferred 的钟上继续探测。接回若一律记成 manual,推断开的钟开完一场会就
  // "变成人开的",从此不再被探测纠正;反过来也一样。所以接回必须沿用被打断那段的 origin。
  it('inferred 的钟被会议抢走 → 接回仍是 inferred;离开再回来也一样', () => {
    const x = addTask({ title: '推断出来的那件' })
    importTasks([
      {
        source: { kind: CALENDAR_SOURCE_KIND, externalId: 'ev-origin' }, mirror: MEETING_MIRROR,
        title: '周会',
        tags: [],
        scheduled: new Date(NOW).toISOString(),
        scheduledEnd: new Date(NOW + 3600_000).toISOString()
      } as never
    ])
    const m = getSnapshot().tasks.find((t) => t.title === '周会') as OrgTask
    clockIn(x.id, { origin: 'inferred' })
    vi.setSystemTime(NOW + 60_000)
    noteMeetingPreempt()
    clockIn(m.id, { origin: 'meeting' })
    expect(_pendingForTest()?.origin).toBe('inferred')

    vi.setSystemTime(NOW + 3600_000 + 60_000)
    clockOut(m.id)
    tickClockAutopilot()
    const resumed = getSnapshot().clocks.find((c) => c.end === null)
    expect(resumed?.taskId).toBe(x.id)
    expect(resumed?.origin).toBe('inferred')

    // 离开停表那条路记的是被停那段的 origin,回来续上的仍是 inferred。
    vi.setSystemTime(NOW + 2 * 3600_000)
    idleState = 'locked'
    idleS = 20 * 60
    tickClockAutopilot()
    expect(_pendingForTest()?.origin).toBe('inferred')
    vi.setSystemTime(NOW + 2 * 3600_000 + 60_000)
    idleState = 'active'
    idleS = 0
    tickClockAutopilot()
    expect(getSnapshot().clocks.find((c) => c.end === null)?.origin).toBe('inferred')
  })

  it('会前没钟在走 ⇒ 没什么可接', () => {
    addTask({ title: '空' })
    clockOut()
    noteMeetingPreempt()
    expect(_pendingForTest()).toBeNull()
  })
})
