import { describe, expect, it } from 'vitest'
import { parseQuickAdd, quickTasks } from '../../shared/task-quickadd'
import { applyQuickCand, buildQuickMenu, isFull, matchQuickToken, type QuickSources } from './task-quickadd-complete'

const FRI = new Date(2026, 10, 13, 15).getTime() // 2026-11-13 周五

const SRC: QuickSources = {
  projects: [
    { tag: '多云迁移', color: '#5b7fd6' },
    { tag: 'SRE', color: '#3f9e8a' },
    { tag: '成本治理', color: '#c0803a' }
  ],
  tasks: [
    ...Array.from({ length: 12 }, () => ({ tags: [], userTags: ['多云迁移', '文档'] })),
    ...Array.from({ length: 8 }, () => ({ tags: ['SRE'], userTags: ['复盘'] })),
    { tags: ['会议'], userTags: [] },
    { tags: [], userTags: ['文档', '文档'] }
  ]
}

/** 光标放在 `|` 那儿。 */
function at(s: string): [string, number] {
  const i = s.indexOf('|')
  return [s.slice(0, i) + s.slice(i + 1), i]
}
const menu = (s: string) => buildQuickMenu(...at(s), SRC, FRI)
function need<T>(x: T | null | undefined): T {
  if (x == null) throw new Error('expected a value')
  return x
}
const texts = (s: string) => menu(s)?.items.map((c) => c.text)

describe('matchQuickToken —— 和解析器同一条判据', () => {
  it('行首或空白之后的 + # @ ^ 才弹', () => {
    expect(matchQuickToken(...at('测试 +|'))).toMatchObject({ sigil: '+', token: '' })
    expect(matchQuickToken(...at('+SR|'))).toMatchObject({ sigil: '+', token: 'SR', start: 0 })
    expect(matchQuickToken(...at('a\n#文|'))).toMatchObject({ sigil: '#', token: '文', start: 2 })
    expect(matchQuickToken(...at('x ^周|'))).toMatchObject({ sigil: '^', token: '周' })
  })
  it('词中间的不弹:C++ / a+b / 提醒运维@ / [#A]', () => {
    expect(matchQuickToken(...at('升级 C++|'))).toBeNull()
    expect(matchQuickToken(...at('a+b|'))).toBeNull()
    expect(matchQuickToken(...at('提醒运维@|'))).toBeNull()
    expect(matchQuickToken(...at('x [#|'))).toBeNull()
  })
  it('! 和 ~ 不补', () => {
    expect(matchQuickToken(...at('x !|'))).toBeNull()
    expect(matchQuickToken(...at('x ~|'))).toBeNull()
  })
  it('记号后面有空格 = 这个词打完了,不弹', () => {
    expect(matchQuickToken(...at('+SRE |'))).toBeNull()
  })
  it('光标在词中间:token 只取光标前,wordEnd 到整词末尾', () => {
    expect(matchQuickToken(...at('x +多云|迁移 y'))).toMatchObject({ token: '多云', end: 5, wordEnd: 7 })
  })
})

describe('+项目', () => {
  it('空查询按总条数排(含 tags 镜像里的那份)', () => {
    expect(texts('x +|')).toEqual(['多云迁移', 'SRE', '成本治理'])
    expect(menu('x +|')?.items[0]?.meta).toBe('12 条')
  })
  it('拼音首字母直达中文项目;没有精确同名时底部挂「新建」', () => {
    const m = menu('切流演练 +dy|')
    expect(m?.items.map((c) => [c.kind, c.text])).toEqual([
      ['project', '多云迁移'],
      ['new', 'dy']
    ])
  })
  it('错字:近似项排第一,新建在最后', () => {
    expect(menu('x +云迁|')?.items.map((c) => c.kind)).toEqual(['project', 'new'])
  })
  it('精确同名不挂新建', () => {
    expect(menu('+SRE|')?.items.map((c) => c.kind)).toEqual(['project'])
  })
  it('草稿里别的行新写的项目也是候选;正在打的这个不算', () => {
    const m = menu('a +K8s升级\nb +K|')
    expect(m?.items.map((c) => [c.text, c.meta, c.fresh])).toEqual([
      ['K8s升级', '本次新写', true],
      ['K', '新建项目 · 加入时设成项目', true]
    ])
  })
})

describe('#标签', () => {
  it('只收 userTags、剔掉项目、按次数;同一条里重复只算一次', () => {
    expect(texts('x #|')).toEqual(['文档', '复盘'])
    expect(menu('x #|')?.items[0]?.meta).toBe('13')
  })
  it('没有候选时打了字 → 只剩「新标签」', () => {
    expect(menu('x #zzz|')?.items.map((c) => [c.kind, c.text])).toEqual([['new', 'zzz']])
  })
  it('一个标签都没有、什么也没打 → 不弹', () => {
    expect(buildQuickMenu(...at('x #|'), { projects: [], tasks: [] }, FRI)).toBeNull()
  })
})

describe('@ / ^ 日期', () => {
  it('空查询:同一天只留一个说法,按日期排(今天周五)', () => {
    expect(texts('x @|')).toEqual(['今天', '明天', '后天', '周一', '周二', '周三', '周四', '下周五', '下周六', '下周日'])
  })
  it('@周:周X 前缀档在前、按日期;本周已过的标出来', () => {
    const m = menu('x @周|')
    expect(m?.items.slice(0, 4).map((c) => [c.text, c.meta, !!c.warn])).toEqual([
      ['周五', '11-13 · 今天', false],
      ['周六', '11-14 · 明天', false],
      ['周日', '11-15 · 后天', false],
      ['周一', '11-16 · 本周已过 → 下周', true]
    ])
  })
  it('拼音:@mt → 明天', () => {
    expect(texts('x @mt|')?.[0]).toBe('明天')
  })
  it('数字前缀列出往后两个月里匹配的日子', () => {
    expect(texts('x @11-2|')).toEqual(['11-20', '11-21', '11-22', '11-23', '11-24', '11-25', '11-26', '11-27', '11-28', '11-29'])
  })
  it('^ 不早于同一行的 @计划日,并说明截止是 18:00', () => {
    const m = menu('写方案 @周一 ^|')
    expect(m?.head).toBe('截止默认当天 18:00,可接钟点(^周四17:00) · 不早于计划日 11-16')
    expect(m?.items[0]).toMatchObject({ text: '周一', meta: '11-16 · 本周已过 → 下周 · 同计划日' })
    expect(m?.items.some((c) => c.text === '今天')).toBe(false)
  })
  it('计划日带钟点时,「同一天」仍是第一条候选(按那天 0 点比,不按钟点比)', () => {
    for (const s of ['写方案 @周一15:00 ^|', '写方案 @周一 15:00 ^|']) {
      expect(menu(s)?.items[0]).toMatchObject({ text: '周一', meta: '11-16 · 本周已过 → 下周 · 同计划日' })
    }
  })
  it('日期后面紧贴着打钟点:菜单让开(不在 @周一1 上抢回车)', () => {
    expect(menu('x @周一1|')).toBeNull()
    expect(menu('x @周一15:00|')).toBeNull()
  })
})

describe('名字带空格:补成 +[..],括号里接着补', () => {
  const SP: QuickSources = {
    projects: [
      { tag: 'AI', color: '#5b7fd6' },
      { tag: 'AI 网关', color: '#3f9e8a' }
    ],
    tasks: [{ tags: [], userTags: ['对外 文档'] }]
  }
  const m2 = (s: string) => buildQuickMenu(...at(s), SP, FRI)

  it('截图那一幕:+AI 选「AI 网关」→ 补成 +[AI 网关] ,解析出来是这个项目', () => {
    const [v, c] = at('改限流 +AI|')
    const m = need(buildQuickMenu(v, c, SP, FRI))
    expect(m.items.map((x) => x.text)).toEqual(['AI', 'AI 网关'])
    const r = applyQuickCand(v, m.trigger, need(m.items[1]))
    expect(r).toMatchObject({ value: '改限流 +[AI 网关] ', caret: 13 })
    expect(quickTasks(parseQuickAdd(r.value, FRI))[0]).toMatchObject({ title: '改限流', project: 'AI 网关' })
  })
  it('#标签同理', () => {
    const [v, c] = at('x #对|')
    const m = need(buildQuickMenu(v, c, SP, FRI))
    expect(applyQuickCand(v, m.trigger, need(m.items[0])).value).toBe('x #[对外 文档] ')
  })
  it('括号里打到一半(含空格)照样弹,token 是括号里光标前那截;【】同义', () => {
    expect(matchQuickToken(...at('x +[AI 网|'))).toMatchObject({ sigil: '+', token: 'AI 网', start: 2, wrap: '[' })
    expect(matchQuickToken(...at('x #【对外 |'))).toMatchObject({ sigil: '#', token: '对外', wrap: '【' })
    expect(m2('x +[AI 网|')?.items.map((x) => [x.kind, x.text])).toEqual([
      ['project', 'AI 网关'],
      ['new', 'AI 网']
    ])
    expect(m2('x +【|')?.items.map((x) => x.text)).toEqual(['AI', 'AI 网关'])
  })
  it('光标在闭合的括号里:整段连 ] 一起换,不留半截', () => {
    const [v, c] = at('x +[AI 网|关] ~1h')
    const m = need(buildQuickMenu(v, c, SP, FRI))
    expect(m.trigger.wordEnd).toBe(v.indexOf(']') + 1)
    expect(applyQuickCand(v, m.trigger, need(m.items[0])).value).toBe('x +[AI 网关] ~1h')
  })
  it('没闭合、后面恰好有 [#A]:不把中间的标题和 [#A] 吞掉', () => {
    const [v, c] = at('+[AI 网| 写方案 [#A]')
    const m = need(buildQuickMenu(v, c, SP, FRI))
    expect(applyQuickCand(v, m.trigger, need(m.items[0])).value).toBe('+[AI 网关] 写方案 [#A]')
  })
  it('补成不带空格的名字就不包括号:+[A| → +AI', () => {
    const [v, c] = at('x +[A|')
    const m = need(buildQuickMenu(v, c, SP, FRI))
    expect(applyQuickCand(v, m.trigger, need(m.items[0])).value).toBe('x +AI ')
  })
  it('括号里恒不算已打全(⏎ 要补全,不然换行把这个词拆坏);跨过 ] 就不弹', () => {
    const m = need(m2('x +[AI 网关|]'))
    expect(isFull(m.trigger, m.items[0])).toBe(false)
    const u = need(m2('x +[AI|'))
    expect(isFull(u.trigger, u.items[0])).toBe(false)
    expect(matchQuickToken(...at('x +[AI 网关]|'))).toBeNull()
    expect(matchQuickToken(...at('x +[AI 网关] |'))).toBeNull()
  })
  it('前面已经有闭合的括号词,后面的 # 照常弹', () => {
    expect(matchQuickToken(...at('x +[AI 网关] #|'))).toMatchObject({ sigil: '#', token: '' })
  })
})

describe('isFull / applyQuickCand', () => {
  it('已打全 = 补进去正文不变;光标在词中间不算', () => {
    const m = need(menu('+SRE|'))
    expect(isFull(m.trigger, m.items[0])).toBe(true)
    const m2 = need(menu('+S|RE'))
    expect(isFull(m2.trigger, m2.items[0])).toBe(false)
    const m3 = need(menu('+sre|'))
    expect(isFull(m3.trigger, m3.items[0])).toBe(false) // 大小写不同 ⇒ ⏎ 会补成 SRE
  })
  it('整词替换 + 补一个空格,光标落在空格后', () => {
    const [v, c] = at('x +多云|迁移')
    const m = need(buildQuickMenu(v, c, SRC, FRI))
    expect(applyQuickCand(v, m.trigger, need(m.items[0]))).toMatchObject({ value: 'x +多云迁移 ', caret: 8 })
  })
  it('后面已经有空格就不再补,光标跨过它', () => {
    const [v, c] = at('x +dy| ~1h')
    const m = need(buildQuickMenu(v, c, SRC, FRI))
    expect(applyQuickCand(v, m.trigger, need(m.items[0]))).toMatchObject({ value: 'x +多云迁移 ~1h', caret: 8 })
  })
})
