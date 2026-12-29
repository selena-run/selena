// 「我在这份代码的哪儿」与「把我放回那儿」—— 跳转环在 Monaco 这一侧的那一半。
// 行列由 local-command.ts 的登记处来问,滚动位置落在 DOM 属性上给 jump-sites.ts 读;
// 两头都接在 monaco-views.tsx 的 CodeEditor 里。
// 「从另一侧滚我」也在这儿:同样是外面派一个 DOM 事件进来。

import type monaco from '../monaco'
import { message } from '../echo'
import { SCROLL_OTHER_EVENT, type ScrollOther } from '../emacs-scroll'
import type { DocGoto } from '../jump-sites'
import { carryPoint } from './editor-mark'

type Editor = ReturnType<typeof monaco.editor.create>

/**
 * 光标算在第几行第几列。**滚出屏幕了就算眼前这一屏里离它最近的那一行** —— 滚轮能把光标甩在
 * 几百行以外,那时「我在哪儿」是眼前这一屏(emacs 里光标从来不出屏,滚屏会带着它走)。
 * 照光标原样记的话,跳走再回来画面会被拽回那个早就没在看的地方。
 *
 * `typeof` 那几下:测试里那份 monaco 替身是个万能 Proxy,回的不是数字。
 */
export function siteCaret(editor: Editor): { line: number; column: number } | null {
  const p = editor.getPosition()
  if (typeof p?.lineNumber !== 'number') return null
  const seen = editor.getVisibleRanges()
  const first = seen[0]?.startLineNumber
  const last = seen[seen.length - 1]?.endLineNumber
  if (typeof first !== 'number' || typeof last !== 'number') return { line: p.lineNumber, column: p.column }
  const line = Math.max(first, Math.min(p.lineNumber, last))
  return { line, column: line === p.lineNumber ? p.column : 1 }
}

/**
 * 落到那儿:**先放光标,再摆滚动**。行列夹到有效范围(文件变短了);摆完光标不在这一屏里
 * (上头插进了一大段,记下的滚动位置已经指着别处)就以光标为准,把它摆到正中。
 */
export function landAt(editor: Editor, d: DocGoto): void {
  const model = editor.getModel()
  const line = d.line && model ? Math.max(1, Math.min(d.line, model.getLineCount())) : 0
  if (line && model) {
    carryPoint(editor, { lineNumber: line, column: Math.max(1, Math.min(d.column ?? 1, model.getLineMaxColumn(line))) })
  }
  if (d.scrollTop !== undefined) editor.setScrollTop(d.scrollTop)
  if (line) {
    const top = editor.getTopForLineNumber(line) - editor.getScrollTop()
    const h = editor.getLineHeightForPosition({ lineNumber: line, column: 1 })
    // 露出一截就算看得见:记的可能正是屏边那半行,为它居中一次画面就跳了。
    // 1 = ScrollType.Immediate:平滑滚动会让人看着画面从旧位置一路滑过来。
    if (top + h <= 0 || top >= editor.getLayoutInfo().height) editor.revealLineInCenter(line, 1)
  }
  if (d.focus) editor.focus()
}

/**
 * 接住「滚另一侧」(emacs-scroll.ts 的 scrollOther 派到宿主上):只滚画面,**光标不动**。
 * 一屏多长同 emacs-keys.ts 的 ⌃V —— 减两行,接得上刚才读到的地方。返回摘掉监听的函数。
 */
export function listenScrollOther(host: HTMLElement, editor: Pick<Editor, 'getScrollTop' | 'setScrollTop' | 'getLayoutInfo' | 'getLineHeightForPosition'>): () => void {
  const on = (e: Event): void => {
    e.preventDefault()
    const { dir, lines } = (e as CustomEvent<ScrollOther>).detail
    const line = editor.getLineHeightForPosition({ lineNumber: 1, column: 1 })
    const top = editor.getScrollTop()
    editor.setScrollTop(top + dir * line * (lines ?? Math.max(1, Math.floor(editor.getLayoutInfo().height / line) - 2)))
    if (editor.getScrollTop() === top) message(dir > 0 ? '另一侧已经到末尾了' : '另一侧已经到开头了')
  }
  host.addEventListener(SCROLL_OTHER_EVENT, on)
  return () => host.removeEventListener(SCROLL_OTHER_EVENT, on)
}
