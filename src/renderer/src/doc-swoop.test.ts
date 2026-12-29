// @vitest-environment jsdom
//
// 文档预览的 ⌃S:正文怎么切成行,选中的那一行落到哪儿。面板那一半归 text-swoop.test.ts;
// 真的滚动和让位只有真浏览器量得到。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TextSurface } from './text-swoop'

const runCommand = vi.fn()
;(window as unknown as { api: unknown }).api = { platform: 'darwin', shortcuts: { runCommand } }

const openTextSwoop = vi.hoisted(() => vi.fn<(t: TextSurface) => void>())
vi.mock('./text-swoop', () => ({ openTextSwoop }))

const { docLines, openDocSwoop } = await import('./doc-swoop')
const { clearMessage, currentMessage } = await import('./echo')

const q = <T extends HTMLElement = HTMLElement>(s: string): T => document.querySelector<T>(s)!
const linesOf = (html: string): string[] => {
  document.body.innerHTML = `<div id="root">${html}</div>`
  return docLines(q('#root'))
    .map((l) => l.text.trim())
    .filter(Boolean)
}

describe('一块一行', () => {
  it('段落、标题、列表项各是一行;行内的加粗、链接连着读', () => {
    expect(
      linesOf('<h2>标题</h2>\n<p>一段 <strong>加粗</strong>的<a href="u">链接</a>\n接着写</p>\n<ul>\n<li>甲<ul>\n<li>乙</li>\n</ul>\n丙</li>\n<li><p>丁</p></li>\n</ul>')
    ).toEqual(['标题', '一段 加粗的链接 接着写', '甲', '乙', '丙', '丁'])
  })

  it('表格一行是一行,格子之间隔开;<br> 另起一行', () => {
    expect(
      linesOf('<table><thead>\n<tr>\n<th>名</th>\n<th>值</th>\n</tr>\n</thead><tbody>\n<tr><td>a</td><td>1</td></tr></tbody></table><p>上<br>下</p>')
    ).toEqual(['名 | 值', 'a | 1', '上', '下'])
  })

  it('代码块照原来的换行,着色切碎了也一样', () => {
    expect(linesOf('<pre><code><span>const</span> a = 1\n\n  <span>if</span> (a) {\n}\n</code></pre>')).toEqual([
      'const a = 1',
      'if (a) {',
      '}'
    ])
  })

  it('图里的字、按钮、公式的读屏那一份、评论卡不算正文', () => {
    expect(
      linesOf(
        '<p>正文<button>复制</button></p><svg><text>图</text></svg>' +
          '<p><span class="katex"><span class="katex-mathml">x^2</span><span class="katex-html">x2</span></span></p>' +
          '<div class="rvchat-slot">评论</div>'
      )
    ).toEqual(['正文', 'x2'])
  })
})

// ── 落点 ────────────────────────────────────────────────────────────────────

const ROW = 100
/** 每个文本节点按出现的先后各占 {@link ROW} 高;收着的折叠块里量出来是 0。 */
function rectOf(r: Range): DOMRect {
  const box = q('.editor__mdview')
  const w = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
  let i = 0
  for (let n = w.nextNode(); n && n !== r.startContainer; n = w.nextNode()) if ((n as Text).data.trim()) i++
  if (r.startContainer.parentElement?.closest('details:not([open])')) return new DOMRect(0, 0, 0, 0)
  return new DOMRect(0, i * ROW - box.scrollTop, 200, 20)
}

let lit: { texts: () => string[] }
let surface: TextSurface
const region = (): HTMLElement => q('[data-focus-region="doc"]')
const box = (): HTMLElement => q('.editor__mdview')
const span = (line: number, col: number, len: number): { line: number; col: number; len: number } => ({ line, col, len })
/** 正文里第几行是这几个字(空行也占号)。 */
const at = (text: string): number => begin().lines.findIndex((l) => l.includes(text))
const begin = (): NonNullable<ReturnType<TextSurface['begin']>> => surface.begin()!

function open(html: string, path = 'docs/a.md'): void {
  document.body.innerHTML =
    `<div data-focus-region="doc" tabindex="-1"><div class="editor__mdview" data-doc-path="${path}">` +
    `<div data-find-doc="">${html}</div></div></div>`
  box().getBoundingClientRect = () => new DOMRect(0, 0, 200, 400)
  region().focus()
  openDocSwoop(region())
  surface = openTextSwoop.mock.calls.at(-1)![0]
}

beforeEach(() => {
  vi.useFakeTimers()
  const reg = new Map<string, { ranges: Range[] }>()
  vi.stubGlobal('CSS', { highlights: reg })
  vi.stubGlobal('Highlight', class { ranges: Range[]; priority = 0; constructor(...r: Range[]) { this.ranges = r } })
  lit = { texts: () => reg.get('selena-swoop')?.ranges.map(String) ?? [] }
  Range.prototype.getBoundingClientRect = function (this: Range) {
    return rectOf(this)
  }
  openTextSwoop.mockClear()
  runCommand.mockClear()
  clearMessage()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete (Range.prototype as Partial<Range>).getBoundingClientRect
  window.getSelection()?.removeAllRanges()
})

const P = (n: number): string => Array.from({ length: n }, (_, i) => `<p>第${i}段 foo</p>`).join('\n')

describe('从哪儿看起', () => {
  it('没点过:眼前的第一行;没有光标,所以不预填', () => {
    open(P(12))
    box().scrollTop = 250
    const b = begin()
    expect([b.lines[b.line], b.col, b.selected]).toEqual(['第3段 foo', null, ''])
  })

  it('选着一段字:从那一行起,那段字拿来搜', () => {
    open(P(12))
    window.getSelection()!.setBaseAndExtent(q('p:nth-of-type(3)').firstChild!, 4, q('p:nth-of-type(3)').firstChild!, 7)
    const b = begin()
    expect([b.lines[b.line], b.selected]).toEqual(['第2段 foo', 'foo'])
  })

  it('点过的那一行已经滚出去了:还是眼前的第一行', () => {
    open(P(12))
    window.getSelection()!.collapse(q('p').firstChild, 0)
    box().scrollTop = 450
    const b = begin()
    expect(b.lines[b.line]).toBe('第5段 foo')
  })
})

describe('看一眼与落定', () => {
  it('看哪条亮哪条;刚开面板、已经看得见的那条不滚', () => {
    open(P(12))
    surface.preview(span(at('第1段'), 4, 3), true)
    expect([lit.texts(), box().scrollTop]).toEqual([['foo'], 0])
    surface.preview(span(at('第8段'), 0, 3), false)
    expect(lit.texts()).toEqual(['第8段'])
    expect(box().scrollTop).toBe(800 - 190)
  })

  it('命中跨着加粗也亮得全', () => {
    open('<p>一段<strong>加粗</strong>的字</p>')
    surface.preview(span(at('加粗'), 1, 4), false)
    expect(lit.texts()).toEqual(['段加粗的'])
  })

  it('落定:滚过去,焦点和光标都到,亮一下就收;再按 ⌃S 从那一行接着找', () => {
    open(P(12))
    const line = at('第8段')
    surface.preview(span(line, 4, 3), false)
    surface.land(span(line, 4, 3), '第8段 foo')
    expect(box().scrollTop).toBe(610)
    expect(document.activeElement).toBe(region())
    expect(window.getSelection()!.isCollapsed).toBe(true)
    expect(lit.texts()).toEqual(['foo'])
    vi.advanceTimersByTime(2000)
    expect(lit.texts()).toEqual([])
    const b = begin()
    expect(b.lines[b.line]).toBe('第8段 foo')
  })

  it('取消:滚回原处,为了看一眼打开的折叠块合回去;落定则留着', () => {
    open(`${P(3)}<details><summary>更多</summary><p>藏着的</p></details>`)
    box().scrollTop = 50
    const [line, first] = [at('藏着的'), at('第0段')]
    const d = q<HTMLDetailsElement>('details')
    surface.preview(span(line, 0, 3), false)
    expect([d.open, lit.texts()]).toEqual([true, ['藏着的']])
    surface.preview(span(first, 0, 3), false)
    expect(d.open, '看下一条时没合回去').toBe(false)
    surface.preview(span(line, 0, 3), false)
    box().scrollTop = 300
    surface.cancel()
    expect([box().scrollTop, d.open, lit.texts(), box().style.marginBottom]).toEqual([50, false, [], ''])
    surface.preview(span(line, 0, 3), false)
    surface.land(span(line, 0, 3), '藏着的')
    expect(d.open).toBe(true)
  })

  it('面板开着时重新渲染过:照字认回那一行;那一行没了就说一声', () => {
    open(P(12))
    const line = at('第8段')
    q('[data-find-doc]').innerHTML = `<p>新加的</p>${P(12)}`
    surface.land(span(line, 4, 3), '第8段 foo')
    expect([lit.texts(), window.getSelection()!.anchorNode?.textContent]).toEqual([['foo'], '第8段 foo'])
    const moved = at('第8段')
    q('[data-find-doc]').innerHTML = P(3)
    surface.land(span(moved, 4, 3), '第8段 foo')
    expect(currentMessage()).toContain('不在原处')
  })

  it('同一块面板换了文件:有一模一样的字也不算', () => {
    open(P(12))
    const line = at('第8段')
    box().dataset.docPath = 'docs/b.md'
    surface.land(span(line, 4, 3), '第8段 foo')
    expect(currentMessage()).toContain('不在原处')
  })
})

it('html 预览是另一个框:开它自己的查找栏', () => {
  document.body.innerHTML = '<div data-focus-region="doc" tabindex="-1"><iframe title="x"></iframe></div>'
  openDocSwoop(region())
  expect(openTextSwoop).not.toHaveBeenCalled()
  expect(runCommand).toHaveBeenCalledWith('find-in-page')
})
