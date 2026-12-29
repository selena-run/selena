import { describe, expect, it } from 'vitest'
import { NO_ARG, toArg } from './prefix-arg'
import { markSexpCount, sexpNear, sexpsTo, sexpTo, type SexpAction } from './sexp'

/** 光标用 `|` 标;走得了给走完的样子,走不了给那句话。 */
function go(cmd: SexpAction, marked: string): string {
  const at = marked.indexOf('|')
  const v = marked.slice(0, at) + marked.slice(at + 1)
  const to = sexpTo(v, at, cmd)
  return typeof to === 'string' ? to : `${v.slice(0, to)}|${v.slice(to)}`
}

// 期望值都拿 Emacs 29.3 的 js-mode 跑过,除非那一条另写了理由。
describe('按括号 / 引号整段走', () => {
  it.each<[SexpAction, string, string]>([
    ['forward-sexp', '|foo(bar, "a b", [x y]) baz', 'foo|(bar, "a b", [x y]) baz'],
    ['forward-sexp', 'foo|(bar, "a b", [x y]) baz', 'foo(bar, "a b", [x y])| baz'],
    ['forward-sexp', 'foo(ba|r, "a b", [x y]) baz', 'foo(bar|, "a b", [x y]) baz'],
    ['forward-sexp', 'foo(bar|, "a b", [x y]) baz', 'foo(bar, "a b"|, [x y]) baz'],
    ['backward-sexp', 'foo(bar, "a b", [x y])| baz', 'foo|(bar, "a b", [x y]) baz'],
    ['backward-sexp', 'foo(bar, "a b"|, [x y]) baz', 'foo(bar, |"a b", [x y]) baz'],
    ['backward-sexp', 'foo(bar, "a b", [x y]|) baz', 'foo(bar, "a b", |[x y]) baz'],
    ['forward-list', '|foo(bar, "a b", [x y]) baz', 'foo(bar, "a b", [x y])| baz'],
    ['forward-list', 'foo(|bar, "a b", [x y]) baz', 'foo(bar, "a b", [x y]|) baz'],
    ['backward-list', 'foo(bar, "a b", [x y]) baz|', 'foo|(bar, "a b", [x y]) baz'],
    ['backward-up-list', 'foo(bar, "a b", [x| y]) baz', 'foo(bar, "a b", |[x y]) baz'],
    ['backward-up-list', 'foo(bar, "a b", |[x y]) baz', 'foo|(bar, "a b", [x y]) baz'],
    ['down-list', '|foo(bar, "a b", [x y]) baz', 'foo(|bar, "a b", [x y]) baz'],
    ['down-list', 'foo(|bar, "a b", [x y]) baz', 'foo(bar, "a b", [|x y]) baz']
  ])('%s: %s', (cmd, from, to) => expect(go(cmd, from)).toBe(to))

  it('跨行的括号配得上,缩进和空行跳过', () => {
    expect(go('forward-sexp', 'if (x) |{\n  a\n\n  b()\n}\nnext')).toBe('if (x) {\n  a\n\n  b()\n}|\nnext')
    expect(go('backward-sexp', '{\n  a\n}|')).toBe('|{\n  a\n}')
    expect(go('forward-sexp', '|\n\n  foo')).toBe('\n\n  foo|')
    expect(go('backward-up-list', '{\n  a\n  b|\n}')).toBe('|{\n  a\n  b\n}')
  })

  it('没有下一段就走到头,已经在头上说一句', () => {
    expect(go('forward-sexp', 'foo| ;')).toBe('foo ;|')
    expect(go('forward-sexp', 'foo|')).toBe('已经到末尾了')
    expect(go('backward-sexp', '|foo')).toBe('已经到开头了')
  })

  it('第一行就是空行:往上照样走得到头', () => {
    expect(sexpTo('\n\nab', 2, 'backward-sexp')).toBe(0)
    expect(sexpTo('\nab', 3, 'backward-up-list')).toBe('外面没有括号了')
  })

  it('一层走完了不往外冒,配不上的说一句,光标不动', () => {
    expect(go('forward-sexp', '(a|)')).toBe('这层括号里后面没有了')
    expect(go('backward-list', '(|a)')).toBe('这层括号里前面没有了')
    expect(go('forward-sexp', '|(a b')).toBe('这个括号没有另一半')
    expect(go('backward-up-list', 'a|b')).toBe('外面没有括号了')
    expect(go('down-list', 'a|b')).toBe('后面没有括号可以进去')
  })

  it('中文的括号和弯引号也算,汉字连着的算一个词', () => {
    expect(go('forward-sexp', '|中文（里面「引」）后')).toBe('中文|（里面「引」）后')
    expect(go('forward-sexp', '中文|（里面「引」）后')).toBe('中文（里面「引」）|后')
    expect(go('down-list', '看|《书》')).toBe('看《|书》')
    expect(go('forward-sexp', '他说|“走 吧”。好')).toBe('他说“走 吧”|。好')
    expect(go('backward-up-list', '【甲 乙|】')).toBe('|【甲 乙】')
  })

  it('引号里的括号不算外面的;光标在引号里头时只在里头走,往外先到那个引号', () => {
    expect(go('forward-list', '|x "a (b" (c)')).toBe('x "a (b" (c)|')
    expect(go('forward-sexp', 'x "a| (b)"')).toBe('x "a (b)|"')
    expect(go('forward-sexp', 'x "a (b)|"')).toBe('引号里后面没有了')
    expect(go('backward-up-list', 'f("a b|c")')).toBe('f(|"a bc")')
    expect(go('backward-up-list', 'f("a \'b|\' c")')).toBe('f("a |\'b\' c")')
    expect(go('forward-sexp', '|"a\\"b" c')).toBe('"a\\"b"| c')
  })

  it('撇号不是引号;落单的引号、带反斜杠的括号跳过', () => {
    expect(go('forward-sexp', "|it's (a) don't")).toBe("it's| (a) don't")
    expect(go('forward-sexp', '|5" (a)')).toBe('5|" (a)')
    expect(go('forward-sexp', '5|" (a)')).toBe('5" (a)|')
    expect(go('forward-list', '|/\\(/.test(a)')).toBe('/\\(/.test(a)|')
  })

  it('标点断开,下划线和 $ 不断;尖括号不认(在代码里是大于小于)', () => {
    expect(go('forward-sexp', '|foo_bar.baz')).toBe('foo_bar|.baz')
    expect(go('backward-sexp', 'a.$b|')).toBe('a.|$b')
    expect(go('forward-sexp', 'x| <= (a > b)')).toBe('x <= (a > b)|')
  })
})

// 都拿 Emacs 29.3 跑过:整段整段走的要么走够、要么不动,只有停在正文两头算走够;进出括号的走到哪层算哪层。
describe('⌃U 带着数字走', () => {
  const many = (cmd: SexpAction, marked: string, n: number): [string, string] => {
    const at = marked.indexOf('|')
    const v = marked.replace('|', '')
    const { to, say } = sexpsTo(v, at, cmd, n)
    return [`${v.slice(0, to)}|${v.slice(to)}`, say]
  }

  it.each<[SexpAction, number, string, string]>([
    ['forward-sexp', 2, '|a b c d', 'a b| c d'],
    ['forward-sexp', -2, 'a b c d|', 'a b |c d'],
    ['forward-sexp', 9, '|a b c d', 'a b c d|'],
    ['forward-sexp', -9, 'a b| c d', '|a b c d'],
    ['forward-sexp', 0, 'a| b', 'a| b'],
    ['backward-sexp', -2, '|a b c d', 'a b| c d'],
    ['forward-list', 2, '|(a) (b) (c)', '(a) (b)| (c)'],
    ['forward-list', -2, '(a) (b) (c)|', '(a) |(b) (c)'],
    ['forward-list', 9, '|(a) (b) (c)', '(a) (b) (c)|'],
    ['backward-up-list', 2, '(a (b (|c)))', '(a |(b (c)))'],
    ['backward-up-list', -2, '(a (b (|c)))', '(a (b (c))|)'],
    ['down-list', 2, '|(a (b (c)))', '(a (|b (c)))'],
    ['down-list', -1, '(a (b (c)))|', '(a (b (c))|)']
  ])('%s %i:%s', (cmd, n, from, to) => expect(many(cmd, from, n)).toEqual([to, '']))

  it.each<[SexpAction, number, string, string, string]>([
    ['forward-sexp', 3, '(|a b) c', '(|a b) c', '这层括号里后面没有了,不够 3 段'],
    ['forward-sexp', 1, 'a|', 'a|', '已经到末尾了'],
    ['backward-up-list', 9, '(a (b (|c)))', '|(a (b (c)))', '外面没有括号了'],
    ['down-list', 9, '|(a (b (c)))', '(a (b (|c)))', '这一层里没有更里面的括号了']
  ])('%s %i 不够:%s', (cmd, n, from, to, say) => expect(many(cmd, from, n)).toEqual([to, say]))

  it('⌃⌥⎵ 没给数字时朝 mark 那头要,给了就听数字的', () => {
    expect([markSexpCount(NO_ARG, false), markSexpCount(NO_ARG, true)]).toEqual([1, -1])
    expect([markSexpCount(toArg(2), true), markSexpCount(toArg(-1), false)]).toEqual([2, -1])
  })
})

// ⌃⌥T 拿它定「前一块」「后一块」挨着光标的那一头。
describe('sexpNear', () => {
  const near = (marked: string, back: boolean): number => sexpNear(marked.replace('|', ''), marked.indexOf('|'), back)

  it('跳过空白和标点;停在一个词中间的算这个词', () => {
    expect(near('aa, | bb', true)).toBe(2)
    expect(near('aa, | bb', false)).toBe(5)
    expect(near('aa b|b', false)).toBe(3)
    expect(near('aa b|b', true)).toBe(5)
  })

  it('一块都没有:正文那一头', () => {
    expect(near(' |  ', true)).toBe(0)
    expect(near(' |  ', false)).toBe(3)
  })
})
