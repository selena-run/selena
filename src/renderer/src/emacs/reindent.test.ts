import { describe, expect, it } from 'vitest'
import { reindent } from './reindent'

/** `|` 是光标,`^` 是选区的另一头。 */
function at(s: string): { v: string; sel: { at: number; mark: number } } {
  const [p, m] = [s.indexOf('|'), s.indexOf('^')]
  const v = s.replace(/[|^]/g, '')
  if (m < 0) return { v, sel: { at: p, mark: p } }
  return { v, sel: { at: p > m ? p - 1 : p, mark: m > p ? m - 1 : m } }
}
function show(v: string, { at: p, mark: m }: { at: number; mark: number }): string {
  if (p === m) return `${v.slice(0, p)}|${v.slice(p)}`
  const [a, b] = [Math.min(p, m), Math.max(p, m)]
  return `${v.slice(0, a)}${p < m ? '|' : '^'}${v.slice(a, b)}${p < m ? '^' : '|'}${v.slice(b)}`
}
function run(s: string, n: number): string {
  const { v, sel } = at(s)
  const r = reindent(v, sel, n)
  let out = v
  for (const [a, b, text] of [...r.cuts].reverse()) out = out.slice(0, a) + text + out.slice(b)
  return r.cuts.length ? show(out, r.sel) : `(没动)${r.say}`
}

describe('TAB,没选区', () => {
  it.each([
    ['★ 对齐到上一行', '    a\nb|', '    a\n    b|'],
    ['★ 已经对齐就补两格', '    a\n    b|', '    a\n      b|'],
    ['比上一行还靠右也补两格', '  a\n     b|', '  a\n       b|'],
    ['缩得不够的补到一样', '    a\n  b|', '    a\n    b|'],
    ['第一行没有上一行', 'a|', '  a|'],
    ['空行隔着照样往上找', '    a\n\n  \nb|', '    a\n\n  \n    b|'],
    ['★ 光标在行首:停到缩进末尾', '    a\n|b', '    a\n    |b'],
    ['光标在行首空白中间:也停到缩进末尾', '    a\n | b', '    a\n    |b'],
    ['光标在字上:跟着字走', '    a\nb|cd', '    a\n    b|cd'],
    ['空行上:光标跟过去', '    a\n|', '    a\n    |'],
    ['上一行用制表符,照抄', '\ta\nb|', '\ta\n\tb|'],
    ['已经对齐的制表符后面补空格', '\ta\n\tb|', '\ta\n\t  b|'],
    ['下面的行不动', '    a\nb|\nc', '    a\n    b|\nc']
  ])('%s', (_name, from, to) => expect(run(from, 1)).toBe(to))

  it('⌃U 3:对齐算一下,剩下的各补两格', () => expect(run('    a\nb|', 3)).toBe('    a\n        b|'))
  it('参数是 0:不动,说一声', () => expect(run('a|', 0)).toBe('(没动)参数是 0,什么都没动'))
})

describe('⇧TAB,没选区', () => {
  it.each([
    ['★ 退两格', '      a|', '    a|'],
    ['不够两格就退到顶', ' a|', 'a|'],
    ['★ 已经顶格:不动,说一声', 'a|', '(没动)已经顶格了'],
    ['光标在行首空白里:停到缩进末尾', '  |    a', '    |a'],
    ['切开一个制表符,补成空格', '\ta|', '      a|'],
    ['前面的制表符留着', '\t\ta|', '\t      a|'],
    ['汉字前面的缩进', '    中|文', '  中|文']
  ])('%s', (_name, from, to) => expect(run(from, -1)).toBe(to))
})

describe('选着一段', () => {
  it.each([
    ['★ 整段往右两格,还选着', '^a\n  b\nc|', 1, '^  a\n    b\n  c|'],
    ['★ 从行中间选起:那一行也挪,选的字不变', 'ab^cd\nef|g', 1, '  ab^cd\n  ef|g'],
    ['只选了一行里的几个字:挪那一行,字不会被换掉', 'a^bc|d', 1, '  a^bc|d'],
    ['★ 选到下一行行首:下一行不算', '^a\n|b', 1, '^  a\n|b'],
    ['★ 往回退两格', '^    a\n      b|', -1, '^  a\n    b|'],
    ['往回退:有的行先到顶', '^ a\n    b|', -1, '^a\n  b|'],
    ['★ 光标在前头的,方向留着', '|a\nb^', 1, '|  a\n  b^'],
    ['都顶格了:不动,说一声', '^a\nb|', -1, '(没动)已经顶格了'],
    ['中间的空行不留空白', '^a\n\nb|', 1, '^  a\n\n  b|'],
    ['行首空白里选起,退完不越过行首', '  ^  a\nb|', -1, '^  a\nb|'],
    ['★ 用制表符的那段接着用制表符', '^\ta\n\t\tb|', 1, '^\t  a\n\t\t  b|'],
    ['用空格的不会变成制表符', '^        a\n\tb|', 1, '^          a\n          b|'],
    ['⌃U 2 挪两下', '^a\nb|', 2, '^    a\n    b|']
  ])('%s', (_name, from, n, to) => expect(run(from, n)).toBe(to))
})
