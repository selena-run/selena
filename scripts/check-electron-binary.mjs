// ─────────────────────────────────────────────────────────────────────────────
// check-electron-binary —— 在真正要用 Electron 二进制的入口(dev/start/preview)前
// 把「装了个空壳」这件事挡在门口,不许它一路混到 electron-vite 那句看不懂的
// `Error: Electron uninstall` 才现形。
// ─────────────────────────────────────────────────────────────────────────────
//
// ── 这支脚本要防的具体事故 ───────────────────────────────────────────────────
//   `electron` 这个 npm 包分两半:`npm install` 时装的只是 JS 壳,真正的可执行文件是
//   node_modules/electron/install.js 另外从远端按版本号现拉的一个 zip。
//
//   ⚠️ electron 44 起 package.json 里**没有 postinstall** 了(2026-12-23 查实):`npm ci` /
//   `npm install` 根本不跑 install.js,只留下壳 —— 连 path.txt 都没有。二进制要等第一次
//   `require('electron')` 时由 index.js 的 getElectronPath() 现下。所以**每次全新装一遍
//   node_modules 都会落进这个状态**,不再只是"下载失败"才会。宿主镜像那条路已经在
//   src/main/harness/host-exec-script.ts 的准备阶段自动补装;本机手动重装后要自己跑下面那条。
//
//   老的那种半残(下载失败或被打断)也还在:`path.txt` 写着文件名,但 `dist/` 下那个文件不存在。
//
//   `electron-vite` 启动时自己实现了一遍路径解析(不是调用 electron 包自带的、会自动
//   补下载的 getElectronPath),对着这个半残状态只会抛 `Electron uninstall`,不告诉你
//   补救办法。2026-09-06 在 selena-verify(mac)上就撞过一次:electron ^44.1.1 这行没变,
//   但那台机器的 npm install 解析到了本机没缓存过的新 patch(44.2.0),下载没扛住网络,
//   留下空壳 —— 手动跑一次 `node node_modules/electron/install.js` 就补上了。
//
// ── 什么时候会再犯 ───────────────────────────────────────────────────────────
//   只要 package.json 里的 electron 版本变了(不管是手动升级,还是 `^44.1.1` 这种 caret
//   range 在某台机器上浮动到了一个新 patch),那台机器就要为这个新版本重新下一次二进制,
//   下载这一步在网络不稳的环境下随时可能再半途而废。环境变量 ELECTRON_MIRROR 指向镜像能
//   降低这个概率,但降低不等于消除 —— 这支脚本兜的是「万一还是没扛住」那一次。
//   (不再写在仓库 .npmrc 的 electron_mirror 里:npm 11 对不认识的键每次都报
//   `Unknown project/env config`,npm 12 起直接不认。)
//
// ── 刻意不做的事 ─────────────────────────────────────────────────────────────
//   · 不联网、不自动重下 —— 单纯查文件在不在。真要修,手动跑 install.js 或重装那一步
//     该由人决定(比如也可能是想干脆换镜像再装),不该在这支「体检」脚本里悄悄发生。
//   · 只挂在 predev/prestart/prepreview 这几个真正要拉起 Electron 窗口的入口,不挂
//     postinstall —— electron 是 devDependency,CI 上跑 typecheck/lint/test 用不到它的
//     二进制,不该让一次网络抖动把跟 Electron 无关的流水线也拖挂。

import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electronDir = join(root, 'node_modules', 'electron')
const pathFile = join(electronDir, 'path.txt')
const INSTALL_CMD =
  'ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js'

function fail(message) {
  console.error(`\n✗ check-electron-binary: ${message}\n`)
  process.exit(1)
}

if (!existsSync(electronDir)) {
  fail('node_modules/electron 都不存在 —— 先跑一遍 `npm install`。')
}

if (!existsSync(pathFile)) {
  // path.txt 是 electron 包自己在下载成功后写的,没有它说明从没跑成功过 install.js。
  fail(
    '找不到 node_modules/electron/path.txt,说明 Electron 二进制从没下载成功过。\n' +
      `  跑一次:${INSTALL_CMD}`
  )
}

const executablePath = readFileSync(pathFile, 'utf-8').trim()
const fullPath = join(electronDir, 'dist', executablePath)

if (!existsSync(fullPath)) {
  fail(
    `node_modules/electron/dist/${executablePath} 不存在 —— 装了个空壳(常见于该版本二进制\n` +
      '  的下载被网络打断,npm 没把它当成安装失败)。跑一次补下载:\n' +
      `  ${INSTALL_CMD}\n` +
      '  (带了国内镜像;想走官方源就去掉 ELECTRON_MIRROR=… 那一段。)'
  )
}
