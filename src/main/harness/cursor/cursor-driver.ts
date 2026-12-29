// ─────────────────────────────────────────────────────────────────────────────
// Cursor 的 HarnessDriver
// ─────────────────────────────────────────────────────────────────────────────
//
// 无状态:会话状态在 createCursorSession 里,进程在 CursorEngine 里。碰设置 / 审计 / 子进程的都由调用方注入 ——
// 本机的绑定在 `harness/cursor-local.ts`。R7:不许 import electron。

import { randomBytes } from 'node:crypto'
import type { ApprovalBroker } from '../../approval-broker'
import type { SecretToolsCtx } from '../../butler-tools/secrets'
import type { Harness, HarnessCaps } from '../../../shared/harness'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from '../driver'
import type { SessionMcpOpener } from '../session-mcp'
import type { CursorEngine } from './cursor-engine'
import type { CursorSessionSecrets } from './cursor-secrets'
import { createCursorSession, type CursorRecord, type CursorSessionDeps } from './cursor-session'
import type { CursorUserSetup } from './cursor-user-setup'

/** 接上了的才写 true:界面按这张表降级。 */
export const CURSOR_CAPS: HarnessCaps = {
  resume: true,
  fork: true,
  rewind: true, // 只还原文件(每轮开头的工作区快照),对话不回退
  setModel: true,
  setEffort: true,
  setMode: true,
  thinking: true,
  perToolApproval: true,
  images: true,
  usage: false, // 说的是 Claude 账号的套餐窗口
  engineUsage: false, // SDK 不给额度
  supportedModels: true,
  sideQuestion: false, // SDK 没有「带着上下文、不进对话」的问法
  stopTask: false, // SDK 只能停整轮
  fileRead: true,
  fileWrite: true,
  vcs: true,
  terminal: true,
  run: true,
  preview: true,
  skills: false,
  hostExec: false,
  mcpUsable: 0
}

export type CursorPromptId = (kind: 'perm' | 'ask' | 'askpass') => string

/** `tools` 缺席 = 只接 sudo,不给 request_secret(VM)。 */
export interface CursorSecretsSetup {
  session: CursorSessionSecrets
  tools?: (signal: AbortSignal) => SecretToolsCtx
}

export interface CursorDriverDeps {
  engine: (config: SessionConfig) => CursorEngine
  /** 一段会话一个 Broker。`setup.deny` 要并进「永不允许」。 */
  brokerFor: (config: SessionConfig, handlers: SessionHandlers, promptId: CursorPromptId, setup: CursorUserSetup | undefined) => ApprovalBroker
  record: (agentId: string, cwd: string) => CursorRecord
  /** `secrets` = 这段会话接了密钥 / sudo。 */
  systemAppend?: (config: SessionConfig, secrets: boolean) => string | undefined
  /** Selena 的 MCP 工具(含提问工具,`setup.noAsk` 时不给)。 */
  mcp?: (config: SessionConfig, handlers: SessionHandlers, promptId: CursorPromptId, setup: CursorUserSetup | undefined, secretTools?: CursorSecretsSetup['tools']) => SessionMcpOpener
  /** 密钥注入 / 遮挡 + sudo 密码卡。缺席或回 undefined = 不接。 */
  secrets?: (config: SessionConfig, handlers: SessionHandlers, promptId: CursorPromptId) => CursorSecretsSetup | undefined
  mcpUsable?: () => number
  apiKey?: (config: SessionConfig) => string | undefined
  /** 开会话时取一次,改了下一段新对话生效(同 Claude)。 */
  userSetup?: (config: SessionConfig) => CursorUserSetup
  commands?: (config: SessionConfig) => CursorSessionDeps['commands']
  settings?: (cwd: string) => CursorSessionDeps['settings']
  checkpoints?: CursorSessionDeps['checkpoints']
  compactTiming?: CursorSessionDeps['compactTiming']
  onThread?: CursorSessionDeps['onThread']
}

export class CursorDriver implements HarnessDriver {
  constructor(
    readonly harness: Harness,
    private readonly deps: CursorDriverDeps
  ) {}

  capabilities(): HarnessCaps {
    return { ...CURSOR_CAPS, mcpUsable: this.deps.mcpUsable?.() ?? CURSOR_CAPS.mcpUsable }
  }

  createSession(config: SessionConfig, handlers: SessionHandlers): AgentSession {
    const d = this.deps
    let seq = 0
    const promptId: CursorPromptId = (kind) => `${config.runId}:${kind}:${++seq}:${randomBytes(9).toString('base64url')}`
    const setup = d.userSetup?.(config)
    const secrets = d.secrets?.(config, handlers, promptId)
    const systemAppend = d.systemAppend?.(config, secrets !== undefined)
    const apiKey = d.apiKey?.(config)
    const commands = d.commands?.(config)
    const settings = d.settings?.(config.cwd)
    return createCursorSession(config, handlers, {
      engine: d.engine(config),
      broker: d.brokerFor(config, handlers, promptId, setup),
      record: d.record,
      ...(systemAppend ? { systemAppend } : {}),
      ...(d.mcp ? { mcp: d.mcp(config, handlers, promptId, setup, secrets?.tools) } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(secrets ? { secrets: secrets.session } : {}),
      ...(setup?.agents ? { agents: setup.agents } : {}),
      ...(setup?.disallowedTools.length ? { disallowedTools: setup.disallowedTools } : {}),
      ...(settings ? { settings } : {}),
      ...(commands?.length ? { commands } : {}),
      ...(d.checkpoints ? { checkpoints: d.checkpoints } : {}),
      ...(d.compactTiming ? { compactTiming: d.compactTiming } : {}),
      ...(d.onThread ? { onThread: d.onThread } : {})
    })
  }
}
