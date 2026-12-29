// @vitest-environment jsdom
//
// `renderZoomOf` 的兜底路径。jsdom 里没有排版引擎 —— `offsetWidth` 恒 0、rect 恒全 0 ——
// 所以这儿**测不了**真的缩放倍率(那一条是实测的,证据见 render-zoom.ts 文件头的探针注释)。
// 能测、也值得测的是另一半:量不出来的时候必须**老老实实退回 1**。
//
// 为什么这半边要钉住:三处调用方都是 `x / renderZoomOf(el)` 或 `* renderZoomOf(el)` 的形状
// (point.ts 的 scrollByRendered、App.tsx 的 applyChatAnchor、chat-views.tsx 的 watchPark),
// 一旦这里回 0 或 NaN,那些除法出来的是 Infinity/NaN,表现是"滚动瞬间跳到天边"或干脆不动 ——
// 不报错,只是行为诡异。
import { describe, it, expect } from 'vitest'
import { renderZoomOf } from './render-zoom'

/** 造一个能自己报尺寸的元素:jsdom 不排版,offsetWidth / rect 都得手动装。 */
function elWith(offsetWidth: unknown, rectWidth: unknown): Element {
  const el = document.createElement('div')
  Object.defineProperty(el, 'offsetWidth', { configurable: true, value: offsetWidth })
  el.getBoundingClientRect = (): DOMRect => ({ width: rectWidth } as unknown as DOMRect)
  return el
}

describe('renderZoomOf', () => {
  it('没元素 ⇒ 1(ref 还没挂上时每一处调用方都会撞到这条)', () => {
    expect(renderZoomOf(null)).toBe(1)
    expect(renderZoomOf(undefined)).toBe(1)
  })

  it('rect / offsetWidth 就是倍率', () => {
    expect(renderZoomOf(elWith(800, 1200))).toBeCloseTo(1.5, 6)
    expect(renderZoomOf(elWith(800, 800))).toBe(1)
    expect(renderZoomOf(elWith(800, 400))).toBeCloseTo(0.5, 6)
  })

  it('★ 藏起来的容器(offsetWidth 0)⇒ 1,不是 0/0=NaN', () => {
    // 真实来源:`display: none` 的面板(切 tab 之后上一块还挂在 DOM 上)。
    expect(renderZoomOf(elWith(0, 0))).toBe(1)
  })

  it('★ offsetWidth 压根没有(SVG 元素)⇒ 1', () => {
    expect(renderZoomOf(elWith(undefined, 300))).toBe(1)
  })

  it('★ 算出 0 / NaN / Infinity 都退回 1 —— 调用方要拿它做除数', () => {
    expect(renderZoomOf(elWith(800, 0))).toBe(1) // rect 塌了
    expect(renderZoomOf(elWith(800, NaN))).toBe(1)
    expect(renderZoomOf(elWith(800, Infinity))).toBe(1)
    expect(renderZoomOf(elWith(NaN, 800))).toBe(1)
  })

  it('jsdom 里的真实元素(没排版)⇒ 1,而不是把调用方的换算搞坏', () => {
    expect(renderZoomOf(document.createElement('div'))).toBe(1)
  })
})
