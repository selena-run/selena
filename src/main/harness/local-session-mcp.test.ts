import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BridgeToolCall, BridgeTransport } from '../mcp-http-bridge'

// 本机 Codex 会话的 MCP 装配(B6):进程内的 + 用户自配的都登记到同一个 bridge;会话层开关(含开 thread
// 前拨过的)决定挂哪几台;对话里拨关的在闸上拦、不问 Broker;同名时进程内的 selena 赢。
// mcp.ts(读 mcp.json / 解密)和上游连接桩掉,bridge 是真的(走真 HTTP 打一次 tools/call)。

const { wireCalls, upstreams, state } = vi.hoisted(() => ({
  wireCalls: [] as Array<{ ctx: unknown; overrides: unknown }>,
  upstreams: [] as Array<{ cfg: unknown; opts: Record<string, unknown> }>,
  state: { wire: {} as Record<string, unknown>, ctx: undefined as unknown }
}))

/** 一台最小的「server」:initialize 回名字,tools/call 回 ran:<name>。 */
function fakeServer(name: string) {
  return {
    async connect(t: BridgeTransport): Promise<void> {
      t.onmessage = (m) => {
        const id = m['id']
        if (id === undefined) return
        const result = m['method'] === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name, version: '0' } } : { content: [{ type: 'text', text: `ran:${name}` }] }
        void t.send({ jsonrpc: '2.0', id, result })
      }
    }
  }
}

vi.mock('../mcp', () => ({
  buildInProcessMcpServers: (ctx: unknown) => ((state.ctx = ctx), { selena: { instance: fakeServer('inproc-selena') } }),
  buildMcpServersForWire: (ctx: unknown, overrides: unknown) => {
    wireCalls.push({ ctx, overrides })
    return state.wire
  },
  getMcpServerMeta: (k: string) => (k === 'cc:echo' ? { name: 'echo(本机 CC)', trustTier: 'office' } : null)
}))
vi.mock('../shell-env', () => ({ cachedShellEnv: () => ({ PATH: '/shell/bin' }) }))
vi.mock('./mcp-upstream', () => ({
  upstreamMcpServer: (cfg: unknown, opts: Record<string, unknown>) => {
    upstreams.push({ cfg, opts })
    return fakeServer(`up-${upstreams.length}`)
  }
}))

import { butlerWantedUserMcp, disposeLocalMcpBridge, localSessionMcp } from './local-session-mcp'

afterEach(async () => {
  wireCalls.length = 0
  upstreams.length = 0
  await disposeLocalMcpBridge()
})

const stdio = (command: string) => ({ name: command, trustTier: 'office', config: { type: 'stdio', command, args: [], env: { TOKEN: 'x' } } })

async function callTool(url: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 't', arguments: {} } }) })
  return (await r.json()) as Record<string, unknown>
}

describe('local-session-mcp', () => {
  it('进程内的 + 用户自配的一起登记;同名 selena 进程内的赢;自配的用 shell env 起在会话目录', async () => {
    state.wire = { selena: stdio('should-not-run'), 'cc:echo': stdio('echo-mcp') }
    const got = await localSessionMcp({ cwd: '/proj', runId: 'r', projectId: 'p1', mcpOverrides: { a: true } })(async () => ({ ok: true }))
    expect(got!.servers.map((s) => s.key).sort()).toEqual(['cc:echo', 'selena'])
    expect(got!.userKeys).toEqual(['cc:echo'])
    expect(upstreams).toEqual([{ cfg: { type: 'stdio', command: 'echo-mcp', args: [], env: { TOKEN: 'x' } }, opts: { baseEnv: { PATH: '/shell/bin' }, cwd: '/proj' } }])
    expect(got!.label?.('cc:echo')).toBe('echo(本机 CC)')
    expect(got!.label?.('mcp-x')).toBeNull()
    // 没传会话层开关:用开会话那一刻的
    expect(wireCalls).toEqual([{ ctx: { projectId: 'p1' }, overrides: { a: true } }])
    const sel = got!.servers.find((s) => s.key === 'selena')!
    expect(JSON.stringify(await callTool(sel.url, sel.headers))).toContain('ran:inproc-selena')
    got!.close()
  })

  it('接上了密钥通道才给 request_secret;会话收掉时它的 signal abort(撤要值的卡)', async () => {
    state.wire = {}
    let signal: AbortSignal | undefined
    const tools = { has: () => false, activateRemembered: () => false, request: async () => 'cancelled' as const, shellOnly: true }
    const got = await localSessionMcp({ cwd: '/proj', runId: 'r' }, (s) => ((signal = s), tools))(async () => ({ ok: true }))
    expect(state.ctx).toMatchObject({ secrets: tools, integrationWrites: true })
    expect(signal?.aborted).toBe(false)
    got!.close()
    expect(signal?.aborted).toBe(true)
    await localSessionMcp({ cwd: '/proj', runId: 'r' })(async () => ({ ok: true }))
    expect(state.ctx).not.toHaveProperty('secrets')
  })

  it('传了会话层开关:按它算(开会话之后拨过的)', async () => {
    state.wire = {}
    await localSessionMcp({ cwd: '/proj', runId: 'r', mcpOverrides: { a: true } })(async () => ({ ok: true }), { a: false, b: true })
    expect(wireCalls).toEqual([{ ctx: {}, overrides: { a: false, b: true } }])
  })

  it('对话里拨关:调用在闸上拦、不问 Broker,告诉模型是被关了;拨回来照常过 Broker;没登记过的回 false', async () => {
    state.wire = { 'cc:echo': stdio('echo-mcp') }
    const asked: BridgeToolCall[] = []
    const got = (await localSessionMcp({ cwd: '/proj', runId: 'r' })(async (c) => {
      asked.push(c)
      return { ok: true }
    }))!
    const ep = got.servers.find((s) => s.key === 'cc:echo')!
    expect(got.setEnabled!('cc:echo', false)).toBe(true)
    const blocked = await callTool(ep.url, ep.headers)
    expect(JSON.stringify(blocked)).toContain('在这段对话里被关掉了')
    expect(JSON.stringify(blocked)).toContain('「echo(本机 CC)」') // 报人起的名字,不报内部 id
    expect(asked).toHaveLength(0)
    expect(got.setEnabled!('cc:echo', true)).toBe(true)
    expect(JSON.stringify(await callTool(ep.url, ep.headers))).toContain('ran:up-1')
    expect(asked.map((c) => [c.server, c.tool])).toEqual([['cc:echo', 't']])
    expect(got.setEnabled!('mcp-new', true)).toBe(false)
    got.close()
  })

  it('秘书要的自配 server = 全局开着的那些(不含 selena)', () => {
    state.wire = { selena: stdio('x'), 'cc:a': stdio('a'), 'mcp-1': stdio('b') }
    expect(butlerWantedUserMcp()).toEqual(['cc:a', 'mcp-1'])
    expect(wireCalls).toEqual([{ ctx: {}, overrides: {} }])
  })
})
