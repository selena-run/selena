import { request as httpRequest } from 'node:http'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMcpHttpBridge, type BridgeToolCall, type BridgeTransport, type BridgeVerdict, type McpHttpBridge } from './mcp-http-bridge'

const bridges: McpHttpBridge[] = []
afterEach(async () => {
  for (const b of bridges.splice(0)) await b.close()
})

const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
async function until(pred: () => boolean, n = 20000): Promise<void> {
  for (let i = 0; i < n; i++) {
    if (pred()) return
    await tick()
  }
  throw new Error('until: 条件一直没成立')
}

/** 真的 SDK 进程内 server(和 butler-tools 同一个构造函数)。 */
function realServer(ran: string[], gate?: Promise<void>, entered?: string[]) {
  return createSdkMcpServer({
    name: 'probe',
    version: '0',
    tools: [
      tool('echo', 'echo text', { text: z.string() }, async ({ text }) => {
        entered?.push(text)
        await gate
        ran.push(text)
        return { content: [{ type: 'text', text: `echo:${text}` }] }
      })
    ]
  }).instance as never
}

function bridge(opts: Parameters<typeof createMcpHttpBridge>[0] = {}): McpHttpBridge {
  const b = createMcpHttpBridge(opts)
  bridges.push(b)
  return b
}

interface Res {
  status: number
  body: Record<string, unknown> | null
}
async function post(url: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Res> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body), signal })
  const text = await r.text()
  return { status: r.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null }
}
const rpc = (id: number, method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id, method, params })
const INIT = rpc(0, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })
const call = (id: number, text: string) => rpc(id, 'tools/call', { name: 'echo', arguments: { text } })

const allow = async (): Promise<BridgeVerdict> => ({ ok: true })

describe('mcp-http-bridge:转发', () => {
  it('initialize → tools/list → tools/call:批了才转给 server,authorize 拿到 server key / 工具名 / 参数', async () => {
    const ran: string[] = []
    const seen: Array<Omit<BridgeToolCall, 'signal'>> = []
    const b = bridge()
    const reg = await b.register({
      servers: { selena: realServer(ran) },
      authorize: async ({ signal: _s, ...c }) => {
        seen.push(c)
        return { ok: true }
      }
    })
    expect(reg.urls.selena).toBe(`http://127.0.0.1:${b.port()}/mcp/selena`)
    const h = reg.headers
    const init = await post(reg.urls.selena, INIT, h)
    expect(init.status).toBe(200)
    expect(init.body).toMatchObject({ id: 0, result: { serverInfo: { name: 'probe' } } })
    expect((await post(reg.urls.selena, { jsonrpc: '2.0', method: 'notifications/initialized' }, h)).status).toBe(202)
    const list = await post(reg.urls.selena, rpc(1, 'tools/list'), h)
    expect((list.body?.['result'] as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual(['echo'])
    expect(seen).toEqual([])
    const r = await post(reg.urls.selena, call(2, 'hi'), h)
    expect(r.body).toMatchObject({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'echo:hi' }] } })
    expect(seen).toEqual([{ server: 'selena', tool: 'echo', args: { text: 'hi' } }])
    expect(ran).toEqual(['hi'])
  })

  it('不批:回 isError 的工具结果带原话,server 一次都没跑', async () => {
    const ran: string[] = []
    const b = bridge()
    const reg = await b.register({ servers: { s: realServer(ran) }, authorize: async () => ({ ok: false, message: '你没批' }) })
    await post(reg.urls.s, INIT, reg.headers)
    const r = await post(reg.urls.s, call(5, 'x'), reg.headers)
    expect(r.body).toEqual({ jsonrpc: '2.0', id: 5, result: { content: [{ type: 'text', text: '你没批' }], isError: true } })
    expect(ran).toEqual([])
  })

  it('authorize 抛错 = 不批(fail-closed)', async () => {
    const ran: string[] = []
    const b = bridge()
    const reg = await b.register({
      servers: { s: realServer(ran) },
      authorize: async () => {
        throw new Error('boom')
      }
    })
    const r = await post(reg.urls.s, call(1, 'x'), reg.headers)
    expect(r.body).toMatchObject({ result: { isError: true, content: [{ text: '审批出错:boom' }] } })
    expect(ran).toEqual([])
  })

  it('请求 id 换成内部 id 再转:同一个 id 并发两次(引擎重连后会从头数)各拿各的回包', async () => {
    let open!: () => void
    const gate = new Promise<void>((r) => (open = r))
    const ran: string[] = []
    const entered: string[] = []
    const b = bridge()
    const reg = await b.register({ servers: { s: realServer(ran, gate, entered) }, authorize: allow })
    await post(reg.urls.s, INIT, reg.headers)
    const p1 = post(reg.urls.s, call(1, 'first'), reg.headers)
    await until(() => entered.length === 1)
    const p2 = post(reg.urls.s, call(1, 'second'), reg.headers)
    // 两条都进了 server 再放行,才是真的「同 id 并发」
    await until(() => entered.length === 2)
    open()
    const [a, c] = await Promise.all([p1, p2])
    expect([a.body?.['id'], c.body?.['id']]).toEqual([1, 1])
    expect((a.body?.['result'] as { content: Array<{ text: string }> }).content[0].text).toBe('echo:first')
    expect((c.body?.['result'] as { content: Array<{ text: string }> }).content[0].text).toBe('echo:second')
  })

  it('server 发过来的请求(sampling / elicitation)回 -32601,通知丢掉;server 的回包按内部 id 对上', async () => {
    let t!: BridgeTransport
    const fromServer: unknown[] = []
    const fake = {
      connect: async (tr: BridgeTransport) => {
        t = tr
        tr.onmessage = (m) => {
          if (m['method'] === 'ping') {
            // 先发一条通知、一条请求,再回包
            void tr.send({ jsonrpc: '2.0', method: 'notifications/message', params: {} })
            void tr.send({ jsonrpc: '2.0', id: 'srv-1', method: 'sampling/createMessage', params: {} })
            void tr.send({ jsonrpc: '2.0', id: m['id'], result: { pong: true } })
          } else fromServer.push(m)
        }
      }
    }
    const b = bridge()
    const reg = await b.register({ servers: { f: fake }, authorize: allow })
    const r = await post(reg.urls.f, rpc(42, 'ping'), reg.headers)
    expect(r.body).toEqual({ jsonrpc: '2.0', id: 42, result: { pong: true } })
    await until(() => fromServer.length === 1)
    expect(fromServer[0]).toMatchObject({ id: 'srv-1', error: { code: -32601 } })
    expect(t).toBeDefined()
  })

  it('通知原样转给 server(cancelled 除外:里面的 requestId 是引擎那边的 id),回 202', async () => {
    const got: unknown[] = []
    const fake = {
      connect: async (tr: BridgeTransport) => {
        tr.onmessage = (m) => void got.push(m)
      }
    }
    const b = bridge()
    const reg = await b.register({ servers: { f: fake }, authorize: allow })
    const n1 = { jsonrpc: '2.0', method: 'notifications/initialized' }
    expect((await post(reg.urls.f, n1, reg.headers)).status).toBe(202)
    expect((await post(reg.urls.f, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }, reg.headers)).status).toBe(202)
    expect(got).toEqual([n1])
  })

  it('server 连不上:回 JSON-RPC 错误;下一次请求重新连', async () => {
    let n = 0
    const flaky = {
      connect: async (tr: BridgeTransport) => {
        if (n++ === 0) throw new Error('nope')
        tr.onmessage = (m) => void tr.send({ jsonrpc: '2.0', id: m['id'], result: { ok: n } })
      }
    }
    const b = bridge()
    const reg = await b.register({ servers: { f: flaky }, authorize: allow })
    const r1 = await post(reg.urls.f, rpc(1, 'ping'), reg.headers)
    expect(r1.body).toMatchObject({ id: 1, error: { message: expect.stringContaining('nope') } })
    const r2 = await post(reg.urls.f, rpc(2, 'ping'), reg.headers)
    expect(r2.body).toEqual({ jsonrpc: '2.0', id: 2, result: { ok: 2 } })
  })
})

describe('mcp-http-bridge:鉴权与防外人', () => {
  it('没 token / 错 token / 别的会话的 token 打不到这台;注销后 401', async () => {
    const b = bridge()
    const a = await b.register({ servers: { s: realServer([]) }, authorize: allow })
    const other = await b.register({ servers: { t: realServer([]) }, authorize: allow })
    expect((await post(a.urls.s, INIT)).status).toBe(401)
    expect((await post(a.urls.s, INIT, { Authorization: 'Bearer nope' })).status).toBe(401)
    expect((await post(a.urls.s, INIT, { Authorization: a.headers.Authorization.slice(7) })).status).toBe(401)
    // 别的会话的 token:它没有 s 这台
    expect((await post(a.urls.s, INIT, other.headers)).status).toBe(404)
    expect((await post(a.urls.s, INIT, a.headers)).status).toBe(200)
    a.close()
    expect((await post(a.urls.s, INIT, a.headers)).status).toBe(401)
    expect((await post(other.urls.t, INIT, other.headers)).status).toBe(200)
  })

  it('带 Origin(浏览器发的)403;Host 不是本机加本端口 403', async () => {
    const b = bridge()
    const reg = await b.register({ servers: { s: realServer([]) }, authorize: allow })
    expect((await post(reg.urls.s, INIT, { ...reg.headers, Origin: 'https://evil.example' })).status).toBe(403)
    const status = await new Promise<number>((resolve, reject) => {
      const body = JSON.stringify(INIT)
      const r = httpRequest(
        { host: '127.0.0.1', port: b.port()!, path: '/mcp/s', method: 'POST', headers: { ...reg.headers, Host: 'evil.example:80', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }
      )
      r.on('error', reject)
      r.end(body)
    })
    expect(status).toBe(403)
    const local = (await fetch(reg.urls.s.replace('127.0.0.1', 'localhost'), { method: 'POST', headers: { ...reg.headers, 'Content-Type': 'application/json' }, body: JSON.stringify(INIT) }).catch(() => null))?.status
    // localhost 可能解析到 ::1(没在听)—— 能连上的话必须放行。
    if (local !== undefined) expect(local).toBe(200)
  })

  it('路径 / 方法 / 请求体:未知路径 404、GET 405、超长 413、坏 JSON 400、批量 400、通知 202', async () => {
    const b = bridge({ maxBodyBytes: 200 })
    const reg = await b.register({ servers: { s: realServer([]) }, authorize: allow })
    const base = `http://127.0.0.1:${b.port()}`
    expect((await post(`${base}/other`, INIT, reg.headers)).status).toBe(404)
    expect((await post(`${base}/mcp/nope`, INIT, reg.headers)).status).toBe(404)
    const get = await fetch(reg.urls.s, { headers: reg.headers })
    expect([get.status, get.headers.get('allow')]).toEqual([405, 'POST'])
    expect((await post(reg.urls.s, { jsonrpc: '2.0', id: 1, method: 'x', params: { pad: 'x'.repeat(300) } }, reg.headers)).status).toBe(413)
    const bad = await post(reg.urls.s, '{not json', reg.headers)
    expect([bad.status, (bad.body?.['error'] as { code: number }).code]).toEqual([400, -32700])
    expect((await post(reg.urls.s, [INIT], reg.headers)).status).toBe(400)
    expect((await post(reg.urls.s, { jsonrpc: '2.0', id: 1, result: {} }, reg.headers)).status).toBe(400)
    expect((await post(reg.urls.s, { jsonrpc: '2.0', method: 'notifications/initialized' }, reg.headers)).status).toBe(202)
  })
})

describe('mcp-http-bridge:收回', () => {
  it('引擎断开请求(工具超时 / 取消)→ authorize 的 signal abort,工具不跑', async () => {
    const ran: string[] = []
    let sig: AbortSignal | undefined
    const b = bridge()
    const reg = await b.register({
      servers: { s: realServer(ran) },
      authorize: ({ signal }) => {
        sig = signal
        return new Promise((res) => signal.addEventListener('abort', () => res({ ok: true })))
      }
    })
    await post(reg.urls.s, INIT, reg.headers)
    const ac = new AbortController()
    const p = post(reg.urls.s, call(1, 'late'), reg.headers, ac.signal).catch((e: Error) => e)
    await until(() => sig !== undefined)
    ac.abort()
    expect(await p).toBeInstanceOf(Error)
    await until(() => sig!.aborted)
    await new Promise((r) => setTimeout(r, 20))
    expect(ran).toEqual([])
  })

  it('会话注销时挂着的审批收回,不再转发', async () => {
    const ran: string[] = []
    let sig: AbortSignal | undefined
    const b = bridge()
    const reg = await b.register({
      servers: { s: realServer(ran) },
      authorize: ({ signal }) => {
        sig = signal
        return new Promise((res) => signal.addEventListener('abort', () => res({ ok: true })))
      }
    })
    const p = post(reg.urls.s, call(1, 'x'), reg.headers)
    await until(() => sig !== undefined)
    reg.close()
    expect(sig!.aborted).toBe(true)
    // 连接还在:回一句 JSON-RPC 错误,别让引擎干等到工具超时
    expect((await p).body).toMatchObject({ id: 1, error: { code: -32000, message: '会话已结束' } })
    expect(ran).toEqual([])
  })

  it('已经转给 server 的请求,会话注销时也回错误(不挂着)', async () => {
    const gate = new Promise<void>(() => {})
    const b = bridge()
    const reg = await b.register({ servers: { s: realServer([], gate) }, authorize: allow })
    await post(reg.urls.s, INIT, reg.headers)
    const p = post(reg.urls.s, call(3, 'stuck'), reg.headers)
    await new Promise((r) => setTimeout(r, 30))
    reg.close()
    expect((await p).body).toMatchObject({ id: 3, error: { code: -32000 } })
  })

  it('bridge.close() 之后再 register 会重新监听', async () => {
    const b = bridge()
    await b.register({ servers: { s: realServer([]) }, authorize: allow })
    expect(b.port()).toBeGreaterThan(0)
    await b.close()
    expect(b.port()).toBeNull()
    const reg = await b.register({ servers: { s: realServer([]) }, authorize: allow })
    expect((await post(reg.urls.s, INIT, reg.headers)).status).toBe(200)
  })
})
