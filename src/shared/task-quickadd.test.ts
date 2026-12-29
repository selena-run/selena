import { describe, expect, it } from 'vitest'
import { parseDateWord, parseQuickAdd, parseWhenWord, quickLineToDraft, quickMark, quickTasks, type QuickLine } from './task-quickadd'

const MON = new Date(2026, 10, 9, 15).getTime() // 2026-11-09 周一 15:00
const FRI = new Date(2026, 10, 13, 15).getTime()
const day = (mo: number, d: number, y = 2026): number => new Date(y, mo - 1, d).getTime()

describe('parseDateWord', () => {
  it('今天 / 明天 / 后天', () => {
    expect(parseDateWord('今天', MON)).toBe(day(11, 9))
    expect(parseDateWord('明天', MON)).toBe(day(11, 10))
    expect(parseDateWord('后天', MON)).toBe(day(11, 11))
  })
  it('周X = 本周那天;已经过了就是下周;下周X 恒为下一周', () => {
    expect(parseDateWord('周四', MON)).toBe(day(11, 12))
    expect(parseDateWord('周一', MON)).toBe(day(11, 9))
    expect(parseDateWord('周四', FRI)).toBe(day(11, 19))
    expect(parseDateWord('周日', MON)).toBe(day(11, 15))
    expect(parseDateWord('下周二', MON)).toBe(day(11, 17))
    expect(parseDateWord('下周二', FRI)).toBe(day(11, 17))
  })
  it('M-D 默认今年,比今天早两个月以上算明年;非法日期给 null', () => {
    expect(parseDateWord('11-20', MON)).toBe(day(11, 20))
    expect(parseDateWord('1-5', MON)).toBe(day(1, 5, 2027))
    expect(parseDateWord('2027-03-01', MON)).toBe(day(3, 1, 2027))
    expect(parseDateWord('2-30', MON)).toBeNull()
    expect(parseDateWord('下下周', MON)).toBeNull()
  })
})

describe('parseQuickAdd —— 比稿页那段示例', () => {
  const text = `+多云迁移
写 B 区切流方案 !A ~3h ^周四
评审 DNS 回切脚本 ~1h

+AI网关
限流配置梳理 ~1:30 @周二
回复审计组邮件 ~15m +合规审计 #合规
灰度监控看板 ~3x +K8s切流`
  const lines = parseQuickAdd(text, MON)
  const tasks = quickTasks(lines)

  it('行号对得上原文,空行 / 上下文行也在', () => {
    expect(lines.map((l) => l.kind)).toEqual(['ctx', 'task', 'task', 'blank', 'ctx', 'task', 'task', 'task'])
    expect(tasks.map((t) => t.line)).toEqual([1, 2, 5, 6, 7])
  })
  it('单独一行 +项目 对下面的行生效,行内 +项目 覆盖它', () => {
    expect(tasks.map((t) => t.project)).toEqual(['多云迁移', '多云迁移', 'AI网关', '合规审计', 'K8s切流'])
  })
  it('记号各归各位,标题里不留记号', () => {
    const [a, , c, d] = tasks
    expect(a).toMatchObject({ title: '写 B 区切流方案', priority: 'A', effortMin: 180, deadline: day(11, 12) })
    expect(c).toMatchObject({ title: '限流配置梳理', effortMin: 90, scheduled: day(11, 10) })
    expect(d).toMatchObject({ title: '回复审计组邮件', effortMin: 15, tags: ['合规'] })
  })
  it('看不懂的记号进 errs,不并进标题', () => {
    const e = tasks[4]
    expect(e?.title).toBe('灰度监控看板')
    expect(e?.errs).toEqual(['~3x'])
    expect(e?.effortMin).toBeUndefined()
  })
  it('[#B] 与 !b 同义;C++ / a+b 不是记号', () => {
    const [x, y] = quickTasks(parseQuickAdd('修 C++ 构建 [#B]\n算 a+b !b', MON))
    expect(x).toMatchObject({ title: '修 C++ 构建', priority: 'B' })
    expect(y).toMatchObject({ title: '算 a+b', priority: 'B' })
  })
})

describe('parseQuickAdd —— 名字带空格的 +[..] / #[..]', () => {
  it('行内 +[AI 网关] 整体是项目,不把「网关」并进标题;【】同义', () => {
    const [a, b] = quickTasks(parseQuickAdd('改限流 +[AI 网关] ~1h\n写文档 +【AI 网关】 #[对外 文档]', MON))
    expect(a).toMatchObject({ title: '改限流', project: 'AI 网关', effortMin: 60, errs: [] })
    expect(b).toMatchObject({ title: '写文档', project: 'AI 网关', tags: ['对外 文档'], errs: [] })
  })
  it('单独一行 +[AI 网关] 是上下文行', () => {
    const lines = parseQuickAdd('+[AI 网关]\n改限流\n+【多云 迁移】\n切流', MON)
    expect(lines.map((l) => l.kind)).toEqual(['ctx', 'task', 'ctx', 'task'])
    expect(quickTasks(lines).map((t) => [t.title, t.project])).toEqual([
      ['改限流', 'AI 网关'],
      ['切流', '多云 迁移']
    ])
  })
  it('括号里首尾空白不算名字;空括号 / 没闭合进 errs', () => {
    expect(quickTasks(parseQuickAdd('x +[ AI 网关 ]', MON))[0]?.project).toBe('AI 网关')
    const [e] = quickTasks(parseQuickAdd('改限流 +[] +[AI 网关', MON))
    expect(e).toMatchObject({ title: '改限流 网关', errs: ['+[]', '+[AI'] })
    expect(e?.project).toBeUndefined()
    // 没闭合、后面碰巧有个 `[#A]`:不能把中间的标题连同 `[#A]` 吞成项目名。
    expect(quickTasks(parseQuickAdd('+[AI 写方案 [#A]', MON))[0]).toMatchObject({ title: '写方案', priority: 'A', errs: ['+[AI'] })
    // 单独一行没闭合:不是上下文行,也建不出待办。
    expect(parseQuickAdd('+[AI', MON)[0]).toMatchObject({ kind: 'task', title: '', errs: ['+[AI'] })
  })
  it('括号写法只在词首认:a+[b c] / [#A] 不受影响', () => {
    const [x] = quickTasks(parseQuickAdd('算 a+[b c] [#A]', MON))
    expect(x).toMatchObject({ title: '算 a+[b c]', priority: 'A' })
    expect(x?.project).toBeUndefined()
  })
  it('quickMark:带空白才包括号,名字里有 [ ] 换【】', () => {
    expect(quickMark('+', 'SRE')).toBe('+SRE')
    expect(quickMark('+', 'AI 网关')).toBe('+[AI 网关]')
    expect(quickMark('#', 'a ]b')).toBe('#【a ]b】')
    expect(quickMark('#', 'x [y')).toBe('#【x [y】')
    // 往返:写出来的再解析回同一个名字。
    for (const n of ['AI 网关', 'a ]b', 'x [y']) expect(quickTasks(parseQuickAdd(`x ${quickMark('+', n)}`, MON))[0]?.project).toBe(n)
  })
})

describe('钟点(@周一15:00 / @周一 15:00 / @15:00)', () => {
  const at = (mo: number, d: number, h: number, mi = 0): number => new Date(2026, mo - 1, d, h, mi).getTime()
  const one = (s: string) => quickTasks(parseQuickAdd(s, MON))[0]

  it('parseWhenWord:紧贴 / 只写钟点 = 今天 / 全角冒号 / 数字日期', () => {
    expect(parseWhenWord('周四15:00', MON)).toBe(at(11, 12, 15))
    expect(parseWhenWord('15:00', MON)).toBe(at(11, 9, 15))
    expect(parseWhenWord('明天9：30', MON)).toBe(at(11, 10, 9, 30))
    expect(parseWhenWord('11-2015:00', MON)).toBe(at(11, 20, 15))
    expect(parseWhenWord('周四', MON)).toBe(day(11, 12))
  })
  it('越界 / 0:00 / 日期读不懂 都给 null', () => {
    for (const w of ['周四25:00', '周四9:60', '周四0:00', '下下周9:00', '9:5']) expect(parseWhenWord(w, MON)).toBeNull()
  })
  it('隔一个空格的钟点只认紧跟在日期记号后面的那个词', () => {
    expect(one('评审 @周四 15:00 ~1h')).toMatchObject({ title: '评审', scheduled: at(11, 12, 15), errs: [] })
    expect(one('交材料 ^周五 17:30')).toMatchObject({ title: '交材料', deadline: at(11, 13, 17, 30) })
    // 不紧跟:照旧是标题(否则「15:00 的会前准备」这种标题会被吃掉钟点)。
    expect(one('准备 15:00 会议 @周四')).toMatchObject({ title: '准备 15:00 会议', scheduled: day(11, 12) })
    expect(one('同步 @周四 ~1h 15:00')).toMatchObject({ title: '同步 15:00', scheduled: day(11, 12) })
    // 已经带钟点的后面再来一个:不改写,进标题。
    expect(one('x @周四9:00 15:00')).toMatchObject({ title: 'x 15:00', scheduled: at(11, 12, 9) })
  })
  it('日期后面跟着越界的钟点:进 errs,日期保留', () => {
    expect(one('x @周四 25:00')).toMatchObject({ title: 'x', scheduled: day(11, 12), errs: ['25:00'] })
    expect(one('x @周四0:00')).toMatchObject({ title: 'x', errs: ['@周四0:00'] })
  })
  it('草稿:计划日带钟点 = 钉住;只写日期不钉;截止带钟点用那个钟点', () => {
    const a = quickLineToDraft(one('评审 @周四15:00 ^周五17:30') as QuickLine)
    expect(new Date(a['scheduled'] as string).getTime()).toBe(at(11, 12, 15))
    expect(a['pinned']).toBe(true)
    expect(new Date(a['deadline'] as string).getTime()).toBe(at(11, 13, 17, 30))
    expect(a['scheduledEnd']).toBeUndefined()
    const b = quickLineToDraft(one('评审 @周四 ^周五') as QuickLine)
    expect(b['pinned']).toBeUndefined()
    expect(new Date(b['deadline'] as string).getHours()).toBe(18)
  })
})

describe('quickLineToDraft', () => {
  it('项目和标签进 userTags(不进 tags);截止落 18:00,计划日留 0 点', () => {
    const [l] = quickTasks(parseQuickAdd('写方案 +多云迁移 #文档 ~2h @明天 ^周四', MON))
    if (!l) throw new Error('该解析出一条')
    const d = quickLineToDraft(l)
    expect(d['userTags']).toEqual(['多云迁移', '文档'])
    expect(d['tags']).toBeUndefined()
    expect(d['effortMin']).toBe(120)
    expect(new Date(d['scheduled'] as string).getHours()).toBe(0)
    expect(new Date(d['deadline'] as string).getHours()).toBe(18)
  })
})
