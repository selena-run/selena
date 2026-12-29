// 文档预览(md 预览、方案、记忆)的 ⌃S:在渲染出来的正文里 swoop。面板那一半在 text-swoop.ts,
// 这里只有两件:正文怎么切成行,和选中的那一行落到哪儿。
//
// 「一行」是画出来的一块 —— 一段、一个标题、一条列表项、表格的一行;代码块照原来的换行。
// 读的是屏幕上那份 DOM 而不是 md 源码:人照着看见的字找,源码里的 `**`、链接地址不该冒出来。

import { clearSwoopHit, paintSwoopRange } from './find-chat'
import { docRootIn } from './find-doc'
import { message } from './echo'
import { docScroller } from './emacs-scroll'
import { helmPanelTop } from './helm'
import { scrollByRendered } from './point'
import { openDetailsAt } from './reveal-fold'
import { openTextSwoop, type TextSpan } from './text-swoop'

/** 另起一行的那些块。单元格不在内:一行表格是一件事。 */
const BLOCK = 'p, h1, h2, h3, h4, h5, h6, li, tr, pre, dt, dd, summary, figcaption, blockquote, div'

/** 在 DOM 里、却不是人看见的正文:图、按钮、公式给读屏软件的那一份、评论卡。 */
const SKIP = 'svg, button, style, script, textarea, .katex-mathml, .rvchat-slot'

/** 落定后那几个字亮多久。 */
const FLASH_MS = 1200

/** 算「看得见」用的一行高,同 editor-swoop.ts。 */
const LINE = 20

/** 一行里来自同一个文本节点的一截:节点里从 `from` 起 `len` 个字,对着行里的第 `at` 个字。 */
interface Part {
  node: Text
  from: number
  len: number
  at: number
}
export interface DocLine {
  text: string
  parts: Part[]
}

/** 换行、制表符都按一个空格算。一个换一个,列号才对得回去。 */
const plain = (s: string): string => s.replace(/\s/g, ' ')

export function docLines(root: Element): DocLine[] {
  const out: DocLine[] = []
  let line: DocLine | null = null
  let block: Element | null = null
  let cell: Element | null = null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) => {
    if (!(n instanceof Element)) return NodeFilter.FILTER_ACCEPT
    if (n.matches(SKIP)) return NodeFilter.FILTER_REJECT
    return n.tagName === 'BR' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
  })
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!(n instanceof Text)) {
      line = null // <br>
      continue
    }
    const own = n.parentElement?.closest(BLOCK) ?? root
    if (own !== block) {
      block = own
      line = null
      cell = null
    }
    const td = n.parentElement?.closest('td, th') ?? null
    if (td && line && cell && td !== cell) line.text += line.text.endsWith(' ') ? '| ' : ' | '
    if (td) cell = td
    let from = 0
    for (const piece of n.parentElement?.closest('pre') ? n.data.split('\n') : [n.data]) {
      if (from > 0) line = null
      if (!line) out.push((line = { text: '', parts: [] }))
      line.parts.push({ node: n, from, len: piece.length, at: line.text.length })
      line.text += plain(piece)
      from += piece.length + 1
    }
  }
  return out
}

/** 这一行还是切的时候那样吗:md 重新渲染会换掉节点,记忆那份纯文本是原地改字。 */
const live = (l: DocLine): boolean =>
  l.parts.every(
    (p) => p.node.isConnected && plain(p.node.data.slice(p.from, p.from + p.len)) === l.text.slice(p.at, p.at + p.len)
  )

function rangeIn(l: DocLine, a: number, b: number): Range | null {
  const head = l.parts.findLast((p) => p.at <= a)
  const tail = l.parts.findLast((p) => p.at < b)
  if (!head || !tail) return null
  const r = document.createRange()
  r.setStart(head.node, head.from + Math.min(a - head.at, head.len))
  r.setEnd(tail.node, tail.from + Math.min(b - tail.at, tail.len))
  return r
}

/** 落定后还亮着的那一下。下一次 swoop 开得快的话,别让它把新的那处擦掉。 */
let flash: ReturnType<typeof setTimeout> | undefined

/** @param region 带 `data-focus-region="doc"` 的那层。 */
export function openDocSwoop(region: HTMLElement): void {
  // html 预览是另一个框,这边读不到里面的字;它自己有查找栏,同预览里的 `/`。
  if (!docScroller(region) || !docRootIn(region)) return window.api.shortcuts.runCommand('find-in-page')

  let lines: DocLine[] = []
  let file: string | undefined
  let top = 0
  /** 为了看一眼而打开的折叠块。看下一条、取消时合回去。 */
  let opened: HTMLDetailsElement[] = []

  /** 正文在哪份文件里。「代码」那块面板换文件时节点不换,只能靠它认。 */
  const fileNow = (): string | undefined => region.querySelector<HTMLElement>('[data-doc-path]')?.dataset.docPath

  const rangeAt = (at: TextSpan): Range | null => {
    const root = docRootIn(region)
    let line: DocLine | undefined = lines[at.line]
    if (!root || !line || fileNow() !== file) return null
    if (!live(line)) {
      // 面板开着的工夫重新渲染过(磁盘上改了、图刚画出来):认字,取离得最近的那一行。
      const { text } = line
      const far = (l: { i: number }): number => Math.abs(l.i - at.line)
      line = docLines(root)
        .map((l, i) => ({ ...l, i }))
        .filter((l) => l.text === text)
        .sort((x, y) => far(x) - far(y))[0]
    }
    return line ? rangeIn(line, at.col, at.col + at.len) : null
  }

  const unfold = (r: Range): void => {
    const shut = [...region.querySelectorAll<HTMLDetailsElement>('details:not([open])')]
    openDetailsAt(r.startContainer, region)
    opened = shut.filter((d) => d.open)
  }
  const refold = (): void => {
    for (const d of opened) d.open = false
    opened = []
  }

  const center = (box: HTMLElement, r: Range): void => {
    const hit = r.getBoundingClientRect()
    const view = box.getBoundingClientRect()
    // 一段比屏幕还高时对齐开头,别居中到半截去。
    scrollByRendered(box, hit.top - view.top - Math.max(0, (view.height - hit.height) / 2))
  }

  /** 收掉预览的痕迹。 */
  const tidy = (): void => {
    clearTimeout(flash)
    clearSwoopHit()
    const box = docScroller(region)
    if (box) box.style.marginBottom = ''
  }

  openTextSwoop({
    title: () => fileNow()?.split('/').pop() || '这份文档',
    placeholder: '在这份文档里找',
    jumps: true,
    unnumbered: true,
    begin: () => {
      const root = docRootIn(region)
      const box = docScroller(region)
      if (!root || !box) return null
      clearTimeout(flash)
      lines = docLines(root)
      file = fileNow()
      top = box.scrollTop
      const sel = window.getSelection()
      const own = sel?.rangeCount && root.contains(sel.anchorNode) ? sel.getRangeAt(0) : null
      return { lines: lines.map((l) => l.text), line: startLine(lines, box, own), col: null, selected: own?.toString() ?? '' }
    },
    preview: (at, stay) => {
      refold()
      const box = docScroller(region)
      const r = rangeAt(at)
      if (!box || !r) return clearSwoopHit()
      unfold(r)
      paintSwoopRange(r)
      // 面板盖着下半截。把正文收到面板顶边为止,最后几行才滚得上来(草稿纸也是这样让的)。
      if (!box.style.marginBottom) {
        const hidden = box.getBoundingClientRect().bottom - helmPanelTop()
        if (hidden > 0) box.style.marginBottom = `${hidden + parseFloat(getComputedStyle(box).marginBottom)}px`
      }
      const hit = r.getBoundingClientRect()
      const view = box.getBoundingClientRect()
      if (stay && hit.bottom >= view.top + LINE && hit.top + LINE <= view.bottom) return
      center(box, r)
    },
    land: (at) => {
      tidy()
      const box = docScroller(region)
      const r = rangeAt(at)
      if (!box || !r) return message('这份文档刚刚变过,那一行不在原处了')
      opened = []
      openDetailsAt(r.startContainer, region)
      region.focus({ preventScroll: true })
      // 光标落在那儿(看不见,也不算选着字):再按 ⌃S 就从这一行接着找。
      window.getSelection()?.collapse(r.startContainer, r.startOffset)
      center(box, r)
      paintSwoopRange(r)
      flash = setTimeout(clearSwoopHit, FLASH_MS)
    },
    cancel: () => {
      tidy()
      refold()
      const box = docScroller(region)
      if (box && fileNow() === file) box.scrollTop = top
    }
  })
}

/** 从哪一行看起:选着的、点过的那一行(还在眼前的话),否则是眼前的第一行。 */
function startLine(lines: readonly DocLine[], box: HTMLElement, own: Range | null): number {
  const view = box.getBoundingClientRect()
  const topOf = (l: DocLine): number | null => {
    const r = l.text.trim() ? rangeIn(l, 0, l.text.length)?.getBoundingClientRect() : null
    return r?.height ? r.top : null // 收着的折叠块里量出来是 0
  }
  const inView = (l: DocLine | undefined): boolean => {
    const y = l ? topOf(l) : null
    return y !== null && y >= view.top && y < view.bottom
  }
  if (own) {
    const i = lines.findIndex((l) => {
      const p = l.parts[l.parts.length - 1]
      return own.comparePoint(p.node, p.from + p.len) >= 0
    })
    if (inView(lines[i])) return i
  }
  const first = lines.findIndex(inView)
  if (first >= 0) return first
  // 一段比屏幕还高、开头已经滚出去了:就是它。
  return Math.max(0, lines.findLastIndex((l) => (topOf(l) ?? view.top) < view.top))
}
