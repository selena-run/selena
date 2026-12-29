// 事件环 —— 断线重连补上错过的那一段。
//
// 这里每一条都对着一种真会犯的错:补重了(applyEvent 不幂等,会多出卡片)、补漏了却不说
// (最坏的失效:界面看着完整,其实中间少了一整轮)、首连就把半截尾巴当历史铺出来。

import { describe, it, expect } from 'vitest'
import { EventRing } from './event-ring'

function fill(r: EventRing, n: number, channel = 'agent:event'): void {
  for (let i = 0; i < n; i++) r.push(channel, { i })
}

describe('序号', () => {
  it('从 1 开始、单调递增,且 push 回的就是那个号', () => {
    const r = new EventRing(10)
    expect(r.push('a', 1)).toBe(1)
    expect(r.push('a', 2)).toBe(2)
    expect(r.latest()).toBe(2)
  })

  // ★ 全进程一个计数器 —— 断线重连只用记一个数,不用每个 runId 各记一个
  it('不同通道共用同一个计数器', () => {
    const r = new EventRing(10)
    r.push('agent:event', {})
    expect(r.push('tasks:event', {})).toBe(2)
  })
})

describe('续传', () => {
  it('补的是游标之后那些,一条不多一条不少', () => {
    const r = new EventRing(10)
    fill(r, 5)
    const b = r.since(3)
    expect(b.entries.map((e) => e.seq)).toEqual([4, 5])
    expect(b.latest).toBe(5)
    expect(b.gap).toBe(false)
  })

  // ★ applyEvent **不幂等**(重放一条 tool start 会多一张卡),所以"多补一点保险"是错的
  it('游标就是最新时,一条都不补', () => {
    const r = new EventRing(10)
    fill(r, 5)
    expect(r.since(5).entries).toEqual([])
    expect(r.since(99).entries).toEqual([]) // 游标比我们还新(不该发生)也别乱补
  })

  // ★ 游标 0 就是"从头补",**不是**「首连不铺历史」。那条规则属于 remote-server 的 hello
  //   (它是远程客户端的产品规则),而不是环的性质 —— 混进来的话,"落盘发生在第一条事件
  //   之前"时水位线就是 0,窗口补齐那条路会被它整段吃掉。
  it('游标 0 = 从头补,不特判', () => {
    const r = new EventRing(10)
    fill(r, 3)
    expect(r.since(0).entries.map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('按通道筛(手机只要它看得懂的那几种)', () => {
    const r = new EventRing(10)
    r.push('agent:event', {})
    r.push('tasks:event', {})
    r.push('agent:event', {})
    expect(r.since(1, new Set(['agent:event'])).entries.map((e) => e.seq)).toEqual([3])
    expect(r.since(0, new Set(['tasks:event'])).entries.map((e) => e.seq)).toEqual([2])
  })
})

describe('够不到游标时必须说出来', () => {
  // ★ 这条是整个文件里最值钱的:少画几条卡没人会发现,而"以为看到了全部"最坏。
  it('那一段已经被挤出环了 → gap 为真', () => {
    const r = new EventRing(5)
    fill(r, 20) // 只剩 seq 16..20
    const b = r.since(3)
    expect(b.gap).toBe(true)
    expect(b.entries.map((e) => e.seq)).toEqual([16, 17, 18, 19, 20])
  })

  it('刚好接得上(游标 = 环里最老的前一条)→ 不算断', () => {
    const r = new EventRing(5)
    fill(r, 20)
    expect(r.since(15).gap).toBe(false)
    expect(r.since(14).gap).toBe(true)
  })

  it('环还没满 → 任何游标都接得上', () => {
    const r = new EventRing(100)
    fill(r, 10)
    expect(r.since(1).gap).toBe(false)
  })
})

describe('容量', () => {
  it('超了就丢最老的,不无限涨', () => {
    const r = new EventRing(50)
    fill(r, 500)
    const b = r.since(1)
    expect(b.entries).toHaveLength(50)
    expect(b.latest).toBe(500)
  })
})

// ── 环形缓冲的边界(2026-10-30 从 push+splice 换成定长环之后补的)──────────────
//
// 换实现时最容易错的三处:刚好满(写指针还没绕回来)、溢出(最老的指针要跟着挪)、
// 绕了好几圈之后(下标取模)。语义要和上面那些用例完全一致 —— 序号、gap、顺序、按通道筛。
describe('环形缓冲边界', () => {
  it('刚好满:一条都没丢,游标 0 接得上', () => {
    const r = new EventRing(5)
    fill(r, 5)
    const b = r.since(0)
    expect(b.entries.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5])
    expect(b.gap).toBe(false)
    expect(b.latest).toBe(5)
  })

  it('溢出一条:最老的那条被挤掉,游标 0 断了、游标 1 刚好接上', () => {
    const r = new EventRing(5)
    fill(r, 6)
    const b0 = r.since(0)
    expect(b0.entries.map((e) => e.seq)).toEqual([2, 3, 4, 5, 6])
    expect(b0.gap).toBe(true)
    const b1 = r.since(1)
    expect(b1.entries.map((e) => e.seq)).toEqual([2, 3, 4, 5, 6])
    expect(b1.gap).toBe(false)
  })

  it('游标落在已淘汰区:gap 为真,回的是环里现存的全部,顺序从老到新', () => {
    const r = new EventRing(5)
    fill(r, 23) // 绕了 4 圈多,只剩 19..23,而且最老那条不在下标 0
    for (const after of [0, 1, 10, 17]) {
      const b = r.since(after)
      expect(b.gap).toBe(true)
      expect(b.entries.map((e) => e.seq)).toEqual([19, 20, 21, 22, 23])
    }
    expect(r.since(18).gap).toBe(false)
    expect(r.since(18).entries.map((e) => e.seq)).toEqual([19, 20, 21, 22, 23])
    expect(r.since(21).entries.map((e) => e.seq)).toEqual([22, 23])
  })

  it('绕圈之后按通道筛,顺序不乱', () => {
    const r = new EventRing(4)
    for (let i = 1; i <= 11; i++) r.push(i % 2 ? 'agent:event' : 'tasks:event', { i })
    // 环里是 8..11:8 tasks, 9 agent, 10 tasks, 11 agent
    expect(r.since(7, new Set(['agent:event'])).entries.map((e) => e.seq)).toEqual([9, 11])
    expect(r.since(8, new Set(['tasks:event'])).entries.map((e) => e.seq)).toEqual([10])
    expect(r.since(0, new Set(['tasks:event'])).gap).toBe(true)
  })

  it('游标带小数 / 负数 / NaN(手机报上来的,不可信)—— 和「seq > after」语义一致,不炸', () => {
    const r = new EventRing(5)
    fill(r, 8) // 环里 4..8
    expect(r.since(5.5).entries.map((e) => e.seq)).toEqual([6, 7, 8])
    expect(r.since(-3).entries.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8])
    expect(r.since(-3).gap).toBe(true)
    expect(r.since(NaN).entries).toEqual([])
  })

  it('reset 之后从头来,不残留上一轮的条目', () => {
    const r = new EventRing(3)
    fill(r, 7)
    r.reset()
    expect(r.since(0)).toEqual({ entries: [], latest: 0, gap: false })
    fill(r, 2)
    expect(r.since(0).entries.map((e) => e.seq)).toEqual([1, 2])
    expect(r.since(0).gap).toBe(false)
  })

  // ★ 换实现的理由本身:push 的代价不随容量涨。原先满环后每条 push 都要 splice 掉头一个,
  //   代价正比于容量 —— 容量放大 500 倍,同样条数的 push 就慢几百倍。这里比的是**比值**
  //   不是绝对耗时,机器快慢两边一起消掉;阈值 10 倍离 O(1) 的 ~1 倍和 O(cap) 的几百倍都远。
  //   两边交替各量几遍取最快的:单次只有一两毫秒,撞上一次垃圾回收比值就能冲过 10。
  it('push 的代价与容量无关(O(1) 淘汰)', () => {
    const N = 200_000
    const time = (cap: number): number => {
      const r = new EventRing(cap)
      fill(r, cap) // 先填满,之后每一条都是"挤掉最老的"那条路
      const t0 = performance.now()
      for (let i = 0; i < N; i++) r.push('agent:event', i)
      return performance.now() - t0
    }
    time(100) // 预热 JIT
    let small = Infinity
    let big = Infinity
    for (let i = 0; i < 5; i++) {
      small = Math.min(small, time(100))
      big = Math.min(big, time(50_000))
    }
    expect(big / Math.max(small, 1)).toBeLessThan(10)
  })
})
