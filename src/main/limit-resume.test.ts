// 停车表(main/limit-resume.ts):撞 5 小时额度 → 停车 → 到点续跑。判定的纯函数在
// shared/limit-resume.test.ts;这里测 IO 半边 —— 定时器、作废、错峰、连续撞墙、重启后接着等。
//
// mock 的边界:electron(app.getPath / powerMonitor)、fanout(记下广播)、store-file(盘:readJson 喂种子,
// writer 只记"排过一次写")。**定时器用 vitest 假时钟**,墙钟一起走(Date.now 也被接管)。
// 每条用例重新 import 模块:停车表是模块级缓存,"重启后从盘上接着等"只能靠重新载入来测。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ParkedEntry } from '../shared/limit-resume'

const broadcasts: Array<Record<string, unknown>> = []
let diskSeed: unknown = []
let persistedGetter: (() => unknown) | null = null
const powerHandlers = new Map<string, () => void>()

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/never-written' },
  powerMonitor: { on: (ev: string, fn: () => void) => powerHandlers.set(ev, fn) }
}))
vi.mock('./fanout', () => ({
  broadcast: (_ch: string, payload: Record<string, unknown>) => broadcasts.push(payload)
}))
vi.mock('./store-file', () => ({
  readJson: <T,>(_p: string, coerce: (raw: unknown) => T): T => coerce(diskSeed),
  createWriter: (_p: () => string, getValue: () => unknown) => {
    persistedGetter = getValue
    return { schedule: () => {} }
  }
}))

const T0 = Date.UTC(2026, 11, 8, 10, 0, 0)
const SEC = (ms: number): number => Math.floor(ms / 1000)

type Mod = typeof import('./limit-resume')
type Shared = typeof import('../shared/limit-resume')
let m: Mod
let s: Shared
let calls: Array<{ tabId: string; text: string }>

async function load(): Promise<void> {
  vi.resetModules()
  m = await import('./limit-resume')
  s = await import('../shared/limit-resume')
  calls = []
  m.setResumer(async (tabId, text) => {
    calls.push({ tabId, text })
    return true
  })
}

const ofTab = (tabId: string) => broadcasts.filter((b) => b.runId === tabId)
const states = (tabId: string) => ofTab(tabId).filter((b) => b.kind === 'auto-resume').map((b) => b.at)
const notices = (tabId: string) => ofTab(tabId).filter((b) => b.kind === 'notice').map((b) => b.text as string)
const persisted = () => (persistedGetter?.() ?? []) as ParkedEntry[]
/**
 * check() 在定时器回调里再排一个 0ms 的 fire。sinon fake-timers 在 tick 进行中把 0ms 排成 +1ms
 * (防无限循环;真 Node 的 0ms 也是按 1ms 算),所以"到点"那一下实际在 fireAt+1。断言前多推这 1ms。
 */
const NESTED_ZERO_MS = 1

beforeEach(async () => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  broadcasts.length = 0
  diskSeed = []
  powerHandlers.clear()
  await load()
  m.initLimitResume(0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('L1 停车', () => {
  it('five_hour + 正在跑 ⇒ 停车:广播 at、插一条 notice、落盘、list 里有', () => {
    const resetsAt = SEC(T0) + 2 * 3600
    m.noteRateLimited('t1', 'five_hour', resetsAt, true)
    const at = resetsAt * 1000 + s.RESUME_GRACE_MS
    expect(states('t1')).toEqual([at])
    expect(notices('t1')).toHaveLength(1)
    expect(notices('t1')[0]).toContain('自动发一句「继续」')
    expect(m.autoResumeList()).toEqual([{ tabId: 't1', at }])
    expect(persisted().map((e) => e.tabId)).toEqual(['t1'])
  })

  it('周额度 / 没在跑 / resetsAt 缺 ⇒ 不停车,什么都不说', () => {
    m.noteRateLimited('a', 'seven_day', SEC(T0) + 3600, true)
    m.noteRateLimited('b', 'five_hour', SEC(T0) + 3600, false)
    m.noteRateLimited('c', 'five_hour', 0, true)
    expect(broadcasts).toEqual([])
    expect(m.autoResumeList()).toEqual([])
  })

  it('同一轮连来几帧(并行子代理):时刻没变就不重复广播;时刻变了只更新 at,不再插 notice', () => {
    const r = SEC(T0) + 3600
    m.noteRateLimited('t1', 'five_hour', r, true)
    m.noteRateLimited('t1', 'five_hour', r, true)
    expect(states('t1')).toHaveLength(1)
    m.noteRateLimited('t1', 'five_hour', r + 600, true)
    expect(states('t1')).toHaveLength(2)
    expect(notices('t1')).toHaveLength(1)
  })
})

describe('L2 到点续跑', () => {
  it('到 fireAt 才发,发的是 RESUME_PROMPT;之前一毫秒不发;发之后状态清空', async () => {
    const r = SEC(T0) + 3600
    m.noteRateLimited('t1', 'five_hour', r, true)
    const at = r * 1000 + s.RESUME_GRACE_MS
    await vi.advanceTimersByTimeAsync(at - T0 - 1)
    expect(calls).toEqual([])
    await vi.advanceTimersByTimeAsync(1 + NESTED_ZERO_MS)
    expect(calls).toEqual([{ tabId: 't1', text: s.RESUME_PROMPT }])
    expect(states('t1').at(-1)).toBeNull()
    expect(m.autoResumeList()).toEqual([])
    expect(persisted()).toEqual([])
  })

  it('★ 睡眠:定时器没响,但唤醒事件一来按墙钟判 ⇒ 立刻发', async () => {
    m.noteRateLimited('t1', 'five_hour', SEC(T0) + 60, true)
    // 模拟"睡了两小时、定时器一下都没走":只拨墙钟,不推定时器。
    vi.setSystemTime(T0 + 2 * 3600_000)
    powerHandlers.get('resume')?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.map((c) => c.tabId)).toEqual(['t1'])
  })

  it('同时到点的几段错峰发:第一段立刻,第二段晚 STAGGER_MS;等待中被取消的那段不发', async () => {
    // 离 reset 要比 RETRY_FLOOR_MS 远,否则三段的 fireAt 被抬到各自 parkedAt+3min,就不是"同时到点"了
    const r = SEC(T0) + 3600
    m.noteRateLimited('a', 'five_hour', r, true)
    vi.advanceTimersByTime(1)
    m.noteRateLimited('b', 'five_hour', r, true)
    m.noteRateLimited('c', 'five_hour', r, true)
    await vi.advanceTimersByTimeAsync(r * 1000 + s.RESUME_GRACE_MS - Date.now() + NESTED_ZERO_MS)
    expect(calls.map((c) => c.tabId)).toEqual(['a'])
    m.cancelAutoResume('c', 'user')
    await vi.advanceTimersByTimeAsync(s.STAGGER_MS)
    expect(calls.map((c) => c.tabId)).toEqual(['a', 'b'])
    await vi.advanceTimersByTimeAsync(s.STAGGER_MS * 3)
    expect(calls.map((c) => c.tabId)).toEqual(['a', 'b'])
  })

  it('resumer 说标签不在了 ⇒ 静默收掉;resumer 抛了 ⇒ 说一句没发出去', async () => {
    m.setResumer(async () => false)
    m.noteRateLimited('gone', 'five_hour', SEC(T0) + 60, true)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(notices('gone')).toHaveLength(1) // 只有停车那一条
    m.setResumer(async () => {
      throw new Error('boom')
    })
    m.noteRateLimited('err', 'five_hour', SEC(Date.now()) + 60, true)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(notices('err').at(-1)).toContain('没发出去')
  })
})

describe('L3 作废', () => {
  it('人自己发了话 ⇒ 不再续跑;广播 at=null 但不插 notice', async () => {
    m.noteRateLimited('t1', 'five_hour', SEC(T0) + 60, true)
    m.cancelAutoResume('t1', 'user')
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(calls).toEqual([])
    expect(states('t1')).toEqual([expect.any(Number), null])
    expect(notices('t1')).toHaveLength(1)
    expect(persisted()).toEqual([])
  })

  it('点了取消 ⇒ 插「已取消」;标签关了 ⇒ 一声不吭', async () => {
    m.noteRateLimited('a', 'five_hour', SEC(T0) + 60, true)
    m.noteRateLimited('b', 'five_hour', SEC(T0) + 60, true)
    m.cancelAutoResume('a', 'cancel')
    m.cancelAutoResume('b', 'closed')
    expect(notices('a').at(-1)).toBe('已取消自动续跑。')
    expect(ofTab('b').filter((e) => e.kind === 'auto-resume' && e.at === null)).toEqual([])
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(calls).toEqual([])
  })

  it('没在停车时作废是空操作(runTurn 每一句都会调到)', () => {
    m.cancelAutoResume('nobody', 'user')
    expect(broadcasts).toEqual([])
  })
})

describe('L4 现在继续', () => {
  it('不等 fireAt 立刻发', async () => {
    m.noteRateLimited('t1', 'five_hour', SEC(T0) + 3600, true)
    m.resumeNow('t1')
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.map((c) => c.tabId)).toEqual(['t1'])
    expect(m.autoResumeList()).toEqual([])
  })
})

describe('L5 连续撞墙', () => {
  it(`续跑完又被拒会再停车;连续 ${3} 次续跑都又撞墙 ⇒ 不再停车,说一句交给人`, async () => {
    for (let i = 0; i < 3; i++) {
      m.noteRateLimited('t1', 'five_hour', SEC(Date.now()) + 60, true)
      expect(m.autoResumeList()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(calls).toHaveLength(i + 1)
    }
    m.noteRateLimited('t1', 'five_hour', SEC(Date.now()) + 60, true)
    expect(m.autoResumeList()).toEqual([])
    expect(notices('t1').at(-1)).toContain('不再自动续跑')
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(calls).toHaveLength(3)
  })

  it('续跑后跑了很久才再撞墙(出了记账窗口)⇒ 照常停车', async () => {
    for (let i = 0; i < 3; i++) {
      m.noteRateLimited('t1', 'five_hour', SEC(Date.now()) + 60, true)
      await vi.advanceTimersByTimeAsync(5 * 60_000)
    }
    vi.setSystemTime(Date.now() + s.STRIKE_WINDOW_MS)
    m.noteRateLimited('t1', 'five_hour', SEC(Date.now()) + 60, true)
    expect(m.autoResumeList()).toHaveLength(1)
  })
})

describe('L6 重启后接着等', () => {
  it('★ 盘上的记录:过期的在首检时发、没到点的到点发', async () => {
    diskSeed = [
      { tabId: 'overdue', window: 'five_hour', resetsAt: SEC(T0) - 3600, fireAt: T0 - 1000, parkedAt: T0 - 7200_000 },
      { tabId: 'later', window: 'five_hour', resetsAt: SEC(T0) + 1800, fireAt: T0 + 1800_000, parkedAt: T0 - 600_000 }
    ]
    await load()
    m.initLimitResume(15_000)
    expect(m.autoResumeList().map((e) => e.tabId).sort()).toEqual(['later', 'overdue'])
    await vi.advanceTimersByTimeAsync(14_999)
    expect(calls).toEqual([]) // 首检推后,别赶在窗口 hydrate 之前
    await vi.advanceTimersByTimeAsync(1 + NESTED_ZERO_MS)
    expect(calls.map((c) => c.tabId)).toEqual(['overdue'])
    await vi.advanceTimersByTimeAsync(1800_000)
    expect(calls.map((c) => c.tabId)).toEqual(['overdue', 'later'])
  })
})
