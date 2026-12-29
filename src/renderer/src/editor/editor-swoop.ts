// 代码编辑器的 ⌃S:在**当前文件**里 swoop。面板那一半在 ../text-swoop.ts,这里只有落点。
//
// 看哪条,编辑器的光标就跟到哪条(helm-swoop 也是这样)。Monaco 的光标是模型里的东西,
// `setPosition` 不碰焦点,所以 helm 的输入框照常收字;它还有个白捡的好处 —— 命中落在折叠起来
// 的代码里时 Monaco 会自己展开。取消时整份视图状态(光标、选区、折叠、滚动)原样放回去。

import type * as monacoNs from 'monaco-editor'
import { message } from '../echo'
import { helmPanelTop } from '../helm'
import { openTextSwoop, type TextSpan } from '../text-swoop'
import { pushEditorMark } from './editor-mark'

type Editor = monacoNs.editor.IStandaloneCodeEditor

/** `ScrollType.Immediate`。这份文件不许静态引 monaco(12MB),只好写数字。 */
const IMMEDIATE = 1

/** 算「正中」用的一行高。差几个像素看不出来,不值得去问字号。 */
const LINE = 20

export function openEditorSwoop(editor: Editor, file: () => string): void {
  let from: {
    file: string
    view: monacoNs.editor.ICodeEditorViewState | null
    at: monacoNs.Position | null
  } | null = null
  let grow: monacoNs.IDisposable | null = null
  let replace: (() => void) | null = null
  const hit = editor.createDecorationsCollection()

  /** 收掉预览的痕迹。 */
  const tidy = (): void => {
    grow?.dispose()
    grow = null
    replace = null
    hit.clear()
    editor.updateOptions({ scrollBeyondLastLine: false }) // CodeEditor 建的时候就是 false
  }

  openTextSwoop({
    title: () => file().split('/').pop() ?? '',
    placeholder: '在这份文件里找',
    jumps: true,
    begin: () => {
      const model = editor.getModel()
      if (!model) return null
      const p = editor.getPosition()
      from = { file: file(), view: editor.saveViewState(), at: p }
      // 展开折叠是 Monaco 迟一拍才做的,展开之后那一行就不在刚才算的位置上了 —— 高度一变重摆一次。
      grow?.dispose()
      grow = editor.onDidContentSizeChange((e) => {
        if (e.contentHeightChanged) replace?.()
      })
      const sel = editor.getSelection()
      return {
        lines: model.getLinesContent(),
        line: (p?.lineNumber ?? 1) - 1,
        col: (p?.column ?? 1) - 1,
        selected: sel ? model.getValueInRange(sel) : ''
      }
    },
    preview: (at, stay) => {
      const model = editor.getModel()
      if (!model || at.line >= model.getLineCount()) return
      // 面板盖着编辑器的下半截。不放开这一条的话,文件末尾那十几行滚不到面板上方来。
      editor.updateOptions({ scrollBeyondLastLine: true })
      const pos = { lineNumber: at.line + 1, column: at.col + 1 }
      editor.setPosition(pos)
      hit.set([
        { range: lineRange(at, 1, 1), options: { isWholeLine: true, className: 'mention-hl-line' } },
        { range: lineRange(at, at.col + 1, at.col + 1 + at.len), options: { inlineClassName: 'swoop-hit' } }
      ])
      replace = () => place(editor, pos, stay)
      replace()
    },
    land: (at, text) => {
      tidy()
      const model = editor.getModel()
      // 面板开着的工夫这块编辑器换了文件,或者文件被改过 —— 那个行号指的已经不是选中的那一行。
      if (!model || file() !== from?.file || model.getLinesContent()[at.line]?.trim() !== text) {
        message('文件刚刚变过,那一行不在原处了')
        return
      }
      const pos = { lineNumber: at.line + 1, column: at.col + 1 }
      // 出发的地方进 mark 的历史,`⌃U ⌃⎵` 回得来。
      if (from.at && !from.at.equals(pos)) pushEditorMark(editor, from.at)
      editor.focus()
      editor.setPosition(pos)
      editor.revealPositionInCenter(pos, IMMEDIATE)
    },
    cancel: () => {
      tidy()
      if (from?.view && file() === from.file) editor.restoreViewState(from.view)
    }
  })
}

function lineRange(at: TextSpan, a: number, b: number): monacoNs.IRange {
  return { startLineNumber: at.line + 1, startColumn: a, endLineNumber: at.line + 1, endColumn: b }
}

/** 把那一行摆到**面板上方那块**的正中。 */
function place(editor: Editor, pos: monacoNs.IPosition, stay: boolean): void {
  const box = editor.getDomNode()?.getBoundingClientRect()
  if (!box) return
  const band = Math.min(box.bottom, helmPanelTop()) - box.top
  if (band < LINE * 2) {
    editor.revealPositionInCenter(pos, IMMEDIATE)
    return
  }
  const top = editor.getTopForPosition(pos.lineNumber, pos.column)
  const y = top - editor.getScrollTop()
  if (stay && y >= 0 && y + LINE <= band) return
  editor.setScrollTop(top - (band - LINE) / 2, IMMEDIATE)
}
