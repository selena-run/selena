// **自己画的那根光标。**
//
// 只读内容里浏览器**不画插入符** —— 这是整个点光标功能里唯一一件"必须自己做"的事
// (移动、选区、跨气泡全都由 Selection API 白送,见 point.ts 文件头那段探针结论)。
// 没有它的话,⌃N 之后屏幕上一点变化都没有,人只会以为键盘坏了。
//
// ── 画在哪儿 ────────────────────────────────────────────────────────────────
// `position: fixed` + 视口坐标,**画在 body 上而不是那块区域里**:区域内部有一堆
// `overflow: hidden` 的气泡、代码块、工具卡片,画在里面会被裁掉半截。
// 代价是滚动时要跟着重算 —— 下面那个 rAF 循环就是干这个的。
//
// ⚠️ 2026-09-09:上面这句以前只是**意图** —— DOM 上它其实还挂在时间线里面(渲染点在
//    chat-views.tsx,那样它才能跟着标签一起卸载),靠的是"祖先里没人 transform"这个偶然。
//    对话的双指轻点放大(chat-zoom.ts)给 `.chat__body` 加了 `transform` 之后这条就破了:
//    transform 非 none 的元素是后代 `fixed` 的 **containing block**,于是视口坐标会被当成
//    "相对那块被缩放的容器"去解 —— 放大态下光标画到别处去,而且自己也被缩放。
//    所以这里改成 **portal 到 `document.body`**:React 树上的父子关系(以及跟着标签卸载
//    这件事)一点没变,只是 DOM 上真的挂到了 body 上,和上面那句话终于一致了。
//
// ── 为什么是 rAF 轮询而不是"变化时通知" ────────────────────────────────────
// 要跟的东西有四样:滚动、窗口尺寸、**她流式打字引起的重排**、以及光标自己移动。
// 前两样有事件,第三样没有(那是 React 每帧的重渲染,没有一个"排版变了"的事件),
// 第四样在我们自己手里。为第三样装 ResizeObserver + MutationObserver 要盯整棵子树,
// 而对话正文每秒重排几十次 —— 观察者的回调本身就成了负担。
// 一帧一次 `getClientRects()` 是**一次纯读**(没有写,不触发强制重排),量下来 <0.1ms。
// ⚠️ 只在「这块区域拿着焦点」时转。焦点走了就停 —— 后台标签页里没必要每帧都算。

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { caretBox, type PointScope } from './point'

/**
 * 一根跟着 point 走的竖线。
 *
 * `active` = 这块区域此刻是不是键盘的落点。false 时**整个不画**(而不是画一根灰的):
 * 一根不跟着按键动的光标比没有光标更让人困惑 —— 它看起来像"卡住了"。
 */
export function PointCaret({ scopeRef, active }: { scopeRef: { current: PointScope | null }; active: boolean }) {
  const [box, setBox] = useState<{ x: number; y: number; h: number } | null>(null)
  // 上一帧的值,用来**只在变了的时候 setState** —— 每帧无脑 setState 会让 React 每帧
  // 重渲染一次这个组件(以及它的父级),而这块东西一秒钟里绝大多数帧是不动的。
  const lastRef = useRef('')

  useEffect(() => {
    if (!active) {
      setBox(null)
      lastRef.current = ''
      return
    }
    let raf = 0
    const tick = (): void => {
      const scope = scopeRef.current
      const b = scope ? caretBox(scope) : null
      const key = b ? `${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.h)}` : ''
      if (key !== lastRef.current) {
        lastRef.current = key
        setBox(b)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [active, scopeRef])

  if (!box) return null
  // portal 到 body —— 见文件头那条 ⚠️(祖先上的 transform 会把 fixed 的锚改掉)。
  return createPortal(
    <span
      className="pointcaret"
      aria-hidden="true"
      style={{ left: `${box.x}px`, top: `${box.y}px`, height: `${box.h}px` }}
    />,
    document.body
  )
}
