// 代码编辑器里的 mark 与它的历史。环怎么长、怎么转在 ../emacs/mark-ring.ts,输入框那一份在
// ../text-mark.ts。
//
// 按**文件**各一份:换标签时编辑器还是同一个,里头的字整份换掉。位置存成「全文第几个字」,改了字
// 就跟着平移;整份灌进来的(换文件、外面重载)推不出谁挪到了哪儿,按原来的字数留着。

import type * as monacoNs from 'monaco-editor'
import {
  moveMarks, noMarks, pushMark, shiftPos, shiftSpots, squeezes, undoneCut, unsqueeze,
  type Marks, type Splice, type Squeeze
} from '../emacs/mark-ring'

type Editor = monacoNs.editor.IStandaloneCodeEditor

const books = new WeakMap<Editor, { file: () => string; byFile: Map<string, Marks<number>> }>()

/** 这个编辑器此刻那份文件的 mark 与历史。 */
export function editorMarks(editor: Editor): Marks<number> {
  const book = books.get(editor)
  return book?.byFile.get(book.file()) ?? noMarks()
}

export function setEditorMarks(editor: Editor, marks: Marks<number>): void {
  const book = books.get(editor)
  book?.byFile.set(book.file(), marks)
}

/** 记下 `at`,不开始选 —— `⌃Y`、`⌥<`、搜索落定之前的位置都从这儿进历史。 */
export function pushEditorMark(editor: Editor, at: monacoNs.IPosition): void {
  const model = editor.getModel()
  if (model) setEditorMarks(editor, pushMark(editorMarks(editor), model.getOffsetAt(at)))
}

/** 失活,位置还记着。返回"本来激活着吗"。不动画面上那段高亮。 */
export function deactivateMark(editor: Editor): boolean {
  const m = editorMarks(editor)
  if (m.active) setEditorMarks(editor, { ...m, active: false })
  return m.active
}

/**
 * 光标挪到 `to`,正选着就把 mark 到那儿的一段选上 —— 真 Emacs 里不管谁挪的光标,选区都跟过去。只
 * `setPosition` 的话画面上什么都没选着,接着 `⌃W` 却剪走一大段。不滚动。
 *
 * ⚠️ 用 **ISelection**(selectionStart… / position…)而不是 IRange:只有这个形状说得出
 *    "锚点在哪头、光标在哪头"。IRange 一律把光标放在 end 上,往回选的时候光标就跑到另一头去了。
 */
export function carryPoint(editor: Editor, to: monacoNs.IPosition): void {
  const m = editorMarks(editor)
  const from = m.active && m.mark !== null ? editor.getModel()?.getPositionAt(m.mark) : null
  if (!from) return editor.setPosition(to)
  editor.setSelection({
    selectionStartLineNumber: from.lineNumber,
    selectionStartColumn: from.column,
    positionLineNumber: to.lineNumber,
    positionColumn: to.column
  })
}

/** 逐个替换的一整趟:从 `before` 那一版换到 `after` 那一版(撤回来版本号会还原),换了哪几处。 */
interface Sweep {
  before: number
  after: number
  spots: readonly Splice[]
}
/** 把标记挤到一起的一刀,`size` = 剪之前全文几个字。 */
interface Cut extends Squeeze<number> {
  size: number
}
const CUTS = 50
/** `at` = 上一次改动落定之后的版本号。`cuts` 近的在前。 */
interface Log {
  at: number
  sweeps: Sweep[]
  cuts: Cut[]
}
const logs = new WeakMap<monacoNs.editor.ITextModel, Log>()

function logOf(model: monacoNs.editor.ITextModel): Log {
  const old = logs.get(model)
  if (old) return old
  const log: Log = { at: model.getAlternativeVersionId(), sweeps: [], cuts: [] }
  logs.set(model, log)
  // 不在 trackMarks 里读:编辑器的改动事件来得早,撤销时版本号那会儿还没还原。
  model.onDidChangeContent((e) => {
    if (e.isFlush) log.sweeps = log.cuts = []
    // 撤回去之后又另改了一笔:那一趟再也重做不回来,别认到这一笔头上。
    else if (!e.isUndoing && !e.isRedoing) log.sweeps = log.sweeps.filter((s) => s.before !== log.at)
    log.at = model.getAlternativeVersionId()
  })
  return log
}

/**
 * 换到这会儿,整趟是 `sweep`。撤销、重做一步走完整趟,而 Monaco 把紧挨着的几处合成一处报,夹在中间的
 * 标记会全挤到头一处;每行末尾添的字也看不出是「换」上去的。
 */
export function noteEditorSweep(model: monacoNs.editor.ITextModel, sweep: Sweep): void {
  const log = logOf(model)
  log.at = sweep.after
  log.sweeps = [...log.sweeps.filter((s) => s.before !== sweep.before), sweep]
}

/** 开始替这个编辑器记。`file` 说此刻是哪份文件。 */
export function trackMarks(editor: Editor, file: () => string): monacoNs.IDisposable {
  books.set(editor, { file, byFile: new Map() })
  const sub = editor.onDidChangeModelContent((e) => {
    if (e.isFlush) return
    const undoing = e.isUndoing || e.isRedoing
    const model = editor.getModel()
    const log = undoing && model ? logs.get(model) : undefined
    const sweep = log?.sweeps.find((s) => (e.isUndoing ? s.after : s.before) === log.at)
    if (sweep) return setEditorMarks(editor, moveMarks(editorMarks(editor), (p) => shiftSpots(p, sweep.spots, e.isUndoing)))
    // 一次事件里的几处改动是从后往前排的,挨个套上去就对。
    const shift = (p: number): number =>
      e.changes.reduce((q, c) => {
        const cut = { from: c.rangeOffset, to: c.rangeOffset + c.rangeLength, size: c.text.length }
        // 撤销是把字换回去:停在词尾的还停在词尾(真 Emacs:补全、逐个替换撤掉之后都是)。
        return undoing && c.rangeLength && c.text ? shiftSpots(q, [cut]) : shiftPos(q, cut)
      }, p)
    const was = editorMarks(editor)
    const [c, ...more] = e.changes
    // 撤到了哪一版这会儿还问不出来(见 logOf),拿全文的字数对。
    const size = model?.getValueLength() ?? 0
    const undone = e.isUndoing && !more.length && log && undoneCut(log.cuts, log.at, (k) => k.size === size)
    const now = undone ? unsqueeze(was, undone, shift) : moveMarks(was, shift)
    setEditorMarks(editor, now)
    const cut = { from: c.rangeOffset, to: c.rangeOffset + c.rangeLength, size: c.text.length }
    if (undoing || more.length || !model || !squeezes(was, cut)) return
    const all = logOf(model)
    const after = model.getAlternativeVersionId()
    // 版本号一次改动加一,所以紧挨着的上一次改完就是 `after - 1`。
    all.cuts = [{ before: after - 1, after, size: size + c.rangeLength - c.text.length, was, now }, ...all.cuts].slice(0, CUTS)
  })
  return {
    dispose: () => {
      sub.dispose()
      books.delete(editor)
    }
  }
}
