import { describe, expect, it } from 'vitest'
import { transpose, type TransposeAction } from './transpose'

// 更全的一份在 scripts/emacs-oracle(tx* ts* tp*,真 Emacs 和真 Chromium 逐条比)。这儿挑每条规矩一两例,
// 期望值取自那份 golden;有意和 Emacs 不一样的单独一组。

/** 光标写成 `|`。换不成的原样返回。 */
function run(before: string, cmd: TransposeAction, n = 1): string {
  const at = before.indexOf('|')
  const v = before.replace('|', '')
  const p = transpose(v, at, cmd, n)
  if (!p) return before
  const out = v.slice(0, p.from) + p.insert + v.slice(p.to)
  const to = p.caret ?? p.from + p.insert.length
  return `${out.slice(0, to)}|${out.slice(to)}`
}

describe('⌃⌥T 对调两段括号', () => {
  it.each<[string, string, number?]>([
    ['foo |bar', 'bar foo|'],
    ['foo b|ar baz', 'foo baz bar|'],
    ['f(a)| [b] c', 'f[b] (a)| c'],
    ['(a |b)', '(b a|)'],
    ['f(aa,| bb)', 'f(bb, aa|)'],
    ['foo\n|bar', 'bar\nfoo|'],
    ['你好 |世界', '世界 你好|'],
    ['"a b" |(c d) e', '(c d) "a b"| e'],
    ['(a)| [b] {c} d', '[b] {c} (a)| d', 2],
    ['aa| bb cc', 'bb cc aa|', 9],
    ['aa bb| cc', 'bb| aa cc', -1],
    ['aa bb cc| dd', 'cc| aa bb dd', -2]
  ])('%s → %s', (from, to, n) => expect(run(from, 'transpose-sexps', n)).toBe(to))

  it.each(['(a|)', '(|a b)', 'aa (|bb) cc', 'aa bb|', 'aa|'])('%s:括号外面的不换进来,一头没有东西也不换', (s) =>
    expect(run(s, 'transpose-sexps')).toBe(s)
  )
})

describe('⌥M x t s 对调两句', () => {
  it.each<[string, string, number?]>([
    ['Aa b|b. Cc dd. Ee ff.', 'Cc dd. Aa bb.| Ee ff.'],
    ['Aa bb. Cc| dd. Ee ff.', 'Aa bb. Ee ff. Cc dd.|'],
    ['先看|日志。再改代码！真的吗？', '再改代码！先看日志。|真的吗？'],
    ['Aa. B|b.\n\nCc. Dd.', 'Aa. Cc.\n\nBb.| Dd.'],
    ['|A a. B b. C c. D d.', 'B b. C c. A a.| D d.', 2],
    ['A a. B b. C| c. D d.', 'A a. C c.| B b. D d.', -1]
  ])('%s → %s', (from, to, n) => expect(run(from, 'transpose-sentences', n)).toBe(to))
})

describe('⌥M x t p 对调两段', () => {
  it.each<[string, string, number?]>([
    ['a1\n\nb1\nb|2\n\nc1\n', 'a1\n\nc1\n\nb1\nb2\n|'],
    ['a1\n\n|b1\nb2\n\nc1\n', 'a1\n\nc1\n\nb1\nb2\n|'],
    ['\na|1\n\nb1\n\nc1\n\nd1\n', '\nb1\n\nc1\n\na1\n|\nd1\n', 2],
    ['a1\n\nb1\n\nc|1\n\nd1\n', 'a1\n\nc1\n|\nb1\n\nd1\n', -1]
  ])('%j → %j', (from, to, n) => expect(run(from, 'transpose-paragraphs', n)).toBe(to))
})

describe('有意和 Emacs 不一样', () => {
  // Emacs:"\nb1\nb2\na1\na2\n\nc1" —— 空行跑到最上面,两段粘成一段。
  it('★ 头一段前面没有空行:空行留在两段中间', () =>
    expect(run('a1\na|2\n\nb1\nb2\n\nc1', 'transpose-paragraphs')).toBe('b1\nb2\n\na1\na2\n|\nc1'))

  // Emacs:"\nb1a1\n" —— 两段接到同一行上。
  it('★ 末尾没有换行:换行留在两段中间', () =>
    expect(run('a|1\n\nb1', 'transpose-paragraphs')).toBe('b1\n\na1|'))

  // Emacs 报错的同时把光标挪到了它找到一半的地方。
  it.each<[TransposeAction, string, number]>([
    ['transpose-sentences', 'Aa bb. Cc| dd.', 1],
    ['transpose-sentences', 'A| a. B b. C c.', 9],
    ['transpose-paragraphs', 'a1\n\nb|1', 1],
    ['transpose-paragraphs', 'a1\n\nb|1\n\nc1\n', -9],
    ['transpose-sexps', '(aa) (b|b)', 1]
  ])('%s 换不成:光标不动(%j)', (cmd, s, n) => expect(run(s, cmd, n)).toBe(s))

  it('⌃U 0 什么都不做', () => expect(run('aa bb| cc', 'transpose-sexps', 0)).toBe('aa bb| cc'))
})
