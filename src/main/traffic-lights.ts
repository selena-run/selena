// 红黄绿灯跟着品牌磁贴走 —— 主进程这一侧。
//
// 为什么不再用构造参数里那个常数,整段理由在 shared/traffic-lights.ts 的文件头(一句话:
// 一个常数对不上「四套皮 × 字体度量 × 渲染层缩放」这三个变量)。这边只干三件事:
//   ① 收渲染层报来的磁贴中心(CSS px);
//   ② 乘 `getZoomFactor()` 换成 DIP —— **这一步是整件事的关键**,灯是 AppKit 画在窗口坐标
//      里的原生件,不跟着渲染层缩放,而磁贴跟着;
//   ③ 调 `setWindowButtonPosition` 下发。
//
// ⚠️ 用 `setWindowButtonPosition` 而不是构造参数 `trafficLightPosition`:后者在 Electron 的
//    文档里写的是「in **frameless** windows」,而这扇窗没有 `frame: false`(它是
//    `titleBarStyle: 'hiddenInset'`)—— 属于契约外使用。前者是正式的运行时 API,而且我们本来
//    就需要"能改第二次"这件事。

import { ipcMain, type BrowserWindow, type IpcMainEvent } from 'electron'
import { CH } from '../shared/api/channels'
import {
  TRAFFIC_LIGHT_X,
  trafficLightGeometry,
  trafficLightTopFromMarkCenter
} from '../shared/traffic-lights'

/**
 * 还没收到第一次测量之前用的兜底 y。
 *
 * 这个 14 就是原来写在构造参数里的那个数(按 selena 皮条高 47 的光学中心算的)。留着它**不是**
 * 因为它对 —— 四套皮里它只对倒影那套不对、对另外三套偏 6px。留着是为了**别在开机时跳一下**:
 * 渲染层第一次上报要等到 React 挂完 + 顶栏布局定下来,中间那几十毫秒总得有个位置,拿一个
 * "大致对"的旧值比拿 macOS 默认位置(和我们这条 47px 高的顶栏完全不搭)要稳。
 */
const BOOT_FALLBACK_Y = 14

/**
 * 把一扇窗的红黄绿灯接到它自己的品牌磁贴上。在 `new BrowserWindow` 之后立刻调。
 *
 * 非 darwin 直接空转 —— 别的平台没有这组按钮,`setWindowButtonPosition` 在那儿是个空实现,
 * 但登记一条永远不会有人发的 `ipcMain.on` 是白占的。
 */
export function attachTrafficLights(win: BrowserWindow): void {
  if (process.platform !== 'darwin') return

  // 开机兜底,先摆上(见 BOOT_FALLBACK_Y 的注释)。
  win.setWindowButtonPosition({ x: TRAFFIC_LIGHT_X, y: BOOT_FALLBACK_Y })

  /** 最后一次收到的磁贴中心,**CSS px**。zoom 变了要拿它重算,所以存的是未换算的原值。 */
  let lastCenterCssY: number | null = null

  // 灯的直径随 macOS 版本变(12 → 14),进程活着期间不会变,取一次。
  const { diameter } = trafficLightGeometry(process.getSystemVersion())

  const apply = (): void => {
    if (lastCenterCssY === null) return
    // ⚠️ 窗口可能已经拆了(渲染层那边的 resize 上报和关窗是两条独立的路,能撞上)。
    //    对已销毁的 BrowserWindow 取 `.webContents` 是**抛** TypeError 的,而这里没有任何
    //    人接 —— 会直接变成 uncaughtException。index.ts 里那条 `destroyed` 的注释踩过同一个坑。
    if (win.isDestroyed()) return
    const zoom = win.webContents.getZoomFactor()
    const y = trafficLightTopFromMarkCenter(lastCenterCssY * zoom, diameter)
    win.setWindowButtonPosition({ x: TRAFFIC_LIGHT_X, y })
  }

  const senderId = win.webContents.id
  const onReport = (event: IpcMainEvent, centerY: unknown): void => {
    // 只认自己这扇窗报的。`ipcMain.on` 是**全局**的,应用内浏览器 / 登录终端那些
    // webContents 也挂在同一条总线上(见 index.ts 里 console-message 那段同样的理由)。
    if (event.sender.id !== senderId) return
    if (typeof centerY !== 'number' || !Number.isFinite(centerY)) return
    lastCenterCssY = centerY
    apply()
  }
  ipcMain.on(CH.titlebar.brandMark, onReport)

  // 滚轮缩放(⌃+滚轮)。
  // ⚠️ 这条**盖不住菜单里的 ⌘+/⌘-** —— `zoom-changed` 按 Electron 的文档只在"用户用滚轮
  //    请求改缩放"时发,`role: 'zoomIn'` 走的是 `setZoomLevel`,一声不吭。菜单那条路由渲染层
  //    兜:改 zoom 会让视口的 CSS px 尺寸变,渲染层那边的 resize 监听跟着重报一次(见
  //    renderer 的 useTrafficLightSync)。两条路都留着,是因为它们各自**都有**盖不住的缺口。
  win.webContents.on('zoom-changed', apply)

  // ipcMain 是全局总线,窗口没了监听器还在 —— 多开一扇窗就多一条,而且旧的那条会对着
  // 一个已销毁的 BrowserWindow 做 isDestroyed 检查,白跑。
  win.once('closed', () => {
    ipcMain.removeListener(CH.titlebar.brandMark, onReport)
  })
}
