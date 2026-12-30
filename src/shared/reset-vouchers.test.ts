import { describe, expect, it } from 'vitest'
import { fullExpiresInDays, hasUnseenFull, parseResetVouchers, summarizeResetVouchers } from './reset-vouchers'

const NOW = Date.parse('2026-11-27T08:00:00Z')

// 2026-11-27 实测回包的形状(id / label 原样,其余字段只留解析要看的)。
const FULL = {
  id: 'full-reset-2611',
  label: 'One full limit reset (November 2026)',
  resets_total: 1,
  resets_left: 1,
  starts_at: '2026-11-10T21:30:00Z',
  ends_at: '2026-12-10T22:00:00Z',
  clears: ['five_hour', 'seven_day', 'seven_day_overage_included'],
  type: 'full',
  gives_back_weekly: false
}
const FABLE_A = {
  id: 'fable-launch',
  label: 'New model launch: one Fable reset for Max, Team Premium and Enterprise Premium',
  resets_left: 1,
  ends_at: '2027-03-09T07:59:00Z',
  clears: ['five_hour', 'seven_day_overage_included'],
  type: 'full',
  gives_back_weekly: true
}
const FABLE_B = { ...FABLE_A, id: 'fable-tenure', label: '…one more Fable reset at 6 months’ tenure' }
const body = (grants: unknown[], extra: Record<string, unknown> = {}) => ({ five_hour: {}, cedar_ember: { eligible: true, grants, ...extra } })

describe('parseResetVouchers', () => {
  it('★ 按 clears 有没有 seven_day 分满额/Fable —— 两种券的 type 都是 "full",不能用它', () => {
    const r = parseResetVouchers(body([FULL, FABLE_A, FABLE_B]), NOW)
    expect(r?.vouchers.map((v) => [v.id, v.kind])).toEqual([
      ['full-reset-2611', 'full'],
      ['fable-launch', 'fable'],
      ['fable-tenure', 'fable']
    ])
  })

  it('用完的(resets_left 0)、已过期的不收', () => {
    const used = { ...FULL, id: 'used', resets_left: 0 }
    const gone = { ...FULL, id: 'gone', ends_at: '2026-11-01T00:00:00Z' }
    expect(parseResetVouchers(body([used, gone, FABLE_A]), NOW)?.vouchers.map((v) => v.id)).toEqual(['fable-launch'])
  })

  it('paused / usable_now:false 的照收 —— 券是你的,只是此刻不能用', () => {
    const r = parseResetVouchers(body([{ ...FULL, paused: true, usable_now: false }]), NOW)
    expect(r?.vouchers).toHaveLength(1)
  })

  it('账号侧不合格 / grants 为空 = 合法的「没有券」(空单,不是 null)', () => {
    expect(parseResetVouchers({ cedar_ember: { eligible: false, ineligible_reason: 'tier', grants: [] } }, NOW)?.vouchers).toEqual([])
    expect(parseResetVouchers({ cedar_ember: { eligible: true } }, NOW)?.vouchers).toEqual([])
  })

  it('★ 没有 cedar_ember / 是 null = 不知道(会话查用量时恒是这样),不能读成「没有券」', () => {
    expect(parseResetVouchers({ five_hour: {} }, NOW)).toBeNull()
    expect(parseResetVouchers({ five_hour: {}, cedar_ember: null }, NOW)).toBeNull()
  })

  it('★ 服务端说「是你这个请求不合格」(surface / cli_version)= null,不能读成「没有券」', () => {
    expect(parseResetVouchers({ cedar_ember: { eligible: false, ineligible_reason: 'cli_version', grants: [] } }, NOW)).toBeNull()
    expect(parseResetVouchers({ cedar_ember: { eligible: false, ineligible_reason: 'surface' } }, NOW)).toBeNull()
  })

  it('形状认不出 = null(这一轮作废,渲染侧保留上一份),不是空单', () => {
    expect(parseResetVouchers(null, NOW)).toBeNull()
    expect(parseResetVouchers('x', NOW)).toBeNull()
    expect(parseResetVouchers({ cedar_ember: 'x' }, NOW)).toBeNull()
    expect(parseResetVouchers({ cedar_ember: { grants: {} } }, NOW)).toBeNull()
  })
})

describe('summarizeResetVouchers / fullExpiresInDays', () => {
  const v = parseResetVouchers(body([FULL, FABLE_A, FABLE_B]), NOW)

  it('满额张数和 Fable 张数分开数;过期时刻分别取满额最早、Fable 最晚', () => {
    const s = summarizeResetVouchers(v, NOW)
    expect(s).toMatchObject({ fullCount: 1, fableCount: 2, fullIds: ['full-reset-2611'] })
    expect(s.fullSoonestEnd).toBe(Date.parse(FULL.ends_at))
    expect(s.fableLatestEnd).toBe(Date.parse(FABLE_A.ends_at))
  })

  it('★ 给了 now 就剔掉那一刻已过期的 —— 冷启动从缓存种出来的旧单不能继续亮礼盒', () => {
    const after = Date.parse('2026-12-11T00:00:00Z')
    expect(summarizeResetVouchers(v, after)).toMatchObject({ fullCount: 0, fableCount: 2 })
  })

  it('满额 ≤3 天才给天数(向上取整),否则 null;只有 Fable 时永远 null', () => {
    const s = summarizeResetVouchers(v, NOW)
    expect(fullExpiresInDays(s, NOW)).toBeNull() // 还有 13 天多
    expect(fullExpiresInDays(s, Date.parse('2026-12-08T22:00:01Z'))).toBe(2)
    expect(fullExpiresInDays(s, Date.parse('2026-12-07T22:00:00Z'))).toBe(3)
    expect(fullExpiresInDays(s, Date.parse('2026-12-07T21:59:59Z'))).toBeNull()
    expect(fullExpiresInDays(s, Date.parse('2026-12-10T21:00:00Z'))).toBe(1)
    const fableOnly = summarizeResetVouchers(parseResetVouchers(body([{ ...FABLE_A, ends_at: '2026-11-28T00:00:00Z' }]), NOW), NOW)
    expect(fullExpiresInDays(fableOnly, NOW)).toBeNull()
  })
})

describe('hasUnseenFull', () => {
  const s = summarizeResetVouchers(parseResetVouchers(body([FULL, FABLE_A]), NOW), NOW)
  it('从没记过(null)不算新 —— 一装上就亮「新」是假的', () => {
    expect(hasUnseenFull(s, null)).toBe(false)
  })
  it('满额 id 不在看过的里 = 新;Fable 到账不算', () => {
    expect(hasUnseenFull(s, [])).toBe(true)
    expect(hasUnseenFull(s, ['full-reset-2611'])).toBe(false)
    const fableOnly = summarizeResetVouchers(parseResetVouchers(body([FABLE_A]), NOW), NOW)
    expect(hasUnseenFull(fableOnly, [])).toBe(false)
  })
})
