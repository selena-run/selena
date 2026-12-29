// @vitest-environment jsdom
//
// md 预览的捏合缩放(2026-09-04)—— `MarkdownView` 的 `zoom` 那个可选参数。
//
// ── 它解决的到底是什么 ────────────────────────────────────────────────────────
// 起因不是"屏幕不够大",是 `.md-mermaid svg { max-width: 100% }`(styles.css):正文里的
// 图被**等比压到容器宽度**,一张 1400px 宽的架构图在半屏面板(≈724px 正文宽)里只有 52%,
// 糊掉的是被缩掉的那一半。于是:
//   · 放大必须走 `transform: scale()` —— 它**不重排**,是把排好的版整个放大,而内联 SVG
//     是矢量的,浏览器按最终尺寸光栅化 ⇒ 真清晰;
//   · **不能**走 CSS 的 `zoom` —— 那个会重排,重排之后 `max-width: 100%` 会照新的容器宽度
//     把图**重新压一次**,净效果是"字大了、图一样糊",功能白做。
// 第二条钉在下面的 T3 上:这是最容易在某次"顺手简化"里被改掉的一处。
//
// ── 为什么这份测试值得存在 ──────────────────────────────────────────────────
// `zoom` 是**可选**参数,而它的三处调用方里有两处不传(方案 tab、秘书那块的正文不是某个
// 文件)。加它的时候立的规矩是"不传的话 DOM 一个字不变" —— 那三处面板的样式和它们既有的
// 单测都不该因为这个功能动一下。这条规矩坏掉是静默的:多包一层 div 不报错,只是
// `.markdown-body > :first-child` 那类选择器(styles.css 里秘书那块有)会**全部落空**。
//
// 照 md-link-click.test.tsx 的路子:文件级 docblock 开 jsdom,真挂载 + act(),不引
// testing-library。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// ⚠️ `vi.hoisted` 而不是 beforeEach:ui-shared 在**模块加载那一刻**就读 `window.api.platform`
// —— 而 ESM 的 import 全部排在 beforeEach 前面(整段理由在 md-link-click.test.tsx 那处)。
vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    browser: { open: vi.fn(), openExternal: vi.fn(), openWith: vi.fn(), apps: vi.fn(async () => []) },
    clipboard: { writeText: vi.fn() }
  }
})

// md 预览带一条悬浮目录(md-toc.tsx),它靠 ResizeObserver 在面板拖宽/拖窄后重量标题位置。
// jsdom 没有这东西,空实现够用 —— 这份测试一个像素都不看(同 file-preview-pane.test.tsx)。
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { MarkdownView } = await import('./ui-shared')

const MD = '# 标题\n\n正文一行。\n'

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

/** 挂一份,回那块带 `.markdown-body` 的元素(= 调用方给的 className 落在谁身上)。 */
function mount(node: React.JSX.Element): HTMLElement {
  act(() => root.render(node))
  const el = host.querySelector<HTMLElement>('.markdown-body')
  expect(el, '没找到 .markdown-body —— 调用方给的 className 丢了').toBeTruthy()
  return el as HTMLElement
}

describe('MarkdownView 的 zoom', () => {
  it('T1 不传 zoom ⇒ DOM 一个字不变(正文直接长在 className 那块上,没有中间层)', () => {
    const el = mount(<MarkdownView className="editor__mdview markdown-body" path="doc.md" text={MD} />)
    // 正文的第一个子节点就是 markdown 本身,不是某个包装 div ——
    // `.markdown-body > :first-child` 那类选择器(秘书那块用着)依赖这一条。
    expect(el.firstElementChild?.tagName).toBe('H1')
    expect(el.querySelector('.mdview-zoom')).toBeNull()
  })

  it('T2 zoom = 1 ⇒ 有承 transform 的那层,但**不写 style**(恒等 transform 会白造一个合成层)', () => {
    const el = mount(<MarkdownView className="editor__mdview markdown-body" path="doc.md" text={MD} zoom={1} />)
    const inner = el.querySelector<HTMLElement>('.mdview-zoom')
    expect(inner).toBeTruthy()
    expect(inner?.getAttribute('style')).toBeNull()
    // className 和 data-md-base 留在**外层**:前者是滚动容器 + 排版,后者是链接委托
    // `closest()` 上查的锚(见 link-open.tsx)。搬进内层会让相对链接又解析回页面 base。
    expect(el.dataset.mdBase).toBe('')
    expect(inner?.firstElementChild?.tagName).toBe('H1')
  })

  it('T3 zoom = 2 ⇒ 内层带 scale(2),而且是 transform 不是 CSS zoom', () => {
    const el = mount(<MarkdownView className="editor__mdview markdown-body" path="doc.md" text={MD} zoom={2} />)
    const inner = el.querySelector<HTMLElement>('.mdview-zoom')
    expect(inner?.style.transform).toBe('scale(2)')
    // 左上角,不是居中 —— 居中的话放大后**左上那半溢出去的部分滚不到**
    // (整段在 editor/preview-zoom.tsx 的文件头)。
    expect(inner?.style.transformOrigin).toBe('0 0')
    // ⚠️ 这一条钉的是本文件头上那段:CSS 的 `zoom` 会重排,而重排会让
    //    `.md-mermaid svg { max-width: 100% }` 把图重新压一次 —— 功能当场作废。
    expect(inner?.style.zoom, 'CSS 的 zoom 会重排,把图重新压回容器宽度').toBeFalsy()
    // 外层仍然是滚动容器:放大后溢出的部分靠它滚(transform 不参与布局尺寸)。
    expect(el.classList.contains('editor__mdview')).toBe(true)
  })
})
