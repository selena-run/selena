import { describe, expect, it } from 'vitest'
import type { AccountUsage } from './agent'
import {
  SUGGEST_PAUSE_DEFAULT,
  applySuggestGateEnv,
  coerceSuggestPauseAt,
  spawnSuggestGate,
  suggestPauseHint,
  suggestPauseOf
} from './prompt-suggest-gate'

const NOW = Date.parse('2026-12-04T10:00:00Z')
const later = (h: number): string => new Date(NOW + h * 3600_000).toISOString()

function usage(five: number, week: number, over: Partial<AccountUsage> = {}): AccountUsage {
  return {
    available: true,
    subscriptionType: 'max',
    windows: [
      { key: 'five_hour', label: '5h', utilization: five, resetsAt: later(2) },
      { key: 'seven_day', label: '7d', utilization: week, resetsAt: later(34) }
    ],
    ...over
  }
}

describe('coerceSuggestPauseAt', () => {
  it('非数 → 默认,夹到 [50,100],按 5 取整', () => {
    expect(coerceSuggestPauseAt(undefined)).toBe(SUGGEST_PAUSE_DEFAULT)
    expect(coerceSuggestPauseAt('80')).toBe(SUGGEST_PAUSE_DEFAULT)
    expect(coerceSuggestPauseAt(NaN)).toBe(SUGGEST_PAUSE_DEFAULT)
    expect(coerceSuggestPauseAt(10)).toBe(50)
    expect(coerceSuggestPauseAt(150)).toBe(100)
    expect(coerceSuggestPauseAt(83)).toBe(85)
    expect(coerceSuggestPauseAt(90)).toBe(90)
  })
})

describe('suggestPauseOf', () => {
  it('更紧的那格到线就暂停 —— 现场那份:7 天 97%、5 小时 36%', () => {
    expect(suggestPauseOf(usage(36, 97), 75, NOW)).toEqual({ window: '7 天', pct: 97, pauseAt: 75 })
  })
  it('显示的 pct 向下取整,和顶栏 pill 同口径(99.1 不说成 100)', () => {
    expect(suggestPauseOf(usage(36, 99.1), 75, NOW)?.pct).toBe(99)
  })
  it('刚好等于线也算到线;差一点不算', () => {
    expect(suggestPauseOf(usage(10, 75), 75, NOW)).not.toBeNull()
    expect(suggestPauseOf(usage(10, 74.9), 75, NOW)).toBeNull()
  })
  it('5 小时那格更紧时报的是 5 小时', () => {
    expect(suggestPauseOf(usage(92, 40), 90, NOW)?.window).toBe('5 小时')
  })
  it('线拖到 100 = 不按用量暂停', () => {
    expect(suggestPauseOf(usage(100, 100), 100, NOW)).toBeNull()
  })
  it('判不了的一律不暂停:null / available:false / 自证过期的快照', () => {
    expect(suggestPauseOf(null, 75, NOW)).toBeNull()
    expect(suggestPauseOf(usage(99, 99, { available: false }), 75, NOW)).toBeNull()
    const stale = usage(99, 99)
    stale.windows[0]!.resetsAt = new Date(NOW - 3600_000).toISOString()
    expect(suggestPauseOf(stale, 75, NOW)).toBeNull()
  })
  it('自己已经重置过的那格不算(7 天过了重置点,数还停在 97%)', () => {
    const u = usage(20, 97)
    u.windows[1]!.resetsAt = new Date(NOW - 60_000).toISOString()
    expect(suggestPauseOf(u, 75, NOW)).toBeNull()
  })
})

describe('spawnSuggestGate', () => {
  it('过线 off、没过线 on —— 没过线也要显式 on,否则 CLI 自己 75% 那道闸会替用户拍板', () => {
    expect(spawnSuggestGate(usage(36, 97), 75, NOW)).toBe('off')
    expect(spawnSuggestGate(usage(36, 97), 100, NOW)).toBe('on')
    expect(spawnSuggestGate(usage(10, 80), 90, NOW)).toBe('on')
  })
  it('用量判不了 → 不表态(不注入 env,和这道闸存在之前一样)', () => {
    expect(spawnSuggestGate(null, 75, NOW)).toBeUndefined()
    expect(spawnSuggestGate(usage(99, 99, { available: false }), 75, NOW)).toBeUndefined()
  })
})

describe('applySuggestGateEnv', () => {
  it('on/off 翻成 CLI 认的 true/false;不表态不碰继承来的值', () => {
    expect(applySuggestGateEnv({}, 'on')).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'true' })
    expect(applySuggestGateEnv({}, 'off')).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false' })
    expect(applySuggestGateEnv({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'true' }, undefined)).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'true' })
  })
})

describe('suggestPauseHint', () => {
  it('此刻过线:说哪格、多少、线在哪', () => {
    const t = suggestPauseHint({ window: '7 天', pct: 97, pauseAt: 75 }, false)
    expect(t).toContain('额度紧张')
    expect(t).toContain('猜你想说') // 和设置页那栏同名,用户才找得到在哪儿调
    expect(t).toContain('7 天已用 97%')
    expect(t).toContain('75%')
  })
  it('此刻没过线、但这段进程启动时就关了:要说新开对话才恢复', () => {
    expect(suggestPauseHint(null, true)).toContain('新开对话')
    expect(suggestPauseHint(null, true)).toContain('猜你想说')
  })
  it('都没有 → 空串', () => {
    expect(suggestPauseHint(null, false)).toBe('')
  })
})
