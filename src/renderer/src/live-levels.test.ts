// 重载之后把「在跑」「后台还有活」两条电平灌回 tabs(live-levels.ts)。
//
// 2026-12-01 用户实测:更新后懒加载扑空 → 根错误边界 →「重新载入」,两条对话名下共好几件
// 还在跑的后台活,从标签慢转、悬停提示、项目「活跃」上同时消失 —— 两条电平都不落盘、SDK 不重发,
// 渲染层也从来不问主进程。
//
// 每条「不动」的用例都让「该落下」的其余条件成立(对话在、快照里有别的段),只差那一个判据 ——
// 否则绿在「找不到对话」上,判据删了也照样绿。

import { describe, expect, it } from 'vitest'
import type { LiveLevels } from '../../shared/api/agent'
import { emptyTab } from './chat-log'
import { bgCountOf, type Tab } from './chat-types'
import { landLiveLevels } from './live-levels'
import { bgTabHint } from './subtask-view'

const task = (taskId: string, description = `活 ${taskId}`) => ({ taskId, taskType: 'local_bash', description })
const tabs = (): Tab[] => [emptyTab('t1', 'pA'), emptyTab('t2', 'pA')]
const levels = (l: Partial<LiveLevels>): LiveLevels => ({ busy: [], bg: [], ...l })

describe('后台清单', () => {
  it('★ 重载后刚 hydrate 的标签(bgTasks 是 undefined)⇒ 灌回整份,悬停提示和计数跟着回来', () => {
    const prev = tabs()
    expect(prev[0].bgTasks).toBeUndefined()
    const out = landLiveLevels(prev, levels({ bg: [{ runId: 't1', tasks: [task('a'), task('b'), task('c')] }] }))
    expect(bgCountOf(out[0])).toBe(3)
    expect(out[0].bgTasks?.map((t) => t.taskId)).toEqual(['a', 'b', 'c'])
    // 悬停提示要的是描述 —— 主进程只给件数的话这条画不出来(这正是存整份清单的理由)。
    expect(bgTabHint(out[0])).toContain('活 a')
    // 只动快照里点了名的那条。
    expect(out[1]).toBe(prev[1])
  })

  it('标签上已经是另一份 ⇒ 快照覆盖(快照不比任何先于它落地的事件旧)', () => {
    const prev = tabs()
    prev[0] = { ...prev[0], bgTasks: [task('x')] }
    const out = landLiveLevels(prev, levels({ bg: [{ runId: 't1', tasks: [task('a')] }] }))
    expect(out[0].bgTasks?.map((t) => t.taskId)).toEqual(['a'])
  })

  it('★ 快照里没有这段 ⇒ 不清零(没活只认 bg-tasks 空集 / session procStart,快照没资格说)', () => {
    // ⌘⇧T 撤销关标签那条会带着值进来;快照里同时有别的段,确保不是"空快照早退"让它绿的。
    const prev = tabs()
    prev[0] = { ...prev[0], bgTasks: [task('x')] }
    const out = landLiveLevels(prev, levels({ bg: [{ runId: 't2', tasks: [task('a')] }] }))
    expect(out[0]).toBe(prev[0])
    expect(bgCountOf(out[1])).toBe(1)
  })

  it('快照里的空清单不落(preload 已经挡掉,这里再挡一道:落下去就是把在跑的活抹成"没活")', () => {
    const prev = tabs()
    prev[0] = { ...prev[0], bgTasks: [task('x')] }
    const out = landLiveLevels(prev, levels({ bg: [{ runId: 't1', tasks: [] }, { runId: 't2', tasks: [task('a')] }] }))
    expect(out[0]).toBe(prev[0])
  })

  it('不认识的 runId(这块屏上没有这条对话)⇒ 静默跳过', () => {
    const prev = tabs()
    expect(landLiveLevels(prev, levels({ bg: [{ runId: '别的窗口的', tasks: [task('a')] }] }))).toBe(prev)
  })
})

describe('在跑', () => {
  it('★ 快照说在跑、标签上没在跑 ⇒ 点亮,计时起点取主进程记的开跑时刻(不是重载那一刻)', () => {
    const out = landLiveLevels(tabs(), levels({ busy: [{ runId: 't2', since: 1_700_000 }] }))
    expect(out[1].running).toBe(true)
    expect(out[1].startedAt).toBe(1_700_000)
    expect(out[0].running).toBe(false)
  })

  it('已经在跑的(先到的实时事件点亮过)⇒ 不动,起点也不改', () => {
    const prev = tabs()
    prev[0] = { ...prev[0], running: true, startedAt: 5 }
    const out = landLiveLevels(prev, levels({ busy: [{ runId: 't1', since: 9 }, { runId: 't2', since: 9 }] }))
    expect(out[0]).toBe(prev[0])
    expect(out[1].running).toBe(true)
  })

  it('★ 快照里没有这段 ⇒ 不熄(收工只认 busy:false / result,快照没资格说)', () => {
    const prev = tabs()
    prev[0] = { ...prev[0], running: true, startedAt: 5 }
    const out = landLiveLevels(prev, levels({ busy: [{ runId: 't2', since: 9 }] }))
    expect(out[0]).toBe(prev[0])
  })
})

describe('没有变化 ⇒ 原样返回同一个数组(setTabs 据此跳过重渲染)', () => {
  it('空快照', () => {
    const prev = tabs()
    expect(landLiveLevels(prev, levels({}))).toBe(prev)
  })

  it('快照和标签上一模一样', () => {
    const prev = tabs()
    prev[0] = { ...prev[0], running: true, startedAt: 1, bgTasks: [task('a')] }
    expect(landLiveLevels(prev, levels({ busy: [{ runId: 't1', since: 1 }], bg: [{ runId: 't1', tasks: [task('a')] }] }))).toBe(prev)
  })
})
