// ─────────────────────────────────────────────────────────────────────────────
// VM 上非 Claude 引擎的会话挂哪些 MCP(宿主执行通道 + 用户自配的)。NODE ONLY(零 electron)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 一个节点进程一个 McpHttpBridge(懒启动,127.0.0.1 随机端口)。和 VM 上的 Claude 会话给的是同一组:
//   · `selena_host`(run_on_host 那几个),只在控制面说这段会话开了通道时有;
//   · 用户 mcp.json 里开着的那几台,定义(含解密后的密钥)随 create 过 wire,之后由 `set-mcp` 补。
// 没有 mac 的 `selena`(记忆 / 历史 / 密钥)和外部集成 —— 它们的数据都在 mac 上。

import { createMcpHttpBridge, type BridgeableMcpServer, type McpHttpBridge } from '../../mcp-http-bridge'
import type { SessionHandlers, WireMcpServer } from '../driver'
import { bridgeMcpOpener } from '../mcp-bridge-opener'
import type { SessionMcpOpener } from '../session-mcp'
import { createHostExecMcpServer, HOST_EXEC_SERVER } from './host-exec-tool'

let bridge: McpHttpBridge | null = null

function theBridge(): McpHttpBridge {
  if (!bridge) bridge = createMcpHttpBridge({ log: (m) => console.warn(`[harness-node] ${m}`) })
  return bridge
}

export interface NodeSessionMcpOptions {
  handlers: Pick<SessionHandlers, 'requestHostExec' | 'requestHostRunCtl'>
  /** 现读:开 thread 之前又打开了一台的话,它的定义已经补进来了。 */
  defs: () => Record<string, WireMcpServer>
  cwd: string
  /** stdio 上游的基础环境(已摘掉节点自己的令牌)。 */
  baseEnv: () => Record<string, string | undefined>
  /** 只有这个引擎要的进程内 server(Cursor 的提问工具)。 */
  extra?: (signal: AbortSignal) => Record<string, BridgeableMcpServer>
}

export function nodeSessionMcp(o: NodeSessionMcpOptions): SessionMcpOpener {
  const { requestHostExec, requestHostRunCtl } = o.handlers
  return bridgeMcpOpener({
    bridge: theBridge,
    inProcess: (signal): Record<string, BridgeableMcpServer> => ({
      ...(requestHostExec ? { [HOST_EXEC_SERVER]: createHostExecMcpServer(requestHostExec, signal, requestHostRunCtl).instance as unknown as BridgeableMcpServer } : {}),
      ...o.extra?.(signal)
    }),
    // 送过来的就是开着的那几台;会话里又关掉的在 overrides 里是 false。
    user: (overrides) => Object.fromEntries(Object.entries(o.defs()).filter(([id]) => overrides?.[id] !== false)),
    baseEnv: o.baseEnv,
    cwd: o.cwd,
    label: (key) => (key === HOST_EXEC_SERVER ? '宿主执行通道' : (o.defs()[key]?.name ?? null)),
    reserved: HOST_EXEC_SERVER
  })
}

/** 测试 / 退出时关掉监听。 */
export async function disposeNodeMcpBridge(): Promise<void> {
  const b = bridge
  bridge = null
  await b?.close()
}
