// @vitest-environment jsdom
//
// 「诊断」那一页的键盘落点:⌥M e l 摊开它之后,focusRegion('diag') 取的是**第一个**锚点。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { LspDiagnostic } from '../../../shared/lsp'
import { layersForElement } from '../layer-report'
import { __resetDocStatus, noteDocOpen, recordDiagnostics, setDocState } from './diag-status'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
Element.prototype.scrollIntoView = function scrollIntoView(): void {}
const { DiagPanel } = await import('./diag-panel')

let root: Root
let host: HTMLElement
const problem = (line: number, message: string): LspDiagnostic => ({
  line,
  column: 1,
  endLine: line,
  endColumn: 2,
  severity: 'error',
  message,
  code: null,
  source: null
})
/** 开着的一份文件和它的诊断。 */
const open = (path: string, items: LspDiagnostic[]): void => {
  noteDocOpen('p1', path)
  setDocState('p1', path, { disabled: null, noSpec: null, ready: ['ts'], needsOptIn: [], remote: null })
  recordDiagnostics({ projectId: 'p1', path, serverId: 'ts', items })
}
const show = (): void => act(() => root.render(<DiagPanel projectId="p1" onJump={() => {}} />))
const landing = (): HTMLElement | null => host.querySelector<HTMLElement>('[data-focus-region="diag"]')
const heads = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.diagpanel__head')]

beforeEach(() => {
  __resetDocStatus()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it('有诊断:落在头一条上,前面没问题的那份文件不算', () => {
  open('a.ts', [])
  open('b.ts', [problem(3, '甲')])
  show()
  expect(landing()?.className).toBe('diagpanel__item')
})

it('一条都没有:落在文件那一行上', () => {
  open('a.ts', [])
  show()
  expect(landing()).toBe(heads()[0])
})

it('★ 有诊断的都折起来了:也有地方落,不然摊开了面板光标却没进来', () => {
  open('a.ts', [problem(3, '甲')])
  open('b.ts', [problem(5, '乙')])
  show()
  act(() => heads()[0].click())
  expect(landing()?.textContent).toContain('乙')
  act(() => heads()[1].click())
  expect(landing()).toBe(heads()[0])
})

it('★ 光标在里头时报得出自己在哪一块 —— 报不出来,⌥M w d / ⌃X 0 收的就是别的面板', () => {
  show() // 一份开着的文件都没有
  landing()!.focus()
  expect(document.activeElement).toBe(landing())
  expect(layersForElement(document.activeElement)).toEqual(['global', 'diag'])

  open('a.ts', [problem(3, '甲')])
  show()
  expect(layersForElement(landing())).toEqual(['global', 'diag'])
  // 文件那一行自己没有锚点,也在这一块里。
  expect(layersForElement(heads()[0])).toEqual(['global', 'diag'])
})

describe('q 离开诊断列表', () => {
  /** 来处:编辑器那块。 */
  let code: HTMLElement
  beforeEach(() => {
    code = document.createElement('div')
    code.setAttribute('data-focus-region', 'code')
    code.tabIndex = -1
    host.before(code)
    code.focus()
  })
  afterEach(() => code.remove())
  const press = (key: string): void =>
    act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))

  it('★ 走过几条再按,回的是来处,不是上一条诊断', () => {
    open('a.ts', [problem(3, '甲'), problem(5, '乙')])
    show()
    landing()!.focus()
    press('ArrowDown')
    expect(document.activeElement?.textContent).toContain('乙')
    press('q')
    expect(document.activeElement).toBe(code)
  })

  it('★ 停在文件那一行上、一份开着的文件都没有时也一样', () => {
    open('a.ts', [problem(3, '甲')])
    show()
    heads()[0].focus()
    press('q')
    expect(document.activeElement).toBe(code)

    __resetDocStatus()
    show()
    landing()!.focus()
    press('q')
    expect(document.activeElement).toBe(code)
  })
})
