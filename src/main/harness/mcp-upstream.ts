// ─────────────────────────────────────────────────────────────────────────────
// 用户自配的 MCP server(mcp.json 里的 stdio / http / sse)经 McpHttpBridge 挂给 Codex(12-23 B6)
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么不直接写进 Codex 的 `config.mcp_servers`:那样调用的闸就落在「Codex 自己问不问」上,
// 密钥(env / header)也要写进 thread config。这里让 Selena 自己当 MCP client 连上游,再当成一台
// 「bridge 托管的 server」挂给 Codex —— 闸和进程内那几台同一条(bridge 的 `tools/call` → Broker,
// 工具名 `mcp__<id>__<tool>`,和 Claude 会话同名,名单 / 「总是允许」通用),密钥只进 Selena 起的
// 子进程 env 或 Selena 发出去的 HTTP 头,Codex 那边只看得到 bridge 的 URL 和一次性 token。
//
// 做法是**原样转 JSON-RPC**,不在中间起一个 Client:bridge 那头的 transport(请求 id 已经换成内部的)
// 和上游 SDK 的 client transport 两头对接。initialize / tools/list / tools/call 都是 Codex 发、
// 上游答;上游发来的请求(sampling / roots)由 bridge 回 -32601,通知丢掉(同进程内那几台)。
//
// 起停:bridge 第一次被请求到这台(Codex 开 thread 时的 initialize)才起子进程 / 连 URL,会话结束
// (bridge 注销)跟着关。上游自己断了(子进程退出、连接错)→ 关掉 bridge 那头,bridge 把这条连接摘掉,
// 下一次请求重新起 —— 所以 Codex 的 `config/mcpServer/reload` 能把它接回来(B10 reconnect_tools)。
// 新起的那条没握过手、而 Codex 不会再发 initialize 时,拿它上一次的 initialize 参数替它补一次。
//
// 没做的(代价):OAuth(Claude 那边 CLI 自己管 needs-auth 那套,这里遇到 401 只会如实报连不上);
// 上游的 list_changed 通知不转(bridge 无状态、没有 GET 流),工具表以 Codex 开 thread 时问到的为准。
//
// R7:零 electron。

import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type { BridgeableMcpServer, BridgeTransport } from '../mcp-http-bridge'

type JsonRpcMessage = Record<string, unknown>

/** `WireMcpServer.config` 的三档(同 mcp.ts `buildMcpServersForWire` 产出的形状)。 */
export type UpstreamMcpConfig =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'http' | 'sse'; url: string; headers: Record<string, string> }

/** 上游 transport 用得到的那部分(SDK 的三种 client transport 都满足)。 */
export interface UpstreamTransport {
  start(): Promise<void>
  send(message: JsonRpcMessage): Promise<void>
  close(): Promise<void>
  onmessage?: (message: JsonRpcMessage) => void
  onclose?: () => void
  onerror?: (error: Error) => void
  /** streamable-http 才有:initialize 之后要把协商出来的版本带进后续请求头。 */
  setProtocolVersion?: (version: string) => void
}

export interface UpstreamOptions {
  /** stdio 子进程的工作目录(同 Claude:会话的 cwd)。 */
  cwd?: string
  /** stdio 子进程的基础环境(用户 shell 的那份;配置里的 env 叠在上面)。 */
  baseEnv?: Record<string, string | undefined>
  /** 测试用:换掉真的 transport。 */
  makeTransport?: (cfg: UpstreamMcpConfig, opts: UpstreamOptions) => UpstreamTransport
}

/** stderr 留最后这么多字,连不上时拼进错误里(那是「到底为什么起不来」的唯一线索)。 */
const STDERR_TAIL = 2000
/** 替 Codex 补握手时最多等这么久(慢的 stdio server 起来要几秒;Codex 自己的工具超时更长)。 */
const REINIT_TIMEOUT_MS = 30_000

function defaultTransport(cfg: UpstreamMcpConfig, opts: UpstreamOptions): UpstreamTransport {
  if (cfg.type === 'stdio') {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(opts.baseEnv ?? {})) if (typeof v === 'string') env[k] = v
    Object.assign(env, cfg.env)
    return new StdioClientTransport({ command: cfg.command, args: cfg.args, env, ...(opts.cwd ? { cwd: opts.cwd } : {}), stderr: 'pipe' }) as unknown as UpstreamTransport
  }
  const requestInit = { headers: { ...cfg.headers } }
  const url = new URL(cfg.url)
  return (cfg.type === 'sse' ? new SSEClientTransport(url, { requestInit }) : new StreamableHTTPClientTransport(url, { requestInit })) as unknown as UpstreamTransport
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * 一台用户自配的 server,包成 bridge 认的形状。每次 `connect` 起一条新的上游连接
 * (bridge 在上一条断了之后才会再 connect)。
 */
export function upstreamMcpServer(cfg: UpstreamMcpConfig, opts: UpstreamOptions = {}): BridgeableMcpServer {
  const make = opts.makeTransport ?? defaultTransport
  /**
   * Codex 上一次发的 initialize 参数。上游中途断了、bridge 重新 connect 出来的是一条**没握过手**的新连接,
   * 而 Codex 认为这台还是 ready、不会再 initialize(实测 0.179.0:reload 只给失败的那台重新握手)——
   * 新连接收到的第一条不是 initialize 时,拿这份替它补一次握手,再转那条。
   */
  let lastInit: unknown = null
  let reinitSeq = 0
  return {
    async connect(bridge: BridgeTransport): Promise<void> {
      const up = make(cfg, opts)
      let stderr = ''
      const errStream = (up as unknown as { stderr?: NodeJS.ReadableStream | null }).stderr
      errStream?.on('data', (d: Buffer | string) => {
        stderr = (stderr + String(d)).slice(-STDERR_TAIL)
      })
      const why = (e: unknown): string => {
        const tail = stderr.trim()
        return tail ? `${errText(e)}(stderr 末尾:${tail.slice(-400)})` : errText(e)
      }
      /** 这次转出去、还没回的请求(id → method),上游断了要给它们一个回答,别让 Codex 干等。 */
      const inflight = new Map<unknown, string>()
      let closed = false

      const answerError = (id: unknown, message: string): void => {
        void bridge.send({ jsonrpc: '2.0', id, error: { code: -32000, message } }).catch(() => undefined)
      }
      const shutdown = (reason: string): void => {
        if (closed) return
        closed = true
        for (const id of inflight.keys()) answerError(id, reason)
        inflight.clear()
        reinit?.done(new Error(reason))
        // bridge 那头关掉 ⇒ bridge 把这条连接摘掉,下次请求重新 connect。
        void bridge.close().catch(() => undefined)
      }

      /** 这条连接已经握过手(Codex 发的,或者替它补的)。 */
      let primed = false
      let priming: Promise<void> | null = null
      let reinit: { id: string; done: (err?: Error) => void } | null = null

      const replayInit = (): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          const id = `selena-reinit-${++reinitSeq}`
          const timer = setTimeout(() => finish(new Error('重新握手超时')), REINIT_TIMEOUT_MS)
          const finish = (err?: Error): void => {
            clearTimeout(timer)
            reinit = null
            if (err) return reject(err)
            primed = true
            void up.send({ jsonrpc: '2.0', method: 'notifications/initialized' }).catch(() => undefined)
            resolve()
          }
          reinit = { id, done: finish }
          up.send({ jsonrpc: '2.0', id, method: 'initialize', params: lastInit }).catch((e) => finish(new Error(why(e))))
        })

      up.onmessage = (msg) => {
        const id = msg['id']
        if (reinit && id === reinit.id && msg['method'] === undefined) {
          // 替 Codex 补的那次握手:回包自己收,不转给 Codex(它没发过这个 id)。
          const r = msg['result'] as Record<string, unknown> | undefined
          if (r && typeof r['protocolVersion'] === 'string') up.setProtocolVersion?.(r['protocolVersion'])
          const e = msg['error'] as { message?: unknown } | undefined
          reinit.done(r ? undefined : new Error(`重新握手被拒:${String(e?.message ?? '没有 result')}`))
          return
        }
        if (id !== undefined && id !== null && msg['method'] === undefined) {
          const method = inflight.get(id)
          inflight.delete(id)
          if (method === 'initialize') {
            const r = msg['result'] as Record<string, unknown> | undefined
            if (r && typeof r['protocolVersion'] === 'string') up.setProtocolVersion?.(r['protocolVersion'])
          }
        }
        void bridge.send(msg).catch(() => undefined)
      }
      up.onclose = () => shutdown(`MCP 服务器断开了${stderr.trim() ? `(stderr 末尾:${stderr.trim().slice(-400)})` : ''}`)
      up.onerror = () => {
        // http 的请求错误同时会从 send 抛出来(那里按 id 回错),这里不重复处理。
      }

      const forward = (msg: JsonRpcMessage): void => {
        const id = msg['id']
        const isRequest = typeof msg['method'] === 'string' && id !== undefined && id !== null
        if (isRequest) inflight.set(id, msg['method'] as string)
        up.send(msg).catch((e) => {
          if (!isRequest || !inflight.has(id)) return
          inflight.delete(id)
          answerError(id, `MCP 服务器没有回应:${why(e)}`)
        })
      }

      bridge.onmessage = (msg) => {
        if (closed) return
        if (msg['method'] === 'initialize') {
          primed = true
          lastInit = msg['params'] ?? {}
          return forward(msg)
        }
        if (primed || lastInit === null) return forward(msg)
        // 断线重连出来的新连接:先补握手,再按到达顺序转(then 的回调按注册顺序跑)。
        priming ??= replayInit()
        priming.then(
          () => {
            if (!closed) forward(msg)
          },
          (e: unknown) => {
            const id = msg['id']
            if (!closed && typeof msg['method'] === 'string' && id !== undefined && id !== null) answerError(id, `MCP 服务器重连后没握上手:${why(e)}`)
          }
        )
      }
      bridge.onclose = () => {
        if (!closed) {
          closed = true
          inflight.clear()
          reinit?.done(new Error('会话结束'))
        }
        void up.close().catch(() => undefined)
      }

      try {
        await up.start()
      } catch (e) {
        closed = true
        void up.close().catch(() => undefined)
        throw new Error(why(e), { cause: e })
      }
    }
  }
}
