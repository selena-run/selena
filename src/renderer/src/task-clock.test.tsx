// @vitest-environment jsdom
//
// 待办计时的逐秒走字(task-clock.tsx,optimization-review §4 P3)。
//
// 钉三件事:
//   ① 读数本身(elapsedSecSince):整秒、负数夹 0、坏串给 0。
//   ② 走钟**只在叶子里**:<TaskClockText> 每秒换字,而它的父组件一次都不重渲 —— 这正是把
//      `nowTick` 从 App 顶层挪下来的全部意义。父组件渲染计数是判据。
//   ③ enabled={false} 不走钟(藏着的面板不该每秒渲),翻回 true 那一下读数是新的。
//   ④ useMinuteTick:只在整分钟重渲一次,关掉就不装定时器。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { elapsedSecSince, TaskClockText, useMinuteTick, useTaskElapsedSec } from './task-clock'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.parse('2026-10-30T10:00:00.000Z')
const START = new Date(T0).toISOString()

describe('elapsedSecSince', () => {
  it('整秒向下取', () => {
    expect(elapsedSecSince(START, T0 + 61_999)).toBe(61)
  })
  it('开始时刻在未来(时钟回拨)夹到 0', () => {
    expect(elapsedSecSince(START, T0 - 5_000)).toBe(0)
  })
  it('读不出来的时间串给 0,不是 NaN', () => {
    expect(elapsedSecSince('not a date', T0)).toBe(0)
  })
})

describe('走钟只在叶子里', () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0 + 5_000)
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
  })

  it('<TaskClockText> 每秒换字,父组件不跟着重渲', () => {
    let parentRenders = 0
    function Parent(): React.ReactNode {
      parentRenders++
      return (
        <span data-t="pill">
          <TaskClockText start={START} />
        </span>
      )
    }
    act(() => root.render(<Parent />))
    expect(host.textContent).toBe('00:00:05')
    const before = parentRenders
    act(() => {
      vi.advanceTimersByTime(3_000)
    })
    expect(host.textContent).toBe('00:00:08')
    expect(parentRenders).toBe(before)
  })

  it('enabled={false} 不走钟;翻回 true 那一下读数是新的', () => {
    let renders = 0
    function Leaf({ start, enabled }: { start: string | null; enabled: boolean }): React.ReactNode {
      renders++
      return <b>{useTaskElapsedSec(start, enabled)}</b>
    }
    const tick = (ms: number): void => act(() => void vi.advanceTimersByTime(ms))
    act(() => root.render(<Leaf start={START} enabled />))
    expect(host.textContent).toBe('5')
    tick(2_000)
    expect(host.textContent).toBe('7')

    act(() => root.render(<Leaf start={START} enabled={false} />))
    const frozenAt = renders
    tick(10_000)
    expect(renders).toBe(frozenAt) // 藏着 ⇒ 一次都不渲

    act(() => root.render(<Leaf start={START} enabled />))
    expect(host.textContent).toBe('17') // 不是停走那刻的 7(或 8)

    act(() => root.render(<Leaf start={null} enabled />))
    expect(host.textContent).toBe('0')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('useMinuteTick:对齐整分钟,一分钟只重渲一次;关掉就没有定时器', () => {
    let renders = 0
    function Pane({ on }: { on: boolean }): React.ReactNode {
      renders++
      useMinuteTick(on)
      return null
    }
    act(() => root.render(<Pane on />)) // 此刻是 :05
    const r0 = renders
    act(() => void vi.advanceTimersByTime(54_000))
    expect(renders).toBe(r0)
    act(() => void vi.advanceTimersByTime(1_000)) // 到 :00
    expect(renders).toBe(r0 + 1)
    act(() => void vi.advanceTimersByTime(60_000))
    expect(renders).toBe(r0 + 2)
    act(() => root.render(<Pane on={false} />))
    expect(vi.getTimerCount()).toBe(0)
  })
})
