// ─────────────────────────────────────────────────────────────────────────────
// 「原生预览让位」的小计数器 —— RENDERER.
// ─────────────────────────────────────────────────────────────────────────────
//
// 右侧预览是一个 WebContentsView:原生层,永远画在窗口 HTML 之上(src/main/preview.ts
// 头注),z-index 对它无效。阻塞式弹窗(设置 / 权限 / 灯箱)已经走 App.tsx 的 overlayUp
// 那条路整块隐藏它;标题栏里的下拉不是弹窗,却同样向下展开进预览区 —— 用量 pill 的菜单
// 就是这么被从预览上边缘起切掉的。
//
// 于是单独记一个引用计数:标题栏的下拉一开就 +1,`usePreviewPopover()` 把它喂给
// previewVisible。计数而不是布尔,因为可以同时开着不止一颗(比如项目菜单还没关就点了
// 用量),后关的那颗不能把预览提前放回来。
//
// 只有标题栏那几颗该记。输入区的模型 / 模式下拉是向上展开的,够不着右侧面板,记进来只会
// 让人每切一次模型就看见预览黑一下再回来。
//
// 独立成文件而不是塞进 App.tsx:phone-settings.tsx 也要用,而 App.tsx 反过来又 import
// 了它的 RemotePill —— 放一起就是一圈循环依赖。

import { useEffect, useSyncExternalStore } from 'react'

let count = 0
const subs = new Set<() => void>()

function bump(delta: number): void {
  count = Math.max(0, count + delta)
  for (const fn of subs) fn()
}

function subscribe(fn: () => void): () => void {
  subs.add(fn)
  return () => {
    subs.delete(fn)
  }
}

/** True while ≥1 titlebar dropdown that the native preview would paint over is open. */
export function usePreviewPopover(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => count > 0,
    () => false // SSR/初始快照:没有窗口就没有预览,当作没开
  )
}

/** Hold the preview down while `active`. Released on unmount, so a popover that
 *  disappears without closing (its owner unmounts) can't strand the preview hidden. */
export function usePreviewPopoverWhile(active: boolean): void {
  useEffect(() => {
    if (!active) return
    bump(1)
    return () => bump(-1)
  }, [active])
}
