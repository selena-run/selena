// ─────────────────────────────────────────────────────────────────────────────
// 外部引擎(Codex、Cursor)的会话在 VM 上共用的那一半。NODE ONLY(零 electron)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 名单、审批、MCP 都由控制面随 `create` 送来、之后可以中途换(`set-perms` / `set-mcp`)。引擎自己的会话对象没有这两个口
// ——本机那条每次现读设置,用不着——所以套在外面,一种引擎不用各写一遍。

import { mkdirSync, realpathSync } from 'node:fs'
import { ETA_MIN_MS, ETA_SAMPLE_KEEP, etaFromSamples } from '../../../shared/compact-progress'
import type { ApprovalBroker } from '../../approval-broker'
import { coerceGatePerms } from '../../permission-core'
import type { BridgeableMcpServer } from '../../mcp-http-bridge'
import type { AgentSession, SessionConfig, SessionHandlers } from '../driver'
import type { SessionMcpOpener } from '../session-mcp'
import { engineEnv } from './engine-env'
import { createNodeBroker, nodeMcpGate } from './node-broker'
import { nodeSessionMcp } from './node-session-mcp'

export interface NodeEngineParts {
  /** 建好、解过软链的工作目录。会话记录按目录找,两边写法不一样就对不上。 */
  cwd: string
  /** `deny` = 工具开关里关掉、又没法从引擎手里拿走的那些,并进「永不允许」。 */
  broker: (permId: () => string, deny?: readonly string[]) => ApprovalBroker
  mcp: SessionMcpOpener
  /** 给引擎的会话对象补上中途换名单 / 换 MCP 的两个口。 */
  finish: (session: AgentSession) => AgentSession
}

/** 整理上下文要多久:只在内存里学,节点重启就从头来(一颗进度条的估计,不值得落盘)。一种引擎一份。 */
export function nodeCompactTiming(): { etaMs: () => number; note: (ms: number) => void } {
  const samples: number[] = []
  return {
    etaMs: () => etaFromSamples(samples, ETA_MIN_MS),
    note(ms) {
      if (!Number.isFinite(ms) || ms < 5_000 || ms > 20 * 60_000) return
      samples.push(Math.round(ms))
      if (samples.length > ETA_SAMPLE_KEEP) samples.shift()
    }
  }
}

/** `extraMcp` = 只有这个引擎要的进程内 server。 */
export function nodeEngineParts(config: SessionConfig, handlers: SessionHandlers, extraMcp?: (signal: AbortSignal) => Record<string, BridgeableMcpServer>): NodeEngineParts {
  mkdirSync(config.cwd, { recursive: true })
  const cwd = realpathSync(config.cwd)
  let perms = coerceGatePerms(config.permissions)
  let defs = config.mcpServers ?? {}
  return {
    cwd,
    broker: (permId, deny = []) =>
      createNodeBroker({
        cwd,
        runId: config.runId,
        runGate: true,
        simulateModes: true,
        getPerms: () => (deny.length > 0 ? { ...perms, deny: [...perms.deny, ...deny] } : perms),
        gate: nodeMcpGate(!!handlers.requestHostExec, () => defs),
        requestPermission: handlers.requestPermission,
        permId
      }),
    mcp: nodeSessionMcp({ handlers, defs: () => defs, cwd, baseEnv: engineEnv, ...(extraMcp ? { extra: extraMcp } : {}) }),
    finish: (session) => ({
      ...session,
      async setPermissions(rules) {
        perms = coerceGatePerms(rules)
      },
      async setMcp(id, enabled, all, servers) {
        // 拨关的那台定义留着:它在引擎的工具表里还在,名字和信任档还要认得出。
        if (servers) defs = { ...defs, ...servers }
        await session.setMcp?.(id, enabled, all, servers)
      }
    })
  }
}
