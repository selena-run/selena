// @vitest-environment jsdom
//
// 撤销不只有 ⌃/ 一路:⌘Z、浏览器自己起的、「编辑」菜单里点的,撤的得是同一条历史,也不许去改没拿着
// 焦点的框。
//
// ⚠️ 桥必须先立、再动态 import(ui-shared 加载时就读 window.api.platform)。同 emacs-keys.test.ts。
//    `navigator.platform` 也是:备注编辑器和它里面的代码块加载时按它分 ⌘ 还是 Ctrl。

import { act, type JSX } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** 「编辑」菜单点了撤销 / 重做。 */
let menu: (cmd: 'undo' | 'redo') => void = () => {}
const nativeUndo = vi.fn()
const api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') },
  shortcuts: { noteLocalCommand: vi.fn(), onEditUndo: (f: typeof menu) => ((menu = f), () => (menu = () => {})), nativeUndo }
}
;(window as unknown as { api: unknown }).api = api
Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useFieldFallback } = await import('./emacs-field-fallback')
const { useUndoRoutes } = await import('./undo-routes')
const { currentMessage, resetEcho } = await import('./echo')
const { codeBlockPlugin, codeMirrorPlugin, MDXEditor, tablePlugin } = await import('@mdxeditor/editor')
const { mdxEmacsKillPlugin } = await import('./editor/mdx-emacs-kill')
const { EditorView } = await import('@codemirror/view')
const { $getRoot } = await import('lexical')

let root: Root

function Page(): JSX.Element {
  useFieldFallback()
  useUndoRoutes()
  return (
    <>
      <textarea className="f" defaultValue="hello world" />
      <textarea className="g" defaultValue="别的标签的草稿" />
      <input className="pw" type="password" defaultValue="secret" />
      <div className="log" tabIndex={-1} />
      <div className="xterm">
        <textarea />
      </div>
      <iframe title="预览" />
    </>
  )
}

const $ = <T extends HTMLElement = HTMLTextAreaElement>(sel: string): T => document.querySelector<T>(sel)!

/** 按一记,回来的是「有人接住了吗」。 */
function press(el: Element, key: string, code: string, mods: KeyboardEventInit): boolean {
  const e = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...mods })
  act(() => void el.dispatchEvent(e))
  return e.defaultPrevented
}
const cmdZ = (el: Element, more: KeyboardEventInit = {}): boolean => press(el, 'z', 'KeyZ', { metaKey: true, ...more })
const undo = (el: Element): boolean => press(el, '/', 'Slash', { ctrlKey: true })
const redo = (el: Element): boolean => press(el, '?', 'Slash', { ctrlKey: true, shiftKey: true })

/** 浏览器要翻它那份历史,下一步改的是 `el`。回来的是「拦下了吗」。 */
function native(el: Element, inputType = 'historyUndo'): boolean {
  const e = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true })
  act(() => void el.dispatchEvent(e))
  return e.defaultPrevented
}

/** 焦点在 `.f`,已经剪掉了 ` world`。 */
let el: HTMLTextAreaElement

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>'
  root = createRoot($('#root'))
  act(() => root.render(<Page />))
  resetEcho()
  nativeUndo.mockClear()
  el = $('.f')
  el.focus()
  el.setSelectionRange(5, 5)
  press(el, 'k', 'KeyK', { ctrlKey: true })
  expect(el.value).toBe('hello')
})
afterEach(() => {
  act(() => root.unmount())
  api.platform = 'darwin'
})

describe('⌘Z', () => {
  it('★ ⌘Z ⌘⇧Z 和 ⌃/ ⌃⇧/ 混着按是一条', () => {
    el.setSelectionRange(0, 0)
    press(el, 'k', 'KeyK', { ctrlKey: true })
    expect(cmdZ(el)).toBe(true)
    expect(el.value).toBe('hello')
    undo(el)
    expect(el.value).toBe('hello world')
    redo(el)
    expect(el.value).toBe('hello')
    expect(cmdZ(el, { shiftKey: true })).toBe(true)
    expect(el.value).toBe('')
    expect(cmdZ(el, { shiftKey: true }), '到头了也接住,不然落到浏览器那份上').toBe(true)
    expect(currentMessage()).toBe('没有可以重做的改动了')
  })

  it('★ 密码框里的 ⌘Z 不接', () => {
    $('.pw').focus()
    expect(cmdZ($('.pw'))).toBe(false)
  })
})

describe('Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y', () => {
  const ctrl = (key: string, more: KeyboardEventInit = {}): boolean =>
    press(el, key, `Key${key.toUpperCase()}`, { ctrlKey: true, ...more })

  it('★ mac 以外也是这一条;别人接了那个键就不抢,组字中不抢', () => {
    api.platform = 'linux'
    act(() => root.unmount())
    root = createRoot($('#root'))
    act(() => root.render(<Page />))
    el = $('.f')
    el.focus()
    el.setSelectionRange(5, 5)
    press(el, 'k', 'KeyK', { ctrlKey: true })
    expect(ctrl('z')).toBe(true)
    expect(el.value).toBe('hello world')
    expect(ctrl('Z', { shiftKey: true })).toBe(true)
    expect(el.value).toBe('hello')
    ctrl('z')
    expect(ctrl('z', { isComposing: true })).toBe(false)
    el.addEventListener('keydown', (e) => e.preventDefault(), { once: true })
    ctrl('y')
    expect(el.value).toBe('hello world')
  })

  it('★ mac 上 ⌃Z 不是撤销', () => {
    expect(ctrl('z')).toBe(false)
    expect(el.value).toBe('hello')
  })
})

// 在真 Electron 里量过(e2e/undo-one-history-probe.mjs):beforeinput 派给**要被改的那个框**,和焦点无关。
describe('浏览器自己要撤', () => {
  it('★ 要改的就是手上这个框', () => {
    expect(native(el)).toBe(true)
    expect(el.value).toBe('hello world')
    expect(native(el, 'historyRedo')).toBe(true)
    expect(el.value).toBe('hello')
    expect(native(el, 'insertText'), '别的改动不碰').toBe(false)
  })

  it('★ 要改的是另一个框:那个不动,撤手上这个', () => {
    expect(native($('.g'))).toBe(true)
    expect([el.value, $('.g').value]).toEqual(['hello world', '别的标签的草稿'])
  })

  it('★ 光标在对话记录、密码框里:谁都不改,说一句', () => {
    for (const at of ['.log', '.pw']) {
      resetEcho()
      $(at).focus()
      expect(native(el)).toBe(true)
      expect([el.value, currentMessage()]).toEqual(['hello', '没有可以撤销的改动了'])
    }
    expect(native($('.pw')), '密码框自己的那几步照旧归浏览器').toBe(false)
  })
})

it('★ 组字中归输入法:哪一路都不撤', () => {
  el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  expect(cmdZ(el, { isComposing: true })).toBe(false)
  expect(native(el)).toBe(true)
  act(() => menu('undo'))
  expect([el.value, nativeUndo.mock.calls.length]).toEqual(['hello', 0])
})

it('★ 菜单:输入框撤我们的;密码框、终端、内嵌页面归浏览器;对话记录里说一句', () => {
  act(() => menu('undo'))
  expect(el.value).toBe('hello world')
  act(() => menu('redo'))
  expect(el.value).toBe('hello')
  expect(nativeUndo).not.toHaveBeenCalled()
  for (const at of ['.pw', '.xterm textarea', 'iframe']) {
    $(at).focus()
    act(() => menu('redo'))
    expect(nativeUndo, at).toHaveBeenCalledWith('redo')
    nativeUndo.mockClear()
  }
  $('.log').focus()
  act(() => menu('undo'))
  expect([el.value, nativeUndo.mock.calls.length]).toEqual(['hello', 0])
  expect(currentMessage()).toMatch(/^「撤销」只在/)
})

it('★ 菜单:备注里的表格格子、代码块撤它们自己的', async () => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  const Note = (): JSX.Element => {
    useUndoRoutes()
    return (
      <MDXEditor
        markdown={'top\n\n| a | b |\n| - | - |\n| c | d |\n\n```text\nx = 1\n```\n'}
        plugins={[
          tablePlugin(),
          codeBlockPlugin(),
          codeMirrorPlugin({ codeBlockLanguages: { text: 'Text' } }),
          mdxEmacsKillPlugin()
        ]}
      />
    )
  }
  act(() => root.render(<Note />))
  await act(() => vi.waitFor(() => expect($('.cm-content')).not.toBeNull()))
  const settle = (): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r))))

  const code = $<HTMLElement>('.cm-content')
  const view = EditorView.findFromDOM(code)!
  code.focus()
  act(() => view.dispatch({ changes: { from: 0, insert: 'ab' }, userEvent: 'input.type' }))
  act(() => menu('undo'))
  expect(view.state.doc.toString()).toBe('x = 1')
  act(() => menu('redo'))
  expect(view.state.doc.toString()).toBe('abx = 1')

  const cell = $<HTMLElement & { __lexicalEditor: import('lexical').LexicalEditor }>('th [contenteditable]')
  act(() => cell.focus())
  await settle()
  act(() => cell.__lexicalEditor.update(() => void $getRoot().selectEnd().insertText('b'), { discrete: true }))
  act(() => menu('undo'))
  await settle()
  expect(cell.textContent).toBe('a')
})
