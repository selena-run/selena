// Selena's built-in browser — MAIN PROCESS ONLY.
//
// Opens http/https links (e.g. from Claude's markdown) in a dedicated, locked-down
// BrowserWindow that belongs to Selena (not the system browser). A singleton acts
// like one browser tab: subsequent opens navigate the same window.
//
// The window's webContents is registered as a `browser` surface (web-surfaces.ts) so the
// global guards in window-open.ts can recognize it and ALLOW in-window http(s)
// navigation (link clicks) while still blocking non-http schemes — the main UI
// window keeps its strict same-origin-only policy.

import { BrowserWindow, type WebContents } from 'electron'
import { backgroundMode } from './background'
import { registerSurface, unregisterSurface } from './web-surfaces'

/**
 * 这扇窗**自己的**那几记键 —— 2026-08-16 补,而在此之前它一记都没有。
 *
 * ── 为什么它必须自带键位,不能靠外面那两条路 ──────────────────────────────────
 *  ① **应用菜单到不了**:macOS 的 NSMenu 是全进程一份,而 main/menu.ts 里「关闭窗口」的
 *     加速键 2026-08-15 被改成了 ⇧⌘W(让 ⌘W 给「关闭标签」,那是用户要的防误触)。
 *     后果是这扇窗按 ⌘W **什么都不发生** —— 菜单不认这一记,而下面这条路当时还不存在。
 *     `win.setMenu()` 救不了:那个 API 在 macOS 上是空操作(菜单是全局的)。
 *  ② **全局路由也到不了**:index.ts 的 `web-contents-created` 那个 before-input-event
 *     显式跳过主窗口以外的承载面(`isInMainWindow`,只给原生预览视图路由)。**那条跳过是对的**,别去掉 ——
 *     这扇窗里的按键与主窗口的标签、面板毫无关系,把 ⌘T 送过去会在另一扇窗里开出一个
 *     新对话,而人正看着一个网页。
 *
 * 于是只剩这一条干净的路:**谁拥有这扇窗,谁给它配键**。
 *
 * ⚠️ 刻意**没有** ⌘L(地址栏):这扇窗是个裸 BrowserWindow 直接 loadURL,屏幕上根本没有
 *    地址栏这个东西 —— 绑上去就是一记按下什么都不发生的键,而那正是本仓一直在防的事。
 *    真要它得先给这扇窗做一整套 chrome(WebContentsView + 一层 UI),那是另一件事。
 * ⚠️ ⌘R(刷新)/ ⌘+ ⌘- ⌘0(缩放)**不在这里** —— 那几条由应用菜单的 role 提供,而 role
 *    作用在**此刻拿着焦点的窗**上,这扇窗天然就有。在这儿再抢一遍只会和菜单打架。
 */
export function attachBrowserKeys(wc: WebContents, win: BrowserWindow): void {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    // 主修饰键按平台分:macOS 上是 ⌘,别处是 Ctrl。`alt` 那一支是两个平台通用的
    // 「Alt+← / Alt+→ 后退前进」(Windows/Linux 浏览器的标准,mac 上也认)。
    const mod = process.platform === 'darwin' ? input.meta : input.control
    const key = input.key
    // 关掉这扇窗。**⇧⌘W 不在这里**:那一记归菜单的 close role,两条都留着就是同一件事
    // 有两个入口 —— 而这一记是把浏览器窗拉回「⌘W 关掉眼前这个东西」的通用直觉。
    if (mod && !input.shift && !input.alt && (key === 'w' || key === 'W')) {
      event.preventDefault()
      win.close()
      return
    }
    // 后退 / 前进。两套写法都给,因为 macOS 上这两套都是肌肉记忆:
    //   · ⌘[ / ⌘]     —— Safari / Chrome 的标准
    //   · ⌘← / ⌘→     —— 同样是 Safari 的标准(而且在没有 [ ] 的键盘布局上是唯一的路)
    //   · ⌥← / ⌥→     —— Windows/Linux 浏览器的标准,mac 上也认
    const back = (mod && (key === '[' || key === 'ArrowLeft')) || (input.alt && key === 'ArrowLeft')
    const forward = (mod && (key === ']' || key === 'ArrowRight')) || (input.alt && key === 'ArrowRight')
    // ⚠️ **走不动时不要 preventDefault**:没有历史可退时那一记该原样落回页面
    //    (有些站点自己绑了 ⌘[)。`navigationHistory.canGoBack()` 是 Electron 32+ 的路径,
    //    老的 `wc.canGoBack()` 已废弃。
    if (back && wc.navigationHistory.canGoBack()) {
      event.preventDefault()
      wc.navigationHistory.goBack()
      return
    }
    if (forward && wc.navigationHistory.canGoForward()) {
      event.preventDefault()
      wc.navigationHistory.goForward()
    }
  })
}

let browserWindow: BrowserWindow | null = null

/** Open a validated http/https URL in the built-in browser. Silently ignores others. */
export function openInBrowser(rawUrl: string): void {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return

  if (!browserWindow || browserWindow.isDestroyed()) {
    const win = new BrowserWindow({
      width: 1024,
      height: 768,
      title: 'Selena 浏览器',
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      // 后台模式(e2e/自动化)下这扇窗**一帧都不上屏**。2026-08-18 补 —— 在此之前它没有任何
      // show 控制,而 `show` 的默认值是 true:只要哪支探针点开一条 http 链接(Claude 的回答
      // 里全是链接),人正在工作的桌面上就凭空弹出一扇 1024×768 的窗、抢走焦点,而套件照样
      // 一片绿(没有任何断言量得到"多了一扇窗")。当时没爆是运气,不是设计。
      // ⚠️ 别改成 `show: false` 一刀切:这扇窗的整个用途就是给人看网页,正常用它必须上屏。
      show: !backgroundMode(),
      webPreferences: {
        // Showing untrusted web content — keep the same hard sandbox as the UI.
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    })
    const id = win.webContents.id
    registerSurface(id, { profile: { kind: 'browser' }, host: win })
    // 这扇窗自己的键位(⌘W 关窗、⌘[ / ⌘] 后退前进)。**在这儿挂而不是在 index.ts 的
    // 全局 web-contents-created 里**,理由见 attachBrowserKeys 上那段:那条路对这扇窗
    // 是刻意跳过的,而跳过是对的。
    attachBrowserKeys(win.webContents, win)
    win.on('closed', () => {
      unregisterSurface(id)
      if (browserWindow === win) browserWindow = null
    })
    browserWindow = win
  } else if (!backgroundMode()) {
    // 同上:后台模式下不把已有的那扇窗抢到前台。**loadURL 照跑**(下面那句在 if 之外)——
    // 后台跑测时"这条链接有没有被送进内置浏览器"仍然可观测,只是不上屏。
    browserWindow.focus()
  }

  void browserWindow.loadURL(url.toString())
}
