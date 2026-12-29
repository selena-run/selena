// 首帧配色 —— 「启动先闪一下浅色再变深」那个 bug 的唯一事实来源。
//
// ── 那个 bug 的三段闪白 ───────────────────────────────────────────────────────
// 用户选了点阵皮,启动时先是一片浅色,过一会才变深。三个原因叠在一起,只修其中任何一个都
// 只会把闪白缩短、修不掉:
//
//   ① `BrowserWindow` 的 `backgroundColor` 在 Linux/Windows 上写死 `#f5f6f8` —— 那是
//      Selena 浅色档的 --bg。窗口在**渲染层还没画出第一帧之前**就用它铺底。
//   ② `<html data-skin>` 是 App() 里一个 useEffect 盖的,而 `skinId` 的 useState 初值是
//      DEFAULT_SKIN_ID('selena')。于是首帧按 Selena 画,即使存档里是点阵皮。
//   ③ 存档要经一次**异步** IPC 才回到渲染层(`store:load`),回来后才 setSkinId(存档里那套)。
//      ②③ 之间那几十到几百毫秒就是浅色那一段。
//
// 修法:主进程在建窗口之前就 `loadState()`(它是同步的),把结论**两路**送出去 ——
//   · 直接当 `backgroundColor`(治 ①);
//   · 经 `additionalArguments` → preload → `window.api.boot` → `main.tsx` 在挂 React
//     **之前**同步盖到 `<html>` 上(治 ②),并且 App() 的 useState 初值也读它(治 ③)。
//
// ⚠️ 为什么不用 inline `<script>` 那招(前端最常见的 no-flash 写法):生产 CSP 是
//    `script-src 'self'`,**没有** 'unsafe-inline'(`electron.vite.config.ts` 的 prodCsp()
//    在 build 时换掉 index.html 里那份 dev 策略)。内联脚本会被直接拦掉,而且只在打包后才
//    暴露 —— dev 下一切正常。所以走 preload。
// ⚠️ 为什么不用 localStorage 缓存:应用在生产是 `file://` 加载的,Chromium 对 file:// 源的
//    localStorage 行为要靠 `--allow-file-access-from-files` 之类的开关兜,不想为了一个开机
//    色值去动那个面。preload 这条路是现成的(`platform` 已经这么传了)。

import type { HangerChoice, KeybindAction, MotionChoice, SkinId, ThemeChoice } from './store'
import type { SkinManifest } from './skin-catalog'

/** 主进程 → 渲染层的开机快照。经 `additionalArguments` 传,渲染层从 `window.api.boot` 读。 */
export type SkinBoot = {
  skinId: SkinId
  theme: ThemeChoice
  /** 主进程解出来的「此刻算深色吗」。theme==='auto' 时它来自 `nativeTheme.shouldUseDarkColors`。 */
  dark: boolean
  /**
   * 这份快照是给主窗口(`App.tsx`)用还是给秘书独立 View(`butler-standalone.tsx`)用。
   * 缺字段 = 主窗口(老存档/主窗口从不传这个字段)。`main.tsx` 靠它决定动态 import 哪一份
   * 渲染层入口——两边共用同一份 Vite 产物,不另开 entry(理由见改造计划 Stage 2)。
   */
  view?: 'butler'
  /**
   * 下面两个字段**只给秘书 View** 用,主窗口不传。秘书是懒创建、非启动路径,不存在
   * 「开屏白闪」顾虑,所以不需要像 skinId/theme 那样争「第一帧之前」——只是趁手用同一条
   * `additionalArguments` 通道捎带一份创建那一刻的快照,免得再开一次 invoke 握手。
   * v1 只取这一次值,不做热更新(改动计划里明确写了这条降级范围)。
   */
  motion?: MotionChoice
  hanger?: HangerChoice
  /**
   * 创建那一刻主窗口内容区的宽高——**不是**这块秘书 view 自己的尺寸。`.butler-drawer` 的
   * CSS 用了 `92vw`/`100vh`(styles.css:2827/2835),秘书文档拿它们钉死同名的两个 CSS 变量
   * (`--butler-vw-ref`/`--butler-vh-ref`),断开"视口尺寸即将由这份文档自己汇报的内容尺寸
   * 决定"这条因果环,详见 channels.ts `CH.butlerView.hostSize` 那段头注。resize 时的更新
   * 走那条通道的实时推送,这里只是创建那一刻的初值(同一条 `additionalArguments` 免得再握手)。
   */
  hostWidth?: number
  hostHeight?: number
  /** 用户改过的键位(没改的不在里面)。只给秘书 View 用:那份文档不读存档。之后的改动走
   *  `CH.butlerView.keybindingsPush`。 */
  keybindings?: Partial<Record<KeybindAction, string>>
  /**
   * 存档里的皮是**插件皮**时,主进程按它的 `bootBg` 解出来的那一格底色(和窗口 backgroundColor
   * 同一个值)。插件皮的 CSS 要一次 invoke 才拿得到,这段时间 main.tsx 先把它盖成 `<html>` 的
   * 行内 `--bg`,body 就不会先按 selena 的底色画一帧(skins/inject.ts 头注 ③)。内置皮不传。
   */
  bg?: string
}

/** `additionalArguments` 里那个开关的前缀。preload 按它在 `process.argv` 里找。 */
export const SKIN_BOOT_ARG = '--selena-boot='

/**
 * 开机该铺哪个底色。`bootBg` 来自皮肤清单(`shared/skin-catalog.ts` 的 `SkinManifest.bootBg`,
 * 那边写着它为什么是 CSS 的副本、谁盯着它不许漂);调用方先用 `resolveSkin` 解出**实际生效**
 * 的那套皮再传进来 —— 存档里的皮此刻不在目录里时,铺的是 selena 的底色,和渲染层画的一致。
 * `osDark` 由调用方给(主进程用 nativeTheme,渲染层用 matchMedia)。
 */
export function bootBackground(bootBg: SkinManifest['bootBg'], theme: ThemeChoice, osDark: boolean): string {
  const dark = theme === 'dark' || (theme === 'auto' && osDark)
  return dark ? bootBg.dark : bootBg.light
}
