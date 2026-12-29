// 密钥句柄的保险箱 —— MAIN PROCESS ONLY(设计文档)。
//
// 按 tabId 分桶的内存表 + 每个桶一个 unix socket(给 CLAUDE_ENV_FILE 那段脚本现取值)+
// 三个接进 SDK 会话的钩子(PreToolUse 换值 / PostToolUse 脱敏 / canUseTool 外层)。
//
// 刻意**不 import electron**:「记住」那一半的加密存储由调用方注入(`RememberedStore`,真实现在
// secret-vault-store.ts),这样整份逻辑能在 vitest 里直接跑。
//
// ⚠️ 明文只活在三个地方:桶里的 Map、socket 回包的那一次写、PreToolUse 回给 SDK 的 updatedInput。
//    不打印、不进审计、不进任何 event。审计只记「谁、什么时候、哪个名字、给没给」。
//
// ★ 作用范围是**逐次调用**(2026-11-20 改):只有引用了密钥的那一次工具调用才注入、才遮,
//   别的调用一个字不动。原来是"tab 持有密钥 ⇒ 每条 Bash 注入全部、每个输出全量替换",
//   值恰好是路径的一段时(把 LDAP 用户名登记成密钥)整段对话里的 `/Users/<名字>/…`
//   全被遮成 `«secret:…»`,文件链接一条都点不开。「一次调用用了 X」的判据:
//     · Bash 命令文本里写了 `$SELENA_SECRET_X` —— 只有这样才**注入**值;
//     · 其它工具参数里写了 `{{secret:X}}`;
//     · 碰到了**写过 X 的文件**(Write/Edit 带占位符写的、Bash 带引用重定向写的)——
//       这种只遮、不注入,而且只遮内容:这次调用涉及的路径原样保留(redactText 的 keep)。

import { createHash, randomBytes } from 'crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from 'fs'
import { createServer, type Server } from 'http'
import { basename, isAbsolute, join, resolve } from 'path'
import type { CanUseTool, HookCallbackMatcher, HookEvent, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk'
import {
  MAX_SECRET_LEN,
  SECRET_ENV_PREFIX,
  normalizeSecretName,
  placeholdersIn,
  redactDeep,
  redactRules,
  sortKeep,
  substituteDeep,
  unsubstituteDeep,
  type RedactRule
} from '../shared/secret-handles'
import { writeFileAtomic } from './store-file'

/** 「记住」的那一份:按名字全局可用,加密落盘。 */
export interface RememberedStore {
  get(name: string): string | null
  set(name: string, value: string): boolean
  delete(name: string): void
  list(): string[]
}

/** 两个保留名:它们是通道本身的环境变量,不能被当成密钥名。 */
const RESERVED = new Set(['SOCK', 'NAMES'])

export function validSecretName(raw: unknown): string | null {
  const n = normalizeSecretName(raw)
  return n && !RESERVED.has(n) ? n : null
}

/** 值里不许有 \x00-\x08 这类控制字符(\t \n \r 除外):socket 回包和 awk 规则串用 \x01/\x02 分隔。 */
export function validSecretValue(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_SECRET_LEN) return null
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(raw)) return null
  return raw
}

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * socket 回包:env 脚本 `eval` 的那段文本。导出的只有值本身和名字表,规则串是 shell 局部变量。
 * `keep`(原样保留的路径)以 `\x03<路径>` 的形态混进规则串,awk 那边按首字节分开。
 * 没有要遮的就不出规则串 —— 脚本据此不挂过滤器。
 */
export function envExportText(
  entries: ReadonlyArray<readonly [string, string]>,
  rules: readonly RedactRule[],
  keep: readonly string[] = []
): string {
  const lines = entries.map(([n, v]) => `export ${SECRET_ENV_PREFIX}${n}=${shq(v)}`)
  lines.push(`export ${SECRET_ENV_PREFIX}NAMES=${shq(entries.map(([n]) => n).join(' '))}`)
  if (rules.length > 0) {
    // eslint-disable-next-line no-control-regex
    const keeps = sortKeep(keep).filter((k) => !/[\x00-\x08]/.test(k))
    const parts = [...keeps.map((k) => `\x03${k}`), ...rules.map((r) => `${r.needle}\x01${r.mark}`)]
    lines.push(`__selena_rules=${shq(parts.join('\x02'))}`)
  }
  return `${lines.join('\n')}\n`
}

// CLI 每条 Bash 之前都会先跑这段(CLAUDE_ENV_FILE,2026-11-09 实测 SDK 模式下生效)。
// 两段:① 向主进程要这个会话当前的密钥;② 有密钥就把这条命令的 stdout/stderr 各接一个
// fifo + awk 字面替换,EXIT trap 等 awk 冲刷完再退。
//
// ② 不能省:Bash 非零退出走的是 PostToolUseFailure,那个 hook **改不了输出**,明文会原样进模型
// (实测 `echo "v=$X"; exit 3`)。shell 内过滤发生在 CLI 拿到输出之前,退出码、stdout/stderr
// 分离、cwd 持久化都不受影响(实测 bash;zsh 用的是同一组 POSIX 构造)。
//
// 没有密钥时 socket 不存在,第一行 `[ -S ]` 就判掉 —— 不起 curl、不挂过滤器,零开销。
// 有密钥、但这一刻没有「引用了它的 Bash」在等着跑时,回包是空的 —— 同样不注入、不挂过滤器。
//
// awk 里的 `\\003…` 段是「原样保留的路径」:先换成 \\003 + n 个 \\005 + \\004 的哨兵,替换完再换回来
// (同 shared/secret-handles.ts 的 redactText;值里不可能有这几个控制字符,needle 跨不过哨兵)。
//
// 过滤那一段(SECRET_FILTER_BLOCK)Codex 也用:codex/codex-secrets.ts 的脚本是「从一次性文件取值」+ 同一段过滤。
// 挂上了过滤器的标志是 `$__selena_po` 非空(Codex 那份据此 fail-closed)。
export const SECRET_FILTER_BLOCK = `if [ -n "\${__selena_rules:-}" ]; then
  __selena_rd="$(mktemp -d "\${TMPDIR:-/tmp}/selena-rd.XXXXXX")" && mkfifo "$__selena_rd/o" "$__selena_rd/e" && {
    __selena_awk='function rp(l,v,m,  o,p){o="";while((p=index(l,v))>0){o=o substr(l,1,p-1) m;l=substr(l,p+length(v))}return o l}
BEGIN{n=split(ENVIRON["__SELENA_RULES"],R,"\\002");k=0;q=0;for(i=1;i<=n;i++){if(substr(R[i],1,1)=="\\003"){if(length(R[i])>1){q++;K[q]=substr(R[i],2);P[q]="\\003";for(j=0;j<q;j++)P[q]=P[q] "\\005";P[q]=P[q] "\\004"}continue}p=index(R[i],"\\001");if(p>1){k++;S[k]=substr(R[i],1,p-1);M[k]=substr(R[i],p+1)}}}
{l=$0;for(i=1;i<=q;i++)if(index(l,K[i]))l=rp(l,K[i],P[i]);for(i=1;i<=k;i++)if(index(l,S[i]))l=rp(l,S[i],M[i]);for(i=1;i<=q;i++)if(index(l,P[i]))l=rp(l,P[i],K[i]);print l;fflush()}'
    __SELENA_RULES="$__selena_rules" awk "$__selena_awk" <"$__selena_rd/o" & __selena_po=$!
    __SELENA_RULES="$__selena_rules" awk "$__selena_awk" <"$__selena_rd/e" >&2 & __selena_pe=$!
    exec 3>&1 4>&2 1>"$__selena_rd/o" 2>"$__selena_rd/e"
    trap 'exec 1>&3 2>&4 3>&- 4>&-; wait $__selena_po $__selena_pe 2>/dev/null; rm -rf "$__selena_rd"' EXIT
  }
  unset __selena_rules __selena_awk
fi
`

export const SECRET_ENV_SCRIPT = `# Selena 密钥句柄 —— 设计文档。Claude Code 每条 Bash 前先跑这段。
if [ -n "\${SELENA_SECRET_SOCK:-}" ] && [ -S "$SELENA_SECRET_SOCK" ] && command -v curl >/dev/null 2>&1; then
  __selena_env="$(curl -sf --max-time 3 --unix-socket "$SELENA_SECRET_SOCK" http://selena/env 2>/dev/null)" && eval "$__selena_env"
  unset __selena_env
fi
${SECRET_FILTER_BLOCK}`

export function ensureSecretEnvScript(dir: string): string {
  const path = join(dir, 'selena-secret-env.sh')
  // 内容固定、不含秘密;每次启动覆盖一遍,脚本升级后旧文件不会残留。
  if (!writeFileAtomic(path, SECRET_ENV_SCRIPT)) throw new Error(`写不进密钥 env 脚本:${path}`)
  chmodSync(path, 0o600)
  return path
}

export interface SecretVaultOptions {
  remembered: RememberedStore
  /** socket 所在目录。默认 `/tmp/selena-sv-<uid>`(0700)。测试可以给一个临时目录。 */
  sockDir?: string
}

/** 一次工具调用用到了哪些密钥、哪些路径要原样保留。 */
export interface CallUse {
  names: string[]
  keep: string[]
}

/** 一条已过 PreToolUse、还没跑完的 Bash:socket 回包按这些的并集给。 */
interface Armed {
  inject: string[]
  mask: string[]
  keep: string[]
  at: number
}

interface Bucket {
  values: Map<string, string>
  server: Server | null
  /** toolUseId → 这次调用的用量。PostToolUse / 界面那层脱敏按它遮,不全量遮。 */
  uses: Map<string, CallUse>
  /** toolUseId → 模型写的原始入参(带 `{{secret:X}}`),权限卡显示它,不显示换过值的那份。 */
  orig: Map<string, unknown>
  /** toolUseId → 待执行的 Bash。 */
  armed: Map<string, Armed>
  /** 写过密钥的文件:写的时候用的那个路径串 → 名字。 */
  files: Map<string, Set<string>>
}

/** uses/orig/files 的上限 —— 长会话里几千次调用,只留最近的。 */
const CALL_CAP = 1000
const FILE_CAP = 200
/** 兜底:PostToolUse 没来(被打断)时 arm 最多活多久。回合结束(`settle`)也会清。 */
const ARM_TTL_MS = 30 * 60_000

function capPut<K, V>(m: Map<K, V>, k: K, v: V, cap: number): void {
  m.delete(k)
  m.set(k, v)
  while (m.size > cap) m.delete(m.keys().next().value as K)
}

export interface SecretVault {
  /** 这个 tab 的会话要设的环境变量(建会话时并进 SDK env)。 */
  envFor(tabId: string, envScriptPath: string): Record<string, string>
  /** 返回值只对 `remember` 有意义:记没记住(加密不可用时落不了盘,会话桶照样放进去了)。 */
  put(tabId: string, name: string, value: string, opts?: { remember?: boolean }): boolean
  get(tabId: string, name: string): string | undefined
  has(tabId: string, name: string): boolean
  /** 把一份「记住」的密钥拷进这个 tab 的桶里。没有这份就返回 false。 */
  activateRemembered(tabId: string, name: string): boolean
  names(tabId: string): string[]
  entries(tabId: string): Array<[string, string]>
  /** 只对这几个名字的替换规则(名字不在桶里的忽略)。 */
  rulesFor(tabId: string, names: readonly string[]): RedactRule[]
  /** 记下一次调用的用量;`orig` = 模型写的原始入参(换过值的调用才有)。 */
  noteCall(tabId: string, toolUseId: string, use: CallUse, orig?: unknown): void
  callUse(tabId: string, toolUseId: string): CallUse | undefined
  /** 取走(并删掉)原始入参。 */
  takeOriginal(tabId: string, toolUseId: string): unknown
  /** 一条 Bash 过了 PreToolUse:接下来那次 socket 取值按它给。 */
  arm(tabId: string, toolUseId: string, a: { inject: string[]; mask: string[]; keep: string[] }): void
  disarm(tabId: string, toolUseId: string): void
  /** 回合结束:清掉所有 arm(被打断、被拒的 Bash 收不到 PostToolUse)。 */
  settle(tabId: string): void
  /** 这个文件被写进了这些密钥。 */
  noteSecretFile(tabId: string, path: string, names: readonly string[]): void
  secretFiles(tabId: string): Array<[string, string[]]>
  clear(tabId: string): void
  clearAll(): void
  listRemembered(): string[]
  forgetRemembered(name: string): void
  sockPathFor(tabId: string): string
}

const BOOT_NONCE = randomBytes(8).toString('hex')

export function defaultSockDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return join('/tmp', `selena-sv-${uid}`)
}

/**
 * socket 目录必须是**自己的、0700 的真目录** —— 不是的话(别人抢先建了同名目录、是个符号链接)
 * 就不起 server:env 脚本取不到值,命令里的 $SELENA_SECRET_X 是空的,比把密码交给一个别人能连
 * 的 socket 强。
 */
export function ensurePrivateDir(dir: string): boolean {
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return false
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false
    if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    return (lstatSync(dir).mode & 0o077) === 0
  } catch {
    return false
  }
}

export function createSecretVault(opts: SecretVaultOptions): SecretVault {
  const buckets = new Map<string, Bucket>()
  const sockDir = opts.sockDir ?? defaultSockDir()

  const sockPathFor = (tabId: string): string =>
    join(sockDir, `${createHash('sha256').update(`${BOOT_NONCE}:${tabId}`).digest('hex').slice(0, 16)}.sock`)

  const bucket = (tabId: string): Bucket => {
    let b = buckets.get(tabId)
    if (!b) {
      b = { values: new Map(), server: null, uses: new Map(), orig: new Map(), armed: new Map(), files: new Map() }
      buckets.set(tabId, b)
    }
    return b
  }

  const entriesOf = (b: Bucket | undefined): Array<[string, string]> => (b ? [...b.values] : [])

  const ensureServer = (tabId: string, b: Bucket): void => {
    if (b.server || !ensurePrivateDir(sockDir)) return
    const path = sockPathFor(tabId)
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      return
    }
    const server = createServer((req, res) => {
      if (req.method !== 'GET' || req.url !== '/env') {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(armedEnvText(buckets.get(tabId)))
    })
    server.on('error', () => closeServer(tabId, b))
    server.listen(path, () => {
      try {
        chmodSync(path, 0o600)
      } catch {
        /* 目录已经是 0700,socket 本身的 mode 只是第二道 */
      }
    })
    b.server = server
  }

  const closeServer = (tabId: string, b: Bucket): void => {
    if (!b.server) return
    b.server.close()
    b.server = null
    const path = sockPathFor(tabId)
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      /* 已经没了 */
    }
  }

  const rulesOf = (b: Bucket | undefined, names: readonly string[]): RedactRule[] => {
    if (!b || names.length === 0) return []
    return redactRules(names.flatMap((n) => (b.values.has(n) ? [[n, b.values.get(n)!] as const] : [])))
  }

  /**
   * socket 回包 = 此刻所有「已过 PreToolUse、还没跑完」的 Bash 的并集。
   *
   * ⚠️ env 脚本那一下取值时分不清自己是哪一条 Bash(CLI 不把 tool_use_id 交给它),所以同一批
   *    并行的 Bash 里,没引用密钥的那几条也会拿到同批引用了的值和过滤器 —— 只多不少,
   *    多出来的只在同一批并行里发生。没有 arm 时回空串:不注入、不挂过滤器。
   */
  const armedEnvText = (b: Bucket | undefined): string => {
    if (!b || b.values.size === 0) return ''
    const now = Date.now()
    for (const [id, a] of b.armed) if (now - a.at > ARM_TTL_MS) b.armed.delete(id)
    if (b.armed.size === 0) return ''
    const inject = new Set<string>()
    const mask = new Set<string>()
    const keep: string[] = []
    for (const a of b.armed.values()) {
      a.inject.forEach((n) => inject.add(n))
      a.mask.forEach((n) => mask.add(n))
      keep.push(...a.keep)
    }
    const entries = [...inject].flatMap((n) => (b.values.has(n) ? [[n, b.values.get(n)!] as [string, string]] : []))
    const rules = rulesOf(b, [...mask])
    if (entries.length === 0 && rules.length === 0) return ''
    return envExportText(entries, rules, keep)
  }

  const put = (tabId: string, name: string, value: string, o: { remember?: boolean } = {}): boolean => {
    const b = bucket(tabId)
    b.values.set(name, value)
    const kept = o.remember ? opts.remembered.set(name, value) : false
    ensureServer(tabId, b)
    return kept
  }

  const clear = (tabId: string): void => {
    const b = buckets.get(tabId)
    if (!b) return
    b.values.clear()
    closeServer(tabId, b)
    buckets.delete(tabId)
  }

  return {
    envFor: (tabId, envScriptPath) => ({ CLAUDE_ENV_FILE: envScriptPath, SELENA_SECRET_SOCK: sockPathFor(tabId) }),
    put,
    get: (tabId, name) => buckets.get(tabId)?.values.get(name),
    has: (tabId, name) => buckets.get(tabId)?.values.has(name) ?? false,
    activateRemembered(tabId, name) {
      const v = opts.remembered.get(name)
      if (v === null) return false
      put(tabId, name, v)
      return true
    },
    names: (tabId) => [...(buckets.get(tabId)?.values.keys() ?? [])],
    entries: (tabId) => entriesOf(buckets.get(tabId)),
    rulesFor: (tabId, names) => rulesOf(buckets.get(tabId), names),
    noteCall(tabId, toolUseId, use, orig) {
      const b = bucket(tabId)
      capPut(b.uses, toolUseId, use, CALL_CAP)
      if (orig !== undefined) capPut(b.orig, toolUseId, orig, CALL_CAP)
    },
    callUse: (tabId, toolUseId) => buckets.get(tabId)?.uses.get(toolUseId),
    takeOriginal(tabId, toolUseId) {
      const b = buckets.get(tabId)
      const v = b?.orig.get(toolUseId)
      b?.orig.delete(toolUseId)
      return v
    },
    arm(tabId, toolUseId, a) {
      bucket(tabId).armed.set(toolUseId, { ...a, at: Date.now() })
    },
    disarm: (tabId, toolUseId) => void buckets.get(tabId)?.armed.delete(toolUseId),
    settle: (tabId) => void buckets.get(tabId)?.armed.clear(),
    noteSecretFile(tabId, path, names) {
      if (!path || names.length === 0) return
      const b = bucket(tabId)
      const s = new Set([...(b.files.get(path) ?? []), ...names])
      capPut(b.files, path, s, FILE_CAP)
    },
    secretFiles: (tabId) => [...(buckets.get(tabId)?.files ?? [])].map(([p, s]) => [p, [...s]]),
    clear,
    clearAll() {
      for (const tabId of [...buckets.keys()]) clear(tabId)
    },
    listRemembered: () => opts.remembered.list(),
    forgetRemembered: (name) => opts.remembered.delete(name),
    sockPathFor
  }
}

// ── 接进 SDK 会话的三个钩子 ──────────────────────────────────────────────────────

const BASH_ENV_REF_RE = /\bSELENA_SECRET_([A-Z][A-Z0-9_]*)/g

/** Bash 命令里引用了哪些 `$SELENA_SECRET_X`(去掉两个保留名)。 */
export function bashSecretRefs(command: string): string[] {
  const out = new Set<string>()
  for (const m of command.matchAll(BASH_ENV_REF_RE)) if (!RESERVED.has(m[1])) out.add(m[1])
  return [...out]
}

export const REQUEST_HINT = '先调用 mcp__selena__request_secret 让用户在 Selena 里填,再重试这一步。'

// ── 「这次调用用了哪些密钥」的判据(纯函数,单测直接测) ───────────────────────────────

/** 工具入参里当作「路径」的那几个顶层字段。它们原样保留、也用来判断碰没碰到写过密钥的文件。 */
const PATH_FIELDS = ['file_path', 'notebook_path', 'path'] as const
/** 会**写**文件的字段:带占位符写进去,这个文件就记成「写过密钥」。 */
const WRITE_FIELDS = ['file_path', 'notebook_path'] as const

const fieldStrings = (input: unknown, fields: readonly string[]): string[] => {
  if (!input || typeof input !== 'object') return []
  const o = input as Record<string, unknown>
  return fields.flatMap((f) => (typeof o[f] === 'string' && o[f] ? [o[f] as string] : []))
}

/** 入参里的路径(顶层 file_path / notebook_path / path)。 */
export function inputPaths(input: unknown): string[] {
  return fieldStrings(input, PATH_FIELDS)
}

const REDIRECT_RE = /(?:^|[^0-9&<>])>>?\s*(['"]?)([^\s'";&|<>()]+)\1/g
const TEE_RE = /\btee\s+(?:(?:-a|--append)\s+)*(['"]?)([^\s'";&|<>()-][^\s'";&|<>()]*)\1/g

/**
 * Bash 命令把输出写到了哪些文件(`> f`、`>> f`、`tee [-a] f`)。尽力而为的文本解析:
 * `2>&1`、`/dev/*` 不算;`cp` / `mv` / 脚本内部写的认不出来(设计文档 §4 如实写了)。
 */
export function redirectTargets(command: string): string[] {
  const out = new Set<string>()
  for (const re of [REDIRECT_RE, TEE_RE]) {
    for (const m of command.matchAll(re)) {
      const p = m[2]
      if (p && !p.startsWith('&') && !p.startsWith('/dev/')) out.add(p)
    }
  }
  return [...out]
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 这条 Bash 碰没碰到这个文件:命令里出现了完整路径,或者以独立词出现了它的文件名
 * (`cat .env` 对上 `/abs/proj/.env` —— Bash 的 cwd 跨命令延续,主进程不知道它此刻在哪)。
 * 宁可多认:多认的代价只是这条输出里同一个值被遮,少认就是明文进模型。
 */
function bashTouchesFile(command: string, path: string): boolean {
  if (command.includes(path)) return true
  const base = basename(path)
  if (!base || base === '.' || base === '/') return false
  return new RegExp(`(^|[\\s'"=/<>|;&(:])${escapeRe(base)}($|[\\s'"<>|;&):])`).test(command)
}

/** 非 Bash 工具碰没碰到这个文件:入参路径就是它,或者是它的上级目录(Grep 一个目录)。 */
function inputTouchesFile(paths: readonly string[], file: string): boolean {
  const f = isAbsolute(file) ? resolve(file) : file
  return paths.some((p) => {
    if (!isAbsolute(f)) return basename(p) === basename(f)
    const d = p.replace(/\/+$/, '')
    return f === p || f === d || f.startsWith(`${d}/`)
  })
}

export interface CallAnalysis {
  /** Bash 命令里引用了的名字(只有这些会被**注入**)。 */
  refs: string[]
  /** 参数里的 `{{secret:X}}`。 */
  placeholders: string[]
  /** 碰到的写过密钥的文件及其名字。 */
  touched: Array<[string, string[]]>
  /** 这次调用把密钥写进了哪些文件。 */
  writes: string[]
  /** 原样保留的路径。 */
  keep: string[]
}

/**
 * 一次工具调用的用量分析。`files` = 这个 tab 记下的「写过密钥的文件」;`cwd` 给相对路径和
 * 不带 path 的 Grep 兜底(会话的工作目录)。
 */
export function analyzeCall(toolName: string, input: unknown, files: ReadonlyArray<readonly [string, readonly string[]]>, cwd?: string): CallAnalysis {
  if (toolName === 'Bash') {
    const command = (input as { command?: unknown } | null)?.command
    if (typeof command !== 'string') return { refs: [], placeholders: [], touched: [], writes: [], keep: [] }
    const refs = bashSecretRefs(command)
    const targets = refs.length > 0 ? redirectTargets(command) : []
    const touched = files.filter(([p]) => bashTouchesFile(command, p)).map(([p, n]) => [p, [...n]] as [string, string[]])
    return { refs, placeholders: [], touched, writes: targets, keep: [...touched.map(([p]) => p), ...targets] }
  }
  const placeholders = placeholdersIn(JSON.stringify(input ?? null))
  let paths = inputPaths(input).map((p) => (cwd && !isAbsolute(p) ? resolve(cwd, p) : p))
  if (paths.length === 0 && toolName === 'Grep' && cwd) paths = [cwd]
  const touched = files.filter(([p]) => inputTouchesFile(paths, p)).map(([p, n]) => [p, [...n]] as [string, string[]])
  const writes = placeholders.length > 0 ? fieldStrings(input, WRITE_FIELDS) : []
  return { refs: [], placeholders, touched, writes, keep: [...inputPaths(input), ...paths, ...touched.map(([p]) => p)] }
}

export const namesOf = (a: CallAnalysis): string[] => [...new Set([...a.refs, ...a.placeholders, ...a.touched.flatMap(([, n]) => n)])]

// ── 接进 SDK 会话的钩子 ───────────────────────────────────────────────────────────

/**
 * PreToolUse:① 参数里的 `{{secret:X}}` 换成明文(jsonl 存的是模型写的原文,2026-11-09 实测);
 * ② Bash 里引用了还没提供的 `$SELENA_SECRET_X` —— 有「记住」的就当场激活,没有就拒掉并说清怎么补;
 * ③ 记下这次调用的用量(PostToolUse / 界面那层按它遮),Bash 再 arm 一下(socket 按它给值);
 * ④ 把密钥写进文件的,记下那个文件(之后读它也遮)。
 * Bash 不做 `{{secret:X}}` 文本替换:明文落进命令文本会被引号/`$` 改写语义,还会出现在 `ps` 里。
 *
 * PostToolUse:只遮**这次调用**用到的名字,这次涉及的路径原样保留。
 * PostToolUseFailure:改不了输出(那条靠 shell 里的过滤器),只解除 arm。
 */
export function secretHooks(tabId: string, vault: SecretVault, cwd?: string): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const deny = (reason: string): HookJSONOutput => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason }
  })
  const lookup = (name: string): string | undefined =>
    vault.get(tabId, name) ?? (vault.activateRemembered(tabId, name) ? vault.get(tabId, name) : undefined)
  // CLI 总会给 tool_use_id;万一没有,给一个一次性的键 —— 那条 arm 靠回合结束的 settle 清。
  let anon = 0
  const idOf = (i: { tool_use_id?: unknown }): string => (typeof i.tool_use_id === 'string' && i.tool_use_id ? i.tool_use_id : `anon-${++anon}`)

  const pre = async (input: unknown): Promise<HookJSONOutput> => {
    const i = input as { hook_event_name?: string; tool_name?: string; tool_input?: unknown; tool_use_id?: unknown }
    if (i.hook_event_name !== 'PreToolUse') return {}
    const toolName = i.tool_name ?? ''
    if (toolName === 'Bash') {
      const command = (i.tool_input as { command?: unknown } | null)?.command
      if (typeof command !== 'string') return {}
      if (placeholdersIn(command).length > 0) {
        const n = placeholdersIn(command)[0]
        return deny(`Bash 命令里不要写 {{secret:${n}}},改成 "$${SECRET_ENV_PREFIX}${n}"(加双引号)—— 值由 Selena 在执行时注入环境变量。`)
      }
      const missing = bashSecretRefs(command).filter((n) => lookup(n) === undefined)
      if (missing.length > 0) return deny(`密钥 ${missing.join('、')} 还没有提供。${REQUEST_HINT}`)
    }
    // 桶是空的(这个 tab 从没给过密钥、也没激活过记住的)⇒ 后面全是空转,早退。
    if (vault.names(tabId).length === 0 && !JSON.stringify(i.tool_input ?? null).includes('{{secret:')) return {}
    const a = analyzeCall(toolName, i.tool_input, vault.secretFiles(tabId), cwd)
    let updated: unknown
    if (a.placeholders.length > 0) {
      const { value, missing } = substituteDeep(i.tool_input, lookup)
      if (missing.length > 0) return deny(`密钥 ${missing.join('、')} 还没有提供。${REQUEST_HINT}`)
      updated = value
    }
    const names = namesOf(a)
    if (names.length === 0) return {}
    const id = idOf(i)
    const writtenNames = toolName === 'Bash' ? a.refs : a.placeholders
    for (const w of a.writes) vault.noteSecretFile(tabId, cwd && !isAbsolute(w) && toolName !== 'Bash' ? resolve(cwd, w) : w, writtenNames)
    vault.noteCall(tabId, id, { names, keep: a.keep }, updated !== undefined ? i.tool_input : undefined)
    if (toolName === 'Bash') vault.arm(tabId, id, { inject: a.refs, mask: names, keep: a.keep })
    return updated !== undefined
      ? { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: updated as Record<string, unknown> } }
      : {}
  }

  const post = async (input: unknown): Promise<HookJSONOutput> => {
    const i = input as { hook_event_name?: string; tool_name?: string; tool_response?: unknown; tool_use_id?: unknown }
    if (i.hook_event_name !== 'PostToolUse') return {}
    if (typeof i.tool_use_id !== 'string') return {}
    if (i.tool_name === 'Bash') vault.disarm(tabId, i.tool_use_id)
    const use = vault.callUse(tabId, i.tool_use_id)
    if (!use) return {}
    const out = redactDeep(i.tool_response, vault.rulesFor(tabId, use.names), use.keep)
    if (out === i.tool_response) return {}
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: out } }
  }

  const failed = async (input: unknown): Promise<HookJSONOutput> => {
    const i = input as { hook_event_name?: string; tool_use_id?: unknown }
    if (i.hook_event_name === 'PostToolUseFailure' && typeof i.tool_use_id === 'string') vault.disarm(tabId, i.tool_use_id)
    return {}
  }

  return { PreToolUse: [{ hooks: [pre] }], PostToolUse: [{ hooks: [post] }], PostToolUseFailure: [{ hooks: [failed] }] }
}

/**
 * canUseTool 外层:内层(权限卡、diff、审计、红线)看见的是**模型写的原始入参**(`{{secret:X}}`
 * 原样在它原来的位置上),放行之后再把占位符换成明文。
 *
 * 原来是把入参里**所有**等于值的子串都换回占位符 —— 值恰好是路径的一段时,卡片上的路径
 * 也成了 `{{secret:…}}`。现在只认 PreToolUse 记下的原文:没换过值的调用,内层看到的就是原样。
 * Bash 从不做文本替换(值走环境变量),原样进出。
 */
export function wrapCanUseToolWithSecrets(tabId: string, vault: SecretVault, inner: CanUseTool): CanUseTool {
  return async (toolName, toolInput, opts) => {
    const id = (opts as { toolUseID?: string } | undefined)?.toolUseID
    const orig = id ? vault.takeOriginal(tabId, id) : undefined
    // 有 id 却没有原文 = 这次没换过值,原样给内层(千万别按值换回 —— 那正是路径被遮的老毛病)。
    // 兜底只给"连 id 都没有"(SDK 声明里它是必填的):分不清换没换过,只能退回按值换回。
    const shown =
      (orig as Record<string, unknown> | undefined) ??
      (id || toolName === 'Bash' ? toolInput : unsubstituteDeep(toolInput, vault.entries(tabId)))
    const r = await inner(toolName, shown, opts)
    if (r && r.behavior === 'deny' && id && toolName === 'Bash') vault.disarm(tabId, id)
    if (!r || r.behavior !== 'allow' || !r.updatedInput || toolName === 'Bash') return r
    const { value } = substituteDeep(r.updatedInput, (n) => vault.get(tabId, n))
    return { ...r, updatedInput: value }
  }
}

/**
 * 进翻译层之前的纵深脱敏(界面、技术信息面板、聊天记录)—— 只碰**用过密钥的那几次调用的
 * tool_result**,按那次的名字遮、那次的路径保留。assistant 消息不碰:那是模型自己写的
 * (它手里只有名字),原来整条深度替换,工具卡上的路径就是这么被遮掉的。
 */
export function redactSdkMessage<T>(tabId: string, vault: SecretVault, message: T): T {
  const m = message as { type?: string; message?: { content?: unknown } }
  if (m.type !== 'user' || !Array.isArray(m.message?.content)) return message
  const names = new Set<string>()
  const keep: string[] = []
  for (const block of m.message!.content as Array<{ type?: string; tool_use_id?: unknown }>) {
    if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
    const use = vault.callUse(tabId, block.tool_use_id)
    if (!use) continue
    use.names.forEach((n) => names.add(n))
    keep.push(...use.keep)
  }
  if (names.size === 0) return message
  return redactDeep(message, vault.rulesFor(tabId, [...names]), keep)
}
