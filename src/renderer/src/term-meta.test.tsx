// @vitest-environment jsdom
//
// 终端里的 ⌥ 当 Meta 用(term-meta.ts)。跑的是真 xterm:在它那个隐藏输入框上按一记,
// 看最后写进 pty 的是什么 —— 只断言「选项设上了」挡不住 xterm 换版本后换了读法。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// xterm 在模块加载时就认平台,得赶在 import 之前。它见到 `process.title` 就当自己在 node 里、
// 不看 navigator —— 而那样量出来的不是 mac 的行为(⌥B 不开设置也会发 ESC b)。
Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })
const title = Object.getOwnPropertyDescriptor(process, 'title')!
delete (process as { title?: string }).title
await import('@xterm/xterm')
Object.defineProperty(process, 'title', title)
const write = vi.fn()
const off = (): void => {}
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { readText: vi.fn(async () => '') },
  terminal: { write, onData: () => off, onExit: () => off, start: vi.fn(), resize: vi.fn(), kill: vi.fn() }
}
window.matchMedia = ((q: string) => ({
  matches: false,
  media: q,
  addEventListener: off,
  removeEventListener: off,
  addListener: off,
  removeListener: off
})) as unknown as typeof window.matchMedia
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
} as unknown as typeof ResizeObserver
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { TerminalPanel } = await import('./editor/terminal')
const { PtyPane } = await import('./pty-pane')
const { TerminalMetaSettings } = await import('./shortcut-settings')
const { setOptionIsMeta } = await import('./term-meta')
const { runContextCommand } = await import('./context-commands')

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  write.mockClear()
  setOptionIsMeta(true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/** 在终端里按一记 ⌥+字母;返回写进 pty 的字节,以及这一记有没有被接住(没接住 = 会打出字形)。 */
function alt(letter: string, glyph: string): { sent: string[]; taken: boolean } {
  write.mockClear()
  const L = letter.toUpperCase()
  const e = new KeyboardEvent('keydown', {
    key: glyph,
    code: `Key${L}`,
    keyCode: glyph === 'Dead' ? 229 : L.charCodeAt(0),
    altKey: true,
    bubbles: true,
    cancelable: true
  })
  host.querySelector('.xterm-helper-textarea')!.dispatchEvent(e)
  return { sent: write.mock.calls.map((c) => c[1] as string), taken: e.defaultPrevented }
}

const VIEWS: [string, () => React.JSX.Element][] = [
  ['底部终端', () => <TerminalPanel active={true} projectId="p" />],
  ['插件弹的终端', () => <PtyPane termId="t" start={() => {}} onExit={() => {}} />]
]

describe.each(VIEWS)('★ %s:⌥ 默认当 Meta', (_, view) => {
  it('⌥B / ⌥F / ⌥D 送的是 shell 认的那几个字节,不打字形;⌥N 这种死键也一样', () => {
    act(() => root.render(view()))
    expect(alt('b', '∫')).toEqual({ sent: ['\x1bb'], taken: true })
    expect(alt('f', 'ƒ')).toEqual({ sent: ['\x1bf'], taken: true })
    expect(alt('d', '∂')).toEqual({ sent: ['\x1bd'], taken: true })
    expect(alt('n', 'Dead')).toEqual({ sent: ['\x1bn'], taken: true })
  })

  it('在设置里拨一下,已经开着的终端立刻跟着变', () => {
    act(() =>
      root.render(
        <>
          {view()}
          <TerminalMetaSettings />
        </>
      )
    )
    const box = host.querySelector<HTMLInputElement>('input[type=checkbox]')!
    expect(box.checked).toBe(true)
    act(() => box.click())
    expect(box.checked).toBe(false)
    // 不接 = 交还给浏览器去打那个字形。
    expect(alt('b', '∫')).toEqual({ sent: [], taken: false })
    act(() => box.click())
    expect(alt('b', '∫').sent).toEqual(['\x1bb'])
  })
})

// 拷贝模式本身在 term-copy-mode.test.ts;这儿钉的是两处终端都接上了它:进得去,进去之后
// 打的、粘的都不进 shell,出来之后照旧。
describe.each(VIEWS)('%s:拷贝模式接上了', (_, view) => {
  const input = (): HTMLTextAreaElement => host.querySelector('.xterm-helper-textarea')!
  const key = (k: string): void => {
    const init = { key: k, code: `Key${k.toUpperCase()}`, bubbles: true, cancelable: true }
    const down = new KeyboardEvent('keydown', { ...init, keyCode: k.toUpperCase().charCodeAt(0) })
    input().dispatchEvent(down)
    if (!down.defaultPrevented) {
      input().dispatchEvent(new KeyboardEvent('keypress', { ...init, charCode: k.charCodeAt(0) }))
    }
  }
  const paste = (text: string): void => {
    const e = new Event('paste', { bubbles: true, cancelable: true })
    Object.assign(e, { clipboardData: { getData: () => text } })
    input().dispatchEvent(e)
  }
  const sent = (): string => write.mock.calls.map((c) => c[1] as string).join('')

  it('⌥M c t 进,q 出', async () => {
    act(() => root.render(view()))
    input().focus()
    key('x')
    paste('粘的')
    expect(sent()).toBe('x粘的')

    write.mockClear()
    await runContextCommand('terminal-copy-mode')
    expect(host.querySelector('.terminal__copybadge')?.textContent).toBe('拷贝模式')
    key('x')
    paste('粘的')
    expect(sent()).toBe('')
    // 死键(⌥N ⌥E ⌥U)的键码和输入法组字时一样,别当成组字放过去:xterm 会照样送出 ESC n。
    expect(alt('n', 'Dead')).toEqual({ sent: [], taken: true })

    key('q')
    expect(host.querySelector('.terminal__copybadge')).toBeNull()
    expect(sent()).toBe('')
    key('q')
    expect(sent()).toBe('q')
  })
})
