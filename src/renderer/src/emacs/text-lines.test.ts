// 按行算位置的几条。输入框和代码编辑器共用,所以边界在这儿钉一次就够。

import { describe, expect, it } from 'vitest'
import { NO_ARG, type Arg } from './prefix-arg'
import { countedEdge, killLineSpan, lineStart, paragraphLine, recenterOffset, tenthOf, windowRow } from './text-lines'

const BARE: Arg = { n: 4, given: true, bare: true }
const num = (n: number): Arg => ({ n, given: true, bare: false })

const V = 'aa\nbbb\n\ncc' // 行首 0 3 7 8

describe('lineStart', () => {
  it('往下、往上、本行', () => {
    expect(lineStart(V, 4, 0)).toBe(3)
    expect(lineStart(V, 4, 1)).toBe(7)
    expect(lineStart(V, 4, 2)).toBe(8)
    expect(lineStart(V, 4, -1)).toBe(0)
  })

  it('数过头:停在文末 / 文头', () => {
    expect(lineStart(V, 4, 99)).toBe(V.length)
    expect(lineStart(V, 4, -99)).toBe(0)
  })
})

// 期望值取自真 Emacs 29.3 里装着他的 mwim。
describe('countedEdge', () => {
  const V4 = 'aa\n  bb\n\tcc' // 行首 0 3 8

  it('往下 n 行、往上 n 行:第一个字 / 行尾', () => {
    expect(countedEdge(V4, 1, 1, false)).toBe(5)
    expect(countedEdge(V4, 1, 1, true)).toBe(7)
    expect(countedEdge(V4, 10, -1, false)).toBe(5)
    expect(countedEdge(V4, 10, -2, true)).toBe(2)
  })

  it('数过头:停在末行 / 首行,不是文末 / 文头', () => {
    expect(countedEdge(V4, 1, 9, false)).toBe(9)
    expect(countedEdge(V4, 1, 9, true)).toBe(V4.length)
    expect(countedEdge(V4, 10, -9, true)).toBe(2)
  })
})

describe('paragraphLine', () => {
  const run = (lines: string[], from: number, dir: 1 | -1): number | null =>
    paragraphLine((i) => !lines[i].trim(), lines.length, from, dir)
  const LINES = ['p1', 'p1', '', 'p2', ' \t', '', 'p3']

  it('往下:停在段后的空行', () => {
    expect(run(LINES, 0, 1)).toBe(2)
  })

  it('已经在空行上:先出去,再走一段;只有空白的行也算空行', () => {
    expect(run(LINES, 2, 1)).toBe(4)
  })

  it('往上:停在段前的空行', () => {
    expect(run(LINES, 6, -1)).toBe(5)
    expect(run(LINES, 5, -1)).toBe(2)
  })

  it('前面 / 后面没有空行了:到头', () => {
    expect(run(LINES, 6, 1)).toBeNull()
    expect(run(LINES, 1, -1)).toBeNull()
  })
})

describe('recenterOffset(视口 100、行高 10)', () => {
  const at = (arg: Arg, streak = 0): number => recenterOffset(arg, streak, 100, 10)

  it('连按:居中 → 顶 → 底 → 居中', () => {
    expect([0, 1, 2, 3].map((k) => at(NO_ARG, k))).toEqual([45, 0, 90, 45])
  })

  it('⌃U n:第 n 行,0 是最上面,负数从底下数;裸 ⌃U 是居中', () => {
    expect(at(num(0))).toBe(0)
    expect(at(num(3))).toBe(30)
    expect(at(num(-1))).toBe(90)
    expect(at(num(-2))).toBe(80)
    expect(at(BARE, 1), '连着按也还是居中').toBe(45)
  })

  it('不会把这一行滚出去', () => {
    expect(at(num(50))).toBe(90)
    expect(at(num(-50))).toBe(0)
  })
})

// 期望值照真 Emacs 29.3 的 move-to-window-line-top-bottom(23 行的窗口:中 11、顶 0、底 22),只有「数过头」不一样。
describe('windowRow(眼前放得下 11 行)', () => {
  const at = (arg: Arg, streak = 0): number => windowRow(arg, streak, 11)

  it('连按:中 → 顶 → 底 → 中', () => {
    expect([0, 1, 2, 3].map((k) => at(NO_ARG, k))).toEqual([5, 0, 10, 5])
  })

  it('⌃U n:第 n 行,0 是最上面,负数从底下数;裸 ⌃U 是第 4 行。连按几次都一样', () => {
    expect([num(0), num(3), num(-1), num(-2), BARE].map((a) => at(a))).toEqual([0, 3, 10, 9, 4])
    expect(at(num(3), 1)).toBe(3)
  })

  // Emacs 会走到屏幕外面去,画面跟着滚。
  it('数过头:停在眼前最上 / 最下那一行', () => {
    expect([num(99), num(-99)].map((a) => at(a))).toEqual([10, 0])
  })
})

describe('killLineSpan', () => {
  const V2 = 'one\ntwo\nthree'
  const cut = (at: number, arg: Arg): string => {
    const { from, to } = killLineSpan(V2, at, arg)
    return V2.slice(from, to)
  }

  it('不带参数:到行尾;在行尾就是那个换行', () => {
    expect(cut(1, NO_ARG)).toBe('ne')
    expect(cut(3, NO_ARG)).toBe('\n')
    expect(cut(13, NO_ARG)).toBe('')
  })

  it('后面只剩空白:连换行一起', () => {
    const at = (v: string, i: number): string => v.slice(i, killLineSpan(v, i, NO_ARG).to)
    expect(at('ab \t\ncd', 2)).toBe(' \t\n')
    expect(at('ab  ', 2)).toBe('  ')
    expect(at('ab c\n', 2)).toBe(' c')
  })

  // 真 Emacs 29.3,光标在 "two" 的 t 后面。
  it('⌃U n:剪到往下第 n 行的行首;0 剪回行首;负数再往上带几行', () => {
    expect(cut(5, num(1))).toBe('wo\n')
    expect(cut(5, num(2))).toBe('wo\nthree')
    expect(cut(5, num(0))).toBe('t')
    expect(cut(5, num(-1))).toBe('one\nt')
  })
})

describe('tenthOf', () => {
  const V3 = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n') // 69 个字

  // 真 Emacs 29.3 同一段文字:两个 5 都落在第 42 个字(line 6),⌃U 2 ⌥> 是 63(line 9)。
  it('离头 / 尾十分之 n,落在行首', () => {
    expect(tenthOf(V3, 5, false)).toBe(42)
    expect(tenthOf(V3, 5, true)).toBe(42)
    expect(tenthOf(V3, 2, true)).toBe(63)
    expect(tenthOf(V3, 10, false)).toBe(V3.length)
  })
})
