// @vitest-environment jsdom
//
// 引擎自己报的额度(Codex)怎么收:按项目问、45s 心跳、没问到时拿上次那份顶着、不同账号各存各的。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AccountUsage, EngineUsageReading } from '../../shared/agent'

const getEngineUsage = vi.fn()
;(window as unknown as { api: unknown }).api = { platform: 'darwin', agent: { getEngineUsage } }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useEngineUsage, takeReading, takeVouchers } = await import('./useEngineUsage')
const { USAGE_POLL_MS } = await import('./useAccountUsage')

const HOUR = 3600_000
const NOW = new Date(2026, 11, 23, 14).getTime()
const at = (ms: number): string => new Date(ms).toISOString()
const U = (five: number, week: number, fiveReset = NOW + HOUR, weekReset = NOW + 48 * HOUR): AccountUsage => ({
  available: true,
  subscriptionType: 'pro',
  windows: [
    { key: 'five_hour', label: 'Session · 5 小时', utilization: five, resetsAt: at(fiveReset) },
    { key: 'seven_day', label: 'Weekly · 7 天', utilization: week, resetsAt: at(weekReset) }
  ]
})
const R = (usage: AccountUsage | null, account = 'codex:own', at = usage ? NOW : 0): EngineUsageReading => ({ account, usage, at, vouchers: null })
const NO_QUOTA: AccountUsage = { available: false, subscriptionType: null, windows: [] }

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  getEngineUsage.mockReset()
})
afterEach(() => vi.useRealTimers())

describe('takeReading', () => {
  it('问到了就存下来;之后引擎还没起过(usage: null)时拿它顶着', () => {
    expect(takeReading(R(U(10, 20)), NOW).usage).toEqual(U(10, 20))
    expect(takeReading(R(null), NOW + 60_000).usage).toEqual(U(10, 20))
  })

  it('顶着的那份里过了重置时刻的窗口归 0;全翻篇了就不画', () => {
    takeReading(R(U(100, 20)), NOW)
    expect(takeReading(R(null), NOW + 2 * HOUR).usage?.windows.map((w) => [w.utilization, w.resetsAt === null])).toEqual([
      [0, true],
      [20, false]
    ])
    expect(takeReading(R(null), NOW + 49 * HOUR).usage).toBeNull()
  })

  it('账号明确没有套餐额度(API key):不画,上次那份也清掉', () => {
    takeReading(R(U(10, 20)), NOW)
    expect(takeReading(R(NO_QUOTA, 'codex:own', NOW + 1), NOW + 1).usage).toBeNull()
    expect(takeReading(R(null), NOW).usage).toBeNull()
  })

  it('两个账号各存各的', () => {
    takeReading(R(U(10, 20), 'codex:own'), NOW)
    takeReading(R(U(70, 80), 'codex:a2'), NOW)
    expect(takeReading(R(null, 'codex:own'), NOW).usage).toEqual(U(10, 20))
    expect(takeReading(R(null, 'codex:a2'), NOW).usage).toEqual(U(70, 80))
  })

  it('7 天那格一笔一笔攒成曲线,重开后接着上次的', () => {
    takeReading(R(U(10, 20)), NOW)
    const v = takeReading(R(U(10, 25), 'codex:own', NOW + 60_000), NOW + 60_000)
    expect(v.weekTrend?.runs.map((r) => r.u)).toEqual([20, 25])
    expect(takeReading(R(null), NOW + 120_000).weekTrend?.runs.map((r) => r.u)).toEqual([20, 25])
  })

  it('★ 引擎进程退出后一直回同一份旧读数:不盖掉别处问到的新值,曲线不记成「重置过」,也不画成平线', () => {
    takeReading(R(U(10, 40)), NOW)
    takeReading(R(U(10, 60), 'codex:own', NOW + 60_000), NOW + 60_000)
    const v = takeReading(R(U(10, 40)), NOW + 120_000)
    expect(v.usage).toEqual(U(10, 60))
    expect(v.weekTrend?.runs).toEqual([
      { t0: NOW, t1: NOW, u: 40 },
      { t0: NOW + 60_000, t1: NOW + 60_000, u: 60 }
    ])
  })

  it('更新的读数变小了 = 真的重置,照收', () => {
    takeReading(R(U(10, 60)), NOW)
    const v = takeReading(R(U(10, 5), 'codex:own', NOW + 60_000), NOW + 60_000)
    expect(v.usage).toEqual(U(10, 5))
    expect(v.weekTrend?.runs.map((r) => r.u)).toEqual([60, 5])
  })

  it('存坏了的那份当没有', () => {
    localStorage.setItem('selena:engine-usage:codex:own', '{"available":true')
    expect(takeReading(R(null), NOW)).toEqual({ usage: null, weekTrend: null })
  })
})

describe('takeVouchers', () => {
  const V = (ids: string[], fetchedAt: number) => ({ vouchers: ids.map((id) => ({ id, kind: 'full' as const, left: 1, endsAt: null, label: '' })), fetchedAt })
  it('没带就用上次那份;旧的不盖新的;按账号分开', () => {
    expect(takeVouchers({ account: 'codex:own', vouchers: null })).toBeNull()
    expect(takeVouchers({ account: 'codex:own', vouchers: V(['a'], 2) })?.vouchers).toHaveLength(1)
    expect(takeVouchers({ account: 'codex:own', vouchers: null })).toEqual(V(['a'], 2))
    expect(takeVouchers({ account: 'codex:own', vouchers: V([], 1) })).toEqual(V(['a'], 2))
    expect(takeVouchers({ account: 'codex:own', vouchers: V([], 3) })).toEqual(V([], 3))
    expect(takeVouchers({ account: 'codex:a2', vouchers: null })).toBeNull()
  })
})

describe('useEngineUsage', () => {
  let host: HTMLDivElement
  let root: Root
  const seen: Array<AccountUsage | null> = []
  function Probe({ pid, enabled, k, b }: { pid: string; enabled: boolean; k: number; b: string }): null {
    seen.push(useEngineUsage(pid, b, enabled, k).usage)
    return null
  }
  const show = async (pid: string, enabled: boolean, k: number, b = 'cx:own'): Promise<void> => {
    await act(async () => {
      root.render(<Probe pid={pid} enabled={enabled} k={k} b={b} />)
      await Promise.resolve()
      await Promise.resolve()
    })
  }
  beforeEach(() => {
    seen.length = 0
    host = document.createElement('div')
    root = createRoot(host)
  })
  afterEach(() => act(() => root.unmount()))

  it('按项目问、45s 心跳;关着(引擎不自己报额度)一次都不问', async () => {
    getEngineUsage.mockResolvedValue(R(U(10, 20)))
    await show('p1', false, 0)
    expect(getEngineUsage).not.toHaveBeenCalled()
    await show('p1', true, 0)
    expect(getEngineUsage).toHaveBeenLastCalledWith('p1')
    expect(seen.at(-1)).toEqual(U(10, 20))
    await act(async () => {
      vi.advanceTimersByTime(USAGE_POLL_MS)
    })
    expect(getEngineUsage).toHaveBeenCalledTimes(2)
  })

  it('refreshKey 变了重问但不清;换到没问过的项目先是空的;切回来直接是上次那份', async () => {
    getEngineUsage.mockResolvedValue(R(U(10, 20)))
    await show('p1', true, 0)
    getEngineUsage.mockReturnValue(new Promise(() => {})) // 之后都问不回来
    seen.length = 0
    await show('p1', true, 1)
    expect(getEngineUsage).toHaveBeenCalledTimes(2)
    expect(seen.every((u) => u !== null)).toBe(true)
    await show('p2', true, 1)
    expect(seen.at(-1)).toBeNull()
    await show('p1', true, 1)
    expect(seen.at(-1)).toEqual(U(10, 20))
  })
  it('★ 同一个项目换了账号 / 节点:立刻重问,旧账号的数当场撤下', async () => {
    getEngineUsage.mockResolvedValue(R(U(10, 20)))
    await show('p1', true, 0)
    getEngineUsage.mockReturnValue(new Promise(() => {}))
    seen.length = 0
    await show('p1', true, 0, 'cx:a2')
    expect(getEngineUsage).toHaveBeenCalledTimes(2)
    expect(seen.every((u) => u === null)).toBe(true)
  })
})
