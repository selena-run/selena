// 期望值对过真 Emacs 29.3(sort-lines、reverse-region、delete-duplicate-lines、duplicate-line、
// delete-trailing-whitespace);有意不同的写在 line-ops.ts 头上。
import { describe, expect, it } from 'vitest'
import type { LineAction } from '../../../shared/store'
import { lineOp } from './line-ops'

/** `[` `]` 是选区两头,`|` 是光标(没写就在选区末尾)。返回改完的样子,光标还是 `|`。 */
function run(cmd: LineAction, text: string, n = 1): { out: string; say: string } {
  const plain = text.replace(/[[\]|]/g, '')
  const spot = (c: string): number => {
    const i = text.indexOf(c)
    return i < 0 ? -1 : text.slice(0, i).replace(/[[\]|]/g, '').length
  }
  const at = spot('|')
  const [from, to] = text.includes('[') ? [spot('['), spot(']')] : [Math.max(0, at), Math.max(0, at)]
  const { patch, say } = lineOp(plain, from, to, cmd, at < 0 ? to : at, n)
  if (!patch) return { out: '没改', say }
  const next = plain.slice(0, patch.from) + patch.insert + plain.slice(patch.to)
  const caret = patch.caret ?? patch.from + patch.insert.length
  return { out: `${next.slice(0, caret)}|${next.slice(caret)}`, say }
}

describe('排序、反转、去重', () => {
  it('没选中就是整份,文末那个换行不当成空行;按字符先后排', () => {
    expect(run('sort-lines', '|b\nA\na\nB\n中\n10\n9\n').out).toBe('|10\n9\nA\nB\na\nb\n中\n')
    expect(run('sort-lines', '|b\nA').say).toBe('2 行排好了')
  })
  it('选了半行也算整行;停在下一行行首的,那一行不算', () => {
    expect(run('sort-lines', 'z\nc[c\nb\n]a').out).toBe('z\nb\ncc\n|a')
  })
  it('光标留在同一行、同一列', () => {
    expect(run('sort-lines', 'bbb\naa|a').out).toBe('aaa\nbb|b')
    expect(run('reverse-region', 'a\nb\n|c').out).toBe('c\nb\n|a')
  })
  it('没什么可改的也说一声', () => {
    expect(run('sort-lines', '|a\nb')).toEqual({ out: '没改', say: '这 2 行本来就是排好的' })
    expect(run('sort-lines', '|b')).toEqual({ out: '没改', say: '只有一行,不用排' })
    expect(run('reverse-region', '|a\na')).toEqual({ out: '没改', say: '倒过来还是一样的' })
    expect(run('delete-duplicate-lines', '|a\nb')).toEqual({ out: '没改', say: '没有重复的行' })
  })
  it('去重留第一次出现的,光标跟着字走', () => {
    expect(run('delete-duplicate-lines', 'a\nb\na\n\n\n|c\nb')).toEqual({ out: 'a\nb\n\n|c', say: '去掉了 3 行重复的' })
  })
  it('只在选中的几行里比', () => {
    expect(run('delete-duplicate-lines', 'a\n[a\nb\na]').out).toBe('a\na\nb|')
  })
})

describe('复制一行', () => {
  it('复制到下面,光标不动;数字是几份', () => {
    expect(run('duplicate-line', 'a|b\ncd')).toEqual({ out: 'a|b\nab\ncd', say: '' })
    expect(run('duplicate-line', 'ab\nc|d', 2).out).toBe('ab\nc|d\ncd\ncd')
  })
  it('选了几行就复制那几行', () => {
    expect(run('duplicate-line', 'a[b\nc]d\ne')).toEqual({ out: 'ab\nc|d\nab\ncd\ne', say: '复制了 2 行' })
  })
})

describe('行尾空白', () => {
  it('整份:每行的行尾,加上文末多出来的空行', () => {
    expect(run('delete-trailing-whitespace', 'a |  \n b\t \n\n\n')).toEqual({
      out: 'a|\n b\n',
      say: '去掉了2 行的行尾空白和文末的空行'
    })
  })
  it('文末留的那一个换行不算多出来的', () => {
    expect(run('delete-trailing-whitespace', '|a\nb\n')).toEqual({ out: '没改', say: '行尾没有空白' })
  })
  it('选中的几行只管那几行,行首缩进和中间的空格不动', () => {
    expect(run('delete-trailing-whitespace', 'a  \n[  b c  \n]d  ').out).toBe('a  \n  b c\n|d  ')
  })
})

describe('排版 JSON', () => {
  const pretty = (s: string): string => lineOp(s, 0, 0, 'json-pretty-print').patch?.insert ?? s
  it('和 JSON.stringify 缩进两格一样', () => {
    const value = { a: [1, [], {}, { b: null }], 'x: {,"': '\\"[', c: true }
    expect(pretty(JSON.stringify(value))).toBe(JSON.stringify(value, null, 2))
    expect(pretty('[{"a":1},[2,3]]')).toBe(JSON.stringify([{ a: 1 }, [2, 3]], null, 2))
  })
  it('长整数、转义、重复的键原样留着', () => {
    expect(pretty('{"id":12345678901234567890,"v":1.0,"s":"\\u4e2d","id":2}')).toBe(
      '{\n  "id": 12345678901234567890,\n  "v": 1.0,\n  "s": "\\u4e2d",\n  "id": 2\n}'
    )
  })
  it('只排选中的那段,两头的空白不动', () => {
    expect(run('json-pretty-print', 'x = [ {"a":1} ];').out).toBe('x = |{"a":1} ;'.replace('|{"a":1}', ' |{\n  "a": 1\n}'))
  })
  it('不合法就一个字不动,说出为什么', () => {
    const { out, say } = run('json-pretty-print', '|{"a":[1,2')
    expect(out).toBe('没改')
    expect(say).toMatch(/^整份内容不是合法的 JSON:/)
  })
})

describe('数字数', () => {
  it('几行、几个词、几个字;连着的汉字算一个词,空白不算字', () => {
    expect(run('count-words', '|看git状态\nfoo bar').say).toBe('一共 2 行 5 词 12 字(字数不算空白)')
    expect(run('count-words', 'a [b c\n]d').say).toBe('选中了 1 行 2 词 2 字(字数不算空白)')
  })
  it('只有标点、只有空白的不算词', () => {
    expect(run('count-words', '|foo --\n').say).toBe('一共 1 行 1 词 5 字(字数不算空白)')
    expect(run('count-words', '| ').say).toBe('一共 1 行 0 词 0 字(字数不算空白)')
    expect(run('count-words', '|').say).toBe('这里还没有字')
  })
  it('一兆的文件不卡', () => {
    const big = 'const 名字 = foo.bar(1)\n'.repeat(40_000)
    const t = performance.now()
    lineOp(big, 0, 0, 'count-words')
    expect(performance.now() - t).toBeLessThan(3000)
  })
})
