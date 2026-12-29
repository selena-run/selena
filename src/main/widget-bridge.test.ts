// 真起一个回环服务,然后去打它。
//
// 为什么值得这么测(和 phone-server.test.ts 同一条理由):门口那两道判定是**安全代码**,
// "看着对"和"真的对"差得很远 —— 判定写没写在路由之前、OPTIONS 会不会漏出 CORS 头、
// 超大 body 会不会先被读完再拒,这些只有真发一个请求才知道。

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { request } from 'node:http'
import type { ClockEntry, OrgTask, TasksSnapshot } from '../shared/tasks'
import { WIDGET_BRIDGE_HEADER, WIDGET_PROTO, type WidgetPayload } from '../shared/widget'
import { startWidgetBridge, gateOk, type WidgetBridgeHandle } from './widget-bridge'

// ⚠️ 端口按进程号散开,**不能写死**:写死的话两轮测试同时跑就撞端口,而 vitest 会把整个
// 文件报成 skipped(phone-server.test.ts 那条注释踩过的坑)。
const PORT = 46811 + (process.pid % 300)

const NOW = new Date(2026, 6, 28, 12, 0, 0)
const at = (d: number, h: number, m = 0): string => new Date(2026, 6, d, h, m, 0).toISOString()

const task = (over: Partial<OrgTask> & { id: string }): OrgTask => ({
  title: `任务 ${over.id}`,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: at(1, 9),
  source: { kind: 'manual' },
  ...over
})

let tasks: OrgTask[] = []
let clocks: ClockEntry[] = []
const snapshot = (): TasksSnapshot => ({
  version: 2,
  tasks,
  clocks,
  workflow: { active: ['TODO', 'DOING'], done: ['DONE'] }
})

const calls: string[] = []
const listeners = new Set<() => void>()
let poked = 0
let handle: WidgetBridgeHandle | null = null

beforeAll(async () => {
  handle = await startWidgetBridge({
    snapshot,
    clockIn: (id) => {
      calls.push(`in:${id}`)
      return tasks.some((t) => t.id === id) ? { id: 'c1' } : null
    },
    clockOut: () => {
      calls.push('out')
      return clocks.some((c) => c.end === null) ? { id: 'c1' } : null
    },
    complete: (id) => {
      calls.push(`done:${id}`)
      return tasks.some((t) => t.id === id) ? task({ id, state: 'DONE' }) : null
    },
    onChanged: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    poke: () => {
      poked++
    },
    ports: [PORT],
    now: () => NOW
  })
})

afterAll(() => handle?.close())

interface Reply {
  status: number
  body: unknown
}

function hit(
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: string; widgetHeader?: boolean } = {}
): Promise<Reply> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (opts.widgetHeader !== false) headers[WIDGET_BRIDGE_HEADER] = '1'
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: handle?.port, method, path, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: unknown = raw
        try {
          body = JSON.parse(raw)
        } catch {
          /* 留原文,断言里好看 */
        }
        resolve({ status: res.statusCode ?? 0, body })
      })
    })
    req.on('error', reject)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

describe('起服务', () => {
  it('绑在给定的端口上', () => {
    expect(handle?.port).toBe(PORT)
  })

  it('端口全占了回 null,不抛', async () => {
    const second = await startWidgetBridge({
      snapshot,
      clockIn: () => null,
      clockOut: () => null,
      complete: () => null,
      onChanged: () => () => {},
      poke: () => {},
      ports: [PORT]
    })
    expect(second).toBeNull()
  })
})

describe('门口那两道', () => {
  it('不带 X-Selena-Widget → 403,而且是在路由之前拒的', async () => {
    const r = await hit('GET', '/today', { widgetHeader: false })
    expect(r.status).toBe(403)
    expect((r.body as WidgetPayload).items).toBeUndefined()
  })

  it('带了 Origin(= 来自网页上下文)→ 403,哪怕头也带对了', async () => {
    const r = await hit('GET', '/today', { headers: { origin: 'https://evil.example' } })
    expect(r.status).toBe(403)
  })

  it('写动作同样先过门 —— 403 的请求一个都不许落到引擎上', async () => {
    tasks = [task({ id: 't1' })]
    const before = calls.length
    const r = await hit('POST', '/act', {
      widgetHeader: false,
      body: JSON.stringify({ kind: 'complete', taskId: 't1' })
    })
    expect(r.status).toBe(403)
    expect(calls.length).toBe(before)
  })

  it('OPTIONS 不回 CORS 头(preflight 过不去 ⇒ 浏览器那条路断在浏览器里)', async () => {
    const res = await new Promise<{ status: number; headers: Record<string, unknown> }>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: handle?.port,
          method: 'OPTIONS',
          path: '/act',
          headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' }
        },
        (r) => {
          r.resume()
          r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers as Record<string, unknown> }))
        }
      )
      req.on('error', reject)
      req.end()
    })
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
    expect(res.status).toBe(403) // 带了 Origin,连门都没进
  })

  it('gateOk 本身:只认 "1"', () => {
    expect(gateOk({ headers: { [WIDGET_BRIDGE_HEADER]: '1' } })).toBe(true)
    expect(gateOk({ headers: { [WIDGET_BRIDGE_HEADER]: 'true' } })).toBe(false)
    expect(gateOk({ headers: {} })).toBe(false)
    expect(gateOk({ headers: { [WIDGET_BRIDGE_HEADER]: '1', origin: 'null' } })).toBe(false)
  })
})

describe('GET /today', () => {
  it('回当天那一屏', async () => {
    tasks = [task({ id: 'a', scheduled: at(28, 9, 0) }), task({ id: 'b', scheduled: at(26, 9, 0) })]
    clocks = []
    const r = await hit('GET', '/today')
    expect(r.status).toBe(200)
    const p = r.body as WidgetPayload
    expect(p.proto).toBe(WIDGET_PROTO)
    // b 是昨天的(逾期)—— 既不进 items,也不再单报个数。口径见 main/widget-view.ts 文件头。
    expect(p.items.map((i) => i.id)).toEqual(['a'])
    expect('overdue' in p).toBe(false)
    expect(p.running).toBeNull()
  })

  it('不认的路径 405', async () => {
    expect((await hit('GET', '/whatever')).status).toBe(405)
    expect((await hit('POST', '/today')).status).toBe(405)
  })

  it('查询串不影响路由', async () => {
    expect((await hit('GET', '/today?limit=999')).status).toBe(200)
  })
})

describe('POST /act', () => {
  it('clock-in 落到引擎,并把新快照一起带回来', async () => {
    tasks = [task({ id: 'a', scheduled: at(28, 9, 0) })]
    clocks = []
    const r = await hit('POST', '/act', { body: JSON.stringify({ kind: 'clock-in', taskId: 'a' }) })
    expect(r.status).toBe(200)
    expect(calls.at(-1)).toBe('in:a')
    const body = r.body as { ok: boolean; payload: WidgetPayload }
    expect(body.ok).toBe(true)
    expect(body.payload.items.map((i) => i.id)).toEqual(['a'])
  })

  it('引擎回 null → ok:false + reason,HTTP 仍是 200', async () => {
    tasks = []
    const r = await hit('POST', '/act', { body: JSON.stringify({ kind: 'clock-in', taskId: 'ghost' }) })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: false, reason: 'not-found' })
  })

  it('没在跑的时候 clock-out → no-clock', async () => {
    clocks = []
    const r = await hit('POST', '/act', { body: JSON.stringify({ kind: 'clock-out' }) })
    expect(r.body).toMatchObject({ ok: false, reason: 'no-clock' })
  })

  it('乱来的 body 一个都不落到引擎上', async () => {
    const before = calls.length
    for (const body of ['', 'not json', '[]', 'null', JSON.stringify({ kind: 'rm -rf' })]) {
      const r = await hit('POST', '/act', { body })
      expect(r.status).toBe(200)
      expect(r.body).toMatchObject({ ok: false, reason: 'bad-action' })
    }
    expect(calls.length).toBe(before)
  })

  it('超大 body 直接掐断,不会先读完再拒', async () => {
    const huge = JSON.stringify({ kind: 'clock-in', taskId: 'x'.repeat(64 * 1024) })
    const before = calls.length
    await hit('POST', '/act', { body: huge }).catch(() => {
      /* 连接被 destroy,报 ECONNRESET 是预期的 */
    })
    expect(calls.length).toBe(before)
  })
})

describe('清单一变就推小组件', () => {
  it('合并窗口内的连续变化只推一次', async () => {
    vi.useFakeTimers()
    try {
      poked = 0
      for (const fn of listeners) {
        fn()
        fn()
        fn()
      }
      await vi.advanceTimersByTimeAsync(300)
      expect(poked).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('close 之后不再收变化', async () => {
    const h = await startWidgetBridge({
      snapshot,
      clockIn: () => null,
      clockOut: () => null,
      complete: () => null,
      onChanged: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      poke: () => {
        poked++
      },
      ports: [PORT + 1]
    })
    const n = listeners.size
    h?.close()
    expect(listeners.size).toBe(n - 1)
  })
})
