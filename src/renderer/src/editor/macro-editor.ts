// **代码编辑器里的录宏和放宏。**
//
// 放:把光标、正文、打字包成 TextHandle(local-command.ts),放宏的那头不用知道这儿是 Monaco。
//
// 录:Monaco 的正文不在 DOM 里,输入框那套认法(macro-record.ts)在这儿看不见。打的字它自己有事件;
// 其余没被 emacs 层接走的键,等它做完看结果:字变了记字,光标动了记移动,说不清的当场说录不了。
//
// 选中态(在哪儿、怎么撤)、认方向键这两样由 emacs-keys.ts 递进来:是它引用这儿,倒过来再引会成环。

import type * as monacoNs from 'monaco-editor'
import { macroListening, noteMacroStep, noteMacroText, notInMacro } from '../emacs-keys'
import type { TextHandle } from '../local-command'
import { selection, span } from './emacs-kill'
import type { EmacsPointAction } from '../../../shared/store'
import { editorMarks, pushEditorMark } from './editor-mark'

type Editor = monacoNs.editor.IStandaloneCodeEditor
type Model = monacoNs.editor.ITextModel

/** 全文一步要看两遍,放一千遍时正文多半没变:同一版只取一次。 */
const texts = new WeakMap<Model, { version: number; text: string }>()

function textOf(model: Model): string {
  const version = model.getVersionId()
  const seen = texts.get(model)
  if (seen?.version === version) return seen.text
  const text = model.getValue()
  texts.set(model, { version, text })
  return text
}

const offsetOf = (editor: Editor, model: Model): number => {
  const p = editor.getPosition()
  return p ? model.getOffsetAt(p) : 0
}

export function editorText(editor: Editor, mark: () => monacoNs.Position | null, dropMark: () => void): TextHandle | null {
  const model = editor.getModel()
  if (!model) return null
  const at = (): number => offsetOf(editor, model)
  const place = (to: number): void => {
    const p = model.getPositionAt(to)
    editor.setSelection(selection(mark() ?? p, p))
    editor.revealPositionInCenterIfOutsideViewport(p)
  }
  return {
    locked: !!editor.getRawOptions().readOnly,
    text: () => textOf(model),
    at,
    region: () => {
      const s = editor.getSelection()
      return s ? [model.getOffsetAt(s.getStartPosition()), model.getOffsetAt(s.getEndPosition())] : [at(), at()]
    },
    marked: () => editorMarks(editor).mark !== null,
    go: (to) => {
      dropMark()
      place(to)
    },
    land: (to, selecting) => {
      const from = editor.getPosition()
      if (!selecting) dropMark()
      place(to)
      if (!selecting && from && !editor.getPosition()?.equals(from)) pushEditorMark(editor, from)
    },
    // 走 Monaco 收键盘的那个入口:自动配对、回车缩进和当初打的时候一样。前后各断一次撤销。
    type: (text) => {
      let why: string | null = null
      editor.pushUndoStop()
      for (const part of text.split(/([\b\x7f])/)) {
        if (!part || why) continue
        const version = model.getVersionId()
        if (part === '\b' || part === '\x7f') {
          editor.trigger('keyboard', part === '\b' ? 'deleteLeft' : 'deleteRight', null)
          if (model.getVersionId() === version) why = part === '\b' ? '已经到开头了' : '已经到末尾了'
        } else editor.trigger('keyboard', 'type', { text: part })
      }
      editor.pushUndoStop()
      editor.trigger('emacs', 'hideSuggestWidget', null) // 打字会招来补全框,放宏的时候没人要选
      return why
    },
    replace: (from, was, text, to) => {
      if (editor.getModel() !== model || !textOf(model).startsWith(was, from)) return false
      const range = span(model.getPositionAt(from), model.getPositionAt(from + was.length))
      dropMark()
      editor.pushUndoStop()
      editor.executeEdits('string-edit', [{ range, text, forceMoveMarkers: true }])
      editor.pushUndoStop()
      // 换行进了 CRLF 的文件是两个字。
      place(from + text.slice(0, to - from).replaceAll('\n', model.getEOL()).length)
      return true
    }
  }
}

const CLIPBOARD = ['cut', 'copy', 'paste'] as const

/** 没被接走的一记键按下去之前的样子。 */
interface Before {
  key: KeyboardEvent
  version: number
  sel: monacoNs.Selection
  at: number
}

/** 录这个编辑器里打的字。⚠️ 要在 emacs 层自己的 onKeyDown 之后挂:先让它挑走命令。 */
export function recordEditor(
  editor: Editor,
  arrowCommand: (e: KeyboardEvent) => EmacsPointAction | null
): { dispose: () => void } {
  let before: Before | null = null
  let changes: monacoNs.editor.IModelContentChange[] = []
  /** 组字前主光标该在哪儿(前面各光标选中的字刨掉),以及上屏的那段会把它推几次。 */
  let composing: { from: number; times: number } | null = null

  const settle = (): void => {
    const was = before
    const model = editor.getModel()
    const sel = editor.getSelection()
    if (!was || !model || !sel) return
    const edited = model.getVersionId() !== was.version
    if (!edited && sel.equalsSelection(was.sel)) return // 还没轮到,或者这一记没动正文
    before = null
    const { key: e } = was
    if (!edited) {
      const move = arrowCommand(e)
      if (move) noteMacroStep(move, 1)
      else notInMacro(e.shiftKey ? '用方向键选字' : '这样挪光标')
      return
    }
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey
    if (plain && e.key === 'Backspace') return noteMacroText('\b')
    if (plain && e.key === 'Delete') return noteMacroText('\x7f')
    if (e.metaKey && e.key.toLowerCase() === 'z') return noteMacroStep(e.shiftKey ? 'redo' : 'undo', 1)
    // Tab 缩进、回车选中一条补全:光标前面换掉几个字。
    const [c] = changes
    const end = c && c.rangeOffset + c.rangeLength
    if (changes.length === 1 && was.sel.isEmpty() && end === was.at && offsetOf(editor, model) === c.rangeOffset + c.text.length)
      noteMacroText('\b'.repeat(c.rangeLength) + c.text)
    else notInMacro('这样改字')
  }

  // 查找框是 Monaco 自己的,在里面按了什么这儿看不见。
  const find = editor.getContribution('editor.contrib.findController') as unknown as {
    getState: () => { isRevealed: boolean; onFindReplaceStateChange: (f: (e: { isRevealed: boolean }) => void) => monacoNs.IDisposable }
  } | null
  const box = find?.getState()

  // 公开的类型里没有这一条,运行时有(Monaco 自己的补全框就靠它)。
  const { onDidType } = editor as unknown as { onDidType: (f: (text: string) => void) => monacoNs.IDisposable }
  const subs = [
    ...(box ? [box.onFindReplaceStateChange((e) => void (e.isRevealed && box.isRevealed && notInMacro('查找框里搜的')))] : []),
    editor.onKeyDown(({ browserEvent: key }) => {
      if (!macroListening()) return
      settle()
      before = null
      const model = editor.getModel()
      const sel = editor.getSelection()
      // 组字中的键不算:这儿它的 `isComposing` 恒是 false,得看组字有没有结束(见 leader-ime.ts)。
      if (key.defaultPrevented || composing || !model || !sel) return
      const mine: Before = { key, version: model.getVersionId(), sel, at: offsetOf(editor, model) }
      before = mine
      changes = []
      // 对比视图里键位表挂在更外面那层,下面那道监听先于它。到这儿还没动静就是没做成,
      // 不放掉的话,之后点一下鼠标会被算成这一记键挪的光标。
      setTimeout(() => {
        settle()
        if (before === mine) before = null
      })
    }),
    editor.onDidChangeModelContent((e) => {
      if (before) changes.push(...e.changes)
    }),
    onDidType((text) => {
      if (composing) return // 组字的头一个字母,Monaco 也从这儿报
      before = null
      if (!editor.getRawOptions().readOnly) noteMacroText(text) // 只读的也报,字其实没进去
    }),
    // 组字不算「打字」,Monaco 另有一对事件;只记上屏的结果。
    editor.onDidCompositionStart(() => {
      before = null
      composing = null
      const model = editor.getModel()
      const sel = editor.getSelection()
      if (!model || !sel) return
      const start = sel.getStartPosition()
      const ahead = (editor.getSelections() ?? []).filter((s) => s.getStartPosition().isBefore(start))
      composing = {
        from: ahead.reduce((at, s) => at - model.getValueLengthInRange(s), model.getOffsetAt(start)),
        times: ahead.length + 1
      }
    }),
    editor.onDidCompositionEnd(() => {
      const model = editor.getModel()
      if (model && composing && macroListening()) {
        const end = offsetOf(editor, model)
        noteMacroText(textOf(model).slice(end - (end - composing.from) / composing.times, end))
      }
      composing = null
    })
  ]
  // Monaco 的键位表挂在同一个节点上、比这儿早:轮到这儿时那条命令已经做完了,次序不会和下一记键颠倒。
  const host = editor.getContainerDomNode()
  host.addEventListener('keydown', settle)
  // 剪、复制、粘贴由剪贴板事件记成命令(macro-record.ts),改掉的那些字不再记一遍。
  const forget = (): void => void (before = null)
  for (const type of CLIPBOARD) host.addEventListener(type, forget, true)
  return {
    dispose: () => {
      for (const s of subs) s.dispose()
      host.removeEventListener('keydown', settle)
      for (const type of CLIPBOARD) host.removeEventListener(type, forget, true)
    }
  }
}
