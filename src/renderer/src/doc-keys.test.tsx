// @vitest-environment jsdom
//
// 文档预览的单键(./doc-keys.ts)。键 → 动作那张表归 emacs/bare-keys.test.ts;这里守的是要真有一块
// DOM 才看得出来的三件:翻的是**里面那层**滚动盒、该让路时真的让路、离开时焦点真的回去了。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createPortal } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'

const runCommand = vi.fn()
// 桥要先立再动态 import(ui-shared 在模块加载时就读 platform),同 use-keymap.test.tsx。
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') },
  shortcuts: { runCommand }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// 单子本身归 doc-swoop.test.ts;这里只看哪一记开它。
const openDocSwoop = vi.hoisted(() => vi.fn())
vi.mock('./doc-swoop', () => ({ openDocSwoop }))

const { useDocKeys } = await import('./doc-keys')
const { useDocFullscreen } = await import('./editor/doc-fullscreen')
const { currentMessage, clearMessage } = await import('./echo')
const { kbRef } = await import('./ui-shared')

let host: HTMLDivElement
let root: Root

function Doc({ enabled = true, html = false }: { enabled?: boolean; html?: boolean }): React.JSX.Element {
  const onKeyDown = useDocKeys(enabled)
  return (
    <>
      <div data-focus-region="composer">
        <textarea className="chat__input" data-active="true" />
      </div>
      <div data-testid="doc" data-focus-region="doc" tabIndex={-1} onKeyDown={onKeyDown}>
        <button type="button">刷新</button>
        <video />
        <input />
        {html ? <iframe title="x" /> : <div className="editor__mdview"><p>一段正文</p><a href="#x">链接</a></div>}
      </div>
      {createPortal(<div data-testid="lightbox" tabIndex={-1} />, document.body)}
    </>
  )
}

const q = <T extends HTMLElement = HTMLElement>(s: string): T => document.querySelector<T>(s)!
const box = (): HTMLElement => q('.editor__mdview')

function mount(props: Parameters<typeof Doc>[0] = {}): void {
  act(() => root.render(<Doc {...props} />))
  const b = document.querySelector<HTMLElement>('.editor__mdview')
  if (b) {
    Object.defineProperty(b, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(b, 'scrollHeight', { value: 2000, configurable: true })
  }
  act(() => q('[data-testid="doc"]').focus())
}

/** 按一记,回「被我们接走了吗」。 */
function press(key: string, init: KeyboardEventInit = {}, on: Element = document.activeElement!): boolean {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  act(() => void on.dispatchEvent(e))
  return e.defaultPrevented
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  runCommand.mockClear()
  openDocSwoop.mockClear()
  clearMessage()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.getSelection()?.removeAllRanges()
})

describe('翻屏与到头到尾', () => {
  it('空格往下翻一屏,⇧空格 / 退格翻回来', () => {
    mount()
    expect(press(' ')).toBe(true)
    const one = box().scrollTop
    expect(one).toBeGreaterThan(300)
    press(' ', { shiftKey: true })
    expect(box().scrollTop).toBe(0)
    press(' ')
    press('Backspace')
    expect(box().scrollTop).toBe(0)
  })

  it('⌃U 3 空格只滚三行,同 ⌃V;数字用完就没了', () => {
    kbRef.current = { ...kbRef.current, 'universal-argument': 'ctrl+u' }
    mount()
    box().style.lineHeight = '24px'
    expect(press('u', { ctrlKey: true, code: 'KeyU' })).toBe(true)
    expect(press('3', { code: 'Digit3' })).toBe(true)
    press(' ')
    expect(box().scrollTop).toBe(72)
    press(' ')
    expect(box().scrollTop).toBeGreaterThan(300)
  })

  it('> 到底,< 回开头;⌥> ⌥< 也是', () => {
    kbRef.current = { ...kbRef.current, 'beginning-of-buffer': 'alt+shift+,', 'end-of-buffer': 'alt+shift+.' }
    mount()
    press('>', { shiftKey: true })
    expect(box().scrollTop).toBe(1600)
    press('<', { shiftKey: true })
    expect(box().scrollTop).toBe(0)
    press('>', { shiftKey: true, altKey: true, code: 'Period' })
    expect(box().scrollTop).toBe(1600)
    press('<', { shiftKey: true, altKey: true, code: 'Comma' })
    expect(box().scrollTop).toBe(0)
  })

  it('已经在头 / 尾了也说一声', () => {
    mount()
    press('Backspace')
    expect(currentMessage()).toContain('已经在开头了')
    press('>', { shiftKey: true })
    press(' ')
    expect(currentMessage()).toContain('已经到底了')
  })

  it('html 预览滚不动:说清楚,不是没反应', () => {
    mount({ html: true })
    expect(press(' ')).toBe(true)
    expect(currentMessage()).toContain('自己的框里滚')
  })
})

describe('让路', () => {
  it.each(['button', 'video', 'input'])('焦点在 %s 上:空格归它', (sel) => {
    mount()
    expect(press(' ', {}, q(`[data-testid="doc"] ${sel}`))).toBe(false)
    expect(box().scrollTop).toBe(0)
  })

  it('链接是正文,不让', () => {
    mount()
    act(() => q('.editor__mdview a').focus())
    expect(press(' ')).toBe(true)
  })

  it('选着正文里一段字:单键全让,别处的选区不算', () => {
    mount()
    const sel = window.getSelection()!
    sel.selectAllChildren(q('.editor__mdview p'))
    expect(press(' ')).toBe(false)
    expect(press('q')).toBe(false)
    const other = document.createElement('p')
    other.textContent = '别处'
    host.appendChild(other)
    sel.selectAllChildren(other)
    expect(press(' ')).toBe(true)
  })

  it('从正文里开出去、挂在 body 上的浮层:按键会冒回来,但不归这儿', () => {
    mount()
    expect(press('q', {}, q('[data-testid="lightbox"]'))).toBe(false)
  })

  it('组字中、不是文档的那一档(源码视图):不接', () => {
    mount()
    expect(press(' ', { isComposing: true })).toBe(false)
    mount({ enabled: false })
    expect(press(' ')).toBe(false)
  })
})

describe('⌃S', () => {
  const s = { ctrlKey: true, code: 'KeyS' }
  beforeEach(() => {
    kbRef.current = { ...kbRef.current, 'isearch-forward': 'ctrl+s', 'isearch-backward': 'ctrl+r' }
  })

  it('把正文列成一张单子;⌃R 也是。选着字、焦点在按钮或勾选框上照样开', () => {
    mount()
    expect(press('s', s)).toBe(true)
    expect(openDocSwoop).toHaveBeenLastCalledWith(q('[data-testid="doc"]'))
    press('r', { ctrlKey: true, code: 'KeyR' })
    window.getSelection()!.selectAllChildren(q('.editor__mdview p'))
    press('s', s)
    press('s', s, q('[data-testid="doc"] button'))
    const box = q<HTMLInputElement>('[data-testid="doc"] input')
    box.type = 'checkbox'
    press('s', s, box)
    expect(openDocSwoop).toHaveBeenCalledTimes(5)
  })

  it('在框里打着字、组字中、浮层冒回来的、不是文档的那一档:不开', () => {
    mount()
    expect(press('s', s, q('[data-testid="doc"] input'))).toBe(false)
    expect(press('s', { ...s, isComposing: true })).toBe(false)
    expect(press('s', s, q('[data-testid="lightbox"]'))).toBe(false)
    mount({ enabled: false })
    expect(press('s', s)).toBe(false)
    expect(openDocSwoop).not.toHaveBeenCalled()
  })
})

describe('/ 与 q', () => {
  it('/ 打开现有的那条查找栏', () => {
    mount()
    expect(press('/')).toBe(true)
    expect(runCommand).toHaveBeenCalledWith('find-in-page')
  })

  it('q 回到来之前待的地方', () => {
    mount()
    const input = q<HTMLTextAreaElement>('.chat__input')
    act(() => input.focus())
    act(() => q('[data-testid="doc"]').focus())
    expect(press('q')).toBe(true)
    expect(document.activeElement).toBe(input)
  })

  it('铺满整个窗口时 q 先收回来再走,不然焦点落在被它盖住的地方', () => {
    let fs!: ReturnType<typeof useDocFullscreen>
    function Full(): React.JSX.Element {
      fs = useDocFullscreen(true)
      return <div className={fs.full ? 'is-docfull' : ''} ref={fs.ref}><Doc /></div>
    }
    act(() => root.render(<Full />))
    act(() => fs.toggle())
    act(() => q('[data-testid="doc"]').focus())
    press('q')
    expect(fs.full).toBe(false)
    expect(document.activeElement).toBe(q('.chat__input'))
    act(() => q('[data-testid="doc"]').focus())
    press('q')
    expect(fs.full, '没铺满时 q 反而铺满了').toBe(false)
  })
})
