// emacs 键在 **MDXEditor(Lexical)** 上的执行器 + 挂载插件:杀死环、按词走、选区、大小写、撤销重做。
//
// 环本身是 `renderer/kill-ring.ts` 那一份 —— **全局唯一**,和 textarea、Monaco 共用
// (理由见那个文件文件头:在备注编辑器里 ⌃K,切到标题框 ⌃Y 粘得出来,那才是 emacs)。
// 这个文件只管 Lexical 特有的那半:文字从哪儿剪、粘到哪儿。
//
// ⚠️ 住在 `editor/` 下(同 Monaco 那份 `emacs-kill.ts` 的理由):要 import `lexical` 的
//    类型/API,`editor/` 整棵是 lazy chunk,别把它拖进主包。`lexical` 不在我们自己的
//    package.json 里,但它是 `@mdxeditor/editor` 的**直接依赖**(不是 peer),版本钉死,
//    直接 import 是官方支持的写法(MDXEditor 自己写自定义插件就是这么干的)。
//
// ── 范围 ──────────────────────────────────────────────────────────────────
// ⌃N/P/F/B/A/E/D 在 MDXEditor 的 contentEditable 上和 `<textarea>` 一样,靠的是 macOS Chromium
// 自带的「Mac editing behavior」,不用我们接 —— 用户已经实测确认过。只有放了 mark 之后要接:
// 浏览器不知道有 mark,它会把选区收掉再挪一格。
// 带着数字参数的(⌃U 5 ⌥F、⌃3 ⌃K)另有一份,见 mdx-arg.ts。
// 对调(⌃T ⌥T ⌃⌥T 和按句、按段的)不做,宏录制(`noteMacroStep`)没接;按句、按括号、按段、按空白来的那些
// ({@link NOT_HERE})也没接,按下去说一声。M-x、前缀键和宏重放发来的命令到得了这儿:有直接键的由
// context-commands.ts 替用户把那一记键按下去,没有的(⌥M x 那一组)走登记的那个执行者(attach 里)。
// 只管正文。表格的格子和代码块各是一个独立的编辑器,那里头不归这儿。
//
// 要按偏移算的(按词走、按词剪、大小写)先把正文摊平成一串字再算,见 mdx-flat-text.ts ——
// 用的是输入框那几份规则,「一个词」只有 emacs/word.ts 的 wordEdge 一个定义。
//
// ── 为什么用 `realmPlugin` + `createRootEditorSubscription$`,不直接挂 DOM 监听 ──
// MDXEditor 的 contentEditable 由 Lexical 管着自己的 DOM 协调(reconciliation),照抄
// textarea 那套直接 `replaceIn` 操作 `.tv-mdx-body` 的 DOM 节点,会和 Lexical 自己的 diff
// 打架(它下一帧按内部状态重新渲染,手改的字会被覆盖或者让内部状态和屏幕对不上)。
// 必须走 Lexical 自己的选区 API(`$getSelection`/`RangeSelection`)——`@lexical/rich-text`
// 自己实现 backspace 那些命令,内部调的也是 `removeText` 这几个方法。
//
// 剪到哪儿为止也自己算,不问浏览器。⚠️ 别用 `RangeSelection.modify('extend', …)` 去探:它转手调的
// 是浏览器原生的 `Selection.modify`,动的是屏幕上那份**真选区**,Lexical 记的和屏幕上的当场就对
// 不上;词界也跟着系统走(中文会按词典拆开)。
// `createRootEditorSubscription$` 是 MDXEditor 核心插件留的口子,专给外部代码挂
// `rootEditor.registerCommand(...)`,别的插件(比如 core 里那段现在注掉的选区修复)也是
// 走这条口子。

import {
  $createRangeSelectionFromDom,
  $getSelection,
  $isRangeSelection,
  $setSelection,
  CAN_REDO_COMMAND,
  CAN_UNDO_COMMAND,
  COMMAND_PRIORITY_HIGH,
  KEY_DOWN_COMMAND,
  REDO_COMMAND,
  UNDO_COMMAND,
  type LexicalEditor,
  type RangeSelection
} from 'lexical'
import { createRootEditorSubscription$, realmPlugin } from '@mdxeditor/editor'
import { isEmacsKillAction, LINE_ACTIONS } from '../../../shared/store'
import { CANCEL_LEVEL, registerCancel } from '../cancel-stack'
import { message } from '../echo'
import { emacsCommandFor, timesFor, type EmacsAction } from '../emacs-keys'
import { type Arg, type Given, NO_ARG } from '../emacs/prefix-arg'
import { codeStart, lineStart } from '../emacs/text-lines'
import { wordEdge } from '../emacs/word'
import {
  appendNextKill,
  AT_INDENT,
  canYankPop,
  copyRest,
  copyText,
  killText,
  landed,
  noteOtherCommand,
  nothingPicked,
  nothingToKill,
  pickForYank,
  pickFromRing,
  readForYank,
  rotateYank,
  yankedInFront,
  yankHead,
  yankPending,
  yankPopStreak,
  type Spot
} from '../kill-ring'
import { commandFocus, registerLocalRunner } from '../local-command'
import { crossMark, EXTEND_WHEN_MARKED, isBoundary } from '../point'
import { sayNoRoom } from '../prefix-arg'
import { quoteNext } from '../quoted-insert'
import { editPatch } from '../text-edit'
import { $runCounted, $takeArg } from './mdx-arg'
import { $flattenText, $offsetOf, $removeRange, $rewrite, $select, $setOffset, type FlatText } from './mdx-flat-text'
import { $runMdxText, isMdxText, sayNotHere } from './mdx-text-ops'

/** 一个编辑器自己的那点状态。 */
interface State {
  /** ⌃⎵ 放下的 mark,摊平之后的偏移。正文一改就作废(emacs 也是),所以不用跟着字挪。 */
  mark: number | null
  /** 历史里还有没有东西,历史插件变一次报一次。 */
  canUndo: boolean
  canRedo: boolean
}

/** 此刻的现场:光标在哪儿、正文是什么(见 kill-ring.ts 的 Spot)。 */
function $spot(editor: LexicalEditor): Spot {
  const flat = $flattenText()
  const selection = $getSelection()
  const at = $isRangeSelection(selection) ? [selection.anchor, selection.focus].map((p) => $offsetOf(flat, p)) : []
  return { on: editor, look: `${at.join()}\n${flat.text}` }
}

/**
 * 剪掉 `[from, to)` 进环。
 *
 * ⚠️ 往回剪的(`back`)要拼到环头的**前面**,不然连着剪两个词(先剪掉"world"再剪掉"hello")会在环里
 * 拼成"worldhello"这种倒序。输入框(`runKillCommand`)和代码编辑器(emacs-kill.ts 的 `killFrom`)
 * 也是这么传的,三处要一致。
 */
function $cut(
  editor: LexicalEditor,
  selection: RangeSelection,
  flat: FlatText,
  [from, to]: readonly [number, number],
  back: boolean,
  text = flat.text.slice(from, to)
): void {
  killText(text, back ? 'start' : 'end', $spot(editor))
  $removeRange(flat, selection, from, to)
  // 只选中了一张图:删掉了,但没有字进环,后面的不能接着它拼。
  if (text) landed('kill', $spot(editor))
  else noteOtherCommand()
}

/** 光标到这一行末尾,行尾在第几个。软换行也算一行的头尾,和输入框一样。 */
function lineEnd(flat: FlatText, at: number): number {
  const nl = flat.text.indexOf('\n', at)
  return nl < 0 ? flat.text.length : nl
}

/** 没选中时的 ⌃K:剪到行尾;已经在行尾就剪掉那个换行,连按能一行一行往下吃。 */
function $killLine(editor: LexicalEditor, selection: RangeSelection, flat: FlatText, at: number): void {
  const end = lineEnd(flat, at)
  const to = end === at ? Math.min(at + 1, flat.text.length) : end
  if (at === to) return nothingToKill()
  // `<= to`:在行尾、下一行打头就是分隔线这类东西的,那个换行也删不掉。
  if (flat.holes.some((h) => h >= at && h <= to)) return message('后面有图片这类整块的内容,剪不过去')
  $cut(editor, selection, flat, [at, to], false)
}

/** ⌥M x l k:从光标往回剪到这一行的第一个字。 */
function $killToStart(editor: LexicalEditor, selection: RangeSelection, flat: FlatText, at: number): void {
  const start = codeStart(flat.text, lineStart(flat.text, at, 0))
  if (start === at) return message(AT_INDENT)
  const [from, to] = [Math.min(start, at), Math.max(start, at)]
  if (flat.holes.some((h) => h >= from && h < to)) return message('前面有图片这类整块的内容,剪不过去')
  $cut(editor, selection, flat, [from, to], false)
}

/** ⌥D / ⌥⌫ / 没选中时的 ⌃W:剪掉的就是 ⌥F / ⌥B 会走过的那段。 */
function $killWord(editor: LexicalEditor, selection: RangeSelection, flat: FlatText, at: number, back: boolean): void {
  const edge = wordEdge(flat.text, at, back ? 'backward' : 'forward')
  const [from, to] = back ? [edge, at] : [at, edge]
  const where = back ? '前面' : '后面'
  if (from === to) return message(`${where}没有词了`)
  if (flat.holes.some((h) => h >= from && h < to)) return message(`${where}是图片或表格这类整块的内容,按词剪不过去`)
  $cut(editor, selection, flat, [from, to], back)
}

/** `⌃Q`:在光标处插 `n` 个 `ch`,选着的字留着(emacs 也不删)。 */
function $insertQuoted(ch: string, n: number): void {
  const selection = $getSelection()
  if (!$isRangeSelection(selection)) return message('光标不在备注里了,没有插')
  const flat = $flattenText()
  $select(flat, selection, $offsetOf(flat, selection.focus))
  if (ch === '\n') for (let i = 0; i < n; i++) selection.insertLineBreak()
  else selection.insertText(ch.repeat(n))
}

function askQuoted(editor: LexicalEditor, arg: Arg): void {
  quoteNext(arg, 'field', (ch) => editor.update(() => $insertQuoted(ch, arg.n)))
}

/** 粘进去(有选中就换掉),记成一次粘贴 —— 后面的 ⌥Y 接得上。`front` = 光标留在粘进去那段的前面(光一个 ⌃U)。 */
function $paste(editor: LexicalEditor, selection: RangeSelection, text: string, front: boolean): void {
  selection.insertText(text)
  if (front) {
    const flat = $flattenText()
    $select(flat, selection, $offsetOf(flat, selection.focus) - text.length)
  }
  landed('yank', $spot(editor))
}

/** `⌃Y`。异步:先读一次系统剪贴板(见 kill-ring.ts 的 `readForYank` 文件头那段)。 */
function yank(editor: LexicalEditor, arg = NO_ARG): void {
  yankPending(
    readForYank(arg).then((text) => {
      if (!text) return
      // 这一刻已经出了 KEY_DOWN_COMMAND 那个同步的命令派发窗口,必须自己开一次 `editor.update`
      // 才能碰选区/写内容 —— 同步那半边(⌃K 那些)是在 Lexical 自己派发命令时
      // 触发的,天然就在一个活跃的编辑周期里,不需要这一层。
      editor.update(() => {
        const selection = $getSelection()
        if ($isRangeSelection(selection)) $paste(editor, selection, text, arg.bare)
      })
    })
  )
}

/** `⌥Y` 没跟在 `⌃Y` 后面:打开粘贴列表,选中的插到光标处。不算 ⌃Y:再按 ⌥Y 还是打开列表。 */
async function yankFromList(editor: LexicalEditor): Promise<void> {
  const text = await pickForYank()
  editor.focus() // 焦点被底栏借走了
  if (text === null) return
  editor.update(() => {
    const selection = $getSelection()
    if ($isRangeSelection(selection)) selection.insertText(text)
  })
}

/** `⌥Y`:光标就在刚粘完那段的一头,数 `prev` 那么长,整段换成现在的环头。 */
function swapYanked(editor: LexicalEditor, prev: string): void {
  editor.update(() => {
    const selection = $getSelection()
    if (!$isRangeSelection(selection)) return
    const flat = $flattenText()
    const front = yankedInFront()
    $setOffset(flat, selection.anchor, Math.max(0, $offsetOf(flat, selection.focus) + (front ? prev.length : -prev.length)))
    $paste(editor, selection, yankHead(), front)
  })
}

/** `a` 到 `b` 这几行里、或者紧挨着它们的上下一行,有代码块、表格这类整块的东西。只拿光标上下走会走进去。 */
function besideHole(flat: FlatText, a: number, b: number): boolean {
  const [from, to] = [Math.min(a, b), Math.max(a, b)]
  const gap = (h: number): string => (h < from ? flat.text.slice(h, from) : flat.text.slice(to, h))
  return flat.holes.some((h) => gap(h).split('\n').length <= 2)
}

/** 没放 mark、带着数字时的一行:平时归浏览器走,带了数字得自己走。 */
function $moveLine(editor: LexicalEditor, cmd: EmacsAction): boolean {
  const dom = window.getSelection()
  if (typeof dom?.modify !== 'function') return false
  dom.modify('move', cmd === 'next-line' ? 'forward' : 'backward', 'line')
  const next = $createRangeSelectionFromDom(dom, editor)
  if (next) $setSelection(next)
  return !!next
}

/**
 * 放了 mark 之后的 ⌃F ⌃B ⌃N ⌃P ⌃A ⌃E:把选区往那边拉一步。
 *
 * ⚠️ 直接动浏览器的选区,不走 `RangeSelection.modify`:它按「行」走到段尾会直接跳到下一段开头,
 * ⌃E 在行尾连按就一段段往下掉。拉完立刻读回来,不等浏览器那记异步的 `selectionchange`,
 * 不然紧跟着的 ⌃W 看到的还是旧选区。
 */
function extendFromMark(editor: LexicalEditor, flat: FlatText, mark: number, cmd: EmacsAction): boolean {
  const step = (EXTEND_WHEN_MARKED as Partial<Record<EmacsAction, readonly ['forward' | 'backward', string]>>)[cmd]
  const dom = window.getSelection()
  if (!step || typeof dom?.modify !== 'function') return false
  const [dir, unit] = step
  // 到边界的不能选着走(见 isBoundary)。锚点在哪儿不用管,下面会接回 mark。
  if (isBoundary(unit)) dom.collapse(dom.focusNode, dom.focusOffset)
  const at = (): number | null => {
    const now = $createRangeSelectionFromDom(dom, editor)
    return now && $offsetOf(flat, now.focus)
  }
  const [from, lit] = [at(), !dom.isCollapsed]
  dom.modify(isBoundary(unit) ? 'move' : 'extend', dir, unit)
  if (unit === 'line' && lit && dom.isCollapsed && from !== null && !besideHole(flat, from, mark)) {
    const [node, off] = [dom.focusNode, dom.focusOffset]
    crossMark(dir, {
      go: (way) => dom.modify('move', way, 'line'),
      home: () => at() === from,
      edge: () => [0, flat.text.length].includes(at() ?? -1),
      stay: () => dom.collapse(node, off)
    })
  }
  const next = $createRangeSelectionFromDom(dom, editor)
  if (!next) return true
  // 用鼠标点到别处之后,区域是「mark → 新落点」。只在没对准时才摆:摆一次,浏览器记着的上下移动
  // 目标列就没了(同 point.ts 的 extendFromMark)。
  if ($offsetOf(flat, next.anchor) !== mark) $setOffset(flat, next.anchor, mark)
  $setSelection(next)
  return true
}

/** ⌃G / Esc / 原地再按一次 ⌃⎵:撤掉 mark,光标留在原处。 */
function $clearMark(state: State): void {
  state.mark = null
  const selection = $getSelection()
  if (!$isRangeSelection(selection)) return
  const flat = $flattenText()
  $select(flat, selection, $offsetOf(flat, selection.focus))
}

/**
 * 这一记该从哪儿算起。光标归浏览器自己挪的那些(⌃A、方向键、鼠标、⇧ 拉选区),编辑器要等到异步的
 * `selectionchange` 才知道;界面卡一下、几记键排着队进来时,紧跟着的 ⌥D ⌃W 就会按旧位置剪。
 * 所以先从浏览器读一遍,同 Lexical 自己处理 `beforeinput` 的做法。位置没变就留着原来那份,
 * 上面带着「接下来打的字加粗」这类状态。
 */
function $liveSelection(editor: LexicalEditor): RangeSelection | null {
  const known = $getSelection()
  if (!$isRangeSelection(known)) return null
  const live = $createRangeSelectionFromDom(window.getSelection(), editor)
  if (!live || (live.anchor.is(known.anchor) && live.focus.is(known.focus))) return known
  $setSelection(live)
  return live
}

/**
 * 输入框里有、这儿没做的。浏览器也不认得它们,那一记的字形又会被 alt-glyph-guard 吞掉 ——
 * 不说一声的话,按下去什么都看不见。
 */
const NOT_HERE: ReadonlySet<EmacsAction> = new Set<EmacsAction>([
  'forward-sentence',
  'backward-sentence',
  'forward-sexp',
  'backward-sexp',
  'forward-list',
  'backward-list',
  'backward-up-list',
  'down-list',
  'mark-sexp',
  'kill-sexp',
  'kill-sentence',
  'zap-to-char',
  'mark-paragraph',
  'goto-match-paren',
  'dabbrev-expand',
  'delete-indentation',
  'delete-horizontal-space',
  'just-one-space',
  'unfill-paragraph',
  'transpose-sexps',
  'transpose-sentences',
  'transpose-paragraphs',
  'move-to-window-line-top-bottom',
  ...LINE_ACTIONS
])

/** 带着数字的一条。返回同 {@link $run}。 */
function $runWithArg(editor: LexicalEditor, state: State, cmd: EmacsAction, arg: Arg): boolean {
  const { cmd: id, times } = timesFor(cmd, arg)
  if (id === 'undo' || id === 'redo') {
    if (times === 0) sayNoRoom(arg)
    for (let i = 0; i < times && (i === 0 || state[id === 'undo' ? 'canUndo' : 'canRedo']); i++) $run(editor, state, id)
    return true
  }
  if (cmd === 'set-mark') {
    message('待办备注里不记走过的标记,跳不回去')
    return true
  }
  if (cmd === 'quoted-insert') {
    noteOtherCommand()
    askQuoted(editor, arg)
    return true
  }
  const selection = $liveSelection(editor)
  if (!selection) return false
  // 带着数字的 ⌃D 也是剪,接得上前面那一剪。
  if (!isEmacsKillAction(cmd) && cmd !== 'delete-char') noteOtherCommand()
  const flat = $flattenText()
  const { mark } = state
  const done = $runCounted(cmd, arg, {
    flat,
    selection,
    mark,
    cut: (from, to, back) => {
      if (flat.holes.some((h) => h >= from && h < to)) message('中间有图片或表格这类整块的内容,剪不过去')
      else $cut(editor, selection, flat, [from, to], back)
    },
    yank: (a) => yank(editor, a),
    line: (way) => (mark === null ? $moveLine(editor, way) : extendFromMark(editor, flat, mark, way))
  })
  return done ?? $run(editor, state, cmd)
}

/** 跑一条。返回有没有接住 —— 没接住的那一记原样落回浏览器。 */
function $run(editor: LexicalEditor, state: State, cmd: EmacsAction, given: Given = null): boolean {
  // 自己不接的(⌃F、⌃N……)也要断掉追加链 —— 不断的话"⌃K 剪一行、⌃N 挪一行、⌃K 再剪"会接成一条。
  if (!isEmacsKillAction(cmd)) noteOtherCommand()
  if (cmd === 'undo') {
    if (state.canUndo) editor.dispatchCommand(UNDO_COMMAND, undefined)
    else message('没有可以撤销的改动了')
    return true
  }
  if (cmd === 'redo') {
    if (state.canRedo) editor.dispatchCommand(REDO_COMMAND, undefined)
    else message('没有可以重做的改动了')
    return true
  }
  const selection = $liveSelection(editor)
  if (!selection) return false
  const flat = $flattenText()
  const anchor = $offsetOf(flat, selection.anchor)
  const focus = $offsetOf(flat, selection.focus)
  const from = Math.min(anchor, focus)
  const to = Math.max(anchor, focus)
  if (isMdxText(cmd)) {
    $runMdxText(editor, selection, flat, { at: focus, mark: anchor }, cmd, given)
    return true
  }
  switch (cmd) {
    // 有选中时 ⌃K 剪的也是选中那段。
    case 'kill-line':
    case 'kill-region':
      if (from !== to) $cut(editor, selection, flat, [from, to], focus < anchor, selection.getTextContent())
      else if (cmd === 'kill-line') $killLine(editor, selection, flat, focus)
      else if (state.mark === focus) {
        $clearMark(state)
        nothingPicked()
      } else $killWord(editor, selection, flat, focus, true)
      return true
    case 'kill-word':
    case 'backward-kill-word':
      $killWord(editor, selection, flat, focus, cmd === 'backward-kill-word')
      return true
    case 'kill-back-to-indentation':
      $killToStart(editor, selection, flat, focus)
      return true
    // 复制不动内容,只把选中态收起来(emacs 的 M-w 之后 mark 就不再活跃了)。
    case 'kill-ring-save':
      if (from !== to) copyText(selection.getTextContent(), $spot(editor), focus < anchor ? 'start' : 'end')
      else {
        const rest = flat.text.slice(focus, lineEnd(flat, focus)).split('')
        copyRest(rest.filter((_, i) => !flat.holes.includes(focus + i)).join(''), $spot(editor))
      }
      $clearMark(state)
      return true
    case 'append-next-kill':
      appendNextKill($spot(editor))
      return true
    case 'yank':
      yank(editor)
      return true
    // 紧接着 yank / yank-pop 是换一条:前两记盲翻,第三记摆出整个环来选(见 kill-ring.ts 的 popStreak)。
    case 'yank-pop': {
      const spot = $spot(editor)
      const swap = (prev: string): void => swapYanked(editor, prev)
      if (!canYankPop(spot)) yankPending(yankFromList(editor))
      else if (yankPopStreak() >= 2) void pickFromRing(() => editor.focus(), swap)
      else swap(rotateYank(spot)!)
      return true
    }
    case 'set-mark':
      // 走过几步再按是从新位置重新选起,原地再按才是不选了(同 point.ts)。
      if (state.mark === focus) $clearMark(state)
      else {
        state.mark = focus
        $select(flat, selection, focus)
      }
      return true
    case 'forward-word':
    case 'backward-word': {
      const at = state.mark === null ? from : focus
      const edge = wordEdge(flat.text, at, cmd === 'forward-word' ? 'forward' : 'backward')
      $select(flat, selection, state.mark ?? edge, edge)
      return true
    }
    case 'upcase-word':
    case 'downcase-word':
    case 'capitalize-word': {
      const patch = editPatch(flat.text, from, to, cmd, focus)
      if (patch) $rewrite(flat, selection, patch)
      else message('后面没有词了')
      return true
    }
    // Lexical 自己也认 ⌃O(只在 mac 上),先接走才不会开两行。选着的字留着(emacs 也不删)。
    case 'open-line':
      $select(flat, selection, focus)
      selection.insertLineBreak(true)
      return true
    case 'quoted-insert':
      askQuoted(editor, NO_ARG)
      return true
    default:
      if (NOT_HERE.has(cmd)) sayNotHere(cmd)
      return state.mark !== null && extendFromMark(editor, flat, state.mark, cmd)
  }
}

/**
 * 这一记按键归不归这儿?处理了就 `preventDefault` + `stopPropagation`
 * (同 Monaco 那份 `attachEmacsKeys` 的收尾),返回 Lexical 命令总线要的"有没有处理"。
 *
 * `emacsCommandFor(event, 'composer')`——把 MDXEditor 当成 `composer` 那一层来查表,
 * 不是因为它真的是那块面板(它挂在 `tasks` 布局里),而是"这一记键此刻该被当成哪一类
 * 地方"是调用处的事实,同 Monaco 的 `editor` 字面量一个道理(见 editor/emacs-keys.ts
 * 文件头)。`composer`/`editor` 在 layers.ts 里都是 `text-edit` 的孩子,这几族两边
 * 登记的层集完全一样,选哪个字面量不影响结果。
 */
function handleKeyDown(editor: LexicalEditor, state: State, event: KeyboardEvent): boolean {
  const cmd = emacsCommandFor(event, 'composer')
  const arg = $takeArg(event, cmd)
  const took = arg === true || (arg ? $runWithArg(editor, state, ...arg) : !!cmd && $run(editor, state, cmd))
  if (!took) return false
  event.preventDefault()
  event.stopPropagation()
  return true
}

function attach(editor: LexicalEditor): () => void {
  const state: State = { mark: null, canUndo: false, canRedo: false }
  // 表格的格子也是编辑器,它们的命令会冒到正文这儿来,而格子的历史是自己的。
  const track = (key: 'canUndo' | 'canRedo') => (can: boolean, from: LexicalEditor) => {
    if (from === editor) state[key] = can
    return false
  }
  let offRunner = (): void => {}
  const offs = [
    editor.registerCommand(
      KEY_DOWN_COMMAND,
      (event, from) => from === editor && handleKeyDown(editor, state, event),
      COMMAND_PRIORITY_HIGH
    ),
    editor.registerRootListener((root) => {
      offRunner()
      offRunner = root
        ? registerLocalRunner(root, {
            run: (id, given) => {
              // 表格的格子、代码块也在这块里头,光标在它们那儿时不归这儿。
              if (commandFocus() !== root) return 'unknown'
              if (!isMdxText(id) && id !== 'kill-back-to-indentation' && !NOT_HERE.has(id as EmacsAction)) return 'unknown'
              editor.update(() => void $run(editor, state, id as EmacsAction, given), { discrete: true })
              return 'done'
            }
          })
        : () => {}
    }),
    editor.registerCommand(CAN_UNDO_COMMAND, track('canUndo'), COMMAND_PRIORITY_HIGH),
    editor.registerCommand(CAN_REDO_COMMAND, track('canRedo'), COMMAND_PRIORITY_HIGH),
    editor.registerUpdateListener(({ dirtyElements, dirtyLeaves }) => {
      if (dirtyElements.size || dirtyLeaves.size) state.mark = null
    }),
    // 和输入框同一档(emacs-field-fallback.ts):⌃G / Esc 先撤手上的选中态,再轮到待办详情那一层。
    registerCancel(CANCEL_LEVEL.INLINE + 1, () => {
      if (state.mark === null || !editor.getRootElement()?.contains(document.activeElement)) return false
      editor.update(() => $clearMark(state))
      return true
    })
  ]
  return () => {
    offs.forEach((off) => off())
    offRunner()
  }
}

/** 挂到 MDXEditor 的 `plugins` 数组里:`plugins={[..., mdxEmacsKillPlugin(), ...]}`。 */
export const mdxEmacsKillPlugin = realmPlugin({
  init(realm) {
    realm.pub(createRootEditorSubscription$, attach)
  }
})
