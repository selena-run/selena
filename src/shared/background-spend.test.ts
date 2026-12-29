import { describe, it, expect } from 'vitest'
import {
  SPEND_WINDOW_DAYS,
  coerceBackgroundSpend,
  dayKey,
  pruneSpend,
  recordInto,
  spendTotal,
  spendWindow,
  windowStart,
  type BackgroundSpend
} from './background-spend'

// 本地时间的固定锚点。⚠️ 不能写成 `new Date('2026-09-19')` —— 那是 UTC 午夜,东八区读回来是
// 前一天,`dayKey` 的整组用例会跟着跑机器的时区飘。
const at = (y: number, m: number, d: number, h = 12): number => new Date(y, m - 1, d, h).getTime()

describe('dayKey · 本地日期,不是 UTC', () => {
  it('晚上 8 点仍然算今天(toISOString 会记到明天)', () => {
    expect(dayKey(at(2026, 9, 19, 20))).toBe('2026-09-19')
  })
  it('月份和日补零', () => {
    expect(dayKey(at(2026, 1, 5))).toBe('2026-01-05')
  })
})

describe('windowStart', () => {
  it('days=30 是今天往前数 30 天、含今天', () => {
    expect(windowStart(at(2026, 9, 19), 30)).toBe('2026-08-21')
  })
  it('days=1 就是今天', () => {
    expect(windowStart(at(2026, 9, 19), 1)).toBe('2026-09-19')
  })
})

describe('recordInto', () => {
  it('同一天同一格累加,不是各存一行', () => {
    let s: BackgroundSpend = {}
    s = recordInto(s, 'tasktag', '2026-09-19', { calls: 1, tokens: 100, costUsd: 0.01 })
    s = recordInto(s, 'tasktag', '2026-09-19', { calls: 1, tokens: 250, costUsd: 0.02 })
    expect(s.tasktag).toEqual([{ day: '2026-09-19', calls: 2, tokens: 350, costUsd: 0.03, aborted: 0 }])
  })

  it('不同天各一行,不同槽位互不干扰', () => {
    let s: BackgroundSpend = {}
    s = recordInto(s, 'tasktag', '2026-09-18', { calls: 1, tokens: 10 })
    s = recordInto(s, 'tasktag', '2026-09-19', { calls: 1, tokens: 20 })
    s = recordInto(s, 'classify', '2026-09-19', { calls: 1, tokens: 30 })
    expect(s.tasktag).toHaveLength(2)
    expect(s.classify).toHaveLength(1)
  })

  it('是纯函数 —— 传进去的那份一个字没动', () => {
    const before: BackgroundSpend = { tasktag: [{ day: '2026-09-19', calls: 1, tokens: 10, costUsd: 0, aborted: 0 }] }
    const snapshot = JSON.stringify(before)
    recordInto(before, 'tasktag', '2026-09-19', { calls: 1, tokens: 10 })
    expect(JSON.stringify(before)).toBe(snapshot)
  })

  // ★★ 超时被掐掉的那些拿不到 token 数。它们要单独有一格,不能默默算成 0 ——
  //    一个会低报的计数会被当成"这一格很便宜"的证据,比没有计数更坏。
  it('没跑完的那些单独记一格,不污染 tokens', () => {
    const s = recordInto({}, 'classify', '2026-09-19', { calls: 1, aborted: 1 })
    expect(s.classify).toEqual([{ day: '2026-09-19', calls: 1, tokens: 0, costUsd: 0, aborted: 1 }])
  })
})

describe('spendWindow / spendTotal', () => {
  const now = at(2026, 9, 19)
  const spend: BackgroundSpend = {
    tasktag: [
      { day: '2026-09-19', calls: 3, tokens: 300, costUsd: 0.03, aborted: 1 },
      { day: '2026-08-21', calls: 1, tokens: 100, costUsd: 0.01, aborted: 0 }, // 窗口第一天,算
      { day: '2026-08-20', calls: 9, tokens: 900, costUsd: 0.09, aborted: 5 } // 差一天,不算
    ],
    greeting: [{ day: '2026-09-19', calls: 2, tokens: 50, costUsd: 0, aborted: 0 }]
  }

  it('窗口边界是闭区间的第一天', () => {
    expect(spendWindow(spend, 'tasktag', now, SPEND_WINDOW_DAYS)).toEqual({
      calls: 4,
      tokens: 400,
      costUsd: 0.04,
      aborted: 1
    })
  })

  it('没记过的槽位是空格,不是 undefined', () => {
    expect(spendWindow(spend, 'scan', now)).toEqual({ calls: 0, tokens: 0, costUsd: 0, aborted: 0 })
  })

  it('总计把所有槽位加起来', () => {
    expect(spendTotal(spend, now)).toEqual({ calls: 6, tokens: 450, costUsd: 0.04, aborted: 1 })
  })
})

describe('pruneSpend', () => {
  it('丢掉窗口外的天;一个槽位全丢光就连键一起去掉', () => {
    const s: BackgroundSpend = {
      tasktag: [
        { day: '2026-09-19', calls: 1, tokens: 1, costUsd: 0, aborted: 0 },
        { day: '2026-01-01', calls: 1, tokens: 1, costUsd: 0, aborted: 0 }
      ],
      scan: [{ day: '2026-01-01', calls: 1, tokens: 1, costUsd: 0, aborted: 0 }]
    }
    const out = pruneSpend(s, at(2026, 9, 19))
    expect(out.tasktag?.map((r) => r.day)).toEqual(['2026-09-19'])
    expect('scan' in out).toBe(false)
  })
})

describe('coerceBackgroundSpend · 落盘那份是不可信输入', () => {
  it('日期形状不对的整行丢掉(它是窗口和清理的唯一判据)', () => {
    const out = coerceBackgroundSpend({
      tasktag: [
        { day: '2026-09-19', calls: 2, tokens: 5, costUsd: 0.1, aborted: 0 },
        { day: '昨天', calls: 99, tokens: 99 },
        { calls: 1 }
      ]
    })
    expect(out.tasktag).toEqual([{ day: '2026-09-19', calls: 2, tokens: 5, costUsd: 0.1, aborted: 0 }])
  })

  it('负数 / NaN / 字符串一律归 0,不是照收', () => {
    const out = coerceBackgroundSpend({
      scan: [{ day: '2026-09-19', calls: -3, tokens: 'x', costUsd: Number.NaN, aborted: 2 }]
    })
    expect(out.scan).toEqual([{ day: '2026-09-19', calls: 0, tokens: 0, costUsd: 0, aborted: 2 }])
  })

  it('整份不是对象 / 槽位不是数组 —— 空表,不抛', () => {
    expect(coerceBackgroundSpend(null)).toEqual({})
    expect(coerceBackgroundSpend('nope')).toEqual({})
    expect(coerceBackgroundSpend({ tasktag: 42 })).toEqual({})
  })

  // 旧存档里没有 `aborted` 这个字段(它是记账上线之后才加的)——补 0,不是让整行变 NaN。
  it('缺字段补 0', () => {
    expect(coerceBackgroundSpend({ greeting: [{ day: '2026-09-19', calls: 1 }] }).greeting).toEqual([
      { day: '2026-09-19', calls: 1, tokens: 0, costUsd: 0, aborted: 0 }
    ])
  })
})
