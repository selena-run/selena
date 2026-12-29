// **点外面关掉** —— 通用的"外部下拉/浮层/菜单"取消逻辑。
//
// 从 App.tsx 原样搬出来(P2-3,见 设计文档):之前全仓有
// 好几处手写的、各自不同版本的"点击外部关闭",连事件名都不统一(有的用 mousedown 有的用
// pointerdown),且都缺 `coversPreview`(WebContentsView 让位)这个逻辑。这里是唯一一份实现,
// 新写的下拉/菜单都该用这个,不要再手写一遍。

import { useEffect, useRef } from 'react'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { usePreviewPopoverWhile } from './preview-popover'

/**
 * Close an open dropdown on an outside click/tap or Escape. Replaces the old fixed
 * full-screen `.picker__backdrop`: under a `backdrop-filter` ancestor (wallpaper mode)
 * `position: fixed` is resolved against that ancestor, not the viewport, so the backdrop
 * shrinks to the titlebar/pane and outside-clicks miss it — the dropdown can't be
 * dismissed. A document-level listener has no such dependency on stacking/positioning.
 * Attach the returned ref to the `.picker` root; `active` gates the listeners.
 */
let openPopoverCount = 0
/** `coversPreview` — 这颗下拉会展开进右侧预览区,原生 WebContentsView 得让位期间隐藏
 *  (见 preview-popover.ts)。标题栏的下拉传 true;输入区那些向上展开的不用。 */
export function useDismiss<T extends HTMLElement>(
  active: boolean,
  onClose: () => void,
  coversPreview = false,
  /**
   * 按 Escape / ⌃G 时走这条,默认同 `onClose`。
   *
   * 为什么要分开:**点外面和按 Esc 该做的事不一样**。点外面时人已经把注意力挪走了,
   * 把焦点抢回触发按钮是打扰;按 Esc 是"我把自己弄丢了,重新来过",焦点必须还回去,
   * 否则 Tab 序列断在半空。这个区别本来就写在 ModelPicker 的 `close` 上,
   * 只是以前靠"再多写一个本地 Escape 处理器"实现 —— 现在落进签名里。
   */
  onEscape?: () => void
) {
  const ref = useRef<T>(null)
  const cb = useRef(onClose)
  cb.current = onClose
  const escCb = useRef(onEscape ?? onClose)
  escCb.current = onEscape ?? onClose
  usePreviewPopoverWhile(active && coversPreview)
  useEffect(() => {
    if (!active) return
    const onDown = (e: PointerEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) cb.current()
    }
    // ⚠️ **Escape 不在这儿收了**(2026-08-14)。它和"点外面"该做的事**不一样**:
    // 点外面不该把焦点抢回触发按钮(人已经点去别处了),而 Escape 该(那正是
    // ModelPicker / ModePicker 各自多写一个本地处理器调 `close()` 的原因)。
    // 现在两件事分开:这儿只管点外面,Escape 由每个下拉自己 useCancelable 登记它的 close。
    // Capture phase so a child's stopPropagation can't swallow the outside-click check.
    document.addEventListener('pointerdown', onDown, true)
    // While a popover is open, disable the titlebar's -webkit-app-region: drag. macOS
    // consumes mouse events over drag regions for window-dragging, so without this a click
    // on the titlebar's empty area never reaches the page and the dropdown can't dismiss.
    // Ref-counted so overlapping popovers don't clear it early. (You can't drag the window
    // while a menu is open anyway, so temporarily losing the drag region is invisible.)
    openPopoverCount += 1
    document.documentElement.setAttribute('data-popover-open', '')
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      openPopoverCount = Math.max(0, openPopoverCount - 1)
      if (openPopoverCount === 0) document.documentElement.removeAttribute('data-popover-open')
    }
  }, [active])
  // Escape / ⌃G:走统一的取消链,用 `onEscape`(默认同 onClose)。
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (!active) return false
    escCb.current()
    return true
  })
  return ref
}
