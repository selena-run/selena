// @vitest-environment jsdom
//
// 活动明细(activity-timeline.tsx):时间栏「明细」开关后面那张表 + 共用的纯函数。
// 时间栏本身(轴、待对账块、浮层)在 activity-timecol.test.tsx。
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ActivityTimelineView, TimelineRun } from '../../shared/activity'

vi.useFakeTimers({ toFake: ['Date'] })
vi.setSystemTime(new Date(2026, 9, 27, 12, 0, 0))
afterAll(() => {
  vi.useRealTimers()
})
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const { TimelineRows, ledgerText, rowDetail, shiftDay, totalsOf, localDayOf } = await import('./activity-timeline')

const at = (h: number, m: number, d = 27): string => new Date(2026, 9, d, h, m).toISOString()
const run = (kind: TimelineRun['kind'], label: string, from: [number, number], to: [number, number], over: Partial<TimelineRun> = {}): TimelineRun => ({
  start: at(...from),
  end: at(...to),
  minutes: (to[0] * 60 + to[1]) - (from[0] * 60 + from[1]),
  kind,
  label,
  titles: [],
  ...over
})
const VIEW: ActivityTimelineView = {
  day: '2026-10-27',
  runs: [
    run('selena', 'Selena 主仓', [9, 0], [9, 40], { ledger: { k: 'card' } }),
    run('browser', 'github.com', [9, 40], [10, 0], { titles: ['Pull requests', 'Issues'], ledger: { k: 'clocked', task: '写周报' } }),
    run('away', '离开', [10, 0], [10, 25]),
    run('gap', '没有采样', [10, 25], [10, 30]),
    run('clock', '看合同', [10, 30], [11, 0], { origin: 'inferred' })
  ],
  totals: { selena: 40, browser: 20, away: 25, gap: 5, clock: 30 },
  pending: { segments: 1, minutes: 40 }
}
describe('纯函数', () => {
  it('shiftDay 按本地日历翻,跨月跨年', () => {
    expect(shiftDay('2026-10-27', -1)).toBe('2026-10-26')
    expect(shiftDay('2026-10-01', -1)).toBe('2026-09-30')
    expect(shiftDay('2026-01-01', -1)).toBe('2025-12-31')
    expect(shiftDay('2026-02-28', 1)).toBe('2026-03-01')
  })
  it('totalsOf 只列有的状态,顺序固定:离开在前、数据问题在后', () => {
    expect(totalsOf(VIEW).map((t) => t.kind)).toEqual(['away', 'clock', 'selena', 'browser', 'gap'])
  })
  it('rowDetail:和状态名重复的不再写一遍;临时会议只留主题;钟带来源', () => {
    expect(rowDetail(run('im', 'IM', [9, 0], [9, 5]))).toBe('')
    expect(rowDetail(run('away', '离开', [9, 0], [9, 5]))).toBe('')
    expect(rowDetail(run('vc', '临时会议', [9, 0], [9, 5]))).toBe('')
    expect(rowDetail(run('vc', '临时会议 · 周会', [9, 0], [9, 5]))).toBe('周会')
    expect(rowDetail(run('app', 'Terminal', [9, 0], [9, 5]))).toBe('Terminal')
    expect(rowDetail(run('clock', '看合同', [9, 0], [9, 5], { origin: 'inferred' }))).toBe('看合同 · 自动开')
    expect(rowDetail(run('phone', '手机', [21, 0], [21, 5]))).toBe('')
    expect(rowDetail(run('phone', '手机 · Selena 主仓', [21, 0], [21, 5]))).toBe('Selena 主仓')
  })
  it('ledgerText:四种去向各一句,钟盖住的带待办名', () => {
    expect(ledgerText({ k: 'card' }).text).toBe('待对账')
    expect(ledgerText({ k: 'clocked', task: '写周报' }).text).toBe('已算给 写周报')
    expect(ledgerText({ k: 'ignored' }).text).toBe('丢过')
    expect(ledgerText({ k: 'short' }).text).toBe('太短,不上卡')
  })
  it('localDayOf', () => {
    expect(localDayOf(new Date(2026, 9, 27, 23, 59).getTime())).toBe('2026-10-27')
  })
})

let host: HTMLDivElement
let root: Root
const flush = async (): Promise<void> => {
  await act(async () => {})
}
const render = async (view: ActivityTimelineView = VIEW): Promise<void> => {
  act(() => root.render(<TimelineRows view={view} />))
  await flush()
}
const $ = <T extends Element = HTMLElement>(sel: string): T | null => host.querySelector<T>(sel)
const click = async (el: HTMLElement): Promise<void> => {
  act(() => el.click())
  await flush()
}
const rows = (): string[] => [...host.querySelectorAll('.tv-tl__row')].map((r) => (r as HTMLElement).dataset.kind ?? '')

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('明细表', () => {
  it('按时间顺序,gap / 离开都在;标题、自动开、来源都写出来', async () => {
    await render()
    expect(rows()).toEqual(['selena', 'browser', 'away', 'gap', 'clock'])
    const text = $('.tv-tl__list')!.textContent!
    expect(text).toContain('09:00–09:40')
    expect(text).toContain('github.com')
    expect(text).toContain('Pull requests · Issues')
    expect(text).toContain('看合同 · 自动开')
    expect(text).toContain('没有采样')
  })
  it('离开 / gap 不重复写一遍标签', async () => {
    await render()
    expect($('[data-kind="away"] .tv-tl__label')).toBeNull()
  })
  it('合计图例:离开 25 分钟', async () => {
    await render()
    const chips = [...host.querySelectorAll('.tv-tl__chip')].map((c) => c.textContent)
    expect(chips).toContain('离开 25 分钟')
    expect(chips).toContain('没有采样 5 分钟')
  })
  it('点「离开」图例只留离开的行;再点还原', async () => {
    await render()
    const chip = [...host.querySelectorAll<HTMLButtonElement>('.tv-tl__chip')].find((c) => c.textContent?.startsWith('离开'))!
    await click(chip)
    expect(rows()).toEqual(['away'])
    expect(chip.getAttribute('aria-pressed')).toBe('true')
    await click(chip)
    expect(rows()).toHaveLength(5)
  })
  it('行尾标着去向;离开 / gap / 钟没有标注', async () => {
    await render()
    expect($('[data-kind="selena"] .tv-tl__ledger')?.textContent).toBe('待对账')
    expect($('[data-kind="browser"] .tv-tl__ledger')?.textContent).toBe('已算给 写周报')
    for (const k of ['away', 'gap', 'clock']) expect($(`[data-kind="${k}"] .tv-tl__ledger`)).toBeNull()
  })
})
