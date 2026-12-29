// 会议自动计时(从 calendar-sync 拆出来,插件化 4.6):纯计划 planClockActions + 落到 tasks 引擎的那一跳。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ClockEntry, OrgTask } from '../shared/tasks'
import type { CalendarOptions } from '../shared/butler'

let calOptions: CalendarOptions = { autoClockIn: true, autoComplete: true }
vi.mock('./butler', () => ({ getCalendarOptions: () => calOptions }))

let tasks: OrgTask[] = []
let clocks: ClockEntry[] = []
const workflow = { active: ['TODO', 'NEXT'], done: ['DONE'] }
const clockedIn: string[] = []
const completed: string[] = []
const order: string[] = []
vi.mock('./tasks', () => ({
  getSnapshot: () => ({ version: 1, tasks, clocks, workflow }),
  clockIn: (id: string) => {
    clockedIn.push(id)
    order.push(`clockIn:${id}`)
  },
  clockOut: () => null,
  completeTask: (id: string) => completed.push(id)
}))
vi.mock('./clock-autopilot', () => ({
  noteMeetingPreempt: () => order.push('preempt'),
  tickClockAutopilot: () => order.push('autopilot')
}))

import { planClockActions, tickMeetingClock } from './meeting-clock'

function task(patch: Partial<OrgTask> & { id: string }): OrgTask {
  return {
    title: '会',
    state: 'TODO',
    tags: [],
    recurrence: null,
    createdAt: new Date().toISOString(),
    source: { kind: 'feishu-calendar' },
    mirror: { event: true, noun: '会议', ownerName: '飞书' },
    ...patch
  }
}

beforeEach(() => {
  calOptions = { autoClockIn: true, autoComplete: true }
  tasks = []
  clocks = []
  clockedIn.length = 0
  completed.length = 0
  order.length = 0
})

describe('planClockActions', () => {
  const active = new Set(['TODO', 'NEXT'])
  const at = (h: number): number => new Date(2026, 6, 29, h, 0, 0, 0).getTime()
  const meeting = (id: string, from: number, to: number, patch: Partial<OrgTask> = {}): OrgTask =>
    task({ id, scheduled: new Date(from).toISOString(), scheduledEnd: new Date(to).toISOString(), ...patch })

  it('会议进行中 → 开始计时', () => {
    const plan = planClockActions([meeting('m1', at(10), at(11))], [], active, at(10) + 60_000, calOptions)
    expect(plan).toEqual({ clockIn: 'm1', complete: [] })
  })

  it('会议结束 → 停止计时并完成', () => {
    const plan = planClockActions([meeting('m1', at(10), at(11))], [], active, at(11) + 60_000, calOptions)
    expect(plan.complete).toEqual(['m1'])
    expect(plan.clockIn).toBeNull()
  })

  // B4:回收站里的会议 state 还是 TODO。"会议进行中 → 开始计时"那条就是对照(同一场会、同一时刻)。
  it('回收站里的会议进行中 → 不给它开钟(他删掉的会不该替他记工时)', () => {
    const trashed = meeting('m1', at(10), at(11), { deletedAt: new Date(at(9)).toISOString() })
    expect(planClockActions([trashed], [], active, at(10) + 60_000, calOptions)).toEqual({ clockIn: null, complete: [] })
  })

  // 原先这条是「照样收尾」—— 理由是软删除不收钟,得靠会议结束这一跳把钟收掉。2026-11-07 起软删除
  // 当场按 clockOut 收钟(tasks.ts removeTask),而回收站 = 不存在、completeTask 会拒它:还排进
  // complete 的话,接下来 12 小时(AUTO_COMPLETE_WINDOW_MS)每 45 秒拒一次、每次都多判一趟接回。
  // 对照是上面那条「会议结束 → 停止计时并完成」(同一场会、同一时刻)。
  it('回收站里的会议结束 → 不再排进收尾(钟在删的那一刻已经收了)', () => {
    const trashed = meeting('m1', at(10), at(11), { deletedAt: new Date(at(10) + 30 * 60_000).toISOString() })
    expect(planClockActions([trashed], [], active, at(11) + 60_000, calOptions)).toEqual({ clockIn: null, complete: [] })
  })

  it('回收站里的会议不挡别的会开钟(两场重叠,删掉的那场开得更晚)', () => {
    const live = meeting('m1', at(10), at(12))
    const trashed = meeting('m2', at(11), at(13), { deletedAt: new Date(at(9)).toISOString() })
    expect(planClockActions([live, trashed], [], active, at(11) + 60_000, calOptions).clockIn).toBe('m1')
  })

  it('已经在计这场会 → 什么都不做(重叠会议之间不来回抢时钟)', () => {
    const running: ClockEntry[] = [{ id: 'c1', taskId: 'm1', start: new Date(at(10)).toISOString(), end: null }]
    const plan = planClockActions([meeting('m1', at(10), at(12)), meeting('m2', at(11), at(13))], running, active, at(11) + 60_000, calOptions)
    expect(plan.clockIn).toBeNull()
  })

  it('多个重叠会议且都没在计 → 认最晚开始的那个', () => {
    const plan = planClockActions([meeting('m1', at(10), at(12)), meeting('m2', at(11), at(13))], [], active, at(11) + 60_000, calOptions)
    expect(plan.clockIn).toBe('m2')
  })

  it('会议开始会接管别的事项的计时(同一时刻只有一个时钟)', () => {
    const running: ClockEntry[] = [{ id: 'c1', taskId: 't-manual', start: new Date(at(9)).toISOString(), end: null }]
    const plan = planClockActions([meeting('m1', at(10), at(11))], running, active, at(10) + 60_000, calOptions)
    expect(plan.clockIn).toBe('m1')
  })

  it('会议进行中用户手动切到别的事 → 不再抢回来(即使还在会议的排期窗口内)', () => {
    // 计时段是在会议开始之后才开的(10:30 > 会议 10:00 开始)→ 这是用户在会议期间自己切走的。
    const switchedAt = at(10) + 30 * 60_000
    const running: ClockEntry[] = [{ id: 'c1', taskId: 't-manual', start: new Date(switchedAt).toISOString(), end: null }]
    const plan = planClockActions([meeting('m1', at(10), at(11))], running, active, switchedAt + 5 * 60_000, calOptions)
    expect(plan.clockIn).toBeNull()
  })

  it('用户切走之后又冒出一场更晚开始的新会议 → 照样抢占', () => {
    const switchedAt = at(10) + 30 * 60_000
    const running: ClockEntry[] = [{ id: 'c1', taskId: 't-manual', start: new Date(switchedAt).toISOString(), end: null }]
    const plan = planClockActions([meeting('m2', at(11), at(12))], running, active, at(11) + 60_000, calOptions)
    expect(plan.clockIn).toBe('m2')
  })

  it('太久以前结束的会不再自动完成(app 关了几天再打开)', () => {
    const plan = planClockActions([meeting('m1', at(10), at(11))], [], active, at(11) + 13 * 3600_000, calOptions)
    expect(plan.complete).toEqual([])
  })

  it('两个开关各自独立', () => {
    const ms = [meeting('now', at(10), at(11)), meeting('past', at(8), at(9))]
    const noClock = planClockActions(ms, [], active, at(10) + 60_000, { autoClockIn: false, autoComplete: true })
    expect(noClock).toEqual({ clockIn: null, complete: ['past'] })
    const noDone = planClockActions(ms, [], active, at(10) + 60_000, { autoClockIn: true, autoComplete: false })
    expect(noDone).toEqual({ clockIn: 'now', complete: [] })
  })

  it('★ 认会议看 mirror.event,不认来源名:插件同步进来的别的 kind 照样开钟', () => {
    const plan = planClockActions([meeting('m1', at(10), at(11), { source: { kind: 'acme-cal' } })], [], active, at(10) + 60_000, calOptions)
    expect(plan.clockIn).toBe('m1')
  })

  it('只管日历镜像、状态还开着的、有起止时间的任务', () => {
    const others = [
      meeting('manual', at(10), at(11), { source: { kind: 'feishu-calendar' }, mirror: undefined }),
      meeting('todo-mirror', at(10), at(11), { mirror: { noun: '工单' } }),
      meeting('closed', at(10), at(11), { state: 'DONE' }),
      task({ id: 'no-end', scheduled: new Date(at(10)).toISOString() })
    ]
    expect(planClockActions(others, [], active, at(10) + 60_000, calOptions)).toEqual({ clockIn: null, complete: [] })
  })
})

describe('tickMeetingClock', () => {
  it('把计划真的落到 tasks 引擎上', () => {
    const now = Date.now()
    tasks = [
      task({ id: 'm-now', scheduled: new Date(now - 60_000).toISOString(), scheduledEnd: new Date(now + 60_000).toISOString() }),
      task({ id: 'm-past', scheduled: new Date(now - 7200_000).toISOString(), scheduledEnd: new Date(now - 3600_000).toISOString() })
    ]
    tickMeetingClock()
    expect(completed).toEqual(['m-past'])
    expect(clockedIn).toEqual(['m-now'])
    // 被抢的是谁要在开钟之前记下(clock-autopilot 会后接回靠它)。
    expect(order).toEqual(['preempt', 'clockIn:m-now'])
  })

  it('两个开关都关掉就完全不动', () => {
    calOptions = { autoClockIn: false, autoComplete: false }
    const now = Date.now()
    tasks = [task({ id: 'm-now', scheduled: new Date(now - 60_000).toISOString(), scheduledEnd: new Date(now + 60_000).toISOString() })]
    tickMeetingClock()
    expect(clockedIn).toEqual([])
    expect(completed).toEqual([])
  })
})
