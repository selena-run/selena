// SUDO_ASKPASS bridge — lets a user type a sudo password into Selena's own UI instead of
// switching to an external terminal, without Selena ever touching the opaque Bash
// subprocess's stdin (it runs inside the native `claude` CLI binary and Selena has no
// handle to it). Standard Unix mechanism: wrap the command so `sudo -A` calls a tiny helper
// script for the password instead of reading a TTY; the helper just pipes a Unix domain
// socket to stdout. Selena listens on that socket and feeds it whatever the user typed.
//
// Security (设计文档 §6.5): the password string
// only exists between `onPasswordNeeded`'s resolved value and `socket.end()` — never logged,
// never stored as a field on any object that outlives one connection.

import { randomBytes } from 'crypto'
import { chmodSync, existsSync, unlinkSync } from 'fs'
import { createServer, type Server, type Socket } from 'net'
import { hostname, userInfo } from 'os'
import { join } from 'path'
import {
  addSudoAskpassFlag,
  stripsEnvironment,
  sudoCommandSites,
  sudoTargetOf,
  type CredentialTarget
} from '../shared/sudo-target'
// 纯 fs/path,不 import electron —— 节点侧复用这个文件的约束(见 ensureAskpassHelper 的注释)照样成立。
import { writeFileIfChanged } from './store-file'

const MAX_ATTEMPTS = 3
const SESSION_TTL_MS = 10 * 60 * 1000

// 「sudo 是不是一个独立的词」和「这个 sudo 在哪台机器上跑」都搬去了 shared/sudo-target.ts
// —— 节点侧(VM 内那一档,P2)要用同一套判定,而那边 import 不进 electron。
export { containsBareSudo } from '../shared/sudo-target'

/** `os.userInfo().username`,容器/受限环境里拿不到(没有 passwd 条目)就缺席,不抛。 */
function currentUsername(): string | undefined {
  try {
    return userInfo().username
  } catch {
    return undefined
  }
}

/** 本机这台机器的身份,填进凭据卡的「发往哪里」(需求文档 §6.1)。 */
export function localCredentialTarget(): CredentialTarget {
  const user = currentUsername()
  return { scope: 'local', via: 'direct', host: hostname(), ...(user ? { user } : {}) }
}

/**
 * N 注入器(P2,场景 3:agent 宿主和提权目标是**同一台 colima VM**)专用——**不能**复用
 * `localCredentialTarget()`:那个函数的 `scope: 'local'` 和「这台电脑」那句 UI 文案,语境
 * 默认是"用户正坐在前面的那台 Mac"。这段代码跑在 VM 里,`hostname()`/`userInfo()` 拿到的是
 * VM 自己的身份 —— 填成 `local` 会让卡片把 VM 误报成 Mac,正是 §6.1 要堵的那种误判。
 *
 * 所以这里固定 `scope: 'remote'`,`via: 'node'` 标出"归属判定发生在执行节点自己身上"
 * (shared/sudo-target.ts 的 `via` 文档有同一句话的另一半)。
 */
export function nodeCredentialTarget(): CredentialTarget {
  const user = currentUsername()
  return { scope: 'remote', via: 'node', host: hostname(), ...(user ? { user } : {}) }
}

function escapeForSingleQuotes(s: string): string {
  return s.replace(/'/g, `'\\''`)
}

export function wrapSudoCommand(command: string, sockPath: string, helperPath: string): string {
  // 只改命令位置上的 sudo —— heredoc 正文、引号里的文本一个字节不动(见 shared/sudo-target.ts)。
  const withDashA = addSudoAskpassFlag(command)
  const quoted = escapeForSingleQuotes(withDashA)
  const quotedSock = `'${escapeForSingleQuotes(sockPath)}'`
  const quotedHelper = `'${escapeForSingleQuotes(helperPath)}'`
  return `env SELENA_ASKPASS_SOCK=${quotedSock} SUDO_ASKPASS=${quotedHelper} sh -c '${quoted}'`
}

function helperScriptPath(helperDir: string): string {
  return join(helperDir, 'selena-askpass.sh')
}

// 探测链(需求文档 §7.2/§7.3,P2 task #11):`nc -U` 不是哪台机器都有 —— colima 的 Ubuntu
// 镜像不保证装了支持 Unix domain socket 的 nc(netcat-openbsd 有 `-U`,netcat-traditional/
// 部分精简镜像的 nc 没有)。脚本在**真正跑的那台机器上**现场探,不是在生成脚本的这台机器上猜,
// 因为生成脚本的是 node 进程所在的那台(本机桌面 or VM 自己),跑脚本的也是同一台——两者其实
// 是同一台,但探测逻辑写成运行时自检,换哪种镜像都不用重新生成脚本。
// 顺序 `nc -U` → `socat` → `python3`:三者里 `nc -U` 最常见(有就优先用,改动最小);
// `socat` 语法在各发行版间最稳定,没有 nc 变体之间的解析分歧;`python3` 几乎处处都有,当最后的保底。
// 都探不到就给 stderr 写清楚原因、exit 1(sudo 会把这当「askpass 失败」处理)——
// **不静默挑一种凑合用**,凑合用的后果是密码请求永远发不出去、调用方无声卡到超时(§7.2 原话)。
// ⚠️ 桥**不许碰自己的 stdin**:helper 继承的是 sudo 那条命令的 stdin(`echo x | sudo tee f` 里的 x)。
//    不隔开的话(2026-12-29 实测):nc 会把 x 吞进 socket、tee 读到空;stdin 一直开着时 nc 拿到密码也不退;
//    stdin 是 /dev/null 时 socat 0.5s(`-t` 默认值)就退,人还没答完。所以 nc 接 /dev/null、socat 用 `-u` 只读。
const ASKPASS_HELPER_SCRIPT = `#!/bin/sh
SOCK="$SELENA_ASKPASS_SOCK"
if [ -z "$SOCK" ]; then
  echo "selena-askpass: SELENA_ASKPASS_SOCK 未设置" >&2
  exit 1
fi

nc_supports_unix() {
  command -v nc >/dev/null 2>&1 || return 1
  if command -v timeout >/dev/null 2>&1; then
    help="$(timeout 2 nc -h 2>&1)"
  else
    help="$(nc -h 2>&1)"
  fi
  case "$help" in
    *[Uu][Nn][Ii][Xx]*) return 0 ;;
    *) return 1 ;;
  esac
}

if nc_supports_unix; then
  exec nc -U "$SOCK" </dev/null
fi

if command -v socat >/dev/null 2>&1; then
  exec socat -u UNIX-CONNECT:"$SOCK" STDOUT
fi

if command -v python3 >/dev/null 2>&1; then
  exec python3 -c '
import os, socket, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(os.environ["SELENA_ASKPASS_SOCK"])
sys.stdout.buffer.write(s.recv(65536))
'
fi

echo "selena-askpass: 这台机器上没有 nc -U / socat / python3,找不到能连 Unix socket 的桥" >&2
exit 1
`

// `helperDir` 由调用方给:本机桌面传 `app.getPath('userData')`,node 侧(P2,VM 内)没有
// electron 可用,传它自己的数据目录。这个文件因此不 import `electron` ——
// node/serve.ts 那份"纯 Node、零 electron"的代码才能直接复用这整段逻辑,不必另抄一份。
export function ensureAskpassHelper(helperDir: string): string {
  const path = helperScriptPath(helperDir)
  // 按**内容**判,不按"在不在"判:脚本改过之后,老用户机器上那份得跟着换掉(2026-12-13 之前是
  // existsSync 守卫,他 Mac 上一直是 10-19 的初版)。原子写:tmp→rename 之后 path 上要么是旧的
  // 完整版、要么是新的完整版。mode 由下面那句 chmod 补(内容是固定脚本,不含秘密)。
  if (!writeFileIfChanged(path, ASKPASS_HELPER_SCRIPT)) throw new Error(`写不进 askpass 辅助脚本:${path}`)
  chmodSync(path, 0o700)
  return path
}

// Hardcoded `/tmp`, not `app.getPath('temp')`: on macOS that resolves to
// `/var/folders/<random>/T/`, and a Unix domain socket path is capped at 104 bytes
// (`sockaddr_un.sun_path`) — that prefix alone can eat ~50 of them. `/tmp` keeps this
// well clear of the limit regardless of machine.
function randomSockPath(): string {
  return join('/tmp', `selena-askpass-${randomBytes(12).toString('hex')}.sock`)
}

function noop(): void {}

export interface BeginAskpassSessionOptions {
  runId: string
  command: string
  signal: AbortSignal
  onPasswordNeeded: (attempt: number, maxAttempts: number) => Promise<string | null>
  /** 帮助脚本(`selena-askpass.sh`)落盘的目录。本机桌面传 `app.getPath('userData')`。 */
  helperDir: string
}

export interface AskpassSession {
  command: string
  dispose(): void
  /**
   * 这条命令里的 sudo 判出来在哪台机器上(`shared/sudo-target.ts`)。
   * 命令里压根没有 sudo 时缺席。调用方拿它填凭据卡的「发往哪里」。
   */
  target?: CredentialTarget
}

// Does nothing unless `command` has a `sudo` in command position (shared/sudo-target.ts
// `sudoCommandSites`) — a sudo that only appears inside quotes / a heredoc body is text, not
// an invocation, and the command passes through byte-for-byte. Same for doas.
export function beginAskpassSession(opts: BeginAskpassSessionOptions): AskpassSession {
  // 归属先判(它比命令位置宽:`ssh nas sudo x` 里的 sudo 是 ssh 的参数,不在本机命令位置上,
  // 但调用方要靠 target 知道"这是一条远端提权")。
  const target = sudoTargetOf(opts.command)
  if (!target) {
    return { command: opts.command, dispose: noop }
  }

  // ── 归属闸:**只有判定为本机的 sudo 才改写命令** ──────────────────────────────
  //
  // 这条通道的 socket 开在本机 `/tmp`。给一条 `ssh nas sudo reboot` 挂上它,结果是:
  // `SUDO_ASKPASS` 这个环境变量根本不会被 ssh 带到对端去,对端的 `sudo -A` 只会报
  // 「no askpass program specified」—— 比原来那句「a terminal is required」更难懂,
  // 而且把「这条通道够不着那台机器」伪装成了「配置坏了」。
  //
  // 所以判不准(`unknown`,含一条命令里 sudo 落在不同机器上的情况)也一律不改写。远端各有各的
  // 路:ssh 对端由调用方派给 sudo-askpass-ssh.ts(需求文档 §7.3),VM 里的会话由节点在 VM 上调本
  // 函数(§7.2),插件的远程启动器走插件自己的输入步骤(§7.5);`colima ssh` 没有覆盖,原样放行才诚实。
  if (target.scope !== 'local') {
    return { command: opts.command, dispose: noop, target }
  }

  // 同一个道理的第二道闸:命令自己带了 `env -i`,我们设的那两个环境变量在 sudo 启动前
  // 就被擦干净了,`sudo -A` 只会报「no askpass program specified」。详见 stripsEnvironment。
  if (stripsEnvironment(opts.command)) {
    return { command: opts.command, dispose: noop, target }
  }

  // 第三道:sudo 只出现在文本里(heredoc 正文、`-m "…"`、echo 的参数)—— 那不是一次提权,
  // 没东西可改,也不该开 socket。原样放行,一个字节不动(2026-12-13 之前这里会把文本改坏)。
  if (sudoCommandSites(opts.command).length === 0) {
    return { command: opts.command, dispose: noop }
  }

  const sockPath = randomSockPath()
  const helperPath = ensureAskpassHelper(opts.helperDir)
  const command = wrapSudoCommand(opts.command, sockPath, helperPath)

  let disposed = false
  let attempt = 0
  let server: Server | null = null
  let ttl: ReturnType<typeof setTimeout> | null = null

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    if (ttl) clearTimeout(ttl)
    if (server) {
      server.close()
      server = null
    }
    if (existsSync(sockPath)) {
      try {
        unlinkSync(sockPath)
      } catch {
        // socket file already gone — fine
      }
    }
    opts.signal.removeEventListener('abort', dispose)
  }

  const handleConnection = (socket: Socket): void => {
    attempt += 1
    if (attempt > MAX_ATTEMPTS) {
      socket.destroy()
      dispose()
      return
    }
    void opts
      .onPasswordNeeded(attempt, MAX_ATTEMPTS)
      .then((password) => {
        if (disposed) return
        if (password === null) {
          socket.destroy()
          dispose()
          return
        }
        socket.end(`${password}\n`)
        // sudo re-invokes the helper on a wrong password — keep listening for the next try.
      })
      .catch(() => {
        socket.destroy()
        dispose()
      })
  }

  // ⚠️ `allowHalfOpen: true` 不能省(2026-12-13 修,手机上两次 sudo 都秒败的根因)。
  //    sudo 调 askpass 时 helper 的 stdin 是 /dev/null,`nc -U` 一连上就读到 EOF、对 socket
  //    做**半关闭**(shutdown 写端,读端还开着等回答)。Node 默认 `allowHalfOpen: false` 收到
  //    对端 FIN 会**自动把整条连接关掉** —— nc 随即读到 EOF、空手退出,sudo 报
  //    「no password was provided」,而这时密码卡才刚弹出来。人答完后 `socket.end(pw)` 写进
  //    一条已关的连接:不抛、不报,审计照记 askpass-success。Mac 上真 sudo 实测:false 时
  //    0.05s 就失败、回答时 writable=false;true 时一直等到回答。
  server = createServer({ allowHalfOpen: true }, handleConnection)
  server.on('error', dispose)
  server.listen(sockPath)

  ttl = setTimeout(dispose, SESSION_TTL_MS)
  opts.signal.addEventListener('abort', dispose)

  return { command, dispose, target: localCredentialTarget() }
}
