// 调度器的节拍:启动那一跳、插件晚登记 job 时补的那一跳。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const runs: string[] = []
let jobs: Array<{ id: string; due: () => boolean; run: () => Promise<void> }> = []
vi.mock('./butler', () => ({ getJobState: () => ({ enabled: true }) }))
vi.mock('./butler-jobs', () => ({ listJobs: () => jobs }))

const { startButlerScheduler, stopButlerScheduler, tickSoon } = await import('./butler-scheduler')

const job = (id: string) => ({ id, due: () => true, run: async () => void runs.push(id) })

beforeEach(() => {
  vi.useFakeTimers()
  runs.length = 0
  jobs = [job('core')]
})
afterEach(() => {
  stopButlerScheduler()
  vi.useRealTimers()
})

describe('tickSoon —— 插件晚登记的 job 不用等满一个 tick', () => {
  it('★ 启动那一跳之后才登记的 job:3 秒后补一跳,而不是 60 秒', async () => {
    startButlerScheduler()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(runs).toEqual(['core'])
    jobs = [job('core'), job('plugin:gitlab:mr')]
    tickSoon()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(runs).toContain('plugin:gitlab:mr')
  })

  it('★ 连着登记几次只补一跳', async () => {
    startButlerScheduler()
    await vi.advanceTimersByTimeAsync(3_000)
    runs.length = 0
    tickSoon()
    tickSoon()
    tickSoon()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(runs).toEqual(['core'])
  })

  it('★ 调度器没在跑(还没启动 / 已经停了)就不动', async () => {
    tickSoon()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(runs).toEqual([])
    startButlerScheduler()
    stopButlerScheduler()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(runs).toEqual([])
  })
})
