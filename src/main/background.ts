// 「这一刻要不要一切从简、别打扰人」—— 后台模式的**唯一判据**。
//
// 之前这句判断在仓库里有两份:index.ts 的 `BACKGROUND_MODE`(管主窗口上不上屏、Dock 图标)
// 和 notify.ts 的 `notificationsSilenced()`(管系统通知发不发)。两份都对,漏的是**第三、
// 第四处**:2026-08-18 盘账时找到两条谁都没守的路 ——
//
//   · `browser.ts` 的内置浏览器窗:`new BrowserWindow({ width: 1024, … })`,没有任何 show
//     控制 ⇒ 默认就上屏。跑测时只要有哪支探针点开一条 http 链接(Claude 的回答里全是链接),
//     人的桌面上就凭空弹出一扇 1024×768 的窗。当时没爆纯属运气:还没有探针点过外链。
//   · `nav.ts` 的 `navigateTo`:`w.show()` + `app.focus({ steal: true })` + `w.focus()` 三连。
//     它今天不可达(唯一调用点是通知的 click,而后台模式下通知压根不发),但那道保险在
//     **另一个文件**里 —— 哪天多一个调用点(IPC 唤起、命令行深链、手机端点一条推送),这
//     三行就直接把用户正在用的窗口顶掉,而不会有任何断言变红。
//
// 所以收成一处,并由 background-window.test.ts 挨个数 src/main 里的窗口/焦点动作:**每一处
// 都得挨着这个判据**。判据只有一份,才谈得上"守住了"。
//
// ⚠️ `!app.isPackaged` 那一半是从 notify.ts 抄来的,理由一字不改地成立:两个方向的代价不
//    对称。后台模式下漏防一次只是多弹一扇窗(噪音);而正式版里**误判成后台**是看不见的
//    失效 —— 用户点链接没反应、点通知窗口不上来,而且无从知道为什么。`SELENA_BACKGROUND`
//    只由 e2e harness 注入,但它可能以任何方式漏进用户机器(继承自某个 shell、被谁写进
//    launchd plist……),`isPackaged` 是那时最后的兜底。本仓 `asar: false` 不影响这一点:
//    `isPackaged` 判的是可执行文件名,`Selena.app/Contents/MacOS/Selena` 恒为 true,
//    `npm start` / e2e 跑的 electron 恒为 false。
import { app } from 'electron'

/** 后台模式(e2e/自动化):不上屏、不抢焦点、不发系统通知。 */
export function backgroundMode(): boolean {
  return process.env['SELENA_BACKGROUND'] === '1' && !app.isPackaged
}
