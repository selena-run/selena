// `vite-build.mjs` 的**堆上限决策**。
//
// 这支测试要防的坏事只有一件:**闸拦错对象**。两个方向都坏,而且坏法不对称 ——
//   · 下限给低了 → 构建跑到一半 SIGABRT(V8 有话说,看得懂,浪费几十秒)
//   · 下限给高了 → 一趟峰值 1137MB 的 electron 被一道为 vendor 设的 2560 闸拦在门外,
//                  报的还是"内存不够",于是人去查内存,而答案是"闸的刻度不对"。
//                  2026-10-22 实测被拦三次(avail 4254/4257/4254)才发现。
//
// 所以下面最重要的那条是 `★★ 同一个 avail 下,electron 放行而 vendor 拦下` —— 它是
// 分档这件事**唯一**的理由,也是唯一一条在"把 floorMb 改回一个全局常量"时会红的断言。
//
// 只测纯函数 `planHeap`(吃一个 availMb 数字),不读真实的 /proc/meminfo —— 真机的可用
// 内存跟着别的会话的负载走,拿它当夹具的话断言只能写成同义反复,顺带还会间歇性假红。
import { describe, expect, it } from 'vitest'
import { TARGETS, planHeap } from './vite-build.mjs'

/** 实测被拦那三次里的一次。budget = floor(4254 × 0.6) = 2552 —— 比 vendor 的 2560 差 8MB。 */
const AVAIL_THAT_BLOCKED = 4254

describe('planHeap · 分档下限', () => {
  it('★★ 同一个 avail 下,electron 放行而 vendor 拦下 —— 分档的全部意义', () => {
    const el = planHeap({ target: 'electron', availMb: AVAIL_THAT_BLOCKED })
    const ve = planHeap({ target: 'vendor', availMb: AVAIL_THAT_BLOCKED })
    expect(el.blocked, 'electron 峰值实测 1137MB,不该被一道为 vendor 设的闸拦下').toBe(false)
    expect(ve.blocked, 'vendor 的 1792 档实测会炸,这个 avail 下就该拦').toBe(true)
  })

  it('★ 四个 target 的下限不是同一个数 —— 退回全局常量就在这儿红', () => {
    const floors = Object.keys(TARGETS).map((t) => planHeap({ target: t, availMb: 8192 }).floorMb)
    expect(new Set(floors).size, `分档没了,四个 target 都是 ${floors[0]}MB`).toBeGreaterThan(1)
  })

  it('★ 每个 target 都显式给了 floorMb —— 漏一个就是 undefined → NaN,闸静默失效', () => {
    for (const [name, t] of Object.entries(TARGETS)) {
      expect(typeof t.floorMb, `${name} 没有 floorMb`).toBe('number')
      expect(t.floorMb, `${name} 的 floorMb 不是个正数`).toBeGreaterThan(0)
    }
  })

  it('vendor 是全场最高的那一档 —— 它是唯一有"1792 炸 / 2048 过"实测背书的', () => {
    const others = Object.keys(TARGETS)
      .filter((t) => t !== 'vendor')
      .map((t) => TARGETS[t].floorMb)
    expect(TARGETS.vendor.floorMb).toBeGreaterThan(Math.max(...others))
  })
})

describe('planHeap · 堆上限怎么算', () => {
  it('内存宽裕时取 available 的 60%', () => {
    expect(planHeap({ target: 'electron', availMb: 5000 }).heapMb).toBe(3000)
  })

  it('★ 封顶 4096 —— 再大的机器也不多给(堆外那部分才是 OOM 的真凶)', () => {
    expect(planHeap({ target: 'vendor', availMb: 64 * 1024 }).heapMb).toBe(4096)
  })

  it('★ 紧张时不会偷偷给一个比下限还小的堆 —— 要么顶到下限,要么 blocked', () => {
    const r = planHeap({ target: 'vendor', availMb: 1000 })
    expect(r.heapMb, '给了个比下限小的堆,那就是注定 SIGABRT 还不说话').toBe(r.floorMb)
    expect(r.blocked, '这么点内存必须拦下').toBe(true)
  })
})

describe('planHeap · SELENA_BUILD_HEAP_MB 后门', () => {
  it('★★ 给了 override 就不拦 —— 拦了它就不是后门了', () => {
    const r = planHeap({ target: 'vendor', availMb: 1000, envHeapMb: '2560' })
    expect(r.blocked).toBe(false)
    expect(r.heapMb).toBe(2560)
  })

  it('★ override 比下限小也照给 —— "算你说了算",不替他兜底', () => {
    expect(planHeap({ target: 'vendor', availMb: 8192, envHeapMb: '512' }).heapMb).toBe(512)
  })

  it('★ override 也不受 4096 封顶管 —— 大机器上手动顶高是正当用法', () => {
    expect(planHeap({ target: 'vendor', availMb: 64 * 1024, envHeapMb: '8192' }).heapMb).toBe(8192)
  })

  it('空串 / 非数字当没给 —— 不能变成 NaN 堆', () => {
    for (const bad of ['', '  ', 'abc', undefined]) {
      const r = planHeap({ target: 'electron', availMb: 5000, envHeapMb: bad })
      expect(Number.isFinite(r.heapMb), `envHeapMb=${JSON.stringify(bad)} 算出了 ${r.heapMb}`).toBe(true)
      expect(r.heapMb).toBe(3000)
    }
  })
})
