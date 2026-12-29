// **光标这一行、选着的一段,往右缩、往左退** —— 草稿纸里的 TAB / ⇧TAB(怎么写回去在 ../scratch-indent.ts)。纯函数。
//
// 整段那一支用的是 ⌥M x ⇥ 的同一个引擎(rigid.ts),只在外面包两件它不管的事:从行中间选起的那一行
// 也一起挪(人看见它亮着),行首用制表符的那段接着用制表符。

import { columnOf } from './columns'
import { lineEnd, lineStart, type Cut } from './edit-ops'
import { rigidOp } from './rigid'
import { headOf, isPicked, tailOf, type Sel } from './text-op'

/** 一次几格,同 Spacemacs。 */
const STEP = 2

export interface Reindent {
  /** 空的 = 什么都没动。 */
  cuts: readonly Cut[]
  sel: Sel
  /** 没动的时候说一句为什么。 */
  say: string
}

const blanks = (v: string, from: number): string => v.slice(from, from + v.slice(from, lineEnd(v, from)).search(/[^ \t]|$/))

/** 上面最近一行有字的,它开头的空白。隔着空行照样往上找(Emacs 的 indent-relative)。 */
function indentAbove(v: string, line: number): string {
  for (let at = line; at > 0; ) {
    at = lineStart(v, at - 1)
    const have = blanks(v, at)
    if (at + have.length < lineEnd(v, at)) return have
  }
  return ''
}

/** 退到第 `col` 列:前面的空白原样留着,被切开的制表符换成空格补齐。 */
function trimTo(have: string, col: number, tab: number): string {
  let i = have.length
  while (columnOf(have, i, tab) > col) i--
  return have.slice(0, i) + ' '.repeat(col - columnOf(have, i, tab))
}

function reindentLine(v: string, at: number, n: number, tab: number): Reindent {
  const line = lineStart(v, at)
  const have = blanks(v, line)
  const code = line + have.length
  const col = columnOf(have, have.length, tab)
  let next: string
  if (n < 0) next = trimTo(have, Math.max(0, col + n * STEP), tab)
  else {
    // 先和上一行对齐,这算一下;已经对齐了(或者更靠右)就一下补两格。
    const above = indentAbove(v, line)
    const short = col < columnOf(above, above.length, tab)
    next = (short ? above : have) + ' '.repeat((n - (short ? 1 : 0)) * STEP)
  }
  if (next === have) return { cuts: [], sel: { at, mark: at }, say: n < 0 ? '已经顶格了' : '' }
  // 光标在行首空白里就停到缩进的末尾(接着就能打字),在字上就跟着字走。
  const to = at <= code ? line + next.length : at + next.length - have.length
  return { cuts: [[line, code, next]], sel: { at: to, mark: to }, say: '' }
}

/** 改完之后 `at` 在哪儿。停在行首空白里的跟着后面的字走,行首的留在行首。 */
function place(cuts: readonly Cut[], at: number): number {
  let moved = 0
  for (const [a, b, text] of cuts) {
    if (at <= a) break
    if (at < b) return a + moved + Math.max(0, text.length - (b - at))
    moved += text.length - (b - a)
  }
  return at + moved
}

function reindentBlock(v: string, sel: Sel, n: number, tab: number): Reindent {
  const line = lineStart(v, headOf(sel))
  const text = v.slice(line, tailOf(sel))
  // 行首是制表符的一段(贴来的 Go、Makefile)接着用制表符;有一行拿满一格的空格开头,就是用空格的。
  const tabs = /^\t/m.test(text) && !new RegExp(`^ {${tab}}`, 'm').test(text)
  const r = rigidOp(v, [{ at: tailOf(sel), mark: line }], { tab, stop: STEP, tabs, lang: '' }, { by: n * STEP })
  // 选区自己算:头可能从行中间起,而引擎拿到的是扩到行首的那段。
  return { cuts: r.cuts, sel: { at: place(r.cuts, sel.at), mark: place(r.cuts, sel.mark) }, say: r.say }
}

/** 算出怎么改。`n` 正的往右、负的往左,一下两格。 */
export function reindent(v: string, sel: Sel, n: number, tab = 8): Reindent {
  if (!n) return { cuts: [], sel, say: '参数是 0,什么都没动' }
  return isPicked(sel) ? reindentBlock(v, sel, n, tab) : reindentLine(v, sel.at, n, tab)
}
