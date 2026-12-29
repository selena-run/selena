// 通知点击的落地:把窗口叫到前台,再让界面切到那条通知说的东西(去处的联合见 shared/nav.ts)。
//
// 为什么收成一处,而不是每个发通知的地方各写一段 onClick:窗口聚焦这件事有四个必须一起做对的
// 动作(最小化了要 restore、隐藏了要 show、macOS 上还要把应用本身激活、然后才是切页面),各写
// 一遍必然分叉 —— 而分叉的表现是"某几条通知点了只亮一下 Dock,窗口没上来",没人能一眼看出为什么。
//
// 主窗口是**登记**进来的(index.ts 建窗口时),不是现场 `getAllWindows()[0]` 猜的:应用内浏览器
// (browser.ts)和登录终端也会开 BrowserWindow,猜错的代价是把用户正看的网页窗口抢到前台。

import { app, BrowserWindow } from 'electron'
import { backgroundMode } from './background'
import type { NavTarget } from '../shared/nav'
import { CH } from '../shared/api/channels'

let win: BrowserWindow | null = null

/**
 * 窗口关着的时候点了通知,这一跳先存这儿。
 *
 * macOS 上关掉窗口应用还活着(index.ts 的 `window-all-closed` 只在非 darwin 上退出),此时点
 * 通知 → 系统激活应用 → `app.on('activate')` 现建一个窗口 —— 但那一刻渲染层还没挂上监听,直接
 * `send` 出去是丢进空气里。所以存下来,等渲染层报到(`notify.ready()` → flushPendingNav)再补投。
 *
 * 只存**最后一条**:连点两条通知,人要去的是后点的那个。
 */
let pending: NavTarget | null = null

/**
 * 窗口关着时点的那些横幅,各自的 `eventKey` 先存这儿(→ 渲染层报到后补投)。
 *
 * ⚠️ **和上面的 `pending` 不同,这里是一个数组、而且一条都不能丢。** `pending` 只留最后一条
 * 是对的(人要去的是后点的那个去处),但 ack 说的是"这几件事我都回应过了" —— 丢掉任何一条,
 * 对应那条通知就会在你明明点过之后依然亮着角标,而你无从知道为什么。
 */
let pendingAcks: string[] = []

/**
 * 攒多少条。正常路径下这里最多躺着你在窗口关着时点过的那几张横幅;设一个上限只是不让它
 * 在"窗口再也没开过"的极端情况下无限长。32 远大于真会发生的量。
 */
const PENDING_ACK_CAP = 32

/** 主窗口建好时登记一次。窗口关掉后自动注销 —— 留着一个已销毁的引用比没有更糟。 */
export function registerNavWindow(w: BrowserWindow): void {
  win = w
  w.on('closed', () => {
    if (win === w) win = null
  })
}

/** 当前那扇能收导航的窗口(没有 = 窗口关着)。 */
function liveWindow(): BrowserWindow | null {
  return win && !win.isDestroyed() ? win : null
}

/**
 * 同上,导出给 ⌘Q 那句确认用(index.ts 的 quitGuard):框要画在**主界面**那扇窗里,
 * 不能 getAllWindows()[0] 猜 —— 理由同 registerNavWindow 的调用处(应用内浏览器、登录终端也是 BrowserWindow)。
 */
export function mainUiWindow(): BrowserWindow | null {
  return liveWindow()
}

/**
 * 把人送到 `target` 指的地方。**点通知的唯一落地**(systemNotify 内部调它)。
 *
 * `{ kind: 'app' }` 只把窗口叫到前台,不动界面 —— 那是"这条没有更精确去处"的显式写法。
 */
/**
 * 把窗口顶到人的眼前 —— 全仓**唯一**做这件事的地方(`w` 省略 = 窗口已经没了,只叫醒应用)。
 *
 * 收成一个函数,是为了让「后台模式下一次都不许抢焦点」这句话有个**能被守住**的落点:
 * background-window.test.ts 数遍 src/main,`.show()` / `.restore()` / `app.focus(` 只许出现在
 * 这儿和 index.ts 那一句里,而这儿第一行就是守卫。
 *
 * ⚠️ 2026-08-18 补这道守卫时它**不可达**,补它不是在修一个正在发生的 bug:唯一的调用链是
 *    通知横幅的 click,而后台模式下 `systemNotify` 第一行就 return、横幅根本不发。补的是这个
 *    形状 —— 保险栓当时在**另一个文件**(notify.ts)里,而这里是"把窗口顶到最前"的唯一实现。
 *    哪天多一个调用点(IPC 唤起、命令行深链、手机端点一条推送),这几行就会在跑测时把用户
 *    正在用的窗口掀掉,而不会有任何断言变红 —— 这类回归的代价全在人的体感上,只能事先堵。
 */
export function bringToFront(w: BrowserWindow | null): void {
  if (backgroundMode()) return
  // macOS 上光 `win.focus()` 不一定把**应用**切到前台(通知横幅是另一个进程在画),窗口会
  // 亮起但仍在别人后面。两个一起做才是"点了就在眼前"。窗口已经没了也要叫醒应用:macOS 会
  // 跟着触发 `activate`,index.ts 在那儿现建窗口。
  if (process.platform === 'darwin') app.focus({ steal: true })
  if (!w) return
  if (w.isMinimized()) w.restore()
  if (!w.isVisible()) w.show()
  w.focus()
}

export function navigateTo(target: NavTarget): void {
  const w = liveWindow()
  if (!w) {
    pending = target
    bringToFront(null)
    return
  }
  bringToFront(w)
  if (target.kind === 'app') return
  // ⚠️ 这一句**在守卫之外**,刻意的:后台模式下窗口不动,但界面照切 —— 「这条通知会不会把
  //    人送到对的地方」正是 notify-goto-probe 在后台模式下量的东西,跟着早退会让那 5 条断言
  //    变成空虚通过。
  w.webContents.send(CH.nav.goto, target)
}

/**
 * 「你点了那张横幅」→ 告诉渲染层把同一件事的其它出口也标成已响应。
 *
 * 这是「一个事件多个出口,点掉一个别处跟着暗」在**主进程这一侧**的全部实现:横幅的 click
 * 发生在 main(notify.ts),而 🔔 的账本在渲染层,中间只能走这一条 IPC。
 *
 * 放在 nav.ts 而不是单开一个文件,是因为它和 `navigateTo` 是**同一次点击**的两件事,
 * 而且要共用同一扇窗口和同一套"窗口关着就排队补投"的机制(见 `pendingAcks`)。
 */
export function notifyAck(key: string): void {
  if (!key) return
  const w = liveWindow()
  if (!w) {
    // 同一张横幅点两下(macOS 上不会,但别指望)—— 去重,免得补投一串一模一样的。
    if (!pendingAcks.includes(key)) pendingAcks.push(key)
    if (pendingAcks.length > PENDING_ACK_CAP) pendingAcks = pendingAcks.slice(-PENDING_ACK_CAP)
    return
  }
  w.webContents.send(CH.notify.ack, key)
}

/**
 * 渲染层报到了 —— 把窗口关着那会儿攒下的那一跳补投。
 *
 * 取走即清:一条 pending 只投一次(dev 期热更会重复报到,不清的话每次热更都把界面弹一次)。
 *
 * ⚠️ ack **先于**导航补投:两者都要送到同一个页面,而导航会让界面立刻切走。先把"这几件事
 * 我回应过了"落进账本,再切页面 —— 反过来的话那几条 ack 会投在一个正在切换的界面上。
 */
export function flushPendingNav(): void {
  const acks = pendingAcks
  pendingAcks = []
  const w = liveWindow()
  if (w) for (const k of acks) w.webContents.send(CH.notify.ack, k)
  const t = pending
  pending = null
  if (t) navigateTo(t)
}

/** 单测用:清掉进程级状态。 */
export function __resetNavForTest(): void {
  win = null
  pending = null
  pendingAcks = []
}
