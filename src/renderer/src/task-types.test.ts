// 纯 node 环境跑得起来 —— 这是刻意的:来源图标取自 ./task-source-glyphs 而不是 ./glyphs,
// 后者会经 ui-shared 拉上 preload 桥(`window.api.platform`),那样这个文件就只能在 jsdom
// 里跑,而 task-types 是个纯 helper 模块,不该有那种前提。见 task-types 文件头。

import { describe, expect, it } from 'vitest'
import type { OrgTask, TasksSnapshot } from '../../shared/tasks'
import { NO_PROJECT_LABEL, SOURCES, bucketOf, computeReport, fmtWhenOn, isProvenanceTag, projectSlices, schedTone, sourceMeta, sourceTint } from './task-types'

const TONES = ['info', 'brand-gold', 'muted']

describe('来源登记表', () => {
  it('每个来源都有名字、色档、和一枚图标组件', () => {
    for (const [kind, meta] of Object.entries(SOURCES)) {
      expect(meta.label, kind).toBeTruthy()
      expect(TONES, kind).toContain(meta.tone)
      // 图标必须是组件(2026-08-01 之前这里是一个 emoji 字符串,`📅` 会渲染成彩色 emoji)
      expect(typeof meta.icon, kind).toBe('function')
    }
  })

  it('色档能变成 CSS 颜色 —— 存档名是为了让秘书面板能改挂 class', () => {
    // 抽屉那块玻璃卡是自带明暗的,内联 var(--info) 在深色主题下会发虚,所以它按 `.is-info`
    // 自己给一档色。两处各存一份颜色早晚漂移,故颜色的唯一真值是档名。
    expect(sourceTint('info')).toBe('var(--info)')
    expect(sourceTint('brand-gold')).toBe('var(--brand-gold)')
    expect(sourceTint('muted')).toBe('var(--muted)')
  })

  it('外部来源自报的名字/图标照用,图标是组件', () => {
    const m = sourceMeta({ kind: 'x-cal', label: '某某会议', glyph: 'calendar', tone: 'info' })
    expect(m.label).toBe('某某会议')
    expect(m.tone).toBe('info')
    expect(typeof m.icon).toBe('function')
    expect(SOURCES['x-cal']).toBeUndefined()
  })

  it('没登记的 kind 有兜底,而且兜底也是组件', () => {
    const m = sourceMeta('something-new')
    expect(m.label).toBe('something-new')
    expect(typeof m.icon).toBe('function')
    expect(typeof sourceMeta('').icon).toBe('function')
  })
})

describe('isProvenanceTag —— 哪些标签只是在复述来源', () => {
  // 2026-08-01 实测用户机器上那 47 条待办:33 个标签里 31 个是来源词。
  const MEET = { kind: 'x-cal', label: '某某会议' }
  it('系统来源打的来源词标签,行里不再渲染', () => {
    expect(isProvenanceTag('会议', MEET)).toBe(true)
    expect(isProvenanceTag('秘书', 'butler')).toBe(true)
    // 外部来源自报的名字前缀也算在复述来源(「某某」之于「某某会议」)
    expect(isProvenanceTag('某某', MEET)).toBe(true)
    expect(isProvenanceTag('某某会议', MEET)).toBe(true)
  })

  it('真内容标签一个都不许碰', () => {
    expect(isProvenanceTag('SRE', 'butler')).toBe(false)
    expect(isProvenanceTag('笔记', MEET)).toBe(false)
    expect(isProvenanceTag('已确认', MEET)).toBe(false) // 插件图章标签由图章单独管
    // 别的来源的名字不算:秘书记的待办上打 #某某 是内容,不是复述
    expect(isProvenanceTag('某某', 'butler')).toBe(false)
  })

  it('手工待办上的标签是用户自己敲的 —— 哪怕字面撞上来源词也照显', () => {
    // 这是刻意的不对称:`#会议` 出现在飞书会议行上是我们自己写进去的废话,出现在手工待办上
    // 却是他本人的意思(而且那一行的图标是铅笔,压根没说"会议")。悄悄替他藏掉是本仓最忌的
    // 那类失效 —— 界面上看不出来、他也无从知道为什么。
    expect(isProvenanceTag('会议', 'manual')).toBe(false)
    expect(isProvenanceTag('某某', { kind: 'manual', label: '某某会议' })).toBe(false)
    expect(isProvenanceTag('秘书', 'manual')).toBe(false)
  })

  it('只认整词,不做子串匹配', () => {
    // 「会议纪要」「飞书群运营」是正经的内容标签,不能被"含有来源词"吃掉。
    expect(isProvenanceTag('会议纪要', MEET)).toBe(false)
    expect(isProvenanceTag('秘书处', 'butler')).toBe(false)
    expect(isProvenanceTag('周会', MEET)).toBe(false)
  })
})

describe('projectSlices —— 时间统计按项目的环形图', () => {
  const task = (id: string, tags: string[], userTags?: string[]): OrgTask =>
    ({ id, title: id, tags, userTags, state: 'TODO', recurrence: null, createdAt: '2026-11-09T00:00:00Z', source: { kind: 'manual' } }) as unknown as OrgTask
  const clock = (taskId: string, startH: number, endH: number) => ({
    id: `${taskId}-${startH}`,
    taskId,
    start: `2026-11-09T${String(startH).padStart(2, '0')}:00:00.000Z`,
    end: `2026-11-09T${String(endH).padStart(2, '0')}:00:00.000Z`
  })
  const projects = [
    { tag: '多云', color: '#5b7fd6' },
    { tag: 'selena', color: '#3f9e8a' }
  ]
  const snap = {
    version: 1,
    tasks: [
      task('a', ['多云']),
      task('b', ['会议'], ['selena', '多云']), // 两个项目标签 → 取 userTags 里靠前的 selena
      task('c', ['会议']), // 没有项目标签
      task('d', ['多云', '巡检'])
    ],
    clocks: [clock('a', 1, 3), clock('b', 3, 4), clock('c', 4, 5), clock('d', 5, 8)],
    workflow: { active: ['TODO'], done: ['DONE'] }
  } as unknown as TasksSnapshot
  const report = computeReport(snap, '2026-11-09T00:00:00.000Z', '2026-11-09T23:59:59.999Z', Date.parse('2026-11-10T00:00:00Z'))
  const H = 3600_000

  it('每条待办只归一个项目,各份加起来恰好等于总时长(饼图成立的前提)', () => {
    const s = projectSlices(report, snap, projects)
    expect(s.reduce((a, x) => a + x.ms, 0)).toBe(report.grandTotalMs)
    expect(s.map((x) => [x.label, x.ms / H])).toEqual([
      ['多云', 5],
      ['selena', 1],
      [NO_PROJECT_LABEL, 1]
    ])
  })

  it('颜色跟着项目走,未归项目那份没有项目色', () => {
    const s = projectSlices(report, snap, projects)
    expect(s.find((x) => x.tag === '多云')?.color).toBe('#5b7fd6')
    expect(s.find((x) => x.tag === null)?.color).toBeNull()
  })

  it('「未归项目」恒在最后,哪怕它最大', () => {
    const s = projectSlices(report, snap, [{ tag: 'selena', color: '#3f9e8a' }])
    expect(s.map((x) => x.label)).toEqual(['selena', NO_PROJECT_LABEL])
    expect(s[1]?.ms).toBe(6 * H)
  })

  it('一个项目都没设:整份就是一块「未归项目」', () => {
    expect(projectSlices(report, snap, [])).toEqual([{ tag: null, label: NO_PROJECT_LABEL, color: null, ms: 7 * H }])
  })
})

// 用户 2026-11-10:周二起跨两天的那件,周三在清单里掉进「逾期」—— 第二段还没做完呢。
describe('bucketOf —— 跨天的事按最后一天判逾期', () => {
  const WED = new Date(2026, 10, 11, 15).getTime()
  const base: OrgTask = { id: 'x', title: 'x', state: 'TODO', tags: [], recurrence: null, createdAt: '2026-11-01T00:00:00.000Z', source: { kind: 'manual' } }
  const tue = new Date(2026, 10, 10).toISOString()
  it('周二起跨两天 → 周三是「今天」;跨一天的对照是逾期', () => {
    expect(bucketOf({ ...base, scheduled: tue, spanDays: 2 }, WED)).toBe('today')
    expect(bucketOf({ ...base, scheduled: tue }, WED)).toBe('overdue')
  })
  it('最后一天过了照样逾期;带钟点的跨天同样算(§7:钟点写进 scheduled 之后,没钉住的照样能跨天)', () => {
    const thu = new Date(2026, 10, 12, 15).getTime()
    expect(bucketOf({ ...base, scheduled: tue, spanDays: 2 }, thu)).toBe('overdue')
    expect(bucketOf({ ...base, scheduled: new Date(2026, 10, 10, 10).toISOString(), spanDays: 2 }, WED)).toBe('today')
  })
  it('周五起跨两天 → 周末和下周一都不算逾期(段在下周一)', () => {
    const fri = new Date(2026, 10, 13).toISOString()
    expect(bucketOf({ ...base, scheduled: fri, spanDays: 2 }, new Date(2026, 10, 15, 9).getTime())).toBe('today')
    expect(bucketOf({ ...base, scheduled: fri, spanDays: 2 }, new Date(2026, 10, 16, 9).getTime())).toBe('today')
    expect(bucketOf({ ...base, scheduled: fri, spanDays: 2 }, new Date(2026, 10, 17, 9).getTime())).toBe('overdue')
  })
})

// 2026-11-14 B6:行尾「计划」原来拿 `scheduled < now` 判红 —— 只排了日期的记成当天 00:00,一早就红,
// 于是「今天的」和「真逾期的」同一个红。三档:真逾期 'over'(红)、今天带钟点已过 'late'(警示色)、其余不上色。
describe('schedTone —— 行尾「计划」那枚的颜色', () => {
  const NOW = new Date(2026, 10, 14, 15, 0).getTime()
  const base: OrgTask = { id: 'x', title: 'x', state: 'TODO', tags: [], recurrence: null, createdAt: '2026-11-01T00:00:00.000Z', source: { kind: 'manual' } }
  const at = (d: number, h = 0, m = 0): string => new Date(2026, 10, d, h, m).toISOString()

  it('今天只排了日期的:整天都不上色(原来一早就红)', () => {
    expect(schedTone({ ...base, scheduled: at(14) }, NOW)).toBeNull()
  })
  it('昨天的:红(同「逾期」分段,bucketOf)', () => {
    expect(schedTone({ ...base, scheduled: at(13) }, NOW)).toBe('over')
    expect(schedTone({ ...base, scheduled: at(13, 10) }, NOW)).toBe('over')
  })
  it('今天带钟点:开始 + 预估过了才算 late;没估按 1h;有结束钟点按结束', () => {
    expect(schedTone({ ...base, scheduled: at(14, 13) }, NOW), '13:00 + 1h = 14:00 < 15:00').toBe('late')
    expect(schedTone({ ...base, scheduled: at(14, 14, 30) }, NOW), '14:30 + 1h 还没到').toBeNull()
    expect(schedTone({ ...base, scheduled: at(14, 13), effortMin: 180 }, NOW), '13:00 + 3h 还没到').toBeNull()
    expect(schedTone({ ...base, scheduled: at(14, 13), scheduledEnd: at(14, 16) }, NOW), '结束 16:00 还没到').toBeNull()
    expect(schedTone({ ...base, scheduled: at(14, 10), scheduledEnd: at(14, 15) }, NOW), '结束 = 此刻,算过了').toBe('late')
  })
  it('跨天的、起点在昨天:今天是它的第二段,不拿昨天的钟点判 late', () => {
    expect(schedTone({ ...base, scheduled: at(13, 10), spanDays: 2 }, NOW)).toBeNull()
  })
  it('以后的、没排期的:不上色', () => {
    expect(schedTone({ ...base, scheduled: at(15, 9) }, NOW)).toBeNull()
    expect(schedTone(base, NOW)).toBeNull()
  })
})

// C11:日视图里每行都带「11-16 」前缀,信息量是零。
describe('fmtWhenOn —— 落在所看那天的只写钟点', () => {
  const DAY = new Date(2026, 10, 16).getTime()
  const at = (d: number, h = 0, m = 0): string => new Date(2026, 10, d, h, m).toISOString()
  it('当天带钟点 → 只有钟点;当天只有日期 → 空(行上整枚不画)', () => {
    expect(fmtWhenOn(at(16, 9, 5), DAY)).toBe('09:05')
    expect(fmtWhenOn(at(16), DAY)).toBe('')
  })
  it('不在那天的(逾期段里的、跨天前几天起的)照旧带日期 —— 那正是要读的信息', () => {
    expect(fmtWhenOn(at(15, 10), DAY)).toBe('11-15 10:00')
    expect(fmtWhenOn(at(14), DAY)).toBe('11-14')
  })
  it('没给 day(周 / 全部视图)= 原样 fmtDate', () => {
    expect(fmtWhenOn(at(16, 9, 5), undefined)).toBe('11-16 09:05')
    expect(fmtWhenOn(undefined, DAY)).toBe('')
  })
})
