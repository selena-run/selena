// @vitest-environment jsdom
//
// `useHangerAnchor` 的 measure 读写时机。钉的是一种**不会报错、只会卡**的坏法:
//
//   2026-12-21 trace:窗口 resize 一次主线程卡 1.5s。measure 先往 `:root` 写 `--bh-*`,
//   紧跟着 `getComputedStyle(html).getPropertyValue('--butler-top')`,`:root` 上的自定义属性
//   一变整棵树(18.8 万节点)都得重算继承,这一读把它逼成同步的 1.4s。
//
//   ① computed style 只在 main 还没推过卡的位置(`d` 为空)时才读 —— 推过之后那个数用不上;
//   ② `:root` 上的变量值没变就不写(ResizeObserver/MutationObserver/onBounds 多数触发都是同值)。
//
// jsdom 里没有样式重算可量,所以判据落在**调用次数**上:getComputedStyle 调了几次、
// `<html>` 的 style.setProperty 被调了几次。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useHangerAnchor } from './butler-hanger'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  disconnect(): void {}
}

type Rect = { x: number; y: number; width: number; visible: boolean }

function Probe(): null {
  useHangerAnchor(false)
  return null
}

let host: HTMLDivElement
let root: Root
let btn: HTMLButtonElement
/** 按钮此刻的位置 —— 改它再派 resize,就是「窗口变宽、按钮被推着走」。 */
let btnLeft = 1000
let pushBounds: ((r: Rect) => void) | null = null
let gcs: ReturnType<typeof vi.spyOn>
/** 只记 `<html>` 内联样式上的写入。 */
let writes: string[] = []

beforeEach(() => {
  btnLeft = 1000
  writes = []
  pushBounds = null
  host = document.createElement('div')
  document.body.appendChild(host)
  btn = document.createElement('button')
  btn.className = 'titlebar__butler-btn'
  btn.getBoundingClientRect = () =>
    ({ left: btnLeft, width: 30, top: 10, bottom: 41.5, right: btnLeft + 30, height: 31.5 }) as DOMRect
  document.body.appendChild(btn)
  ;(window as unknown as { api: unknown }).api = {
    butlerView: {
      hangerSync: () => {},
      onBounds: (cb: (r: Rect) => void) => {
        pushBounds = cb
        return () => {}
      }
    }
  }
  gcs = vi.spyOn(window, 'getComputedStyle')
  const html = document.documentElement.style
  const orig = html.setProperty.bind(html)
  vi.spyOn(html, 'setProperty').mockImplementation((name: string, value: string | null, prio?: string) => {
    writes.push(name)
    orig(name, value, prio)
  })
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  host.remove()
  btn.remove()
  for (const n of ['--bh-x', '--bh-top', '--bh-hang', '--bh-cable-dur']) document.documentElement.style.removeProperty(n)
  delete (window as unknown as { api?: unknown }).api
})

/** main 推一次卡的位置过来(`onBounds`)。 */
const push = (r: Rect): void => {
  const cb = pushBounds
  if (!cb) throw new Error('useHangerAnchor 没订阅 onBounds')
  act(() => cb(r))
}

const resize = (): void => {
  act(() => {
    window.dispatchEvent(new Event('resize'))
  })
}

describe('useHangerAnchor · 读写时机', () => {
  it('main 还没推过卡的位置 ⇒ 退回读 --butler-top;推过之后 resize 不再读 computed style', () => {
    act(() => root.render(<Probe />))
    // 挂载那次:d 还没到,只能读 CSS 那条兜底
    expect(gcs).toHaveBeenCalled()
    push({ x: 760, y: 58, width: 420, visible: true })
    gcs.mockClear()
    btnLeft = 1100
    resize()
    resize()
    expect(gcs).not.toHaveBeenCalled()
    // 值确实跟着按钮走了 —— 不是因为 measure 根本没跑才没读
    expect(document.documentElement.style.getPropertyValue('--bh-x')).toBe('1115.00px')
    expect(document.documentElement.style.getPropertyValue('--bh-hang')).toBe('355.00px')
  })

  it('按钮没挪 ⇒ resize 一个 :root 变量都不写;挪了 ⇒ 只写变了的那几条', () => {
    act(() => root.render(<Probe />))
    push({ x: 760, y: 58, width: 420, visible: true })
    writes = []
    resize()
    resize()
    expect(writes).toEqual([])
    btnLeft = 1100
    resize()
    // bottom 没变 ⇒ --bh-top 不写;缝没变 ⇒ --bh-cable-dur 不写
    expect(writes.sort()).toEqual(['--bh-hang', '--bh-x'])
  })
})
