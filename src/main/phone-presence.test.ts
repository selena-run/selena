// 手机前台状态的过期 / 多设备规则。采样器靠它把"锁着电脑、在手机上干活"的分钟从「离开」里捞出来,
// 判错的两个方向代价不一样:多算 = 凭空多出工时,少算 = 那段活又没了。

import { beforeEach, describe, expect, it } from 'vitest'
import { PHONE_PRESENCE_BEAT_S, PHONE_PRESENCE_TTL_S } from '../shared/remote'
import { _resetPhonePresenceForTest, notePhonePresence, phoneForeground } from './phone-presence'

const T0 = Date.parse('2026-11-22T21:00:00+08:00')
const S = 1000

beforeEach(() => _resetPhonePresenceForTest())

describe('phoneForeground', () => {
  it('没人报过 ⇒ null', () => {
    expect(phoneForeground(T0)).toBeNull()
  })

  // ★ 切后台那一下可能永远到不了(进程被挂起 / 网断了)。TTL 是兜底,边界两侧都钉住。
  it('最后一次前台上报过了 TTL ⇒ 不在;TTL 以内 ⇒ 在', () => {
    notePhonePresence('d1', true, 'pA', T0)
    expect(phoneForeground(T0 + PHONE_PRESENCE_TTL_S * S)).toEqual({ projectId: 'pA' })
    expect(phoneForeground(T0 + PHONE_PRESENCE_TTL_S * S + 1)).toBeNull()
  })

  // ★ 心跳和 TTL 是一对:TTL 不比心跳长出一截,网络抖一下前台就会掉成「离开」。
  it('TTL 至少容得下一次心跳迟到一倍', () => {
    expect(PHONE_PRESENCE_TTL_S).toBeGreaterThanOrEqual(PHONE_PRESENCE_BEAT_S * 2)
  })

  it('心跳续命:每次上报都把过期时间往后推', () => {
    notePhonePresence('d1', true, undefined, T0)
    notePhonePresence('d1', true, undefined, T0 + PHONE_PRESENCE_BEAT_S * S)
    expect(phoneForeground(T0 + PHONE_PRESENCE_BEAT_S * S + PHONE_PRESENCE_TTL_S * S)).toEqual({})
  })

  it('同一台先前台后后台 ⇒ 不在(后报的覆盖先报的)', () => {
    notePhonePresence('d1', true, 'pA', T0)
    notePhonePresence('d1', false, undefined, T0 + S)
    expect(phoneForeground(T0 + 2 * S)).toBeNull()
  })

  // 两台设备(iPhone + iPad):哪台在前台都算,都在前台时项目取最近报的那台。
  it('多台设备:一台后台不影响另一台前台;都前台取最近报的', () => {
    notePhonePresence('phone', true, 'pA', T0)
    notePhonePresence('pad', false, undefined, T0 + 10 * S)
    expect(phoneForeground(T0 + 11 * S)).toEqual({ projectId: 'pA' })
    notePhonePresence('pad', true, 'pB', T0 + 20 * S)
    expect(phoneForeground(T0 + 21 * S)).toEqual({ projectId: 'pB' })
  })

  it('空 deviceId 不记', () => {
    notePhonePresence('', true, 'pA', T0)
    expect(phoneForeground(T0)).toBeNull()
  })
})
