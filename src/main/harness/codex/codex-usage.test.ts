import { describe, expect, it } from 'vitest'
import { codexAccountUsage, codexResetVouchers, codexUsageDays, codexWindowKey, mergeRateLimits } from './codex-usage'
import type { RateLimitResetCredit, RateLimitResetCreditsSummary, RateLimitSnapshot } from './codex-protocol.gen'

const win = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null) => ({ usedPercent, windowDurationMins, resetsAt })
const snap = (over: Partial<RateLimitSnapshot> = {}): RateLimitSnapshot => ({
  limitId: 'codex',
  limitName: null,
  normalModelSlug: null,
  primary: null,
  secondary: null,
  credits: null,
  individualLimit: null,
  spendControlReached: null,
  planType: null,
  rateLimitReachedType: null,
  ...over
})

const NOW = 1_797_900_000_000 // ms
const LATER = 1_797_950_000 // s,在 NOW 之后
const EARLIER = 1_797_800_000 // s,在 NOW 之前

describe('codexAccountUsage', () => {
  it('两档窗口 → five_hour / seven_day,resetsAt 由 unix 秒转 ISO,planType 进 subscriptionType', () => {
    const u = codexAccountUsage(snap({ primary: win(12.5, 300, LATER), secondary: win(40, 10080, LATER + 100), planType: 'plus' }), NOW)
    expect(u).toEqual({
      available: true,
      subscriptionType: 'plus',
      windows: [
        { key: 'five_hour', label: 'Session · 5 小时', utilization: 12.5, resetsAt: new Date(LATER * 1000).toISOString() },
        { key: 'seven_day', label: 'Weekly · 7 天', utilization: 40, resetsAt: new Date((LATER + 100) * 1000).toISOString() }
      ]
    })
  })

  it('有快照但没窗口(API key 会话,12-22 实测形状)= 没有额度;一份快照都没有 = 还不知道', () => {
    expect(codexAccountUsage(snap(), NOW)).toEqual({ available: false, subscriptionType: null, windows: [] })
    expect(codexAccountUsage(null, NOW)).toBeNull()
  })

  it('重置时间已过的窗口按 0% 算、不再报重置时间', () => {
    const u = codexAccountUsage(snap({ primary: win(100, 300, EARLIER), secondary: win(55, 10080, LATER) }), NOW)
    expect(u?.windows.map((w) => [w.key, w.utilization, w.resetsAt === null])).toEqual([
      ['five_hour', 0, true],
      ['seven_day', 55, false]
    ])
  })

  it('非标准窗口用自己的标签;越界百分比夹到 0-100;planType unknown 不当套餐名', () => {
    const u = codexAccountUsage(snap({ primary: win(130, 60, null), secondary: win(-5, 2880, null), planType: 'unknown' }), NOW)
    expect(u?.subscriptionType).toBeNull()
    expect(u?.windows).toEqual([
      { key: 'codex_60m', label: '1 小时', utilization: 100, resetsAt: null },
      { key: 'codex_2880m', label: '2 天', utilization: 0, resetsAt: null }
    ])
  })

  it('codexWindowKey 和撞额度停车用的是同一套键', () => {
    expect(codexWindowKey(win(0, 300, null))).toBe('five_hour')
    expect(codexWindowKey(win(0, 10080, null))).toBe('seven_day')
    expect(codexWindowKey(win(0, null, null))).toBe('codex_?m')
  })
})

describe('mergeRateLimits(稀疏推送)', () => {
  it('推送里是 null 的字段不清旧值,非 null 的覆盖', () => {
    const prev = snap({ primary: win(10, 300, LATER), secondary: win(30, 10080, LATER), planType: 'pro' })
    const next = snap({ primary: win(15, 300, LATER) })
    expect(mergeRateLimits(prev, next)).toMatchObject({ primary: { usedPercent: 15 }, secondary: { usedPercent: 30 }, planType: 'pro' })
  })

  it('没有上一份就原样收下', () => {
    const next = snap({ primary: win(1, 300, LATER) })
    expect(mergeRateLimits(null, next)).toBe(next)
  })
})

describe('codexUsageDays', () => {
  it('按日期升序;形状不对的那几条丢掉', () => {
    const raw = {
      summary: { lifetimeTokens: 123407455 },
      dailyUsageBuckets: [{ startDate: '2026-12-22', tokens: 51101430 }, { startDate: '2026-12-17', tokens: 32454835 }, null, { startDate: 'x', tokens: 1 }, { startDate: '2026-12-18', tokens: '9' }],
      threadUsage: null
    }
    expect(codexUsageDays(raw)).toEqual([
      { date: '2026-12-17', tokens: 32454835 },
      { date: '2026-12-22', tokens: 51101430 }
    ])
  })
  it('没有数据 → null', () => {
    for (const raw of [null, {}, { dailyUsageBuckets: null }, { dailyUsageBuckets: [] }]) expect(codexUsageDays(raw)).toBeNull()
  })
})

describe('codexResetVouchers', () => {
  const credit = (id: string, over: Partial<RateLimitResetCredit> = {}): RateLimitResetCredit => ({ id, resetType: 'codexRateLimits', status: 'available', grantedAt: EARLIER, expiresAt: LATER, title: null, description: null, ...over })
  // 线上是普通 JSON 数字;生成的类型写的是 bigint。
  const sum = (n: number, credits: RateLimitResetCredit[] | null): RateLimitResetCreditsSummary => ({ availableCount: n as unknown as bigint, credits })

  it('真回包:一张都没有 = 空单;这次没给 = 不知道(null),两回事', () => {
    expect(codexResetVouchers(sum(0, []), NOW)).toEqual({ vouchers: [], fetchedAt: NOW })
    expect(codexResetVouchers(null, NOW)).toBeNull()
    expect(codexResetVouchers(undefined, NOW)).toBeNull()
  })

  it('一张券一条,到期由 unix 秒转 ISO;用掉的、过期的不收', () => {
    const r = codexResetVouchers(sum(2, [credit('a', { title: 'Full reset', description: 'Thanks' }), credit('b', { expiresAt: null }), credit('used', { status: 'redeemed' }), credit('old', { expiresAt: EARLIER })]), NOW)
    expect(r?.vouchers).toEqual([
      { id: 'a', kind: 'full', left: 1, endsAt: new Date(LATER * 1000).toISOString(), label: 'Full reset\nThanks' },
      { id: 'b', kind: 'full', left: 1, endsAt: null, label: '' }
    ])
  })

  it('★ 只给了张数 / 明细比张数少:差的补上,用掉一张后剩下的 id 不变(不会误判成新到账)', () => {
    const ids = (r: ReturnType<typeof codexResetVouchers>) => r?.vouchers.map((v) => v.id)
    expect(ids(codexResetVouchers(sum(2, null), NOW))).toEqual(['unlisted-1', 'unlisted-2'])
    expect(ids(codexResetVouchers(sum(1, null), NOW))).toEqual(['unlisted-1'])
    expect(ids(codexResetVouchers(sum(3, [credit('a')]), NOW))).toEqual(['a', 'unlisted-1', 'unlisted-2'])
  })
})
