// 「这个项目目录底下,此刻有哪些进程在本机端口上听着」—— 预览格 ▾ 端口选择器的第二个数据源。
//
// ## 为什么要有它(2026-12-03)
//
// 第一个数据源是 `terminal.list` 那张 pty 表(`TermInfo.url`,dev-url.ts 嗅出来的)。它只认
// **项目工具条上起的命令**。真机上撞到的场景:agent 用 Bash 后台起了后端(8347),前端 vite
// (8348)更早就在跑、不知道是谁起的 —— 会话里写着「打开 http://localhost:8348」,右侧 ▾ 却说
// 「没有探到监听地址的命令」。agent 的后台命令输出进的是 CLI 写的一个文件,不经过任何 pty;
// 外部终端起的进程更是从来不经过 Selena。
//
// ## 判据:监听进程的 cwd 落在项目目录里
//
// 考虑过「只认 Selena 的子孙进程」,否掉了:CLI 退出后它起的后台服务被过继给 launchd(ppid=1),
// `nohup`/`setsid`/自己 daemonize 的也一样掉出去 —— 截图那条 8348 大概率就是这种。cwd 判据
// 认的是「这个服务属于这个项目」,不管谁起的。
//
// ⚠️ 已知漏网:cwd 不在项目里的服务(`npm --prefix` 从别处起的、docker/colima 映射出来的口 ——
//    那些端口是 limactl/ssh 占着的,cwd 跟项目无关)。这些仍然走手打地址那条逃生门。
//
// ⚠️ 这里**只做列举,不做授权**。选中之后仍走 `openManualUrl` → parseManualPreviewUrl →
//    主进程 isAllowedPreviewUrl 那两道闸。
//
// ## 两个平台两条路
//
//  · darwin:`/usr/sbin/lsof`(-F 字段格式,机读稳定)列监听口,再用一次 lsof 批量取 cwd。
//    写绝对路径:从 Finder 起的 Electron 继承的是 launchd 的 PATH,有没有 /usr/sbin 不该去赌。
//  · linux:`ss -ltnpH` 列监听口(只能看到同用户进程的 pid —— 正好就是我们要的),cwd 读
//    `/proc/<pid>/cwd`。这台开发机没装 lsof,所以不能两边都用 lsof。
//  · 其余平台:回空。

import { execFile } from 'node:child_process'
import { readlink, realpath } from 'node:fs/promises'
import { relative, sep } from 'node:path'

/** 一个监听 socket。同一个进程同一个端口可能有 v4/v6 两条。 */
export interface ListenSock {
  pid: number
  /** 进程名(lsof 的 c 字段 / ss users 里那个带引号的名字),只用来给人看。 */
  command: string
  /** 绑定地址,原样:`*` / `127.0.0.1` / `[::1]` / `0.0.0.0` / `[::]` / `192.168.1.5` …… */
  host: string
  port: number
}

/** 选择器里的一项。 */
export interface ProjectPort {
  /** 能直接交给 openManualUrl 的地址。 */
  url: string
  port: number
  pid: number
  command: string
  /** 进程 cwd 相对项目根;就在根上是 ''。 */
  cwdRel: string
}

/**
 * `lsof -nP -iTCP -sTCP:LISTEN -Fpcn` 的输出 → socket 列表。
 *
 * -F 格式是一行一个字段、首字母是字段名:`p<pid>` 开一个进程段,`c<命令>`,之后每个 fd 一组
 * `f<fd>` + `n<地址>`。地址形如 `*:8348` / `127.0.0.1:8347` / `[::1]:5173`。
 */
export function parseLsofListen(out: string): ListenSock[] {
  const socks: ListenSock[] = []
  let pid = 0
  let command = ''
  for (const line of out.split('\n')) {
    const tag = line[0]
    const val = line.slice(1)
    if (tag === 'p') {
      pid = Number(val) || 0
      command = ''
    } else if (tag === 'c') {
      command = val
    } else if (tag === 'n' && pid) {
      const hp = splitHostPort(val)
      if (hp) socks.push({ pid, command, ...hp })
    }
  }
  return socks
}

/**
 * `ss -ltnpH` 的输出 → socket 列表。
 *
 * 一行:`LISTEN 0 511 127.0.0.1:8790 0.0.0.0:* users:(("node",pid=1429190,fd=24))`。
 * 第 4 列是本端地址;`users:(...)` 只有同用户的进程才有,没有就跳过(那不是我们能归属的进程)。
 * 一个 socket 可能被多个进程共享(fork 出的 worker),每个都记一条,下游按端口去重。
 */
export function parseSsListen(out: string): ListenSock[] {
  const socks: ListenSock[] = []
  for (const line of out.split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 5 || cols[0] !== 'LISTEN') continue
    const hp = splitHostPort(cols[3])
    if (!hp) continue
    for (const m of line.matchAll(/\("([^"]*)",pid=(\d+)/g)) {
      socks.push({ pid: Number(m[2]), command: m[1], ...hp })
    }
  }
  return socks
}

/** `lsof -a -d cwd -Fpn -p 1,2,3` 的输出 → pid → cwd。 */
export function parseLsofCwd(out: string): Map<number, string> {
  const cwds = new Map<number, string>()
  let pid = 0
  for (const line of out.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1)) || 0
    else if (line[0] === 'n' && pid) cwds.set(pid, line.slice(1))
  }
  return cwds
}

/** `host:port`,host 可能是带方括号的 v6、可能带 `%lo` 这种网卡后缀(ss 会打)。 */
function splitHostPort(s: string): { host: string; port: number } | null {
  const i = s.lastIndexOf(':')
  if (i <= 0) return null
  const port = Number(s.slice(i + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return { host: s.slice(0, i).replace(/%[^\]]*$/, ''), port }
}

type Reach = 'any' | 'v4' | 'v6' | null

/**
 * 从这台机器的 localhost 能不能连上这个绑定地址,能的话走哪一族。
 *
 * 只绑在某块网卡 IP 上的(`192.168.1.5:3000`)回 null:用 localhost 连不上,而预览那道闸
 * 又只放本机地址 —— 列出来就是一个点了没反应的选项。
 */
function reachOf(host: string): Reach {
  if (host === '*' || host === '0.0.0.0' || host === '[::]' || host === '::') return 'any'
  if (/^127\./.test(host)) return 'v4'
  if (host === '[::1]' || host === '::1') return 'v6'
  return null
}

/**
 * 纯函数那一半:socket + cwd 表 + 项目目录 → 选择器条目。
 *
 * `dirs` 是项目目录的若干种写法(原样 + realpath):lsof 报的 cwd 是解析过软链的
 * (macOS 上 /tmp → /private/tmp),项目表里存的未必是。
 *
 * 地址族:同一端口只要有一条通配、或者 v4/v6 都有 ⇒ `localhost`;只听 127.x ⇒ `127.0.0.1`;
 * 只听 ::1 ⇒ `[::1]`。不写死 localhost 是因为只听一族时,localhost 先解析到另一族会白等一次失败。
 */
export function pickProjectPorts(
  socks: ListenSock[],
  cwds: Map<number, string>,
  dirs: string[],
  excludePids: ReadonlySet<number> = new Set()
): ProjectPort[] {
  const roots = [...new Set(dirs.filter(Boolean).map((d) => (d.length > 1 && d.endsWith(sep) ? d.slice(0, -1) : d)))]
  const inProject = (cwd: string): string | null => {
    for (const r of roots) {
      if (cwd === r) return ''
      if (cwd.startsWith(r + sep)) return relative(r, cwd)
    }
    return null
  }
  // 一个端口只要有**任何一个**持有者在排除名单里,整个端口都不要 —— 光跳过那一行不够。
  // 实测(2026-12-03 e2e):Electron 主进程的一个监听 socket(backlog 10,看着是 DevTools 远程
  // 调试口)没有 CLOEXEC,经 node-pty 漏进了工具条起的每个子进程。ss/lsof 会把同一个 socket
  // 列在**每个**持有者名下,于是 `node fake-dev.mjs` 名下多出一个它根本没 listen 过的随机口,
  // cwd 又恰好在项目里 —— 只排主进程那一行的话,这个口就顶着 `node` 的名字混进列表。
  const selfPorts = new Set(socks.filter((s) => excludePids.has(s.pid)).map((s) => s.port))
  const byPort = new Map<number, { pid: number; command: string; cwdRel: string; v4: boolean; v6: boolean }>()
  for (const s of socks) {
    if (selfPorts.has(s.port)) continue
    const reach = reachOf(s.host)
    if (!reach) continue
    const cwd = cwds.get(s.pid)
    if (cwd === undefined) continue
    const cwdRel = inProject(cwd)
    if (cwdRel === null) continue
    const cur = byPort.get(s.port) ?? { pid: s.pid, command: s.command, cwdRel, v4: false, v6: false }
    if (reach !== 'v6') cur.v4 = true
    if (reach !== 'v4') cur.v6 = true
    byPort.set(s.port, cur)
  }
  return [...byPort.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([port, e]) => {
      const host = e.v4 && e.v6 ? 'localhost' : e.v4 ? '127.0.0.1' : '[::1]'
      return { url: `http://${host}:${port}/`, port, pid: e.pid, command: e.command, cwdRel: e.cwdRel }
    })
}

/** 跑一条命令拿 stdout。lsof 没有命中时退出码是 1 —— 那不是错,stdout 照用;只有起不来才回 null。 */
function run(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && typeof stdout !== 'string') return resolve(null)
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return resolve(null)
      resolve(typeof stdout === 'string' ? stdout : null)
    })
  })
}

async function collect(): Promise<{ socks: ListenSock[]; cwds: Map<number, string> }> {
  const empty = { socks: [], cwds: new Map<number, string>() }
  if (process.platform === 'darwin') {
    const out = await run('/usr/sbin/lsof', ['-nP', '-w', '-iTCP', '-sTCP:LISTEN', '-Fpcn'])
    if (!out) return empty
    const socks = parseLsofListen(out)
    const pids = [...new Set(socks.map((s) => s.pid))]
    if (pids.length === 0) return empty
    const cwdOut = await run('/usr/sbin/lsof', ['-a', '-w', '-d', 'cwd', '-Fpn', '-p', pids.join(',')])
    return { socks, cwds: cwdOut ? parseLsofCwd(cwdOut) : new Map() }
  }
  if (process.platform === 'linux') {
    const out = await run('ss', ['-ltnpH'])
    if (!out) return empty
    const socks = parseSsListen(out)
    const cwds = new Map<number, string>()
    await Promise.all(
      [...new Set(socks.map((s) => s.pid))].map(async (pid) => {
        try {
          cwds.set(pid, await readlink(`/proc/${pid}/cwd`))
        } catch {
          /* 进程刚退 / 别的用户的 —— 归属不了就不列 */
        }
      })
    )
    return { socks, cwds }
  }
  return empty
}

/**
 * 项目目录 `dir` 底下此刻在听的端口。失败一律回空(这是个"顺手多列几项"的辅助,不该让选择器报错)。
 *
 * `selfPids` —— Selena 自己的进程(调用方传 `app.getAppMetrics()` 的全部 pid)。两个理由:
 * 开发 Selena 本身时项目目录就是它的 cwd,手机服务那些口不是"这个项目的页面";更要紧的是
 * 它的 socket 会漏进子进程,见 {@link pickProjectPorts} 里 selfPorts 那段。本进程 pid 总是算进去。
 */
export async function listProjectPorts(dir: string, selfPids: Iterable<number> = []): Promise<ProjectPort[]> {
  try {
    const [{ socks, cwds }, real] = await Promise.all([collect(), realpath(dir).catch(() => dir)])
    return pickProjectPorts(socks, cwds, [dir, real], new Set([process.pid, ...selfPids]))
  } catch {
    return []
  }
}
