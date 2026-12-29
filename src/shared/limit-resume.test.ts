import { describe, expect, it } from 'vitest'
import {
  coerceParked,
  describeFireAt,
  dueSchedule,
  fireAtFor,
  MAX_STRIKES,
  nextStrike,
  RESUME_GRACE_MS,
  RETRY_FLOOR_MS,
  shouldAutoResume,
  STAGGER_MS,
  STRIKE_WINDOW_MS,
  strikesExhausted,
  type ParkedEntry
} from './limit-resume'

const NOW = Date.UTC(2026, 11, 8, 10, 0, 0)

describe('shouldAutoResume:只认 5 小时窗口(2026-12-08 拍板)', () => {
  it('five_hour 续,周额度和其他一律不续', () => {
    expect(shouldAutoResume('five_hour')).toBe(true)
    for (const w of ['seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage', ''])
      expect(shouldAutoResume(w)).toBe(false)
  })
})

describe('fireAtFor', () => {
  it('正常:resetsAt 之后再等一个宽限', () => {
    const resetsAt = NOW / 1000 + 3600
    expect(fireAtFor(resetsAt, NOW)).toBe(resetsAt * 1000 + RESUME_GRACE_MS)
  })
  it('★ resetsAt 已经过去了服务端还在拒:不许"马上再发",至少等 RETRY_FLOOR_MS', () => {
    expect(fireAtFor(NOW / 1000 - 30, NOW)).toBe(NOW + RETRY_FLOOR_MS)
  })
})

describe('连续撞墙的记账', () => {
  it('窗口内累加,窗口外从 1 重数', () => {
    const a = nextStrike(undefined, NOW)
    expect(a).toEqual({ count: 1, at: NOW })
    const b = nextStrike(a, NOW + 60_000)
    expect(b.count).toBe(2)
    expect(nextStrike(b, NOW + 60_000 + STRIKE_WINDOW_MS).count).toBe(1)
  })
  it(`第 ${MAX_STRIKES} 次续跑之后窗口内又撞墙 ⇒ 放弃;差一次或出了窗口都不放弃`, () => {
    expect(strikesExhausted(undefined, NOW)).toBe(false)
    expect(strikesExhausted({ count: MAX_STRIKES - 1, at: NOW }, NOW + 1000)).toBe(false)
    expect(strikesExhausted({ count: MAX_STRIKES, at: NOW }, NOW + 1000)).toBe(true)
    expect(strikesExhausted({ count: MAX_STRIKES, at: NOW }, NOW + STRIKE_WINDOW_MS)).toBe(false)
  })
})

describe('dueSchedule:到点的错峰发', () => {
  const e = (tabId: string, fireAt: number, parkedAt = 0): ParkedEntry => ({ tabId, window: 'five_hour', resetsAt: 1, fireAt, parkedAt })
  it('只挑到点的,按 fireAt 排,第一条立刻、后面每条晚 STAGGER_MS', () => {
    const plan = dueSchedule([e('late', NOW + 1), e('b', NOW - 10), e('a', NOW - 20), e('c', NOW)], NOW)
    expect(plan).toEqual([
      { tabId: 'a', at: NOW },
      { tabId: 'b', at: NOW + STAGGER_MS },
      { tabId: 'c', at: NOW + 2 * STAGGER_MS }
    ])
  })
  it('一条都没到点 ⇒ 空', () => {
    expect(dueSchedule([e('x', NOW + 1)], NOW)).toEqual([])
  })
})

describe('coerceParked:盘上的东西不可信', () => {
  it('丢掉非 five_hour、缺字段、非正数、重复 tabId', () => {
    const ok = { tabId: 't1', window: 'five_hour', resetsAt: 10, fireAt: 20, parkedAt: 5 }
    const out = coerceParked([
      ok,
      { ...ok }, // 重复
      { ...ok, tabId: 't2', window: 'seven_day' },
      { ...ok, tabId: 't3', fireAt: 0 },
      { ...ok, tabId: 't4', resetsAt: 'x' },
      { ...ok, tabId: '' },
      null,
      'junk'
    ])
    expect(out).toEqual([ok])
    expect(coerceParked(null)).toEqual([])
    expect(coerceParked({})).toEqual([])
  })
})

describe('describeFireAt', () => {
  it('小时 + 分 + 本地钟点', () => {
    const at = NOW + (2 * 60 + 13) * 60_000
    const d = new Date(at)
    const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    expect(describeFireAt(at, NOW)).toBe(`约 2 小时 13 分后(${hhmm})`)
  })
  it('整小时不带「0 分」,不足一小时只说分钟,最少 1 分钟', () => {
    expect(describeFireAt(NOW + 3 * 3600_000, NOW)).toMatch(/^约 3 小时后\(/)
    expect(describeFireAt(NOW + 25 * 60_000, NOW)).toMatch(/^约 25 分钟后\(/)
    expect(describeFireAt(NOW + 5_000, NOW)).toMatch(/^约 1 分钟后\(/)
  })
})
