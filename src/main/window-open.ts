// 每一块 webContents 的"开窗 / 顶层导航"闸 —— MAIN PROCESS ONLY。
//
// index.ts 的 `web-contents-created` 对**每一块** webContents 调一次 `attachSurfaceGuards`。
// 规则本身(谁开的、怎么开、开去哪)全在 web-surfaces.ts 的纯函数里,这里只把规则落到
// Electron 的三个口子上:
//   · setWindowOpenHandler —— 每块 webContents **只挂这一个**。别处再挂会覆盖它
//     (2026-12-16 之前 preview.ts 挂的 `() => deny` 就是这么把全局那个盖掉的);
//   · did-create-window   —— 子窗建出来:登记身份、配键位;
//   · will-navigate       —— 顶层导航闸。
//
// ⓘ 子窗随开它的那一页关:Electron 的默认行为(`outlivesOpener` 缺省 false)。被收养进右栏
//   的标签反过来要 `outlivesOpener: true` —— 它是一个独立的标签,关掉来源标签不该把它带走。

import { BrowserWindow, type BaseWindow, type WebContents, type WindowOpenHandlerResponse } from 'electron'
import { backgroundMode } from './background'
import { attachBrowserKeys } from './browser'
import { openExternalUrl } from './open-with'
import {
  allowNavigation,
  canAdopt,
  profileOf,
  registerSurface,
  routeWindowOpen,
  surfaceOf,
  unregisterSurface,
  type PopupRoot
} from './web-surfaces'

const DENY: WindowOpenHandlerResponse = { action: 'deny' }

/** 子窗的 parent:登记表里记着的宿主,否则就是它自己所在那扇窗。 */
function hostOf(contents: WebContents): BaseWindow | undefined {
  const h = surfaceOf(contents.id)?.host ?? BrowserWindow.fromWebContents(contents)
  return h && !h.isDestroyed() ? h : undefined
}

function popupRootOf(contents: WebContents): PopupRoot | null {
  const p = profileOf(contents.id)
  if (p.kind === 'popup') return p.root
  if (p.kind === 'ui' || p.kind === 'preview') return p.kind
  return null
}

function handleWindowOpen(contents: WebContents, url: string, disposition: string): WindowOpenHandlerResponse {
  const entry = surfaceOf(contents.id)
  const profile = profileOf(contents.id)
  const route = routeWindowOpen(profile, { url, disposition, canAdopt: canAdopt(entry) })
  switch (route.kind) {
    case 'load-in-place':
      // 不记:内置浏览器那一页加载失败,页面上自己看得见。
      void contents.loadURL(url).catch(() => {})
      return DENY
    case 'external':
      openExternalUrl(url) // 自己还会再验一遍 scheme(只放 http/https/mailto)
      return DENY
    case 'deny':
      return DENY
    case 'adopt-tab': {
      const adopt = entry?.adoptTab
      if (!adopt) return DENY // canAdopt 已经判过,这里只是让类型收窄
      return {
        action: 'allow',
        outlivesOpener: true,
        createWindow: (options) => {
          // d.ts 里没写这一格,但 Electron 确实把建好的 guest 放在 `options.webContents` 上,
          // 而且**必须**用它(返回别的 webContents 会抛 "Created window should be connected to
          // webContents passed with options object" —— 2026-12-16 Electron 44 实测)。
          const guest = (options as { webContents?: WebContents }).webContents
          if (!guest) throw new Error('window-open: no guest webContents to adopt')
          return adopt(guest, url, route.background)
        }
      }
    }
    case 'child-window':
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          // 挂在宿主下面:点一下主窗口,弹窗不会被压到底下找不着(这正是"弹窗看不到"的另一半)。
          parent: hostOf(contents),
          // 后台模式(e2e/自动化)下一帧都不上屏,理由同 browser.ts 那扇窗。
          show: !backgroundMode(),
          autoHideMenuBar: true,
          backgroundColor: '#ffffff',
          // 不写 width/height:页面在 features 里给的尺寸由 Electron 合进来,这里写了就盖掉了。
          // webPreferences 显式写一遍硬化项(Electron 44 实测子窗本来就不继承 preload,
          // 这里写死是为了"以后谁改了主窗口的 webPreferences"也漏不过来)。
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
        }
      }
  }
}

function onChildWindow(opener: WebContents, win: BrowserWindow): void {
  const root = popupRootOf(opener)
  if (!root) {
    // 路由表不会给 browser 开子窗;真走到这里说明表和这里对不上 —— 宁可关掉也不留一扇没身份的窗。
    win.close()
    return
  }
  const id = win.webContents.id
  registerSurface(id, { profile: { kind: 'popup', root }, host: win })
  // ⌘W 关窗、⌘[ / ⌘] 前进后退 —— 和内置浏览器那扇窗同一套(那段注释里写着为什么必须自带)。
  attachBrowserKeys(win.webContents, win)
  win.once('closed', () => unregisterSurface(id))
}

export function attachSurfaceGuards(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url, disposition }) => handleWindowOpen(contents, url, disposition))
  contents.on('did-create-window', (win) => onChildWindow(contents, win))
  contents.on('will-navigate', (event, url) => {
    // 身份在导航那一刻才查:新建的视图 / 窗口此时早已登记。
    const profile = profileOf(contents.id)
    if (profile.kind !== 'ui') {
      if (!allowNavigation(profile, url)) event.preventDefault()
      return
    }
    // Main UI window: block any cross-origin top-level navigation — but if it was a link
    // the renderer's delegate somehow didn't catch, opening it externally is what the user
    // meant. Belt-and-suspenders behind link-open.ts; still never navigates the UI itself.
    // The `current &&` guard avoids `new URL('')` throwing during early load.
    const current = contents.getURL()
    try {
      if (current && new URL(url).origin !== new URL(current).origin) {
        event.preventDefault()
        openExternalUrl(url) // re-validates: only http/https/mailto ever leave
      }
    } catch {
      event.preventDefault()
    }
  })
}
