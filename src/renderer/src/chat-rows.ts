// 聊天时间线虚拟滚动的算术 —— 纯函数，零 React/DOM。
//
// 承接 设计文档 阶段 1。和 `editor/git-rows.ts`/
// `editor/virtual-rows.ts` 同一个数学内核(前缀和 + 二分找窗口),但有一处根本不同、不能照搬：
//
//   git/magit 的行高**要么恒定、要么按 kind 离散取值**——不用量 DOM，任意一行的偏移量能纯算出来。
//   聊天气泡完全不是这么回事：markdown 表格、代码块、工具卡的 diff/io、图片……真实高度只有
//   挂载并布局之后才知道，而且流式追加、展开 diff 卡、图片 onload 都能让**已经挂载过**的行
//   事后变高。所以这里的前缀和不是"算死"，而是"渲染 → 测量 → 回写高度 → 前缀和跟着更新"这个
//   闭环里的后半段——高度表(`ChatRowHeights`)本身来自 `use-measured-heights.ts` 那个 hook，
//   这个文件只管"给定一份高度表，第 i 行的偏移量是多少、给定 scrollTop 该挂哪几行"。
//
// ⚠️ 前缀和算出来的数组本身**已经是像素**(不是"单位数")，所以复用 `editor/virtual-rows.ts` 的
// `windowFor`/`scrollToIndex` 时传 `rowH = 1`——那两个函数的 `pre[i] * rowH` 在这里就是
// `pre[i] * 1 = pre[i]`，等于直接吃像素前缀和，不用重新实现一遍二分。

import { scrollToIndex, windowFor, type VirtualWindow } from './editor/virtual-rows'
import type { ChatItem, UserChatItem } from './chat-types'

/** `groupSections`(chat-log.ts)的返回元素形状——结构一致，这里不反向 import 避免循环。 */
export interface ChatSection {
  key: string
  user: UserChatItem | null
  body: ChatItem[]
}

/**
 * 会话超过这个"展开后的行数"才启用虚拟滚动，行数按阶段 0 的真实数据分布定
 * (p90=834 / p95=1413 / max=4116)——先上线用偏高阈值，把"退化行为"(阶段 3~6 补齐前，
 * TurnHud/⌖定位/键盘光标跨窗口没有完全打通)暴露的会话数压到最少，覆盖约 8~10% 的真实
 * 会话(那批本来就是"几千行"的极端案例，窗口化的收益本来就集中在他们身上)。等阶段 3~6
 * 补齐、退化行为清零之后，再考虑下调到 ~300(阶段 0 的建议，留给那时候再改这一个数字)。
 */
export const CHAT_VIRTUALIZE_MIN = 900

/** 首帧兜底估计值——探针还没测出真实行高之前用它算一版窗口，下一帧测出真实值后自动收窄。 */
export const CHAT_ROW_H_FALLBACK = 80

/** 滚动容器高度的首帧兜底估计值(同 `editor/git-rows.ts` 的 `GIT_VIEWPORT_H_FALLBACK`)。 */
export const CHAT_VIEWPORT_H_FALLBACK = 600

/**
 * 一条对话「上次读到哪儿」:视口顶边压着的那一格(`row`,行 id),它的顶边在视口顶边下方 `delta`
 * (渲染空间)。`top` / `gap` 是那时的 `scrollTop` 和离底多远,只用来算「从那时到现在变了多少」,
 * 不拿来当位置。
 */
export interface ChatScrollMemo {
  row: string
  delta: number
  top: number
  gap: number
}

/** 展开后的一行——提问头自己一行，回答里每个 body item 各一行(阶段 0 的发现：粒度必须是
 *  行，不能是 section，因为同一 section 内的 body 行数能到几千)。`id` = 该行对应
 *  `ChatItem`/`UserChatItem` 自己的 `id`（全 tab 单调，唯一），用它当高度表的 key。 */
export interface ChatFlatRow {
  id: number
  sectionIndex: number
  isUser: boolean
}

/** 把 `sections` 展开成"每一行"的序列——纯粹的结构变换，窗口计算和分组切片都基于它。 */
export function flattenChatRows(sections: readonly ChatSection[]): ChatFlatRow[] {
  const rows: ChatFlatRow[] = []
  for (let si = 0; si < sections.length; si++) {
    const sec = sections[si]
    if (sec.user) rows.push({ id: sec.user.id, sectionIndex: si, isUser: true })
    for (const it of sec.body) rows.push({ id: it.id, sectionIndex: si, isUser: false })
  }
  return rows
}

/** 高度表——已测量的(`known`,按行 id 存)+ 还没测过的行的兜底估计值(`estimate`)。 */
export interface ChatRowHeights {
  known: ReadonlyMap<number, number>
  estimate: number
}

export function createChatHeights(estimate = CHAT_ROW_H_FALLBACK): ChatRowHeights {
  return { known: new Map(), estimate }
}

export function chatRowHeight(h: ChatRowHeights, id: number): number {
  return h.known.get(id) ?? h.estimate
}

/**
 * 记一次测量结果，返回**新的**高度表——不是原地改。
 *
 * ⚠️ 值没变就原样返回旧引用(不新建 Map)：`use-measured-heights.ts` 的 `useState` 靠这个
 * 短路——`ResizeObserver` 在缩放/字体加载时可能反复报告同一个高度，每次都新建对象的话，
 * 窗口外的行每次也要重新走一遍 `useMemo` 依赖比较，几千行时这是白费的一轮。
 */
export function setChatRowHeight(h: ChatRowHeights, id: number, px: number): ChatRowHeights {
  if (h.known.get(id) === px) return h
  const known = new Map(h.known)
  known.set(id, px)
  return { known, estimate: h.estimate }
}

/**
 * 相邻两行之间的可见间距——`.chat__log`/`.chat__section` 都是 `display:flex;
 * flex-direction:column; gap: 8px`(两层刚好同一个数,同一 section 内部相邻两行、跨
 * section 边界的相邻两行,视觉上都是这一条缝)。前缀和不把它算进去的话,几千行的会话
 * 光是缝隙就能攒出几万像素的落差——滚动条长度对不上实际内容,表现是"越滚越偏"。
 *
 * ⚠️ 这个数和 styles.css 那两条 `gap: 8px` 是**同一个事实的两处写法**,由
 * `styles.lint.test.ts` 的一条守卫钉住,改一处要跟着改另一处。
 */
export const CHAT_ROW_GAP = 8

/**
 * 给 `rows` 逐行按高度表算像素前缀和,长度 `rows.length + 1`——**含**行间距(见
 * `CHAT_ROW_GAP`):每一行的尾缝记在它自己头上(最后一行没有尾缝,flex gap 不会加在
 * 最后一个子元素后面)。
 */
export function chatPrefixPx(rows: readonly ChatFlatRow[], h: ChatRowHeights): number[] {
  const out = new Array<number>(rows.length + 1)
  out[0] = 0
  for (let i = 0; i < rows.length; i++) {
    out[i + 1] = out[i] + chatRowHeight(h, rows[i].id) + (i + 1 < rows.length ? CHAT_ROW_GAP : 0)
  }
  return out
}

/**
 * 算这一帧要挂哪几行——`pre` 已经是像素前缀和,所以 `rowH` 恒为 1(见文件头注释)。
 * `keep` 同 `windowFor` 的语义:必须挂上的那一行(比如键盘光标所在的行),不在窗口里时
 * 把窗口撑到包住它。
 */
export function chatWindow(
  pre: readonly number[],
  scrollTop: number,
  viewportH: number,
  overscan = 6,
  keep = -1
): VirtualWindow {
  return windowFor(pre, 1, scrollTop, viewportH, overscan, keep)
}

/** 两个窗口挂的行、两头垫片、总高是否完全一样——一样的话下游(切片、垫片)没有任何要重算的。 */
export function sameChatWindow(a: VirtualWindow, b: VirtualWindow): boolean {
  return (
    a.from === b.from &&
    a.to === b.to &&
    a.padTop === b.padTop &&
    a.padBottom === b.padBottom &&
    a.total === b.total
  )
}

/**
 * 滚动那一帧要不要让 ChatTimeline 重渲(optimization-review-2026-10-30 §4 P7)。
 *
 * 窗口带着 overscan,同一批行里的小幅滚动算出来的窗口和当前挂着的那份一模一样 —— 以前
 * 照样每帧 setState(scrollTop)、整棵 ChatTimeline 重渲一次,只为算出同一个窗口。
 * `cur`/`pre` 为 null(还没算过窗口)时一律要。
 */
export function chatWindowNeedsUpdate(
  pre: readonly number[] | null,
  cur: VirtualWindow | null,
  scrollTop: number,
  viewportH: number
): boolean {
  if (!pre || !cur) return true
  return !sameChatWindow(cur, chatWindow(pre, scrollTop, viewportH))
}

/**
 * `chatWindow` 算出来的 `padTop`/`padBottom` 是"跳过的那些行,含它们彼此之间的缝"这个
 * 口径——但真拿它当一个垫片 `<div>` 的高度、塞进 `.chat__log` 那个 `gap:8px` 的 flex 容器
 * 里时,CSS 的 `gap` 会在垫片和相邻的真实内容之间**再自动插一条 8px 缝**,和这条缝在
 * 数字里算过没算过是两回事,两边对不上就会把窗口内的行往下(或不够高)推偏几像素、越滚
 * 越飘。这个函数把这条 CSS 会自己补的缝从垫片本身的高度里扣掉——**只有上垫片要扣,下垫片
 * 不用**,原因是 `chatPrefixPx` 的约定是"每一行的尾缝记在它自己头上":
 *
 *   · 上垫片挡在**被跳过的前缀**上,`padTop` 已经把"跳过的最后一行到第一条可见行之间那条
 *     缝"算进去了(它是被跳过那行的尾缝)——CSS 在垫片和第一条可见行之间自动补的那条缝
 *     和这条是同一条,不扣的话就是数了两遍。
 *   · 下垫片挡在**被跳过的后缀**上,`padBottom` 算的是"从第一条被跳过的行开始",不含
 *     它和上一条可见行之间那条缝(那条缝已经记在最后一条可见行的尾缝里,不在 `padBottom`
 *     的算法范围内)——CSS 在最后一条可见行和下垫片之间自动补的那条缝,补的正好是这条,
 *     不扣。
 *
 * 具体数字验过的用例见 chat-rows.test.ts。
 */
export function chatSpacerPx(win: Pick<VirtualWindow, 'padTop' | 'padBottom'>): {
  padTop: number
  padBottom: number
} {
  return {
    padTop: win.padTop > 0 ? Math.max(0, win.padTop - CHAT_ROW_GAP) : 0,
    padBottom: win.padBottom
  }
}

/** 把第 `index` 行(展开后的绝对下标)滚进视野要的新 scrollTop;不用动就返回 null。 */
export function chatScrollToIndex(
  pre: readonly number[],
  scrollTop: number,
  viewportH: number,
  index: number,
  marginRows = 3
): number | null {
  return scrollToIndex(pre, 1, scrollTop, viewportH, index, marginRows)
}

/** 窗口切片之后、渲染真正要用的一组——一个 section 的"落在窗口内那一截"。 */
export interface ChatVirtualGroup {
  sectionIndex: number
  key: string
  /** 这个 section 的提问头在不在窗口内——`null` 表示不画(这一组是接着上一个 section 往下
   *  滚的中段,提问头本身已经滚出窗口上沿,阶段 2 允许的降级:不重复画头,也不强行把头
   *  拽回来)。 */
  user: UserChatItem | null
  /** 只含窗口内那一截 body item,不是整个 section 的 body。 */
  body: ChatItem[]
}

/**
 * 把 `[from, to)` 这个展开后的绝对行区间,按 section 重新聚成组——组首在场就带提问头,
 * 不在场就是纯 body 续段。纯粹的结构切片,不做任何 DOM/高度相关的事,可以直接拿合成
 * sections 单测。
 */
export function sliceChatWindow(
  sections: readonly ChatSection[],
  from: number,
  to: number
): ChatVirtualGroup[] {
  const groups: ChatVirtualGroup[] = []
  let flatIdx = 0
  for (let si = 0; si < sections.length; si++) {
    const sec = sections[si]
    const secStart = flatIdx
    const userRows = sec.user ? 1 : 0
    const bodyBase = secStart + userRows
    flatIdx = bodyBase + sec.body.length
    if (flatIdx <= from || secStart >= to) continue // 这个 section 和窗口没有交集
    const userIncluded = userRows > 0 && secStart >= from && secStart < to
    const bodyFromIdx = Math.max(0, from - bodyBase)
    const bodyToIdx = Math.min(sec.body.length, to - bodyBase)
    const body = bodyToIdx > bodyFromIdx ? sec.body.slice(bodyFromIdx, bodyToIdx) : []
    if (!userIncluded && body.length === 0) continue // 区间边界卡在这个 section 的缝隙里
    groups.push({ sectionIndex: si, key: sec.key, user: userIncluded ? sec.user : null, body })
  }
  return groups
}

/** 这份 sections 展开之后一共多少"行"——阈值判据用它,不是 `sections.length`(阶段 0 的发现)。 */
export function totalChatRows(sections: readonly ChatSection[]): number {
  let n = 0
  for (const sec of sections) n += (sec.user ? 1 : 0) + sec.body.length
  return n
}

/**
 * 阶段 3(TurnHud 停靠线虚拟化改造)——每个 section 在"展开后行序列"里的起始下标(它的
 * 提问头,如果有的话;没有提问头就是它第一条 body item)。配合 `chatPrefixPx` 算出来的
 * 像素前缀和,就能把"第几行"换算成"第几轮"——`sectionAtOffset` 就是干这件事的。
 */
export function sectionRowStarts(sections: readonly ChatSection[]): number[] {
  const starts = new Array<number>(sections.length)
  let flatIdx = 0
  for (let si = 0; si < sections.length; si++) {
    starts[si] = flatIdx
    flatIdx += (sections[si].user ? 1 : 0) + sections[si].body.length
  }
  return starts
}

/**
 * 从 `row` 那一格往回(-1)/ 往前(1)数第 `n` 条提问,回它在第几轮;那个方向上一条都没有就 null。
 *
 * 往回时站在一轮的回答里,第一站是**这一轮自己**的提问 —— 已经站在提问上才去上一轮(同 shell
 * 里 ⌃C ⌃P:在一段输出中间按,先回到产生它的那条命令)。不够 `n` 条就停在最远的那条。
 * `row` 不在数据里(还没有光标、光标在末尾那张权限卡上)算在时间线末尾。
 */
export function promptFrom(
  sections: readonly ChatSection[],
  row: number | null,
  dir: 1 | -1,
  n: number
): number | null {
  const rows = flattenChatRows(sections)
  const i = rows.findIndex((r) => r.id === row)
  const at = i < 0 ? rows.length : i
  const asks = (dir < 0 ? rows.slice(0, at).reverse() : rows.slice(at + 1)).filter((r) => r.isUser)
  return asks[Math.min(n, asks.length) - 1]?.sectionIndex ?? null
}

/**
 * 给定"停靠线"对应的文档坐标 `probe`(= `scrollTop + HUD_LEAD`,推导见 App.tsx 里 TurnHud
 * 的头注),算这一刻横条该指着第几轮——**最后一个**起始偏移量落在停靠线之上的 section。
 *
 * 这是 App.tsx 里原来那段"对 `.chat__section` 的 `getBoundingClientRect()` 做二分"的替身:
 * 原写法要求每个 section 都是真实 DOM 节点,虚拟滚动开启后窗口外的 section 根本不在 DOM 里,
 * 二分的输入集合是残缺的。这里改成对**前缀和数组**二分,不用等谁挂载——`starts[si]` 天生就是
 * "跳过窗口化"之后仍然拿得到的数字(它是 `chatPrefixPx` 的推导结果,不是量出来的)。
 *
 * ⚠️ `pre` 必须是同一份 `sections`/`chatRows` 算出来的前缀和,`starts` 也必须是同一份
 * `sections` 算出来的——两者的下标空间(展开后的行序号)必须对得上,调用方(App.tsx)负责
 * 保证这一点(它们本来就是同一次 `useMemo` 链路的产物)。
 */
export function sectionAtOffset(starts: readonly number[], pre: readonly number[], probe: number): number | null {
  let lo = 0
  let hi = starts.length - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (pre[starts[mid]] < probe) {
      hit = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return hit < 0 ? null : hit
}
