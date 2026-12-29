// @vitest-environment jsdom
//
// mermaid 看大图(mermaid-viewer.tsx)。纯函数 + jsdom 组件两层;真实渲染/手感由
// e2e 那边真 Electron 看(jsdom 不排版,rect 全是 0)。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { DiagramView } from './mermaid-viewer'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// 桥必须先立:glyphs → ui-shared 在模块顶层读 window.api.platform(同 image-view.test.tsx)。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const { MermaidHoverButton, MermaidViewer, clampAxis, cloneForViewer, focalPos, startPos } = await import(
  './mermaid-viewer'
)

/** mermaid 吐的那种形状:整份样式挂在 `#图id` 底下,箭头靠 url(#marker) 引用。 */
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" id="m-1" width="100%" style="max-width: 640px;" viewBox="0 0 640 320">
<style>#m-1{font-size:16px}#m-1 .node rect{fill:#eee}#m-1-0_end{stroke:red}#m-1-other{fill:blue}</style>
<defs><marker id="m-1_end"><path d="M0,0"/></marker><marker id="m-1-0_end"><path d="M0,0"/></marker></defs>
<g class="node" id="flowchart-A-0"><rect width="10" height="10"/></g>
<path marker-end="url(#m-1_end)" d="M0,0L1,1"/>
<use href="#flowchart-A-0"/>
</svg>`

function parseSvg(src: string): SVGSVGElement {
  const d = document.createElement('div')
  d.innerHTML = src
  return d.querySelector('svg') as SVGSVGElement
}

describe('纯函数', () => {
  it('clampAxis:内容比画布小 ⇒ 钉在正中,拖不动', () => {
    expect(clampAxis(-500, 200, 1000)).toBe(400)
    expect(clampAxis(900, 200, 1000)).toBe(400)
  })

  it('clampAxis:内容比画布大 ⇒ 两边各最多拖出 48px', () => {
    expect(clampAxis(0, 3000, 1000)).toBe(0)
    expect(clampAxis(500, 3000, 1000)).toBe(48)
    expect(clampAxis(-9999, 3000, 1000)).toBe(1000 - 3000 - 48)
  })

  it('focalPos:光标下的内容点换倍率之后还在光标下', () => {
    const pos = -120
    const k = 0.5
    const cursor = 300
    const p = (cursor - pos) / k // 光标压着的内容点(本地坐标)
    const next = focalPos(pos, k, 2, cursor)
    expect(next + p * 2).toBeCloseTo(cursor)
  })

  it('startPos:放得下居中,放不下从头开始', () => {
    expect(startPos(200, 1000)).toBe(400)
    expect(startPos(3000, 1000)).toBe(0)
  })
})

describe('cloneForViewer', () => {
  it('自然尺寸取 viewBox;mermaid 写在 svg 上的 width/style 摘掉', () => {
    const v = cloneForViewer(parseSvg(SVG))
    expect(v.w).toBe(640)
    expect(v.h).toBe(320)
    const c = parseSvg(v.html)
    expect(c.getAttribute('style')).toBeNull()
    expect(c.getAttribute('width')).toBeNull()
  })

  it('所有 id 改名,引用(url()/href/<style>)跟着改,和原图不再撞名', () => {
    const orig = parseSvg(SVG)
    const c = parseSvg(cloneForViewer(orig).html)
    const origIds = new Set(Array.from(orig.querySelectorAll('[id]'), (e) => e.id).concat(orig.id))
    for (const el of [c, ...Array.from(c.querySelectorAll('[id]'))]) expect(origIds.has(el.id)).toBe(false)
    expect(c.id).toBe('m-1-zv')
    expect(c.querySelector('path[marker-end]')?.getAttribute('marker-end')).toBe('url(#m-1_end-zv)')
    expect(c.querySelector('use')?.getAttribute('href')).toBe('#flowchart-A-0-zv')
    const css = c.querySelector('style')?.textContent ?? ''
    expect(css).toContain('#m-1-zv{font-size')
    expect(css).toContain('#m-1-zv .node rect')
    // 长 id 不能被短 id 吃掉一半:`#m-1-0_end` 不是 `#m-1` + `-0_end`。
    expect(css).toContain('#m-1-0_end-zv{stroke')
    expect(css).not.toContain('#m-1-zv-0_end')
    // 不是 id 的前缀撞名(`#m-1-other` 这个 id 不存在)原样留着。这两条都靠正则尾部的
    // lookahead(去掉它这一条会红,变异验过)。
    expect(css).toContain('#m-1-other{fill')
  })

  it('不改原图', () => {
    const orig = parseSvg(SVG)
    cloneForViewer(orig)
    expect(orig.id).toBe('m-1')
    expect(orig.getAttribute('style')).toContain('max-width')
  })
})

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
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

/** jsdom 不排版:给所有元素一个固定的 rect,让 visibleBox 算得出东西。 */
function fakeLayout(w: number, h: number): void {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 10, top: 20, right: 10 + w, bottom: 20 + h, width: w, height: h, x: 10, y: 20, toJSON: () => ({})
  } as DOMRect)
}

function over(el: Element): void {
  act(() => {
    el.dispatchEvent(new Event('pointerover', { bubbles: true }))
  })
}

describe('visibleBox × fixed(全屏阅读)', () => {
  // jsdom 不把 `overflow` 简写展开成 overflowX/Y(计算值恒 visible),夹具只能写长属性。
  /** 截图那个形状:右侧面板(overflow-x:hidden;overflow-y:hidden,左缘 980)里原地铺满的 `.is-docfull`,图左缘在 78。 */
  function build(fullStyle: string, paneStyle = 'overflow-x:hidden;overflow-y:hidden'): HTMLElement {
    const pane = document.createElement('div')
    pane.setAttribute('style', paneStyle)
    const full = document.createElement('div')
    full.setAttribute('style', fullStyle)
    const scroller = document.createElement('div')
    scroller.setAttribute('style', 'overflow-x:auto;overflow-y:auto')
    const fig = document.createElement('div')
    pane.appendChild(full).appendChild(scroller).appendChild(fig)
    document.body.appendChild(pane)
    const rects = new Map<Element, [number, number, number, number]>([
      [pane, [980, 40, 1600, 900]],
      [full, [0, 0, 1600, 900]],
      [scroller, [0, 38, 1600, 900]],
      [fig, [78, 395, 1400, 800]]
    ])
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const [left, top, right, bottom] = rects.get(this) ?? [0, 0, 0, 0]
      return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) } as DOMRect
    })
    return fig
  }

  it('铺满(fixed)后祖先面板的 overflow 不再裁它 ⇒ 按钮回到图的左上角', async () => {
    const { visibleBox } = await import('./mermaid-viewer')
    expect(visibleBox(build('position:fixed;overflow-x:hidden;overflow-y:hidden'), 1600, 900)?.left).toBe(78)
  })

  it('对照:不是 fixed 时面板照样裁(判据有分辨力)', async () => {
    const { visibleBox } = await import('./mermaid-viewer')
    expect(visibleBox(build('overflow-x:hidden;overflow-y:hidden'), 1600, 900)?.left).toBe(980)
  })

  it('祖先带 transform ⇒ 它是 fixed 的包含块,它的 overflow 仍然裁', async () => {
    const { visibleBox } = await import('./mermaid-viewer')
    expect(visibleBox(build('position:fixed', 'overflow-x:hidden;overflow-y:hidden;transform:translateX(0px)'), 1600, 900)?.left).toBe(
      980
    )
  })
})

describe('MermaidHoverButton', () => {
  it('指针进图才出现,点了把克隆交出去;离开图就收起', () => {
    fakeLayout(400, 300)
    const fig = document.createElement('div')
    fig.className = 'md-mermaid'
    fig.innerHTML = SVG
    const other = document.createElement('p')
    document.body.append(fig, other)
    const onOpen = vi.fn()
    act(() => root.render(<MermaidHoverButton onOpen={onOpen} />))

    expect(document.querySelector('.mzv-hover')).toBeNull()
    over(fig.querySelector('rect') as Element)
    const btn = document.querySelector<HTMLButtonElement>('.mzv-hover')
    expect(btn).not.toBeNull()
    // 左上角 + 8px 内缩(rect 是 10,20 起)。
    expect(btn?.style.left).toBe('18px')
    expect(btn?.style.top).toBe('28px')

    // 指针挪到按钮自己身上:不算离开。
    over(btn as Element)
    expect(document.querySelector('.mzv-hover')).not.toBeNull()

    act(() => btn?.click())
    expect(onOpen).toHaveBeenCalledTimes(1)
    const v = onOpen.mock.calls[0][0] as DiagramView
    expect(v.w).toBe(640)
    expect(v.html).toContain('id="m-1-zv"')

    over(fig.querySelector('rect') as Element)
    expect(document.querySelector('.mzv-hover')).not.toBeNull()
    over(other)
    expect(document.querySelector('.mzv-hover')).toBeNull()
  })

  it('画不出来的那种(没有 svg)不出按钮;disabled 时也不出', () => {
    fakeLayout(400, 300)
    const fig = document.createElement('div')
    fig.className = 'md-mermaid'
    fig.textContent = '还没画'
    document.body.append(fig)
    act(() => root.render(<MermaidHoverButton onOpen={() => {}} />))
    over(fig)
    expect(document.querySelector('.mzv-hover')).toBeNull()

    fig.innerHTML = SVG
    act(() => root.render(<MermaidHoverButton disabled onOpen={() => {}} />))
    over(fig.querySelector('rect') as Element)
    expect(document.querySelector('.mzv-hover')).toBeNull()
  })

  it('可见部分太小(只露一条边)不出按钮 —— 不然它压在别的内容上', () => {
    fakeLayout(400, 20)
    const fig = document.createElement('div')
    fig.className = 'md-mermaid'
    fig.innerHTML = SVG
    document.body.append(fig)
    act(() => root.render(<MermaidHoverButton onOpen={() => {}} />))
    over(fig.querySelector('rect') as Element)
    expect(document.querySelector('.mzv-hover')).toBeNull()
  })
})

describe('MermaidViewer', () => {
  /** 画布 1000×600。jsdom 的 clientWidth 恒 0,得自己给。 */
  function fakeStage(): void {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  }
  const layer = (): HTMLElement => document.querySelector('.mzv__layer') as HTMLElement
  const pct = (): string => document.querySelector('.imgtools__pct')?.textContent ?? ''

  it('大图打开是「完整显示」,居中;点百分比到 1:1、从左上开始', () => {
    fakeStage()
    const v: DiagramView = { html: '<svg id="x"></svg>', w: 2000, h: 600 }
    act(() => root.render(<MermaidViewer view={v} onClose={() => {}} />))
    // 2000×600 塞进 1000×600 ⇒ 0.5;高 300,纵向居中 150。
    expect(layer().style.width).toBe('1000px')
    expect(layer().style.height).toBe('300px')
    expect(layer().style.transform).toBe('translate(0px, 150px)')
    expect(pct()).toBe('50%')

    act(() => (document.querySelector('.imgtools__pct') as HTMLButtonElement).click())
    expect(pct()).toBe('100%')
    expect(layer().style.width).toBe('2000px')
    // 以画布中心为不动点放大:横向 500 那一点留在 500 ⇒ x = 500 − (500−0)/0.5·1 = −500。
    expect(layer().style.transform).toBe('translate(-500px, 0px)')
  })

  it('小图打开是 1:1(不硬撑满);键盘 + / 0 能用', () => {
    fakeStage()
    const v: DiagramView = { html: '<svg id="x"></svg>', w: 400, h: 200 }
    act(() => root.render(<MermaidViewer view={v} onClose={() => {}} />))
    expect(pct()).toBe('100%')
    expect(layer().style.transform).toBe('translate(300px, 200px)')
    const dlg = document.querySelector('.mzv') as HTMLElement
    expect(document.activeElement).toBe(dlg)
    act(() => {
      dlg.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }))
    })
    expect(pct()).toBe('150%')
    act(() => {
      dlg.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }))
    })
    // 完整显示:min(1000/400, 600/200) = 2.5
    expect(pct()).toBe('250%')
  })

  it('按下就是握紧的手(is-dragging),不等挪动;抬起就松开', () => {
    fakeStage()
    const v: DiagramView = { html: '<svg></svg>', w: 400, h: 200 }
    act(() => root.render(<MermaidViewer view={v} onClose={() => {}} />))
    const stage = document.querySelector('.mzv__stage') as HTMLElement
    const fire = (type: string): void => {
      act(() => {
        stage.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }))
      })
    }
    expect(stage.classList.contains('is-dragging')).toBe(false)
    fire('pointerdown')
    expect(stage.classList.contains('is-dragging'), '没挪一像素也该是握紧的').toBe(true)
    fire('pointerup')
    expect(stage.classList.contains('is-dragging')).toBe(false)
  })

  it('✕ 调 onClose;卸载后焦点还给来处', () => {
    fakeStage()
    const input = document.createElement('input')
    document.body.append(input)
    input.focus()
    const onClose = vi.fn()
    const v: DiagramView = { html: '<svg></svg>', w: 400, h: 200 }
    act(() => root.render(<MermaidViewer view={v} onClose={onClose} />))
    expect(document.activeElement).not.toBe(input)
    act(() => (document.querySelector('.mzv__close') as HTMLButtonElement).click())
    expect(onClose).toHaveBeenCalledTimes(1)
    act(() => root.render(<></>))
    expect(document.activeElement).toBe(input)
  })
})
