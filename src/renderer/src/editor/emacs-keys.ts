// **Monaco 上的 emacs 层。**
//
// ── 为什么自己写,不上 `monaco-emacs` 插件 ─────────────────────────────────
// 理由不是"那个插件旧"(它确实停在 2021 年、对着老 Monaco 的内部 API),而是:
// **插件自带一张 Selena 看不见的键位表**。它绑的键进不了 设置→快捷键、`⌥M h` 描述不出来、
// 录不进宏、也不归分层 keymap 管 —— 那等于把刚建好的四条骨架在编辑器里整个旁路掉。
//
// 而自己写的成本比想象低得多,因为**大部分活儿 Monaco 已经干了**:
// `node_modules/monaco-editor/esm/vs/editor/browser/coreCommands.js` 里 mac 的
// secondary 绑定本来就有 `⌃B ⌃F ⌃P ⌃N ⌃A ⌃E ⌃⇧A ⌃⇧E ⌃D ⌃K ⌃O ⌃T`
// (519·550·581·645·820·831·930·941·1566·1621·1643 行,contrib/linesOperations:693)。
// 我们要写的只有**那张表**、以及 Monaco 没有的(**杀死环**)和对不上的(「一个词」到哪儿为止:
// 它按编程语言的单词算,中文一整句、`foo.bar` 里的点都和输入框那边走得不一样)。
//
// ── 形态照本仓已有的先例 ────────────────────────────────────────────────────
// `monaco-views.tsx` 里 `save-file` 那段(:131):`editor.onKeyDown` + 拿
// `eventSignature(e.browserEvent)` 和**活的** `kbRef` 比。读 kbRef 是活的,所以在设置里
// 改了绑定,已经打开的编辑器立刻跟着变,不用重建实例。别改成 `editor.addCommand` ——
// 那个绑的是固定键。
//
// ── 找东西的几个入口 ────────────────────────────────────────────────────────
// ⌃S 是 swoop(没有 swoop 的那几处是往下的 isearch),⌃R 往上、⌃⌥S / ⌃⌥R 按正则往下 / 往上 isearch,都在这儿接。
// ⌘F / ⌘⌥F 开的是 Monaco 自己的查找框,不经过这儿,键在 monaco.ts。

import type * as monacoNs from 'monaco-editor'
import { CANCEL_LEVEL, cancelledBy, registerCancel } from '../cancel-stack'
import { breakStreak, streakOf } from '../command-chain'
import { expand } from '../dabbrev'
import { message } from '../echo'
import {
  askAlign,
  askQuoted,
  askZap,
  consumeArgKey,
  COUNTS_ITSELF,
  emacsCommandFor,
  isearchCommandFor,
  noteMacroStep,
  noteMacroText,
  repeat,
  timesFor,
  type EmacsAction
} from '../emacs-keys'
import { pageScreenDir } from '../emacs-scroll'
import { bracketAt, matchBracket, paragraphAt, paragraphEnd, paragraphStart, sentenceEdge, type EditPatch } from '../emacs/edit-ops'
import { stemBefore } from '../emacs/dabbrev'
import { lineOp } from '../emacs/line-ops'
import { pressSetMark, pushMark, swapMark, type MarkStep } from '../emacs/mark-ring'
import { PREFIX_ARG_MAX, toArg, type Arg, type Given } from '../emacs/prefix-arg'
import { markSexpCount, sexpsTo, type SexpAction } from '../emacs/sexp'
import { countedEdge, NOT_SCROLLED, paragraphLine, recenterOffset, tenthOf, windowRow } from '../emacs/text-lines'
import { isRigid } from '../emacs/text-ops'
import { isearchBy, toggleWordSearch, type IsearchTarget } from '../isearch'
import { yankPending } from '../kill-ring'
import { composingKey } from '../leader-ime'
import { localRunnerAt, registerLocalRunner, type LocalPlace, type LocalResult, type ScreenText } from '../local-command'
import { readString } from '../minibuffer'
import { argPending, cancelArg, pushUniversal, sayNoRoom, sayNoText, takeArg, takeFullArg } from '../prefix-arg'
import { renderZoomOf } from '../render-zoom'
import {
  CODE_ACTIONS,
  isCodeAction,
  isEmacsEditAction,
  isEmacsKillAction,
  isEmacsPointAction,
  isEmacsUndoAction,
  isLineAction,
  isTextAction,
  type CodeAction,
  type EmacsEditAction,
  type EmacsPointAction,
  type LineAction,
  type TextAction
} from '../../../shared/store'
import { COUNTS, editPatch, nothingToEdit, UNPAIRED } from '../text-edit'
import { endRigid } from '../text-ops-run'
import { eventSignature, kbRef } from '../ui-shared'
import { codeNavDeps } from './code-nav'
import { listenScrollOther, siteCaret } from './code-site'
import { defunEnd, defunNear, defunNext, defunsOf, defunStart, type Defun } from './defun'
import { carryPoint, deactivateMark, editorMarks, pushEditorMark, setEditorMarks, trackMarks } from './editor-mark'
import { editorTarget } from './editor-isearch'
import { replaceInEditor } from './editor-replace'
import { collapse, flatOf, killChars, killFrom, noteOtherCommand, selection, span, spotOf, wordTo, yankInto } from './emacs-kill'
import { parseLineSpec, stepSpot, trackSpots } from './goto-spot'
import { editorText, recordEditor } from './macro-editor'
import { addLike, editLines, markAll } from './multi-cursor'
import { loadTokenizer, reindent } from './reindent'
import { runTextInEditor } from './text-ops-editor'

type Editor = monacoNs.editor.IStandaloneCodeEditor

/** `ScrollType.Immediate`。这份文件不许静态引 monaco(12MB),只好写数字。 */
const IMMEDIATE = 1

/** 只有这儿有的:换行并缩进、注释、重排缩进,和多光标 / 函数 / 扩选 / 折叠那一族。 */
const ONE_OFFS = ['insert-newline', 'comment-line', 'indent-region', ...CODE_ACTIONS] as const
type OneOff = (typeof ONE_OFFS)[number]
const isOneOff = (id: string): id is OneOff => (ONE_OFFS as readonly string[]).includes(id)

/** 这儿跑得动的命令:光标 / 杀死环 / 改字 / 撤销 / 按行整理那几族,外加上面那些。 */
type EditorCommand = EmacsAction | OneOff

/**
 * 光标命令 → Monaco 自己的命令 id。**两列**:没选中时用左边,有 mark(选中态)时用右边。
 *
 * 右边那列就是 transient-mark-mode 在 Monaco 上的实现 —— 不用自己算选区,
 * Monaco 的 `…Select` 变体会从选区的 anchor 那头往外扩,和 emacs 一模一样。
 */
const MOTION: Partial<Record<EmacsPointAction, readonly [move: string, extend: string]>> = {
  'forward-char': ['cursorRight', 'cursorRightSelect'],
  'backward-char': ['cursorLeft', 'cursorLeftSelect'],
  'next-line': ['cursorDown', 'cursorDownSelect'],
  'previous-line': ['cursorUp', 'cursorUpSelect'],
  'beginning-of-line': ['cursorHome', 'cursorHomeSelect'],
  'beginning-of-buffer': ['cursorTop', 'cursorTopSelect'],
  'end-of-buffer': ['cursorBottom', 'cursorBottomSelect'],
  // `M-{` / `M-}`。Monaco 没有"段"的概念 —— 用**空行**当边界,和输入框那边是同一份算法
  // (emacs/text-lines.ts 的 paragraphLine)。实现在下面 moveParagraph。
  'forward-paragraph': ['', ''],
  'backward-paragraph': ['', '']
}

/**
 * 这个编辑器此刻是选中态吗 —— ⌃G 那条链要问它。
 *
 * ⚠️ 它和「Monaco 有没有选区」是两件事:用鼠标拖出来的选区不算,而刚按下 ⌃⎵ 时算、
 *    选区还是空的。
 */
export function editorHasMark(editor: Editor): boolean {
  return editorMarks(editor).active
}

/** mark 在哪儿,失活了的也给 —— emacs 里失活只是不高亮,`⌃X ⌃X` 还要回得去。 */
export function lastEditorMark(editor: Editor): monacoNs.Position | null {
  const { mark } = editorMarks(editor)
  return mark === null ? null : (editor.getModel()?.getPositionAt(mark) ?? null)
}

/** 正选着的那段不动的一头。没在选是 null。 */
const activeMark = (editor: Editor): monacoNs.Position | null => (editorHasMark(editor) ? lastEditorMark(editor) : null)

/** 撤掉选中态(⌃G / Esc)。返回"本来有没有"。 */
export function clearEditorMark(editor: Editor): boolean {
  if (!deactivateMark(editor)) return false
  collapse(editor)
  return true
}

/** 光标摆到 `to`,正选着就把它到 mark 那一段选上;不在眼前就带过去。 */
function goTo(editor: Editor, to: monacoNs.IPosition): void {
  carryPoint(editor, to)
  editor.revealPositionInCenterIfOutsideViewport(to)
}

/** 空行分隔的「段」—— 停在段后 / 段前的那行空行上,没有空行了就到头。 */
function moveParagraph(editor: Editor, dir: 1 | -1): void {
  const model = editor.getModel()
  if (!model) return
  const last = model.getLineCount()
  const blank = (i: number): boolean => !model.getLineContent(i + 1).trim()
  moveEach(editor, editorHasMark(editor), ({ lineNumber }) => {
    const line = paragraphLine(blank, last, lineNumber - 1, dir)
    if (line !== null) return { lineNumber: line + 1, column: 1 }
    return dir < 0 ? { lineNumber: 1, column: 1 } : { lineNumber: last, column: model.getLineMaxColumn(last) }
  }, true)
}

/**
 * 按 `step` 办:换上新的 mark 状态,要跳就跳过去,有话就说。
 *
 * 标记的历史只跟主光标。别的光标各管各的选区:`⌃⎵` 是各自从原地重新开始选,`⌃X ⌃X` 各自换到另一头,
 * 跳回旧标记的那下它们不动。
 */
function settleMark(editor: Editor, cmd: 'set-mark' | 'exchange-point-and-mark', step: MarkStep<number>): boolean {
  const model = editor.getModel()
  const [main, ...others] = editor.getSelections() ?? []
  if (!model || !main) return false
  const { active } = step.marks
  setEditorMarks(editor, step.marks)
  if (step.jump !== null) breakStreak() // 理由见 breakStreak
  // 不跳也要摆一次:画面上可能还留着一段别的选区(鼠标拖的、⌘C 之后的)。不收起来的话,
  // 下一记移动会从**它的**起点往外长,而不是从这儿。
  const to = step.jump === null ? main.getPosition() : model.getPositionAt(step.jump)
  const swap = cmd === 'exchange-point-and-mark' && step.jump !== null
  editor.setSelections([
    selection((active && lastEditorMark(editor)) || to, to),
    ...others.map((s) => {
      const at = swap ? s.getSelectionStart() : s.getPosition()
      return selection(swap && active ? s.getPosition() : at, at)
    })
  ])
  editor.revealPositionInCenterIfOutsideViewport(to)
  if (step.say) message(step.say)
  return true
}

/** `⌃U n ⌃A` / `⌃E`(往下第 n 行,负数往上)、`⌃U n ⌥<` / `⌥>`(离头、尾十分之 n)。 */
function goCounted(editor: Editor, cmd: EmacsPointAction, arg: Arg): boolean {
  const w = whole(editor)
  if (!w) return false
  const end = cmd === 'end-of-line' || cmd === 'end-of-buffer'
  const byLine = cmd === 'beginning-of-line' || cmd === 'end-of-line'
  moveEach(editor, editorHasMark(editor), (p) =>
    w.place(byLine ? countedEdge(w.text, w.offset(p), arg.n, end) : tenthOf(w.text, arg.n, end)), true)
  return true
}

/** 粘在编辑器顶上的那几行(当前在哪个函数里)占着几行。 */
function stickyLines(editor: Editor): number {
  const sticky = editor.getContribution('store.contrib.stickyScrollController') as {
    findScrollWidgetState?: () => { startLineNumbers: readonly number[] }
  } | null
  return sticky?.findScrollWidgetState?.().startLineNumbers.length ?? 0
}

/** `C-l` —— 光标那一行滚到正中,接着按是最上、最下;`⌃U n` 是第 n 行。 */
function recenter(editor: Editor, arg: Arg, streak: number): boolean {
  const p = editor.getPosition()
  if (!p) return false
  const line = editor.getLineHeightForPosition(p)
  const { height, horizontalScrollbarHeight } = editor.getLayoutInfo()
  const top = editor.getTopForPosition(p.lineNumber, p.column)
  const from = editor.getScrollTop()
  const put = (covered: number): void => {
    const view = height - horizontalScrollbarHeight - covered
    editor.setScrollTop(top - covered - recenterOffset(arg, streak, view, line), IMMEDIATE)
  }
  put(0)
  put(stickyLines(editor) * line) // 顶上粘几行要滚过去才知道,滚完再让开它们
  if (editor.getScrollTop() === from) message(NOT_SCROLLED)
  return true
}

/**
 * `M-r` —— 光标到眼前第几行的行首,画面不动。行是画面上的:折起来的不算,软折行的一行算几行。
 * 只露半截的不算;文件短、那一行下面已经没有字了,就到文末。
 */
function toWindowLine(editor: Editor, arg: Arg, streak: number): boolean {
  const model = editor.getModel()
  const p = editor.getPosition()
  if (!model || !p) return false
  const line = editor.getLineHeightForPosition(p)
  const { height, contentWidth, horizontalScrollbarHeight } = editor.getLayoutInfo()
  const bar = editor.getScrollWidth() > contentWidth ? horizontalScrollbarHeight : 0 // 没有超宽的行时它不画,底下那行照样看得见
  const first = editor.getScrollTop() + stickyLines(editor) * line
  const bottom = editor.getScrollTop() + height - bar + 0.5 // 缩放之后带小数
  const topOf = (lineNumber: number, column: number): number => editor.getTopForPosition(lineNumber, column)
  const rows: monacoNs.IPosition[] = []
  for (const r of editor.getVisibleRanges())
    for (let n = r.startLineNumber; n <= r.endLineNumber; n++) {
      const end = model.getLineMaxColumn(n)
      for (let column = 1; ; ) {
        const top = topOf(n, column)
        if (top >= first - 1 && top + line <= bottom) rows.push({ lineNumber: n, column })
        if (topOf(n, end) <= top) break
        // 折下去的那一行从哪个字开始:往下掉的头一个。
        let [here, below] = [column, end]
        while (below - here > 1) {
          const mid = (here + below) >> 1
          if (topOf(n, mid) > top) below = mid
          else here = mid
        }
        column = below
      }
    }
  const last = rows[rows.length - 1]
  if (!last) return false
  const eof = { lineNumber: model.getLineCount(), column: model.getLineMaxColumn(model.getLineCount()) }
  const short = topOf(eof.lineNumber, eof.column) <= topOf(last.lineNumber, last.column)
  const fits = Math.floor((bottom - topOf(rows[0].lineNumber, rows[0].column)) / line) // 顶上那半行不算
  const to = rows[windowRow(arg, streak, Math.max(rows.length, fits))] ?? (short ? eof : last)
  placeEach(editor, editorHasMark(editor), () => to) // 那一行本来就整行露着;revealPosition 会多露一行,画面就动了
  return true
}

/** 每个光标各走各的,`to` 给出它该去哪儿;选择状态激活着就从原来那头(主光标是 mark)往外长。 */
function placeEach(editor: Editor, extend: boolean, to: (p: monacoNs.Position) => monacoNs.IPosition): void {
  const sels = editor.getSelections()
  if (!sels?.length) return
  const mark = extend ? lastEditorMark(editor) : null
  editor.setSelections(
    sels.map((s, i) => {
      const p = to(s.getPosition())
      return selection(!extend ? p : i || !mark ? s.getSelectionStart() : mark, p)
    })
  )
}

/** 走过去,并让人看得见光标。`far`:走得远,出了屏就摆到正中。 */
function moveEach(editor: Editor, extend: boolean, to: (p: monacoNs.Position) => monacoNs.IPosition, far = false): void {
  placeEach(editor, extend, to)
  const now = editor.getPosition()
  if (!now) return
  if (far) editor.revealPositionInCenterIfOutsideViewport(now)
  else editor.revealPosition(now)
}

/**
 * 这一行去掉行尾的注释和空白,还剩几个字。整行都是注释的是 0。
 *
 * 哪一段是注释问 Monaco 自己的分词(`"// x"` 在字符串里不算)。它没有公开的入口,拿不到就当
 * 这一行没有注释。
 */
function codeLength(model: monacoNs.editor.ITextModel, line: number): number {
  const text = model.getLineContent(line)
  const lexer = (model as unknown as { tokenization?: Lexer }).tokenization
  if (!lexer) return text.trimEnd().length
  lexer.forceTokenization(line)
  const tokens = lexer.getLineTokens(line)
  let end = text.length
  for (let i = tokens.getCount() - 1; i >= 0; i--) {
    const from = tokens.getStartOffset(i)
    if (tokens.getStandardTokenType(i) !== COMMENT && text.slice(from, end).trim()) break
    end = from
  }
  return text.slice(0, end).trimEnd().length
}

/** Monaco 的 StandardTokenType.Comment。 */
const COMMENT = 1

interface Lexer {
  forceTokenization(line: number): void
  getLineTokens(line: number): {
    getCount(): number
    getStartOffset(i: number): number
    getStandardTokenType(i: number): number
  }
}

/** `C-e` 的第二下:光标全在行尾了,就退到代码末尾(行尾注释之前)。还没全到的给 false。 */
function toCodeEnd(editor: Editor, extend: boolean): boolean {
  const model = editor.getModel()
  const sels = editor.getSelections()
  if (!model || !sels?.every((s) => s.positionColumn === model.getLineMaxColumn(s.positionLineNumber))) return false
  // 整行都是注释的,只退过行尾的空白。
  const end = (line: number): number => codeLength(model, line) || model.getLineContent(line).trimEnd().length
  moveEach(editor, extend, (p) => ({ lineNumber: p.lineNumber, column: end(p.lineNumber) + 1 }))
  return true
}

/** 改字的命令按了没改成,说一声为什么。`why`:不是只读的话,是哪一句。 */
function nothingChanged(editor: Editor, why: () => void): void {
  if (editor.getRawOptions().readOnly) message('这里是只读的,改不了')
  else why()
}

/** 选中着哪段、光标停在哪头,按整份正文数各是多少。 */
interface Where {
  from: number
  to: number
  at: number
}

/** 整份正文,和每个光标在它里面的位置(`sels`,主光标是第一个,也直接摊在外面)。 */
function whole(editor: Editor): (ReturnType<typeof flatOf> & Where & { sels: Where[] }) | null {
  const model = editor.getModel()
  if (!model) return null
  const flat = flatOf(model)
  const sels = (editor.getSelections() ?? []).map((s) => ({
    from: flat.offset(s.getStartPosition()),
    to: flat.offset(s.getEndPosition()),
    at: flat.offset(s.getPosition())
  }))
  return sels.length ? { ...flat, ...sels[0], sels } : null
}

/**
 * `M-h` / `C-x h`。光标在开头、mark 在末尾(负数反过来);已经在选了的 ⌥H 只把 mark 那头再推一段。
 * ⌃X h 把出发的地方也记进历史(emacs 就是这样),`⌃U ⌃⎵` 两下回得来。
 */
function selectAround(editor: Editor, cmd: 'mark-paragraph' | 'mark-whole-buffer', arg: Arg): boolean {
  const w = whole(editor)
  if (!w) return false
  const m = editorMarks(editor)
  const all = cmd === 'mark-whole-buffer'
  const n = all ? 1 : arg.n
  // mark 存的是 Monaco 自己的字数(CRLF 算两个),和 `w` 那份不能混着算。
  const set = (at: number, mark: number, grow: boolean): void => {
    const model = editor.getModel()
    if (!model) return
    const to = model.getOffsetAt(w.place(mark))
    if (grow) setEditorMarks(editor, { ...m, mark: to })
    else setEditorMarks(editor, pushMark(all ? pushMark(m, model.getOffsetAt(w.place(w.at))) : m, to, true))
    goTo(editor, w.place(at))
  }
  if (!w.text) message('这里还没有字')
  else if (n === 0) message('参数是 0,什么都没选')
  else if (all) set(0, w.text.length, false)
  else if (!m.active) {
    const { from, to } = paragraphAt(w.text, w.at, n)
    if (n < 0) set(to, from, false)
    else set(from, to, false)
  } else {
    const start = w.offset(lastEditorMark(editor) ?? w.place(w.at))
    let to = start
    for (let i = Math.abs(n); i > 0; i--) to = n < 0 ? paragraphStart(w.text, to) : paragraphEnd(w.text, to)
    if (to === start) message(`${n < 0 ? '上' : '下'}面没有别的段落了`)
    set(w.at, to, true)
  }
  return true
}

/** `M-e` / `M-a`。 */
function moveSentence(editor: Editor, dir: 'forward' | 'backward', extend: boolean): boolean {
  const w = whole(editor)
  if (!w) return false
  if (sentenceEdge(w.text, w.at, dir) === w.at) message(dir === 'forward' ? '已经到末尾了' : '已经到开头了')
  moveEach(editor, extend, (p) => w.place(sentenceEdge(w.text, w.offset(p), dir)))
  return true
}

/** `C-M-f` 那六条(⌃U n = 走几段,负数往回)。走不了的那个光标留在原地;为什么走不了,只替主光标说。 */
function moveSexp(editor: Editor, cmd: SexpAction, extend: boolean, arg: Arg): boolean {
  const w = whole(editor)
  if (!w) return false
  const { say } = sexpsTo(w.text, w.at, cmd, arg.n)
  if (arg.n === 0) sayNoRoom(arg)
  else if (say) message(say)
  moveEach(editor, extend, (p) => w.place(sexpsTo(w.text, w.offset(p), cmd, arg.n).to), true)
  return true
}

/** `C-M-SPC`:光标不动,mark 那头往外推 n 段;还没在选就从光标往后选。 */
function markSexp(editor: Editor, arg: Arg): boolean {
  const w = whole(editor)
  const model = editor.getModel()
  if (!w || !model) return false
  const m = editorMarks(editor)
  const from = w.sels.map((s) => (!m.active ? s.at : s.at === s.to ? s.from : s.to))
  const ends = from.map((mark, i) => sexpsTo(w.text, mark, 'forward-sexp', markSexpCount(arg, mark < w.sels[i].at)))
  if (arg.n === 0) message('参数是 0,什么都没选')
  else if (ends[0].say) message(ends[0].say)
  if (arg.n === 0 || ends.every((e) => e.say)) return true
  // 走不动的那个,已经选好的一段留着。
  const far = ends.map((e) => w.place(e.to))
  const mark = model.getOffsetAt(far[0])
  setEditorMarks(editor, m.active ? { ...m, mark } : pushMark(m, mark, true))
  editor.setSelections(w.sels.map((s, i) => selection(far[i], w.place(s.at))))
  return true
}

/** Monaco 自己的括号配对:它认得字符串和注释,里面的括号不算数。没有公开的入口。 */
interface Pairs {
  matchBracket(p: monacoNs.IPosition): [open: monacoNs.Range, close: monacoNs.Range] | null
}

/**
 * `M-%`(用户自己 Emacs 里的 goto-match-paren):在括号上就跳到另一半那儿,不在就打 `n` 个 `%`。
 * Monaco 配不上的(中文括号、注释和字符串里的)照输入框那份数。
 */
function matchParen(editor: Editor, extend: boolean, n: number): boolean {
  const w = whole(editor)
  if (!w) return false
  if (bracketAt(w.text, w.at) < 0) {
    if (n < 1) sayNoText(n)
    else if (!put(editor, '%'.repeat(n))) nothingChanged(editor, () => {})
    return true
  }
  const across = (at: number): monacoNs.Position | null => {
    const k = bracketAt(w.text, at)
    if (k < 0) return null
    const here = w.place(k)
    const pair = (editor.getModel() as unknown as { bracketPairs?: Pairs }).bracketPairs?.matchBracket(here)
    const mine = pair?.findIndex((r) => r.getStartPosition().equals(here)) ?? -1
    const other = matchBracket(w.text, k)
    return pair && mine >= 0 ? pair[1 - mine].getStartPosition() : other < 0 ? null : w.place(other)
  }
  if (!across(w.at)) message(UNPAIRED)
  else moveEach(editor, extend, (p) => across(w.offset(p)) ?? p)
  return true
}

/** 改法里的数字怎么和行列换算,以及从第几个字到第几个字现在写的是什么。 */
interface Ruler {
  offset: (p: monacoNs.IPosition) => number
  place: (at: number) => monacoNs.Position
  slice: (from: number, to: number) => string
}

/** 照整份正文数的那把尺子({@link flatOf})。改完字就不准了,所以是现量的。 */
const flatRuler = (editor: Editor) => (): Ruler => {
  const flat = flatOf(editor.getModel()!)
  return { ...flat, slice: (from, to) => flat.text.slice(from, to) }
}

/**
 * 每个光标一份改法(null = 那个光标没什么可改的),一次写回去,光标各停在自己那份说的地方。
 * 改到一起去了的(两个光标在一个词里、在一段里)只改一遍,光标也并到一起。返回有没有写成。
 *
 * `resume`:后一个光标多改了一截的(⌃U 2 ⌥U 各改两个词),从前一个改完的地方接着改 —— 只有改大小写
 * 这样一个字对一个字的才切得开,对调词从中间切开就乱了。
 */
function writeEach(editor: Editor, patches: readonly (EditPatch | null)[], ruler: () => Ruler, resume = false): boolean {
  const { offset, place, slice } = ruler()
  const all = (editor.getSelections() ?? []).map((s, i): EditPatch => {
    const at = offset(s.getPosition())
    return patches[i] ?? { from: at, to: at, insert: '' }
  })
  const carets: number[] = []
  const kept: EditPatch[] = []
  let [moved, landed] = [0, 0]
  const grown = (p: EditPatch): number => p.insert.length - (p.to - p.from)
  for (const i of all.map((_, i) => i).sort((a, b) => all[a].from - all[b].from || all[a].to - all[b].to)) {
    let p = all[i]
    const done = kept.at(-1)?.to ?? 0
    if (resume && p.from < done && p.to > done && p.insert.length === p.to - p.from) {
      p = { ...p, from: done, insert: p.insert.slice(done - p.from) }
    }
    if (p.from >= done) {
      const caret = p.caret ?? p.from + p.insert.length
      // 停在自己改的那段前面的(复制一行、整理文末):别的光标改在它和这段之间的,不算。
      landed = caret + (caret < p.from ? kept.reduce((sum, k) => (k.to <= caret ? sum + grown(k) : sum), 0) : moved)
      moved += grown(p)
      kept.push(p)
    }
    carets[i] = landed
  }
  // 只挪光标的不算改(⌥⎵ 停在唯一那个空格前面)。
  const edits = kept.filter((p) => p.insert !== slice(p.from, p.to)).map((p) => ({ range: span(place(p.from), place(p.to)), text: p.insert }))
  if (edits.length && !editor.executeEdits('emacs', edits)) return false
  const now = ruler()
  editor.setSelections(carets.map((c) => selection(now.place(c), now.place(c))))
  const main = editor.getPosition()
  if (main) editor.revealPosition(main)
  deactivateMark(editor)
  return true
}

/**
 * 按句、按段、按空白来的那些改字命令,和带了 `⌃U n` 的那几条:整份正文喂给 `editPatch`,把结果写回来。
 */
function runTextEdit(editor: Editor, cmd: Exclude<EmacsEditAction, 'goto-match-paren' | 'dabbrev-expand' | 'quoted-insert'>, arg: Arg): boolean {
  const w = whole(editor)
  if (!w) return false
  const patches = w.sels.map((s) => editPatch(w.text, s.from, s.to, cmd, s.at, arg))
  if (patches.every((p) => !p)) {
    nothingChanged(editor, () => (arg.given && COUNTS.has(cmd) ? sayNoRoom(arg) : nothingToEdit(cmd, w.from < w.to)))
  } else if (!writeEach(editor, patches, flatRuler(editor), isWordEdit(cmd) && cmd !== 'transpose-words')) nothingChanged(editor, () => {})
  return true
}

/** `⌃Q`。每个光标各插一份,选着的字留着(emacs 也不删)。 */
function insertQuoted(editor: Editor, given: Given): void {
  if (editor.getRawOptions().readOnly) return message('这里是只读的,改不了')
  askQuoted(given, 'code', (text) => {
    const w = whole(editor)
    if (!w) return message('这份文件已经关掉了,没有插')
    editor.pushUndoStop()
    writeEach(editor, w.sels.map(({ at }) => ({ from: at, to: at, insert: text })), flatRuler(editor))
    editor.pushUndoStop()
  })
}

/** `⌥/`。几个光标时,写着同样半个词的都补成一样的,别的不动。 */
function expandWord(editor: Editor, n: number): void {
  if (editor.getRawOptions().readOnly) return message('这里是只读的,改不了')
  expand(
    {
      look: () => whole(editor),
      path: localRunnerAt(editor.getContainerDomNode())?.where?.()?.path,
      spot: () => spotOf(editor),
      put: (stem, word) => {
        const w = whole(editor)
        if (!w) return false
        const mine = (at: number): EditPatch | null =>
          stemBefore(w.text, at) === stem ? { from: at - stem.length, to: at, insert: word } : null
        const ok = writeEach(editor, w.sels.map((s) => mine(s.at)), flatRuler(editor))
        editor.pushUndoStop() // 读完盘才写进去的,命令收尾那个断点已经打过了
        return ok
      },
      undo: () => editor.trigger('emacs', 'undo', null)
    },
    n
  )
}

/** 排序、去重、复制一行……(emacs/line-ops.ts)。改没改成都在底栏说一句。 */
function runLineEdit(editor: Editor, cmd: LineAction, arg: Arg): boolean {
  const w = whole(editor)
  if (!w) return false
  const picked = w.sels.filter((s) => s.from < s.to)
  if (cmd === 'count-words' && picked.length > 1) {
    // 好几处加在一起数,拼法和剪它们一样:一处一行。
    const text = picked.sort((a, b) => a.from - b.from).map((s) => w.text.slice(s.from, s.to)).join('\n')
    message(lineOp(text, 0, text.length, cmd).say)
    return true
  }
  // 没选中 = 整份一起管,几个光标都是同一件事,算一遍就够;有的选了有的没选,只管选了的。
  const mine = (s: Where, i: number): boolean => cmd === 'duplicate-line' || (picked.length ? s.from < s.to : !i)
  const done = w.sels.map((s, i) => (mine(s, i) ? lineOp(w.text, s.from, s.to, cmd, s.at, arg.n) : null))
  const say = (done.find((d) => d?.patch) ?? done.find(Boolean))?.say ?? ''
  if (done.every((d) => !d?.patch)) message(say)
  else if (!writeEach(editor, done.map((d) => d?.patch ?? null), flatRuler(editor))) nothingChanged(editor, () => {})
  else if (say) message(say)
  return true
}

/** `M-;`:选中的几行,没选中就是光标这一行(⌃U n = 连它往下 n 行,负数往上)。已经是注释的就去掉。 */
function toggleComment(editor: Editor, arg: Arg): void {
  const model = editor.getModel()
  const sels = editor.getSelections()
  if (!model || !sels) return
  if (arg.n === 0) return sayNoRoom(arg)
  const more = Math.abs(arg.n) > 1 && sels.some((s) => s.isEmpty())
  if (more) {
    editor.setSelections(
      sels.map((s) => {
        if (!s.isEmpty()) return s
        const p = s.getPosition()
        const last = Math.min(model.getLineCount(), Math.max(1, p.lineNumber + arg.n - Math.sign(arg.n)))
        return selection({ lineNumber: last, column: model.getLineMaxColumn(last) }, p)
      })
    )
  }
  const before = model.getVersionId()
  editor.trigger('emacs', 'editor.action.commentLine', null)
  if (more) collapse(editor)
  if (model.getVersionId() === before) nothingChanged(editor, () => message('这种文件没有注释的写法'))
}

/**
 * 行内编辑那四条**自己算**的:对调词、三条大小写。
 *
 * 变换本身用的是输入框那一侧的同一个纯函数(`editPatch`,见 text-edit.ts 里那段
 * 「不许抄第二份」),这儿只负责把光标前后各两个词那一段喂进去、把结果写回去。
 * 跨行也一样:光标停在行尾按 ⌥U,改的是下一行第一个词(emacs 就是这样)。
 */
function runWordEdit(editor: Editor, cmd: (typeof WORD_EDITS)[number]): boolean {
  const model = editor.getModel()
  const sels = editor.getSelections()
  if (!model || !sels) return false
  const patches = sels.map((s): EditPatch | null => {
    const p = s.getPosition()
    const a = wordTo(model, wordTo(model, p, 'backward'), 'backward')
    const b = wordTo(model, wordTo(model, p, 'forward'), 'forward')
    const base = model.getOffsetAt(a)
    const at = model.getOffsetAt(p) - base
    const patch = editPatch(model.getValueInRange(span(a, b)), at, at, cmd)
    return patch && { from: base + patch.from, to: base + patch.to, insert: patch.insert }
  })
  // 这一刻没什么可做的(后面没有词了、只有一个词)。**仍然返回 true** —— 这一记是我们的,
  // 放行的话会往正文里落一个 `†` / `¨`(⌥ 的合成字形)。同 text-edit.ts 里那条。
  const ruler: Ruler = {
    offset: (p) => model.getOffsetAt(p),
    place: (at) => model.getPositionAt(at),
    slice: (from, to) => model.getValueInRange(span(model.getPositionAt(from), model.getPositionAt(to)))
  }
  if (patches.every((p) => !p) || !writeEach(editor, patches, () => ruler)) nothingChanged(editor, () => nothingToEdit(cmd))
  return true
}

/** 只看光标前后两个词的那四条(没带参数时),见 {@link runWordEdit}。 */
const WORD_EDITS = ['transpose-words', 'upcase-word', 'downcase-word', 'capitalize-word'] as const
const isWordEdit = (cmd: EmacsEditAction): cmd is (typeof WORD_EDITS)[number] => (WORD_EDITS as readonly string[]).includes(cmd)

/** 整行都是注释。 */
const isComment = (model: monacoNs.editor.ITextModel, line: number): boolean =>
  !codeLength(model, line) && !!model.getLineContent(line).trim()

/** 选中整个函数从哪一行起:贴在上面的注释算它的,再带上一个空行 —— 剪走之后不留下两个空行。Emacs 就是这样。 */
function aboveDefun(model: monacoNs.editor.ITextModel, from: number): number {
  let line = from
  while (line > 1 && isComment(model, line - 1)) line--
  return line > 1 && !model.getLineContent(line - 1).trim() ? line - 1 : line
}

/**
 * `C-M-h`:光标在开头、mark 在末尾,一次 `n` 个。照 Emacs:已经在选了的,`n` 个往 mark 那头加(负数往光标
 * 那头);还没选的负数是「这一个连上面几个」。没有可选的给 false。
 */
function selectDefuns(editor: Editor, model: monacoNs.editor.ITextModel, all: readonly Defun[], from: monacoNs.Position, n: number): boolean {
  const top = (line: number): monacoNs.Position => model.validatePosition({ lineNumber: line, column: 1 })
  const m = editorMarks(editor)
  const old = m.active ? lastEditorMark(editor) : null
  const first = old ? null : defunNear(all, from)
  let start = first ? top(aboveDefun(model, first.from)) : from
  let end = first ? top(first.to + 1) : old
  if (!end) return false
  for (let i = first ? 1 : 0; i < Math.abs(n); i++) {
    if (n > 0) end = top((defunNear(all, end)?.to ?? end.lineNumber - 1) + 1)
    else {
      const line = defunStart(all, start)
      if (line === null) break
      start = top(aboveDefun(model, line))
    }
  }
  if (old && start.equals(from) && end.equals(old)) return false
  const mark = model.getOffsetAt(end)
  setEditorMarks(editor, old ? { ...m, mark } : pushMark(pushMark(m, model.getOffsetAt(from)), mark, true))
  goTo(editor, start)
  return true
}

/**
 * `C-M-a` / `C-M-e` / `C-M-h`(⌃U n = 走几个、选几个,负数反着来)。从哪行到哪行要问语言服务(defun.ts),
 * 头一次可能答得慢:等的工夫里人挪了光标、改了字,就不去动他的光标了。
 *
 * 出发的地方进 mark 的历史,照 Emacs:走的时候正选着、或者是连着按(`again`)就不再记;选整个函数恒记。
 */
function byDefun(
  editor: Editor,
  cmd: 'beginning-of-defun' | 'end-of-defun' | 'mark-defun',
  arg: Arg,
  again: boolean
): boolean {
  const model = editor.getModel()
  if (!model) return false
  if (PROSE.has(model.getLanguageId())) {
    message('这是文章,没有函数')
    return true
  }
  if (arg.n === 0) {
    message('参数是 0,什么都没动')
    return true
  }
  const times = Math.abs(arg.n)
  const look = (): string => `${model.getVersionId()} ${editor.getSelections()?.join()}`
  const was = look()
  const top = (line: number): monacoNs.Position => model.validatePosition({ lineNumber: line, column: 1 })
  const go = (all: readonly Defun[]): void => {
    if (editor.getModel() !== model || look() !== was) return
    const from = editor.getPosition()
    if (!from) return
    const none = (dir: string): void => message(all.length ? `${dir}没有函数了` : '这份文件里没认出函数')
    const m = editorMarks(editor)
    if (cmd === 'mark-defun') return void (selectDefuns(editor, model, all, from, arg.n) || none(arg.n < 0 ? '上面' : '下面'))
    const up = (cmd === 'beginning-of-defun') === arg.n > 0
    const step = (p: monacoNs.Position): number | null => {
      if (cmd === 'beginning-of-defun') return up ? defunStart(all, p) : defunNext(all, p)
      const to = up ? defunEnd(all, p) : (defunNear(all, p)?.to ?? null)
      return to && to + 1
    }
    const walk = (p: monacoNs.Position): monacoNs.Position => {
      for (let i = 0; i < times; i++) {
        const line = step(p)
        if (line === null) break
        p = top(line)
      }
      return p
    }
    if (walk(from).equals(from)) none(up ? '上面' : '下面')
    else if (!m.active && !again) pushEditorMark(editor, from)
    moveEach(editor, m.active, walk, true)
  }
  const all = defunsOf(model)
  if (all instanceof Promise) yankPending(all.then(go))
  else go(all)
  return true
}

/**
 * 扩大 / 缩小选区,归 Monaco 自己算(它问得到语言服务)。⌃U n = 几层,负数反着来,0 退回扩大之前。
 * 选中了的跟着激活选择状态,接着移动会往外长;出发的地方进 mark 的历史。
 */
async function resize(editor: Editor, grow: boolean, arg: Arg): Promise<void> {
  const was = editor.getSelection()
  if (arg.n <= 0) grow = arg.n < 0 && !grow
  let sel = was
  for (let i = arg.n ? Math.abs(arg.n) : PREFIX_ARG_MAX; i > 0; i--) {
    await editor.getAction(`editor.action.smartSelect.${grow ? 'expand' : 'shrink'}`)?.run()
    const now = editor.getSelection()
    if (!now || !sel || now.equalsSelection(sel)) break
    sel = now
  }
  const model = editor.getModel()
  if (!was || !sel || !model || sel.equalsSelection(was)) {
    message(grow ? '已经选到最大了' : '不能再缩了,缩小只能一步步退回扩大之前')
  } else if (sel.isEmpty()) deactivateMark(editor)
  else {
    const m = editorMarks(editor)
    const mark = model.getOffsetAt(sel.getSelectionStart())
    setEditorMarks(editor, m.active ? { ...m, mark } : pushMark(pushMark(m, model.getOffsetAt(was.getPosition())), mark, true))
  }
}

/** Monaco 的折叠。哪几段能折、折着没有,没有公开的入口可问。 */
interface Folding {
  getFoldingModel(): Promise<{
    regions: { length: number; isCollapsed(i: number): boolean }
    getRegionAtLine(line: number): unknown
  } | null> | null
}

const FOLDS = { 'fold-toggle': 'editor.toggleFold', 'fold-all': 'editor.foldAll', 'unfold-all': 'editor.unfoldAll' } as const

async function fold(editor: Editor, cmd: keyof typeof FOLDS): Promise<void> {
  const folding = await (editor.getContribution('editor.contrib.folding') as unknown as Folding | null)?.getFoldingModel()
  const line = editor.getPosition()?.lineNumber ?? 1
  const count = folding?.regions.length ?? 0
  const done = Array.from({ length: count }, (_, i) => folding!.regions.isCollapsed(i)).every((shut) => shut === (cmd === 'fold-all'))
  if (!count) message('这份文件里没有能折起来的')
  else if (cmd === 'fold-toggle' && !folding?.getRegionAtLine(line)) message('光标这儿没有能折起来的')
  else if (cmd !== 'fold-toggle' && done) message(cmd === 'fold-all' ? '已经全折起来了' : '没有折着的')
  else await editor.getAction(FOLDS[cmd])?.run()
}

/** 多光标 / 函数 / 扩选 / 折叠。 */
function runCode(editor: Editor, cmd: CodeAction, arg: Arg, again: boolean): boolean {
  switch (cmd) {
    case 'mark-next-like-this':
    case 'mark-previous-like-this':
      addLike(editor, cmd === 'mark-next-like-this' ? 1 : -1, arg.n)
      return true
    case 'mark-all-like-this':
      markAll(editor)
      return true
    case 'edit-lines':
      if (editLines(editor)) deactivateMark(editor)
      return true
    case 'beginning-of-defun':
    case 'end-of-defun':
    case 'mark-defun':
      return byDefun(editor, cmd, arg, again)
    case 'expand-region':
    case 'contract-region':
      yankPending(resize(editor, cmd === 'expand-region', arg))
      return true
    default:
      yankPending(fold(editor, cmd))
      return true
  }
}

/**
 * 跑一条 emacs 命令。返回**有没有处理** —— false 时调用方不 preventDefault,
 * 这一记原样落给 Monaco 自己(和主进程 routeShortcut 那条纪律一致)。
 *
 * `arg` 是 ⌃U 的那一份,自己认数字的(emacs-keys.ts 的 COUNTS_ITSELF)照它办;`streak` = 这一条
 * 已经连着按过几下。
 */
function run(editor: Editor, cmd: Exclude<EditorCommand, TextAction>, arg: Arg, streak: number): boolean {
  // 杀死环那族**自己管** last-command(追加链、yank-pop 的有效性都靠它);
  // 别的一律断链 —— 移动一下再 ⌃K,新剪的该是新的一条,不是接在上一条后面。
  if (isEmacsKillAction(cmd)) {
    return cmd === 'yank' || cmd === 'yank-pop' ? yankInto(editor, cmd, arg) : killFrom(editor, cmd, arg)
  }
  if (cmd === 'delete-char' && arg.given) return killChars(editor, arg)
  if (cmd === 'quoted-insert') return false // 要再等一记键,runTimes 开头就接走了
  // 它也要看上一条是不是自己(dabbrev.ts)。
  if (cmd === 'dabbrev-expand') {
    expandWord(editor, arg.n)
    return true
  }
  noteOtherCommand()
  // `C-j`。当成打了一个回车:缩进怎么带归 Monaco(它认得语言自己的规则,还顾得上多光标)。
  if (cmd === 'insert-newline') {
    editor.trigger('keyboard', 'type', { text: '\n' })
    return true
  }
  if (cmd === 'comment-line') {
    toggleComment(editor, arg)
    return true
  }
  if (cmd === 'indent-region') {
    message(editor.getRawOptions().readOnly ? '这里是只读的,改不了' : reindent(editor))
    return true
  }
  if (isCodeAction(cmd)) return runCode(editor, cmd, arg, streak > 0)
  if (cmd === 'sort-lines' && arg.given) {
    runTextInEditor(editor, 'sort-lines-reverse', arg)
    return true
  }
  if (isLineAction(cmd)) return runLineEdit(editor, cmd, arg)
  // 撤销/重做。**不接渲染层那一份 undo-ring.ts 的环**——Monaco 自己的撤销历史一直是对的
  // (它的编辑走 executeEdits/模型事务,不经过输入框那条绕开 React 受控组件的原生 setter,
  // 见 store.ts 的 EMACS_UNDO_ACTIONS 上那段),接自己那份环反而会在同一个字段上叠出两份
  // 互相不知道对方存在的历史。直接转发给 Monaco 内建的 `undo`/`redo` 命令。
  if (isEmacsUndoAction(cmd)) {
    editor.trigger('emacs', cmd, null)
    return true
  }
  // 改字那一族。两条交给 Monaco 自己(它的实现更懂缩进和多光标),其余自己算。带了数字的全自己算。
  if (isEmacsEditAction(cmd)) {
    // `C-d`:Monaco 的 `deleteRight` 就是它,而且有选中时删的正是选中那段 —— 语义一样。
    // `C-t`:Monaco 自带 `transposeLetters`(contrib/linesOperations),行尾那一档
    // (对调前面两个字)它也做对了。⚠️ **别改成自己算** —— 它是多光标安全的。只有选着字时例外:
    // 它一声不吭,而对调认的是光标,不管选没选。
    if (!arg.given && (cmd === 'delete-char' || (cmd === 'transpose-chars' && editor.getSelection()?.isEmpty()))) {
      const model = editor.getModel()
      const before = model?.getVersionId()
      editor.trigger('emacs', cmd === 'delete-char' ? 'deleteRight' : 'editor.action.transposeLetters', null)
      if (model?.getVersionId() === before) nothingChanged(editor, () => nothingToEdit(cmd))
      return true
    }
    // ⚠️ 改大小写那几条**刻意不用** `editor.action.transformToUppercase` 那一族:那几条在
    //    **没有选区**时的语义没验过(多半是整行),而且做完不把光标移到词尾 —— 一旦和
    //    输入框那侧走散,「⌥U 之后再 ⌥U 改下一个词」在两处的行为就不一样了。
    if (!arg.given && isWordEdit(cmd)) return runWordEdit(editor, cmd)
    if (cmd === 'goto-match-paren') return matchParen(editor, editorHasMark(editor), arg.n)
    // 并行只对文章有意义:代码一行一句,并到一起就坏了。
    if (cmd === 'unfill-paragraph' && !PROSE.has(editor.getModel()?.getLanguageId() ?? '')) {
      message('这是代码,不接行(只管 Markdown 和纯文本)')
      return true
    }
    return runTextEdit(editor, cmd, arg)
  }
  const at = editor.getPosition()
  const offset = at ? editor.getModel()?.getOffsetAt(at) : undefined
  if (!at || offset === undefined) return false
  const m = editorMarks(editor)
  switch (cmd) {
    // `C-SPC`。各种按法落成什么,见 emacs/mark-ring.ts 的 pressSetMark。
    // 别名 ⌃@ 同 point.ts 那处:分发器已经解成 set-mark,落穿只是防绕过分发器的调用方。
    case 'set-mark':
    case 'set-mark-alt':
      return settleMark(editor, 'set-mark', pressSetMark(m, offset, arg, streak > 0))
    // `C-x C-x`。把光标挪到选区**另一头**,mark 留在原来光标那头 —— 选多了想改起点时
    // 就靠这一记。失活了的也换,换完重新选上。
    case 'exchange-point-and-mark':
      return settleMark(editor, cmd, swapMark(m, offset, arg))
    case 'recenter':
      return recenter(editor, arg, streak)
    case 'move-to-window-line-top-bottom':
      return toWindowLine(editor, arg, streak)
    case 'forward-word':
    case 'backward-word': {
      const model = editor.getModel()
      if (!model) return false
      moveEach(editor, m.active, (p) => wordTo(model, p, cmd === 'forward-word' ? 'forward' : 'backward'))
      return true
    }
    // 第一下交给 Monaco(折行时它知道画面上的行尾在哪儿)。⌃A 的两下它自己就有。
    case 'end-of-line':
      if (arg.given && arg.n) return goCounted(editor, cmd, arg)
      if (!toCodeEnd(editor, m.active)) editor.trigger('emacs', m.active ? 'cursorEndSelect' : 'cursorEnd', null)
      return true
    case 'forward-sentence':
    case 'backward-sentence':
      return moveSentence(editor, cmd === 'forward-sentence' ? 'forward' : 'backward', m.active)
    case 'forward-sexp':
    case 'backward-sexp':
    case 'forward-list':
    case 'backward-list':
    case 'backward-up-list':
    case 'down-list':
      return moveSexp(editor, cmd, m.active, arg)
    case 'mark-sexp':
      return markSexp(editor, arg)
    case 'mark-paragraph':
    case 'mark-whole-buffer':
      return selectAround(editor, cmd, arg)
    case 'forward-paragraph':
      moveParagraph(editor, 1)
      return true
    case 'backward-paragraph':
      moveParagraph(editor, -1)
      return true
    default: {
      const pair = MOTION[cmd]
      if (!pair) return false
      const far = cmd === 'beginning-of-buffer' || cmd === 'end-of-buffer'
      // 一下跳出老远,出发的地方记进历史。正选着就不记:mark 是那段的另一头。
      if (far && !m.active && !arg.bare) pushEditorMark(editor, at)
      if (arg.given && (far ? !arg.bare : cmd === 'beginning-of-line' && arg.n)) return goCounted(editor, cmd, arg)
      const id = m.active ? pair[1] : pair[0]
      if (!id) return false
      editor.trigger('emacs', id, null)
      return true
    }
  }
}

/** 只有这儿有的那些怎么认 ⌃U:`⌃U n ⌃J` 是 n 个换行,别的只跑一遍、数字自己看着办。 */
function oneOff(cmd: OneOff, given: Given): { cmd: OneOff; times: number; arg: Arg } {
  const arg = toArg(given)
  return { cmd, times: cmd === 'insert-newline' ? arg.n : 1, arg }
}

/** 文章,不是代码。 */
const PROSE: ReadonlySet<string> = new Set(['markdown', 'plaintext'])

/**
 * 这儿跑得动的一条,**带上 `⌃U` 的那一份**(`given`:没给是 null)。
 *
 * 改字的那两族前后各断一次撤销:一条命令一步,`⌃U 8 ⌃D` 也是一步。
 * 不断的话,连剪几次会和前后打的字粘成一步,`⌃/` 一记全抹掉。
 */
function runTimes(editor: Editor, pressed: Exclude<EditorCommand, TextAction>, given: Given): LocalResult {
  if (pressed === 'universal-argument') {
    pushUniversal()
    return 'done'
  }
  if (pressed === 'zap-to-char') {
    streakOf(pressed, editor)
    askZap(given, () => editor.focus(), (zap) => {
      editor.pushUndoStop()
      if (!killFrom(editor, pressed, null, zap)) message('这份文件已经关掉了,没有剪')
      editor.pushUndoStop()
      collapse(editor)
    })
    return 'done'
  }
  if (pressed === 'quoted-insert') {
    streakOf(pressed, editor)
    noteOtherCommand()
    insertQuoted(editor, given)
    return 'done'
  }
  const { cmd, times, arg } = isOneOff(pressed) ? oneOff(pressed, given) : timesFor(pressed, given)
  const streak = streakOf(cmd, editor)
  const newline = cmd === 'insert-newline' // 打回车那条路自己断撤销、自己录成打字
  const edits =
    cmd === 'comment-line' ||
    cmd === 'indent-region' ||
    (isEmacsKillAction(cmd) && cmd !== 'append-next-kill') ||
    isEmacsEditAction(cmd) ||
    (isLineAction(cmd) && cmd !== 'count-words')
  const marked = editorHasMark(editor)
  if (edits) editor.pushUndoStop()
  const done = repeat(times, () => run(editor, cmd, arg, streak))
  if (times < 1 && newline) sayNoText(times)
  else if (times < 1) sayNoRoom(arg)
  // 改不了的不进宏,也不许静默。剪、粘、改字那几条自己说过为什么了(剪的那段照样进了环)。
  const writes = edits || isEmacsUndoAction(cmd) || newline
  if (writes && cmd !== 'kill-ring-save' && editor.getRawOptions().readOnly) {
    if (!edits) message('这里是只读的,改不了')
    return 'done'
  }
  if (!newline) noteMacroStep(cmd, done, isOneOff(cmd) || COUNTS_ITSELF.has(cmd) ? arg : null)
  const result = done > 0 || times < 1 ? 'done' : 'nothing'
  if (!edits) return result
  editor.pushUndoStop()
  // 复制不改内容,得单独说一声;改了内容的由下面那条 onDidChangeModelContent 失活。
  if (done > 0 && cmd === 'kill-ring-save') deactivateMark(editor)
  if (marked && !editorHasMark(editor)) collapse(editor)
  return result
}

/** ⌥M x 那一组。撤销断点归 text-ops-run.ts 管:连着挪缩进的几下是一步。 */
function runText(editor: Editor, cmd: TextAction, arg: Arg): LocalResult {
  streakOf(cmd, editor)
  noteOtherCommand()
  if (cmd === 'align-repeat') askAlign(arg, () => editor.focus(), (rule) => runTextInEditor(editor, cmd, arg, rule))
  else {
    runTextInEditor(editor, cmd, arg)
    noteMacroStep(cmd, 1, arg)
  }
  return 'done'
}

/**
 * **编辑器里执行一条命令的唯一入口。** 按键(attachEmacsKeys 的 onKeyDown)和登记处送来的
 * (M-x、前缀键、宏重放)走的都是它,选区、⌃U、撤销断点、杀死环的 last-command 于是只有一份。
 *
 * ⚠️ 以后的新命令族只加在这儿,两边就都能用。别加在 onKeyDown 里 —— 那样前缀键和 M-x 到不了。
 *
 * `given` 是 ⌃U 的参数,没给是 null;调用方已经取走了,这儿不再取。
 */
function runCommand(editor: Editor, id: string, given: Given, opts: RunOptions): LocalResult {
  if (!isRigid(id)) endRigid()
  if (isTextAction(id)) return runText(editor, id, toArg(given))
  switch (id) {
    case 'describe-at-point':
      showHover(editor, opts.hoverOpen)
      return 'done'
    case 'query-replace':
      replaceInEditor(editor, () => clearEditorMark(editor))
      return 'done'
    case 'complete-at-point':
      if (editor.getRawOptions().readOnly) message('这里是只读的,补不进去')
      else editor.trigger('emacs', 'editor.action.triggerSuggest', null)
      return 'done'
    case 'goto-line':
      void gotoLine(editor, toArg(given))
      return 'done'
    case 'goto-last-change':
      gotoLastChange(editor, toArg(given), opts.spots())
      return 'done'
    case 'page-down':
    case 'page-up':
      pageBy(editor, id === 'page-down' ? 1 : -1, given)
      noteMacroStep(id, 1, given)
      return 'done'
    // **⌃S 在代码编辑器里是 swoop**(2026-12-25 用户要的;他的 Emacs 里 `C-s` 就是全局的
    // helm-swoop)。没给 `opts.swoop` 的(工具详情、对比视图、批量编辑)它是往下的 isearch。
    case 'isearch-forward':
    case 'isearch-forward-regexp':
    case 'isearch-backward':
    case 'isearch-backward-regexp': {
      if (id === 'isearch-forward' && opts.swoop) {
        opts.swoop()
        return 'done'
      }
      const target = searchIn(editor)
      return target && isearchBy(id, target) ? 'done' : 'nothing'
    }
    // 光标在查找框里时说的是查找框的「整词」。
    case 'isearch-toggle-word':
      if (document.activeElement?.closest('.find-widget')) editor.trigger('emacs', 'toggleFindWholeWord', null)
      else if (!toggleWordSearch(searchIn(editor))) return 'nothing'
      return 'done'
  }
  if (
    isOneOff(id) ||
    isEmacsPointAction(id) ||
    isEmacsKillAction(id) ||
    isEmacsEditAction(id) ||
    isEmacsUndoAction(id) ||
    isLineAction(id)
  )
    return runTimes(editor, id, given)
  return 'unknown'
}

const searchIn = (editor: Editor): IsearchTarget | null => editorTarget(editor, () => activeMark(editor), () => clearEditorMark(editor))

/** 光标此刻在哪份文件的哪儿(local-command.ts 的 LocalPlace)。 */
function placeOf(editor: Editor, path: string | null): LocalPlace | null {
  const p = editor.getPosition()
  const sel = editor.getSelection()
  if (!p || !sel) return null
  const tail = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber
  const model = editor.getModel()
  return {
    path,
    line: p.lineNumber,
    column: p.column,
    selection: sel.isEmpty() ? null : { from: sel.startLineNumber, to: sel.endLineNumber - (tail ? 1 : 0) },
    text: (sel.isEmpty() ? model?.getWordAtPosition(p)?.word : model?.getValueInRange(sel)) ?? ''
  }
}

/** 每个光标处写上 `text`,选中的换掉。只读时 executeEdits 不干活、返回 false。 */
function put(editor: Editor, text: string): boolean {
  return editor.executeEdits('emacs', (editor.getSelections() ?? []).map((range) => ({ range, text, forceMoveMarkers: true })))
}

/** 多久还没弹出来就算没有。语言服务头一次应答要现启动,给宽一点。 */
const HOVER_WAIT_MS = 3000

/**
 * 光标处的类型和文档 —— 鼠标停上去弹的那张卡,用键盘叫出来。⌃G 收(它在下面的 POPUPS 里)。
 *
 * 没有说明可给时 Monaco 一声不吭,所以自己等着看它弹没弹;等的工夫里人挪了光标、改了字就不提了。
 */
function showHover(editor: Editor, isOpen: () => boolean): void {
  // 焦点留在正文里:卡片只是看一眼,接着按的 ⌃N 还是走光标。
  editor.trigger('emacs', 'editor.action.showHover', { focus: 'noAutoFocus' })
  const at = editor.getPosition()
  const version = editor.getModel()?.getVersionId()
  const until = Date.now() + HOVER_WAIT_MS
  const check = (): void => {
    if (isOpen()) return
    if (!at || !editor.getPosition()?.equals(at) || editor.getModel()?.getVersionId() !== version) return
    if (Date.now() < until) setTimeout(check, 100)
    else message('光标这儿没有可说明的')
  }
  setTimeout(check, 100)
}

/** 跳到一处。跳之前记一笔,⌥, 回得来;正选着就从 mark 拉过去(emacs 里 point 走到哪儿选区就到哪儿)。 */
function jumpTo(editor: Editor, to: monacoNs.IPosition): void {
  noteOtherCommand()
  // 先把焦点拿回来:「此刻在哪儿」是照焦点问的,而刚才问行号的那条底栏可能还没让开。
  editor.focus()
  codeNavDeps()?.pushJump()
  goTo(editor, to)
}

/** 眼前这一屏的每一行(折起来的不算),⌘J 按字跳用。 */
function linesOnScreen(editor: Editor): ScreenText[] {
  const model = editor.getModel()
  const host = editor.getContainerDomNode()
  const own = host.querySelector('.view-lines') ?? host
  // 不折行时一行可能有几万字,右边框以外的不看。按 4px 一个字算:真的字都比它宽,只会多看几个。
  const wide = editor.getLayoutInfo().contentWidth
  const cols = editor.getScrollWidth() > wide ? Math.ceil((editor.getScrollLeft() + wide) / 4) : Infinity
  const out: ScreenText[] = []
  for (const r of model ? editor.getVisibleRanges() : [])
    for (let line = r.startLineNumber; line <= r.endLineNumber; line++) {
      // 折行的长行,头一行、末一行可能只露出中间一截。
      const from = line === r.startLineNumber ? r.startColumn : 1
      const text = model!.getLineContent(line).slice(from - 1, Math.min(cols, line === r.endLineNumber ? r.endColumn - 1 : Infinity))
      const at = (i: number): monacoNs.IPosition => ({ lineNumber: line, column: from + i })
      if (text.trim())
        out.push({
          text,
          rect: (i) => {
            const [p, next] = [at(i), at(i + 1)].map((c) => editor.getScrolledVisiblePosition(c))
            if (!p) return null
            const [box, k] = [host.getBoundingClientRect(), renderZoomOf(host)]
            // 后一个字折到下一行去了的话,就当它有半行高那么宽。
            const w = next && next.top === p.top && next.left > p.left ? next.left - p.left : p.height / 2
            return new DOMRect(box.left + p.left * k, box.top + p.top * k, w * k, p.height * k)
          },
          owner: () => own,
          go: (i) => {
            noteOtherCommand()
            editor.focus()
            const [from, to] = [editor.getPosition(), at(i)]
            if (from && !editorHasMark(editor) && !from.equals(to)) pushEditorMark(editor, from)
            goTo(editor, to)
          }
        })
    }
  return out
}

/**
 * 转到行。⌃U 打了数字就直接去,没打(光一个 ⌃U 也算没打)在底栏问;`120:8` 连列一起。
 * 没在选的话出发的地方进 mark 的历史。
 */
async function gotoLine(editor: Editor, arg: Arg): Promise<void> {
  // 底栏一问话焦点就走了,选中态跟着没 —— 先记下来。
  const marked = editorHasMark(editor)
  const total = (): number => editor.getModel()?.getLineCount() ?? 1
  const ask = !arg.given || arg.bare
  const text = ask ? await readString({ prompt: '转到第几行', hint: `一共 ${total()} 行,也可以写 行:列`, historyKey: 'goto-line' }) : String(Math.max(1, arg.n))
  const from = editor.getPosition()
  if (text === null || !editor.getModel() || !from) return
  const to = parseLineSpec(text)
  if (!to) return message(`「${text}」不是行号 —— 写 120,或者 120:8`)
  const last = total()
  if (marked) setEditorMarks(editor, { ...editorMarks(editor), active: true })
  else pushEditorMark(editor, from)
  jumpTo(editor, editor.getModel()!.validatePosition({ lineNumber: to.line, column: to.column }))
  if (to.line > last) message(`一共只有 ${last} 行,停在末尾`)
}

/** 回到上次改动的那一处;停在那儿再按就再往前一处。 */
function gotoLastChange(editor: Editor, arg: Arg, spots: readonly number[]): void {
  const model = editor.getModel()
  const p = editor.getPosition()
  if (!model || !p) return
  if (arg.n === 0) return sayNoRoom(arg)
  if (spots.length === 0) return message('这份文件打开之后还没改过')
  const to = stepSpot(spots, model.getOffsetAt(p), arg.n)
  if (to === null) return message(arg.n > 0 ? '再往前没有改过的地方了' : '后面没有更近的改动了')
  jumpTo(editor, model.getPositionAt(to))
  message(`改过的地方 ${spots.length - spots.indexOf(to)}/${spots.length}`)
}

/** `⌃U 8 *` 的那 8 个字。只读时 executeEdits 不干活、返回 false。 */
function insertText(editor: Editor, text: string): boolean {
  noteOtherCommand()
  editor.pushUndoStop()
  const ok = put(editor, text)
  editor.pushUndoStop()
  if (ok) noteMacroText(text)
  return ok
}

/**
 * `C-v` / `M-v`:滚「一屏减两行」,光标走**同样多行**,于是它停在屏内同一行
 * (他的 Spacemacs 开着 `scroll-preserve-screen-position`;贴着屏边时往里挪几行)。`⌃U n` = 只滚 n 行,负数反着滚。
 */
function pageBy(editor: Editor, dir: 1 | -1, given: Given): void {
  const from = editor.getPosition()
  if (!from) return
  noteOtherCommand()
  const line = editor.getLineHeightForPosition(from)
  const arg = toArg(given)
  const n = arg.given ? arg.n : Math.max(1, Math.floor(editor.getLayoutInfo().height / line) - 2)
  if (n === 0) return sayNoRoom(arg)
  const top = editor.getScrollTop()
  const move = (args: object): void => editor.trigger('emacs', 'cursorMove', { ...args, select: editorHasMark(editor) })
  // 平滑滚动开着时,Monaco 跟着光标拉画面的那一下是动画:下面当场读不出它要拉走几行,等翻完了
  // 画面才自己滑回去。翻屏这一下先关掉。
  const smooth = editor.getRawOptions().smoothScrolling
  if (smooth) editor.updateOptions({ smoothScrolling: false })
  // 滚轮能把光标甩在屏外。先请回眼前这一屏(emacs 里它从来不出屏),不然光标一动画面就跳回它那儿。
  move({ to: 'viewPortIfOutside' })
  editor.setScrollTop(top + dir * n * line)
  const want = editor.getScrollTop()
  // **画面以滚的为准。** 光标落在屏幕边上几行(顶上那几行会被吸附行盖住)时,Monaco 自己会把画面又
  // 拉走几行:从文件头第一次往下翻会少滚,贴着屏底翻会跳过几行。每挪一次光标就把画面摆回来,返回
  // 它本来想拉走几行。
  const step = (args: object): number => {
    move(args)
    const pulled = (want - editor.getScrollTop()) / line
    editor.setScrollTop(want)
    return pulled
  }
  const walk = (rows: number): number => step({ to: rows > 0 ? 'down' : 'up', by: 'wrappedLine', value: Math.abs(rows) })
  let pulled = walk(dir * n)
  // 它给光标上下最多留 5 行,拉得比这还多 = 光标不在这一屏上了(对比视图里隔着一段没有行的空带)。
  if (Math.abs(pulled) > 6) pulled = step({ to: 'viewPortIfOutside' })
  // 光标再往屏里多走这几行,不然下一记 ⌃N 画面还是会被拉回去。要试几次是因为画面贴着文件头时
  // 拉不满,一次看不出还差几行;越走越远(又撞上空带)就退回去。
  for (let i = 0; i < 5 && pulled; i++) {
    const back = editor.getSelections()
    const left = walk(Math.sign(pulled) * Math.ceil(Math.abs(pulled)))
    if (Math.abs(left) > Math.abs(pulled)) {
      if (back) editor.setSelections(back)
      break
    }
    pulled = left
  }
  if (smooth) editor.updateOptions({ smoothScrolling: smooth })
  if (editor.getScrollTop() === top && editor.getPosition()?.equals(from)) {
    message(dir * n > 0 ? '已经到末尾了' : '已经到开头了')
  }
}

/**
 * 选择状态激活时,方向键当成对应的移动命令 —— 选区才跟着长。
 * ⇧ 方向键不用管(Monaco 自己就在扩选区),⌥↑ ⌥↓ 是挪动整行,也不碰。
 */
const ARROWS: Readonly<Record<string, EmacsPointAction>> = {
  ArrowLeft: 'backward-char',
  ArrowRight: 'forward-char',
  ArrowUp: 'previous-line',
  ArrowDown: 'next-line',
  Home: 'beginning-of-line',
  End: 'end-of-line',
  'meta+ArrowLeft': 'beginning-of-line',
  'meta+ArrowRight': 'end-of-line',
  'meta+ArrowUp': 'beginning-of-buffer',
  'meta+ArrowDown': 'end-of-buffer',
  'alt+ArrowLeft': 'backward-word',
  'alt+ArrowRight': 'forward-word'
}

export function arrowCommand(e: KeyboardEvent): EmacsPointAction | null {
  if (e.shiftKey || e.ctrlKey || (e.metaKey && e.altKey)) return null
  return ARROWS[(e.metaKey ? 'meta+' : e.altKey ? 'alt+' : '') + e.key] ?? null
}

/**
 * Monaco 里会占住 ⌃G / Esc 的那几样:`[它开着的 context key, 关它的命令]`,从里到外。
 *
 * 重命名框不在「补全框 → 说明条 → 查找框」那张单子上,但它排在最里面:漏了它,重命名到
 * 一半按 Esc,关掉的会是它背后的查找框。
 */
const POPUPS = [
  ['renameInputVisible', 'cancelRenameInput'],
  ['suggestWidgetVisible', 'hideSuggestWidget'],
  ['parameterHintsVisible', 'closeParameterHints'],
  ['editorHoverVisible', 'editor.action.hideHover']
] as const
const PANES = [
  ['markersNavigationVisible', 'closeMarkersNavigation'],
  ['findWidgetVisible', 'closeFindWidget']
] as const

interface AttachOptions {
  /** ⌃S 走 swoop 的那些编辑器给它;不给的,⌃S 就是往下边打边找。 */
  swoop?: () => void
  /** 正开着哪份文件。同一个实例会换文件,所以是现问的。 */
  path?: () => string | null
  /** mark 和改过的地方记在谁名下:哪个项目的哪份文件。不给就用 `path`,改过的地方只记在这个实例上。 */
  doc?: () => string
}

interface RunOptions extends AttachOptions {
  /** 光标处那张说明卡开着没有 —— 只有挂上去那一刻建的 context key 答得出来。 */
  hoverOpen: () => boolean
  /** 这份文件改过的地方(goto-spot.ts)。 */
  spots: () => readonly number[]
}

/**
 * 给一个 Monaco 实例挂上 emacs 层,并认领它那块 DOM(local-command.ts)。返回 dispose。
 *
 * ⚠️ 只读实例(对比视图、工具详情)也挂:移动 / 复制在那儿照样有意义,而改内容的那几条
 *    Monaco 自己会拒(executeEdits 在 readOnly 下无效)。**不要**为此加一个 readOnly 判断 ——
 *    那会让「在只读文件里 ⌃N 走一行」也失灵,而那是完全合理的操作。
 */
export function attachEmacsKeys(editor: Editor, attach: AttachOptions = {}): { dispose: () => void } {
  loadTokenizer()
  // 「它开着吗」问的是 Monaco 自己那份 context key,不问 DOM:补全框的 `.visible` 类名比它
  // 真正接管键盘晚一拍。⚠️ 必须**现在**就全建好 —— createContextKey 会顺手把值写成默认的
  // false,等用到时再建,正开着的那个就被它抹成「没开」了。
  const flag = (key: string): monacoNs.editor.IContextKey<boolean> => editor.createContextKey<boolean>(key, false)
  const open = new Map([...POPUPS, ...PANES].map(([key]) => [key as string, flag(key)]))
  const overloads = flag('parameterHintsMultipleSignatures')
  const isOpen = (key: string): boolean => !!open.get(key)?.get()
  const track = trackSpots(editor, () => attach.doc?.() ?? null)
  const fileOf = attach.doc ?? (() => attach.path?.() ?? '')
  /** 焦点进查找框时光标在哪份文件的哪儿。 */
  let findFrom: { at: monacoNs.Position | null; file: string } | null = null
  const opts: RunOptions = {
    ...attach,
    hoverOpen: () => isOpen('editorHoverVisible'),
    spots: track.spots
  }

  /**
   * 补全框 / 有得换的参数提示开着时,这一步归它:给出 Monaco 的命令 id。空串 = 不归它。
   * `way` = -1 是反着走(`⌃U` 带了负数)。
   */
  const popupStep = (cmd: EditorCommand | null, page: number, way = 1): string => {
    const line = way * (cmd === 'next-line' ? 1 : cmd === 'previous-line' ? -1 : 0)
    if (isOpen('suggestWidgetVisible')) {
      if (line) return line > 0 ? 'selectNextSuggestion' : 'selectPrevSuggestion'
      if (page) return way * page > 0 ? 'selectNextPageSuggestion' : 'selectPrevPageSuggestion'
      return ''
    }
    if (!line || !isOpen('parameterHintsVisible') || !overloads.get()) return ''
    return line > 0 ? 'showNextParameterHint' : 'showPrevParameterHint'
  }

  // 收键的**次序是定好的**:补全框 / 参数提示 → ⌃U 的参数 → 选区激活时的方向键 → 翻屏 → 其余。
  // 前面的占着时后面的不许动 —— 补全框开着,⌃N 走的是候选,不是正文光标。
  const sub = editor.onKeyDown((e) => {
    const b = e.browserEvent
    if (composingKey(b)) return // 组字中的键全归输入法
    const took = (): void => {
      e.preventDefault()
      e.stopPropagation()
    }
    const page = pageScreenDir(b)
    const sig = eventSignature(b)
    let cmd: EditorCommand | null = emacsCommandFor(b, 'editor') ?? ONE_OFFS.find((id) => sig && kbRef.current[id] === sig) ?? null

    if (popupStep(cmd, page)) {
      const n = takeArg()
      const step = popupStep(cmd, page, Math.sign(n))
      for (let i = Math.abs(n); i > 0; i--) editor.trigger('emacs', step, null)
      took()
      return
    }
    // 补全框开着时 ⌃⌥⎵ 归它(焦点进右边那栏说明)。
    if (cmd === 'mark-sexp' && isOpen('suggestWidgetVisible')) return
    // 浮着的那块自己认上下键,别从它手里抢。
    if (!cmd && (argPending() || editorHasMark(editor)) && !isOpen('suggestWidgetVisible') && !isOpen('parameterHintsVisible')) cmd = arrowCommand(b)
    // `⌃U n ⌫`:往回删 n 个(带了参数的删都进环,emacs 就是这样)。
    if (argPending() && (sig === 'backspace' || sig === 'delete')) {
      const arg = takeFullArg()
      if (runCommand(editor, 'delete-char', sig === 'delete' ? arg : { ...arg, n: -arg.n }, opts) === 'done') took()
      return
    }

    if (!cmd && !page && consumeArgKey(b, 'editor', (text) => insertText(editor, text))) {
      took()
      return
    }
    const word = sig && kbRef.current['isearch-toggle-word'] === sig ? 'isearch-toggle-word' : null
    const id = page ? (page > 0 ? 'page-down' : 'page-up') : (isearchCommandFor(b, 'editor') ?? word ?? cmd)
    if (id) {
      // ⌃U 自己不取参数:它是在接着攒。
      const arg = id === 'universal-argument' ? null : takeFullArg()
      if (runCommand(editor, id, arg, opts) === 'done') took()
      return
    }
    // 走到这儿的 ⌃G = 整条取消链上谁都没有可取消的(有的话它在窗口捕获阶段就被收走了)。
    const cancel = kbRef.current.cancel
    if (cancel && eventSignature(b) === cancel) {
      noteOtherCommand()
      message('没有要取消的')
      took()
    }
  })

  // ── ⌃G / Esc:一次退一级 ──────────────────────────────────────────────────
  // 登记进 cancel-stack,不在上面那个 onKeyDown 里做:⌃G 在窗口捕获阶段就被那条链收走了,
  // 而焦点在查找框里时,onKeyDown 根本不触发。
  //
  // 都要先问**焦点在不在这个编辑器里**(查找框、补全框算里面):同时开着好几个编辑器,
  // 而且人在别处按的 ⌃G 归别处。没有可取消的就返回 false,让外层接着找。
  //
  // 分两档:浮着的小框最里面;说明条、查找框、多光标、选区是「正处在的模式」,前缀键和
  // ⌃U 的等待态(LEADER)排在它们前面。模式那档再往里挪一格:全屏阅读也登记在 MODE,而它是
  // 进了全屏才登记的,同档里后登记的先收 —— 不挪的话,全屏里收个选区会先把全屏退了。
  // 编辑器自己就装在弹窗里的(工具详情)排在弹窗前面,那一档越过了 ⌃U 的等待态,所以先替它收。
  const closeFirst = (list: readonly (readonly [key: string, command: string])[]): boolean => {
    const hit = list.find(([key]) => isOpen(key))
    if (hit) editor.trigger('emacs', hit[1], null)
    return !!hit
  }
  const offPopups = registerCancel(CANCEL_LEVEL.INLINE, () => editor.hasWidgetFocus() && closeFirst(POPUPS))
  const inModal = !!editor.getContainerDomNode().closest('[aria-modal="true"]')
  const offModes = registerCancel(
    (inModal ? CANCEL_LEVEL.OVERLAY : CANCEL_LEVEL.MODE) + 1,
    () => editor.hasWidgetFocus() && (cancelArg() || closeFirst(PANES) || quitSelection(editor))
  )

  // ── 选择状态什么时候失活 ──────────────────────────────────────────────────
  // 内容变了(打字、剪切、粘贴、外面重载)、⌘C 复制了、点了鼠标、焦点走了。留着的话,
  // 下一记移动会莫名其妙地拉出一段新选区。
  //
  // 焦点被 M-x / 底栏叠上来借走的那种也失活,但记一笔(`lent`):从那儿选出来的命令要接着用这个
  // 选区,⌃G 退回来也还选着。选区没人动过才算数 —— 期间跳了行、swoop 落了地,接着从老地方往外长
  // 就是乱选。
  let lent: monacoNs.Selection | null = null
  const revive = (): void => {
    if (lent && editor.getSelection()?.equalsSelection(lent)) setEditorMarks(editor, { ...editorMarks(editor), active: true })
    lent = null
  }
  const drop = (): void => {
    lent = null
    deactivateMark(editor)
  }
  const subs = [
    sub,
    // 查找框里的焦点回到正文 = 找完了(关了它,或者点回来了)。光标挪过就算落定,同 landPoint。
    editor.onDidFocusEditorText(() => {
      revive()
      const from = findFrom?.file === fileOf() ? findFrom.at : null // 换过文件的不算
      const to = editor.getPosition()
      findFrom = null
      if (!from || !to || to.equals(from)) return
      if (editorHasMark(editor)) goTo(editor, to)
      else pushEditorMark(editor, from)
    }),
    trackMarks(editor, fileOf), // 排在 drop 前面:先跟着平移,再失活
    editor.onDidChangeModelContent(drop),
    editor.onMouseDown(drop),
    editor.onDidBlurEditorWidget(() => {
      const marked = editorHasMark(editor)
      drop()
      if (marked && document.activeElement?.closest('[data-layer-transparent]')) lent = editor.getSelection()
    })
  ]
  const host = editor.getContainerDomNode()
  const enterFind = (e: FocusEvent): void => {
    if (!findFrom && (e.target as Element).closest('.find-widget')) findFrom = { at: editor.getPosition(), file: fileOf() }
  }
  host.addEventListener('copy', drop)
  host.addEventListener('focusin', enterFind)
  const offRunner = registerLocalRunner(host, {
    run: (id, given) => {
      revive()
      return runCommand(editor, id, given, opts)
    },
    where: (inView) => {
      const at = placeOf(editor, opts.path?.() ?? null)
      return at && inView ? { ...at, ...siteCaret(editor) } : at
    },
    text: () => editorText(editor, () => activeMark(editor), () => clearEditorMark(editor)),
    screen: () => linesOnScreen(editor)
  })
  const offScroll = listenScrollOther(host, editor)
  const macro = recordEditor(editor, arrowCommand)
  return {
    dispose: () => {
      macro.dispose()
      offScroll()
      track.dispose()
      for (const s of subs) s.dispose()
      host.removeEventListener('copy', drop)
      host.removeEventListener('focusin', enterFind)
      offPopups()
      offModes()
      offRunner()
    }
  }
}

/** ⌃G / Esc 退到选区这一级:多光标收成一个 → 收起选区。没有就返回 false。 */
function quitSelection(editor: Editor): boolean {
  // Esc 而且没设过 mark:Monaco 自己就会收多光标和选区,而且知道该排在它的代码片段、悬停
  // 那几样后面 —— 交给它。设过 mark 的它不认得,得在这儿收。
  if (cancelledBy() === 'esc' && !editorHasMark(editor)) return false
  const sels = editor.getSelections() ?? []
  if (sels.length > 1) {
    editor.trigger('emacs', 'removeSecondaryCursors', null)
    return true
  }
  if (clearEditorMark(editor)) return true
  if (!sels.some((s) => !s.isEmpty())) return false
  collapse(editor)
  return true
}
