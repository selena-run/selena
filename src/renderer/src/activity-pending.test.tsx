// @vitest-environment jsdom
//
// 「还有多少时间没对上」那一份全局状态(activity-pending.ts):标题栏琥珀点 + 时间栏共用。
// 钉:提示文案、重拉的几个时机、并发重拉只认最后一次。
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ReconcilePending } from '../../shared/activity'

vi.useFakeTimers({ toFake: ['Date'] })
vi.setSystemTime(new Date(2026, 9, 27, 12, 0, 0))
afterAll(() => {
  vi.useRealTimers()
})
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const { fmtMinutes, dayLabel, pendingTitle, hasWorkPending, refreshPending, usePendingReconcile, _resetPendingForTest } = await import('./activity-pending')

describe('文案', () => {
  it('分钟换算', () => {
    expect(fmtMinutes(45)).toBe('45 分钟')
    expect(fmtMinutes(80)).toBe('1 小时 20 分')
    expect(fmtMinutes(120)).toBe('2 小时')
  })
  it('日子', () => {
    const now = Date.now()
    expect(dayLabel('2026-10-27', now)).toBe('今天')
    expect(dayLabel('2026-10-26', now)).toBe('昨天')
    expect(dayLabel('2026-10-25', now)).toBe('前天')
    expect(dayLabel('2026-10-20', now)).toBe('10月20日')
  })
  it('标题栏按钮的提示:新的在前,合计时长;没有就是「待办」', () => {
    const now = Date.now()
    expect(pendingTitle([], now)).toBe('待办')
    expect(pendingTitle([{ day: '2026-10-26', segments: 0, minutes: 0 }], now)).toBe('待办')
    expect(
      pendingTitle(
        [
          { day: '2026-10-26', segments: 2, minutes: 40 },
          { day: '2026-10-27', segments: 4, minutes: 174 }
        ],
        now
      )
    ).toBe('待办 · 今天 4 段、昨天 2 段没对上(共 3 小时 34 分)')
  })
  it('建议丢掉的(夜里锁屏 / 午饭 / 你常丢的)不算进「没对上」,另起一句;只剩它们时琥珀点不亮', () => {
    const now = Date.now()
    const p = [
      { day: '2026-10-26', segments: 3, minutes: 520, suggestDrop: { segments: 2, minutes: 500 } },
      { day: '2026-10-27', segments: 1, minutes: 60, suggestDrop: { segments: 1, minutes: 60 } }
    ]
    expect(pendingTitle(p, now)).toBe('待办 · 昨天 1 段没对上(共 20 分钟);另有 3 段建议丢掉(休息时间 / 你常丢的)')
    expect(hasWorkPending(p)).toBe(true)
    const rest = [{ day: '2026-10-27', segments: 1, minutes: 60, suggestDrop: { segments: 1, minutes: 60 } }]
    expect(pendingTitle(rest, now)).toBe('待办 · 另有 1 段建议丢掉(休息时间 / 你常丢的)')
    expect(hasWorkPending(rest)).toBe(false)
    expect(hasWorkPending([])).toBe(false)
  })
})

let host: HTMLDivElement
let root: Root
let seen: ReconcilePending[] = []
let push: (() => void) | null = null
let pending: ReturnType<typeof vi.fn>
function Probe(): null {
  seen = usePendingReconcile()
  return null
}
const flush = async (): Promise<void> => {
  await act(async () => {})
}

beforeEach(() => {
  _resetPendingForTest()
  pending = vi.fn(async () => [
    { day: '2026-10-27', segments: 2, minutes: 30 },
    { day: '2026-10-26', segments: 0, minutes: 0 }
  ])
  ;(window as unknown as { api: unknown }).api = {
    platform: 'darwin',
    activity: {
      pending,
      onPendingChanged: vi.fn((cb: () => void) => {
        push = cb
        return () => {
          push = null
        }
      })
    }
  }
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

describe('全局那一份', () => {
  it('第一个订阅者挂上就拉一次;0 段的天滤掉', async () => {
    act(() => root.render(<Probe />))
    await flush()
    expect(pending).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([{ day: '2026-10-27', segments: 2, minutes: 30 }])
  })
  it('主进程喊 onPendingChanged / 窗口拿回焦点 ⇒ 重拉', async () => {
    act(() => root.render(<Probe />))
    await flush()
    pending.mockResolvedValueOnce([])
    act(() => push?.())
    await flush()
    expect(pending).toHaveBeenCalledTimes(2)
    expect(seen).toEqual([])
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await flush()
    expect(pending).toHaveBeenCalledTimes(3)
  })
  it('并发两次:先发的晚回来不许盖掉后发的', async () => {
    act(() => root.render(<Probe />))
    await flush()
    let slow: (v: ReconcilePending[]) => void = () => {}
    pending.mockImplementationOnce(() => new Promise<ReconcilePending[]>((r) => (slow = r)))
    pending.mockResolvedValueOnce([{ day: '2026-10-27', segments: 1, minutes: 5 }])
    const a = refreshPending()
    const b = refreshPending()
    await act(async () => {
      await b
    })
    slow([{ day: '2026-10-27', segments: 9, minutes: 99 }])
    await act(async () => {
      await a
    })
    expect(seen).toEqual([{ day: '2026-10-27', segments: 1, minutes: 5 }])
  })
  it('最后一个订阅者走了就停(不再听 onPendingChanged)', async () => {
    act(() => root.render(<Probe />))
    await flush()
    expect(push).not.toBeNull()
    act(() => root.render(<></>))
    expect(push).toBeNull()
  })
})
