// SUDO_ASKPASS bridge —— S 注入器(场景 2 · Mac 到 VM / 场景 7 · ssh 对端)。
// sudo 发生在 **ssh 的对端**,不是本机。机制和 L(sudo-askpass.ts)同一个思路:`sudo -A`
// 调一个 helper 脚本要密码,helper 把一个 Unix socket 接到 stdout。不同只在于 socket
// 开在哪儿——这里用 `ssh -R` 把控制面这端的 socket 反向转发到对端,对端现写一份 helper
// 连那个转发过去的路径。
//
// socket 落到第三方机器上这件事,把 L 那套"同 UID 才连得上"的隐含信任前提直接撤销了——
// 任何能连上对端那个 socket 路径的进程都能等着要密码。所以这里比 L 多一道:**一次性 token**。
// helper 连上先发一行 token,控制面核对通过才回密码;核对不过当**可疑事件**上报给调用方
// (设计文档 §6.5),不静默丢弃,也绝不把
// token/密码本身塞进上报文本里。
//
// §10 拍板记录第 2 条:**识别规则只认 `ssh` / `slogin` 这类明确前缀,识别不出就不注入、
// 照今天的样子报错**——绝不把一条识别不确定的命令改写出去。
//
// ⚠️ `colima ssh -- sudo …`(场景 2 的另一半)today 不在这条路径里:colima 的 ssh 子命令
//    自己拼 ssh 调用,不给 CLI 留"塞一条额外 `-R` 选项"的口子,没有无风险的办法把反向转发
//    插进去。宁可老实留空(`sudoTargetOf` 判它是 `via: 'colima'`,本文件的网关只认
//    `via: 'ssh'`,两者不匹配 ⇒ 原样放行,和"识别不出"走的是同一条安全默认路径),
//    也不要假装覆盖了却在真用上翻车。
//
// 这个文件刻意**不 import electron**:和 sudo-askpass.ts 同一个理由,`appendAudit` 挂着
// `app.getPath`,拉进来就没法在 vitest 里直接跑;审计这件事交给调用方(`agent.ts`)来做。

import { randomBytes } from 'crypto'
import { existsSync, unlinkSync } from 'fs'
import { createServer, type Server, type Socket } from 'net'
import { createInterface } from 'readline'
import {
  addSudoAskpassFlag,
  basename,
  parseSshInvocation,
  sudoCommandSites,
  sudoTargetOf,
  tokenize,
  type CredentialTarget
} from '../shared/sudo-target'

const MAX_ATTEMPTS = 3
const SESSION_TTL_MS = 10 * 60 * 1000

function escapeForSingleQuotes(s: string): string {
  return s.replace(/'/g, `'\\''`)
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex')
}

function noop(): void {}

// 对端探测链和 L(sudo-askpass.ts)同一套 nc → socat → python3,多一步:连上先把 token
// 发过去,再读回一行当密码。都探不到就如实报错退出,不凑合用——理由和 L 那份文件头一样:
// 凑合用的后果是密码请求永远发不出去、调用方无声卡到超时。
//
// ⚠️ nc 这条分支依赖"stdin 到 EOF 之后 nc 仍然继续读 socket,直到对端关闭连接"这个行为——
//    netcat-openbsd(有 `-U` 的那种)是这样,但这件事没有在真机上针对各发行版逐一验证过。
//    最坏情况不是安全问题:控制面在回密码之前就已经校验过 token,nc 提前断开只会让 helper
//    拿不到密码、sudo 当成答错重试或失败——不会把密码发给一个没通过校验的连接。
//    python3 是读写分离实现的,不依赖这个行为。socat 也会在 stdin EOF 之后退出,默认只等 0.5s
//    (2026-12-29 实测:人还没答完它就走了),所以给 `-t 600`;对端一关连接它立刻退,不会真等满。
export function remoteHelperScript(): string {
  return `#!/bin/sh
SOCK="$SELENA_ASKPASS_SOCK"
TOKEN="$SELENA_ASKPASS_TOKEN"
if [ -z "$SOCK" ] || [ -z "$TOKEN" ]; then
  echo "selena-askpass: SELENA_ASKPASS_SOCK/SELENA_ASKPASS_TOKEN 未设置" >&2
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
  printf '%s\\n' "$TOKEN" | nc -U "$SOCK"
  exit $?
fi

if command -v socat >/dev/null 2>&1; then
  printf '%s\\n' "$TOKEN" | socat -t 600 STDIO UNIX-CONNECT:"$SOCK"
  exit $?
fi

if command -v python3 >/dev/null 2>&1; then
  exec python3 -c '
import os, socket, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(os.environ["SELENA_ASKPASS_SOCK"])
s.sendall((os.environ["SELENA_ASKPASS_TOKEN"] + "\\n").encode())
sys.stdout.buffer.write(s.recv(65536))
'
fi

echo "selena-askpass: 这台机器上没有 nc -U / socat / python3,找不到能连 Unix socket 的桥" >&2
exit 1
`
}

export interface WrapSshSudoCommandOptions {
  /** 控制面这端真正监听的 unix socket——`ssh -R` 的转发目的地。 */
  localSockPath: string
  /** 反向转发在对端落下的路径,helper 连的就是这个。 */
  remoteSockPath: string
  /** 一次性 token,§6.5 要求:socket 暴露在第三方机器上时必须有。 */
  token: string
  /** 对端现写的 helper 脚本原文(见 `remoteHelperScript`)。 */
  helperScript: string
}

/**
 * 把一条 `ssh … sudo …` 命令改写成:加一条 `-R` 反向转发 + 对端现写 helper + `sudo -A`。
 *
 * 只处理"整条命令就是一次 ssh 调用"这一种最常见形状——和 `sudoTargetOf` 判出 `via: 'ssh'`
 * 时假设的是同一种形状。识别不出就返回 `null`,调用方原样放行(§10 拍板记录第 2 条)。
 */
export function wrapSshSudoCommand(command: string, opts: WrapSshSudoCommandOptions): string | null {
  const tokens = tokenize(command)
  if (tokens.length === 0) return null
  const head = basename(tokens[0])
  if (head !== 'ssh' && head !== 'slogin') return null

  const inv = parseSshInvocation(tokens)
  if (!inv) return null

  // `ssh` 把 host 之后的 argv 按空格拼回去发给对端 shell——这里脱引号后 join 近似还原的
  // 正是对端真正收到的那段文本(`tokenize` 的文档有同一句话)。
  const remoteCommandRaw = inv.remoteTokens.join(' ')
  // 只改对端 shell 会当命令执行的 sudo(同 L 注入器,见 shared/sudo-target.ts 的 sudoCommandSites)。
  if (sudoCommandSites(remoteCommandRaw).length === 0) return null
  const remoteWithDashA = addSudoAskpassFlag(remoteCommandRaw)

  const helperB64 = Buffer.from(opts.helperScript, 'utf8').toString('base64')
  const remoteHelperPath = `/tmp/selena-askpass-${randomHex(6)}.sh`

  // 这一整段最终要原样递给对端 shell 执行,和 L 注入器 `wrapSudoCommand` 的
  // `sh -c '<command>'` 同一个做法:整段当**一个** argv 元素交给 ssh。里面那些单引号
  // (helper 路径、env 值)是写给对端 shell 看的语法,不是这一层转义要处理的对象——
  // 只有 `remoteWithDashA`(用户原始命令,可能带任何字符)需要在这一层内部单独转义一次。
  const remoteSetup =
    `printf '%s' '${helperB64}' | base64 -d > '${remoteHelperPath}' && chmod 700 '${remoteHelperPath}'` +
    ` && SELENA_ASKPASS_SOCK='${opts.remoteSockPath}' SELENA_ASKPASS_TOKEN='${opts.token}'` +
    ` SUDO_ASKPASS='${remoteHelperPath}' sh -c '${escapeForSingleQuotes(remoteWithDashA)}'` +
    `; rc=$?; rm -f '${remoteHelperPath}'; exit $rc`

  const prefix = [tokens[0], ...inv.optionTokens].join(' ')
  const userHostToken = inv.user ? `${inv.user}@${inv.host}` : inv.host

  return (
    `${prefix} -o StreamLocalBindUnlink=yes -o ExitOnForwardFailure=yes` +
    ` -R ${opts.remoteSockPath}:${opts.localSockPath} ${userHostToken}` +
    ` '${escapeForSingleQuotes(remoteSetup)}'`
  )
}

export interface BeginSshAskpassSessionOptions {
  runId: string
  command: string
  signal: AbortSignal
  onPasswordNeeded: (attempt: number, maxAttempts: number) => Promise<string | null>
  /**
   * token 核对失败时上报——对端把 socket 连上了,但报不出对的 token。§6.5 要求当**可疑事件**
   * 记审计,不能静默丢弃。回调只给人话摘要,绝不传 token/密码本身。
   */
  onSuspiciousConnection?: (reason: string) => void
}

export interface SshAskpassSession {
  command: string
  dispose(): void
  /** 这条命令里的 sudo 判出来在哪台机器上(`shared/sudo-target.ts`)。没有 sudo 时缺席。 */
  target?: CredentialTarget
}

// 只在 `sudoTargetOf` 判定为「ssh 对端 sudo」时才改写命令;本机/VM 内/中转脚本/判不准
// 都原样放行,归属判定是唯一入口,和 L 注入器的归属闸(sudo-askpass.ts 的那道)同一个结构。
export function beginSshAskpassSession(opts: BeginSshAskpassSessionOptions): SshAskpassSession {
  const target = sudoTargetOf(opts.command)
  if (!target || target.scope !== 'remote' || target.via !== 'ssh') {
    return { command: opts.command, dispose: noop, ...(target ? { target } : {}) }
  }

  const localSockPath = `/tmp/selena-askpass-${randomHex(12)}.sock`
  const remoteSockPath = `/tmp/sel-${randomHex(12)}.sock`
  const token = randomHex(16)

  const rewritten = wrapSshSudoCommand(opts.command, {
    localSockPath,
    remoteSockPath,
    token,
    helperScript: remoteHelperScript()
  })
  if (rewritten === null) {
    // 归属判定认出了"ssh 对端",但改写逻辑的形状假设没对上(比如选项表漏了一种写法)——
    // 原样放行,不猜。和 §10 拍板记录第 2 条同一个默认方向。
    return { command: opts.command, dispose: noop, target }
  }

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
    if (existsSync(localSockPath)) {
      try {
        unlinkSync(localSockPath)
      } catch {
        // socket file already gone — fine
      }
    }
    opts.signal.removeEventListener('abort', dispose)
  }

  const handleConnection = (socket: Socket): void => {
    const rl = createInterface({ input: socket })
    rl.once('line', (line) => {
      rl.close()
      if (line !== token) {
        opts.onSuspiciousConnection?.('S 注入器:收到一个 token 对不上的连接')
        socket.destroy()
        dispose()
        return
      }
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
          // sudo 答错会让对端 helper 再连一次——继续听下一轮,同 L 注入器。
        })
        .catch(() => {
          socket.destroy()
          dispose()
        })
    })
  }

  // `allowHalfOpen: true`:对端 `printf token | nc -U` 发完 token 就半关闭,默认值会让 Node
  // 跟着把整条连接关掉、密码回不去。详见 sudo-askpass.ts 同一处的注释(Mac 上真 sudo 实测)。
  server = createServer({ allowHalfOpen: true }, handleConnection)
  server.on('error', dispose)
  server.listen(localSockPath)

  ttl = setTimeout(dispose, SESSION_TTL_MS)
  opts.signal.addEventListener('abort', dispose)

  return { command: rewritten, dispose, target }
}
