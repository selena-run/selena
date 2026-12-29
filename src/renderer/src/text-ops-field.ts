// ⌥M x 那一组在输入框、草稿纸里怎么写进去(次序和「接着按」在 text-ops-run.ts,改什么在 emacs/text-ops.ts)。

import type { TextAction } from '../../shared/store'
import type { Rule } from './emacs/align'
import type { Arg } from './emacs/prefix-arg'
import { isPicked, type Sel } from './emacs/text-op'
import { clearTextMark } from './point'
import { swapWords, writeValue } from './text-edit'
import { fieldMarks, fieldPoint, setFieldMarks } from './text-mark'
import { runTextOp, type TextHost } from './text-ops-run'
import { checkpointBeforeEdit, continueStep } from './undo-ring'

type Field = HTMLTextAreaElement | HTMLInputElement

const pick = (el: Field, { at, mark }: Sel): void =>
  el.setSelectionRange(Math.min(at, mark), Math.max(at, mark), at < mark ? 'backward' : 'forward')

function hostOf(el: Field): TextHost {
  return {
    owner: el,
    locked: el.readOnly || el.disabled ? '这份内容是只读的,改不了' : '',
    read: () => {
      const at = fieldPoint(el)
      const [from, to] = [el.selectionStart ?? at, el.selectionEnd ?? at]
      // 缩进一格两个空格,同 Spacemacs。
      const env = { tab: Number(getComputedStyle(el).tabSize) || 8, stop: 2, tabs: false, lang: '' }
      return { text: el.value, sels: [{ at, mark: at === from ? to : from }], env }
    },
    stamp: () => el.value,
    refuses: (r) => (el instanceof HTMLInputElement && r.cuts.some((c) => c[2].includes('\n')) ? '这个框只有一行,放不下' : ''),
    write: (r, { keep, join }) => {
      const [sel] = r.sels
      const was = fieldMarks(el)
      // 高亮不留的先撤再改:撤销照改之前的样子还原,选区跟着回来的话,接着打的字就把它盖掉了。
      if (!keep) clearTextMark(el)
      if (join) continueStep(el)
      else checkpointBeforeEdit(el)
      const v = el.value
      let [out, at] = ['', 0]
      for (const [a, b, text] of r.cuts) {
        out += v.slice(at, a) + text
        at = b
      }
      writeValue(el, out + v.slice(at), Math.min(sel.at, keep ? sel.mark : sel.at), Math.max(sel.at, keep ? sel.mark : sel.at))
      if (!keep) return true
      pick(el, sel)
      if (was.active) setFieldMarks(el, { ...fieldMarks(el), mark: sel.mark, active: true })
      return true
    },
    select: ([sel]) => {
      pick(el, sel)
      if (isPicked(sel)) setFieldMarks(el, { ...fieldMarks(el), mark: sel.mark, active: true })
    },
    settle: (release) => {
      if (!release) return
      const at = fieldPoint(el)
      clearTextMark(el)
      el.setSelectionRange(at, at)
    },
    swap: swapWords,
    alive: () => el.isConnected
  }
}

export const runTextInField = (cmd: TextAction, el: Field, arg: Arg, rule?: Rule): void => runTextOp(hostOf(el), cmd, arg, rule)
