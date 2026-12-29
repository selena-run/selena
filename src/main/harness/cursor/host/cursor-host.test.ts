import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCursorHost, type CursorHost, type SdkRun } from './cursor-host'
import { createFakeSdk, fakeRun, type FakeSdk, type FakeSdkOptions } from './fake-sdk.testutil'

type Msg = Record<string, any>

let tmp: string
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cursor-host-'))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function setup(o: FakeSdkOptions = {}): { host: CursorHost; sdk: FakeSdk; out: Msg[]; call: (method: string, params?: unknown) => Promise<any>; next: (pred: (m: Msg) => boolean) => Promise<Msg> } {
  const sdk = createFakeSdk(o)
  const out: Msg[] = []
  const waiters: Array<{ pred: (m: Msg) => boolean; res: (m: Msg) => void }> = []
  const host = createCursorHost({
    loadSdk: () => sdk,
    tmpRoot: tmp,
    send: (m) => {
      // 协议上走的是 JSON,拷一份才量得出带不走的东西。
      const c = JSON.parse(JSON.stringify(m)) as Msg
      out.push(c)
      for (const w of [...waiters]) if (w.pred(c)) {
        waiters.splice(waiters.indexOf(w), 1)
        w.res(c)
      }
    }
  })
  let id = 100
  const next = (pred: (m: Msg) => boolean): Promise<Msg> => {
    const hit = out.find(pred)
    return hit ? Promise.resolve(hit) : new Promise((res) => waiters.push({ pred, res }))
  }
  const call = async (method: string, params: unknown = {}): Promise<any> => {
    const my = ++id
    host.handle({ id: my, method, params })
    const r = await next((m) => m['id'] === my && !m['method'])
    if (r['error']) throw Object.assign(new Error(r['error'].message), r['error'])
    return r['result']
  }
  return { host, sdk, out, call, next }
}

const OPEN = { agentId: 'agent-1', resume: false, cwd: '/w', storeDir: '/s', model: { id: 'm' } }
const TURN = { agentId: 'agent-1', turnId: 't1', text: '你好', mode: 'agent' }
const ended = (m: Msg): boolean => m['method'] === 'turn/ended'

describe('cursor-host', () => {
  it('一轮:delta 原样转出,最后一条是 turn/ended,带用量', async () => {
    const h = setup({
      script: (t) => {
        t.delta({ type: 'text-delta', text: '嗨' })
        return { usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 }, durationMs: 9 }
      }
    })
    await h.call('agent/open', OPEN)
    const r = await h.call('turn/start', TURN)
    expect(r.runId).toMatch(/^run-/)
    const end = await h.next(ended)
    expect(end['params']).toEqual({ agentId: 'agent-1', turnId: 't1', result: { status: 'finished', runId: r.runId, usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 }, durationMs: 9 } })
    expect(h.out.filter((m) => m['method'] === 'turn/delta').map((m) => m['params'].update)).toEqual([{ type: 'text-delta', text: '嗨' }])
  })

  it('审批回调三处都给,沙箱和自动审都不开', async () => {
    const h = setup({ script: () => {} })
    await h.call('agent/open', OPEN)
    const local = h.sdk.opened[0].opts['local'] as Msg
    expect(local['onToolApproval']).toBeTypeOf('function')
    expect(local).not.toHaveProperty('sandboxOptions')
    expect(local).not.toHaveProperty('autoReview')
    let sendOpts: Msg | undefined
    const h2 = setup({ script: (t) => void (sendOpts = t.opts as Msg) })
    await h2.call('agent/open', { ...OPEN, resume: true })
    expect((h2.sdk.opened[0].opts['local'] as Msg)['onToolApproval']).toBeTypeOf('function')
    await h2.call('turn/start', TURN)
    await h2.next(ended)
    expect(sendOpts?.['local'].onToolApproval).toBeTypeOf('function')
  })

  it('审批:Selena 批了才批;出错、回得不成样子都是不批', async () => {
    const got: unknown[] = []
    const h = setup({
      script: async (t) => {
        for (let i = 0; i < 4; i++) got.push(await t.approve({ kind: 'shell', command: `c${i}` }))
      }
    })
    await h.call('agent/open', OPEN)
    await h.call('turn/start', TURN)
    const reply = async (cmd: string, r: Msg): Promise<void> => {
      const ask = await h.next((m) => m['method'] === 'approval/request' && m['params'].request.command === cmd)
      h.host.handle({ id: ask['id'], ...r })
    }
    await reply('c0', { result: { kind: 'approved' } })
    await reply('c1', { result: { kind: 'rejected', reason: '不行' } })
    await reply('c2', { error: { code: -1, message: '炸了' } })
    await reply('c3', { result: { whatever: true } })
    await h.next(ended)
    expect(got.map((g) => (g as Msg)['kind'])).toEqual(['approved', 'rejected', 'rejected', 'rejected'])
    expect((got[1] as Msg)['reason']).toBe('不行')
  })

  it('停止:挂着的审批立刻按不批收,并告诉 Selena 不用再等', async () => {
    let verdict: Msg | undefined
    const h = setup({
      script: async (t) => {
        verdict = await t.approve({ kind: 'shell', command: 'sleep' })
        await t.cancelled
      }
    })
    await h.call('agent/open', OPEN)
    await h.call('turn/start', TURN)
    const ask = await h.next((m) => m['method'] === 'approval/request')
    await h.call('turn/cancel', { agentId: 'agent-1', turnId: 't1' })
    const gone = await h.next((m) => m['method'] === 'approval/cancelled')
    expect(gone['params'].approvalId).toBe(ask['params'].approvalId)
    expect((await h.next(ended))['params'].result.status).toBe('cancelled')
    expect(verdict?.['kind']).toBe('rejected')
  })

  it('上一轮没完不收下一轮;完了就收', async () => {
    let go = (): void => {}
    const h = setup({ script: () => new Promise<void>((r) => (go = r)) })
    await h.call('agent/open', OPEN)
    await h.call('turn/start', TURN)
    await expect(h.call('turn/start', { ...TURN, turnId: 't2' })).rejects.toThrow('上一轮还没结束')
    go()
    await h.next(ended)
    await h.call('turn/start', { ...TURN, turnId: 't2' })
    go()
    await h.next((m) => ended(m) && m['params'].turnId === 't2')
  })

  it('插话:三种结果;排队的那句带着自己的 run 时,等它也跑完才算结束', async () => {
    let go = (): void => {}
    let goNext = (): void => {}
    const later: SdkRun = fakeRun(() => new Promise((r) => (goNext = () => r({ usage: { totalTokens: 5 } }))))
    let how: any = 'complete_delivered'
    const h = setup({ script: () => new Promise((r) => (go = () => r({ usage: { totalTokens: 2 } }))), steer: () => how })
    await h.call('agent/open', OPEN)
    await h.call('turn/start', TURN)
    const steer = (turnId = 't1'): Promise<any> => h.call('turn/steer', { agentId: 'agent-1', turnId, text: '再加一句' })
    expect(await steer()).toEqual({ outcome: 'delivered' })
    how = 'revert_to_followup'
    expect(await steer()).toEqual({ outcome: 'followup' })
    expect(await steer('别的轮')).toEqual({ outcome: 'followup' })
    how = { outcome: 'queued', run: later }
    expect(await steer()).toEqual({ outcome: 'queued' })
    go()
    await new Promise((r) => setTimeout(r, 20))
    expect(h.out.some(ended)).toBe(false)
    goNext()
    expect((await h.next(ended))['params'].result.usage).toEqual({ totalTokens: 7 })
  })

  it('SDK 抛的错带着类名和错误码回去', async () => {
    class AuthenticationError extends Error {
      name = 'AuthenticationError'
      code = 'unauthenticated'
      status = 401
      isRetryable = false
    }
    const h = setup({ sendError: () => new AuthenticationError('没登录') })
    await h.call('agent/open', OPEN)
    const e = await h.call('turn/start', TURN).catch((x) => x)
    expect(e.data).toEqual({ message: '没登录', name: 'AuthenticationError', code: 'unauthenticated', status: 401, retryable: false })
    // 没起来的那轮不占着位子
    await expect(h.call('turn/start', TURN)).rejects.toThrow('没登录')
  })

  it('SDK 加载不了:说得出原因,装好之后不用重启就能用', async () => {
    const out: Msg[] = []
    let ok = false
    const host = createCursorHost({
      loadSdk: () => {
        if (!ok) throw new Error('Cannot find module')
        return createFakeSdk()
      },
      send: (m) => void out.push(m)
    })
    host.handle({ id: 1, method: 'initialize', params: {} })
    await vi.waitFor(() => expect(out).toHaveLength(1))
    expect(out[0]['error'].message).toContain('Cannot find module')
    ok = true
    host.handle({ id: 2, method: 'initialize', params: {} })
    await vi.waitFor(() => expect(out[1]?.['result'].sdkVersion).toBe('fake'))
  })

  it('压缩:summary 消息转成 delta,也有 turn/ended;没有这个能力就报错', async () => {
    const h = setup({
      summarize: (t) => {
        t.emit({ type: 'summary', status: 'running' })
        t.emit({ type: 'summary', status: 'completed' })
      }
    })
    await h.call('agent/open', OPEN)
    await h.call('agent/compact', { agentId: 'agent-1', turnId: 'c1' })
    await h.next(ended)
    expect(h.out.filter((m) => m['method'] === 'turn/delta').map((m) => m['params'].update.type)).toEqual(['summary-started', 'summary-completed'])
    const none = setup()
    await none.call('agent/open', OPEN)
    await expect(none.call('agent/compact', { agentId: 'agent-1', turnId: 'c1' })).rejects.toThrow('不能压缩')
  })

  it('一次性问答:一个工具都不给、临时目录用完就删;停得掉', async () => {
    const h = setup({
      script: async (t) => {
        if (t.message === '等着') return void (await t.cancelled)
        expect(await t.approve({ kind: 'shell', command: 'ls' })).toMatchObject({ kind: 'rejected' })
        t.delta({ type: 'text-delta', text: '答案' })
        return { usage: { totalTokens: 2 } }
      }
    })
    expect(await h.call('oneshot', { id: 'o1', prompt: '问', cwd: '/w', model: { id: 'm' } })).toEqual({ text: '答案', usage: { totalTokens: 2 } })
    expect(h.sdk.opened[0].opts['tools']).toEqual([])
    const p = h.call('oneshot', { id: 'o2', prompt: '等着', cwd: '/w', model: { id: 'm' } })
    const caught = p.catch((e) => e)
    await vi.waitFor(() => expect(h.sdk.sent).toContain('等着'))
    await h.call('oneshot/cancel', { id: 'o2' })
    expect((await caught).message).toBe('已停止')
    expect(readdirSync(tmp)).toEqual([])
  })

  it('退出:在跑的停掉、所有会话都 close', async () => {
    const h = setup({ script: (t) => t.cancelled })
    await h.call('agent/open', OPEN)
    await h.call('agent/open', { ...OPEN, agentId: 'agent-2' })
    await h.call('turn/start', TURN)
    await h.host.closeAll()
    expect(h.sdk.closed.sort()).toEqual(['agent-1', 'agent-2'])
  })

  it('重开同一段会话会关掉旧的;不认识的方法和没开的会话都报错', async () => {
    const h = setup()
    await h.call('agent/open', OPEN)
    await h.call('agent/open', { ...OPEN, resume: true })
    expect(h.sdk.closed).toEqual(['agent-1'])
    await expect(h.call('nope')).rejects.toThrow('不认识的方法')
    await expect(h.call('turn/start', { ...TURN, agentId: 'x' })).rejects.toThrow('没有打开的')
  })
})
