// ─────────────────────────────────────────────────────────────────────────────
// 把进程内的 MCP server(`createSdkMcpServer` 的 instance)挂到本机 streamable-http(多引擎 P3)
// ─────────────────────────────────────────────────────────────────────────────
//
// Claude 走 SDK 的进程内 transport 直接用这些 server;Codex / ACP agent 是独立进程,够不着,
// 这里给它们开一个只绑 127.0.0.1 的 HTTP 入口(§3.4)。
//
// ── 形状 ─────────────────────────────────────────────────────────────────────
// 一个 Selena 进程一个 bridge(懒启动,随机端口)。一段会话 `register` 一次:交出它那组 server
// instance + 一个 `authorize` 回调,拿回一个 token 和每台 server 的 URL(`/mcp/<key>`)。
// 引擎每次请求带 `Authorization: Bearer <token>`;token 不对 401,会话结束 `close()` 立刻作废。
// 12-22 实测:Codex 的 `thread/start.config.mcp_servers` 逐 thread 生效,同一个 app-server 上两个
// thread 各带各的 token;codex-acp 的 `session/new.mcpServers`(type http + headers)同样生效。
//
// ── 闸放在这里 ───────────────────────────────────────────────────────────────
// `tools/call` 先过 `authorize`(会话把它接到 Broker,工具名 `mcp__<key>__<tool>`),批了才转给
// server。不依赖引擎自己问不问:Codex / codex-acp 会先来要一次审批(会话对 bridge 托管的 server
// 直接放行,免得弹两张卡),Cursor 未必问;引擎自己记下的「总是允许」也绕不过这里。
// 不批 → 回一个 `isError` 的工具结果(模型看得到原话),不是 JSON-RPC 错误。
// HTTP 请求断了(引擎那边工具超时 / 取消)→ `authorize` 的 signal 跟着 abort,卡片收回、工具不跑。
//
// ── 转发 ─────────────────────────────────────────────────────────────────────
// 每台 server 第一次被请求时用一个内存 transport 连上(公开的 `connect(transport)`,不碰私有字段),
// 之后这条连接上转发 JSON-RPC。请求 id 换成内部自增 id 再转(引擎重连后 id 会从头数,不能撞),
// 回包换回原 id。无状态:不发 `Mcp-Session-Id`、不开 GET 的 SSE 流;server 发过来的请求
// (sampling / elicitation / roots)一律回 -32601,通知丢掉。
// server 那头把 transport 关了(用户自配的上游断了)→ 这条连接摘掉,下一次请求重新 connect。
//
// ── 防外人 ───────────────────────────────────────────────────────────────────
// 只绑 127.0.0.1;Host 头必须是本机地址加本端口(挡 DNS rebinding);带 Origin 头的一律 403
// (浏览器发的;引擎不带);token 按 sha256 查表;请求体上限 4MB。
//
// R7:零 electron(只用 node:http / node:crypto),节点 bundle 将来也能用。

import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** 进程内 MCP server 的最小形状(SDK `McpServer` / `Server` 都满足)。 */
export interface BridgeableMcpServer {
  connect(transport: BridgeTransport): Promise<void>
}

type JsonRpcMessage = Record<string, unknown>

/** SDK `Transport` 接口里用得到的那部分(结构兼容)。 */
export interface BridgeTransport {
  start(): Promise<void>
  send(message: JsonRpcMessage): Promise<void>
  close(): Promise<void>
  onmessage?: (message: JsonRpcMessage, extra?: unknown) => void
  onclose?: () => void
  onerror?: (error: Error) => void
}

export interface BridgeToolCall {
  /** 注册时的 server key(`mcp__<key>__<tool>` 的那一段)。 */
  server: string
  tool: string
  args: Record<string, unknown>
  /** HTTP 请求断了 / 会话注销了就 abort。 */
  signal: AbortSignal
}

export type BridgeVerdict = { ok: true } | { ok: false; message: string }

export interface BridgeRegistrationOptions {
  servers: Record<string, BridgeableMcpServer>
  authorize(call: BridgeToolCall): Promise<BridgeVerdict>
}

export interface BridgeRegistration {
  /** 每台 server 的 URL(按注册时的 key)。 */
  urls: Record<string, string>
  /** 引擎每次请求要带的头。 */
  headers: { Authorization: string }
  /** 作废 token、断开这组 server、收回挂着的审批。幂等。 */
  close(): void
}

export interface McpHttpBridge {
  register(opts: BridgeRegistrationOptions): Promise<BridgeRegistration>
  /** 已经在听的端口(还没启动 = null)。 */
  port(): number | null
  /** 关掉监听和所有注册(退出时)。 */
  close(): Promise<void>
}

export interface McpHttpBridgeOptions {
  /** 测试用;缺省 0 = 随机端口。 */
  port?: number
  maxBodyBytes?: number
  /** 转发 / 解析出错时记一笔(不进用户界面)。 */
  log?: (msg: string) => void
}

const MAX_BODY = 4 * 1024 * 1024
const RPC_PARSE_ERROR = -32700
const RPC_INVALID_REQUEST = -32600
const RPC_METHOD_NOT_FOUND = -32601

const sha = (s: string): string => createHash('sha256').update(s).digest('hex')

interface Link {
  transport: BridgeTransport
  ready: Promise<void>
  pending: Map<number, (msg: JsonRpcMessage) => void>
}

interface Registration {
  opts: BridgeRegistrationOptions
  links: Map<string, Link>
  aborts: Set<AbortController>
  closed: boolean
}

export function createMcpHttpBridge(options: McpHttpBridgeOptions = {}): McpHttpBridge {
  const maxBody = options.maxBodyBytes ?? MAX_BODY
  const log = options.log ?? (() => {})
  const regs = new Map<string, Registration>()
  let server: Server | null = null
  let listening: Promise<number> | null = null
  let boundPort: number | null = null
  let nextId = 1

  function start(): Promise<number> {
    if (listening) return listening
    listening = new Promise<number>((resolve, reject) => {
      const s = createServer((req, res) => {
        handle(req, res).catch((err) => {
          log(`mcp-bridge: ${err instanceof Error ? err.message : String(err)}`)
          if (!res.headersSent) reply(res, 500, { error: 'internal' })
        })
      })
      s.on('error', reject)
      s.listen(options.port ?? 0, '127.0.0.1', () => {
        boundPort = (s.address() as AddressInfo).port
        resolve(boundPort)
      })
      server = s
    })
    listening.catch(() => {
      listening = null
      server = null
    })
    return listening
  }

  function openLink(reg: Registration, key: string): Link {
    const existing = reg.links.get(key)
    if (existing) return existing
    const pending = new Map<number, (msg: JsonRpcMessage) => void>()
    const transport: BridgeTransport = {
      start: async () => {},
      close: async () => {
        for (const done of pending.values()) done({ jsonrpc: '2.0', error: { code: -32000, message: 'MCP server 已断开' } })
        pending.clear()
        // 断了的连接摘掉,下一次请求重新 connect(用户自配的上游断了之后靠这个接回来,见 harness/mcp-upstream.ts)。
        if (reg.links.get(key) === link) reg.links.delete(key)
        transport.onclose?.()
      },
      // server → 客户端
      send: async (msg) => {
        const id = msg['id']
        const isResponse = id !== undefined && id !== null && msg['method'] === undefined
        if (isResponse) {
          const done = pending.get(id as number)
          if (done) {
            pending.delete(id as number)
            done(msg)
          }
          return
        }
        // server 发来的请求:这条桥不接 sampling / elicitation / roots,回「没有这个方法」别让它干等。
        if (typeof msg['method'] === 'string' && id !== undefined && id !== null) {
          queueMicrotask(() => transport.onmessage?.({ jsonrpc: '2.0', id, error: { code: RPC_METHOD_NOT_FOUND, message: 'Selena 的 MCP 桥不支持这个请求' } }))
        }
        // 通知(进度、日志、list_changed):丢掉。
      }
    }
    const instance = reg.opts.servers[key]
    const link: Link = { transport, pending, ready: instance.connect(transport) }
    reg.links.set(key, link)
    link.ready.catch((err) => {
      log(`mcp-bridge: ${key} 连不上:${err instanceof Error ? err.message : String(err)}`)
      reg.links.delete(key)
    })
    return link
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 带 Origin = 浏览器里的页面发的(引擎不带)。挡掉,免得任意网页往本机端口打。
    if (req.headers.origin !== undefined) return reply(res, 403, { error: 'origin not allowed' })
    const host = String(req.headers.host ?? '')
    if (!new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]).has(host)) return reply(res, 403, { error: 'bad host' })
    const m = /^\/mcp\/([^/?#]+)\/?(?:[?#].*)?$/.exec(req.url ?? '')
    if (!m) return reply(res, 404, { error: 'not found' })
    const auth = String(req.headers.authorization ?? '')
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const reg = token ? regs.get(sha(token)) : undefined
    if (!reg || reg.closed) return reply(res, 401, { error: 'unauthorized' })
    const key = decodeURIComponent(m[1])
    if (!Object.prototype.hasOwnProperty.call(reg.opts.servers, key)) return reply(res, 404, { error: 'unknown server' })
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return reply(res, 405, { error: 'method not allowed' })
    }

    const raw = await readBody(req, maxBody)
    if (raw === null) return reply(res, 413, { error: 'body too large' })
    // 读请求体的空档里会话可能注销了:别再给它连 server。
    if (reg.closed) return reply(res, 401, { error: 'unauthorized' })
    let msg: unknown
    try {
      msg = JSON.parse(raw)
    } catch {
      return reply(res, 400, rpcError(null, RPC_PARSE_ERROR, 'Parse error'))
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return reply(res, 400, rpcError(null, RPC_INVALID_REQUEST, '只收单条 JSON-RPC 消息'))
    const rpc = msg as JsonRpcMessage
    const method = rpc['method']
    const id = rpc['id']
    const isRequest = typeof method === 'string' && id !== undefined && id !== null
    if (typeof method !== 'string') return reply(res, 400, rpcError(id ?? null, RPC_INVALID_REQUEST, '不是请求也不是通知'))

    let link: Link
    try {
      link = openLink(reg, key)
      await link.ready
    } catch (err) {
      return reply(res, 200, rpcError(id ?? null, -32000, `MCP server 起不来:${err instanceof Error ? err.message : String(err)}`))
    }

    if (!isRequest) {
      // 通知:cancelled 里的 requestId 是引擎那边的 id,和内部 id 对不上,不转(断开 HTTP 已经会收回审批)。
      if (method !== 'notifications/cancelled') link.transport.onmessage?.(rpc)
      res.writeHead(202).end()
      return
    }

    const ac = new AbortController()
    reg.aborts.add(ac)
    // 引擎那边放弃了这次请求(工具超时 / 取消):收回审批卡、不再转发。
    const onGone = (): void => {
      if (!res.writableEnded) ac.abort()
    }
    res.on('close', onGone)
    try {
      if (method === 'tools/call') {
        const params = (rpc['params'] ?? {}) as Record<string, unknown>
        const tool = typeof params['name'] === 'string' ? params['name'] : ''
        const args = params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments']) ? (params['arguments'] as Record<string, unknown>) : {}
        let verdict: BridgeVerdict
        try {
          verdict = await reg.opts.authorize({ server: key, tool, args, signal: ac.signal })
        } catch (err) {
          verdict = { ok: false, message: `审批出错:${err instanceof Error ? err.message : String(err)}` }
        }
        // 引擎断开了:res 已经写不出去,reply 自己会跳过。会话注销:连接还在,回一句别让引擎干等。
        if (ac.signal.aborted || reg.closed) return reply(res, 200, rpcError(id, -32000, '会话已结束'))
        if (!verdict.ok) return reply(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: verdict.message }], isError: true } })
      }
      const inner = nextId++
      const answer = await new Promise<JsonRpcMessage | null>((resolve) => {
        link.pending.set(inner, resolve)
        ac.signal.addEventListener('abort', () => {
          link.pending.delete(inner)
          resolve(null)
        })
        link.transport.onmessage?.({ ...rpc, id: inner })
      })
      if (!answer) return reply(res, 200, rpcError(id, -32000, '会话已结束'))
      reply(res, 200, { ...answer, id })
    } finally {
      res.off('close', onGone)
      reg.aborts.delete(ac)
    }
  }

  return {
    async register(opts) {
      const port = await start()
      const token = randomBytes(32).toString('base64url')
      const reg: Registration = { opts, links: new Map(), aborts: new Set(), closed: false }
      regs.set(sha(token), reg)
      const urls: Record<string, string> = {}
      for (const key of Object.keys(opts.servers)) urls[key] = `http://127.0.0.1:${port}/mcp/${encodeURIComponent(key)}`
      return {
        urls,
        headers: { Authorization: `Bearer ${token}` },
        close() {
          if (reg.closed) return
          reg.closed = true
          regs.delete(sha(token))
          for (const ac of reg.aborts) ac.abort()
          reg.aborts.clear()
          for (const link of reg.links.values()) void link.transport.close().catch(() => undefined)
          reg.links.clear()
        }
      }
    },
    port: () => boundPort,
    async close() {
      for (const [k, reg] of regs) {
        reg.closed = true
        for (const ac of reg.aborts) ac.abort()
        for (const link of reg.links.values()) void link.transport.close().catch(() => undefined)
        regs.delete(k)
      }
      const s = server
      server = null
      listening = null
      boundPort = null
      if (s) await new Promise<void>((r) => s.close(() => r()))
    }
  }
}

function rpcError(id: unknown, code: number, message: string): JsonRpcMessage {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

/** 读完请求体;超过上限返回 null(并停止读)。 */
function readBody(req: IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let over = false
    req.on('data', (c: Buffer) => {
      if (over) return
      size += c.length
      if (size > max) {
        over = true
        resolve(null)
        req.resume()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}
