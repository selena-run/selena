// ─────────────────────────────────────────────────────────────────────────────
// node-forward —— 把 VM 里刚起来的那个 dev server 端口**转发到这台 mac**。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 起因(设计文档 §3.5(A)):`node-run.ts` 起的长跑命令跑在 VM 里,`terminal.ts` 的 URL 嗅探器
// 会从它的输出里抓到一句 `http://localhost:5173/`,然后发 `run:url` 让渲染层开预览 tab。
// **那个 5173 是 VM 里的 5173** —— 这台 mac 上打开它,要么是"连不上",要么更坏:mac 上恰好也
// 有个 5173 在听,于是你对着**另一个项目的页面**找 bug,一点征兆都没有。
//
// ── 为什么是"嗅到之后再起一条",不是别的两条路 ────────────────────────────────────
//   ① 在常驻隧道(`buildTunnelSshArgs`)上预先多挂几个 `-L`:端口在命令跑起来之前不知道,
//      预留一批等于猜。猜错的表现和上面那个"打开了别人的页面"一模一样。
//   ② 靠 lima/colima 自己的自动端口转发:**对只听 `127.0.0.1` 的进程不生效**,而 vite/next 默认
//      正是只听回环。`node-run.ts` 文件头那条 ⚠️ 说的就是它,至今没实测过,不能当主路。
//   ③ ✅ 这个文件:端口那时**已经确知**,起一条 `ssh -N -L <本机口>:127.0.0.1:<VM 口>`,
//      把 `run:url` 里的地址改写成 `127.0.0.1:<本机口>`。
//
// ── 生命周期:挂在那一路 pty 上,不是全局 ────────────────────────────────────────
// 转发进程由 `terminal.ts` 在 pty 退出时收掉(停止按钮 / 命令自己结束 / 窗口销毁都走那条路)。
// 这里**不做**任何全局注册表的自动回收 —— 一个"自己会过期"的转发是最难查的那种 bug:页面还开着,
// 某一刻起白屏。谁起的谁收,边界就在 `terminal.ts` 那个 `Term` 对象上。
//
// ⚠️ 本机口的分配和 `harness.transport.localPort` **归一处管**(复用 `pickFreeLocalPort`) ——
//    抄第二份挑口逻辑的症状是"预览打开的是另一个项目的页面",和上面那个坑同一个形状。
//    附带好处:口由 Selena 分配 ⇒ **端口号本身就是身份**,两个 VM 项目同时跑 5173 也不会串。

import { spawn, type ChildProcess } from 'node:child_process'
import { connect } from 'node:net'
import { DEFAULT_HARNESS_LOCAL_PORT } from '../../shared/harness'
import { pickFreeLocalPort, type ColimaTarget } from './colima-node'
import { listHarnessRecords } from '../harness-store'

/**
 * 一条活着的转发。`stop()` **幂等**:pty 的 onExit 和 stopTerm 都可能叫它,而"重复杀一个 pid"
 * 在 pid 被复用之后就是杀错人。
 */
export interface Forward {
  /** mac 这一头的端口。预览地址里出现的就是它。 */
  localPort: number
  /** VM 那一头的端口(嗅到的那个)。只用来打日志/排查。 */
  remotePort: number
  stop: () => void
}

/**
 * 一条 `ssh -N -L` 的完整 argv。
 *
 * 逐条说明(和 `buildTunnelSshArgs` 只差 `-N` 和没有远端命令,但**刻意不复用它** —— 那条是
 * 节点隧道,它的 `-tt` / 保活 / `-A` 各有各的理由,和这里的取舍不是一回事,见下):
 *  · `-N`:**不执行远端命令**。这条 ssh 只是一根管子,给它开个 shell 纯属白占一个远端进程。
 *  · **没有 `-tt`**:和节点隧道相反。那边要 `-tt` 是为了让远端的 node 收得到 SIGHUP;这边远端
 *    压根没有进程,`-tt` 只会让 ssh 去要一个没人用的 pty,还会把 mac 这头的 stdin 搅进来。
 *  · `-o ExitOnForwardFailure=yes`:本机口占用/转发建不起来时**立刻退**,而不是"连上了但没管子"。
 *    没有它,失败的表现是一个打得开却永远转圈的预览 tab —— 比一句错话难查得多。
 *  · `-o ServerAliveInterval/CountMax`:VM 侧静默时 ~45s 内断开。dev server 那头挂了/网断了的话,
 *    这根管子跟着断,预览里出现的是"连接被拒",而不是一个僵在那里的空白页。
 *  · **没有 `-A`**:转发一个端口不需要拿到你的 ssh-agent。默认不给,理由同 `ColimaTarget.forwardAgent`
 *    那段 ⚠️ —— VM 里任何能读那个 socket 的进程都能拿你的 key 代签。
 */
export function buildForwardSshArgs(opts: {
  sshConfig: string
  host: string
  localPort: number
  remotePort: number
}): string[] {
  const { sshConfig, host, localPort, remotePort } = opts
  return [
    '-F',
    sshConfig,
    '-N',
    '-o',
    'BatchMode=yes',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-L',
    // ⚠️ 远端这一头写死 `127.0.0.1` 而不是 `localhost`:VM 里的 `/etc/hosts` 可能把 localhost
    //    先解析成 `::1`,而 dev server 常常只听 v4 —— 表现是转发建起来了、一连就被拒。
    `${localPort}:127.0.0.1:${remotePort}`,
    host
  ]
}

/**
 * 从一条已经嗅到的本机地址里取端口。
 *
 * 用 `URL` 而不是正则:嗅探器已经把地址规整过了(`main/dev-url.ts`),这里再写一条正则等于
 * 把那份规整的判据抄第二遍。`[::1]` 这种主机名也只有 `URL` 认得对。
 *
 * 端口那一格为空时回 null(`http://localhost/` —— 80 口,不可能是 dev server,让调用方原样放行)。
 */
export function portOfLocalUrl(url: string): number | null {
  try {
    const u = new URL(url)
    const p = Number(u.port)
    return Number.isInteger(p) && p > 0 && p < 65536 ? p : null
  } catch {
    return null
  }
}

/**
 * 把一条 VM 里的地址改写成 mac 这一头的地址。**只换 host:port,path/query/hash 一个字不动** ——
 * 有的 dev server 打印的是 `http://localhost:8080/app/`,砍掉那段 path 就加载到错的页面
 * (`main/dev-url.ts` 里保留 path 的理由,在这儿同样成立)。
 */
export function rewriteUrlPort(url: string, localPort: number): string {
  try {
    const u = new URL(url)
    u.hostname = '127.0.0.1'
    u.port = String(localPort)
    return u.toString()
  } catch {
    return url
  }
}

/** 本机口能不能连上(= 那头有人在听)。转发建好了没有,靠它判。 */
function canConnect(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host: '127.0.0.1', port })
    let done = false
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs, () => finish(false))
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

/**
 * 等这根管子真的通了。
 *
 * ⚠️ 为什么**不能**只看"ssh 进程还活着":`ExitOnForwardFailure` 是 ssh 自己判的,而它判"转发建
 *    起来了"只意味着 mac 这头的口 bind 上了 —— **VM 那头连不连得上 dev server,ssh 要到第一次
 *    有连接进来才知道**。所以这里真的去连一次:连得上才算通。
 *
 * 反过来也不能等太久:dev server 打印地址和真正开始 accept 之间有几十到几百毫秒,而人已经在
 * 看着那个预览 tab 了。所以是"短间隔多试几次",不是一次长超时。
 */
async function waitReady(port: number, opts: { tries: number; everyMs: number; connectMs: number }): Promise<boolean> {
  for (let i = 0; i < opts.tries; i++) {
    if (await canConnect(port, opts.connectMs)) return true
    await new Promise((r) => setTimeout(r, opts.everyMs))
  }
  return false
}

/**
 * 这台机器上此刻**由我们**开着的转发口 → 它通到哪台机器。挑新口时要把它们一起排除掉。
 *
 * ★ 值那一格(机器键,`vmKeyOf`)为的是 `forwardedVmOf`:预览那道闸要能回答
 *   「本机这个口是不是一条通往**这个项目那台机器**的管子」。只存端口的话,答案顶多是
 *   "是我们开的某条管子",跨机器串了看不出来。存引擎 id 又太细:同一台 VM 上的项目从
 *   Claude Code 换到 Codex,那条 dev server 还在跑、管子还通着,预览却会突然打不开。
 */
const busy = new Map<number, string>()

/**
 * 本机这个端口是我们开着的转发吗?是的话回它通向哪台机器(机器键),否则 null。
 *
 * ⚠️ 唯一的调用方是 `preview-ipc.ts` 的 `preview:open-url`:远程项目上,一条 localhost 地址
 *    默认是**这台 mac 的**那个端口(方案 §3.5(A) 开头那个坑),所以那儿一律拒。只有当端口正是
 *    我们为这个项目所在的机器建起来的那条转发时才放行 —— 那时它背后确实是 VM 里的 dev server。
 *    判据必须来自这份**活着的**簿记,不能是"号段在 60890 以上"之类的形状猜测:管子停掉之后
 *    那个口就是普通的 mac 端口了,而簿记在 `stop()` / `exit` 里当场就删。
 */
export function forwardedVmOf(localPort: number): string | null {
  return busy.get(localPort) ?? null
}

/**
 * 起一条转发。**失败回 null,不抛** —— 调用方(terminal.ts 的嗅探回调)在这一步失败时的正确
 * 行为是"照旧发原来那条 url",而不是把一路正在跑的命令带下水。
 *
 * `deps` 全是为了单测:这个函数本身要 spawn ssh、要连 tcp,单测里一样都跑不起来。
 */
export async function startPortForward(
  opts: { target: ColimaTarget; remotePort: number },
  deps?: {
    spawnFn?: (file: string, args: readonly string[]) => ChildProcess
    pick?: (o: { from: number; taken: readonly number[] }) => Promise<number | null>
    ready?: (port: number) => Promise<boolean>
    log?: (msg: string) => void
  }
): Promise<Forward | null> {
  const { target, remotePort } = opts
  const spawnFn = deps?.spawnFn ?? ((file, args) => spawn(file, [...args], { stdio: 'ignore' }))
  const ready = deps?.ready ?? ((port) => waitReady(port, { tries: 25, everyMs: 200, connectMs: 500 }))
  const log = deps?.log ?? ((m) => console.warn(m))
  const pick =
    deps?.pick ??
    ((o): Promise<number | null> => pickFreeLocalPort({ from: o.from, taken: o.taken }))

  // 已被占的:每台引擎那条常驻隧道的 mac 口(它们此刻可能没在跑,试绑会成功 —— 所以必须显式排除,
  // 见 pickFreeLocalPort 的 `taken` 那段),加上此刻我们自己开着的转发口。
  const taken = [
    ...listHarnessRecords()
      .map((h) => h.transport?.localPort)
      .filter((p): p is number => typeof p === 'number'),
    ...busy.keys()
  ]
  // 起点刻意**避开** `DEFAULT_HARNESS_LOCAL_PORT` 那一段:那一段是引擎隧道的地盘,从它上面 100 起
  // 挑,人在 `lsof` 里一眼就分得清"这是节点隧道"还是"这是某个 dev server 的转发"。
  const localPort = await pick({ from: DEFAULT_HARNESS_LOCAL_PORT + 100, taken })
  if (localPort === null) {
    log(`[node-forward] 想把 ${target.id} 里的 ${remotePort} 转过来,但本机连一个空端口都挑不出来。预览地址只能给原样的。`)
    return null
  }

  busy.set(localPort, target.vmKey)
  const argv = buildForwardSshArgs({ sshConfig: target.sshConfig, host: target.host, localPort, remotePort })
  let proc: ChildProcess
  try {
    proc = spawnFn('ssh', argv)
  } catch (e) {
    busy.delete(localPort)
    log(`[node-forward] ssh 起不来:${e instanceof Error ? e.message : String(e)}`)
    return null
  }

  let stopped = false
  const stop = (): void => {
    if (stopped) return
    stopped = true
    busy.delete(localPort)
    // SIGTERM 而不是 SIGKILL:ssh 收到它会把 `-L` 的监听口关干净再退。KILL 的话那个口在
    // TIME_WAIT 里还要压一会儿,下一次挑口就得往上跳 —— 不是错,但没必要。
    try {
      proc.kill('SIGTERM')
    } catch {
      /* 已经没了 */
    }
  }
  // ssh 自己先死了(VM 断了 / 转发建不起来):把口从 busy 里放回去,否则它会一直被当成占用。
  proc.once('exit', () => {
    stopped = true
    busy.delete(localPort)
  })

  if (!(await ready(localPort))) {
    stop()
    log(`[node-forward] ${target.id} 的 ${remotePort} 转到本机 ${localPort} 之后连不上。dev server 是不是只听了别的地址?预览地址只能给原样的。`)
    return null
  }
  return { localPort, remotePort, stop }
}

/** 只给单测用:清掉"我们开着哪些口"的记账。 */
export function _resetForwardBookkeeping(): void {
  busy.clear()
}
