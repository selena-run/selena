// @vitest-environment jsdom
//
// 草稿纸 ⌃S 落定的那一下。面板、滚动、高亮归 e2e/swoop-text-probe.mjs。

import { expect, it, vi } from 'vitest'
import type { TextSurface } from './text-swoop'
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }

const openTextSwoop = vi.hoisted(() => vi.fn<(t: TextSurface) => void>())
vi.mock('./text-swoop', () => ({ openTextSwoop }))

const { hasTextMark, runTextPointCommand } = await import('./point')
const { openScratchSwoop } = await import('./scratch-swoop')

it('放着 mark 去 swoop,落定时收掉:再动一下光标不会拉出一段选区', () => {
  document.body.innerHTML = '<div><textarea></textarea><pre></pre></div>'
  const ta = document.querySelector('textarea')!
  ta.value = 'one\ntwo\nthree four'
  ta.focus()
  ta.setSelectionRange(0, 0)
  runTextPointCommand('set-mark', ta)
  openScratchSwoop(ta, document.querySelector('pre')!, () => {})
  openTextSwoop.mock.calls[0][0].land({ line: 2, col: 0, len: 5 }, 'three four')
  expect([ta.selectionStart, ta.selectionEnd, hasTextMark(ta)]).toEqual([8, 8, false])
  runTextPointCommand('forward-word', ta)
  expect([ta.selectionStart, ta.selectionEnd]).toEqual([13, 13])
})
