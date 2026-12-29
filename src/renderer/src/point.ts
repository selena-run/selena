// **光标(point)、标记(mark)、区域(region)** —— emacs 基础键位的全部地基。
//
// 本仓此前没有「光标」这个概念。对话记录里有一个**焦点式**的游标(↑↓ 一个气泡一个气泡地走,
// `.chat__row` 拿 DOM 焦点),但那不是 point:它落不到字上,所以「⌃⎵ 之后移动即选中」——
// 用户 2026-08-14 明确要的那件事 —— 无从谈起。
//
// ── 两条实现路线,已经用探针选定 ────────────────────────────────────────────
// `e2e/point-probe.mjs` 在真实 Electron 里量过,**全部 PASS**:
//   · 只读 div 里放得下折叠选区;`Selection.modify('move'|'extend', …)` 照常动
//   · `line` 粒度走的是**视觉行**(软换行也算一行)—— 对话正文全是软换行,这条很关键
//   · 一直 `line` 下去会**自己跨到下一个气泡**,跨气泡不用我们接
//   · 折叠 Range 有可用的 client rect(`{x:152,y:19,h:20}`)⇒ 自绘光标量得到位置
// 所以走 `Selection.modify`,**不**退到 `caretRangeFromPoint`(备用路线,真要换的话换的是 step
// 这一个函数)。上下走要保住的那一列(temporary-goal-column)浏览器自己记着,别去碰就行,见 KEEPS_SEL。
//
// ── 一条不能绕开的纪律:地址是逻辑的,不是 Node ────────────────────────────
// 对话**流式渲染时每来一个 token 就重渲染一次**,React 会把文本节点整个换掉。握着 Node
// 引用的 point 会在她说话时**静默消失**(没有报错,只是光标没了)。所以:
//
//   · 真相是 `PointAddr = { row, offset }` —— 哪个气泡、该气泡纯文本里的第几个字符
//   · 每次要用之前**从地址重新算出 Range**(`restore`),用完再把地址读回来
//     (唯一的例外是接着走而选区还好好的在原地,见 KEEPS_SEL)
//   · 画光标读的也是地址,不是活选区
//
// ── 与终端的关系:一个字都不碰 ──────────────────────────────────────────────
// 这一族命令的 layers 里没有 'terminal'(shared/commands.ts 的 POINT_LAYERS),
// 所以主进程压根不会在终端里解析它们。⌃A/⌃E/⌃K 在那边仍然是 readline 的键。

import { EMACS_POINT_ACTIONS, type EmacsPointAction } from '../../shared/store'
import { caretClientRect } from './caret-rect'
import { breakStreak, lastWas, streakOf } from './command-chain'
import { message } from './echo'
import { paragraphAt, paragraphEnd, paragraphStart, sentenceEdge } from './emacs/edit-ops'
import { noMarks, pressSetMark, pushMark, swapMark, type Marks, type MarkStep } from './emacs/mark-ring'
import { NO_ARG, toArg, type Arg, type Given } from './emacs/prefix-arg'
import { markSexpCount, sexpsTo } from './emacs/sexp'
import { codeStart, countedEdge, lineStart, NOT_SCROLLED, paragraphLine, recenterOffset, tenthOf, windowRow } from './emacs/text-lines'
import { wordEdge } from './emacs/word'
import { windowLineStart } from './field-window-line'
import { pageScrolled, scrollsY } from './follow-hold'
import { renderZoomOf } from './render-zoom'
import { fieldMarks, fieldPoint, pushFieldMark, setFieldMarks } from './text-mark'

/**
 * point / mark 的地址。
 *
 * `row` = 那个气泡的 `data-row` 值(React 的 item id —— 它跨渲染稳定,而 DOM 节点不是)。
 * `offset` = **该气泡纯文本里的第几个字符**,不是某个文本节点里的偏移:后者会随着
 * React 把一段文字拆成几个 span 而变化,而正文里的 markdown 渲染每一帧都可能重新拆。
 */
export interface PointAddr {
  row: string
  offset: number
}

/** 一块能放光标的区域(对话记录那个滚动容器)。 */
export type PointScope = HTMLElement

const ROW_SEL = '[data-row]'

/** 这个元素所属的那一格(气泡)。 */
function rowOf(node: Node | null): HTMLElement | null {
  const el = node?.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement | null)
  return el?.closest?.(ROW_SEL) ?? null
}

/** 一格里的文本节点,按文档序。 */
function textNodes(row: HTMLElement): Text[] {
  const out: Text[] = []
  const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n as Text)
  return out
}

/** 这段字选得中吗:看得见,也不是不让选的那些(代码行号、气泡旁边的时间)。 */
export function selectable(t: Text): boolean {
  const el = t.parentElement
  // checkVisibility 单测里没有(jsdom)—— 没有就当看得见。
  return !el || ((el.checkVisibility?.() ?? true) && getComputedStyle(el).userSelect !== 'none')
}

/** 一格里最后一个选得中的字在哪儿。后面的时间、「显示更多」不算正文。 */
function textEnd(row: HTMLElement | undefined): number {
  let [at, end] = [0, 0]
  for (const t of row ? textNodes(row) : []) {
    at += t.data.length
    if (t.data.trim() && selectable(t)) end = at
  }
  return end
}

/**
 * 不上屏的空白:markdown 在块与块之间、`<br>` 后头垫的那个 "\n"。代码块里的空行量得出框,不算。
 *
 * ⚠️ 只认带换行符的。粗体和行内代码之间那个 `" "` 正好挂在折行处时也量不出框,可它是这一行的字。
 */
function unseen(t: Node | undefined): t is Text {
  if (t?.nodeType !== Node.TEXT_NODE || (t as Text).data.trim() || !(t as Text).data.includes('\n')) return false
  const r = document.createRange()
  r.selectNodeContents(t)
  return r.getClientRects?.().length === 0
}

/**
 * 一个 DOM 位置 → 逻辑地址。落点不在任何一格里时给 null。
 *
 * ⚠️ **两种容器都要认**,这是 2026-08-14 那个 e2e 探针挖出来的一个真 bug:
 *
 *   · 容器是**文本节点** ⇒ `nodeOffset` 是"这个节点里的第几个字符"(常态);
 *   · 容器是**元素** ⇒ `nodeOffset` 是"第几个子节点"(DOM Range 的另一半语义)。
 *
 * `Selection.modify` 走到**块边界**时(两个 `<p>` 之间、气泡开头/结尾)给的正是后者。
 * 原来那版只认第一种,第二种一律退回"这一格的开头" —— 于是 `⌃N` 在一个多段的气泡里
 * 走到下一段时,地址被悄悄清成 0。表现有两个,都不报错:
 *   ① `⌃N` 看起来"不动"(光标每次都被拉回气泡开头);
 *   ② `⌃⎵ → 移动 → ⌥W` 复制到的比选中的**短**(区域的一头被拉回了开头)。
 * 探针的 E5 / E6 就是这两条。
 *
 * ⚠️ 停在不上屏的空白上(见 unseen)要看它挨着谁:在 `<br>` 后头算下一行的开头,别处算上一行的末尾。
 * 照字数算的话两行会撞成同一个地址,下一次按地址摆回去就换了一行 —— 选着时再按 ⌃E / ⌃A 少选一整行。
 */
export function addrOf(node: Node | null, nodeOffset: number): PointAddr | null {
  const row = rowOf(node)
  const id = row?.getAttribute('data-row')
  if (!row || !id) return null
  const nodes = textNodes(row)

  // ① 容器是文本节点 —— 直接累加到它,再加上节点内偏移。
  if (node && node.nodeType === Node.TEXT_NODE) {
    let offset = 0
    for (const t of nodes) {
      if (t === node) {
        const at = !unseen(t) ? nodeOffset : t.previousSibling?.nodeName === 'BR' ? t.data.length : 0
        return { row: id, offset: offset + at }
      }
      offset += t.data.length
    }
    // 走到这儿说明这个文本节点不在这一格里 —— rowOf 认了它的祖先却没在里面找到它,
    // 只可能是 DOM 在这两步之间变了。退到开头,别给 null(调用方会以为没有光标)。
    return { row: id, offset: 0 }
  }

  // ② 容器是元素 —— `nodeOffset` 是**子节点下标**。把它前面那些子树的文本长度全加起来,
  //    也就是"这个边界在这一格的纯文本里排第几个字符"。
  const el = node as Element | null
  if (!el) return { row: id, offset: 0 }
  const before = new Set<Node>()
  for (let i = 0; i < nodeOffset && i < el.childNodes.length; i++) {
    const child = el.childNodes[i]
    before.add(child)
    // 子树里的文本节点也算"在它前面"。
    const w = document.createTreeWalker(child, NodeFilter.SHOW_TEXT)
    for (let n = w.nextNode(); n; n = w.nextNode()) before.add(n)
    if (child.nodeType === Node.TEXT_NODE) before.add(child)
  }
  let offset = 0
  for (const t of nodes) {
    // 只数**这个元素之内、边界之前**的那些。元素之外的(这一格里别的分支)不算 ——
    // 它们可能排在这个元素前面,那时要连着一起数,所以判据是"文档序在边界之前"。
    if (before.has(t)) {
      offset += t.data.length
      continue
    }
    // 不在 `before` 里,但可能整体排在这个元素之前(比如同格里更靠前的另一块)。
    // 用文档序比一次:`compareDocumentPosition` 说它在 el 之前就算。
    if (!el.contains(t) && (el.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_PRECEDING) !== 0) {
      offset += t.data.length
    }
  }
  const next = el.childNodes[nodeOffset]
  if (unseen(next) && next.previousSibling?.nodeName === 'BR') offset += next.data.length
  return { row: id, offset }
}

/**
 * 按 id 找一格。
 *
 * ⚠️ **刻意不拼 `[data-row="…"]` 选择器**:id 来自 React 的 item id,也就是**外部数据** ——
 * 里面带一个引号或反斜杠,querySelector 就不是"找不到"而是**抛 SyntaxError**。
 * `CSS.escape` 能解决这个,但它在 jsdom 里压根不存在(单测当场炸),而"这个函数在测试
 * 环境里跑不了"意味着它永远测不到。逐个比属性值是 O(格数),而格数是屏幕上的气泡数 ——
 * 几百个,一次遍历几十微秒,换来的是整类转义问题在结构上消失。
 *
 * 一格的一级缓存:光标的每一帧、每一次按键都在问同一格,而这条路径在 rAF 循环里。
 */
const lastRow = new WeakMap<PointScope, HTMLElement>()

function findRow(scope: PointScope, id: string): HTMLElement | null {
  const cached = lastRow.get(scope)
  // `isConnected` 是关键:React 换掉这一格之后缓存里那个是个游离节点,对它取 Range
  // 会得到一个永远量不出位置的光标(不报错,只是光标不见了)。
  if (cached && cached.isConnected && cached.getAttribute('data-row') === id) return cached
  for (const el of scope.querySelectorAll<HTMLElement>(ROW_SEL)) {
    if (el.getAttribute('data-row') === id) {
      lastRow.set(scope, el)
      return el
    }
  }
  return null
}

/**
 * 第 `i` 段字之前(到它后头头一段看得见的字为止)夹着张图、图后头又换了行 —— 图自己占着一行。给那张图。
 * 图没有字,地址只能记在它前头那段空白的末尾;不认出来的话,摆回去就跨到图的下一行了。
 *
 * 两种不认:图后头的 `<br>` 紧跟着字(中间没有换行符),那行字的开头和图前头是同一个地址,让给字;
 * 图包在链接里(徽章),`<a>` 里没有字,停进去行首行尾就走到相邻的消息里去了。
 */
function imageLine(row: HTMLElement, nodes: Text[], i: number): Element | null {
  if (/^\S/.test(nodes[i].data)) return null
  const after = (a: Node, b: Node): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
  const to = nodes.slice(i).find((t) => t.data.trim()) ?? nodes[nodes.length - 1]
  const between = [...row.querySelectorAll('img, br')].filter((e) => (i === 0 || after(nodes[i - 1], e)) && after(e, to))
  const [first] = between
  return first?.nodeName === 'IMG' && first.parentElement!.textContent && between.some((e) => e.nodeName === 'BR') ? first : null
}

/** 这个元素前头的那个位置。 */
const inFrontOf = (el: Element): { node: Node; offset: number } => ({
  node: el.parentNode!,
  offset: [...el.parentNode!.childNodes].indexOf(el)
})

/**
 * 逻辑地址 → DOM 位置。那一格已经不在页面上(切标签、被折叠)时给 null。
 *
 * `offset` 超出这一格的文本长度时**钳到末尾**而不是给 null:流式渲染时正文会变短
 * (工具卡片折叠、思考块收起),而"光标掉到末尾"比"光标消失"合理得多。
 */
function domOf(addr: PointAddr, scope: PointScope): { node: Node; offset: number; next?: Text } | null {
  const row = findRow(scope, addr.row)
  if (!row) return null
  const nodes = textNodes(row)
  if (nodes.length === 0) return null
  let left = addr.offset
  const top = left === 0 ? imageLine(row, nodes, 0) : null
  if (top) return inFrontOf(top)
  for (let i = 0; i < nodes.length; i++) {
    const t = nodes[i]
    // 平局(落在两个节点交界)取前一个节点的末尾 —— **除非**前一个节点通篇是空白:
    // react-markdown 在块与块之间插的那个 `"\n"` 不上屏,落在它末尾的折叠 Range 量出来
    // 是全零的矩形,于是 recenterPointAbove 按 top=0 算,命中在段首的 swoop 预览每次都滚
    // 一个固定的错数(2026-12-04,swoop-probe S4 挖出来的,HEAD 上一样)。往后挪到下一个
    // 节点的开头:同一个逻辑地址,只是换成量得出位置的那种写法。行内元素之间的 `" "` 也会
    // 被挪,但它的末尾和下一个节点的开头在屏幕上是同一点,无害。
    // 不挪的只有一种:中间隔着一行图,那就停在图前头(见 imageLine)。
    // 一轮头一格最前面的时间(`.tl__who`)也往后挪:它不是正文,多数皮肤还藏着它。跳到这条消息给的
    // 就是第 0 个字,停在时间里的话不画光标,再按 ⌃A 就走到上一条消息去了。
    const time = i === 0 && t.parentElement!.getAttribute('aria-hidden') === 'true' && left <= t.data.length
    if ((time || (left === t.data.length && !t.data.trim())) && i < nodes.length - 1) {
      const image = imageLine(row, nodes, i + 1)
      if (image) return inFrontOf(image)
      left = 0
      continue
    }
    if (left <= t.data.length) return { node: t, offset: left, next: left === t.data.length ? nodes[i + 1] : undefined }
    left -= t.data.length
  }
  const last = nodes[nodes.length - 1]
  return { node: last, offset: last.data.length }
}

/** 一个地址对应的 Range(折叠的)。 */
export function rangeOf(addr: PointAddr, scope: PointScope): Range | null {
  const at = domOf(addr, scope)
  if (!at) return null
  const r = document.createRange()
  r.setStart(at.node, at.offset)
  r.collapse(true)
  return r
}

interface Side {
  node: Node
  offset: number
  rect?: DOMRect
}

/** 停在这个位置上的光标有哪几个框。代码块里的空行、最后一个换行的后头量不出来,带上旁边那个换行才有;图前头的拿图的框。 */
function rectsAt(node: Node, offset: number): DOMRect[] {
  const r = document.createRange()
  const size = node.nodeType === Node.TEXT_NODE ? (node as Text).data.length : node.childNodes.length
  for (const [from, to] of [[offset, offset], [offset, offset + 1], [offset - 1, offset]]) {
    if (from < 0 || to > size) continue
    r.setStart(node, from)
    r.setEnd(node, to)
    const rects = [...(r.getClientRects?.() ?? [])]
    if (rects.length > 0) return rects
  }
  return r.getBoundingClientRect ? [r.getBoundingClientRect()] : [] // 单测里没有排版
}

/**
 * 一个地址在屏幕上是哪儿。多数时候只有一处,两种情况有两处 —— 前一个字的后头、后一个字的前头:
 *   · 软换行:上一行的末尾和下一行的开头。一个字当中断开时一个折叠 Range 给两个框,断在行内代码、
 *     粗体的边上就得到后面那段字里再量一次;
 *   · 表格里、卡片上:这一格的末尾和下一格的开头(`apart`,浏览器把它们当两站走)。
 */
function sidesOf(addr: PointAddr, scope: PointScope): { sides: [Side, Side?]; apart: boolean } | null {
  const at = domOf(addr, scope)
  if (!at) return null
  const rects = rectsAt(at.node, at.offset)
  const tail: Side = { ...at, rect: rects[0] }
  const last = rects[rects.length - 1]
  const lower = (r: DOMRect | undefined): boolean => !!r && !!last && r.top - rects[0].top > rects[0].height / 2
  if (lower(last)) return { sides: [tail, { ...at, rect: last }], apart: false }
  if (!at.next?.data.trim() || !selectable(at.next)) return { sides: [tail], apart: false }
  const apart = boxOf(at.next) !== boxOf(at.node)
  const head: Side = { node: at.next, offset: 0, rect: rectsAt(at.next, 0)[0] }
  return { sides: apart || lower(head.rect) ? [tail, head] : [tail], apart }
}

/**
 * 光标此刻是那两处里的哪一处。没说是末尾就在后一个字前头:emacs 的光标画在它后面那个字上。
 * `hangs` = 挂在软换行那一行的末尾。
 */
function sideOf(scope: PointScope): (Side & { hangs: boolean }) | null {
  const s = stateOf(scope)
  const at = s.point && sidesOf(s.point, scope)
  if (!at) return null
  const [tail, head] = at.sides
  const isTail = s.tail === s.point
  return { ...(isTail || !head ? tail : head), hangs: isTail && !!head && !at.apart }
}

/** 两个地址在文档里的先后。同一格里比 offset,跨格比 DOM 位置。 */
function before(a: PointAddr, b: PointAddr, scope: PointScope): boolean {
  if (a.row === b.row) return a.offset <= b.offset
  const ra = rangeOf(a, scope)
  const rb = rangeOf(b, scope)
  if (!ra || !rb) return true
  return ra.compareBoundaryPoints(Range.START_TO_START, rb) <= 0
}

// ─────────────────────────────────────────────────────────────────────────────
// 状态:每块区域各一份
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么按区域分格而不是全局一份:对话记录、草稿纸、以后的其它只读正文各有各的光标,
// 而人在它们之间切来切去时**不该丢掉各自的位置** —— 那正是 emacs 每个 buffer 各有一个
// point 的意思。key 用 scope 元素本身(WeakMap:那块 DOM 卸载了,这份状态跟着走)。

interface ScopeState {
  point: PointAddr | null
  /** mark 激活着就是"选中态":之后每一次移动都在扩选区(emacs 的 transient-mark-mode)。 */
  marks: Marks<PointAddr>
  /**
   * 光标算在它**前面**那个字后头 —— 刚按过 ⌃E 就是这样。同一个地址可能是屏幕上的两处(见 sidesOf),
   * 画、滚、重摆选区都看这一份。认的是 `point` 那个对象本身:光标一挪就换新的,这条自动作废。
   */
  tail: PointAddr | null
}

const states = new WeakMap<PointScope, ScopeState>()

function stateOf(scope: PointScope): ScopeState {
  let s = states.get(scope)
  if (!s) {
    s = { point: null, marks: noMarks(), tail: null }
    states.set(scope, s)
  }
  return s
}

/** 这块区域此刻的光标位置(没有就 null)。 */
export function pointOf(scope: PointScope): PointAddr | null {
  return stateOf(scope).point
}

/** 光标落在**哪一格**上。那一格没画出来时是 null。 */
function pointRow(scope: PointScope): HTMLElement | null {
  const p = stateOf(scope).point
  return p ? findRow(scope, p.row) : null
}

/** 激活着的那个 mark(没激活就 null)。 */
function activeMark(s: ScopeState): PointAddr | null {
  return s.marks.active ? s.marks.mark : null
}

/** 设过标记吗(没激活的也算)。 */
export function marked(scope: PointScope): boolean {
  return stateOf(scope).marks.mark !== null
}

/** 选中态吗(mark 激活着)。 */
export function hasMark(scope: PointScope): boolean {
  return activeMark(stateOf(scope)) !== null
}

/**
 * 收起选中态(⌃G / Esc)。返回"本来有没有" —— 取消链拿它判断这一记算不算
 * 被消费掉了(见 cancel-stack.ts:返回 false 才轮得到下一层)。
 *
 * mark 自己还记着(`⌃X ⌃X` 回得去)。⌘C 之后已经失活、可那段还亮着的也算"有":人看见的是一段
 * 高亮,这一记不收它、反而去停了她,就错得离谱了。
 */
export function clearMark(scope: PointScope): boolean {
  const s = stateOf(scope)
  if (!s.marks.active && !stillLit(scope)) return false
  s.marks = { ...s.marks, active: false }
  restore(scope)
  return true
}

/** 画面上那段高亮是不是从 mark 拉出来的(鼠标拖的那种归浏览器自己)。 */
function stillLit(scope: PointScope): boolean {
  const { mark } = stateOf(scope).marks
  const sel = window.getSelection()
  if (!mark || !sel || sel.isCollapsed || !scope.contains(sel.anchorNode)) return false
  const a = addrOf(sel.anchorNode, sel.anchorOffset)
  return a?.row === mark.row && a.offset === mark.offset
}

/**
 * 点了鼠标、⌘C 了:失活。对话记录不改字,没有别的可听。
 *
 * 不挨块去挂监听:这块区域是谁、什么时候卸载,这个文件都不知道,往上找有没有一份状态就够。
 */
function onDeactivate(e: Event): void {
  for (let el = e.target as Node | null; el; el = el.parentNode) {
    const s = states.get(el as PointScope)
    if (s) s.marks = { ...s.marks, active: false }
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('mousedown', onDeactivate, true)
  document.addEventListener('copy', onDeactivate, true)
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      document.removeEventListener('mousedown', onDeactivate, true)
      document.removeEventListener('copy', onDeactivate, true)
    })
  }
}

/**
 * 只把光标**地址**挪过去,**不碰浏览器的活选区**。
 *
 * ⚠️ 这个"不碰"是 2026-09-04 用一支真 Electron 探针换来的,别随手改回 `placeAt`:
 *
 *    焦点在一个 `<input>` 里的时候,把文档选区搬到别的节点上,`document.activeElement`
 *    **一动不动**(所以看起来"焦点还在"),但那个输入框的**插入点没了** —— 之后每一记
 *    按键都被安静地丢掉,直到有人给它 `setSelectionRange`。
 *    空白页上量的:焦点在框里 → 把选区搬到别处 → 打 'a''b',value 恒为 `""`;补一记
 *    `setSelectionRange` 之后再打 'c',value 变成 `"c"`。焦点这一路上一次都没动过。
 *    真应用里那一头由 `e2e/findbar-probe.mjs` 的 F2/F3 常驻守着。
 *
 *    ⌘F 的查找栏栽的就是这个:打第一个字 → 防抖 120ms → runChatFind → placeAt →
 *    restore 把选区搬进对话记录 ⇒ **第二个字再也打不进去**。用户报的原话是"输入一个
 *    字母后立即失焦",而焦点其实一直在框里 —— 这也是为什么第一版没往这儿想。
 *
 * 谁该用哪个:**这块区域自己拿着焦点**时用 `placeAt`(isearch、⌥M j c —— 那时选区就该
 * 摆过来,后面的 `Selection.modify` 全靠它);**焦点在别处的输入框里**、这里只是要记下
 * 「等会儿光标从哪儿接着走」时用这一个(⌘F 的查找栏)。
 *
 * 少的那一半不会丢:`runPointCommand` / `regionText` 每次动手之前都自己先 `restore` 一遍
 * (它们本来就必须这么做 —— 上一帧的重渲染会把选区指向的文本节点换掉)。而自绘的光标、
 * 「在不在视野里」、滚动这三件事读的都是**地址**,压根不经过活选区。
 */
export function setPoint(scope: PointScope, addr: PointAddr): void {
  const s = stateOf(scope)
  s.point = addr
  s.marks = { ...s.marks, active: false }
}

/** 把光标放到某一格的开头 —— 「跳进这块区域」时用(⌥M j c 那条路)。 */
export function placeAt(scope: PointScope, addr: PointAddr): void {
  setPoint(scope, addr)
  restore(scope)
}

/**
 * 搜索落定:光标从 `from` 到了 `to`。`from` 记进 mark 的历史,`⌃U ⌃⎵` 回得来;出发时正选着
 * (`selecting`)就不记,接着选到这儿 —— mark 是那段的另一头。
 */
export function landPoint(scope: PointScope, to: PointAddr, from: PointAddr | null, selecting = false): void {
  setPoint(scope, to)
  const s = stateOf(scope)
  if (selecting) s.marks = { ...s.marks, active: true }
  else if (from && (from.row !== to.row || from.offset !== to.offset)) s.marks = pushMark(s.marks, from)
  restore(scope)
}

/** 画出来的那些格里,第一格 / 最后一格的地址。 */
function edgeAddr(scope: PointScope, which: 'first' | 'last'): PointAddr | null {
  const rows = scope.querySelectorAll<HTMLElement>(ROW_SEL)
  const el = which === 'first' ? rows[0] : rows[rows.length - 1]
  const id = el?.getAttribute('data-row')
  if (!id) return null
  return { row: id, offset: which === 'first' ? 0 : textEnd(el) }
}

/** `⌃U n ⌥<` / `⌥>`:`count` 格里离头(尾)十分之 n 的是第几格。对话里按格数算,不按字数。 */
function tenthRow(count: number, n: number, end: boolean): number {
  const d = Math.floor((count * n) / 10)
  return Math.min(count - 1, Math.max(0, end ? count - d : d))
}

/**
 * 把浏览器的选区**摆回**我们记着的那个位置。
 *
 * 这是整个模块的心脏:每一次要动光标之前先调它,因为上一帧的重渲染很可能已经把
 * 活选区连同它指向的文本节点一起换掉了。有 mark 时摆成 anchor=mark / focus=point,
 * 这样接下来的 `modify('extend', …)` 是从 mark 那头量起的 —— 和 emacs 一致。
 *
 * 浏览器记着的那一列也就此作废。先清掉再摆是为了这个:摆在一模一样的位置上它当没摆过,不会忘。
 *
 * `alone` = 只摆光标,选着的那段先不拉出来(见 step)。
 */
function restore(scope: PointScope, alone = false): boolean {
  const s = stateOf(scope)
  const sel = window.getSelection()
  if (!sel || !s.point) return false
  // 一个字都没有的那一格(只有一张图):停在它前头,不然跳到它上面之后哪条命令都走不动。
  const place = (a: PointAddr, at: { node: Node; offset: number } | null): { node: Node; offset: number } | null => {
    const row = findRow(scope, a.row)
    return at ?? (row && { node: row, offset: 0 })
  }
  const mark = alone ? null : activeMark(s)
  // 标记那一格滚远了,长对话会把它卸掉:请人画回来,不然选着的那段就断成光标这一头,复制的也是。
  if (mark && !findRow(scope, mark.row)) mounters.get(scope)?.mount(scope, mark.row, () => {})
  const side = sideOf(scope)
  const p = place(s.point, side)
  if (!p) return false
  const m = mark ? place(mark, domOf(mark, scope)) : null
  const put = (): void => {
    sel.removeAllRanges()
    if (m) sel.setBaseAndExtent(m.node, m.offset, p.node, p.offset)
    else {
      const r = document.createRange()
      r.setStart(p.node, p.offset)
      r.collapse(true)
      sel.addRange(r)
    }
  }
  try {
    put()
    // 摆上去的光标在软换行处一律算下一行开头。要它算这一行末尾,只有退一格再「到行尾」这一条路。
    if (side?.hangs && !m) {
      sel.modify('move', 'backward', 'character')
      sel.modify('move', 'forward', 'lineboundary')
      if (sel.focusNode !== p.node || sel.focusOffset !== p.offset) put()
    }
    return true
    // 选区 API 对着一个刚被换掉的节点会抛(IndexSizeError)。抛了就当"这一记没走成" ——
    // 下一次按键会重来一遍,而那时 DOM 已经稳定了。绝不能让它冒到 React 的事件处理里去。
  } catch {
    return false
  }
}

const sameAddr = (a: PointAddr | null, b: PointAddr | null): boolean => a?.row === b?.row && a?.offset === b?.offset

/** 活选区还好好地在我们记着的那个位置上吗(两头都对得上)。 */
function inPlace(scope: PointScope): boolean {
  const s = stateOf(scope)
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || !scope.contains(sel.focusNode)) return false
  const mark = activeMark(s)
  return (
    sameAddr(addrOf(sel.focusNode, sel.focusOffset), s.point) &&
    (mark ? sameAddr(addrOf(sel.anchorNode, sel.anchorOffset), mark) : sel.isCollapsed)
  )
}

/** 把活选区的落点读回成地址(移动之后调)。 */
function readBack(scope: PointScope): void {
  const s = stateOf(scope)
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0) return
  // `focusNode` 而不是 range.start:扩选区时"光标"在 focus 那一头,而 start 是靠前的那一头。
  const addr = addrOf(sel.focusNode, sel.focusOffset)
  if (addr) s.point = addr
}

type Dir = 'forward' | 'backward'
type Gran = 'character' | 'line' | 'lineboundary' | 'documentboundary'

/**
 * 走到行 / 段 / 全文的**边界**去吗。选着一段再走到边界,Mac 上的浏览器只肯把那段往外撑,撑哪头看方向
 * (NSTextView 的规矩):mark 在行中间、⌃E 之后再 ⌃A,选中的是整行,mark 丢了。Linux 上没有这回事。
 * 所以这几种一律先收成光标、走完再接回 mark。
 */
export const isBoundary = (unit: string): boolean => unit.endsWith('boundary')

/**
 * 选着一段上下走,停在 mark 上了。要么本来就该停这儿,要么真落点在 mark 另一边 —— Mac 上的浏览器不肯
 * 一步跨过去,先在 mark 上停一下(同上,也是 NSTextView 的规矩)。所以往回走一行、再走过来,停下的才算数。
 *
 * 选着的那段由调用方接回来。
 *
 * ⚠️ 别图省事把光标摆回出发的地方再走:一摆,浏览器记着的那一列就没了。列一没,本来就该停在 mark 上的
 *    那一下(放了 mark 往下走、经过一行短的再走回来)会停到别的列去。
 */
export function crossMark(
  dir: Dir,
  on: {
    /** 只拿光标走一行。 */
    go: (dir: Dir) => void
    /** 光标在出发的地方吗。 */
    home: () => boolean
    /** 光标走到头了吗(全文最前 / 最后)。 */
    edge: () => boolean
    /** 光标摆回 mark 上。 */
    stay: () => void
  }
): void {
  on.go(dir === 'forward' ? 'backward' : 'forward')
  const end = on.edge()
  // 没回到出发的地方,就是它和 mark 在同一行,这一下走过头了。
  if (!on.home()) on.go(dir)
  if (on.home()) on.go(dir)
  // 出发的那行再往外没有行了,刚才只是走到头:再走过来就已经是真落点。别的回不去的地方(并排的格子、
  // 代码块旁边,上下走不是来回对称的)不猜:停在 mark 上,再按一下照样过去。
  else if (!end) on.stay()
}

/**
 * 停在一个里头没有字的元素上了。她每个气泡前面那颗圆点就是:浏览器把它当一站,而地址只记得住字,
 * 光标画出来是那一格的开头 —— 看着像列丢了,还得多按一下才走。所以不算一站,接着走。
 */
const onBlank = (sel: Selection): boolean => sel.focusNode?.nodeType === 1 && !sel.focusNode.textContent

/** 从 `from` 往 `dir` 那边,第一段停得进去的字。 */
function textBeyond(scope: PointScope, from: Node, dir: 'forward' | 'backward'): Text | null {
  const w = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT)
  w.currentNode = from
  for (;;) {
    const t = (dir === 'forward' ? w.nextNode() : w.previousNode()) as Text | null
    if (!t || (t.data.trim() && selectable(t))) return t
  }
}

/**
 * 光标踩在画出来的最后一格上、外头还有没画的(长对话只画眼前这一截):先把那边画出来。等走出去了
 * 再画就晚了 —— 那时选区得摆回来,列就忘了。
 */
function drawBeyond(scope: PointScope, dir: 'forward' | 'backward', still: boolean): void {
  const src = mounters.get(scope)
  const ids = src?.rows?.()
  if (!src?.more || !ids) return
  const rows = scope.querySelectorAll(ROW_SEL)
  const [edge, last] = dir === 'forward' ? [rows[rows.length - 1], ids[ids.length - 1]] : [rows[0], ids[0]]
  if (!edge?.contains(window.getSelection()!.focusNode) || edge.getAttribute('data-row') === last) return
  if (!still) scrollPointIntoView(scope)
  drawHere(scope)
}

/** 把眼前这一截当场画出来。收进垫片里的那几格,高度没量过的是估的,一换就差一截:光标在屏上按着不动。 */
function drawHere(scope: PointScope): void {
  const more = mounters.get(scope)?.more
  if (!more) return
  const was = caretBox(scope)?.y
  more()
  const y = caretBox(scope)?.y
  if (was !== undefined && y !== undefined) scrollByRendered(scrollerOf(scope), y - was)
}

/**
 * 正选着、光标又停在软换行处(同一个地址两处画法,见 sidesOf)。这时浏览器不听归属:光标在选区后头它
 * 一律当上一行末尾,⌃E 走不动、⌃A 掉到上一行去;在前头时 ⌃P 漏走一行、⌃N 原地不动。
 */
function torn(scope: PointScope): boolean {
  const s = stateOf(scope)
  const at = s.point && activeMark(s) && sidesOf(s.point, scope)
  return !!at && !!at.sides[1] && !at.apart
}

/**
 * 走一步。有 mark 时用 extend(扩选区),否则 move。
 *
 * `still` = 视口归调用方管,这儿别去挪它。
 */
function step(scope: PointScope, dir: Dir, gran: Gran, n: number, still = false): void {
  const s = stateOf(scope)
  const sel = window.getSelection()
  if (!sel) return
  const go = (alter: 'move' | 'extend', way: Dir): void => {
    sel.modify(alter, way, gran)
    for (let stuck = 0; onBlank(sel) && stuck < 4; ) {
      const [was, at] = [sel.focusNode, sel.focusOffset]
      sel.modify(alter, way, gran)
      stuck = sel.focusNode === was && sel.focusOffset === at ? stuck + 1 : 0
    }
  }
  for (let i = 0; i < n; i++) {
    drawBeyond(scope, dir, still)
    // 只拿光标走这一步,走完再把选着的那段拉回来(到边界的那几种见 isBoundary)。左右走不看归属,用不着。
    const alone = gran !== 'character' && (isBoundary(gran) ? hasMark(scope) : torn(scope)) && restore(scope, true)
    const alter = hasMark(scope) && !alone ? 'extend' : 'move'
    const y = gran === 'line' ? caretBox(scope)?.y : undefined
    const lit = !sel.isCollapsed
    let [node, off] = [sel.focusNode, sel.focusOffset]
    go(alter, dir)
    const met = alter === 'extend' && gran === 'line' && lit && sel.isCollapsed
    if (met) {
      const [at, to] = [sel.focusNode, sel.focusOffset]
      crossMark(dir, {
        go: (way) => {
          go('move', way)
          if (!scope.contains(sel.focusNode)) restore(scope, true) // 走到这块区域外头去了
        },
        // 上一格的末尾和这一格的开头是同一个地址(见 sidesOf),得连是不是同一段字一起认。
        home: () =>
          sameAddr(addrOf(sel.focusNode, sel.focusOffset), s.point) &&
          (sel.focusNode === node || !sidesOf(s.point!, scope)?.apart),
        edge: () => false, // 走到头就出了这块区域,上面已经摆回出发的地方了
        stay: () => sel.collapse(at, to)
      })
    }
    const out = !scope.contains(sel.focusNode)
    if (out || onBlank(sel)) {
      // 一张图的前后在它那儿算好几站,报出来却是同一个位置;正选着时干脆迈不过去。自己找下一处字。
      // 再没有字了、或者走到这块区域外头去了,就退回原地。
      const t = out ? null : textBeyond(scope, sel.focusNode!, dir)
      if (t) [node, off] = [t, dir === 'forward' ? 0 : t.data.length]
      if (node && alter === 'extend' && !met) sel.extend(node, off)
      else sel.collapse(node, off)
    }
    readBack(scope)
    noteSide(scope, dir, gran, y)
    if (alone || (met && !inPlace(scope))) restore(scope)
  }
}

/**
 * 走完一步,停下的这一处有两种画法时(见 sidesOf)记下是哪一种。浏览器心里有数,可它不往外说,
 * 只能照它的规矩推(e2e/point-probe.mjs 的 ⑬ 量过):⌃E 停在行尾;左右走停在下一行开头;上下走
 * 只挪一行,所以是离出发那一行(`y`)近的那处。
 */
function noteSide(scope: PointScope, dir: 'forward' | 'backward', gran: Gran, y: number | undefined): void {
  const s = stateOf(scope)
  const at = s.point && sidesOf(s.point, scope)
  if (!at || !at.sides[1]) return
  const [tail, head] = at.sides
  const beyond = (e: Side): boolean =>
    !!e.rect && y !== undefined && (dir === 'forward' ? e.rect.top - y : y - e.rect.top) > e.rect.height / 2
  const isTail = at.apart
    ? window.getSelection()!.focusNode === tail.node
    : gran === 'line'
      ? dir === 'forward' ? beyond(tail) : !beyond(head)
      : gran === 'lineboundary' && dir === 'forward'
  s.tail = isTail ? s.point : null
}

/** 这段文字排在哪个盒子里(行内元素不算盒子)。盒子一换,屏幕上就是断开的。 */
export function boxOf(t: Node): Element | null {
  let el = t.parentElement
  while (el && getComputedStyle(el).display === 'inline') el = el.parentElement
  return el
}

/**
 * 从一格的第 `from` 个字往 `dir` 走一个词,给新的偏移;这一格那个方向没有词了给 null。
 *
 * 不用 `Selection.modify` 的 'word' 粒度:那是系统的分词(「今天」「天气」各算一个,标点也算
 * 一个),和输入框、编辑器里的 ⌥F 不是同一个「词」。词界走共用的 `wordEdge`,这里只管把字
 * 从 DOM 里接出来,接到够一个词为止。要小心两处:
 *   · 两段话在 DOM 里可以紧挨着(单元格、列表项),中间垫一个换行,不然两个词粘成一个;
 *   · 不上屏的、不让选的(收起的卡片、代码行号)拿空白占位 —— 光标不该停进看不见的地方。
 */
function wordInRow(row: HTMLElement, from: number, dir: 'forward' | 'backward'): number | null {
  const fwd = dir === 'forward'
  let text = ''
  const pads: number[] = [] // 垫的那几个换行离光标多远 —— 换算回真实偏移时要扣掉
  const add = (s: string): void => void (text = fwd ? text + s : s + text)
  const pad = (): void => {
    pads.push(text.length)
    add('\n')
  }
  const found = (): number | null => {
    const to = wordEdge(text, fwd ? 0 : text.length, dir)
    const n = fwd ? to : text.length - to
    if (n === text.length) return null // 走到头了:没有词,或者这个词还没接完
    const real = n - pads.filter((p) => p < n).length
    return fwd ? from + real : from - real
  }
  let start = 0
  const parts = textNodes(row).map((t) => ({ t, cut: from - ((start += t.data.length) - t.data.length) }))
  if (!fwd) parts.reverse()
  let box: Element | null = null
  for (const { t, cut } of parts) {
    const s = fwd ? t.data.slice(Math.max(0, cut)) : t.data.slice(0, Math.max(0, cut))
    if (!s) continue
    const mine = boxOf(t)
    if (text && mine !== box) pad()
    box = mine
    const shown = selectable(t)
    add(shown ? s : ' '.repeat(s.length))
    const to = shown ? found() : null
    if (to !== null) return to
  }
  pad()
  return found()
}

/** ⌥F / ⌥B:这一格没有词了就接着看下一格,一直没有就停在头 / 尾(同 emacs 的 forward-word)。 */
function stepWord(scope: PointScope, dir: 'forward' | 'backward'): void {
  const s = stateOf(scope)
  const rows = [...scope.querySelectorAll<HTMLElement>(ROW_SEL)]
  if (dir === 'backward') rows.reverse()
  const here = rows.findIndex((r) => r.getAttribute('data-row') === s.point?.row)
  for (const row of rows.slice(Math.max(0, here))) {
    const id = row.getAttribute('data-row')
    if (!id) continue
    const from = id === s.point?.row ? s.point.offset : dir === 'forward' ? 0 : (row.textContent ?? '').length
    const to = wordInRow(row, from, dir)
    if (to === null) continue
    s.point = { row: id, offset: to }
    // 往前走停在一个词的后头:它正好是这一格的最后一个词时,别画到下一格去。
    if (dir === 'forward' && sidesOf(s.point, scope)?.apart) s.tail = s.point
    restore(scope)
    return
  }
  s.point = edgeAddr(scope, dir === 'forward' ? 'last' : 'first') ?? s.point
  restore(scope)
}

// ─────────────────────────────────────────────────────────────────────────────
// 命令执行器
// ─────────────────────────────────────────────────────────────────────────────

/** 隔得远的那几格可能没画出来(对话太长时只画眼前这一截)—— 请谁把它画出来,由那块区域自己登记。 */
type RowMounter = (scope: PointScope, row: string, done: () => void) => void
interface RowSource {
  /** 一共有哪几格,没画出来的也算。null = 全都画着,看页面就行。 */
  rows?: () => readonly string[] | null
  /** 视口刚挪过:把眼前这一截当场画出来,不等下一帧。 */
  more?: () => void
  /** 光标到最上 / 最下了:视口停在哪、要不要接着跟新内容,归那块区域自己定。 */
  atEdge?: (end: boolean) => void
  /** 「这一条」是哪一条。点过一条之后可能不是光标那条,由那块区域自己说。null = 哪儿都没停过。 */
  current?: () => string | null
}
const mounters = new WeakMap<PointScope, RowSource & { mount: RowMounter }>()

export function setRowMounter(scope: PointScope, mount: RowMounter, source: RowSource = {}): void {
  mounters.set(scope, { mount, ...source })
}

/** 这块区域一共有哪几格,从上到下。 */
function rowIds(scope: PointScope): readonly string[] {
  const all = mounters.get(scope)?.rows?.()
  return all ?? [...scope.querySelectorAll(ROW_SEL)].flatMap((el) => el.getAttribute('data-row') || [])
}

/**
 * 那一格画出来了再 `land`;怎么都画不出来给 null。
 *
 * ⚠️ 光标不能先过去等:它指着一格不存在的地方时,每一条命令都摆不回选区,键盘就像死了一样。
 *    等的这会儿光标又被挪过,就是人已经改了主意 —— 那一趟作废。
 */
export function whenMounted(scope: PointScope, id: string, land: (row: HTMLElement | null) => void): void {
  const row = findRow(scope, id)
  const mount = mounters.get(scope)?.mount
  if (row || !mount) return land(row)
  const s = stateOf(scope)
  const from = s.point
  mount(scope, id, () => {
    if (s.point === from) land(findRow(scope, id))
  })
}

/** 按 `step` 办:换上新的 mark 状态,要跳就跳过去,有话就说。 */
function settleMark(scope: PointScope, { marks, jump, say }: MarkStep<PointAddr>): void {
  const s = stateOf(scope)
  s.marks = marks
  if (jump) breakStreak() // 理由见 breakStreak
  const land = (): void => {
    restore(scope)
    scrollPointIntoView(scope)
    if (say) message(say)
  }
  if (!jump) return land()
  whenMounted(scope, jump.row, (row) => {
    if (!row) {
      s.marks = { ...marks, active: false }
      message('那个标记所在的那一条已经不在了')
      return
    }
    s.point = jump
    land()
  })
}

/**
 * 刚跑过这几条、选区又还在原地的话,下一条接着走就**不重摆选区**:上下走要保住的那一列只有浏览器
 * 记着,一重摆就丢(e2e/point-probe.mjs 的 ⑪),过一行短的就回不到原来那一列。
 * 该忘的时候它自己会忘:左右一挪列就作废。别的命令(⌃⎵、⌃L、保存)不经过它,所以只认这几条。
 */
const KEEPS_SEL: ReadonlySet<string> = new Set([
  'forward-char',
  'backward-char',
  'next-line',
  'previous-line',
  'beginning-of-line',
  'end-of-line'
])

/**
 * 在只读正文里执行一条 emacs 光标命令。返回**有没有处理** —— false 时调用方
 * 不要 preventDefault,让这一记按它原本的意思走(和主进程 routeShortcut 的纪律一致)。
 *
 * ⚠️ 光标还没落下时(刚跳进这块区域),除了「到最上/最下」以外一律先落一个光标再走 ——
 * 否则第一记 ⌃N 什么都不会发生,而那看起来就是"这个键不好使"。
 *
 * `given` 是 ⌃U 的参数,只有自己认参数的那几条看(见 emacs-keys.ts 的 COUNTS_ITSELF),
 * 「走 n 遍」由分发器循环。
 */
export function runPointCommand(cmd: EmacsPointAction, scope: PointScope, given: Given = null): boolean {
  const arg = toArg(given)
  const s = stateOf(scope)
  const walking = lastWas(KEEPS_SEL, scope)
  const streak = streakOf(cmd, scope)
  const toEdge = cmd === 'beginning-of-buffer' || cmd === 'end-of-buffer'
  if (cmd === 'move-to-window-line-top-bottom') return toWindowLine(scope, arg, streak)
  // 选「这一条」的两条命令,选的得和 `w` 复制的是同一条:点过别的一条就先把光标落过去。
  if ((cmd === 'mark-paragraph' || cmd === 'mark-whole-buffer') && !activeMark(s)) {
    const row = mounters.get(scope)?.current?.()
    if (row && row !== s.point?.row) s.point = { row, offset: 0 }
  }
  // 光标那一格不在页面上:用滚轮翻远了,长对话会把它卸掉 —— 先请人画回来;整条都没了(回退、压缩)
  // 就当没有光标。到头到尾的那两条不从光标算起,用不着它。
  if (s.point && !findRow(scope, s.point.row)) {
    if (!rowIds(scope).includes(s.point.row)) s.point = null
    else if (!toEdge) {
      mounters.get(scope)?.mount(scope, s.point.row, () => {})
      if (!findRow(scope, s.point.row)) {
        message('光标那一条还没画出来,再按一次试试')
        return true
      }
    }
  }
  if (!s.point) {
    // 对话是**从下往上**读的:没有光标时从最后一格起(同 .chat__log 原来那个气泡光标的取舍)。
    s.point = edgeAddr(scope, 'last')
    if (!s.point) return false
  }
  if (!toEdge && !(walking && inPlace(scope)) && !restore(scope)) return false

  switch (cmd) {
    case 'forward-char':
      step(scope, 'forward', 'character', 1)
      break
    case 'backward-char':
      step(scope, 'backward', 'character', 1)
      break
    case 'next-line':
      step(scope, 'forward', 'line', 1)
      break
    case 'previous-line':
      step(scope, 'backward', 'line', 1)
      break
    // `⌃U n ⌃A`:先往下走 n 行(负数往上),再到行首 / 行尾。和输入框一个走法(countedEdge)。
    case 'beginning-of-line':
    case 'end-of-line':
      if (arg.given) step(scope, arg.n > 0 ? 'forward' : 'backward', 'line', Math.abs(arg.n))
      step(scope, cmd === 'end-of-line' ? 'forward' : 'backward', 'lineboundary', 1)
      break
    case 'forward-word':
      stepWord(scope, 'forward')
      break
    case 'backward-word':
      stepWord(scope, 'backward')
      break
    case 'beginning-of-buffer':
    case 'end-of-buffer': {
      const end = cmd === 'end-of-buffer'
      const tenth = arg.given && !arg.bare
      const ids = rowIds(scope)
      const id = ids[tenth ? tenthRow(ids.length, arg.n, end) : end ? ids.length - 1 : 0]
      const from = s.point
      whenMounted(scope, id, (row) => {
        if (!row) return message(`没翻到${tenth ? '那一条' : end ? '末尾' : '开头'},再按一次试试`)
        // 一下跳出老远,出发的地方记进历史,`⌃U ⌃⎵` 回得来。正选着就不记:mark 是那段的另一头。
        if (!s.marks.active && !arg.bare) s.marks = pushMark(s.marks, from)
        s.point = { row: id, offset: end && !tenth ? textEnd(row) : 0 }
        restore(scope)
        if (!tenth) mounters.get(scope)?.atEdge?.(end)
        scrollPointIntoView(scope)
      })
      return true
    }
    // `M-{` / `M-}` —— 在对话记录里「一段」就是**一个气泡**。
    // 不用 'paragraph' 粒度:那走的是排版意义上的段落,一个长回答里有十几个,
    // 而人想的是"上一条 / 下一条"。这一条同时接住了 2026-08-12 定下的那个气泡光标。
    case 'forward-paragraph':
    case 'backward-paragraph': {
      const ids = rowIds(scope)
      const id = ids[ids.indexOf(s.point.row) + (cmd === 'forward-paragraph' ? 1 : -1)]
      if (!id) return true // 到头了 —— 算处理过(别让这一记漏下去变成别的动作)
      whenMounted(scope, id, (row) => {
        if (!row) return message('没翻到那一条,再按一次试试')
        s.point = { row: id, offset: 0 }
        restore(scope)
        scrollPointIntoView(scope)
      })
      return true
    }
    // `C-SPC`。各种按法落成什么,见 emacs/mark-ring.ts 的 pressSetMark。
    // `set-mark-alt`(⌃@)正常走不到这儿 —— emacsCommandFor 认出它时就解成了 set-mark。
    // 写成落穿而不是 `return false`:哪天有调用方绕过分发器直接传别名,它仍然是对的那件事。
    case 'set-mark':
    case 'set-mark-alt':
      settleMark(scope, pressSetMark(s.marks, s.point, arg, streak > 0))
      break
    // `C-x C-x` —— **mark 和 point 对调**,选中那段一个字不变,只是"哪一头会跟着动"换了。
    //
    // 不用自己摆选区,restore 早就替它把活干了:它按 mark→point 摆
    // `setBaseAndExtent`,而 `modify('extend', …)` 永远从 anchor 那头量起。换句话说
    // **"哪一头是活的"这件事整个由 mark/point 谁在哪儿决定** —— 交换两个字段就是交换两头。
    // 失活了的也换,换完重新激活:打过字之后想回去看刚才那段,按的就是这一记。
    case 'exchange-point-and-mark':
      settleMark(scope, swapMark(s.marks, s.point, arg))
      break
    // `C-x h` / `M-h`。对话里「一段」和「整个」都是**一个气泡**。光标在开头、mark 在末尾,接着 ⌥W
    // 就复制走;⌥H 连按,末尾那头一个气泡一个气泡地往下扩。负数反过来:往上选,光标在末尾。
    case 'mark-whole-buffer':
    case 'mark-paragraph': {
      const n = cmd === 'mark-paragraph' ? arg.n : 1
      if (n === 0) {
        message('参数是 0,什么都没选')
        return true
      }
      const back = n < 0
      const mark = activeMark(s)
      // 标记那一条被收走了(回退、压缩)就从光标这一条重新选。
      const grow = cmd === 'mark-paragraph' && mark && findRow(scope, mark.row) ? mark : null
      const from = (grow ?? s.point).row
      const end = textEnd(findRow(scope, from) ?? undefined)
      const full = grow !== null && (back ? grow.offset === 0 : grow.offset >= end)
      const hop = back ? n + 1 - (full ? 1 : 0) : n - 1 + (full ? 1 : 0)
      const ids = rowIds(scope)
      const here = ids.indexOf(from)
      const last = Math.min(ids.length - 1, Math.max(0, here + hop))
      if (full && last === here) {
        message(back ? '上面没有别的消息了' : '下面没有别的消息了')
        return true
      }
      // ⚠️ 先把光标这一条选上,再请人画要去的那一条:选着的时候整条对话都画出来,没选着就只挪窗口,
      //    光标这一条会被卸掉。
      if (!grow) {
        const edge = { row: from, offset: back ? 0 : end }
        s.marks = pushMark(cmd === 'mark-whole-buffer' ? pushMark(s.marks, s.point) : s.marks, edge, true)
        s.point = { row: from, offset: back ? end : 0 }
      }
      whenMounted(scope, ids[last], (row) => {
        if (row) s.marks = { ...s.marks, mark: { row: ids[last], offset: back ? 0 : textEnd(row) } }
        else message('没翻到那一条,再按一次试试')
        restore(scope)
        scrollPointIntoView(scope)
      })
      return true
    }
    // 对话记录里没有按句、按括号走(没登记这一层):一句可能断在表格、代码块、按钮之间,得先有一份摊平的正文。
    case 'forward-sentence':
    case 'backward-sentence':
    case 'forward-sexp':
    case 'backward-sexp':
    case 'forward-list':
    case 'backward-list':
    case 'backward-up-list':
    case 'down-list':
    case 'mark-sexp':
      return false
    case 'recenter': {
      // 这句话只在按键时说:⌘F 跳到命中也借 `recenter` 滚,那时没滚动不是谁的失败。
      const sc = scrollerOf(scope)
      const from = sc.scrollTop
      recenter(scope, arg, streak)
      if (sc.scrollTop === from) message(NOT_SCROLLED)
      return true // 不走下面那句「滚进视野」:停在哪儿这一条自己说了算
    }
    // `C-u` 走不到这儿 —— 分发器(renderer/emacs-keys.ts)在调本函数**之前**就把它接走了
    // (它不干活,只是进一个等待态)。这一支存在只为让 switch 保持穷尽:
    // 哪天有人把分发器那一支删了,TS 管不着,但这里返回 false 会让那一记原样放行,
    // 而不是被吞成一记空按。
    case 'universal-argument':
      return false
    default: {
      // 穷尽 switch:这一族里加了一条却忘了在这儿实现,TS 当场点名。
      const never: never = cmd
      return never
    }
  }
  scrollPointIntoView(scope)
  return true
}

/**
 * 真正会滚的那个祖先。
 *
 * ⚠️ **scope 自己往往不滚**:对话记录的 scope 是 `.chat__log`(一个 `display:flex` 的普通
 * 容器,没有 overflow),滚动条在它外面那层 `.chat__body`(`.pane__body` 的 `overflow:auto`)
 * 上。对着 scope 写 `scrollTop` 是**静默的空操作** —— 表现正是「⌃S 找到了下一个,视图一动
 * 不动」。所以往上找第一个真能滚的元素,量视野也用它的矩形(scope 的矩形是整篇内容的高度,
 * 拿它做「在不在视野里」的判断永远为真)。
 */
function scrollerOf(scope: PointScope): HTMLElement {
  for (let el: HTMLElement | null = scope; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && scrollsY(el)) return el
  }
  return scope
}

/** 真正会滚的那个祖先 —— swoop 要在开面板时记下它的 scrollTop,取消时原样还回去。 */
export function scrollerFor(scope: PointScope): HTMLElement {
  return scrollerOf(scope)
}

/**
 * 「屏幕上要挪 `deltaRendered` 个 px」⇒ 这块滚动容器的 scrollTop 该加多少。
 *
 * 下面四处滚动全是同一个形状:**位移由两个 `getBoundingClientRect()` 之差算出来**(渲染
 * 空间),而 `scrollTop` 是容器的**本地**空间。两者只在没有 CSS `zoom` 时恰好相等 ——
 * 对话气泡区双指轻点放大之后(`.chat__body` 上挂 `zoom: 1.5`,2026-09-09)差一个倍率:
 * 不除这一下,⌃S 跳一个命中会多滚 50%,表现是"命中滚过头了、还得自己往回拨"。
 * 整段坐标系背景在 render-zoom.ts 文件头。
 */
export function scrollByRendered(sc: HTMLElement, deltaRendered: number): void {
  sc.scrollTop += deltaRendered / renderZoomOf(sc)
}

/** 把光标那一行滚进视野(每次移动之后)。 */
function scrollPointIntoView(scope: PointScope): void {
  const box = sideOf(scope)?.rect
  if (!box || (box.height === 0 && box.width === 0)) return
  const sc = scrollerOf(scope)
  const view = sc.getBoundingClientRect()
  if (box.top >= view.top && box.bottom <= view.bottom) return
  scrollByRendered(sc, box.top < view.top ? box.top - view.top - 24 : box.bottom - view.bottom + 24)
}

/**
 * 翻一屏 —— 挪的是 **point**,不是滚动条。⌃V / ⌃⇧V 在对话记录里的落点(2026-09-20)。
 *
 * ── 为什么要有这个函数 ────────────────────────────────────────────────────
 * 在这之前,⌃V 走的是 emacs-scroll.ts 挂在 window 上那道监听,只 `scrollTop += 一屏`,
 * **碰都不碰 point**。于是翻下去几屏再按一记 ⌃N:`runPointCommand` 从老地方走一行,末尾
 * 的 `scrollPointIntoView` 把视口整个拽回去 —— 两条键各记着一份"当前在哪儿",而屏幕上
 * 只看得见其中一份。magit / helm / @候选列表是同一个 bug,同一天一起修的。
 *
 * ── 返回 false 的那一支是**特性**,不是兜底 ──────────────────────────────
 * 这块区域此刻没有 point(从没按过 ⌃N,只是在读)时返回 false,调用方**不要**拦这一记,
 * 让它照旧纯滚动。反过来做 —— 凭空落一个 point 再翻 —— 等于让"往下读一屏"这个最常用的
 * 动作凭空长出一根光标和一段随后能被 ⌃⎵ 扩成选区的状态,而人只是想往下看。
 * 还有两种也只滚:光标早被滚轮翻出去了(从它那儿翻会把人拽回老地方)、鼠标正拖选着一段
 * (一动光标那段就没了)。正选着(有 mark)的不算,那时翻屏就是多选一屏。
 *
 * ── 画面以滚的为准,光标跟着走到屏上原来那个高度 ──────────────────────────
 * 同代码编辑器那边的 ⌃V(他的 Emacs 开着 `scroll-preserve-screen-position`)。**不能按「一屏
 * 有几行」挪光标再去追它**:段与段之间的空、卡片、标题都不在行数里,一记能翻过去一屏半,
 * 中间那些人没看见。滚不满一屏(快到头了)时,差的那一截由光标自己走完。
 *
 * `span` 由调用方给(emacs-scroll.ts 的 `pageSpan`,和纯滚动那条路共用同一个定义,含那截
 * 刻意留下的重叠)。
 * ⚠️ `span` 是容器的**本地**空间,`caretBox` 给的是**渲染**空间(气泡区可能挂着 CSS
 *    `zoom`),要乘一下。整段坐标系背景见 render-zoom.ts。
 *
 * ⚠️ 有 mark 时 `step` 自己会走 `extend` —— 也就是 ⌃⎵ 之后按 ⌃V 是**选中一屏**。
 *    那正是 emacs 的行为,不用在这儿特判。
 *
 * 给了 `lines`(⌃U N)就只滚 N 行,行高取光标此刻那一行的。
 */
export function pagePoint(scope: PointScope, dir: 1 | -1, span: number, lines: number | null = null): boolean {
  const s = stateOf(scope)
  if (!s.point) return false
  if (!hasMark(scope) && (!pointVisible(scope) || window.getSelection()?.isCollapsed === false)) return false
  if (!restore(scope)) return false
  if (!pointVisible(scope)) scrollPointIntoView(scope) // 正选着、光标却在屏外:先回到它那儿
  const from = caretBox(scope)
  if (!from) return false
  breakStreak() // 翻屏也是一条命令,前面 ⌃N 记着的列到此为止
  const sc = scrollerOf(scope)
  const zoom = renderZoomOf(sc)
  const by = dir * (lines === null ? Math.max(0, span) * zoom : lines * from.h)
  const top = sc.scrollTop
  scrollByRendered(sc, by)
  const want = from.y + by - (sc.scrollTop - top) * zoom
  const way = by < 0 ? -1 : 1
  const view = sc.getBoundingClientRect()
  const sel = window.getSelection()
  for (let i = 0; i < 500; i++) {
    const at = caretBox(scope)
    // 到了原来那个高度、却被屏幕边切掉一半的(滚轮停在半行上就会),再走一行。停在那儿的话,收尾得把画面
    // 拉回来才露得全,而 ⌃U 2 ⌥V 一共才挪两行。
    const cut = !!at && (way > 0 ? at.y < view.top : at.y + at.h > view.bottom)
    if (at && !cut && (at.y - want) * way > -from.h / 2) break
    const [node, off] = [sel?.focusNode, sel?.focusOffset]
    step(scope, way > 0 ? 'forward' : 'backward', 'line', 1, true)
    // 前面没有字了。看选区不看地址:表格里这一格的末尾和下一格的开头是同一个地址。
    if (sel?.focusNode === node && sel?.focusOffset === off) break
  }
  // 当场画出来:按着空格不放、放宏时等不到下一帧,画不出来的那几格光标走不过去,会被落在后面。
  drawHere(scope)
  // 只在它露着一半时补齐。整个不在屏上是下面没有字了、或者隔着一张比屏幕还高的图,拉过去等于
  // 没翻或者跳过那张图。
  if (pointVisible(scope)) scrollPointIntoView(scope)
  // 立刻说一声,别等浏览器下一帧那个:理由同 emacs-scroll.ts 的 `pageBy`。
  if (sc.scrollTop !== top) sc.dispatchEvent(pageScrolled(way))
  return true
}

/**
 * 把光标那一行滚进视野 —— **给 isearch 用的对外口子**。
 *
 * `placeAt` 自己**不滚**(它服务的是「跳进这块区域」,那时滚动由调用方自己安排),
 * 而 isearch 每跳一个命中都必须滚过去,否则命中在屏幕外时表现是"按 ⌃S 什么都没发生"。
 */
export function revealPoint(scope: PointScope): void {
  scrollPointIntoView(scope)
}

/**
 * 把**某个元素**滚进视野 —— 命中落在裁切区里时的退路(见 reveal-fold.ts)。
 *
 * 和 `revealPoint` 是同一套算术,只是量的对象从"光标那一行"换成"挡住它的那张卡":
 * 那一行画不出来,而卡片画得出来,把人带到卡片是这一档唯一诚实的落点。
 *
 * ⚠️ **卡片本来就整个在眼前时它什么都不做,那是对的。** 这恰恰是最常见的场景(命中在
 *    卡片被裁掉的下半截),那时没有任何地方可滚 —— 反馈只能来自查找栏上那句「在折叠里」
 *    和卡片上的 `data-find-folded`。整段理由在 reveal-fold.ts 的文件头。
 */
export function revealElement(scope: PointScope, el: HTMLElement): void {
  const box = el.getBoundingClientRect()
  if (box.height === 0 && box.width === 0) return
  const sc = scrollerOf(scope)
  const view = sc.getBoundingClientRect()
  if (box.top >= view.top && box.bottom <= view.bottom) return
  scrollByRendered(sc, box.top < view.top ? box.top - view.top - 24 : box.bottom - view.bottom + 24)
}

/**
 * 把光标那一行滚到正中 —— **给 swoop 的预览用的对外口子**。
 *
 * 预览和 isearch 不一样:swoop 的候选面板贴在窗口下缘、遮住正文的下半截,而
 * `revealPoint` 只保证「进视野」—— 它算出来的「视野」是整个滚动容器,于是命中常常
 * 正好落在面板底下,表现是「选中了这一条,原文那边没动静」。居中就没这个问题。
 */
export function recenterPoint(scope: PointScope): void {
  recenter(scope)
}

/**
 * 把光标那一行滚到「**遮挡物上方**那块」的正中 —— swoop 的跟随预览用的就是这条。
 *
 * `recenterPoint` 居中到滚动容器的正中,而 swoop 的面板贴着窗口下缘占掉将近半屏 ——
 * 容器的正中往往就在面板底下,于是「选哪条,原文滚到哪条」这个**唯一卖点**当场失效
 * (选中了,人什么也没看见)。所以目标点要按去掉遮挡之后那块可视区算:
 *
 *     可视区 = [容器顶边, min(容器底边, 遮挡物顶边)]
 *
 * ⚠️ 收的是**遮挡物的顶边**(视口坐标),不是"面板多高"。面板是 `position:fixed` 贴窗口的,
 * 而滚动容器的底边未必就是窗口底边(下面还有状态栏)—— 拿高度去减会差出那一条的高度,
 * 而这种偏差只表现为"预览老是偏低一点",没人查得出来。
 *
 * 遮挡物把可视区压得比一行还矮(窗口被拖得很扁)时退回「进视野」:那时算出来的落点在容器
 * 上方,照着滚只会把人带到更远的地方。
 */
export function recenterPointAbove(scope: PointScope, obstructionTop: number): void {
  const box = sideOf(scope)?.rect
  if (!box) return
  const sc = scrollerOf(scope)
  const view = sc.getBoundingClientRect()
  const band = Math.min(view.bottom, obstructionTop) - view.top
  if (band < box.height + 24) {
    scrollPointIntoView(scope)
    return
  }
  scrollByRendered(sc, box.top - view.top - (band - box.height) / 2)
}

/**
 * 光标此刻**看得见**吗(它那一行落在真正会滚的那个祖先的可视区里)。
 *
 * 给 swoop 判「出发的地方到底是哪儿」用。这两个位置在本仓是会脱节的:点光标只有键盘操作
 * 才动,而人用滚轮翻页时它一动不动 —— 于是"我出发的地方"可能是屏幕上这一屏,也可能是几百
 * 行以外那个早就忘了的光标。判据只能是**看得见的那个才算**:Esc 之后被送回一个自己压根
 * 没在看的位置,和被搜索带走一样糟。
 */
export function pointVisible(scope: PointScope): boolean {
  const box = sideOf(scope)?.rect
  if (!box || (box.height === 0 && box.width === 0)) return false
  const view = scrollerOf(scope).getBoundingClientRect()
  return box.bottom > view.top && box.top < view.bottom
}

/**
 * 按 id 取一格 —— 给 swoop 用:它的候选来自**数据模型**,而"跳过去"那一步要在这一格
 * 渲染后的纯文本里把那一行找出来(见 swoop.ts 的 addrOfLine)。
 *
 * 走的是模块内那份 `findRow`,不是自己再拼一个选择器 —— 那条路上的两个坑(id 里带引号会
 * 抛 SyntaxError、jsdom 没有 CSS.escape)已经在上面解释过一遍,不该有第二份实现去踩。
 */
export function rowElement(scope: PointScope, id: string): HTMLElement | null {
  return findRow(scope, id)
}

/**
 * `C-l` —— 光标那一行滚到正中,接着按是最上、最下;`⌃U n` 是第 n 行。
 *
 * 最上面那一截被横条盖着,从它底下算起。让开多少不自己记一个数:正文那边已经有一份
 * (`.chat__section` 的 scroll-margin-top,点横条回到那一轮时就停在那儿)。
 */
function recenter(scope: PointScope, arg: Arg = NO_ARG, streak = 0): void {
  const box = sideOf(scope)?.rect
  // ⚠️ 0×0 也要挡掉,不能只判 `!box`(2026-09-04 补):光标落在**没参与布局**的内容里时
  //    (收着的 `<details>`、display:none 的祖先)矩形是全 0 的 DOMRect —— 它是真的,
  //    只是 `top` 是视口顶。照着它算居中会 `scrollTop += -view.top - view.height/2`,
  //    把人一路滚到对话最上面,而人按的是"跳到下一个命中"。
  //    `scrollPointIntoView` 早就有这道闸(它下面那句),这里当初漏了。
  if (!box || (box.height === 0 && box.width === 0)) return
  const { top, bottom } = windowOf(scope)
  scrollByRendered(scrollerOf(scope), box.top - top - recenterOffset(arg, streak, bottom - top, box.height))
}

/** 眼前这一截的上下沿(视口坐标)。最上面被横条盖着的那一截不算。 */
function windowOf(scope: PointScope): { top: number; bottom: number } {
  const sc = scrollerOf(scope) // 同 scrollPointIntoView:scope 自己常常不是那个滚的
  const view = sc.getBoundingClientRect()
  const section = pointRow(scope)?.closest('.chat__section')
  const covered = section ? (parseFloat(getComputedStyle(section).scrollMarginTop) || 0) * renderZoomOf(sc) : 0
  return { top: view.top + covered, bottom: view.bottom }
}

/** 眼前头一个看得见的字。 */
function firstInSight(scope: PointScope): PointAddr | null {
  const view = scrollerOf(scope).getBoundingClientRect()
  const seen = (r: DOMRect): boolean => r.bottom > view.top && r.top < view.bottom
  const r = document.createRange()
  for (const row of scope.querySelectorAll<HTMLElement>(ROW_SEL)) {
    if (!seen(row.getBoundingClientRect())) continue
    for (const t of textNodes(row)) {
      if (!t.data.trim() || !selectable(t)) continue
      r.selectNodeContents(t)
      if (![...r.getClientRects()].some(seen)) continue
      // 一段字可能比一屏还长:从头一个露出来的字起。
      let [hidden, shown] = [-1, t.data.length - 1]
      while (shown - hidden > 1) {
        const mid = (hidden + shown) >> 1
        r.setStart(t, mid)
        r.setEnd(t, mid + 1)
        if (r.getBoundingClientRect().bottom > view.top) shown = mid
        else hidden = mid
      }
      return addrOf(t, shown)
    }
  }
  return null
}

/**
 * `⌥R` —— 光标到眼前正中 / 最上 / 最下那一行(`⌃U n` 是第 n 行)的行首,画面不动。
 *
 * 一行一行走一遍再挑:哪儿算一行,和 ⌃N 是同一个说法。只露半截的不算。光标早被滚轮翻出去了就从
 * 眼前头一个字数起 —— 这个键问的是「眼前」,不该把画面拽回老地方。
 */
function toWindowLine(scope: PointScope, arg: Arg, streak: number): boolean {
  const s = stateOf(scope)
  const from = s.point && pointVisible(scope) ? s.point : firstInSight(scope)
  if (!from) {
    message('眼前没有字')
    return true
  }
  // 数的时候只拿光标走,选着的那段到了地方再接回来。
  const { marks } = s
  s.marks = { ...marks, active: false }
  s.point = from
  restore(scope)
  const { top, bottom } = windowOf(scope)
  const sel = window.getSelection()
  const hop = (dir: 'forward' | 'backward'): boolean => {
    const [node, off] = [sel?.focusNode, sel?.focusOffset]
    step(scope, dir, 'line', 1, true)
    return sel?.focusNode !== node || sel?.focusOffset !== off
  }
  for (let i = 0; i < 500 && (caretBox(scope)?.y ?? top) >= top - 1 && hop('backward'); i++);
  const lines: { point: PointAddr | null; tail: PointAddr | null; y: number; h: number }[] = []
  for (let i = 0; i < 500; i++) {
    const box = caretBox(scope)
    if (box && box.y + box.h > bottom + 1) break
    // 表格一行里的几格高度一样,算一行。
    if (box && box.y >= Math.max(top - 1, (lines.at(-1)?.y ?? -Infinity) + 1)) lines.push({ point: s.point, tail: s.tail, ...box })
    if (!hop('forward')) break
  }
  // 正中按高度找,不按行数:段与段之间有空,标题、卡片也不是一样高。
  const middle = lines.findIndex((l) => l.y + l.h > (top + bottom) / 2)
  const to = lines.at(!arg.given && streak % 3 === 0 ? middle : windowRow(arg, streak, lines.length))
  if (!to) message('眼前没有一整行露出来的字')
  s.point = to?.point ?? from
  s.tail = to?.tail ?? null
  s.marks = marks
  if (restore(scope) && to) step(scope, 'backward', 'lineboundary', 1, true)
  return true
}

/**
 * 光标此刻画在屏幕的哪儿(视口坐标)。画不出来时给 null。
 *
 * 只读内容里浏览器**不画插入符**,所以这块由 point-caret.tsx 自己画 —— 这个函数是它
 * 唯一的输入。探针 ⑨ 量过:折叠 Range 在这一版 Chromium 上有可用的 client rect。
 */
export function caretBox(scope: PointScope): { x: number; y: number; h: number } | null {
  const rect = sideOf(scope)?.rect
  if (!rect || rect.height === 0) return null
  return { x: rect.left, y: rect.top, h: rect.height }
}

/** 区域里选中的那段文字(没设 mark 就是空串)。`M-w` 复制的就是它。 */
export function regionText(scope: PointScope): string {
  const s = stateOf(scope)
  if (!s.marks.active || !s.point) return ''
  // 直接读活选区:restore 已经把它摆成 anchor=mark / focus=point 了,而浏览器给的
  // `toString()` 会正确处理跨元素、跨气泡的情况 —— 自己按地址切文本做不到这一点
  // (中间那些 markdown 元素的换行、代码块的缩进都在 DOM 结构里,不在纯文本偏移里)。
  restore(scope)
  return window.getSelection()?.toString() ?? ''
}

/** 光标到行尾那段(行尾 = ⌃E 停的地方)。`M-w` 没选中时复制它;光标没落下过是空串。 */
export function restOfLine(scope: PointScope): string {
  const sel = window.getSelection()
  if (!sel || !restore(scope)) return ''
  sel.modify('extend', 'forward', 'lineboundary')
  const text = sel.toString()
  restore(scope)
  return text
}

/** 区域的两头(给"这一段在哪儿"这类需要地址的调用方)。 */
export function regionBounds(scope: PointScope): { from: PointAddr; to: PointAddr } | null {
  const s = stateOf(scope)
  const mark = activeMark(s)
  if (!mark || !s.point) return null
  return before(mark, s.point, scope) ? { from: mark, to: s.point } : { from: s.point, to: mark }
}

// ─────────────────────────────────────────────────────────────────────────────
// 输入框(textarea / input)上的同一批命令
// ─────────────────────────────────────────────────────────────────────────────
//
// 和上面那套是**同一批命令的第二个实现**,刻意放在同一个文件里:两处一旦走散
// (比如「行首」在一边是视觉行、另一边是逻辑行),表现是"同一个键在输入框里和在对话里
// 不一样",而那种事翻两个文件是发现不了的。
//
// ⚠️ **这里只实现 macOS 的 Chromium 不管的那些。**
//    ⌃F ⌃B ⌃N ⌃P ⌃A ⌃E ⌃D ⌃K 在 mac 的文本框里是**系统级**的 emacs 绑定,浏览器自己
//    就做了。我们再做一遍 = 一记按键走两格。主进程那边它们走 renderer-local、不 preventDefault,
//    所以原样落给浏览器 —— 这正是我们要的。
//    两处例外:
//    · **mark 激活着,或者带了 ⌃U 参数**的 ⌃F ⌃B ⌃N ⌃P ⌃A ⌃E(见下面 EXTEND_WHEN_MARKED)。
//      浏览器两样都不知道:原生 ⌃F 只会收起选区再挪一格,`⌃U 5 ⌃N` 也只走一行。
//    · **行首有缩进时**的 ⌃A(见下面 homeOf):先停在第一个字前面,原生只会去行首。
const TEXTAREA_HANDLED: ReadonlySet<string> = new Set([
  'forward-word',
  'backward-word',
  'forward-sentence',
  'backward-sentence',
  'forward-sexp',
  'backward-sexp',
  'forward-list',
  'backward-list',
  'backward-up-list',
  'down-list',
  'beginning-of-buffer',
  'end-of-buffer',
  'forward-paragraph',
  'backward-paragraph',
  'mark-paragraph',
  'mark-sexp',
  'mark-whole-buffer',
  'set-mark',
  // `C-x C-x`。**Chromium 完全没有这一条** —— 它的 mac secondary 绑定表里没有对应项,
  // 而且它压根不知道我们这个 mark(那是 text-mark.ts 里的东西,不是浏览器的选区锚点)。
  'exchange-point-and-mark',
  'recenter',
  'move-to-window-line-top-bottom'
])

/**
 * ⌃ 那半边的六条:平时归浏览器,**mark 激活着、或者带了 ⌃U 参数时**接管,交给
 * `Selection.modify`。
 *
 * 为什么用 `Selection.modify` 而不是自己按偏移算:⌃N/⌃P 是**视觉行**(软换行之后的行),
 * 拿 `\n` 算出来的和原生走的不是一回事;Blink 的 modify 对拿着焦点的 textarea
 * 按原生同一套规则走,还保住上下移动的目标列(2026-11-22 本机 Electron 实测:118px 宽的
 * 软换行 textarea 里 extend line 两次 = [2,12]→[2,22],列不漂;反向选区里 extend 锚点不动)。
 *
 * ⌃A/⌃E 取 `paragraphboundary`(= 逻辑行):mac 标准键位表里 ^A/^E 是
 * `moveToBeginningOfParagraph:` / `moveToEndOfParagraph:`,要和不接管时的落点一致。
 * ⚠️ jsdom 没有 `Selection.modify` —— 那时返回 false 原样放行,单测里得自己桩一个。
 * 备注编辑器(editor/mdx-emacs-kill.ts)也照这张表走。
 */
export const EXTEND_WHEN_MARKED: Readonly<Partial<Record<EmacsPointAction, readonly ['forward' | 'backward', string]>>> = {
  'forward-char': ['forward', 'character'],
  'backward-char': ['backward', 'character'],
  'next-line': ['forward', 'line'],
  'previous-line': ['backward', 'line'],
  'beginning-of-line': ['backward', 'paragraphboundary'],
  'end-of-line': ['forward', 'paragraphboundary']
}

type Field = HTMLTextAreaElement | HTMLInputElement

/** 按 `EXTEND_WHEN_MARKED` 走一步。mark 激活着就把选区从 mark 往那边拉,否则只挪光标。 */
function walk(el: Field, [dir, unit]: readonly ['forward' | 'backward', string]): boolean {
  const sel = window.getSelection()
  // lib.dom 把 modify 写成必有,但 jsdom 实际没有 —— 运行时判一次,别信类型。
  if (!sel || typeof sel.modify !== 'function' || document.activeElement !== el) return false
  const m = fieldMarks(el)
  // ⚠️ 只在选区和 mark **对不上**时才重摆:setSelectionRange 会把浏览器记着的上下移动目标列
  //    清掉,每一记都重摆的话,连按 ⌃N 穿过一行短行之后列就漂了。
  const anchor = (el.selectionDirection === 'backward' ? el.selectionEnd : el.selectionStart) ?? 0
  const from = fieldPoint(el)
  const alone = m.active && isBoundary(unit)
  if (alone) el.setSelectionRange(from, from)
  else if (anchor !== (m.active ? m.mark : from)) placeField(el, m, from)
  sel.modify(m.active && !alone ? 'extend' : 'move', dir, unit)
  if (m.active && unit === 'line' && from !== m.mark && fieldPoint(el) === m.mark)
    crossMark(dir, {
      go: (way) => sel.modify('move', way, 'line'),
      home: () => fieldPoint(el) === from,
      edge: () => [0, el.value.length].includes(fieldPoint(el)),
      stay: () => el.setSelectionRange(m.mark, m.mark)
    })
  // 只拿光标走的,把选着的那段接回来。
  if (m.active && el.selectionStart === el.selectionEnd && fieldPoint(el) !== m.mark) placeField(el, m, fieldPoint(el))
  return true
}

/**
 * 不是按键来的(M-x、宏重放),又没在选:上面那六条平时由浏览器接,这儿替它走一步。
 * ⚠️ 按键那条路别调 —— 浏览器自己也会走,一记就成了两格。
 */
export function stepInField(cmd: string, el: Field): boolean {
  const way = EXTEND_WHEN_MARKED[cmd as EmacsPointAction]
  return !!way && walk(el, way)
}

/** 选区里**光标那一头** —— 往回选的时候它在开头。没有选区时两头是一处。 */
export { fieldPoint as activeEnd }

/** 光标放到 `to`。正选着的话,选区从 mark 拉到那儿。 */
export function pointTo(el: Field, to: number): void {
  placeField(el, fieldMarks(el), to)
  revealField(el, to)
}

/** 光标摆到 `to`;mark 激活着就把它到 mark 那一段选上。 */
function placeField(el: Field, m: Marks<number>, to: number): void {
  const mark = m.active && m.mark !== null ? m.mark : to
  el.setSelectionRange(Math.min(mark, to), Math.max(mark, to), to < mark ? 'backward' : 'forward')
}

/** 搜索落定(同 landPoint)。`to` 就是 `from` 时只把光标摆回去。 */
export function landField(el: Field, to: number, from: number): void {
  const m = fieldMarks(el)
  if (!m.active && from !== to) pushFieldMark(el, from)
  placeField(el, m, to)
}

/** 光标那一行离可视区上沿多远(输入框自己就是滚动容器)。单行的 `<input>` 没有上下可言。 */
function caretRow(el: Field, at: number): { y: number; h: number } | null {
  if (!(el instanceof HTMLTextAreaElement) || el.scrollHeight <= el.clientHeight) return null
  const c = caretClientRect(el, at)
  return { y: c.y - el.getBoundingClientRect().top - el.clientTop, h: c.lineHeight }
}

/** setSelectionRange 不滚屏:一下跳出眼前这一截的(⌥<、跳回标记、撤销)得自己带过去。 */
export function revealField(el: Field, at: number): void {
  if (el instanceof HTMLInputElement) {
    if (el.scrollWidth <= el.clientWidth) return
    const x = caretClientRect(el, at).x - el.getBoundingClientRect().left - el.clientLeft
    const pad = parseFloat(getComputedStyle(el).paddingLeft) || 0
    if (x < pad || x > el.clientWidth - pad) el.scrollLeft += x - el.clientWidth / 2
    return
  }
  const row = caretRow(el, at)
  if (row && (row.y < 0 || row.y + row.h > el.clientHeight)) el.scrollTop += row.y - (el.clientHeight - row.h) / 2
}

/** 输入框里正选着吗(mark 激活着)。 */
export function hasTextMark(el: Field): boolean {
  return fieldMarks(el).active
}

/**
 * 收起输入框里的选中态,光标停在它原来那头。返回"本来有没有"。
 *
 * mark 自己还记着。⌘C 之后已经失活、那段却还亮着的也算"有"(理由同 clearMark)。
 */
export function clearTextMark(el: Field): boolean {
  const m = fieldMarks(el)
  const lit = el.selectionStart !== el.selectionEnd && (m.mark === el.selectionStart || m.mark === el.selectionEnd)
  if (!m.active && !lit) return false
  const at = fieldPoint(el)
  setFieldMarks(el, { ...m, active: false })
  el.setSelectionRange(at, at)
  return true
}

/**
 * ⌃G / Esc 撤掉**此刻拿着焦点的那个输入框**里的选中态。
 *
 * 为什么是"看 activeElement"而不是每个输入框各自登记一条:输入框是**每会话一份**
 * (App 里那句「每个会话一个真实的 textarea」),十几个标签就是十几条登记,而其中
 * 只有一条可能是有意义的。取消链是按层排的,不是按数量 —— 一条足够。
 */
export function clearFocusedTextMark(): boolean {
  const el = document.activeElement
  if (!(el instanceof HTMLTextAreaElement) && !(el instanceof HTMLInputElement)) return false
  return clearTextMark(el)
}

// 「一个词」的定义住在 emacs/word.ts(纯函数)。从这儿转出去,是因为它和这一族移动是一回事 ——
// 剪词、改大小写那几处问的都是「⌥F 会走到哪儿」。
export { wordEdge }

/**
 * ⌃A 该去哪儿:先到这一行的第一个字,已经在那儿了再到行首(他 Emacs 里的 mwim)。
 * 没有缩进时给 null —— 两处是一处,照旧归浏览器。
 */
function homeOf(v: string, at: number): number | null {
  const line = v.slice(0, at).lastIndexOf('\n') + 1
  const code = codeStart(v, line)
  if (code === line) return null
  return at === code ? line : code
}

/**
 * 在输入框里执行一条 emacs 光标命令。返回有没有处理(false ⇒ 别 preventDefault)。
 *
 * mark 激活着时,光标和它之间就是选中的那段:移动用 `placeField` 摆,选区跟着长 —— 和只读
 * 正文那边是同一个语义,只是底下的 API 不同。
 *
 * `given` 同 runPointCommand;平时归浏览器的那六条只看它**给没给**(给了就得自己走)。
 */
export function runTextPointCommand(cmd: EmacsPointAction, el: Field, given: Given = null): boolean {
  // 别名 ⌃@ —— 同 runPointCommand 里那条落穿的理由。
  if (cmd === 'set-mark-alt') return runTextPointCommand('set-mark', el, given)
  const arg = toArg(given)
  const streak = streakOf(cmd, el)
  const m = fieldMarks(el)
  const v = el.value
  const at = fieldPoint(el)
  // 参数是 0 和没给一样(mwim 就是这样)。
  const counted = (cmd === 'beginning-of-line' || cmd === 'end-of-line') && arg.given && arg.n !== 0
  const home = cmd === 'beginning-of-line' && !counted ? homeOf(v, at) : null
  const native = home === null && !counted ? EXTEND_WHEN_MARKED[cmd] : undefined
  if (native) return (arg.given || m.active) && walk(el, native)
  if (home === null && !counted && !TEXTAREA_HANDLED.has(cmd)) return false

  let to: number
  switch (cmd) {
    case 'set-mark':
      return settleField(el, at, pressSetMark(m, at, arg, streak > 0))
    // `C-x C-x` —— 两头对调。输入框里"哪一头是活的"由 `selectionDirection` 说了算,
    // 所以对调 = 把 mark 换成当前落点、再把选区按相反方向重摆一遍(placeField 就是这么摆的)。
    case 'exchange-point-and-mark':
      return settleField(el, at, swapMark(m, at, arg))
    case 'recenter': {
      const row = caretRow(el, at)
      const top = el.scrollTop
      if (row) el.scrollTop += row.y - recenterOffset(arg, streak, el.clientHeight, row.h)
      if (!row) message('全都看得见,不用滚')
      else if (el.scrollTop === top) message(NOT_SCROLLED)
      return true
    }
    case 'move-to-window-line-top-bottom':
      to = windowLineStart(el, arg, streak)
      break
    // `C-x h` / `M-h` —— 光标在开头、mark 在末尾,emacs 就是这么放的;⌥H 带负数反过来。
    case 'mark-whole-buffer':
      if (!v) message('这里还没有字')
      // 出发的地方也记一笔,`⌃U ⌃⎵` 回得来。
      else settleField(el, at, { marks: pushMark(pushMark(m, at), v.length, true), jump: 0, say: '' })
      return true
    case 'mark-paragraph':
      markParagraph(el, m, at, arg.n)
      return true
    case 'mark-sexp':
      markSexp(el, m, at, arg)
      return true
    case 'beginning-of-line':
      to = home ?? countedEdge(v, at, arg.n, false)
      break
    case 'end-of-line':
      to = countedEdge(v, at, arg.n, true)
      break
    case 'forward-word':
      to = wordEdge(v, at, 'forward')
      break
    case 'backward-word':
      to = wordEdge(v, at, 'backward')
      break
    case 'forward-sentence':
      to = sentenceEdge(v, at, 'forward')
      if (to === at) message('已经到末尾了')
      break
    case 'backward-sentence':
      to = sentenceEdge(v, at, 'backward')
      if (to === at) message('已经到开头了')
      break
    case 'forward-sexp':
    case 'backward-sexp':
    case 'forward-list':
    case 'backward-list':
    case 'backward-up-list':
    case 'down-list': {
      const hop = sexpsTo(v, at, cmd, arg.n)
      if (hop.say || arg.n === 0) message(hop.say || '参数是 0,什么都没动')
      to = hop.to
      break
    }
    case 'beginning-of-buffer':
    case 'end-of-buffer': {
      const end = cmd === 'end-of-buffer'
      // 出发的地方记进历史(同 runPointCommand)。
      if (!m.active && !arg.bare) pushFieldMark(el, at)
      to = arg.given && !arg.bare ? tenthOf(v, arg.n, end) : end ? v.length : 0
      break
    }
    // 停在段前 / 段后的那行空行上。没有空行时就是到头,emacs 也是这样。
    case 'forward-paragraph':
    case 'backward-paragraph': {
      const dir = cmd === 'forward-paragraph' ? 1 : -1
      const lines = v.split('\n')
      const here = v.slice(0, at).split('\n').length - 1
      const line = paragraphLine((i) => !lines[i].trim(), lines.length, here, dir)
      to = line === null ? (dir > 0 ? v.length : 0) : lineStart(v, 0, line)
      break
    }
    default:
      return false
  }
  pointTo(el, to)
  return true
}

/** `⌥H`。没在选就选这一段;已经在选了,光标不动,mark 那头再要一段。 */
function markParagraph(el: Field, m: Marks<number>, at: number, n: number): void {
  const v = el.value
  if (!v || n === 0) return message(v ? '参数是 0,什么都没选' : '这里还没有字')
  if (!m.active || m.mark === null) {
    const { from, to } = paragraphAt(v, at, n)
    settleField(el, at, { marks: pushMark(m, n < 0 ? from : to, true), jump: n < 0 ? to : from, say: '' })
    return
  }
  let mark = m.mark
  for (let i = Math.abs(n); i > 0; i--) mark = n < 0 ? paragraphStart(v, mark) : paragraphEnd(v, mark)
  if (mark === m.mark) message(`${n < 0 ? '上' : '下'}面没有别的段落了`)
  setFieldMarks(el, { ...m, mark })
  pointTo(el, at)
}

/** `⌃⌥⎵`。光标不动,在 `n` 段之外设 mark、选上;已经在选了就从 mark 那头接着要。 */
function markSexp(el: Field, m: Marks<number>, at: number, arg: Arg): void {
  const more = m.active ? m.mark : null
  const { to, say } = sexpsTo(el.value, more ?? at, 'forward-sexp', markSexpCount(arg, more !== null && more < at))
  if (say || arg.n === 0) return message(say || '参数是 0,什么都没选')
  settleField(el, at, { marks: more === null ? pushMark(m, to, true) : { ...m, mark: to }, jump: null, say: '' })
}

function settleField(el: Field, at: number, step: MarkStep<number>): true {
  const to = step.jump ?? at
  if (step.jump !== null) breakStreak() // 理由见 breakStreak
  setFieldMarks(el, step.marks)
  placeField(el, step.marks, to)
  revealField(el, to)
  if (step.say) message(step.say)
  return true
}

/** 一个动作 id 是不是这一族里的(收窄类型,给按键分发用)。 */
export function isPointCommand(id: string): id is EmacsPointAction {
  return (EMACS_POINT_ACTIONS as readonly string[]).includes(id)
}
