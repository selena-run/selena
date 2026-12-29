// 改动列表虚拟滚动的算术 —— 纯函数，零 React/DOM。设计思路与 ./virtual-rows.ts 是同一套
// (行高不量 DOM、用前缀和二分、reveal 只用算术不查 DOM)，直接复用它的 windowFor/scrollToIndex。
//
// 与 virtual-rows 唯一的差别：git 改动行**没有变长行**——没有 note 那种两倍高的行，`.gitfile`/
// `.gitdir` 共用一条 CSS 规则、固定 padding，不存在"这一行比别的行高"的场景。所以不需要
// magit 那套按 `kind` 算 rowUnits 的前缀和，每一行永远是 1 个单位，前缀和退化成恒等数组
// `[0,1,2,...,n]`——`windowFor`/`scrollToIndex` 本身只吃 `pre: number[]`，不认 MagitNode，
// 换一张恒等的 pre 表就能原样复用，不用重新实现一遍窗口算术。

import { scrollToIndex, windowFor, type VirtualWindow } from './virtual-rows'

/**
 * 只有行数到这个量级才启用虚拟滚动。绝大多数改动列表就几个到几十个文件，原样全渲染 ——
 * 零改动、零风险；只有"几百~几千个改动文件"(批量重构/导入 vendor 目录，见性能分析报告 #6)
 * 这种少见的尾部场景才会触发窗口化，把改造面收在本来就很少见的那一段，不影响日常使用。
 */
export const GIT_VIRTUALIZE_MIN = 150

/** git 改动行没有变长行，每一行 1 个单位，前缀和是恒等数组 `[0,1,...,count]`。 */
export function identityPre(count: number): number[] {
  const out = new Array<number>(count + 1)
  for (let i = 0; i <= count; i++) out[i] = i
  return out
}

/**
 * 首帧兜底估计值 —— 探针还没测出真实行高、`ResizeObserver` 还没报告真实视口高度之前用它们
 * 算一版窗口，会比精确值偏大一点(多渲染几行/多渲染半屏)，但绝不会是"几千行全部挂载"，
 * 下一帧测出真实值后自动收窄。
 */
export const GIT_ROW_H_FALLBACK = 24
export const GIT_VIEWPORT_H_FALLBACK = 600

/** 算这一段(staged 或 unstaged 各自的 `<ul>`)这一帧要挂哪几行。 */
export function gitWindow(
  count: number,
  rowH: number,
  localScrollTop: number,
  viewportH: number,
  keep: number,
  overscan = 6
): VirtualWindow {
  return windowFor(identityPre(count), rowH, localScrollTop, viewportH, overscan, keep)
}

/** 把这一段里第 `index` 行滚进视野要的新 scrollTop(相对这一段自己，不是整个滚动容器)。 */
export function gitScrollToIndex(
  count: number,
  rowH: number,
  localScrollTop: number,
  viewportH: number,
  index: number,
  marginRows = 3
): number | null {
  return scrollToIndex(identityPre(count), rowH, localScrollTop, viewportH, index, marginRows)
}
