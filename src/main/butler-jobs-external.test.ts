// 插件登记的后台任务(`ctx.jobs.register` → setExternalJobs):声明式节拍的去重 / 补跑 / 失败重试,
// 以及它们和核心那几条一起出现在注册表和设置页视图里。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ran = vi.hoisted(() => [] as Array<[string, string]>)
const states = vi.hoisted(() => new Map<string, { enabled: boolean; lastRunKey?: string; lastRunAt?: string }>())
vi.mock('./butler', async (orig) => ({
  ...(await orig<typeof import('./butler')>()),
  markJobRan: (id: string, key: string) => {
    ran.push([id, key])
  },
  getJobState: (id: string) => states.get(id) ?? { enabled: true }
}))

import { listJobs, listJobViews, periodicDue, periodicJob, periodKey, setExternalJobs, slotKey, type PeriodicJobSpec } from './butler-jobs'

const at = (h: number, m: number, d = 20): Date => new Date(2026, 11, d, h, m, 0, 0)
const spec = (extra: Partial<PeriodicJobSpec> = {}): PeriodicJobSpec => ({
  id: 'plugin:p:j',
  name: '某任务',
  description: '每 10 分钟…',
  source: '某插件',
  run: async () => {},
  ...extra
})

beforeEach(() => {
  ran.length = 0
  states.clear()
  setExternalJobs('p', [])
  setExternalJobs('q', [])
})

describe('periodicDue', () => {
  it('everyMin:同一格只跑一次,跨格就跑;没跑过就跑', () => {
    const s = { everyMin: 10 }
    expect(periodicDue(s, at(9, 3), undefined)).toBe(true)
    expect(periodicDue(s, at(9, 9), slotKey(at(9, 3), 10))).toBe(false)
    expect(periodicDue(s, at(9, 10), slotKey(at(9, 3), 10))).toBe(true)
  })

  it('dailyAt:不到钟点不跑;过了钟点、今天没跑过就跑(昨天跑过的不算);今天跑过不再跑', () => {
    const s = { dailyAt: { hour: 9, min: 30 } }
    expect(periodicDue(s, at(9, 29), undefined)).toBe(false)
    expect(periodicDue(s, at(9, 30), undefined)).toBe(true)
    expect(periodicDue(s, at(15, 0), periodKey({}, at(9, 30, 19)))).toBe(true)
    expect(periodicDue(s, at(15, 0), periodKey({}, at(9, 31)))).toBe(false)
  })

  it('retryMin:失败键在退避窗口里不跑,出了窗口跑;没写 retryMin 时一个陌生键当成「跑过别的周期」', () => {
    const s = { everyMin: 30, retryMin: 3 }
    const failed = `retry:${slotKey(at(10, 6), 3)}`
    expect(periodicDue(s, at(10, 7), failed)).toBe(false)
    expect(periodicDue(s, at(10, 9), failed)).toBe(true)
    expect(periodicDue({ everyMin: 30 }, at(10, 7), failed)).toBe(true)
  })
})

describe('periodicJob.run', () => {
  it('成功:跑完才记这一周期的键', async () => {
    const order: string[] = []
    const j = periodicJob(spec({ everyMin: 10, run: async () => void order.push('run') }))
    await j.run(at(9, 3))
    expect(order).toEqual(['run'])
    expect(ran).toEqual([['plugin:p:j', slotKey(at(9, 3), 10)]])
  })

  it('失败 + retryMin:记退避键、错误照样往上抛(调度器吞);失败 + 没 retryMin:照样占这一周期', async () => {
    const boom = async (): Promise<void> => {
      throw new Error('网络不通')
    }
    await expect(periodicJob(spec({ everyMin: 30, retryMin: 3, run: boom })).run(at(10, 6))).rejects.toThrow('网络不通')
    expect(ran.at(-1)).toEqual(['plugin:p:j', `retry:${slotKey(at(10, 6), 3)}`])
    await expect(periodicJob(spec({ everyMin: 30, run: boom })).run(at(10, 6))).rejects.toThrow('网络不通')
    expect(ran.at(-1)).toEqual(['plugin:p:j', slotKey(at(10, 6), 30)])
  })
})

describe('setExternalJobs', () => {
  it('跟在核心那几条后面出现;设置页视图带来源和持久化的开关;按 owner 整份替换、清空', () => {
    const core = listJobs().length
    setExternalJobs('p', [spec({ everyMin: 5 }), spec({ id: 'plugin:p:k', everyMin: 5 })])
    setExternalJobs('q', [spec({ id: 'plugin:q:x', dailyAt: { hour: 9, min: 0 }, source: '另一个' })])
    expect(listJobs().slice(core).map((j) => j.id)).toEqual(['plugin:p:j', 'plugin:p:k', 'plugin:q:x'])
    states.set('plugin:p:k', { enabled: false, lastRunAt: '2026-12-20T01:00:00.000Z' })
    const views = listJobViews().slice(core)
    expect(views[1]).toEqual({ id: 'plugin:p:k', name: '某任务', description: '每 10 分钟…', enabled: false, lastRunAt: '2026-12-20T01:00:00.000Z', source: '某插件' })
    // 核心自带的那几条没有 source。
    expect(listJobViews().slice(0, core).every((v) => v.source === undefined)).toBe(true)
    setExternalJobs('p', [spec({ id: 'plugin:p:only', everyMin: 5 })])
    expect(listJobs().slice(core).map((j) => j.id)).toEqual(['plugin:p:only', 'plugin:q:x'])
    setExternalJobs('p', [])
    setExternalJobs('q', [])
    expect(listJobs()).toHaveLength(core)
  })
})
