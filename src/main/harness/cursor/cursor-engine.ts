// ─────────────────────────────────────────────────────────────────────────────
// 一个 cursor-host 进程 + 挂在它上面的多段会话
// ─────────────────────────────────────────────────────────────────────────────
//
// EngineConnection 管进程收发(拉起、崩溃、空闲回收),这一层认方法名、按 `agentId` 分给各自的会话。
//
// 整个 Selena 只起一个宿主:SDK 一加载就是几十 MB,没必要一段对话一份。账号的 key 按会话传(agent/open),
// 不进进程环境,所以换账号不用换进程。
//
// R7:不许 import electron;子进程由调用方的 spawn 注入。

import { createEngineConnection, EngineRpcError, HANDSHAKE_WAIT_MS, RPC_METHOD_NOT_FOUND, type EngineChild, type EngineConnection, type EngineExitInfo } from '../engine-connection'
import {
  APPROVAL_METHOD,
  type CursorApprovalAsk,
  type CursorApprovalReply,
  type CursorErrorInfo,
  type CursorInitializeResult,
  type CursorMethod,
  type CursorModelItem,
  type CursorNotifications,
  type CursorRequests,
  type CursorTurnResult,
  type CursorUpdate
} from './cursor-protocol'

/** 一段会话接收引擎消息的那一面。 */
export interface CursorSink {
  onDelta(turnId: string, update: CursorUpdate): void
  onStatus(turnId: string, status: string, message?: string): void
  onEnded(turnId: string, result: CursorTurnResult): void
  onApproval(ask: CursorApprovalAsk, signal: AbortSignal): Promise<CursorApprovalReply>
  /** 批的时候带了密钥 / sudo 密码通道的那条命令跑完了,或者不会跑了。 */
  onShellEnded(toolCallId: string): void
  /** `startError` = 进程起来了,但握手没成(SDK 加载不了之类),再试一次多半还是这样。 */
  onEngineExit(info: EngineExitInfo & { startError?: string }): void
}

/** 目录多久重新拉一次。 */
const MODELS_TTL_MS = 10 * 60_000

export interface CursorEngineOptions {
  spawn: () => EngineChild
  idleMs?: number
  killGraceMs?: number
  onStderr?: (chunk: string) => void
  onProtocolError?: (detail: string) => void
}

export interface CursorEngine {
  readonly conn: EngineConnection
  request<M extends CursorMethod>(method: M, params: CursorRequests[M]['params'], signal?: AbortSignal): Promise<CursorRequests[M]['result']>
  /** 认领一段会话的消息。同一段再 attach 顶掉旧的。返回撤销函数。 */
  attach(agentId: string, sink: CursorSink): () => void
  /** 账号的模型目录(按 key 记一会儿;失败不记)。 */
  models(apiKey?: string): Promise<CursorModelItem[]>
  /** 握手时报的 SDK / Node 版本(还没握过手 → null)。 */
  info(): CursorInitializeResult | null
  acquire(): () => void
  dispose(): Promise<void>
}

export function createCursorEngine(opts: CursorEngineOptions): CursorEngine {
  const sinks = new Map<string, CursorSink>()
  /** 正在等人批的:宿主说不等了就 abort,卡片随之收掉。 */
  const asks = new Map<string, AbortController>()
  let info: CursorInitializeResult | null = null
  let startError: string | undefined
  const catalogs = new Map<string, { at: number; list: Promise<CursorModelItem[]> }>()

  const conn = createEngineConnection({
    spawn: opts.spawn,
    jsonrpcField: true,
    handshake: async (api) => {
      startError = undefined
      try {
        info = await api.request<CursorInitializeResult>('initialize', {}, HANDSHAKE_WAIT_MS)
      } catch (e) {
        startError = e instanceof Error ? e.message : String(e)
        throw e
      }
    },
    ...(opts.idleMs !== undefined ? { idleMs: opts.idleMs } : {}),
    ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    ...(opts.onStderr ? { onStderr: opts.onStderr } : {}),
    ...(opts.onProtocolError ? { onProtocolError: opts.onProtocolError } : {}),
    onUnhandledRequest: (method) => opts.onProtocolError?.(`未处理的服务端请求 ${method}`)
  })

  conn.onNotification((method, raw) => {
    const p = raw as { agentId?: unknown; approvalId?: unknown }
    if (typeof p?.agentId !== 'string') return
    // agentId 是 Selena 自己起的,会话在开之前就 attach 好了:没人认领 = 已经关掉的那段,丢掉。
    const sink = sinks.get(p.agentId)
    switch (method) {
      case 'turn/delta': {
        const n = raw as CursorNotifications['turn/delta']
        if (n.update && typeof n.update.type === 'string') sink?.onDelta(n.turnId, n.update)
        return
      }
      case 'turn/status': {
        const n = raw as CursorNotifications['turn/status']
        sink?.onStatus(n.turnId, n.status, n.message)
        return
      }
      case 'turn/ended': {
        const n = raw as CursorNotifications['turn/ended']
        sink?.onEnded(n.turnId, n.result)
        return
      }
      case 'approval/cancelled':
        if (typeof p.approvalId === 'string') asks.get(p.approvalId)?.abort()
        return
      case 'shell/ended':
        sink?.onShellEnded((raw as CursorNotifications['shell/ended']).toolCallId)
        return
    }
  })

  conn.onServerRequest(APPROVAL_METHOD, async (raw, ctx) => {
    const ask = raw as CursorApprovalAsk
    const sink = sinks.get(ask?.agentId)
    // 没人认领(会话已经关了):回错误,宿主按不批处理。
    if (!sink) throw new EngineRpcError(APPROVAL_METHOD, RPC_METHOD_NOT_FOUND, `Selena 没有在跑会话 ${ask?.agentId ?? '(无)'}`)
    const gone = new AbortController()
    asks.set(ask.approvalId, gone)
    try {
      return await sink.onApproval(ask, AbortSignal.any([ctx.signal, gone.signal]))
    } finally {
      asks.delete(ask.approvalId)
    }
  })

  conn.onExit((exit) => {
    info = null
    for (const ac of asks.values()) ac.abort()
    for (const sink of [...sinks.values()]) sink.onEngineExit(startError ? { ...exit, startError } : exit)
  })

  return {
    conn,
    request: (method, params, signal) => conn.request(method, params, signal),
    attach(agentId, sink) {
      sinks.set(agentId, sink)
      return () => {
        if (sinks.get(agentId) === sink) sinks.delete(agentId)
      }
    },
    models(apiKey) {
      const key = apiKey ?? ''
      const hit = catalogs.get(key)
      if (hit && Date.now() - hit.at < MODELS_TTL_MS) return hit.list
      const list = conn.request<CursorRequests['models/list']['result']>('models/list', apiKey ? { apiKey } : {}).then((r) => r.models)
      const entry = { at: Date.now(), list }
      catalogs.set(key, entry)
      list.catch(() => {
        if (catalogs.get(key) === entry) catalogs.delete(key)
      })
      return list
    },
    info: () => info,
    acquire: () => conn.acquire(),
    dispose: () => conn.dispose()
  }
}

/** 宿主回的错误里 SDK 给的那份。 */
export function sdkErrorOf(err: unknown): CursorErrorInfo | null {
  const d = err instanceof EngineRpcError ? err.data : undefined
  return d && typeof d === 'object' && typeof (d as CursorErrorInfo).message === 'string' ? (d as CursorErrorInfo) : null
}
