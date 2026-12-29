// isearch 状态机对照真 Emacs 29.3。
//
// 每行:正文、出发点、搜索历史、按键、每按一记之后的样子。右边那一列**不是手写的**,是
// `emacs -Q --batch` 里 `execute-kbd-macro` 按同一串键跑出来的(⌥P / ⌥N 开着 `search-ring-update`,
// 剪切环里放着 `bar`)。改了实现变红,先怀疑实现。
//
// 一格怎么读:`光标/命中的另一头 方向[标记] 查询串`。
//   方向 `>` 往下 `<` 往上;`!` 找不到,`w` 已回绕,`o` 回绕后又越过出发点,`c` 分大小写,`r` 正则,
//   `W` 整词(按键那列的 `W` 是 `M-s w`),`e` 有话要说(正则没写完 / 没有上一次)。`退出` = 这一记 ⌃G 真的结束了搜索。

import { describe, expect, it } from 'vitest'
import { hasUpper, Isearch, pushSearch, SEARCH_RING_MAX, type IsearchMemory } from './isearch'

const T = 'foo bar baz\nfoo bar baz\nfoo bar baz\n'

const TABLE: [name: string, text: string, at: number, ring: string, keys: string, after: string][] = [
  ['延长原地', T, 0, '', 'C-s b a z', '5/4 > b | 6/4 > ba | 11/8 > baz'],
  ['重复与退', T, 0, '', 'C-s b a C-s C-s DEL DEL DEL', '5/4 > b | 6/4 > ba | 10/8 > ba | 18/16 > ba | 10/8 > ba | 6/4 > ba | 5/4 > b'],
  ['到底回绕', T, 0, '', 'C-s b a z C-s C-s C-s C-s C-s DEL', '5/4 > b | 6/4 > ba | 11/8 > baz | 23/20 > baz | 35/32 > baz | 35/32 >! baz | 11/8 >wo baz | 23/20 >wo baz | 11/8 >wo baz'],
  ['回绕越过起点', T, 14, '', 'C-s b a z C-s C-s C-s C-s', '17/16 > b | 18/16 > ba | 23/20 > baz | 35/32 > baz | 35/32 >! baz | 11/8 >w baz | 23/20 >wo baz'],
  ['换方向', T, 0, '', 'C-s b a C-s C-r C-r C-r C-r C-r', '5/4 > b | 6/4 > ba | 10/8 > ba | 8/10 < ba | 4/6 < ba | 4/6 <! ba | 32/34 <w ba | 28/30 <w ba'],
  ['往上', T, 20, '', 'C-r b a r C-r C-r C-s C-s', '16/17 < b | 16/18 < ba | 16/19 < bar | 4/7 < bar | 4/7 <! bar | 7/4 > bar | 19/16 > bar'],
  ['往上不越起点', T, 6, '', 'C-r b a', '4/5 < b | 4/6 < ba'],
  ['往上起点前', T, 5, '', 'C-r b a', '4/5 < b | 4/5 <! ba'],
  ['取词', T, 0, '', 'C-s C-w C-w DEL C-w C-w C-s', '3/0 > foo | 7/0 > foo bar | 3/0 > foo | 7/0 > foo bar | 11/0 > foo bar baz | 23/12 > foo bar baz'],
  ['取词起于词中', T, 1, '', 'C-s C-w C-s', '3/1 > oo | 15/13 > oo'],
  ['往上取词', T, 16, '', 'C-r b C-w C-w', '8/9 < b | 8/11 < baz | 8/15 < baz\nfoo'],
  ['空串上取词往上', T, 16, '', 'C-r C-w C-w', '16/19 < bar | 16/23 < bar baz'],
  ['失败后C-g', T, 0, '', 'C-s b a x q C-g C-g', '5/4 > b | 6/4 > ba | 6/4 >! bax | 6/4 >! baxq | 6/4 > ba | 退出'],
  ['失败后DEL', T, 0, '', 'C-s b a x q DEL DEL', '5/4 > b | 6/4 > ba | 6/4 >! bax | 6/4 >! baxq | 6/4 >! bax | 6/4 > ba'],
  ['失败后接着打再重复', T, 14, '', 'C-s b a z C-s C-s x C-s C-s', '17/16 > b | 18/16 > ba | 23/20 > baz | 35/32 > baz | 35/32 >! baz | 35/32 >! bazx | 35/32 >!wo bazx | 35/32 >!wo bazx'],
  ['失败后换方向', T, 25, '', 'C-s f o o C-r C-r', '25/- >! f | 25/- >! fo | 25/- >! foo | 12/15 < foo | 0/3 < foo'],
  ['从未成功 C-g', T, 0, '', 'C-s x C-g C-g', '0/- >! x | 0/- > | 退出'],
  ['成功 C-g', T, 0, '', 'C-s b a C-g', '5/4 > b | 6/4 > ba | 退出'],
  ['重搜上一个', T, 0, 'baz bar', 'C-s C-s C-s DEL DEL', '11/8 > baz | 23/20 > baz | 11/8 > baz | 0/- >'],
  ['没有上一个', T, 0, '', 'C-s C-s b', '0/- >e | 5/4 > b'],
  ['M-p M-n', T, 0, 'baz bar foo', 'C-s M-p M-p M-p M-p M-n DEL', '11/8 > baz | 19/16 > bar | 27/24 > foo | 35/32 > baz | 35/32 >! foo | 35/32 > baz'],
  ['M-n 起头', T, 0, 'baz bar foo', 'C-s M-n M-n M-p', '3/0 > foo | 7/4 > bar | 15/12 > foo'],
  ['C-s C-s M-p', T, 0, 'baz bar foo', 'C-s C-s M-p', '11/8 > baz | 19/16 > bar'],
  ['打字后 M-p', T, 0, 'baz bar foo', 'C-s b M-p', '5/4 > b | 11/8 > baz'],
  ['粘', T, 0, '', 'C-s C-y C-s DEL DEL', '7/4 > bar | 19/16 > bar | 7/4 > bar | 0/- >'],
  ['大写', 'foo Foo FOO Foo\n', 0, '', 'C-s F o o C-s C-s', '5/4 >c F | 6/4 >c Fo | 7/4 >c Foo | 15/12 >c Foo | 15/12 >!c Foo'],
  ['大写后删', 'foo Foo FOO Foo\n', 0, '', 'C-s f O DEL o C-s C-s', '1/0 > f | 1/0 >!c fO | 1/0 > f | 2/0 > fo | 6/4 > fo | 10/8 > fo'],
  ['取大写词', 'Foo Bar foo bar\n', 0, '', 'C-s C-w C-w C-s', '3/0 > foo | 7/0 > foo bar | 15/8 > foo bar'],
  ['M-c', 'foo Foo FOO Foo\n', 0, '', 'C-s f o M-c C-s M-c C-s', '1/0 > f | 2/0 > fo | 2/0 >c fo | 2/0 >!c fo | 2/0 > fo | 6/4 > fo'],
  ['M-c 大写', 'foo Foo FOO Foo\n', 0, '', 'C-s F o M-c C-s C-s DEL', '5/4 >c F | 6/4 >c Fo | 6/4 > Fo | 10/8 > Fo | 14/12 > Fo | 10/8 > Fo'],
  ['M-c 拨了又拨回来再取词', 'foo FOO Bar\n', 0, '', 'C-s f o o M-c M-c C-s C-w', '1/0 > f | 2/0 > fo | 3/0 > foo | 3/0 >c foo | 3/0 > foo | 7/4 > foo | 11/4 > foo bar'],
  ['M-r', 'fo+ foo f.o\n', 0, '', 'C-s M-r f o + C-s C-s', '0/- >r | 1/0 >r f | 2/0 >r fo | 2/0 >r fo+ | 7/4 >r fo+ | 7/4 >!r fo+'],
  ['M-r 中途', 'fo+ foo f.o\n', 0, '', 'C-s f o + M-r M-r', '1/0 > f | 2/0 > fo | 3/0 > fo+ | 3/0 >r fo+ | 3/0 > fo+'],
  ['非法正则', T, 0, '', 'C-s M-r b [ a ] C-s', '0/- >r | 5/4 >r b | 4/4 >re b[ | 4/4 >re b[a | 6/4 >r b[a] | 10/8 >r b[a]'],
  ['非法正则 C-g', T, 0, '', 'C-s M-r b [ a C-g C-g', '0/- >r | 5/4 >r b | 4/4 >re b[ | 4/4 >re b[a | 5/4 >r b | 退出'],
  ['非法正则 DEL', T, 0, '', 'C-s M-r b [ DEL a', '0/- >r | 5/4 >r b | 4/4 >re b[ | 5/4 >r b | 6/4 >r ba'],
  ['正则取词', 'a.b axb a.b\n', 1, '', 'C-s M-r C-w C-w C-s', '1/- >r | 3/1 >r \\.b | 7/1 >r \\.b axb | 7/1 >!r \\.b axb'],
  ['正则空命中', T, 0, '', 'C-s M-r ^ C-s C-s C-s C-s', '0/- >r | 0/0 >r ^ | 12/12 >r ^ | 24/24 >r ^ | 36/36 >r ^ | 36/36 >!r ^'],
  ['正则放宽', 'abbb ac\n', 0, '', 'C-s M-r a c * C-s', '0/- >r | 1/0 >r a | 7/5 >r ac | 1/0 >r ac* | 7/5 >r ac*'],
  ['往上 $', 'foobar foo\n', 3, '', 'C-r M-r f o o $', '3/- <r | 0/1 <r f | 0/2 <r fo | 0/3 <r foo | 0/3 <!r foo$'],
  ['往上贪婪', 'aaaa\n', 3, '', 'C-r M-r a + C-r', '3/- <r | 2/3 <r a | 2/3 <r a+ | 1/2 <r a+'],
  ['末尾取词', 'foo', 2, '', 'C-s C-w C-w', '3/2 > o | 3/2 > o'],
  ['标点取词', 'a, b.c d\n', 0, '', 'C-s C-w C-w C-w C-w', '1/0 > a | 2/0 > a, | 4/0 > a, b | 6/0 > a, b.c'],
  ['大写历史', 'foo Foo FOO Foo\n', 0, 'foo Foo', 'C-s C-s M-p M-p', '3/0 > foo | 7/4 >c Foo | 11/8 > foo'],
  ['空格', 'foo   bar foo bar\n', 0, '', 'C-s o SPC b', '2/1 > o | 6/2 > o | 7/2 > o b'],
  ['失败后取词', T, 0, '', 'C-s o x C-w C-w DEL', '2/1 > o | 2/1 >! ox | 2/1 >! oxo | 2/1 >! oxo bar | 2/1 >! oxo'],
  ['失败后取词再退', 'ab cd ef gh\n', 0, '', 'C-s b x C-w C-w DEL C-w', '2/1 > b | 2/1 >! bx | 2/1 >! bx cd | 2/1 >! bx cd ef | 2/1 >! bx cd | 2/1 >! bx cd gh'],
  ['往上紧挨着的两处', 'abab', 4, '', 'C-r a b C-r a', '2/3 < a | 2/4 < ab | 0/2 < ab | 0/2 <! aba'],
  ['两个可有可无', 'bac', 0, '', 'C-s M-r a * ?', '0/- >r | 2/1 >r a | 0/0 >r a* | 0/0 >r a*?'],
  ['开正则后接着打', 'foo f.o foo\n', 0, '', 'C-s f M-r . o C-s', '1/0 > f | 1/0 >r f | 2/0 >r f. | 3/0 >r f.o | 7/4 >r f.o'],
  ['关正则后接着打', 'foo f.o foo\n', 0, '', 'C-s M-r f M-r o C-s', '0/- >r | 1/0 >r f | 1/0 > f | 2/0 > fo | 10/8 > fo'],
  ['M-c 后接着打', 'foo Foo foo\n', 0, '', 'C-s f M-c o C-s', '1/0 > f | 1/0 >c f | 2/0 >c fo | 10/8 >c fo'],
  ['往上 M-r 后接着打', 'foo foo foo\n', 11, '', 'C-r f M-r o C-r', '8/9 < f | 8/9 <r f | 8/10 <r fo | 4/6 <r fo'],
  ['整词', 'foobar foo foo bar\n', 0, '', 'C-s W f o o C-s C-s C-s', '0/- >W | 1/0 >W f | 2/0 >W fo | 3/0 >W foo | 10/7 >W foo | 14/11 >W foo | 14/11 >!W foo'],
  ['整词 半截的词', 'foobar foo\n', 0, '', 'C-s W f o DEL o C-s', '0/- >W | 1/0 >W f | 2/0 >W fo | 1/0 >W f | 2/0 >W fo | 2/0 >!W fo'],
  ['整词 几个词', 'foo, bar foobar foo-bar\n', 0, '', 'C-s W f o o SPC b a r C-s C-s', '0/- >W | 1/0 >W f | 2/0 >W fo | 3/0 >W foo | 5/0 >W foo | 6/0 >W foo b | 7/0 >W foo ba | 8/0 >W foo bar | 23/16 >W foo bar | 23/16 >!W foo bar'],
  ['整词 往上', 'foo foobar foo bar\n', 15, '', 'C-r W f o o C-r C-r', '15/- <W | 11/12 <W f | 11/13 <W fo | 11/14 <W foo | 0/3 <W foo | 0/3 <!W foo'],
  ['整词 往上接着按', 'foo foobar foo bar\n', 18, '', 'C-r W f o o C-r C-r', '18/- <W | 11/12 <W f | 11/13 <W fo | 11/14 <W foo | 0/3 <W foo | 0/3 <!W foo'],
  ['整词 中途开', 'foobar foo\n', 0, '', 'C-s f o o W C-s DEL', '1/0 > f | 2/0 > fo | 3/0 > foo | 3/0 >W foo | 10/7 >W foo | 3/0 > foo'],
  ['整词 中途开再打', 'foob foo bar\n', 0, '', 'C-s f o o W SPC b DEL DEL', '1/0 > f | 2/0 > fo | 3/0 > foo | 3/0 >W foo | 9/5 >W foo | 10/5 >W foo b | 9/5 >W foo | 3/0 > foo'],
  ['整词 关掉', 'foobar foo\n', 0, '', 'C-s W f o o C-s W C-s C-s', '0/- >W | 1/0 >W f | 2/0 >W fo | 3/0 >W foo | 10/7 >W foo | 10/7 > foo | 10/7 >! foo | 3/0 >wo foo'],
  ['整词 退', 'foobar foo foo\n', 0, '', 'C-s f o W o C-s DEL DEL DEL', '1/0 > f | 2/0 > fo | 2/0 >W fo | 3/0 >W foo | 10/7 >W foo | 3/0 >W foo | 2/0 > fo | 1/0 > f'],
  ['整词换正则', 'foo f.o foo\n', 0, '', 'C-s W f M-r . o C-s', '0/- >W | 1/0 >W f | 1/0 >r f | 2/0 >r f. | 3/0 >r f.o | 7/4 >r f.o'],
  ['正则换整词', 'f.o foo f o\n', 0, '', 'C-s M-r f . o W C-s C-s', '0/- >r | 1/0 >r f | 2/0 >r f. | 3/0 >r f.o | 3/0 >W f.o | 11/8 >W f.o | 11/8 >!W f.o'],
  ['整词取词', 'foo bar foobar foo bar\n', 0, '', 'C-s W C-w C-w C-s', '0/- >W | 3/0 >W foo | 7/0 >W foo bar | 22/15 >W foo bar'],
  ['整词 大写', 'foo Foo FOOx FOO\n', 0, '', 'C-s W F O O', '0/- >W | 5/4 >cW F | 10/8 >cW FO | 11/8 >cW FOO'],
  ['整词 中文', '输入框 输入 看git状态 git\n', 0, '', 'C-s W 输 入 C-s', '0/- >W | 1/0 >W 输 | 2/0 >W 输入 | 6/4 >W 输入'],
  ['整词 换文字算词界', 'legit 看git状态 git\n', 0, '', 'C-s W g i t C-s C-s', '0/- >W | 8/7 >W g | 9/7 >W gi | 10/7 >W git | 16/13 >W git | 16/13 >!W git'],
  ['整词 只有标点', 'a, b -- c\n', 0, '', 'C-s W , C-s C-s', '0/- >W | 3/1 >W , | 8/4 >W , | 10/9 >W ,'],
  ['整词 打头的空格', 'foo barfoo bar foo\n', 0, '', 'C-s W SPC f o o C-s', '0/- >W | 4/3 >W | 16/14 >W  f | 17/14 >W  fo | 18/14 >W  foo | 18/14 >!W  foo'],
  ['整词 C-g', 'foobar\n', 0, '', 'C-s W f o o x C-g C-g', '0/- >W | 1/0 >W f | 2/0 >W fo | 3/0 >W foo | 3/0 >!W foox | 3/0 >W foo | 退出'],
  ['整词 历史', 'foobar foo bar\n', 0, 'foo', 'C-s W C-s C-s', '0/- >W | 10/7 >W foo | 10/7 >!W foo']
]

/** 真 Emacs 的 `forward-word`(app 里用的是 point.ts 的 `wordEdge`,那是另一处的口径)。 */
const forwardWord = (text: string, from: number): number => {
  const m = /[^\p{L}\p{N}]*[\p{L}\p{N}]*/uy
  m.lastIndex = from
  return from + (m.exec(text)?.[0].length ?? 0)
}

function play(text: string, at: number, ring: IsearchMemory[], keys: string): string[] {
  const [first, ...rest] = keys.split(' ')
  const s = new Isearch(at, first === 'C-s')
  const out: string[] = []
  for (const k of rest) {
    let done = false
    if (k === 'C-s' || k === 'C-r') s.repeat(text, k === 'C-s', ring)
    else if (k === 'C-w') s.yankWord(text, forwardWord)
    else if (k === 'C-y') s.yank(text, 'bar')
    else if (k === 'M-p' || k === 'M-n') s.recall(text, ring, k === 'M-p')
    else if (k === 'M-c') s.toggleCase()
    else if (k === 'M-r') s.toggleRegexp()
    else if (k === 'W') s.toggleWord()
    else if (k === 'DEL') s.del()
    else if (k === 'C-g') done = s.abort()
    else s.type(text, k === 'SPC' ? ' ' : k)
    const { at: a, other, forward, ok, wrapped, fold, error, q } = s.s
    const flags = `${ok ? '' : '!'}${wrapped ? 'w' : ''}${s.over ? 'o' : ''}${fold === 'exact' ? 'c' : ''}${s.regexp ? 'r' : ''}${s.s.word ? 'W' : ''}${error ? 'e' : ''}`
    out.push(done ? '退出' : `${a}/${other ?? '-'} ${forward ? '>' : '<'}${flags} ${q}`.trimEnd())
  }
  return out
}

describe('和真 Emacs 逐键对得上', () => {
  it.each(TABLE)('%s', (_, text, at, ring, keys, after) => {
    const memory = ring ? ring.split(' ').map((q): IsearchMemory => ({ q, fold: 'auto' })) : []
    expect(play(text, at, memory, keys)).toEqual(after.split(' | '))
  })
})

describe('Emacs 没有、或者写法不同的那几处', () => {
  // elisp 里是 `bar\\|f`。`|` 一打就把整条放宽了,得退回这次搜索起的地方重来。
  it('正则的 | 退到上一次 ⌃S 起的地方', () => {
    expect(play('foo bar\n', 0, [], 'C-s M-r b a r | f').slice(-3)).toEqual(['7/4 >r bar', '0/0 >r bar|', '1/0 >r bar|f'])
  })
  it('转义过的 * | 不是运算符,不往回退', () => {
    expect(play('a* b a*\n', 0, [], 'C-s M-r a \\ *').at(-1)).toBe('2/0 >r a\\*')
    expect(play('a|b a|c\n', 0, [], 'C-s M-r a C-s \\ | c').at(-1)).toBe('7/4 >r a\\|c')
  })
  it('没写完的和写错的分开说', () => {
    const s = new Isearch(0, true)
    s.toggleRegexp()
    const say = (q: string): string | null => {
      const back = s.mark()
      s.type(T, q)
      const e = s.s.error
      back()
      return e
    }
    expect(say('[a')).toBe('正则还没写完')
    expect(say('(a')).toBe('正则还没写完')
    expect(say('a\\')).toBe('正则还没写完')
    expect(say('a)')).toBe('正则写错了')
    expect(say('*')).toBe('正则写错了')
  })
  it('字面的 foo( 切成正则当场就说,切回来就没事了', () => {
    const s = new Isearch(0, true)
    for (const c of 'o (') s.type('foo (x)\n', c)
    s.toggleRegexp()
    expect(s.s.error).toBe('正则还没写完')
    s.toggleRegexp()
    expect(s.s.error).toBeNull()
  })
  it('⌫ 退回来的那一格按现在的写法重判:字面时压的 foo( 在正则里照样说没写完', () => {
    const s = new Isearch(0, true)
    for (const c of 'o(o') s.type('o(o)\n', c)
    s.toggleRegexp()
    s.del()
    expect([s.s.q, s.s.error]).toEqual(['o(', '正则还没写完'])
    expect(s.abort()).toBe(false)
    expect([s.s.q, s.s.error]).toEqual(['o', null])
  })
})

describe('输入法组字', () => {
  it('候选怎么变都从组字前重来;上屏之后 ⌫ 一次退掉整段', () => {
    const text = '找到 zhao 找不到 找到'
    const s = new Isearch(0, true)
    const back = s.mark()
    s.type(text, 'zhao')
    expect(s.span).toEqual([3, 7])
    back()
    s.type(text, '找到')
    expect(s.span).toEqual([0, 2])
    expect(s.del()).toBe(true)
    expect(s.s.q).toBe('')
    expect(s.del()).toBe(false)
  })
})

describe('计数', () => {
  const count = (text: string, q: string, regexp = false): number => {
    const s = new Isearch(0, true)
    if (regexp) s.toggleRegexp()
    for (const c of q) s.type(text, c)
    return s.hits(text).length
  }
  it('不重叠,和一路按 ⌃S 停的次数一样', () => {
    expect(count('aaaa', 'aa')).toBe(2)
  })
  it('空命中不算;没写完的正则不算', () => {
    expect(count('a\nb\n', '^', true)).toBe(0)
    expect(count('aaa', 'a[', true)).toBe(0)
  })
  it('分不分大小写和跳的时候一个规矩', () => {
    expect(count('todo TODO Todo', 'todo')).toBe(3)
    expect(count('todo TODO Todo', 'TODO')).toBe(1)
  })
})

describe('搜索历史', () => {
  it('重复的提到最前,空串不进,最多 16 条', () => {
    let ring: IsearchMemory[] = []
    for (const q of ['a', 'b', 'a', '']) ring = pushSearch(ring, { q, fold: 'auto' })
    expect(ring.map((x) => x.q)).toEqual(['a', 'b'])
    for (let i = 0; i < 20; i++) ring = pushSearch(ring, { q: `w${i}`, fold: 'auto' })
    expect(ring).toHaveLength(SEARCH_RING_MAX)
    expect(ring[0].q).toBe('w19')
  })
})

describe('带没带大写', () => {
  it('正则里 \\S 的大写不算', () => {
    expect(hasUpper('\\Sfoo', true)).toBe(false)
    expect(hasUpper('\\Sfoo', false)).toBe(true)
    expect(hasUpper('\\SFoo', true)).toBe(true)
  })
})
