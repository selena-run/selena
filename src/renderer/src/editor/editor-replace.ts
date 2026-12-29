// 代码编辑器里的逐个问的替换。问答那一半在 ../query-replace.ts,这里只有落点。
//
// 问话的工夫焦点垫在编辑器里一块不能打字的 div 上:开着中文输入法按 y,拼音会打进代码里。Monaco
// 收字的那块也能原地关掉输入法(leader-ime.ts 的 imeSwitch),这儿垫一块 div 就够,不必动它里面的
// 东西。焦点不在正文上时 Monaco 不亮选区,所以这一处用装饰点亮。

import type * as monacoNs from 'monaco-editor'
import { moveMarks, shiftSpots, type Splice } from '../emacs/mark-ring'
import type { Edit } from '../emacs/query-replace'
import type { Sought } from '../isearch'
import { replaceOn, type ReplaceSurface } from '../query-replace'
import { editorMarks, noteEditorSweep, pushEditorMark, setEditorMarks } from './editor-mark'

type Editor = monacoNs.editor.IStandaloneCodeEditor

/** `ScrollType.Immediate`、`EndOfLinePreference.LF`。这份文件不许静态引 monaco(12MB),只好写数字。 */
const IMMEDIATE = 1
const LF = 1

/** 第几个字 → 行列。换行算一个字(CRLF 的文件也是),所以不能用 Monaco 自己的 getPositionAt。 */
export function positions(text: string): (at: number) => monacoNs.IPosition {
  const starts = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return (at) => {
    let line = 0
    for (let hi = starts.length - 1; line < hi; ) {
      const mid = (line + hi + 1) >> 1
      if (starts[mid] <= at) line = mid
      else hi = mid - 1
    }
    return { lineNumber: line + 1, column: at - starts[line] + 1 }
  }
}

const rangeOf = (a: monacoNs.IPosition, b: monacoNs.IPosition): monacoNs.IRange => ({
  startLineNumber: a.lineNumber,
  startColumn: a.column,
  endLineNumber: b.lineNumber,
  endColumn: b.column
})

function editorSurface(editor: Editor, model: monacoNs.editor.ITextModel, dropMark: () => void): ReplaceSurface {
  const text = (): string => model.getValue(LF)
  const offset = (p: monacoNs.IPosition): number => model.getValueLengthInRange(rangeOf({ lineNumber: 1, column: 1 }, p), LF)
  const sel = editor.getSelection()
  const marks = editor.createDecorationsCollection()
  const before = { text: text(), version: model.getAlternativeVersionId() }
  let started = false
  // mark 按 Monaco 的字数记:CRLF 的文件里一个换行算两个。
  const splices = (src: string, edits: readonly Edit[]): Splice[] => {
    const at = positions(src)
    const extra = model.getEOL().length - 1
    const wide = (i: number): number => i + extra * (at(i).lineNumber - 1)
    return edits.map((e) => ({ from: wide(e.from), to: wide(e.to), size: e.text.length + extra * (e.text.split('\n').length - 1) }))
  }
  return {
    root: editor.getContainerDomNode(),
    locked: !!editor.getRawOptions().readOnly,
    // 问话的工夫这块编辑器换了文件:正文对不上,那头自己会停。
    text: () => (editor.getModel() === model ? text() : ''),
    at: () => (sel ? offset(sel.getPosition()) : 0),
    region: () => (sel ? [offset(sel.getStartPosition()), offset(sel.getEndPosition())] : [0, 0]),
    hold: (from) => {
      dropMark()
      pushEditorMark(editor, positions(text())(from)) // 换到老远之后,⌃U ⌃⎵ 回得来
      const seat = document.createElement('div')
      seat.tabIndex = -1
      seat.style.cssText = 'position:absolute;outline:0'
      editor.getDomNode()?.append(seat)
      seat.focus({ preventScroll: true })
      return () => {
        marks.clear()
        if (started) editor.pushUndoStop()
        if (document.activeElement === seat) editor.focus()
        seat.remove()
      }
    },
    edit: (edits, all) => {
      // 前后各断一次、中间不断 = 整轮一步。
      if (!started) {
        if (sel) editor.setSelection(sel) // 撤销之后光标回到开始之前的地方
        editor.pushUndoStop()
        started = true
      }
      const at = positions(text())
      const spots = splices(text(), edits)
      const held = editorMarks(editor)
      editor.executeEdits('query-replace', edits.map((e) => ({ range: rangeOf(at(e.from), at(e.to)), text: e.text })))
      setEditorMarks(editor, moveMarks(held, (p) => shiftSpots(p, spots)))
      noteEditorSweep(model, { before: before.version, after: model.getAlternativeVersionId(), spots: splices(before.text, all) })
    },
    show: (from, to) => {
      const at = positions(text())
      const range = rangeOf(at(from), at(to))
      editor.setPosition(at(to))
      editor.revealRangeInCenterIfOutsideViewport(range, IMMEDIATE)
      marks.set([
        { range, options: { isWholeLine: true, className: 'mention-hl-line' } },
        { range, options: { inlineClassName: 'swoop-hit' } }
      ])
    },
    rest: (at) => editor.setPosition(positions(text())(at))
  }
}

/**
 * `dropMark` 收掉 ⌃⎵ 的选中态,不收的话换完再动一下光标,又从老地方选起来了。
 * `word` = 搜到一半转过来的:接着换正在搜的那个词。
 */
export function replaceInEditor(editor: Editor, dropMark: () => void, word?: Sought): void {
  const model = editor.getModel()
  if (model) void replaceOn(editorSurface(editor, model, dropMark), word)
}
