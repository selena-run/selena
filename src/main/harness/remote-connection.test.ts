import { describe, it, expect } from 'vitest'
import { connectRemoteHarness, type WsLike } from './remote-connection'
import { HarnessConnectError } from './driver'
import { COLIMA_NODE_CAPS } from './node/headless-driver'
import { AUTH_EXPIRED_TEXT } from '../agent-helpers'
import type { AgentEvent, PermissionDecision, AgentAnswer } from '../../shared/agent'
import type { SessionHandlers } from './driver'
import type { Harness } from '../../shared/harness'

const HARNESS: Harness = { id: 'colima', name: 'colima', runtime: 'claude-code', location: 'remote' }
const URL = 'ws://127.0.0.1:8790/ws'
const TOKEN = 'x'.repeat(64)

/** 让 connect().then(...) 这条微任务链跑完(connect 是 async,ws 在其 .then 里才接上)。 */
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

/** 假 ws:攒发出的帧、手动 emit open/message/close/error。 */
class FakeWs implements WsLike {
  sent: string[] = []
  closed = false
  private listeners: Record<string, Array<(arg?: unknown) => void>> = {}
  on(event: string, listener: (arg?: unknown) => void): void {
    ;(this.listeners[event] ||= []).push(listener)
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
    this.emit('close')
  }
  emit(event: string, arg?: unknown): void {
    for (const cb of this.listeners[event] ?? []) cb(arg)
  }
  parsed(): Array<{ t: string; [k: string]: unknown }> {
    return this.sent.map((s) => JSON.parse(s))
  }
}

function makeHandlers() {
  const events: AgentEvent[] = []
  const handlers: SessionHandlers = {
    onEvent: (e) => events.push(e),
    requestPermission: () => Promise.resolve<PermissionDecision>({ behavior: 'deny' }),
    requestAnswer: () => Promise.resolve<AgentAnswer>({ kind: 'cancel' })
  }
  return { handlers, events }
}

describe('remote-connection · 缓冲与 flush', () => {
  it('connect/open 前的 create/send 先缓冲,open 后一次性 flush,之后直发', async () => {
    const fake = new FakeWs()
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => ({ url: URL, token: TOKEN }),
      wsFactory: () => fake
    })
    const h = makeHandlers()
    const s = conn.driver.createSession({ cwd: '/w', runId: 't1' }, h.handlers) // → {t:'create'} 缓冲
    s.send('hi') // 缓冲
    expect(fake.sent).toHaveLength(0) // 隧道还没起,一帧没发

    await tick() // connect 落定 → ws 接上,但尚未 open
    expect(fake.sent).toHaveLength(0)

    fake.emit('open')
    const flushed = fake.parsed()
    expect(flushed).toHaveLength(2)
    expect(flushed[0].t).toBe('create')
    expect(flushed[1]).toMatchObject({ t: 'send', prompt: 'hi' })

    s.send('again') // open 后直发
    expect(fake.sent).toHaveLength(3)
    expect(fake.parsed()[2]).toMatchObject({ t: 'send', prompt: 'again' })
  })
})

describe('remote-connection · 入站帧喂 client.handle', () => {
  it('入站 state 更新同步 getter;入站 event 到达 handlers', async () => {
    const fake = new FakeWs()
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => ({ url: URL, token: TOKEN }),
      wsFactory: () => fake
    })
    const h = makeHandlers()
    const s = conn.driver.createSession({ cwd: '/w', runId: 't1' }, h.handlers)
    await tick()
    fake.emit('open')

    fake.emit('message', JSON.stringify({ t: 'state', runId: 't1', sessionId: 'sess-x' }))
    expect(s.sessionId()).toBe('sess-x')

    fake.emit('message', JSON.stringify({ t: 'event', event: { kind: 'assistant-text', runId: 't1', text: 'yo' } }))
    expect(h.events.some((e) => e.kind === 'assistant-text')).toBe(true)
  })

  // 名字是「现读」的口子:中间断一环,界面上报的就是建连接那一刻的旧名,而且不报错。
  it('★ harnessName 真的递到了 client:登录失效那句报的是它现在的答案', async () => {
    const fake = new FakeWs()
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => ({ url: URL, token: TOKEN }),
      wsFactory: () => fake,
      harnessName: () => '新名字'
    })
    const h = makeHandlers()
    conn.driver.createSession({ cwd: '/w', runId: 't1' }, h.handlers)
    await tick()
    fake.emit('open')
    fake.emit('message', JSON.stringify({ t: 'event', event: { kind: 'assistant-text', runId: 't1', text: AUTH_EXPIRED_TEXT } }))
    expect((h.events[0] as { text: string }).text).toContain('「新名字」')
  })

  it('非 JSON 入站帧直接丢弃,不抛', async () => {
    const fake = new FakeWs()
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => ({ url: URL, token: TOKEN }),
      wsFactory: () => fake
    })
    conn.driver.createSession({ cwd: '/w', runId: 't1' }, makeHandlers().handlers)
    await tick()
    fake.emit('open')
    expect(() => fake.emit('message', 'not-json{')).not.toThrow()
    expect(() => fake.emit('message', undefined)).not.toThrow()
  })
})

describe('remote-connection · 断线 / 连不上 fail-closed', () => {
  it('error→close:onDead 只跑一次,每段会话 notice(error)+busy:false', async () => {
    const fake = new FakeWs()
    let dead = 0
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => ({ url: URL, token: TOKEN }),
      onDead: () => dead++,
      wsFactory: () => fake
    })
    const h = makeHandlers()
    conn.driver.createSession({ cwd: '/w', runId: 't1' }, h.handlers)
    await tick()
    fake.emit('open')

    // ws 惯例:先 error 再 close。onGone 应只跑一次。
    fake.emit('error', new Error('boom'))
    fake.emit('close')
    expect(dead).toBe(1)
    expect(h.events.find((e) => e.kind === 'notice' && e.level === 'error')).toBeTruthy()
    expect(h.events.find((e) => e.kind === 'busy' && e.busy === false)).toBeTruthy()
  })

  it('connect 抛(隧道起不来)→ 缓冲的 create 对应会话被 fail-closed,onDead 触发', async () => {
    let dead = 0
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => {
        throw new Error('隧道起不来')
      },
      onDead: () => dead++,
      wsFactory: () => new FakeWs()
    })
    const h = makeHandlers()
    conn.driver.createSession({ cwd: '/w', runId: 't1' }, h.handlers) // create 进缓冲,永远发不出
    await tick()
    expect(dead).toBe(1)
    expect(h.events.find((e) => e.kind === 'notice' && e.level === 'error')).toBeTruthy()
    expect(h.events.find((e) => e.kind === 'busy' && e.busy === false)).toBeTruthy()
  })

  // ★ 连不上的**原因**必须落到对话里。2026-09-03 用户实测:colima VM 停着时屏幕上只有一句
  //   「与执行节点的连接断开了。」—— 既不说原因也不说下一步,而真因(和"去启动那台 VM")
  //   只进了 console.error。人话归 text,机器原文归 detail(agent-events.ts 上那段的分工)。
  it('★ connect 抛的是我们自己写的那句人话 → 原样成为那条 notice 的正文', async () => {
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => {
        throw new HarnessConnectError('节点「办公 VM」的 VM 没在跑,ssh 连不上它。先把它启动:…', 'ssh: … Connection refused')
      },
      wsFactory: () => new FakeWs()
    })
    const h = makeHandlers()
    conn.driver.createSession({ cwd: '/w', runId: 't1' }, h.handlers)
    await tick()
    const notice = h.events.find((e) => e.kind === 'notice' && e.level === 'error')
    expect(notice).toMatchObject({ text: expect.stringContaining('的 VM 没在跑'), detail: expect.stringContaining('Connection refused') })
  })

  it('机器串那一类:正文是人话,原文进「详情」(别把 stderr 当人话贴出去)', async () => {
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => {
        throw new Error('kex_exchange_identification: Connection closed by remote host')
      },
      wsFactory: () => new FakeWs()
    })
    const h = makeHandlers()
    conn.driver.createSession({ cwd: '/w', runId: 't1' }, h.handlers)
    await tick()
    const notice = h.events.find((e) => e.kind === 'notice' && e.level === 'error') as { text: string; detail?: string }
    expect(notice.text).not.toContain('kex_exchange_identification')
    expect(notice.detail).toContain('kex_exchange_identification')
  })

  // ⚠️ `w.on('close', onGone)` 那种写法会把 ws 的事件参数当成 `reason` 递进去 —— 一个 Error
  //    对象冒充"给人看的那句话"、直接印进对话里。所以两条监听必须各包一层。
  it('★ ws 半路 close/error 的事件参数不许冒充那句话', async () => {
    const fake = new FakeWs()
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => ({ url: URL, token: TOKEN }),
      wsFactory: () => fake
    })
    const h = makeHandlers()
    conn.driver.createSession({ cwd: '/w', runId: 't1' }, h.handlers)
    await tick()
    fake.emit('open')
    fake.emit('error', { text: '我是一个冒充人话的对象', detail: 'x' })
    const notice = h.events.find((e) => e.kind === 'notice' && e.level === 'error') as { text: string }
    expect(notice.text).toBe('与执行节点的连接断开了。')
  })

  it('connect 落定前就 close():不再拨 ws', async () => {
    const fake = new FakeWs()
    let resolveConnect: (v: { url: string; token: string }) => void = () => {}
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: () => new Promise((res) => (resolveConnect = res)),
      wsFactory: () => fake
    })
    conn.driver.createSession({ cwd: '/w', runId: 't1' }, makeHandlers().handlers)
    conn.close() // connect 还没落定就关
    resolveConnect({ url: URL, token: TOKEN }) // 迟到的 connect 落定
    await tick()
    // gone 已立:.then 里看到 gone 直接 return,ws 从未被 emit/wire
    expect(fake.sent).toHaveLength(0)
  })

  it('主动 close():关 ws + dispose(会话 fail-closed),不重复 dispose、不触发 onDead', async () => {
    const fake = new FakeWs()
    let dead = 0
    const conn = connectRemoteHarness({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      connect: async () => ({ url: URL, token: TOKEN }),
      onDead: () => dead++,
      wsFactory: () => fake
    })
    const h = makeHandlers()
    conn.driver.createSession({ cwd: '/w', runId: 't1' }, h.handlers)
    await tick()
    fake.emit('open')

    conn.close()
    expect(fake.closed).toBe(true)
    const notices = h.events.filter((e) => e.kind === 'notice' && e.level === 'error')
    const busyFalse = h.events.filter((e) => e.kind === 'busy' && e.busy === false)
    expect(notices).toHaveLength(1) // 只 dispose 一次(close() 先立 gone 闸门)
    expect(busyFalse).toHaveLength(1)
    expect(dead).toBe(0) // 受控关闭不当作意外死亡
  })
})
