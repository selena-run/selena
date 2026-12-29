// 备注编辑器里带着数字参数的那几条:⌃U 5 ⌥F、⌃3 ⌃K、⌃5 x。攒数字的规矩在 prefix-arg.ts。
//
// 带了数字不是「把那一条跑 N 遍」:一回合里改过一次之后,屏幕上的选区要等这一回合完了才跟上,第二遍
// 读到的还是旧位置;而且剪 N 个词该是一条进环。所以都在摊平的那一串字上(mdx-flat-text.ts)一次算到位,
// 只有上下走要问浏览器 —— 软换行的行只有它知道。
//
// `$` 开头 = 只能在 Lexical 的读 / 写回合里调。

import { $getSelection, $isRangeSelection, type RangeSelection } from 'lexical'
import { consumeArgKey, timesFor, type EmacsAction } from '../emacs-keys'
import type { Arg } from '../emacs/prefix-arg'
import { countedEdge, killLineSpan } from '../emacs/text-lines'
import { nextGrapheme, prevGrapheme, wordEdge } from '../emacs/word'
import { composingKey } from '../leader-ime'
import { argPending, pushUniversal, sayNoRoom, takeFullArg } from '../prefix-arg'
import { editPatch, nothingToEdit } from '../text-edit'
import { eventSignature } from '../ui-shared'
import { arrowCommand } from './emacs-keys'
import { $flattenText, $offsetOf, $rewrite, $select, type FlatText } from './mdx-flat-text'

/** 现场,和要由那份执行器自己做的几件事。 */
export interface Counted {
  flat: FlatText
  selection: RangeSelection
  mark: number | null
  /** 剪掉 `[from, to)` 进环;里头有图片这类整块的东西就不剪,自己说。 */
  cut: (from: number, to: number, back: boolean) => void
  yank: (arg: Arg) => void
  /** 按看见的行上下走一行。走不了给 false。 */
  line: (cmd: EmacsAction) => boolean
}

function $insert(text: string): boolean {
  const selection = $getSelection()
  if (!$isRangeSelection(selection)) return false
  selection.insertText(text)
  return true
}

/** 这一记和数字参数有没有关系:正在攒(`true`)、要带着它跑哪一条、没关系(`null`)。 */
export function $takeArg(e: KeyboardEvent, cmd: EmacsAction | null): true | readonly [EmacsAction, Arg] | null {
  if (cmd === 'universal-argument') {
    pushUniversal()
    return true
  }
  if (argPending() && !composingKey(e)) {
    const sig = eventSignature(e)
    if (sig === 'delete') return ['delete-char', takeFullArg()]
    if (sig === 'backspace') {
      const arg = takeFullArg()
      return ['delete-char', { ...arg, n: -arg.n }]
    }
    const id = cmd ?? arrowCommand(e)
    if (id) return [id, takeFullArg()]
  }
  return consumeArgKey(e, 'composer', $insert) || null
}

const chars = (v: string, at: number, dir: 'forward' | 'backward'): number =>
  dir === 'forward' ? nextGrapheme(v, at) : prevGrapheme(v, at)

/** 带着 `given` 跑一条。`null` = 数字对它没有意义,照不带数字的跑。 */
export function $runCounted(pressed: EmacsAction, given: Arg, c: Counted): boolean | null {
  const { cmd, times, arg } = timesFor(pressed, given)
  const { flat, selection, mark } = c
  const text = flat.text
  const at = $offsetOf(flat, selection.focus)
  const go = (to: number): true => {
    $select(flat, selection, mark ?? to, to)
    return true
  }
  /** 走 `n` 步(负数往回),到头就停。 */
  const walk = (step: typeof wordEdge, n: number): number => {
    let to = at
    for (let i = Math.abs(n); i > 0; i--) to = step(text, to, n < 0 ? 'backward' : 'forward')
    return to
  }
  const cutTo = (to: number): true => {
    if (to === at) sayNoRoom(arg)
    else c.cut(Math.min(at, to), Math.max(at, to), to < at)
    return true
  }
  if (times === 0) {
    sayNoRoom(arg)
    return true
  }
  switch (cmd) {
    case 'next-line':
    case 'previous-line':
      for (let i = 0; i < times; i++) if (!c.line(cmd)) break
      return true
    case 'forward-char':
    case 'forward-word':
      return go(walk(cmd === 'forward-char' ? chars : wordEdge, times))
    case 'backward-char':
    case 'backward-word':
      return go(walk(cmd === 'backward-char' ? chars : wordEdge, -times))
    case 'beginning-of-line':
    case 'end-of-line':
      // 0 和没给一样,同输入框(point.ts)。
      return arg.n === 0 ? null : go(countedEdge(text, at, arg.n, cmd === 'end-of-line'))
    case 'kill-line': {
      const span = killLineSpan(text, at, arg)
      return cutTo(span.from < at ? span.from : span.to)
    }
    case 'kill-word':
      return cutTo(walk(wordEdge, arg.n))
    case 'backward-kill-word':
      return cutTo(walk(wordEdge, -arg.n))
    // 选着的时候剪的是选中那段,数字管不着。
    case 'kill-region':
      return selection.isCollapsed() && mark === null ? cutTo(walk(wordEdge, -arg.n)) : null
    case 'delete-char': {
      const patch = editPatch(text, at, at, cmd, at, arg)
      return cutTo(!patch ? at : patch.from < at ? patch.from : patch.to)
    }
    case 'upcase-word':
    case 'downcase-word':
    case 'capitalize-word': {
      const patch = editPatch(text, at, at, cmd, at, arg)
      if (!patch) {
        sayNoRoom(arg)
        return true
      }
      $rewrite(flat, selection, patch)
      if (patch.caret !== undefined) $select($flattenText(), selection, patch.caret)
      return true
    }
    case 'yank':
      c.yank(arg)
      return true
    case 'open-line':
      if (arg.n < 1) nothingToEdit(cmd)
      else $select(flat, selection, at)
      for (let i = 0; i < arg.n; i++) selection.insertLineBreak(true)
      return true
    default:
      return null
  }
}
