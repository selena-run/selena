import { describe, expect, it } from 'vitest'
import {
  bracketAt,
  deleteBlankLines,
  deleteHorizontalSpace,
  joinLines,
  justOneSpace,
  matchBracket,
  paragraphAt,
  paragraphEnd,
  paragraphStart,
  sentenceEdge,
  transposeLines,
  unfill,
  caseRegion,
  zapTarget,
  type EditPatch
} from './edit-ops'

// 更全的一份在 scripts/emacs-oracle(同一批字在真 Emacs 和真 Chromium 里各跑一遍逐条比)。这儿是跑得快的
// 那一份:挑每条规矩各一两例,外加**有意和 Emacs 不一样**的那些 —— 那边只豁免,不管我们改成了什么样。

/** 光标写成 `|`,选中的一段写成 `[…]`(光标在它末尾)。没什么可做的原样返回。 */
function run(before: string, op: (v: string, from: number, to: number) => EditPatch | null): string {
  const picked = before.includes('[') && !before.includes('|')
  const [from, to] = picked ? [before.indexOf('['), before.indexOf(']') - 1] : [before.indexOf('|'), before.indexOf('|')]
  const v = picked ? before.replace('[', '').replace(']', '') : before.replace('|', '')
  const p = op(v, from, to)
  if (!p) return before
  const out = v.slice(0, p.from) + p.insert + v.slice(p.to)
  const at = p.caret ?? p.from + p.insert.length
  return `${out.slice(0, at)}|${out.slice(at)}`
}

/** 一路按下去,每一下停在哪儿。 */
function stops(v: string, dir: 'forward' | 'backward'): string[] {
  const seen: string[] = []
  for (let at = dir === 'forward' ? 0 : v.length; ; ) {
    const to = sentenceEdge(v, at, dir)
    if (to === at) return seen
    seen.push(v.slice(Math.min(at, to), Math.max(at, to)))
    at = to
  }
}

describe('⌥A ⌥E 一句到哪儿', () => {
  it.each<[string, string[]]>([
    ['先看日志。再改代码！真的吗？完', ['先看日志。', '再改代码！', '真的吗？', '完']],
    ['先看日志；再改…好', ['先看日志；', '再改…', '好']],
    ['真的？！好。', ['真的？！', '好。']],
    ['升到 v1.2 了。', ['升到 v1.2 了。']],
    ['He said "ok." (see this.) Bye', ['He said "ok."', ' (see this.)', ' Bye']],
    ['foo.\nbar', ['foo.', '\nbar']],
    ['没有句号\n\n下一段。', ['没有句号', '\n\n下一段。']]
  ])('往后:%j', (v, want) => expect(stops(v, 'forward')).toEqual(want))

  // 往前停在句子的第一个字上,不停在两句之间的空白里
  it.each<[string, string[]]>([
    ['一。二！三', ['三', '二！', '一。']],
    ['One two.  Three.', ['Three.', 'One two.  ']],
    ['头一段\n\n  缩进的。完', ['完', '缩进的。', '头一段\n\n  ']]
  ])('往前:%j', (v, want) => expect(stops(v, 'backward')).toEqual(want))
})

describe('⌥H 一段', () => {
  const V = 'a1\na2\n\nb1\nb2\n\n\nc1'
  it.each<[number, string]>([
    [0, 'a1\na2\n'],
    [8, '\nb1\nb2\n'], // 前面那个空行一起带上,剪走再粘不用补
    [6, '\nb1\nb2\n'], // 停在空行上:算下一段的
    [V.length, '\nc1']
  ])('光标在第 %i 格', (at, want) => {
    const { from, to } = paragraphAt(V, at)
    expect(V.slice(from, to)).toBe(want)
  })

  it('一次选几段;往下推,推到文末为止', () => {
    const { from, to } = paragraphAt(V, 0, 2)
    expect(V.slice(from, to)).toBe('a1\na2\n\nb1\nb2\n')
    expect(paragraphEnd(V, to)).toBe(V.length)
    expect(paragraphEnd(V, V.length)).toBe(V.length)
  })
})

// 期望值取自真 Emacs 29.3(scripts/emacs-oracle 的 bp*)。
describe('⌥{ 往回走一段', () => {
  it.each([
    ['a1\n\nb1\nb|2', 'a1\n|\nb1\nb2'],
    ['a1\n\nb1\n|b2\n\nc1', 'a1\n|\nb1\nb2\n\nc1'],
    ['a1\n\n|b1\nb2', 'a1\n|\nb1\nb2'],
    ['a1\n\n  |b1', 'a1\n|\n  b1'],
    ['a1\n\n\n|b1', 'a1\n\n|\nb1'],
    ['|a1\n\nb1', '|a1\n\nb1']
  ])('%j → %j', (from, to) => {
    const at = from.indexOf('|')
    const v = from.replace('|', '')
    const n = paragraphStart(v, at)
    expect(`${v.slice(0, n)}|${v.slice(n)}`).toBe(to)
  })
})

describe('⌥⇧5 配对的括号', () => {
  const jump = (s: string): string => {
    const at = s.indexOf('|')
    const v = s.replace('|', '')
    const i = bracketAt(v, at)
    if (i < 0) return '不在括号上'
    const to = matchBracket(v, i)
    return to < 0 ? '没有另一半' : `${v.slice(0, to)}|${v.slice(to)}`
  }
  it.each([
    ['f|(a, (b), c) d', 'f(a, (b), c|) d'],
    ['f(a, (b), c|) d', 'f|(a, (b), c) d'],
    ['看|（这个（内层）吧）好', '看（这个（内层）吧|）好'],
    ['|「你好『里』」', '「你好『里』|」'],
    ['|{\n a\n}', '{\n a\n|}'],
    ['|(a', '没有另一半'],
    ['a|b', '不在括号上'],
    ['|<a>', '不在括号上'], // 小于号、大于号不算
    // 下面两条和 Emacs 不一样:它在右括号后面打一个 %,碰到别的半边就停
    ['f(a, (b), c)| d', 'f|(a, (b), c) d'],
    ['|(a]b)', '(a]b|)']
  ])('%j → %j', (before, after) => expect(jump(before)).toBe(after))
})

describe('空白', () => {
  it.each([
    ['a  | \t b', 'a|b'],
    ['a  \n | b', 'a  \n|b'],
    ['a|b', 'a|b']
  ])('⌥\\ %j → %j', (before, after) => expect(run(before, (v, at) => deleteHorizontalSpace(v, at))).toBe(after))

  it.each([
    ['a  | \t b', 'a |b'],
    ['a|b', 'a |b'],
    ['a| b', 'a |b'], // 已经是一个了,光标还是挪到它后面
    ['a\n  |  b', 'a\n |b']
  ])('⌥⎵ %j → %j', (before, after) => expect(run(before, (v, at) => justOneSpace(v, at))).toBe(after))

  it('⌥⎵ 已经停在唯一那个空格后面:没什么可做', () => expect(justOneSpace('a b', 2)).toBeNull())
  it('⌃U 3 ⌥⎵ 留三个', () => expect(run('a | b', (v, at) => justOneSpace(v, at, 3))).toBe('a   |b'))
})

describe('⌃X ⌃O 空行', () => {
  it.each([
    ['a\n\n|\n\nb', 'a\n|\nb'], // 一串留一个
    ['a\n|\nb', 'a\n|b'], // 就一个:删掉
    ['a|a\n\n\n  b', 'a|a\n  b'], // 停在有字的行上:删后面的
    ['a|a\nb', 'a|a\nb'],
    ['a\n  \n |  \n\t\nb', 'a\n|   \nb'], // 只有空白的也是空行
    ['a\n\n\n|', 'a\n|'],
    ['|\n\n\na', '|\na'],
    ['a|\n\n\n', 'a|\n']
  ])('%j → %j', (before, after) => expect(run(before, deleteBlankLines)).toBe(after))
})

describe('⌥⇧6 并到上一行', () => {
  const up = (v: string, from: number, to: number): EditPatch | null => joinLines(v, from, to, false)
  it.each([
    ['foo  \n   b|ar', 'foo| bar'],
    ['foo(\n  b|ar', 'foo(|bar'], // 贴着括号里侧不补空格
    ['foo\n  )|', 'foo|)'],
    ['a\n\n|b', 'a\n|b'], // 上一行是空的:只收掉那一个换行
    ['\n|b', '|b'],
    ['[a\nb\nc]', 'a| b c'], // 选中几行:并成一行
    ['[a\n\n\nb]', 'a| b'], // 夹着的空行一起收
    ['fo|o\nbar', 'fo|o\nbar'], // 第一行没有上一行
    // Emacs 在这两处会补一个空格
    ['你好\n  世|界', '你好|世界'],
    ['你好\n  wo|rld', '你好|world']
  ])('%j → %j', (before, after) => expect(run(before, up)).toBe(after))

  it('⌃U:把下一行并上来;最后一行没有下一行', () => {
    const below = (v: string, from: number, to: number): EditPatch | null => joinLines(v, from, to, true)
    expect(run('fo|o\n  bar\nx', below)).toBe('foo| bar\nx')
    expect(run('a\nb|b', below)).toBe('a\nb|b')
  })
})

describe('⌃X ⌃T 对调两行', () => {
  it.each([
    ['a\nb|b\nc', 'bb\na\n|c'],
    ['a|a\nbb\ncc', 'bb\naa\n|cc'], // 第一行:当成在第二行
    ['aa\nb|b', 'bb\naa\n|'], // 最后一行没有换行:补上
    ['aa\n|\nbb', '\naa\n|bb'],
    ['a|a', 'a|a']
  ])('%j → %j', (before, after) => expect(run(before, (v, at) => transposeLines(v, at))).toBe(after))
})

it('⌃X ⌃U 转大写,光标还在原来那一头;没选中是 null', () => {
  expect(run('x [foo] y', (v, a, b) => caseRegion(v, a, b, b, true))).toBe('x FOO| y')
  expect(run('x [foo] y', (v, a, b) => caseRegion(v, a, b, a, true))).toBe('x |FOO y')
  expect(run('x [straße] y', (v, a, b) => caseRegion(v, a, b, b, true))).toBe('x STRASSE| y')
  expect(caseRegion('foo', 1, 1, 1, true)).toBeNull()
  expect(run('x [FoO] y', (v, a, b) => caseRegion(v, a, b, a, false))).toBe('x |foo y')
  expect(caseRegion('foo', 0, 3, 3, false)).toBeNull()
})

describe('⌥Z 剪到哪儿', () => {
  it.each<[string, number, string, number, number]>([
    ['ab foo bar', 1, 'o', 1, 5],
    ['先看日志。再改', 0, '。', 1, 5],
    ['foo boo', 0, 'o', 3, 6],
    ['fOo', 0, 'o', 1, 2], // 小写的不分大小写
    ['foO', 0, 'O', 1, 3], // 大写的只认大写
    ['a.b*c', 0, '*', 1, 4], // 不当成正则
    ['a\nb', 0, 'b', 1, 3],
    ['看👨‍👩‍👧好', 0, '👨‍👩‍👧', 1, 9],
    ['abc', 0, 'q', 1, -1],
    ['foo', 0, 'o', 3, -1]
  ])('%j 从第 %i 格起,第几个「%s」', (v, at, ch, n, want) => expect(zapTarget(v, at, ch, n)).toBe(want))

  it('键盘上每一个符号都找得到,不会当成正则', () => {
    for (const ch of '-_=+[]{}()\\|;:\'",.<>/?`~!@#$%^&* ') expect([ch, zapTarget(`ab${ch}cd`, 0, ch)]).toEqual([ch, 3])
  })
})

describe('⌥Q 把断开的几行接成一行', () => {
  it.each([
    ['aa bb\ncc |dd\nee\n\nff\ngg', 'aa bb cc |dd ee\n\nff\ngg'], // 只管光标这一段
    ['你好\n世|界\nabc\n中文，\n接着', '你好世|界abc中文，接着'],
    ['- aa\n  bb\n- c|c\n  dd\n- ee', '- aa\n  bb\n- c|c dd\n- ee'], // 列表一条是一段
    ['1. a|a\n   bb\n2. cc', '1. a|a bb\n2. cc'],
    ['一、甲|方\n说的\n二、乙方', '一、甲|方说的\n二、乙方'],
    ['> aa\n> b|b\n> cc', '> aa b|b cc'], // 引用行首只留第一行的
    ['> aa\n>> b|b', '> aa\n>> b|b'], // 引用的层数不同:不是一段
    ['# 标|题\n正文', '# 标|题\n正文'],
    ['正|文\n===', '正|文\n==='],
    ['| a | b |\n|---|---|', '| a | b |\n|---|---|'],
    ['```\na|a\nbb\n```', '```\na|a\nbb\n```'],
    ['说明\n\n    fo|o()\n    bar()', '说明\n\n    fo|o()\n    bar()'], // 缩进四格的代码
    ['aa  \nb|b\ncc', 'aa  \nb|b cc'], // 行尾两个空格:有意换行
    ['a|a\\\nbb', 'a|a\\\nbb']
  ])('%j → %j', (before, after) => expect(run(before, (v, a, b) => unfill(v, a, b, b))).toBe(after))

  it('选中几段:每段各自接起来,空行还在', () => {
    expect(run('[aa\nbb\n\ncc\ndd]\nee\n\nff\ngg', (v, a, b) => unfill(v, a, b, b))).toBe('aa bb\n\ncc dd| ee\n\nff\ngg')
  })

  it('选到下一段开头为止的,下一段不动', () => {
    expect(run('[aa\nbb\n\n]cc\ndd', (v, a, b) => unfill(v, a, b, b))).toBe('aa bb\n\n|cc\ndd')
  })
})
