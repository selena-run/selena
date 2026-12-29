// 撤销浮条上那个秒数。两个边界最容易错:刚关掉那一刻要显示满的 8(不是 7),
// 最后不到一秒显示 1(不是 0 —— 到 0 的那一刻浮条已经跟着落刀没了)。

import { describe, expect, it } from 'vitest'
import { CLOSE_GRACE_MS } from './close-grace'
import { graceSecondsLeft } from './close-grace-toast'

const FULL = CLOSE_GRACE_MS / 1000

describe('graceSecondsLeft', () => {
  it('刚关掉那一刻 = 满格', () => {
    expect(graceSecondsLeft(1000, 1000)).toBe(FULL)
  })
  it('过了 1ms 仍是满格(向上取整)', () => {
    expect(graceSecondsLeft(1000, 1001)).toBe(FULL)
  })
  it('整秒边界:正好过了 1s ⇒ 少 1', () => {
    expect(graceSecondsLeft(1000, 2000)).toBe(FULL - 1)
  })
  it('最后不到一秒 = 1', () => {
    expect(graceSecondsLeft(0, CLOSE_GRACE_MS - 1)).toBe(1)
  })
  it('到点/超时都不报 0', () => {
    expect(graceSecondsLeft(0, CLOSE_GRACE_MS)).toBe(1)
    expect(graceSecondsLeft(0, CLOSE_GRACE_MS + 5000)).toBe(1)
  })
})
