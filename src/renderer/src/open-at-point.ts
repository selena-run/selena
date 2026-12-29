// **光标处的链接**:是哪一个、打开它、它的地址是什么。用的人:
//   · ⌥. 在代码编辑器**外面**(对话记录、文档预览、输入框)—— 光标停在什么上就打开什么。代码编辑器里的
//     ⌥. 是跳定义,见 editor/code-nav.ts;它没有定义可跳时也来问一次 openRefOnLine。
//   · ⌥M x o / ⌥M x y(打开 / 复制光标处的链接)和给链接贴标签的那几条,见 link-hints.tsx。
//
// 两档,先近后远:
//   ① 光标就在能点的东西里(文件名、链接、工具卡上的文件)⇒ **替他点一下**。真发一记 click,
//      和鼠标走同一条路:外部链接怎么开、跳之前记位置、页内锚点怎么滚,全在那条路上。
//   ② 不在 ⇒ 同一行里找「路径:行号」,取离光标最近的那个。
//
// ⚠️ 外部链接只认 ①。「同一行里最近的链接」会在没对准的时候弹出一个浏览器。

import { fileMentionText, parseFileMention, type FileMention } from '../../shared/file-mention'
import { codeUrlHref } from '../../shared/md-code-url'
import { message } from './echo'
import { openFileMention } from './file-mentions'
import { linkTarget } from './link-open'
import { commandFocus, localRunnerAt } from './local-command'
import { pointOf, rangeOf } from './point'
import { lineAt as termLine, openTerms } from './term-copy-mode'

/** 正文里点了会打开东西的那几样:链接、文件名 / 目录名、工具卡上的文件。 */
export const CLICKABLE = 'a[href], button.filemention, button.toolitem__args--link, button.toolitem__file--link'

/** 「同一行」的边界:正文里一段就是一行(表格是一整行),代码块里再按换行切。 */
const BLOCK = 'tr, li, p, pre, h1, h2, h3, h4, h5, h6, dt, dd, blockquote, .toolitem, .cm-line, [data-row]'

/** 富文本(待办备注)。 */
const RICH = '[contenteditable="true"]'
/** 这几块里点一下是放光标、改那一段,不是打开链接。 */
const EDITING = `${RICH}, [data-md-edit-mode="1"]`

// 网址和路径都到这些字符为止:空白、引号、括号、中文标点。路径还多几样英文的;冒号另算,
// 它后面跟数字才是行号。
const STOP = '\\s\'"`<>()\\[\\]{}|，。；、！？（）「」『』【】《》“”‘’：'
const LINES = '\\d+(?:[-–]\\d+)?'
const PATH_RE = new RegExp(`[^:*=,;${STOP}]+(?::${LINES}(?:[,/]${LINES})*)?`, 'g')
const URL_RE = new RegExp(`https?://[^${STOP}]+`, 'gi')

/** 一个能打开的东西。 */
export interface Link {
  /** 拿去复制的那一串:网址、文件路径(带行号)、页内锚点。没有地址的(「查看方案」那种按钮)是空串。 */
  address: string
  kind: 'web' | 'file' | 'other'
  open: () => void
}

/** 一行字里的一个落点。`from` / `to` 是它在这一行里的起止。 */
export type RefHit = { from: number; to: number } & ({ href: string } | { file: FileMention })

/** `@src/a.ts`(输入框里引用文件的写法)、`./src/a.ts`、`见src/a.ts:12`、句末的点 —— 都不算路径的一部分。 */
function clean(token: string): string {
  return token
    .replace(/^\p{Script=Han}+(?=[\w~@])/u, '')
    .replace(/^(?:@|\.\/)+/, '')
    .replace(/\.+$/, '')
}

/**
 * 这一行里 `at` 处(第几个字符)该打开什么。纯函数。
 *
 * 光标压着的:网址、文件名(带不带行号都行)。没压着:离得最近的「路径:行号」—— 必须带行号,
 * 光一个 `res.json` 多半是代码不是文件。`onlyLined` = 压着的也得带行号(代码编辑器里用)。
 */
export function refOnLine(line: string, at: number, onlyLined = false): RefHit | null {
  const under = (h: { from: number; to: number }): boolean => h.from <= at && at <= h.to
  let rest = line
  for (const m of line.matchAll(URL_RE)) {
    const url = m[0].replace(/[.,;:!?]+$/, '')
    const span = { from: m.index, to: m.index + url.length }
    const href = under(span) && !onlyLined ? codeUrlHref(url) : null
    if (href) return { ...span, href }
    // 网址里的 `…/a.ts:12` 不是项目里的文件。
    rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length)
  }
  let best: RefHit | null = null
  let gap = Infinity
  for (const m of rest.matchAll(PATH_RE)) {
    const span = { from: m.index, to: m.index + m[0].length }
    // `localhost:5173` 长得像「路径:行号」,先问它。
    const href = under(span) && !onlyLined ? codeUrlHref(m[0]) : null
    if (href) return { ...span, href }
    const file = parseFileMention(clean(m[0]))
    if (!file) continue
    const lined = !!(file.line || file.lines)
    if (under(span) && (lined || !onlyLined)) return { ...span, file }
    const d = at < span.from ? span.from - at : at - span.to
    if (lined && d < gap) {
      gap = d
      best = { ...span, file }
    }
  }
  return best
}

/** 一段字里的网址:反引号里能点的那几种写法都算(`localhost:5173` 也是),占位的、示例域名的不算。 */
export function urlsIn(text: string): { from: number; to: number; href: string }[] {
  const out: { from: number; to: number; href: string }[] = []
  for (const re of [URL_RE, PATH_RE])
    for (const m of text.matchAll(re)) {
      const [from, raw] = [m.index, m[0].replace(/[.,;:!?]+$/, '')]
      const href = out.some((o) => from < o.to && from + raw.length > o.from) ? null : codeUrlHref(raw)
      if (href) out.push({ from, to: from + raw.length, href })
    }
  return out.sort((a, b) => a.from - b.from)
}

/** `at` 所在的那一行、它在行里的位置、这一行从哪儿起。 */
function lineAt(text: string, at: number): { line: string; at: number; start: number } {
  const start = text.lastIndexOf('\n', at - 1) + 1
  const end = text.indexOf('\n', at)
  return { line: text.slice(start, end < 0 ? undefined : end), at: at - start, start }
}

/** 在这个元素上点一下。坐标给真的:mailto 那类弹的菜单要长在它旁边。 */
function clickOn(el: Element): void {
  const r = el.getClientRects()[0]
  el.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true, clientX: r?.left ?? 0, clientY: r?.bottom ?? 0 })
  )
}

/** 打开一个网址 —— 借一个链接点一下,「外部链接怎么开」只有 link-open.tsx 那一份规则。 */
function clickUrl(href: string): void {
  const a = document.createElement('a')
  a.href = href
  document.body.append(a)
  clickOn(a)
  a.remove()
}

/** 一个写在字里、不是链接的网址。 */
export const urlLink = (href: string): Link => ({ address: href, kind: 'web', open: () => clickUrl(href) })

function refLink(hit: RefHit): Link {
  if ('href' in hit) return urlLink(hit.href)
  const { path, line, endLine, lines } = hit.file
  return { address: fileMentionText(path, line, endLine, lines), kind: 'file', open: () => openFileMention(path, line, endLine, lines) }
}

/** 一个能点的元素(CLICKABLE)。 */
export function linkOf(el: Element): Link {
  const open = (): void => clickOn(el)
  // 按钮上写的常是缩短过的名字,完整路径由画它的地方挂在 `data-link` 上。
  if (!el.matches('a[href]')) return { address: el.getAttribute('data-link') ?? '', kind: 'file', open }
  const { address, kind } = linkTarget(el)
  // 点下去会一声不响的那种,得说一句。
  if (!kind) return { address, kind: 'other', open: () => message(`这种地址打不开:${address}`) }
  const to = { address, kind: kind === 'web' || kind === 'local' ? 'web' : kind === 'file' ? 'file' : 'other' } as const
  if (!el.closest(EDITING)) return { ...to, open }
  if (kind === 'anchor') return { ...to, open: () => message('改着的时候跳不过去 —— 先退出编辑') }
  return { ...to, open: () => (kind === 'file' ? openFileMention(address) : clickUrl(address)) }
}

/** 代码编辑器:这一行里有「路径:行号」就打开它。没有就回 false,一句话不说(上家有话要说)。 */
export function openRefOnLine(line: string, at: number): boolean {
  const hit = refOnLine(line, at, true)
  if (hit) refLink(hit).open()
  return !!hit
}

/** 光标此刻在哪个节点的第几个字。对话记录有自己的光标(point.ts),文档只有浏览器的选区。 */
function cursorIn(scope: HTMLElement): { node: Node; offset: number } | null {
  const p = scope.dataset.focusRegion === 'chat' ? pointOf(scope) : null
  const r = p && rangeOf(p, scope)
  if (r) return { node: r.startContainer, offset: r.startOffset }
  const sel = window.getSelection()
  const node = sel?.focusNode
  return node && scope.contains(node) ? { node, offset: sel.focusOffset } : null
}

const elementOf = (n: Node): Element | null => (n instanceof Element ? n : n.parentElement)
const blockOf = (n: Node, scope: HTMLElement): Element => {
  const b = elementOf(n)?.closest(BLOCK)
  return b && scope.contains(b) ? b : scope
}

/** 光标压着的那样能点的东西。右边那个字优先(光标是压在它上面的),再看左边(刚好停在末尾)。 */
function clickableAt(scope: HTMLElement, node: Node, offset: number): Element | null {
  const near: (Node | null | undefined)[] = [node]
  if (node instanceof Text && offset === node.length) {
    const w = document.createTreeWalker(blockOf(node, scope), NodeFilter.SHOW_TEXT)
    w.currentNode = node
    near.unshift(w.nextNode())
  } else if (node instanceof Element) near.unshift(node.childNodes[offset])
  for (const n of near) {
    const hit = n && elementOf(n)?.closest(CLICKABLE)
    if (hit && scope.contains(hit)) return hit
  }
  return null
}

/** 光标所在那一段的文字,连同每个字在哪个节点里。按钮和单元格的两边各垫一个空格,免得粘成一个词。 */
function readBlock(block: Element, node: Node, offset: number): { text: string; at: number; nodeAt: (i: number) => Text | null } {
  const parts: { from: number; node: Text }[] = []
  let text = ''
  let at = 0
  let cell: Element | null | undefined
  const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
    const c = n.parentElement?.closest('button, td, th')
    if (parts.length && c !== cell) text += ' '
    cell = c
    if (n === node) at = text.length + offset
    parts.push({ from: text.length, node: n })
    text += n.data
  }
  return { text, at, nodeAt: (i) => parts.findLast((p) => p.from <= i)?.node ?? null }
}

const caretOf = (el: HTMLTextAreaElement | HTMLInputElement): number =>
  (el.selectionDirection === 'backward' ? el.selectionStart : el.selectionEnd) ?? 0

function linkInText(el: HTMLTextAreaElement): Link | null {
  const l = lineAt(el.value, caretOf(el))
  const hit = refOnLine(l.line, l.at)
  return hit && refLink(hit)
}

function linkInDoc(scope: HTMLElement, focused: Element): Link | null {
  const cur = cursorIn(scope)
  // 焦点自己就停在一个链接 / 文件名上(Tab、⌥M j j 跳上去的)⇒ 它就是光标。
  const on = focused.closest(CLICKABLE) ?? (cur && clickableAt(scope, cur.node, cur.offset))
  if (on) return linkOf(on)
  if (!cur) return null
  const b = readBlock(blockOf(cur.node, scope), cur.node, cur.offset)
  const l = lineAt(b.text, b.at)
  const hit = refOnLine(l.line, l.at)
  if (!hit) return null
  // 那几个字本身就是个能点的文件名 ⇒ 点它:按钮知道的比字面多(完整路径、上下文目录)。
  const btn = b.nodeAt(l.start + hit.from)?.parentElement?.closest(CLICKABLE)
  return btn ? linkOf(btn) : refLink(hit)
}

const docScope = (el: Element): HTMLElement | null => el.closest<HTMLElement>('.chat__log, [data-focus-region="doc"]')

/** 对话记录、文档预览、输入框里光标处的那个。`undefined` = 光标不在这几块里。 */
function linkInProse(el: Element): Link | null | undefined {
  if (el instanceof HTMLTextAreaElement) return linkInText(el)
  const scope = docScope(el)
  return scope ? linkInDoc(scope, el) : undefined
}

/**
 * ⌥. —— 光标在对话记录 / 文档预览 / 输入框里时,打开光标处的东西。
 *
 * 回 false = 光标不在这几块里(代码编辑器、终端、文件树…),这一记归「跳到定义」。
 * 光标在这几块里但没东西可开,也算这儿的:说一句,回 true。
 */
export function openAtPoint(): boolean {
  const el = commandFocus()
  if (!el || el.closest('.xterm, .monaco-editor')) return false
  const link = linkInProse(el)
  if (link === undefined) return false
  if (link) link.open()
  else message('光标处没有能打开的东西')
  return true
}

/** 光标所在的那一行字,和光标在其中的第几个字。读不出字来的地方(列表、按钮)给 null。 */
export function lineAtPoint(): { line: string; at: number } | null {
  const el = commandFocus()
  if (!el) return null
  const host = el.closest('[data-focus-region="terminal"]')
  const t = host && openTerms.get(host)
  if (t) {
    const p = t.point()
    const { text, at } = termLine(t.term, Math.floor(p / (t.term.cols + 1)))
    const i = at.findIndex((a) => a >= p)
    return { line: text, at: i < 0 ? text.length : i }
  }
  if (el.closest('.monaco-editor')) {
    const h = localRunnerAt(el)?.text?.()
    return h ? lineAt(h.text(), h.at()) : null
  }
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return lineAt(el.value, caretOf(el))
  const scope = docScope(el) ?? el.closest<HTMLElement>(RICH)
  const cur = scope && cursorIn(scope)
  if (!cur) return null
  const b = readBlock(blockOf(cur.node, scope), cur.node, cur.offset)
  return lineAt(b.text, b.at)
}

/** 光标处的那个链接,比 ⌥. 多认代码编辑器和终端。null = 没有。 */
export function linkAtPoint(): Link | null {
  const el = commandFocus()
  if (!el) return null
  if (!el.closest('.xterm, .monaco-editor')) {
    const link = linkInProse(el)
    if (link !== undefined) return link
    const rich = el.closest<HTMLElement>(RICH)
    const cur = rich && cursorIn(rich)
    const on = cur ? clickableAt(rich, cur.node, cur.offset) : el.closest(CLICKABLE)
    if (on) return linkOf(on)
  }
  const l = lineAtPoint()
  // 代码和命令输出里,不带行号的 `res.json` 多半不是文件。
  const under = l && refOnLine(l.line, l.at)
  const hit = under && 'href' in under ? under : l && refOnLine(l.line, l.at, true)
  return hit && refLink(hit)
}
