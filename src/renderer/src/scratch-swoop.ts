// 草稿纸的 ⌃S:在这张纸上 swoop。面板那一半在 text-swoop.ts,这里只有落点。
//
// 纸是两层叠起来的:透明字的 textarea 收键盘,底下那层 `<pre>` 画看得见的字,两层逐字相同
// (scratch.tsx)。textarea 没有焦点时它的选区是不画的,所以命中点亮在 `<pre>` 上,位置也从那儿量;
// textarea 的光标在落定之前一下都不动。

import { clearSwoopHit, paintSwoopRange } from './find-chat'
import { helmPanelTop } from './helm'
import { clearTextMark, landField, scrollByRendered } from './point'
import { fieldPoint } from './text-mark'
import { openTextSwoop, type TextSpan } from './text-swoop'

export function openScratchSwoop(ta: HTMLTextAreaElement, hl: HTMLElement, moved: () => void): void {
  const wrap = ta.parentElement
  if (!wrap) return
  let top = 0
  const lineStart = (line: number): number => {
    let p = 0
    for (let i = 0; i < line; i++) p = ta.value.indexOf('\n', p) + 1
    return p
  }
  const rangeOfSpan = (at: TextSpan): Range | null => {
    const a = lineStart(at.line) + at.col
    return textRange(hl, a, a + at.len)
  }
  const scrollTo = (y: number): void => {
    ta.scrollTop = y
    hl.scrollTop = ta.scrollTop
  }
  const center = (r: Range): void => {
    const box = r.getBoundingClientRect()
    const view = ta.getBoundingClientRect()
    scrollByRendered(ta, box.top - view.top - (view.height - box.height) / 2)
    hl.scrollTop = ta.scrollTop
  }

  openTextSwoop({
    title: () => '草稿纸',
    placeholder: '在这张纸上找',
    jumps: false,
    begin: () => {
      if (!ta.isConnected) return null
      top = ta.scrollTop
      const at = ta.selectionStart
      const before = ta.value.slice(0, at)
      const line = before.split('\n').length - 1
      return {
        lines: ta.value.split('\n'),
        line,
        col: at - (before.lastIndexOf('\n') + 1),
        selected: ta.value.slice(at, ta.selectionEnd)
      }
    },
    preview: (at, stay) => {
      // 纸短的时候面板底下那半截根本滚不上来,所以把纸收到面板顶边为止(Emacs 的窗口也是这样让的)。
      const pad = parseFloat(wrap.style.marginBottom) || 0
      const bottom = wrap.getBoundingClientRect().bottom + pad
      wrap.style.marginBottom = `${Math.max(0, bottom - helmPanelTop())}px`
      const r = rangeOfSpan(at)
      if (!r) return
      paintSwoopRange(r)
      const box = r.getBoundingClientRect()
      const view = ta.getBoundingClientRect()
      if (stay && box.top >= view.top && box.bottom <= view.bottom) return
      center(r)
    },
    land: (at) => {
      clearSwoopHit()
      wrap.style.marginBottom = ''
      const p = lineStart(at.line) + at.col
      const from = fieldPoint(ta)
      ta.focus({ preventScroll: true })
      clearTextMark(ta) // swoop 不接着选(helm-swoop 也是)
      landField(ta, p, from)
      const r = rangeOfSpan(at)
      if (r) center(r)
      moved()
    },
    cancel: () => {
      clearSwoopHit()
      wrap.style.marginBottom = ''
      scrollTo(top)
    }
  })
}

/** `root` 的 textContent 里 `[a, b)` 那一段。 */
function textRange(root: HTMLElement, a: number, b: number): Range | null {
  const range = document.createRange()
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let seen = 0
  let open = false
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const len = (n as Text).data.length
    if (!open && a < seen + len) {
      range.setStart(n, a - seen)
      open = true
    }
    if (open && b <= seen + len) {
      range.setEnd(n, b - seen)
      return range
    }
    seen += len
  }
  return null
}
