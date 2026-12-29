// ─────────────────────────────────────────────────────────────────────────────
// node-run —— 工具条按钮的**另一条**路:就在执行节点(VM)里跑。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 项目的代码、依赖、node_modules 都在那台 VM 上,所以「在那边跑」才是默认的那条路 ——
// host-prep/host-exec 那条(rsync 到这台 mac 的验证镜像、用本机工具链跑)是**用户主动
// 打开开关**才走的例外,给「VM 里没有浏览器 / 缺某个只有 mac 上才有的东西」用。
// 两条路在 UI 上就是工具条上那枚开关,状态的家在 `ProjectRunConfig.runOnHost`。
//
// ── 实现方式:一路本机 pty 里跑 ssh,而不是新造一套远程执行协议 ────────────────────
// `startTerm` 起 `ssh -tt <坐标> 'bash -lc <脚本>'`,于是下面这些**全是白拿的**:
//   · 停止按钮 —— 杀本机这个 ssh 子进程,`-tt` 的强制 PTY 让远端进程组收到 SIGHUP 跟着退。
//     (没有 `-tt` 的话远端没有控制终端、收不到 HUP,会被 init 收养成孤儿 —— 见 colima-node
//      文件头那段实测。)
//   · 退出码 —— ssh 把远端命令的退出码原样当自己的退出码。
//   · 输出缓冲 / replay / 交互输入 / URL 嗅探 —— 和本机命令走的是同一套 terminal.ts。
// 代价是每按一次按钮多一条 ssh 连接(不复用 colima 的 ControlMaster,理由见 `baseSshArgs`)。
//
// ⚠️ 这里**没有红线闸**,是拍板的结果不是漏了:跑的是这个项目自己命令表里的条目、由人亲手
//    点的按钮,而且跑在那台一次性沙箱 VM 里。红线闸(isRedlineBash)防的是 agent 借宿主执行
//    通道在**你这台 mac 上**动手,那条路(host-exec.ts)一道闸都没少。
//
// ⓘ 2026-08-27 起这个文件有**两个消费者**:工具条的命令(`run-ipc.startInNode`)和底部的
//    **交互终端**(`terminal.ts` 的 `StartSpec.remoteVia`,见 buildNodeShellCommand)。
//    两条路共用 `buildNodeRunScript`,差别只在脚本最后一行是"那条命令"还是"exec 一个 login shell"。
//
// ⚠️ 端口:VM 里 dev server 的监听地址**不靠"直连"**(lima/colima 的自动端口转发对只听
//    127.0.0.1 的进程是否生效,至今没实测过,不能当主路)。嗅到地址之后由 `node-forward.ts`
//    现起一条 `ssh -N -L` 把那个口转到本机,`run:url` 的地址跟着改写 —— 见 设计文档 §3.5(A)。
//    这条路上 run-ipc 的 `startInNode` 要把 `forwardVia: harnessId` 交给 terminal.ts,少了它
//    预览打开的会是这台 mac 上恰好同号的那个服务。

import { homedir } from 'node:os'
import { shQuote } from '../tree-migrate'
import { baseSshArgs, resolveColimaTarget, type ColimaTarget } from './colima-node'
import { harnessRecord } from '../harness-store'

/**
 * VM 内 node 的安装目录。和 colima-node 里那份是同一个常量、同一个理由(照抄 VM 自己 rc 里的
 * 原文),这里再补一次是因为 `bash -l` 只读**第一个**存在的 login rc —— Ubuntu 默认是
 * `~/.profile`(装机脚本正是往它里面写的),但只要那台 VM 上有人建过 `~/.bash_profile`,
 * `~/.profile` 就整份被跳过,PATH 里的 node 当场消失。显式补一行的代价是零。
 */
const VM_NODE_BIN = '"$HOME"/node/bin'

/**
 * argv 拼回一行给本机 shell 解析。只在**需要**的时候加引号 —— 这条命令行会显示在 pty 的
 * 第一行给人看(也常被人抄去终端里手敲),`'-F'` 这种引号是纯噪声。
 * 判据和 colima-provision 的 `showCommand` 一致。
 */
function joinArgv(argv: readonly string[]): string {
  return argv.map((a) => (/[^A-Za-z0-9_.,:=@/+-]/.test(a) ? shQuote(a) : a)).join(' ')
}

/**
 * 远端那段脚本(在 VM 的 `bash -lc` 里跑)。
 *
 * 各行用 `\n` 连不用 `'; '` —— 同 buildHostExecScript 那条注释:`exec` 可能是多行、也可能自己
 * 以 `;` 收尾,`'; '` 拼接会拼出语法错误。`exec` 放**最末尾**,所以它带什么都不破坏前面几行。
 *
 * `cd … || exit 1`:目录不在(项目被搬走了 / VM 换了一台)时立刻停,而不是在 $HOME 里跑一条
 * `make build` —— 后者会在错的地方产生真实副作用,并且报一句看不懂的错。
 */
export function buildNodeRunScript(opts: {
  /** 项目在**节点上**的绝对路径(不是这台 mac 上的路径)。 */
  dir: string
  /** 命令自己的子目录(相对 dir);空串 = 项目根。 */
  cwdRel?: string
  exec: string
  /** 长驻命令(dev server / watch):补 `BROWSER=none`,别让远端自己去开浏览器。 */
  longRunning?: boolean
}): string {
  const { dir, cwdRel, exec, longRunning = false } = opts
  const cwd = cwdRel ? `${dir.replace(/\/+$/, '')}/${cwdRel.replace(/^\/+/, '')}` : dir
  const lines = [
    `export PATH=${VM_NODE_BIN}:"$PATH"`,
    `cd ${shQuote(cwd)} || exit 1`,
    ...(longRunning ? ['export BROWSER=none'] : []),
    exec
  ]
  return lines.join('\n')
}

/**
 * 完整的本机命令行:一路 ssh,远端跑那段脚本。
 *
 * **两层 shell 引用**,少一层就会在带空格/引号的项目路径上炸:
 *  ① 远端:`bash -lc <shQuote(脚本)>` —— ssh 把尾部参数用空格拼起来交给远端 login shell 解析,
 *     所以整段脚本必须是远端 shell 眼里的一个词。
 *  ② 本机:整个 `bash -lc '…'` 再 shQuote 一次 —— `startTerm` 把这串交给 `$SHELL -i -l -c`,
 *     本机 shell 也要先解析一遍。
 *
 * 为什么远端用 `bash -lc` 而不是裸命令:项目的编译命令要用到那台 VM 上装的工具链(node、go、
 * cargo…),而它们的 PATH 在 rc 文件里 —— 非交互 ssh 两个 rc 都不 source。`-l` 让它至少读到
 * `/etc/profile` + `~/.profile`。
 */
export function buildNodeRunCommand(opts: {
  target: ColimaTarget
  dir: string
  cwdRel?: string
  exec: string
  longRunning?: boolean
}): string {
  const { target, ...rest } = opts
  const remote = `bash -lc ${shQuote(buildNodeRunScript(rest))}`
  return joinArgv([
    'ssh',
    '-tt',
    ...baseSshArgs(target.sshConfig, target.host, { forwardAgent: target.forwardAgent }),
    remote
  ])
}

/**
 * 远端那条「起一个人用的 shell」的命令。**底部终端**那一路(设计文档 §3.4)。
 *
 * 和上面那条按钮路**共用同一段脚本生成**(PATH → `cd … || exit 1` → 最后一行),只是最后一行
 * 从"用户那条命令"换成"接管成一个 login shell"。共用不是省代码:`cd` 那道 `|| exit 1` 闸、
 * 两层 shell 引用、`$HOME/node/bin` 那行,三件事在这条路上一模一样地要命,分两份写等于给自己
 * 留一份会慢慢长歪的复制品。
 *
 * `exec`:让那个 shell **顶替**掉外面这层 `bash -lc`,于是这一路只剩一个远端进程 ——
 * Ctrl-C、窗口 resize、`exit` 都直接落在人正在用的那个 shell 上,中间没人截。
 *
 * `"${SHELL:-/bin/bash}"`:sshd 会按 passwd 里那一栏设 `SHELL`(所以人在 VM 里 `chsh` 过 zsh
 * 的话这里就是 zsh),但**不保证**有 —— 空的时候落到 bash,而不是 exec 一个空串当场退出。
 * ⚠️ 这串必须留给**远端**展开:它在这行里是字面量,展开发生在 VM 的 `bash -lc` 里
 *    (node-run.test.ts 里那条"没被展开成这台 mac 的 home"钉的是同一件事)。
 *
 * `-l`:同 `defaultShell()` 的理由 —— 工具链的 PATH 在 login rc 里。stdin 是 `-tt` 给的真 tty,
 * 所以它自己会认成交互 shell(Ubuntu 默认的 `~/.profile` 会再去 source `~/.bashrc`)。
 */
export function buildNodeShellCommand(opts: { target: ColimaTarget; dir: string }): string {
  return buildNodeRunCommand({ target: opts.target, dir: opts.dir, exec: 'exec "${SHELL:-/bin/bash}" -l' })
}

/**
 * 这台引擎的 ssh 坐标。**认不出就抛**(记录没了 / 不是 colima 承载),抛出来的话直接给人看 ——
 * 上层把它变成 `vm-failed` 那一档。
 *
 * 不缓存,理由同 `hostPrepFor`:引擎的 profile / 承载随时可能在设置页被改,缓存住一份旧坐标
 * 的下场是"连上了另一台 VM"。
 */
export function nodeRunTargetFor(harnessId: string): ColimaTarget {
  const h = harnessRecord(harnessId)
  if (!h) throw new Error(`没有这台节点(${harnessId}),命令没地方跑。`)
  return resolveColimaTarget(h)
}

/**
 * ssh 启动器落脚的本机 cwd。
 *
 * 它和这条命令要干的事**毫无关系** —— 真正的 cwd 在远端脚本的 `cd` 那一行。这里只是给本机
 * 那个 ssh 进程一个一定存在的目录:项目的 `dir` 是**节点上的路径**,在这台 mac 上大概率不存在,
 * 拿它当 cwd 会让 pty 起都起不来。
 */
export function nodeRunLauncherCwd(): string {
  return homedir()
}
