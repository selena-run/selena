// 杀死环在 **Monaco** 上的执行器。
//
// 环本身是 `renderer/kill-ring.ts` 里那一份 —— **全局唯一**。这一条不是洁癖:
// 在编辑器里 `⌃K` 剪三行、切到对话输入框 `⌃Y` 粘出来,那才是 emacs;
// 各自一个环的话人会以为"剪丢了"。
//
// ⚠️ 这个文件住在 `editor/` 下(而不是和 renderer/kill-ring.ts 放一起),因为它 import
//    monaco 的类型。`editor/` 整棵是 lazy chunk —— 把它塞进 renderer/ 会把 Monaco 的类型
//    (以及将来任何一个不小心加进来的值导入)拖进主包,而那正是 设计文档 P3-15/16
//    那次拆分要防的事。

import type * as monacoNs from 'monaco-editor'
import type { EmacsKillAction } from '../../../shared/store'
import { message } from '../echo'
import { sentenceEdge, zapTarget } from '../emacs/edit-ops'
import { NO_ARG, toArg, type Arg, type Given } from '../emacs/prefix-arg'
import { sexpsTo } from '../emacs/sexp'
import { killLineSpan } from '../emacs/text-lines'
import { wordEdge } from '../emacs/word'
import {
  appendNextKill,
  copyRest,
  copyText,
  killText,
  landed,
  noChar,
  noteOtherCommand,
  nothingPicked,
  nothingToKill,
  pickForYank,
  readForYank,
  rotateYank,
  shareOut,
  yankedInFront,
  yankHead,
  yankPending,
  type Spot,
  type Zap
} from '../kill-ring'
import { sayNoRoom } from '../prefix-arg'
import { editPatch } from '../text-edit'
import { deactivateMark, pushEditorMark } from './editor-mark'

type Editor = monacoNs.editor.IStandaloneCodeEditor
type Model = monacoNs.editor.ITextModel

/** 这个编辑器此刻的现场(见 kill-ring.ts 的 Spot),每个光标都算。内容用版本号代表,不用抄一遍全文。 */
export function spotOf(editor: Editor): Spot | undefined {
  const model = editor.getModel()
  const sels = editor.getSelections()
  if (!model || !sels) return undefined
  return { on: model, look: [model.getVersionId(), ...sels.map((s) => `${s.positionLineNumber}:${s.positionColumn}`)].join(' ') }
}

/**
 * 从 `pos` 走一个词停在哪儿。和输入框、对话记录**同一把尺**(emacs/word.ts),移动、剪词、
 * 改大小写都问它。跨行照 Emacs:这一行没有词了就接着往下(上)找。
 *
 * 每次只取够用的几行,找不到再放大 —— 不然在几万行的文件里按一下就要抄一遍全文。
 */
export function wordTo(model: Model, pos: monacoNs.IPosition, dir: 'forward' | 'backward'): monacoNs.IPosition {
  const fwd = dir === 'forward'
  const last = model.getLineCount()
  for (let n = 1; ; n *= 8) {
    // 边上多带一个换行:走到这段字的头 / 尾就是没找到,不会和「词正好在行尾」混起来。
    const line = fwd ? pos.lineNumber + n : pos.lineNumber - n
    const all = line < 1 || line > last
    const range = fwd
      ? {
          startLineNumber: pos.lineNumber,
          startColumn: pos.column,
          endLineNumber: all ? last : line,
          endColumn: all ? model.getLineMaxColumn(last) : 1
        }
      : {
          startLineNumber: all ? 1 : line,
          startColumn: all ? 1 : model.getLineMaxColumn(line),
          endLineNumber: pos.lineNumber,
          endColumn: pos.column
        }
    const text = model.getValueInRange(range)
    const from = fwd ? 0 : text.length
    const to = wordEdge(text, from, dir)
    if (all || (to > 0 && to < text.length)) return model.getPositionAt(model.getOffsetAt(pos) + to - from)
  }
}

/** Monaco 的 EndOfLinePreference.LF。剪下来的字也用它:换行在环里、在剪贴板里一律是 `\n`。 */
const LF = 1

/**
 * 整份正文,换行一律算一个字(CRLF 的文件也是)—— 和输入框喂给 emacs/edit-ops.ts 的是同一种字串。
 * `offset` / `place` 是行列和字数之间的换算,都照这份正文数。
 */
export function flatOf(model: Model): {
  text: string
  offset: (p: monacoNs.IPosition) => number
  place: (at: number) => monacoNs.Position
} {
  const text = model.getValue(LF)
  return {
    text,
    offset: (p) => model.getValueLengthInRange(span({ lineNumber: 1, column: 1 }, p), LF),
    place: (at) => {
      const lines = text.slice(0, at).split('\n')
      return model.validatePosition({ lineNumber: lines.length, column: lines[lines.length - 1].length + 1 })
    }
  }
}

export const span = (a: monacoNs.IPosition, b: monacoNs.IPosition): monacoNs.IRange => ({
  startLineNumber: a.lineNumber,
  startColumn: a.column,
  endLineNumber: b.lineNumber,
  endColumn: b.column
})

/** 从 `mark` 选到 `at`,光标在 `at`。⚠️ 用 ISelection 而不是 IRange:只有它说得出光标在哪头。 */
export const selection = (mark: monacoNs.IPosition, at: monacoNs.IPosition): monacoNs.ISelection => ({
  selectionStartLineNumber: mark.lineNumber,
  selectionStartColumn: mark.column,
  positionLineNumber: at.lineNumber,
  positionColumn: at.column
})

/**
 * 每段范围(从前往后排好的)换成对应的新文字,光标各停在自己那段的末尾。返回新的那几段在哪儿;
 * 只读、没改成是 `null`。
 */
function replace(editor: Editor, ranges: readonly monacoNs.IRange[], texts: readonly string[]): monacoNs.Range[] | null {
  let put: monacoNs.Range[] = []
  // `executeEdits` 在只读实例上是无效的(Monaco 自己拒),返回 false —— 由调用方说一声。
  const done = editor.executeEdits(
    'emacs',
    ranges.map((range, i) => ({ range, text: texts[i], forceMoveMarkers: true })),
    (undo) => {
      put = undo.map((e) => e.range)
      return null
    }
  )
  return done ? put : null
}

const before = (a: monacoNs.IPosition, b: monacoNs.IPosition): boolean =>
  a.lineNumber < b.lineNumber || (a.lineNumber === b.lineNumber && a.column < b.column)
const headOf = (r: monacoNs.IRange): monacoNs.IPosition => ({ lineNumber: r.startLineNumber, column: r.startColumn })
const tailOf = (r: monacoNs.IRange): monacoNs.IPosition => ({ lineNumber: r.endLineNumber, column: r.endColumn })

/** 从前往后排,挨着的、叠着的并成一段:剪完它们的光标也并成一个。 */
function merged(ranges: readonly monacoNs.IRange[]): monacoNs.IRange[] {
  const out: monacoNs.IRange[] = []
  for (const r of [...ranges].sort((a, b) => (before(headOf(a), headOf(b)) ? -1 : 1))) {
    const prev = out.at(-1)
    if (!prev || before(tailOf(prev), headOf(r))) out.push(r)
    else if (before(tailOf(prev), tailOf(r))) out[out.length - 1] = span(headOf(prev), tailOf(r))
  }
  return out
}

/** 光标处到行尾(后面没有字了就连换行)那段的尽头。只看这一行,不用抄一遍全文。 */
function restOfLineEnd(model: Model, p: monacoNs.IPosition): monacoNs.IPosition {
  const line = model.getLineContent(p.lineNumber)
  const more = p.lineNumber < model.getLineCount()
  const { to } = killLineSpan(more ? `${line}\n` : line, p.column - 1, NO_ARG)
  return to > line.length ? { lineNumber: p.lineNumber + 1, column: 1 } : { lineNumber: p.lineNumber, column: to + 1 }
}

/**
 * 从光标剪到哪儿。几个词、几句是一口气走完的 —— 进环的是**一条**。走不成就给一句为什么
 * (空串 = 没找到 ⌥Z 要的那个字)。`whole` 给整份正文,几个光标共用一份。
 */
function killEdge(
  model: Model,
  at: monacoNs.IPosition,
  cmd: EmacsKillAction,
  arg: Arg,
  whole: () => ReturnType<typeof flatOf>,
  zap?: Zap
): monacoNs.IPosition | string {
  if (cmd === 'kill-line' && !arg.given) return restOfLineEnd(model, at)
  if (cmd === 'kill-back-to-indentation') {
    const line = at.lineNumber
    // 整行都是空白时没有「第一个字」,停在行尾(Emacs 的 back-to-indentation)。
    return { lineNumber: line, column: model.getLineFirstNonWhitespaceColumn(line) || model.getLineMaxColumn(line) }
  }
  if (cmd === 'kill-line' || cmd === 'kill-sentence' || cmd === 'kill-sexp' || zap) {
    const { text, offset, place } = whole()
    const from = offset(at)
    if (cmd === 'kill-line') {
      const span = killLineSpan(text, from, arg)
      return place(span.from < from ? span.from : span.to)
    }
    if (cmd === 'kill-sexp') {
      const { to, say } = sexpsTo(text, from, 'forward-sexp', arg.n)
      return say || place(to)
    }
    if (zap) {
      const to = zapTarget(text, from, zap.ch, zap.nth)
      return to < 0 ? '' : place(to)
    }
    let to = from
    for (let i = Math.abs(arg.n); i > 0; i--) to = sentenceEdge(text, to, arg.n < 0 ? 'backward' : 'forward')
    return place(to)
  }
  // 没选中的 ⌃W = 往回剪一个词,和 ⌥⌫ 完全一样。
  const n = cmd === 'kill-word' ? arg.n : -arg.n
  let to = at
  for (let i = Math.abs(n); i > 0; i--) to = wordTo(model, to, n < 0 ? 'backward' : 'forward')
  return to
}

/**
 * 每个光标各剪掉自己那一段(`null` = 它没东西可剪)。返回剪到了没有:一处都没有就什么都不动。
 * `back` = 往回剪的,拼在**前面**:连按两次 ⌥⌫ 删掉 `foo bar`,粘回来才还是 `foo bar`。
 */
function cutOut(editor: Editor, model: Model, cuts: readonly (monacoNs.IRange | null)[], back: boolean): boolean {
  // 没东西可剪的那个光标也占一段空的:粘回去时才数得对谁是谁。
  const ranges = merged(
    (editor.getSelections() ?? []).map((s, i) => cuts[i] ?? span(s.getPosition(), s.getPosition()))
  )
  const texts = ranges.map((r) => model.getValueInRange(r, LF))
  if (texts.every((t) => !t)) return false
  killText(texts, back ? 'start' : 'end', spotOf(editor))
  if (!replace(editor, ranges, texts.map(() => ''))) {
    // emacs 也是这样:只读的地方照样进环,只是剪不掉。
    message('这里是只读的,没有剪掉,只复制了一份')
    return true
  }
  const now = spotOf(editor)
  if (now) landed('kill', now)
  return true
}

/**
 * `⌃K` / `⌥K` / `⌃⌥K` / `⌃W` / `⌥W` / `⌥D` / `⌥⌫` / `⌃⌥W` / `⌥Z`(要剪到哪个字由 `zap` 给)。每个光标各剪各的。
 * 返回有没有处理。`given` = ⌃U 的那一份,负数往回剪。
 */
export function killFrom(editor: Editor, cmd: EmacsKillAction, given: Given = null, zap?: Zap): boolean {
  const model = editor.getModel()
  const sels = editor.getSelections()
  if (!model || !sels?.length) return false
  const picked = sels.some((s) => !s.isEmpty())
  /** 光标在选中那段的开头:拼的时候接在前面(emacs 看的也是光标在 mark 前还是后)。 */
  const first = before(sels[0].getPosition(), tailOf(sels[0]))

  if (cmd === 'append-next-kill') {
    appendNextKill(spotOf(editor)!)
    return true
  }
  if (cmd === 'kill-ring-save') {
    const spot = spotOf(editor)
    if (!picked) {
      const at = sels[0].getPosition()
      copyRest(model.getLineContent(at.lineNumber).slice(at.column - 1), spot)
      return true
    }
    copyText(merged(sels).map((r) => model.getValueInRange(r, LF)), spot, first ? 'start' : 'end')
    // 内容不动,但把选中态收掉(emacs 的 M-w 之后 mark 就不活跃了)。光标留在它原来
    // 那头 —— 往回选的时候它在开头。
    collapse(editor)
    return true
  }
  if (cmd === 'kill-region' && picked) {
    cutOut(editor, model, sels, first)
    return true
  }
  if (cmd === 'kill-region' && deactivateMark(editor)) {
    nothingPicked()
    return true
  }

  const arg = toArg(given)
  let flat: ReturnType<typeof flatOf> | undefined
  let why = ''
  let back = false
  const cuts = sels.map((s) => {
    const at = s.getPosition()
    const edge = killEdge(model, at, cmd, arg, () => (flat ??= flatOf(model)), zap)
    if (typeof edge === 'string') {
      why ||= edge
      return null
    }
    if (!before(edge, at)) return span(at, edge)
    back = cmd !== 'kill-back-to-indentation' // 这条往回剪也拼在后面,同 kill-ring.ts
    return span(edge, at)
  })
  // 到头了 / 没找到也算处理过,别让这一记漏下去变成别的动作。
  if (cutOut(editor, model, cuts, back)) return true
  if (zap) noChar(zap)
  else if (why) message(why)
  else if (arg.given) sayNoRoom(arg)
  else nothingToKill(cmd === 'backward-kill-word' || cmd === 'kill-region')
  return true
}

/** 收起高亮,每个光标都停在原处。 */
export function collapse(editor: Editor): void {
  const sels = editor.getSelections()
  if (!sels?.some((s) => !s.isEmpty())) return
  editor.setSelections(sels.map((s) => selection(s.getPosition(), s.getPosition())))
}

/** `⌃U n ⌃D`:删 n 个字(负数往前),每个光标各删各的。和不带参数的不一样,它**进环**(emacs 也这样)。 */
export function killChars(editor: Editor, given: Given): boolean {
  const model = editor.getModel()
  const sels = editor.getSelections()
  if (!model || !sels?.length) return false
  const arg = toArg(given)
  const flat = flatOf(model)
  const cuts = sels.map((s) => {
    const at = flat.offset(s.getPosition())
    const cut = editPatch(flat.text, at, at, 'delete-char', at, given)
    return cut && span(flat.place(cut.from), flat.place(cut.to))
  })
  if (!cutOut(editor, model, cuts, arg.n < 0)) {
    noteOtherCommand()
    sayNoRoom(arg)
  }
  return true
}

/**
 * 把 `text` 粘在每个光标处(有选中就换掉选中那段);分得成光标那么多份就各粘各的。粘完算一次
 * yank,后面的 ⌥Y 接得上。`prev`:换掉刚粘进去的那段,而不是选中的。
 *
 * `front` = 光标留在刚粘的那段前面。返回主光标刚粘的那段的**另一头**,没粘成是 null。
 */
function paste(editor: Editor, text: string, front: boolean, prev?: string): monacoNs.Position | null {
  const model = editor.getModel()
  const sels = editor.getSelections()
  if (!model || !sels) return null
  const order = [...sels].sort((a, b) => (before(headOf(a), headOf(b)) ? -1 : 1))
  const was = prev === undefined ? null : shareOut(prev, sels.length)
  const parts = shareOut(text, sels.length)
  const ranges = order.map((sel, i) => {
    if (prev === undefined) return sel
    // 刚粘的那段从光标往回数(光标停在前面就往后数)。环里存的换行和这个文件的可能不一样长(CRLF)。
    const size = (was?.[i] ?? prev).replace(/\r\n?|\n/g, model.getEOL()).length
    const here = sel.getPosition()
    const far = model.modifyPosition(here, front ? size : -size)
    return front ? span(here, far) : span(far, here)
  })
  const put = replace(editor, ranges, order.map((_, i) => parts?.[i] ?? text))
  if (!put) {
    message('这里是只读的,粘不进去')
    return null
  }
  const end = (r: monacoNs.Range, first: boolean): monacoNs.Position => (first ? r.getStartPosition() : r.getEndPosition())
  // 停在哪儿照改完的范围算:挨着的两段,Monaco 分不清后一份是谁粘的,会拉成一段选区。
  // 光标上千个时它把改动并成一处来报,分不出谁是谁,停在哪儿就随它。
  const mine = put.length === sels.length ? sels.map((s) => put[order.indexOf(s)]) : null
  if (mine) editor.setSelections(mine.map((r) => selection(end(r, front), end(r, front))))
  const now = spotOf(editor)
  if (now) landed('yank', now)
  return mine && end(mine[0], !front)
}

/**
 * `⌃Y` / `⌥Y`。返回有没有处理。
 *
 * 粘完光标在一头、标记在另一头,`⌃X ⌃X` 就选中刚粘的这段。裸 `⌃U ⌃Y` 光标留在前面那头。
 * 几个光标一起粘时,标记只记主光标的。
 */
export function yankInto(editor: Editor, cmd: 'yank' | 'yank-pop', given: Given = null): boolean {
  if (!editor.getModel()) return false
  const arg = toArg(given)

  const prev = cmd === 'yank-pop' ? rotateYank(spotOf(editor), arg.n) : null
  if (prev !== null) {
    paste(editor, yankHead(), yankedInFront(), prev)
    return true
  }

  // ⚠️ **异步**:粘之前要读一次系统剪贴板(见 renderer/emacs/kill-ring.ts 的 adoptClipboard,
  //    「在别处复制、回来 ⌃Y 也粘得到」靠的是它)。所以这里先同步答"我接了",真正的插入
  //    下一个 tick 才发生 —— 而 preventDefault 已经在调用方做过了。
  // ⌥Y 不跟在 ⌃Y 后面 = 打开粘贴列表,选中的那条同样粘在光标处。
  const pick = cmd === 'yank-pop'
  const front = !pick && arg.bare
  yankPending(
    (pick ? pickForYank() : readForYank(arg)).then((text) => {
      if (pick) editor.focus() // 焦点被底栏借走了
      if (!text) return
      // 粘贴自己一步撤销。调用方那一对断点夹不住它 —— 真正插进去已经是下一个 tick 了。
      editor.pushUndoStop()
      const mark = paste(editor, text, front)
      editor.pushUndoStop()
      if (mark) pushEditorMark(editor, mark)
      if (pick) noteOtherCommand() // 从列表里挑的不算 ⌃Y:再按 ⌥Y 还是打开列表
    })
  )
  return true
}

export { noteOtherCommand }
