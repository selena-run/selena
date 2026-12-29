// ⌥M x 那一组改字命令的算法。和真 Emacs 的逐条对照在 scripts/emacs-oracle/cases-x.mjs,这儿钉那边量不到的:
// 有意不同的、随机的、好几个光标的、不肯做时说的话。
//
// 正文里 `|` 是光标,`‹` 是选区的另一头(没有就是没选中)。

import { describe, expect, it } from 'vitest'
import { TEXT_ACTIONS, type TextAction } from '../../../shared/store'
import { swapWords } from '../text-edit'
import { repeatRule } from './align'
import { toArg, type Given } from './prefix-arg'
import { headOf, type Sel, type TextEnv } from './text-op'
import { textOp, type TextCall } from './text-ops'

/** `|` 和 `‹` 挑出来;好几个光标的按先后配对。 */
function parse(marked: string): { text: string; sels: Sel[] } {
  const sels: Sel[] = []
  let [text, mark] = ['', -1]
  for (const ch of marked) {
    if (ch === '‹') mark = text.length
    else if (ch === '|') {
      sels.push({ at: text.length, mark: mark < 0 ? text.length : mark })
      mark = -1
    } else text += ch
  }
  return { text, sels }
}

interface Extra extends Partial<TextEnv> {
  given?: Given
  rule?: string
  random?: TextCall['random']
  last?: TextCall['last']
}

/** 跑一条。返回改完的样子(只画光标)和底栏那一句。 */
function run(cmd: TextAction, marked: string, { given = null, rule, random, last, ...env }: Extra = {}): { out: string; say: string; sels: readonly Sel[]; keep: boolean } {
  const { text, sels } = parse(marked)
  const arg = toArg(given)
  const r = textOp(text, sels, cmd, { tab: 8, stop: 2, tabs: false, lang: '', ...env }, {
    arg,
    random,
    last,
    swap: swapWords,
    rule: rule === undefined ? undefined : (repeatRule(rule, arg.given, `「${rule}」`) ?? undefined)
  })
  let [out, at] = ['', 0]
  for (const [a, b, insert] of r.cuts) {
    expect(a).toBeGreaterThanOrEqual(at)
    out += text.slice(at, a) + insert
    at = b
  }
  out += text.slice(at)
  for (const s of [...r.sels].sort((x, y) => headOf(y) - headOf(x))) out = `${out.slice(0, s.at)}|${out.slice(s.at)}`
  return { out, say: r.say, sels: r.sels, keep: r.keep }
}
const out = (cmd: TextAction, marked: string, extra?: Extra): string => run(cmd, marked, extra).out
const lines = (...l: string[]): string => l.join('\n')

it('没得做的每一条都说得出为什么,而且一个字不动', () => {
  for (const id of TEXT_ACTIONS) {
    // 连按态的入口、等人答正则的那条,自己什么都不做
    if (id.endsWith('-transient') || id === 'align-repeat' || id === 'indent-rigidly') continue
    const r = run(id, '|')
    expect(r.out, id).toBe('|')
    expect(r.say, id).not.toBe('')
  }
})

describe('align:选中的几行,或者光标这一段', () => {
  it('按等号对;+= 这种两个字的,等号和别人的等号对齐', () => {
    expect(out('align', lines('‹a += 1', 'longer = 22', 'b = 3|'))).toBe(lines('a      += 1', 'longer  = 22', 'b       = 3|'))
  })

  it('比大小的、箭头、引号和括号里头的等号都不算', () => {
    const same = lines('‹if (a == b) x', 'const f = (a) => a', 'call("k = v", { d = 1 })', 'long >= 3|')
    expect(run('align', same)).toMatchObject({ out: same.replace('‹', ''), say: '这几行里没有能对齐的(认等号、键值的冒号、逗号和行尾注释)' })
  })

  it('两边都没空格的等号不动:shell 的 A=1、标签的 class="x"', () => {
    const same = lines('‹A=1', 'LONGER=2|')
    expect(out('align', same)).toBe(same.replace('‹', ''))
  })

  it('键值的冒号:值对成一列,句子中间的冒号不算', () => {
    expect(out('align', lines('‹a: 1', '"long": 2', 'x: 3|'), { lang: 'json' })).toBe(lines('a:      1', '"long": 2', 'x:      3|'))
    const prose = lines('‹他说: 好', '然后 就: 走了|')
    expect(out('align', prose)).toBe(prose.replace('‹', ''))
  })

  it('行尾注释挨着最长的那行放;代码和注释一次对完', () => {
    expect(out('align', lines('‹a = 1; // one', 'longer = 22; // two|'), { lang: 'javascript' })).toBe(
      lines('a      = 1;  // one', 'longer = 22; // two|')
    )
    expect(out('align', lines('‹a = 1 # one', 'longer = 22 # two|'), { lang: 'python' })).toBe(lines('a      = 1  # one', 'longer = 22 # two|'))
  })

  it('网址里的 // 不是注释', () => {
    const same = lines('‹see http://a.b/c', 'and http://aaa.b/c|')
    expect(out('align', same)).toBe(same.replace('‹', ''))
  })

  it('逗号:别的都没有时直接对,有等号时要带 ⌃U 才一起对', () => {
    expect(out('align', lines('‹a, bb', 'ccc, d|'))).toBe(lines('a,   bb', 'ccc, d|'))
    const both = lines('‹x = f(a, b)', 'yy = f(ccc, d)|')
    expect(out('align', both)).toBe(lines('x  = f(a, b)', 'yy = f(ccc, d)|'))
    expect(out('align', both, { given: 4 })).toBe(lines('x  = f(a,   b)', 'yy = f(ccc, d)|'))
  })

  it('汉字按两格宽数', () => {
    expect(out('align', lines('‹名字 = 1', 'ab = 2', '一二三 = 3|'))).toBe(lines('名字   = 1', 'ab     = 2', '一二三 = 3|'))
  })

  it('空行隔开的几段各对各的', () => {
    expect(out('align', lines('‹a = 1', 'bb = 2', '', 'cccc = 3', 'd = 4|'))).toBe(lines('a  = 1', 'bb = 2', '', 'cccc = 3', 'd    = 4|'))
  })

  it('没选中就是光标上下连着的那一段;align-current 选中了也只管这一段', () => {
    const text = (cur: string): string => lines('x = 0', '', 'a = 1', cur, '', 'cccccc = 1')
    expect(out('align', text('lon|ger = 2'))).toBe(lines('x = 0', '', 'a      = 1', 'lon|ger = 2', '', 'cccccc = 1'))
    expect(out('align-current', lines('‹a = 1', 'bb = 2', '', 'x = 3|', 'yyy = 4'))).toBe(lines('a = 1', 'bb = 2', '', 'x   = 3|', 'yyy = 4'))
  })

  it('对过一遍的再对就不动了,说一句', () => {
    const done = lines('‹a  = 1', 'bb = 2|')
    expect(run('align', done)).toMatchObject({ out: done.replace('‹', ''), say: '等号本来就是对齐的' })
  })
})

describe('align-repeat 一族', () => {
  it('按字对,空白补在哪一侧照 Spacemacs:逗号、冒号、分号在后面,别的在前面;⌃U 换一侧', () => {
    expect(out('align-repeat-comma', lines('‹a, b, c', 'aaaa, bbb, c|'))).toBe(lines('a,    b,   c', 'aaaa, bbb, c|'))
    expect(out('align-repeat-ampersand', lines('‹a & b & c', 'aaa & bbb & c|'))).toBe(lines('a   & b   & c', 'aaa & bbb & c|'))
    expect(out('align-repeat-equal', lines('‹a = 1', 'aaa = 2|'), { given: 4 })).toBe(lines('a =   1', 'aaa = 2|'))
  })

  it('行末的字后面不补空格', () => {
    expect(out('align-repeat-comma', lines('‹a,', 'aaaa,|'))).toBe(lines('a,', 'aaaa,|'))
  })

  it('数字按小数点对,没有小数点的算在它左边', () => {
    expect(out('align-repeat-decimal', lines('‹tea 3.50', 'coffee 12.25', 'bun 100|'))).toBe(
      lines('tea       3.50', 'coffee   12.25', 'bun     100|')
    )
  })

  it('答来的正则,写错了的不认', () => {
    expect(out('align-repeat', lines('‹a => 1', 'aaa => 2|'), { rule: '=>' })).toBe(lines('a   => 1', 'aaa => 2|'))
    expect(repeatRule('(', false, '')).toBeNull()
  })

  it('空的正则 = 按每一段空白对,行首的缩进、行尾的空白也不会让它停不下来', () => {
    expect(out('align-repeat', lines('‹a b c', 'aaa bbb c|'), { rule: '' })).toBe(lines('a   b   c', 'aaa bbb c|'))
  })

  it('没选中时管的是上下连着的、有这个字的几行;光标那行没有就说一句', () => {
    expect(out('align-repeat-equal', lines('none', 'a = 1', 'lon|ger = 2', 'none', 'b = 3'))).toBe(lines('none', 'a      = 1', 'lon|ger = 2', 'none', 'b = 3'))
    expect(run('align-repeat-equal', lines('no|ne', 'a = 1')).say).toBe('光标这一行没有「=」')
  })
})

describe('indent-rigidly:整块挪缩进', () => {
  it('⌃U n 直接挪 n 格,负数往左,顶格为止', () => {
    expect(out('indent-rigidly', lines('‹  aa', '    bb|'), { given: 3 })).toBe(lines('     aa', '       bb|'))
    expect(out('indent-rigidly', lines('‹  aa', '    bb|'), { given: -3 })).toBe(lines('aa', ' bb|'))
  })

  it('按制表位照最靠左的那行数,几行一起走一样多', () => {
    expect(out('indent-rigidly-right-to-tab-stop', lines('‹ aa', '   bb|'))).toBe(lines('  aa', '    bb|'))
    expect(out('indent-rigidly-left-to-tab-stop', lines('‹   aa', '     bb|'))).toBe(lines('  aa', '    bb|'))
    expect(out('indent-rigidly-right-to-tab-stop', lines('‹aa', 'bb|'), { stop: 4 })).toBe(lines('    aa', '    bb|'))
  })

  it('用制表符缩进的文件写的也是制表符', () => {
    expect(out('indent-rigidly-right-to-tab-stop', lines('‹\taa', '\tbb|'), { tabs: true, tab: 4, stop: 4 })).toBe(lines('\t\taa', '\t\tbb|'))
  })

  it('空行不补空格;从行中间选起的那一行不动', () => {
    expect(out('indent-rigidly-right', lines('‹aa', '', 'bb|'))).toBe(lines(' aa', '', ' bb|'))
    expect(out('indent-rigidly-right', lines('a‹a', 'bb|'))).toBe(lines('aa', ' bb|'))
  })

  it('光标停在行首空白里:跟着后面的字走,离它几格还是几格;减到顶格就贴着它', () => {
    expect(out('indent-rigidly-right', lines('‹aa', '  |  bb'))).toBe(lines(' aa', '   |  bb'))
    expect(out('indent-rigidly', lines('‹    aa', '  |  bb'), { given: -3 })).toBe(lines(' aa', '| bb'))
  })

  it('光标、标记停在前面有顶格行和空行时也跟着自己的字走', () => {
    const r = run('indent-rigidly-right', lines('‹aa', '', 'bb', '|cc'))
    expect(r.out).toBe(lines(' aa', '', ' bb', '|cc'))
    expect(r.sels).toEqual([{ at: 9, mark: 0 }])
  })

  it('顶格了、没选中、只选了行里一段:都不动,说一句', () => {
    expect(run('indent-rigidly-left', lines('‹aa', 'bb|')).say).toBe('已经顶格了')
    expect(run('indent-rigidly-right', 'a|a').say).toBe('没有选中文字')
    expect(run('indent-rigidly-right', 'a‹a b|b').say).toContain('没有整行可以挪')
  })
})

describe('挪行、挪词', () => {
  it('往下往上挪一行,光标跟着', () => {
    expect(out('drag-stuff-down', lines('a|a', 'bb', 'cc'))).toBe(lines('bb', 'a|a', 'cc'))
    expect(out('drag-stuff-up', lines('aa', 'bb', 'c|c'))).toBe(lines('aa', 'c|c', 'bb'))
    expect(out('drag-stuff-down', lines('a|a', 'bb', 'cc'), { given: 2 })).toBe(lines('bb', 'cc', 'a|a'))
  })

  it('选中了挪整块,选区还是那几个字', () => {
    const r = run('drag-stuff-down', lines('a‹a', 'b|b', 'cc'))
    expect(r).toMatchObject({ out: lines('cc', 'aa', 'b|b'), keep: true, sels: [{ at: 7, mark: 4 }] })
  })

  it('到头了、不够远:整个不动', () => {
    expect(run('drag-stuff-down', lines('aa', 'b|b'))).toMatchObject({ out: lines('aa', 'b|b'), say: '下面没有行了,挪不动' })
    expect(run('drag-stuff-up', lines('aa', 'b|b'), { given: 3 })).toMatchObject({ out: lines('aa', 'b|b'), say: '上面只有 1 行,挪不了 3 行' })
  })

  it('文末的换行不是一行:最后一行挪不下去,也不会多出空行', () => {
    expect(out('drag-stuff-down', 'aa\nb|b\n')).toBe('aa\nb|b\n')
    expect(out('drag-stuff-up', 'aa\nb|b\n')).toBe('b|b\naa\n')
  })

  it('几个光标:挨着的并成一块一起挪,不挨着的各挪各的', () => {
    expect(out('drag-stuff-down', lines('a|a', 'b|b', 'cc', 'dd'))).toBe(lines('cc', 'a|a', 'b|b', 'dd'))
    expect(out('drag-stuff-down', lines('a|a', 'bb', 'c|c', 'dd'))).toBe(lines('bb', 'a|a', 'dd', 'c|c'))
  })

  it('往右挪到头就不动,不会反过来往左跑', () => {
    expect(run('drag-stuff-right', 'aa b|b')).toMatchObject({ out: 'aa b|b', say: '后面没有能对换的词' })
    expect(run('drag-stuff-left', 'a|a bb')).toMatchObject({ out: 'a|a bb', say: '前面没有能对换的词' })
    expect(out('drag-stuff-right', 'a|a bb')).toBe('bb a|a')
  })

  it('旁边是一模一样的词、一模一样的行:字没变,光标照样走过去,接着按才挪得远', () => {
    expect(run('drag-stuff-right', 'a|a aa bb')).toMatchObject({ out: 'aa a|a bb', say: '' })
    expect(run('drag-stuff-down', lines('}|', '}', 'x'))).toMatchObject({ out: lines('}', '}|', 'x'), say: '' })
  })

  it('选中几个字左右挪:整个表情算一个字', () => {
    expect(out('drag-stuff-right', '‹ab|👨‍👩‍👧c')).toBe('👨‍👩‍👧ab|c')
    expect(run('drag-stuff-right', '‹ab|').say).toBe('后面没有字了,挪不动')
  })
})

describe('换命名写法', () => {
  it('接着按 i 依次轮换:和 string-inflection 一个次序', () => {
    let [at, last]: [string, TextCall['last']] = ['foo_|bar', undefined]
    const seen: string[] = []
    for (let n = 0; n < 7; n++) {
      const { out: next } = run('string-inflection-all-cycle', at, { lang: 'javascript', last })
      at = next
      last = [[0, next.length - 1]]
      seen.push(next.replace('|', ''))
    }
    expect(seen).toEqual(['FOO_BAR', 'FooBar', 'fooBar', 'foo-bar', 'Foo_Bar', 'foo_bar', 'FOO_BAR'])
  })

  it('减号在 JS 里是减号,在 CSS 和写话的地方是名字的一部分', () => {
    expect(out('string-inflection-upcase', 'a-foo|Bar', { lang: 'javascript' })).toBe('a-FOO|_BAR')
    expect(out('string-inflection-upcase', 'a-foo|Bar', { lang: 'css' })).toBe('A_FOO|_BAR')
  })

  it('汉字不算名字,头尾的下划线留着', () => {
    expect(out('string-inflection-camelcase', '把foo|_bar改掉')).toBe('把Foo|Bar改掉')
    expect(out('string-inflection-lower-camelcase', '_foo|_bar_')).toBe('_foo|Bar_')
  })

  it('选中一段:几个词连成一个名字;有别的标点就一个一个地换,中间的不动', () => {
    expect(out('string-inflection-camelcase', '‹foo bar baz|')).toBe('FooBarBaz|')
    expect(out('string-inflection-underscore', '‹fooBar, bazQux(aB)|')).toBe('foo_bar, baz_qux(a_b)|')
    expect(out('string-inflection-kebab-case', '‹说 fooBar 和 aB|', { lang: '' })).toBe('说 foo-bar 和 a-b|')
  })

  it('不在名字上、本来就是这种:说一句', () => {
    expect(run('string-inflection-upcase', 'a| + b').out).toBe('A| + b')
    expect(run('string-inflection-upcase', 'a + | b').say).toContain('光标不在名字上')
    expect(run('string-inflection-upcase', 'FOO|').say).toBe('已经是 UPPER_CASE 了')
    expect(run('string-inflection-upcase', '12|3').say).toContain('光标不在名字上')
  })

  it('几个光标在同一个名字上只换一遍', () => {
    expect(out('string-inflection-underscore', 'f|ooB|ar x|Y')).toBe('f|oo_|bar x|_y')
  })
})

describe('multi-line:一对括号里一行 / 一项一行', () => {
  const js = { lang: 'javascript' }

  it('来回换,换两次还是原来的样子', () => {
    const one = 'call(aa, |bb, cc)'
    const many = lines('call(', '  aa,', '  |bb,', '  cc', ')')
    expect(out('multi-line', one, js)).toBe(many)
    expect(out('multi-line', many, js)).toBe(one)
  })

  it('字符串里、嵌套括号里、泛型里的逗号不分项', () => {
    expect(out('multi-line', 'f(a|, g(b, c), "x, y", [1, 2])', js)).toBe(lines('f(', '  a|,', '  g(b, c),', '  "x, y",', '  [1, 2]', ')'))
    expect(out('multi-line', 'f(a|: Map<string, number>, b: X)', { lang: 'typescript' })).toBe(lines('f(', '  a|: Map<string, number>,', '  b: X', ')'))
    expect(out('multi-line', 'f(a| < b, c > d)', js)).toBe(lines('f(', '  a| < b,', '  c > d', ')'))
  })

  it('光标紧跟在左括号后面的,留在括号后面', () => {
    expect(out('multi-line', 'f(|a, b)', js)).toBe(lines('f(|', '  a,', '  b', ')'))
  })

  it('缩进跟着这一行走,嵌套的几行一起挪', () => {
    expect(out('multi-line', lines('  f(a|, {', '    b: 1', '  })'), js)).toBe(lines('  f(', '    a|,', '    {', '      b: 1', '    }', '  )'))
    expect(out('multi-line', '\tf(a|, b)', { ...js, tabs: true })).toBe('\tf(\n\t\ta|,\n\t\tb\n\t)')
  })

  it('花括号并成一行时里头留一个空格', () => {
    expect(out('multi-line', lines('x = {', '  a: 1,', '  |b: 2', '}'), js)).toBe('x = { a: 1, |b: 2 }')
  })

  it('最后一项后面的逗号:原来有的留着,Go 和 Python 补上,别的不补', () => {
    expect(out('multi-line', 'f(a|, b)', { lang: 'go', tabs: true })).toBe('f(\n\ta|,\n\tb,\n)')
    expect(out('multi-line', 'f(a|, b)', { lang: 'python' })).toBe(lines('f(', '  a|,', '  b,', ')'))
    expect(out('multi-line', 'f(a|, b)', { lang: 'ruby' })).toBe(lines('f(', '  a|,', '  b', ')'))
    expect(out('multi-line', lines('f(', '  |a,', '  b,', ')'), { lang: 'python' })).toBe('f(|a, b)')
  })

  it('会改坏意思的不做,说为什么', () => {
    for (const [text, why] of [
      ['a |b', '光标不在括号里'],
      ['f(|)', '这对括号里是空的'],
      [lines('f(', '  a, // 头一个', '  |b', ')'), '括号里有行注释,挪了会注释错地方'],
      ['if (x) { |a(); b() }', '这对花括号里是一句一句的代码,不是用逗号隔开的几项']
    ]) {
      expect(run('multi-line', text, js)).toMatchObject({ out: text, say: why })
    }
  })

  it('⌃U:不管现在什么样都并成一行', () => {
    expect(out('multi-line', lines('f(a,', '  |b)'), { ...js, given: 4 })).toBe('f(a, |b)')
    expect(run('multi-line', 'f(a, |b)', { ...js, given: 4 }).say).toBe('已经在一行里了')
  })
})

describe('整行的排序和打乱', () => {
  /** 一串写死的「随机数」,用完从头来。 */
  const dice = (...n: number[]): (() => number) => {
    let i = 0
    return () => n[i++ % n.length]
  }

  it('反着排,没选中就是全文', () => {
    expect(run('sort-lines-reverse', lines('b|', 'c', 'a'))).toMatchObject({ out: lines('c|', 'b', 'a'), say: '3 行反着排好了' })
    expect(run('sort-lines-reverse', lines('b|', 'a')).say).toBe('这 2 行本来就是反着排好的')
  })

  it('按列排:比的是选区两头之间那几列,换的是整行;一样的再比整行', () => {
    const rows = lines('zz', 'a ‹30 x', 'b 10 y', 'c 1|0 a', 'yy')
    expect(run('sort-lines-by-column', rows)).toMatchObject({ out: lines('zz', '|b 10 y', 'c 10 a', 'a 30 x', 'yy'), say: '3 行按第 3 到 3 列排好了' })
    expect(out('sort-lines-by-column-reverse', rows)).toBe(lines('zz', '|a 30 x', 'c 10 a', 'b 10 y', 'yy'))
    expect(out('sort-lines-by-column', rows, { given: 4 })).toBe(lines('zz', '|a 30 x', 'c 10 a', 'b 10 y', 'yy'))
  })

  it('按列排的列按显示的宽度数,汉字两格', () => {
    expect(out('sort-lines-by-column', lines('名‹ 2x', 'ab 1x|'))).toBe(lines('|ab 1x', '名 2x'))
  })

  it('选区两头在同一列,说一句', () => {
    expect(run('sort-lines-by-column', lines('a‹ 2', 'b| 1')).say).toContain('选区两头在同一列')
    expect(run('sort-lines-by-column', 'a|b').say).toContain('没有选中文字')
  })

  it('打乱行:一行不多一行不少,和原来一定不一样', () => {
    // 头一轮每次都换自己,洗出来是原样;得再洗。
    const r = run('randomize-lines', lines('a|', 'b', 'c'), { random: dice(0.99, 0.99, 0, 0) })
    expect(r.out.replace('|', '')).not.toBe(lines('a', 'b', 'c'))
    expect(r.out.replace('|', '').split('\n').sort()).toEqual(['a', 'b', 'c'])
    expect(r.say).toBe('3 行打乱了')
    expect(run('randomize-lines', lines('a|', 'a')).say).toContain('都一样')
  })

  it('打乱行只动选中的那几行', () => {
    expect(out('randomize-lines', lines('x', '‹a', 'b|', 'y'), { random: dice(0) })).toBe(lines('x', 'b', 'a|', 'y'))
  })

  it('打乱词:标点和空白原地不动,选区外头的不动', () => {
    expect(out('randomize-words', 'x ‹one, two|! y', { random: dice(0) })).toBe('x two, one|! y')
    expect(run('randomize-words', 'one t|wo').say).toBe('没有选中文字')
    expect(run('randomize-words', '‹one|').say).toContain('不到两个词')
  })
})
