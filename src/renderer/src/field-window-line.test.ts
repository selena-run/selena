// @vitest-environment jsdom
//
// 输入框里的 `⌥R`:眼前的第几行从哪个字开始。jsdom 不排版,量位置那一层换成假的 —— 一行放得下 5 个字,
// 行高 10,框顶有 4 的内边距。真的量法由 e2e/scratch-mark-extend-probe.mjs 那几支管。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NO_ARG, type Arg } from './emacs/prefix-arg'

const PER_ROW = 5
/** 这个字画在第几行:换行断一次,一段里每 5 个字折一次。 */
function rowAt(v: string, at: number): number {
  const lines = v.slice(0, at).split('\n')
  const folds = v.split('\n').slice(0, lines.length - 1).reduce((n, l) => n + Math.floor(Math.max(0, l.length - 1) / PER_ROW), 0)
  return lines.length - 1 + folds + Math.floor(lines[lines.length - 1].length / PER_ROW)
}
vi.mock('./caret-rect', () => ({
  caretClientRect: (el: HTMLTextAreaElement, at: number) => ({ x: 0, y: 100 + 4 + rowAt(el.value, at) * 10 - el.scrollTop, lineHeight: 10 })
}))

const { windowLineStart } = await import('./field-window-line')

const num = (n: number): Arg => ({ n, given: true, bare: false })

let el: HTMLTextAreaElement
/** 框里看得见 `rows` 行,滚过去了 `scrolled` 像素。 */
function open(value: string, rows: number, scrolled = 0): void {
  el.value = value
  Object.defineProperty(el, 'clientHeight', { value: rows * 10 + 8, configurable: true })
  el.scrollTop = scrolled
}
const lines = (n: number): string => Array.from({ length: n }, (_, i) => `r${i}`).join('\n')
/** 光标会停在哪一行的开头(那一行的字)。 */
const land = (arg: Arg = NO_ARG, streak = 0): string => {
  const at = windowLineStart(el, arg, streak)
  expect(at === 0 || at === el.value.length || el.value[at - 1] === '\n' || at % PER_ROW === 0, `${at} 不是行首`).toBe(true)
  return el.value.slice(at).split('\n')[0]
}

beforeEach(() => {
  document.body.innerHTML = '<textarea style="padding: 4px"></textarea>'
  el = document.querySelector('textarea')!
  el.getBoundingClientRect = () => new DOMRect(0, 100, 50, 100)
})

describe('⌥R 在输入框里', () => {
  it('连按:中 → 顶 → 底,数的是眼前那几行,不是整段', () => {
    open(lines(20), 5)
    expect([0, 1, 2, 3].map((k) => land(NO_ARG, k))).toEqual(['r2', 'r0', 'r4', 'r2'])
    open(lines(20), 5, 70)
    expect([0, 1, 2].map((k) => land(NO_ARG, k))).toEqual(['r9', 'r7', 'r11'])
  })

  it('⌃U n:第 n 行,负数从底下数', () => {
    open(lines(20), 5, 70)
    expect([num(0), num(1), num(-1), num(-2)].map((a) => land(a))).toEqual(['r7', 'r8', 'r11', 'r10'])
  })

  it('只露半截的行不算', () => {
    open(lines(20), 5, 77)
    expect([1, 2].map((k) => land(NO_ARG, k))).toEqual(['r8', 'r11'])
  })

  it('一段字折成几行就算几行', () => {
    open('0123456789abcdefghi\nzz', 5)
    expect(land(num(2))).toBe('abcdefghi')
    expect(land(num(4))).toBe('zz')
  })

  it('那一行下面没有字了:到文末', () => {
    open('ab\ncd', 5)
    expect(windowLineStart(el, NO_ARG, 2)).toBe(5)
  })

  it('单行框只有一行', () => {
    const line = document.createElement('input')
    line.value = 'abc'
    expect(windowLineStart(line, num(-1), 0)).toBe(0)
  })
})
