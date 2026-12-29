// ─────────────────────────────────────────────────────────────────────────────
// 一个 ACP agent 进程 + 挂在它上面的多段会话(多引擎 P2-1,§4.2)
// ─────────────────────────────────────────────────────────────────────────────
//
// 同 codex-engine:EngineConnection 不认方法名,这一层认 ACP 的 —— 握手(initialize,profile 要求时
// 再 authenticate)、按 `sessionId` 把 `session/update` 和 `session/request_permission` 分给各自的会话。
//
// ── 为什么也要缓冲没人认领的通知 ──────────────────────────────────────────────
// `session/new` 的回包和紧跟着的 `available_commands_update` 常在同一块里到(12-22 codex-acp 实测),
// 会话拿到 sessionId 去 attach 是之后的微任务。`session/load` 反过来:历史在回包**之前**就作为
// session/update 重放出来,所以会话在发 load 之前就 attach(id 是已知的)。
//
// ── 为什么不用 SDK 的 ClientSideConnection ───────────────────────────────────
// 它自带进程收发和错误处理,和 EngineConnection(崩溃重启、空闲回收、acquire 票、行长上限)重复;
// 两套并存时谁负责杀进程说不清。这里只借协议形状(acp-protocol.ts)。
//
// R7:不许 import electron;子进程由调用方的 spawn 注入。

import {
  createEngineConnection,
  EngineRpcError,
  HANDSHAKE_WAIT_MS,
  RPC_METHOD_NOT_FOUND,
  type EngineChild,
  type EngineConnection,
  type EngineExitInfo
} from '../engine-connection'
import type { AcpProfile } from './acp-profile'
import { ACP_PROTOCOL_VERSION, type AcpInitializeResponse } from './acp-protocol'

/** 一段会话接收引擎消息的那一面。 */
export interface AcpSessionSink {
  /** `session/update` 的 `update` 对象。 */
  onUpdate(update: Record<string, unknown>): void
  /** 回值 = JSON-RPC result;抛 EngineRpcError 回错误。 */
  onServerRequest(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  onEngineExit(info: EngineExitInfo): void
  /** agent 发来一个 Selena 不认识的请求(已回 -32601)。 */
  onUnhandledRequest?(method: string): void
}

export interface AcpEngineOptions {
  spawn: () => EngineChild
  profile: AcpProfile
  /** initialize 里报的客户端版本。 */
  clientVersion: string
  idleMs?: number
  killGraceMs?: number
  onStderr?: (chunk: string) => void
  onProtocolError?: (detail: string) => void
}

export interface AcpEngine {
  readonly conn: EngineConnection
  readonly profile: AcpProfile
  request<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>
  notify(method: string, params?: unknown): Promise<void>
  /** 认领一个 session 的消息。同一个 session 再 attach 顶掉旧的。返回撤销函数。 */
  attach(sessionId: string, sink: AcpSessionSink): () => void
  /** 最近一次握手的 initialize 回包(还没握过手 → null)。 */
  info(): AcpInitializeResponse | null
  acquire(): () => void
  dispose(): Promise<void>
}

const UNCLAIMED_CAP = 500

export function createAcpEngine(opts: AcpEngineOptions): AcpEngine {
  const { profile } = opts
  const sinks = new Map<string, AcpSessionSink>()
  let unclaimed: Array<{ sessionId: string; update: Record<string, unknown> }> = []
  let info: AcpInitializeResponse | null = null

  const conn = createEngineConnection({
    spawn: opts.spawn,
    jsonrpcField: true,
    handshake: async (api) => {
      const hello = {
        protocolVersion: ACP_PROTOCOL_VERSION,
        // 不给 agent 读写文件、开终端的通道:那等于绕开 Broker 直接动用户的盘(§4.4)。
        // agent 自己的工具照样能用,改动经 request_permission 来问。
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'selena', title: 'Selena', version: opts.clientVersion }
      }
      const init = await api.request<AcpInitializeResponse>('initialize', hello, HANDSHAKE_WAIT_MS)
      // 规范:agent 回它支持的版本,客户端不支持就该断开。认不出(缺字段)不拦 —— 有的实现不回。
      if (typeof init?.protocolVersion === 'number' && init.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new Error(`${profile.label} 用的是 ACP 协议第 ${init.protocolVersion} 版,Selena 只支持第 ${ACP_PROTOCOL_VERSION} 版。`)
      }
      info = init ?? {}
      const want = profile.authMethodId
      if (want && (init?.authMethods ?? []).some((m) => m.id === want)) {
        // 不设上限:这一步可能在等人登录。
        await api.request('authenticate', { methodId: want })
      }
    },
    ...(opts.idleMs !== undefined ? { idleMs: opts.idleMs } : {}),
    ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    ...(opts.onStderr ? { onStderr: opts.onStderr } : {}),
    ...(opts.onProtocolError ? { onProtocolError: opts.onProtocolError } : {}),
    onUnhandledRequest: (method, params) => {
      const sid = sessionIdOf(params)
      const sink = sid ? sinks.get(sid) : undefined
      if (sink) sink.onUnhandledRequest?.(method)
      else opts.onProtocolError?.(`未处理的服务端请求 ${method}`)
    }
  })

  conn.onNotification((method, raw) => {
    // 别的通知(codex-acp 的 `_auth/status_update`、`quota/status_update` 这类扩展)不归会话。
    if (method !== 'session/update') return
    const params = asRecord(raw)
    const sid = sessionIdOf(params)
    const update = params['update']
    if (!sid || !update || typeof update !== 'object') return
    const u = update as Record<string, unknown>
    const sink = sinks.get(sid)
    if (sink) {
      sink.onUpdate(u)
      return
    }
    unclaimed.push({ sessionId: sid, update: u })
    if (unclaimed.length > UNCLAIMED_CAP) unclaimed.splice(0, unclaimed.length - UNCLAIMED_CAP)
  })

  for (const method of ['session/request_permission', ...(profile.extensions ?? [])]) {
    conn.onServerRequest(method, async (raw, ctx) => {
      const params = asRecord(raw)
      const sid = sessionIdOf(params)
      const sink = sid ? sinks.get(sid) : undefined
      // 没人认领(会话已经关了):回错误 —— 对审批来说就是不批,fail-closed。
      if (!sink) throw new EngineRpcError(method, RPC_METHOD_NOT_FOUND, `Selena 没有在跑会话 ${sid ?? '(无)'}`)
      return sink.onServerRequest(method, params, ctx.signal)
    })
  }

  conn.onExit((info) => {
    unclaimed = []
    for (const sink of [...sinks.values()]) sink.onEngineExit(info)
  })

  return {
    conn,
    profile,
    request: (method, params, signal) => conn.request(method, params, signal),
    notify: (method, params) => conn.notify(method, params),
    attach(sessionId, sink) {
      sinks.set(sessionId, sink)
      const mine = unclaimed.filter((u) => u.sessionId === sessionId)
      if (mine.length) {
        unclaimed = unclaimed.filter((u) => u.sessionId !== sessionId)
        for (const u of mine) sink.onUpdate(u.update)
      }
      return () => {
        if (sinks.get(sessionId) === sink) sinks.delete(sessionId)
      }
    },
    info: () => info,
    acquire: () => conn.acquire(),
    dispose: () => conn.dispose()
  }
}

function sessionIdOf(params: unknown): string | undefined {
  const p = asRecord(params)
  return typeof p['sessionId'] === 'string' && p['sessionId'] ? p['sessionId'] : undefined
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
