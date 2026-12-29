// ─────────────────────────────────────────────────────────────────────────────
// 本机 Codex 会话的 MCP 绑定(多引擎 P3;12-23 B6 加上用户自配的)—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 一个 Selena 进程一个 McpHttpBridge(懒启动,第一段要用的会话来了才监听 127.0.0.1 随机端口)。
// 每段会话开 thread 前调 opener,把这几台登记上去,会话结束作废:
//   · 进程内的:`selena` + 已连接的集成(和 Claude 会话同一个构造函数),每次现造新实例;
//   · 用户在 mcp.json 里自配的 stdio / http / sse(B6):Selena 自己当 client 连上游
//     (harness/mcp-upstream.ts),和 Claude 会话同一份名单 —— 会话层 → 项目层 → 全局的开关
//     (`buildMcpServersForWire`),key 就是 server id,工具名 `mcp__<id>__<tool>` 和 Claude 那边一样。
//     同名时进程内的 `selena` 赢,别的进程内 server 让给用户配的(同 buildMcpServers)。
//
// request_secret 只在这段会话真的接上了密钥通道时才挂(`secretTools`,由 codex-local 给;值经 PreToolUse hook
// 送进命令,见 codex/codex-secrets.ts)。秘书不给 —— 和 Claude 那边一样。

import { buildInProcessMcpServers, buildMcpServersForWire, getMcpServerMeta } from '../mcp'
import { createMcpHttpBridge, type BridgeableMcpServer, type McpHttpBridge } from '../mcp-http-bridge'
import { cachedShellEnv } from '../shell-env'
import type { SecretToolsCtx } from '../butler-tools/secrets'
import type { SessionConfig, WireMcpServer } from './driver'
import { bridgeMcpOpener } from './mcp-bridge-opener'
import type { SessionMcpOpener } from './session-mcp'

let bridge: McpHttpBridge | null = null

function theBridge(): McpHttpBridge {
  if (!bridge) bridge = createMcpHttpBridge({ log: (m) => console.warn(`[mcp-bridge] ${m}`) })
  return bridge
}

/**
 * 这段会话的 opener(Codex / Cursor 驱动注入给会话)。`secretTools` 的 signal 在这份登记作废时 abort(撤掉还挂着的要值卡)。
 * `extra` = 只有这个引擎要的进程内 server(Cursor 的提问工具),signal 同上。
 */
export function localSessionMcp(
  config: SessionConfig,
  secretTools?: (signal: AbortSignal) => SecretToolsCtx,
  extra?: (signal: AbortSignal) => Record<string, BridgeableMcpServer>
): SessionMcpOpener {
  const projectId = config.projectId
  return openerOf(
    (signal) => buildInProcessMcpServers({ ...(projectId ? { projectId } : {}), session: config.runId, ...(secretTools ? { secrets: secretTools(signal) } : {}), integrationWrites: true }),
    (overrides) => buildMcpServersForWire(projectId ? { projectId } : {}, overrides ?? config.mcpOverrides ?? {}),
    config.cwd,
    extra
  )
}

/**
 * 秘书在 Codex 上的那份:同 `buildMcpServers()` —— 她的 `selena` 工具 + 已连接集成里作者标了 butler 的
 * + 用户自配的(全局开着的那些,秘书不属于任何项目,没有项目层 / 会话层)。
 */
export function butlerSessionMcp(cwd?: string): SessionMcpOpener {
  return openerOf(() => buildInProcessMcpServers({}), () => buildMcpServersForWire({}, {}), cwd)
}

/** 秘书此刻该有、全局开着的用户自配 server(reconnect_tools 补全集时要说清哪几台要新开对话才挂得上)。 */
export function butlerWantedUserMcp(): string[] {
  return Object.keys(buildMcpServersForWire({}, {})).filter((id) => id !== 'selena')
}

function openerOf(
  build: (signal: AbortSignal) => ReturnType<typeof buildInProcessMcpServers>,
  user: (overrides?: Record<string, boolean>) => Record<string, WireMcpServer>,
  cwd: string | undefined,
  extra?: (signal: AbortSignal) => Record<string, BridgeableMcpServer>
): SessionMcpOpener {
  return bridgeMcpOpener({
    bridge: theBridge,
    inProcess: (signal) => ({
      ...Object.fromEntries(Object.entries(build(signal)).map(([key, cfg]) => [key, cfg.instance as unknown as BridgeableMcpServer])),
      ...extra?.(signal)
    }),
    user,
    baseEnv: () => cachedShellEnv() ?? process.env,
    cwd,
    label: (key) => getMcpServerMeta(key)?.name ?? null,
    reserved: 'selena'
  })
}

/** 退出时(或测试)关掉监听。 */
export async function disposeLocalMcpBridge(): Promise<void> {
  const b = bridge
  bridge = null
  await b?.close()
}
