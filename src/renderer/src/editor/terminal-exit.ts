// 抽屉终端结束之后:这块面板是**自己关掉**,还是**留在原地让人把最后几行读完**。
//
// 单独一个文件而不是写在 terminal.tsx 里,只有一个理由:那个文件顶上 `import '@xterm/xterm/css/xterm.css'`
// 外加 xterm 本体,在 vitest 里整体加载不动 —— 而这条规则恰恰是本次 bug 的全部内容,必须能被单测钉住。
import type { ExitReason } from '../../../shared/api/terminal'

/**
 * 这一路 pty 结束了,面板该怎么收场。
 *
 * @returns `null` ⇒ 关掉这块面板;字符串 ⇒ 留在原地,并把这句话写在最后一行。
 *
 * 规则只有两条,各自有各自的代价:
 *
 *  · **干净退出**(人自己敲了 `exit`)、**被主动杀掉**(`killed`,项目被移出时 killTerminalsForProject
 *    发的)—— 关掉。屏幕上剩下的只是一块死屏,而且人自己知道刚才发生了什么。
 *
 *  · 其余(非零退出码 / 被信号打死)—— **不许关**。这一路可能是 ssh 进执行节点开的:引擎没在跑
 *    时 ssh 以 255 退,而主进程恰恰在 exit **之前**写了一句人话(terminal.ts 的 `SSH_FAIL_MSG`,
 *    告诉人去把引擎启起来)。一律关掉的话,那句话连同 ssh 自己那行报错一起被撕走 —— 人看到的
 *    现象是「打开底部终端,它自己又关上了」,一个字的线索都没有(用户 2026-08-27 报的 3.4)。
 *
 * ⚠️ 判「干净」的写法只能是 `reason === 'exit' && code === 0`。被信号打死时 node-pty 给的
 *    `exitCode` 常常也是 0(见 {@link ExitReason} 那段),只看 code 会把一次崩溃当成正常收工关掉。
 */
export function drawerExitNote(code: number, reason: ExitReason): string | null {
  if (reason === 'killed') return null
  if (reason === 'exit' && code === 0) return null
  const how = reason === 'signal' ? `被信号中断(退出码 ${code})` : `退出码 ${code}`
  return `这一路终端结束了(${how})。上面是它最后说的话;看完按右上角 ✕ 关掉,或者重开一个。`
}
