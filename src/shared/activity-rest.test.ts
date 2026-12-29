import { describe, expect, it } from 'vitest'
import type { ActivityContext } from './activity'
import { LUNCH_FALLBACK, isOffHours, lunchWindows, restVerdict } from './activity-rest'
import { DEFAULT_WORK_SPANS } from './task-capacity'

// 默认工作时间:10:00–12:30、14:00–19:00(午饭空当 12:30–14:00)。
const SPANS = DEFAULT_WORK_SPANS
const AWAY: ActivityContext = { kind: 'away' }
const at = (hh: number, mm: number): string => new Date(2026, 10, 17, hh, mm).toISOString()
const seg = (hh: number, mm: number, minutes: number, context: ActivityContext = AWAY) => ({ start: at(hh, mm), minutes, context })

describe('lunchWindows', () => {
  it('工作时间段之间落在中午的空当就是午饭', () => {
    expect(lunchWindows(SPANS)).toEqual([{ start: 750, end: 840 }])
  })
  it('没有这种空当(一整段 / 空当在傍晚 / 空当太长)⇒ 11:30–13:30', () => {
    expect(lunchWindows([{ start: 540, end: 1080 }])).toEqual([LUNCH_FALLBACK])
    expect(lunchWindows([{ start: 540, end: 1020 }, { start: 1080, end: 1260 }])).toEqual([LUNCH_FALLBACK])
    expect(lunchWindows([{ start: 540, end: 660 }, { start: 900, end: 1140 }])).toEqual([LUNCH_FALLBACK])
  })
})

describe('restVerdict:休息时间里的离开段', () => {
  // ★ 2026-11-22 这一期的主线:锁着电脑在手机上干活的段,夜里 / 午饭 / 下班后都**不**被规则丢掉。
  it('手机段(人不在电脑前但手机 app 在前台)在任何休息时间都不建议丢掉', () => {
    for (const [h, mi, n] of [[22, 30, 90], [12, 35, 60], [19, 20, 90], [8, 0, 60]] as const) {
      expect(restVerdict({ ...seg(h, mi, n), context: { kind: 'phone', projectId: 'p1' } }, SPANS), `${h}:${mi}`).toBeNull()
      expect(restVerdict({ ...seg(h, mi, n), context: { kind: 'phone' } }, SPANS), `${h}:${mi} 无项目`).toBeNull()
    }
  })
  it('午饭:12:35 走开一小时 / 提前到 12:10 走 / 拖到 14:20 回来 都算', () => {
    expect(restVerdict(seg(12, 35, 60), SPANS)?.kind).toBe('lunch')
    expect(restVerdict(seg(12, 10, 50), SPANS)?.kind).toBe('lunch')
    expect(restVerdict(seg(13, 20, 60), SPANS)?.kind).toBe('lunch')
  })
  it('中午离开超过 2.5 小时不像午饭 —— 但它大半在工作时间里,交给模型(null)', () => {
    expect(restVerdict(seg(12, 0, 200), SPANS)).toBeNull()
  })
  it('下班后 / 上班前 / 夜里', () => {
    expect(restVerdict(seg(19, 20, 90), SPANS)).toEqual({ kind: 'off', why: '下班后离开电脑' })
    expect(restVerdict(seg(8, 0, 60), SPANS)).toEqual({ kind: 'off', why: '上班前离开电脑' })
    expect(restVerdict(seg(22, 30, 90), SPANS)).toEqual({ kind: 'night', why: '夜里离开电脑' })
    expect(restVerdict(seg(1, 0, 300), SPANS)?.kind).toBe('night')
  })
  it('工作时间里的离开(15:00 走开 40 分钟,可能是线下讨论)⇒ null,不替他做主', () => {
    expect(restVerdict(seg(15, 0, 40), SPANS)).toBeNull()
    expect(restVerdict(seg(10, 30, 60), SPANS)).toBeNull()
  })
  it('只管离开段:下班后有键鼠输入的段哪怕在夜里也交给模型', () => {
    expect(restVerdict(seg(21, 0, 60, { kind: 'browser', app: 'Chrome', host: 'bilibili.com' }), SPANS)).toBeNull()
    expect(restVerdict(seg(23, 0, 60, { kind: 'selena', projectId: 'p' }), SPANS)).toBeNull()
  })
  it('跨在下班线上:大半在外面才算(18:40–19:40 算,18:00–19:10 不算)', () => {
    expect(restVerdict(seg(18, 40, 60), SPANS)?.kind).toBe('off')
    expect(restVerdict(seg(18, 0, 70), SPANS)).toBeNull()
  })
  it('工作时间段排到很晚(到 23:00):夜里跟着往后缩,21:00 的离开不算夜里也不算下班', () => {
    const late = [{ start: 600, end: 750 }, { start: 840, end: 1380 }]
    expect(restVerdict(seg(21, 0, 60), late)).toBeNull()
    expect(restVerdict(seg(23, 10, 40), late)?.kind).toBe('night')
  })
  it('坏输入不抛', () => {
    expect(restVerdict({ start: 'x', minutes: 30, context: AWAY }, SPANS)).toBeNull()
    expect(restVerdict(seg(12, 40, 0), SPANS)).toBeNull()
  })
})

describe('isOffHours(时间栏合块用,任何 kind)', () => {
  it('大半在工作时间以外才算', () => {
    expect(isOffHours(seg(19, 30, 20, { kind: 'im' }), SPANS)).toBe(true)
    expect(isOffHours(seg(12, 40, 30, { kind: 'im' }), SPANS)).toBe(true)
    expect(isOffHours(seg(15, 0, 20, { kind: 'im' }), SPANS)).toBe(false)
    expect(isOffHours(seg(18, 50, 30, { kind: 'im' }), SPANS)).toBe(true)
    expect(isOffHours(seg(18, 30, 40, { kind: 'im' }), SPANS)).toBe(false)
  })
})
