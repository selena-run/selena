// 虚拟滚动的算术 —— **纯函数,零 React、零 DOM**。
//
// 聊天(chat-rows.ts)、改动列表(git-rows.ts)、csv 预览共用同一个「前缀和 + 二分」内核:
// `pre[i]` 是第 i 行**之前**累计了多少个单位,长度是行数 + 1,末项是总数。每种列表自己算
// `pre`,这里只管「给一个滚动位置,该挂哪几行」。
//
// ⚠️ 关键在于**不需要量 DOM**:偏移量全从 `pre` 里来。换成"挂上去再量"的话,窗口算术会依赖
// 渲染结果、而渲染又依赖窗口算术 —— 那是个环,表现是滚动时的抖动与偶发跳位,而且没法单测。

/**
 * 第一个「累计单位 > u」的下标 —— 也就是 `u` 这个位置落在第几行。
 *
 * ⚠️ 用 `>` 而不是 `>=`:行 `i` 覆盖的是 `[pre[i], pre[i+1])` 这个左闭右开区间。写成 `>=`
 * 时,正好落在边界上的 scrollTop 会算成**上一行** —— 一行的偏差,表现是滚到底时最后一行
 * 被垫片盖掉半截。
 */
export function indexAtUnit(pre: readonly number[], u: number): number {
  let lo = 0
  let hi = pre.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (pre[mid + 1] > u) hi = mid
    else lo = mid + 1
  }
  return Math.min(lo, Math.max(0, pre.length - 2))
}

export interface VirtualWindow {
  /** 要真正挂载的区间 `[from, to)`。 */
  from: number
  to: number
  /** 上垫片的高度(像素)。 */
  padTop: number
  /** 下垫片的高度(像素)。 */
  padBottom: number
  /** 整张表的高度(像素)—— 断言用;渲染时它等于 padTop + 窗口 + padBottom。 */
  total: number
}

/**
 * 算这一帧要挂哪几行。
 *
 * `keep` 是**必须挂上的那一行**(光标)。它不在窗口里时把窗口撑到包住它 —— 不是为了好看:
 * `aria-activedescendant` 指着一个不存在的 id 时,读屏会当成"没有当前项",而键盘界面的可访问
 * 名就全靠它。撑窗口比另开一个"孤儿行"简单得多,而且不会打乱偏移量。
 *
 * ⚠️ `overscan` 不能是 0:滚动是异步的,渲染赶不上时边缘会闪出空白。3 行是实测够用的最小值。
 */
export function windowFor(
  pre: readonly number[],
  rowH: number,
  scrollTop: number,
  viewportH: number,
  overscan = 3,
  keep = -1
): VirtualWindow {
  const count = pre.length - 1
  const total = pre[count] * rowH
  if (count === 0) return { from: 0, to: 0, padTop: 0, padBottom: 0, total: 0 }

  const firstUnit = Math.max(0, scrollTop) / rowH
  const lastUnit = (Math.max(0, scrollTop) + Math.max(0, viewportH)) / rowH
  let from = Math.max(0, indexAtUnit(pre, firstUnit) - overscan)
  let to = Math.min(count, indexAtUnit(pre, lastUnit) + 1 + overscan)
  if (keep >= 0 && keep < count) {
    from = Math.min(from, keep)
    to = Math.max(to, keep + 1)
  }
  return {
    from,
    to,
    padTop: pre[from] * rowH,
    padBottom: (pre[count] - pre[to]) * rowH,
    total
  }
}

/**
 * 把第 `index` 行滚进视野,返回**新的 scrollTop**;不用动就返回 null。
 *
 * ⚠️ 全程只用算术,**不碰 DOM** —— 目标行很可能根本没挂载,那时 `scrollIntoView` 和
 * `el.offsetTop` 都是静默失效的(前者什么都不做,后者拿不到元素)。这正是当初把
 * `scrollCursorIntoView` 写成"自己算 scrollTop"的理由,现在兑现。
 */
export function scrollToIndex(
  pre: readonly number[],
  rowH: number,
  scrollTop: number,
  viewportH: number,
  index: number,
  marginRows = 3
): number | null {
  const count = pre.length - 1
  if (index < 0 || index >= count) return null
  const top = pre[index] * rowH
  const bottom = pre[index + 1] * rowH
  const margin = marginRows * rowH
  if (top - margin < scrollTop) return Math.max(0, top - margin)
  if (bottom + margin > scrollTop + viewportH) {
    // ⚠️ 夹在 [0, total - viewport] 里。不夹的话滚到最后几行会把 scrollTop 设成一个浏览器
    //    达不到的值,于是下一帧它自己弹回来 —— 表现是"按 ↓ 到底部时画面抖一下"。
    return Math.max(0, Math.min(bottom + margin - viewportH, pre[count] * rowH - viewportH))
  }
  return null
}
