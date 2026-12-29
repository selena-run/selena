// 代码编辑器里的增量搜索。按键、焦点、底栏那句话都在 ../isearch.ts,这里只有落点:文字从模型里取
// (屏幕外的行不在 DOM 里),命中画成和查找框一样的高亮。
//
// 搜到哪儿光标就跟到哪儿(emacs 也是)。命中落在折起来的代码里时 Monaco 会跟着光标自己展开;⌃G 把
// 光标、选区、折叠、滚动整个放回去。

import type * as monacoNs from 'monaco-editor'
import type { Isearch } from '../emacs/isearch'
import { endIsearch, type IsearchTarget, type IsearchView } from '../isearch'
import { pushEditorMark } from './editor-mark'
import { selection, span } from './emacs-kill'
import { positions, replaceInEditor } from './editor-replace'

type Editor = monacoNs.editor.IStandaloneCodeEditor
type Model = monacoNs.editor.ITextModel

/** `ScrollType.Immediate`、`EndOfLinePreference.LF`。这份文件不许静态引 monaco(12MB),只好写数字。 */
const IMMEDIATE = 1
const LF = 1

/** 几万行里搜一个字母有几十万处,数全了每打一个字都要等。 */
const MOST = 9999
/** 眼前这一屏最多点亮多少处。压成一行的文件,一屏就是整份。 */
const MOST_LIT = 500

/** 全文和「第几个字 → 行列」,换行一律算一个字。同一版只算一次。 */
function reader(model: Model): () => { text: string; place: (at: number) => monacoNs.IPosition } {
  let seen: { version: number; text: string; place: (at: number) => monacoNs.IPosition } | null = null
  return () => {
    const version = model.getVersionId()
    if (seen?.version !== version) {
      const text = model.getValue(LF)
      seen = { version, text, place: positions(text) }
    }
    return seen!
  }
}

function modelView(editor: Editor, model: Model, mark: () => monacoNs.Position | null): IsearchView {
  const was = editor.saveViewState()
  const from = editor.getPosition()
  const flat = reader(model)
  const offset = (p: monacoNs.IPosition): number => model.getValueLengthInRange(span({ lineNumber: 1, column: 1 }, p), LF)
  const mine = (): boolean => editor.getModel() === model
  const range = (a: number, b: number): monacoNs.IRange => span(flat().place(a), flat().place(b))
  const lit = editor.createDecorationsCollection()
  let now: Isearch | null = null

  const go = (at: number): void => {
    const to = flat().place(at)
    const other = mark()
    if (other) editor.setSelection(selection(other, to))
    else if (!editor.getPosition()?.equals(to)) editor.setPosition(to)
  }
  // 只点亮眼前这一屏,滚到哪儿补到哪儿。折着的一段展开也算滚(总高变了),露出来的那几行跟着补上。
  const paint = (): void => {
    if (!now || !mine()) return
    const { text } = flat()
    const [a, b] = (!now.s.error && now.span) || [-1, -1]
    const seen = editor.getVisibleRanges().flatMap((v) =>
      now!.hits(text, MOST_LIT, offset({ lineNumber: v.startLineNumber, column: 1 }), offset({ lineNumber: v.endLineNumber, column: v.endColumn }))
    )
    lit.set([
      ...seen.filter(([from]) => from !== a).map(([from, to]) => ({ range: range(from, to), options: { className: 'findMatch' } })),
      ...(a < b ? [{ range: range(a, b), options: { className: 'currentFindMatch', zIndex: 13 } }] : [])
    ])
  }
  const subs = [
    editor.onDidScrollChange(paint),
    // 换了文件:原来那份里的位置全不算数了。编辑器的 DOM 也是新的一份,原来的焦点没处可还。
    editor.onDidChangeModel(() => {
      endIsearch(true)
      editor.focus()
    })
  ]
  return {
    text: () => (mine() ? flat().text : ''),
    caret: () => {
      const p = editor.getPosition()
      return p && offset(p)
    },
    show: (iso) => {
      now = iso
      go(iso.s.at)
      const [a, b] = iso.span ?? [iso.s.at, iso.s.at]
      const hit = range(a, b)
      const reveal = (): void => editor.revealRangeInCenterIfOutsideViewport(hit, IMMEDIATE)
      reveal()
      paint()
      // 放着 mark 时 Monaco 只看选区的另一头,折着的命中要自己展开。它那个命令完了会滚到选区开头,再滚回来。
      const line = hit.startLineNumber
      if (mark() && line > 1 && editor.getTopForLineNumber(line) === editor.getTopForLineNumber(line - 1)) {
        void editor.getAction('editor.unfold')?.run({ levels: 99, direction: 'up', selectionLines: [line - 1] }).then(reveal)
      }
    },
    rect: () => {
      const p = editor.getPosition()
      const at = p && editor.getScrolledVisiblePosition(p)
      const box = editor.getDomNode()?.getBoundingClientRect()
      return at && box ? new DOMRect(box.left + at.left, box.top + at.top, 1, at.height) : null
    },
    // 出发时正选着的接着选;没在选、光标挪过了,出发的地方进 mark 的历史。
    finish: (at) => {
      if (!mine()) return
      go(at)
      if (from && !mark() && !editor.getPosition()?.equals(from)) pushEditorMark(editor, from)
    },
    restore: () => {
      if (mine() && was) editor.restoreViewState(was)
    },
    close: () => {
      for (const s of subs) s.dispose()
      lit.clear()
    },
    marked: !!mark(),
    most: MOST
  }
}

/** 交给 ../isearch.ts 的落点。`mark` 是 ⌃⎵ 放下的那一处,`dropMark` 收掉它。没打开文件给 null。 */
export function editorTarget(editor: Editor, mark: () => monacoNs.Position | null, dropMark: () => void): IsearchTarget | null {
  const host = editor.getDomNode()
  const model = editor.getModel()
  if (!host || !model) return null
  return {
    kind: 'model',
    host,
    view: () => {
      // 从 M-x、前缀键来的,焦点可能还没还回来;搜完要还给谁也是照这一刻记的。
      editor.focus()
      return modelView(editor, model, mark)
    },
    replace: (word) => replaceInEditor(editor, dropMark, word)
  }
}
