// 启动分段计时。`SELENA_BOOT_TRACE=1` 才打,平时一个字都不出、也不取时间。
//
// 为什么要它:2026-09-09 查「dev 起来要十几秒」时,构建期(electron-vite 打 main/preload)
// 实测只有 1.9s —— 剩下八九秒全在运行期,而运行期那一串 init/scheduler 之间原来没有任何
// 时间刻度,只能靠"哪条业务日志先出来"倒猜。
//
// 时间轴取 `process.uptime()`(进程启动起算),所以第一个刻度自带"electron 起进程 + 求值
// 1.6MB CJS bundle"那一段的成本,不用另外埋。
const ON = process.env['SELENA_BOOT_TRACE'] === '1'

let last = 0

/** 打一条「离上一个刻度多久 / 离进程启动多久」。label 用连字符命名,方便 grep。 */
export function bootMark(label: string): void {
  if (!ON) return
  const now = process.uptime() * 1000
  console.warn(`[boot] ${label.padEnd(20)} +${Math.round(now - last)}ms  (t=${Math.round(now)}ms)`)
  last = now
}
