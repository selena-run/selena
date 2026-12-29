// 草稿纸里的 ⌃X ⌃E(eval-last-sexp)—— 算选中的式子,没选就算光标那一行,结果在底栏。
// 带着 ⌃U 就把「= 结果」接着写在式子后面,一步能撤。
//
// Emacs 在 *scratch* 里算的是 elisp;这儿只认算式,纸上的字永远不当代码跑。

import { message } from './echo'
import { calc } from './emacs/arith'
import { lineStart } from './emacs/edit-ops'
import { toArg, type Given } from './emacs/prefix-arg'
import { oneLine } from './kill-ring'
import { replaceIn } from './text-edit'

/** `el` 在草稿纸里时,那张纸的正文。结果抽屉另算一层,不在里头。 */
export function scratchText(el: Element | null): HTMLTextAreaElement | null {
  const region = el?.closest<HTMLElement>('[data-focus-region]')
  return region?.dataset.focusRegion === 'scratch' ? region.querySelector('textarea') : null
}

/** 算成了返回 null;没算成返回为什么(已经在底栏说过了)—— 放宏的要拿它停下来。 */
export function evalInScratch(ta: HTMLTextAreaElement, given: Given): string | null {
  const v = ta.value
  let from = ta.selectionStart
  let to = ta.selectionEnd
  const picked = from < to
  if (!picked) {
    from = lineStart(v, from)
    const nl = v.indexOf('\n', to)
    to = nl < 0 ? v.length : nl
  }
  const raw = v.slice(from, to)
  const expr = raw.trim()
  const r = expr ? calc(expr) : picked ? '选中的是空的' : '这一行是空的'
  if (typeof r === 'string') {
    message(r)
    return r
  }
  // 再大下去整数的末几位就不准了,别写成等号。
  const is = Number.isInteger(r) && !Number.isSafeInteger(r) ? '≈' : '='
  if (toArg(given).given) {
    const end = from + raw.trimEnd().length
    replaceIn(ta, end, end, ` ${is} ${r}`)
  }
  message(`${oneLine(expr, 60)} ${is} ${r}`)
  return null
}
