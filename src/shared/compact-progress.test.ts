import { describe, expect, it } from 'vitest'
import {
  advanceCompactPeak,
  COMPACT_PROGRESS_CAP,
  compactProgressPct,
  DEFAULT_COMPACT_ETA_MS,
  ETA_MAX_MS,
  ETA_MIN_MS,
  etaFromSamples,
  NO_COMPACT_PEAK
} from './compact-progress'

describe('compactProgressPct', () => {
  it('从 0 开始', () => {
    expect(compactProgressPct(0)).toBe(0)
  })

  // ★ 这一条是这个文件的正题(2026-08-19):曲线必须在**期望耗时**那一刻读到 90%。
  //   老曲线(照抄 CLI 的 τ=90)在本机实测的 p50=149s 处只读到 81%、p25=123s 处 75% ——
  //   用户看到的「爬到 76% 就一下子完事」就是这个。这条红了说明落点又跑偏了,得重新量。
  it('期望耗时那一刻读到 90%(不是 76%)', () => {
    expect(compactProgressPct(DEFAULT_COMPACT_ETA_MS)).toBe(90)
    expect(compactProgressPct(60_000, 60_000)).toBe(90)
    expect(compactProgressPct(300_000, 300_000)).toBe(90)
  })

  // 膝盖之前的形状(默认 eta=150s)。钉住这几个点 = 钉住"一直在动、越来越慢"这个读感:
  // 改 CURVE_K 会让它们一起红,而那正是需要有人重新决定的时候。
  it('膝盖之前减速地爬', () => {
    expect(compactProgressPct(30_000)).toBe(36)
    expect(compactProgressPct(75_000)).toBe(68)
    expect(compactProgressPct(123_000)).toBe(85) // 实测 p25
  })

  it('超过期望耗时之后接长尾:慢慢爬,封顶 95', () => {
    expect(compactProgressPct(210_000)).toBe(93) // 实测 p90,超了 60s
    expect(compactProgressPct(10 * 60_000)).toBe(COMPACT_PROGRESS_CAP)
    expect(compactProgressPct(Number.MAX_SAFE_INTEGER)).toBe(COMPACT_PROGRESS_CAP)
  })

  it('单调不回退(跨膝盖也不能有台阶)', () => {
    for (const eta of [DEFAULT_COMPACT_ETA_MS, 45_000, 400_000]) {
      let prev = -1
      for (let ms = 0; ms <= 900_000; ms += 500) {
        const pct = compactProgressPct(ms, eta)
        expect(pct).toBeGreaterThanOrEqual(prev)
        prev = pct
      }
    }
  })

  // 系统时钟被调回去时 `Date.now() - startedAt` 会是负的;一根倒着走的条子比停着更像坏了。
  it('负数 / NaN 一律当 0', () => {
    expect(compactProgressPct(-5_000)).toBe(0)
    expect(compactProgressPct(Number.NaN)).toBe(0)
  })

  // eta 是从事件里带过来的(main 学到的),所以它也是"渲染层拿到的外部数据"——脏值不能让条子发疯。
  it('eta 脏了(0 / 负 / NaN)退回默认值,不发疯', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(compactProgressPct(DEFAULT_COMPACT_ETA_MS, bad)).toBe(90)
    }
  })
})

describe('etaFromSamples', () => {
  it('没样本 → 默认值(= 实测 p50)', () => {
    expect(etaFromSamples([])).toBe(DEFAULT_COMPACT_ETA_MS)
    expect(etaFromSamples([Number.NaN, 0, -3])).toBe(DEFAULT_COMPACT_ETA_MS)
  })

  it('取中位数,不是均值 —— 一次 800 秒不该把曲线带跑', () => {
    expect(etaFromSamples([120_000, 130_000, 140_000, 150_000, 800_000])).toBe(140_000)
    expect(etaFromSamples([100_000, 200_000])).toBe(150_000)
  })

  it('只看最近 10 次(换模型 / 换 compactWindow 之后要跟得上)', () => {
    // 前 5 个很慢,后 10 个很快:中位数必须落在快的那一批里。
    const s = [...Array(5).fill(400_000), ...Array(10).fill(70_000)]
    expect(etaFromSamples(s)).toBe(70_000)
  })

  it('夹在区间里', () => {
    expect(etaFromSamples([1_000])).toBe(ETA_MIN_MS)
    expect(etaFromSamples([99 * 60_000])).toBe(ETA_MAX_MS)
  })
})

describe('advanceCompactPeak', () => {
  const T = 1_700_000_000_000

  it('没在整理 → 空峰值,而且是同一个对象(不制造新引用)', () => {
    expect(advanceCompactPeak(NO_COMPACT_PEAK, null, T)).toBe(NO_COMPACT_PEAK)
    expect(advanceCompactPeak(NO_COMPACT_PEAK, undefined, T)).toBe(NO_COMPACT_PEAK)
    expect(advanceCompactPeak({ since: T, pct: 42 }, null, T)).toEqual(NO_COMPACT_PEAK)
  })

  it('正常往前爬', () => {
    let p = advanceCompactPeak(NO_COMPACT_PEAK, T, T)
    expect(p.pct).toBe(0)
    p = advanceCompactPeak(p, T, T + 30_000)
    expect(p.pct).toBe(36)
    p = advanceCompactPeak(p, T, T + DEFAULT_COMPACT_ETA_MS)
    expect(p.pct).toBe(90)
  })

  it('eta 传下去了(同一时刻、不同 eta,读数不同)', () => {
    expect(advanceCompactPeak(NO_COMPACT_PEAK, T, T + 60_000, 60_000).pct).toBe(90)
    expect(advanceCompactPeak(NO_COMPACT_PEAK, T, T + 60_000, 300_000).pct).toBe(36)
  })

  // 棘轮的正题:时钟被回拨。`now` 往回跳 60 秒,读数必须停在原地而不是退回去。
  it('时钟回拨 → 停在原地,不回退', () => {
    const p = advanceCompactPeak({ since: T, pct: 63 }, T, T + 30_000)
    expect(p.pct).toBe(63)
  })

  // ★ 这条只在切标签时走到:StatusBar 是复用的同一个组件实例,since 会从上一次整理的时刻
  //   **直接跳到**这一次的、中间不经过空值。只记 pct 的裸棘轮会把 90% 顶给刚开始的这一次。
  it('换了一次整理(since 变了)→ 峰值归零,不把上一次的读数带过来', () => {
    const stale = { since: T, pct: 90 }
    const p = advanceCompactPeak(stale, T + 500_000, T + 500_000 + 3_000)
    expect(p.since).toBe(T + 500_000)
    expect(p.pct).toBe(4)
  })

  it('读数没长进就不换对象 —— 每 500ms 一 tick,不该每 tick 都造垃圾', () => {
    const p = advanceCompactPeak(NO_COMPACT_PEAK, T, T + 30_000)
    expect(advanceCompactPeak(p, T, T + 30_100)).toBe(p)
  })
})
