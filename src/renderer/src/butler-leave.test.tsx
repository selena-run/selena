// @vitest-environment jsdom
//
// 秘书面板的**退场那一段**(`useButlerLeave`)—— 2026-08-13 用户 #1「弹出时有动画,隐藏时
// 缺少动画」。抽屉是常驻挂载的,收起只是 `display: none`,所以"多留 0.24s 演完再真的消失"
// 这件事没有 CSS 可以单独完成,必须有一个状态位;而这个状态位一旦算错,坏法是两种**都很难看**
// 的极端:
//   · 该进不进 ⇒ 又回到一帧消失(就是用户报的这个 bug 本身);
//   · 该出不出 ⇒ 一张点不动的卡赖在屏幕上(`.is-leaving` 带 pointer-events: none,
//     所以它还会吃掉视觉之外的一次点击 —— 用户只会觉得"这一下点空了")。
// 两种都不会报错,只能靠这份钉住。
//
// 照 useVoiceInput.test.tsx 的路子:文件级 docblock 开 jsdom,真挂载 + act(),不引
// testing-library。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { butlerLeaveMs, useButlerLeave } from './useButler'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 每次渲染读到的 leaving —— 用例断言的就是它的时间序。 */
let leaving = false
function Probe({ shown }: { shown: boolean }): React.ReactElement {
  leaving = useButlerLeave(shown)
  return <div />
}

let host: HTMLDivElement
let root: Root

/** 少动效档位的开关。jsdom 自带的 matchMedia 恒 matches: false,要造假才测得到那一档。 */
function setReduceMotion(on: boolean): void {
  ;(window as unknown as { matchMedia: unknown }).matchMedia = vi.fn((q: string) => ({
    matches: on && /reduce/.test(q),
    media: q,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }))
}

beforeEach(() => {
  vi.useFakeTimers()
  leaving = false
  setReduceMotion(false)
  // jsdom 不加载 styles.css,`--butler-leave-dur` 得自己挂上 —— hook 读的是**计算样式**,
  // 所以这里挂在 documentElement 的内联样式上(和真实运行时同一个读取路径)。
  document.documentElement.style.setProperty('--butler-leave-dur', '0.24s')
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.documentElement.style.removeProperty('--butler-leave-dur')
  vi.useRealTimers()
})

describe('useButlerLeave · 关了之后还留多久', () => {
  it('时长读的是 CSS 那个变量(不是代码里另写一个数)', () => {
    expect(butlerLeaveMs()).toBe(240)
    document.documentElement.style.setProperty('--butler-leave-dur', '400ms')
    expect(butlerLeaveMs()).toBe(400)
  })

  it('变量读不到就**不进**退场态 —— 宁可没有动画,也不要一张卡卡在屏幕上', () => {
    document.documentElement.style.removeProperty('--butler-leave-dur')
    expect(butlerLeaveMs()).toBe(0)
    act(() => root.render(<Probe shown={true} />))
    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(false)
  })

  it('从开到关:先进退场态,一个时长之后自己退出', () => {
    act(() => root.render(<Probe shown={true} />))
    expect(leaving).toBe(false)

    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(true)

    // 差一点点的时候还在演 —— 定时器比动画早一步的话,最后那几帧会被 display:none 切掉。
    act(() => vi.advanceTimersByTime(239))
    expect(leaving).toBe(true)

    act(() => vi.advanceTimersByTime(1))
    expect(leaving).toBe(false)
  })

  it('首次挂载就是关着的 ⇒ 不算"刚关上",不进退场态', () => {
    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(false)
    act(() => vi.advanceTimersByTime(500))
    expect(leaving).toBe(false)
  })

  it('退场演到一半又打开:立刻退出退场态(出场动画从头跑,不和退场叠着)', () => {
    act(() => root.render(<Probe shown={true} />))
    act(() => root.render(<Probe shown={false} />))
    act(() => vi.advanceTimersByTime(100))
    expect(leaving).toBe(true)

    act(() => root.render(<Probe shown={true} />))
    expect(leaving).toBe(false)
    // ⚠️ 旧定时器必须已经作废:它要是还活着,140ms 后会把 leaving 再置一次 —— 那一下
    //    会把正在跑的出场动画换成退场的类名(卡当场淡出),而 shown 明明是 true。
    act(() => vi.advanceTimersByTime(500))
    expect(leaving).toBe(false)
  })

  it('少动效档位:直接一帧消失,不进退场态', () => {
    setReduceMotion(true)
    act(() => root.render(<Probe shown={true} />))
    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(false)
  })
})
