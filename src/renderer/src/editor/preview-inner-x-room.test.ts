// @vitest-environment jsdom
// innerXRoom —— 横扫的边界闸要问**指针底下**里层还能不能横滚(宽代码块 / 宽表格)。
// 2026-12-09 真机复现:在一段 600 字宽的代码块上横着滚,本意是看代码右半截,结果触发了「前进」。
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})
const { innerXRoom } = await import('./preview-zoom')

/** jsdom 不排版:scrollWidth/clientWidth 恒 0,自己按住。 */
function box(sw: number, cw: number, left = 0, ox = 'auto'): HTMLElement {
  const el = document.createElement('div')
  el.style.overflowX = ox
  Object.defineProperty(el, 'scrollWidth', { value: sw })
  Object.defineProperty(el, 'clientWidth', { value: cw })
  Object.defineProperty(el, 'scrollLeft', { value: left })
  return el
}

function mount(pre: HTMLElement): { host: HTMLElement; leaf: HTMLElement } {
  const host = box(800, 800, 0, 'auto')
  const leaf = document.createElement('span')
  pre.appendChild(leaf)
  host.appendChild(pre)
  document.body.appendChild(host)
  return { host, leaf }
}

describe('innerXRoom', () => {
  it('★ 宽代码块停在最左 ⇒ 右边还能滚(往右横扫是滚代码,不是前进)', () => {
    const { host, leaf } = mount(box(4600, 760, 0))
    expect(innerXRoom(leaf, host)).toEqual({ left: false, right: true })
  })

  it('★ 滚到最右 ⇒ 只剩左边', () => {
    const { host, leaf } = mount(box(4600, 760, 3840))
    expect(innerXRoom(leaf, host)).toEqual({ left: true, right: false })
  })

  it('没溢出的代码块 ⇒ 两边都没余量(横扫照常翻页)', () => {
    const { host, leaf } = mount(box(700, 760, 0))
    expect(innerXRoom(leaf, host)).toEqual({ left: false, right: false })
  })

  it('overflow:hidden 的裁切框溢出了也滚不动 ⇒ 不算', () => {
    const { host, leaf } = mount(box(4600, 760, 0, 'hidden'))
    expect(innerXRoom(leaf, host)).toEqual({ left: false, right: false })
  })

  it('host 自己不在它管的范围里(那一层由 scrollerOf 管)', () => {
    const host = box(4600, 760, 0, 'auto')
    document.body.appendChild(host)
    expect(innerXRoom(host, host)).toEqual({ left: false, right: false })
  })
})
