// @vitest-environment jsdom
//
// AnchoredPopover(ui-shared.tsx)落位的两件事,2026-12-22 一起修的:
//  ① `data-anchored-enter` —— 落位那一刻在哪一边,只定一次。styles.css ⑤c 拿它给上方浮层换成纯淡入;
//     换边后不能跟着变(变了 animation-name 会重播入场)。
//  ② ResizeObserver 里重新落位要**同步**写进 DOM。只 setPos 的话 React 排到下一个宏任务才渲染,
//     这一帧按旧 top 画出去 ⇒ 上方浮层长高时整块往下盖住锚点按钮一帧(「记忆」浮层的黑边)。
//     真浏览器里的那一帧由 e2e/labs/_ctxpop-clip-probe.mjs C5 钉;这里钉"回调返回时 style 已经是新值"。
//
// jsdom 不排版,几何全靠打桩:锚点自带一份 rect,浮层的高度从 `boxH` 读。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { resetCancelStack } from './cancel-stack'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    clipboard: { writeText: () => {} }
  }
})
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 记下浮层那只 RO 的回调,测试里手动"触发一次尺寸变化"。 */
let roCallbacks: Array<() => void> = []
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  constructor(cb: () => void) {
    roCallbacks.push(cb)
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const { AnchoredPopover } = await import('./ui-shared')

const VH = 800
let boxH = 100
const BOX_W = 300

function rect(left: number, top: number, w: number, h: number): DOMRect {
  return { left, top, width: w, height: h, right: left + w, bottom: top + h, x: left, y: top, toJSON: () => ({}) } as DOMRect
}

let host: HTMLDivElement
let root: Root
let anchor: HTMLButtonElement
const origRect = HTMLElement.prototype.getBoundingClientRect

beforeEach(() => {
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: VH })
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 })
  // 浮层(以及别的一切)按 boxH 量;锚点下面自己覆写。
  HTMLElement.prototype.getBoundingClientRect = function () {
    return rect(0, 0, BOX_W, boxH)
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  anchor = document.createElement('button')
  document.body.appendChild(anchor)
  root = createRoot(host)
  roCallbacks = []
  boxH = 100
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  anchor.remove()
  HTMLElement.prototype.getBoundingClientRect = origRect
  resetCancelStack()
})

function anchorAt(top: number): void {
  anchor.getBoundingClientRect = () => rect(400, top, 60, 20)
}

async function open(align?: 'left' | 'right' | 'beside-left'): Promise<HTMLElement> {
  await act(async () =>
    root.render(
      <AnchoredPopover anchor={anchor} onClose={() => {}} className="probe-pop" align={align}>
        x
      </AnchoredPopover>
    )
  )
  const el = document.querySelector<HTMLElement>('.probe-pop')
  if (!el) throw new Error('没找到 .probe-pop')
  return el
}

describe('AnchoredPopover:data-anchored-enter', () => {
  it('锚点贴着窗口底 ⇒ 落上方,enter=above', async () => {
    anchorAt(VH - 40)
    const el = await open()
    expect(el.dataset.anchored).toBe('placed')
    expect(el.dataset.anchoredEnter).toBe('above')
    expect(parseFloat(el.style.top)).toBe(VH - 40 - boxH - 6)
  })

  it('锚点在上面 ⇒ 落下方,enter=below', async () => {
    anchorAt(40)
    const el = await open()
    expect(el.dataset.anchoredEnter).toBe('below')
    expect(parseFloat(el.style.top)).toBe(40 + 20 + 6)
  })

  it('beside-left ⇒ enter=beside(不算上方,照旧上滑)', async () => {
    anchorAt(VH - 40)
    const el = await open('beside-left')
    expect(el.dataset.anchoredEnter).toBe('beside')
  })

  it('★ 开着时长高、从下方换到上方:enter 不跟着变(否则入场动画会重播)', async () => {
    anchorAt(300)
    const el = await open()
    expect(el.dataset.anchoredEnter).toBe('below')
    boxH = 600 // 300+20+6+600 > 794 ⇒ 下方放不下,换到上方
    await act(async () => roCallbacks.forEach((cb) => cb()))
    expect(parseFloat(el.style.top)).toBe(6) // 确实换边了(上方也放不下,夹到 6)—— 否则这条没有分辨力
    expect(el.dataset.anchoredEnter).toBe('below')
  })
})

describe('AnchoredPopover:RO 里重新落位是同步的', () => {
  it('★ 上方浮层长高:RO 回调一返回,style.top 就已是新值(不等 React 下一轮渲染)', async () => {
    anchorAt(VH - 40)
    const el = await open()
    const before = parseFloat(el.style.top)
    boxH = 300
    // 故意**不包 act**:act 会把 React 的更新冲干净,那样只 setPos 也能读到新值,没有分辨力。
    // 关掉 act 环境标志,免得 React 为这次"act 外的更新"打警告刷屏。
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    try {
      roCallbacks.forEach((cb) => cb())
      const now = parseFloat(el.style.top)
      expect(now).toBe(VH - 40 - 300 - 6)
      expect(now).not.toBe(before)
    } finally {
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    }
    await act(async () => {}) // 让排着的 setPos 落地,state 和 DOM 一致
    expect(parseFloat(el.style.top)).toBe(VH - 40 - 300 - 6)
  })
})
