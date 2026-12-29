// ─────────────────────────────────────────────────────────────────────────────
// Codex 本机绑定(多引擎 P1b-3)—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// codex/ 下的东西零 electron(R7):driver / session / engine 只认注入进来的 spawn 和 Broker deps。
// 这个文件就是「本机」那一份注入:
//   · 进程:一台 harness 一个 `codex app-server`(§4.2),按 harness.id 缓存;设置页改记录 →
//     registry.forgetHarnessRuntime → disposeCodexEngine,启动指纹变了才杀旧进程(改名 / 设默认不杀)。
//   · Broker:和本机 Claude 同一套 deps(名单现读、mcpGate、审计、永久允许落盘),配置不同 ——
//     runGate/simulateModes 打开(Claude 那道 PreToolUse 闸和 permissionMode 这里都没有,§4.4 R1)。
//
//   · 二进制:`SELENA_CODEX_BIN`,否则在**用户 shell 的 PATH**(+ homebrew 两个前缀)上找 `codex`
//     —— 打包版 Electron 自己的 PATH 只有 /usr/bin:/bin。不随包附带(§4.7)。
//   · 登录 / 版本闸的规则在 codex/codex-launch.ts;这里只取账号、令牌、环境喂进去。
//     进程按「启动指纹」(二进制 + 登录方式 + baseUrl + 令牌摘要)缓存:账号换了令牌、改了 baseUrl,
//     下一次取引擎时指纹对不上就换进程 —— 改账号不经过 forgetHarnessRuntime,不能只靠它。
//   · 会话记录(CodexStore,§4.6):**有本机 codex 记录才登记**(没有就不为历史侧栏起一个 codex
//     进程)。启动时(shell 环境热好之后)和每次设置页增删改引擎(disposeCodexEngine)各对一次。
//     读记录用哪台的进程:默认引擎是 codex 就用它,否则第一台 —— 线程都在同一个 ~/.codex 里,
//     哪个进程读都一样(订阅 / API key 共用时 thread/list 是否按 provider 过滤没测,§6)。

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { createApprovalBroker, type ApprovalBroker } from '../approval-broker'
import { alwaysAllowedFor } from '../always-allowed'
import { appendAudit } from '../audit'
import { editLandsClear } from '../fs-core'
import { isProtectedPath } from '../permission-core'
import { secretRequester } from '../secret-request'
import { secretVault } from '../secret-vault-store'
import { localCredentialTarget } from '../sudo-askpass'
import { accountRecord, getAccountToken } from '../account-store'
import { listHarnessRecords } from '../harness-store'
import { registerLocalSessionStore } from '../session-store'
import { resolveTool } from '../bin-path'
import { addAgentAllowRules, getAgentPermissions, nodeAccountId, nodeForProject } from '../model-config'
import { mcpGate } from '../permission'
import { listServers } from '../mcp'
import { cachedShellEnv } from '../shell-env'
import type { EngineDetect, EngineLogin } from '../../shared/engine-detect'
import type { Harness } from '../../shared/harness'
import type { EngineUsageDay, EngineUsageReading, ModelChoice } from '../../shared/agent'
import type { ModelSlot } from '../../shared/model-config'
import { CodexDriver, type CodexPromptId, type SecretToolsOf } from './codex/codex-driver'
import { createCodexHookHost, type CodexHookHost, type CodexSessionSecrets } from './codex/codex-secrets'
import { createCodexEngine, type CodexEngine } from './codex/codex-engine'
import { createCodexStore, type CodexStore } from './codex/codex-store'
import { codexModelChoices, codexModels } from './codex/codex-models'
import { codexAccountUsage, codexUsageDays } from './codex/codex-usage'
import { CODEX_INSTALL_HINT, codexAuthFor, codexLaunch, codexLaunchKey, detectCodex, parseCodexLogin, type CodexAuth } from './codex/codex-launch'
import { codexAccountModels, codexSlotModel, createCodexOneShot, type CodexOneShot } from './codex/codex-one-shot'
import type { EngineChild } from './engine-connection'
import type { SessionConfig, SessionHandlers } from './driver'
import { localSessionMcp } from './local-session-mcp'
import { compactEtaMs, noteCompactDuration } from '../compact-eta'
import { systemAppend } from '../session-prompt'
import { createCodexCheckpoints } from './codex-checkpoints'
import type { CodexCheckpoints } from './codex/codex-fork'
import { createCodexPlans } from './codex-plans'
import { codexToolSetup, codexUserSetup, type CodexUserSetup } from './codex/codex-user-setup'
import type { CodexSessionUserHooks } from './codex/codex-user-hooks'
import type { CodexPlans } from './codex/codex-store'
import { resolvedAgentShell } from '../agent-shell'
import { runHookCommand } from '../hook-shell'
import { writeFileIfChanged } from '../store-file'
import { toolPolicyForOptions } from '../tool-policy'
import { listUserAgents } from '../user-agents'
import { listUserCommands } from '../user-commands'
import { listUserHooks } from '../user-hooks'

const engines = new Map<string, { key: string; engine: CodexEngine; harness: Harness }>()
/** 一次性问答挂在引擎上,跟着引擎走(精简提示退没退回是按引擎记的)。 */
const oneShots = new Map<CodexEngine, CodexOneShot>()

function shellEnv(): NodeJS.ProcessEnv {
  // 用户 shell 的环境:PATH 里才有 brew / npm -g 装的 codex。还没预热好就退回进程自己的(开发时够用;
  // 进程级 PATH 启动时已补过 homebrew 前缀,见 bin-path.ts)。
  return cachedShellEnv() ?? process.env
}

/** codex 二进制的绝对路径;找不到 → null。 */
export function codexBinaryPath(): string | null {
  const pinned = process.env['SELENA_CODEX_BIN']
  if (pinned) return pinned
  return resolveTool('codex', { pathEnv: shellEnv()['PATH'] ?? '' })
}

const digest = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16)

function authForAccount(accountId: string): CodexAuth | { error: string } {
  const account = accountRecord(accountId)
  // 钉了却找不到(被删了 / 盘坏了):别悄悄退回 codex 自己的登录 —— 那是另一份额度。
  if (accountId && !account) return { error: `这台节点钉的账号 ${accountId} 不存在了,去设置里重新选。` }
  return codexAuthFor(account, () => (accountId ? getAccountToken(accountId) : null))
}

/** 这个账号现在用不用得了;能用 → null。`''` = codex 自己的登录,永远算能用。 */
export function codexAccountProblem(accountId: string): string | null {
  const auth = authForAccount(accountId)
  return 'error' in auth ? auth.error : null
}

/**
 * 这台引擎现在该怎么起。出错(没装、账号缺东西)→ `error`,由 spawn 抛出去,
 * 会话那边收到「引擎进程起不来:<这句话>」。
 */
function launchFor(harness: Harness): { bin: string; key: string; args: string[]; env: Record<string, string> } | { error: string } {
  const bin = codexBinaryPath()
  if (!bin) return { error: `没在 PATH 上找到 codex(设置 → 连接 → 节点 里可以检测)。` }
  // 节点没钉账号就是 Codex 的全局默认;`''` = codex 自己的登录(shared/engine-binding.ts)。
  const auth = authForAccount(nodeAccountId(harness))
  if ('error' in auth) return auth
  const { args, env } = codexLaunch(auth)
  return { bin, key: codexLaunchKey(bin, auth, digest), args, env }
}

const keyOf = (launch: ReturnType<typeof launchFor>): string => ('error' in launch ? `error\0${launch.error}` : launch.key)

export function codexEngineFor(harness: Harness): CodexEngine {
  const launch = launchFor(harness)
  const key = keyOf(launch)
  const hit = engines.get(harness.id)
  if (hit?.key === key) return hit.engine
  if (hit) killEngine(harness.id)
  const engine = createCodexEngine({
    spawn: (): EngineChild => {
      if ('error' in launch) throw new Error(launch.error)
      return spawn(launch.bin, launch.args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...shellEnv(), ...launch.env } })
    },
    clientVersion: app.getVersion(),
    // stderr 尾巴 EngineConnection 自己留着给崩溃提示用;开发时再原样打出来方便看。
    ...(!app.isPackaged ? { onStderr: (chunk: string) => process.stderr.write(`[codex ${harness.id}] ${chunk}`) } : {}),
    onProtocolError: (detail) => console.warn(`[codex ${harness.id}] 协议错误:${detail}`)
  })
  engines.set(harness.id, { key, engine, harness })
  return engine
}

/** 设置页「检测」:找二进制、跑 `--version`、对最低版本。3 秒上限(`--version` 不该慢)。 */
export function detectCodexLocal(): Promise<EngineDetect> {
  return detectCodex(
    codexBinaryPath(),
    (path) =>
      new Promise((resolve, reject) => {
        execFile(path, ['--version'], { timeout: 3000, env: shellEnv(), encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
      })
  )
}

/** codex 自己登录了没有(`codex login status`)。只问 CLI,不读 ~/.codex/auth.json。 */
export function codexLoginLocal(): Promise<EngineLogin> {
  const bin = codexBinaryPath()
  if (!bin) return Promise.resolve({ state: 'no-cli', hint: `没在 PATH 上找到 codex。安装:${CODEX_INSTALL_HINT}` })
  return new Promise((resolve) => {
    execFile(bin, ['login', 'status'], { timeout: 5000, env: shellEnv(), encoding: 'utf8' }, (err, stdout, stderr) => {
      const r = parseCodexLogin(`${stdout}\n${stderr}`)
      // 没登录时退出码就是 1,所以 err 不等于失败;只有输出也认不出来时才拿 err 说话。
      resolve(r.state === 'unknown' && err ? { state: 'unknown', error: err.message.trim().slice(0, 200) } : r)
    })
  })
}

/** 登录要跑的命令(argv);没装 → null。 */
export function codexLoginCommand(): string[] | null {
  const bin = codexBinaryPath()
  return bin ? [bin, 'login'] : null
}

/**
 * 从「没登录」变成「登上了」:用 codex 自己登录的那几个 app-server 是没登录时起的,换掉,下一句用新的登录态。
 * 启动指纹里没有登录态(Selena 不读 auth.json),光靠指纹发现不了。API key 账号的进程不动。
 */
export function recycleCodexOwnLogin(): void {
  for (const [id, e] of [...engines]) if (e.key.endsWith('\0own')) killEngine(id)
}

/**
 * 设置页改 / 删了这台引擎(registry.forgetHarnessRuntime):**启动指纹变了**(换了账号、记录删了、不再是本机 codex)
 * 才杀进程。开着的会话收到的是 expected 退出(不报「意外退出」),isAlive 变 false,下一句由 agent-ipc
 * 按新记录重建、带 resumeId 接上。
 *
 * ⚠️ 原来是改什么都杀 —— 设置页点一下「设为默认」、改个名字,正在跑的 Codex 回合就被腰斩,辅助功能的
 *    一次性调用也得冷启动一个新进程(12-22 e2e CX12 两趟超 12s 预算就是这么来的)。跟启动无关的字段
 *    (名字、isDefault、layer 里的 MCP / 权限)不需要换进程:本机 Claude 这时也只是丢 driver 缓存,
 *    开着的会话照旧。
 * 退出 Selena 不用专门收:stdin 一关 app-server 自己就走(P1b-1 实测)。
 */
export function disposeCodexEngine(harnessId: string): void {
  const rec = listHarnessRecords().find((h) => h.id === harnessId)
  const live = rec && rec.runtime === 'codex' && rec.location === 'local'
  for (const [id, e] of [...engines]) {
    // 换了账号跑的派生记录(`<节点>~<账号>`,见 shared/engine-binding 的 nodeWithAccount)跟着节点一起收。
    if (id !== harnessId && !id.startsWith(`${harnessId}~`)) continue
    const now = live ? keyOf(launchFor(id === harnessId ? rec : e.harness)) : null
    if (now !== e.key) killEngine(id)
  }
  // 设置页增删改引擎都经过这里:顺手对一次会话记录该不该登记。
  syncCodexStore()
}

function killEngine(harnessId: string): void {
  const e = engines.get(harnessId)
  if (!e) return
  engines.delete(harnessId)
  oneShots.delete(e.engine)
  void e.engine.dispose()
}

// ── 会话记录 ─────────────────────────────────────────────────────────────────

let store: { store: CodexStore; unregister: () => void } | null = null

let checkpointTable: CodexCheckpoints | null = null
/** Codex 回退点表(活会话和历史标签共用一份;userData 下一个 JSON,见 codex-checkpoints.ts)。 */
function codexCheckpoints(): CodexCheckpoints {
  checkpointTable ??= createCodexCheckpoints({ file: join(app.getPath('userData'), 'codex-turn-checkpoints.json') })
  return checkpointTable
}

let plansTable: CodexPlans | null = null
/** Codex 待办清单的留底(活会话写、历史读)。 */
function codexPlans(): CodexPlans {
  plansTable ??= createCodexPlans(join(app.getPath('userData'), 'codex-turn-plans.json'))
  return plansTable
}

/** 读会话记录用哪台的进程(规则见文件头)。没有本机 codex 记录 → undefined。 */
function storeHarness(): Harness | undefined {
  const local = listHarnessRecords().filter((h) => h.runtime === 'codex' && h.location !== 'remote')
  return local.find((h) => h.isDefault) ?? local[0]
}

/**
 * 有本机 codex 记录 ⇒ 登记 CodexStore 并 warm 一次(把最近的线程拉进 owns 的索引);
 * 一条都没了 ⇒ 撤销。幂等。warm 失败(没装 / 起不来)不抛,索引空着,id 照旧落到 Claude。
 */
export function syncCodexStore(): void {
  const h = storeHarness()
  if (!h) {
    store?.unregister()
    store = null
    return
  }
  if (store) return
  // 每次现查:记录换了(删掉默认那台、改了账号)下次读就跟着换进程。
  const s = createCodexStore({
    checkpoints: codexCheckpoints(),
    plans: codexPlans(),
    engine: () => {
      const cur = storeHarness()
      if (!cur) throw new Error('没有本机 Codex 引擎记录了。')
      return codexEngineFor(cur)
    }
  })
  store = { store: s, unregister: registerLocalSessionStore(s) }
  void s.warm()
}

/** 会话开出 thread 时登记进会话记录(历史侧栏 / 按 id 寻址 / 秘书「继续」判是不是 Codex 的那段)。 */
export function noteCodexThread(id: string, cwd: string, path: string | null): void {
  // 启动时的那次 sync 等 shell 环境,可能还没跑到:会话已经开出 thread 了就先登记上。
  syncCodexStore()
  store?.store.noteThread(id, cwd, path)
}

/**
 * 这个 id 是不是本机 Codex 的线程(索引里认得)。没 warm 到的老线程认不出 → false,调用方按 Claude 那段处理,
 * resume 不到时由那边如实说「没接上」。
 */
export function codexOwnsThread(id: string): boolean {
  return store?.store.owns('', id) ?? false
}

/** 接一段 Codex 线程用哪台引擎(同读会话记录那条规则:默认那台是 codex 就用它,否则第一台)。 */
export function codexHarnessForThreads(): Harness | undefined {
  return storeHarness()
}

/** 这台 Codex 引擎上的一次性问答(R6,ask-once 分发过来)。 */
export function codexOneShotFor(harness: Harness): CodexOneShot {
  const engine = codexEngineFor(harness)
  let hit = oneShots.get(engine)
  if (!hit) {
    hit = createCodexOneShot(engine)
    oneShots.set(engine, hit)
  }
  return hit
}

const usageAccountOf = (h: Harness): string => `codex:${nodeAccountId(h) || 'own'}`

/** 起过进程、和 `harness` 用同一个账号的那些引擎(它自己排第一)。额度是账号的,谁读到的都算数。 */
function enginesOnAccount(harness: Harness): CodexEngine[] {
  const account = usageAccountOf(harness)
  const same = [...engines.entries()].filter(([, e]) => usageAccountOf(e.harness) === account)
  return same.sort(([a], [b]) => Number(b === harness.id) - Number(a === harness.id)).map(([, e]) => e.engine)
}

/**
 * 这台 Codex 的账号额度(标题栏那颗用量条)。引擎还没起过就回 `usage: null` —— 不为了一颗条去起 codex
 * 进程,渲染层拿上一次记下的那份顶着;起过之后的推送和主动读都在引擎上(见 codex-usage.ts)。
 *
 * 窗口按**读到的那一刻**映射,不按现在:过没过重置时刻由渲染层在画的时候算,它存盘的那份才留得住真的重置时刻。
 * 重置券同一次读里带回来,新旧单独认(推送会更新额度、不带券)。
 */
export async function codexEngineUsage(harness: Harness, signal?: AbortSignal): Promise<EngineUsageReading> {
  const account = usageAccountOf(harness)
  const same = enginesOnAccount(harness)
  await Promise.all(same.map((e) => e.refreshRateLimits(signal)))
  let best: CodexEngine | null = null
  for (const e of same) if (e.rateLimitsAt() > (best?.rateLimitsAt() ?? 0)) best = e
  const vouchers = same.map((e) => e.resetVouchers()).reduce((a, b) => ((b?.fetchedAt ?? 0) > (a?.fetchedAt ?? 0) ? b : a), null)
  if (!best) return { account, usage: null, at: 0, vouchers }
  const at = best.rateLimitsAt()
  return { account, usage: codexAccountUsage(best.rateLimits(), at), at, vouchers }
}

/** 同一个账号按天的 token 数(点开用量面板才问)。这个账号的引擎都没起过 → null。 */
export async function codexEngineDailyUsage(harness: Harness, signal?: AbortSignal): Promise<EngineUsageDay[] | null> {
  const engine = enginesOnAccount(harness)[0]
  if (!engine) return null
  return codexUsageDays(await engine.request('account/usage/read', {}, signal))
}

/** 一次性问答在 Codex 上用哪个模型(规则见 {@link codexSlotModel})。 */
export function codexOneShotModel(harness: Harness, slot: ModelSlot): string | undefined {
  return codexSlotModel(accountRecord(nodeAccountId(harness)), slot)
}

/** 这台引擎能选的模型,不需要先有会话(会为此把 codex 进程起起来)。网关账号用账号自己的目录,理由见 {@link codexAccountModels}。 */
export async function codexEngineModels(harness: Harness): Promise<ModelChoice[]> {
  return codexAccountModels(accountRecord(nodeAccountId(harness))) ?? codexModelChoices(await codexModels(codexEngineFor(harness)))
}

// ── 密钥 / sudo(B7,codex/codex-secrets.ts)──────────────────────────────────

let hookHost: CodexHookHost | null | undefined

/** hook 的那台小服务器(一个 Selena 一份)。脚本写不进 userData 之类 → null,这次运行里都不接。 */
function codexHookHost(): CodexHookHost | null {
  if (hookHost !== undefined) return hookHost
  try {
    hookHost = createCodexHookHost({ scriptDir: app.getPath('userData') })
  } catch (err) {
    console.warn(`[codex] 密钥 / sudo 的 hook 起不来:${err instanceof Error ? err.message : String(err)}`)
    hookHost = null
  }
  return hookHost
}

/** 这段会话的密钥通道。接不上(host 起不来、没有密码卡这条侧信道)→ undefined,request_secret 和说明也都不给。 */
function sessionSecrets(config: SessionConfig, handlers: SessionHandlers, promptId: CodexPromptId): { session: CodexSessionSecrets; tools: SecretToolsOf } | undefined {
  const ask = handlers.requestAskpassPassword
  const host = codexHookHost()
  if (!ask || !host) return undefined
  const { runId } = config
  const vault = secretVault()
  return {
    session: {
      host,
      vault,
      sudoPassword: async (command, attempt, maxAttempts, signal) => {
        const password = await ask({ runId, requestId: promptId('askpass'), commandPreview: command, attempt, maxAttempts, kind: 'sudo', target: localCredentialTarget() }, signal)
        // 同 agent.ts:只记给没给,绝不记密码。
        appendAudit({ runId, tool: 'Bash', danger: 'irreversible', decision: password === null ? 'askpass-cancelled' : 'askpass-success', title: '管理员密码输入' })
        return password
      }
    },
    tools: (signal) => ({
      has: (n) => vault.has(runId, n),
      activateRemembered: (n) => vault.activateRemembered(runId, n),
      request: secretRequester({ runId, vault, ask, promptId, signal }),
      shellOnly: true
    })
  }
}

// ── 用户在设置里配的那些(codex/codex-user-setup.ts、codex-user-hooks.ts)────────────

/** 子代理的角色文件放在 userData 下;开线程之前就得在盘上。写不进 → null,那一个不带。 */
function writeAgentFile(name: string, toml: string): string | null {
  const dir = join(app.getPath('userData'), 'codex-agents')
  const file = join(dir, `${name}.toml`)
  try {
    mkdirSync(dir, { recursive: true })
    return writeFileIfChanged(file, toml) ? file : null
  } catch {
    return null
  }
}

function userSetup(config: SessionConfig): CodexUserSetup {
  return codexUserSetup({
    policy: toolPolicyForOptions(),
    agents: listUserAgents(),
    writeAgentFile,
    shell: resolvedAgentShell(),
    ...(config.compactWindow !== undefined ? { compactWindow: config.compactWindow } : {})
  })
}

function sessionUserHooks(): CodexSessionUserHooks | undefined {
  const list = listUserHooks()
  const host = list.length > 0 ? codexHookHost() : null
  return host ? { host, list, run: runHookCommand } : undefined
}

/** 额外快放:request_secret 自己会弹要值的卡,再过一张「AI 想执行操作」是重复确认(同 agent.ts)。 */
const FAST_ALLOW: ReadonlySet<string> = new Set(['mcp__selena__request_secret'])

function brokerFor(harness: Harness) {
  return (config: SessionConfig, handlers: SessionHandlers, promptId: CodexPromptId): ApprovalBroker => {
    const { cwd, runId, projectId, sessPerm } = config
    // 工具开关里关掉、又没法从 Codex 手里拿走的那些:并进「永不允许」。开会话时定下来(同 Claude,改了下一段新对话生效)。
    const off = codexToolSetup(toolPolicyForOptions()).deny
    return createApprovalBroker(
      {
        cwd,
        // 没有 Claude 那道先跑的 PreToolUse 闸:红线 / 名单 / 只读判定都得在这儿跑(§4.4 R1)。
        runGate: true,
        // Codex 没有 permissionMode:edit / plan / manual 由 Broker 模拟(P1a-4 的保守子集)。
        simulateModes: true,
        // 集成工具经 McpHttpBridge 挂进来了(P3):读 → 直接放,同本机 Claude。
        integrationRead: true,
        extraFastAllow: FAST_ALLOW,
        cardCarriesAllowKey: false
      },
      {
        getPerms: () => {
          const p = getAgentPermissions({ projectId, harnessId: harness.id, sessPerm })
          return off.length > 0 ? { ...p, deny: [...p.deny, ...off] } : p
        },
        gate: mcpGate,
        requestCard: (card, signal) => handlers.requestPermission({ runId, requestId: promptId('perm'), ...card }, signal),
        audit: (e) => appendAudit({ runId, ...e }),
        alwaysAllowed: alwaysAllowedFor(harness.id),
        persistRules: addAgentAllowRules,
        editLands: (path) => editLandsClear(path, cwd, isProtectedPath)
      }
    )
  }
}

export function buildCodexLocalDriver(harness: Harness): CodexDriver {
  return new CodexDriver(harness, {
    // 项目层可以另钉账号:那时是派生的一条记录、单独一个进程,不顶掉节点上别的项目的对话。
    engine: (config) => codexEngineFor(nodeForProject(harness, config.projectId)),
    brokerFor: brokerFor(harness),
    mcp: localSessionMcp,
    // 自配的 stdio / http / sse 都经 bridge 挂(B6),和 Claude 驱动同一个数。
    mcpUsable: () => listServers().length,
    // Selena 的系统提示(说话口径、画图规矩、记忆块、记忆工具说明)—— 和本机 Claude 会话同一份。
    // 密钥规矩用 Codex 那一版(只有 shell 拿得到值、sudo 要申请提权),接上了密钥通道才讲。
    developerInstructions: (c, secrets) => systemAppend(c.generalMode ?? false, c.projectId, secrets && 'codex'),
    secrets: sessionSecrets,
    models: (config) => codexAccountModels(accountRecord(nodeAccountId(nodeForProject(harness, config.projectId)))),
    checkpoints: codexCheckpoints(),
    baseUrl: (config) => accountRecord(nodeAccountId(nodeForProject(harness, config.projectId)))?.baseUrl || undefined,
    compactTiming: { etaMs: () => compactEtaMs('codex'), note: (ms) => void noteCompactDuration(ms, 'codex') },
    userSetup,
    commands: listUserCommands,
    userHooks: sessionUserHooks,
    plans: codexPlans(),
    onThread: noteCodexThread
  })
}
