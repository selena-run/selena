// 词界。没特别注明的落点都是拿真 Emacs 29.3 的 forward-word / backward-word 跑出来的
// (text-mode,光标从头走到尾 / 从尾走到头),不是照着实现抄的。

import { describe, expect, it } from 'vitest'
import { nextGrapheme, prevGrapheme, wordEdge, wordSearch } from './word'

function stops(v: string, dir: 'forward' | 'backward'): number[] {
  const out: number[] = []
  const end = dir === 'forward' ? v.length : 0
  for (let i = v.length - end; i !== end; ) out.push((i = wordEdge(v, i, dir)))
  return out
}

describe('wordEdge 往后', () => {
  it.each<[string, number[]]>([
    ['看git状态', [1, 4, 6]],
    ['foo.bar(baz, qux) end', [3, 7, 11, 16, 21]],
    ['foo_bar foo-bar', [3, 7, 11, 15]],
    ['v1.2.3', [2, 4, 6]],
    ['今天天气不错，我们去公园。', [6, 12, 13]],
    ['第3章', [1, 2, 3]],
    ['x²y', [3]],
    ['ñandú Ünï', [5, 9]],
    ['αβγabc привет', [3, 6, 13]],
    ['한국어 단어test말', [3, 6, 10, 11]],
    ['コーヒーを飲む', [5, 7]],
    ['らーめん食べる', [4, 7]],
    ['ひら漢字', [2, 4]],
    ['カナ漢字', [2, 4]],
    ['漢字カナ', [4]],
    ['ひらカナ', [2, 4]],
    ['カナひら', [4]],
    ['ひらabc', [2, 5]],
    ["don't stop", [5, 10]],
    ['foo\n\n  bar', [3, 10]],
    ['foo ...', [3, 7]]
  ])('%j → %j', (v, want) => expect(stops(v, 'forward')).toEqual(want))
})

describe('wordEdge 往前', () => {
  it.each<[string, number[]]>([
    ['看git状态', [4, 1, 0]],
    ['foo.bar(baz)', [8, 4, 0]],
    ['foo_bar', [4, 0]],
    ['今天天气不错，我们去公园。', [7, 0]],
    ['漢字カナ ひら漢字', [7, 5, 0]],
    ['コーヒーを飲む', [5, 0]],
    ['foo\n\n  bar', [7, 0]],
    ['... foo', [4, 0]]
  ])('%j → %j', (v, want) => expect(stops(v, 'backward')).toEqual(want))
})

// 下面两组有意和 Emacs 不一样,理由在 word.ts 头上。
describe('标点就是标点', () => {
  it.each<[string, number[]]>([
    ['中·文', [1, 3]],
    ['说明：第一', [2, 5]],
    ['50%涨', [2, 4]],
    ['$foo', [4]]
  ])('%j → %j', (v, want) => expect(stops(v, 'forward')).toEqual(want))
})

describe('一个字不切开', () => {
  const family = '👨‍👩‍👧'
  it.each<[string, number[]]>([
    [`ok${family}ok`, [2, 2 + family.length, 4 + family.length]],
    ['a👍🏽b', [1, 5, 6]],
    ['e\u0301te\u0301 x', [5, 7]],
    ['𠮷野家 x', [4, 6]],
    ['日々の', [3]]
  ])('%j', (v, want) => {
    expect(stops(v, 'forward')).toEqual(want)
    expect(stops(v, 'backward')).toEqual([...want.slice(0, -1).reverse().map((n) => (v[n] === ' ' ? n + 1 : n)), 0])
  })

  it.each([family, '👍🏽', '🇨🇳', 'e\u0301', '𠮷', '1️⃣', '\r\n'])('%j 前后各一步', (g) => {
    const v = `中${g}文`
    expect(nextGrapheme(v, 1)).toBe(1 + g.length)
    expect(prevGrapheme(v, 1 + g.length)).toBe(1)
  })

  it('两头不越界', () => {
    expect([nextGrapheme('', 0), nextGrapheme('a', 1), prevGrapheme('a', 1), prevGrapheme('a', 0)]).toEqual([0, 1, 0, 0])
  })
})

describe('整词的正则', () => {
  const found = (v: string, q: string, open = false): number[] =>
    [...v.matchAll(new RegExp(wordSearch(q, open), 'gu'))].map((m) => m.index)

  it('词界和 ⌥F 停的地方是同一套:每个词都找得到自己,少一个字就找不到', () => {
    const v = '看git状态 食べる コーヒー ひら漢字 foo_bar v1.2 𠮷野家 a👍🏽b 한국어 да'
    for (let i = 0, j: number; i < v.length; i = j) {
      j = wordEdge(v, i, 'forward')
      const from = wordEdge(v, j, 'backward')
      const word = v.slice(from, j)
      expect(found(v, word)).toContain(from)
      const less = v.slice(from, prevGrapheme(v, j))
      if (less) expect(found(v, less)).not.toContain(from)
      const tail = v.slice(nextGrapheme(v, from), j)
      if (tail) expect(found(v, tail)).not.toContain(j - tail.length)
    }
  })

  it('撇号夹在字母中间就还是一个词', () => {
    expect([found("don't", "don't"), found("don't", 'don'), found("don't", 't')]).toEqual([[0], [], []])
    expect(found("'don' t", 'don')).toEqual([1])
  })

  it('还没打完的词先不要求尾巴是词界', () => {
    expect(found('foobar foo', 'foo')).toEqual([7])
    expect(found('foobar foo', 'foo', true)).toEqual([0, 7])
  })

  it('词与词之间隔着什么都行', () => {
    expect(found('foo, bar\nfoo\nbar foobar', 'foo bar')).toEqual([0, 9])
  })
})
