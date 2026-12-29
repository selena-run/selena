// notify-click-probe 的被测体:一个**最小**的 Electron 主进程,只干一件事 —— 发一条真横幅。
//
// 为什么不是起整个 Selena:被测的是 Electron 的 `Notification` 在 GC 之后还认不认得点击,
// 这跟 Selena 的任何状态都无关;起整个应用只会引入数据目录锁、窗口、SDK 那一堆变量。
//
// 用法(由 notify-click-probe.mjs spawn):
//   electron --js-flags="--expose-gc" 本文件 keep|nokeep
//     keep   = 发完把对象攥在模块级数组里(src/main/notify.ts 现在的样子)
//     nokeep = 纯局部变量,出了作用域就没人指着它(2026-08-19 之前的样子)
// 两种都在 show() 之后**同步**榨 30 轮 GC,然后原地等着被点。
// 收到点击就往 stdout 打 `>>> CLICK` —— 探针读的就是这一行。

import { app, Notification } from 'electron'

const MODE = process.argv[process.argv.length - 1] === 'keep' ? 'keep' : 'nokeep'
/** keep 档的强引用就攥在这儿 —— 两档之间**唯一**的差别就是这一个数组。 */
const kept = []

app.whenReady().then(() => {
  if (!Notification.isSupported()) {
    console.log('UNSUPPORTED')
    return
  }
  // 标题带上档名,探针按之前会核对 AX 树里那条确实是自己发的(桌面上可能还飘着别人的通知)。
  ;(() => {
    const n = new Notification({ title: `selena-probe ${MODE}`, body: '探针:等着被自动点一下' })
    n.on('click', () => console.log('>>> CLICK'))
    if (MODE === 'keep') kept.push(n)
    n.show()
  })()

  // 出了上面那个作用域,nokeep 那条已经没有任何 JS 引用了 —— 趁横幅还在屏幕上把 GC 榨干净。
  if (typeof global.gc !== 'function') {
    console.log('NO_GC')
    return
  }
  for (let i = 0; i < 30; i += 1) global.gc()
  console.log('READY')
  // 继续每 300ms 再来一轮,把"按下去那一刻"也盖住。
  setInterval(() => global.gc(), 300)
})

// 这个主进程一扇窗都不开,别让 Electron 因为「所有窗口都关了」提前退出。
app.on('window-all-closed', () => {})
