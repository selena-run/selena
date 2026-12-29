import { afterEach, describe, expect, it } from 'vitest'
import {
  addComment,
  clearComments,
  commentWhere,
  formatReviewMessage,
  getComments,
  hunkLineNumbers,
  planKey,
  QUOTE_MAX_LINES,
  removeComment,
  resetReviewComments,
  spanOf,
  updateComment,
  type ReviewComment
} from './review-comments'

afterEach(() => resetReviewComments())

const c = (over: Partial<ReviewComment>): ReviewComment => ({ id: 'x', source: 'diff', quote: '', text: 't', ...over })

describe('评论篮', () => {
  it('按 key 分格;改 / 删 / 清只动自己那格', () => {
    const a = addComment('t1', { source: 'diff', path: 'a.ts', line: 1, quote: '+ x', text: '一' })
    addComment('t1', { source: 'diff', path: 'a.ts', line: 2, quote: '+ y', text: '二' })
    addComment(planKey('t1'), { source: 'plan', quote: '步骤', text: '方案上的' })
    expect(getComments('t1').map((x) => x.text)).toEqual(['一', '二'])
    updateComment('t1', a, '一改')
    expect(getComments('t1')[0].text).toBe('一改')
    removeComment('t1', a)
    expect(getComments('t1').map((x) => x.text)).toEqual(['二'])
    clearComments('t1')
    expect(getComments('t1')).toHaveLength(0)
    expect(getComments(planKey('t1'))).toHaveLength(1)
  })

  it('空格子恒为同一个数组(useSyncExternalStore 靠引用判变没变)', () => {
    expect(getComments('none')).toBe(getComments('none2'))
    const id = addComment('t', { source: 'diff', quote: '', text: 'x' })
    removeComment('t', id)
    expect(getComments('t')).toBe(getComments('none'))
  })
})

describe('commentWhere', () => {
  it('新版行号写成 path:line,区间写成 a-b', () => {
    expect(commentWhere(c({ path: 'src/a.ts', line: 42, side: 'new' }))).toBe('src/a.ts:42')
    expect(commentWhere(c({ path: 'src/a.ts', line: 40, endLine: 44, side: 'new' }))).toBe('src/a.ts:40-44')
  })
  it('只有旧版行号(删掉的行)⇒ 明说是旧版、已删,不冒充 path:line', () => {
    expect(commentWhere(c({ path: 'a.ts', line: 7, side: 'old' }))).toBe('a.ts(旧版第 7 行,已删)')
  })
  it('没有行号(Edit 卡)⇒ 只给路径;方案 ⇒ 带小节', () => {
    expect(commentWhere(c({ path: '/abs/a.ts' }))).toBe('/abs/a.ts')
    expect(commentWhere(c({ source: 'plan', section: '## 步骤 3' }))).toBe('方案 · ## 步骤 3')
  })
})

describe('formatReviewMessage', () => {
  it('编号 + 位置 + 引用 + 评论;用户自己的话放最前', () => {
    const out = formatReviewMessage(
      [
        c({ path: 'src/a.ts', line: 42, side: 'new', quote: '+ const x = 1', text: '改成常量。' }),
        c({ path: 'src/b.ts', quote: '- old\n+ new', text: '为什么删' })
      ],
      '  按这些改,改完跑测试  '
    )
    expect(out).toBe(
      [
        '按这些改,改完跑测试',
        '',
        '我在改动上留了 2 条评论,请逐条处理:',
        '',
        '1. src/a.ts:42',
        '> + const x = 1',
        '改成常量。',
        '',
        '2. src/b.ts',
        '> - old',
        '> + new',
        '为什么删'
      ].join('\n')
    )
  })

  it('方案评论的抬头说「方案」;混在一起说「改动和方案」', () => {
    expect(formatReviewMessage([c({ source: 'plan', quote: 'q', text: 'x' })])).toMatch(/^我在方案上留了 1 条评论/)
    expect(formatReviewMessage([c({}), c({ source: 'plan' })])).toMatch(/^我在改动和方案上留了 2 条评论/)
  })

  it('回答上的评论:抬头「你的回答」、位置「回答 · 小节」;三种混着按 改动、方案和回答', () => {
    const out = formatReviewMessage([
      c({ source: 'chat', section: '原因', quote: '峰值 48 份', text: '怎么算的?', pin: '峰值 48 份' })
    ])
    expect(out).toBe(['我在你的回答上留了 1 条评论,请逐条处理:', '', '1. 回答 · 原因', '> 峰值 48 份', '怎么算的?'].join('\n'))
    expect(commentWhere(c({ source: 'chat' }))).toBe('回答')
    expect(formatReviewMessage([c({ source: 'chat' }), c({})])).toMatch(/^我在改动和回答上留了 2 条/)
    expect(formatReviewMessage([c({ source: 'chat' }), c({ source: 'plan' }), c({})])).toMatch(/^我在改动、方案和回答上留了 3 条/)
  })

  it('文档上的评论:路径:行号 · 小节;行号认不出来就只写路径;抬头排在方案和回答之间', () => {
    const doc = c({ source: 'doc', path: 'docs/a.md', line: 7, endLine: 9, section: '端口' })
    expect(commentWhere(doc)).toBe('docs/a.md:7-9 · 端口')
    expect(commentWhere(c({ source: 'doc', path: 'docs/a.md', line: undefined }))).toBe('docs/a.md')
    expect(formatReviewMessage([c({ source: 'chat' }), doc, c({ source: 'plan' })])).toMatch(/^我在方案、文档和回答上留了 3 条/)
  })

  it('引用太长:截掉并写明共几行(不默默截)', () => {
    const quote = Array.from({ length: QUOTE_MAX_LINES + 5 }, (_, i) => `  l${i}`).join('\n')
    const out = formatReviewMessage([c({ quote })])
    expect(out.split('\n').filter((l) => l.startsWith('> ')).length).toBe(QUOTE_MAX_LINES + 1)
    expect(out).toContain(`共 ${QUOTE_MAX_LINES + 5} 行`)
  })

  it('没有评论 ⇒ 原样返回用户的话', () => {
    expect(formatReviewMessage([], ' hi ')).toBe('hi')
  })
})

describe('hunkLineNumbers / spanOf', () => {
  const hunk = {
    oldStart: 10,
    newStart: 20,
    lines: [{ kind: ' ' }, { kind: '-' }, { kind: '-' }, { kind: '+' }, { kind: ' ' }, { kind: '\\' }]
  }
  it('未变 / 新增取新版行号,删掉的取旧版,标记行没有', () => {
    expect(hunkLineNumbers(hunk)).toEqual([
      { line: 20, side: 'new' },
      { line: 11, side: 'old' },
      { line: 12, side: 'old' },
      { line: 21, side: 'new' },
      { line: 22, side: 'new' },
      null
    ])
  })
  it('区间里有新版行 ⇒ 按新版报;全是删掉的 ⇒ 报旧版', () => {
    const n = hunkLineNumbers(hunk)
    expect(spanOf(n.slice(1, 4))).toEqual({ line: 21, side: 'new' })
    expect(spanOf(n.slice(0, 5))).toEqual({ line: 20, endLine: 22, side: 'new' })
    expect(spanOf(n.slice(1, 3))).toEqual({ line: 11, endLine: 12, side: 'old' })
    expect(spanOf([null])).toEqual({})
  })
})
