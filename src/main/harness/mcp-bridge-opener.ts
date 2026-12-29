// ─────────────────────────────────────────────────────────────────────────────
// 把一组 MCP server 登记到 McpHttpBridge 上,做成会话用的 opener(本机和 VM 节点共用)
// ─────────────────────────────────────────────────────────────────────────────
//
// 两头只在「有哪些 server」上不同:本机是进程内的 `selena` + 集成(local-session-mcp.ts),节点是宿主执行通道
// (node/node-session-mcp.ts);用户自配的那几台两边都由 Selena 自己当 client 连上游(mcp-upstream.ts)。
// 登记、会话里拨关、起名、作废这几件事只写在这儿。
//
// R7:零 electron。

import type { BridgeableMcpServer, McpHttpBridge } from '../mcp-http-bridge'
import type { WireMcpServer } from './driver'
import { upstreamMcpServer } from './mcp-upstream'
import type { SessionMcpOpener } from './session-mcp'

export interface BridgeOpenerOptions {
  bridge: () => McpHttpBridge
  /** 进程内的 server(每次开会话现造)。`signal` 在这份登记作废时 abort。 */
  inProcess: (signal: AbortSignal) => Record<string, BridgeableMcpServer>
  /** 用户自配的那几台(已按开关筛过)。`overrides` = 会话层开关此刻的完整表。 */
  user: (overrides?: Record<string, boolean>) => Record<string, WireMcpServer>
  /** stdio 上游的基础环境。 */
  baseEnv: () => Record<string, string | undefined>
  cwd: string | undefined
  /** 给人看的名字;认不出 → null。 */
  label: (key: string) => string | null
  /** 这个 key 归进程内的那台,用户配了同名的也不挂。 */
  reserved: string
}

export function bridgeMcpOpener(o: BridgeOpenerOptions): SessionMcpOpener {
  return async (authorize, overrides) => {
    const life = new AbortController()
    const servers: Record<string, BridgeableMcpServer> = { ...o.inProcess(life.signal) }
    const userKeys: string[] = []
    const baseEnv = o.baseEnv()
    for (const [id, w] of Object.entries(o.user(overrides))) {
      if (id === o.reserved) continue
      servers[id] = upstreamMcpServer(w.config, { baseEnv, ...(o.cwd ? { cwd: o.cwd } : {}) })
      userKeys.push(id)
    }
    // 会话里拨关的(composer 的 MCP 开关):Codex 的工具表开 thread 时就定了摘不掉,闸在这里 ——
    // 调用一律不转,告诉模型是被关了(不是「没有允许」,免得它换个参数再试)。
    const off = new Set<string>()
    const reg = await o.bridge().register({
      servers,
      authorize: async (call) =>
        off.has(call.server)
          ? { ok: false, message: `MCP 服务器「${o.label(call.server) ?? call.server}」在这段对话里被关掉了,别再调它的工具。` }
          : authorize(call)
    })
    return {
      servers: Object.entries(reg.urls).map(([key, url]) => ({ key, url, headers: { ...reg.headers } })),
      userKeys,
      label: o.label,
      setEnabled: (key, on) => {
        if (!Object.prototype.hasOwnProperty.call(reg.urls, key)) return false
        if (on) off.delete(key)
        else off.add(key)
        return true
      },
      close: () => {
        life.abort()
        reg.close()
      }
    }
  }
}
