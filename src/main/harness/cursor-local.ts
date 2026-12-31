// ─────────────────────────────────────────────────────────────────────────────
// Cursor 的本机绑定 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// cursor/ 下的东西零 electron(R7),这里是「本机」那一份注入(Codex 的同类是 codex-local.ts):
//   · 进程:整个 Selena 共用一个 cursor-host(out/main/cursor-host.js,用 Electron 自带的 node 起),所有本机
//     Cursor 节点挂在它上面。它的环境里只有一样会随设置变 —— agent 命令用的 shell(SDK 读 $SHELL)。改了就给之后的
//     会话另起一个,开着的会话留在旧的上,聊完它自己空闲退出。
//   · SDK:不随包,用户在设置里点一下装进 `userData/cursor/sdk/<版本>`(cursor/cursor-install.ts)。
//   · 账号:SDK 自己的登录(浏览器授权,存在它自己的目录里,Selena 只跑它、不读凭据),或者一份 API key。
//     key 跟着每次开会话 / 发问过去,不进子进程的环境变量,所以换账号不用换进程。
//   · 会话记录:`userData/cursor/store`,一段一个目录。读它不用起进程,没登录也看得到。
//   · 审批、MCP、回退点和 Codex 是同一套东西。

import { execFile, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'
import { resolvedAgentShell } from '../agent-shell'
import { alwaysAllowedFor } from '../always-allowed'
import { createApprovalBroker, type ApprovalBroker } from '../approval-broker'
import { accountRecord, getAccountToken } from '../account-store'
import { appendAudit } from '../audit'
import { compactEtaMs, noteCompactDuration } from '../compact-eta'
import { editLandsClear } from '../fs-core'
import { listHarnessRecords } from '../harness-store'
import { listServers } from '../mcp'
import { addAgentAllowRules, getAgentPermissions, nodeAccountId, nodeForProject } from '../model-config'
import { mcpGate } from '../permission'
import { isProtectedPath } from '../permission-core'
import { secretRequester } from '../secret-request'
import { secretVault } from '../secret-vault-store'
import { systemAppend } from '../session-prompt'
import { registerLocalSessionStore } from '../session-store'
import { cachedShellEnv } from '../shell-env'
import { localCredentialTarget } from '../sudo-askpass'
import { toolPolicyForOptions } from '../tool-policy'
import { listUserAgents } from '../user-agents'
import { listUserCommands } from '../user-commands'
import type { AccountModelCatalogItem } from '../../shared/account'
import type { ModelChoice } from '../../shared/agent'
import type { EngineDetect, EngineInstall, EngineLogin } from '../../shared/engine-detect'
import type { Harness } from '../../shared/harness'
import type { ModelSlot } from '../../shared/model-config'
import { accountModelChoices, accountSlotModel } from './account-models'
import { createCodexCheckpoints } from './codex-checkpoints'
import type { CodexCheckpoints } from './codex/codex-fork'
import { askWithoutCard, CURSOR_ASK_SERVER, cursorAskServer } from './cursor/cursor-ask-tool'
import { CursorDriver, type CursorPromptId, type CursorSecretsSetup } from './cursor/cursor-driver'
import { createCursorEngine, sdkErrorOf, type CursorEngine } from './cursor/cursor-engine'
import { createCursorInstaller, type CursorInstaller } from './cursor/cursor-install'
import { cursorHostArgs, cursorSdkReady, cursorSdkRoot, cursorSettings, detectCursorSdk, parseCursorLogin, type CursorHostCommand } from './cursor/cursor-launch'
import { cursorModelChoices } from './cursor/cursor-models'
import { createCursorOneShot, type CursorOneShot } from './cursor/cursor-one-shot'
import { cursorErrorText, type CursorRecord } from './cursor/cursor-session'
import type { CursorModelItem } from './cursor/cursor-protocol'
import { createCursorStore, type CursorStore } from './cursor/cursor-store'
import { cursorUserSetup, type CursorUserSetup } from './cursor/cursor-user-setup'
import type { SessionConfig, SessionHandlers } from './driver'
import type { EngineChild } from './engine-connection'
import { localSessionMcp } from './local-session-mcp'
import { npmInstall } from './node/npm-install'

const NOT_INSTALLED = '这台 Mac 上还没装 Grok Build 组件,去「设置 → 模型 → 引擎和账号」里点「安装」。'

/** 用户 shell 的环境(PATH 里才有 brew / npm);还没预热好就用进程自己的。 */
const shellEnv = (): NodeJS.ProcessEnv => cachedShellEnv() ?? process.env

const base = (): string => join(app.getPath('userData'), 'cursor')
const sdkRoot = (): string => cursorSdkRoot(base())
/** 不用 `__dirname`:这个文件会被打进 out/main/chunks/。 */
const hostScript = (): string => join(app.getAppPath(), 'out', 'main', 'cursor-host.js')

// ── 进程 ─────────────────────────────────────────────────────────────────────

let current: { shell: string; engine: CursorEngine } | null = null
/** 起过、还没收掉的(含换了 shell 之后留给老会话的)。 */
const engines = new Set<CursorEngine>()

export function cursorEngine(): CursorEngine {
  const shell = resolvedAgentShell() ?? ''
  if (current?.shell === shell) return current.engine
  const engine = createCursorEngine({
    spawn: (): EngineChild => {
      const root = sdkRoot()
      if (!cursorSdkReady(root)) throw new Error(NOT_INSTALLED)
      return spawn(process.execPath, [hostScript(), ...cursorHostArgs('serve', root)], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...shellEnv(), ...(shell ? { SHELL: shell } : {}), ELECTRON_RUN_AS_NODE: '1' }
      })
    },
    ...(!app.isPackaged ? { onStderr: (chunk: string) => process.stderr.write(`[cursor] ${chunk}`) } : {}),
    onProtocolError: (detail) => console.warn(`[cursor] 协议错误:${detail}`)
  })
  engines.add(engine)
  current = { shell, engine }
  return engine
}

/** 全收掉。开着的会话收到的是「预期中的退出」,下一句由 agent-ipc 重建、接上原来那段。 */
function killEngines(): void {
  current = null
  for (const e of engines) void e.dispose()
  engines.clear()
}

const localHarnesses = (): Harness[] => listHarnessRecords().filter((h) => h.runtime === 'cursor' && h.location !== 'remote')

/** 设置页增删改了引擎记录。进程不跟着某一条记录走,一条本机的都没有了才收。 */
export function disposeCursorEngine(): void {
  if (localHarnesses().length === 0) killEngines()
  syncCursorStore()
}

// ── 账号 ─────────────────────────────────────────────────────────────────────

/** 这个账号现在用不用得了;能用 → null。`''` = Cursor 自己的登录,永远算能用。 */
export function cursorAccountProblem(accountId: string): string | null {
  const got = keyFor(accountId)
  return 'error' in got ? got.error : null
}

function keyFor(accountId: string): { key?: string } | { error: string } {
  if (!accountId) return {}
  const account = accountRecord(accountId)
  // 钉了却找不到:别悄悄退回 Cursor 自己的登录 —— 那是另一份额度。
  if (!account) return { error: `这台节点钉的账号 ${accountId} 不存在了,去设置里重新选。` }
  if (account.kind === 'subscription') return {}
  const key = getAccountToken(accountId)
  return key ? { key } : { error: `账号「${account.name}」还没填 API key,去「设置 → 模型 → 引擎和账号」里点它的「编辑」。` }
}

/** 这台节点用的 API key;用 Cursor 自己的登录 → undefined。账号缺东西就抛,原因给人看。 */
export function cursorKeyOf(harness: Harness): string | undefined {
  const got = keyFor(nodeAccountId(harness))
  if ('error' in got) throw new Error(got.error)
  return got.key
}

// ── 安装、登录 ───────────────────────────────────────────────────────────────

/** 跑一次宿主的小命令,回 stdout / stderr。 */
function runHost(cmd: CursorHostCommand, root: string, timeout: number): Promise<{ err: Error | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [hostScript(), ...cursorHostArgs(cmd, root)], { timeout, env: { ...shellEnv(), ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' }, (err, stdout, stderr) =>
      resolve({ err, stdout, stderr })
    )
  })
}

export const detectCursorLocal = (): Promise<EngineDetect> => Promise.resolve(detectCursorSdk(sdkRoot(), '还没安装。'))

let installer: CursorInstaller | null = null
function theInstaller(): CursorInstaller {
  installer ??= createCursorInstaller({
    root: sdkRoot,
    npm: (dir, spec) => npmInstall(dir, spec, shellEnv()),
    check: async (dir) => {
      const { err, stdout, stderr } = await runHost('check', dir, 60_000)
      if (stdout.trim().endsWith('ok')) return null
      return (stderr.trim() || stdout.trim() || err?.message || '没有输出').slice(-400)
    }
  })
  return installer
}

export const installCursorLocal = (): EngineInstall => theInstaller().start()
export const cursorInstallState = (): EngineInstall | null => theInstaller().state()

export async function cursorLoginLocal(): Promise<EngineLogin> {
  const root = sdkRoot()
  if (!cursorSdkReady(root)) return { state: 'no-cli', hint: '点「安装」下载一次,装好再登录。' }
  const { err, stdout, stderr } = await runHost('status', root, 20_000)
  const r = parseCursorLogin(stdout)
  return r.state === 'unknown' && err ? { state: 'unknown', error: (stderr.trim() || err.message).slice(-200) } : r
}

/** 在应用内终端里跑的那一条。没装 → null。 */
export function cursorLoginCommand(): string[] | null {
  const root = sdkRoot()
  return cursorSdkReady(root) ? ['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', process.execPath, hostScript(), ...cursorHostArgs('login', root)] : null
}

/** 刚登上:换掉没登录时起的那个进程。 */
export const recycleCursorLogin = (): void => killEngines()

// ── 会话记录 ─────────────────────────────────────────────────────────────────

let storeInst: CursorStore | null = null
let unregister: (() => void) | null = null

let checkpointTable: CodexCheckpoints | null = null
function checkpoints(): CodexCheckpoints {
  checkpointTable ??= createCodexCheckpoints({ file: join(app.getPath('userData'), 'cursor-turn-checkpoints.json') })
  return checkpointTable
}

function theStore(): CursorStore {
  storeInst ??= createCursorStore({
    root: join(base(), 'store'),
    checkpoints: checkpoints(),
    onError: (e) => console.warn(`[cursor] 会话记录:${e instanceof Error ? e.message : String(e)}`)
  })
  return storeInst
}

/** 有本机 Cursor 节点才把会话记录登记进历史侧栏,一条都没了就撤掉。幂等。 */
export function syncCursorStore(): void {
  if (localHarnesses().length === 0) {
    unregister?.()
    unregister = null
    return
  }
  unregister ??= registerLocalSessionStore(theStore())
}

export const cursorRecord = (id: string, cwd: string): CursorRecord => {
  syncCursorStore()
  return theStore().record(id, cwd)
}

export const cursorOwnsThread = (id: string): boolean => unregister !== null && theStore().owns('', id)

/** 接它的老对话用哪台节点:默认的那台优先。 */
export function cursorHarnessForThreads(): Harness | undefined {
  const local = localHarnesses()
  return local.find((h) => h.isDefault) ?? local[0]
}

// ── 后台问答、模型 ───────────────────────────────────────────────────────────

export const cursorOneShot = (harness: Harness): CursorOneShot => createCursorOneShot(cursorEngine(), { apiKey: cursorKeyOf(harness) })

export const cursorSlotModel = (harness: Harness, slot: ModelSlot): string | undefined => accountSlotModel('cursor', accountRecord(nodeAccountId(harness)), slot)

async function listModels(apiKey: string | undefined): Promise<CursorModelItem[]> {
  try {
    return await cursorEngine().models(apiKey)
  } catch (e) {
    const info = sdkErrorOf(e)
    throw info ? new Error(cursorErrorText(info, !!apiKey).text, { cause: e }) : e
  }
}

/** key 账号拉过目录就用目录;没拉过直接问。 */
export async function cursorEngineModels(harness: Harness): Promise<ModelChoice[]> {
  const account = accountRecord(nodeAccountId(harness))
  const own = account?.modelCatalog?.items.length ? accountModelChoices('cursor', account) : null
  return own ?? cursorModelChoices(await listModels(cursorKeyOf(harness)))
}

/** 拿一份 key 问它能用哪些模型(设置里的「刷新模型目录」)。 */
export const cursorCatalog = async (key: string): Promise<AccountModelCatalogItem[]> => (await listModels(key)).map((m) => ({ id: m.id }))

// ── 会话 ─────────────────────────────────────────────────────────────────────

/** 密钥和 sudo 密码卡。没有密码卡这条侧信道就都不接,request_secret 和说明也不给。 */
function sessionSecrets({ runId }: SessionConfig, handlers: SessionHandlers, promptId: CursorPromptId): CursorSecretsSetup | undefined {
  const ask = handlers.requestAskpassPassword
  if (!ask) return undefined
  const vault = secretVault()
  return {
    session: {
      vault,
      helperDir: app.getPath('userData'),
      sudoPassword: async (command, attempt, maxAttempts, signal) => {
        const password = await ask({ runId, requestId: promptId('askpass'), commandPreview: command, attempt, maxAttempts, kind: 'sudo', target: localCredentialTarget() }, signal)
        // 只记给没给,绝不记密码。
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

/** request_secret 自己会弹要值的卡,再过一张「AI 想执行操作」是重复确认。 */
const FAST_ALLOW: ReadonlySet<string> = new Set(['mcp__selena__request_secret'])

function brokerFor(harness: Harness) {
  return (config: SessionConfig, handlers: SessionHandlers, promptId: CursorPromptId, setup: CursorUserSetup | undefined): ApprovalBroker => {
    const { cwd, runId, projectId, sessPerm } = config
    const off = setup?.deny ?? []
    return createApprovalBroker(
      { cwd, runGate: true, simulateModes: true, integrationRead: true, extraFastAllow: FAST_ALLOW, cardCarriesAllowKey: false },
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

export function buildCursorLocalDriver(harness: Harness): CursorDriver {
  const broker = brokerFor(harness)
  return new CursorDriver(harness, {
    engine: cursorEngine,
    brokerFor: (...a) => askWithoutCard(broker(...a)),
    record: cursorRecord,
    apiKey: (c) => cursorKeyOf(nodeForProject(harness, c.projectId)),
    systemAppend: (c, secrets) => systemAppend(c.generalMode ?? false, c.projectId, secrets && 'cursor'),
    secrets: sessionSecrets,
    mcp: (config, handlers, promptId, setup, secretTools) =>
      localSessionMcp(
        config,
        secretTools,
        setup?.noAsk
          ? undefined
          : (signal) => ({ [CURSOR_ASK_SERVER]: cursorAskServer((questions) => handlers.requestAnswer({ runId: config.runId, requestId: promptId('ask'), questions }, signal)) })
      ),
    mcpUsable: () => listServers().length,
    userSetup: () => cursorUserSetup(toolPolicyForOptions(), listUserAgents()),
    commands: listUserCommands,
    settings: (cwd) => cursorSettings(cwd, homedir()),
    checkpoints: checkpoints(),
    compactTiming: { etaMs: () => compactEtaMs('cursor'), note: (ms) => void noteCompactDuration(ms, 'cursor') }
  })
}
