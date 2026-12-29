// ⌥M x 那一组在代码编辑器里怎么写进去(次序和「接着按」在 ../text-ops-run.ts,改什么在 ../emacs/text-ops.ts)。
// 好几个光标一起改:每个选区各算各的,合成一次写回去。

import type * as monacoNs from 'monaco-editor'
import type { TextAction } from '../../../shared/store'
import type { Rule } from '../emacs/align'
import type { Arg } from '../emacs/prefix-arg'
import { isPicked, type Sel } from '../emacs/text-op'
import { swapWords } from '../text-edit'
import { runTextOp, type TextHost } from '../text-ops-run'
import { deactivateMark, editorMarks, setEditorMarks } from './editor-mark'
import { collapse, flatOf, selection, span } from './emacs-kill'

type Editor = monacoNs.editor.IStandaloneCodeEditor

function hostOf(editor: Editor, model: monacoNs.editor.ITextModel): TextHost {
  /** 选上这几段。`active` = 标记也激活着。 */
  const select = (sels: readonly Sel[], active: boolean): void => {
    const { place } = flatOf(model)
    editor.setSelections(sels.map((s) => selection(place(s.mark), place(s.at))))
    // 标记存的是 Monaco 自己的字数(CRLF 算两个)。
    if (active) setEditorMarks(editor, { ...editorMarks(editor), mark: model.getOffsetAt(place(sels[0].mark)), active: true })
    const main = editor.getPosition()
    if (main) editor.revealPosition(main)
  }
  return {
    owner: editor,
    locked: editor.getRawOptions().readOnly ? '这里是只读的,改不了' : '',
    read: () => {
      const flat = flatOf(model)
      const sels = (editor.getSelections() ?? []).map((s): Sel => {
        const mark = { lineNumber: s.selectionStartLineNumber, column: s.selectionStartColumn }
        return { at: flat.offset(s.getPosition()), mark: flat.offset(mark) }
      })
      const { tabSize, indentSize, insertSpaces } = model.getOptions()
      return { text: flat.text, sels, env: { tab: tabSize, stop: indentSize || tabSize, tabs: !insertSpaces, lang: model.getLanguageId() } }
    },
    stamp: () => `${model.uri?.toString()}#${model.getAlternativeVersionId()}`,
    refuses: () => '',
    write: (r, { keep, join, more }) => {
      const { active } = editorMarks(editor)
      const { place } = flatOf(model)
      const edits = r.cuts.map(([a, b, text]) => ({ range: span(place(a), place(b)), text }))
      if (!join) editor.pushUndoStop()
      if (!editor.executeEdits('emacs', edits)) return false
      select(keep ? r.sels : r.sels.map((s) => ({ at: s.at, mark: s.at })), keep && active)
      if (!keep) deactivateMark(editor)
      if (!more) editor.pushUndoStop()
      return true
    },
    select: (sels) => select(sels, sels.some(isPicked)),
    settle: (release) => {
      editor.pushUndoStop()
      if (!release) return
      deactivateMark(editor)
      collapse(editor)
    },
    swap: swapWords,
    alive: () => editor.getModel() === model
  }
}

export function runTextInEditor(editor: Editor, cmd: TextAction, arg: Arg, rule?: Rule): void {
  const model = editor.getModel()
  if (model) runTextOp(hostOf(editor, model), cmd, arg, rule)
}
