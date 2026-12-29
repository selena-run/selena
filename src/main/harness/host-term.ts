// ─────────────────────────────────────────────────────────────────────────────
// host-term —— 宿主执行的输出落点:**一路真的 pty**。MAIN PROCESS ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是 host-exec.ts 与 terminal.ts 之间那层一指厚的适配。
//
// ⚠️ 这一路 pty **画在哪儿由渲染层决定**(2026-09-16 起):短命令挂进时间线上那张
//    `run_on_host` 工具卡里,长跑的(dev server / watch)才进底部面板。这里只管起 pty 和
//    喊一声「多了一路」(`announceHostTerm`),分流的判据和理由在 renderer/App.tsx 那条订阅上。
//    下面那段"为什么不是浮窗"讲的是**身份**,和画在哪儿无关 —— 工具卡自带 `toolUseId`,
//    正是它让"挂进会话里"这条路和当年那个浮窗不是一回事。之所以单独成文件,是因为它要
// `import { BrowserWindow }`,而 host-exec.ts 必须保持**能在 vitest 里直接跑**(它那 30 条
// 单测全是进程内的,一旦引进 electron 就全废)。所以 host-exec 只认下面这个接口,真身在这儿。
//
// ── 为什么不再自己 spawn 一个 child_process ─────────────────────────────────────
// 第一版是 `child_process` + 一个右下角浮窗。浮窗关掉之后**再也打不开** —— 因为那段输出
// 没有身份,它只是 `Record<runId, text>` 里的一个格子,删掉就只能等下一个 chunk 把它重建,
// 而命令跑完之后永远不会再有下一个 chunk。
//
// 底部面板那套没有这个毛病,因为它的输出**有身份**:一条 `dockRuns` 记录 + `terminal.ts` 的
// `finished` 表(pty 退出后输出还留着,正是为了"面板比进程晚挂上来"这一类)。顺带白拿到:
//   · 停止按钮是真的(`stopTerm` 已经处理过 dispose-first 那个坑);
//   · 退出码和"怎么结束的"分开报;
//   · `watchUrl` 嗅到监听地址就自动开预览 tab —— VM 项目今天完全没有预览,这是白送的;
//   · 回给 agent 的 tail 直接读 ring,不用自己再攒一份。
//
// ⚠️ **没有窗口时这里一律回 false**,由 host-exec 落回它自己的 child_process 路径。
//    手机在用、窗口关着的时候 agent 照样会请求执行,那时没有 pty 可起 —— 静默失败是最坏的
//    结果,所以降级路径必须留着。

import { BrowserWindow, type WebContents } from 'electron'
import { broadcast } from '../fanout'
import { isTermAlive, replayTerm, startTerm, stopTerm, writeTerm } from '../terminal'
import type { HostSyncPhase, HostTermIo, HostTermTab } from './host-exec'
import { CH } from '../../shared/api/channels'

/**
 * 挑一个窗口当 pty 的宿主。
 *
 * 「第一个没销毁的」就够 —— 今天 Selena 是单窗口应用,而多开时把输出落在哪一个上都不算错
 * (`terminal.ts` 的表是按 webContentsId 分的,落在谁那儿就归谁管)。**不用 getFocusedWindow**:
 * 没有窗口获得焦点时它回 null,而那时明明有窗口可用。
 */
function pickSender(): WebContents | null {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) return win.webContents
  }
  return null
}

/** 真身。registry 建 driver 时注入给 host-exec。 */
export const hostTermIo: HostTermIo = {
  start(opts) {
    const sender = pickSender()
    if (!sender) return false
    return startTerm(sender, {
      termId: opts.termId,
      cols: 200,
      rows: 50,
      command: opts.command,
      ...(opts.shellFile ? { shellFile: opts.shellFile } : {}),
      hostCwd: opts.cwd,
      // `run` 一定要给:没有它 terminal.ts 不开输出缓冲、也不进 `terminal:list` ——
      // 那样重载一次这个 tab 就没了,而输出也读不回来。commandId 用 termId 自己,
      // 因为宿主执行没有"命令表里的那条命令"这个概念。
      run: { commandId: opts.termId, label: opts.label, kind: opts.longRunning ? 'dev' : 'test' },
      // 和 run-ipc 里同一个判据、同一个理由:拦住 dev server 自己开系统浏览器,
      // 然后我们把那一页接进预览面板。
      ...(opts.longRunning ? { env: { BROWSER: 'none' }, watchUrl: true } : {}),
      onExit: opts.onExit
    })
  },
  stop(termId) {
    const sender = pickSender()
    if (sender) stopTerm(sender, termId)
  },
  output(termId) {
    const sender = pickSender()
    return sender ? replayTerm(sender.id, termId) : ''
  },
  alive(termId) {
    const sender = pickSender()
    return sender ? isTermAlive(sender.id, termId) : false
  },
  write(termId, data) {
    const sender = pickSender()
    return sender ? writeTerm(sender, termId, data) : false
  }
}

/**
 * 告诉渲染层「底部面板里多了一路」。走 fanout 而不是直接 send:手机那侧和窗口在这条链上
 * 是平权的 peer(它今天画不出终端,但收得到这条、也就知道有东西在跑)。
 */
export function announceHostTerm(tab: HostTermTab): void {
  broadcast(CH.hostExec.tab, tab)
}

/**
 * 同步那一步的进展。走的是和上面同一个 fanout,但**是另一条通道** —— 它在 pty 起来之前
 * 就发得出来(那正是它存在的理由:那段时间里今天界面上一个字都没有),而 `hostExec:tab`
 * 的前提是 termId 已经有了。
 */
export function announceHostSync(info: HostSyncPhase & { runId: string; command: string }): void {
  broadcast(CH.hostExec.sync, info)
}
