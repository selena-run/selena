// ─────────────────────────────────────────────────────────────────────────────
// Codex 的密钥注入 / 遮挡 + 本机 sudo(多引擎方案 §5.10 B7 (e))
// ─────────────────────────────────────────────────────────────────────────────
//
// Claude 那条路(secret-vault.ts)靠 CLAUDE_ENV_FILE:每条 Bash 之前 CLI 先 source 一段脚本,脚本自己连
// Selena 的 unix socket 取值。Codex 没有这个机制,命令又跑在沙箱里(连 unix socket 是 EPERM)。
// 能用的是 Codex 的 PreToolUse hook:hook 进程**在沙箱外**,而且能改命令。于是:
//
//   Codex 要跑一条 Bash
//     → hook 脚本把 stdin 经 unix socket 交给主进程(createCodexHookHost)
//     → 按 session_id 找到那段会话的 gate(createCodexSecretGate),按模型写的**原命令**过 Broker(要卡就在这儿弹)
//     → 批了才写一次性值文件,命令改成「先 source 取值脚本,再跑原命令」;本机 sudo 另包一层 askpass
//     → Codex 照样会为改写后的命令再发一次审批,会话按 itemId 认领(claim),不弹第二张卡
//
// 实测依据(0.179.0,.selena-out/codex-run/steps-{h1,pd,pt,sv*}.mjs):
//   · `updatedInput` 只在 `permissionDecision: 'allow'` 时生效;写了 allow 照样再来审批。
//   · 子代理线程也跑父线程 config 里的 hook,`session_id` 是父线程的,`turn_id` 是子线程自己那一轮的。
//   · hook 的 `cwd` 是这条命令的 workdir;看不到 sandbox_permissions。
//   · PostToolUse 等进程真的结束才来(后台化的长命令也是),所以能拿它收 askpass。
//   · 打断一轮会杀掉整个 hook 进程组 ⇒ curl 断开 ⇒ 这里撤卡。
//   · hook 拒掉的命令,Codex 不发任何 item 事件 ⇒ 界面要自己补一张(onDenied)。
//   · 沙箱挡了(写到可写目录外)⇒ Codex 拿**同一个 itemId** 再来一次审批(`approvalId: sandbox-retry:…`,
//     「retry without sandbox?」),批了就在沙箱外把整条重跑一遍,hook 不再来(steps-rt.mjs)。所以认领只认
//     第一次;重跑那次按原命令重新判,批了再把读过即删的值文件补回去(renew)。
//
// 三道 fail-closed:
//   ① hook 没跑起来(没受信 / Selena 不在 / curl 没有)⇒ 脚本回 `{}`,命令原样往下走;引用了密钥的那种
//      由会话的审批那一关拒掉(codex-session 的 approveCommand)。
//   ② 取值脚本拿不到值文件 ⇒ exit 97,原命令不跑。
//   ③ 要遮却没挂上过滤器(只读沙箱建不了 fifo)⇒ exit 97,原命令不跑。
//
// R7:不许 import electron。脚本落在哪个目录、密码卡怎么弹、审计怎么记,都由 codex-local.ts 注入。

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { sudoCommandSites } from '../../../shared/sudo-target'
import type { BrokerOutcome } from '../../approval-broker'
import {
  SECRET_FILTER_BLOCK,
  analyzeCall,
  defaultSockDir,
  ensurePrivateDir,
  envExportText,
  namesOf,
  type SecretVault
} from '../../secret-vault'
import { writeFileIfChanged } from '../../store-file'
import { beginAskpassSession } from '../../sudo-askpass'
import { isLocalSudo, secretProblem, type SudoPassword } from '../shell-secrets'
import type { CodexEngine } from './codex-engine'

// ── 两份脚本 ─────────────────────────────────────────────────────────────────

const ENV_SCRIPT_NAME = 'selena-codex-env.sh'
const HOOK_SCRIPT_NAME = 'selena-codex-hook.sh'
/** 取值脚本 fail-closed 时的退出码。 */
export const CODEX_ENV_FAIL_EXIT = 97

/**
 * 改写后的命令第一行 source 的那份。`__selena_vf` = 一次性值文件(envExportText 的内容),读完就删。
 * 过滤那段和 Claude 用的是同一份(SECRET_FILTER_BLOCK);`$__selena_po` 非空 = 过滤器挂上了。
 */
export const CODEX_ENV_SCRIPT = `# Selena 密钥句柄(Codex)—— 设计文档 §5.10 B7。
if [ -z "\${__selena_vf:-}" ] || ! __selena_env="$(cat "$__selena_vf" 2>/dev/null)" || [ -z "$__selena_env" ]; then
  echo 'selena: 没取到这条命令要用的密钥,命令没有执行。' >&2
  exit ${CODEX_ENV_FAIL_EXIT}
fi
rm -f "$__selena_vf" 2>/dev/null
eval "$__selena_env"
unset __selena_env __selena_vf
# zsh 会给后台任务降优先级,macOS 沙箱不许 ⇒ 每条命令的输出里多两行「nice(5) failed」(过滤器就是后台任务)。
if [ -n "\${ZSH_VERSION:-}" ]; then setopt no_bg_nice; fi
__selena_want="\${__selena_rules:+1}"
__selena_po=''
${SECRET_FILTER_BLOCK}if [ -n "$__selena_want" ] && [ -z "$__selena_po" ]; then
  echo 'selena: 遮挡密钥输出的过滤器没挂上(沙箱里建不了临时文件),命令没有执行。' >&2
  exit ${CODEX_ENV_FAIL_EXIT}
fi
unset __selena_want
`

/**
 * hook 命令:`sh <脚本> <sock> <token> [通道]`。stdin 原样交给主进程,回包原样给 Codex。
 * 通道:`gate`(缺省)= 下面这套密钥 / sudo;`user` = 用户自定义的 hook(codex-user-hooks.ts)。
 * 连不上 / 没 curl ⇒ `{}`(不改命令):引用了密钥的那种由审批那一关拒。
 * 没有超时:主进程可能正等人批卡,上限是 hook 配置里的 timeout。
 */
export const CODEX_HOOK_SCRIPT = `#!/bin/sh
# Selena 的 Codex hook —— 设计文档 §5.10 B7。
out="$(curl -q -sf --noproxy '*' --unix-socket "$1" -H "x-selena-token: $2" -H "x-selena-lane: \${3:-gate}" -H 'content-type: application/json' --data-binary @- http://selena/hook 2>/dev/null)" && [ -n "$out" ] || out='{}'
printf '%s' "$out"
`

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/** 改写后的命令。脚本不在(`.` 失败)也不许往下跑:碰到写过密钥的文件时,没过滤器就是明文输出。 */
export function wrapWithSecretEnv(command: string, valueFile: string, envScript: string): string {
  return `__selena_vf=${shq(valueFile)}; . ${shq(envScript)} || exit ${CODEX_ENV_FAIL_EXIT}\n${command}`
}

const QUOTED = `'(?:[^'\\n]|'\\\\'')*`
const SECRET_PREFIX_RE = new RegExp(`^__selena_vf=${QUOTED}'; \\. ${QUOTED}${ENV_SCRIPT_NAME.replace('.', '\\.')}' \\|\\| exit ${CODEX_ENV_FAIL_EXIT}\\n`)
const ASKPASS_RE = new RegExp(`^env SELENA_ASKPASS_SOCK=${QUOTED}' SUDO_ASKPASS=${QUOTED}selena-askpass\\.sh' sh -c '([\\s\\S]*)'$`)

/**
 * 历史记录(rollout 里是改写后的命令)→ 模型当时写的命令。两层壳的样子是固定的,不认识的原样返回。
 * 只给**显示**用:实时那条按 itemId 换回,审批永远看真命令。
 */
export function stripCodexWrappers(command: string): string {
  let out = command.replace(SECRET_PREFIX_RE, '')
  const m = ASKPASS_RE.exec(out)
  if (m) {
    out = m[1].replace(/'\\''/g, "'")
    // wrapSudoCommand 给每个命令位置上的 sudo 插了一个 ` -A`,摘回来。
    for (const at of sudoCommandSites(out).reverse()) {
      const end = at + 'sudo'.length
      if (out.startsWith(' -A', end)) out = out.slice(0, end) + out.slice(end + 3)
    }
  }
  return out
}

// ── hook 的入参 / 回包 ────────────────────────────────────────────────────────

export interface CodexHookInput {
  hook_event_name: string
  session_id: string
  turn_id?: string
  tool_name?: string
  tool_use_id?: string
  cwd?: string
  tool_input?: Record<string, unknown>
}

export type CodexHookLane = 'gate' | 'user'

/** 这段会话要挂哪些 hook。 */
export interface CodexHookPlan {
  /** 密钥 / sudo 那一对(只看 Bash)。 */
  gate: boolean
  /** 用户自定义 hook 用到的事件。 */
  events: readonly string[]
}

export type CodexHookOutput = Record<string, unknown>

/** 一段会话接 hook 的那一头。`signal` = hook 进程没了(打断 / 超时)。 */
export type CodexHookHandler = (input: CodexHookInput, signal: AbortSignal) => Promise<CodexHookOutput>

const PASS: CodexHookOutput = {}
const preDeny = (reason: string): CodexHookOutput => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason }
})

// ── hook host:一个 Selena 进程一份 ──────────────────────────────────────────

/** 卡片可能挂很久;和 bridge 的工具超时同一个量级。 */
const HOOK_TIMEOUT_SEC = 1800
/** 值文件 / askpass 最多活多久(正常由 PostToolUse、回合结束收掉)。 */
const ENTRY_TTL_MS = 30 * 60_000
const RPC_TIMEOUT_MS = 15_000
const MAX_BODY = 16 * 1024 * 1024

export interface CodexHookHostOptions {
  /** 两份脚本(和 sudo 的 askpass 助手)落在哪。⚠️ 不能是沙箱可写的目录:hook 脚本在沙箱外执行。 */
  scriptDir: string
  /** socket 和值文件的目录,默认 `/tmp/selena-sv-<uid>`(0700)。 */
  sockDir?: string
}

export interface CodexHookHost {
  readonly envScript: string
  readonly scriptDir: string
  /** 这台引擎上开 thread 时要带的 `config.hooks`(含受信 hash;每台引擎、每种组合标定一次)。 */
  hooksConfig(engine: CodexEngine, cwd: string, plan: CodexHookPlan): Promise<Record<string, unknown>>
  /** 开完 thread 核一次:我们的 hook 都受信了没有。没有 ⇒ 丢掉缓存的标定,下一段会话重来。 */
  verify(engine: CodexEngine, threadId: string, plan: CodexHookPlan): Promise<boolean>
  register(threadId: string, lane: CodexHookLane, handler: CodexHookHandler): () => void
  /** 写一次性值文件,回路径。写不成就抛。给了 `path` = 按原路径补回去(还在就不动)。 */
  writeValueFile(text: string, path?: string): string
  dispose(): void
}

interface HookMeta {
  key: string
  source: string
  currentHash: string
  trustStatus: string
}

/** 起不来(脚本写不进、目录不是自己的)就抛:调用方据此整条通道不挂。 */
export function createCodexHookHost(opts: CodexHookHostOptions): CodexHookHost {
  const sockDir = opts.sockDir ?? defaultSockDir()
  if (!ensurePrivateDir(sockDir)) throw new Error(`密钥目录不能用:${sockDir}`)
  const envScript = join(opts.scriptDir, ENV_SCRIPT_NAME)
  const hookScript = join(opts.scriptDir, HOOK_SCRIPT_NAME)
  for (const [path, text] of [
    [envScript, CODEX_ENV_SCRIPT],
    [hookScript, CODEX_HOOK_SCRIPT]
  ] as const) {
    if (!writeFileIfChanged(path, text)) throw new Error(`写不进 ${path}`)
    chmodSync(path, 0o600)
  }
  const valueDir = join(sockDir, 'cx')
  prepareValueDir(valueDir)

  const token = randomBytes(24).toString('hex')
  const sock = join(sockDir, `hk-${randomBytes(8).toString('hex')}.sock`)
  const handlers = new Map<string, CodexHookHandler>()
  const slot = (lane: CodexHookLane, id: string): string => `${lane}\0${id}`
  let server: Server | null = null
  let listening: Promise<void> | null = null

  const tokenOk = (got: unknown): boolean => {
    if (typeof got !== 'string') return false
    const a = Buffer.from(got)
    const b = Buffer.from(token)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  const listen = (): Promise<void> => {
    listening ??= new Promise<void>((resolve, reject) => {
      const s = createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/hook' || !tokenOk(req.headers['x-selena-token'])) {
          req.resume()
          res.writeHead(404).end()
          return
        }
        const gone = new AbortController()
        // 回包写完之前断开 = hook 进程没了(这一轮被打断)。
        res.on('close', () => {
          if (!res.writableFinished) gone.abort()
        })
        const chunks: Buffer[] = []
        let size = 0
        req.on('data', (c: Buffer) => {
          size += c.length
          if (size > MAX_BODY) req.destroy()
          else chunks.push(c)
        })
        req.on('end', () => {
          void route(Buffer.concat(chunks).toString('utf8'), req.headers['x-selena-lane'] === 'user' ? 'user' : 'gate', gone.signal).then((out) => {
            if (gone.signal.aborted) return
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(JSON.stringify(out))
          })
        })
      })
      // 等人批卡的那段里连接是静的:Node 默认 5 分钟的 requestTimeout 会把它掐掉。
      s.requestTimeout = 0
      s.headersTimeout = 0
      s.timeout = 0
      s.on('error', reject)
      s.listen(sock, () => {
        try {
          chmodSync(sock, 0o600)
        } catch {
          /* 目录已经是 0700 */
        }
        s.unref()
        resolve()
      })
      server = s
    }).catch((err: unknown) => {
      listening = null
      server = null
      throw err
    })
    return listening
  }

  async function route(body: string, lane: CodexHookLane, signal: AbortSignal): Promise<CodexHookOutput> {
    let input: CodexHookInput
    try {
      input = JSON.parse(body) as CodexHookInput
    } catch {
      return PASS
    }
    const h = handlers.get(slot(lane, input?.session_id))
    if (!h) return PASS
    try {
      return await h(input, signal)
    } catch (err) {
      // 判到一半出错:不能当没事放过去(可能已经批了、值没写成)。
      return lane === 'gate' && input.hook_event_name === 'PreToolUse' ? preDeny(`Selena 处理这条命令时出错了:${err instanceof Error ? err.message : String(err)}`) : PASS
    }
  }

  const command = `sh ${shq(hookScript)} ${shq(sock)} ${shq(token)}`
  const gateEntry = { matcher: 'Bash', hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SEC }] }
  const userEntry = { hooks: [{ type: 'command', command: `${command} user`, timeout: HOOK_TIMEOUT_SEC }] }
  const hooksOf = (plan: CodexHookPlan): Record<string, unknown[]> => {
    const out: Record<string, unknown[]> = plan.gate ? { PreToolUse: [gateEntry], PostToolUse: [gateEntry] } : {}
    // 用户自己的 matcher 在主进程里比(写的是 Claude 的工具名),这里一律全收。
    for (const ev of plan.events) (out[ev] ??= []).push(/ToolUse$/.test(ev) ? { matcher: '*', ...userEntry } : userEntry)
    return out
  }
  const countOf = (plan: CodexHookPlan): number => (plan.gate ? 2 : 0) + plan.events.length
  const planKey = (plan: CodexHookPlan): string => `${plan.gate ? 'gate' : ''}|${plan.events.join(',')}`

  const listHooks = async (engine: CodexEngine, threadId: string): Promise<HookMeta[]> => {
    const r = await engine.request<{ data: Array<{ hooks: HookMeta[] }> }>('hooks/list', { threadId }, AbortSignal.timeout(RPC_TIMEOUT_MS))
    return r.data.flatMap((d) => d.hooks).filter((h) => h.source === 'sessionFlags')
  }

  /**
   * 受信 hash 是 Codex 自己算的,没有公开算法:开一个不落盘的 thread 挂上同样的 hook,让它报出来。
   * hash 只跟 hook 的内容有关(H1 实测),所以一台引擎、一种组合标定一次就够。
   */
  type Trust = Record<string, { trusted_hash: string }>
  const calibrated = new WeakMap<CodexEngine, Map<string, Promise<Trust>>>()
  const calibrate = async (engine: CodexEngine, cwd: string, plan: CodexHookPlan): Promise<Trust> => {
    const r = await engine.request<{ thread: { id: string } }>(
      'thread/start',
      { cwd, ephemeral: true, approvalPolicy: 'untrusted', sandbox: 'read-only', config: { hooks: hooksOf(plan) } },
      AbortSignal.timeout(RPC_TIMEOUT_MS)
    )
    // 这个 thread 的通知没人要:认领了丢掉,别占引擎的未认领缓冲。
    const detach = engine.attach(r.thread.id, { onNotification: () => undefined, onServerRequest: () => Promise.reject(new Error('标定用的 thread')), onEngineExit: () => undefined })
    try {
      const mine = await listHooks(engine, r.thread.id)
      if (mine.length !== countOf(plan)) throw new Error(`Codex 只认出了 ${mine.length} 条 hook(应为 ${countOf(plan)})`)
      return Object.fromEntries(mine.map((h) => [h.key, { trusted_hash: h.currentHash }]))
    } finally {
      await engine.request('thread/unsubscribe', { threadId: r.thread.id }, AbortSignal.timeout(RPC_TIMEOUT_MS)).catch(() => undefined)
      detach()
    }
  }

  const onExit = (): void => {
    try {
      if (existsSync(sock)) unlinkSync(sock)
    } catch {
      /* 已经没了 */
    }
  }
  process.once('exit', onExit)

  return {
    envScript,
    scriptDir: opts.scriptDir,
    async hooksConfig(engine, cwd, plan) {
      await listen()
      const known = calibrated.get(engine) ?? new Map<string, Promise<Trust>>()
      calibrated.set(engine, known)
      const key = planKey(plan)
      let p = known.get(key)
      if (!p) {
        p = calibrate(engine, cwd, plan)
        known.set(key, p)
        p.catch(() => known.delete(key))
      }
      return { ...hooksOf(plan), state: await p }
    },
    async verify(engine, threadId, plan) {
      const mine = await listHooks(engine, threadId)
      const ok = mine.length === countOf(plan) && mine.every((h) => h.trustStatus === 'trusted')
      if (!ok) calibrated.get(engine)?.delete(planKey(plan))
      return ok
    },
    register(threadId, lane, handler) {
      const key = slot(lane, threadId)
      handlers.set(key, handler)
      return () => {
        if (handlers.get(key) === handler) handlers.delete(key)
      }
    },
    writeValueFile(text, again) {
      const path = again ?? join(valueDir, randomBytes(16).toString('hex'))
      // 不走 writeFileAtomic:那条会先写一个 0644 的 .tmp。这份活几秒、要从头就是 0600。
      // eslint-disable-next-line no-restricted-syntax
      if (!again || !existsSync(path)) writeFileSync(path, text, { mode: 0o600, flag: 'wx' })
      return path
    },
    dispose() {
      handlers.clear()
      server?.close()
      server?.closeAllConnections()
      server = null
      process.removeListener('exit', onExit)
      onExit()
    }
  }
}

/** 值文件目录:0300 —— 知道名字(128 位随机)才打得开,列不出来。顺手清掉上次崩溃留下的。 */
function prepareValueDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
  if (!ensurePrivateDir(dir)) throw new Error(`密钥目录不能用:${dir}`)
  chmodSync(dir, 0o700)
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    try {
      // 只清过了 TTL 的:同一个用户可能还开着另一个 Selena(开发版 / 打包版)。
      if (Date.now() - statSync(p).mtimeMs > ENTRY_TTL_MS) unlinkSync(p)
    } catch {
      /* 别人刚删掉 */
    }
  }
  chmodSync(dir, 0o300)
}

// ── 一段会话的 gate ──────────────────────────────────────────────────────────

export interface CodexSessionSecrets {
  host: CodexHookHost
  vault: SecretVault
  /** 弹管理员密码卡(并记审计)。缺席 = 不接 sudo。 */
  sudoPassword?: SudoPassword
}

export interface CodexSecretGateOptions extends CodexSessionSecrets {
  /** 会话的 runId = 标签页 id = 保险箱的桶。 */
  runId: string
  cwd: string
  /** 会话的 Broker(`foreignCwd` = 命令不在会话目录里跑)。 */
  judge: (command: string, signal: AbortSignal, foreignCwd: boolean) => Promise<BrokerOutcome>
  /** hook 里拒掉的命令(Codex 不会为它发条目事件)。 */
  onDenied?: (itemId: string, command: string, cwd: string, turnId: string | undefined) => void
}

export interface CodexSecretGate {
  handle: CodexHookHandler
  /**
   * 这条审批说的是不是 hook 里判过的那一条(同一个条目、同一条命令、同一个目录口径)。不是 → null。
   * `fresh` = 第一次来,hook 里那次判定就是它的答案;否则(沙箱外重跑)要按 `original` 重新判。
   */
  claim(itemId: string, command: string, foreignCwd: boolean): { original: string; fresh: boolean } | null
  /** 沙箱外重跑批了:把读过即删的值文件补回去。写不成就抛。 */
  renew(itemId: string): void
  /** 界面上显示的命令:改写过的换回模型写的原文。 */
  display(itemId: string, command: string): string
  /** 这一条不会跑了(审批没过)。 */
  drop(itemId: string): void
  /** 一轮结束:收掉那一轮的(后台子代理的另算,它们有自己的 turnId)。不给 = 全收。 */
  settle(turnId?: string): void
  dispose(): void
}

interface Entry {
  turnId: string | undefined
  original: string
  rewritten: string
  foreign: boolean
  claimed: boolean
  renew: () => void
  release: () => void
}

/** 显示用的「改写后 → 原文」留多少条。 */
const SHOWN_CAP = 1000
const STOPPED = '已停止。'

export function createCodexSecretGate(opts: CodexSecretGateOptions): CodexSecretGate {
  const { vault, host, runId } = opts
  const entries = new Map<string, Entry>()
  const shown = new Map<string, { original: string; rewritten: string }>()
  /** 正在判的(可能挂着卡)。 */
  const pending = new Map<AbortController, string | undefined>()
  let closed = false

  const drop = (itemId: string): void => {
    const e = entries.get(itemId)
    if (!e) return
    entries.delete(itemId)
    e.release()
  }

  async function pre(input: CodexHookInput, hookGone: AbortSignal): Promise<CodexHookOutput> {
    const command = input.tool_input?.['command']
    const itemId = input.tool_use_id
    if (typeof command !== 'string' || !itemId) return PASS
    const problem = secretProblem(vault, runId, command)
    if (problem) return preDeny(problem)

    const use = analyzeCall('Bash', { command }, vault.secretFiles(runId))
    const names = namesOf(use)
    const sudo = opts.sudoPassword !== undefined && isLocalSudo(command)
    if (names.length === 0 && !sudo) return PASS

    const cwd = input.cwd || opts.cwd
    const foreign = cwd !== opts.cwd
    const life = new AbortController()
    const onGone = (): void => life.abort()
    hookGone.addEventListener('abort', onGone, { once: true })
    if (hookGone.aborted) life.abort()
    pending.set(life, input.turn_id)
    let outcome: BrokerOutcome
    try {
      outcome = await opts.judge(command, life.signal, foreign)
    } finally {
      pending.delete(life)
    }
    if (closed || life.signal.aborted) return preDeny(STOPPED)
    if (outcome.behavior === 'deny') {
      opts.onDenied?.(itemId, command, cwd, input.turn_id)
      return preDeny(outcome.message)
    }
    // 等卡的这段里密钥可能被清掉了(关标签 / 重开)。
    const gone = secretProblem(vault, runId, command)
    if (gone) return preDeny(gone)

    drop(itemId)
    const cleanups: Array<() => void> = []
    const release = (): void => {
      hookGone.removeEventListener('abort', onDropped)
      // 命令结束了密码卡还挂着就撤掉。
      life.abort()
      for (const c of cleanups.splice(0)) c()
    }
    const onDropped = (): void => drop(itemId)
    let rewritten = command
    let renew = (): void => undefined
    try {
      // 只认「允许」这一档,同 agent.ts:名单 / 「总是允许」放行的不替他弹密码框。
      if (sudo && opts.sudoPassword && outcome.via === 'card' && outcome.card?.behavior === 'allow' && outcome.forceAsk) {
        const ask = opts.sudoPassword
        const s = beginAskpassSession({
          runId,
          command,
          signal: life.signal,
          helperDir: host.scriptDir,
          onPasswordNeeded: (attempt, max) => ask(command, attempt, max, life.signal)
        })
        cleanups.push(() => s.dispose())
        rewritten = s.command
      }
      if (names.length > 0) {
        for (const w of use.writes) vault.noteSecretFile(runId, w, use.refs)
        const inject = use.refs.map((n) => [n, vault.get(runId, n) ?? ''] as const)
        const text = envExportText(inject, vault.rulesFor(runId, names), use.keep)
        const file = host.writeValueFile(text)
        renew = () => void host.writeValueFile(text, file)
        cleanups.push(() => {
          try {
            unlinkSync(file)
          } catch {
            /* 正常情况:脚本读完自己删了 */
          }
        })
        rewritten = wrapWithSecretEnv(rewritten, file, host.envScript)
      }
    } catch (err) {
      release()
      throw err
    }
    const ttl = setTimeout(() => drop(itemId), ENTRY_TTL_MS)
    ttl.unref()
    cleanups.push(() => clearTimeout(ttl))
    entries.set(itemId, { turnId: input.turn_id, original: command, rewritten, foreign, claimed: false, renew, release })
    hookGone.addEventListener('abort', onDropped, { once: true })
    if (rewritten === command) return PASS
    shown.set(itemId, { original: command, rewritten })
    if (shown.size > SHOWN_CAP) shown.delete(shown.keys().next().value as string)
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...input.tool_input, command: rewritten } } }
  }

  const settle = (turnId?: string): void => {
    for (const [ac, t] of [...pending]) if (turnId === undefined || t === turnId) ac.abort()
    for (const [id, e] of [...entries]) if (turnId === undefined || e.turnId === turnId) drop(id)
  }

  return {
    async handle(input, signal) {
      if (closed || input.tool_name !== 'Bash') return PASS
      if (input.hook_event_name === 'PreToolUse') return pre(input, signal)
      if (input.hook_event_name === 'PostToolUse' && input.tool_use_id) drop(input.tool_use_id)
      return PASS
    },
    claim(itemId, command, foreignCwd) {
      const e = entries.get(itemId)
      if (!e || e.rewritten !== command || e.foreign !== foreignCwd) return null
      const fresh = !e.claimed
      e.claimed = true
      return { original: e.original, fresh }
    },
    renew: (itemId) => entries.get(itemId)?.renew(),
    display(itemId, command) {
      const s = shown.get(itemId)
      return s && s.rewritten === command ? s.original : command
    },
    drop,
    settle,
    dispose() {
      closed = true
      settle()
    }
  }
}
