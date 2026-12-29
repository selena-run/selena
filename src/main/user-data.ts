// ─────────────────────────────────────────────────────────────────────────────
// userData 目录的归属 —— 必须在任何 store 求路径之前跑完。
// ─────────────────────────────────────────────────────────────────────────────
//
// 病灶:`electron-vite dev` 和打包版 `Selena.app` 的 `app.getName()` 都是 package.json 里的
// `"selena"`(`productName: Selena` 只改 .app 的名字,不改 userData),所以两边默认**共用**
// `~/Library/Application Support/selena/`。实测出来的两个症状:
//
//  ① 正在干的活被关掉 —— `selena-state.json`(`tabs`/`activeTabId`,即"打开着哪些标签")的
//     writer **没有 rebase**(见 store-file.ts 的说明:全仓只有 tasks.json 有),是「启动读一次
//     进内存 → 落盘整份覆写」。于是调试实例一有任何 UI 变化,就拿它启动时的旧快照把正式实例
//     刚开的标签整份盖回去,正式实例的 watchExternal 一 reload → 屏幕上的东西没了。
//  ② 手机远程出错 —— 正式实例已经占着 `remote-config.json` 里那个端口(实测 7317),调试实例
//     读同一份配置去 bind 同一个地址,必然 EADDRINUSE。而 EADDRINUSE 是**刻意不自动换端口**的
//     (phone-net.ts:那张二维码里写着端口号,悄悄换掉就是让二维码指向一个空地方),所以它就
//     永久停在 error,药丸一直显示「手机远程出错」。
//
// 收口方式:调试实例默认换一个 userData(`selena-dev`),两个实例从此不共享任何 sidecar,也不
// 争同一个端口 —— 因为新目录里没有 `remote-config.json`,`enabled` 就是默认的 false。
//
// 代价说清楚:`projects/`、`butler.json`、`episodic.db`、`learned-skills/` 都在 userData 下,
// 换目录 = 调试实例是一个干净环境,看不到真实项目和待办。要拿真实数据调试就走
// `npm run dev:live`(`SELENA_SHARED_USER_DATA=1`),那是显式声明「我知道我在和正式实例共用」。

import { app } from 'electron'
import { join } from 'path'

/** 调试实例的目录名 —— 真实那份叫 `selena`,这份叫 `selena-dev`,肉眼就能分开。 */
export const DEV_USER_DATA_DIR = 'selena-dev'

/** 显式共用真实 userData(`npm run dev:live`)。 */
export const SHARED_ENV = 'SELENA_SHARED_USER_DATA'

export interface ProfileInput {
  /** `app.isPackaged` —— 打包版一律用真实目录,一个字都不改。 */
  packaged: boolean
  /** `process.argv` —— e2e harness 用 Chromium 的 `--user-data-dir` 开自己的临时 profile。 */
  argv: readonly string[]
  /** `process.env[SHARED_ENV]` */
  sharedEnv: string | undefined
}

/**
 * 要不要把 userData 挪到 `selena-dev`?纯函数,好测。
 *
 * 三个不挪的理由,少一个都会出事:
 *  · `packaged` —— 打包版就是正主,挪了等于用户数据全丢。
 *  · `--user-data-dir` 已给 —— e2e harness 的铁律 1 靠它把真实 tasks.json 隔在外面
 *    (harness.mjs:5);`setPath('userData')` 会**盖掉**那个开关,一挪就等于所有 e2e 探针
 *    回到共用真实数据,而且是静默的。
 *  · `SELENA_SHARED_USER_DATA=1` —— 人明确要真实数据。
 */
export function shouldUseDevProfile({ packaged, argv, sharedEnv }: ProfileInput): boolean {
  if (packaged) return false
  if (sharedEnv === '1') return false
  return !argv.some((a) => a === '--user-data-dir' || a.startsWith('--user-data-dir='))
}

/**
 * 落地。**必须在任何 `app.getPath('userData')` 之前调用** —— 所以 index.ts 把它放在第一个
 * 有副作用的 import 里。全仓的 sidecar 都是在函数里才求路径(核对过:没有一处顶层求值),
 * 所以 import 顺序足够,不需要更早的 hook。
 *
 * @returns 生效的 userData 路径(调用方打日志用)
 */
export function applyUserDataProfile(): { path: string; isDev: boolean } {
  const isDev = shouldUseDevProfile({
    packaged: app.isPackaged,
    argv: process.argv,
    sharedEnv: process.env[SHARED_ENV]
  })
  if (isDev) app.setPath('userData', join(app.getPath('appData'), DEV_USER_DATA_DIR))
  return { path: app.getPath('userData'), isDev }
}

/**
 * 「此刻正和正式实例共用真实 userData」 —— 只有 `dev:live` 会是 true。
 * 手机远程用它决定不自启:端口在正式实例手里,启了必然 EADDRINUSE。
 */
export function sharingRealUserData(): boolean {
  return !app.isPackaged && process.env[SHARED_ENV] === '1'
}
