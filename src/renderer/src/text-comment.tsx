// 「在一段渲染好的正文上选中几个字 → 就地评论」的通用层。两处在用:
//   · 会话里 AI 的回答(chat-comment.tsx)
//   · md 文件的渲染预览(doc-comment.tsx)
// 选区怎么变成锚点、卡片插在哪、高亮怎么画,两边是同一件事,都在这儿;「正文是哪个元素、锚点
// 长什么样、存成哪种评论」由各自的 `CommentTarget` 说。
//
// ── 锚点 = 正文「文字流」里的字符偏移 ──────────────────────────────────────────
//   文字流 = 正文里所有文字节点按顺序拼起来,**跳过**不是正文的东西(我们插的卡、复制钮、
//   画出来的图)。存起止偏移 + 选中那段原样的字串(`pin`)。重画时先核偏移处是不是还是那段字;
//   不是(前面一张 mermaid 从代码块变成了 SVG,字数变了)就在文字流里找回最近的那一处;
//   找不到就不画 —— 评论仍在篮子里,输入框上方那条看得到、照样发出去。
//
// ── 卡片插进正文、高亮不碰正文 ─────────────────────────────────────────────────
//   卡片插在选区末尾所在那一块(段落 / 列表项 / 代码块;表格行 → 整张表)底下,做法同
//   plan-review.tsx:插槽自己记账,MutationObserver 看着,丢了(虚拟列表把这条卸了又挂回来、
//   md 改了整片重写)就补;卡片是 portal 进插槽的,状态不在 DOM 里。高亮走 CSS Custom
//   Highlight API —— 往正文的树里插 <mark> 会切碎文字节点,偏移全错,还会被下一次渲染冲掉。

import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { focusHomeless } from './focus-return'
import { CommentCard, CommentEditor, ReviewSendCtx } from './review-ui'
import {
  addComment,
  commentWhere,
  patchComment,
  removeComment,
  updateComment,
  useReviewComments,
  type ReviewComment
} from './review-comments'

/** 卡片插在哪一块底下。表格行另算(见 slotAt)。 */
const BLOCK_SEL = 'p,li,h1,h2,h3,h4,h5,h6,pre,blockquote,tr'
export const SLOT_CLS = 'rvchat-slot'
/** 不算正文的东西:插进去的评论卡、复制钮、「这段只有你看得见」、画出来的图(SVG 里的标签)和图的报错。 */
const SKIP_SEL = `.${SLOT_CLS},.msg__copy,.msg__orphan,.md-mermaid,.md-svgbob,.md-diagram,.md-mermaid-err,.md-svgbob-skip,.md-diagram-err,button`
/** 引用最多带多少字(同 plan-review 的取舍:AI 拿前一截就能定位,整段塞进去没用)。 */
const QUOTE_MAX_CHARS = 280
const HL_COMMENTED = 'rvc-commented'
const HL_PICKED = 'rvc-picked'

const clip = (s: string): string => (s.length > QUOTE_MAX_CHARS ? `${s.slice(0, QUOTE_MAX_CHARS)}…` : s)
export const elOf = (n: Node): Element | null => (n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement)

// ── 文字流 ────────────────────────────────────────────────────────────────────

/** 正文(一条回答 / 一篇文档)里算数的文字节点,按文档顺序。 */
export function textNodes(msg: Element): Text[] {
  const out: Text[] = []
  const w = msg.ownerDocument.createTreeWalker(msg, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) =>
      n.nodeType === Node.TEXT_NODE
        ? NodeFilter.FILTER_ACCEPT
        : (n as Element).matches(SKIP_SEL)
          ? NodeFilter.FILTER_REJECT // 整棵子树跳过
          : NodeFilter.FILTER_SKIP
  })
  for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n as Text)
  return out
}

export const streamText = (msg: Element): string =>
  textNodes(msg)
    .map((t) => t.data)
    .join('')

/**
 * 一个边界点(选区的一端)在文字流里的偏移。点不在这条回答里 ⇒ null。
 * 点落在不算正文的东西里(图、复制钮)⇒ 算作那东西所在的位置 —— 三击图前面那段时
 * Chromium 会把终点拖进图里的标签,不能因此整段不认。
 */
export function pointOffset(msg: Element, node: Node, off: number): number | null {
  if (!msg.contains(node)) return null
  const probe = msg.ownerDocument.createRange()
  probe.setStart(node, off)
  let acc = 0
  for (const t of textNodes(msg)) {
    if (t === node) return acc + off
    // 整个节点都在这个点前面 ⇒ 算进去;否则这个点在它前面,偏移就是到这儿为止。
    if (probe.comparePoint(t, t.length) <= 0) acc += t.length
    else return acc
  }
  return acc
}

/** 文字流上的 [start, end) → 一个 DOM Range。越界 ⇒ null。 */
export function rangeAt(msg: Element, start: number, end: number): Range | null {
  if (end <= start) return null
  let acc = 0
  let s: [Text, number] | null = null
  for (const t of textNodes(msg)) {
    const next = acc + t.length
    // 起点落在节点**末尾**时挪到下一个节点开头 —— 否则高亮会从上一块的行尾画起。
    if (!s && start >= acc && start < next) s = [t, start - acc]
    if (s && end > acc && end <= next) {
      const r = msg.ownerDocument.createRange()
      r.setStart(s[0], s[1])
      r.setEnd(t, end - acc)
      return r
    }
    acc = next
  }
  return null
}

/** 评论卡插在哪个元素后面:选区末尾所在那一块。表格行塞不了 div,插到整张表后面。 */
function slotAt(msg: Element, r: Range): Element {
  let el = elOf(r.endContainer)?.closest(BLOCK_SEL) ?? null
  if (!el || !msg.contains(el)) {
    // 不在任何块里(很少见:正文直接是一段裸文字)—— 退到这条回答的直接孩子那一层。
    el = elOf(r.endContainer)
    while (el && el.parentElement !== msg) el = el.parentElement
  }
  if (el?.tagName === 'TR') el = el.closest('table') ?? el
  return el ?? msg
}

/** 选区起点落在哪一节底下:往前找最近的标题(自己就在标题里就是它)。 */
function sectionAt(msg: Element, r: Range): string | undefined {
  const start = elOf(r.startContainer)
  if (!start) return undefined
  let found: Element | undefined
  for (const h of msg.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    if (h.closest(SKIP_SEL)) continue
    if (h === start || h.contains(start) || h.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING) found = h
    else break
  }
  return (found?.textContent ?? '').replace(/\s+/g, ' ').trim() || undefined
}

/** 选中的一段字,在一块正文(`scope`)里。 */
export interface TextSpan {
  start: number
  end: number
  /** 文字流里那段**原样**的字 —— 偏移挪了靠它找回来。 */
  pin: string
  quote: string
  section?: string
}

/**
 * 选区终点越出了正文,但越出去的那截里**除了零碎(`chrome`)和空白什么字都没选中**。三击正文的
 * 最后一段就是这样:Chromium 把终点拖到下一块的开头,而下一块在正文外面(实测
 * `P@0 in 下一条的 <p>`)。真拖出去选了别处的字 ⇒ false。
 */
function overshootOnly(scope: Element, r: Range, chrome: string): boolean {
  const doc = scope.ownerDocument
  const tail = doc.createRange()
  tail.setStartAfter(scope)
  try {
    tail.setEnd(r.endContainer, r.endOffset)
  } catch {
    return false
  }
  if (tail.collapsed) return true
  const w = doc.createTreeWalker(tail.commonAncestorContainer, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
    if (!tail.intersectsNode(n) || (chrome && elOf(n)?.closest(chrome))) continue
    const s = n === tail.startContainer ? tail.startOffset : 0
    const e = n === tail.endContainer ? tail.endOffset : n.length
    if (/\S/.test(n.data.slice(s, e))) return false
  }
  return true
}

/**
 * 此刻的选区落在 `scope` 里的那一段。起点必须在里面;终点越出去的,只有「没选中别处的字」才收回来。
 * @param chrome 正文外面夹着的、不算谁内容的零碎(选择器),'' = 没有。
 */
export function pickInScope(scope: Element, chrome = ''): TextSpan | null {
  const sel = scope.ownerDocument.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return null
  const r = sel.getRangeAt(0)
  if (!scope.contains(r.startContainer)) return null
  const clamped = !scope.contains(r.endContainer)
  if (clamped && !overshootOnly(scope, r, chrome)) return null
  const text = streamText(scope)
  let start = pointOffset(scope, r.startContainer, r.startOffset)
  let end = clamped ? text.length : pointOffset(scope, r.endContainer, r.endOffset)
  if (start == null || end == null || end <= start) return null
  // 两头的空白收掉:三击选一段时 Chromium 会把选区拖到下一块的开头,不收的话卡片插错块。
  while (start < end && /\s/.test(text[start])) start++
  while (end > start && /\s/.test(text[end - 1])) end--
  if (end <= start) return null
  const range = rangeAt(scope, start, end)
  if (!range) return null
  const pin = text.slice(start, end)
  let quote = sel.toString()
  if (clamped) {
    // 越出去那截可能带着「09:18 · 用时 3 分钟」:截到正文最后那几个字为止。对不上就退回 pin。
    const last = /\S{1,8}$/.exec(pin)![0]
    const k = quote.lastIndexOf(last)
    quote = k >= 0 ? quote.slice(0, k + last.length) : pin
  }
  return { start, end, pin, quote: clip(quote.trim()), section: sectionAt(scope, range) }
}

export interface Located {
  scope: Element
  range: Range
  start: number
  end: number
}

/** 把一段在此刻的正文上找回来。原文对不上了 ⇒ null。 */
export function locateIn(scope: Element | null, start: number, end: number, pin: string | undefined): Located | null {
  if (!scope) return null
  if (pin) {
    const text = streamText(scope)
    if (text.slice(start, end) !== pin) {
      // 偏移挪了:在文字流里找离原位置最近的那一处。
      let best = -1
      for (let i = text.indexOf(pin); i >= 0; i = text.indexOf(pin, i + 1)) {
        if (best < 0 || Math.abs(i - start) < Math.abs(best - start)) best = i
      }
      if (best < 0) return null
      start = best
      end = best + pin.length
    }
  }
  const range = rangeAt(scope, start, end)
  return range ? { scope, range, start, end } : null
}

// ── 高亮(全局注册表,每层只管自己加进去的那几段)──────────────────────────────

type HighlightLike = { add(r: Range): unknown; delete(r: Range): unknown }
function highlight(name: string): HighlightLike | null {
  const H = (globalThis as { Highlight?: new () => HighlightLike }).Highlight
  const reg = (globalThis.CSS as unknown as { highlights?: Map<string, HighlightLike> } | undefined)?.highlights
  if (!H || !reg) return null // jsdom、老内核:没有高亮,卡片照常
  let h = reg.get(name)
  if (!h) {
    h = new H()
    reg.set(name, h)
  }
  return h
}

// ── 哪种正文 ──────────────────────────────────────────────────────────────────

/** 一段选中 + 它在哪块正文里(会话 = 回答的 item id;文档 = 路径)。 */
export interface TargetPick extends TextSpan {
  scopeId: string
}

/** 一种可以评的正文。**引用要稳定**(模块级常量或 useMemo)—— 它在 effect 的依赖里。 */
export interface CommentTarget {
  /** 此刻的选区能不能评。 */
  pick(root: Element): TargetPick | null
  /** `scopeId` 对应的正文元素;没挂着 ⇒ null。 */
  scopeOf(root: Element, scopeId: string): Element | null
  /** 这条评论归这一层画吗,画在哪。 */
  parse(c: ReviewComment): { scopeId: string; start: number; end: number } | null
  /** 存成哪种评论(正文由层来填)。 */
  comment(p: TargetPick, root: Element): Omit<ReviewComment, 'id' | 'text'>
  /** 正文变了之后重新核一遍:有要改的字段(行号、锚点)就返回它们,没有 ⇒ null。 */
  refresh?(c: ReviewComment, at: Located): Partial<ReviewComment> | null
  /** 框关掉、焦点没处去时还给谁(选择器,从 root 往上找)。缺席 = 不管。 */
  focusHome?: string
}

// ── 没写完的框 ────────────────────────────────────────────────────────────────

interface Work {
  draft: (TargetPick & { text: string }) | null
  editing: { id: string; text: string } | null
}
const IDLE: Work = { draft: null, editing: null }
/** 层会被卸载的地方(右侧文件预览:切个标签就卸)靠它接着写。只在内存里,同评论篮。 */
const works = new Map<string, Work>()

// ── 层 ────────────────────────────────────────────────────────────────────────

interface Placed {
  key: string
  slot: HTMLElement
  /** 这一槽里按原文先后排的:评论 id 或 'draft'。 */
  ids: string[]
}

let slotSeq = 0
const BUBBLE_ICON = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </svg>
)

const isMac = (): boolean => (window as unknown as { api?: { platform?: string } }).api?.platform === 'darwin'

/**
 * @param rootRef 正文所在的容器(会话 = `.chat__log`;文档 = `.editor__mdzoom`)。
 * @param active  活跃那份才接选区 / 快捷键;藏着的那几份只负责把已有的卡画在原处。
 * @param keep    给了就把没写完的框按这个 key 留着,这一层卸了再挂回来接着写。换 key 要连着换组件的 `key`。
 */
export function TextCommentLayer({
  rootRef,
  storeKey,
  active,
  target,
  keep
}: {
  rootRef: RefObject<HTMLElement | null>
  storeKey: string
  active: boolean
  target: CommentTarget
  keep?: string
}): ReactNode {
  const send = useContext(ReviewSendCtx)
  const all = useReviewComments(storeKey)
  const mine = useMemo(() => all.filter((c) => target.parse(c)), [all, target])
  const [work, setWork] = useState<Work>(() => (keep !== undefined && works.get(keep)) || IDLE)
  const { draft, editing } = work
  useEffect(() => {
    if (keep === undefined) return
    if (work.draft || work.editing) works.set(keep, work)
    else works.delete(keep)
  }, [keep, work])
  const [bar, setBar] = useState<{ x: number; y: number; below: boolean } | null>(null)
  const barRef = useRef(bar)
  barRef.current = bar
  const [placed, setPlaced] = useState<readonly Placed[]>([])
  const [tick, setTick] = useState(0)
  const slotsRef = useRef(new Map<Element, HTMLElement>())
  const rangesRef = useRef<{ commented: Range[]; picked: Range[] }>({ commented: [], picked: [] })
  const sigRef = useRef('')
  /** 刚被人点开、还没拿到焦点的框。框自己重新挂上(正文重写、切回这个标签)不算 —— 那时抢焦点
   *  会把人正在别处打的字劫过来。 */
  const freshRef = useRef(false)
  /** 焦点最近一次落在我们的卡 / 框里。 */
  const insideRef = useRef(false)

  // ── 选区 → 浮起「评论」 ──
  const open = (p: TargetPick | null): void => {
    if (!p) return
    freshRef.current = true
    setWork((w) => ({ draft: { ...p, text: w.draft?.text ?? '' }, editing: null }))
    setBar(null)
    rootRef.current?.ownerDocument.getSelection()?.removeAllRanges()
  }
  const openRef = useRef(open)
  openRef.current = open

  useEffect(() => {
    if (!active) return setBar(null)
    const root = rootRef.current
    if (!root) return
    const doc = root.ownerDocument
    const place = (): void => {
      if (!target.pick(root)) return setBar(null)
      const r = doc.getSelection()!.getRangeAt(0)
      // 选区**首行**的中点 —— 跨行时整块包围盒的中心会落到别处。
      // (jsdom 没有 Range 的几何:退回选区起点所在元素的框,位置不准但按钮在。)
      const box = (): DOMRect => (r.getBoundingClientRect ? r.getBoundingClientRect() : elOf(r.startContainer)!.getBoundingClientRect())
      const first = r.getClientRects?.()[0] ?? box()
      const below = first.top < 48 // 顶上没地方了(选的是视口最上面那行)就放到下面
      const x = Math.min(Math.max(first.left + first.width / 2, 70), window.innerWidth - 70)
      setBar({ x, y: below ? box().bottom + 6 : first.top - 6, below })
    }
    // 只在松手 / 键盘选完时浮出来;拖的过程中不跟着跳。选区没了(点了别处)立刻收。
    const onUp = (): void => void requestAnimationFrame(place)
    const onSelChange = (): void => {
      if (!target.pick(root)) setBar(null)
    }
    // 滚动时跟着选区走(选区还在,只是挪了位置);没浮着就什么都不做。
    const onScroll = (): void => {
      if (barRef.current) place()
    }
    const onKey = (e: KeyboardEvent): void => {
      const mod = isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (!mod || !e.shiftKey || e.altKey || e.code !== 'KeyM') return
      const p = target.pick(root)
      if (!p) return // 没有合格选区:这一记不是我们的,放过去
      e.preventDefault()
      e.stopPropagation()
      openRef.current(p)
    }
    doc.addEventListener('mouseup', onUp)
    doc.addEventListener('keyup', onUp)
    doc.addEventListener('selectionchange', onSelChange)
    doc.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('keydown', onKey, true)
    return () => {
      doc.removeEventListener('mouseup', onUp)
      doc.removeEventListener('keyup', onUp)
      doc.removeEventListener('selectionchange', onSelChange)
      doc.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('keydown', onKey, true)
    }
  }, [active, rootRef, target])

  // ── 插槽 + 高亮 ──
  const placedRef = useRef(placed)
  placedRef.current = placed
  useLayoutEffect(() => {
    const root = rootRef.current
    const hlC = highlight(HL_COMMENTED)
    const hlP = highlight(HL_PICKED)
    for (const r of rangesRef.current.commented) hlC?.delete(r)
    for (const r of rangesRef.current.picked) hlP?.delete(r)
    rangesRef.current = { commented: [], picked: [] }
    const groups = new Map<Element, Array<{ id: string; start: number }>>()
    const moved: Array<[string, Partial<ReviewComment>]> = []
    const find = (p: { scopeId: string; start: number; end: number }, pin: string | undefined): Located | null =>
      root && locateIn(target.scopeOf(root, p.scopeId), p.start, p.end, pin)
    const put = (id: string, at: Located, picked: boolean): void => {
      ;(picked ? rangesRef.current.picked : rangesRef.current.commented).push(at.range)
      ;(picked ? hlP : hlC)?.add(at.range)
      const el = slotAt(at.scope, at.range)
      groups.set(el, [...(groups.get(el) ?? []), { id, start: at.start }])
    }
    for (const c of mine) {
      const at = find(target.parse(c)!, c.pin)
      if (!at) continue
      put(c.id, at, false)
      const next = target.refresh?.(c, at)
      if (next) moved.push([c.id, next])
    }
    const d = draft && find(draft, draft.pin)
    if (d) put('draft', d, true)

    // 正文整片重写之后,插在旧元素后面的槽都掉出来了。里面那几条还在 ⇒ 把**原来那个槽**接着用:
    // 换新槽的话 portal 重挂,正在打字的框连光标带组字一起没了。
    const orphans = new Map<string, HTMLElement>()
    for (const p of placedRef.current) if (!p.slot.isConnected) for (const id of p.ids) orphans.set(id, p.slot)
    const next = new Map<Element, HTMLElement>()
    const used = new Set<HTMLElement>()
    const out: Placed[] = []
    for (const [at, items] of groups) {
      items.sort((a, b) => a.start - b.start)
      const prev = slotsRef.current.get(at)
      let slot = prev?.isConnected ? prev : items.map((x) => orphans.get(x.id)).find((s) => s && !used.has(s))
      if (!slot) {
        slot = document.createElement('div')
        slot.className = SLOT_CLS
        slot.dataset.k = String(++slotSeq)
      }
      used.add(slot)
      if (at.nextSibling !== slot) at.after(slot)
      next.set(at, slot)
      out.push({ key: slot.dataset.k!, slot, ids: items.map((x) => x.id) })
    }
    for (const s of slotsRef.current.values()) if (!used.has(s)) s.remove()
    slotsRef.current = next
    // 内容一样就不 set —— 流式输出时这里每帧都可能跑一遍,别每帧都让这一层重渲染。
    const sig = out.map((p) => `${p.key}:${p.ids.join(',')}`).join('|')
    if (sig !== sigRef.current) {
      sigRef.current = sig
      setPlaced(out)
    }
    for (const [id, p] of moved) patchComment(storeKey, id, p)
  }, [mine, draft, tick, rootRef, target, storeKey])

  // 卸载:插进正文的卡、加进全局注册表的高亮都收干净(关标签、换项目)。
  useEffect(
    () => () => {
      for (const s of slotsRef.current.values()) s.remove()
      for (const r of rangesRef.current.commented) highlight(HL_COMMENTED)?.delete(r)
      for (const r of rangesRef.current.picked) highlight(HL_PICKED)?.delete(r)
    },
    []
  )

  // 正文变了(虚拟列表卸了 / 挂回一条、图画出来了、md 被改了)⇒ 重新落一遍。插槽里面的变化
  // (卡片自己重渲染)不算 —— 否则落槽 → 槽里一变 → 再落槽,白转。
  const want = mine.length > 0 || !!draft
  useEffect(() => {
    const root = rootRef.current
    if (!root || !want || typeof MutationObserver === 'undefined') return
    let raf = 0
    const mo = new MutationObserver((recs) => {
      if (raf || recs.every((r) => elOf(r.target)?.closest(`.${SLOT_CLS}`))) return
      raf = requestAnimationFrame(() => {
        raf = 0
        setTick((t) => t + 1)
      })
    })
    mo.observe(root, { childList: true, subtree: true, characterData: true })
    return () => {
      mo.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [want, rootRef])

  // ── 焦点 ──
  useEffect(() => {
    const doc = rootRef.current?.ownerDocument
    if (!doc) return
    const onFocus = (e: FocusEvent): void => {
      insideRef.current = !!(e.target instanceof Element && [...slotsRef.current.values()].some((s) => s.contains(e.target as Element)))
    }
    doc.addEventListener('focusin', onFocus)
    return () => doc.removeEventListener('focusin', onFocus)
  }, [rootRef])
  // 没有依赖数组:要看的是「这次渲染之后」槽里有没有框、焦点还在不在,而重新落槽不一定改 state。
  useEffect(() => {
    const box = [...slotsRef.current.values()].map((s) => s.querySelector('textarea')).find((x) => x)
    if (freshRef.current && box) {
      freshRef.current = false
      box.focus({ preventScroll: true })
      box.scrollIntoView?.({ block: 'nearest' })
      return
    }
    if (!insideRef.current || !focusHomeless()) return
    // 槽被摘下来又插回去,焦点掉到了 body:人还在打字,还给他。框已经关了就还给正文那块面板。
    if (box) return box.focus({ preventScroll: true })
    insideRef.current = false
    if (target.focusHome) rootRef.current?.closest<HTMLElement>(target.focusHome)?.focus({ preventScroll: true })
  })

  const save = (sendNow: boolean): void => {
    const root = rootRef.current
    if (!root || !draft || !draft.text.trim()) return
    addComment(storeKey, { ...target.comment(draft, root), text: draft.text.trim() })
    setWork(IDLE)
    if (sendNow) send?.(storeKey)
  }

  const byId = new Map(mine.map((c) => [c.id, c] as const))
  const mod = isMac() ? '⌘' : 'Ctrl+'
  const draftWhere = (d: TargetPick): string => {
    const q = d.quote.replace(/\s+/g, ' ')
    const root = rootRef.current
    const where = root ? `${commentWhere({ id: '', text: '', ...target.comment(d, root) })} · ` : ''
    return `${where}「${q.length > 40 ? `${q.slice(0, 40)}…` : q}」 · 重新拖选可以改范围`
  }

  const renderOne = (id: string): ReactNode => {
    if (id === 'draft') {
      if (!draft) return null
      return (
        <CommentEditor
          key="draft"
          autoFocus={false}
          value={draft.text}
          onChange={(text) => setWork((w) => (w.draft ? { ...w, draft: { ...w.draft, text } } : w))}
          onCancel={() => setWork(IDLE)}
          onSave={() => save(false)}
          onSaveAndSend={send ? () => save(true) : undefined}
          where={draftWhere(draft)}
        />
      )
    }
    const c: ReviewComment | undefined = byId.get(id)
    if (!c) return null
    return editing?.id === c.id ? (
      <CommentEditor
        key={c.id}
        autoFocus={false}
        value={editing.text}
        onChange={(text) => setWork({ draft: null, editing: { id: c.id, text } })}
        onCancel={() => setWork(IDLE)}
        onSave={() => {
          if (editing.text.trim()) updateComment(storeKey, c.id, editing.text.trim())
          setWork(IDLE)
        }}
        saveLabel="保存"
        where={commentWhere(c)}
      />
    ) : (
      <CommentCard
        key={c.id}
        c={c}
        showQuote
        onEdit={() => {
          freshRef.current = true
          setWork({ draft: null, editing: { id: c.id, text: c.text } })
        }}
        onRemove={() => removeComment(storeKey, c.id)}
      />
    )
  }

  return (
    <>
      {bar &&
        createPortal(
          <div
            className="rvsel"
            style={{ left: bar.x, top: bar.y, transform: `translate(-50%, ${bar.below ? '0' : '-100%'})` }}
            // 按下时别把正文里的选区折叠掉 —— 点下去那一刻还要读它。
            onMouseDown={(e) => e.preventDefault()}
          >
            <button
              type="button"
              className="rvsel__btn"
              title={`评论选中的这段 · 会随你下一条消息一起发给 AI(${mod}⇧M)`}
              onClick={() => {
                const root = rootRef.current
                if (root) open(target.pick(root))
              }}
            >
              {BUBBLE_ICON}评论<kbd>{isMac() ? '⌘⇧M' : 'Ctrl+⇧M'}</kbd>
            </button>
          </div>,
          document.body
        )}
      {placed.map((p) => createPortal(<>{p.ids.map(renderOne)}</>, p.slot, `rvchat-${p.key}`))}
    </>
  )
}