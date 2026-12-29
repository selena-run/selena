// ─────────────────────────────────────────────────────────────────────────────
// 通用 ACP HarnessDriver(多引擎 P2-1d)
// ─────────────────────────────────────────────────────────────────────────────
//
// 一个 driver 实例绑一份 AcpProfile(Cursor、codex-acp…):会话状态在 createAcpSession 产出的
// AgentSession 里,进程在 AcpEngine 里。碰设置 / 审计 / 子进程 / 渲染层广播的东西(Broker 的 deps、
// spawn、onModeChanged)全由调用方注入 —— 这里保持零 electron(R7)。
//
// ⚠️ 还没有登记进 ENGINE_MAIN(cursor 的 implemented 仍为 false):profile 要等 Cursor 真机实测后才
//    能填(任务 P2-2),codex-acp 只是测试载具(Codex 的产品路线是原生 app-server)。

import { randomBytes } from 'node:crypto'
import type { AgentMode } from '../../../shared/agent'
import type { Harness, HarnessCaps } from '../../../shared/harness'
import type { ApprovalBroker } from '../../approval-broker'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from '../driver'
import type { SessionMcpOpener } from '../session-mcp'
import type { AcpEngine } from './acp-engine'
import { createAcpSession } from './acp-session'

/**
 * ACP 引擎的能力矩阵(第一期)。和 CODEX_CAPS 一样:没接上的写 false,界面按这张表降级。
 */
export const ACP_CAPS: HarnessCaps = {
  resume: true, // session/load(agentCapabilities.loadSession 为 false 的 agent 会在 load 时报错,原话给用户)
  fork: false, // 协议里的 session/fork 还是 unstable
  rewind: false, // ACP 没有检查点
  setModel: true,
  setEffort: false, // 没有统一参数,各家是自己的 config option
  setMode: true,
  thinking: true,
  perToolApproval: true,
  images: false, // send 已按 promptCapabilities.image 带图;待真机核过再翻
  usage: false, // 额度协议是各家扩展(codex-acp 的 quota/status_update),第一期不接
  supportedModels: true,
  sideQuestion: false, // 协议里没有
  stopTask: false, // 协议里只有停整轮(session/cancel)
  // 本机跑:项目目录就在这台机器上,五个面板照常。
  fileRead: true,
  fileWrite: true,
  vcs: true,
  terminal: true,
  run: true,
  preview: true,
  skills: false,
  hostExec: false,
  // 数的是用户在 mcp.json 里自配的(见 HarnessCaps.mcpUsable)。P3 只经 bridge 挂进程内的
  // `selena` + 集成(agent 报 mcpCapabilities.http 才挂),自配的还不转(§5.5)。
  mcpUsable: 0
}

export interface AcpDriverDeps {
  /** 这个 harness 的引擎(进程级共享)。 */
  engine: () => AcpEngine
  /** 一段会话一个 Broker(全放行开关是会话级状态);promptId 和会话共用,同 CodexDriverDeps。 */
  brokerFor: (config: SessionConfig, handlers: SessionHandlers, promptId: (kind: 'perm' | 'ask') => string) => ApprovalBroker
  /** agent 自己进出了方案模式:main 侧绑到 noteRemoteTabOptions(同 agent.ts 的 noteModeChanged)。 */
  onModeChanged?: (runId: string, mode: AgentMode) => void
  /** Selena 的 MCP 工具(P3,McpHttpBridge)。缺席 = 不挂。 */
  mcp?: (config: SessionConfig) => SessionMcpOpener
}

export class AcpDriver implements HarnessDriver {
  constructor(
    readonly harness: Harness,
    private readonly deps: AcpDriverDeps
  ) {}

  capabilities(): HarnessCaps {
    return { ...ACP_CAPS }
  }

  createSession(config: SessionConfig, handlers: SessionHandlers): AgentSession {
    let seq = 0
    const promptId = (kind: 'perm' | 'ask'): string => `${config.runId}:${kind}:${++seq}:${randomBytes(9).toString('base64url')}`
    const onModeChanged = this.deps.onModeChanged
    return createAcpSession(config, handlers, {
      engine: this.deps.engine(),
      broker: this.deps.brokerFor(config, handlers, promptId),
      ...(onModeChanged ? { onModeChanged: (m: AgentMode) => onModeChanged(config.runId, m) } : {}),
      ...(this.deps.mcp ? { mcp: this.deps.mcp(config) } : {})
    })
  }
}
