// @vitest-environment jsdom
//
// 点光标的闸。
//
// ⚠️ **这里测得了什么、测不了什么,要先说清楚。**
//
// jsdom **没有实现** `Selection.modify()`、`Range.getClientRects()` 与真实的排版
// (它没有布局引擎)。也就是说这个模块里"真的会动光标"的那几行在这儿一行都跑不到。
// 硬造 mock 去测它们只会得到一份**在验证 mock 本身**的测试 —— 本仓最不想要的那种绿。
//
// 所以分工是明确的:
//   · **这里**测两件 jsdom 管得了的事:①「DOM 位置 ↔ 逻辑地址」这对转换(它是整个
//     模块的地基,而且是最容易写错的地方:TreeWalker 少走一个节点、偏移少加一次);
//     ② 输入框那一套(textarea 的 selectionStart/End 在 jsdom 里是真的)。
//   · **真实浏览器行为**由 `e2e/point-probe.mjs` 在真 Electron 里量。
//   · **端到端的手感**(⌃N 走一行、⌃⎵ 之后移动即选中)由 e2e 探针钉。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { breakStreak } from './command-chain'
import { currentMessage, resetEcho } from './echo'
import type { Arg } from './emacs/prefix-arg'
import {
  activeEnd,
  addrOf,
  caretBox,
  clearMark,
  clearTextMark,
  hasMark,
  hasTextMark,
  isPointCommand,
  landPoint,
  pagePoint,
  placeAt,
  pointOf,
  rangeOf,
  regionBounds,
  regionText,
  runPointCommand,
  runTextPointCommand,
  setPoint,
  setRowMounter
} from './point'

/** 造一块「对话记录」:三格,第二格里正文被拆成好几个文本节点(markdown 渲染的常态)。 */
function makeLog(): HTMLElement {
  const log = document.createElement('div')
  log.innerHTML = `
    <div class="chat__row" data-row="a">第一格</div>
    <div class="chat__row" data-row="b">前<b>中</b>后</div>
    <div class="chat__row" data-row="c">第三格</div>`
  document.body.appendChild(log)
  return log
}

beforeEach(() => {
  document.body.innerHTML = ''
  resetEcho()
})

describe('不上屏的空白:挨着谁算谁', () => {
  // jsdom 没有排版,量不出框 —— 这里照真浏览器的样子给:markdown 垫的 "\n" 一个框都没有,代码里的空行有。
  beforeEach(() => {
    Range.prototype.getClientRects = function () {
      const el = this.startContainer.parentElement
      return (el?.closest('pre') || this.toString().trim() ? [{}] : []) as unknown as DOMRectList
    }
  })
  afterEach(() => void Reflect.deleteProperty(Range.prototype, 'getClientRects'))

  const row = (html: string): HTMLElement => {
    document.body.innerHTML = `<div data-row="r">${html}</div>`
    return document.body.firstElementChild as HTMLElement
  }

  it('★ 段内换行:<br> 前头是上一行末尾,后头是下一行开头,不是同一个地址', () => {
    const p = row('<p>一行<br>\n二行</p>').firstElementChild!
    // markdown 渲染出来的 "\n" 自成一个文本节点
    ;(p.childNodes[2] as Text).splitText(1)
    const at = (n: Node, o: number): number | undefined => addrOf(n, o)?.offset
    expect(at(p.childNodes[0], 2)).toBe(2)
    expect(at(p, 1)).toBe(2)
    expect(at(p, 2)).toBe(3)
    expect(at(p.childNodes[2], 0)).toBe(3)
    expect(at(p.childNodes[2], 1)).toBe(3)
    expect(at(p.childNodes[3], 0)).toBe(3)
  })

  it('★ 嵌套列表:停在父项和里层列表之间的空白上,算父项那行的末尾', () => {
    const li = row('<ul><li>父项\n<ul><li>子项</li></ul></li></ul>').querySelector('li')!
    ;(li.firstChild as Text).splitText(2)
    expect(addrOf(li.childNodes[1], 0)?.offset).toBe(2)
    expect(addrOf(li.childNodes[1], 1)?.offset).toBe(2)
    expect(addrOf(li.querySelector('li')!.firstChild, 0)?.offset).toBe(3)
  })

  it('★ 粗体和行内代码之间的空格正好挂在折行处:量不出框也是这一行的字,后头就是下一行开头', () => {
    const p = row('<p><strong>两个:</strong> <code>src</code></p>').firstElementChild!
    expect(addrOf(p.childNodes[1], 1)?.offset).toBe(4)
    expect(addrOf(p.childNodes[1], 0)?.offset).toBe(3)
  })

  it('一行就是一张图:摆回去还在这一行,不跨到图的下一行', () => {
    const el = row('<p>前<br>\n<img><br>\n后</p>')
    const p = el.firstElementChild!
    ;(p.childNodes[2] as Text).splitText(1).remove()
    ;(p.childNodes[5] as Text).splitText(1)
    const at = addrOf(p, 3)! // 图的前头
    expect(at.offset).toBe(2)
    const r = rangeOf(at, document.body as unknown as Parameters<typeof rangeOf>[1])!
    expect(addrOf(r.startContainer, r.startOffset)).toEqual(at)
  })

  it.each([
    ['段落开头', '<p><img><br>\n后</p>', 'p'],
    ['列表项开头', '<ul>\n<li><img><br>\n后</li>\n</ul>', 'li'],
    ['引用开头', '<blockquote>\n<p><img><br>\n后</p>\n</blockquote>', 'p'],
    ['前头还有一段', '<p>前</p>\n<p><img><br>\n后</p>', 'p:last-child'],
    ['一行两张', '<p><img> <img><br>\n后</p>', 'p']
  ])('图在%s:摆回去停在图前头,不掉到下一行', (_, html, where) => {
    const el = row(html)
    const img = el.querySelector('img')!
    const p = el.querySelector(where)!
    const at = addrOf(p, 0)!
    const r = rangeOf(at, document.body as unknown as Parameters<typeof rangeOf>[1])!
    expect(addrOf(r.startContainer, r.startOffset)).toEqual(at)
    expect(r.comparePoint(img, 0)).toBe(1)
  })

  it('一行两张图:停在头一张的前头', () => {
    const el = row('<p>前<br>\n<img> <img><br>\n后</p>')
    const p = el.firstElementChild!
    ;(p.childNodes[2] as Text).splitText(1).remove()
    const at = addrOf(p, 3)!
    const r = rangeOf(at, document.body as unknown as Parameters<typeof rangeOf>[1])!
    expect(addrOf(r.startContainer, r.startOffset)).toEqual(at)
    expect(r.comparePoint(el.querySelector('img')!, 0)).toBe(1)
  })

  it('★ 图后头的 <br> 紧跟着字:同一个地址,让给字', () => {
    const el = row('<p><img><br>说明</p>')
    const r = rangeOf(addrOf(el.querySelector('p')!.lastChild, 0)!, document.body as unknown as Parameters<typeof rangeOf>[1])!
    expect([r.startContainer.nodeValue, r.startOffset]).toEqual(['说明', 0])
  })

  it('★ 图包在链接里(徽章):不停进没有字的 <a>', () => {
    const el = row('<p><a href="#"><img></a><br>\n说明</p>')
    const r = rangeOf({ row: 'r', offset: 0 }, document.body as unknown as Parameters<typeof rangeOf>[1])!
    expect(el.querySelector('a')!.contains(r.startContainer)).toBe(false)
  })

  it.each([
    ['字', '<p>正文</p>', '正文'],
    ['图', '<p><img><br>\n正文</p>', null]
  ])('★ 一轮头一格最前面有个时间:跳到第 0 个字,停在正文(%s)开头', (_, html, text) => {
    row(`<span aria-hidden="true">09:15</span>${html}`)
    for (const offset of [0, 3, 5]) {
      const r = rangeOf({ row: 'r', offset }, document.body as unknown as Parameters<typeof rangeOf>[1])!
      expect(r.startContainer.nodeValue).toBe(text)
      expect(addrOf(r.startContainer, r.startOffset)).toEqual({ row: 'r', offset: 5 })
    }
  })

  it('图后头直接跟着字(没换行):照旧算在字上', () => {
    const el = row('<p><img>后</p>')
    const r = rangeOf(addrOf(el.firstElementChild!, 0)!, document.body as unknown as Parameters<typeof rangeOf>[1])!
    expect(r.startContainer.nodeValue).toBe('后')
  })

  it('代码块里的空行上屏,照字数算', () => {
    const code = row('<pre><code><span>a</span>\n\n<span>b</span></code></pre>').querySelector('code')!
    expect(addrOf(code.childNodes[1], 1)?.offset).toBe(2)
    expect(addrOf(code.childNodes[1], 2)?.offset).toBe(3)
  })
})

describe('地址 ↔ DOM(整个模块的地基)', () => {
  it('文本节点上的偏移 → 逻辑地址', () => {
    const log = makeLog()
    const t = log.querySelector('[data-row="a"]')!.firstChild!
    expect(addrOf(t, 0)).toEqual({ row: 'a', offset: 0 })
    expect(addrOf(t, 2)).toEqual({ row: 'a', offset: 2 })
  })

  // ★ 这条是这个模块存在的理由:一格里的正文被 markdown 拆成好几个节点,而**逻辑地址
  //   必须跨节点连续**。按节点内偏移记地址的话,「前中后」里第 2 个字和第 3 个字会
  //   拿到同一个 offset(各自节点里都是 0),光标就会在重渲染之后跳回上一个节点。
  it('★ 跨文本节点时偏移是连着算的(不是节点内偏移)', () => {
    const log = makeLog()
    const row = log.querySelector('[data-row="b"]')!
    const [pre, bold, post] = [row.childNodes[0], row.querySelector('b')!.firstChild!, row.childNodes[2]]
    expect(addrOf(pre, 0)).toEqual({ row: 'b', offset: 0 }) // 「前」之前
    expect(addrOf(bold, 0)).toEqual({ row: 'b', offset: 1 }) // 「中」之前
    expect(addrOf(post, 0)).toEqual({ row: 'b', offset: 2 }) // 「后」之前
    expect(addrOf(post, 1)).toEqual({ row: 'b', offset: 3 }) // 末尾
  })

  it('不在任何一格里的位置给 null', () => {
    const outside = document.createElement('p')
    outside.textContent = '不在记录里'
    document.body.appendChild(outside)
    expect(addrOf(outside.firstChild, 0)).toBeNull()
    expect(addrOf(null, 0)).toBeNull()
  })

  // ★ 2026-08-14 的 e2e 探针挖出来的真 bug。`Selection.modify` 走到**块边界**时
  //   (两个 <p> 之间)给的容器是**元素**,`offset` 是子节点下标而不是字符偏移。
  //   原来那版只认文本节点,元素一律退回"这一格的开头" —— 于是 ⌃N 在多段气泡里
  //   走到下一段时地址被悄悄清成 0(表现:光标看起来不动、复制到的比选中的短)。
  it('★ 容器是元素时,offset 是子节点下标 —— 要换算成字符偏移', () => {
    const log = document.createElement('div')
    log.innerHTML = `<div data-row="p"><p>头一段</p><p>第二段</p><p>第三段</p></div>`
    document.body.appendChild(log)
    const row = log.querySelector('[data-row="p"]')!
    expect(addrOf(row, 0), '第 0 个子节点之前 = 开头').toEqual({ row: 'p', offset: 0 })
    expect(addrOf(row, 1), '第 1 个子节点之前 = 「头一段」之后').toEqual({ row: 'p', offset: 3 })
    expect(addrOf(row, 2)).toEqual({ row: 'p', offset: 6 })
    expect(addrOf(row, 3), '所有子节点之后 = 末尾').toEqual({ row: 'p', offset: 9 })
  })

  it('★ 元素容器的地址走得回来(来回一趟不变)', () => {
    const log = document.createElement('div')
    log.innerHTML = `<div data-row="p"><p>头一段</p><p>第二段</p></div>`
    document.body.appendChild(log)
    const row = log.querySelector('[data-row="p"]')!
    // 「第二段」的开头:从元素容器那条路算出来是 3,从文本节点那条路也该是 3。
    const viaElement = addrOf(row, 1)
    const viaText = addrOf(row.querySelectorAll('p')[1].firstChild, 0)
    expect(viaElement).toEqual(viaText)
    expect(rangeOf(viaElement!, log)!.startContainer.textContent).toBe('头一段')
  })

  it('落在一个空气泡的元素上时给开头,不给 null', () => {
    // 给 null 的话调用方会以为"没有光标",而那比略微不准糟得多。
    const log = document.createElement('div')
    log.innerHTML = `<div data-row="empty"></div>`
    document.body.appendChild(log)
    expect(addrOf(log.querySelector('[data-row="empty"]'), 0)).toEqual({ row: 'empty', offset: 0 })
  })

  // ★ 真正的不变式是**来回一趟不变**,而不是"落在哪个节点上" ——
  //   「中」的末尾和「后」的开头是**同一个光标位置**的两种合法写法,浏览器自己也会
  //   在两者之间归一化。钉死其中一种只会在下次改 TreeWalker 时无谓地红。
  it('★ 地址 → Range → 地址,来回一趟不变(跨节点的那一格)', () => {
    const log = makeLog()
    for (const offset of [0, 1, 2, 3]) {
      const r = rangeOf({ row: 'b', offset }, log)!
      expect(r, `offset ${offset} 取不到 Range`).not.toBeNull()
      expect(r.collapsed).toBe(true)
      expect(addrOf(r.startContainer, r.startOffset), `offset ${offset} 走回来变了`).toEqual({
        row: 'b',
        offset
      })
    }
  })

  // 顺带把**平局怎么破**写下来:边界上取「前一个节点的末尾」,不是「后一个节点的开头」。
  // 这不是随便定的,是 domOf 里 `left <= t.data.length` 那个 `<=` 的直接后果 ——
  // 有人改成 `<` 的话这条会红,而那时该问的是"为什么要改",不是"把测试改回去"。
  it('边界上取前一个节点的末尾(平局规则,别顺手改掉)', () => {
    const log = makeLog()
    const r = rangeOf({ row: 'b', offset: 2 }, log)!
    expect(r.startContainer.textContent).toBe('中')
    expect(r.startOffset).toBe(1)
  })

  // 平局规则唯一的例外:前一个节点通篇是空白(react-markdown 块与块之间的 `"\n"`)。它不上屏,
  // 落在它末尾的光标量不出位置 —— swoop 预览命中在段首时整块滚错(swoop-probe S4)。
  it('★ 平局的例外:前一个节点通篇空白时取下一个节点的开头(块间 "\\n" 不上屏)', () => {
    const log = document.createElement('div')
    log.innerHTML = `<div data-row="m"><p>铺垫</p>\n<p><strong>北极星</strong>在这</p></div>`
    document.body.appendChild(log)
    const r = rangeOf({ row: 'm', offset: 3 }, log)! // 「铺垫」2 + "\n" 1 = 北 的下标
    expect(r.startContainer.textContent).toBe('北极星')
    expect(r.startOffset).toBe(0)
    // 地址不变:来回一趟还是 3
    expect(addrOf(r.startContainer, r.startOffset)).toEqual({ row: 'm', offset: 3 })
    // 不是空白的前一个节点照旧取它的末尾(上一条平局规则没被这个例外吃掉)
    const r2 = rangeOf({ row: 'm', offset: 2 }, log)!
    expect(r2.startContainer.textContent).toBe('铺垫')
    expect(r2.startOffset).toBe(2)
    // 末尾那个空白节点后面没有节点了 —— 不挪,钳在它末尾
    const tail = document.createElement('div')
    tail.innerHTML = `<div data-row="t"><p>甲</p>\n</div>`
    document.body.appendChild(tail)
    const r3 = rangeOf({ row: 't', offset: 2 }, tail)!
    expect(r3.startContainer.textContent).toBe('\n')
    expect(r3.startOffset).toBe(1)
  })

  // ★ 她流式回答时正文会**变短**(工具卡片折叠、思考块收起)。那时旧地址会超出这一格 ——
  //   钳到末尾比给 null 好:光标掉到末尾是合理的,光标消失不是。
  it('★ 偏移超出这一格时钳到末尾,不消失', () => {
    const log = makeLog()
    const r = rangeOf({ row: 'a', offset: 999 }, log)!
    expect(r).not.toBeNull()
    expect(r.startOffset).toBe(3) // 「第一格」三个字
  })

  it('那一格已经不在页面上时给 null(切标签 / 被折叠)', () => {
    const log = makeLog()
    expect(rangeOf({ row: '不存在的格', offset: 0 }, log)).toBeNull()
  })

  // 地址里的 row 来自 React 的 item id,而那是**外部数据**:带引号、带方括号的 id
  // 会把 querySelector 的选择器打烂(抛 SyntaxError,而不是返回 null)。
  it('id 里带特殊字符也查得到(CSS.escape)', () => {
    const log = document.createElement('div')
    log.innerHTML = `<div data-row="a[1]&quot;x">内容</div>`
    document.body.appendChild(log)
    expect(rangeOf({ row: 'a[1]"x', offset: 0 }, log)).not.toBeNull()
  })
})

describe('对话记录里的 ⌥F / ⌥B', () => {
  // jsdom 没有这一条。全 0 = 「量不出位置」,滚动那一步自己会让开。
  beforeEach(() => {
    Range.prototype.getBoundingClientRect ??= () => ({ top: 0, height: 0, width: 0 }) as DOMRect
  })
  function log(html: string): HTMLElement {
    const el = document.createElement('div')
    el.innerHTML = html
    document.body.appendChild(el)
    return el
  }
  function walk(el: HTMLElement, cmd: 'forward-word' | 'backward-word', n: number): [string, number][] {
    return Array.from({ length: n }, () => {
      runPointCommand(cmd, el)
      const p = pointOf(el)!
      return [p.row, p.offset]
    })
  }

  it('词界和输入框是同一份:汉字连着算一个,标点跳过', () => {
    const el = log('<div data-row="a">今天天气不错，看git状态。</div>')
    placeAt(el, { row: 'a', offset: 0 })
    expect(walk(el, 'forward-word', 4)).toEqual([['a', 6], ['a', 8], ['a', 11], ['a', 13]])
    expect(walk(el, 'backward-word', 4)).toEqual([['a', 11], ['a', 8], ['a', 7], ['a', 0]])
  })

  it('一个词被拆进几个行内元素,仍是一个词', () => {
    const el = log('<div data-row="a">un<b>believ</b><i>able</i> x</div>')
    placeAt(el, { row: 'a', offset: 0 })
    expect(walk(el, 'forward-word', 2)).toEqual([['a', 12], ['a', 14]])
    expect(walk(el, 'backward-word', 2)).toEqual([['a', 13], ['a', 0]])
  })

  it('两段话在 DOM 里紧挨着,不会粘成一个词', () => {
    const el = log('<div data-row="a"><p>one</p><p>two</p><p>three</p></div>')
    placeAt(el, { row: 'a', offset: 0 })
    expect(walk(el, 'forward-word', 3)).toEqual([['a', 3], ['a', 6], ['a', 11]])
    expect(walk(el, 'backward-word', 3)).toEqual([['a', 6], ['a', 3], ['a', 0]])
  })

  it('这一格没有词了就去下一格;到头停住', () => {
    const el = log('<div data-row="a">foo。</div><div data-row="b">——</div><div data-row="c">bar!</div>')
    placeAt(el, { row: 'a', offset: 3 })
    expect(walk(el, 'forward-word', 2)).toEqual([['c', 3], ['c', 4]])
    expect(walk(el, 'backward-word', 3)).toEqual([['c', 0], ['a', 0], ['a', 0]])
  })

  it('放了 mark:选区跟着长', () => {
    const el = log('<div data-row="a">foo, bar</div>')
    placeAt(el, { row: 'a', offset: 0 })
    runPointCommand('set-mark', el)
    walk(el, 'forward-word', 2)
    expect(regionText(el)).toBe('foo, bar')
  })

  it('不让选的那一截(代码行号)跳过去', () => {
    const el = log('<div data-row="a"><span class="no">12</span><span>code</span></div>')
    const real = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation((e) =>
      (e as HTMLElement).className === 'no' ? ({ display: 'inline', userSelect: 'none' } as CSSStyleDeclaration) : real.call(window, e)
    )
    placeAt(el, { row: 'a', offset: 6 })
    expect(walk(el, 'backward-word', 2)).toEqual([['a', 2], ['a', 0]])
    vi.restoreAllMocks()
  })
})

describe('输入框里的同一批命令', () => {
  function ta(value: string, at: number): HTMLTextAreaElement {
    const el = document.createElement('textarea')
    el.value = value
    document.body.appendChild(el)
    el.setSelectionRange(at, at)
    return el
  }

  // ★ 这一条守的是一个具体的坏结果:mac 的 Chromium 在文本框里**自己就实现了**
  //   ⌃F/⌃B/⌃N/⌃P/⌃A/⌃E。我们再做一遍 = 一记按键走两格。所以这些必须返回 false
  //   (= 不 preventDefault,原样落给浏览器)。
  const CTRL_SIX = ['forward-char', 'backward-char', 'next-line', 'previous-line', 'beginning-of-line', 'end-of-line'] as const

  it('★ 没放 mark 时 ⌃ 那半边一律不接管 —— 浏览器自己就做了,接管就是一记走两格', () => {
    const el = ta('hello world', 0)
    el.focus()
    for (const cmd of CTRL_SIX) {
      expect(runTextPointCommand(cmd, el), `${cmd} 不该被接管`).toBe(false)
    }
  })

  // ★ 放了 mark 之后,这六条必须接管:浏览器不知道我们记的 mark,原样放行 = 选区被收起
  //   (用户 2026-11-22 报的「⌃@ 之后 ⌃F 拉不出选区」)。真正拉选区的是 Selection.modify ——
  //   jsdom 没有它,这里只桩一个记参数的,验**分发和方向/粒度表**;选区本身由 e2e/point-probe.mjs 量。
  describe('放了 mark 之后 ⌃ 那半边接管(Selection.modify extend)', () => {
    type Sel = Selection & { modify?: (...a: string[]) => void }
    let calls: string[][]
    beforeEach(() => {
      calls = []
      ;(window.getSelection() as Sel).modify = (...a: string[]) => void calls.push(a)
    })

    it('六条各自的方向 / 粒度', () => {
      const el = ta('hello world', 3)
      el.focus()
      runTextPointCommand('set-mark', el)
      const want: Record<(typeof CTRL_SIX)[number], string[]> = {
        'forward-char': ['extend', 'forward', 'character'],
        'backward-char': ['extend', 'backward', 'character'],
        'next-line': ['extend', 'forward', 'line'],
        'previous-line': ['extend', 'backward', 'line'],
        // 到边界的不选着走,走完自己接回 mark(见下一条)。
        'beginning-of-line': ['move', 'backward', 'paragraphboundary'],
        'end-of-line': ['move', 'forward', 'paragraphboundary']
      }
      for (const cmd of CTRL_SIX) {
        calls = []
        expect(runTextPointCommand(cmd, el), `${cmd} 有 mark 时应接管`).toBe(true)
        expect(calls, cmd).toEqual([want[cmd]])
      }
    })

    describe('Mac 上选着走的两条规矩:到边界只往外撑,上下走不越过锚点', () => {
      /** 照 Mac 的 Chromium 走,一行 = 一个 `\n`。上下走记着列,从外头摆一次选区就忘。`land` 改只拿光标走时的落点。 */
      const mac = (text: string, at: number, land = (i: number): number => i): ((...cmds: Parameters<typeof runTextPointCommand>[0][]) => unknown[]) => {
        const el = ta(text, at)
        el.focus()
        let goal: number | null = null
        const put = el.setSelectionRange.bind(el)
        el.setSelectionRange = (...a) => {
          goal = null
          put(...a)
        }
        const head = (i: number): number => text.lastIndexOf('\n', i - 1) + 1
        const tail = (i: number): number => (text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i))
        ;(window.getSelection() as Sel).modify = (alter, dir, unit) => {
          const fwd = dir === 'forward'
          const [s, e] = [el.selectionStart, el.selectionEnd]
          const lit = alter === 'extend' && s !== e
          const from = activeEnd(el)
          const mark = el.selectionDirection === 'backward' ? e : s
          let to = from + (fwd ? 1 : -1)
          if (unit === 'paragraphboundary') {
            to = fwd ? tail(lit ? e : from) : head(lit ? s : from)
            if (lit) return put(fwd ? s : to, fwd ? to : e)
          }
          if (unit === 'line') {
            const col = goal ?? from - head(from)
            const next = fwd ? tail(from) + 1 : head(from) - 1
            to = next < 0 ? 0 : next > text.length ? text.length : Math.min(head(next) + col, tail(next))
            if (lit && mark > from !== mark > to) to = mark
            goal = col
          } else goal = null
          if (alter === 'extend') put(Math.min(mark, to), Math.max(mark, to), to < mark ? 'backward' : 'forward')
          else put(land(to), land(to))
        }
        return (...cmds) => {
          for (const c of cmds) runTextPointCommand(c, el)
          return [el.selectionStart, el.selectionEnd, el.selectionDirection]
        }
      }

      it('★ mark 在行中间:⌃E 之后 ⌃A 选到行首那边,不是把整行都选上', () => {
        const at = mac('first\nsecond line\nthird', 9)
        expect(at('set-mark', 'end-of-line')).toEqual([9, 17, 'forward'])
        expect(at('beginning-of-line')).toEqual([6, 9, 'backward'])
        expect(at('end-of-line')).toEqual([9, 17, 'forward'])
      })

      it('★ ⌃N / ⌃P 一步跨过 mark,不在 mark 上停一下', () => {
        const at = mac('first\nsecond line\nthird', 9)
        expect(at('set-mark', 'end-of-line', 'previous-line'), 'mark 和出发的地方同一行').toEqual([5, 9, 'backward'])
        expect(at('next-line'), 'mark 在要去的那一行').toEqual([9, 11, 'forward'])
        expect(at('beginning-of-line', 'next-line')).toEqual([9, 18, 'forward'])
      })

      it('★ 出发的那一行是最后一行 / 第一行也跨得过去', () => {
        expect(mac('aaaa\nbbbb', 6)('set-mark', 'forward-char', 'forward-char', 'previous-line')).toEqual([3, 6, 'backward'])
        expect(mac('aaaa\nbbbb', 6)('set-mark', 'end-of-line', 'previous-line')).toEqual([4, 6, 'backward'])
        expect(mac('aaaa\nbbbb', 2)('set-mark', 'beginning-of-line', 'next-line')).toEqual([2, 5, 'forward'])
        expect(mac('aaaa', 2)('set-mark', 'forward-char', 'previous-line')).toEqual([0, 2, 'backward'])
      })

      it('★ 正好回到 mark 就停在那儿,经过短行也不忘列', () => {
        const at = mac('0123456789\nab\n0123456789\n0123456789', 6)
        expect(at('set-mark', 'next-line')).toEqual([6, 13, 'forward'])
        expect(at('previous-line').slice(0, 2)).toEqual([6, 6])
        expect(at('next-line', 'next-line')).toEqual([6, 20, 'forward'])
        // mark 在短行末尾:路过它,往下还是原来那一列。
        const past = mac('0123456789\nab\n0123456789', 13)
        expect(past('set-mark', 'previous-line', 'end-of-line', 'backward-char', 'next-line').slice(0, 2)).toEqual([13, 13])
        expect(past('next-line')).toEqual([13, 23, 'forward'])
      })

      it('★ 上下走一趟回不到出发的地方(软换行处有时这样):停在 mark 上,再按一下过去', () => {
        const at = mac('first\nsecond line\nthird line', 9, (i) => (i === 11 ? 10 : i))
        expect(at('set-mark', 'forward-char', 'forward-char')).toEqual([9, 11, 'forward'])
        expect(at('previous-line').slice(0, 2), '不猜,也不停在走岔了的地方').toEqual([9, 9])
        expect(at('previous-line')).toEqual([3, 9, 'backward'])
      })
    })

    it('取消 mark 之后又放行', () => {
      const el = ta('hello world', 3)
      el.focus()
      runTextPointCommand('set-mark', el)
      runTextPointCommand('set-mark', el) // 原地再按一次 = 不选了
      expect(runTextPointCommand('forward-char', el)).toBe(false)
      expect(calls).toEqual([])
    })

    it('焦点不在这个框上就不碰(modify 作用于焦点所在的选区,会拉错地方)', () => {
      const el = ta('hello world', 3)
      el.focus()
      runTextPointCommand('set-mark', el)
      el.blur()
      expect(runTextPointCommand('forward-char', el)).toBe(false)
      expect(calls).toEqual([])
    })

    it('锚点没对准 mark 时先重摆成「mark → 落点」,对准了就不动(不清掉上下移动的目标列)', () => {
      const el = ta('hello world', 2)
      el.focus()
      runTextPointCommand('set-mark', el)
      // 模拟鼠标点到 8:选区收成 8,锚点不再是 mark
      el.setSelectionRange(8, 8)
      runTextPointCommand('forward-char', el)
      expect([el.selectionStart, el.selectionEnd, el.selectionDirection]).toEqual([2, 8, 'forward'])
      // 点到 mark 左边:反向摆,锚点仍是 mark(2)
      el.setSelectionRange(0, 0)
      runTextPointCommand('backward-char', el)
      expect([el.selectionStart, el.selectionEnd, el.selectionDirection]).toEqual([0, 2, 'backward'])
      // 已对准(锚点 = mark):不重摆。用一个"重摆就会被改掉"的方向值来钉
      el.setSelectionRange(2, 5, 'forward')
      const spy: number[] = []
      const orig = el.setSelectionRange.bind(el)
      el.setSelectionRange = ((...a: Parameters<typeof orig>) => (spy.push(1), orig(...a))) as typeof orig
      runTextPointCommand('next-line', el)
      expect(spy, '锚点已是 mark 时不该再调 setSelectionRange').toEqual([])
    })

    it('没有 Selection.modify(老环境 / jsdom)时退回放行,不吞键', () => {
      Reflect.deleteProperty(window.getSelection()!, 'modify')
      const el = ta('hello world', 3)
      el.focus()
      runTextPointCommand('set-mark', el)
      expect(runTextPointCommand('forward-char', el)).toBe(false)
    })
  })

  it('⌥F / ⌥B 按词走', () => {
    const el = ta('hello world', 0)
    expect(runTextPointCommand('forward-word', el)).toBe(true)
    expect(el.selectionStart).toBe(5) // hello|
    runTextPointCommand('forward-word', el)
    expect(el.selectionStart).toBe(11) // world|
    runTextPointCommand('backward-word', el)
    expect(el.selectionStart).toBe(6) // |world
  })

  it('⌥F / ⌥B 的「词」是 emacs/word.ts 那一份:标点断开、中英文交界断开', () => {
    const el = ta('看git状态(foo.bar)', 0)
    const seen: number[] = []
    for (let i = 0; i < 5; i++) {
      runTextPointCommand('forward-word', el)
      seen.push(el.selectionStart)
    }
    expect(seen).toEqual([1, 4, 6, 10, 14])
    runTextPointCommand('backward-word', el)
    expect(el.selectionStart).toBe(11)
  })

  // 他 Emacs 里的 mwim:先到第一个字,再到行首,来回换。没有缩进的行归浏览器(见上面那条 ★)。
  describe('⌃A 在有缩进的行', () => {
    const press = (el: HTMLTextAreaElement): number => {
      expect(runTextPointCommand('beginning-of-line', el)).toBe(true)
      return el.selectionStart
    }

    it('先到第一个字,再到行首', () => {
      const el = ta('top\n    code here', 12)
      expect([press(el), press(el), press(el)]).toEqual([8, 4, 8])
    })

    it('光标在缩进里面:到第一个字', () => {
      expect(press(ta('    code', 2))).toBe(4)
    })

    it('整行都是空白', () => {
      const el = ta('a\n   \nb', 5)
      expect([press(el), press(el)]).toEqual([2, 5])
    })

    it('第一行是空行也不越界', () => {
      expect(runTextPointCommand('beginning-of-line', ta('\n  a', 0))).toBe(false)
    })

    it('放了 mark 就跟着选', () => {
      const el = ta('    code', 8)
      runTextPointCommand('set-mark', el)
      press(el)
      expect([el.selectionStart, el.selectionEnd, el.selectionDirection]).toEqual([4, 8, 'backward'])
      runTextPointCommand('beginning-of-line', el)
      expect([el.selectionStart, el.selectionEnd]).toEqual([0, 8])
    })
  })

  it('往回选的一段,撤掉 mark 时光标留在光标那头', () => {
    const el = ta('hello world', 11)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('backward-word', el)
    expect(clearTextMark(el)).toBe(true)
    expect([el.selectionStart, el.selectionEnd]).toEqual([6, 6])
  })

  it('⌘⇧, / ⌘⇧. 到两头', () => {
    const el = ta('abc def', 3)
    runTextPointCommand('beginning-of-buffer', el)
    expect(el.selectionStart).toBe(0)
    runTextPointCommand('end-of-buffer', el)
    expect(el.selectionStart).toBe(7)
  })

  it('⌥} / ⌥{ 停在段后 / 段前的空行上,只有空白的行也算', () => {
    const el = ta('第一段\n\n第二段\n  \n第三段', 0)
    runTextPointCommand('forward-paragraph', el)
    expect(el.value.slice(el.selectionStart)).toBe('\n第二段\n  \n第三段')
    runTextPointCommand('forward-paragraph', el)
    expect(el.value.slice(el.selectionStart)).toBe('  \n第三段')
    runTextPointCommand('backward-paragraph', el)
    expect(el.value.slice(el.selectionStart)).toBe('\n第二段\n  \n第三段')
  })

  it('⌥} 在选着的时候:选区跟着长', () => {
    const el = ta('第一段\n\n第二段', 1)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('forward-paragraph', el)
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('一段\n')
  })

  it('没有空行时退化成"到头",不卡住', () => {
    const el = ta('就一段话', 1)
    runTextPointCommand('forward-paragraph', el)
    expect(el.selectionStart).toBe(4)
    runTextPointCommand('backward-paragraph', el)
    expect(el.selectionStart).toBe(0)
  })

  // ★ 「用命令选文字」在输入框这一侧的全部内容。
  it('★ ⌃⎵ 之后移动就是选中(mark 是选区的另一头)', () => {
    const el = ta('hello world again', 0)
    expect(hasTextMark(el)).toBe(false)
    runTextPointCommand('set-mark', el)
    expect(hasTextMark(el)).toBe(true)
    runTextPointCommand('forward-word', el)
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('hello')
    runTextPointCommand('forward-word', el)
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('hello world')
  })

  it('mark 在光标后面时选区往回长(方向也对)', () => {
    const el = ta('hello world', 11)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('backward-word', el)
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('world')
    expect(el.selectionDirection).toBe('backward')
  })

  it('原地再按一次 ⌃⎵:不选了(emacs 里连按两次就是 deactivate-mark)', () => {
    const el = ta('hello world', 0)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('set-mark', el)
    expect(hasTextMark(el)).toBe(false)
  })

  it('clearTextMark 报"本来有没有" —— 取消链靠它判断这一记算不算被消费', () => {
    const el = ta('abc', 0)
    expect(clearTextMark(el)).toBe(false) // 没设过 ⇒ 让给外层
    runTextPointCommand('set-mark', el)
    expect(clearTextMark(el)).toBe(true)
    expect(hasTextMark(el)).toBe(false)
  })

  const picked = (el: HTMLTextAreaElement): string => el.value.slice(el.selectionStart, el.selectionEnd)

  // 停在哪儿逐条对过真 Emacs(emacs/edit-ops.test.ts),这儿只看接没接上、选区跟不跟。
  it('⌥E / ⌥A 按句走;放了 mark 就是选中;到头说一声', () => {
    const el = ta('先看日志。再改代码。', 0)
    expect(runTextPointCommand('forward-sentence', el)).toBe(true)
    expect(el.selectionStart).toBe(5)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('forward-sentence', el)
    expect(picked(el)).toBe('再改代码。')
    expect(currentMessage()).toBe('')
    runTextPointCommand('forward-sentence', el)
    expect(currentMessage()).toBe('已经到末尾了')
    clearTextMark(el)
    runTextPointCommand('backward-sentence', el)
    runTextPointCommand('backward-sentence', el)
    expect(el.selectionStart).toBe(0)
    runTextPointCommand('backward-sentence', el)
    expect(currentMessage()).toBe('已经到开头了')
  })

  it('⌃X h 全选:光标在开头、mark 在末尾,接着 ⌥F 从开头往里收', () => {
    const el = ta('one two', 5)
    expect(runTextPointCommand('mark-whole-buffer', el)).toBe(true)
    expect([picked(el), el.selectionDirection, hasTextMark(el)]).toEqual(['one two', 'backward', true])
    runTextPointCommand('forward-word', el)
    expect(picked(el)).toBe(' two')
  })

  it('⌥H 选一段,连按往下扩,没有下一段了说一声;⌃U 2 一次选两段', () => {
    const el = ta('a1\na2\n\nb1\n\nc1', 1)
    runTextPointCommand('mark-paragraph', el)
    expect([picked(el), el.selectionDirection]).toEqual(['a1\na2\n', 'backward'])
    runTextPointCommand('mark-paragraph', el)
    runTextPointCommand('mark-paragraph', el)
    expect(picked(el)).toBe('a1\na2\n\nb1\n\nc1')
    expect(currentMessage()).toBe('')
    runTextPointCommand('mark-paragraph', el)
    expect([picked(el), currentMessage()]).toEqual(['a1\na2\n\nb1\n\nc1', '下面没有别的段落了'])
    clearTextMark(el)
    runTextPointCommand('mark-paragraph', el, 2)
    expect(picked(el)).toBe('a1\na2\n\nb1\n')
  })

  // 往哪儿走逐条在 emacs/sexp.test.ts 里对,这儿也只看接没接上。
  it('⌃⌥F / ⌃⌥U 按括号走;放了 mark 就是选中;走不动说清为什么', () => {
    const el = ta('调用 foo(「甲」, [b]) 完', 3)
    expect(runTextPointCommand('forward-sexp', el)).toBe(true)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('forward-sexp', el)
    expect(picked(el)).toBe('(「甲」, [b])')
    clearTextMark(el)
    el.setSelectionRange(8, 8)
    runTextPointCommand('backward-sexp', el)
    expect([el.selectionStart, currentMessage()]).toEqual([8, '这层括号里前面没有了'])
    el.setSelectionRange(0, 0)
    runTextPointCommand('backward-up-list', el)
    expect([el.selectionStart, currentMessage()]).toEqual([0, '外面没有括号了'])
  })

  it('⌃U × 括号:几段、负数往回;走不够不动;0 什么都不动', () => {
    const go = (text: string, at: number, cmd: Parameters<typeof runTextPointCommand>[0], n: number): [number, string] => {
      const el = ta(text, at)
      resetEcho()
      runTextPointCommand(cmd, el, n)
      return [el.selectionStart, currentMessage()]
    }
    expect(go('a b c d', 0, 'forward-sexp', 2)).toEqual([3, ''])
    expect(go('a b c d', 7, 'forward-sexp', -2)).toEqual([4, ''])
    expect(go('a b c d', 0, 'forward-sexp', 9)).toEqual([7, ''])
    expect(go('(a b) c', 1, 'forward-sexp', 3)).toEqual([1, '这层括号里后面没有了,不够 3 段'])
    expect(go('(a (b (c)))', 7, 'backward-up-list', 2)).toEqual([3, ''])
    expect(go('a b', 0, 'forward-sexp', 0)).toEqual([0, '参数是 0,什么都没动'])
  })

  it('⌃U 2 ⌃⌥⎵ 选两段,⌃U - ⌃⌥⎵ 往前选;不够就不选', () => {
    const el = ta('(a) [b] c', 7)
    runTextPointCommand('mark-sexp', el, -1)
    expect([picked(el), el.selectionDirection, hasTextMark(el)]).toEqual(['[b]', 'forward', true])
    clearTextMark(el)
    el.setSelectionRange(0, 0)
    runTextPointCommand('mark-sexp', el, 2)
    expect([picked(el), el.selectionDirection]).toEqual(['(a) [b]', 'backward'])
    clearTextMark(el)
    el.setSelectionRange(1, 1)
    runTextPointCommand('mark-sexp', el, 9)
    expect([picked(el), hasTextMark(el)]).toEqual(['', false])
  })

  it('⌃⌥⎵ 选后面一段,光标不动,连按往外要;mark 在前面时往前要', () => {
    const el = ta('(a) [b] c', 0)
    runTextPointCommand('mark-sexp', el)
    expect([picked(el), el.selectionDirection, hasTextMark(el)]).toEqual(['(a)', 'backward', true])
    runTextPointCommand('mark-sexp', el)
    expect(picked(el)).toBe('(a) [b]')
    runTextPointCommand('mark-sexp', el)
    runTextPointCommand('mark-sexp', el)
    expect([picked(el), currentMessage()]).toEqual(['(a) [b] c', '已经到末尾了'])
    clearTextMark(el)
    el.setSelectionRange(4, 4)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('forward-sexp', el)
    runTextPointCommand('mark-sexp', el)
    expect([picked(el), el.selectionDirection]).toEqual(['(a) [b]', 'forward'])
  })

  it('⌃U -1 ⌥H 往上选:光标在下面那头', () => {
    const el = ta('a1\na2\n\nb1\n\nc1', 8)
    runTextPointCommand('mark-paragraph', el, -1)
    expect([picked(el), el.selectionDirection]).toEqual(['\nb1\n', 'forward'])
  })

  it.each(['mark-whole-buffer', 'mark-paragraph'] as const)('空框里 %s:没有字可选,说一声,不留 mark', (cmd) => {
    const el = ta('', 0)
    expect(runTextPointCommand(cmd, el)).toBe(true)
    expect([hasTextMark(el), currentMessage()]).toEqual([false, '这里还没有字'])
  })

  // 全都看得见的时候没有东西可滚,但这一记必须**吞掉** —— 漏给浏览器的话它在别处还有别的意思。
  // 真的滚起来是什么样,见 text-mark.test.ts。
  it('⌃L 没得滚:光标不动,说一声', () => {
    const el = ta('abc', 1)
    expect(runTextPointCommand('recenter', el)).toBe(true)
    expect(el.selectionStart).toBe(1)
    expect(currentMessage()).not.toBe('')
  })
})

// ── C-x C-x(两端对调)——────────────────────────────────────────────────────
//
// 这一条**两份实现**(只读正文一份、输入框一份),而它的正确性全在一句话上:
// 选中那段一个字都不许变,变的只是"接下来往哪头长"。两边都按一遍,因为走散的表现是
// 「同一记键在输入框里和在对话里选出的不是同一段」—— 那种事翻两个文件是发现不了的。
describe('★ C-x C-x —— 只读正文那一半', () => {
  // ⚠️ 这里刻意只走 forward-paragraph 来挪光标:它直接改地址、不碰 `Selection.modify`
  //    (jsdom 没实现那个,见文件头)。⌃N 那一路的行为归 e2e 探针管。
  //
  // ⚠️ jsdom 的 Range **没有** getBoundingClientRect(它没有布局引擎),而 runPointCommand
  //    收尾一定会调 scrollPointIntoView。这里补一个恒为 0 的桩:那正好落进它
  //    「宽高都是 0 就当量不到、直接返回」那一支 —— 也就是说滚动那半边在这儿**不被测**
  //    (它归 e2e),桩只是让被测的那半边跑得下去,不参与任何断言。
  beforeEach(() => {
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () =>
        ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect
    }
  })

  function log3(): HTMLElement {
    const log = document.createElement('div')
    log.innerHTML = `<div data-row="a">第一格</div><div data-row="b">第二格</div><div data-row="c">第三格</div>`
    document.body.appendChild(log)
    return log
  }

  it('★ 对调之后选中那段一个字不变,光标换到了另一头', () => {
    const log = log3()
    placeAt(log, { row: 'a', offset: 0 })
    runPointCommand('set-mark', log)
    runPointCommand('forward-paragraph', log) // point → b,mark 还在 a
    expect(pointOf(log)).toEqual({ row: 'b', offset: 0 })
    const before = regionBounds(log)

    expect(runPointCommand('exchange-point-and-mark', log)).toBe(true)
    expect(pointOf(log), '光标该换到 mark 那一头').toEqual({ row: 'a', offset: 0 })
    expect(hasMark(log), 'mark 还在(只是换了一头)').toBe(true)
    expect(regionBounds(log), '选中那段不许变').toEqual(before)

    // 连按两次回到原地 —— 所以它不按次数重跑(COUNTS_ITSELF 里登记了),不然 ⌃U 4 按它是空操作。
    runPointCommand('exchange-point-and-mark', log)
    expect(pointOf(log)).toEqual({ row: 'b', offset: 0 })
  })

  // ★ emacs 这时报 "No mark set"。这儿也说一声,而且**返回 true**:返回 false 会让走完
  //   ⌃X 前缀的第二记漏下去落进别处,那比"没反应"坏得多。
  it('★ 没设过 mark:说一声,而且仍然算处理了', () => {
    const log = log3()
    placeAt(log, { row: 'b', offset: 0 })
    expect(runPointCommand('exchange-point-and-mark', log)).toBe(true)
    expect(currentMessage()).not.toBe('')
    expect(pointOf(log)).toEqual({ row: 'b', offset: 0 })
    expect(hasMark(log)).toBe(false)
  })
})

describe('⌃X h / ⌥H —— 对话里的一段就是一个气泡', () => {
  beforeEach(() => {
    Range.prototype.getBoundingClientRect ??= () => ({ top: 0, height: 0, width: 0 }) as DOMRect
  })
  /** 提问的气泡外面挂着时间和按钮,那些不是正文。 */
  function log(): HTMLElement {
    const el = document.createElement('div')
    el.innerHTML = `<div data-row="a"><p>一问</p><span style="user-select: none">09:15</span></div>
      <div data-row="b"><p>一答</p><p>第二段</p></div><div data-row="c">再问</div>`
    document.body.appendChild(el)
    placeAt(el, { row: 'a', offset: 1 })
    return el
  }

  it('⌃X h 选当前这条,不带旁边的时间;光标在开头', () => {
    const el = log()
    expect(runPointCommand('mark-whole-buffer', el)).toBe(true)
    expect([regionText(el), pointOf(el)]).toEqual(['一问', { row: 'a', offset: 0 }])
  })

  it('⌥H 连按:一条一条往下扩,没有下一条了说一声', () => {
    const el = log()
    const ends = (): unknown => regionBounds(el)?.to
    runPointCommand('mark-paragraph', el)
    expect(ends()).toEqual({ row: 'a', offset: 2 })
    runPointCommand('mark-paragraph', el)
    expect(ends()).toEqual({ row: 'b', offset: 5 })
    runPointCommand('mark-paragraph', el)
    expect([ends(), pointOf(el), currentMessage()]).toEqual([{ row: 'c', offset: 2 }, { row: 'a', offset: 0 }, ''])
    runPointCommand('mark-paragraph', el)
    expect([ends(), currentMessage()]).toEqual([{ row: 'c', offset: 2 }, '下面没有别的消息了'])
  })

  it('⌃U 2 ⌥H 一次选两条;已经放着 mark 的,从 mark 那头先补满这一条', () => {
    const el = log()
    runPointCommand('mark-paragraph', el, 2)
    expect(regionBounds(el)?.to).toEqual({ row: 'b', offset: 5 })
    placeAt(el, { row: 'b', offset: 1 })
    runPointCommand('set-mark', el)
    runPointCommand('mark-paragraph', el)
    expect(regionBounds(el)).toEqual({ from: { row: 'b', offset: 1 }, to: { row: 'b', offset: 5 } })
  })

  // 对话太长时只画眼前这一截。没选着时请人画哪格,窗口就挪到哪格、原来那几格卸掉;正选着就整条画出来。
  describe('长对话只画出来一截', () => {
    const at = (row: string, offset = 0): { row: string; offset: number } => ({ row, offset })
    const ids = ['0', '1', '2', '3', '4', '5']
    let el: HTMLElement
    const draw = (rows: string[]): void =>
      void (el.innerHTML = rows.map((r) => `<div data-row="${r}">第${r}条</div>`).join(''))
    const bounds = (): unknown => {
      const b = regionBounds(el)
      return b && [b.from, b.to]
    }
    const press = (n?: number): boolean => runPointCommand('mark-paragraph', el, n ?? null)

    beforeEach(() => {
      el = document.createElement('div')
      document.body.appendChild(el)
      draw(['2', '3'])
      setRowMounter(
        el,
        (scope, row, done) => {
          draw(hasMark(scope) ? ids : [row])
          done()
        },
        { rows: () => ids }
      )
      placeAt(el, at('3', 1))
    })

    it('★ ⌥H 连按:画出来的那一截外头还有,接着往下扩;真到底了才说没有了', () => {
      press()
      press()
      expect([bounds(), currentMessage()]).toEqual([[at('3'), at('4', 3)], ''])
      press()
      expect([regionText(el), currentMessage()]).toEqual(['第3条第4条第5条', ''])
      press()
      expect([bounds(), currentMessage()]).toEqual([[at('3'), at('5', 3)], '下面没有别的消息了'])
    })

    it('★ ⌃U 3 ⌥H、⌃U -4 ⌥H 一次选出去:光标这一条不被卸掉', () => {
      press(3)
      expect([bounds(), regionText(el)]).toEqual([[at('3'), at('5', 3)], '第3条第4条第5条'])
      draw(['2', '3'])
      placeAt(el, at('3', 1))
      press(-4)
      expect([bounds(), pointOf(el)]).toEqual([[at('0'), at('3', 3)], at('3', 3)])
      press(-1)
      expect(currentMessage()).toBe('上面没有别的消息了')
    })

    it('怎么都画不出来:说一声,光标这一条照样选上', () => {
      setRowMounter(el, (_, __, done) => done(), { rows: () => ids })
      expect(press(2)).toBe(true)
      expect([bounds(), currentMessage()]).toEqual([[at('3'), at('3', 3)], '没翻到那一条,再按一次试试'])
    })

    it('标记那一条被收走了(回退、压缩):从光标这一条重新选', () => {
      runPointCommand('set-mark', el)
      runPointCommand('backward-paragraph', el)
      setRowMounter(el, (_, __, done) => done(), { rows: () => ['0', '1', '2'] })
      draw(['0', '1', '2'])
      press()
      expect(bounds()).toEqual([at('2'), at('2', 3)])
    })
  })
})

describe('★ C-x C-x —— 输入框那一半', () => {
  function ta(value: string, at: number): HTMLTextAreaElement {
    const el = document.createElement('textarea')
    el.value = value
    document.body.appendChild(el)
    el.setSelectionRange(at, at)
    return el
  }

  // ★ 输入框里"哪一头是活的"由 selectionDirection 说了算,所以对调必须把方向也翻过来 ——
  //   只换 mark 不换方向的话,接着按 ⌥F 长的仍然是原来那一头,这条命令等于没做。
  it('★ 选中那段不变,方向翻过来,再按 ⌥F 长的是另一头', () => {
    const el = ta('hello world again', 0)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('forward-word', el)
    runTextPointCommand('forward-word', el)
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('hello world')
    expect(el.selectionDirection).toBe('forward')

    runTextPointCommand('exchange-point-and-mark', el)
    expect(el.value.slice(el.selectionStart, el.selectionEnd), '选中那段不许变').toBe('hello world')
    expect(el.selectionDirection).toBe('backward')

    // 活的那头现在是**开头**:往前走一个词,选区从左边缩,右边那个 11 原样不动。
    runTextPointCommand('backward-word', el)
    expect(el.selectionStart).toBe(0)
    expect(el.selectionEnd).toBe(11)
  })

  it('连按两次回到原样', () => {
    const el = ta('hello world', 0)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('forward-word', el)
    runTextPointCommand('exchange-point-and-mark', el)
    runTextPointCommand('exchange-point-and-mark', el)
    expect([el.selectionStart, el.selectionEnd, el.selectionDirection]).toEqual([0, 5, 'forward'])
  })

  // 设了 mark 但一步没走时两头重合,对调是空操作 —— 那是 emacs 的行为,不是要特判的边界。
  it('mark 设了但没动过:空操作,mark 还在', () => {
    const el = ta('abc', 1)
    runTextPointCommand('set-mark', el)
    expect(runTextPointCommand('exchange-point-and-mark', el)).toBe(true)
    expect(hasTextMark(el)).toBe(true)
    expect(el.selectionStart).toBe(1)
    expect(el.selectionEnd).toBe(1)
  })

  it('★ 没设过 mark:光标不动,但仍然算处理了(同只读那半边)', () => {
    const el = ta('abc', 1)
    expect(runTextPointCommand('exchange-point-and-mark', el)).toBe(true)
    expect(hasTextMark(el)).toBe(false)
    expect(el.selectionStart).toBe(1)
  })
})

// ── 对话里的 mark 与它的历史 ────────────────────────────────────────────────
//
// 规则和输入框是同一套(text-mark.test.ts),位置换成「哪一格的第几个字」。
describe('对话里的 mark', () => {
  const BARE: Arg = { n: 4, given: true, bare: true }
  const at = (row: string, offset = 0): { row: string; offset: number } => ({ row, offset })
  let log: HTMLElement

  beforeEach(() => {
    Range.prototype.getBoundingClientRect ??= () => ({ top: 0, bottom: 0, width: 0, height: 0 }) as DOMRect
    log = document.createElement('div')
    log.innerHTML = ['a', 'b', 'c', 'd'].map((r) => `<div data-row="${r}">第${r}格</div>`).join('')
    document.body.appendChild(log)
    placeAt(log, at('a'))
  })

  it('走开过再按 = 在新位置重设;挨着按 = 不选了', () => {
    runPointCommand('set-mark', log)
    runPointCommand('forward-paragraph', log)
    runPointCommand('set-mark', log)
    expect(hasMark(log)).toBe(true)
    runPointCommand('forward-paragraph', log)
    expect(regionBounds(log)).toEqual({ from: at('b'), to: at('c') })
    runPointCommand('set-mark', log)
    runPointCommand('set-mark', log)
    expect(hasMark(log)).toBe(false)
  })

  it.each(['mousedown', 'copy'])('%s 之后失活,接着走不从旧处拉;⌃X ⌃X 又选回来', (type) => {
    runPointCommand('set-mark', log)
    runPointCommand('forward-paragraph', log)
    log.firstElementChild!.dispatchEvent(new Event(type, { bubbles: true }))
    expect(hasMark(log)).toBe(false)
    runPointCommand('forward-paragraph', log)
    expect(regionBounds(log)).toBeNull()
    runPointCommand('exchange-point-and-mark', log)
    expect(regionBounds(log)).toEqual({ from: at('a'), to: at('c') })
  })

  it('⌃G 收起选中,位置还记着', () => {
    runPointCommand('set-mark', log)
    runPointCommand('forward-paragraph', log)
    expect(clearMark(log)).toBe(true)
    expect(clearMark(log), '没有可收的就让给外层').toBe(false)
    runPointCommand('exchange-point-and-mark', log)
    expect(pointOf(log)).toEqual(at('a'))
  })

  it('⌃U ⌃⎵ 依次跳回:设过的、⌥> 之前的、搜索之前的', () => {
    setPoint(log, at('b', 1))
    runPointCommand('end-of-buffer', log) // 记 b
    landPoint(log, at('c'), pointOf(log)) // 搜索落定:记 d 的末尾
    const pops = [1, 2, 3].map(() => {
      runPointCommand('set-mark', log, BARE)
      return pointOf(log)
    })
    expect(pops).toEqual([at('d', 3), at('b', 1), at('d', 3)])
    expect(hasMark(log)).toBe(false)
  })

  it('⌃U ⌃⎵ 跳回去之后马上按 ⌃⎵:在那儿重设,不是把更早的那个标记选上', () => {
    setPoint(log, at('b', 1))
    runPointCommand('end-of-buffer', log)
    landPoint(log, at('c'), pointOf(log))
    runPointCommand('set-mark', log, BARE)
    runPointCommand('set-mark', log)
    expect([hasMark(log), regionBounds(log)]).toEqual([true, { from: at('d', 3), to: at('d', 3) }])
  })

  it('搜索落定:没挪就不记;出发时正选着就接着选到那儿', () => {
    landPoint(log, at('a'), at('a'))
    runPointCommand('set-mark', log, BARE)
    expect(currentMessage()).not.toBe('')
    runPointCommand('set-mark', log)
    landPoint(log, at('c'), at('a'), true)
    expect(regionBounds(log)).toEqual({ from: at('a'), to: at('c') })
  })

  it('⌃U 5 ⌥>:离末尾一半的那一格', () => {
    runPointCommand('end-of-buffer', log, { n: 5, given: true, bare: false })
    expect(pointOf(log)).toEqual(at('c'))
  })

  // 对话太长时只画眼前这一截:标记那一格可能还没画出来。
  it('标记那一格没画出来:先请人把它画出来,再跳过去', () => {
    setPoint(log, at('d', 1))
    runPointCommand('beginning-of-buffer', log)
    const d = log.lastElementChild!
    d.remove()
    setRowMounter(log, (_, row, done) => {
      expect(row).toBe('d')
      log.append(d)
      done()
    })
    runPointCommand('set-mark', log, BARE)
    expect(pointOf(log)).toEqual(at('d', 1))
  })

  // 画不出来就停在原处说一声:光标跟过去的话,之后每一条命令都摆不回选区。
  it.each([
    ['end-of-buffer', '没翻到末尾,再按一次试试'],
    ['beginning-of-buffer', '没翻到开头,再按一次试试']
  ] as const)('%s 要去的那一格怎么都画不出来:留在原处,说一声,历史也不记', (cmd, say) => {
    setPoint(log, at('b', 1))
    setRowMounter(log, (_, __, done) => done(), { rows: () => ['0', 'a', 'b', 'c', 'd', 'e'] })
    expect(runPointCommand(cmd, log)).toBe(true)
    expect([pointOf(log), currentMessage()]).toEqual([at('b', 1), say])
    runPointCommand('set-mark', log, BARE)
    expect(pointOf(log)).toEqual(at('b', 1))
  })

  it('等着画的那会儿光标又被挪过:那一趟作废,不把人拽走', () => {
    let done = (): void => {}
    setRowMounter(log, (_, __, d) => void (done = d), { rows: () => ['a', 'b', 'c', 'd', 'e'] })
    runPointCommand('end-of-buffer', log)
    runPointCommand('forward-paragraph', log)
    log.insertAdjacentHTML('beforeend', '<div data-row="e">第e格</div>')
    done()
    expect(pointOf(log)).toEqual(at('b'))
  })

  it('光标那一条被收走了(回退、压缩):从最后一条重新起,键盘不死', () => {
    setPoint(log, at('d', 1))
    log.lastElementChild!.remove()
    expect(runPointCommand('backward-paragraph', log)).toBe(true)
    expect(pointOf(log)).toEqual(at('b'))
  })

  it('⌥> 停在正文末尾,不停进后面那截选不中的时间里', () => {
    log.lastElementChild!.insertAdjacentHTML('beforeend', '<span style="user-select: none">09:18 用时 3 分钟</span>')
    runPointCommand('end-of-buffer', log)
    expect(pointOf(log)).toEqual(at('d', 3))
  })

  it('⌃L 连按:居中 → 顶 → 底 → 居中;最上面被横条盖着的那一截让开', () => {
    // jsdom 不排版:视口 100 高,光标那一行在内容的 400 处、20 高。
    log.innerHTML = `<div class="chat__section"><div data-row="a">第a格</div></div>`
    placeAt(log, at('a'))
    log.style.overflowY = 'auto'
    Object.defineProperty(log, 'clientHeight', { value: 100 })
    Object.defineProperty(log, 'scrollHeight', { value: 1000 })
    log.getBoundingClientRect = () => ({ top: 0, bottom: 100, height: 100, width: 1 }) as DOMRect
    const real = Range.prototype.getBoundingClientRect
    Range.prototype.getBoundingClientRect = () => ({ top: 400 - log.scrollTop, height: 20, width: 1 }) as DOMRect
    const style = window.getComputedStyle
    window.getComputedStyle = ((el: Element) =>
      el.className === 'chat__section' ? { scrollMarginTop: '20px' } : style(el)) as typeof style
    try {
      const tops = [1, 2, 3, 4].map(() => {
        runPointCommand('recenter', log)
        return log.scrollTop
      })
      expect(tops).toEqual([350, 380, 320, 350])
    } finally {
      Range.prototype.getBoundingClientRect = real
      window.getComputedStyle = style
    }
  })

  it('标记那一格已经不在了:光标留在原处,说一声,键盘不死', () => {
    setPoint(log, at('d', 1))
    runPointCommand('beginning-of-buffer', log)
    log.lastElementChild!.remove()
    setRowMounter(log, (_, __, done) => done())
    runPointCommand('set-mark', log, BARE)
    expect(pointOf(log)).toEqual(at('a'))
    expect(currentMessage()).not.toBe('')
    expect(runPointCommand('forward-paragraph', log)).toBe(true)
    expect(pointOf(log)).toEqual(at('b'))
  })
})

// ── ⌃N / ⌃P 记着的列 ────────────────────────────────────────────────────────
//
// 列由浏览器自己记(换行、字宽只有它知道),我们要做的是**别去碰它**。桩照真 Chromium 的样子忘:
// 选区一重摆就忘,上下以外的移动也忘 —— 量过,在 e2e/point-probe.mjs 的 ⑪ ⑫。
describe('⌃N ⌃P 记着列', () => {
  const real = Object.getOwnPropertyDescriptors(Selection.prototype)
  let log: HTMLElement
  let goal: number | null

  beforeEach(() => {
    Range.prototype.getBoundingClientRect ??= () => ({ top: 0, bottom: 0, width: 0, height: 0 }) as DOMRect
    Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList
    goal = null
    const proto = Selection.prototype as Selection
    const place = (sel: Selection, extend: boolean, node: Node, at: number): void => {
      if (extend) real.setBaseAndExtent.value!.call(sel, sel.anchorNode!, sel.anchorOffset, node, at)
      else real.collapse.value!.call(sel, node, at)
    }
    proto.removeAllRanges = function (this: Selection) {
      goal = null
      real.removeAllRanges.value!.call(this)
    }
    // 一格一行,没有软换行。空元素(时间线那颗圆点)浏览器也当一站停。
    proto.modify = function (this: Selection, alter?: string, dir?: string, gran?: string) {
      const stops = [...log.children].flatMap((r) => [...r.childNodes])
      const row = [...log.children].indexOf(this.focusNode as Element)
      const here = row < 0 ? stops.indexOf(this.focusNode as ChildNode) : stops.indexOf(log.children[row].firstChild!) - (dir === 'forward' ? 1 : 0)
      const step = dir === 'forward' ? 1 : -1
      const len = this.focusNode!.textContent!.length
      const next = stops[here + step]
      // 正选着时它永远迈不过一张图(真 Chromium 就是这样)。
      if (alter === 'extend' && (this.focusNode as Element).querySelector?.('img')) return
      const go = (node: Node, at: number): void => place(this, alter === 'extend', node, at)
      if (gran !== 'line') {
        goal = null
        const at = gran === 'character' ? this.focusOffset + step : step > 0 ? len : 0
        if (at >= 0 && at <= len) go(this.focusNode!, at)
        else if (next) go(next, step > 0 ? 0 : next.textContent!.length)
        return
      }
      goal ??= this.focusOffset
      if (next) go(next, Math.min(goal, next.textContent!.length))
    }
    log = document.createElement('div')
    log.innerHTML = ['0123456789', 'ab', '0123456789', '0123456789abcdef']
      .map((t, i) => `<div data-row="${i}">${t}</div>`)
      .join('')
    document.body.appendChild(log)
    placeAt(log, { row: '0', offset: 5 })
  })
  afterEach(() => {
    Object.defineProperties(Selection.prototype, real)
    delete (Selection.prototype as { modify?: unknown }).modify
  })

  const run = (...cmds: Parameters<typeof runPointCommand>[0][]): string => {
    for (const c of cmds) runPointCommand(c, log)
    const p = pointOf(log)!
    return `${p.row}:${p.offset}`
  }

  it('过一行短的,回到长行列还在;往回走也是', () => {
    expect(run('next-line')).toBe('1:2')
    expect(run('next-line')).toBe('2:5')
    expect(run('previous-line', 'previous-line')).toBe('0:5')
  })

  it('正选着也一样,而且一路选过去', () => {
    run('set-mark', 'next-line', 'next-line')
    expect(regionBounds(log)).toEqual({ from: { row: '0', offset: 5 }, to: { row: '2', offset: 5 } })
  })

  it.each([
    ['左右挪了一格', ['next-line', 'backward-char', 'next-line'], '2:1'],
    ['⌃⎵,没挪地方也算', ['next-line', 'set-mark', 'next-line'], '2:2'],
    ['正选着时原地居中', ['set-mark', 'next-line', 'recenter', 'next-line'], '2:2']
  ] as const)('别的命令一来就忘:%s', (_, cmds, want) => {
    expect(run(...cmds)).toBe(want)
  })

  it('主进程接走的命令(⌘S)也算别的命令', () => {
    run('next-line')
    breakStreak()
    expect(run('next-line')).toBe('2:2')
  })

  it('⌃E 之后记的是那一列,不是「一直在行尾」(emacs 的 track-eol 默认关着)', () => {
    expect(run('end-of-line', 'next-line', 'next-line', 'next-line')).toBe('3:10')
  })

  it('⌃E 之后紧接着走,选区不重摆:软换行处重摆一次就从这一行末尾变成下一行开头', () => {
    const forget = vi.spyOn(Selection.prototype, 'removeAllRanges')
    run('end-of-line')
    forget.mockClear()
    run('end-of-line', 'beginning-of-line')
    expect(forget).not.toHaveBeenCalled()
  })

  // 她的每个气泡前面都有一颗圆点。停在它上面的话,那一记看着就是「列丢了」,还得多按一下。
  it('★ 气泡前面那颗圆点不算一站:上下走、左右走都一步跨过去,列还在', () => {
    for (const i of [0, 2]) log.children[i].prepend(document.createElement('i'))
    expect(run('next-line', 'next-line')).toBe('2:5')
    expect(run('previous-line')).toBe('1:2')
    setPoint(log, { row: '2', offset: 0 })
    expect([run('backward-char'), run('forward-char')]).toEqual(['1:2', '2:0'])
    setPoint(log, { row: '0', offset: 3 })
    expect(run('previous-line'), '前面只剩圆点了:原地不动').toBe('0:3')
    expect(run('next-line')).toBe('1:2')
  })

  it('★ 中间隔着只有一张图的气泡:走得过去,正选着也走得过去;跳到图那一格上再走也不卡死', () => {
    log.children[1].innerHTML = '<i></i><p><img></p>'
    expect(run('next-line')).toBe('2:5')
    expect(run('previous-line')).toBe('0:5')
    run('set-mark', 'next-line', 'next-line')
    expect(regionBounds(log)?.to.row).toBe('3')
    clearMark(log)
    placeAt(log, { row: '1', offset: 0 })
    expect(run('next-line')).toBe('2:0')
    placeAt(log, { row: '1', offset: 0 })
    expect(run('previous-line')).toBe('0:0')
  })

  it('★ 长对话只画眼前这一截:走到画出来的最后一行,接着把后面的画出来再走,不停在半路;列还在', () => {
    const rest = [log.children[2], log.children[3]]
    rest.forEach((r) => r.remove())
    const more = vi.fn(() => void (rest.length && log.append(rest.shift()!)))
    setRowMounter(log, () => {}, { more, rows: () => ['0', '1', '2', '3'] })
    expect(run('next-line', 'next-line', 'next-line')).toBe('3:5')
    expect([run('next-line'), more.mock.calls.length], '真到底了就不画了').toEqual(['3:5', 2])
  })

  it('她还在说、那段字被换掉了:摆回地址再走', () => {
    run('next-line')
    log.children[1].textContent = 'ab'
    expect(run('next-line')).toBe('2:2')
  })
})

// ── 软换行处:一个地址,屏幕上两处 ──────────────────────────────────────────────
//
// 桩照真 Chromium 量出来的样子(e2e/point-probe.mjs 的 ⑬):十个字一行;折在一个字当中给两个框,折在
// 行内代码边上只给前面那个;没选着时它记着算哪一行、一重摆就算下一行开头;正选着时它不记,只看光标
// 在选区的哪一头。
describe('软换行处的光标', () => {
  const W = 10
  const H = 20
  const real = Object.getOwnPropertyDescriptors(Selection.prototype)
  const rects = Range.prototype.getClientRects
  let log: HTMLElement
  let up: boolean // 算在上一行末尾
  let goal: number | null // 上下走记着的那一列;从外头摆一次选区就忘

  /** 光标在锚点前头吗。 */
  const ahead = (s: Selection): boolean =>
    !!(s.anchorNode!.compareDocumentPosition(s.focusNode!) & 2) || (s.anchorNode === s.focusNode && s.anchorOffset > s.focusOffset)
  /** 这个落点之前一共多少个字。格子各占一行。 */
  const flat = (node: Node, at: number): number => {
    if (node.nodeType !== 3) return 0
    let n = at
    const w = document.createTreeWalker(node.parentElement!.closest('p, td')!, NodeFilter.SHOW_TEXT)
    for (let t = w.nextNode() as Text; t !== node; t = w.nextNode() as Text) n += t.data.length
    return n
  }
  const blocks = (): Element[] => [...log.querySelectorAll('p, td')]
  const topOf = (block: Element): number =>
    blocks().slice(0, blocks().indexOf(block)).reduce((y, b) => y + Math.max(1, Math.ceil(b.textContent!.length / W)) * H, 0)
  const rect = (block: Element, line: number, col: number): DOMRect =>
    ({ left: col, top: topOf(block) + line * H, bottom: topOf(block) + line * H + H, width: 0, height: H }) as DOMRect

  beforeEach(() => {
    up = false
    goal = null
    Range.prototype.getClientRects = function (this: Range) {
      const node = this.startContainer as Text
      const block = node.parentElement!.closest('p, td')!
      const n = flat(node, this.startOffset)
      const fold = n > 0 && n % W === 0
      const out = [rect(block, Math.floor(n / W), n % W)]
      if (fold && this.startOffset > 0) out.unshift(rect(block, n / W - 1, W))
      if (fold && this.startOffset === node.data.length) out.pop()
      return out as unknown as DOMRectList
    }
    for (const k of ['addRange', 'setBaseAndExtent', 'collapse', 'extend'] as const)
      (Selection.prototype as unknown as Record<string, unknown>)[k] = function (this: Selection, ...a: unknown[]) {
        up = false
        goal = null
        ;(real[k].value as (...a: unknown[]) => void).apply(this, a)
      }
    ;(Selection.prototype as unknown as { modify: unknown }).modify = function (this: Selection, alter: string, dir: string, gran: string) {
      const col = gran === 'line' ? goal : null
      const mark = alter === 'extend' && gran === 'line' && !this.isCollapsed ? { node: this.anchorNode, at: this.anchorOffset, ahead: ahead(this) } : null
      // Mac:选着一段再走到边界,只肯把那段往外撑,撑哪头看方向。
      const grow = alter === 'extend' && gran.endsWith('boundary') && !this.isCollapsed ? this.getRangeAt(0).cloneRange() : null
      if (grow) (real.collapse.value as Selection['collapse']).call(this, dir === 'forward' ? grow.endContainer : grow.startContainer, dir === 'forward' ? grow.endOffset : grow.startOffset)
      const [node, at] = [this.focusNode!, this.focusOffset]
      const block = node.parentElement!.closest('p, td')!
      const len = block.textContent!.length
      const n = flat(node, at)
      const fwd = dir === 'forward'
      const fold = n > 0 && n % W === 0
      const back = !this.isCollapsed && ahead(this)
      const above = fold && (n === len || (this.isCollapsed ? up : !back))
      const line = Math.floor(n / W) - (above ? 1 : 0)
      let to: number
      let tail = false
      let keep: number | null = null
      if (gran === 'character') to = n + (fwd ? 1 : -1)
      else if (gran === 'lineboundary') [to, tail] = fwd ? [Math.min(len, (line + 1) * W), true] : [line * W, false]
      else {
        // 往回选着的时候,上下走按「上一行的高度、这一行开头的横坐标」算。
        const from = back && fold ? line - 1 : line
        keep = col ?? (above && !(back && fold) ? W : n % W)
        const next = from + (fwd ? 1 : -1)
        if (next < 0 || next * W >= len) return
        ;[to, tail] = [Math.min(len, next * W + keep), keep === W]
      }
      if (to < 0 || to > len) {
        // 出了这一格就去下一格。
        const other = blocks()[blocks().indexOf(block) + (fwd ? 1 : -1)]?.firstChild as Text | undefined
        if (other) this.collapse(other, fwd ? 0 : other.data.length)
        return
      }
      const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
      let t = w.nextNode() as Text
      for (let left = to; ; left -= t.data.length, t = w.nextNode() as Text)
        if (left <= t.data.length) {
          if (grow && fwd) this.setBaseAndExtent(grow.startContainer, grow.startOffset, t, left)
          else if (grow) this.setBaseAndExtent(t, left, grow.endContainer, grow.endOffset)
          else if (alter === 'extend') this.extend(t, left)
          else this.collapse(t, left)
          break
        }
      // Mac:选着上下走,不肯越过锚点。
      if (mark && ahead(this) !== mark.ahead) this.collapse(mark.node, mark.at)
      up = tail
      goal = keep
    }
    log = document.createElement('div')
    document.body.appendChild(log)
    show('<p>0123456789abcdefghijABCDEFGHIJxyz</p>')
  })
  afterEach(() => {
    Object.defineProperties(Selection.prototype, real)
    delete (Selection.prototype as { modify?: unknown }).modify
    Range.prototype.getClientRects = rects
    log.remove()
  })

  const show = (html: string): void => void (log.innerHTML = `<div data-row="a">${html}</div>`)
  /** 从第 `from` 个字起按这几条,报「第几个字 @ 画在第几行第几列」。 */
  const run = (from: number | null, ...cmds: Parameters<typeof runPointCommand>[0][]): string => {
    if (from !== null) placeAt(log, { row: 'a', offset: from })
    for (const c of cmds) runPointCommand(c, log)
    const box = caretBox(log)!
    return `${pointOf(log)!.offset} @ ${box.y / H}:${box.x}`
  }

  // 视口 `view` 高,滚过去了 `scrolled`;一行 20 高,这一格一共四行。
  const inView = (view: number, scrolled = 0): void => {
    log.style.overflowY = 'auto'
    Object.defineProperty(log, 'clientHeight', { value: view })
    Object.defineProperty(log, 'scrollHeight', { value: 1000 })
    log.getBoundingClientRect = () => ({ top: scrolled, bottom: scrolled + view, height: view, width: 1 }) as DOMRect
  }

  it('★ ⌥R:眼前正中 → 最上 → 最下,停在那一行的行首;⌃U n 是第 n 行', () => {
    inView(60)
    const press = (...keys: (number | null)[]): string => {
      placeAt(log, { row: 'a', offset: 3 })
      runPointCommand('set-mark', log) // 隔开上一轮
      for (const n of keys) runPointCommand('move-to-window-line-top-bottom', log, n)
      const box = caretBox(log)!
      return `${pointOf(log)!.offset} @ ${box.y / H}:${box.x}`
    }
    expect([press(null), press(null, null), press(null, null, null), press(null, null, null, null)]).toEqual([
      '10 @ 1:0',
      '0 @ 0:0',
      '20 @ 2:0',
      '10 @ 1:0'
    ])
    expect([press(0), press(2), press(-1), press(-3), press(99)]).toEqual(['0 @ 0:0', '20 @ 2:0', '20 @ 2:0', '0 @ 0:0', '20 @ 2:0'])
  })

  it('⌥R 不挪画面;只露半截的行不算;正选着就接着选', () => {
    inView(50, 10) // 头一行露下半截,第二、三行整行露着
    const before = log.scrollTop
    placeAt(log, { row: 'a', offset: 23 })
    runPointCommand('set-mark', log)
    runPointCommand('move-to-window-line-top-bottom', log, 0)
    expect([pointOf(log)!.offset, log.scrollTop, hasMark(log)]).toEqual([10, before, true])
    expect(window.getSelection()!.toString()).toBe('abcdefghijABC')
  })

  it('★ 行首画在下一行开头:⌃A、⌃N、⌃F、放上去都是', () => {
    expect(run(14, 'beginning-of-line')).toBe('10 @ 1:0')
    expect(run(0, 'next-line')).toBe('10 @ 1:0')
    expect(run(9, 'forward-char')).toBe('10 @ 1:0')
    expect(run(20)).toBe('20 @ 2:0')
  })

  it('★ ⌃E 画在这一行末尾,和下一行开头是同一个地址', () => {
    expect(run(4, 'end-of-line')).toBe('10 @ 0:10')
    expect(run(null, 'end-of-line'), '再按不往下掉').toBe('10 @ 0:10')
    expect(run(null, 'next-line'), '往下还是行尾').toBe('20 @ 1:10')
    expect(run(null, 'previous-line')).toBe('10 @ 0:10')
    expect(run(null, 'beginning-of-line')).toBe('0 @ 0:0')
  })

  it('★ ⌃E 之后来了别的命令、她又说了一句:还在这一行末尾,接着走也从这一行起步', () => {
    run(4, 'end-of-line')
    expect(run(null, 'recenter')).toBe('10 @ 0:10')
    expect(run(null, 'end-of-line')).toBe('10 @ 0:10')
    breakStreak()
    log.querySelector('p')!.firstChild!.replaceWith('0123456789abcdefghijABCDEFGHIJxyz。')
    expect(run(null, 'next-line')).toBe('20 @ 1:10')
  })

  it('光标挪开过就不算行尾了', () => {
    run(4, 'end-of-line', 'forward-char')
    expect(run(null, 'backward-char')).toBe('10 @ 1:0')
  })

  it('★ 往下选着:行首接 ⌃E 到这一行末尾,⌃A 不掉到上一行', () => {
    expect(run(3, 'beginning-of-line', 'set-mark', 'next-line')).toBe('10 @ 1:0')
    expect(run(null, 'beginning-of-line')).toBe('10 @ 1:0')
    expect(run(null, 'end-of-line')).toBe('20 @ 1:10')
    expect(run(null, 'end-of-line')).toBe('20 @ 1:10')
    expect(regionText(log)).toBe('0123456789abcdefghij')
  })

  it('★ mark 在行中间:⌃E 之后 ⌃A 选到行首那边,不是把整行都选上', () => {
    // 挑最后一行:它的行尾不是软换行,走不到上面那条「归属」的路。
    expect(run(31, 'set-mark', 'end-of-line')).toBe('33 @ 3:3')
    expect(regionText(log)).toBe('yz')
    expect(run(null, 'beginning-of-line')).toBe('30 @ 3:0')
    expect(regionText(log)).toBe('x')
    expect(run(null, 'end-of-line')).toBe('33 @ 3:3')
    expect(regionText(log)).toBe('yz')
  })

  it('★ ⌃N / ⌃P 一步跨过 mark,不在 mark 上停一下', () => {
    expect(run(24, 'set-mark', 'forward-char', 'forward-char', 'previous-line'), 'mark 和出发的地方同一行').toBe('16 @ 1:6')
    expect(regionText(log)).toBe('ghijABCD')
    expect(run(null, 'next-line')).toBe('26 @ 2:6')
    expect(regionText(log)).toBe('EF')
    expect(run(14, 'set-mark', 'next-line', 'backward-char', 'backward-char', 'previous-line'), 'mark 在要去的那一行').toBe('12 @ 1:2')
    expect(regionText(log)).toBe('cd')
  })

  it('★ 往上选着:⌃P 一行一行走,不漏;⌃N 走得回来', () => {
    expect(run(30, 'set-mark', 'previous-line')).toBe('20 @ 2:0')
    expect(run(null, 'previous-line')).toBe('10 @ 1:0')
    expect(regionText(log)).toBe('abcdefghijABCDEFGHIJ')
    expect(run(null, 'next-line')).toBe('20 @ 2:0')
  })

  it('★ 正好折在行内代码的边上:行首画在代码那一头', () => {
    show('<p>0123456789<code>abcdef</code>ghij</p>')
    expect(run(14, 'beginning-of-line')).toBe('10 @ 1:0')
    expect(run(null, 'previous-line', 'end-of-line')).toBe('10 @ 0:10')
  })

  it('★ 表格里这一格的末尾和下一格的开头:走到哪格就画在哪格', () => {
    show('<table><tr><td>abc</td><td>def</td></tr></table>')
    expect(run(2, 'forward-char')).toBe('3 @ 0:3')
    expect(run(null, 'forward-char')).toBe('3 @ 1:0')
    expect(run(null, 'backward-char')).toBe('3 @ 0:3')
    expect(run(0, 'forward-word'), '⌥F 停在这个词后头,不是下一格').toBe('3 @ 0:3')
    expect(run(6, 'backward-word')).toBe('3 @ 1:0')
  })

  it('代码块里的空行量不出光标的框:借旁边那个换行的', () => {
    const measure = Range.prototype.getClientRects
    Range.prototype.getClientRects = function (this: Range) {
      return this.collapsed ? ([] as unknown as DOMRectList) : measure.call(this)
    }
    expect(run(3)).toBe('3 @ 0:3')
  })
})

/**
 * 格子并排着,照 Mac 的 Chromium 走:上下走记着横坐标,落进横着够得到的头一格(挨着的两格,边上算前一格的
 * 末尾);选着时不肯越过锚点;再没有行就走到区域外头去。
 */
describe('Mac 上选着上下走,旁边是并排的格子', () => {
  let log: HTMLElement
  let goal: number | null
  const collapse = Selection.prototype.collapse
  const texts = (): Text[] => [...log.querySelectorAll('td')].map((td) => td.firstChild as Text)

  /** `gap` = 两格之间隔多宽。 */
  const table = (gap: number): void => {
    document.body.innerHTML = `<p>外头</p><div><div data-row="a"><table>${['abcd|efgh', 'ijkl|mnop', 'qrst|uvwx']
      .map((r) => `<tr>${r.split('|').map((c) => `<td>${c}</td>`).join('')}</tr>`)
      .join('')}</table></div></div>`
    log = document.body.lastElementChild as HTMLElement
    goal = null
    Selection.prototype.collapse = function (...a) {
      goal = null
      collapse.apply(this, a)
    }
    const left = (i: number): number => (i % 2) * (4 + gap)
    ;(Selection.prototype as unknown as { modify: unknown }).modify = function (this: Selection, alter: string, dir: string, unit: string) {
      const all = texts()
      const cell = all.indexOf(this.focusNode as Text)
      const by = dir === 'forward' ? 1 : -1
      let [t, off] = [all[cell], this.focusOffset + by]
      if (unit === 'lineboundary') off = by > 0 ? 4 : 0
      const x = goal ?? left(cell) + this.focusOffset
      if (unit === 'line') {
        const row = Math.floor(cell / 2) + by
        if (row < 0 || row > 2) return this.collapse(document.body.firstChild!.firstChild, 0)
        const i = row * 2 + (x <= 4 ? 0 : 1)
        ;[t, off] = [all[i], Math.min(4, Math.max(0, x - left(i)))]
      }
      const [mark, at, lit] = [this.anchorNode as Text, this.anchorOffset, alter === 'extend' && !this.isCollapsed]
      const side = (n: Text, o: number): number => Math.sign(all.indexOf(n) - all.indexOf(mark) || o - at)
      if (lit && unit === 'line' && side(t, off) === -side(this.focusNode as Text, this.focusOffset)) [t, off] = [mark, at]
      if (alter === 'extend') this.extend(t, off)
      else collapse.call(this, t, off)
      goal = unit === 'line' ? x : null
    }
  }
  afterEach(() => {
    Selection.prototype.collapse = collapse
    delete (Selection.prototype as { modify?: unknown }).modify
  })

  /** 光标在哪一格的第几个字,选着的是哪些字。 */
  const run = (...cmds: Parameters<typeof runPointCommand>[0][]): string => {
    for (const c of cmds) runPointCommand(c, log)
    const s = window.getSelection()!
    return `${(s.focusNode as Text).data}:${s.focusOffset} ${regionText(log)}`
  }
  const put = (offset: number): void => void placeAt(log, { row: 'a', offset })

  it('★ 一步跨过 mark,还在自己那一列', () => {
    table(1)
    put(14)
    expect(run('set-mark', 'beginning-of-line', 'next-line')).toBe('uvwx:0 opqrst')
    put(14)
    expect(run('set-mark', 'forward-char', 'previous-line')).toBe('efgh:3 hijklmn')
  })

  it('★ 走回来落在隔壁那格的末尾,不算回到出发的地方:停在 mark 上,再按一下过去', () => {
    table(0)
    put(14)
    expect(run('set-mark', 'beginning-of-line', 'next-line')).toBe('mnop:2 ')
    expect(run('next-line')).toBe('uvwx:2 opqrstuv')
  })

  it('★ 头一行往下、末一行往上也跨得过去', () => {
    table(1)
    put(6)
    expect(run('set-mark', 'beginning-of-line', 'next-line')).toBe('mnop:0 ghijkl')
    put(22)
    expect(run('set-mark', 'forward-char', 'previous-line')).toBe('mnop:3 pqrstuv')
  })
})

/** 每一行各在哪儿自己定:行距、卡片、图片都算在行与行之间的空当里,翻屏翻过头就藏在这些空当里。 */
describe('翻一屏', () => {
  const VIEW = 500
  const SPAN = 450
  let log: HTMLElement
  let tops: number[]
  const lay = (at: number[], height = at[at.length - 1] + 20): void => {
    tops = at
    document.body.innerHTML = `<div style="overflow-y: auto">${at.map((_, i) => `<p data-row="${i}">第 ${i} 行</p>`).join('')}</div>`
    log = document.body.firstElementChild as HTMLElement
    let top = 0
    Object.defineProperties(log, {
      clientHeight: { value: VIEW },
      scrollHeight: { value: height },
      scrollTop: { get: () => top, set: (v: number) => void (top = Math.min(height - VIEW, Math.max(0, v))) }
    })
    log.getBoundingClientRect = () => new DOMRect(0, 0, 300, VIEW)
  }
  const at = (n: Node | null): number => Number(n?.parentElement?.closest('[data-row]')?.getAttribute('data-row'))
  const row = (): number => Number(pointOf(log)?.row)
  /** 光标那一行离屏幕顶多远。 */
  const y = (): number => tops[row()] - log.scrollTop
  const put = (i: number): void => placeAt(log, { row: String(i), offset: 0 })
  const proto = Range.prototype as unknown as Record<string, unknown>
  const was = [proto.getBoundingClientRect, proto.getClientRects]
  beforeEach(() => {
    const rect = (r: Range): DOMRect => new DOMRect(0, tops[at(r.startContainer)] - log.scrollTop, 1, 20)
    proto.getBoundingClientRect = function (this: Range) {
      return rect(this)
    }
    proto.getClientRects = function (this: Range) {
      return [rect(this)]
    }
    ;(Selection.prototype as unknown as { modify: unknown }).modify = function (this: Selection, how: string, dir: string) {
      const cell = dir === 'forward' ? this.focusNode?.nextSibling?.firstChild : null
      const to = cell ?? log.children[at(this.focusNode) + (dir === 'forward' ? 1 : -1)]?.firstChild
      if (!to) return
      const off = cell ? 0 : to.textContent!.length
      if (how === 'extend') this.extend(to, off)
      else this.collapse(to, off)
    }
  })
  afterEach(() => {
    ;[proto.getBoundingClientRect, proto.getClientRects] = was
    delete (Selection.prototype as unknown as { modify?: unknown }).modify
  })
  const even = (n: number, step: number): number[] => Array.from({ length: n }, (_, i) => i * step)

  it('★ 行与行之间空得再多,也正好滚一屏,光标停在屏上原来那个高度', () => {
    lay(even(100, 50))
    put(2)
    for (const top of [450, 900, 1350]) {
      expect(pagePoint(log, 1, SPAN)).toBe(true)
      expect([log.scrollTop, y()]).toEqual([top, 100])
    }
    pagePoint(log, -1, SPAN)
    expect([log.scrollTop, y()]).toEqual([900, 100])
  })

  it('正选着就是多选一屏;⌃U 3 只滚三行', () => {
    lay(even(100, 20))
    put(2)
    pagePoint(log, 1, SPAN, 3)
    expect([log.scrollTop, row()]).toEqual([60, 5])
    runPointCommand('set-mark', log)
    pagePoint(log, 1, SPAN)
    expect(log.scrollTop).toBe(510)
    expect(regionBounds(log)?.from.row).toBe('5')
    expect(y()).toBe(50)
  })

  it('滚到底了还差一截:光标自己走到末尾', () => {
    lay(even(20, 50))
    put(4)
    pagePoint(log, 1, SPAN)
    expect([log.scrollTop, row()]).toEqual([450, 13])
    pagePoint(log, 1, SPAN)
    expect([log.scrollTop, row()]).toEqual([470, 19])
  })

  it('★ 光标已经在最后一行、下面还有一张高高的卡:照样往下滚,不被拉回来', () => {
    lay(even(20, 50), 3000)
    put(19)
    log.scrollTop = 700
    pagePoint(log, 1, SPAN)
    expect([log.scrollTop, row()]).toEqual([1150, 19])
    expect(pagePoint(log, 1, SPAN), '光标已经滚出去了:调用方自己接着滚').toBe(false)
  })

  it('★ 中间隔着一张比屏幕还高的图:一屏一屏滚过去,不一步跳到图后面', () => {
    lay([0, 50, 100, 1600, 1650, 1700, 3000])
    put(2)
    pagePoint(log, 1, SPAN)
    expect([log.scrollTop, row()]).toEqual([450, 3])
  })

  it('★ 路上有表格:这一格的末尾和下一格的开头是同一个地址,不当成走不动了', () => {
    lay(even(100, 50))
    log.children[4].append(document.createElement('td'))
    log.children[4].lastElementChild!.textContent = '乙'
    put(2)
    pagePoint(log, 1, SPAN)
    expect([log.scrollTop, y()]).toEqual([450, 100])
  })

  it('★ 翻完当场把新的这一屏画出来:一直按着空格时等不到下一帧,光标会被落在后面', () => {
    lay(even(100, 50))
    put(2)
    const drawn = vi.fn(() => expect(row()).toBe(11))
    setRowMounter(log, () => {}, { more: drawn })
    pagePoint(log, 1, SPAN)
    expect(drawn).toHaveBeenCalledTimes(1)
  })

  it('★ 画的时候上头的高度变了(没量过的格子是估的):光标在屏上不挪地方', () => {
    lay(even(100, 50))
    put(2)
    setRowMounter(log, () => {}, { more: () => void (tops = tops.map((t) => t - 130)) })
    pagePoint(log, 1, SPAN)
    expect([row(), y()]).toEqual([11, 100])
  })

  it('★ 滚轮停在半行上、光标那行被屏幕边切掉一半:照样按行数滚,画面不为了露全它往回拉', () => {
    lay(even(100, 20))
    log.scrollTop = 510
    put(50) // 下沿切掉一半
    pagePoint(log, -1, SPAN, 2)
    expect([log.scrollTop, y()]).toEqual([470, 470])
    log.scrollTop = 510
    put(25) // 上沿切掉一半
    pagePoint(log, 1, SPAN, 2)
    expect([log.scrollTop, y()]).toEqual([550, 10])
    log.scrollTop = 510
    put(50)
    pagePoint(log, -1, SPAN)
    expect(log.scrollTop).toBe(60)
  })

  it('光标早被滚轮翻出去了、鼠标正拖选着一段:不归它管,画面和那段都不动', () => {
    lay(even(100, 50))
    put(2)
    log.scrollTop = 2000
    expect(pagePoint(log, 1, SPAN)).toBe(false)
    expect(log.scrollTop).toBe(2000)
    put(41)
    getSelection()!.selectAllChildren(log.children[42])
    expect(pagePoint(log, 1, SPAN)).toBe(false)
    expect([log.scrollTop, getSelection()!.toString()]).toEqual([2000, '第 42 行'])
  })
})

describe('isPointCommand', () => {
  it('认得这一族,别的一律不认', () => {
    expect(isPointCommand('forward-char')).toBe(true)
    expect(isPointCommand('set-mark')).toBe(true)
    expect(isPointCommand('save-file')).toBe(false)
    expect(isPointCommand('')).toBe(false)
    // 原型链上的东西不许放行(同 shared/commands.ts 的 isCommandId 栽过的坑)。
    expect(isPointCommand('constructor')).toBe(false)
  })
})
