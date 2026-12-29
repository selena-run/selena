// @vitest-environment jsdom
//
// `sash.ts` —— 钉的是那个"分隔条松了手还在跟"的 bug 本体。
//
// 现场:右侧预览是 `<iframe>`,拖 sash 拖过它上方时,鼠标事件派发进**子文档**,宿主
// window 收不到那一下 up。旧实现(window 上挂 mousemove/mouseup)于是永远不收尾:
// 监听器不摘、body 的 cursor/userSelect 不还原,回到宿主区域鼠标一动它又跟着走 ——
// 用户看到的就是"已经松开鼠标了,还跟着变化,像是还按着"。
//
// jsdom 里跨 iframe 的事件路由和 pointer capture 都不存在(setPointerCapture 在
// jsdom 里压根没实现),所以这里**不**去仿真 iframe,而是钉住那三条能在 DOM 层验的
// 不变量 —— 它们合起来就是"卡不死":
//   ① up 丢了也能收尾:下一下 buttons===0 的 move 必须立刻结束,且不再当成拖拽;
//   ② 收尾**恰好一次**,且必须把全局态(html.is-sashing / 盖满窗口的那块透明板)
//      还干净 —— `.is-sashing` 正是 CSS 关掉 iframe 命中的那个钩子,漏摘的话预览就
//      永远点不动了,比原 bug 更糟;
//   ③ 收尾之后再来的 move 一律不算数(监听器真的摘了)。
// 真实浏览器里的 iframe 行为由人工验(见文件末尾那条注释)。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { startSashDrag } from './sash'

/** jsdom 没有 PointerEvent 构造器 —— 拿 Event 补出用到的那几个字段。 */
function pointerEvent(
  type: string,
  init: { pointerId?: number; buttons?: number; clientX?: number; clientY?: number } = {}
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(ev, {
    pointerId: init.pointerId ?? 1,
    buttons: init.buttons ?? 1,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0
  })
  return ev
}

/** 伪造 React 的 onPointerDown 参数(只用到这四样)。 */
function downOn(el: HTMLElement, opts: { button?: number; pointerId?: number } = {}) {
  return {
    button: opts.button ?? 0,
    pointerId: opts.pointerId ?? 1,
    currentTarget: el,
    preventDefault: vi.fn()
  } as unknown as Parameters<typeof startSashDrag>[0]
}

let el: HTMLElement

const shield = (): HTMLElement | null => document.querySelector<HTMLElement>('.sash-shield')

beforeEach(() => {
  el = document.createElement('div')
  document.body.appendChild(el)
})

afterEach(() => {
  el.remove()
  document.documentElement.classList.remove('is-sashing')
  shield()?.remove()
})

describe('startSashDrag · 拖拽期间的全局态', () => {
  it('按下就挂上 is-sashing 与 col-resize,松手全部还原', () => {
    const onEnd = vi.fn()
    startSashDrag(downOn(el), { cursor: 'col-resize', onMove: () => {}, onEnd })

    // `.is-sashing` = CSS 里关掉 iframe/webview 命中的钩子,漏了这条 bug 就还在
    expect(document.documentElement.classList.contains('is-sashing')).toBe(true)
    expect(shield()?.style.cursor).toBe('col-resize')
    // body 上不许写可继承属性 —— 那会让整份文档重算样式(见 sash.ts 文件头)
    expect(document.body.getAttribute('style') ?? '').toBe('')

    el.dispatchEvent(pointerEvent('pointerup'))
    expect(document.documentElement.classList.contains('is-sashing')).toBe(false)
    expect(shield()).toBeNull()
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('右键/中键不启动拖拽 —— 否则右键点一下就卡出一次假拖拽', () => {
    const onMove = vi.fn()
    startSashDrag(downOn(el, { button: 2 }), { cursor: 'col-resize', onMove })
    expect(document.documentElement.classList.contains('is-sashing')).toBe(false)
    el.dispatchEvent(pointerEvent('pointermove', { clientX: 50 }))
    expect(onMove).not.toHaveBeenCalled()
  })
})

describe('startSashDrag · 移动', () => {
  it('每一下 move 都喂给调用方,带上 clientX/clientY', () => {
    const seen: number[] = []
    startSashDrag(downOn(el), {
      cursor: 'col-resize',
      onMove: (ev) => seen.push(ev.clientX)
    })
    el.dispatchEvent(pointerEvent('pointermove', { clientX: 10 }))
    el.dispatchEvent(pointerEvent('pointermove', { clientX: 40 }))
    expect(seen).toEqual([10, 40])
  })

  it('别的手指/别的指针的 move 不算数', () => {
    const onMove = vi.fn()
    startSashDrag(downOn(el, { pointerId: 7 }), { cursor: 'col-resize', onMove })
    el.dispatchEvent(pointerEvent('pointermove', { pointerId: 9, clientX: 30 }))
    expect(onMove).not.toHaveBeenCalled()
    el.dispatchEvent(pointerEvent('pointermove', { pointerId: 7, clientX: 30 }))
    expect(onMove).toHaveBeenCalledTimes(1)
  })
})

describe('startSashDrag · 收尾(这组就是那个 bug)', () => {
  it('pointerup 丢了:下一下 buttons===0 的 move 立刻收尾,且不当成拖拽', () => {
    const onMove = vi.fn()
    const onEnd = vi.fn()
    startSashDrag(downOn(el), { cursor: 'col-resize', onMove, onEnd })

    // 手是在 iframe 上方松的 —— 那一下 pointerup 派发进了子文档,宿主一个字都没收到。
    // 回到宿主区域后第一下移动,buttons 已经是 0。
    el.dispatchEvent(pointerEvent('pointermove', { buttons: 0, clientX: 99 }))

    expect(onMove).not.toHaveBeenCalled() // ← 旧实现在这里会继续跟着走
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(document.documentElement.classList.contains('is-sashing')).toBe(false)
    expect(shield()).toBeNull()
  })

  it('收尾之后再来的 move 一律不算数(监听器真摘了)', () => {
    const onMove = vi.fn()
    startSashDrag(downOn(el), { cursor: 'col-resize', onMove })
    el.dispatchEvent(pointerEvent('pointerup'))
    el.dispatchEvent(pointerEvent('pointermove', { clientX: 120 }))
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 160 }))
    expect(onMove).not.toHaveBeenCalled()
  })

  it('onEnd 恰好一次 —— up 之后又来 pointercancel / lostpointercapture 也不重复', () => {
    const onEnd = vi.fn()
    startSashDrag(downOn(el), { cursor: 'row-resize', onMove: () => {}, onEnd })
    el.dispatchEvent(pointerEvent('pointerup'))
    el.dispatchEvent(pointerEvent('pointercancel'))
    el.dispatchEvent(pointerEvent('lostpointercapture'))
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('pointercancel(手势被抢走)也收尾', () => {
    const onEnd = vi.fn()
    startSashDrag(downOn(el), { cursor: 'row-resize', onMove: () => {}, onEnd })
    el.dispatchEvent(pointerEvent('pointercancel'))
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(document.documentElement.classList.contains('is-sashing')).toBe(false)
  })

  it('拖到一半窗口失焦(Cmd-Tab / 拖出应用外松手)也收尾', () => {
    const onEnd = vi.fn()
    startSashDrag(downOn(el), { cursor: 'col-resize', onMove: () => {}, onEnd })
    window.dispatchEvent(new Event('blur'))
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(shield()).toBeNull()
  })

  it('冒泡到 window 的 pointerup 也收尾(捕获没拿到时的后路)', () => {
    const onEnd = vi.fn()
    startSashDrag(downOn(el), { cursor: 'col-resize', onMove: () => {}, onEnd })
    window.dispatchEvent(pointerEvent('pointerup'))
    expect(onEnd).toHaveBeenCalledTimes(1)
  })
})

// 这份测试**验不到**的那一半,得在真应用里看(有 .html 预览时最容易复现):
//   · 开着预览,拖对话↔预览那根条子,横穿预览区 —— 应当全程跟手,不卡顿、不掉队;
//   · 在预览区**正上方**松手 —— 松开的那一刻就停,回到左边动鼠标不该再跟;
//   · 松手后预览里的链接/滚动应立刻恢复可点(= `.is-sashing` 摘干净了)。
