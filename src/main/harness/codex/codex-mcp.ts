// ─────────────────────────────────────────────────────────────────────────────
// 一段 Codex 会话的 MCP:向 McpHttpBridge 登记、启动状态、重连、工具审批(P3;12-23 从 codex-session.ts 拆出)
// ─────────────────────────────────────────────────────────────────────────────
//
// `opener` 给了就在开 thread 前登记,thread/start|resume 的 `config.mcp_servers` 逐 thread 带上端点和 token
// (12-22 实测逐 thread 生效)。调用的闸在 bridge;Codex 自己来要审批(`mcpServer/elicitation/request`,
// `_meta.codex_approval_kind: mcp_tool_call`)时,bridge 托管的 server 直接 accept,别的 server(用户 ~/.codex 里配的)走 Broker。
//
// R7:不许 import electron。

import type { AgentEvent } from '../../../shared/agent'
import { brokerAuthorize, type SessionMcp, type SessionMcpOpener } from '../session-mcp'
import type { CodexEngine } from './codex-engine'
import type { McpServerElicitationRequestParams } from './codex-protocol.gen'

/** 开 thread 时挂上的一台 MCP server 此刻的样子(Codex 的 `mcpServer/startupStatus/updated`)。 */
export interface CodexMcpLive {
  key: string
  label: string
  /** Codex 报的原值:starting / ready / failed / cancelled。还没报过 = 'unknown'。 */
  status: string
  error: string | null
  /** 用户在 mcp.json 里自配的(不是进程内的 selena / 集成)。 */
  user: boolean
}

/**
 * 会话里的 MCP 控制(秘书的 reconnect_tools 用)。实测 0.179.0(12-23):`mcpServerStatus/list` 对 thread
 * config 里的 server 回空表,状态只能从启动通知攒;`config/mcpServer/reload` 只认 `{}`(带 threadId 是 -32600),
 * 是**全局**的 —— 每台都重报一遍 starting→ready,但只有失败的那台真的重新握手。
 */
export interface CodexMcpControl {
  /** 开 thread 时挂上的那几台(还没开 thread → 空表)。 */
  status(): CodexMcpLive[]
  /** 让 Codex 重连失败的那几台,等 `keys` 每台报出 starting 以外的状态(最多 timeoutMs)。 */
  reload(keys: string[], timeoutMs?: number): Promise<void>
}

const MCP_RELOAD_WAIT_MS = 30_000
/** 连不上的报错原文很长(Rust 的 transport 类型名套了五层),给人看截到这么长。 */
const MCP_ERROR_CAP = 300

/**
 * bridge 上的工具调用要等人批(卡片可能挂很久):Codex 默认的工具超时会先把调用掐掉。
 * 30 分钟,和卡片自己的上限同一个量级。
 */
export const MCP_TOOL_TIMEOUT_SEC = 1800

const ELICIT_ACCEPT = { action: 'accept', content: {}, _meta: null }
const ELICIT_DECLINE = { action: 'decline', content: null, _meta: null }

/** SessionMcp → thread/start|resume 的 `config.mcp_servers`。 */
export function codexMcpConfig(mcp: SessionMcp): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const s of mcp.servers) out[s.key] = { url: s.url, http_headers: s.headers, tool_timeout_sec: MCP_TOOL_TIMEOUT_SEC }
  return out
}

type Judge = Parameters<typeof brokerAuthorize>[0]

export interface CodexSessionMcp {
  /** 开 thread 前登记(只登记一次)。挂不上不抛。 */
  open(): Promise<void>
  /** 登记好的 → `config.mcp_servers`;没有就是 null。 */
  threadConfig(): Record<string, unknown> | null
  close(): void
  /** `mcpServer/startupStatus/updated`。 */
  onStatus(params: Record<string, unknown>): void
  /** `mcpServer/elicitation/request`。 */
  elicit(p: McpServerElicitationRequestParams, signal: AbortSignal): Promise<typeof ELICIT_ACCEPT | typeof ELICIT_DECLINE>
  setEnabled(id: string, enabled: boolean, all: Record<string, boolean>): void
  control: CodexMcpControl
}

export function createCodexSessionMcp(host: {
  engine: CodexEngine
  runId: string
  /** 缺席 = 不挂 Selena 的工具。 */
  opener: SessionMcpOpener | undefined
  /** 会话层 MCP 开关(composer 拨过的)。 */
  overrides: Record<string, boolean> | undefined
  judge: Judge
  emit: (e: AgentEvent) => void
  threadId: () => string | null
  ended: () => boolean
}): CodexSessionMcp {
  const { engine, runId, emit } = host
  /** 向 bridge 登记的这一份(开 thread 前登记一次,end / 进程没了时作废)。 */
  let mcp: SessionMcp | null = null
  /** bridge 托管的 server 名:Codex 来要审批时直接放行(闸在 bridge 上)。 */
  const bridged = new Set<string>()
  /** 会话层 MCP 开关的完整表(composer 拨过的跟着变;开 thread 时按它挂)。 */
  let overrides: Record<string, boolean> = { ...(host.overrides ?? {}) }
  /** 挂上的每台最近一次启动状态(`mcpServer/startupStatus/updated`)。 */
  const mcpLive = new Map<string, { status: string; error: string | null }>()
  /** 等启动状态的(reload)。 */
  const mcpWatchers = new Set<() => void>()
  /** 已经说过「没连上」的(恢复 ready 后清掉,再断再说)。 */
  const mcpWarned = new Set<string>()

  async function open(): Promise<void> {
    if (!host.opener || mcp) return
    try {
      const got = await host.opener(brokerAuthorize(host.judge), overrides)
      if (!got) return
      // 登记期间会话被关了:立刻作废,别留一个没人收的 token。
      if (host.ended()) return got.close()
      mcp = got
      for (const s of got.servers) bridged.add(s.key)
    } catch (err) {
      // 挂不上不挡这一轮:没有 Selena 的工具也能干活,说一声。
      emit({ kind: 'notice', runId, level: 'warn', text: `Selena 的工具这次没挂上(${err instanceof Error ? err.message : String(err)}),这段会话里用不了。` })
    }
  }

  function close(): void {
    mcp?.close()
    mcp = null
    mcpLive.clear()
    for (const w of [...mcpWatchers]) w()
  }

  function label(key: string): string {
    return mcp?.label?.(key) ?? key
  }

  function onStatus(p: Record<string, unknown>): void {
    const name = typeof p['name'] === 'string' ? p['name'] : ''
    if (!name || !bridged.has(name)) return
    const status = typeof p['status'] === 'string' ? p['status'] : 'unknown'
    const error = typeof p['error'] === 'string' && p['error'] ? p['error'] : null
    mcpLive.set(name, { status, error })
    if (status === 'ready') mcpWarned.delete(name)
    else if (status === 'failed' && !mcpWarned.has(name)) {
      // 连不上就说一声:不说的话模型只是「没有这些工具」,人不知道是哪台、为什么。
      mcpWarned.add(name)
      const why = error ? (error.length > MCP_ERROR_CAP ? `${error.slice(0, MCP_ERROR_CAP)}…` : error) : '没有说原因'
      emit({ kind: 'notice', runId, level: 'warn', text: `MCP 服务器「${label(name)}」没连上,这段对话里暂时用不了它的工具。`, detail: why })
    }
    for (const w of [...mcpWatchers]) w()
  }

  const control: CodexMcpControl = {
    status: () =>
      mcp
        ? mcp.servers.map((s) => {
            const live = mcpLive.get(s.key)
            return { key: s.key, label: label(s.key), status: live?.status ?? 'unknown', error: live?.error ?? null, user: mcp?.userKeys?.includes(s.key) ?? false }
          })
        : [],
    async reload(keys, timeoutMs = MCP_RELOAD_WAIT_MS) {
      if (!mcp || !host.threadId() || host.ended()) return
      const want = keys.filter((k) => bridged.has(k))
      // reload 之前的 ready / failed 不算结果:先标成 starting,之后 Codex 报出来的才算
      // (reload 回包之前就到的通知也算 —— 它可能先发 starting 再回 {})。
      for (const k of want) mcpLive.set(k, { status: 'starting', error: null })
      const settled = (): boolean => want.every((k) => (mcpLive.get(k)?.status ?? 'starting') !== 'starting')
      let stop = (): void => undefined
      const done = new Promise<void>((resolve) => {
        const check = (): void => {
          if (!mcp || host.ended() || settled()) stop()
        }
        const timer = setTimeout(() => stop(), timeoutMs)
        stop = () => {
          clearTimeout(timer)
          mcpWatchers.delete(check)
          resolve()
        }
        mcpWatchers.add(check)
      })
      try {
        await engine.request('config/mcpServer/reload', {})
      } catch (err) {
        stop()
        throw err
      }
      if (settled()) stop()
      await done
    }
  }

  async function elicit(p: McpServerElicitationRequestParams, signal: AbortSignal): Promise<typeof ELICIT_ACCEPT | typeof ELICIT_DECLINE> {
    const meta = p._meta && typeof p._meta === 'object' && !Array.isArray(p._meta) ? (p._meta as Record<string, unknown>) : {}
    if (p.mode === 'form' && meta['codex_approval_kind'] === 'mcp_tool_call') {
      // bridge 托管的:闸在 bridge 的 tools/call 上,这里再问一次就是两张卡。
      if (bridged.has(p.serverName)) return ELICIT_ACCEPT
      const tool = typeof meta['tool_name'] === 'string' ? meta['tool_name'] : ''
      if (!tool) {
        emit({ kind: 'notice', runId, level: 'warn', text: `Codex 要调用 MCP 服务器 ${p.serverName} 的工具,但没说是哪个,已拒绝。` })
        return ELICIT_DECLINE
      }
      const tp = meta['tool_params']
      const input = tp && typeof tp === 'object' && !Array.isArray(tp) ? (tp as Record<string, unknown>) : {}
      // 不回 `_meta.persist`:「总是允许」由 Broker 记(名单可见、可撤),不让 Codex 自己记一份。
      return (await host.judge(`mcp__${p.serverName}__${tool}`, input, signal)).behavior === 'allow' ? ELICIT_ACCEPT : ELICIT_DECLINE
    }
    // MCP server 自己要用户填表 / 打开网页:第一期不接,拒掉并说一声。
    emit({ kind: 'notice', runId, level: 'warn', text: `MCP 服务器 ${p.serverName} 想让你填写信息或打开网页,Selena 还不支持,已拒绝。` })
    return ELICIT_DECLINE
  }

  return {
    open,
    threadConfig: () => (mcp && mcp.servers.length > 0 ? codexMcpConfig(mcp) : null),
    close,
    onStatus,
    elicit,
    // Codex 的工具表开 thread 时就定了:关 = 在 bridge 的闸上拦(工具还在表里,调了回「被关掉了」);
    // 开 = 只有开 thread 时挂上过的那台能恢复,没挂过的要新开对话。
    setEnabled(id, enabled, all) {
      overrides = { ...all }
      if (!mcp) return // 还没开 thread:开的时候按 overrides 挂,什么都不用做。
      const ok = mcp.setEnabled?.(id, enabled) ?? false
      if (enabled && !ok) {
        emit({ kind: 'notice', runId, level: 'warn', text: `MCP 服务器「${label(id)}」要新开一段对话才挂得上 —— Codex 的工具表在对话开始时就定了。` })
      }
    },
    control
  }
}
