// **输入框里「眼前的第几行」从哪个字开始**(`⌥R` 用)。
//
// 行是画面上的行:一段长字折成三行就是三行。textarea 不肯说第几行断在哪儿,只能拿镜子量
// (caret-rect.ts):字越靠后就越靠下,对半找。

import { caretClientRect } from './caret-rect'
import { windowRow } from './emacs/text-lines'
import type { Arg } from './emacs/prefix-arg'

/** 只露半截的行不算。那一行下面已经没有字了就到文末,emacs 也是这样。 */
export function windowLineStart(el: HTMLTextAreaElement | HTMLInputElement, arg: Arg, streak: number): number {
  if (el instanceof HTMLInputElement) return 0
  const first = caretClientRect(el, 0)
  const h = first.lineHeight
  const rowOf = (at: number): number => Math.round((caretClientRect(el, at).y - first.y) / h)
  /** 头一行离可视区上沿多远,滚过去了是负的。 */
  const y = first.y - el.getBoundingClientRect().top - el.clientTop
  const top = Math.max(0, Math.ceil(-y / h - 0.1))
  const room = el.clientHeight - (parseFloat(getComputedStyle(el).paddingBottom) || 0) - (y + top * h)
  const row = top + windowRow(arg, streak, Math.max(1, Math.floor(room / h + 0.1)))
  let [before, at] = [-1, el.value.length + 1]
  while (at - before > 1) {
    const mid = (before + at) >> 1
    if (rowOf(mid) >= row) at = mid
    else before = mid
  }
  return Math.min(at, el.value.length)
}
