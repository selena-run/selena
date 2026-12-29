// @vitest-environment jsdom
//
// 按需缩放:倍率照**光标底下那一块**算(整段背景与两处刻意偏离 Chromium 的地方在
// smart-zoom.ts 文件头)。
//
// 这里钉的是"挑哪一块"和"算几倍"两件事。三种坏法都是安静的:
//   · 挑到了容器(和可视区一样宽的祖先)⇒ 倍率≈1,表现是"轻点没反应";
//   · 行内元素当成一块 ⇒ 点一个 `<code>` 会算出十几倍;
//   · 图片被当成行内跳过 ⇒ 点图片放大的是它外面那段文字,图反而没变大。
import { describe, it, expect, afterEach } from 'vitest'
import { CONTAINER_SHARE, SMART_MARGIN, SMART_MAX, pickZoomBlock, smartZoomScale } from './smart-zoom'
import { TAP_ZOOM } from '../../shared/gestures'

const VIEW = 900

/** 造一棵 layer > … > leaf 的树,每一层写死宽度(jsdom 不排版)。 */
function tree(specs: { tag: string; w: number; display?: string }[]): { layer: HTMLElement; leaf: HTMLElement } {
  const layer = document.createElement('div')
  layer.getBoundingClientRect = (): DOMRect => rect(VIEW)
  document.body.appendChild(layer)
  let cur: HTMLElement = layer
  for (const s of specs) {
    const el = document.createElement(s.tag)
    if (s.display) el.style.display = s.display
    el.getBoundingClientRect = (): DOMRect => rect(s.w)
    cur.appendChild(el)
    cur = el
  }
  return { layer, leaf: cur }
}

function rect(w: number): DOMRect {
  return { left: 0, top: 0, width: w, height: 20, right: w, bottom: 20, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('pickZoomBlock', () => {
  it('取最深那一块(段落里点一下,放大的是段落而不是它外面的容器)', () => {
    const { layer, leaf } = tree([
      { tag: 'article', w: 860 },
      { tag: 'p', w: 700 }
    ])
    expect(pickZoomBlock(leaf, layer, VIEW)).toBe(leaf)
  })

  it('★ 行内元素跳过,用它的块级父级 —— 点一个 <code> 不该算出十几倍', () => {
    const { layer, leaf } = tree([
      { tag: 'p', w: 700 },
      { tag: 'code', w: 40, display: 'inline' }
    ])
    const picked = pickZoomBlock(leaf, layer, VIEW)
    expect(picked?.tagName).toBe('P')
  })

  it('★ <img> 例外:默认 display 是 inline,但它正是最该被撑满的东西', () => {
    const { layer, leaf } = tree([
      { tag: 'p', w: 700 },
      { tag: 'img', w: 180, display: 'inline' }
    ])
    expect(pickZoomBlock(leaf, layer, VIEW)?.tagName).toBe('IMG')
  })

  it(`★ 宽过可视区 ${CONTAINER_SHARE * 100}% 的算容器,不算一块(再往上只会更宽 ⇒ 直接给 null)`, () => {
    const { layer, leaf } = tree([{ tag: 'div', w: VIEW * CONTAINER_SHARE + 1 }])
    expect(pickZoomBlock(leaf, layer, VIEW)).toBeNull()
  })

  it('走到缩放层就停 —— 层承的是整块内容', () => {
    const { layer } = tree([])
    expect(pickZoomBlock(layer, layer, VIEW)).toBeNull()
  })

  it('零尺寸的那一层跳过(还没排版 / 藏起来的)', () => {
    const { layer, leaf } = tree([
      { tag: 'p', w: 700 },
      { tag: 'span', w: 0 }
    ])
    expect(pickZoomBlock(leaf, layer, VIEW)?.tagName).toBe('P')
  })

  it('top 是 null(问不到最上面那个元素)⇒ null,由调用方退回定档', () => {
    const { layer } = tree([])
    expect(pickZoomBlock(null, layer, VIEW)).toBeNull()
  })
})

describe('smartZoomScale', () => {
  it('把那一块撑满可视区(两侧各留 SMART_MARGIN)', () => {
    expect(smartZoomScale(400, 900)).toBeCloseTo((900 - 2 * SMART_MARGIN) / 400, 6)
  })

  it(`★ 上限 ${SMART_MAX} —— 一格窄单元格照公式能算出二十倍,那时屏幕上只剩两个字`, () => {
    expect(smartZoomScale(40, 900)).toBe(SMART_MAX)
  })

  it(`★ 下限 ${TAP_ZOOM} —— 满宽的正文照公式只有 1.0x,那等于"轻点没反应"(见文件头①)`, () => {
    expect(smartZoomScale(880, 900)).toBe(TAP_ZOOM)
  })

  it('量不到那一块(iframe 这类进不去的)⇒ 退回定档,不是不缩放', () => {
    expect(smartZoomScale(0, 900)).toBe(TAP_ZOOM)
    expect(smartZoomScale(400, 0)).toBe(TAP_ZOOM)
  })

  it('★ 同一份可视区里,不同宽度的块给出不同倍率(这就是"按需")', () => {
    const wide = smartZoomScale(600, 900)
    const narrow = smartZoomScale(200, 900)
    expect(narrow).toBeGreaterThan(wide)
  })
})
