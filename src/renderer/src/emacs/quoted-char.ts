// **`C-q`(quoted-insert)里「这一记是哪个字符」** —— 纯判断,没有 DOM、没有状态。
//
// 照 Emacs 的 `read-quoted-char`:控制键给控制字符(⌃A = 1),⌥ 把第 8 位置上(⌥X = ø),数字按八进制
// 攒成一个编码(`101` 回车 = A)。等键、说话、往哪儿插是 renderer/quoted-insert.ts 的事。
//
// 只有一处和它不一样:⏎ 和 ⌃M 给的是换行。Emacs 里它们是单独一个 CR,而这儿的输入框和代码编辑器都存
// 不住 CR(要么换成换行,要么跟着整份文件的换行走),给了也是假的。

import { CODE_PUNCT } from '../../../shared/store'

/** 用得着的那几个字段,DOM 的 KeyboardEvent 就是这个形状。 */
export interface QuotedKey {
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

const NAMED: Readonly<Record<string, string>> = { Enter: '\n', Tab: '\t', Escape: '\x1b', Backspace: '\x7f' }

/** 按着 ⌃⇧ 时 `key` 给的可能是没上档的那个字,从键位认:⌃@ ⌃^ ⌃_ ⌃?。 */
const CTRL_SHIFT: Readonly<Record<string, string>> = { Digit2: '@', Digit6: '^', Minus: '_', Slash: '?' }

/** 按着 ⌥ 时 `key` 给的是合成出来的字形(⌥X → ≈),从键位取它本来是哪个字。上档的符号键认不出来。 */
function underOption({ code, shiftKey }: QuotedKey): string | null {
  const letter = /^Key([A-Z])$/.exec(code)?.[1]
  if (letter) return shiftKey ? letter : letter.toLowerCase()
  if (code === 'Space') return ' '
  return shiftKey ? null : (/^Digit(\d)$/.exec(code)?.[1] ?? CODE_PUNCT[code] ?? null)
}

/** ⌃ 和这个字合起来是哪个控制字符。没有这一格的(⌃1)给 null。 */
function controlOf(ch: string): string | null {
  if (ch === '?') return '\x7f'
  return /^[ @-_a-z]$/.test(ch) ? String.fromCharCode(ch.charCodeAt(0) & 31) : null
}

/** 单独的 CR 存不住,见文件头。 */
const storable = (ch: string): string => (ch === '\r' ? '\n' : ch)

/** 这一记是哪个字符。没有字符的(方向键、F1、⌃1、带 ⌘ 的)给 null。 */
export function charOfKey(e: QuotedKey): string | null {
  if (e.metaKey) return null
  const named = NAMED[e.key]
  if (named) return e.ctrlKey || e.altKey ? null : named
  let ch = e.altKey ? underOption(e) : [...e.key].length === 1 ? e.key : null
  if (ch !== null && e.ctrlKey) ch = controlOf((e.shiftKey && CTRL_SHIFT[e.code]) || ch)
  if (ch === null || !e.altKey) return ch === null ? null : storable(ch)
  return String.fromCharCode(ch.charCodeAt(0) | 128)
}

/** 八进制的一位。8 和 9 不是,它们就是字面的 8 和 9。 */
export const octalDigit = (e: QuotedKey): string | null =>
  !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && /^[0-7]$/.test(e.key) ? e.key : null

/** 攒下的几位八进制是哪个字符。超出 Unicode、或者是半个代理对的给 null。 */
export function charOfOctal(digits: string): string | null {
  const code = parseInt(digits, 8)
  if (!(code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) return null
  return storable(String.fromCodePoint(code))
}

/** 画不出样子的那些叫什么。 */
const NAMES: Readonly<Record<string, string>> = {
  '\0': 'NUL',
  '\t': 'TAB',
  '\n': '换行',
  '\x1b': 'ESC',
  '\x7f': 'DEL',
  ' ': '空格',
  '\xa0': '不断开的空格',
  '\xad': '软连字符',
  '\u200b': '零宽空格',
  '\u3000': '全角空格',
  '\ufeff': 'BOM'
}

/** 插进去看得见样子吗(空格算看得见:光标走了一格)。 */
export const visibleChar = (ch: string): boolean => ch === ' ' || !/[\p{C}\p{Z}]/u.test(ch)

/** 说给人听的名字:看得见的就是它自己,别的给名字和编码。 */
export function nameOfChar(ch: string): string {
  const code = ch.codePointAt(0) ?? 0
  const name = NAMES[ch] ?? (code < 32 ? `⌃${String.fromCharCode(code + 64)}` : '')
  if (name && code < 128) return name
  if (visibleChar(ch)) return `「${ch}」`
  const hex = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
  return name ? `${name}(${hex})` : hex
}

/** 控制字符里在普通输入框中画不出任何样子的:除了 TAB 和换行。 */
export function isHiddenControl(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (code < 32 && ch !== '\t' && ch !== '\n') || (code >= 127 && code < 160)
}
