// 红黄绿灯的几何 —— 主进程(下发位置)、渲染层(测量磁贴)、探针(断言)三方共用的唯一事实来源。
//
// ── 为什么这套东西要从"构造参数里的一个常数"改成"运行时下发" ──────────────────
// 原来是 `BrowserWindow` 的构造参数 `trafficLightPosition: { x: 16, y: 14 }`,全仓只出现
// 一次,之后再没人动过。那个 14 是当年按「selena 皮条高 47 的光学中心」手算的。三个问题:
//
//   ① **一个常数对不上四套皮**。条高是被品牌区撑出来的,实测 selena 47 / 点阵皮 48 /
//      青绿皮 47 / 倒影皮 40(倒影皮插件的 CSS 把 `.brand__lockup` 从刚性 120×38 改成了
//      `height: auto` 的两行堆叠)。磁贴中心跟着落在 26 / 26 / 26 / 20,而灯心恒为 20 ——
//      四套皮里只有倒影是准的,另外三套常态偏 6px。换皮是设置里点一下的事,窗口不重建,
//      灯纹丝不动。
//   ② **渲染层缩放(⌘+/⌘-,menu.ts 的 zoomIn/zoomOut role)会把两者撕开**。zoom 缩放整个
//      渲染层,而灯是 AppKit 画在窗口坐标里的原生件,一点不动。磁贴中心 = 20×z,灯心恒 20,
//      只有 z=1 那一档对齐(2026-09-16 用户报的就是这个,⌘0 当场回正)。
//      ⚠️ 这一类最难查:DevTools 的 Computed 面板报的是 **CSS px**,对 zoom 免疫 —— 所以
//         "计算值一样、肉眼不一样"不是矛盾,正是 zoom 的指纹。
//   ③ `trafficLightPosition` 在 Electron 的文档里写的是「in **frameless** windows」,而这个
//      窗口没有 `frame: false`(它是 `titleBarStyle: 'hiddenInset'`)—— 属于契约外使用。
//
// 现在:渲染层量出磁贴中心(CSS px)→ 上报 → 主进程乘 `webContents.getZoomFactor()` 换成
// DIP → `win.setWindowButtonPosition()`。皮、字体度量、zoom 三个变量怎么动,灯都跟得上。

/** 灯组左缘距窗口左边的净距。这一支**不跟着 zoom 走** —— 它是窗口自己的边距,不是内容。 */
export const TRAFFIC_LIGHT_X = 16

/**
 * 一组灯的尺寸。**跟着 macOS 版本变**,不是常数。
 *
 * 原来写死的是 Big Sur 那代的 12 / 20。2026-12-03 用户报"全屏阅读时灯比工具条按钮低、看着是
 * 底对齐",截图 1:1 量出灯直径 14、中心距 23;同日在宿主(macOS 27.0)上用 AppKit 直接读
 * `standardWindowButton(.closeButton).frame` = {9,9,14,14},三颗 x = 9/32/55 —— 坐实。
 * 少算的那 1px 半径让灯心整体低 1px,灯组右缘也从 68 变成 76,横向让位跟着少了 8px。
 */
export type TrafficLightGeometry = {
  /** 单颗灯的直径(点)。 */
  diameter: number
  /** 相邻两颗灯的**中心距**(不是净空;净空 = pitch − diameter)。 */
  pitch: number
  /** 整组宽 = diameter + pitch×2。 */
  groupWidth: number
  /** 灯组右缘的窗口横坐标 = TRAFFIC_LIGHT_X + groupWidth。styles.css 的两处 padding-left 由它推。 */
  rightEdge: number
}

function geometry(diameter: number, pitch: number): TrafficLightGeometry {
  const groupWidth = diameter + pitch * 2
  return { diameter, pitch, groupWidth, rightEdge: TRAFFIC_LIGHT_X + groupWidth }
}

/** Big Sur(11)~ Sequoia(15):12 / 20 ⇒ 组宽 52,右缘 68。 */
export const LEGACY_TRAFFIC_LIGHTS = geometry(12, 20)
/** macOS 26 起:14 / 23 ⇒ 组宽 60,右缘 76。 */
export const MODERN_TRAFFIC_LIGHTS = geometry(14, 23)

/**
 * 按 `process.getSystemVersion()` 的结果挑尺寸。
 *
 * ⚠️ 实测过的只有 27.0(新尺寸)。分界放在 26 是推的:26 是 Liquid Glass 那次整套窗口 chrome
 *    重画的版本,灯变大属于同一批。这台宿主上没有 26 / 15 可以对照 —— 若 26 上发现灯还是 12,
 *    改这里的阈值就行。
 * ⚠️ 不用管 "16.x" 那种兼容版本号(旧 SDK 链接的 app 在新系统上可能看到的):Electron 44 在
 *    27.0 上实测报的就是 `27.0.0`。
 * 解析不出来(空串、非 darwin)⇒ 回旧尺寸,也就是这次改动之前的行为。
 */
export function trafficLightGeometry(osVersion: string): TrafficLightGeometry {
  const major = Number.parseInt(osVersion, 10)
  return Number.isFinite(major) && major >= 26 ? MODERN_TRAFFIC_LIGHTS : LEGACY_TRAFFIC_LIGHTS
}

/**
 * `setWindowButtonPosition` 收的是**灯组左上角**(整数点),而我们手上的是磁贴的**中心** ——
 * 差半个灯高。抽出来是因为主进程和探针都要算这一步,两边各写一遍迟早对不上。
 *
 * 取整用 **floor**:API 只收整数,半像素的误差躲不掉,只能选往哪边偏。圆在几何中心时看着本来
 * 就略偏下,往上偏半像素视觉上更居中(原来是 Math.round,8.5 进成 9,和半径的 1px 叠成 1.5px)。
 *
 * @param markCenterDip 品牌磁贴中心的纵坐标,**DIP(点)**,不是 CSS px —— 调用方负责先
 *   乘过 `webContents.getZoomFactor()`。这两个单位在 zoom≠1 时不等,混用正是本模块要修的病。
 * @param diameter 灯的直径,取自 `trafficLightGeometry()`。
 */
export function trafficLightTopFromMarkCenter(markCenterDip: number, diameter: number): number {
  return Math.floor(markCenterDip - diameter / 2)
}

/**
 * 渲染层上报的载荷。只有一个数 —— 磁贴中心的 **CSS px** 纵坐标。
 *
 * ⚠️ 刻意**不在渲染层做 DIP 换算**:`zoomFactor` 的权威在主进程(`getZoomFactor()`),渲染层
 *    只能从 `devicePixelRatio` 反推,那个值还混着显示器的缩放倍率,除不干净。渲染层报它唯一
 *    能报准的东西(自己布局系统里的 CSS px),换算留给拿得到 zoomFactor 的那一侧。
 *    附带的好处:zoom 变化时主进程拿**上一次的测量值**就能重算,不必回头再问渲染层要一遍。
 */
export type BrandMarkMetrics = {
  /** 当前可见的那一份 `.brand__mark` 的中心纵坐标(CSS px,相对视口顶)。全屏阅读铺满时
   *  换成铺满那层工具条 `.is-docfull > .editor__bar` 的中心(见 renderer/useTrafficLightSync.ts)。 */
  centerY: number
}
