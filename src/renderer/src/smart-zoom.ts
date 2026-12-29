// ─────────────────────────────────────────────────────────────────────────────
// 「按需缩放」—— 轻点一下,倍率照**光标底下那一块**算(2026-09-10)
// ─────────────────────────────────────────────────────────────────────────────
//
// 用户的原话:「double tap 放大比例是固定的 150%,我希望做成像浏览器那种按需缩放(光标在
// 不同组件,比例不一样,你参考下 macos 上浏览器的做法)」。
//
// ── 浏览器是怎么做的 ─────────────────────────────────────────────────────────
// Safari / Chrome 的 smart zoom **不是**定死一个倍率,而是:找到光标底下那个块级元素,
// 把它**撑满可视区宽度**,再横向居中。所以点一段正文只放大一点点(那段本来就快占满宽度)、
// 点一格表格单元或一张小图会放得很大 —— 这正是他说的"光标在不同组件,比例不一样"。
// Blink 里那段是 `WebViewImpl::ComputeScaleAndScrollForBlockRect`(`web_view_impl.cc`)。
//
// ── 和 Chromium 刻意不一样的两处 ──────────────────────────────────────────────
//   ① **下限抬到 1.5(`TAP_ZOOM`)。** Chromium 有一条
//      `kDoubleTapZoomAlreadyLegibleRatio = 1.2`:算出来的倍率不到当前的 1.2 倍就判成
//      "已经够大了",改成缩回去。照搬的话点一段满宽的正文会**什么都不发生** —— 在浏览器里
//      那没问题(页面本来就铺满了),可这儿人是为了"看细节"才轻点的,而"轻点没反应"恰好是
//      2026-09-09 刚修掉的那个 bug 的样子。所以宁可给一个保底的 1.5。
//   ② **上限 4(`SMART_MAX`)。** 撑满公式对一格 40px 宽的单元格会算出 20 倍,那时屏幕上
//      只剩两个字。捏合手势的上限仍然是 8(那是人自己捏到那儿的,和"我替他挑一个倍率"
//      不是一回事)。
//
// ⚠️ 这里的宽度一律是**渲染坐标**的 `rect.width`,而调用方只在**倍率为 1 时**才走这条路
//    (缩放态下的轻点一律是"还原",见 preview-zoom.tsx 的 toggle)。所以渲染坐标 == 内容
//    坐标,不必再除一次当前倍率 —— 这个前提写在这儿,别在别处复用这两个函数时忘了。

import { TAP_ZOOM } from '../../shared/gestures'
import { clamp } from './zoom-focal'

/** 撑满时两侧各留的白(px)。贴着边的文字读起来憋,而 8px 刚好是一行文字的半个字高。 */
export const SMART_MARGIN = 8

/** 按需缩放的上限 —— 见文件头②。 */
export const SMART_MAX = 4

/**
 * 一块元素宽到**这个比例**以上就不算"一块"了,算容器。
 *
 * 为什么要这道闸:从光标往上走的路上迟早会碰到那些和可视区一样宽的祖先(`.markdown-body`、
 * `<article>`、缩放层自己)。它们撑满之后倍率≈1,也就是"轻点没反应" —— 而人指的显然是里面
 * 那个东西。0.9 留了一成余量:正文容器常常带 padding,比可视区窄那么一点点,那种仍然是容器。
 */
export const CONTAINER_SHARE = 0.9

/**
 * 这些标签**不看 `display` 就算一块**。
 *
 * `<img>` / `<svg>` 的默认 display 是 `inline`,而"把光标底下那张图撑满"恰恰是这个功能最
 * 直白的用法。按 display 一刀切会把它们判成行内、转而去撑它们的父段落 —— 图反而没变大。
 */
const REPLACED = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'PICTURE'])

/**
 * 光标底下"该被撑满"的那一块 —— 从最上面那个元素往上走,取**第一个**够格的。
 *
 * 够格 = 有尺寸、不是行内元素(或者是上面那几个替换元素)、而且**比可视区窄**。
 *
 * ⚠️ 撞上"比可视区还宽"就 `break` 而不是 `continue`:再往上只会更宽,继续走纯是白跑
 *    (而且会走到缩放层自己身上去)。
 *
 * @param top 那一点上最上面的元素(`gesture-zoom.ts` 的 `topAt`)。
 * @param layer 缩放层 —— 走到它就停:它承的是**整块内容**,不是"一块"。
 * @param viewW 可视区宽度(滚动容器的 rect.width)。
 */
export function pickZoomBlock(top: Element | null, layer: Element, viewW: number): Element | null {
  for (let el: Element | null = top; el && el !== layer; el = el.parentElement) {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) continue
    if (r.width > viewW * CONTAINER_SHARE) break
    if (!REPLACED.has(el.tagName) && getComputedStyle(el).display === 'inline') continue
    return el
  }
  return null
}

/**
 * 把宽 `blockW` 的那一块撑满 `viewW` 要多少倍 —— 夹在 `[TAP_ZOOM, SMART_MAX]`。
 *
 * 量不到那一块(`blockW <= 0`:没找到、或者那块是 iframe 这类进不去的东西)时退回定档
 * `TAP_ZOOM` —— 那正好是这个功能改之前的行为,所以"按需"这一层坏掉的最差结果是回到老样子,
 * 不是轻点失灵。
 */
export function smartZoomScale(blockW: number, viewW: number): number {
  if (!(blockW > 0) || !(viewW > 0)) return TAP_ZOOM
  return clamp((viewW - 2 * SMART_MARGIN) / blockW, TAP_ZOOM, SMART_MAX)
}

/**
 * 缩放到 `k` 之后那一块还装得进可视区吗 —— **装不进就别居中**。
 *
 * 为什么要这道判据(2026-09-10 探针实测出来的):倍率被上面那两道钳位夹过之后,"撑满"就不
 * 一定成立了。最常见的一种是**宽块被下限抬起来**:一段 329px 的正文在 400px 的可视区里
 * 照公式只有 1.17 倍,被抬到 1.5 倍之后它有 493px —— 比可视区还宽。这时候"居中"什么都没
 * 换来(左右各溢出一截,反正看不全),却把"光标底下那一处停在原处"这个信息丢了。
 * 所以:装得进 ⇒ 居中(这是"撑满"该有的样子);装不进 ⇒ 横轴退回以光标为不动点。
 *
 * ⓘ 这道判据正好把两种钳位分开:倍率来自撑满公式时 `blockW*k === viewW - 2*margin`,
 *   刚好装进;被 `SMART_MAX` 夹小的(窄块)更装得进;被 `TAP_ZOOM` 抬大的(宽块)必然装不进。
 */
export function fitsAfterZoom(blockW: number, viewW: number, k: number): boolean {
  // +1 是留给取整/亚像素的余量 —— 恰好相等那一档不该被判成"装不进"。
  return blockW * k <= viewW - 2 * SMART_MARGIN + 1
}
