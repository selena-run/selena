// SW 探针自检用的**最小** Electron 主进程 —— 只开一个隐藏窗口,加载命令行最后那个 URL。
//
// 为什么不用 e2e/harness.mjs 的 `launchApp`:那个起的是整个 Selena(主进程、profile、
// 种子数据),而这次要验的东西和 Selena 一点关系都没有 —— 只是"那三个静态文件放到一个
// secure context 里,探针脚本跑不跑得起来"。用整套壳去验它,失败时分不清是谁的问题。
const { app, BrowserWindow } = require('electron')

const url = process.argv[process.argv.length - 1]

app.whenReady().then(() => {
  // ⚠️ `show: false` —— 自检不该往屏幕上弹窗口(它可能在他正写代码时跑)。
  new BrowserWindow({ show: false, width: 420, height: 900 }).loadURL(url)
})
