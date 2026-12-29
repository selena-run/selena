// **多光标**:照用户 Emacs 里的 multiple-cursors(`C->` `C-<` `C-S-c`)。
//
// 不用 Monaco 自己的 `addSelectionToNextFindMatch`:它到了文末会绕回文头接着加,屏幕外多出一个
// 光标也看不出来;「上一处」它又从最后加的那个算起,上下交替着按会跳过去。这儿一律从最下面
// (最上面)那个光标接着找,到头了就说一声。
//
// 主光标始终排在 `getSelections()` 的第一个 —— 别处(杀死环、宏、`moveEach`)认的都是它。

import type * as monacoNs from 'monaco-editor'
import { message } from '../echo'
import { selection } from './emacs-kill'

type Editor = monacoNs.editor.IStandaloneCodeEditor
type Selection = monacoNs.Selection

/** 找整个的词时,什么算隔开(Monaco 的默认值)。 */
const SEPARATORS = '`~!@#$%^&*()-=+[{]}\\|;:\'",.<>/?'

/** Monaco 的 EndOfLinePreference.LF —— 它的查找只认这种换行。 */
const LF = 1

/** 一次最多加这么多个光标,也是 Monaco 自己的上限(`multiCursorLimit`)。 */
const MOST = 10_000

/** 从光标处的词起头的那一段。拿它往后找时只认整个的词;自己选了字起头的,词里的也算。 */
const words = new WeakMap<Editor, Selection>()

/** 没选中就先选光标处的词(有好几个光标就各选各的)。返回要找的字,没有可找的(已经说过了)给 null。 */
function seed(editor: Editor): { text: string; whole: string | null; backward: boolean } | null {
  const model = editor.getModel()
  let sel = editor.getSelection()
  if (!model || !sel) return null
  if (sel.isEmpty()) {
    const wordAt = (at: monacoNs.Position): monacoNs.ISelection | null => {
      const word = model.getWordAtPosition(at)
      return word && selection({ ...at, column: word.startColumn }, { ...at, column: word.endColumn })
    }
    if (!wordAt(sel.getPosition())) {
      message('光标不在词上,先选中要找的字')
      return null
    }
    editor.setSelections((editor.getSelections() ?? []).map((s) => (s.isEmpty() && wordAt(s.getPosition())) || s))
    sel = editor.getSelection()!
    words.set(editor, sel)
  }
  return {
    text: model.getValueInRange(sel, LF),
    whole: words.get(editor)?.equalsSelection(sel) ? SEPARATORS : null,
    // SelectionDirection.RTL:往回选的,新加的光标也停在开头那边,接着移动才走得齐。
    backward: sel.getDirection() === 1
  }
}

const facing = (r: monacoNs.IRange, backward: boolean): monacoNs.ISelection => {
  const [a, b] = [
    { lineNumber: r.startLineNumber, column: r.startColumn },
    { lineNumber: r.endLineNumber, column: r.endColumn }
  ]
  return backward ? selection(b, a) : selection(a, b)
}

/** 主光标下面(上面)的那些光标,最靠外的在前。 */
function beyond(editor: Editor, dir: 1 | -1): Selection[] {
  const [main, ...others] = editor.getSelections() ?? []
  return others
    .filter((s) => main.getPosition().isBefore(s.getPosition()) === dir > 0)
    .sort((a, b) => (a.getPosition().isBefore(b.getPosition()) ? dir : -dir))
}

const drop = (editor: Editor, gone: readonly Selection[]): void =>
  editor.setSelections((editor.getSelections() ?? []).filter((s) => !gone.some((g) => g.equalsSelection(s))))

/**
 * `C->` / `C-<`:下面(上面)`n` 处同样的字也各放一个光标。照 multiple-cursors:负数是去掉最靠外的几个,
 * 0 是跳过最靠外的那个、换成再下一处。
 */
export function addLike(editor: Editor, dir: 1 | -1, n: number): void {
  const added = beyond(editor, dir)
  if (n <= 0 && !added.length) return message(`${dir > 0 ? '下面' : '上面'}没有加上去的光标`)
  if (n < 0) {
    drop(editor, added.slice(0, -n))
    return message(`去掉了,还选着 ${editor.getSelections()?.length ?? 1} 处`)
  }
  const model = editor.getModel()
  const from = seed(editor)
  if (!model || !from) return
  for (let i = 0; i < Math.max(1, n); i++) {
    const sels = editor.getSelections() ?? []
    // 最靠外的那个的外侧那头。
    const edge = sels
      .map((s) => (dir > 0 ? s.getEndPosition() : s.getStartPosition()))
      .reduce((a, b) => ((dir > 0) === a.isBefore(b) ? b : a))
    const hit = dir > 0
      ? model.findNextMatch(from.text, edge, false, true, from.whole, false)
      : model.findPreviousMatch(from.text, edge, false, true, from.whole, false)
    // 到头了它会绕到另一头去找,那不是「下面」。
    if (!hit || (dir > 0 ? hit.range.getStartPosition().isBefore(edge) : edge.isBefore(hit.range.getEndPosition()))) {
      message(`${dir > 0 ? '下面' : '上面'}没有一样的了,一共选上 ${sels.length} 处`)
      return
    }
    editor.setSelections([...sels, facing(hit.range, from.backward)])
    editor.revealRangeInCenterIfOutsideViewport(hit.range)
  }
  if (n === 0) drop(editor, added.slice(0, 1))
}

/** 整份文件里同样的字都放上光标。 */
export function markAll(editor: Editor): void {
  const model = editor.getModel()
  const from = seed(editor)
  const main = editor.getSelection()
  if (!model || !from || !main) return
  const all = model.findMatches(from.text, false, false, true, from.whole, false, MOST).map((m) => m.range)
  const mine = all.findIndex((r) => r.equalsRange(main))
  if (mine > 0) all.unshift(...all.splice(mine, 1))
  if (all.length) editor.setSelections(all.map((r) => facing(r, from.backward)))
  message(all.length < 2 ? '只有这一处' : `${all.length === MOST ? '太多了,只选上了前' : '一共选上'} ${all.length} 处`)
}

/**
 * `C-S-c C-S-c`:选中的每一行各一个光标,都在光标那一列(那一行没那么长就在行尾)。
 * 已经放好了再按一次(肌肉记忆里是连按两下)什么都不改。返回有没有放成。
 */
export function editLines(editor: Editor): boolean {
  const model = editor.getModel()
  const sel = editor.getSelection()
  if (!model || !sel) return false
  const many = editor.getSelections()?.length ?? 1
  if (many > 1) {
    message(`已经有 ${many} 个光标了`)
    return false
  }
  // 选区停在下一行行首的,那一行不算。
  const last = sel.endLineNumber - (sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? 1 : 0)
  if (last === sel.startLineNumber) {
    message(sel.isEmpty() ? '先选中几行,再给每行放一个光标' : '只选中了一行')
    return false
  }
  const at = sel.getPosition()
  const spots = Array.from({ length: last - sel.startLineNumber + 1 }, (_, i) => {
    const lineNumber = sel.startLineNumber + i
    const p = { lineNumber, column: Math.min(at.column, model.getLineMaxColumn(lineNumber)) }
    return selection(p, p)
  })
  // 光标原来在哪头,主光标就在哪头。
  if (at.lineNumber !== sel.startLineNumber) spots.reverse()
  editor.setSelections(spots)
  message(`${spots.length} 行各放了一个光标`)
  return true
}
