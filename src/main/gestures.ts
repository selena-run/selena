// ─────────────────────────────────────────────────────────────────────────────
// Magic Mouse / 触控板的两个手势 —— MAIN PROCESS 那一侧的接线(2026-09-09)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 收的是两个 macOS 手势,都是 Safari 上的肌肉记忆:
//   ① **双指轻点(smart zoom)** ——「这块内容放大一档」,再点一下还原。
//   ② **横扫** —— 右扫后退、左扫前进。
// 方向与倍率的判据在 shared/gestures.ts(三侧共用一份)。
//
// ⚠️ **为什么这两件事必须在主进程接,渲染层一个字都收不到:**
//   · ① macOS 发的是 `NSEventTypeSmartMagnify`,Chromium 把它翻成 blink 的
//     `kGestureDoubleTap`。这个手势**没有对应的 DOM 事件** —— 它既不是 dblclick(那是
//     两次 mouseDown、clickCount=2),也不是 `wheel` + ctrlKey(那是捏合,见
//     renderer/editor/preview-zoom.tsx 文件头)。页面侧唯一可能的反应是 Chromium 自己的
//     double-tap-to-zoom,而那条在桌面端默认关着。够得到它的只有
//     `webContents.on('input-event')` —— Electron 把 RenderWidgetHost 的输入观察者暴露成
//     了这条事件。
//   · ② macOS 发的是 `NSEventTypeSwipe`,同样没有 DOM 事件;Electron 把它暴露成
//     `BrowserWindow.on('swipe')`。**Chromium 那套流体 overscroll 导航在 Electron 里
//     不存在** —— Chrome 的 history swiper 住在 chrome/ 里(`history_swiper.mm`)而不是
//     content/,所以 Electron 只有这一个钩子,没有第二条路。
//
// ── 已验证 vs 推断────────────────────────────────────
// **已验证**:两条 API 的存在与签名(electron 44.1.1 的 electron.d.ts —— 'swipe' 挂在
//   BrowserWindow/BaseWindow 上,`InputEvent.type` 的取值里有 `gestureDoubleTap`);
//   以及这两条在 Linux 上**永远不会触发**(NSEvent 是 macOS 概念,本仓的开发机是 Linux)。
// **推断,尚未在真机验证**:Magic Mouse 的两指横扫到底发不发 `NSEventTypeSwipe`。
//   electron.d.ts 自己在 'swipe' 上写着「Most macOS trackpads are not configured to allow
//   this kind of swiping anymore」,并要求系统设置里那项手势开着(触控板是「用两指或三指
//   滑动」;Magic Mouse 对应「在页面间滑动:用两指滑动」)。
//   **怎么证伪**:`SELENA_GESTURE_DEBUG=1` 起应用,在窗口上做一次手势,看 stderr 有没有
//   `[gesture]` 那一行。**没有行** = 系统压根没发这个事件(那时只剩改系统设置,或退到
//   "累积 wheel 的 deltaX 自己判横扫"那条下策 —— 而那条会和页面里的横向滚动抢);
//   **有行但界面没反应** = 我们这边的分派错了,两种失效必须分得开。
//
// 手势本身**不需要教**:它是 Safari 用户的肌肉记忆(同 preview-zoom.tsx 里那句「双指捏合
// 不用额外一颗按钮去广播」)。两条路的终点也都不是新造的:横扫走的是跳转环
// (`jump-back`/`jump-forward` —— 和 ⌥, / ⌃⌥, 以及 md 工具条那两颗箭头同一个 fireAction),
// 双指轻点走的是各块面板**已有**的缩放。

import { screen, type BaseWindow, type WebContents } from 'electron'
import { makeTapGate, navOfSwipe, type SwipeNav } from '../shared/gestures'

/** 这条 `input-event` 是双指轻点吗。 */
export function isDoubleTapEvent(ev: unknown): boolean {
  return !!ev && typeof ev === 'object' && (ev as { type?: unknown }).type === 'gestureDoubleTap'
}

/** `SELENA_GESTURE_DEBUG=1` 时把收到的手势原样印出来 —— 真机定性唯一的判据,见文件头。 */
export function gestureDebug(): boolean {
  return process.env.SELENA_GESTURE_DEBUG === '1'
}

/**
 * 调试打点里**不印**的手势类型 —— 它们是滚动/捏合的连续流,一秒上百条。
 *
 * ⚠️ 这不是"日志好看一点":2026-09-09 第一趟真机验证就是被这个坑掉的。日志回传只带**尾部
 *    约 200 行**,而 `gestureScrollUpdate` 一秒能打上百条 —— 人在窗口里滚一下鼠标,轻点那
 *    一行(如果来过)就被冲出窗口了,于是"系统没发这个事件"和"日志被自己的噪声冲掉了"这两种
 *    完全不同的结论长得一模一样。手势探针要留住的是**低频信号**。
 */
const NOISY_GESTURES = new Set([
  'gestureScrollBegin',
  'gestureScrollUpdate',
  'gestureScrollEnd',
  'gesturePinchBegin',
  'gesturePinchUpdate',
  'gesturePinchEnd',
  'gestureFlingStart',
  'gestureFlingCancel'
])

/**
 * 这台机器上值得挂手势监听吗。
 *
 * ⚠️ 非 macOS 一律不挂,而这**不是**"平台判断写着好看":`input-event` 是**每一条**输入
 *    事件都过一趟 JS(鼠标一动就是 ~120 条/秒),而 NSEvent 手势在别的平台上压根不存在
 *    —— 挂了纯是白烧主进程的 CPU,而主进程这边还跑着 Agent SDK。
 *    调试档下放行,好让这条路在 Linux 上也能被探针驱动(手势本身仍然不会来)。
 */
function gesturesWorthAttaching(): boolean {
  return process.platform === 'darwin' || gestureDebug()
}

/**
 * 给一块 webContents 接上双指轻点。
 *
 * `now` 可注入 —— 去重窗口那条边界靠它在单测里钉住。
 */
export function attachDoubleTap(wc: WebContents, onTap: () => void, now: () => number = Date.now): void {
  if (!gesturesWorthAttaching()) return
  const pass = makeTapGate()
  wc.on('input-event', (_e, ev: unknown) => {
    const type = (ev as { type?: unknown } | null)?.type
    // 调试档下把**所有低频手势类**事件都印出来(不只是我们要的那条):真机上"到底来了什么"
    // 比"我们要的那条没来"信息量大得多 —— 前者能分出"系统没发"和"我们筛错了"这两种失效。
    // 高频的那几类挡掉,理由见 NOISY_GESTURES。
    if (gestureDebug() && typeof type === 'string' && type.startsWith('gesture') && !NOISY_GESTURES.has(type)) {
      console.error(`[gesture] input-event type=${type} wc=${wc.id}`)
    }
    if (!isDoubleTapEvent(ev)) return
    // 去重闸挡掉的那一下也要留痕 —— 否则"闸门吃了"和"事件没来"在日志上没有区别。
    if (!pass(now())) {
      if (gestureDebug()) console.error(`[gesture] doubleTap 被去重闸挡掉 wc=${wc.id}`)
      return
    }
    if (gestureDebug()) console.error(`[gesture] doubleTap 放行 → 分派 wc=${wc.id}`)
    onTap()
  })
}

/**
 * 给一扇窗接上横扫。上下方向丢掉(见 navOfSwipe)。
 *
 * ⓘ 这是**窗口级**事件:NSEvent 顺着响应链往上走,而内嵌的 WebContentsView 不实现
 *   `swipeWithEvent:`(Chromium 的 RenderWidgetHostViewCocoa 只实现 scrollWheel /
 *   magnifyWithEvent / smartMagnifyWithEvent),所以指针压在预览视图上时它照样能走到窗口
 *   这一层 —— 「这一下该给谁」因此由调用方按**指针位置**自己判,见 index.ts 那个落点。
 *   ⚠️ 上一句的前半(响应链会一路走到窗口)是**推断**,证伪法同文件头:调试档下把指针
 *   压在预览视图上横扫,看有没有 `[gesture] swipe` 那一行。
 */
/**
 * 指针此刻在这扇窗的**内容坐标系**里的位置(DIP),窗外/取不到时给 null。
 *
 * 为什么要它:横扫是**窗口级**事件,载荷里只有方向、没有坐标(见 attachSwipe),而"这一下
 * 该给预览还是给跳转环"只能按指针位置判。`screen.getCursorScreenPoint()` 和
 * `getContentBounds()` 都是屏幕 DIP 坐标,一减就得到内容坐标 —— 和渲染层
 * `preview:sync` 报上来的那个矩形同一个坐标系(见 preview-ipc.ts 里那条 zoomFactor 的换算)。
 */
export function cursorInContent(win: BaseWindow): { x: number; y: number } | null {
  try {
    const p = screen.getCursorScreenPoint()
    const b = win.getContentBounds()
    const x = p.x - b.x
    const y = p.y - b.y
    if (x < 0 || y < 0 || x >= b.width || y >= b.height) return null
    return { x, y }
  } catch {
    // 窗口正在销毁 / 没有屏幕(headless e2e)—— 静默给 null,调用方退回"不按位置分派"。
    return null
  }
}

export function attachSwipe(win: BaseWindow, onNav: (nav: SwipeNav) => void): void {
  if (!gesturesWorthAttaching()) return
  win.on('swipe', (_e, direction) => {
    if (gestureDebug()) console.error(`[gesture] swipe direction=${direction}`)
    const nav = navOfSwipe(direction)
    if (nav) onNav(nav)
  })
}
