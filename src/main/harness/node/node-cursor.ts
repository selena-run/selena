// ─────────────────────────────────────────────────────────────────────────────
// Cursor 在执行节点上的绑定(本机那份是 ../cursor-local.ts)。NODE ONLY(零 electron)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 会话、翻译、历史都是 cursor/ 里同一份代码,这里只换注入:
//   · 进程:整台节点共用一个 cursor-host(node-cursor-sdk.ts),没有会话占着之后空闲自己退。
//   · 用户配的子代理 / 命令 / 工具开关:随 `create` 过来的那一刻的快照。
//   · 没有的:Selena 的记忆 / 历史(数据在 mac)、「agent 命令用的 shell」(那是 mac 上的路径)。
//   · 账号:`gatewayAccount` 有值就用那份 API key(跟着请求进子进程,不落盘);没有就用这台 VM 里 Cursor 自己的登录,
//     和 mac 上的是两份。带来的账号缺 key 就报错,不悄悄换成 VM 自己的那份。

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelChoice } from '../../../shared/agent'
import type { EngineLogin } from '../../../shared/engine-detect'
import type { Harness } from '../../../shared/harness'
import { coerceToolPolicy } from '../../../shared/tool-policy'
import { CURSOR_SUDO_GUIDE, GENERAL_SYSTEM_APPEND, SELENA_SYSTEM_APPEND } from '../../agent-system-prompt'
import type { BridgeableMcpServer } from '../../mcp-http-bridge'
import { createSecretVault, type SecretVault } from '../../secret-vault'
import { registerLocalSessionStore } from '../../session-store'
import { nodeCredentialTarget } from '../../sudo-askpass'
import { SNAP_INDEX_NAME_NODE, snapshotWorktree } from '../../turn-snapshot'
import { createCodexCheckpoints } from '../codex-checkpoints'
import type { CodexCheckpoints } from '../codex/codex-fork'
import { askWithoutCard, CURSOR_ASK_SERVER, cursorAskServer } from '../cursor/cursor-ask-tool'
import { CursorDriver, type CursorPromptId, type CursorSecretsSetup } from '../cursor/cursor-driver'
import { createCursorEngine, sdkErrorOf, type CursorEngine } from '../cursor/cursor-engine'
import { cursorSettings } from '../cursor/cursor-launch'
import { cursorModelChoices } from '../cursor/cursor-models'
import { cursorErrorText } from '../cursor/cursor-session'
import { createCursorStore, type CursorStore } from '../cursor/cursor-store'
import { cursorUserSetup } from '../cursor/cursor-user-setup'
import type { AgentSession, SessionConfig, SessionHandlers } from '../driver'
import type { EngineChild } from '../engine-connection'
import { COLIMA_HARNESS } from './colima-manifest'
import { engineEnv } from './engine-env'
import { nodeCompactTiming, nodeEngineParts } from './node-engine-session'
import { nodeStateDir } from './state-dir'
import { nodeCursorDir, nodeCursorHostArgv, nodeCursorReady, nodeCursorSdkRoot, NODE_CURSOR_MISSING } from './node-cursor-sdk'

const HARNESS: Harness = { ...COLIMA_HARNESS, runtime: 'cursor' }

// ── 进程 ─────────────────────────────────────────────────────────────────────

let engine: CursorEngine | null = null

function theEngine(): CursorEngine {
  engine ??= createCursorEngine({
    spawn: (): EngineChild => {
      if (!nodeCursorReady()) throw new Error(NODE_CURSOR_MISSING)
      return spawn(process.execPath, nodeCursorHostArgv('serve', nodeCursorSdkRoot()), { stdio: ['pipe', 'pipe', 'pipe'], env: engineEnv() })
    },
    onProtocolError: (detail) => console.warn(`[harness-node] cursor 协议错误:${detail}`)
  })
  return engine
}

/** 测试 / 刚登上时:收掉起着的进程。开着的会话报「已经退出」,下一句带着 resume 重建(serve.ts)。 */
export async function disposeNodeCursor(): Promise<void> {
  const e = engine
  engine = null
  await e?.dispose()
}

let lastLogin: 'in' | 'out' | null = null
/** 每次问到登录状态时喂进来:「没登录」变成「登上了」⇒ 换掉没登录时起的那个进程。只认明确问到的两种。 */
export function noteCursorLogin(state: EngineLogin['state']): void {
  if (state !== 'in' && state !== 'out') return
  const was = lastLogin
  lastLogin = state
  if (state === 'in' && was === 'out') void disposeNodeCursor()
}

export async function nodeCursorModels(): Promise<ModelChoice[]> {
  try {
    return cursorModelChoices(await theEngine().models())
  } catch (e) {
    const info = sdkErrorOf(e)
    throw info ? new Error(cursorErrorText(info, false).text, { cause: e }) : e
  }
}

// ── 会话记录 ─────────────────────────────────────────────────────────────────

let checkpointTable: CodexCheckpoints | null = null
const checkpoints = (): CodexCheckpoints =>
  (checkpointTable ??= createCodexCheckpoints({
    file: join(nodeCursorDir(), 'turn-checkpoints.json'),
    snapshot: (dir, keep) => snapshotWorktree(dir, SNAP_INDEX_NAME_NODE, keep)
  }))

let store: CursorStore | null = null

/** 登记进 session-store。读记录不用起进程、也不用装着 SDK,所以每条要找会话的路都先叫它一声。 */
export function nodeCursorStore(): CursorStore {
  if (store) return store
  store = createCursorStore({
    root: join(nodeCursorDir(), 'store'),
    checkpoints: checkpoints(),
    onError: (e) => console.warn(`[harness-node] cursor 会话记录:${e instanceof Error ? e.message : String(e)}`)
  })
  registerLocalSessionStore(store)
  return store
}

// ── 一段会话 ─────────────────────────────────────────────────────────────────

const keyOf = (config: Pick<SessionConfig, 'gatewayAccount'>): string | undefined => {
  if (!config.gatewayAccount) return undefined
  if (!config.gatewayAccount.token) throw new Error('这个 Grok Build 账号还没填 API key,去「设置 → 模型 → 引擎和账号」里点它的「编辑」。')
  return config.gatewayAccount.token
}

const compactTiming = nodeCompactTiming()

/** 节点没有密钥(值都在 mac 上),这份恒空;只接 sudo:问的是这台 VM 的密码。 */
let emptyVault: SecretVault | null = null

function sessionSecrets({ runId }: SessionConfig, handlers: SessionHandlers, promptId: CursorPromptId): CursorSecretsSetup | undefined {
  const ask = handlers.requestAskpassPassword
  if (!ask) return undefined
  emptyVault ??= createSecretVault({ remembered: { get: () => null, set: () => false, delete: () => undefined, list: () => [] } })
  return {
    session: {
      vault: emptyVault,
      helperDir: nodeStateDir(),
      sudoPassword: (command, attempt, maxAttempts, signal) =>
        ask({ runId, requestId: promptId('askpass'), commandPreview: command, attempt, maxAttempts, kind: 'sudo', target: nodeCredentialTarget() }, signal)
    }
  }
}

export function createNodeCursorSession(config: SessionConfig, handlers: SessionHandlers): AgentSession {
  const setup = cursorUserSetup(
    coerceToolPolicy(config.toolPolicy),
    Object.entries(config.agents ?? {}).map(([name, a]) => ({ name, ...a }))
  )
  const { runId } = config
  const ask = (signal: AbortSignal): Record<string, BridgeableMcpServer> => ({
    [CURSOR_ASK_SERVER]: cursorAskServer((questions) => handlers.requestAnswer({ runId, requestId: `${runId}:ask:${randomBytes(9).toString('base64url')}`, questions }, signal))
  })
  const parts = nodeEngineParts(config, handlers, setup.noAsk ? undefined : ask)
  const session = new CursorDriver(HARNESS, {
    engine: theEngine,
    brokerFor: (_c, _h, promptId) => askWithoutCard(parts.broker(() => promptId('perm'), setup.deny)),
    apiKey: keyOf,
    record: (id, cwd) => nodeCursorStore().record(id, cwd),
    systemAppend: (c, sudo) => [c.generalMode ? GENERAL_SYSTEM_APPEND : SELENA_SYSTEM_APPEND, ...(sudo ? [CURSOR_SUDO_GUIDE] : [])].join('\n\n'),
    secrets: sessionSecrets,
    mcp: () => parts.mcp,
    userSetup: () => setup,
    commands: (c) => (c.commands ?? []).filter((x) => typeof x?.slug === 'string' && typeof x.body === 'string'),
    settings: (cwd) => cursorSettings(cwd, homedir()),
    checkpoints: checkpoints(),
    compactTiming
  }).createSession({ ...config, cwd: parts.cwd }, handlers)
  return parts.finish(session)
}
