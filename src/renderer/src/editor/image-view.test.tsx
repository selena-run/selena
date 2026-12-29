// @vitest-environment jsdom
//
// 图片预览那条浮动工具条(image-view.tsx)。纯函数那半在 image-fit.test.ts,这里钉的是
// **接到 DOM 上之后还成不成立**的四件事,每一件都对应一种真会回归的写法:
//   ① 读数是**相对原图**的真比例 —— 这是整轮改动的起点(老的角标写 100% 时可能是原图的
//      20%,见 image-fit.ts 文件头)。一张 1600×1200 的图摆进 800×600 的面板,读数必须是 50%。
//   ② 「点百分比」在 1:1 和适配档之间来回 —— 这一颗顶掉了「原图大小」那颗独立按钮,来回
//      是它存在的全部理由;只去一个方向的话,点第二下就没反应了。
//   ③ ± 从适配档算出来的**任意实数**出发也跳得动(0.5 → 0.67),不是从整档出发才行。
//   ④ 底色 / 像素化这两颗开关真的把类名写到了该写的元素上 —— 它们的效果全在 CSS 里,
//      JS 这边写错了元素的话界面纹丝不动、也不报错。
//
// 做法同 file-preview-pane.test.tsx:文件级 docblock 开 jsdom,不引 @testing-library,
// 直接 react-dom/client + act()。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// ⚠️ 桥必须在 import 被测模块**之前**立起来:`ui-shared.tsx`(被 glyphs 引到)在**模块顶层**
// 就读 `window.api.platform` 去算默认键位表 —— 静态 import 的话那一行在 beforeEach 之前就跑了,
// 整份文件连一个用例都收集不到。所以下面用动态 import,同 file-preview-pane.test.tsx。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const { ImageView } = await import('./image-view')

;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

// jsdom 不排版:`clientWidth` 恒为 0,`<img>` 也永远不会真的 load。两样都得自己造 ——
// 面板给 800×600,图的固有尺寸由每个用例往 `img` 上挂 `__nw/__nh` 再手动派 load 事件。
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 })
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 })
for (const k of ['naturalWidth', 'naturalHeight'] as const) {
  Object.defineProperty(HTMLImageElement.prototype, k, {
    configurable: true,
    get(this: HTMLImageElement & Record<string, number>) {
      return this[`__${k}`] ?? 0
    }
  })
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/** 挂一块预览,并让图"load 完",固有尺寸为 `w×h`。 */
function mount(w: number, h: number): void {
  act(() => {
    root.render(<ImageView src="data:image/png;base64,AA==" alt="x" />)
  })
  const img = host.querySelector('img') as HTMLImageElement & Record<string, number>
  img.__naturalWidth = w
  img.__naturalHeight = h
  act(() => {
    img.dispatchEvent(new Event('load'))
  })
}

const tools = (): HTMLButtonElement[] => [...host.querySelectorAll<HTMLButtonElement>('.imgtools button')]
const pct = (): string => (host.querySelector('.imgtools__pct') as HTMLElement).textContent ?? ''
const img = (): HTMLImageElement => host.querySelector('img') as HTMLImageElement
const view = (): HTMLElement => host.querySelector('.editor__imgview') as HTMLElement
const click = (b: HTMLButtonElement): void => {
  act(() => b.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}

describe('ImageView 的工具条', () => {
  it('六颗按钮 + 一个读数,一个不多一个不少', () => {
    mount(1600, 1200)
    // 适配 / − / 读数 / + / 底色 / 像素化
    expect(tools()).toHaveLength(6)
    expect(host.querySelector('.imgtools')?.getAttribute('role')).toBe('toolbar')
  })

  it('读数是相对**原图**的真比例:1600 宽的图摆进 800 宽的面板 = 50%', () => {
    mount(1600, 1200)
    expect(pct()).toBe('50%')
    // 布局尺寸也照这个比例写死,不再靠 CSS 的 object-fit
    expect(img().style.width).toBe('800px')
    expect(img().style.height).toBe('600px')
    expect(img().className).toContain('is-sized')
  })

  it('整张放得下的小图停在 1:1 —— 一枚 16×16 的图标不该被自动撑满', () => {
    mount(16, 16)
    expect(pct()).toBe('100%')
    expect(img().style.width).toBe('16px')
  })

  it('点读数在「1:1」和「完整显示」之间来回', () => {
    mount(1600, 1200)
    expect(pct()).toBe('50%')
    click(tools()[2])
    expect(pct()).toBe('100%')
    click(tools()[2])
    expect(pct()).toBe('50%')
  })

  it('± 从适配档那个任意实数出发也跳得动', () => {
    mount(1600, 1200) // 50%
    click(tools()[3])
    expect(pct()).toBe('67%')
    click(tools()[1])
    expect(pct()).toBe('50%')
  })

  it('到顶到底的那一颗置灰,不留一颗点了没反应的按钮', () => {
    mount(16, 16)
    for (let i = 0; i < 8; i++) click(tools()[3])
    expect(pct()).toBe('1600%')
    expect(tools()[3].disabled).toBe(true)
    expect(tools()[1].disabled).toBe(false)
  })

  it('适配那颗按三态循环,title 里当前档和下一档都说得出来', () => {
    mount(1600, 1200)
    expect(tools()[0].title).toContain('现在是「完整显示」')
    expect(tools()[0].title).toContain('切到「宽度占满」')
    click(tools()[0])
    expect(tools()[0].title).toContain('现在是「宽度占满」')
    click(tools()[0])
    expect(tools()[0].title).toContain('现在是「高度占满」')
    click(tools()[0])
    expect(tools()[0].title).toContain('现在是「完整显示」')
  })

  // 用户 2026-09-24 纠的:三态循环按钮的通例是图标表达**当前**状态,不是"点下去会变成什么"。
  // 这里钉的是"图标跟着 mode 走"这件事本身(三档的字形两两不同);画得对不对方向 —— 宽的那枚
  // 真的横、竖的那枚真的竖 —— 在 jsdom 里量不了(没有 getBBox),由 image-tools-probe 的 IT4
  // 拿真实包围盒验。
  it('图标跟着**当前**档走,三档的字形两两不同', () => {
    mount(1600, 1200)
    const ink = (): string => tools()[0].querySelector('svg')?.innerHTML ?? ''
    const whole = ink()
    click(tools()[0])
    const width = ink()
    click(tools()[0])
    const height = ink()
    expect(new Set([whole, width, height]).size).toBe(3)
    expect(whole).not.toBe('')
  })

  it('不在适配档上时:高亮灭掉,图标退回「完整显示」那枚', () => {
    mount(1600, 1200)
    const ink = (): string => tools()[0].querySelector('svg')?.innerHTML ?? ''
    const whole = ink()
    expect(tools()[0].className).toContain('is-active')
    expect(tools()[0].getAttribute('aria-pressed')).toBe('true')
    click(tools()[2]) // 点读数 → 1:1,离开适配档
    expect(pct()).toBe('100%')
    expect(tools()[0].className).not.toContain('is-active')
    expect(tools()[0].getAttribute('aria-pressed')).toBe('false')
    // 图标画的正是点下去会得到的那一档,所以退回 whole 那枚 —— 靠灭掉的高亮区分两种情形
    expect(ink()).toBe(whole)
  })

  it('宽度占满 = 只按宽算(高会溢出,靠滚动看)', () => {
    mount(1600, 2400) // 完整显示按高算 = 25%
    expect(pct()).toBe('25%')
    click(tools()[0]) // → 宽度占满
    expect(pct()).toBe('50%')
    expect(img().style.width).toBe('800px')
    expect(img().style.height).toBe('1200px')
  })

  it('底色三态写在滚动容器的类名上(棋盘 → 浅 → 深 → 棋盘)', () => {
    mount(16, 16)
    expect(view().className).toContain('editor__imgview--checker')
    click(tools()[4])
    expect(view().className).toContain('editor__imgview--light')
    click(tools()[4])
    expect(view().className).toContain('editor__imgview--dark')
    click(tools()[4])
    expect(view().className).toContain('editor__imgview--checker')
  })

  it('像素化开关写在 img 上 —— 写错元素的话界面纹丝不动也不报错', () => {
    mount(16, 16)
    expect(img().className).not.toContain('is-pixelated')
    click(tools()[5])
    expect(img().className).toContain('is-pixelated')
    expect(tools()[5].className).toContain('is-active')
  })

  it('无固有尺寸的 SVG 也照样能用工具条(拿这一刻的渲染尺寸当基准),但不对外报那个假尺寸', () => {
    let reported: string | null = null
    act(() => {
      root.render(<ImageView src="data:image/svg+xml,x" alt="x" onNatural={(t) => (reported = t)} />)
    })
    const el = host.querySelector('img') as HTMLImageElement
    Object.defineProperty(el, 'offsetWidth', { configurable: true, get: () => 120 })
    Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => 90 })
    act(() => el.dispatchEvent(new Event('load')))
    expect(reported).toBe('')
    expect(pct()).toBe('100%')
    expect(img().style.width).toBe('120px')
  })

  it('有固有尺寸时把尺寸回报给 bar 上那行小字', () => {
    let reported: string | null = null
    act(() => {
      root.render(<ImageView src="data:image/png;base64,AA==" alt="x" onNatural={(t) => (reported = t)} />)
    })
    const el = host.querySelector('img') as HTMLImageElement & Record<string, number>
    el.__naturalWidth = 320
    el.__naturalHeight = 240
    act(() => el.dispatchEvent(new Event('load')))
    expect(reported).toBe('320×240')
  })
})
