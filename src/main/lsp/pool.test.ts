// pool 的逻辑**一行都不需要真 server** —— 并发去重、驱逐排序、预算求和全是纯逻辑,
// 所以这里注入假 client,不起任何进程。(真进程那一侧由 client.test.ts 端到端验。)

import { describe, it, expect, vi } from 'vitest'
import { LspPool } from './pool'
import type { LspClient } from './client'
import type { LspServerSpec } from '../../shared/lsp'

const spec = (id: string): LspServerSpec => ({
  id,
  name: id,
  languages: ['x'],
  fileMatch: ['.x'],
  rootMarkers: ['marker'],
  command: { argv: [id] }
})

/** 一个够用的假 client。`rss` 可以是 null —— 那是"量不到",和 0 不是一回事。 */
function fakeClient(opts: { startupMs?: number; rss?: number | null } = {}): LspClient & {
  disposed: boolean
} {
  const c = {
    alive: true,
    pid: 1234,
    startupMs: opts.startupMs ?? 100,
    disposed: false,
    rss: () => Promise.resolve(opts.rss === undefined ? 1000 : opts.rss),
    dispose: vi.fn(async function (this: { disposed: boolean; alive: boolean }) {
      this.disposed = true
      this.alive = false
    })
  }
  return c as unknown as LspClient & { disposed: boolean }
}

describe('acquire 的并发去重', () => {
  it('同一个 (serverId, root) 并发问两次,只起一个进程', async () => {
    let started = 0
    const pool = new LspPool({
      start: async () => {
        started++
        // 握手要时间 —— 正是这段时间里第二个请求会进来。没有 starting 表的话
        // 它查不到活实例,就会再 spawn 一个,而那个进程谁也收不掉。
        await new Promise((r) => setTimeout(r, 50))
        return fakeClient()
      }
    })
    const [a, b] = await Promise.all([
      pool.acquire(spec('ts'), '/r', ['ts']),
      pool.acquire(spec('ts'), '/r', ['ts'])
    ])
    expect(started).toBe(1)
    expect(a).toBe(b)
  })

  it('同一个 server 两个 root ⇒ 两个实例(monorepo 的常态,合并会跳到另一个子包)', async () => {
    let started = 0
    const pool = new LspPool({
      start: async () => {
        started++
        return fakeClient()
      }
    })
    await pool.acquire(spec('ts'), '/a', ['ts'])
    await pool.acquire(spec('ts'), '/b', ['ts'])
    expect(started).toBe(2)
  })

  it('实例崩了之后再 acquire,会起一个新的(不会把死的交出去)', async () => {
    const clients = [fakeClient(), fakeClient()]
    let n = 0
    const pool = new LspPool({ start: async () => clients[n++]! })
    const first = await pool.acquire(spec('ts'), '/r', ['ts'])
    ;(first as unknown as { alive: boolean }).alive = false
    const second = await pool.acquire(spec('ts'), '/r', ['ts'])
    expect(second).not.toBe(first)
    expect(n).toBe(2)
  })
})

describe('内存预算(决策 ⑥:默认不封顶)', () => {
  it('budgetBytes 默认是 null,再多实例也一个都不关', async () => {
    const pool = new LspPool({ start: async () => fakeClient({ rss: 999_999_999 }) })
    expect(pool.budgetBytes).toBeNull()
    await pool.acquire(spec('a'), '/a', ['a'])
    await pool.acquire(spec('b'), '/b', ['b'])
    await pool.sample()
    expect(await pool.evictIfOverBudget()).toEqual([])
  })

  it('totalRss 是求和,不是计数', async () => {
    const pool = new LspPool({ start: async () => fakeClient({ rss: 2_000 }) })
    await pool.acquire(spec('a'), '/a', ['a'])
    await pool.acquire(spec('b'), '/b', ['b'])
    await pool.sample()
    expect(pool.totalRss()).toBe(4_000)
  })

  it('量不到(null)时保留上一次读数,不能当成 0', async () => {
    let rss: number | null = 5_000
    const client = {
      alive: true,
      pid: 1,
      startupMs: 10,
      rss: () => Promise.resolve(rss),
      dispose: vi.fn()
    } as unknown as LspClient
    const pool = new LspPool({ start: async () => client })
    await pool.acquire(spec('a'), '/a', ['a'])
    await pool.sample()
    expect(pool.totalRss()).toBe(5_000)

    // 量不到了(进程刚没 / ps 失败)。
    rss = null
    await pool.sample()
    // ⚠️ 这里的分辨力:把 null 当成 0 的实现会让 totalRss 掉到 0,于是预算
    //    **永远到不了上限**,封顶静默失效。保留上一次读数才是诚实的。
    expect(pool.totalRss()).toBe(5_000)
  })

  it('peakRss 记的是峰值,不会被后来变小的读数冲掉(观察期要的就是它)', async () => {
    let rss = 5_000
    const client = {
      alive: true,
      pid: 1,
      startupMs: 10,
      rss: () => Promise.resolve(rss),
      dispose: vi.fn()
    } as unknown as LspClient
    const pool = new LspPool({ start: async () => client })
    await pool.acquire(spec('a'), '/a', ['a'])
    await pool.sample()
    rss = 1_000
    await pool.sample()
    expect(pool.snapshot('a')[0]!.peakRss).toBe(5_000)
    expect(pool.snapshot('a')[0]!.rss).toBe(1_000)
  })

  it('超了预算就按顺序关,关到不超为止', async () => {
    const made: Array<LspClient & { disposed: boolean }> = []
    const pool = new LspPool({
      start: async () => {
        const c = fakeClient({ rss: 1_000 })
        made.push(c)
        return c
      }
    })
    for (const id of ['a', 'b', 'c']) await pool.acquire(spec(id), `/${id}`, [id])
    pool.budgetBytes = 2_500
    const killed = await pool.evictIfOverBudget()
    // 3000 > 2500 ⇒ 关一个就够了。
    expect(killed).toHaveLength(1)
    expect(made.filter((c) => c.disposed)).toHaveLength(1)
  })

  it('只剩一个的时候不关 —— 关了预算也未必够,代价却是必然一次冷启动', async () => {
    const pool = new LspPool({ start: async () => fakeClient({ rss: 10_000 }) })
    await pool.acquire(spec('a'), '/a', ['a'])
    pool.budgetBytes = 1
    expect(await pool.evictIfOverBudget()).toEqual([])
  })
})

describe('驱逐顺序(§8.2 防颠簸)', () => {
  it('冷启动便宜的先走,最后才看 LRU', async () => {
    const byId: Record<string, LspClient> = {
      cheap: fakeClient({ startupMs: 50 }),
      pricey: fakeClient({ startupMs: 9_000 })
    }
    const pool = new LspPool({ start: async (o) => byId[o.spec.id]! })
    // 故意让贵的那个先起、后用 —— 纯 LRU 会先关 cheap 之外的那个,
    // 这条就是要证明 startupMs 排在 LRU 前面。
    await pool.acquire(spec('pricey'), '/p', ['p'])
    await pool.acquire(spec('cheap'), '/c', ['c'])
    expect(pool.evictionOrder().map((e) => e.serverId)).toEqual(['cheap', 'pricey'])
  })

  it('知道哪些 root 活跃时,不活跃的排前面', async () => {
    const byId: Record<string, LspClient> = {
      // 注意:不活跃的那个**冷启动更贵**。它仍然要排前面,
      // 说明第一档确实压过了第二档,而不是碰巧同向。
      idle: fakeClient({ startupMs: 9_000 }),
      active: fakeClient({ startupMs: 50 })
    }
    const pool = new LspPool({ start: async (o) => byId[o.spec.id]! })
    await pool.acquire(spec('idle'), '/idle', ['i'])
    await pool.acquire(spec('active'), '/active', ['a'])
    pool.setActiveRoots(['/active'])
    expect(pool.evictionOrder().map((e) => e.serverId)).toEqual(['idle', 'active'])
  })

  it('不知道哪些 root 活跃时(P0 的状态)这一档**弃权**,不能把所有实例都判成可杀', async () => {
    const byId: Record<string, LspClient> = {
      cheap: fakeClient({ startupMs: 50 }),
      pricey: fakeClient({ startupMs: 9_000 })
    }
    const pool = new LspPool({ start: async (o) => byId[o.spec.id]! })
    await pool.acquire(spec('pricey'), '/p', ['p'])
    await pool.acquire(spec('cheap'), '/c', ['c'])
    // activeRoots 没设过 = 空集。
    //
    // ⚠️ 这条断言的分辨力在于:如果空集被当成"一个 root 都不活跃",第一档会给
    //    两个实例打一样的分 —— 顺序**恰好也是** cheap 在前,断言照样过。
    //    所以下面还要再验一次"设了之后顺序会变",两条合起来才证明弃权语义是对的。
    expect(pool.evictionOrder().map((e) => e.serverId)).toEqual(['cheap', 'pricey'])
    pool.setActiveRoots(['/c'])
    // 设了之后 cheap 变成活跃的 ⇒ 它该排到后面。顺序变了,说明第一档真的参与了排序。
    expect(pool.evictionOrder().map((e) => e.serverId)).toEqual(['pricey', 'cheap'])
  })
})

describe('关闭', () => {
  it('disposeAll 把所有实例都关掉', async () => {
    const made: Array<LspClient & { disposed: boolean }> = []
    const pool = new LspPool({
      start: async () => {
        const c = fakeClient()
        made.push(c)
        return c
      }
    })
    await pool.acquire(spec('a'), '/a', ['a'])
    await pool.acquire(spec('b'), '/b', ['b'])
    await pool.disposeAll()
    expect(made.every((c) => c.disposed)).toBe(true)
    expect(pool.snapshot('a')).toEqual([])
  })
})
