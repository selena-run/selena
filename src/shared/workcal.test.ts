// 法定节假日 / 调休的判据。输入用仓库里打包的 holiday-cn 原文件(resources/holidays-cn),
// 不手写假数据 —— 手写的表会和真表一起错。
import { readFileSync } from 'fs'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  coerceHolidayYear,
  coerceOverrides,
  coverage,
  dayInfo,
  isWorkday,
  mergeHolidayYears,
  setWorkcal,
  uncoveredYears,
  type HolidayYear
} from './workcal'

const load = (y: number): HolidayYear =>
  coerceHolidayYear(JSON.parse(readFileSync(join(__dirname, '../../resources/holidays-cn', `${y}.json`), 'utf8'))) as HolidayYear
const d = (s: string): number => new Date(`${s}T00:00:00`).getTime()

afterEach(() => setWorkcal({ years: [], overrides: {}, changes: [] }))

describe('dayInfo / isWorkday', () => {
  it('没设表 = 全部按周末猜,source 标 fallback', () => {
    expect(dayInfo(d('2026-10-01'))).toEqual({ kind: 'work', source: 'fallback' })
    expect(dayInfo(d('2026-10-10'))).toEqual({ kind: 'weekend', source: 'fallback' })
    expect(coverage(2026)).toBe('none')
  })

  it('2026 国庆:10-01(周四)~10-07 放假,09-20(周日)、10-10(周六)补班', () => {
    setWorkcal({ years: [load(2026)], overrides: {}, changes: [] })
    for (const s of ['2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07']) {
      expect(isWorkday(d(s)), s).toBe(false)
      expect(dayInfo(d(s))).toMatchObject({ kind: 'holiday', name: '国庆节', source: 'official' })
    }
    // 落在周末的法定假也是 holiday(有名字),不是平常的 weekend
    expect(dayInfo(d('2026-10-03')).kind).toBe('holiday')
    expect(dayInfo(d('2026-09-20'))).toMatchObject({ kind: 'makeup', source: 'official' })
    expect(dayInfo(d('2026-10-10'))).toMatchObject({ kind: 'makeup', source: 'official' })
    expect(isWorkday(d('2026-10-10'))).toBe(true)
    expect(dayInfo(d('2026-10-08'))).toEqual({ kind: 'work', source: 'official' })
    expect(dayInfo(d('2026-10-11'))).toEqual({ kind: 'weekend', source: 'official' })
  })

  it('2027 元旦:01-01(周五)放假;年份跨过去也查对的那张表', () => {
    setWorkcal({ years: [load(2026), load(2027)], overrides: {}, changes: [] })
    expect(dayInfo(d('2026-12-31'))).toEqual({ kind: 'work', source: 'official' })
    expect(dayInfo(d('2027-01-01'))).toMatchObject({ kind: 'holiday', name: '元旦' })
    expect(dayInfo(d('2027-01-04'))).toEqual({ kind: 'work', source: 'official' })
    expect(dayInfo(d('2027-01-31'))).toMatchObject({ kind: 'makeup', name: '春节' })
  })

  it('没收录的年份退回周末规则,并且能被问出来', () => {
    setWorkcal({ years: [load(2026)], overrides: {}, changes: [] })
    expect(dayInfo(d('2027-01-01'))).toEqual({ kind: 'work', source: 'fallback' })
    expect(coverage(2027)).toBe('none')
    expect(uncoveredYears([d('2026-12-31'), d('2027-01-01'), d('2027-01-02')])).toEqual([2027])
  })

  it('人手覆盖优先于官方表', () => {
    setWorkcal({
      years: [load(2026)],
      overrides: { '2026-10-01': { off: false }, '2026-11-23': { off: true, name: '年假' }, '2026-11-21': { off: false } },
      changes: []
    })
    expect(dayInfo(d('2026-10-01'))).toEqual({ kind: 'work', source: 'manual' })
    expect(dayInfo(d('2026-11-23'))).toEqual({ kind: 'holiday', name: '年假', source: 'manual' })
    expect(dayInfo(d('2026-11-21'))).toEqual({ kind: 'makeup', source: 'manual' })
  })
})

describe('coerceHolidayYear', () => {
  it('丢掉形状不对 / 不属于这一年的天,排序去重', () => {
    const y = coerceHolidayYear({
      year: 2030,
      papers: ['u', 3],
      days: [
        { name: 'b', date: '2030-02-01', isOffDay: true },
        { name: 'a', date: '2030-01-01', isOffDay: true },
        { name: 'x', date: '2029-12-31', isOffDay: true },
        { name: 'y', date: '2030-1-2', isOffDay: true },
        { name: 'z', date: '2030-01-03', isOffDay: 'yes' },
        { name: 'a2', date: '2030-01-01', isOffDay: false }
      ]
    })
    expect(y).toEqual({
      year: 2030,
      papers: ['u'],
      days: [
        { name: 'a2', date: '2030-01-01', isOffDay: false },
        { name: 'b', date: '2030-02-01', isOffDay: true }
      ]
    })
    expect(coerceHolidayYear({ year: 'x', days: [] })).toBeNull()
    expect(coerceHolidayYear({ year: 2030 })).toBeNull()
  })
})

describe('mergeHolidayYears(按年:新增保留、变了整年替换)', () => {
  const y = (year: number, days: Array<[string, boolean]>, papers: string[] = []): HolidayYear => ({
    year,
    papers,
    days: days.map(([date, isOffDay]) => ({ name: 'n', date, isOffDay }))
  })

  it('远端多出来的年份新增', () => {
    const r = mergeHolidayYears([y(2026, [['2026-01-01', true]])], [y(2027, [['2027-01-01', true]])])
    expect(r.years.map((x) => x.year)).toEqual([2026, 2027])
    expect(r.changed).toEqual([{ year: 2027, kind: 'added' }])
  })

  it('同一年内容变了 → 整年替换(撤掉的那天跟着消失)', () => {
    const local = y(2027, [['2027-01-01', true], ['2027-01-30', false]])
    const remote = y(2027, [['2027-01-01', true]])
    const r = mergeHolidayYears([local], [remote])
    expect(r.years[0]).toBe(remote)
    expect(r.changed).toEqual([{ year: 2027, kind: 'updated' }])
  })

  it('内容一样(哪怕对象不同)不算变', () => {
    const r = mergeHolidayYears([y(2026, [['2026-01-01', true]])], [y(2026, [['2026-01-01', true]])])
    expect(r.changed).toEqual([])
  })

  it('远端空 days 不覆盖;本地有远端没给的原样保留', () => {
    const keep = y(2025, [['2025-01-01', true]])
    const cur = y(2026, [['2026-01-01', true]])
    const r = mergeHolidayYears([keep, cur], [y(2026, [])])
    expect(r.years).toEqual([keep, cur])
    expect(r.changed).toEqual([])
  })

  it('真文件和自己比:不变', () => {
    const a = load(2026)
    expect(mergeHolidayYears([a], [load(2026)]).changed).toEqual([])
  })
})

describe('coerceOverrides', () => {
  it('只留日期合法、off 是布尔的', () => {
    expect(coerceOverrides({ '2026-11-23': { off: true, name: ' 年假 ' }, bad: { off: true }, '2026-11-24': { off: 1 } })).toEqual({
      '2026-11-23': { off: true, name: '年假' }
    })
    expect(coerceOverrides(null)).toEqual({})
  })
})
