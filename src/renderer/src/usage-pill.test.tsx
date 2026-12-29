// @vitest-environment jsdom
//
// 标题栏用量条:所有引擎同一个组件。钉的是「换了引擎,哪些字跟着换、明细问的是谁」。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Account } from '../../shared/account'
import type { AccountUsage } from '../../shared/agent'
import { emptyBucket, emptyParts, type UsageDetail, type UsageSource } from '../../shared/usage-detail'

const getEngineDailyUsage = vi.fn()
const usageDetail = vi.fn()
;(window as unknown as { api: unknown }).api = { platform: 'darwin', agent: { getEngineDailyUsage, usageDetail } }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { UsagePill } = await import('./usage-pill')
const { dailyCells } = await import('./account-days')

const U = (five: number, week: number): AccountUsage => ({
  available: true,
  subscriptionType: 'pro',
  windows: [
    { key: 'five_hour', label: 'Session · 5 小时', utilization: five, resetsAt: null },
    { key: 'seven_day', label: 'Weekly · 7 天', utilization: week, resetsAt: null }
  ]
})
const detail = (source: UsageSource, requests: number): UsageDetail => {
  const cell = { ...emptyBucket(), ...emptyParts(), requests, output: 100, usd: 1, usdOutput: 1 }
  return {
    source,
    logsDir: '~/logs',
    available: true,
    days: Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${17 + i}`, ...cell })),
    total: cell,
    models: [],
    projects: [],
    context: { p50: 1, p75: 1, p90: 1, p99: 1 },
    savedUsd: 0,
    computedAt: '',
    scannedFiles: 0,
    droppedFiles: 0,
    unreadableFiles: 0,
    elapsedMs: 0
  }
}

let host: HTMLDivElement
let root: Root
const flush = (): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, 0))))
const render = (over: Partial<Parameters<typeof UsagePill>[0]> = {}): void =>
  act(() =>
    root.render(
      <UsagePill engine="Codex" source="codex" usage={U(12.5, 71.3)} weekTrend={null} pinnedModelIds={[]} account={null} onFullReport={() => {}} {...over} />
    )
  )
const openDetail = async (): Promise<void> => {
  act(() => host.querySelector<HTMLButtonElement>('.usage__pill')!.click())
  act(() => host.querySelector<HTMLButtonElement>('.usage__detail-toggle')!.click())
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 23, 14))
  getEngineDailyUsage.mockReset().mockResolvedValue(null)
  usageDetail.mockReset().mockImplementation((s: UsageSource) => Promise.resolve(detail(s, 3)))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('UsagePill', () => {
  it('画最紧的那一格;tooltip 和标题都写明是哪个引擎的,换个引擎就换个名字', () => {
    render()
    const btn = host.querySelector<HTMLButtonElement>('.usage__pill')!
    expect(host.querySelector('.usage__pill-win')?.textContent).toBe('7 天')
    expect(host.querySelector('.usage__pill-pct')?.textContent).toBe('71%')
    expect(btn.title).toBe('Codex 用量 —— 5 小时 12.5% · 7 天 71.3%')
    act(() => btn.click())
    expect(host.querySelector('.usage__menu-title')?.textContent).toBe('Codex 用量 · pro')
    render({ engine: 'Claude Code', source: 'claude-code' })
    expect(host.querySelector('.usage__menu-title')?.textContent).toBe('Claude Code 用量 · pro')
  })

  it('网关账号画花费,不画订阅窗口 —— 哪个引擎都一样', () => {
    const account = {
      id: 'g',
      name: '办公网关',
      kind: 'gateway',
      protocol: 'openai',
      models: {},
      usage: { kind: 'gateway', spent: 12, limit: 100, fetchedAt: '2026-12-23T00:00:00Z' }
    } as unknown as Account
    render({ account })
    expect(host.querySelector('.usage__pill-pct')?.textContent).toBe('$12.00')
    expect(host.textContent).not.toContain('71%')
  })

  it('点开「详情」才去要明细,要的是这个引擎的;没有整个账号的数就画会话日志里的 7 天', async () => {
    render()
    expect(usageDetail).not.toHaveBeenCalled()
    await openDetail()
    expect(usageDetail).toHaveBeenCalledWith('codex')
    expect(getEngineDailyUsage).not.toHaveBeenCalled()
    expect(host.querySelector('.usage__daily')).toBeNull()
    expect(host.querySelectorAll('.uzd__col')).toHaveLength(7)
    expect(host.querySelector('.uzd__note')?.textContent).toContain('OpenAI')
  })
})

describe('整个账号每天的 token', () => {
  const DAYS = [
    { date: '2026-12-21', tokens: 16_000_000 },
    { date: '2026-12-22', tokens: 51_000_000 }
  ]

  it('跨月补齐成连续的日子;没给的是 null,不是 0', () => {
    expect(dailyCells([{ date: '2026-11-30', tokens: 5 }], new Date(2026, 11, 2, 9), 4)).toEqual([
      { date: '2026-11-29', tokens: null },
      { date: '2026-11-30', tokens: 5 },
      { date: '2026-12-01', tokens: null },
      { date: '2026-12-02', tokens: null }
    ])
  })

  it('有就占「每天」那一格:14 根,最高那天满格;今天没给时写「还没统计出来」', async () => {
    getEngineDailyUsage.mockResolvedValue(DAYS)
    render({ dailyProjectId: 'p1' })
    await openDetail()
    expect(getEngineDailyUsage).toHaveBeenCalledWith('p1')
    const cols = [...host.querySelectorAll<HTMLElement>('.uzd__col')]
    expect(cols).toHaveLength(14)
    expect(cols[12]!.style.height).toBe('48px')
    expect(cols[12]!.getAttribute('aria-label')).toBe('2026-12-22 51 M token')
    expect(cols[13]!.getAttribute('aria-label')).toBe('2026-12-23 还没统计出来')
    expect(cols[10]!.getAttribute('aria-label')).toBe('2026-12-20 没有记录')
    expect(host.textContent).toContain('整个账号 · 近 14 天 67 M token')
  })

  it('这台机器没有会话日志:整个账号的那份照画,再说明日志是空的', async () => {
    getEngineDailyUsage.mockResolvedValue(DAYS)
    usageDetail.mockResolvedValue(detail('codex', 0))
    render({ dailyProjectId: 'p1' })
    await openDetail()
    expect(host.querySelectorAll('.usage__daily .uzd__col')).toHaveLength(14)
    expect(host.querySelector('.uzd__empty')?.textContent).toContain('Codex')
  })

  it('问失败了:退回会话日志里的 7 天,不停在「读取中」', async () => {
    getEngineDailyUsage.mockRejectedValue(new Error('x'))
    render({ dailyProjectId: 'p1' })
    await openDetail()
    expect(host.querySelector('.usage__daily')).toBeNull()
    expect(host.querySelectorAll('.uzd__col')).toHaveLength(7)
  })
})
