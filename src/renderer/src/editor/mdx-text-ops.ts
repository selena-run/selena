// ⌥M x 那一组在待办备注(富文本)里能用的那几条:换命名写法、打乱词、左右挪词、挪选中的字、选中的改大小写。
// 改什么照 emacs/text-ops.ts,同输入框、代码编辑器是一份。
//
// 能用的是哪几条、别的为什么不行,在 shared/store.ts 的 RICH_TEXT_ACTIONS。别的多半在主进程那儿就挡下了
// (说在哪儿能用),漏到这儿的再说一声。

import type { LexicalEditor, RangeSelection } from 'lexical'
import { KEYBIND_SHORT } from '../../../shared/keybinds'
import { isTextAction, RICH_TEXT_ACTIONS, type KeybindAction, type TextAction } from '../../../shared/store'
import { message } from '../echo'
import { toArg, type Given } from '../emacs/prefix-arg'
import { headOf, isPicked, tailOf, written, type Sel, type TextResult } from '../emacs/text-op'
import { isTextEntry, textOp } from '../emacs/text-ops'
import { editPatch, nothingToEdit, swapWords } from '../text-edit'
import { $flattenText, $replaceAll, $select, type FlatText } from './mdx-flat-text'

type RegionCase = 'upcase-region' | 'downcase-region'
type MdxText = TextAction | RegionCase

/** 归这儿管的。做不了的也算:要在这儿把话说出来。 */
export const isMdxText = (id: string): id is MdxText =>
  isTextAction(id) || id === 'upcase-region' || id === 'downcase-region'

export const sayNotHere = (id: KeybindAction): void => message(`待办备注里还不能用「${KEYBIND_SHORT[id]}」`)

/** 上一次换写法写上去的那几段:`foo-bar` 里的减号是我们写的,接着换时整段算一个名字。 */
const inflected = new WeakMap<LexicalEditor, { text: string; ranges: [number, number][] }>()

/** 这样改的话,富文本里哪儿装不下。 */
function wont(flat: FlatText, { cuts }: TextResult): string {
  if (cuts.some(([a, b, text]) => `${text}${flat.text.slice(a, b)}`.includes('\n'))) return '待办备注里只能在同一行里挪'
  const hole = cuts.some(([a, b]) => flat.holes.some((h) => h >= a && h < b))
  return hole ? '这里有图片或表格这类整块的内容,挪不过去' : ''
}

/** 跑一条。只能在 Lexical 的写回合里调。 */
export function $runMdxText(editor: LexicalEditor, selection: RangeSelection, flat: FlatText, sel: Sel, id: MdxText, given: Given): void {
  if (!isTextAction(id)) {
    const patch = editPatch(flat.text, headOf(sel), tailOf(sel), id, sel.at)
    if (!patch) return nothingToEdit(id, isPicked(sel))
    $replaceAll(flat, selection, [[patch.from, patch.to, patch.insert]])
    return $select($flattenText(), selection, patch.caret ?? sel.at)
  }
  if (!RICH_TEXT_ACTIONS.has(id)) {
    sayNotHere(id)
    // 态是主进程先进的,这儿做不了就让它退出来,不然提示面板挂着,接着按什么都没用。
    return window.api.shortcuts.cancelLeader(true)
  }
  if (isTextEntry(id)) return
  const last = inflected.get(editor)
  const env = { tab: 8, stop: 2, tabs: false, lang: '' }
  const r = textOp(flat.text, [sel], id, env, {
    arg: toArg(given),
    swap: swapWords,
    last: last?.text === flat.text ? last.ranges : undefined
  })
  const why = wont(flat, r) || r.say
  if (why) message(why)
  if (why && !r.cuts.length) return
  if (wont(flat, r)) return
  $replaceAll(flat, selection, r.cuts)
  const now = $flattenText()
  const [{ at, mark }] = r.sels
  $select(now, selection, r.keep ? mark : at, at)
  if (id.startsWith('string-inflection')) inflected.set(editor, { text: now.text, ranges: written(r.cuts) })
}
