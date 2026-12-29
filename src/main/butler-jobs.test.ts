// 周期键 + 「成功才占槽」的调度判据。**这里钉的是一次真实故障**(2026-08-11):
// 日历同步原先先记"跑过"再同步,于是 10:06 开机那次失败照样占掉了 10:00–10:30 的槽,下一次重试
// 要等到 10:30 —— 而早会 10:10。待办里没有那场会,会前要做的事根本没被安排。日历同步现在是插件的周期任务
// (`everyMin: 30, retryMin: 3`),判据是这里的 `periodicDue`。
//
// 只测纯函数,不碰 job 注册表。
import { describe, expect, it } from 'vitest'
import { periodicDue, slotKey } from './butler-jobs'

const at = (h: number, m: number): Date => new Date(2026, 7, 11, h, m, 0, 0)
const calendar = { everyMin: 30, retryMin: 3 }
const retryKey = (now: Date): string => `retry:${slotKey(now, calendar.retryMin)}`

describe('slotKey — 每 N 分钟一格的周期键', () => {
  it('同一个 30 分钟段内相等,跨段就变', () => {
    expect(slotKey(at(10, 6), 30)).toBe(slotKey(at(10, 29), 30))
    expect(slotKey(at(10, 6), 30)).not.toBe(slotKey(at(10, 30), 30))
  })
})

describe('periodicDue — 成功才占槽,失败要能赶在早会前重试', () => {
  it('没跑过就跑;本槽已成功不重复跑;跨槽了就跑', () => {
    expect(periodicDue(calendar, at(10, 6), undefined)).toBe(true)
    expect(periodicDue(calendar, at(10, 20), slotKey(at(10, 6), 30))).toBe(false)
    expect(periodicDue(calendar, at(10, 30), slotKey(at(10, 6), 30))).toBe(true)
  })

  it('10:06 失败 → 10:07 不试,10:09 重试(早会 10:10 还赶得上)', () => {
    expect(periodicDue(calendar, at(10, 7), retryKey(at(10, 6)))).toBe(false)
    expect(periodicDue(calendar, at(10, 9), retryKey(at(10, 6)))).toBe(true)
  })

  it('失败键与成功键形状不同 —— 否则失败会被当成"这个槽跑过了",正是老 bug 的样子', () => {
    expect(retryKey(at(10, 6))).not.toBe(slotKey(at(10, 6), 30))
    expect(periodicDue(calendar, at(10, 31), retryKey(at(10, 6)))).toBe(true)
  })
})
