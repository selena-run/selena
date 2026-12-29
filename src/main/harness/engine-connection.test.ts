import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createEngineConnection,
  EngineCrashedError,
  EngineRpcError,
  HANDSHAKE_WAIT_MS,
  RPC_METHOD_NOT_FOUND,
  type EngineChild,
  type EngineConnectionOptions,
  type EngineExitInfo
} from './engine-connection'
import { FakeChild } from './fake-engine-child.testutil'

/** 自动应答 initialize 的握手(Codex 那套形状)。 */
const codexHandshake: EngineConnectionOptions['handshake'] = async (api) => {
  await api.request('initialize', { clientInfo: { name: 't' } })
  api.notify('initialized')
}

function setup(over: Partial<EngineConnectionOptions> & { autoInit?: boolean } = {}) {
  const children: FakeChild[] = []
  const errors: string[] = []
  const conn = createEngineConnection({
    spawn: () => {
      const c = new FakeChild(4242 + children.length)
      children.push(c)
      if (over.autoInit !== false) {
        void c.next((m) => m['method'] === 'initialize').then((m) => c.send({ id: m['id'], result: { userAgent: 'fake' } }))
      }
      return c as unknown as EngineChild
    },
    handshake: codexHandshake,
    idleMs: 1000,
    killGraceMs: 50,
    onProtocolError: (d) => errors.push(d),
    ...over
  })
  const last = (): FakeChild => children[children.length - 1]
  return { conn, children, errors, last }
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

afterEach(() => {
  vi.useRealTimers()
})

describe('EngineConnection', () => {
  it('懒启动:不 ensure 不起进程;并发 ensure 只起一次;握手完成才 ready', async () => {
    const { conn, children, last } = setup()
    expect(children).toHaveLength(0)
    expect(conn.state).toBe('idle')
    const a = conn.ensure()
    const b = conn.ensure()
    expect(conn.state).toBe('starting')
    await Promise.all([a, b])
    expect(children).toHaveLength(1)
    expect(conn.state).toBe('ready')
    expect(conn.pid).toBe(4242)
    expect(last().lines.map((l) => l['method'])).toEqual(['initialize', 'initialized'])
    // 通知不带 id。
    expect('id' in last().lines[1]).toBe(false)
    await conn.dispose()
  })

  it('请求按 id 关联,乱序回也对得上;request 自己会 ensure', async () => {
    const { conn, last } = setup()
    const p1 = conn.request<{ n: number }>('a', { x: 1 })
    const p2 = conn.request<{ n: number }>('b')
    const c = last()
    const m1 = await c.next((m) => m['method'] === 'a')
    const m2 = await c.next((m) => m['method'] === 'b')
    expect(m1['params']).toEqual({ x: 1 })
    expect('params' in m2).toBe(false)
    c.send({ id: m2['id'], result: { n: 2 } })
    c.send({ id: m1['id'], result: { n: 1 } })
    expect(await p1).toEqual({ n: 1 })
    expect(await p2).toEqual({ n: 2 })
    await conn.dispose()
  })

  it('onId:写出去之前回调这条请求的 id(按 id 取消的协议要用)', async () => {
    const { conn, last } = setup()
    await conn.ensure()
    const ids: unknown[] = []
    const p = conn.request('a', undefined, undefined, (id) => ids.push(id))
    const m = await last().next((x) => x['method'] === 'a')
    expect(ids).toHaveLength(1)
    expect(m['id']).toBe(ids[0])
    last().send({ id: m['id'], result: 1 })
    expect(await p).toBe(1)
    await conn.dispose()
  })

  it('R7 边界:服务端请求 id 为 0 —— 是请求不是通知,应答带回 id 0', async () => {
    const { conn, last } = setup()
    await conn.ensure()
    const notes: string[] = []
    conn.onNotification((m) => notes.push(m))
    const seen: unknown[] = []
    conn.onServerRequest('item/commandExecution/requestApproval', async (params, ctx) => {
      seen.push([ctx.id, params])
      return { decision: 'decline' }
    })
    const c = last()
    c.send({ id: 0, method: 'item/commandExecution/requestApproval', params: { command: 'ls' } })
    const reply = await c.next((m) => m['id'] === 0 && !('method' in m))
    expect(reply).toEqual({ id: 0, result: { decision: 'decline' } })
    expect(seen).toEqual([[0, { command: 'ls' }]])
    expect(notes).toEqual([])
    // id: null 的按通知算。
    c.send({ id: null, method: 'thread/started', params: {} })
    c.send({ method: 'turn/started', params: { turn: 1 } })
    await tick()
    await tick()
    expect(notes).toEqual(['thread/started', 'turn/started'])
    await conn.dispose()
  })

  it('字符串 id 的服务端请求也认', async () => {
    const { conn, last } = setup()
    await conn.ensure()
    conn.onServerRequest('ask', () => 'ok')
    last().send({ id: 'r-1', method: 'ask', params: null })
    expect(await last().next((m) => m['id'] === 'r-1')).toEqual({ id: 'r-1', result: 'ok' })
    await conn.dispose()
  })

  it('没有 handler 的服务端请求回 -32601(fail-closed:不悬着让对面等),并报给 onUnhandledRequest', async () => {
    const unhandled: unknown[] = []
    const { conn, last } = setup({ onUnhandledRequest: (m, p) => unhandled.push([m, p]) })
    await conn.ensure()
    last().send({ id: 7, method: 'item/tool/call', params: { a: 1 } })
    const reply = await last().next((m) => m['id'] === 7)
    expect((reply['error'] as { code: number }).code).toBe(RPC_METHOD_NOT_FOUND)
    expect(unhandled).toEqual([['item/tool/call', { a: 1 }]])
    await conn.dispose()
  })

  it('handler 抛 EngineRpcError 用它的 code,抛别的回 -32603;回 undefined 发 null', async () => {
    const { conn, last } = setup()
    await conn.ensure()
    conn.onServerRequest('x', () => {
      throw new EngineRpcError('x', 42, 'nope', { why: 1 })
    })
    conn.onServerRequest('y', () => {
      throw new Error('boom')
    })
    conn.onServerRequest('z', () => undefined)
    const c = last()
    c.send({ id: 1, method: 'x' })
    c.send({ id: 2, method: 'y' })
    c.send({ id: 3, method: 'z' })
    expect(await c.next((m) => m['id'] === 1 && !('method' in m))).toEqual({ id: 1, error: { code: 42, message: 'nope', data: { why: 1 } } })
    expect(await c.next((m) => m['id'] === 2 && !('method' in m))).toEqual({ id: 2, error: { code: -32603, message: 'boom' } })
    expect(await c.next((m) => m['id'] === 3 && !('method' in m))).toEqual({ id: 3, result: null })
    await conn.dispose()
  })

  it('后注册的 handler 顶掉先注册的;先注册的退订不会误删后来的', async () => {
    const { conn, last } = setup()
    await conn.ensure()
    const offA = conn.onServerRequest('m', () => 'A')
    conn.onServerRequest('m', () => 'B')
    offA()
    last().send({ id: 5, method: 'm' })
    expect(await last().next((m) => m['id'] === 5 && !('method' in m))).toEqual({ id: 5, result: 'B' })
    await conn.dispose()
  })

  it('对面回 error → EngineRpcError,带方法名和 code', async () => {
    const { conn, last } = setup()
    const p = conn.request('turn/start', {})
    const m = await last().next((x) => x['method'] === 'turn/start')
    last().send({ id: m['id'], error: { code: -32000, message: 'bad', data: 'd' } })
    await expect(p).rejects.toMatchObject({ name: 'EngineRpcError', method: 'turn/start', code: -32000, message: 'bad', data: 'd' })
    await conn.dispose()
  })

  it('半行跨 chunk 拼得上;坏行只报协议错误,连接照常', async () => {
    const { conn, last, errors } = setup()
    const p = conn.request('a')
    const m = await last().next((x) => x['method'] === 'a')
    last().raw('not json\n')
    last().raw(`{"id":${String(m['id'])},"res`)
    last().raw('ult":{"ok":true}}\n')
    expect(await p).toEqual({ ok: true })
    expect(errors.some((e) => e.includes('不是 JSON'))).toBe(true)
    expect(conn.state).toBe('ready')
    await conn.dispose()
  })

  it('jsonrpcField:每条出站消息带 "jsonrpc": "2.0"', async () => {
    const { conn, last } = setup({ jsonrpcField: true })
    await conn.ensure()
    expect(last().lines.every((l) => l['jsonrpc'] === '2.0')).toBe(true)
    await conn.dispose()
  })

  it('崩溃:在等的请求带 EngineCrashedError 拒掉、handler 收到 abort、onExit 报非预期;下一次请求重起进程', async () => {
    const { conn, children, last } = setup()
    await conn.ensure()
    const exits: EngineExitInfo[] = []
    conn.onExit((i) => exits.push(i))
    let aborted = false
    conn.onServerRequest('ask', (_p, { signal }) => new Promise((res) => signal.addEventListener('abort', () => ((aborted = true), res('late')))))
    const c = last()
    const p = conn.request('turn/start', {})
    await c.next((m) => m['method'] === 'turn/start')
    c.send({ id: 0, method: 'ask' })
    await tick()
    c.stderr.write('panic: boom\n')
    await tick()
    c.exit(101, null)
    await expect(p).rejects.toBeInstanceOf(EngineCrashedError)
    await expect(p).rejects.toMatchObject({ exitCode: 101 })
    expect(conn.state).toBe('crashed')
    expect(conn.pid).toBeUndefined()
    expect(aborted).toBe(true)
    expect(exits).toHaveLength(1)
    expect(exits[0]).toMatchObject({ expected: false, code: 101 })
    expect(exits[0].stderrTail).toContain('panic: boom')
    await tick()
    // 崩溃后 handler 迟到的答案不往死进程里写。
    expect(c.lines.some((l) => l['id'] === 0 && 'result' in l)).toBe(false)

    const q = conn.request('thread/resume', {})
    const m = await (async () => {
      while (children.length < 2) await tick()
      return last().next((x) => x['method'] === 'thread/resume')
    })()
    last().send({ id: m['id'], result: 'again' })
    expect(await q).toBe('again')
    expect(children).toHaveLength(2)
    expect(conn.state).toBe('ready')
    await conn.dispose()
  })

  it('起不来(ENOENT):ensure 拒 EngineCrashedError,state crashed', async () => {
    const conn = createEngineConnection({
      spawn: () => {
        const c = new FakeChild()
        c.pid = undefined
        setImmediate(() => c.emit('error', Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })))
        return c as unknown as EngineChild
      },
      handshake: codexHandshake,
      killGraceMs: 10
    })
    await expect(conn.ensure()).rejects.toThrow(/ENOENT/)
    expect(conn.state).toBe('crashed')
  })

  it('spawn 同步抛:ensure 拒 EngineCrashedError', async () => {
    const conn = createEngineConnection({
      spawn: () => {
        throw new Error('EACCES')
      }
    })
    await expect(conn.ensure()).rejects.toBeInstanceOf(EngineCrashedError)
    expect(conn.state).toBe('crashed')
  })

  it('握手失败:杀掉进程、state crashed;再 ensure 会重起', async () => {
    let fail = true
    const children: FakeChild[] = []
    const conn = createEngineConnection({
      spawn: () => {
        const c = new FakeChild()
        children.push(c)
        void c.next((m) => m['method'] === 'initialize').then((m) =>
          c.send(fail ? { id: m['id'], error: { code: -1, message: 'unsupported version' } } : { id: m['id'], result: {} })
        )
        return c as unknown as EngineChild
      },
      handshake: codexHandshake,
      killGraceMs: 10
    })
    await expect(conn.ensure()).rejects.toThrow(/unsupported version/)
    expect(conn.state).toBe('crashed')
    expect(children[0].signals).toContain('SIGKILL')
    fail = false
    await conn.ensure()
    expect(conn.state).toBe('ready')
    expect(children).toHaveLength(2)
    await conn.dispose()
  })

  // 二进制装坏了、连不上它要的东西:进程活着但一声不吭。没有上限的话发出去的那句一直转圈,也没有任何提示。
  it('★ 握手一直不回:到点按起不来算 —— 杀进程、state crashed、在等的请求被拒', async () => {
    vi.useFakeTimers()
    const { conn, last } = setup({
      autoInit: false,
      handshake: async (api) => {
        await api.request('initialize', {}, HANDSHAKE_WAIT_MS)
      }
    })
    const p = conn.request('thread/start')
    let failed: unknown
    p.catch((e) => (failed = e))
    await vi.advanceTimersByTimeAsync(HANDSHAKE_WAIT_MS - 1)
    expect(failed).toBeUndefined()
    expect(conn.state).toBe('starting')
    await vi.advanceTimersByTimeAsync(1000) // 含杀进程、等它退干净
    expect(failed).toBeInstanceOf(EngineCrashedError)
    expect(conn.state).toBe('crashed')
    expect(last().exited).toBe(true)
  })

  it('握手里没给上限的请求照旧等(ACP 的登录可能在等人)', async () => {
    vi.useFakeTimers()
    const { conn, last } = setup({
      autoInit: false,
      handshake: async (api) => {
        await api.request('authenticate', {})
      }
    })
    const p = conn.ensure()
    await vi.advanceTimersByTimeAsync(HANDSHAKE_WAIT_MS * 10)
    expect(conn.state).toBe('starting')
    last().send({ id: last().lines[0]?.['id'], result: {} })
    await vi.advanceTimersByTimeAsync(1)
    await p
    expect(conn.state).toBe('ready')
  })

  it('取消:signal abort 让请求拒 AbortError,迟到的响应只记协议错误', async () => {
    const { conn, last, errors } = setup()
    await conn.ensure()
    const ac = new AbortController()
    const p = conn.request('slow', {}, ac.signal)
    const m = await last().next((x) => x['method'] === 'slow')
    ac.abort()
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    last().send({ id: m['id'], result: 1 })
    await tick()
    await tick()
    expect(errors.some((e) => e.includes('没人等'))).toBe(true)
    // 已经 abort 的 signal:根本不发。
    const before = last().lines.length
    await expect(conn.request('x', {}, ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(last().lines.length).toBe(before)
    await conn.dispose()
  })

  it('空闲回收:有票不回收;最后一张票放掉 idleMs 后关进程(预期退出),再用会重起', async () => {
    const { conn, children } = setup({ idleMs: 30 })
    await conn.ensure()
    const exits: EngineExitInfo[] = []
    conn.onExit((i) => exits.push(i))
    const release = conn.acquire()
    await new Promise((r) => setTimeout(r, 80))
    expect(conn.state).toBe('ready')
    release()
    release() // 重复放票无效,不会把计数打成负数
    const r2 = conn.acquire()
    await new Promise((r) => setTimeout(r, 80))
    expect(conn.state).toBe('ready')
    r2()
    await new Promise((r) => setTimeout(r, 80))
    expect(conn.state).toBe('idle')
    expect(exits).toEqual([expect.objectContaining({ expected: true })])
    await conn.ensure()
    expect(children).toHaveLength(2)
    await conn.dispose()
  })

  it('空闲回收不在请求进行中关进程', async () => {
    const { conn, last } = setup({ idleMs: 20 })
    const p = conn.request('long')
    const m = await last().next((x) => x['method'] === 'long')
    await new Promise((r) => setTimeout(r, 60))
    expect(conn.state).toBe('ready')
    last().send({ id: m['id'], result: 'done' })
    expect(await p).toBe('done')
    await new Promise((r) => setTimeout(r, 60))
    expect(conn.state).toBe('idle')
  })

  it('持票期间请求结束(会排一次回收定时器)也不回收', async () => {
    const { conn, last } = setup({ idleMs: 20 })
    await conn.ensure()
    const release = conn.acquire()
    const p = conn.request('a')
    const m = await last().next((x) => x['method'] === 'a')
    last().send({ id: m['id'], result: 1 })
    await p
    await new Promise((r) => setTimeout(r, 80))
    expect(conn.state).toBe('ready')
    release()
    // 放票后的回收:轮询等,不赌 80ms(并行跑满 57 个 worker 时 20ms 的定时器会晚到)。
    await vi.waitFor(() => expect(conn.state).toBe('idle'), { timeout: 2000 })
  })

  it('两个请求先回一个:另一个还在等时不回收', async () => {
    const { conn, last } = setup({ idleMs: 20 })
    const p1 = conn.request('a')
    const p2 = conn.request('b')
    const m1 = await last().next((x) => x['method'] === 'a')
    const m2 = await last().next((x) => x['method'] === 'b')
    last().send({ id: m1['id'], result: 1 })
    await p1
    await new Promise((r) => setTimeout(r, 80))
    expect(conn.state).toBe('ready')
    last().send({ id: m2['id'], result: 2 })
    expect(await p2).toBe(2)
  })

  it('一个 chunk 里好几行都处理', async () => {
    const { conn, last } = setup()
    await conn.ensure()
    const got: string[] = []
    conn.onNotification((m) => got.push(m))
    last().raw('{"method":"a"}\n{"method":"b"}\n{"method":"c"}\n')
    await tick()
    await tick()
    expect(got).toEqual(['a', 'b', 'c'])
    await conn.dispose()
  })

  it('dispose:先关 stdin;不退就 SIGTERM;还不退就 SIGKILL', async () => {
    const { conn, last } = setup()
    await conn.ensure()
    const c = last()
    c.exitOnStdinEnd = false
    c.diesOn = new Set(['SIGKILL'])
    await conn.dispose()
    expect(c.signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(conn.state).toBe('idle')
  })

  it('dispose:关 stdin 就退的不发信号', async () => {
    const { conn, last } = setup()
    await conn.ensure()
    await conn.dispose()
    expect(last().signals).toEqual([])
  })

  it('一行超过上限:按协议错误杀进程(算崩溃)', async () => {
    const { conn, last, errors } = setup({ maxLineBytes: 100 })
    await conn.ensure()
    const exits: EngineExitInfo[] = []
    conn.onExit((i) => exits.push(i))
    last().raw('x'.repeat(200))
    await tick()
    await tick()
    expect(last().signals).toEqual(['SIGKILL'])
    expect(errors.some((e) => e.includes('超过'))).toBe(true)
    expect(exits[0]).toMatchObject({ expected: false })
    expect(conn.state).toBe('crashed')
  })

  it('通知监听者抛错不影响别的监听者和连接', async () => {
    const { conn, last, errors } = setup()
    await conn.ensure()
    const got: string[] = []
    conn.onNotification(() => {
      throw new Error('bad listener')
    })
    const off = conn.onNotification((m) => got.push(m))
    last().send({ method: 'a' })
    await tick()
    await tick()
    off()
    last().send({ method: 'b' })
    await tick()
    await tick()
    expect(got).toEqual(['a'])
    expect(errors.some((e) => e.includes('bad listener'))).toBe(true)
    await conn.dispose()
  })
})
