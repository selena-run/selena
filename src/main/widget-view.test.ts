import { describe, it, expect } from 'vitest'
import type { ClockEntry, OrgTask, TasksSnapshot } from '../shared/tasks'
import { WIDGET_PROTO } from '../shared/widget'
import { buildWidgetPayload, clockedTodaySec, parseWidgetAction } from './widget-view'

// 固定"现在" = 2026-07-28(周二) 12:00 本地时间。和 butler-task-view.test.ts 同一套构造,
// 全部用本地时间造 ISO,所以跑在哪个时区都一样。
const NOW = new Date(2026, 6, 28, 12, 0, 0)
const at = (d: number, h: number, m = 0): string => new Date(2026, 6, d, h, m, 0).toISOString()

const task = (over: Partial<OrgTask> & { id: string }): OrgTask => ({
  title: `任务 ${over.id}`,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: at(1, 9),
  source: { kind: 'manual' },
  ...over
})

const snap = (tasks: OrgTask[], clocks: ClockEntry[] = []): TasksSnapshot => ({
  version: 2,
  tasks,
  clocks,
  workflow: { active: ['TODO', 'DOING'], done: ['DONE'] }
})

describe('clockedTodaySec', () => {
  it('只数今天那一段,跨零点的按天裁', () => {
    const clocks: ClockEntry[] = [
      // 昨晚 23:40 → 今早 00:20:只有后 20 分钟算今天
      { id: 'c1', taskId: 'a', start: at(27, 23, 40), end: at(28, 0, 20) },
      // 今天 10:00 → 10:30
      { id: 'c2', taskId: 'a', start: at(28, 10, 0), end: at(28, 10, 30) },
      // 别人的
      { id: 'c3', taskId: 'b', start: at(28, 9, 0), end: at(28, 11, 0) }
    ]
    expect(clockedTodaySec(clocks, 'a', NOW)).toBe((20 + 30) * 60)
  })

  it('开着的那段不算(小组件自己按 startedAt 走秒)', () => {
    const clocks: ClockEntry[] = [
      { id: 'c1', taskId: 'a', start: at(28, 9, 0), end: at(28, 9, 30) },
      { id: 'c2', taskId: 'a', start: at(28, 11, 0), end: null }
    ]
    expect(clockedTodaySec(clocks, 'a', NOW)).toBe(30 * 60)
  })

  it('坏时间戳跳过,不炸也不算进去', () => {
    const clocks: ClockEntry[] = [
      { id: 'c1', taskId: 'a', start: 'not-a-date', end: at(28, 10, 0) },
      { id: 'c2', taskId: 'a', start: at(28, 10, 0), end: 'nope' },
      { id: 'c3', taskId: 'a', start: at(28, 10, 0), end: at(28, 10, 10) }
    ]
    expect(clockedTodaySec(clocks, 'a', NOW)).toBe(600)
  })
})

describe('buildWidgetPayload', () => {
  it('今天排了时间的按时间升序,时刻串只给 HH:mm', () => {
    const p = buildWidgetPayload(
      snap([
        task({ id: 'b', scheduled: at(28, 15, 30) }),
        task({ id: 'a', scheduled: at(28, 9, 0) })
      ]),
      NOW
    )
    expect(p.items.map((i) => i.id)).toEqual(['a', 'b'])
    expect(p.items.map((i) => i.at)).toEqual(['09:00', '15:30'])
    expect(p.proto).toBe(WIDGET_PROTO)
    expect(p.running).toBeNull()
  })

  it('正在计时那条永远排第一,哪怕它今天没排期', () => {
    const p = buildWidgetPayload(
      snap(
        [task({ id: 'today', scheduled: at(28, 9, 0) }), task({ id: 'run', scheduled: at(30, 9, 0) })],
        [{ id: 'c1', taskId: 'run', start: at(28, 11, 0), end: null }]
      ),
      NOW
    )
    expect(p.items.map((i) => i.id)).toEqual(['run', 'today'])
    expect(p.items[0]?.running).toBe(true)
    expect(p.items[0]?.at).toBe('7/30 09:00') // 不在今天 → 带上日期
    expect(p.running).toEqual({ taskId: 'run', title: '任务 run', startedAt: at(28, 11, 0) })
  })

  it('已完成的事还挂着钟,照样显示出来(否则"停"没有落点)', () => {
    const p = buildWidgetPayload(
      snap([task({ id: 'z', state: 'DONE' })], [{ id: 'c1', taskId: 'z', start: at(28, 11, 0), end: null }]),
      NOW
    )
    expect(p.items.map((i) => i.id)).toEqual(['z'])
    expect(p.running?.taskId).toBe('z')
  })

  // B4:回收站里的 state 还是 TODO。今天排了时间的那批不该有它;但它要是还挂着钟,
  // 那只钟是真的在走 —— 和上一条「已完成还挂着钟」同理,得留个"停"的落点。
  it('回收站里的不进「今天」那批(对照:同一时刻的活待办在);还挂着钟就照样第一行', () => {
    const live = task({ id: 'live', scheduled: at(28, 15, 0) })
    const gone = task({ id: 'gone', scheduled: at(28, 14, 0), deletedAt: at(28, 11, 0) })
    expect(buildWidgetPayload(snap([live, gone]), NOW).items.map((i) => i.id)).toEqual(['live'])
    const running = buildWidgetPayload(snap([live, gone], [{ id: 'c1', taskId: 'gone', start: at(28, 11, 30), end: null }]), NOW)
    expect(running.items.map((i) => i.id)).toEqual(['gone', 'live'])
    expect(running.running?.taskId).toBe('gone')
  })

  // 2026-09-16 用户指定:这块屏只说今天。下面两条是那次改动的护栏 ——
  // 之前的行为分别是「拿未排期的补满」和「底下报一句逾期件数」,都撤了。
  it('未排期的「随时」一条都不进来,哪怕这一屏空着', () => {
    const p = buildWidgetPayload(
      snap([
        task({ id: 'new', createdAt: at(20, 9) }),
        task({ id: 'old', createdAt: at(2, 9) }),
        task({ id: 'done', state: 'DONE', createdAt: at(1, 9) })
      ]),
      NOW
    )
    expect(p.items).toEqual([])
  })

  it('逾期的不进来,也不再单给个数', () => {
    const p = buildWidgetPayload(
      snap([task({ id: 'late', scheduled: at(26, 9, 0) }), task({ id: 'today', scheduled: at(28, 9, 0) })]),
      NOW
    )
    expect(p.items.map((i) => i.id)).toEqual(['today'])
    // 字段本身删掉了 —— 留着没人用的线上字段迟早被当成还在用(见 shared/widget.ts 的告警)。
    expect('overdue' in p).toBe(false)
  })

  it('limit 截断今天那批,靠后的时刻先掉', () => {
    const p = buildWidgetPayload(
      snap([
        task({ id: 'a', scheduled: at(28, 9, 0) }),
        task({ id: 'b', scheduled: at(28, 14, 0) }),
        task({ id: 'c', scheduled: at(28, 18, 0) })
      ]),
      NOW,
      2
    )
    expect(p.items.map((i) => i.id)).toEqual(['a', 'b'])
  })

  it('「等别人」是旗标,单独带出去', () => {
    const p = buildWidgetPayload(snap([task({ id: 'w', scheduled: at(28, 9, 0), waiting: true })]), NOW)
    expect(p.items[0]?.waiting).toBe(true)
  })

  it('todaySec 跟着每一行走', () => {
    const p = buildWidgetPayload(
      snap(
        [task({ id: 'a', scheduled: at(28, 9, 0) })],
        [{ id: 'c1', taskId: 'a', start: at(28, 9, 0), end: at(28, 9, 45) }]
      ),
      NOW
    )
    expect(p.items[0]?.todaySec).toBe(45 * 60)
  })
})

describe('parseWidgetAction', () => {
  it('认三种动作', () => {
    expect(parseWidgetAction({ kind: 'clock-in', taskId: 't1' })).toEqual({ kind: 'clock-in', taskId: 't1' })
    expect(parseWidgetAction({ kind: 'clock-out' })).toEqual({ kind: 'clock-out' })
    expect(parseWidgetAction({ kind: 'complete', taskId: 't1' })).toEqual({ kind: 'complete', taskId: 't1' })
  })

  it('缺 taskId / 乱来的一律 null', () => {
    expect(parseWidgetAction({ kind: 'clock-in' })).toBeNull()
    expect(parseWidgetAction({ kind: 'clock-in', taskId: '' })).toBeNull()
    expect(parseWidgetAction({ kind: 'complete', taskId: 42 })).toBeNull()
    expect(parseWidgetAction({ kind: 'rm -rf', taskId: 't1' })).toBeNull()
    expect(parseWidgetAction(null)).toBeNull()
    expect(parseWidgetAction('clock-out')).toBeNull()
    expect(parseWidgetAction([])).toBeNull()
  })

  it('clock-out 不需要 taskId(单一全局时钟)', () => {
    expect(parseWidgetAction({ kind: 'clock-out', taskId: 'ignored' })).toEqual({ kind: 'clock-out' })
  })
})
