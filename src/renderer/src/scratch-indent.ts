// 草稿纸里的 TAB / ⇧TAB。Emacs 在普通文字里就是这么用的:没选区管光标这一行,选着一段就整段一起挪。
// 挪到哪儿由 emacs/reindent.ts 算,这儿只管写回去。

import { message } from './echo'
import { reindent } from './emacs/reindent'
import { headOf, tailOf } from './emacs/text-op'
import { notInMacro } from './emacs-keys'
import { noteOtherCommand } from './kill-ring'
import { takeArg } from './prefix-arg'
import { writeValue } from './text-edit'
import { fieldMarks, fieldPoint, setFieldMarks } from './text-mark'
import { checkpointBeforeEdit } from './undo-ring'

/** TAB(`dir` 是 1)/ ⇧TAB(-1)。一下算一步撤销;选着的那段还选着,好接着按。 */
export function indentInField(ta: HTMLTextAreaElement, dir: 1 | -1): void {
  const at = fieldPoint(ta)
  const mark = at === ta.selectionStart ? ta.selectionEnd : ta.selectionStart
  const { cuts, sel, say } = reindent(ta.value, { at, mark }, takeArg() * dir, Number(getComputedStyle(ta).tabSize) || 8)
  noteOtherCommand()
  // 挪多少要看上一行,原样重放出来的不是同一件事。
  notInMacro('这样缩进')
  if (!cuts.length) {
    if (say) message(say)
    return
  }
  const { active } = fieldMarks(ta)
  checkpointBeforeEdit(ta)
  const v = ta.value
  let [out, done] = ['', 0]
  for (const [a, b, text] of cuts) {
    out += v.slice(done, a) + text
    done = b
  }
  writeValue(ta, out + v.slice(done), headOf(sel), tailOf(sel))
  if (sel.at < sel.mark) ta.setSelectionRange(sel.at, sel.mark, 'backward')
  // 改字会让标记失活;选着的那段还要接着用。
  if (active) setFieldMarks(ta, { ...fieldMarks(ta), mark: sel.mark, active: true })
}
