// @vitest-environment jsdom
//
// md 预览右缘那条悬浮目录(md-toc.tsx)。2026-08-31 用户要的是「悬浮(光标放上再展示,
// 默认收起)的目录索引,方便快速定位」。
//
// 这份测试钉四件**改一行就会静默坏掉**的事:
//
//  ① 目录项点下去真的跳。它靠的是「目录项就是个普通 `<a href="#slug">`,由 link-open 的
//     委托接管」这条设计 —— 而目录住在滚动容器**外面**(否则跟着正文滚走),所以委托的
//     MD_SCOPE 必须认那层 `.mdview-wrap`。少了它 closest 找不到正文 ⇒ 点了不动,
//     和 2026-08-31 修的那个 bug 一模一样的坏法。
//  ② 目录里的 id 和正文里的 id 是**同一份**。所以扫标题是从渲染好的 DOM 里扫,不是把
//     slug 规则(重名让位、空 slug 不挂 id)再抄一遍 —— 抄第二份就会分叉。
//  ③ `toc` 默认关时 DOM 一个字不变。方案 tab / 秘书那块共用 MarkdownView,它们不该因为
//     这个功能多出任何东西。
//  ④ 目录量的是**真正在滚的那一层**。2026-09-04 的捏合缩放在滚动容器里面多包了一层
//     `.mdview-zoom`,把这块面板悄悄弄坏过一次(整段在 ui-shared.tsx 的 scrollRef 上)——
//     jsdom 不做布局、量不出高亮对不对,但"scroll 监听挂在谁身上"是那个 bug 的第一个
//     症状,而它测得出来。
//
// 照 md-link-click.test.tsx 的路子:文件级 docblock 开 jsdom,真挂载 + act(),不引
// testing-library。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { LinkLayer } from './link-open'
import { activeHeading, collectHeadings } from './md-toc'
import { MarkdownView } from './ui-shared'

// 见 md-link-click.test.tsx 里那段:ui-shared 在**模块加载那一刻**就读 window.api.platform。
const { onLocal } = vi.hoisted(() => {
  const fns = { onLocal: vi.fn() }
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    browser: {
      open: vi.fn(),
      openExternal: vi.fn(),
      openWith: vi.fn(async () => true),
      apps: vi.fn(async () => [])
    },
    clipboard: { writeText: vi.fn() }
  }
  return fns
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom 没有 ResizeObserver,而目录要靠它在面板拖宽/拖窄后重新量标题位置。空实现够用:
// 这份测试一个像素都不看(jsdom 不做布局,所有 rect 都是 0)—— 只要别在 effect 里抛。
// 同 harness-transport-edit.test.tsx:76 的做法。
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let host: HTMLDivElement
/** 上面那两组是纯函数测试,它们不挂载 —— 所以这个是 optional(见 afterEach)。 */
let root: Root | undefined
/** 被滚进视野的元素(jsdom 不做布局,没有 scrollIntoView —— 得自己插一个,它也是判据)。 */
const scrolled: Element[] = []

/** 一份有层级的文档:h2 两节,第一节下面一个 h3。 */
const DOC = '# 总标题\n\n## 第一节\n\n### 小节\n\n正文\n\n## 第二节\n\n正文\n'

/**
 * 同一条用例里可以调两次(第二次复用那个 root —— 对同一个容器 createRoot 两次 React 会警告)。
 *
 * `zoom` 不给 = 不传那个 prop,于是**只画一层 div**(滚动容器和正文是同一个元素);给了它
 * 才会分成两层。真实的 md 文件预览**总是**给(editor/index.tsx 传 `mdZoom.scale`),所以
 * 分家那一版才是线上跑的那一版 —— 见 ④。
 */
function mount(md: string, toc: boolean, zoom?: number): void {
  act(() => {
    root ??= createRoot(host)
    root.render(
      <>
        <MarkdownView className="editor__mdview markdown-body" path="doc.md" text={md} toc={toc} zoom={zoom} />
        <LinkLayer onLocal={onLocal} />
      </>
    )
  })
}

/** 目录里的那些链接(收起/展开是纯 CSS,jsdom 里它们始终在 DOM 上)。 */
function tocLinks(): HTMLAnchorElement[] {
  return Array.from(host.querySelectorAll('.mdtoc__item'))
}

/** 一个**必须存在**的元素。比 `!` 好读:没渲染出来时报的是哪个选择器空了。 */
function one(scope: ParentNode, sel: string): HTMLElement {
  const el = scope.querySelector(sel)
  if (!(el instanceof HTMLElement)) throw new Error(`没渲染出 ${sel}`)
  return el
}

/** 目录里第 n 条。 */
function tocLink(n: number): HTMLAnchorElement {
  const a = tocLinks()[n]
  if (!a) throw new Error(`目录里没有第 ${n} 条(一共 ${tocLinks().length} 条)`)
  return a
}

function click(el: Element): MouseEvent {
  const e = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
  act(() => {
    el.dispatchEvent(e)
  })
  return e
}

beforeEach(() => {
  vi.clearAllMocks()
  root = undefined
  scrolled.length = 0
  Element.prototype.scrollIntoView = function (this: Element): void {
    scrolled.push(this)
  }
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  const r = root
  if (r) act(() => r.unmount())
  host.remove()
})

describe('collectHeadings —— 从渲染好的 DOM 里扫标题', () => {
  it('按文档顺序给出 id / 文本 / 层级', () => {
    const box = document.createElement('div')
    box.innerHTML = '<h1 id="a">A</h1><p>x</p><h3 id="b">B</h3><h2 id="c">C</h2>'
    expect(collectHeadings(box)).toEqual([
      { id: 'a', text: 'A', depth: 1 },
      { id: 'b', text: 'B', depth: 3 },
      { id: 'c', text: 'C', depth: 2 }
    ])
  })

  it('★ 没有 id 的标题不列 —— 列一条点不动的目录项是在骗手指', () => {
    // 这是 slug 规则判"整条都进不了 slug"的标题(纯 emoji / 纯标点),它没有落点。
    const box = document.createElement('div')
    box.innerHTML = '<h2>🎉</h2><h2 id="有">有</h2>'
    expect(collectHeadings(box)).toEqual([{ id: '有', text: '有', depth: 2 }])
  })
})

describe('activeHeading —— 高亮哪一条', () => {
  it('★ 取「最后一个已经滚过去的」,不是「离上沿最近的」', () => {
    // 读者停在第二节正文中间:第二节的标题(-200)早滚上去了,离上沿最近的是**下一节**
    // 的标题(+400)。高亮那个是错的 —— 目录会一直指着你还没读到的地方。
    expect(activeHeading([-900, -200, 400])).toBe(1)
  })

  it('还在第一个标题上面(前言里)时高亮第一条', () => {
    expect(activeHeading([120, 600])).toBe(0)
  })

  it('全都滚过去了 = 最后一条', () => {
    expect(activeHeading([-500, -300, -100])).toBe(2)
  })

  it('空表返回 -1(没有标题就没有高亮)', () => {
    expect(activeHeading([])).toBe(-1)
  })

  it('容差:正好贴着上沿那一帧算"已经到了",不来回横跳', () => {
    expect(activeHeading([0, 300])).toBe(0)
    expect(activeHeading([8, 300])).toBe(0) // 默认容差 8
    expect(activeHeading([9, 300])).toBe(0) // 还没到第二条,仍是第一条
  })
})

describe('悬浮目录', () => {
  it('★ 目录项点下去真的滚到那个标题(走 link-open 的委托,不是第二套逻辑)', () => {
    mount(DOC, true)
    const links = tocLinks()
    expect(links.map((a) => a.textContent)).toEqual(['总标题', '第一节', '小节', '第二节'])
    const e = click(tocLink(3))
    expect(e.defaultPrevented).toBe(true)
    // 滚的是正文里那个 h2,而不是目录里的那一行
    expect(scrolled).toHaveLength(1)
    expect(scrolled[0]?.tagName).toBe('H2')
    expect(scrolled[0]?.id).toBe('第二节')
    expect(host.querySelector('.markdown-body')?.contains(scrolled[0] ?? null)).toBe(true)
  })

  it('★ href 用的就是正文里那个 id —— 两份 id 不许分叉', () => {
    // 重名标题在正文里会让位成 `做法-1`,目录必须跟着(它是从 DOM 里读的,所以天然一致)。
    mount('## 做法\n\n## 做法\n', true)
    expect(tocLinks().map((a) => decodeURIComponent(a.getAttribute('href') ?? ''))).toEqual(['#做法', '#做法-1'])
    click(tocLink(1))
    expect(scrolled[0]?.id).toBe('做法-1')
  })

  it('层级挂在 data-depth 上(缩进和刻度长度都靠它),深过 4 层就封顶', () => {
    mount('# 一\n\n## 二\n\n### 三\n\n#### 四\n\n##### 五\n', true)
    expect(tocLinks().map((a) => a.getAttribute('data-depth'))).toEqual(['1', '2', '3', '4', '4'])
  })

  it('刻度那一列和目录项一一对应(收起态读的是同一份)', () => {
    mount(DOC, true)
    expect(host.querySelectorAll('.mdtoc__tick')).toHaveLength(tocLinks().length)
  })

  it('★ 收起时目录项不在 Tab 序列里,聚焦外壳之后才进来', () => {
    // 否则在编辑器里按 Tab 会先穿过一整份目录。而 visibility:hidden 不能用 ——
    // 不可见的元素聚焦不了,:focus-within 永远不成立,键盘就再也打不开这块面板。
    mount(DOC, true)
    expect(tocLinks().every((a) => a.tabIndex === -1)).toBe(true)
    const nav = one(host, '.mdtoc')
    expect(nav.tabIndex).toBe(0) // 收起态唯一的 Tab 位
    act(() => {
      nav.focus()
    })
    expect(tocLinks().every((a) => a.tabIndex === 0)).toBe(true)
  })

  it('★★ 点目录项时,焦点冒泡到外壳不该把列表滚回当前高亮那条', () => {
    // 2026-09-21 用户报的坏法:把目录滚出当前项、点另一条,预览没跳、目录却弹回红框那条。
    // 根因是浏览器点 <a> 会在 mousedown 那一刻先给它焦点,这个 focus 冒泡到 <nav> 上,
    // 如果 onFocus 无条件 scrollIntoView('.is-active'),就会在 mousedown→mouseup 之间
    // 把列表滚走 —— mouseup 落下时命中的已经不是用户点的那一条了。
    mount(DOC, true)
    const nav = one(host, '.mdtoc')
    act(() => {
      nav.focus() // 先键盘打开一次,模拟外壳已经展开
    })
    scrolled.length = 0
    // 点击目录项之前,浏览器会先把焦点给那个 <a>——focus 冒泡成 nav 上的一次 focusin。
    act(() => {
      tocLink(3).dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    })
    expect(scrolled.some((el) => el.classList?.contains('mdtoc__item')), '焦点冒泡不该再滚目录自己').toBe(false)
  })

  it('少于两个标题不出现 —— 那条目录唯一能带你去的地方就是你已经在的地方', () => {
    mount('# 只有一个标题\n\n正文\n', true)
    expect(host.querySelector('.mdtoc')).toBeNull()
    mount('一段纯正文,没有标题。\n', true)
    expect(host.querySelector('.mdtoc')).toBeNull()
  })

  it('★ 不开 toc 时 DOM 一个字不变(方案 tab / 秘书那块共用 MarkdownView)', () => {
    mount(DOC, false)
    expect(host.querySelector('.mdtoc')).toBeNull()
    expect(host.querySelector('.mdview-wrap')).toBeNull()
    // 那块正文仍然是**直接**挂在调用方给的 className 上的(外面没多包一层)
    const view = host.querySelector('.editor__mdview')
    expect(view?.parentElement).toBe(host)
    expect(view?.getAttribute('data-md-base')).toBe('')
  })

  it('正文里的锚点没被目录抢走 —— 两条路各自到位', () => {
    mount('见 [第二节](#第二节)\n\n## 第一节\n\n## 第二节\n', true)
    click(one(host, '.markdown-body a[href^="#"]'))
    expect(scrolled[0]?.id).toBe('第二节')
  })

  it('★★ 开了缩放之后,目录听的仍然是**滚动容器**,不是里面那层承 transform 的正文', () => {
    // ④。挂到 `.mdview-zoom` 上的话:scroll 事件不冒泡 ⇒ 监听器一次都不触发,而标题相对
    // 它的偏移又是**常量**(它自己跟着内容一起被滚上去)⇒ 高亮恒定停在第一条。表现是
    // "那列刻度不跟着我走",没有任何报错。跳转栈采集"停在哪一节"走的是同一条链路
    // (jump-sites.ts 的 currentSite),所以这一条同时是那个功能的地基。
    //
    // ⚠️ spy 在 `Element.prototype` 上,于是 document / window 上的监听(LinkLayer 那些)
    //    天然不进来 —— addEventListener 本体住在 EventTarget.prototype,这儿定义的是一个
    //    只遮蔽 Element 实例的自有属性。
    const spy = vi.spyOn(Element.prototype, 'addEventListener')
    mount(DOC, true, 2)
    const targets = spy.mock.calls
      .map((c, i) => (c[0] === 'scroll' ? spy.mock.contexts[i] : null))
      .filter((el): el is Element => el instanceof Element)
      // ⚠️ React 19 的事件委托会在 **root container**(这份测试里那个没有 class 的宿主 div)
      //    上也挂一份 scroll —— 那不是这块面板的。只看这两个候选层,判据才说的是这件事。
      .filter((el) => el.matches('.editor__mdview, .mdview-zoom'))
    spy.mockRestore()
    // 先确认这一版真的分成了两层(不然这条用例会在"只有一层"的情况下白白通过)
    expect(one(host, '.mdview-zoom').parentElement).toBe(one(host, '.editor__mdview'))
    expect(targets, '目录只该挂一个 scroll 监听').toHaveLength(1)
    expect(targets[0]?.className, '挂错层 = 这块面板安静地失效').toContain('editor__mdview')
  })

  it('data-doc-path = 这份 md 自己(跳转栈靠它认出"在看哪份文档"),和 data-md-base 同源', () => {
    mount(DOC, true, 1)
    const scroller = one(host, '.editor__mdview')
    expect(scroller.getAttribute('data-doc-path')).toBe('doc.md')
    expect(scroller.getAttribute('data-md-base'), '根下的文件 ⇒ 空串,不是 null').toBe('')
    // ⚠️ 两个属性都在**滚动容器**那一层:链接委托(closest)和跳转栈(scrollerIn)都从
    //    底下往上查,挂进 `.mdview-zoom` 里两条路都还能查到,但那时它就跟着 transform 走了。
    expect(host.querySelector('.mdview-zoom')?.hasAttribute('data-doc-path')).toBe(false)
  })
})
