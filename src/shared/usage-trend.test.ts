import { describe, expect, it } from 'vitest'
import type { AccountUsage } from './agent'
import {
  paceAt,
  parseWeekTrend,
  recordWeekSample,
  TREND_HOLE_MS,
  trendVerdict,
  WEEK_MS,
  isAuthoritativeUsage,
  weekTrendView,
  type WeekTrend
} from './usage-trend'

const H = 3600_000
const RESET = Date.UTC(2026, 10, 21, 13, 0) // 11-21 21:00 +08
const START = RESET - WEEK_MS

const snap = (u: number, resetsAt: number | null = RESET, over: Partial<AccountUsage> = {}): AccountUsage => ({
  available: true,
  subscriptionType: 'team',
  windows: [
    { key: 'five_hour', label: 'Session · 5 小时', utilization: 10, resetsAt: new Date(RESET - 2 * 24 * H).toISOString() },
    { key: 'seven_day', label: 'Weekly · 7 天', utilization: u, resetsAt: resetsAt == null ? null : new Date(resetsAt).toISOString() }
  ],
  ...over
})

/** 依次喂一串 [距周期起点几小时, 值]。 */
function feed(pairs: Array<[number, number]>, start: WeekTrend | null = null, reset = RESET): WeekTrend | null {
  let t = start
  for (const [h, u] of pairs) t = recordWeekSample(t, snap(u, reset), reset - WEEK_MS + h * H)
  return t
}

describe('recordWeekSample', () => {
  it('同一个值连着看到 —— 合成一段,不管中间隔多久', () => {
    // 隔了 10 小时(一夜没开)但值没变:单调性保证中间也是 20,不是缺口。
    const t = feed([
      [10, 20],
      [10.1, 20],
      [20, 20]
    ])
    expect(t?.runs).toEqual([{ t0: START + 10 * H, t1: START + 20 * H, u: 20 }])
  })

  it('值变了就开新的一段', () => {
    const t = feed([
      [10, 20],
      [11, 21]
    ])
    expect(t?.runs.map((r) => r.u)).toEqual([20, 21])
  })

  it('没变化时返回同一个引用 —— 调用方靠它决定要不要写盘', () => {
    const t = feed([[10, 20]])
    expect(recordWeekSample(t, snap(20), START + 10 * H)).toBe(t)
    expect(recordWeekSample(t, null, START + 11 * H)).toBe(t)
    expect(recordWeekSample(t, snap(20, null), START + 11 * H)).toBe(t)
    expect(recordWeekSample(t, snap(20, RESET, { available: false }), START + 11 * H)).toBe(t)
  })

  it('同一代里值变小 —— 那是一份旧快照,不收', () => {
    const t = feed([
      [10, 30],
      [11, 28]
    ])
    expect(t?.runs).toEqual([{ t0: START + 10 * H, t1: START + 10 * H, u: 30 }])
  })

  it('resetsAt 的秒级抖动不算换代', () => {
    let t = feed([[10, 30]])
    t = recordWeekSample(t, snap(31, RESET + 800), START + 11 * H)
    expect(t?.resetsAt).toBe(RESET)
    expect(t?.runs.map((r) => r.u)).toEqual([30, 31])
  })

  it('换代(重置了)—— 权威快照说的:丢掉旧周期,从新的一笔开始', () => {
    const next = RESET + WEEK_MS
    let t = feed([[150, 90]])
    t = recordWeekSample(t, snap(2, next), RESET + H, { authoritative: true })
    expect(t).toEqual({ v: 1, resetsAt: next, runs: [{ t0: RESET + H, t1: RESET + H, u: 2 }] })
  })

  it('还一笔都没记 —— 会话答的也收,没有可冲掉的东西', () => {
    expect(recordWeekSample(null, snap(5), START + 10 * H)).toEqual({
      v: 1,
      resetsAt: RESET,
      runs: [{ t0: START + 10 * H, t1: START + 10 * H, u: 5 }]
    })
  })

  it('比手上这代更早的一份(会话答的)—— 旧快照,不能把新周期冲掉', () => {
    const t = feed([[10, 5]])
    expect(recordWeekSample(t, snap(90, RESET - WEEK_MS), START + 11 * H)).toBe(t)
  })

  it('★ 会话答的 resetsAt 更晚 —— 不换代(Fable 会话的 seven_day 是 Fable 那格,重置时刻可能和 All models 不同)', () => {
    const t = feed([[10, 40]])
    expect(recordWeekSample(t, snap(3, RESET + 3 * 24 * H), START + 11 * H)).toBe(t)
    // 同一代里照常续:换代那份被拒不影响后面的。
    expect(recordWeekSample(t, snap(41), START + 12 * H)?.runs.map((r) => r.u)).toEqual([40, 41])
  })

  it('★ 权威快照把重置时刻往前挪(服务端改了周期锚点)—— 另起一代,图接着画', () => {
    // 2026-12-09 现场:resets_at 从 12-12 12:00Z 提前到 12-10 19:00Z,直取一份份被当旧快照扔掉,
    // 图一直停在「还没采到本周期的数据」。
    const moved = RESET - 2 * 24 * H - 17 * H
    const now = START + 100 * H
    const t = feed([[90, 40]])
    const auth = snap(85.4, moved, { fetchedAt: now })
    const next = recordWeekSample(t, auth, now, { authoritative: isAuthoritativeUsage(auth) })
    expect(next).toEqual({ v: 1, resetsAt: moved, runs: [{ t0: now, t1: now, u: 85.4 }] })
    expect(weekTrendView(next, auth)?.last).toEqual({ t: now, u: 85.4 })
    // 同一份要是会话答的(不带 fetchedAt),照旧当旧快照拒收。
    expect(recordWeekSample(t, snap(85.4, moved), now, { authoritative: false })).toBe(t)
  })

  it('掉不到 1 个点 = 取整口径不同(100 是 99.1 向上取整来的),不是重置券 —— 延长上一段,spent 不动', () => {
    let t = feed([
      [100, 90],
      [110, 100]
    ])
    t = recordWeekSample(t, snap(99.1), START + 111 * H, { authoritative: true })
    expect(t?.runs).toEqual([
      { t0: START + 100 * H, t1: START + 100 * H, u: 90 },
      { t0: START + 110 * H, t1: START + 111 * H, u: 100 }
    ])
    expect(weekTrendView(t, snap(99.1))!.spent).toBe(0)
    // 之后真值追上来 / 超过,照常开新段。
    t = recordWeekSample(t, snap(100), START + 112 * H)
    expect(t?.runs.map((r) => r.u)).toEqual([90, 100])
  })

  it('一位小数的值照常逐段记', () => {
    const t = feed([
      [10, 20.3],
      [11, 20.4]
    ])
    expect(t?.runs.map((r) => r.u)).toEqual([20.3, 20.4])
  })

  it('重置券:同一代里掉下去、调用方说是重置 —— 照收,之后照常往上涨', () => {
    let t = feed([
      [100, 90],
      [110, 100]
    ])
    t = recordWeekSample(t, snap(6), START + 120 * H, { authoritative: true })
    expect(t?.runs.map((r) => r.u)).toEqual([90, 100, 6])
    t = recordWeekSample(t, snap(7), START + 121 * H)
    expect(t?.runs.map((r) => r.u)).toEqual([90, 100, 6, 7])
  })

  it('旧版落盘带 rebasedAt 的记录照样读得回来', () => {
    const t = feed([[110, 100]])!
    expect(parseWeekTrend({ ...t, rebasedAt: START + 120 * H })?.runs).toEqual(t.runs)
  })
})

describe('isAuthoritativeUsage', () => {
  it('主进程直取的权威快照(带 fetchedAt)—— 比图上低就是重置', () => {
    expect(isAuthoritativeUsage(snap(19, RESET, { fetchedAt: START + 120 * H }))).toBe(true)
  })

  it('会话答的(没有 fetchedAt)一律不认 —— 2026-12-02 那份冻住的 91% 就是这种', () => {
    expect(isAuthoritativeUsage(snap(91))).toBe(false)
  })
})

describe('weekTrendView', () => {
  it('起点是已知的 0%;开始记录前那段是 pre 缺口', () => {
    const v = weekTrendView(
      feed([
        [40, 25],
        [40.1, 26]
      ]),
      snap(26)
    )!
    expect(v.runs[0]).toEqual({ t0: START, t1: START, u: 0 })
    expect(v.holes).toEqual([{ t0: START, t1: START + 40 * H, u0: 0, u1: 25, kind: 'pre' }])
    expect(v.last).toEqual({ t: START + 40.1 * H, u: 26 })
  })

  it('第一笔就是 0% —— 起点到它之间是平的,不是缺口', () => {
    const v = weekTrendView(
      feed([
        [5, 0],
        [30, 0],
        [30.1, 3]
      ]),
      snap(3)
    )!
    expect(v.holes).toEqual([])
    expect(v.runs).toEqual([
      { t0: START, t1: START + 30 * H, u: 0 },
      { t0: START + 30.1 * H, t1: START + 30.1 * H, u: 3 }
    ])
  })

  it('值变了、而且隔得太远 —— mid 缺口;隔得近就是正常的一步', () => {
    const near = TREND_HOLE_MS / H / 2
    const v = weekTrendView(
      feed([
        [0.1, 1],
        [10, 1],
        [10 + near, 2],
        [20, 9]
      ]),
      snap(9)
    )!
    expect(v.holes.map((h) => [h.kind, h.u0, h.u1])).toEqual([['mid', 2, 9]])
  })

  it('周期起点之后马上记到的第一笔(< 缺口阈值)不算 pre 缺口', () => {
    const v = weekTrendView(feed([[0.1, 1]]), snap(1))!
    expect(v.holes).toEqual([])
  })

  it('记录和当前窗口不是同一代 —— 不画(上一周期的线配这一周期的横轴是错的)', () => {
    const t = feed([[10, 20]])
    expect(weekTrendView(t, snap(1, RESET + WEEK_MS))).toBeNull()
    expect(weekTrendView(t, null)).toBeNull()
    expect(weekTrendView(null, snap(1))).toBeNull()
  })
})

describe('trendVerdict', () => {
  const view = (h: number, u: number) => weekTrendView(feed([[h, u]]), snap(u))!

  it('周期开头不到一天 —— 不下结论', () => {
    expect(trendVerdict(view(5, 8))).toEqual({ kind: 'early' })
  })

  it('匀速以下 —— 给出重置时的预计值', () => {
    // 84h(一半)用了 40% → 重置时 80%
    const r = trendVerdict(view(84, 40))
    expect(r.kind).toBe('ok')
    expect(r.kind === 'ok' && r.atReset).toBeCloseTo(80)
  })

  it('烧太快 —— 给出撞满的时刻', () => {
    // 84h 用了 70% → 100% 在 120h
    const r = trendVerdict(view(84, 70))
    expect(r).toEqual({ kind: 'hit', hitAt: START + 120 * H })
  })

  it('已经满了', () => {
    expect(trendVerdict(view(100, 100))).toEqual({ kind: 'full' })
  })

  it('用过重置券 —— 不再报「已经用满」,券后马上就有预计,券前烧掉的也算进速度', () => {
    // 2026-12-02 现场的形状:周期第 ~113h 用满,券后 ~115h 看到 21%。
    let t = feed([[100, 100]])
    t = recordWeekSample(t, snap(19), START + 114 * H, { authoritative: true })
    const v = weekTrendView(recordWeekSample(t, snap(21), START + 115 * H), snap(21))!
    expect(v.spent).toBe(100)
    // 115h 烧了 121 → 剩下 79 要 ≈ 75h,周期还剩 53h → 不会撞满,重置时 ≈ 21 + 121/115·53
    const r = trendVerdict(v)
    expect(r.kind).toBe('ok')
    expect(r.kind === 'ok' && r.atReset).toBeCloseTo(21 + (121 / 115) * 53)
  })

  it('券后烧得比券前还快 —— 报撞满的时刻', () => {
    let t = feed([[48, 100]])
    t = recordWeekSample(t, snap(0), START + 50 * H, { authoritative: true })
    const v = weekTrendView(recordWeekSample(t, snap(10), START + 60 * H), snap(10))!
    // 60h 烧了 110 → 再烧 90 要 60·90/110 h
    expect(trendVerdict(v)).toEqual({ kind: 'hit', hitAt: START + 60 * H + (90 * 60 * H) / 110 })
  })

  it('一周用两张券 —— spent 是两截之和', () => {
    let t = feed([[40, 100]])
    t = recordWeekSample(t, snap(5), START + 41 * H, { authoritative: true })
    t = recordWeekSample(t, snap(80), START + 90 * H)
    t = recordWeekSample(t, snap(3), START + 91 * H, { authoritative: true })
    expect(weekTrendView(t, snap(3))!.spent).toBe(180)
  })

  it('没用过券时 spent = 0,和原公式一致', () => {
    expect(view(84, 70).spent).toBe(0)
  })
})

describe('paceAt / parseWeekTrend', () => {
  it('匀速线两端是 0 和 100', () => {
    const v = { start: START, end: RESET }
    expect(paceAt(v, START)).toBe(0)
    expect(paceAt(v, RESET)).toBe(100)
    expect(paceAt(v, START + WEEK_MS / 2)).toBe(50)
  })

  it('形状不对的落盘数据当没有', () => {
    const ok = feed([[10, 20]])
    expect(parseWeekTrend(JSON.parse(JSON.stringify(ok)))).toEqual(ok)
    expect(parseWeekTrend(null)).toBeNull()
    expect(parseWeekTrend({ v: 2, resetsAt: 1, runs: [] })).toBeNull()
    expect(parseWeekTrend({ v: 1, resetsAt: 1, runs: [{ t0: 2, t1: 1, u: 3 }] })).toBeNull()
  })
})
