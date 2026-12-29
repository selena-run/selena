// ⌥/ 补全的认词。和真 Emacs 逐条对过的那些在 scripts/emacs-oracle/cases.mjs(da-*);这儿只钉那边看不到的。

import { describe, expect, it } from 'vitest'
import { filesLike, stemBefore, wordsAround, wordsLike } from './dabbrev'

const stem = (s: string): string => stemBefore(s, s.length)
const words = (text: string, from: string): string[] => wordsLike(text, from).map((w) => w.word)

describe('光标前面那半个词', () => {
  it.each([
    ['看 foo-bar_b', 'foo-bar_b'],
    ['a.b2', 'b2'],
    ['先把。排期看', '排期看'],
    ['用zeb', 'zeb'],
    ['useState排', '排'],
    ['naïv', 'naïv'],
    ['foo ', ''],
    ['', ''],
    // 只有连字符的不算词:md 里的分隔线、列表记号后面按一下,不该拿一串横线去找
    ['---', ''],
    ['foo --', '']
  ])('%j → %j', (text, want) => expect(stem(text)).toBe(want))

  it('只看光标前面', () => expect(stemBefore('foobar', 3)).toBe('foo'))

  it('一整行没有断开的字不会整行拿去找', () => expect(stem('a'.repeat(5000))).toHaveLength(200))
})

describe('哪些算候选', () => {
  it('从词头起、比打的长;大小写不管,给的是原样', () => {
    expect(words('zeb Zebra xzebra zebras zeb-ra', 'zeb')).toEqual(['Zebra', 'zebras', 'zeb-ra'])
  })

  it('汉字紧挨着英文也从词头起', () => {
    expect(words('用zebra写', 'zeb')).toEqual(['zebra'])
    expect(words('看React排期看板v2', '排期')).toEqual(['排期看板'])
  })

  it('扩展区的汉字算一个字,不会补出半个', () => expect(words('𠮷野家', '𠮷')).toEqual(['𠮷野家']))

  it('先是光标前面由近及远,再是后面由近及远;正写着的这个不算', () => {
    const text = 'aa1 aa2 aa aa3 aa4'
    expect(wordsAround(text, 10, 'aa')).toEqual(['aa2', 'aa1', 'aa3', 'aa4'])
    // 光标在词中间:后半截不是候选
    expect(wordsAround('aa1 aaxy', 6, 'aa')).toEqual(['aa1'])
  })
})

it('文件名:按名字的开头对,带着扩展名整个给', () => {
  expect(filesLike(['src/store.ts', 'store-notes.md', 'a/b/restore.ts', 'Store', 'src/Stores/x.ts'], 'store')).toEqual([
    'store.ts',
    'store-notes.md'
  ])
})
