// ─────────────────────────────────────────────────────────────────────────────
// 非 Claude 引擎的会话怎么拿到 Selena 的 MCP 工具(多引擎 P3)
// ─────────────────────────────────────────────────────────────────────────────
//
// 驱动注入一个 `SessionMcpOpener`;会话开 thread / session 之前调它一次,交出自己的审批回调,
// 拿回一组 streamable-http 端点(McpHttpBridge 上的,带这段会话的 token)。会话结束 `close()`。
//
// 全部是 bridge 托管的:进程内的 `selena` + 已连接的集成,以及(Codex,12-23 B6)用户在 mcp.json 里
// 自配的 stdio / http —— 那几台由 Selena 自己当 client 连上游(mcp-upstream.ts),**不**原样写进引擎的
// 配置:那样调用的闸就落在「引擎自己问不问」上(Codex 按工具注解可能不问、Cursor 未必问),绕过 Selena 的名单。
//
// 审批两层只弹一张卡:闸在 bridge 的 `tools/call`(authorize → Broker,`mcp__<key>__<tool>`);
// 引擎自己来要审批时,会话对 bridge 托管的 server 直接放行(`bridged` 集合),别的 server 才走 Broker。
//
// R7:零 electron。

import type { BridgeToolCall, BridgeVerdict } from '../mcp-http-bridge'

export interface SessionMcpEndpoint {
  /** `mcp__<key>__<tool>` 的那一段,也是引擎那边的 server 名。 */
  key: string
  url: string
  headers: Record<string, string>
}

export interface SessionMcp {
  /** 都是 bridge 托管的(调用已经在 bridge 上过闸)。 */
  servers: SessionMcpEndpoint[]
  /** 其中哪几台是用户在 mcp.json 里自配的(key = server id)。缺席 = 没有。 */
  userKeys?: string[]
  /** 给人看的名字(「设置 → 扩展」里那个);没挂上的那台也问得到。缺席 / null = 用 key。 */
  label?(key: string): string | null
  /**
   * 会话里拨开 / 拨关一台(composer 的 MCP 开关)。引擎的工具表开 thread 时就定了,拨关只能在闸上拦;
   * 开 thread 时没挂上的那台拨开也挂不上 —— 回 false,调用方要如实说「新开对话才生效」。
   */
  setEnabled?(key: string, on: boolean): boolean
  /** 作废 token、收回挂着的审批。幂等。 */
  close(): void
}

export type SessionMcpAuthorize = (call: BridgeToolCall) => Promise<BridgeVerdict>

/**
 * null = 这段会话没有可挂的(或这台引擎不接)。`overrides`:会话层的 MCP 开关此刻的完整表
 * (开会话之后、开 thread 之前拨过的也算);缺席 = 用开会话那一刻的。
 */
export type SessionMcpOpener = (authorize: SessionMcpAuthorize, overrides?: Record<string, boolean>) => Promise<SessionMcp | null>

/** Broker 判决里 bridge 用得上的那一截(`BrokerOutcome` 直接满足)。 */
export type SessionMcpDecision = { behavior: 'allow' } | { behavior: 'deny'; message?: string }

/**
 * 会话用:把 Broker 包成 bridge 的 authorize。不批的**原话**给模型看 —— 秘书的 `decideButlerTool`
 * 说的是「秘书不能直接改外部系统…」这类告诉模型该怎么改道的话,换成一句泛泛的「没有允许」
 * 模型就只会原样重试(12-23 A5)。原话为空才退回泛泛那句;被停止的调用一律说「已取消」。
 */
export function brokerAuthorize(decide: (tool: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<SessionMcpDecision>): SessionMcpAuthorize {
  return async ({ server, tool, args, signal }) => {
    const name = `mcp__${server}__${tool}`
    const r = await decide(name, args, signal)
    if (r.behavior === 'allow') return { ok: true }
    if (signal.aborted) return { ok: false, message: '这次调用已取消。' }
    return { ok: false, message: r.message?.trim() || `用户没有允许调用 ${name}。` }
  }
}
