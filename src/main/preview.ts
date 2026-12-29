// ─────────────────────────────────────────────────────────────────────────────
// Embedded preview manager — MAIN PROCESS.
// ─────────────────────────────────────────────────────────────────────────────
//
// Uses `WebContentsView`, Electron's current recommended content-embedding API
// (BrowserView is deprecated; <webview> is discouraged — 设计文档 §6.1 / ADR #5).
//
// A WebContentsView is a NATIVE view painted ABOVE the window's own HTML; it does
// not participate in DOM layout. Positioning is manual via `setBounds`, fed by the
// renderer (a ResizeObserver on the right-pane host reports its rect over IPC —
// 设计文档 §6.2). Because it always paints on top, it MUST be hidden whenever a
// DOM overlay (permission card, question wizard) should sit above it, and whenever
// the preview pane is collapsed or a non-site sub-tab is active.
//
// Security: only http(s) to localhost / 127.0.0.1 and file:// under the sandbox
// workspace may load (设计文档 §6.4 — never hand it an arbitrary URL). Requires
// Electron >= 29 (WebContentsView).
//
// ── 会话:一个**不落盘**的分区(2026-08-27,设计文档 §3.5)────────────────────────
// 这块视图以前用的是 `session.defaultSession`(和主窗口同一个),那意味着它加载过的东西会进
// `userData/Cache`,**跨重启存活**。本机项目上那顶多是"缓存了一份自己盘上的东西";远程项目上
// 它是一处会落盘的口子:§3.5(A) 之后,这块视图加载的是 `http://127.0.0.1:<转发口>` —— 管子那头是
// VM 里的 dev server,而 vite/next 这类东西**逐个模块地把源码原样发出来**(还带 sourcemap)。
// 于是"代码不落宿主盘"这个把项目搬进 VM 的全部理由,会被一个 HTTP 磁盘缓存悄悄破掉。
//
// 所以给它一个 in-memory 分区:`partition` 名前面**没有** `persist:` ⇒ Chromium 起一个 OTR
// 会话,缓存/cookie/localStorage 全在内存里,退出即散。这和 §3.5(B) 那半的做法是同一个判据
// (那边是"必须用 undici 的全局 `fetch`,不能用 `net.fetch`",理由一模一样:后者写
// `userData/Cache`,2026-08-26 实测,探针 `e2e/preview-cache-probe.mjs`)。
//
// 代价说清楚:预览里的登录态/localStorage **不跨应用重启**(同一次运行内照旧,所有预览视图共用
// 这一个分区)。对着一块"看 AI 刚做出来的东西"的面板,这个代价是划算的。
// ⚠️ 换分区之后,index.ts 在 `defaultSession` 上挂的那两个权限 handler **管不到这里了** ——
//    所以下面 `hardenPreviewSession` 自己再挂一遍,而且更严:这里渲染的是不受信任的页面,
//    连麦克风都不给(主窗口那份放行 media 是为了语音输入,预览页没有那个需求)。
// ⓘ `selena-preview://` / `selena-img:` 那两个自定义 scheme 是 `protocol.handle` 挂在
//    defaultSession 上的,**不受影响**:它们服务的是主窗口那份文档里的 <iframe>,不是这块视图。
//    这块视图只加载 `file://` 和 localhost 的 http。

import { realpathSync } from 'fs'
import { sep } from 'path'
import { WebContentsView, session, type BaseWindow, type WebContents } from 'electron'
import type { PreviewError, PreviewFindResult } from '../shared/agent'
import { nextTapZoom, type SwipeNav } from '../shared/gestures'
import { attachDoubleTap } from './gestures'
import { swallow } from './swallow'
import { registerSurface, unregisterSurface } from './web-surfaces'

/**
 * 预览视图专用的会话分区名。**前面没有 `persist:`** —— 少了这四个字就是落盘,见文件头那段。
 * 所有预览视图共用一个:同一次运行里 tab 之间的 cookie/localStorage 行为和以前一致。
 */
export const PREVIEW_PARTITION = 'selena-preview-view'

/** 这个分区还没加固过就先加固。幂等:每块视图 attach 时都会叫一次。 */
function hardenPreviewSession(): void {
  const s = session.fromPartition(PREVIEW_PARTITION)
  // 全拒。预览里渲染的是不受信任的页面(她刚写的、或 VM 里 dev server 端上来的),
  // 摄像头/麦克风/剪贴板/通知一样都不该给。
  s.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  s.setPermissionCheckHandler(() => false)
}

type PreviewErrorCb = (err: Omit<PreviewError, 'viewId'>) => void
type PreviewFoundCb = (r: Omit<PreviewFindResult, 'viewId'>) => void

/**
 * 查找串的长度上限。
 *
 * 不是防谁作恶(这条 IPC 的另一头是我们自己的查找栏),是**别把一整篇粘贴进来的东西
 * 喂给 findInPage** —— 那会让 Chromium 在页面上做一次毫无意义的全文扫描。80 是"人手打
 * 得出来的查找词"的宽裕上限。
 */
const FIND_QUERY_CAP = 80

/**
 * 过滤模式的入场券(2026-09-14)—— 页面里凡是打了这个属性的元素,都是一张「过滤单元」。
 * ⌘F 在这种页面上不再是"高亮 + 滚动到"那一套,而是把不含查询词的单元整个隐藏掉:常见于
 * design-mockups 那些"一屏几十张卡片,只想挑出带某个名字的那几张"的比稿/核对页(例:
 * 倒影皮的图标总表比稿页一格一个图标,卡片里裹着好几层 SVG,查找词只该比对图标名字,
 * 不该被"高亮第一处命中"这种对大段结构化内容毫无意义的行为糊弄过去)。
 *
 * 命名沿用 find-chat.ts / App.tsx 那一套 `data-find-*` 契约属性(find-wiring.test.ts 盯着
 * 那几个不让漏改),不是随手起的类名。**没打这个属性的页面(绝大多数)一个字不受影响**,
 * 照旧走 Chromium 原生 `findInPage` —— 这是探测(见 `did-finish-load` 那段)而不是模式开关的
 * 理由:没有哪个 UI 入口需要人去"选高亮还是过滤",页面自己声明它是哪一种。
 */
const FILTER_ITEM_ATTR = 'data-find-item'

/** 打过 `FILTER_ITEM_ATTR` 的单元里,「已经被过滤掉」/「游标停在这一个上」分别打的标记属性。 */
const FILTER_HIDDEN_ATTR = 'data-find-hidden'
const FILTER_CURRENT_ATTR = 'data-find-current'

/** `did-finish-load` 时探一次「这页是不是过滤页」——见 `filterMode` 字段。 */
const FILTER_PROBE_SCRIPT = `!!document.querySelector('[${FILTER_ITEM_ATTR}]')`

/**
 * 收工时把这页上残留的隐藏 / 游标标记全摘掉(幂等)。**不摘的话**:关掉查找栏再打开预览,
 * 上一次搜索的那批卡片还藏着 —— 人会以为页面本来就少了那几张。
 */
const FILTER_CLEAR_SCRIPT = `(function(){
  document.querySelectorAll('[${FILTER_ITEM_ATTR}][${FILTER_HIDDEN_ATTR}]').forEach(function(el){ el.removeAttribute('${FILTER_HIDDEN_ATTR}'); });
  document.querySelectorAll('[${FILTER_ITEM_ATTR}][${FILTER_CURRENT_ATTR}]').forEach(function(el){ el.removeAttribute('${FILTER_CURRENT_ATTR}'); });
  window.__selenaFind = null;
})()`

/**
 * 在过滤页里跑一次「按名字过滤」:隐藏不含 `query` 的过滤单元,把游标停在 `forward` 方向的
 * 下一 / 上一个可见单元上、滚动过去,回一条 `{matches, ordinal}` —— 和 findInPage 那半边
 * 的回执长一个样子,查找栏那边不用分战果是哪条路来的(见 find-bar.tsx 的 `FindDriver`)。
 *
 * ⚠️ 游标记在**页面自己的 `window.__selenaFind`** 上,不是这边 `PreviewManager` 的字段:
 *    这段脚本每次调用都是一次性扔进那个进程执行(`executeJavaScript` 没有闭包能跨两次调用
 *    存活),只有记在 `window` 上才滚存得到"上一次是哪个词、停在第几个"。查询串一变就从
 *    第一个可见单元重新数起 —— 和 findInPage 那半边"换词就从头找"同一条规矩。
 *
 * ⚠️ 大小写走 **smart case**(全小写不分大小写,带大写就精确),和 `find()` 里 findInPage
 *    那条路径、以及对话记录里的 isearch 三处共用同一条规矩:一个键、三套大小写规则里有一套
 *    不一样,人会以为"这块搜不到"是它自己的问题。
 */
function buildFilterScript(query: string, forward: boolean): string {
  const q = JSON.stringify(query)
  const step = forward ? 1 : -1
  return `(function(){
  var items = Array.prototype.slice.call(document.querySelectorAll('[${FILTER_ITEM_ATTR}]'));
  if (!window.__selenaFindStyle) {
    var st = document.createElement('style');
    st.textContent = '[${FILTER_ITEM_ATTR}][${FILTER_HIDDEN_ATTR}]{display:none !important} [${FILTER_ITEM_ATTR}][${FILTER_CURRENT_ATTR}]{outline:2px solid #ffb100 !important;outline-offset:2px}';
    document.head.appendChild(st);
    window.__selenaFindStyle = true;
  }
  items.forEach(function(el){ el.removeAttribute('${FILTER_HIDDEN_ATTR}'); el.removeAttribute('${FILTER_CURRENT_ATTR}'); });
  var q = ${q};
  if (!q) { window.__selenaFind = null; return { matches: 0, ordinal: 0 }; }
  var matchCase = /[A-Z]/.test(q);
  var needle = matchCase ? q : q.toLowerCase();
  var visible = [];
  items.forEach(function(el){
    var text = el.textContent || '';
    if (!matchCase) text = text.toLowerCase();
    if (text.indexOf(needle) === -1) el.setAttribute('${FILTER_HIDDEN_ATTR}', '');
    else visible.push(el);
  });
  if (visible.length === 0) { window.__selenaFind = null; return { matches: 0, ordinal: 0 }; }
  var prev = window.__selenaFind;
  var cur = (prev && prev.q === q) ? (((prev.cur + (${step})) % visible.length) + visible.length) % visible.length : 0;
  window.__selenaFind = { q: q, cur: cur };
  var target = visible[cur];
  target.setAttribute('${FILTER_CURRENT_ATTR}', '');
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  return { matches: visible.length, ordinal: cur + 1 };
})()`
}

const ERR_CAP = 2000 // cap forwarded error text so a noisy page can't flood IPC/UI

export interface PreviewRect {
  x: number
  y: number
  width: number
  height: number
}

/** Is `url` an allowed preview target: localhost http(s), or file:// under `root`? */
export function isAllowedPreviewUrl(url: string, workspaceRoot: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol === 'http:' || u.protocol === 'https:') {
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]'
  }
  if (u.protocol === 'file:') {
    try {
      const p = decodeURIComponent(u.pathname)
      // Confine to the workspace sandbox by REAL path (resolves symlinks on both
      // sides), so an in-workspace symlink (e.g. x.html → /etc/passwd) can't escape.
      // A plain string-prefix check would follow such a link out of the sandbox
      // (plan review must-fix M3). realpathSync throws for missing paths → reject.
      const realFile = realpathSync(p)
      const realRoot = realpathSync(workspaceRoot)
      const rootWithSep = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
      return realFile === realRoot || realFile.startsWith(rootWithSep)
    } catch {
      return false
    }
  }
  return false
}

export class PreviewManager {
  private view: WebContentsView | null = null
  private host: BaseWindow | null = null
  private currentUrl: string | null = null
  private retriesLeft = 0
  /** 这一次载入成了以后,键盘跟进网页。换一次地址就重新算,别让一次打错的地址留着它。 */
  private keysToPage = false
  /** 最后一次 setBounds 的矩形(窗口内容坐标,DIP)+ 此刻显不显示 —— 只给手势的命中判定用。 */
  private bounds: PreviewRect | null = null
  private visible = false
  /** Set by the registry to forward runtime errors to the renderer (self-heal, §7.4). */
  onError: PreviewErrorCb | null = null
  /** 同上,转发 `found-in-page` 的战果给查找栏(2026-09-04,⌘F)。 */
  onFound: PreviewFoundCb | null = null
  /**
   * 此刻这块视图上正找着的那个串,**空串 = 没在找**。
   *
   * 留这一格是为了判「这是新词还是同一个词的下一个」——"上一次那个串是什么"只有这边记得住。
   *
   * ⚠️⚠️ Electron 的 `findNext` 名字和语义是**反的**(electron.d.ts 原话:"Whether to begin a
   *    new text finding session with this request. Should be `true` for initial requests, and
   *    `false` for follow-up requests"):
   *      · 新词 / 换了词 ⇒ `findNext: true`(开新会话);
   *      · 同一个词按 ⏎ 走下一个 ⇒ `findNext: false`(接着走)。
   *    2026-09-04 第一版照字面理解写反了,而单测 mock 了 findInPage、只核传参,于是全绿。
   *    写反的表现:**打字搜任何词都没有回执**(Chromium 对"不存在的会话的后续请求"一声不吭,
   *    栏上恒显示「没找到」),只有对同一个词再按一次 ⏎ 才偶然出结果 —— 2026-12-04 用户报
   *    "搜不到「头像」"就是它,和中文无关。Electron 44 真跑对照见 preview.test.ts 那节头注。
   */
  private findQuery = ''

  /**
   * 这一页是不是「过滤页」(打了 `FILTER_ITEM_ATTR`)—— `did-finish-load` 探一次就定了,
   * `find()` 靠它二选一走哪条路。默认 false:绝大多数预览页没打这个属性,新开一块视图、
   * 页面还没加载完这段窗口期里按 ⌘F,也该照旧走原生 findInPage,而不是等探测结果。
   */
  private filterMode = false

  /**
   * 这页里 `target=_blank` / `window.open` 要开一个同站的标签 —— 由 registry 接成右栏新标签
   * (见 web-surfaces.ts 的路由表)。回的就是传进来的 guest。
   */
  onAdoptTab: ((guest: WebContents, url: string, background: boolean) => WebContents) | null = null
  /** 页面自己 `window.close()` 掉了(只有被收养来的那种关得掉)—— registry 据此摘掉这块、通知界面关标签。 */
  onGone: (() => void) | null = null
  /** destroy() 正在拆 —— 那一下的 'destroyed' 是我们自己关的,不算「页面自己没了」。 */
  private tearingDown = false
  private contentsId = -1

  private emitError(kind: PreviewError['kind'], message: string): void {
    const text = message.trim()
    if (text) this.onError?.({ kind, message: text.slice(0, ERR_CAP) })
  }

  /**
   * Create the native view and add it to the host window (kept hidden until loaded).
   *
   * `guest`:收养 —— 页面里 `window.open` / `target=_blank` 开出来、Electron 已经建好的那块
   * webContents(`setWindowOpenHandler` 的 `createWindow` 回调给的)。它和开它的那一页**同一个
   * 会话**(Electron 44 实测,子窗的 partition 改不了),所以 webPreferences 不用、也没法再给。
   * Electron 会在 createWindow 返回之后自己把它导航到目标地址,这里不 loadURL。
   */
  attach(win: BaseWindow, guest?: WebContents): void {
    if (this.view) return
    this.host = win

    hardenPreviewSession()
    this.view = guest
      ? new WebContentsView({ webContents: guest })
      : new WebContentsView({
          // The embedded view has its OWN webPreferences, independent of the host
          // renderer's. Keep it locked to secure defaults.
          webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            // 网页载入、刷新、自己跳走时不许把键盘拿过去:人多半正在输入框里打字(服务刚起来自动开的
            // 预览、热更新的整页刷新),拿走的那几个字就打进网页里了。键盘本来就在网页里的,刷新之后还在。
            focusOnNavigation: false,
            // ⚠️ 这一行管的是不落盘,不是性能调优:没有 `persist:` 前缀 = 什么都不落 `userData/Cache`。
            //    加上 `persist:` 或删掉这一行,远程项目的源码就会经这块视图被抄到宿主盘上。
            //    理由全文在文件头「会话」那段。
            partition: PREVIEW_PARTITION
          }
        })
    const wc = this.view.webContents
    this.contentsId = wc.id
    // 登记身份 + 收养入口:弹窗去哪由 index.ts 那个唯一的处理器照 web-surfaces.ts 的表办,
    // 这块视图自己不再挂 setWindowOpenHandler(以前挂的 `() => deny` 会**覆盖**全局那个,
    // 预览里点外链因此一声不响)。
    registerSurface(wc.id, {
      profile: { kind: 'preview' },
      host: win,
      adoptTab: (g, url, background) => {
        if (!this.onAdoptTab) throw new Error('preview: no adopt handler')
        return this.onAdoptTab(g, url, background)
      }
    })
    // 被收养来的那种页面能自己 `window.close()`(它是脚本开的)—— 那一下 webContents 没了,
    // 视图得摘掉、右栏标签得关,不然留一块永远白着的预览。
    wc.once('destroyed', () => {
      if (this.tearingDown || !this.view) return
      unregisterSurface(this.contentsId)
      try {
        this.host?.contentView.removeChildView(this.view)
      } catch {
        /* host may already be gone */
      }
      this.view = null
      this.currentUrl = null
      this.visible = false
      this.onGone?.()
    })

    // 触控板双指捏合缩放。Electron 默认把它关掉("Visual zoom is disabled by default in
    // Electron" —— electron.d.ts 原话),给的是 [1,1] 那种没有区间的限制;这里放开到 [1,3]
    // 让预览里的页面能像在真正的浏览器标签页里一样捏合放大。只影响这块原生视图自己的内容,
    // 和 menu.ts 里那组「实际大小/放大/缩小」(缩放的是主窗口 UI 本身)完全是两件事,互不干扰。
    void wc.setVisualZoomLevelLimits(1, 3).catch(swallow('preview:zoom-limits'))

    // 双指轻点(smart zoom)= 这一页放大一档 / 还原(2026-09-09)。**接在这块视图自己的
    // webContents 上**,不经渲染层:这块视图里的鼠标事件压根不进渲染进程(它是画在 DOM
    // 之上的原生视图),所以"指针在预览上"这件事由"事件到了哪块 webContents"天然回答 ——
    // 主窗口那条路(index.ts)不必、也不该再去判一遍。整段手势背景在 gestures.ts 文件头。
    attachDoubleTap(wc, () => this.toggleZoom())

    // A2 per-view hardening (defense-in-depth on top of index.ts's global guards):
    // no permission grants, and in-view navigation only to allowed preview targets
    // (localhost http(s) / file); anything else is silently blocked.
    // ⚠️ 弹窗**不在这里拦**(见上面 registerSurface 那段)。
    // (Permission requests are denied session-wide by hardenPreviewSession.)
    wc.on('will-navigate', (e, url) => {
      let ok: boolean
      try {
        const u = new URL(url)
        // localhost http(s), or file: (entry already validated; the global guard in
        // index.ts additionally confines top-level loads).
        ok =
          u.protocol === 'file:' ||
          ((u.protocol === 'http:' || u.protocol === 'https:') &&
            (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]'))
      } catch {
        ok = false
      }
      if (!ok) e.preventDefault()
    })

    wc.on('did-navigate', () => {
      if (!this.keysToPage) return
      this.keysToPage = false
      wc.focus()
    })

    // A just-started dev server may briefly refuse the connection after printing
    // its URL — retry the main-frame load a few times before giving up (§6.3).
    wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      if (!isMainFrame) return
      if (this.retriesLeft > 0 && this.currentUrl) {
        this.retriesLeft--
        const url = this.currentUrl
        setTimeout(() => {
          // 不记:loadURL 的 rejection 和 did-fail-load 是同一次失败的两个出口,用户看得见的
          // 那句由下面的 emitError 给;这里再记一遍是重复,而 -3(被下一次导航顶掉)是常态。
          void this.view?.webContents.loadURL(url).catch(() => {})
        }, 600)
        return
      }
      // -3 is ERR_ABORTED (navigation superseded) — not a real failure; ignore.
      if (code !== -3) this.emitError('load', `页面加载失败(${code}):${desc || '未知错误'}`)
    })

    // Console errors from the page (§6.4). The signature changed in Electron 35 to
    // (event, details); older is (event, level:int, message, line, sourceId). Feature-
    // detect so we work across versions and only forward error-level messages.
    wc.on('console-message', (...args: unknown[]) => {
      const a1 = args[1]
      if (a1 && typeof a1 === 'object') {
        const d = a1 as { level?: unknown; message?: unknown; lineNumber?: unknown; sourceId?: unknown }
        if (d.level === 'error' && typeof d.message === 'string') {
          this.emitError('console', d.message)
        }
      } else if (a1 === 3 && typeof args[2] === 'string') {
        // Old signature: level 3 === error.
        this.emitError('console', args[2])
      }
    })

    wc.on('render-process-gone', (_e, details: { reason?: string }) => {
      this.emitError('crash', `预览进程崩溃(${details?.reason ?? 'unknown'})`)
    })

    // ── ⌘F 的战果 ─────────────────────────────────────────────────────────────
    // **只转发 finalUpdate 那一条**。Chromium 边扫边报,中间那些 `matches` 是"到目前为止
    // 数到几个" —— 原样喂给查找栏的话,那个数字会在一次搜索里从 1 蹦到 17 再定住,读起来
    // 像它自己在乱跳。少报的代价只是慢一点点(几十毫秒),多报的代价是一个会说谎的计数。
    wc.on('found-in-page', (_e, result) => {
      if (!result.finalUpdate) return
      this.onFound?.({ matches: result.matches, ordinal: result.activeMatchOrdinal })
    })

    // 页面一换,Chromium 那边的查找态自己就没了 —— 这里跟着把**我们记的那格**清掉,
    // 否则下一次会被当成"同一个词的后续请求",拿一个已经不存在的搜索接着往下走。`filterMode` 同理跟着复位:
    // 新页面是不是过滤页,得等下面 `did-finish-load` 重新探,不能沿用上一页的判定。
    //
    // ⓘ 用 `did-navigate`(主框架导航完成)而不是 `did-start-navigation`:后者在 Electron 44
    //   的第一个形参已经换成了 `details` 对象、旧的位置参数标了 @deprecated,而这里要的
    //   只是"主框架换页了"这一个事实 —— 挑那条签名稳定的。
    wc.on('did-navigate', () => {
      this.findQuery = ''
      this.filterMode = false
    })

    // 探一次「这页是不是过滤页」(见 FILTER_ITEM_ATTR 文件头)。放 `did-finish-load` 而不是
    // `did-navigate`:后者只是"主框架导航完成",此刻页面自己的 DOM 可能还没解析完,
    // `querySelector` 探早了会假阴性(空白页 ⇒ 误判成"不是过滤页" ⇒ 那一页的 ⌘F 一直
    // 走原生 findInPage,人搜不出所以然)。
    wc.on('did-finish-load', () => {
      void wc
        .executeJavaScript(FILTER_PROBE_SCRIPT)
        .then((yes: unknown) => {
          this.filterMode = !!yes
        })
        .catch(() => {
          this.filterMode = false
        })
    })

    win.contentView.addChildView(this.view)
    this.view.setVisible(false) // nothing loaded yet
  }

  /** Pin the native view to the DOM host's rect (integer DIPs). */
  setBounds(rect: PreviewRect): void {
    const b = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    }
    // 记一份:横扫手势要按**指针位置**判"这一下是给这块视图、还是给跳转环",而
    // `WebContentsView` 那边没有"这个点在你身上吗"可问(getBounds 有,但每次手势去读原生
    // 视图不如就地记一份 —— 这个值本来就是我们自己刚设进去的)。见 containsPoint。
    this.bounds = b
    this.view?.setBounds(b)
  }

  setVisible(visible: boolean): void {
    // Never show before something is loaded (avoid a blank native rectangle).
    const on = visible && this.currentUrl !== null
    this.visible = on
    this.view?.setVisible(on)
  }

  /**
   * 窗口内容坐标系里的这个点,落在这块视图上吗 —— 横扫手势分派的判据。
   *
   * **看不见的视图一律不算**(藏起来的那几块 tab 的 bounds 还留着最后一次的值,不筛的话
   * 一次横扫会被一块屏幕上根本没有的视图接走)。
   */
  containsPoint(x: number, y: number): boolean {
    const b = this.bounds
    if (!this.visible || !b) return false
    return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height
  }

  /**
   * 双指轻点:这一页放大一档 / 还原(shared/gestures.ts 的 `nextTapZoom`,1 ↔ 1.5)。
   *
   * 用的是**版面缩放**(`setZoomFactor`,等同浏览器里的 ⌘+):文字重排、不出横向滚动条。
   * 不是 Safari smart zoom 那种"等比放大 + 对准点到的那一栏" —— 那要往页面里注入脚本去
   * 量元素(而这里渲染的是不受信任的页面),换来的只是对准哪一栏的差别。
   * ⓘ 和捏合(视觉缩放,上面 setVisualZoomLevelLimits 那条)是两套独立的缩放,互不覆盖。
   */
  toggleZoom(): void {
    const wc = this.view?.webContents
    if (!wc) return
    wc.setZoomFactor(nextTapZoom(wc.getZoomFactor()))
  }

  /**
   * 这一页的浏览历史走一格。走不动就返回 false —— 调用方据此决定要不要退回别的语义
   * (index.ts 那边:指针在预览上但这一页已经退到底了,那一下就还给跳转环)。
   *
   * ⓘ 走 `navigationHistory` 而不是 `wc.goBack()`:后者在 electron 44 的 d.ts 里已经标了
   *   @deprecated。
   */
  nav(dir: SwipeNav): boolean {
    const h = this.view?.webContents.navigationHistory
    if (!h) return false
    if (dir === 'back') {
      if (!h.canGoBack()) return false
      h.goBack()
      return true
    }
    if (!h.canGoForward()) return false
    h.goForward()
    return true
  }

  hasContent(): boolean {
    return this.currentUrl !== null
  }

  /**
   * 给这一页拍一帧,回 JPEG 的 data URL —— 「让位冻结帧」的素材(2026-11-05,方案 C)。
   *
   * 背景:这块视图是原生层,标题栏下拉 / 模态 / 草稿纸要盖在它上面时只能把它整块藏掉
   * (preview-popover.ts、App.tsx 的 previewVisible),于是浮层开着的那段时间右侧是空的。
   * 渲染层改成"先拍一帧、铺进 DOM 里,再藏原生视图",浮层就盖在一张和原页一模一样的图上。
   *
   * ⓘ JPEG 不是 PNG:一块 2x 屏上的预览动辄 2000×2800 像素,PNG 编码要上百毫秒,而拍照这段
   *   时间里浮层是被原生视图压着的(渲染层要等这张图到手才藏)—— 拍得越慢,浮层被切掉的时间
   *   越长。冻结帧只在浮层底下垫一会儿,85 的质量肉眼分不出来。
   * ⓘ 没加载过 / 拍出来是空图 ⇒ null,渲染层照旧直接藏(退回改之前的行为,不会更坏)。
   */
  async capture(): Promise<string | null> {
    const wc = this.view?.webContents
    if (!wc || this.currentUrl === null) return null
    try {
      const img = await wc.capturePage()
      if (img.isEmpty()) return null
      return `data:image/jpeg;base64,${img.toJPEG(85).toString('base64')}`
    } catch {
      return null
    }
  }

  /** Point the preview at a URL — caller MUST have validated it (see isAllowedPreviewUrl).
   *  `retries` re-attempts the load on did-fail-load (for a still-starting dev server). */
  loadURL(url: string, retries = 0, keysToPage = false): void {
    if (!this.view) return
    this.currentUrl = url
    this.retriesLeft = retries
    this.keysToPage = keysToPage
    // 不记:失败已经经 did-fail-load → emitError 报给界面了(见上面构造函数里那条)。
    void this.view.webContents.loadURL(url).catch(() => {})
  }

  /**
   * 收养来的页面:Electron 自己在导航它,这里只记下"已经有内容了"—— 不记的话 `setVisible`
   * 会以为是空视图,永远不显示。
   */
  markAdopted(url: string): void {
    this.currentUrl = url
    this.retriesLeft = 0
  }

  reload(): void {
    this.view?.webContents.reload()
  }

  /**
   * 在这块视图里找 `query`。回执走 `onFound`(异步,`found-in-page`)。
   *
   * `forward` 只在"接着上一次往下走"时有意义;`query` 一变就是一次全新的搜索,方向恒为
   * 往下(和浏览器一致:改了词就从头找起,而不是从光标处往回退)。
   *
   * ⚠️ **大小写走 smart case**,和对话记录那半边同一条规矩(renderer/isearch.ts 的 `fold`):
   *    查询串全小写 ⇒ 不分大小写;带了大写 ⇒ 精确匹配。两块容器一个键、两套大小写规则
   *    是最难受的那种不一致 —— 人会以为"预览里搜不到"是页面的问题。
   *
   * 空串 = 收工(等同 stopFind),而且**要报一条 0/0 回来** —— 不报的话查找栏上那个
   * `3/17` 会赖在原地,而此刻一个高亮都没有了。
   *
   * ⚠️ **过滤页(`filterMode`)整条走另一条路**:`buildFilterScript` 那份脚本扔进页面自己的
   *    进程去跑,回执从 `executeJavaScript` 的 Promise 里拿,不摸 `findInPage` / `findQuery`
   *    半步 —— 两条路的"上一次搜的是什么词"分别记在页面的 `window.__selenaFind` 和这边的
   *    `this.findQuery` 里,混着用等于两份游标互相踩。
   */
  find(query: string, forward: boolean): void {
    const wc = this.view?.webContents
    if (!wc) return
    const q = query.slice(0, FIND_QUERY_CAP)
    if (!q) {
      this.stopFind()
      this.onFound?.({ matches: 0, ordinal: 0 })
      return
    }
    if (this.filterMode) {
      void wc
        .executeJavaScript(buildFilterScript(q, forward))
        .then((r: unknown) => {
          const result = r as { matches: number; ordinal: number } | null
          if (result) this.onFound?.(result)
        })
        .catch(() => {
          // 页面自己的脚本跑挂了(极少见)——静默不办,好过让查找栏卡在上一次的战果上。
        })
      return
    }
    // ⚠️ `findNext: true` = **开新会话**(Electron 的反直觉命名,见 `findQuery` 字段注释)。
    const newSession = q !== this.findQuery
    this.findQuery = q
    wc.findInPage(q, { forward, findNext: newSession, matchCase: /[A-Z]/.test(q) })
  }

  /** 收起查找:清掉页面上的高亮与选区。幂等 —— 没在找的时候叫它什么都不会发生。 */
  stopFind(): void {
    this.findQuery = ''
    // 'clearSelection' 而不是 'keepSelection':留着选区的话,收起查找栏之后页面上还黄着
    // 一块,人会以为它没退出去。过滤页额外摘一遍隐藏 / 游标标记(见 FILTER_CLEAR_SCRIPT)——
    // 这两条互不冲突,过滤页压根没有 Chromium 的原生查找选区可清。
    this.view?.webContents.stopFindInPage('clearSelection')
    if (this.filterMode) {
      // 这一步失败 = 页面上还留着被藏起来的行 / 游标标记,人会以为过滤没退出去 —— 要留痕。
      void this.view?.webContents.executeJavaScript(FILTER_CLEAR_SCRIPT).catch(swallow('preview:filter-clear'))
    }
  }

  /**
   * Explicit teardown. Closing the host window does NOT auto-destroy a
   * WebContentsView, and the view must be removed from the contentView too, else a
   * dead view leaks on reuse (设计文档 §6 / M1-BACKLOG C9).
   */
  destroy(): void {
    if (!this.view) return
    this.tearingDown = true
    unregisterSurface(this.contentsId)
    try {
      this.host?.contentView.removeChildView(this.view)
    } catch {
      /* host may already be gone */
    }
    try {
      this.view.webContents.close()
    } catch {
      /* when the host window is destroyed the child webContents may already be gone */
    }
    this.view = null
    this.host = null
    this.currentUrl = null
    this.bounds = null
    this.visible = false
  }
}

/**
 * Owns MANY preview views for one host window, keyed by `viewId` (a right-side site
 * tab). All views live at once, but only the active one is shown at the host rect;
 * the rest are hidden (kept alive so switching tabs is instant and their JS/scroll
 * state survives). Views are created lazily on first load and torn down on close.
 */
/** 页面开窗、被收养成右栏新标签 / 页面自己关掉了 —— 两件事都得让渲染层的标签条跟上。 */
export interface PreviewRegistryHooks {
  /** `viewId` 是主进程铸的(`pop-…`),渲染层拿它当新 site 标签的 id。 */
  onPopupOpened?: (e: { openerViewId: string; viewId: string; url: string; background: boolean }) => void
  /** 视图的 webContents 不是我们关的、自己没了(收养来的页面 `window.close()`)。 */
  onViewGone?: (viewId: string) => void
}

let popupSeq = 0

export class PreviewRegistry {
  private views = new Map<string, PreviewManager>()

  /**
   * `onError` forwards a view's runtime errors to the renderer (self-heal, §7.4);
   * `onFound` 转发 ⌘F 的战果给查找栏(2026-09-04);`onViewCreated` 是给秘书独立 view 用的
   * 钩子(2026-10-01)——新开一个 site 标签页会建一块**新的**原生 view,它天然排在此刻已经
   * 存在的其他 view(包括秘书)之后,也就是画在秘书上面。秘书要在这种情况下把自己重新顶
   * 到最前,而"什么时候可能需要顶"这件事只有这里(新 view 真的建出来那一刻)知道。
   */
  constructor(
    private readonly win: BaseWindow,
    private readonly onError?: (viewId: string, err: Omit<PreviewError, 'viewId'>) => void,
    private readonly onFound?: (viewId: string, r: Omit<PreviewFindResult, 'viewId'>) => void,
    private readonly onViewCreated?: () => void,
    private readonly hooks: PreviewRegistryHooks = {}
  ) {}

  /**
   * Get (creating if needed) the manager for `viewId`. `guest` = 收养一块已有的 webContents
   * (见 {@link adopt})—— 也走这里,`onViewCreated`(秘书重新顶到最前)才不会漏。
   */
  private ensure(viewId: string, guest?: WebContents): PreviewManager {
    let mgr = this.views.get(viewId)
    if (!mgr) {
      const m = new PreviewManager()
      mgr = m
      m.attach(this.win, guest)
      if (this.onError) m.onError = (err) => this.onError?.(viewId, err)
      if (this.onFound) m.onFound = (r) => this.onFound?.(viewId, r)
      m.onAdoptTab = (g, url, background) => this.adopt(viewId, g, url, background)
      m.onGone = () => {
        if (this.views.get(viewId) !== m) return
        this.views.delete(viewId)
        this.hooks.onViewGone?.(viewId)
      }
      this.views.set(viewId, m)
      this.onViewCreated?.()
    }
    return mgr
  }

  /**
   * `openerViewId` 那一页开了一个同站标签 —— 把 Electron 建好的 guest 收养成一块新视图,
   * 告诉渲染层插一个 site 标签。**id 由这边铸**(`pop-` 前缀,和渲染层的 `rt-N` 不会撞):
   * createWindow 是同步的,等不及渲染层回一个 id。
   */
  private adopt(openerViewId: string, guest: WebContents, url: string, background: boolean): WebContents {
    if (this.win.isDestroyed()) throw new Error('preview: host window gone')
    const viewId = `pop-${(popupSeq += 1)}-${Date.now().toString(36)}`
    const mgr = this.ensure(viewId, guest)
    mgr.markAdopted(url)
    this.hooks.onPopupOpened?.({ openerViewId, viewId, url, background })
    return guest
  }

  /** Show `viewId` at `rect` (if `visible`) and hide every other view. `null` hides all. */
  activate(viewId: string | null, rect: PreviewRect, visible: boolean): void {
    for (const [id, mgr] of this.views) {
      if (id === viewId && visible) {
        mgr.setBounds(rect)
        mgr.setVisible(true)
      } else {
        mgr.setVisible(false)
      }
    }
  }

  /** Point `viewId` at a (pre-validated) URL, creating the view if it doesn't exist yet. */
  loadURL(viewId: string, url: string, retries = 0, keysToPage = false): void {
    this.ensure(viewId).loadURL(url, retries, keysToPage)
  }

  /**
   * 横扫手势:指针落在某块**看得见的**预览视图上时,让那一页的浏览历史走一格。
   *
   * 返回 false = 这一下不该由预览接(指针不在任何一块视图上,或者那一页已经走到底了)——
   * 调用方随后把它交给跳转环,见 index.ts。**"退到底了就还给跳转环"是刻意的**:横扫在
   * Safari 里的语义是"回到刚才看的东西",而预览退到底之后"刚才"就在预览外面了。
   */
  navAt(x: number, y: number, dir: SwipeNav): boolean {
    for (const mgr of this.views.values()) {
      if (mgr.containsPoint(x, y)) return mgr.nav(dir)
    }
    return false
  }

  reload(viewId: string): void {
    this.views.get(viewId)?.reload()
  }

  /** 给 `viewId` 拍一帧(见 PreviewManager.capture)。**不 `ensure`**:没有视图就没有可拍的。 */
  capture(viewId: string): Promise<string | null> {
    return this.views.get(viewId)?.capture() ?? Promise.resolve(null)
  }

  /**
   * 在 `viewId` 那块视图里找 —— ⌘F 查找栏的后端。
   *
   * **不 `ensure`**:一块还不存在的视图上没有页面可搜,凭一条查找请求把它建出来是无中生
   * 有(而且那块空视图会当场被 activate 显示出来)。视图不在 = 静默不办,查找栏那边等不到
   * 回执、数字停在 0/0,那正是"这儿没东西可搜"该有的样子。
   */
  find(viewId: string, query: string, forward: boolean): void {
    this.views.get(viewId)?.find(query, forward)
  }

  stopFind(viewId: string): void {
    this.views.get(viewId)?.stopFind()
  }

  /** Destroy one view (its tab closed). */
  close(viewId: string): void {
    const mgr = this.views.get(viewId)
    if (!mgr) return
    mgr.destroy()
    this.views.delete(viewId)
  }

  /** Destroy every view (the window is going away). */
  destroyAll(): void {
    for (const mgr of this.views.values()) mgr.destroy()
    this.views.clear()
  }
}
