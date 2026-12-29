// 「按环境变量名开一条输入通道」—— 插件的 `askpass.provider` 用的那一层(插件化方案 §4.6)。
//
// 机制和 sudo-askpass.ts(L 注入器)同构:本机 unix socket + 一个把 socket 管道到 stdout 的桥接
// helper 脚本,一次连接换一次答案。给命令套 `env <前缀>_SOCK=… <前缀>_HELPER=… sh -c '…'`,
// 命令里的脚本需要输入时执行 `$<前缀>_HELPER`,标准输出就是用户填的值(带换行);用户取消时什么也不
// 输出(退出码取决于 helper 用的是 nc / socat / python3 哪一个,socat 照样回 0,别拿它判)。**每个前缀一份 helper、一个变量名**:同一条命令同时挂了几条通道时各认各的 socket,不存在
// 后设的盖掉先设的那种撞车(sudo-askpass.ts 的 `SELENA_ASKPASS_SOCK` 不和任何一条共用,理由同)。
//
// 挂了但命令最终没问(常见:本地自动算出了验证码),这条通道就是个从没被连接过的空 socket,
// 代价约等于零 —— 所以「宁可多挂」。
import { randomBytes } from 'crypto'
import { existsSync, unlinkSync, chmodSync } from 'fs'
import { createServer, type Server, type Socket } from 'net'
import { join } from 'path'
import { writeFileIfChanged } from './store-file'

const DEFAULT_MAX_ATTEMPTS = 3
const SESSION_TTL_MS = 10 * 60 * 1000

/** 合法的通道前缀:大写字母开头,大写字母数字下划线,3~40 个字符。 */
export const ENV_ASKPASS_PREFIX_RE = /^[A-Z][A-Z0-9_]{2,39}$/

function escapeForSingleQuotes(s: string): string {
  return s.replace(/'/g, `'\\''`)
}

// 同 sudo-askpass.ts 的 /tmp 选址理由:AF_UNIX 的 sockaddr_un.sun_path 上限约 104 字节,
// `app.getPath('temp')` 在 macOS 上是 `/var/folders/<random>/T/`,前缀本身就能吃掉一半。
function randomSockPath(tag: string): string {
  return join('/tmp', `selena-${tag}-${randomBytes(12).toString('hex')}.sock`)
}

/**
 * helper 脚本正文。探测链和 sudo-askpass.ts 的 ASKPASS_HELPER_SCRIPT 一样(nc -U → socat → python3),
 * 唯一区别是读的环境变量名(桥不许碰自己的 stdin 也一样,理由在那边)。`name` 只用在报错前缀里,方便从 stderr 认出是哪一条通道。
 */
export function envAskpassHelperScript(prefix: string, name: string): string {
  const v = `${prefix}_SOCK`
  return `#!/bin/sh
SOCK="$${v}"
if [ -z "$SOCK" ]; then
  echo "${name}: ${v} 未设置" >&2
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
s.connect(os.environ["${v}"])
sys.stdout.buffer.write(s.recv(65536))
'
fi

echo "${name}: 这台机器上没有 nc -U / socat / python3,找不到能连 Unix socket 的桥" >&2
exit 1
`
}

/** 落盘 helper 脚本(幂等;按内容判,脚本改过之后老机器上那份跟着换)。`helperDir` 传 `app.getPath('userData')`。 */
export function ensureEnvAskpassHelper(helperDir: string, prefix: string, name: string): string {
  const path = join(helperDir, `${name}.sh`)
  writeFileIfChanged(path, envAskpassHelperScript(prefix, name))
  chmodSync(path, 0o700)
  return path
}

/** 给命令套一层 env 前缀,告诉命令里的脚本通道开在哪。不碰命令正文(sh -c 原样重放)。 */
export function wrapEnvAskpassCommand(command: string, prefix: string, sockPath: string, helperPath: string): string {
  const quoted = escapeForSingleQuotes(command)
  const quotedSock = `'${escapeForSingleQuotes(sockPath)}'`
  const quotedHelper = `'${escapeForSingleQuotes(helperPath)}'`
  return `env ${prefix}_SOCK=${quotedSock} ${prefix}_HELPER=${quotedHelper} sh -c '${quoted}'`
}

export interface BeginEnvAskpassSessionOptions {
  command: string
  signal: AbortSignal
  /** helper 脚本落盘的目录,传 `app.getPath('userData')`。 */
  helperDir: string
  /** 环境变量前缀(`<前缀>_SOCK` / `<前缀>_HELPER`),须合 {@link ENV_ASKPASS_PREFIX_RE}。 */
  prefix: string
  /** helper 脚本的文件名(不带 .sh),也是它 stderr 报错的前缀。 */
  helperName: string
  /** socket 文件名里的标记,排查 /tmp 里是谁留下的。 */
  sockTag: string
  maxAttempts?: number
  /** 拿值。返回 null = 用户取消,helper 什么也不输出。 */
  onNeeded: (attempt: number, maxAttempts: number) => Promise<string | null>
}

export interface EnvAskpassSession {
  command: string
  dispose(): void
}

export function beginEnvAskpassSession(opts: BeginEnvAskpassSessionOptions): EnvAskpassSession {
  if (!ENV_ASKPASS_PREFIX_RE.test(opts.prefix)) throw new Error(`输入通道前缀不合规:${opts.prefix}`)
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const sockPath = randomSockPath(opts.sockTag)
  const helperPath = ensureEnvAskpassHelper(opts.helperDir, opts.prefix, opts.helperName)
  const command = wrapEnvAskpassCommand(opts.command, opts.prefix, sockPath, helperPath)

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
    if (attempt > maxAttempts) {
      socket.destroy()
      dispose()
      return
    }
    void opts
      .onNeeded(attempt, maxAttempts)
      .then((value) => {
        if (disposed) return
        if (value === null) {
          socket.destroy()
          dispose()
          return
        }
        socket.end(`${value}\n`)
        // 继续监听:答错了脚本可以再连一次(sudo 那种会重问),直到 maxAttempts。
      })
      .catch(() => {
        socket.destroy()
        dispose()
      })
  }

  // `allowHalfOpen: true`:helper 的 `nc -U` 读到 stdin EOF 就半关闭,默认值会让 Node 跟着把
  // 整条连接关掉、值回不去。详见 sudo-askpass.ts 同一处的注释(Mac 上真 sudo 实测)。
  server = createServer({ allowHalfOpen: true }, handleConnection)
  server.on('error', dispose)
  server.listen(sockPath)

  ttl = setTimeout(dispose, SESSION_TTL_MS)
  opts.signal.addEventListener('abort', dispose)

  return { command, dispose }
}

/** 插件声明的一条输入步骤解析到这条命令上之后的样子(见 bash-policy.ts 的 askpassStepsFor)。 */
export interface AskpassStepBinding {
  env: string
  maxAttempts: number
}

/**
 * 把几条输入步骤依次套到命令上(链式:每条包住上一条的结果)。只加 env、不碰判定 —— 调用方必须在
 * 命令**已经被放行之后**才调它。返回最终命令;没有步骤时原样返回。
 */
export function attachAskpassSteps<S extends AskpassStepBinding>(
  steps: S[],
  o: { command: string; signal: AbortSignal; helperDir: string; onNeeded: (step: S, attempt: number, maxAttempts: number) => Promise<string | null> }
): string {
  let command = o.command
  for (const step of steps) {
    command = beginEnvAskpassSession({
      command,
      signal: o.signal,
      helperDir: o.helperDir,
      prefix: step.env,
      helperName: `selena-plugin-askpass-${step.env.toLowerCase()}`,
      sockTag: 'plugask',
      maxAttempts: step.maxAttempts,
      onNeeded: (attempt, max) => o.onNeeded(step, attempt, max)
    }).command
  }
  return command
}
