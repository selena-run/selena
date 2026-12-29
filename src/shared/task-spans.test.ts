// 工作时间段的读写(§7,2026-11-11):设置页的时间段编辑器和 task-sched.json 的读取都走这几个。
import { describe, expect, it } from 'vitest'
import { DEFAULT_WORK_SPANS, MAX_WORK_SPANS, fmtClockMin, normalizeSpans, parseClockMin, spansTotal } from './task-capacity'

describe('normalizeSpans', () => {
  it('不是数组 / 空数组 / 全是坏段 → 默认两段(拷贝)', () => {
    for (const raw of [undefined, null, 'x', 42, {}, [], [null, 'a', { start: 1 }, { start: 600, end: 600 }]]) {
      const got = normalizeSpans(raw)
      expect(got).toEqual([...DEFAULT_WORK_SPANS])
      expect(got[0]).not.toBe(DEFAULT_WORK_SPANS[0])
    }
  })
  it('按开始排序', () => {
    expect(
      normalizeSpans([
        { start: 840, end: 1140 },
        { start: 600, end: 750 }
      ])
    ).toEqual([
      { start: 600, end: 750 },
      { start: 840, end: 1140 }
    ])
  })
  it('重叠的合并;相接的也合并;被包含的吃掉', () => {
    expect(
      normalizeSpans([
        { start: 600, end: 700 },
        { start: 650, end: 750 },
        { start: 750, end: 800 },
        { start: 900, end: 1000 },
        { start: 920, end: 940 }
      ])
    ).toEqual([
      { start: 600, end: 800 },
      { start: 900, end: 1000 }
    ])
  })
  it('结束不晚于开始的丢掉;钳到 [0, 1440];取整', () => {
    expect(
      normalizeSpans([
        { start: 700, end: 650 },
        { start: -30, end: 60.4 },
        { start: 1400, end: 2000 }
      ])
    ).toEqual([
      { start: 0, end: 60 },
      { start: 1400, end: 1440 }
    ])
  })
  it('数字字符串也认(Number 转)', () => {
    expect(normalizeSpans([{ start: '540', end: '600' }])).toEqual([{ start: 540, end: 600 }])
  })
  it('最多 MAX_WORK_SPANS 段', () => {
    const many = Array.from({ length: MAX_WORK_SPANS + 3 }, (_, i) => ({ start: i * 60, end: i * 60 + 30 }))
    const got = normalizeSpans(many)
    expect(got).toHaveLength(MAX_WORK_SPANS)
    expect(got[0]).toEqual({ start: 0, end: 30 })
  })
  it('不改入参', () => {
    const raw = [
      { start: 600, end: 700 },
      { start: 650, end: 750 }
    ]
    normalizeSpans(raw)
    expect(raw).toEqual([
      { start: 600, end: 700 },
      { start: 650, end: 750 }
    ])
  })
})

describe('parseClockMin', () => {
  it('HH:MM / H:MM / HHMM / 全角冒号', () => {
    expect(parseClockMin('10:00')).toBe(600)
    expect(parseClockMin('9:30')).toBe(570)
    expect(parseClockMin('1430')).toBe(870)
    expect(parseClockMin('930')).toBe(570)
    expect(parseClockMin('12：30')).toBe(750)
    expect(parseClockMin('  19:00 ')).toBe(1140)
    expect(parseClockMin('00:00')).toBe(0)
  })
  it('24:00 允许(当天结束),24:01 / 25:00 不行', () => {
    expect(parseClockMin('24:00')).toBe(1440)
    expect(parseClockMin('24:01')).toBeNull()
    expect(parseClockMin('25:00')).toBeNull()
  })
  it('读不懂 → null', () => {
    for (const s of ['', '10', '10:6', '10:60', '1:2:3', 'abc', '10点', '-1:00', '10:00pm']) {
      expect(parseClockMin(s)).toBeNull()
    }
  })
})

describe('fmtClockMin', () => {
  it('补零到 HH:MM', () => {
    expect(fmtClockMin(0)).toBe('00:00')
    expect(fmtClockMin(570)).toBe('09:30')
    expect(fmtClockMin(1140)).toBe('19:00')
    expect(fmtClockMin(1440)).toBe('24:00')
  })
  it('负数按 0,小数取整', () => {
    expect(fmtClockMin(-5)).toBe('00:00')
    expect(fmtClockMin(600.4)).toBe('10:00')
  })
  it('和 parseClockMin 往返一致', () => {
    for (let m = 0; m <= 1440; m += 7) expect(parseClockMin(fmtClockMin(m))).toBe(m)
  })
})

describe('spansTotal', () => {
  it('默认两段 = 7h30m', () => {
    expect(spansTotal(DEFAULT_WORK_SPANS)).toBe(450)
  })
  it('空 = 0', () => {
    expect(spansTotal([])).toBe(0)
  })
})
