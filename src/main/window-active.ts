// 「这扇窗在系统层面是不是前台」→ 推给它的主渲染层(CH.notify.windowActive)。
//
// 为什么渲染层自己的 `document.hasFocus()` 不够:焦点落进子 view(右侧预览站点、秘书)时,
// 主页面那块 document 读到 false,可人就坐在 Selena 前面。UX-1 的横幅只看 hasFocus 的话,
// 这时来一张权限卡也会往通知中心里塞一张横幅(2026-11-07 复核指出;用户拍板「子 view 有焦点
// 也算有焦点」)。窗口这一层的 focus / blur 只跟着**整扇窗**走 —— 焦点在窗内各 view 之间挪,
// 窗口始终是前台,这两个事件都不发;切到别的应用、隐藏、最小化才发。
//
// ⚠️ 用事件、不靠随手读 `isFocused()`:shortcut-router.ts 的 trackMods 注释记过实测,内嵌 view
//    拿着键盘焦点时 `isFocused()` 可能读到 false。这里只在页面载入完那一下读一次它当初值 ——
//    读错也只会错成 false,那等于退回「只看 hasFocus」的老行为,不会把该叫的横幅压掉。
//    反方向(该是 false 却报 true)才会压掉横幅,所以 blur / hide / minimize 三条都推 false。
//
// 渲染层取「或」:`document.hasFocus() || 这里推来的值`(renderer/prompt-banner.ts 文件头)。
// 推 false 那一下同时是「失焦补叫」的触发点:卡弹出来时窗口在前台、人随后切走,那张卡补叫一次。

import { CH } from '../shared/api/channels'

/** BrowserWindow 里用得到的那几样 —— 单测拿 EventEmitter 冒充。 */
export interface ActiveWindowLike {
  on(event: 'focus' | 'blur' | 'hide' | 'minimize', listener: () => void): unknown
  isFocused(): boolean
}

/** 主渲染层的 webContents 里用得到的那几样。 */
export interface ActiveContentsLike {
  on(event: 'did-finish-load', listener: () => void): unknown
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
}

export function wireWindowActive(win: ActiveWindowLike, wc: ActiveContentsLike): void {
  const push = (active: boolean): void => {
    if (!wc.isDestroyed()) wc.send(CH.notify.windowActive, active)
  }
  win.on('focus', () => push(true))
  win.on('blur', () => push(false))
  win.on('hide', () => push(false))
  win.on('minimize', () => push(false))
  // 每次载入完(含重载)补推一次当时的状态:事件只在变化时来,重载后的新页面不补就一直不知道。
  wc.on('did-finish-load', () => push(win.isFocused()))
}
