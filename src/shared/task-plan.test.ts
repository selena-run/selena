import { describe, expect, it } from 'vitest'
import type { OrgTask } from './tasks'
import { DEFAULT_PLAN_RULES, MAX_PLAN_RULES, extractJson, planPrompt, planTaskIn, stripUrls, validatePlan, type PlanItem } from './task-plan'

const TOKEN = 'disposable_login_token=eyJhbGciOiJIUzI1NiJ9.SECRET'
const meeting: OrgTask = {
  id: 'imp:lark:1',
  title: '多云迁移周会 https://vc.feishu.cn/j/123?' + TOKEN,
  notes: '会前看 https://x.feishu.cn/docx/abc?' + TOKEN,
  sourceInfo: `[加入会议](https://vc.feishu.cn/j/123?${TOKEN})`,
  room: '3F-会议室A',
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  source: { kind: 'lark-calendar', externalId: '1' },
  priority: 'A',
  effortMin: 90
}

describe('喂给模型的输入 —— 票据不出门', () => {
  it('planTaskIn 是白名单:没有 notes / sourceInfo / room,标题里的链接也剥掉', () => {
    const t = planTaskIn(meeting, 't1', '多云迁移')
    const text = planPrompt({ days: [], tasks: [t], note: '', today: '2026-11-09' })
    expect(text).not.toContain('disposable_login_token')
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('feishu.cn')
    expect(text).not.toContain('3F-会议室A')
    expect(text).not.toContain('会前看')
    expect(t).toEqual({ key: 't1', title: '多云迁移周会', priority: 'A', effort: '1h30m', project: '多云迁移' })
  })
  it('stripUrls 不动没有链接的字', () => {
    expect(stripUrls('1、mongodb 为什么没采用双写')).toBe('1、mongodb 为什么没采用双写')
  })
})

// 排期规则可在设置里改(2026-11-11)。默认那份必须和改之前的提示词**逐字节一样** —— 下面这段原文是
// 拆出 `DEFAULT_PLAN_RULES` 之前从旧 planPrompt 原样跑出来的,别跟着代码改它。
const PROMPT_IN = {
  days: [{ date: '2026-11-10', weekday: '二', meetings: '10:00-11:00 周会', freeMin: 300, fixed: ['x'] }],
  tasks: [{ key: 't1', title: '写文档', priority: 'A', effort: '2h', deadline: '2026-11-12', project: 'selena' }],
  note: '周四下午留给复盘',
  today: '2026-11-09'
}
const PROMPT_BEFORE = [
  '你在帮一位工程师把待办排进接下来几个工作日。只排先后和哪一天,不排钟点。',
  '今天是 2026-11-09。',
  '',
  '## 每天的情况(freeMin = 扣掉会议和已固定事项之后还能排的分钟数)',
  '[{"date":"2026-11-10","weekday":"二","meetings":"10:00-11:00 周会","freeMin":300,"fixed":["x"]}]',
  '',
  '## 要排的待办(effort 没写的按 1h 估;priority A 最急,没标按 B)',
  '[{"key":"t1","title":"写文档","priority":"A","effort":"2h","deadline":"2026-11-12","project":"selena"}]',
  '',
  '## 补充要求(用户原话,可能为空)',
  '周四下午留给复盘',
  '',
  '## 规则',
  '1. 截止近的、A 级的、需要整块时间的往前排;同一项目的尽量放在一起。',
  '2. 一天里排的总量不要超过当天的 freeMin。实在放不下的留在 leftover 里并说明原因,不要硬塞。',
  '3. 只有当没有哪一天放得下整块时才让它跨天(spans 里写跨几天);能放进一天的不要跨。跨 N 天的事每天固定占 effortMin/N,所以跨的那几天每天都要放得下这一份。',
  '4. 补充要求里如果说某天某段时间不排活(比如"周四下午留给复盘"),把那段估成分钟写进 reserve,并在排的时候避开。',
  '5. 每一条都给一句不超过 30 字的中文理由。',
  '',
  '只输出一个 JSON 对象,不要任何别的文字,形状:',
  '{"days":[{"date":"YYYY-MM-DD","order":["t1","t2"]}],"spans":{"t3":2},"why":{"t1":"理由"},"reserve":[{"date":"YYYY-MM-DD","minutes":120}],"reserveWhy":"一句话","leftover":[{"key":"t9","why":"原因"}]}'
].join('\n')

describe('planPrompt · 可改的排期规则', () => {
  it('没给 / 空 / 全空白 / 等于默认 → 和拆分前逐字节一样', () => {
    expect(planPrompt(PROMPT_IN)).toBe(PROMPT_BEFORE)
    expect(planPrompt({ ...PROMPT_IN, rules: '' })).toBe(PROMPT_BEFORE)
    expect(planPrompt({ ...PROMPT_IN, rules: ' \n\t ' })).toBe(PROMPT_BEFORE)
    expect(planPrompt({ ...PROMPT_IN, rules: DEFAULT_PLAN_RULES })).toBe(PROMPT_BEFORE)
  })
  it('自定义规则只换掉 ## 规则 下面那段;开头、数据段、JSON 形状原样', () => {
    const custom = '1. 周五下午不排写代码的活。\n2. 同一项目的放一起。'
    const got = planPrompt({ ...PROMPT_IN, rules: `\n${custom}\n\n` })
    const [head, tail] = PROMPT_BEFORE.split(`## 规则\n${DEFAULT_PLAN_RULES}\n`) as [string, string]
    expect(got).toBe(`${head}## 规则\n${custom}\n${tail}`)
    expect(got).not.toContain('截止近的')
    expect(got.endsWith('"leftover":[{"key":"t9","why":"原因"}]}')).toBe(true)
  })
  it('超长的截到上限', () => {
    const got = planPrompt({ ...PROMPT_IN, rules: 'x'.repeat(MAX_PLAN_RULES + 500) })
    expect(got).toContain(`## 规则\n${'x'.repeat(MAX_PLAN_RULES)}\n\n只输出`)
    expect(got).not.toContain('x'.repeat(MAX_PLAN_RULES + 1))
  })
})

describe('extractJson', () => {
  it('抠出包在话里 / 代码块里的 JSON;读不懂给 null', () => {
    expect(extractJson('好的:\n```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(extractJson('没有')).toBeNull()
    expect(extractJson('{坏的}')).toBeNull()
  })
})

describe('validatePlan —— 模型的输出不可信', () => {
  const days = ['2026-11-09', '2026-11-10', '2026-11-11']
  const keys = new Map([['t1', 'A'], ['t2', 'B'], ['t3', 'C'], ['t4', 'D']])
  const fixed: PlanItem[] = [{ id: 'P', day: 1, span: 1, rank: 0 }]
  const free = [300, 120, 480]

  it('未知 id / 重复 / 期间外日期丢掉;漏掉的回待排并说明', () => {
    const d = validatePlan(
      {
        days: [
          { date: '2026-11-09', order: ['t1', 'tX', 't1', 't2'] },
          { date: '2026-12-01', order: ['t3'] }
        ],
        why: { t1: '截止最近' },
        leftover: [{ key: 't4', why: '放不下' }]
      },
      { days, keys, fixed, free }
    )
    const by = new Map(d.items.map((i) => [i.id, i]))
    expect(by.get('A')).toMatchObject({ day: 0, rank: 0, why: '截止最近' })
    expect(by.get('B')).toMatchObject({ day: 0, rank: 1 })
    expect(by.get('C')).toMatchObject({ day: -1, why: '模型没有给它排位置' })
    expect(by.get('D')).toMatchObject({ day: -1, why: '放不下' })
    expect(d.items.filter((i) => i.id === 'A')).toHaveLength(1)
    expect(by.has('tX')).toBe(false)
  })
  it('📌 原样保留且标 fixed;模型把它排到别处也不理(它不在别名表里)', () => {
    const d = validatePlan({ days: [{ date: '2026-11-09', order: ['P', 't1'] }] }, { days, keys, fixed, free })
    expect(d.items.find((i) => i.id === 'P')).toMatchObject({ day: 1, fixed: true })
    expect(d.items.filter((i) => i.id === 'P')).toHaveLength(1)
  })
  it('跨天钳在期间里;留出钳在 [0, 当天可排]', () => {
    const d = validatePlan(
      {
        days: [{ date: '2026-11-10', order: ['t1'] }],
        spans: { t1: 9 },
        reserve: [{ date: '2026-11-10', minutes: 999 }, { date: '2026-11-11', minutes: -5 }],
        reserveWhy: '周二下午复盘'
      },
      { days, keys, fixed, free }
    )
    expect(d.items.find((i) => i.id === 'A')?.span).toBe(2)
    expect(d.reserve).toEqual({ 1: 120 })
    expect(d.reserveWhy).toBe('周二下午复盘')
  })
  it('整个输出是垃圾 → 全部回待排,不抛', () => {
    const d = validatePlan('乱七八糟', { days, keys, fixed: [], free })
    expect(d.items.every((i) => i.day === -1)).toBe(true)
    expect(d.items).toHaveLength(4)
  })
})
