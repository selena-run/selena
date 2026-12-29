// ─────────────────────────────────────────────────────────────────────────────
// Magic Mouse / 触控板那两个手势的**纯逻辑**(2026-09-09)。三侧共用:
//   · main/gestures.ts   —— 从 Electron 收事件、判方向、去重
//   · renderer/gesture-zoom.ts —— 双指轻点落在哪块面板、切到哪一档
//   · 两侧的单测
// 放 shared 的唯一理由就是这个:倍率与方向的判据只能有一份,分两份写迟早分叉
// (最典型的是"右扫到底是后退还是前进"在两处写反,那种 bug 只有真机能发现)。
// ─────────────────────────────────────────────────────────────────────────────

/** 横扫要干什么 —— 和跳转环的两个方向对齐。 */
export type SwipeNav = 'back' | 'forward'

/**
 * 一次横扫读成哪个方向。
 *
 * **右扫 = 后退**,和 macOS 上所有浏览器一致(内容随手指往右走 ⇒ 露出来的是"来处")。
 * 上下两个方向**刻意不接**:macOS 上那是"切换全屏空间 / 调度中心"的语义,在应用里挪用
 * 它只会和系统手势打架。
 */
export function navOfSwipe(direction: unknown): SwipeNav | null {
  if (direction === 'right') return 'back'
  if (direction === 'left') return 'forward'
  return null
}

/**
 * 双指轻点的缩放档 —— **一档来回**,不是多档循环。
 *
 * 1.5 是 Safari smart zoom 的手感:一下放大、一下还原,不用记"现在在第几档"。
 * (预览面板那半边的**连续**缩放仍旧归捏合手势,范围 25%–800%,见
 * renderer/editor/preview-zoom.tsx。这一档只是给"看一眼细节"配一个一步到位的入口。)
 */
export const TAP_ZOOM = 1.5

/**
 * 当前倍率下,双指轻点该切到哪一档。
 *
 * 判据是「离 1 远不远」而不是「精确等于 1」—— 捏合手势可能把倍率停在 1.07 这种位置,
 * 那时人要的显然是"还原",不是"再放大一点"。
 */
export function nextTapZoom(current: number, step = TAP_ZOOM): number {
  return Math.abs(current - 1) < 0.01 ? step : 1
}

/**
 * 同一下手势的**去重窗口**(毫秒)。
 *
 * 为什么要:一次 smart zoom 只该切换一档。真机上到底来几条 `gestureDoubleTap` 没验过
 * (Chromium 在别的平台上会把一次点击拆成 `gestureTapDown`/`gestureTap`/`gestureDoubleTap`
 * 好几条),而"多来一条"的表现是**放大完立刻自己还原** —— 看起来像手势没生效,实际上是
 * 生效了两次。250ms 比人再点一次快得多、又盖得住一串同源事件。
 */
export const TAP_DEDUP_MS = 250

/** 去重闸。`now` 由调用方显式传入,所以这条边界单测能钉死。 */
export function makeTapGate(dedupMs = TAP_DEDUP_MS): (now: number) => boolean {
  let last = -Infinity
  return (now: number): boolean => {
    if (now - last < dedupMs) return false
    last = now
    return true
  }
}
