// AskUserQuestion 的答案表 —— 这里守的是**契约**,不是某一端的实现。
//
// 由来:手机端和桌面端各写了一遍这段拼装,手机那份的键用的是 `header`。SDK 按**题目原文**
// 匹配,于是那张表一题都对不上 —— 工具回一句"用户没有回答"、模型按没答继续,而人明明点了
// (用户实测两次)。**这类失效没有任何报错**,所以键这件事必须有一条测试钉着。

import { describe, it, expect } from 'vitest'
import { answersForQuestions, coerceAgentAnswer } from './agent'

const Q = [
  { question: '想要哪种配色?', header: '配色' },
  { question: '要不要顺手把旧的删掉?', header: '清理' }
]

describe('答案表的键', () => {
  // ★ 这一条就是那个 bug 的墓碑:键必须是原文,不是 header。
  it('用题目原文做键,不是 header', () => {
    expect(answersForQuestions(Q, (i) => (i === 0 ? '暖色' : '不删'))).toEqual({
      '想要哪种配色?': '暖色',
      '要不要顺手把旧的删掉?': '不删'
    })
  })

  it('多选用 ", " 连', () => {
    expect(answersForQuestions([Q[0]!], () => ['冷色', '暖色'])).toEqual({ '想要哪种配色?': '冷色, 暖色' })
  })

  // ★ 空串是"答了个空答案",而事实是没答 —— 对模型来说两者含义完全不同。
  it('没选的那题整条不写(不写空串)', () => {
    expect(answersForQuestions(Q, (i) => (i === 0 ? '暖色' : undefined))).toEqual({ '想要哪种配色?': '暖色' })
    expect(answersForQuestions(Q, () => [])).toEqual({})
    expect(answersForQuestions(Q, () => '   ')).toEqual({})
  })
})

describe('网络收来的答案要夹一遍形状', () => {
  it('正常的照过', () => {
    expect(coerceAgentAnswer({ kind: 'answer', answers: { a: '1' } })).toEqual({ kind: 'answer', answers: { a: '1' } })
  })

  // ★ 这些最终会成为 updatedInput.answers 交给 SDK,原来是整个对象原样透传。
  it('认不出来的一律当跳过(fail-closed)', () => {
    for (const bad of [null, undefined, 'answer', 42, [], { kind: 'answer' }, { kind: 'answer', answers: [] }, { kind: 'answer', answers: 'x' }, { kind: 'nope', answers: { a: '1' } }]) {
      expect(coerceAgentAnswer(bad)).toEqual({ kind: 'cancel' })
    }
  })

  it('非字符串的值/空键都扔掉;全扔完就是跳过', () => {
    expect(coerceAgentAnswer({ kind: 'answer', answers: { a: { nested: 1 }, b: '2', '': 'x', c: '' } })).toEqual({
      kind: 'answer',
      answers: { b: '2' }
    })
    expect(coerceAgentAnswer({ kind: 'answer', answers: { a: { nested: 1 } } })).toEqual({ kind: 'cancel' })
  })

  it('题数和长度都有上限', () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`q${i}`, 'v']))
    expect(Object.keys(coerceAgentAnswer({ kind: 'answer', answers: many })).length).toBe(2) // kind + answers
    const got = coerceAgentAnswer({ kind: 'answer', answers: many })
    expect(got.kind === 'answer' && Object.keys(got.answers).length).toBe(8)
    const long = coerceAgentAnswer({ kind: 'answer', answers: { q: 'x'.repeat(5000) } })
    expect(long.kind === 'answer' && long.answers['q']!.length).toBe(2000)
  })
})
