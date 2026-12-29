// @vitest-environment jsdom
//
// 把光标处的字符串拿到单独的框里改(⌥M x e,./string-edit.tsx)。认引号和转义在 string-literal.test.ts;
// 这儿管的是:从哪份正文里拿、放回去落在哪儿、放不回去时字不能丢。

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentMessage, resetEcho } from './echo'
import { registerLocalRunner, type LocalPlace, type TextHandle } from './local-command'

Object.assign(window, {
  api: {
    platform: 'darwin',
    clipboard: { writeText: vi.fn(), readText: async () => '' },
    shortcuts: { noteLocalCommand: vi.fn(), onRepeat: vi.fn(), onLeader: vi.fn(), setActiveLayers: vi.fn() }
  }
})
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { putStringBack, stringAtPoint, StringEditor } = await import('./string-edit')
const { fireCancel } = await import('./cancel-stack')
const { runContextCommand } = await import('./context-commands')
const { computeUndo } = await import('./undo-ring')
const { ringSnapshot, resetKillRing } = await import('./kill-ring')

let root: Root
const closed = vi.fn()

/** 光标放在 `|` 那儿。 */
function field(marked: string): HTMLTextAreaElement {
  document.body.innerHTML = '<div data-focus-region="composer"><textarea id="box"></textarea></div><div id="app"></div>'
  const el = document.querySelector<HTMLTextAreaElement>('#box')!
  const i = marked.indexOf('|')
  el.value = marked.replace('|', '')
  el.focus()
  el.setSelectionRange(i, i)
  root = createRoot(document.getElementById('app')!)
  return el
}

/** 打开那个框。 */
function open(): HTMLTextAreaElement {
  const edit = stringAtPoint()
  if (typeof edit === 'string') throw new Error(edit)
  const close = (): void => (closed(), act(() => root.render(null)))
  act(() => root.render(<StringEditor edit={edit} onClose={close} />))
  return document.querySelector<HTMLTextAreaElement>('.stred__text')!
}
const type = (box: HTMLTextAreaElement, text: string, caret = text.length): void => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text)
  box.setSelectionRange(caret, caret)
  act(() => void box.dispatchEvent(new Event('input', { bubbles: true })))
}
const key = (box: HTMLElement, init: KeyboardEventInit): void =>
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })))
const why = (): string => document.querySelector('.stred__why')?.textContent ?? ''

beforeEach(() => {
  resetEcho()
  resetKillRing()
  closed.mockClear()
})
afterEach(() => {
  act(() => root?.unmount())
  document.body.innerHTML = ''
})

describe('输入框里的字符串', () => {
  it('★ 摊开给人改,放回去重新转义,光标停在原来那个字上,一次撤销就还原', () => {
    const before = String.raw`curl -d "{\"a\": |1}" /x`
    const el = field(before)
    const box = open()
    expect(box.value).toBe('{"a": 1}')
    expect(document.activeElement).toBe(box)
    expect(box.selectionStart).toBe(6)

    type(box, '{"a": "z"}', 8)
    key(box, { key: 'Enter', metaKey: true })
    expect(el.value).toBe(String.raw`curl -d "{\"a\": \"z\"}" /x`)
    expect(el.value.slice(0, el.selectionStart)).toBe(String.raw`curl -d "{\"a\": \"z`)
    expect(document.activeElement).toBe(el)
    expect(closed).toHaveBeenCalledOnce()

    expect(computeUndo(el)?.value).toBe(before.replace('|', ''))
  })

  it('没改就关:原文一个字都不动', () => {
    const el = field(`"it\\'s o|k"`)
    const input = vi.fn()
    el.addEventListener('input', input)
    key(open(), { key: 'Enter', metaKey: true })
    expect(el.value).toBe(`"it\\'s ok"`)
    expect(input).not.toHaveBeenCalled()
    expect(closed).toHaveBeenCalledOnce()
  })

  it('选字时的那一记回车归输入法', () => {
    const box = (field('"a|"'), open())
    type(box, 'ab')
    key(box, { key: 'Enter', metaKey: true, isComposing: true })
    expect(closed).not.toHaveBeenCalled()
  })

  it('★ ⌃C ⌃C 放回去,⌃C ⌃K 不要了 —— 走的是「doc」那一层已有的那两条', async () => {
    const el = field('"a|"')
    type(open(), 'b')
    await act(async () => void (await runContextCommand('send')))
    expect(el.value).toBe('"b"')

    type(open(), 'c')
    await act(async () => void (await runContextCommand('cancel')))
    expect(el.value).toBe('"b"')
    expect(closed).toHaveBeenCalledTimes(2)
  })
})

describe('字不能丢', () => {
  it('★ 不要了,可是已经改过:进剪切历史,说一声', () => {
    const el = field('"a|"')
    type(open(), '改了半天')
    act(() => void fireCancel())
    expect(el.value).toBe('"a"')
    expect(ringSnapshot().entries[0]).toBe('改了半天')
    expect(currentMessage()).toContain('⌃Y')
  })

  it('没改过就静静地关', () => {
    field('"a|"')
    open()
    act(() => void fireCancel())
    expect(closed).toHaveBeenCalledOnce()
    expect(currentMessage()).toBe('')
  })

  it('★ 原来那段在别处改过了:不往上盖,框留着,说清为什么', () => {
    const el = field('x "a|" y')
    const box = open()
    type(box, 'b')
    el.value = 'xx "a" y'
    key(box, { key: 'Enter', metaKey: true })
    expect(el.value).toBe('xx "a" y')
    expect(why()).toContain('别处改过')
    expect(closed).not.toHaveBeenCalled()
    expect(box.value).toBe('b')
  })

  it('那个输入框已经没了:同上', () => {
    const el = field('"a|"')
    const box = open()
    type(box, 'b')
    el.remove()
    key(box, { key: 'Enter', metaKey: true })
    expect(why()).toContain('别处改过')
  })

  it('★ ⌘S:先放回去;放不回去就别接着存', () => {
    const el = field('"a|"')
    type(open(), 'b')
    let ok = false
    act(() => void (ok = putStringBack()))
    expect(ok).toBe(true)
    expect(el.value).toBe('"b"')
    expect(putStringBack(), '框已经关了').toBe(true)

    type(open(), 'c')
    el.value = '别的'
    act(() => void (ok = putStringBack()))
    expect(ok).toBe(false)
  })
})

describe('代码里的字符串', () => {
  let place: LocalPlace
  let handle: TextHandle
  const code = (path: string, marked: string, over: Partial<TextHandle> = {}): void => {
    const mon = field('|')
    const at = marked.indexOf('|')
    const text = marked.replace('|', '')
    place = { path, line: 1, column: 1, text: '', selection: null }
    registerLocalRunner(mon, { run: () => 'unknown', where: () => place, text: () => handle })
    handle = {
      locked: false, text: () => text, at: () => at, region: () => [at, at], marked: () => false,
      go() {}, land() {}, type: () => null, replace: vi.fn(() => true), ...over
    }
  }

  it('★ 位置从整份正文数起,按扩展名认写法', () => {
    code('src/a.py', 'import re\r\nx = re.compile(r"\\d|+")\r\n')
    const box = open()
    expect(box.value).toBe('\\d+')
    type(box, '\\w+', 0)
    key(box, { key: 'Enter', metaKey: true })
    expect(handle.replace).toHaveBeenCalledWith(27, '"\\d+"', '"\\w+"', 28)
  })

  it('放不下的写法:框留着,说为什么,接着改字那句话就收掉', () => {
    code('a.py', 'r"a|"')
    const box = open()
    type(box, 'say "hi"')
    key(box, { key: 'Enter', metaKey: true })
    expect(why()).toContain('放不下 "')
    expect(handle.replace).not.toHaveBeenCalled()
    type(box, 'say hi')
    expect(why()).toBe('')
  })

  it.each([
    ['只读的', 'a.ts', '"a|"', { locked: true }, '只读'],
    ['不在字符串上', 'a.ts', 'const a| = 1', {}, '没有字符串'],
    ['还原不回去的写法', 'a.ts', '"\\u4f60|"', {}, '\\u']
  ])('做不了要说为什么:%s', (_n, path, marked, over, said) => {
    code(path, marked, over)
    expect(stringAtPoint()).toContain(said)
  })

  it('光标哪份正文都不在', async () => {
    field('|').blur()
    await Promise.resolve()
    expect(stringAtPoint()).toContain('先把光标放到')
  })
})
