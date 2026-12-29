import { afterEach, describe, expect, it } from 'vitest'
import type { EngineChild, EngineExitInfo } from '../engine-connection'
import { FakeChild } from '../fake-engine-child.testutil'
import { createAcpEngine, type AcpEngine, type AcpSessionSink } from './acp-engine'
import { CODEX_ACP_PROFILE, type AcpProfile } from './acp-profile'

const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
async function until(pred: () => boolean, n = 200): Promise<void> {
  for (let i = 0; i < n; i++) {
    if (pred()) return
    await tick()
  }
  throw new Error('until: 条件一直没成立')
}

const engines: AcpEngine[] = []
afterEach(async () => {
  for (const e of engines.splice(0)) await e.dispose()
})

function rig(over: { profile?: Partial<AcpProfile>; init?: Record<string, unknown>; responders?: Record<string, (p: Record<string, unknown>) => unknown> } = {}) {
  const children: FakeChild[] = []
  const protocolErrors: string[] = []
  const responders: Record<string, (p: Record<string, unknown>) => unknown> = {
    initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [], ...over.init }),
    authenticate: () => ({}),
    'session/new': () => ({ sessionId: 'S1' }),
    ...over.responders
  }
  const engine = createAcpEngine({
    spawn: () => {
      const c = new FakeChild(6000 + children.length)
      children.push(c)
      c.on('line', (m: Record<string, unknown>) => {
        const method = m['method']
        if (typeof method !== 'string' || m['id'] === undefined) return
        const r = responders[method]
        if (r) c.send({ jsonrpc: '2.0', id: m['id'], result: r((m['params'] ?? {}) as Record<string, unknown>) })
      })
      return c as unknown as EngineChild
    },
    profile: { ...CODEX_ACP_PROFILE, ...over.profile },
    clientVersion: '9.9.9',
    idleMs: 1000,
    killGraceMs: 20,
    onProtocolError: (d) => protocolErrors.push(d)
  })
  engines.push(engine)
  const c = (): FakeChild => children[children.length - 1] as FakeChild
  const sent = (method: string): Record<string, unknown>[] => children.flatMap((ch) => ch.lines.filter((l) => l['method'] === method))
  return { engine, children, c, sent, protocolErrors }
}

function sink(over: Partial<AcpSessionSink> = {}) {
  const updates: Record<string, unknown>[] = []
  const exits: EngineExitInfo[] = []
  const unhandled: string[] = []
  const s: AcpSessionSink = {
    onUpdate: (u) => updates.push(u),
    onServerRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
    onEngineExit: (i) => exits.push(i),
    onUnhandledRequest: (m) => unhandled.push(m),
    ...over
  }
  return { s, updates, exits, unhandled }
}

const upd = (sessionId: string, u: Record<string, unknown>): Record<string, unknown> => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })

describe('acp-engine:握手', () => {
  it('initialize 带协议版本 1、关掉 fs/terminal 能力、报客户端版本;每行带 jsonrpc 字段', async () => {
    const r = rig()
    await r.engine.request('session/new', { cwd: '/w', mcpServers: [] })
    const init = r.sent('initialize')[0]
    expect(init['jsonrpc']).toBe('2.0')
    expect(init['params']).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'selena', title: 'Selena', version: '9.9.9' }
    })
    expect(r.engine.info()?.agentCapabilities?.loadSession).toBe(true)
    // profile 没要求 authenticate 就不调。
    expect(r.sent('authenticate')).toEqual([])
  })

  it('agent 回别的协议版本 → 握手失败,原话带出版本号', async () => {
    const r = rig({ init: { protocolVersion: 2 } })
    await expect(r.engine.request('session/new', {})).rejects.toThrow(/第 2 版/)
    expect(r.sent('session/new')).toEqual([])
  })

  it('authenticate 只在 profile 要求、且对面 authMethods 列了它时才调', async () => {
    const a = rig({ profile: { authMethodId: 'cursor_login' }, init: { authMethods: [{ id: 'cursor_login', name: 'x' }] } })
    await a.engine.request('session/new', {})
    expect(a.sent('authenticate').map((l) => l['params'])).toEqual([{ methodId: 'cursor_login' }])
    const b = rig({ profile: { authMethodId: 'cursor_login' }, init: { authMethods: [{ id: 'other', name: 'y' }] } })
    await b.engine.request('session/new', {})
    expect(b.sent('authenticate')).toEqual([])
  })
})

describe('acp-engine:按 sessionId 分发', () => {
  it('attach 之前到的 update 先缓着,attach 时按序补给;别的 session 的留着;非 session/update 通知不进', async () => {
    const r = rig()
    await r.engine.request('session/new', {})
    r.c().send(upd('S1', { sessionUpdate: 'a' }))
    r.c().send(upd('S2', { sessionUpdate: 'x' }))
    r.c().send({ jsonrpc: '2.0', method: 'quota/status_update', params: { sessionId: 'S1' } })
    r.c().send(upd('S1', { sessionUpdate: 'b' }))
    await tick()
    await tick()
    const s1 = sink()
    r.engine.attach('S1', s1.s)
    expect(s1.updates.map((u) => u['sessionUpdate'])).toEqual(['a', 'b'])
    r.c().send(upd('S1', { sessionUpdate: 'c' }))
    await until(() => s1.updates.length === 3)
    const s2 = sink()
    r.engine.attach('S2', s2.s)
    expect(s2.updates.map((u) => u['sessionUpdate'])).toEqual(['x'])
  })

  it('撤销 attach 后 update 回到缓冲;顶掉的旧 sink 撤销时不误删新 sink', async () => {
    const r = rig()
    await r.engine.request('session/new', {})
    const old = sink()
    const offOld = r.engine.attach('S1', old.s)
    const neu = sink()
    r.engine.attach('S1', neu.s)
    offOld()
    r.c().send(upd('S1', { sessionUpdate: 'a' }))
    await until(() => neu.updates.length === 1)
    expect(old.updates).toEqual([])
  })

  it('request_permission 按 sessionId 交给 sink,sink 的返回值就是 result', async () => {
    const r = rig()
    await r.engine.request('session/new', {})
    const seen: Array<[string, Record<string, unknown>]> = []
    const s = sink({
      onServerRequest: async (method, params) => {
        seen.push([method, params])
        return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
      }
    })
    r.engine.attach('S1', s.s)
    r.c().send({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 't' }, options: [] } })
    const reply = await r.c().next((m) => m['id'] === 7 && !('method' in m))
    expect(reply['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } })
    expect(seen[0][0]).toBe('session/request_permission')
  })

  it('没人认领的审批 → 回错误(不批,fail-closed)', async () => {
    const r = rig()
    await r.engine.request('session/new', {})
    r.c().send({ jsonrpc: '2.0', id: 8, method: 'session/request_permission', params: { sessionId: 'GONE', toolCall: { toolCallId: 't' }, options: [] } })
    const reply = await r.c().next((m) => m['id'] === 8 && !('method' in m))
    expect(reply['result']).toBeUndefined()
    expect((reply['error'] as { code: number }).code).toBe(-32601)
  })

  it('profile 没声明的扩展请求 → -32601,并告诉对应 sink;声明了的照样路由', async () => {
    const r = rig({ profile: { extensions: ['cursor/ask_question'] } })
    await r.engine.request('session/new', {})
    const s = sink({ onServerRequest: async (m) => ({ got: m }) })
    r.engine.attach('S1', s.s)
    r.c().send({ jsonrpc: '2.0', id: 9, method: 'cursor/create_plan', params: { sessionId: 'S1' } })
    const no = await r.c().next((m) => m['id'] === 9 && !('method' in m))
    expect((no['error'] as { code: number }).code).toBe(-32601)
    await until(() => s.unhandled.length === 1)
    expect(s.unhandled).toEqual(['cursor/create_plan'])
    r.c().send({ jsonrpc: '2.0', id: 10, method: 'cursor/ask_question', params: { sessionId: 'S1' } })
    const yes = await r.c().next((m) => m['id'] === 10 && !('method' in m))
    expect(yes['result']).toEqual({ got: 'cursor/ask_question' })
  })

  it('进程退出:通知所有 sink,清掉缓冲(新进程不会收到旧进程的 update)', async () => {
    const r = rig()
    await r.engine.request('session/new', {})
    const s = sink()
    r.engine.attach('S1', s.s)
    r.c().send(upd('S2', { sessionUpdate: 'stale' }))
    await tick()
    await tick()
    r.c().exit(1, null)
    await until(() => s.exits.length === 1)
    expect(s.exits[0].expected).toBe(false)
    const s2 = sink()
    r.engine.attach('S2', s2.s)
    expect(s2.updates).toEqual([])
  })
})
