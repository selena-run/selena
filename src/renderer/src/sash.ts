// 面板分隔条(sash)的拖拽底座 —— 历史栏 / 对话↔预览 / 终端顶边 / Git 图谱那四根共用一套。
//
// 起因是「松手了还在跟」:原先四处各自 `window.addEventListener('mousemove'|'mouseup')`。
// 右侧预览是 `<iframe>`(sandbox 的 selena-preview: 文档,见 editor/index.tsx),指针一旦
// 飘进 iframe 的矩形,鼠标事件就派发进**子文档**,宿主 window 一下都收不到 —— 于是:
//   · 拖过预览区时 sash 不跟手(mousemove 丢在子文档里);
//   · 在预览区上方松手时 mouseup 也丢了 ⇒ onUp 永远不跑 ⇒ 监听器不摘、body 的
//     cursor/userSelect 不还原,回到宿主区域后又继续跟着走,看着就是"鼠标还按着"。
// 有预览的时候必现、没预览时基本不出,和用户描述的场景对得上。
//
// 三道保险,缺一条都还会漏:
//   ① `setPointerCapture` —— 捕获之后事件在 hit-test **之前**就路由回 sash 元素,
//      指针飘到哪都还是这根条子收;
//   ② 拖拽期间给 `<html>` 挂 `.is-sashing`,CSS 把 iframe/webview 的 `pointer-events`
//      关掉(见 styles.css 同名规则)。①在跨 document 边界上并非所有 Chromium 版本都
//      稳,这条让子文档连 hit-test 都命不中,是真正的兜底;
//   ③ 状态兜底:`pointermove` 里 `buttons === 0`(手在别处松的、这一下 up 确实丢了)、
//      `pointercancel`、`lostpointercapture`、window `blur` —— 任何一条都直接收尾。
//
// 用 pointer 而不是 mouse 事件是①的前提(pointer capture 只对 pointer 事件生效)。
//
// 光标与防选中靠一块**盖满窗口的透明板**,不靠 `.is-sashing * { cursor }` 或 body 上的
// cursor / user-select:通配规则和可继承属性都会让整份文档重算样式。文件树摊开七千多行
// (11 万节点)时实测,起手和松手各卡 300–600ms;换成盖板后是 10–20ms(2026-12-23)。

import type { PointerEvent as ReactPointerEvent } from 'react'

export type SashDragOptions = {
  /** 拖拽期间全局光标:纵向分隔条给 col-resize,横向给 row-resize。 */
  cursor: 'col-resize' | 'row-resize'
  /** 每一下移动。拿到的是原生 PointerEvent(clientX/clientY 照旧可用)。 */
  onMove: (ev: PointerEvent) => void
  /** 收尾(持久化写在这里)。保证**恰好跑一次**,包括各种异常结束路径。 */
  onEnd?: () => void
}

/**
 * 在 sash 的 `onPointerDown` 里调它,把这一次拖拽接管过去。
 * 只认鼠标主键/触控笔/触摸;右键中键直接放行(否则右键会卡出一次假拖拽)。
 */
export function startSashDrag(e: ReactPointerEvent<HTMLElement>, opts: SashDragOptions): void {
  if (e.button !== 0) return
  e.preventDefault()
  const el = e.currentTarget
  const pointerId = e.pointerId
  let done = false
  const shield = document.createElement('div')
  shield.className = 'sash-shield'
  shield.style.cursor = opts.cursor

  // 函数声明(不是 const)——onMove 与 finish 互相引用,靠提升解开这个环。
  function finish(): void {
    if (done) return
    done = true
    el.removeEventListener('pointermove', onMove)
    el.removeEventListener('pointerup', finish)
    el.removeEventListener('pointercancel', finish)
    el.removeEventListener('lostpointercapture', finish)
    window.removeEventListener('pointerup', finish)
    window.removeEventListener('blur', finish)
    try {
      el.releasePointerCapture(pointerId)
    } catch {
      // 已经自己丢了捕获(元素被卸载、或压根没捕获成)——不是错。
    }
    document.documentElement.classList.remove('is-sashing')
    shield.remove()
    opts.onEnd?.()
  }

  function onMove(ev: PointerEvent): void {
    if (ev.pointerId !== pointerId) return
    // 手是在别处松的(那一下 pointerup 没送到)—— 别再跟了。见保险 ③。
    if (ev.buttons === 0) {
      finish()
      return
    }
    opts.onMove(ev)
  }

  try {
    el.setPointerCapture(pointerId)
  } catch {
    // 不支持/拿不到捕获:还有 window 上那对监听 + `.is-sashing` 顶着。
  }
  document.documentElement.classList.add('is-sashing')
  document.body.appendChild(shield)
  el.addEventListener('pointermove', onMove)
  el.addEventListener('pointerup', finish)
  el.addEventListener('pointercancel', finish)
  // 捕获被系统收走(元素卸载、触摸被别的手势抢走)时也要收尾,否则又是一次卡死。
  el.addEventListener('lostpointercapture', finish)
  // 捕获没成时的后路:pointerup 会冒泡到 window。
  window.addEventListener('pointerup', finish)
  // 拖到一半切走窗口(Cmd-Tab / 拖出应用外松手)——回来时别还按着。
  window.addEventListener('blur', finish)
}
