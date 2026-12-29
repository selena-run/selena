// md 预览里「双击一块就地改」的那个框(阶段 1)——交互 + 那层 overlay。
// 区间/对齐的算法在 md-blocks.ts,接线在 ui-shared.tsx 的 MarkdownView(`onEdit`)。
//
// 为什么单独一个文件:MarkdownView 本来就长,而这一摊(一个 state、三条收尾路径、一套几何
// 换算)自己是内聚的 —— 它和正文渲染之间只有两个接口,`onDblClick` 和 `overlay`。
// 顺带把 ui-shared 拉回 max-lines 以内(它 2026-09-24 因为这个功能超过 800 行)。

import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import {
  alignBlocks,
  blockSpans,
  blockText,
  insertBlock,
  listItems,
  moveBlock,
  removeBlock,
  replaceBlock,
  replaceCell,
  replaceItem,
  spanShift,
  tableCells,
  tableRegions,
  type BlockSpan,
  type CellSpan
} from './md-blocks'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { message } from './echo'
import { focusHomeless, returnFocusTo } from './focus-return'
import { killText } from './kill-ring'

/**
 * 块里再往里切一层时,被切中的那一小块。`kind` 决定提交走哪个函数、框里的换行怎么处理。
 * `rect` 是框该盖住的范围 —— 单元格就是那个 `<td>`,列表项是它**自己那一行**(不含子列表)。
 */
type Part = { kind: 'cell' | 'item'; span: CellSpan; rect: DOMRect }

/**
 * 双击点落在表格的哪一格上 —— 连同那个 `<td>`/`<th>` 一起给出来(框要盖在**格子**上,不是整张表)。
 *
 * ⚠️ 这里**不看顶层块是什么类型**(2026-09-25 改)。原来第一行写的是 `if (span.type !== 'table')`,
 *    而表格很常见地缩在列表项里 —— 那时顶层块是 `list`,于是明明渲染成了 `<table>`、明明双击
 *    到的是真的 `<td>`,却被判成"这不是表格",退回去改整个列表。认的应该是**你点中的那张表**,
 *    不是它外面裹着谁。
 *
 * 四种情况退回整块编辑(返回 null),都是"宁可粗一档,也别改错地方":
 *   ① 没点在表格里;
 *   ② 源里扫出的表格张数和正文里的 `<table>` 数**对不上** —— 顺序对齐的前提没了就别猜
 *      (和 alignBlocks 同一套闸);
 *   ③ 这张表切不开(`tableCells` 的自检没过);
 *   ④ 点在**补出来**的空格子上 —— 源里那一行的格数比表头少时,渲染会补出空 `<td>`,
 *      它在源文本里没有落点(见 md-blocks.ts 表格那一节的第三条)。
 */
function cellAt(src: string, host: HTMLElement, target: Element): Part | null {
  const el = target.closest('td, th')
  const tr = el?.parentElement
  const tableEl = el?.closest('table')
  if (!el || !tr || !tableEl) return null
  // 源里的第 k 张表 ↔ 正文里的第 k 个 `<table>`,两边都是文档顺序。
  const regions = tableRegions(src)
  const tables = [...host.querySelectorAll('table')]
  if (regions.length !== tables.length) return null // ②
  const k = tables.indexOf(tableEl)
  if (k < 0) return null
  const rows = tableCells(src, regions[k])
  if (!rows) return null // ③
  // `querySelectorAll('tr')` 是文档顺序 ⇒ thead 那行在前,和 rows[0] = 表头正好对上。
  const ri = [...tableEl.querySelectorAll<Element>('tr')].indexOf(tr)
  const ci = [...tr.children].indexOf(el)
  const cell = ri >= 0 && ci >= 0 ? rows[ri]?.[ci] : undefined
  return cell ? { kind: 'cell', span: cell, rect: el.getBoundingClientRect() } : null
}

/**
 * 双击点落在**哪一条列表项**上 —— 取最里面那个 `<li>`(子列表里的项是它自己那一条,不是父项)。
 *
 * 退回整块编辑(null)的四种情况,和表格那一层是同一套纪律:
 *   ① 没点在列表里;
 *   ② 源里扫出的项数和正文里的 `<li>` 数**对不上**(`> - 引用里的项` 我扫不出来,那就整篇别猜);
 *   ③ 这一项不止一行(见 md-blocks.ts 列表那一节)—— 只给半条比不给更糟;
 *   ④ 父项里嵌着子列表时,框只盖**父项自己那一行**。拿整个 `<li>` 的 rect 会把子列表一起罩住,
 *      而框里明明只有父项那一行的字 —— 那就是个会被误读的框。用 Range 量到子列表之前为止。
 */
function itemAt(src: string, host: HTMLElement, target: Element): Part | null {
  const li = target.closest('li')
  if (!li) return null
  const items = listItems(src)
  const lis = [...host.querySelectorAll('li')]
  if (items.length !== lis.length) return null // ②
  const k = lis.indexOf(li)
  const span = k >= 0 ? items[k] : null
  if (!span) return null // ③
  return { kind: 'item', span, rect: ownRect(li) }
}

/** 这一条列表项**自己那一行**占的地方 —— 嵌在它里面的子列表不算(那是另外几个 li)。 */
function ownRect(li: Element): DOMRect {
  const kids = [...li.childNodes]
  const cut = kids.findIndex((n) => n instanceof Element && (n.tagName === 'UL' || n.tagName === 'OL'))
  if (cut < 0) return li.getBoundingClientRect()
  const r = document.createRange()
  r.setStart(li, 0)
  r.setEnd(li, cut)
  // ⚠️ `Range.getBoundingClientRect` 是 CSSOM View 那一摊,**jsdom 没实现**(单测里会当场抛)。
  //    退回整个 li 的 rect —— 在 jsdom 里所有 rect 本来就是 0,退了也无所谓;真浏览器里走的
  //    永远是上面那条,几何由真机探针钉。
  return typeof r.getBoundingClientRect === 'function' ? r.getBoundingClientRect() : li.getBoundingClientRect()
}

/**
 * 正被就地编辑的那一块。
 *
 * `span` 是它在**源文本**里的区间,`index` 是它在这份文档里排第几块(块操作要的是下标,不是
 * 区间),`text` 是框里一开始显示的那段原文。其余四个是画框用的几何:`left`/`top` 是**缩放后**
 * 的距离(绝对定位吃的就是这个),`width`/`height` 是**未缩放**的尺寸(框自己套了一层同样的 scale)。
 */
type BlockEdit = {
  /** 开框那一刻的整份源文本 —— `span` 只对它算数。 */
  src: string
  span: BlockSpan
  index: number
  /** 有值 = 在改块**里面**的一小块(表格的一格 / 列表的一条),没值 = 在改一整块。 */
  part?: { kind: 'cell' | 'item'; span: CellSpan }
  /** 开框时整段选中(插新块时用:里面是占位文字,敲第一个字就该把它顶掉)。 */
  all?: boolean
  text: string
  left: number
  top: number
  width: number
  height: number
}

/**
 * 写完一笔之后那条浮条。`undo` 是**改之前的整份源文本** —— 点一下就整份换回去。
 *
 * ⚠️ 这条浮条不是锦上添花,是**必需的**:md 预览态下 monaco 根本没挂载(editor/index.tsx 那个
 *    三元分支),而 `onEdit` 只 setContent、不 bump `docVersion` ⇒ 切回源码视图是重新 mount,
 *    undo 栈从改完之后起步。**⌘Z 撤不回预览里的任何一笔写操作。** 改一块还好(字是用户自己
 *    一个一个敲的,心里有数),删一整块不给退路就太狠了。
 */
type Msg = {
  text: string
  undo?: string
  /** 写出去的那一份。之后又被别处改过的话,整份换回去会连别处的改动一起抹掉。 */
  wrote?: string
  /**
   * 浮条贴在哪儿 —— 刚被改动的那一块的左上角(和 `BlockEdit.left/top` 同一个坐标系:
   * 相对滚动容器的内容坐标)。没值 = 退回面板右下角那个老位置。
   *
   * 2026-09-25 从「固定右下角」改过来:用户报的是「这个提示为什么在右下角,我希望在修改处」。
   * 原先钉在角上的理由是"不跟着正文滚",但代价是**改完一块要把视线从改动处移到对角**去找
   * 那条退路 —— 而它只活 6 秒。贴着改动处是把这两件事合成一处。
   */
  at?: { left: number; top: number; h: number }
}

/**
 * 焦点被它们借走不算离开改块:边打边找(⌃S / ⌃R)的那个看不见的框、底栏、M-x、单独改一个字符串的框。
 * 认属性不 import isearch.ts —— 它绕一圈又依赖到这个文件。
 */
const BORROWERS = '[data-isearch-sink], [data-layer-transparent], [data-string-edit]'

/** `el` 的焦点借出去了:还回来就当没这回事,落到别处才叫 `left`。 */
function watchLoan(el: HTMLElement, left: () => void): void {
  const watch = new AbortController()
  // 一次换手有好几个事件,等它换完再看。
  const look = ({ target }: FocusEvent): void =>
    void setTimeout(() => {
      if (watch.signal.aborted) return
      const now = document.activeElement
      if (el.isConnected && now !== el) {
        if (now?.closest(BORROWERS)) return
        // 底栏是先拆掉、之后才还焦点:借走焦点的那个已经不在了,这会儿的空白处不算数。
        if (now === document.body && !(target as Node).isConnected) return
      }
      watch.abort()
      if (el.isConnected && now !== el) left()
    })
  document.addEventListener('focusin', look, { signal: watch.signal })
  document.addEventListener('focusout', look, { signal: watch.signal })
}

/**
 * 双击开框 / 三种收尾(⌘↩、失焦、Esc)。
 *
 * @param onEdit  收尾时把**改过的整份源文本**交出去;不传 = 整个功能关掉,一个节点都不渲染。
 * @param textRef 当前这份源文本。用 ref 不用值:handler 活在 DOM 监听器里,闭包住的值会过期。
 * @param hostRef 正文那一层(`dangerouslySetInnerHTML` 写进去的那个元素)。
 * @param scrollRef 滚动容器(框的定位参照);没有独立滚动层时传 hostRef 自己。
 * @param zoom    正文的缩放倍率,几何换算要用。
 * @param path    换一份文档就把开着的框收掉 —— 那个 span 是**上一份**源文本里的下标。
 * @param editMode 编辑模式(2026-09-30):触发事件在调用方那边已经从 `dblclick` 换成了 `click`
 *   (见 ui-shared.tsx 的 MarkdownView),这里只需要放开下面「点在链接/任务框上不开框」那道
 *   排除 —— 编辑模式下点在链接/任务框上也照样开块编辑,不再当它们自己的语义。
 * @param commitRef 框开着时放着「现在就收框、把字写回去」,框没开是 null。换文件、存盘、卸面板之前
 *   调用方先来这一下:⌥,、⌃X ⌃S 这类键不动焦点,等不到「失焦即存」,而字还只活在框里。
 */
export function useBlockEdit({
  onEdit,
  editMode = false,
  textRef,
  hostRef,
  scrollRef,
  zoom,
  path,
  commitRef
}: {
  onEdit: ((next: string) => void) | undefined
  editMode?: boolean
  textRef: RefObject<string>
  hostRef: RefObject<HTMLDivElement | null>
  scrollRef: RefObject<HTMLDivElement | null>
  zoom: number | undefined
  path: string | undefined
  commitRef?: MutableRefObject<(() => void) | null>
}): { onDblClick: (e: MouseEvent) => void; overlay: React.JSX.Element | null; undoBar: React.JSX.Element | null } {
  const [edit, setEdit] = useState<BlockEdit | null>(null)
  const [msg, setMsg] = useState<Msg | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const onEditRef = useRef(onEdit)
  onEditRef.current = onEdit
  /**
   * 焦点借出去那一刻先写出去的那一份。问完可能就换了文件、关了标签(M-x、找文件),框跟着卸载 ——
   * 字只活在框里的话,那时已经没有「原来那份」可写了。
   */
  const lentRef = useRef<string | null>(null)
  /**
   * 框里这一块现在在哪儿:`src` = 这一块还没动过的整份源文本,`by` = 开框时的下标要挪多少。
   *
   * 框开着时这份文件可能在别处被改掉(对话里的改动、别的标签):缓冲区这时是干净的,新内容直接换进来,
   * 照老下标写会把别人的字切碎。null = 别处改的正好是这一块,并不进去。
   */
  const rebase = (cur: BlockEdit): { src: string; by: number } | null => {
    const now = textRef.current
    const old = lentRef.current ?? cur.src
    if (now === old || now === cur.src) return { src: cur.src, by: 0 }
    const { start, end } = cur.part?.span ?? cur.span
    const stop = end + old.length - cur.src.length
    const by = spanShift(old, now, { start, end: stop })
    return by === null ? null : { src: now.slice(0, start + by) + cur.src.slice(start, end) + now.slice(stop + by), by }
  }
  /**
   * 「写完这一笔之后,把框开到第 index 块上」。插新块用:那一块此刻还不存在于 DOM 里,
   * 而框的几何要拿真元素量,所以只能等父组件把新文本渲染完。
   *
   * `src` 是那一笔写出去的整份文本 —— 对上了才开。不比对的话,任何一次**不相干**的重渲染
   * 都会把这个下标兑现掉,而那时候第 index 块早就是别的东西了。
   */
  const pendingRef = useRef<{ index: number; src: string } | null>(null)
  /**
   * **收框之后焦点还给谁。**
   *
   * 不给的后果不是"少了点贴心",是整块面板静默哑掉:框里的 textarea 是 `autoFocus` 的,
   * 四条收尾路(Esc / ⌘↩ / 操作条上的 ↑↓🗑 / 换文档)都是把它**卸载**掉,而卸载中的元素
   * 身上的焦点会掉回 `document.body`。掉到 body 之后两条路同时断:
   *   · 层栈是顺着 `activeElement.closest('[data-focus-region]')` 算的 ⇒ 塌成 `['global']`
   *     ⇒ `findScopeFor`(shared/store.ts)走默认分支 ⇒ **在 md 预览里按 ⌘F,查找栏弹在
   *     会话面板上**;
   *   · 面板级的键位挂在祖先的冒泡 handler 上 ⇒ 一记都收不到。
   * 和会话列表(history-inline-focus)、文件树(tree-inline-focus)是同一个洞的第三处。
   *
   * 还给**开框那一刻拿着焦点的人**:双击/单击的 mousedown 已经把焦点送到最近的可聚焦祖先
   * 上(真机上就是 `.editor__doc[tabindex=-1]`),所以这一刻读到的正是该还回去的落点。
   * 读不到实体元素(jsdom、或者这块正文压根没有可聚焦祖先拿得住焦点)时退到
   * `[data-focus-region]` 那个锚点 —— 对它 `focus()` 要是没有 tabIndex 就是静默空操作,
   * 不会比不还更坏。
   *
   * ⚠️ 「插一段」那两条**本来就不掉**(它们走 `pendingRef` 把框重开在新插的那一块上,
   *    新框的 `autoFocus` 自己把焦点接走了)。所以还焦点那一步必须带 `focusHomeless()` 闸,
   *    否则就成了把人正在打字的光标从新框里拽出来。
   */
  const backRef = useRef<HTMLElement | null>(null)
  const rememberBack = (): void => {
    const el = document.activeElement
    backRef.current =
      el instanceof HTMLElement && el !== document.body && el.isConnected
        ? el
        : (hostRef.current?.closest<HTMLElement>('[data-focus-region]') ?? null)
  }
  // 光标落在末尾。`autoFocus` 只负责聚焦、不管光标(默认停在开头),而人双击一块多半是想在
  // 后面接着写,不是从头插。插进来的新块例外:里面是占位文字,整段选中才对。
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    if (edit?.all) el.select()
    else el.setSelectionRange(el.value.length, el.value.length)
  }, [edit])
  // `text` 变**不**收框(那正是自己提交造成的),只认换文档。
  useEffect(() => {
    setEdit(null)
    setMsg(null)
    pendingRef.current = null
  }, [path])
  // 收框那一拍把焦点还回去(整段理由在 backRef 的声明处)。
  //
  // ⚠️ 为什么是 `useEffect` 而不是在那四处 `setEdit(null)` 旁边直接还:那一刻 textarea 还
  //    挂在 DOM 上、焦点还在它身上,`focusHomeless()` 判 false,一次都还不成。要等 React
  //    把它卸载完 —— 也就是这个 effect 跑的时候。而「插一段」那条重开框走的是 layout effect
  //    (早于 passive effect),轮到这里时新框的 `autoFocus` 已经把焦点接走,闸自然拦住。
  useEffect(() => {
    if (edit) return
    const back = backRef.current
    backRef.current = null
    if (focusHomeless()) returnFocusTo(back, scrollRef.current ?? hostRef.current)
  }, [edit, scrollRef, hostRef])
  // Esc / ⌃G / ⌃C ⌃K:丢掉改动。挂在取消链上而不是框自己的 onKeyDown 里:全屏阅读也在这条链上,
  // 而链在窗口的捕获阶段,先问到的是它 —— 改到一半按 Esc 退掉的会是全屏。
  useCancelable(
    CANCEL_LEVEL.INLINE,
    () => {
      if (document.activeElement !== inputRef.current) return false
      const base = edit && rebase(edit)?.src
      if (base && base !== textRef.current) onEditRef.current?.(base)
      setEdit(null)
      return true
    },
    edit !== null
  )
  // 浮条自己会走。6s 是「看完一句话 + 决定要不要撤」的量;撤销这条路不该长期占着屏幕一角,
  // 真要回退,git 那边一直在。
  useEffect(() => {
    if (!msg) return
    const t = setTimeout(() => setMsg(null), 6000)
    return () => clearTimeout(t)
  }, [msg])

  /**
   * 框该画在哪儿 —— 相对**滚动容器**的位置和尺寸。
   *
   * 绝对定位是相对滚动容器的 **padding box** 量的,而 getBoundingClientRect 给的是 border
   * box —— 差一个 clientLeft/clientTop(有边框时才非 0)。scrollLeft/Top 则是因为 rect 是
   * 视口坐标、而定位用的是内容坐标。
   *
   * ⚠️ left/top 用**缩放后**的距离,width/height 用**未缩放**的尺寸:框自己也套一层同样的
   *    scale(见下面 overlay 的 style),两下合起来才和正文严丝合缝。真机探针按 ±1px 钉着。
   */
  const geomOf = (r: DOMRect): Pick<BlockEdit, 'left' | 'top' | 'width' | 'height'> | null => {
    const host = hostRef.current
    if (!host) return null
    const scroller = scrollRef.current ?? host
    const scale = zoom ?? 1
    const base = scroller.getBoundingClientRect()
    return {
      left: r.left - base.left - scroller.clientLeft + scroller.scrollLeft,
      top: r.top - base.top - scroller.clientTop + scroller.scrollTop,
      width: r.width / scale,
      height: r.height / scale
    }
  }

  /** 把框开在第 `idx` 块上(整块模式)。区间、对齐、几何都**现场重算** —— 见 onDblClick 的注释。 */
  const openBlock = (idx: number, all = false): void => {
    const host = hostRef.current
    const src = textRef.current
    const spans = host && blockSpans(src)
    const els = spans && alignBlocks(host, spans)
    const g = els?.[idx] && geomOf(els[idx].getBoundingClientRect())
    if (!spans || !g) return
    rememberBack()
    lentRef.current = null
    setEdit({ src, span: spans[idx], index: idx, text: blockText(src, spans[idx]), all, ...g })
  }

  // 插完一块之后把框开到它身上。没有依赖数组 = 每次渲染都来看一眼,但只有 `src` 对上的那一次
  // 才兑现(而兑现本身会再触发一次渲染,那时 pending 已经是 null)。
  useLayoutEffect(() => {
    const p = pendingRef.current
    if (!p || p.src !== textRef.current) return
    pendingRef.current = null
    openBlock(p.index, true)
  })

  /**
   * 浮条要贴的位置 = 刚动过的那一块的左上角 + 它的高。见 `Msg.at`。
   * 带上高是因为块顶太靠上时浮条要翻到块**下面**去(见 `undoBar` 的 `is-below`),那时候
   * 需要的是下沿 —— CSS 里拿不到,只能这儿一起算好。
   */
  const atOf = (b: BlockEdit): { left: number; top: number; h: number } => ({
    left: b.left,
    top: b.top,
    h: b.height
  })

  /** 写一笔。没真变就不写(别把文件弄脏),和开框前(`before`)不一样就留一条可撤销的浮条。 */
  const write = (next: string, before: string, label: string, at?: { left: number; top: number; h: number }): void => {
    if (next !== textRef.current) onEditRef.current?.(next)
    if (next !== before) setMsg({ text: label, undo: before, wrote: next, at })
  }

  /**
   * 把框里的字并进源文本。`next` = null:框被清空了(见 commit)。`at` 是这一块现在的开头。
   * 整个 null = 并不进去(见 rebase)。
   */
  const merged = (cur: BlockEdit, value: string): { before: string; next: string | null; at: number } | null => {
    const now = rebase(cur)
    if (!now) return null
    const { src, by } = now
    const to = <T extends CellSpan>(s: T): T => ({ ...s, start: s.start + by, end: s.end + by })
    const at = (cur.part?.span ?? cur.span).start + by
    if (!cur.part) return { before: src, next: replaceBlock(src, to(cur.span), value), at }
    const swap = cur.part.kind === 'cell' ? replaceCell : replaceItem
    return { before: src, next: swap(src, to(cur.part.span), value), at }
  }

  /** 并不进去:没动过字就当没开过框;动过的剪进剪切历史,拿得回来。 */
  const salvage = (cur: BlockEdit, value: string): void => {
    if (value === cur.text || !value.trim()) return
    killText(value)
    message('这一块刚在别处改过,没写进去 · 你打的字按 ⌃Y 粘出来')
  }

  /** 焦点借出去:先写一笔,框留着(见 lentRef)。 */
  const lend = (el: HTMLTextAreaElement, cur: BlockEdit): void => {
    const next = merged(cur, el.value)?.next
    if (!next || next === textRef.current) return
    lentRef.current = next
    onEditRef.current?.(next)
  }

  /**
   * 提交:把框里的文本写回去。三条路 —— 整块 / 表格的一格 / 列表的一条。
   *
   * null = 框被清空了 ⇒ 当取消(整块和列表项都这样;表格那一格**不会**返回 null,把一格清空
   * 是合法的,表格的形状不会变)。
   */
  const commit = (): void => {
    const el = inputRef.current
    const cur = edit
    setEdit(null)
    if (!el || !cur) return
    const m = merged(cur, el.value)
    if (!m) return salvage(cur, el.value)
    // 清空当取消:借出去时写过的那一笔也退回去。
    const label = cur.part ? (cur.part.kind === 'cell' ? '改了这一格' : '改了这一条') : '改了这一块'
    write(m.next ?? m.before, m.before, label, atOf(cur))
  }
  // 每次渲染重钉:commit 闭包着这一次的 `edit`。layout effect:面板被整个卸掉时,外层的清理先跑、
  // 这儿的后跑,外层还够得着它。
  useLayoutEffect(() => {
    if (!commitRef) return
    commitRef.current = edit ? commit : null
    return () => {
      commitRef.current = null
    }
  })

  /**
   * 操作条上那几个按钮(上移 / 下移 / 前插 / 后插 / 删除)。
   *
   * 两步,顺序不能反:① 先把框里改过的字**并进去**(不然点一下删除就把人刚敲的东西吞了);
   * ② 在**并完之后**的文本上重算区间 —— 上一份文本里的下标在这儿已经是废的。
   *
   * ⚠️ 做完**收框**。块挪了位置,而框的几何是双击那一刻量死的(见下面 overlay 上的注释),
   *    留着它就会和正文错开。代价是连着上移两格要双击两次 —— 拿"框和块永远对得上"换的,
   *    比一个会飘的框划算。插新块是唯一的例外:那一块是凭空来的,不顺手把框开上去,人就得
   *    自己去找那段占位文字在哪儿。所以它走 `pendingRef`,等新文本渲染完再开(几何得量真元素)。
   */
  const act = (kind: 'up' | 'down' | 'del' | 'add-up' | 'add-down'): void => {
    const el = inputRef.current
    const cur = edit
    if (!el || !cur) return
    const m = merged(cur, el.value)
    setEdit(null)
    // 每一条回执都带上那一块的位置 —— 包括"没做成"那几条:人正盯着那儿等结果,
    // 把"为什么没做"扔到对角去说等于没说。
    const at = atOf(cur)
    if (!m) {
      setMsg({ text: '这一块刚在别处改过,这一下没做', at })
      return salvage(cur, el.value)
    }
    const base = m.next ?? m.before
    const spans = blockSpans(base)
    // 别处在前面加减过块的话,开框时数的第几块已经不是它了。
    const index = m.before === cur.src ? cur.index : (spans?.findIndex((s) => m.at < s.end) ?? -1)
    // 这一下没做成,框也已经收了:改过的字照样写回去。
    const refuse = (text: string): void => {
      write(base, m.before, text, at)
      if (base === m.before) setMsg({ text, at })
    }
    if (!spans || !spans[index]) return refuse('这份文档的结构变了,这一下没做')
    if (kind === 'del') {
      const next = removeBlock(base, spans, index)
      if (next === null) refuse('删不掉:删了上下两块会黏成一块,那是改整份文档的结构')
      else write(next, m.before, '删掉了这一块', at)
      return
    }
    if (kind === 'add-up' || kind === 'add-down') {
      const d = kind === 'add-up' ? -1 : 1
      const next = insertBlock(base, spans, index, d)
      if (next === null) return refuse('插不进去:插完这一段会和上下黏成一块')
      pendingRef.current = { index: d < 0 ? index : index + 1, src: next }
      write(next, m.before, d < 0 ? '在上面插了一段' : '在下面插了一段', at)
      return
    }
    const dir = kind === 'up' ? -1 : 1
    if (!spans[index + dir]) return refuse(dir < 0 ? '已经是第一块了' : '已经是最后一块了')
    const next = moveBlock(base, spans, index, dir)
    if (next === null) refuse('换不了位:换完上下两块会黏成一块')
    else write(next, m.before, dir < 0 ? '上移了一格' : '下移了一格', at)
  }

  const onDblClick = (e: MouseEvent): void => {
    const host = hostRef.current
    if (!host) return
    // ⚠️ `Element` 而不是 `HTMLElement`:双击一张 mermaid 图时 `e.target` 是 SVG 里的
    //    `<path>` / `<rect>` —— 那些是 **SVGElement**。判窄了的表现是"图双击没反应",
    //    而别的块都好好的(2026-09-24 真机探针 MDB-4 抓到的;jsdom 里没有真 SVG,
    //    那一层永远试不出来)。`closest` / `contains` 在 SVGElement 上一样有。
    const target = e.target instanceof Element ? e.target : null
    if (!target || !host.contains(target)) return
    // 插在正文里的评论卡:在里面双击选词、点按钮是在用那张卡,不是要改它上面那一块。
    if (target.closest('.rvchat-slot')) return
    // 这两样东西的"双击"另有含义:链接会被打开(两次),任务框会被翻两下。抢过来开编辑框
    // 只会让人莫名其妙,而且他要的多半也不是改源码。
    // 编辑模式下这条排除放开——那时用户点这两样东西**就是**要改文字(链接的导航已经在
    // link-open.tsx 那边短路掉了,任务框的打勾在 ui-shared.tsx 那边整段没接监听)。
    if (!editMode && (target.closest('a') || target.closest('input[data-task-src]'))) return
    // 区间和对齐都在**双击这一下现场算**,不预先算好存着:正文的 DOM 会被重写(换主题、
    // 改文本),存下来的元素引用过一会儿就是废的。代价是一次 lexer,而这是人手的节奏。
    const src = textRef.current
    const spans = blockSpans(src)
    const els = spans && alignBlocks(host, spans)
    if (!spans || !els) return // 自检没过 ⇒ 这份文档整篇不给块编辑(见 md-blocks.ts 文件头)
    const idx = els.findIndex((el) => el.contains(target))
    if (idx < 0) return
    // 表格和列表再往里切一层:双击一格只改那一格(不用在一坨 `|` 里数列),双击一条只改那一条
    // (不用把二十行塞进一个框)。切不开就退回整块 —— 那时行为和阶段 1 一模一样。
    //
    // ⚠️ 顺序:格子优先。表格可以长在列表项里(用户 2026-09-25 报的那份文档就是),那时两层
    //    都命中 —— 人点的是格子,要的就是格子。
    const part = cellAt(src, host, target) ?? itemAt(src, host, target)
    const g = geomOf(part?.rect ?? els[idx].getBoundingClientRect())
    if (!g) return
    rememberBack()
    lentRef.current = null
    setEdit({
      src,
      span: spans[idx],
      index: idx,
      part: part ? { kind: part.kind, span: part.span } : undefined,
      text: part ? src.slice(part.span.start, part.span.end) : blockText(src, spans[idx]),
      ...g
    })
    // 双击默认会选中一个词,那段高亮会从框底下透出来。
    window.getSelection()?.removeAllRanges()
  }

  const overlay = !edit ? null : (
    /* 绝对定位盖在被编辑的块上,**住在滚动容器里** —— 于是滚动时它自己跟着走,不用监听
       scroll 重算位置。
       ⚠️ 位置在双击那一刻量死,之后不跟着重排走:编辑期间正文不会重排(text 没变),而窗口
          若真被拖动改了版,框会和底下的块错开 —— 那时 Esc 重开一次即可。为此监听 resize
          的代价(每次渲染重量一遍几何)不值得。 */
    <div
      className="mdview-edit"
      style={{
        left: edit.left,
        top: edit.top,
        width: edit.width,
        transform: zoom !== undefined && zoom !== 1 ? `scale(${zoom})` : undefined,
        transformOrigin: '0 0'
      }}
    >
      {/* **非受控**(defaultValue + ref 读值)。受控的话每敲一个字都要走一遍 setState →
          重渲染 → marked 重新解析全文,而正文动辄几万字。编辑期间 React 一次都不该被惊动。 */}
      <textarea
        ref={inputRef}
        className="mdview-edit__input"
        defaultValue={edit.text}
        spellCheck={false}
        autoFocus
        // 一格 / 一条多半就一行,跟整块用同一个下限会把框撑得比它高出一截。
        style={{ height: Math.max(edit.height, edit.part ? 28 : 48) }}
        onInput={(e) => {
          // 内容变高就跟着长(非受控,只能自己改 style)。先归零再读 scrollHeight,
          // 否则框只会变高、再也缩不回去。
          const el = e.currentTarget
          el.style.height = 'auto'
          el.style.height = `${el.scrollHeight}px`
        }}
        onKeyDown={(e) => {
          // ⚠️ 一律 stopPropagation:这块正文外面挂着整套 emacs 裸键 + 取消栈,不拦的话在框里
          //    敲 Esc 会顺手关掉别的东西、敲 n/p 会跳行(见 bare-keys.ts)。
          //
          // ⚠️⚠️ **组字中的这两记一律放行**(2026-09-25 用户报的)。中文输入法把候选词上屏用的
          //    就是 ↩,取消候选用的就是 Esc —— 这时候两记都**是输入法的**,不是我们的。抢了的
          //    表现是:打「你好」按回车想上屏,框当场存盘关掉,而屏幕上只留下半截拼音。
          //    Esc 同理:本该只收掉候选框,结果整个编辑框没了,刚敲的字全丢。
          //    判据用 `nativeEvent.isComposing`,和本仓别处一致(chat-views 的对话输入框、
          //    butler-hub、overlays、tasks 搜索框都是这一条;cancel-stack.ts:243 那段注释
          //    写着「这个坑本仓在别处栽过」——md 这处就是当时漏掉的那一个)。
          //    放行之后仍然走到底下那句 stopPropagation:键不归我们处理,但也不该漏给外面那套
          //    裸键(组字中按 n/p 会跳行是同一个坑的另一面)。
          if (e.nativeEvent.isComposing) {
            e.stopPropagation()
            return
          }
          // 改一格 / 一条时**光秃秃的 ↩ 就提交** —— 这两样都跨不了行(换行会被压成空格,见
          // replaceCell / replaceItem),留着换行键没有意义,而逐格逐条改是要连着按的。
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (edit.part && !e.shiftKey))) {
            e.preventDefault()
            e.stopPropagation()
            commit()
            return
          }
          e.stopPropagation()
        }}
        // 点到别处 = 保存(和编辑器那边失焦即存是同一套直觉)。Esc 走的是卸载,React 不给
        // 卸载中的元素派 blur,所以这两条不会打架。
        onBlur={(e) => {
          const to = e.relatedTarget
          if (!to?.closest(BORROWERS)) return commit()
          // 边打边找只在这个框里走,换不了文件。
          if (!to.matches('[data-isearch-sink]')) lend(e.currentTarget, edit)
          watchLoan(e.currentTarget, commit)
        }}
      />
      {/* ⚠️ 每个按钮都要 `onMouseDown` 里 preventDefault:不拦的话按下去的第一件事是 textarea
          失焦 ⇒ 走 onBlur ⇒ commit() 把框关了,等 click 派到的时候 `edit` 已经是 null,
          表现是"点删除没反应"(而且还顺手存了一次)。 */}
      <div className="mdview-edit__bar" onMouseDown={(e) => e.preventDefault()}>
        {/* 改一格 / 一条时**不给**这几个 —— 它们动的是整块(整张表、整个列表),摆在一个
            盖着单元格 / 单条的框上只会让人以为删的是这一格、这一条。要动整块就双击它外面那圈。 */}
        {!edit.part && (
          <>
            <button type="button" className="mdview-edit__op" onClick={() => act('up')} title="上移一格" aria-label="上移一格">
              ↑
            </button>
            <button type="button" className="mdview-edit__op" onClick={() => act('down')} title="下移一格" aria-label="下移一格">
              ↓
            </button>
            {/* 三组之间的缝(移动 | 插入 | 删除)。`aria-hidden`:纯视觉分组,不加它读屏会念出
                两个空节点。宽度是留白不是竖线,理由见 styles.css 的 .mdview-edit__sep。 */}
            <span className="mdview-edit__sep" aria-hidden="true" />
            {/* 插进来的是一段**占位文字**,框会自动开在它身上、整段选中 —— 敲第一个字就顶掉。
                markdown 里没有"空段落",插个空的等于文件改了而屏幕上什么都没变。 */}
            <button type="button" className="mdview-edit__op" onClick={() => act('add-up')} title="在上面插一段" aria-label="在上面插一段">
              +↑
            </button>
            <button type="button" className="mdview-edit__op" onClick={() => act('add-down')} title="在下面插一段" aria-label="在下面插一段">
              +↓
            </button>
            <span className="mdview-edit__sep" aria-hidden="true" />
            <button
              type="button"
              className="mdview-edit__op mdview-edit__op--danger"
              onClick={() => act('del')}
              title="删掉这一块"
              aria-label="删掉这一块"
            >
              ×
            </button>
          </>
        )}
        <span className="mdview-edit__hint">
          {/* ⚠️ 回车用 `↩︎`,**不要写裸的 `↩`**(2026-09-25 用户报的)。U+21A9 这个码位
              同时在 **emoji 集合**里,而本机 Noto Color Emoji 也覆盖它 —— Chromium 的字体回退
              会挑中彩色 emoji 字形,于是这行 11px 小灰字里蹦出一颗蓝底圆角方块,和旁边的
              `⌘` / `Esc` 完全不是一路语言(一档就是靠"全是字符"立起来的,见
              设计文档 §2)。
              U+FE0E 是「文本呈现」变体选择符,强制回退走非 emoji 字体(本机 DejaVu Sans /
              Sarasa Fixed SC 都有这个字形)。⚠️ 它是**零宽不可见字符**,别当脏数据删掉;
              也别改成 ↵(U+21B5)—— 那个能躲开 emoji 但形状不是钩箭头。 */}
          {edit.part ? '↩︎' : window.api.platform === 'darwin' ? '⌘↩︎' : 'Ctrl+↩︎'}{' '}
          保存 · Esc 取消
        </span>
      </div>
    </div>
  )

  /* 写完一笔的回执 + 退路。
     2026-09-25 之前它钉在面板右下角、住在滚动容器**外面**(理由是"不跟着正文滚")。用户报
     「这个提示为什么在右下角,我希望在修改处」—— 换成贴着刚动过的那一块(和 overlay 同一个
     坐标系,所以 ui-shared 把它挪进了滚动容器里、和 overlay 并排)。
     ⚠️ 代价是它**会跟着正文滚**了。这是有意接受的:它只活 6 秒,而这 6 秒里人的视线就在改动
        处 —— 原先那条"滚走就白给"的理由,换个位置之后反过来成立了(钉在角上才是白给)。
     ⚠️ `top` 上再翻一个自身高度(CSS 的 translateY(-100%))把它提到块的上沿**外面**:
        盖住刚写完的字等于让人没法确认写对没有。
     ⚠️ 块太靠上(top < 48px)时上面翻不下了 —— 那时候锚点换成块的**下沿**(top + h),再往下
        推 6px,见 `.mdview-undo--at.is-below`。锚点和 transform 必须成对换,单换一个就是压字。 */
  const below = !!msg?.at && msg.at.top < 48
  const undoBar = !msg ? null : (
    <div
      className={`mdview-undo${msg.at ? ' mdview-undo--at' : ''}${below ? ' is-below' : ''}`}
      role="status"
      style={msg.at ? { left: msg.at.left, top: below ? msg.at.top + msg.at.h : msg.at.top } : undefined}
    >
      <span className="mdview-undo__text">{msg.text}</span>
      {msg.undo !== undefined && (
        <button
          type="button"
          className="mdview-undo__btn"
          onClick={() => {
            setMsg(null)
            if (msg.wrote !== textRef.current) return message('这份文件后来又改过,撤不回去了')
            onEditRef.current?.(msg.undo ?? '')
          }}
        >
          撤销
        </button>
      )}
    </div>
  )

  return { onDblClick, overlay, undoBar }
}
