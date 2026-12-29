// ─────────────────────────────────────────────────────────────────────────────
// Codex 在执行节点上的绑定(本机那份是 ../codex-local.ts)。NODE ONLY(零 electron)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 会话、翻译、审批、历史都是 codex/ 里同一份代码,这里只换注入:
//   · 进程:在 VM 里起 `codex app-server`,按启动指纹(二进制 + 登录方式 + baseUrl + 令牌摘要)缓存,几条 ws 连接共用。
//     没有会话占着之后空闲 10 分钟自己退(EngineConnection)。
//   · 账号:`gatewayAccount` 有值就用它(令牌只在子进程的 env 里,不落盘);没有就用 VM 里 codex 自己的登录,
//     和 mac 上那份是两份。
//   · 用户配的子代理 / hook / 命令 / 工具开关:随 `create` 过来的那一刻的快照,角色文件写在节点的 state 目录。
//   · 没有的:Selena 的记忆 / 历史 / request_secret(数据在 mac)、「agent 命令用的 shell」(那是 mac 上的路径)。

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { coerceCompactWindow } from '../../../shared/model-config'
import { coerceToolPolicy } from '../../../shared/tool-policy'
import type { Harness } from '../../../shared/harness'
import { CODEX_SUDO_GUIDE, GENERAL_SYSTEM_APPEND, SELENA_SYSTEM_APPEND } from '../../agent-system-prompt'
import { isHookEvent, runHookCommand } from '../../hook-shell'
import { createSecretVault, type SecretVault } from '../../secret-vault'
import { registerLocalSessionStore } from '../../session-store'
import { writeFileIfChanged } from '../../store-file'
import { nodeCredentialTarget } from '../../sudo-askpass'
import { SNAP_INDEX_NAME_NODE, snapshotWorktree } from '../../turn-snapshot'
import { createCodexCheckpoints } from '../codex-checkpoints'
import { createCodexPlans } from '../codex-plans'
import { CodexDriver, type CodexPromptId } from '../codex/codex-driver'
import { createCodexEngine, type CodexEngine } from '../codex/codex-engine'
import type { CodexCheckpoints } from '../codex/codex-fork'
import { codexAuthFor, codexLaunch, codexLaunchKey, type CodexAuth } from '../codex/codex-launch'
import { createCodexHookHost, type CodexHookHost, type CodexSessionSecrets } from '../codex/codex-secrets'
import { createCodexStore, type CodexPlans, type CodexStore } from '../codex/codex-store'
import type { CodexSessionUserHooks } from '../codex/codex-user-hooks'
import { codexToolSetup, codexUserSetup, type CodexUserSetup } from '../codex/codex-user-setup'
import type { AgentSession, SessionConfig, SessionHandlers, WireUserCommand } from '../driver'
import type { EngineChild } from '../engine-connection'
import { COLIMA_HARNESS } from './colima-manifest'
import { engineBin } from './engine-cli'
import { engineEnv } from './engine-env'
import { nodeCompactTiming, nodeEngineParts } from './node-engine-session'
import { nodeStateDir } from './state-dir'

const HARNESS: Harness = { ...COLIMA_HARNESS, runtime: 'codex' }

const digest = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16)

// ── 引擎进程 ─────────────────────────────────────────────────────────────────

const OWN_LOGIN: CodexAuth = { kind: 'own-login' }

const engines = new Map<string, CodexEngine>()
/** 最近开过会话的那台:读历史用它(同一个 ~/.codex,哪个进程读都一样),免得为历史另起一个。 */
let lastUsed: string | null = null

function engineFor(auth: CodexAuth | { error: string }): { key: string; engine: CodexEngine } {
  const bin = engineBin('codex')
  const problem = 'error' in auth ? auth.error : bin ? null : '这台 VM 上还没有装 codex。去「设置 → 连接 → 节点」点开这台节点,点「在那台机器上安装」。'
  const key = problem || !bin || 'error' in auth ? `error\0${problem}` : codexLaunchKey(bin, auth, digest)
  const hit = engines.get(key)
  if (hit) return { key, engine: hit }
  const engine = createCodexEngine({
    spawn: (): EngineChild => {
      if (problem || !bin || 'error' in auth) throw new Error(problem ?? 'codex 起不来。')
      const { args, env } = codexLaunch(auth)
      return spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...engineEnv(), ...env } })
    },
    clientVersion: 'node',
    onProtocolError: (detail) => console.warn(`[harness-node] codex 协议错误:${detail}`)
  })
  // 起不来的那种不进表:装好 / 账号补全之后下一段会话要重新判。
  if (!problem) engines.set(key, engine)
  return { key, engine }
}

const authOf = (config: Pick<SessionConfig, 'gatewayAccount'>): CodexAuth | { error: string } => {
  const g = config.gatewayAccount
  return g ? codexAuthFor({ protocol: 'openai', kind: 'gateway', baseUrl: g.baseUrl, name: '网关账号' }, () => g.token) : OWN_LOGIN
}

/** VM 里 codex 自己登录的那台引擎(额度、模型目录问它)。没装 → null。 */
export function nodeCodexOwnEngine(): CodexEngine | null {
  return engineBin('codex') ? engineFor(OWN_LOGIN).engine : null
}

/**
 * 已经起过的、用 VM 自己登录的那台;没起过 → null(不为一颗用量条去起进程)。
 * 升级过 codex 的话旧二进制那台可能还在表里:先认现在这份的。
 */
export function nodeCodexRunningOwnEngine(): CodexEngine | null {
  const bin = engineBin('codex')
  const current = bin ? engines.get(codexLaunchKey(bin, OWN_LOGIN, digest)) : undefined
  if (current) return current
  for (const [key, e] of engines) if (key.endsWith('\0own')) return e
  return null
}

let lastLogin: 'in' | 'out' | null = null
/**
 * 每次问到登录状态时喂进来:从「没登录」变成「登上了」⇒ 换掉没登录时起的那个进程。启动指纹里没有登录态,
 * 光靠指纹发现不了。会话会报「已经退出」、下一句带着 resume 重建(serve.ts)。
 *
 * 只认明确问到的两种。`no-cli` / `unknown` 说明不了登录变没变:升级那几秒 `.bin/codex` 不在原处,问到的就是
 * `no-cli`,当成「没登录」的话升级完一刷新就会把正在跑的对话掐掉。
 */
export function noteCodexLogin(state: string): void {
  if (state !== 'in' && state !== 'out') return
  const was = lastLogin
  lastLogin = state
  if (state !== 'in' || was !== 'out') return
  for (const [key, e] of [...engines]) {
    if (!key.endsWith('\0own')) continue
    engines.delete(key)
    void e.dispose()
  }
}

// ── 进程级一份的东西 ─────────────────────────────────────────────────────────

let checkpointTable: CodexCheckpoints | null = null
const checkpoints = (): CodexCheckpoints =>
  (checkpointTable ??= createCodexCheckpoints({
    file: join(nodeStateDir(), 'codex-turn-checkpoints.json'),
    // mac 侧也会给同一个仓库拍快照(改动面板那份):私有 index 各用各的,免得两边抢锁。
    snapshot: (dir, keep) => snapshotWorktree(dir, SNAP_INDEX_NAME_NODE, keep)
  }))

let plansTable: CodexPlans | null = null
const plans = (): CodexPlans => (plansTable ??= createCodexPlans(join(nodeStateDir(), 'codex-turn-plans.json')))

let hookHost: CodexHookHost | null | undefined
/** hook 的那台小服务器(sudo 密码卡、用户 hook 都靠它)。起不来 → null,这次运行里都不接。 */
function theHookHost(): CodexHookHost | null {
  if (hookHost !== undefined) return hookHost
  try {
    hookHost = createCodexHookHost({ scriptDir: nodeStateDir() })
  } catch (err) {
    console.warn(`[harness-node] codex 的 hook 起不来:${err instanceof Error ? err.message : String(err)}`)
    hookHost = null
  }
  return hookHost
}

/** 节点没有密钥(值都在 mac 上),这份恒空;codex-secrets 的 sudo 那半要它才能工作。 */
let emptyVault: SecretVault | null = null
const vault = (): SecretVault =>
  (emptyVault ??= createSecretVault({ remembered: { get: () => null, set: () => false, delete: () => undefined, list: () => [] } }))

const compactTiming = nodeCompactTiming()

// ── 会话记录 ─────────────────────────────────────────────────────────────────

let store: CodexStore | null = null
let warming: Promise<void> | null = null

/**
 * 这台节点上的 Codex 会话记录;没装 codex → null。第一次用时登记进 session-store 并把最近的线程拉进索引。
 * 起 app-server 要几百毫秒,所以等到有人真的翻历史 / 开 Codex 会话才做。
 */
export function nodeCodexStore(): CodexStore | null {
  if (store) return store
  if (!engineBin('codex')) return null
  store = createCodexStore({
    checkpoints: checkpoints(),
    plans: plans(),
    engine: () => (lastUsed ? engines.get(lastUsed) : undefined) ?? engineFor(OWN_LOGIN).engine
  })
  registerLocalSessionStore(store)
  return store
}

const WARM_WAIT_MS = 5_000

/** 登记好、索引拉过一次(最多等 5 秒:codex 起不来不能让 Claude 的历史也读不到)。 */
export async function codexStoreReady(): Promise<void> {
  const s = nodeCodexStore()
  if (!s) return
  warming ??= s.warm()
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([warming, new Promise<void>((r) => (timer = setTimeout(r, WARM_WAIT_MS)))])
  clearTimeout(timer)
}

// ── 一段会话 ─────────────────────────────────────────────────────────────────

function sessionSecrets(config: SessionConfig, handlers: SessionHandlers, promptId: CodexPromptId): { session: CodexSessionSecrets } | undefined {
  const ask = handlers.requestAskpassPassword
  const host = theHookHost()
  if (!ask || !host) return undefined
  return {
    session: {
      host,
      vault: vault(),
      sudoPassword: (command, attempt, maxAttempts, signal) =>
        ask({ runId: config.runId, requestId: promptId('askpass'), commandPreview: command, attempt, maxAttempts, kind: 'sudo', target: nodeCredentialTarget() }, signal)
    }
  }
}

/** 文件名用摘要:子代理的名字是控制面送来的,不拿它拼路径。 */
function writeAgentFile(name: string, toml: string): string | null {
  const dir = join(nodeStateDir(), 'codex-agents')
  const file = join(dir, `${digest(name)}-${digest(toml)}.toml`)
  try {
    mkdirSync(dir, { recursive: true })
    return writeFileIfChanged(file, toml) ? file : null
  } catch {
    return null
  }
}

function userSetup(config: SessionConfig): CodexUserSetup {
  return codexUserSetup({
    policy: coerceToolPolicy(config.toolPolicy),
    agents: Object.entries(config.agents ?? {}).map(([name, a]) => ({ name, ...a })),
    writeAgentFile,
    shell: null,
    compactWindow: Number.isFinite(config.compactWindow) ? coerceCompactWindow(config.compactWindow) : 0
  })
}

function userHooks(config: SessionConfig): CodexSessionUserHooks | undefined {
  const list = (config.userHooks ?? []).filter((h) => isHookEvent(h?.event) && typeof h.command === 'string' && h.command.trim() !== '')
  const host = list.length > 0 ? theHookHost() : null
  return host ? { host, list, run: runHookCommand } : undefined
}

const userCommands = (config: SessionConfig): WireUserCommand[] =>
  (config.commands ?? []).filter((c) => typeof c?.slug === 'string' && typeof c.body === 'string')

export function createNodeCodexSession(config: SessionConfig, handlers: SessionHandlers): AgentSession {
  const parts = nodeEngineParts(config, handlers)
  const { key, engine } = engineFor(authOf(config))
  if (engines.has(key)) lastUsed = key
  const session = new CodexDriver(HARNESS, {
    engine: () => engine,
    brokerFor: (_c, _h, promptId) => parts.broker(() => promptId('perm'), codexToolSetup(coerceToolPolicy(config.toolPolicy)).deny),
    mcp: () => parts.mcp,
    developerInstructions: (c, sudo) =>
      [c.generalMode ? GENERAL_SYSTEM_APPEND : SELENA_SYSTEM_APPEND, ...(sudo ? [CODEX_SUDO_GUIDE] : [])].join('\n\n'),
    secrets: sessionSecrets,
    models: (c) => c.gatewayAccount?.models ?? null,
    baseUrl: (c) => c.gatewayAccount?.baseUrl || undefined,
    checkpoints: checkpoints(),
    plans: plans(),
    compactTiming,
    userSetup,
    userHooks,
    commands: userCommands,
    onThread: (id, cwd, path) => nodeCodexStore()?.noteThread(id, cwd, path)
  }).createSession({ ...config, cwd: parts.cwd }, handlers)
  return parts.finish(session)
}

/** 测试 / 节点退出:收掉起着的引擎。 */
export async function disposeNodeCodex(): Promise<void> {
  const all = [...engines.values()]
  engines.clear()
  lastUsed = null
  await Promise.all(all.map((e) => e.dispose()))
}
