// ─────────────────────────────────────────────────────────────────────────────
// 一个 codex app-server 进程 + 挂在它上面的多段会话(多引擎 P1b-3,§4.2)
// ─────────────────────────────────────────────────────────────────────────────
//
// EngineConnection 不认方法名;这一层认 Codex 的:握手(initialize + initialized)、按 `threadId`
// 把通知和服务端请求分给各自的会话、缓存全局的额度推送。会话、store、oneShot 都挂在同一个引擎上。
//
// ── 为什么要缓冲「还没认领的 thread」的通知 ─────────────────────────────────────
// EngineConnection 在一个 data 回调里**同步**逐行分发。`thread/start` 的响应和紧跟着的
// `thread/started` / `mcpServer/startupStatus/updated` 常在同一块里到:响应只是 resolve 一个 promise
// (会话拿到 threadId 去 attach 是之后的微任务),后面那几条通知在 attach 之前就已经分发完了。
// 不缓冲就静默丢掉。所以没人认领的 thread 通知先进一个有上限的缓冲,attach 时按 threadId 补发。
//
// R7:不许 import electron;子进程由调用方的 spawn 注入。

import {
  createEngineConnection,
  EngineRpcError,
  HANDSHAKE_WAIT_MS,
  RPC_METHOD_NOT_FOUND,
  type EngineChild,
  type EngineConnection,
  type EngineExitInfo,
  type JsonRpcId
} from '../engine-connection'
import { codexVersionProblem, versionFromUserAgent } from './codex-launch'
import type { GetAccountRateLimitsResponse, RateLimitSnapshot } from './codex-protocol.gen'
import type { ResetVouchers } from '../../../shared/reset-vouchers'
import { codexResetVouchers, mergeRateLimits, NO_RATE_LIMITS } from './codex-usage'

/** 主动读额度的最短间隔。标题栏 45 秒问一次;读是打 OpenAI 后端的,不必每次都去。 */
const RATE_LIMIT_READ_MIN_MS = 60_000

const RPC_INVALID_REQUEST = -32600

/** 一段会话接收引擎消息的那一面。 */
export interface CodexThreadSink {
  onNotification(method: string, params: Record<string, unknown>): void
  /** 回值 = JSON-RPC result;抛 EngineRpcError 回错误。 */
  onServerRequest(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  /** 引擎进程退出了(崩溃 `expected:false`,或者被 dispose)。 */
  onEngineExit(info: EngineExitInfo): void
  /** 引擎发来一个 Selena 不认识的请求(已回 -32601)。 */
  onUnhandledRequest?(method: string): void
}

export interface CodexEngineOptions {
  spawn: () => EngineChild
  /** initialize 里报的客户端版本。 */
  clientVersion: string
  idleMs?: number
  killGraceMs?: number
  onStderr?: (chunk: string) => void
  onProtocolError?: (detail: string) => void
}

export interface CodexEngine {
  readonly conn: EngineConnection
  request<T = unknown>(method: string, params?: unknown, signal?: AbortSignal, onId?: (id: JsonRpcId) => void): Promise<T>
  /** 认领一个 thread 的消息。同一个 thread 再 attach 顶掉旧的。返回撤销函数。 */
  attach(threadId: string, sink: CodexThreadSink): () => void
  /** 最新一份额度(推送按字段合并过、或主动读到的完整快照;一个窗口都没有的快照 = 这个账号没有套餐额度;还不知道 → null)。 */
  rateLimits(): RateLimitSnapshot | null
  /** 上面那份是什么时候读到的(epoch ms);还没有过是 0。 */
  rateLimitsAt(): number
  /** 重置券(只有主动读带它,推送里没有)。还没读到过 → null。 */
  resetVouchers(): ResetVouchers | null
  /**
   * 进程**已经在跑**时主动读一次完整额度(`account/rateLimits/read`,{@link RATE_LIMIT_READ_MIN_MS} 内只读一次),
   * 回读完之后的缓存。没在跑就只回缓存 —— 不为了一颗用量条去起进程。暂时读不到(断网、超时)也只回缓存;
   * 服务端明确说这个账号没有额度可读(API key 登录 / 没登录)→ 换成一份空快照。
   */
  refreshRateLimits(signal?: AbortSignal): Promise<RateLimitSnapshot | null>
  /** 最近一次握手读到的 codex 版本(还没握过手 / 认不出 → null)。 */
  version(): string | null
  acquire(): () => void
  dispose(): Promise<void>
}

/** Selena 认得、会分给会话的服务端请求。别的走 EngineConnection 的 -32601。 */
export const CODEX_THREAD_REQUESTS = [
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/tool/requestUserInput',
  'item/permissions/requestApproval',
  'mcpServer/elicitation/request',
  'item/tool/call'
] as const

const UNCLAIMED_CAP = 500

export function createCodexEngine(opts: CodexEngineOptions): CodexEngine {
  const sinks = new Map<string, CodexThreadSink>()
  /** 还没人认领的 thread 通知(按到达顺序)。 */
  let unclaimed: Array<{ threadId: string; method: string; params: Record<string, unknown> }> = []
  let limits: RateLimitSnapshot | null = null
  let limitsAt = 0
  let limitsReadAt = 0
  let vouchers: ResetVouchers | null = null
  let version: string | null = null

  const conn = createEngineConnection({
    spawn: opts.spawn,
    handshake: async (api) => {
      const hello = {
        clientInfo: { name: 'selena', title: 'Selena', version: opts.clientVersion },
        // plan 要用的 collaborationMode 是实验字段(§2.1a)。
        capabilities: { experimentalApi: true }
      }
      const init = await api.request<{ userAgent?: unknown }>('initialize', hello, HANDSHAKE_WAIT_MS)
      // R3 版本闸:太旧就让握手失败(EngineConnection 按崩溃处理,会话收到的就是这句话)。
      // 认不出版本不拦 —— userAgent 的格式没有文档保证,拦了等于格式一变 Codex 就全挂。
      version = versionFromUserAgent(init?.userAgent)
      if (version === null) opts.onProtocolError?.(`initialize 的 userAgent 里认不出 codex 版本:${String(init?.userAgent).slice(0, 120)}`)
      else {
        const problem = codexVersionProblem(version)
        if (problem) throw new Error(problem)
      }
      api.notify('initialized')
    },
    ...(opts.idleMs !== undefined ? { idleMs: opts.idleMs } : {}),
    ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    ...(opts.onStderr ? { onStderr: opts.onStderr } : {}),
    ...(opts.onProtocolError ? { onProtocolError: opts.onProtocolError } : {}),
    onUnhandledRequest: (method, params) => {
      const tid = threadIdOf(params)
      const sink = tid ? sinks.get(tid) : undefined
      if (sink) sink.onUnhandledRequest?.(method)
      // 没有 threadId 的(账号级)请求:没有会话可以说,只能靠 rawLog / onProtocolError。
      else opts.onProtocolError?.(`未处理的服务端请求 ${method}`)
    }
  })

  conn.onNotification((method, raw) => {
    const params = asRecord(raw)
    if (method === 'account/rateLimits/updated') {
      const rl = params['rateLimits']
      // 稀疏推送:null 字段不清旧值(协议原话见 codex-usage.ts 文件头)。
      if (rl && typeof rl === 'object') {
        limits = mergeRateLimits(limits, rl as RateLimitSnapshot)
        limitsAt = Date.now()
      }
      return
    }
    const tid = threadIdOf(params)
    if (!tid) return
    const sink = sinks.get(tid)
    if (sink) {
      sink.onNotification(method, params)
      return
    }
    unclaimed.push({ threadId: tid, method, params })
    if (unclaimed.length > UNCLAIMED_CAP) unclaimed.splice(0, unclaimed.length - UNCLAIMED_CAP)
  })

  for (const method of CODEX_THREAD_REQUESTS) {
    conn.onServerRequest(method, async (raw, ctx) => {
      const params = asRecord(raw)
      const tid = threadIdOf(params)
      const sink = tid ? sinks.get(tid) : undefined
      // 没人认领(会话已经关了 / 别的客户端的 thread):回错误 —— 对审批来说就是不批,fail-closed。
      if (!sink) throw new EngineRpcError(method, RPC_METHOD_NOT_FOUND, `Selena 没有在跑 thread ${tid ?? '(无)'}`)
      return sink.onServerRequest(method, params, ctx.signal)
    })
  }

  conn.onExit((info) => {
    // 进程没了,缓冲里的通知也没有意义了(新进程不会接着那些 thread 往下发)。
    unclaimed = []
    for (const sink of [...sinks.values()]) sink.onEngineExit(info)
  })

  return {
    conn,
    request: (method, params, signal, onId) => {
      // 接回一段对话之前攒下的都是上一个标签那一轮的尾巴(回答到一半关掉标签):回放进来就成了新回答的字。
      if (method === 'thread/resume') {
        const id = threadIdOf(params)
        unclaimed = unclaimed.filter((u) => u.threadId !== id)
      }
      return conn.request(method, params, signal, onId)
    },
    attach(threadId, sink) {
      sinks.set(threadId, sink)
      const mine = unclaimed.filter((u) => u.threadId === threadId)
      if (mine.length) {
        unclaimed = unclaimed.filter((u) => u.threadId !== threadId)
        for (const u of mine) sink.onNotification(u.method, u.params)
      }
      return () => {
        if (sinks.get(threadId) === sink) sinks.delete(threadId)
      }
    },
    rateLimits: () => limits,
    rateLimitsAt: () => limitsAt,
    resetVouchers: () => vouchers,
    async refreshRateLimits(signal) {
      if (conn.state !== 'ready' || Date.now() - limitsReadAt < RATE_LIMIT_READ_MIN_MS) return limits
      limitsReadAt = Date.now()
      try {
        const r = await conn.request<GetAccountRateLimitsResponse>('account/rateLimits/read', undefined, signal)
        if (r?.rateLimits && typeof r.rateLimits === 'object') {
          limits = r.rateLimits
          limitsAt = Date.now()
        }
        vouchers = codexResetVouchers(r?.rateLimitResetCredits, Date.now()) ?? vouchers
      } catch (err) {
        // -32600 = 这个登录方式没有额度(12-22 经网关实测的 API key 会话)。别的错(断网、超时)说明不了账号
        // 有没有额度,缓存照旧。
        if (err instanceof EngineRpcError && err.code === RPC_INVALID_REQUEST) {
          limits = NO_RATE_LIMITS
          limitsAt = Date.now()
          vouchers = { vouchers: [], fetchedAt: limitsAt }
        }
      }
      return limits
    },
    version: () => version,
    acquire: () => conn.acquire(),
    dispose: () => conn.dispose()
  }
}

function threadIdOf(params: unknown): string | undefined {
  const p = asRecord(params)
  if (typeof p['threadId'] === 'string' && p['threadId']) return p['threadId']
  // thread/started 这类只带 thread 对象。
  const t = p['thread']
  if (t && typeof t === 'object' && typeof (t as { id?: unknown }).id === 'string') return (t as { id: string }).id
  return undefined
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
