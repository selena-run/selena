// 「这块 webContents 是什么、它开出来的窗该去哪」—— 全部网页承载面的一张登记表 + 一套路由规则。
// MAIN PROCESS ONLY(运行时不 import electron,纯函数部分可以直接单测)。
//
// ── 为什么要有这一份(2026-12-16)─────────────────────────────────────────────────────
// 之前"弹窗去哪"散在三处、互相覆盖:
//   · index.ts 的 `web-contents-created` 给**每一块** webContents 挂了一个 setWindowOpenHandler
//     (内置浏览器原地加载,其余交给系统浏览器);
//   · preview.ts 又在预览视图上挂了一个 `() => deny` —— 每个 webContents 只有一个处理器,
//     **后挂的覆盖先挂的**,于是预览里点 `target=_blank` 的外链一声不响(Electron 44 实测:
//     只有 preview.ts 那个被调到);
//   · html 文件预览的 iframe 是 `sandbox="allow-scripts"`,没有 allow-popups,window.open 直接回 null。
// 结果就是"预览页面不支持弹窗"。这里把**身份**(登记表)和**规则**(routeWindowOpen /
// allowNavigation)收成一处,index.ts 只挂一个处理器、照表办事。
//
// ── 规则(来源 × 打开方式 → 去处)──────────────────────────────────────────────────
// `disposition` 是 Chromium 给的(Electron 44 实测):window.open(url) / <a target=_blank> /
// noopener 都是 'foreground-tab';写了 width/height 或 popup 才是 'new-window';⌘点 / 中键是
// 'background-tab'。
//
// | 来源                 | about:blank | new-window          | 本机地址/工作区文件 的标签语义 | 外部 http(s)/mailto | 其他 |
// |----------------------|-------------|---------------------|-------------------------------|---------------------|------|
// | 右栏 site 预览       | 子窗        | 子窗(web/file)     | 收养成右栏新标签              | 系统浏览器          | 拒   |
// | 主界面(含 html 预览 iframe) | 子窗 | 子窗(web)         | selena-preview:// → 子窗      | 系统浏览器          | 拒   |
// | 弹出来的子窗         | 子窗        | 子窗(同根可导航的) | 同根可导航的 → 子窗           | 系统浏览器          | 拒   |
// | 内置浏览器           | 拒          | 原地加载(web)      | 原地加载(web)                | 原地加载(web)      | 拒   |
//
// 几条刻意的取舍:
//  ① about:blank 一律开子窗 —— `window.open()` + `document.write` 这种写法要的是 opener,
//     开成别的(系统浏览器 / 原地)那一页就是空的。
//  ② 'new-window' 一律开子窗 —— 页面写了尺寸,说明它要一个**小窗**而且多半还要跟它说话
//     (OAuth / 支付 / 打印预览靠 window.opener.postMessage 回传),丢给系统浏览器就断了。
//  ③ 只有右栏 site 预览会"收养成新标签":收养要一块原生视图和一个右栏标签来接,只有它有。
//     子窗里再开同站的标签语义的窗,降级成嵌套子窗(子窗没有右栏)。
//  ④ 子窗永远和开它的那一页**同一个会话**(Electron 44 实测:override 里写 partition 被忽略),
//     所以"子窗继承 profile"不是我们的选择,是机制;登记表只是把这件事记下来给导航闸用。
//  ⑤ html 预览 iframe 开出来的子窗**继承 iframe 的 sandbox**(源是 null),这里刻意不给
//     allow-popups-to-escape-sandbox:那等于让项目里一份 html 文件开一个拿真源的窗。

import type { BaseWindow, WebContents } from 'electron'

/** 和 html-preview.ts 的 `HTML_PREVIEW_SCHEME` 同一个值(单测钉着),这里抄一份是为了不在运行时拉 electron。 */
export const HTML_PREVIEW_PROTOCOL = 'selena-preview:'

/** 子窗的"根":它最初是从哪种承载面里长出来的(决定它能导航到哪)。 */
export type PopupRoot = 'ui' | 'preview'

export type SurfaceProfile =
  /** 主窗口的渲染层本身 —— 不登记,查不到就是它(也包括它里面的 html 预览 iframe)。 */
  | { kind: 'ui' }
  /** 右栏 site 标签那块原生 WebContentsView(dev server / 工作区文件)。 */
  | { kind: 'preview' }
  /** 内置浏览器那扇单例窗(browser.ts)。 */
  | { kind: 'browser' }
  /** 页面自己开出来的子窗。 */
  | { kind: 'popup'; root: PopupRoot }

export interface SurfaceEntry {
  profile: SurfaceProfile
  /** 子窗挂在谁下面(`parent`)。预览视图的宿主是主窗口,子窗自己就是它自己那扇窗。 */
  host?: BaseWindow | null
  /**
   * 只有 site 预览有:把 Electron 给的 guest 收养成右栏新标签,回那块 webContents
   * (就是 guest 本身)。它跑在 `createWindow` 回调里、没有退路,所以"收养得了吗"要在
   * 那之前用 {@link canAdopt} 判掉(宿主窗口没了就改开子窗)。
   */
  adoptTab?: (guest: WebContents, url: string, background: boolean) => WebContents
}

const surfaces = new Map<number, SurfaceEntry>()

export function registerSurface(contentsId: number, entry: SurfaceEntry): void {
  surfaces.set(contentsId, entry)
}

export function unregisterSurface(contentsId: number): void {
  surfaces.delete(contentsId)
}

export function surfaceOf(contentsId: number): SurfaceEntry | undefined {
  return surfaces.get(contentsId)
}

export function canAdopt(entry: SurfaceEntry | undefined): boolean {
  return !!entry?.adoptTab && !!entry.host && !entry.host.isDestroyed()
}

/** 查不到 = 主窗口渲染层(它不登记)。 */
export function profileOf(contentsId: number): SurfaceProfile {
  return surfaces.get(contentsId)?.profile ?? { kind: 'ui' }
}

/** 这块 webContents 在不在主窗口里 —— 子窗 / 内置浏览器是另一扇窗,它们的按键与主窗口的标签无关。 */
export function isInMainWindow(contentsId: number): boolean {
  const k = profileOf(contentsId).kind
  return k === 'ui' || k === 'preview'
}

// ── 纯函数:URL 分类 ────────────────────────────────────────────────────────────────

export type UrlClass = 'blank' | 'local' | 'web' | 'mailto' | 'file' | 'html-preview' | 'other'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export function classifyUrl(raw: string): UrlClass {
  // `window.open()` 不带参数时 Chromium 报的就是 'about:blank';空串保险起见同样算。
  if (raw === '' || raw === 'about:blank') return 'blank'
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return 'other'
  }
  switch (u.protocol) {
    case 'http:':
    case 'https:':
      return LOCAL_HOSTS.has(u.hostname) ? 'local' : 'web'
    case 'mailto:':
      return 'mailto'
    case 'file:':
      return 'file'
    case HTML_PREVIEW_PROTOCOL:
      return 'html-preview'
    default:
      return 'other'
  }
}

// ── 纯函数:导航闸 ──────────────────────────────────────────────────────────────────

/**
 * 这块承载面能不能顶层导航到 `url`。主界面(`ui`)不走这里 —— 它的规矩是"同源才放",
 * 要拿当前地址比,留在 index.ts。
 *
 * ⓘ site 预览在 preview.ts 里还有一道更窄的闸(http(s) 只放本机),两道是叠着的。
 */
export function allowNavigation(profile: SurfaceProfile, raw: string): boolean {
  const c = classifyUrl(raw)
  switch (profile.kind) {
    case 'ui':
      return false
    case 'browser':
      return c === 'local' || c === 'web'
    case 'preview':
      return c === 'local' || c === 'web' || c === 'file'
    case 'popup':
      if (c === 'local' || c === 'web' || c === 'blank') return true
      return profile.root === 'preview' ? c === 'file' : c === 'html-preview'
  }
}

// ── 纯函数:弹窗路由 ────────────────────────────────────────────────────────────────

export type WindowOpenRoute =
  | { kind: 'adopt-tab'; background: boolean }
  | { kind: 'child-window'; root: PopupRoot }
  | { kind: 'load-in-place' }
  | { kind: 'external' }
  | { kind: 'deny' }

export interface WindowOpenInput {
  url: string
  /** Electron `HandlerDetails.disposition`。 */
  disposition: string
  /** 来源这一刻有没有收养入口(只有 site 预览有,而且宿主还活着)。 */
  canAdopt: boolean
}

/** 子窗的根:子窗再开子窗,根不变。 */
function rootOf(profile: SurfaceProfile): PopupRoot | null {
  if (profile.kind === 'ui' || profile.kind === 'preview') return profile.kind
  if (profile.kind === 'popup') return profile.root
  return null
}

export function routeWindowOpen(profile: SurfaceProfile, input: WindowOpenInput): WindowOpenRoute {
  const c = classifyUrl(input.url)

  if (profile.kind === 'browser') {
    // 内置浏览器 = 一个标签:target=_blank / window.open 都留在这扇窗里。
    return c === 'local' || c === 'web' ? { kind: 'load-in-place' } : { kind: 'deny' }
  }

  const root = rootOf(profile)
  if (!root) return { kind: 'deny' }
  const child: WindowOpenRoute = { kind: 'child-window', root }
  const asPopup: SurfaceProfile = { kind: 'popup', root }

  // ① 空白页:要 opener,只能开子窗。
  if (c === 'blank') return child

  // ② 页面写了尺寸:要一个小窗。地址得是这个根下的子窗导航得到的地方。
  if (input.disposition === 'new-window' && allowNavigation(asPopup, input.url)) return child

  // ③ 同站的标签语义:site 预览收养成右栏新标签,别处开子窗。
  const sameSite = root === 'preview' ? c === 'local' || c === 'file' : c === 'html-preview'
  if (sameSite) {
    if (profile.kind === 'preview' && input.canAdopt) {
      return { kind: 'adopt-tab', background: input.disposition === 'background-tab' }
    }
    return child
  }

  // ④ 外部链接:交给系统(openExternalUrl 自己还会再验一遍 scheme)。
  if (c === 'web' || c === 'local' || c === 'mailto') return { kind: 'external' }

  return { kind: 'deny' }
}
