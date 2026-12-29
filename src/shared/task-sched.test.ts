// 项目列宽(2026-11-09):设置页滑块写进 task-sched.json,坏值/越界一律钳回,不能让一列把标题挤没。
import { describe, expect, it } from 'vitest'
import { DEFAULT_PCOL_EM, EMPTY_SCHED_PREFS, PCOL_EM_MAX, PCOL_EM_MIN, coerceTaskSchedPrefs, normalizePlanRules } from './task-sched'
import { DEFAULT_PLAN_RULES, MAX_PLAN_RULES } from './task-plan'
import { DEFAULT_WORK_SPANS } from './task-capacity'

// §7(2026-11-11):容量改由工作时间段算,`dayCapMin` 整个去掉。
describe('coerceTaskSchedPrefs · workSpans', () => {
  it('缺省 = 默认两段 10:00–12:30、14:00–19:00', () => {
    expect(coerceTaskSchedPrefs({}).workSpans).toEqual([...DEFAULT_WORK_SPANS])
    expect(coerceTaskSchedPrefs(null).workSpans).toEqual([...DEFAULT_WORK_SPANS])
    expect(EMPTY_SCHED_PREFS.workSpans).toEqual([...DEFAULT_WORK_SPANS])
  })
  it('旧文件里的 dayCapMin 读到就忽略:不报错、不迁移、不出现在结果里', () => {
    const p = coerceTaskSchedPrefs({ projects: [], byTitle: {}, dayCapMin: 300, pcolEm: 8 })
    expect(p.workSpans).toEqual([...DEFAULT_WORK_SPANS])
    expect('dayCapMin' in p).toBe(false)
    expect(p.pcolEm).toBe(8)
  })
  it('workSpans 走 normalizeSpans:排序、合并、丢坏段', () => {
    const p = coerceTaskSchedPrefs({
      workSpans: [
        { start: 840, end: 900 },
        { start: 'x', end: 1 },
        { start: 540, end: 600 },
        { start: 880, end: 960 }
      ]
    })
    expect(p.workSpans).toEqual([
      { start: 540, end: 600 },
      { start: 840, end: 960 }
    ])
  })
  it('一段都读不出来 → 回默认,而不是空(空 = 每天容量 0,整板全红)', () => {
    expect(coerceTaskSchedPrefs({ workSpans: [] }).workSpans).toEqual([...DEFAULT_WORK_SPANS])
    expect(coerceTaskSchedPrefs({ workSpans: 'nope' }).workSpans).toEqual([...DEFAULT_WORK_SPANS])
  })
  it('缺省值是拷贝,改结果不污染默认常量', () => {
    const p = coerceTaskSchedPrefs({})
    ;(p.workSpans[0] as { start: number }).start = 0
    expect(DEFAULT_WORK_SPANS[0]?.start).toBe(600)
    expect(coerceTaskSchedPrefs({}).workSpans[0]?.start).toBe(600)
  })
})

describe('coerceTaskSchedPrefs · pcolEm', () => {
  it('没写 / 不是数 → 默认 7.2', () => {
    expect(coerceTaskSchedPrefs({}).pcolEm).toBe(DEFAULT_PCOL_EM)
    expect(coerceTaskSchedPrefs({ pcolEm: '10' }).pcolEm).toBe(DEFAULT_PCOL_EM)
    expect(coerceTaskSchedPrefs({ pcolEm: Number.NaN }).pcolEm).toBe(DEFAULT_PCOL_EM)
  })
  it('越界钳住,保留一位小数', () => {
    expect(coerceTaskSchedPrefs({ pcolEm: 1 }).pcolEm).toBe(PCOL_EM_MIN)
    expect(coerceTaskSchedPrefs({ pcolEm: 99 }).pcolEm).toBe(PCOL_EM_MAX)
    expect(coerceTaskSchedPrefs({ pcolEm: 9.06 }).pcolEm).toBe(9.1)
  })
})

// AI 排期规则(2026-11-11):没自定义 = 不存,这样以后改默认,没动过的人自动跟上。
describe('coerceTaskSchedPrefs · planRules', () => {
  it('没写 / 不是字符串 / 空 / 全空白 → 不存(字段都不出现)', () => {
    for (const v of [undefined, 42, null, '', '  \n '])
      expect('planRules' in coerceTaskSchedPrefs({ planRules: v })).toBe(false)
    expect('planRules' in EMPTY_SCHED_PREFS).toBe(false)
  })
  it('等于默认的(包括首尾多了空白)→ 不存', () => {
    expect(normalizePlanRules(DEFAULT_PLAN_RULES)).toBeUndefined()
    expect(normalizePlanRules(`\n${DEFAULT_PLAN_RULES}  \n`)).toBeUndefined()
    expect('planRules' in coerceTaskSchedPrefs({ planRules: DEFAULT_PLAN_RULES })).toBe(false)
  })
  it('自定义的去首尾空白后存下', () => {
    expect(coerceTaskSchedPrefs({ planRules: '  1. 周五不排活\n' }).planRules).toBe('1. 周五不排活')
  })
  it('超长截到上限', () => {
    const p = coerceTaskSchedPrefs({ planRules: 'y'.repeat(MAX_PLAN_RULES + 100) })
    expect(p.planRules).toHaveLength(MAX_PLAN_RULES)
  })
})
