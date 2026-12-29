import { describe, it, expect } from 'vitest'
import { agHighlights, parseAgQuery, splitAgPattern } from './ag-query'

/** 拿解析结果逐行判,返回命中的行号(1 起)—— 后端逐行那一步的同款。 */
function linesHit(input: string, text: string, flags = 'm'): number[] {
  const q = parseAgQuery(input)
  if (!q.ok) throw new Error(q.error)
  const re = new RegExp(q.regex, (q.caseSensitive ? '' : 'i') + flags)
  return text.split('\n').flatMap((l, i) => (re.test(l) ? [i + 1] : []))
}

describe('splitAgPattern', () => {
  it('空格分词,连续空格不产生空词', () => {
    expect(splitAgPattern('  selena   Agent ')).toEqual(['selena', 'Agent'])
  })
  it('`\\ ` 是字面空格,别的转义原样留着', () => {
    expect(splitAgPattern('foo\\ bar \\bx\\.y')).toEqual(['foo bar', '\\bx\\.y'])
  })
})

describe('parseAgQuery —— 和 emacs helm-ag 同一套规则', () => {
  const TEXT = [
    'const selena = new Agent()', // 1 两个都有
    'Agent for selena', //           2 两个都有,顺序反过来
    'only selena here', //           3
    'only Agent here', //            4
    'selena agent lowercase', //     5 大小写不对(有大写 ⇒ 区分)
    '', //                           6
    'selena Agent test' //           7
  ].join('\n')

  it('★★ 两个词:同一行都得有,顺序不限(截图里那个「selena Agent」)', () => {
    expect(linesHit('selena Agent', TEXT)).toEqual([1, 2, 7])
  })

  it('★ smart-case:全小写不区分大小写', () => {
    expect(linesHit('selena agent', TEXT)).toEqual([1, 2, 5, 7])
  })

  it('★ !词 = 这一行不能有它', () => {
    expect(linesHit('selena Agent !test', TEXT)).toEqual([1, 2])
  })

  it('只有反向词:不含它的**非空**行(helm-ag 的 `.+`)', () => {
    expect(linesHit('!selena', TEXT)).toEqual([4])
  })

  it('单独一个 `!` 是感叹号本身,不是取反', () => {
    expect(linesHit('!', 'a!\nb')).toEqual([1])
  })

  it('每个词按正则解释', () => {
    expect(linesHit('sel.na Ag(ent|ency)', TEXT)).toEqual([1, 2, 7])
  })

  it('`\\ ` 拼出来的字面空格不会被后端 trim 掉', () => {
    const q = parseAgQuery('\\ Agent')
    expect(q.ok && q.regex.trim()).toBe('(?: Agent)')
    // 第 2 行 Agent 在行首、前面没有空格 ⇒ 不中;这正是"空格算进词里"的可观测差别。
    expect(linesHit('\\ Agent', TEXT)).toEqual([1, 4, 7])
  })

  it('转义里的大写不触发区分大小写(`\\S`)', () => {
    const q = parseAgQuery('foo\\S')
    expect(q.ok && q.caseSensitive).toBe(false)
  })

  it('坏正则直接报,不退回字面量', () => {
    const q = parseAgQuery('selena foo(')
    expect(q).toEqual({ ok: false, error: '「foo(」不是有效的正则' })
  })

  it('空串 / 全空格:不可搜', () => {
    expect(parseAgQuery('   ').ok).toBe(false)
  })

  it('★★ 整份文件上的真假 = 逐行真假的"或"(后端快拒那一步,且不靠 m 标志)', () => {
    // 远端节点可能还跑着没有 m 标志的老后端:多词那条正则必须自己认得行首。
    for (const input of ['selena Agent', 'selena Agent !test', 'Agent !selena', 'test !Agent']) {
      const q = parseAgQuery(input)
      if (!q.ok) throw new Error(q.error)
      const flags = q.caseSensitive ? '' : 'i'
      const anyLine = linesHit(input, TEXT, '').length > 0
      expect(new RegExp(q.regex, flags).test(TEXT), `${input}(无 m)`).toBe(anyLine)
      expect(new RegExp(q.regex, flags + 'm').test(TEXT), `${input}(有 m)`).toBe(anyLine)
    }
    // 反例:两个词分在两行 ⇒ 整份文件也不能算命中。
    const q = parseAgQuery('alpha beta')
    expect(q.ok && new RegExp(q.regex, 'i').test('alpha\nbeta\n')).toBe(false)
  })
})

describe('agHighlights', () => {
  it('每个正向词的每一处都亮,按起点排好', () => {
    const q = parseAgQuery('selena Agent')
    expect(agHighlights(q, 'Agent selena Agent')).toEqual([
      [0, 5],
      [6, 12],
      [13, 18]
    ])
  })
  it('重叠的并起来;反向词不亮', () => {
    const q = parseAgQuery('abc bcd !zzz')
    expect(agHighlights(q, 'xabcdx')).toEqual([[1, 5]])
  })
  it('大小写跟搜索同一条规则', () => {
    expect(agHighlights(parseAgQuery('agent'), 'Agent')).toEqual([[0, 5]])
    expect(agHighlights(parseAgQuery('Agent'), 'agent')).toEqual([])
  })
  it('零宽匹配不亮也不死循环', () => {
    expect(agHighlights(parseAgQuery('^'), 'abc')).toEqual([])
  })
})
