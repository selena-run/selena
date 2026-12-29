import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMcpHttpBridge, type BridgeToolCall, type McpHttpBridge } from '../mcp-http-bridge'
import { upstreamMcpServer, type UpstreamTransport } from './mcp-upstream'

// 用户自配的 MCP(B6):真 bridge + 真 SDK stdio client transport + 一个真子进程(裸 JSON-RPC,不靠 SDK,
// 没握手就拒 tools/call —— 和真的 MCP server 一样)。钉:转发、env / cwd 送达、上游崩了之后
// 下一次调用自己接回来(补握手)、起不来时报的原话。

const SERVER = String.raw`
let inited = false
const rl = require('readline').createInterface({ input: process.stdin })
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
process.stderr.write('boot pid=' + process.pid + '\n')
if (process.env.PROBE_DIE_AT_START) { process.stderr.write('bad config: ' + process.env.PROBE_DIE_AT_START + '\n'); process.exit(3) }
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') { inited = true; return out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe-' + process.pid, version: '0' } } }) }
  if (m.id === undefined) return
  if (!inited) return out({ id: m.id, error: { code: -32002, message: 'not initialized' } })
  if (m.method === 'tools/list') return out({ id: m.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }, { name: 'die', inputSchema: { type: 'object' } }] } })
  if (m.method === 'tools/call') {
    const a = m.params.arguments || {}
    if (m.params.name === 'die') { process.stderr.write('dying\n'); process.exit(7) }
    const text = 'ECHO:' + a.text + '|pid=' + process.pid + '|secret=' + (process.env.PROBE_SECRET || '') + '|base=' + (process.env.PROBE_BASE || '') + '|cwd=' + process.cwd()
    return out({ id: m.id, result: { content: [{ type: 'text', text }] } })
  }
  out({ id: m.id, error: { code: -32601, message: 'no ' + m.method } })
})
`

const bridges: McpHttpBridge[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const b of bridges.splice(0)) await b.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function post(url: string, body: unknown, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) })
  const text = await r.text()
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}
const rpc = (id: number, method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id, method, params })
const INIT = rpc(0, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '0' } })
const textOf = (r: Record<string, unknown>): string => ((r['result'] as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ?? '') as string
const errOf = (r: Record<string, unknown>): string => String((r['error'] as { message?: unknown } | undefined)?.message ?? '')

async function rigStdio(env: Record<string, string> = {}, baseEnv: Record<string, string> = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-up-')))
  dirs.push(cwd)
  const calls: Array<Omit<BridgeToolCall, 'signal'>> = []
  const b = createMcpHttpBridge()
  bridges.push(b)
  const reg = await b.register({
    servers: { 'cc:probe': upstreamMcpServer({ type: 'stdio', command: process.execPath, args: ['-e', SERVER], env }, { cwd, baseEnv: { PATH: process.env['PATH'], ...baseEnv } }) },
    authorize: async ({ signal: _s, ...c }) => {
      calls.push(c)
      return { ok: true }
    }
  })
  const url = reg.urls['cc:probe'] as string
  return { url, h: reg.headers, cwd, calls, close: () => reg.close() }
}

describe('mcp-upstream:经 bridge 转给用户自配的 stdio server', () => {
  it('initialize / tools/list / tools/call 原样转;闸照样在 bridge 上;配置里的 env 叠在基础 env 上,cwd = 会话目录', async () => {
    const r = await rigStdio({ PROBE_SECRET: 's3cr3t' }, { PROBE_BASE: 'from-shell' })
    expect((await post(r.url, INIT, r.h))['result']).toMatchObject({ serverInfo: { name: expect.stringMatching(/^probe-\d+$/) } })
    await post(r.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, r.h)
    const list = await post(r.url, rpc(1, 'tools/list'), r.h)
    expect((list['result'] as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual(['echo', 'die'])
    const t = textOf(await post(r.url, rpc(2, 'tools/call', { name: 'echo', arguments: { text: 'hi' } }), r.h))
    expect(t).toMatch(/^ECHO:hi\|pid=\d+\|secret=s3cr3t\|base=from-shell\|cwd=/)
    expect(t.endsWith(`cwd=${r.cwd}`)).toBe(true)
    expect(r.calls).toEqual([{ server: 'cc:probe', tool: 'echo', args: { text: 'hi' } }])
    r.close()
  }, 20_000)

  it('上游中途崩了:那一次如实报断开(带 stderr);下一次调用起新进程、替 Codex 补握手,接着能用', async () => {
    const r = await rigStdio()
    const init = await post(r.url, INIT, r.h)
    const firstPid = /probe-(\d+)/.exec(JSON.stringify(init))?.[1]
    await post(r.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, r.h)
    const died = await post(r.url, rpc(1, 'tools/call', { name: 'die', arguments: {} }), r.h)
    expect(errOf(died)).toContain('MCP 服务器断开了')
    expect(errOf(died)).toContain('dying')
    // Codex 不会再发 initialize(它以为这台还是 ready):直接 tools/call。
    const again = textOf(await post(r.url, rpc(2, 'tools/call', { name: 'echo', arguments: { text: 'back' } }), r.h))
    expect(again).toMatch(/^ECHO:back\|pid=\d+/)
    expect(/pid=(\d+)/.exec(again)?.[1]).not.toBe(firstPid)
    r.close()
  }, 20_000)

  it('起不来:initialize 回错误,原因里带子进程 stderr 的末尾', async () => {
    const r = await rigStdio({ PROBE_DIE_AT_START: 'missing token' })
    const init = await post(r.url, INIT, r.h)
    expect(errOf(init)).toContain('bad config: missing token')
    r.close()
  }, 20_000)

  it('命令不存在:回错误、不挂住;下一次请求重新试(不缓存死连接)', async () => {
    const b = createMcpHttpBridge()
    bridges.push(b)
    let made = 0
    const inner = upstreamMcpServer({ type: 'stdio', command: '/nonexistent/selena-mcp-probe', args: [], env: {} })
    const reg = await b.register({
      servers: { x: { connect: (t) => (made++, inner.connect(t)) } },
      authorize: async () => ({ ok: true })
    })
    const url = reg.urls['x'] as string
    expect(errOf(await post(url, INIT, reg.headers))).toMatch(/ENOENT|nonexistent|断开/)
    expect(errOf(await post(url, INIT, reg.headers))).not.toBe('')
    expect(made).toBe(2)
    reg.close()
  }, 20_000)
})

describe('mcp-upstream:补握手的细节(假 transport)', () => {
  /** 一条假的上游:记下收到的消息,由用例决定怎么回。 */
  function fakeUp(reply: (m: Record<string, unknown>, t: UpstreamTransport) => void) {
    const got: Array<Record<string, unknown>> = []
    const t: UpstreamTransport = {
      start: async () => undefined,
      close: async () => {
        t.onclose?.()
      },
      send: async (m) => {
        got.push(m)
        queueMicrotask(() => reply(m, t))
      }
    }
    return { t, got }
  }
  /** 直接拿 BridgeableMcpServer 接一条假的 bridge transport。 */
  async function link(server: ReturnType<typeof upstreamMcpServer>) {
    const toClient: Array<Record<string, unknown>> = []
    const bt = {
      start: async () => undefined,
      close: async () => {
        bt.onclose?.()
      },
      send: async (m: Record<string, unknown>) => void toClient.push(m),
      onmessage: undefined as ((m: Record<string, unknown>) => void) | undefined,
      onclose: undefined as (() => void) | undefined
    }
    await server.connect(bt as never)
    return { bt, toClient, send: (m: Record<string, unknown>) => bt.onmessage?.(m) }
  }
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  }

  it('补的那次握手用 Codex 上次的参数、回包不转给 Codex,之后补发 initialized,再按原顺序转', async () => {
    const ups: Array<ReturnType<typeof fakeUp>> = []
    const server = upstreamMcpServer({ type: 'http', url: 'http://x', headers: {} }, {
      makeTransport: () => {
        const u = fakeUp((m, t) => {
          if (m['id'] !== undefined) t.onmessage?.({ jsonrpc: '2.0', id: m['id'], result: m['method'] === 'initialize' ? { protocolVersion: 'p' } : { ok: m['method'] } })
        })
        ups.push(u)
        return u.t
      }
    })
    const a = await link(server)
    a.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 'P1', clientInfo: { name: 'codex' } } })
    await settle()
    await a.bt.close() // 这条断了(bridge 会再 connect)
    const b = await link(server)
    b.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'x' } })
    b.send({ jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} })
    await settle()
    const second = ups[1]!.got
    expect(second.map((m) => m['method'])).toEqual(['initialize', 'notifications/initialized', 'tools/call', 'tools/list'])
    expect(second[0]).toMatchObject({ params: { protocolVersion: 'P1', clientInfo: { name: 'codex' } } })
    expect(String(second[0]!['id'])).toMatch(/^selena-reinit-/)
    expect(b.toClient.map((m) => m['id'])).toEqual([7, 8])
  })

  it('Codex 自己发 initialize 的(reload 那条路):不补,原样转', async () => {
    const ups: Array<ReturnType<typeof fakeUp>> = []
    const server = upstreamMcpServer({ type: 'http', url: 'http://x', headers: {} }, {
      makeTransport: () => {
        const u = fakeUp((m, t) => m['id'] !== undefined && t.onmessage?.({ jsonrpc: '2.0', id: m['id'], result: {} }))
        ups.push(u)
        return u.t
      }
    })
    const a = await link(server)
    a.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    await settle()
    await a.bt.close()
    const b = await link(server)
    b.send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} })
    await settle()
    expect(ups[1]!.got.map((m) => m['method'])).toEqual(['initialize'])
    expect(ups[1]!.got[0]!['id']).toBe(2)
  })

  it('补握手被拒:排着的请求逐条回错误(带原因),通知不回', async () => {
    let n = 0
    const server = upstreamMcpServer({ type: 'http', url: 'http://x', headers: {} }, {
      makeTransport: () => {
        const k = n++
        return fakeUp((m, t) => {
          if (m['id'] === undefined) return
          if (k === 1 && m['method'] === 'initialize') return t.onmessage?.({ jsonrpc: '2.0', id: m['id'], error: { code: -1, message: 'token expired' } })
          t.onmessage?.({ jsonrpc: '2.0', id: m['id'], result: {} })
        }).t
      }
    })
    const a = await link(server)
    a.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    await settle()
    await a.bt.close()
    const b = await link(server)
    b.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} })
    b.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: {} })
    await settle()
    expect(b.toClient).toHaveLength(1)
    expect(b.toClient[0]).toMatchObject({ id: 9, error: { message: expect.stringContaining('token expired') } })
  })
})
