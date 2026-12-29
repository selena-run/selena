// ─────────────────────────────────────────────────────────────────────────────
// Integrated terminal (node-pty) — MAIN PROCESS ONLY.  (S5 terminal)
// ─────────────────────────────────────────────────────────────────────────────
//
// node-pty is a NATIVE module: it has no prebuilt for Electron's ABI, so it's rebuilt
// via @electron/rebuild (see package.json / dev setup) and MUST stay in `dependencies`
// so electron-vite externalizes it (bundling it would crash at runtime).
//
// We spawn a LOGIN shell (`-l`) so the user's profile PATH loads — a GUI-launched
// Electron app otherwise inherits a stripped PATH where `claude` / `npm` aren't found.
// TERM/COLORTERM are set so the native Claude Code TUI (and vim, htop, …) render right.
// The shell runs in the current project dir; devs can type `claude` for the native TUI.
// With `command`, the shell runs that command directly (`-ilc`, so ~/.zshrc PATH tweaks
// like nvm apply too) and the pty exits when it exits — today that's the plugin terminals
// (`terminal.open`, plugins/index.ts) and the toolbar run commands.
//
// ⚠️ 上面那个 `-ilc` 今天是**降级路径**:实测它在 mac 上要 1.094s,而"点一次调试"就付一次。
// 常态是 `shell-env.ts` 那份缓存好的环境 + `--no-rcs`(0.006s),形状一样、环境一样,只是
// 不再每次重 source 一遍 rc。为什么不能干脆去掉 `-i`、缓存什么时候会是错的 —— 那儿的头注。
//
// 远程执行节点上的项目(colima VM):这一路 pty 里跑的是 `ssh -tt`,shell 开在**节点里**
// (`StartSpec.remoteVia` → harness/node-run.ts 的 buildNodeShellCommand,设计文档 §3.4)。
// 机制和工具条命令那条路完全一样,所以 resize / 输入 / 停止 / 退出码全是白拿的。判"去哪台"
// 的地方只有一个:`terminal:start` 那个 handler(拿项目 id 去主进程的项目表里查)。
//
// SECURITY NOTE: a terminal is arbitrary command execution and does NOT go through
// Selena's tool-permission pipeline — it's the user driving their own shell. It's an
// explicit, user-opened surface (the bottom terminal panel). node-pty's own `handleFlowControl` throttles
// a chatty process so it can't flood the IPC channel and freeze the UI.

import { spawn, type IPty, type IDisposable } from 'node-pty'
import { ipcMain, type WebContents } from 'electron'
import { join } from 'path'
import { homedir } from 'os'
import { dirForRequest, harnessForRequest, idForRequest, isRemoteProjectPath, remoteHarnessForPath } from './projects'
import { buildNodeShellCommand, nodeRunLauncherCwd, nodeRunTargetFor } from './harness/node-run'
import {
  portOfLocalUrl,
  rewriteUrlPort,
  startPortForward,
  type Forward
} from './harness/node-forward'
import { createUrlSniffer } from './dev-url'
import { runCommandArgv } from './shell-env'
import type { RunKind } from '../shared/run-commands'
import type { TermInfo } from '../shared/api/terminal'
import { CH } from '../shared/api/channels'

/**
 * 一路命令跑出来的最后这么多输出,留着给渲染层重载后补屏(`terminal:replay`)。
 *
 * **必须存在 main。** 重载那一瞬间的输出没人接收 —— Electron 对正在导航的 webContents
 * 调 send 是直接丢弃的,渲染层自己存等于没存。
 */
const RUN_BUF_CHARS = 64 * 1024

/** 定长环形缓冲。按块攒,超了从头丢。 */
class Ring {
  private parts: string[] = []
  private size = 0
  push(s: string): void {
    if (!s) return
    this.parts.push(s)
    this.size += s.length
    while (this.size > RUN_BUF_CHARS && this.parts.length > 1) {
      this.size -= (this.parts.shift() as string).length
    }
    // 单块就超了(某个命令一口气吐出几 MB):把它自己截到上限,别让缓冲无限长。
    if (this.size > RUN_BUF_CHARS && this.parts.length === 1) {
      this.parts[0] = this.parts[0].slice(-RUN_BUF_CHARS)
      this.size = this.parts[0].length
    }
  }
  text(): string {
    return this.parts.join('')
  }
}

/**
 * 远程项目的路径被拿来在**这台 mac 上**起 pty 时打进那一路输出的话。
 *
 * ⓘ **2026-08-27 起这句话的含义变了。** 远程项目的终端现在是通的(`StartSpec.remoteVia`:
 *   pty 里跑一路 `ssh -tt` 去节点里开 shell),所以这句不再是"这件事做不到",而是
 *   「**这条调用路径没说清要去哪台机器**」—— 走到这儿的只剩两种货:一个没跟上的旧界面,
 *   或者一条忘了填 `remoteVia` 的新代码。所以话里给的是"重开一次/去设置页看看引擎",
 *   而不是原来那句"让她代跑"(那是在劝人绕开一个当时真的不存在的功能)。
 */
const REMOTE_TERM_MSG =
  'selena: 这一路终端没说清要开在哪台机器上,而这个项目的代码在远程执行节点的盘上 —— 拿同一个路径在这台 mac 上起 shell,' +
  '要么落到一个不存在的目录、要么落到 mac 上另一个同名目录里(后一种没有任何征兆),所以这里直接停了。' +
  '关掉这个终端重开一次;还是这样就是 Selena 自己的 bug(去设置页确认那台节点还在)。'

/**
 * ssh 自己失败时补的一句。**只在 ssh 的退出码(255)上补**,不改 ssh 那行原话 ——
 * 原话里有主机名和端口,是排查时唯一有用的东西;这一句只负责把它翻成"接下来做什么"。
 *
 * ⚠️ 255 也可能是远端那个 shell 真的以 255 退出(有人手敲 `exit 255`)。误报的代价是多一行
 *    无关的提示;漏报的代价是一屏 `ssh: connect to host … port 22: Connection refused` 之后
 *    一块死屏,而人根本不知道该去启动那台 VM。
 */
const SSH_FAIL_MSG =
  'selena: 上面那行是 ssh 自己的话 —— 这一路终端是 ssh 进那台执行节点里开的。' +
  '多半是节点没在跑:去设置页启动它(或者在这台 mac 上 `colima start <profile>`),然后重开这个终端。'

/** 命令按钮起的那一路 pty 额外带的东西。交互 shell / 插件终端没有这一段。 */
interface RunMeta {
  commandId: string
  label: string
  kind: RunKind
  startedAt: number
}

interface Term {
  proc: IPty
  sender: WebContents
  disposables: IDisposable[]
  /** Set ONLY when the caller named a project explicitly (an editor pane's terminal).
   *  Terminals that belong to no project — plugin terminals — stay
   *  undefined on purpose, so killForProject can never take them down by association. */
  projectId?: string
  /** 只有命令按钮起的才有 —— 所以交互 shell 和插件终端不会出现在 runs 视图里。 */
  run?: RunMeta
  /** 只有 run 开缓冲:交互 shell 的回滚由 xterm 自己管,再存一份是白花内存。 */
  buf?: Ring
  /** 在输出里找监听地址(只给长跑命令开,见 StartSpec.watchUrl)。抓到一条就不再扫。 */
  sniff?: (chunk: string) => string | null
  /** 已经抓到的那条。`terminal:list` 带上它 —— ⌘R 重载后新页面靠它重建预览 tab。 */
  url?: string
  /** 这一路是 ssh 进执行节点开的(见 StartSpec.remoteVia)。留着只为一件事:ssh 自己失败时
   *  在退出前补一句人话(SSH_FAIL_MSG)。 */
  viaNode?: boolean
  /** 这一路的 dev server 在**哪台引擎**里听着(remoteVia 的 harnessId)。嗅到地址的那一刻
   *  才用得上 —— 到那时才知道端口是几号,而 `-L` 必须在建立时就写死端口。 */
  forwardVia?: string
  /** 已经为它建起来的端口转发。**寿命钉在这一路 pty 上**:pty 一没,转发当场收掉
   *  (kill / onExit 两条路都收)。自己会过期的转发是最难查的一类 bug —— 页面开着,
   *  过一会儿变白屏,而终端里那条命令还好端端地跑着。 */
  forward?: Forward
  /** main 侧发起方在等这一路结束(宿主执行)。见 StartSpec.onExit。 */
  onExit?: (info: { code: number; reason: 'exit' | 'signal' }) => void
  /** onExit 已经叫过了。pty 自己退 / stopTerm / kill 三条路都会叫,只能有一次。 */
  notified?: boolean
}

/**
 * 通知 main 侧的发起方「这一路完了」。**三条结束路径共用**(pty 自退、stopTerm、kill),
 * 靠 `notified` 保证只有一次 —— 少一次会让宿主执行的 runner 永远吊着,多一次会让它
 * 对着一个已经 settle 的 Promise 再 resolve 一遍(无害但会掩盖真正的时序错)。
 */
function notifyExit(t: Term, code: number, reason: 'exit' | 'signal'): void {
  if (t.notified || !t.onExit) return
  t.notified = true
  try {
    t.onExit({ code, reason })
  } catch {
    /* 发起方自己的错不能弄死终端表 */
  }
}

// key = `${webContentsId}:${termId}` — many terminals possible, though today one per editor.
const terms = new Map<string, Term>()
const teardownRegistered = new Set<number>()

/**
 * 已经结束、但界面上那个 tab 还在的命令 —— 只留它的输出。
 *
 * ⚠️ 这不是优化,是**修一个必现的 bug**:pty 一退出就从 `terms` 里删掉,缓冲跟着没了。
 * 而一条跑得快的命令(`make deploy-dev` 就是 `@echo`)会在 React 把面板挂上来**之前**就
 * 结束 —— 于是 tab 上打着 ✓、点开却是一片空白,输出凭空消失。e2e 的 T12 抓到的正是这个。
 *
 * 只留最近这么多条,先进先出;新 pty 占用同一个 termId、或者用户关掉那个 tab 时清掉。
 */
const finished = new Map<string, { buf: Ring; projectId: string; at: number }>()
const MAX_FINISHED = 20

function remember(k: string, t: Term): void {
  if (!t.buf || !t.run) return // 只有命令那一路留;交互 shell 的回滚归 xterm 自己管
  finished.set(k, { buf: t.buf, projectId: t.projectId ?? '', at: Date.now() })
  while (finished.size > MAX_FINISHED) {
    const oldest = [...finished.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (!oldest) break
    finished.delete(oldest[0])
  }
}

function key(senderId: number, termId: string): string {
  return `${senderId}:${termId}`
}

type ShellArgv = { file: string; args: string[]; env: Record<string, string> | null }

/**
 * 人自己在里面敲命令那种 tab。
 *
 * ⚠️ 这一路**不**走 `shell-env.ts` 那份缓存,别"顺手也优化一下":那儿关掉了所有 rc,
 * 于是 alias、shell 函数、提示符、conda 的 `(base)` 全没了 —— 而这个 tab 的用户是人,
 * 那些东西正是他要的。慢的那 0.4s 一个 tab 只付一次,也不是他等的那一下。
 */
function defaultShell(): ShellArgv {
  if (process.platform === 'win32') {
    return { file: process.env['COMSPEC'] || 'powershell.exe', args: [], env: null }
  }
  // Login shell so ~/.zprofile / ~/.bash_profile set PATH (GUI launch strips it).
  return { file: process.env['SHELL'] || '/bin/zsh', args: ['-l'], env: null }
}

/**
 * 跑一条给定的命令(不是给人的交互提示符)。
 *
 * 环境要的还是 `-i -l` 那一份(`~/.zprofile` + `~/.zshrc`,nvm / homebrew 都在里面),
 * 但**不再每次重算** —— 热好了就用缓存 + `--no-rcs`,实测 1.094s → 0.006s。为什么不能
 * 简单地把 `-i` 删掉、缓存什么时候是错的、怎么一键关掉,全在 `shell-env.ts` 的头注里。
 * 缓存没热好(或不认识这个 shell)就落回下面这份原样的 `-i -l -c`:慢,但和以前一样对。
 */
function commandShell(command: string, shellFile?: string): ShellArgv {
  if (process.platform === 'win32') {
    return { file: process.env['COMSPEC'] || 'cmd.exe', args: ['/c', command], env: null }
  }
  return runCommandArgv(command, ['-i', '-l', '-c'], shellFile)
}

/** 「这一路在这儿听着」发给渲染层,它去开预览 tab。 */
function sendRunUrl(t: Term, termId: string, url: string): void {
  if (t.sender.isDestroyed() || !t.run) return
  t.sender.send(CH.run.url, {
    projectId: t.projectId ?? '',
    commandId: t.run.commandId,
    label: t.run.label,
    termId,
    url
  })
}

/**
 * 远程项目嗅到地址之后的那一步:**先把端口转到本机,再把地址改写成本机的**。
 * (设计文档 §3.5(A))
 *
 * ⚠️ 嗅出来的 `http://localhost:5173` 是**VM 里**的 5173。原样发给渲染层有两种结局,
 *    坏的那种一点征兆都没有:mac 上恰好也有个 5173 在听 → 预览里打开的是**另一个项目**
 *    的页面,而且它看起来完全正常。所以转发建不起来时**宁可不发** —— 见下面那一支。
 *
 * ⚠️ 转发建起来要一两秒(ssh 握手 + 等本机口能连上)。这段时间里这一路 pty 可能已经没了
 *    (用户点了停止 / 关了窗口)。那这条转发就是**没有主人**的:收尾的两条路(kill / onExit)
 *    都已经跑过了,再没人来关它 —— 必须在这儿当场关掉。
 */
async function publishRemoteUrl(k: string, t: Term, termId: string, url: string): Promise<void> {
  const remotePort = portOfLocalUrl(url)
  let fwd: Forward | null = null
  if (remotePort && t.forwardVia) {
    try {
      fwd = await startPortForward({ target: nodeRunTargetFor(t.forwardVia), remotePort })
    } catch {
      fwd = null // 认不出坐标(引擎记录没了)—— 和转发建不起来同一个结局
    }
  }
  if (terms.get(k) !== t) {
    fwd?.stop() // 主人没了
    return
  }
  if (!fwd) {
    delete t.url // `terminal:list` 别把一个 VM 里的端口交给⌘R 之后的新页面
    if (!t.sender.isDestroyed()) {
      t.sender.send(
        CH.terminal.data,
        termId,
        `\r\nselena: 预览端口转发没建起来,${url} 是执行节点里的地址,这台 mac 上打不开(命令本身还在跑)。\r\n`
      )
    }
    return
  }
  t.forward = fwd
  const local = rewriteUrlPort(url, fwd.localPort)
  t.url = local
  sendRunUrl(t, termId, local)
}

function kill(k: string): void {
  const t = terms.get(k)
  if (!t) return
  t.forward?.stop()
  // 先叫一声再 dispose:dispose 之后 pty 的 onExit 永远不会来了(见下面那段注释),
  // 而 main 侧的发起方(宿主执行的 runner)正吊在那个回调上等。`-1` 和退出码 -1 撞不上 ——
  // 真实退出码永远 ≥ 0,负数在这条链上就是"被我们杀的"。
  notifyExit(t, -1, 'signal')
  // Dispose the pty listeners BEFORE killing: a killed pty's onExit fires async, and
  // must not delete/notify a SUCCESSOR pty registered under the same key. (StrictMode
  // remounts kill+restart the same termId back to back — the
  // stale onExit used to wipe the new pty's map entry, silently dropping all input.)
  for (const d of t.disposables) {
    try {
      d.dispose()
    } catch {
      /* already disposed */
    }
  }
  try {
    t.proc.kill()
  } catch {
    /* already gone */
  }
  terms.delete(k)
}

/** 那个 tab 被关掉了 —— 连"刚结束"的输出一起丢,别在 main 里攒着没人看的字节。 */
function forget(k: string): void {
  finished.delete(k)
  kill(k)
}

// ⚠️ `id` **在注册前取出来**,回调里不再碰 `sender`:`destroyed` 烧到时这个 WebContents 已经
//    销毁,属性取值器对已销毁对象是抛 `Object has been destroyed` 的 —— 抛在 onceWrapper 里
//    没人接,直接 uncaughtException → `app.exit(1)`(2026-08-27 那次崩溃的同一族)。
function ensureTeardown(sender: WebContents): void {
  const id = sender.id
  if (teardownRegistered.has(id)) return
  teardownRegistered.add(id)
  sender.once('destroyed', () => {
    const prefix = `${id}:`
    for (const k of [...terms.keys()]) if (k.startsWith(prefix)) kill(k)
    for (const k of [...finished.keys()]) if (k.startsWith(prefix)) finished.delete(k)
    teardownRegistered.delete(id)
  })
}

export interface StartSpec {
  termId: string
  cols: number
  rows: number
  /** 直接跑这一条(`-ilc`),跑完 pty 自己退出;不给就是交互 shell。 */
  command?: string
  /** 决定 cwd,并把这路 pty **盖上项目的章**(移出项目时才收得回来)。 */
  projectId?: unknown
  /** 命令按钮起的才传。传了就开输出缓冲、进 `terminal:list`。 */
  run?: { commandId: string; label: string; kind: RunKind }
  /** 覆盖 cwd 的子目录(functree 的 serve:dev 在 `frontend/`)。相对项目根。 */
  cwdRel?: string
  /** 额外环境变量(dev server 要 `BROWSER=none`,免得它自己开系统浏览器)。 */
  env?: Record<string, string>
  /**
   * 用这个 shell 执行 `command`,不用 `$SHELL`(环境仍取自 `$SHELL` 的登录环境,见
   * shell-env.ts 的 `overrideArgv`)。今天唯一的填写处是宿主执行(harness/host-term.ts),
   * 值是设置里「agent 命令用的 shell」解析过的绝对路径。
   *
   * ⚠️ 同 `hostCwd`:**渲染层递过来的任何东西都不许流进这个字段** —— 它决定"在我 mac 上
   *    exec 哪个可执行文件"。`terminal:start` / `run:start` 两条 IPC 入口都不许转发它。
   */
  shellFile?: string
  /**
   * 由**主进程自己派生**的绝对 cwd。给了它就不走 projectId 那条路:既不用 `dirForRequest`
   * 找项目目录,也不过 `remoteHarnessForPath` 那道闸 —— 那道闸挡的是「拿 VM 上的路径在这台 mac
   * 上起 pty」,而这个字段里的路径本来就在这台 mac 上,是真实存在的本地目录,不在它要挡的那类里。
   *
   * 今天有两个派生来源,都在 main 里写死:
   *   · 宿主执行的**验证镜像**(harness/host-exec.ts)—— 命令真的在这个目录里跑;
   *   · VM 内执行的 **ssh 启动器落脚点**(harness/node-run.ts,取 `$HOME`)—— 这一路的 cwd
   *     和命令要干的事无关,真正的 cwd 在远端脚本那行 `cd`;它只需要一个一定存在的本地目录。
   *
   * ⚠️ **渲染层递过来的任何东西都不许流进这个字段。** 今天两条入口(`terminal:start` 与
   *    run-ipc 的 `run:start`)都是逐字段构造 spec 的,没有把 IPC 载荷整个展开的地方 ——
   *    以后加字段时要守住这一点,否则这里就是一个"在我 mac 上任意目录起 shell"的口子。
   */
  hostCwd?: string
  /**
   * **显式**说明这一路 pty 是去那台执行节点上开 shell 的(设计文档 §3.4)。
   *
   * 命中时这一路不在本机跑任何东西:`command` 换成 `ssh -tt <坐标> bash -lc 'cd <dir> || exit 1;
   * exec $SHELL -l'`(harness/node-run.ts 的 `buildNodeShellCommand`),本机 cwd 用 `$HOME`。
   * 于是停止、退出码、resize、输入、URL 嗅探全是 terminal.ts 白给的 —— 和命令按钮那条路同一个
   * 机制,`-tt` 让远端进程组跟着这个 ssh 一起走。
   *
   * ⚠️ **为什么另立一个字段,而不是继续借 `hostCwd`。** `hostCwd` 是靠 `!spec.hostCwd` 从下面
   *    那道远程闸旁边**穿过去**的,即"我给了绝对 cwd,所以别管我"。再往这个洞里塞第二种语义,
   *    闸的判据就会退化成"给了 cwd 就放行" —— 而这道闸挡的是这份方案里最坏的失效:拿 VM 上的
   *    路径在**这台 mac** 上起 shell,然后在恰好同名的目录里 `rm -rf build`。有了这个字段,判据
   *    变成「**要么显式说清去哪台机器,要么远程路径一律不许**」,两条通道各自报出自己的意图。
   *
   * ⚠️ 和 `hostCwd` 一样:**渲染层递过来的任何东西都不许流进这里**。今天唯一的填写处是
   *    `terminal:start` 那个 handler,它拿项目 id 去主进程自己的项目表里查 `dir` 和引擎,
   *    渲染层给的只有那个 id。
   *
   * `dir` 是**节点上**的绝对路径(项目表里存的就是它),不是这台 mac 上的路径。
   */
  remoteVia?: { harnessId: string; dir: string }
  /**
   * pty 结束时叫一声。**只给 main 侧的发起方用**(宿主执行的 runner 要等这条命令跑完),
   * 渲染层那条 `terminal:exit` 照发不误 —— 两者是两个听众,不是二选一。
   *
   * `reason: 'signal'` + `code: -1` = 被我们杀的(停止按钮 / 项目移出 / 窗口销毁)。
   */
  onExit?: (info: { code: number; reason: 'exit' | 'signal' }) => void
  /**
   * 在这一路的输出里找本机监听地址,找到就发一条 `run:url`(渲染层据此自动开预览 tab)。
   *
   * **只给长跑命令开**,这是三道闸里的第一道。少了它,「部署到测试环境」的日志里随便
   * 一行 `curl http://localhost:8080/health` 就会凭空弹出一个预览 —— 那个端口根本不是
   * 这条命令在听。判据在 run-ipc:`KIND_INFO[cmd.kind].longRunning`。
   */
  watchUrl?: boolean
  /**
   * 这一路跑的东西**在那台引擎里听端口**(设计文档 §3.5(A))。嗅到地址后先起一条
   * `ssh -N -L`,再把 `run:url` 的地址改写成 `127.0.0.1:<本机口>`。
   *
   * ⚠️ **和 `remoteVia` 是两件事,所以另立一个字段。** `remoteVia` 说的是"这一路 pty 去哪台
   *    机器开 shell";而命令按钮那条路(run-ipc 的 `startInNode`)自己拼好了整条 `ssh -tt …`
   *    再交给 `hostCwd` 那个入口 —— 它**不**走 `remoteVia`,但它跑的 dev server 恰恰是最需要
   *    转发的那个。把两件事合成一个字段,结果就是"这一格上线了但对唯一用得着它的路径没生效"。
   *
   * ⚠️ 宿主执行(`startOnHost`,mac 上的验证镜像)**不填这个** —— 那个端口本来就在本机。
   */
  forwardVia?: string
}

/**
 * 起一路 pty。**已经有同 id 的活 pty 时返回 false**,不重开。
 *
 * 为什么要有返回值:静默幂等对交互 shell 是对的(重挂不该重开一路 shell),对命令按钮是错的
 * —— 「点了按钮什么都没发生」是最坏的失败模式。所以留一个有返回值的入口,`terminal:start`
 * 那条通道继续静默(它服务的是 shell),命令那条路读返回值。
 *
 * 这同时也是"同一条命令同时只能有一路"的**真正的闸**:一个 Map 里同一个 key 不能有两个
 * value,这是 Map 自己保证的,不是靠 UI 上那个 disabled。
 */
export function startTerm(sender: WebContents, spec: StartSpec): boolean {
  const { termId, cols, rows, command, projectId: pid, run, cwdRel } = spec
  const k = key(sender.id, termId)
  if (terms.get(k)) return false // already running for this id
  finished.delete(k) // 重跑同一条:上一轮的输出让位,别和新的接在一起
  // 宿主执行:cwd 由主进程自己派生,不经项目表。见 StartSpec.hostCwd。
  let base = spec.hostCwd ?? dirForRequest(pid)
  if (!base) return false // unknown/removed project — don't fall back to some other project's dir
  // ── 不属于任何项目的那一路:cwd 不许跟着**当前项目**跑到 VM 上 ─────────────────
  //
  // 它没点名项目(`terminal:start` 只给了 termId + command),于是 `dirForRequest(undefined)`
  // 回的是**当前项目**的目录 —— 当前项目绑在执行节点上时那是一条 mac 上不存在的路径,下面
  // 那道闸就会把它一起拦了。2026-09-03 用户实测踩过(当时是应用内登录终端):前台是 VM 项目时
  // 终端里只有一句"这一路终端没说清要开在哪台机器上",而**换成本机项目就能起**。
  //
  // 判据是「调用方压根没点名项目」,不是「路径看起来是远程的」:点了名的那些(编辑器终端)
  // 必须继续走下面那道闸 —— 它们要在那个项目的目录里干活,悄悄把 cwd 换成家目录
  // 才是真的危险。不属于任何项目的那一路跟哪个项目在前台无关,家目录就是它该有的落脚点。
  // (插件终端走 `hostCwd` 直接给家目录,不经这里。)
  if (!spec.hostCwd && !(typeof pid === 'string' && pid) && isRemoteProjectPath(base)) base = homedir()
  // ── 远程项目:**这里不给起**,而且不是"试一下失败了再说"。 (§8.2 / H7) ─────────────
  //
  // 项目的代码在执行节点(colima VM)的盘上,`base` 是**那台机器上的**绝对路径。在这台 mac 上
  // 拿同一个路径起 pty 有两种结局,坏的那种远比报错坏:
  //   ① mac 上没有这个路径 → node-pty 抛/落到 `/`,一屏莫名其妙的 shell;
  //   ② **mac 上恰好有一个同名目录** → 你以为在 VM 里敲 `rm -rf build`,删的是这台机器上的东西。
  // ②没有任何征兆。所以判据是「这个项目绑了远程 harness 吗」,不是「这个路径存在吗」。
  //
  // 渲染层已经按 caps.terminal 把入口收掉了(harness-degrade.ts),这里是**后备闸** ——
  // 一个没跟上的旧界面、一条别的代码路径,都还会走到这儿。把话打进那一路的输出里再退出,
  // 因为静默的 `return false` 在界面上就是"点了没反应"。
  //
  // `hostCwd` 那一路**跳过这道闸**:它的路径是主进程自己派生的本地目录,而这道闸判的是
  // 「这个项目绑了远程 harness 吗」—— 对宿主执行和 VM 内执行来说答案恒为是(那正是它们存在的
  // 理由),照判下去这两条通道一条命令都跑不了。区别在于 cwd 是谁给的,不在项目绑了什么。
  // (VM 内执行那一路更不该被它挡:它压根没在这台 mac 上用那个远程路径 —— pty 里跑的是 ssh,
  //  远程路径只作为**参数**出现在 `cd` 那一行,由 VM 自己解析。)
  //
  // `remoteVia` 那一路同理,而且更直白:它**说出来了**自己要去哪台机器。2026-08-27 加上它
  // 之后,这道闸的判据从"给了 cwd 就放行"变成「**要么显式说清去哪台,要么远程路径一律不许**」
  // —— 见 StartSpec.remoteVia 那段 ⚠️。
  if (!spec.hostCwd && !spec.remoteVia && isRemoteProjectPath(base)) {
    if (!sender.isDestroyed()) {
      sender.send(CH.terminal.data, termId, `\r\n${REMOTE_TERM_MSG}\r\n`)
      sender.send(CH.terminal.exit, termId, -1, 'exit', 0)
    }
    return false
  }
  // cwdRel 只来自本项目命令表里那条命令的记录,不是渲染层递过来的任意路径。
  // hostCwd 那一路已经是终点,不再往下拼 —— 它没有"项目根 + 子目录"这层结构。
  let cwd = spec.hostCwd ? base : cwdRel ? join(base, cwdRel) : base
  // ── 去节点里开 shell:把这一路换成一条 ssh ──────────────────────────────────────
  // 换的是**跑什么**和**在哪落脚**,别的一个字都不改 —— 于是 resize / 输入 / 停止 / 退出码
  // 全部沿用下面那套(`-tt` 让远端进程组跟着这个 ssh 走)。
  let launch = command
  if (spec.remoteVia) {
    try {
      launch = buildNodeShellCommand({
        target: nodeRunTargetFor(spec.remoteVia.harnessId),
        dir: spec.remoteVia.dir
      })
    } catch (e) {
      // 认不出坐标(引擎记录没了 / 不是 colima 承载)。**原话直接给人看** —— 同 run-ipc 那条
      // `vm-failed`;翻译成"起不来"会把人送去查自己 mac 上的 shell。
      if (!sender.isDestroyed()) {
        sender.send(CH.terminal.data, termId, `\r\nselena: ${e instanceof Error ? e.message : String(e)}\r\n`)
        sender.send(CH.terminal.exit, termId, -1, 'exit', 0)
      }
      return false
    }
    // 本机这个 ssh 进程的落脚点。真正的 cwd 是远端脚本里那行 `cd`(见 buildNodeShellCommand)。
    cwd = nodeRunLauncherCwd()
  }
  const stamped = typeof pid === 'string' && pid ? idForRequest(pid) : ''
  // `shellFile` 只管本机执行的那条命令;走 ssh 启动器(remoteVia)时本机跑的是 ssh,不归它管。
  const shellFile = spec.remoteVia ? undefined : spec.shellFile
  const { file, args, env: shellEnv } = launch ? commandShell(launch, shellFile) : defaultShell()
  let proc: IPty
  try {
    proc = spawn(file, args, {
      name: 'xterm-256color',
      cols: cols > 0 ? cols : 80,
      rows: rows > 0 ? rows : 24,
      cwd,
      env: {
        ...(process.env as Record<string, string>),
        // ⚠️ 顺序:`shellEnv` 必须**压在 `process.env` 上面**。GUI 启动的 Electron 拿到的是
        //    一份贫瘠的环境(PATH 里没有 `/opt/homebrew/bin`),而 `shellEnv` 就是为了把
        //    login+interactive shell 那份完整的 PATH 补回来 —— 反过来 merge 等于白算一趟。
        //    没热好时它是 `null`,这一行摊开来什么也没有,行为回到改动之前。
        ...(shellEnv ?? {}),
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        LANG: process.env['LANG'] || 'en_US.UTF-8',
        ...(spec.env ?? {})
      },
      handleFlowControl: true
    })
  } catch {
    if (!sender.isDestroyed()) sender.send(CH.terminal.exit, termId, -1, 'signal', 0)
    return false
  }
  const disposables: IDisposable[] = []
  const term: Term = { proc, sender, disposables }
  if (stamped) term.projectId = stamped
  if (spec.remoteVia) term.viaNode = true
  // 命令按钮那条路给的是 `forwardVia`(它自己拼的 ssh,不走 remoteVia);远端交互 shell 给的是
  // `remoteVia`,顺手也认 —— 那一路今天没有 sniffer(没有 run 元信息),留着是为了别再踩一次
  // "换个入口这格就静悄悄失效"。
  const fwdVia = spec.forwardVia ?? spec.remoteVia?.harnessId
  if (fwdVia) term.forwardVia = fwdVia
  if (spec.onExit) term.onExit = spec.onExit
  if (run) {
    term.run = { ...run, startedAt: Date.now() }
    term.buf = new Ring()
    if (spec.watchUrl) term.sniff = createUrlSniffer()
  }
  terms.set(k, term)
  ensureTeardown(sender)
  disposables.push(
    proc.onData((data) => {
      term.buf?.push(data)
      if (!sender.isDestroyed()) sender.send(CH.terminal.data, termId, data)
      // 探到监听地址 → 告诉渲染层一声,它去开预览 tab。
      //
      // ⚠️ 这里**不**校验 URL、**不**碰 PreviewRegistry:这一层只负责"这路进程说它在
      // 这儿听着"。那道闸(isAllowedPreviewUrl)留在真正加载的地方(preview:open-url),
      // 一条通道一道闸,别在两处各判一次然后慢慢判得不一样。
      //
      // 起不来的命令(EADDRINUSE 硬失败)自然走不到这儿 —— 它压根不会打印地址。
      // 「失败不开 tab」这道闸不需要额外代码,是这条链的形状本身给的。
      if (term.sniff && !term.url) {
        const url = term.sniff(data)
        if (url) {
          // 先占位,这道闸立刻合上(远程那一支要 await,期间还会有别的 data 进来)。
          // 转发失败时下面那条路会把它删掉 —— 闸重新打开也不会再响:sniffer 是一次性的
          // (createUrlSniffer 里的 `done`),之后永远返回 null。
          term.url = url
          // 远程项目:地址上那个端口是**VM 里**的,不能原样给渲染层。见 publishRemoteUrl。
          if (term.forwardVia) void publishRemoteUrl(k, term, termId, url)
          else sendRunUrl(term, termId, url)
        }
      }
    }),
    proc.onExit(({ exitCode, signal }) => {
      // Only remove OUR entry — a replacement pty may own this key by now.
      if (terms.get(k)?.proc === proc) {
        remember(k, term) // 输出留下,面板可能还没挂上来(见 finished 的注释)
        terms.delete(k)
      }
      // 转发跟着这一路走。⚠️ **无条件收**,不放在上面那个 if 里:即使这个 key 已经被
      // 接班的 pty 占了,`term.forward` 也只属于我们这一路 —— 不收就是一条永远开着的 ssh。
      term.forward?.stop()
      // 被信号杀死时 exitCode 常常是 0(WEXITSTATUS 在 WIFSIGNALED 时无意义)—— 所以
      // 「怎么结束的」必须单独说,不能让渲染层从 code 里猜。
      if (!sender.isDestroyed()) {
        // ssh 自己失败(连不上 / 认证不过)—— 它的退出码固定 255。补一句"接下来做什么",
        // **在 exit 之前发**:exit 一到,渲染层就把那块画成结束了,后面的 data 没人看。
        if (term.viaNode && !signal && exitCode === 255) {
          sender.send(CH.terminal.data, termId, `\r\n${SSH_FAIL_MSG}\r\n`)
        }
        sender.send(CH.terminal.exit, termId, exitCode, signal ? 'signal' : 'exit', signal ?? 0)
      }
      // main 侧的发起方(宿主执行)也在等。⚠️ 信号杀死时 exitCode 常常是 0,所以 reason
      // 单独给 —— 那边判"跑成了没"必须看 reason,不能只看 code。
      notifyExit(term, exitCode, signal ? 'signal' : 'exit')
    })
  )
  return true
}

/**
 * 用户可见的「停止」。
 *
 * ⚠️ 先**自报**一条 exit 再杀:`kill()` 是 dispose-first 的(见它自己的注释),dispose 之后
 * pty 的 onExit 再也不会来 —— 不自报的话那个 tab 会永远停在「运行中」。
 *
 * ⚠️ 这是**新加的一条路**,不是改 `kill()`。`kill()` 的 dispose-first 是踩过坑换来的,
 * teardown 与 killTerminalsForProject 继续走它(那些场景没人在等这条 exit)。
 */
export function stopTerm(sender: WebContents, termId: string): boolean {
  const k = key(sender.id, termId)
  const t = terms.get(k)
  if (!t) return false
  // 先把输出记下来:kill 是 dispose-first 的,onExit 不会再来,`remember` 也就不会被调到,
  // 而那个 tab 还留在界面上等人回来看。
  remember(k, t)
  if (!sender.isDestroyed()) sender.send(CH.terminal.exit, termId, -1, 'killed', 0)
  kill(k)
  return true
}

/**
 * 往一路 pty 的 stdin 写字节。**抽出来给 host-term.ts 复用**(P3,B 族密码注入,需求文档
 * §7.4)——原来这段逻辑是 `CH.terminal.write` 那个 IPC 处理器的内联代码,人在底部面板里敲键盘
 * 走的就是它;host-exec 要往同一路 pty 静默塞密码,没有理由另起一套写入路径。
 *
 * 和 `stopTerm` 同一个形状:找不到这路 pty 就是 false,不是异常 —— 窗口关了 / 进程已经退出
 * 时就是这样,调用方(`watchPty` 的密码探测)已经把这当成"写不进去就算了"处理。
 */
export function writeTerm(sender: WebContents, termId: string, data: string): boolean {
  const t = terms.get(key(sender.id, termId))
  if (!t) return false
  t.proc.write(data)
  return true
}

/** 这个窗口现在活着的 pty。渲染层重载后重建终端 tab 条的唯一真相源。 */
export function listTerms(senderId: number, projectId?: string): TermInfo[] {
  const prefix = `${senderId}:`
  const out: TermInfo[] = []
  for (const [k, t] of terms) {
    if (!k.startsWith(prefix)) continue
    if (projectId && t.projectId !== projectId) continue
    const info: TermInfo = {
      termId: k.slice(prefix.length),
      projectId: t.projectId ?? '',
      startedAt: t.run?.startedAt ?? 0,
      kind: t.run?.kind ?? 'shell'
    }
    if (t.run) {
      info.commandId = t.run.commandId
      info.label = t.run.label
    }
    // 已经探到的监听地址。⌘R 重载后新页面不记得任何 termId,更收不到早就发过的
    // `run:url` —— 没有这一条,重载一次预览 tab 就再也回不来。
    if (t.url) info.url = t.url
    out.push(info)
  }
  return out
}

/**
 * 一路命令已经吐出来的输出(最后 64KB)。不是 run 的、或者根本没有过的,给空串。
 *
 * **活的和刚结束的都要查**:面板常常在命令结束之后才挂上来(`@echo` 这种几十毫秒就完了),
 * 只查活的就会给一片空白。
 */
export function replayTerm(senderId: number, termId: string): string {
  const k = key(senderId, termId)
  return terms.get(k)?.buf?.text() ?? finished.get(k)?.buf.text() ?? ''
}

/** 这一路还活着吗(run-ipc 判断"它本来就在跑"用)。 */
export function isTermAlive(senderId: number, termId: string): boolean {
  return terms.has(key(senderId, termId))
}

/** Kill every pty this window opened for one project — the belt-and-braces sweep when a
 *  project leaves the strip (the renderer's own unmount cleanup may land later). Only
 *  terminals that were STAMPED with this project are eligible; see Term.projectId. */
export function killTerminalsForProject(senderId: number, projectId: string): void {
  if (!projectId) return
  const prefix = `${senderId}:`
  for (const [k, t] of [...terms.entries()]) if (k.startsWith(prefix) && t.projectId === projectId) kill(k)
  // 项目都不在了,它那些"刚结束"的输出也没人会去看。
  for (const [k, f] of [...finished.entries()]) if (k.startsWith(prefix) && f.projectId === projectId) finished.delete(k)
}

/** Register terminal:* IPC handlers. Called once from registerIpcHandlers(). */
export function registerTerminalHandlers(): void {
  // 这条通道**保持静默幂等**(丢掉返回值):它服务的是交互 shell,重挂不该重开。
  // 命令按钮走的是 startTerm 那个有返回值的入口。
  ipcMain.on(
    CH.terminal.start,
    (event, termId: unknown, cols: unknown, rows: unknown, command: unknown, pid: unknown): void => {
      if (typeof termId !== 'string') return
      const spec: StartSpec = { termId, cols: Number(cols) || 80, rows: Number(rows) || 24, projectId: pid }
      if (typeof command === 'string' && command) spec.command = command
      // ── 这个项目在远程执行节点上吗 → 那就 ssh 进去开(§3.4)─────────────────────────
      //
      // ⚠️ 判据**只在主进程这边查**:渲染层递过来的是一个项目 id,`dir` 和"绑了哪台引擎"都是
      //    拿这个 id 去项目表里查出来的。这是 `StartSpec.remoteVia` 那条"渲染层的东西不许流进来"
      //    唯一的填写处 —— 别在这里接受任何形式的路径/引擎参数。
      //
      // ⚠️ **带 `command` 的不走这条**。带 command 不点名项目的那一路,`dirForRequest(undefined)`
      //    回的是**当前项目**的目录 —— 当前项目在 VM 上时,去掉这层就会把那条命令"顺手也 ssh
      //    过去"跑到节点里(当年的应用内登录终端就会登到节点里去)。所以这层**不能删**
      //    (terminal.test.ts 里「没点名项目的那一路」那条钉着)。
      //    带 command 又点了名远程项目的调用今天没人发,真来了也落到 startTerm 那道闸上拒掉。
      if (!spec.command) {
        const dir = dirForRequest(pid)
        // 手上有 pid ⇒ 引擎是已知的,别按路径猜(B9)。
        const harnessId = dir ? remoteHarnessForPath(dir, harnessForRequest(pid)) : null
        if (dir && harnessId) spec.remoteVia = { harnessId, dir }
      }
      startTerm(event.sender, spec)
    }
  )
  ipcMain.handle(CH.terminal.list, (event, pid: unknown): TermInfo[] =>
    listTerms(event.sender.id, typeof pid === 'string' && pid ? pid : undefined)
  )
  ipcMain.handle(CH.terminal.replay, (event, termId: unknown): string =>
    typeof termId === 'string' ? replayTerm(event.sender.id, termId) : ''
  )
  ipcMain.on(CH.terminal.write, (event, termId: unknown, data: unknown): void => {
    if (typeof termId === 'string' && typeof data === 'string') writeTerm(event.sender, termId, data)
  })
  ipcMain.on(CH.terminal.resize, (event, termId: unknown, cols: unknown, rows: unknown): void => {
    if (typeof termId !== 'string') return
    const t = terms.get(key(event.sender.id, termId))
    const c = Number(cols)
    const r = Number(rows)
    if (t && c > 0 && r > 0) {
      try {
        t.proc.resize(c, r)
      } catch {
        /* resize on a dead pty is harmless */
      }
    }
  })
  ipcMain.on(CH.terminal.kill, (event, termId: unknown): void => {
    // 这条通道的语义是「这个 termId 不要了」(面板卸载 / 关掉 tab),所以连"刚结束"的
    // 输出一起丢。用户点「停止」走的是 stopTerm,那条**保留**输出。
    if (typeof termId === 'string') forget(key(event.sender.id, termId))
  })
}
