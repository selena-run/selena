// ─────────────────────────────────────────────────────────────────────────────
// html 预览那座桥的**父侧** —— 两块预览面板共用的一个 hook。
// ─────────────────────────────────────────────────────────────────────────────
//
// 对面那一半是主进程注进 html 响应里的那段脚本(shared/preview-bridge.ts,注入在
// main/preview-bridge.ts)。这一侧只做三件事:
//   ① 收 `pos` 上报,把「哪一节 / 滚到哪儿」落到**外壳**的 data 属性上 —— 跳转环的采集
//      (jump-sites.ts 的 currentSite)只读 DOM,于是它不必认识 iframe 或 postMessage;
//   ② 收 jump-sites 派来的 `selena:doc-goto`,转成一条 postMessage 发进去(iframe 还没
//      报过话就先攒着,`load` 之后自动补发 —— "退回一份还没加载完的 html"就是这条路);
//   ③ **人在 iframe 里点了内部锚点**时,把「离开前那一处」压进跳转环 —— 不然 html 内部的
//      跳转和 2026-09-07 之前的 md 一样是单向的(整段在 App 的 noteJumpRef 上);
//   ④ **人在 iframe 里点了指向另一份文件的链接**时(index.html 里那些架构图),接住那一跳,
//      换成一次正常的"打开这份文件"—— 见下面第二条 ★。
//
// ── 两条安全上的判据 ─────────────────────────────────────────────────────────
//  ★ **`event.source`,不是 `event.origin`。** 不透明源的 origin 是字符串 `"null"`,谁都能是;
//    只有"这条消息确实来自我这个 iframe 的那个 window"才是判据。
//  ★ **上报里的 `path` 对不上 iframe 的 src 时,不能当成"此刻的位置"存下去。** iframe 内部
//    跳去另一份文件时(它还在同一个 scheme 里,所以那份文件也带着桥),报上来的锚点属于
//    **那一份**,而外壳上的 `data-doc-path` 还是原来这一份 —— 写上去就是"文件 A、锚点 B"这种
//    对不上的位置(⌥, 回去停在文档开头,一句报错都没有)。
//    2026-09-09 之前这里是**整条丢掉**,代价是那一跳外面全然不知道:地址还写着 index.html、
//    跳转环也记不住,于是"退回 index 之后再前进进不去刚才那张图"。现在改成**接住它** ——
//    交给和 md 正文里点文件链接同一条打开路径(`follow`),于是外壳会换成新那份文件的,
//    属性由**新那枚 iframe** 的这个 effect 重新写。判据没松:仍然一个字都不往当前外壳上写。

import { useEffect, useRef, useState, type CSSProperties } from 'react'
import {
  PREVIEW_BRIDGE_KEY,
  type BridgeEsc,
  type BridgeGoto,
  type BridgeLook,
  type BridgeNav,
  type BridgeOpen,
  type BridgePos,
  type BridgeWheel
} from '../../../shared/preview-bridge'
import { fireSwipeNav } from '../gesture-zoom'
import { DOC_ANCHOR_ATTR, DOC_GOTO_EVENT, DOC_SCROLL_ATTR, type DocGoto } from '../jump-sites'
import { feedSwipeWheel, newSwipeWheelState } from '../swipe-wheel'

/** html 预览里按了 Esc(桥转出来的,见 BridgeEsc)。从 `[data-doc-path]` 外壳上派,冒泡 ——
 *  接它的是全屏阅读那一层(doc-fullscreen.tsx)。 */
export const DOC_ESC_EVENT = 'selena:doc-esc'

/**
 * 「跳走之前把当前位置记进跳转栈」。默认 noop —— 由 App 注入,同 link-open.tsx 的
 * `configureLinkJump`(那个文件的注释里写着这个套路的由来:底层模块够不着 App 里的 jumpRef)。
 */
let noteJump: () => void = () => {}
export function configureHtmlDocJump(note: () => void): void {
  noteJump = note
}

/**
 * iframe 的 src → 它的 pathname(对不上就丢,见文件头第二条 ★)。取不到就当"都算"。
 *
 * ⚠️ **不 decodeURIComponent**:对面报的是 `location.pathname` / `a.pathname`,那是**转义
 * 过的**那一份(previewUrlFor 逐段 encodeURIComponent,所以带空格或中文的路径两边必须都
 * 不解)。解一边不解另一边,这两条永远对不上 —— 表现是带空格的 html 里跳转整个不生效。
 */
function pathOf(src: string): string | null {
  try {
    return new URL(src).pathname
  } catch {
    return null
  }
}

/** 转义过的路径 → 真路径。坏转义(`%` 后面不是两位十六进制)不抛,原样退回。 */
function unesc(p: string): string {
  try {
    return decodeURIComponent(p)
  } catch {
    return p
  }
}

/**
 * iframe 里那条链接指向的**绝对路径** → 项目相对路径(不在这个项目里就 null)。
 *
 * ★ **项目根是推出来的,不是问来的**:这块面板此刻指着的那份文件,绝对路径(iframe 的 src)
 *   和项目相对路径(外壳上的 `data-doc-path`)**同时**摆在 DOM 上,一减就是根。于是这个
 *   模块不必认识「项目」,也不必为此多走一趟 IPC。远程项目一样对:那条绝对路径是**那台
 *   机器上**的,而 openFileMention 收的是项目相对路径,落到哪台机器由项目自己决定。
 *
 * 推不出来的两种(都退回 null = 这一跳不接,让它保持原样):
 *   · 项目外的单文件(`data-doc-path` 那时不是 `根 + '/' + 相对路径`的形状);
 *   · 链接指到项目根之外(`../../etc/passwd` 这种)—— 不接就等于不放它进打开路径。
 */
function relInProject(frameSrc: string, docPath: string, absEscaped: string): string | null {
  const here = pathOf(frameSrc)
  if (!here || !docPath) return null
  const abs = unesc(here)
  const tail = `/${docPath}`
  if (!abs.endsWith(tail)) return null
  const root = abs.slice(0, abs.length - tail.length)
  const target = unesc(absEscaped)
  return target.startsWith(`${root}/`) ? target.slice(root.length + 1) : null
}

/** 这份 html 看上去的底色 / 字色(桥报上来的 `look`,已归一成不透明的 `rgb()`)。 */
export interface DocLook {
  bg: string
  fg: string
  dark: boolean
}

function parseRgb(c: string): [number, number, number, number] | null {
  const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+)(%)?)?\s*\)$/.exec(c.trim())
  if (!m) return null
  const a = m[4] === undefined ? 1 : Number(m[4]) / (m[5] ? 100 : 1)
  return [Number(m[1]), Number(m[2]), Number(m[3]), Math.max(0, Math.min(1, a))]
}
const luma = ([r, g, b]: [number, number, number, number]): number => 0.2126 * r + 0.7152 * g + 0.0722 * b
const rgb = (r: number, g: number, b: number): string => `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`

/** Chromium 的 UA 默认画布:浅色 = 白,深色 = Canvas 的 #121212。 */
const CANVAS_LIGHT: [number, number, number, number] = [255, 255, 255, 1]
const CANVAS_DARK: [number, number, number, number] = [18, 18, 18, 1]

/**
 * 桥报上来的两串颜色 → 工具条用的那组。
 *
 * · `bg` 为空(html / body 都没设背景)⇒ 画布是 UA 默认色,按字色明暗推:亮字 = 深画布。理由在
 *   shared/preview-bridge.ts 的 BridgeLook 上(页面没写 color 时字色就是 CanvasText,和画布同极性)。
 * · `bg` 半透明 ⇒ 叠到那张默认画布上再给出去。原样给出去的话全屏层 `background: var(--bg)` 也是
 *   半透明的,底下整个界面会透上来。
 * · 解析不了(`color(display-p3 …)` 这类)⇒ null,工具条保持皮肤色 —— 宁可不跟,也别跟错。
 */
export function docLookFrom(bg: string, fg: string): DocLook | null {
  const f = parseRgb(fg)
  const fgDark = f ? luma(f) < 128 : true
  const canvas = fgDark ? CANVAS_LIGHT : CANVAS_DARK
  let b = canvas
  if (bg) {
    const p = parseRgb(bg)
    if (!p) return null
    const a = p[3]
    b = [p[0] * a + canvas[0] * (1 - a), p[1] * a + canvas[1] * (1 - a), p[2] * a + canvas[2] * (1 - a), 1]
  }
  const dark = luma(b) < 128
  // 字色:页面给的不透明字色照用;拿不到 / 半透明 / 和底同极性(读不出来)时按底色给一支保底。
  const ink = f && f[3] === 1 && luma(f) < 128 !== dark ? rgb(f[0], f[1], f[2]) : dark ? '#f0f6fc' : '#1f2328'
  return { bg: rgb(b[0], b[1], b[2]), fg: ink, dark }
}

/**
 * 盖到全屏阅读那一层上的属性(styles.css `.is-docfull[data-doc-look]` 那段按它重定义 token)。
 * `look` 为 null ⇒ 什么都不盖,工具条照旧跟皮。
 */
export function docLookAttrs(look: DocLook | null): { 'data-doc-look'?: 'light' | 'dark'; style?: CSSProperties } {
  if (!look) return {}
  return {
    'data-doc-look': look.dark ? 'dark' : 'light',
    style: { '--doc-bg': look.bg, '--doc-fg': look.fg } as CSSProperties
  }
}

/**
 * 挂在 html 预览那个 `<iframe>` 上的 ref。**外壳**(带 `data-doc-path` 的那一层)由这里自己
 * 往上找 —— 两块面板的外壳都是 iframe 的父元素,而属性必须落在外壳上:iframe 本身在切
 * 源码/预览时会连着卸载,而外壳是跳转环认得的那一层。
 *
 * ⚠️ 用 state 存元素而不是 `useRef`:iframe 带 `key={previewKey}`,刷新一次就是一枚**新的**
 * 元素(旧的那份 window 连着上报一起没了),监听器必须跟着重挂 —— ref 不触发 effect。
 *
 * @param src 这一枚 iframe 此刻指着的那张票(`previewSrc`)。**必传,而且必须是依赖**:
 *   右侧那块 FilePreviewPane 换文件时**只改 `src`、不换元素**(它的 `previewKey` 只跟着
 *   mtime 走),于是 ref 回调压根不会再被调一次 —— 光靠 `[frame]` 做依赖的话 `mine` 会一直
 *   停在**上一份文件**上,新那份报上来的位置全被当成"内部换了文件"处理,表现是这座桥在
 *   换过一次文件之后就整个失效(而且一声不吭)。「代码」tab 那块每次打开都换元素,两条路
 *   因此走的是同一套。
 *
 * @param openHere 「**在这块面板里**换成这份文件」(项目相对路径)。iframe 里点了指向另一份
 *   文件的链接时调它 —— 由面板自己决定怎么开,这个 hook 不替它决定。
 *
 *   ⚠️ **不许在这儿直接调 `openFileMention`**(第一版就是那么写的,被 e2e 探针
 *   preview-nav-flash-probe 当场抓住):正文里点文件名那条路对 .html 走的是
 *   `openHtmlMention` —— **另开一个右侧文件标签**。于是点一下 index.html 里的架构图,
 *   「代码」tab 整块被藏起来(`.editor.is-hidden`),外壳上的 `data-doc-path` 还是 index.html,
 *   而画面上是另一块面板里的新标签。用户报的"顶部地址没变"在那条路上**修不掉**,因为
 *   变的根本不是这块面板。浏览器里点链接是**原地导航**,这里也必须是。
 */
export function useHtmlDocBridge(
  src: string,
  openHere: (rel: string) => void,
  /** 页面底色 / 字色报上来(或这枚 iframe 走了 ⇒ null)。全屏阅读时工具条跟它走。 */
  onLook?: (look: DocLook | null) => void
): (el: HTMLIFrameElement | null) => void {
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null)
  /** 每次渲染刷新 —— 下面那个 effect 的依赖只有 `[frame, src]`,直接闭包会焊住旧的那一版。 */
  const openRef = useRef(openHere)
  openRef.current = openHere
  const lookRef = useRef(onLook)
  lookRef.current = onLook
  /**
   * 「刚才那一跳是要落到某一节上的」—— 跨文件那条链接带的 `#`。
   *
   * 为什么要 ref:那一跳是一次**真的导航** —— 下面这个 effect 整个重跑一遍(换元素或者只换
   * src 都一样),effect 里的局部变量全没了。而"落到哪一节"是那一跳的一部分,必须活过这一次。
   * 存的是「哪份文件的哪一节」,不是光一个锚点 —— 不然中途被别的打开动作插一脚就会落错文件。
   *
   * ⚠️ `path` 存的是**解过转义**的那一份:这一条要跟新那枚 iframe 的 src 比,而 src 是我们
   * 自己逐段 encodeURIComponent 拼的、对面那条是浏览器解析 `a.pathname` 得来的 —— 两条在
   * `!'()*` 这类"可以转也可以不转"的字符上不保证逐字相同。解开再比是这里唯一稳的比法
   * (上报那条 `path !== mine` 不能这么改,理由在 `pathOf` 上)。
   */
  const landRef = useRef<{ path: string; hash: string } | null>(null)

  useEffect(() => {
    if (!frame) return
    const host = frame.closest('[data-doc-path]')
    if (!host) return
    const mine = pathOf(frame.src)
    /** 桥报过话了吗。没报过之前发进去的 goto 一定丢(document 还没起来),所以攒着。 */
    let alive = false
    let pending: DocGoto | null = null
    // 上一跳带着 `#` 而且落的就是这份文件 ⇒ 把它变成一条"等桥活了就发"的 goto。
    // 借的是现成的 `pending` 那条路(它本来就是为"iframe 还没就绪"准备的),不用另开一套。
    if (landRef.current && mine && landRef.current.path === unesc(mine)) {
      pending = { anchor: landRef.current.hash }
      landRef.current = null
    }
    /** 上一次报上来的锚点。`null` = 还没报过第一条(那一条是"我加载好了",不是一次跳转)。 */
    let last: string | null = null
    /** 已经交给打开路径的那个目标 —— 同一跳别请两遍(重挂之前还可能再来一条上报)。 */
    let asked = ''

    /**
     * 「这一跳指向另一份文件」—— 交给这块面板自己的打开动作(见 `@param openHere`)。
     *
     * 顺序:先 `noteJump()`(此刻外壳上那两个属性还是**离开前**那一处,采集读的就是它们),
     * 再开。反了记到的就是目的地,⌥, 回不去 —— 同一条纪律在 link-open.tsx 的
     * `openFileMention(doc)` 那几行上。
     *
     * 推不出项目相对路径(预览的是项目外那个单文件、或者链接指到项目根之外)时**不猜** ——
     * 把那一跳原样退回去让 iframe 自己走(`back`,只有点击那条给得出那条整地址)。少了这条
     * 退路,那些链接会因为我们 preventDefault 过而变成死的,而拦截之前它们是能跳的。
     */
    const follow = (absEscaped: string, hash: string, back?: string): void => {
      if (asked === absEscaped) return
      const rel = relInProject(frame.src, host.getAttribute('data-doc-path') ?? '', absEscaped)
      if (!rel) {
        if (back) {
          const msg: BridgeNav = { k: PREVIEW_BRIDGE_KEY, t: 'nav', url: back }
          frame.contentWindow?.postMessage(msg, '*')
        }
        return
      }
      asked = absEscaped
      landRef.current = hash ? { path: unesc(absEscaped), hash } : null
      noteJump()
      openRef.current(rel)
    }

    const post = (d: DocGoto): void => {
      const msg: BridgeGoto = {
        k: PREVIEW_BRIDGE_KEY,
        t: 'goto',
        hash: d.anchor ?? '',
        top: d.scrollTop ?? null
      }
      // targetOrigin 只能是 `'*'`:不透明源没有可以写在这儿的 origin。载荷里只有一个锚点和
      // 一个像素值,没有任何秘密 —— 这一条是这么定的,不是忘了收紧。
      frame.contentWindow?.postMessage(msg, '*')
    }

    /**
     * 横扫识别器的那一格状态(2026-10-04)。**一枚 iframe 一份** —— 它是跨事件的累计
     * (攒了多少像素、上没上膛),换文件 / 换元素时这个 effect 重跑,状态跟着归零,正是要的。
     */
    const swipe = newSwipeWheelState()

    const onMessage = (e: MessageEvent): void => {
      if (e.source !== frame.contentWindow) return // ★ 见文件头
      const d = e.data as BridgePos | BridgeOpen | BridgeWheel | BridgeEsc | BridgeLook | null
      if (!d || d.k !== PREVIEW_BRIDGE_KEY) return
      if (d.t === 'look') {
        lookRef.current?.(docLookFrom(String(d.bg ?? ''), String(d.fg ?? '')))
        return
      }
      if (d.t === 'esc') {
        // iframe 里按了 Esc(见 BridgeEsc)。只是在外壳上派一个冒泡事件 —— 全屏阅读开着时
        // 那一层(doc-fullscreen.tsx)接住它退出;没开就没人听,和以前一样什么都不发生。
        host.dispatchEvent(new CustomEvent(DOC_ESC_EVENT, { bubbles: true }))
        return
      }
      if (d.t === 'wheel') {
        // iframe 里那一下滚轮 —— 识别器在**这一侧**跑(阈值只有一份,见 BridgeWheel 的说明)。
        // ⚠️ `now` 取父窗口的时钟,不是对面报的时间戳:两个文档的 time origin 不是一回事。
        const nav = feedSwipeWheel(swipe, {
          deltaX: Number(d.dx) || 0,
          deltaY: Number(d.dy) || 0,
          now: performance.now(),
          canScrollLeft: !!d.l,
          canScrollRight: !!d.r
        })
        // `from` = 这块 html 预览的外壳(跳转环按它取当前位置,见 gesture-zoom.ts 的 SwipeNavSink)。
        if (nav) fireSwipeNav(nav, undefined, host)
        return
      }
      if (d.t === 'open') {
        // 点击那条(桥拦下来的,页面还停在原处)—— 这是跨文件跳转的**正路**。
        // 第三个参数就是"接不了的话请你自己去"那条退路,见 follow 上的说明。
        if (typeof d.path === 'string') follow(d.path, String(d.hash ?? ''), String(d.url ?? ''))
        return
      }
      if (d.t !== 'pos') return
      if (mine && typeof d.path === 'string' && d.path !== mine) {
        // 兜底那条:页面**自己**换了文件(`location.href = ...`、form 提交、meta refresh),
        // 桥的 click 拦不到,等它 load 完才报上来。此刻 iframe 已经在新那份文件上了,所以
        // follow 换成的那次打开等于"把外面那层追上来",页面本身不再动。
        follow(d.path, String(d.hash ?? ''))
        return
      }
      const hash = String(d.hash ?? '')
      // 人点出来的那一下(`nav`)而且锚点真的变了 ⇒ 先记下**离开前**那一处:currentSite 读的
      // 就是下面两句还没改写的那两个属性值。顺序反了记到的就是目的地,⌥, 回不去。
      if (d.nav && last !== null && hash !== last) noteJump()
      last = hash
      host.setAttribute(DOC_ANCHOR_ATTR, hash)
      host.setAttribute(DOC_SCROLL_ATTR, String(Math.round(Number(d.top) || 0)))
      if (!alive) {
        alive = true
        if (pending) {
          post(pending)
          pending = null
        }
      }
    }

    const onGoto = (e: Event): void => {
      const detail = (e as CustomEvent<DocGoto>).detail
      if (!detail) return
      if (alive) post(detail)
      else pending = detail
    }

    window.addEventListener('message', onMessage)
    host.addEventListener(DOC_GOTO_EVENT, onGoto)
    return () => {
      window.removeEventListener('message', onMessage)
      host.removeEventListener(DOC_GOTO_EVENT, onGoto)
      // 属性跟着这枚 iframe 走:留着的话,桥没跑起来的下一份 html(或者切回源码之后)会被
      // 采集当成"报过话了",于是记下一个上一份文档的锚点。
      host.removeAttribute(DOC_ANCHOR_ATTR)
      host.removeAttribute(DOC_SCROLL_ATTR)
      // 颜色同理:换了文件 / 切回源码,上一份的底色不能留在工具条上。
      lookRef.current?.(null)
    }
    // `src` 只当依赖用(读的是 `frame.src` —— 提交阶段已经写进 DOM 了,那是文档真正的地址)。
  }, [frame, src])

  return setFrame
}
