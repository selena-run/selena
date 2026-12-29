// @vitest-environment jsdom
//
// ⌥Y 的粘贴列表、⌥Z 问的那个字,配**真的**底栏。kill-ring.test.ts 里那张列表是假的(直接回一条),
// 「列表弹出来之后按回车收不收」那一段它够不着。
//
// ⚠️ 桥必须先立、再动态 import(ui-shared 加载时就读 window.api.platform)。同 emacs-keys.test.ts。

import { act, type JSX } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultKeybindings } from '../../shared/store'

;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') },
  shortcuts: { noteLocalCommand: vi.fn() }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Element.prototype.scrollIntoView = (): void => {}

const { useFieldFallback } = await import('./emacs-field-fallback')
const { Helm, openHelm, resetHelm } = await import('./helm')
const { Minibuffer, completingRead } = await import('./minibuffer')
const { configureKillRingUi, copyText, resetKillRing } = await import('./kill-ring')
const { replaceIn } = await import('./text-edit')
const { kbRef } = await import('./ui-shared')

let root: Root

function App(): JSX.Element {
  useFieldFallback()
  return (
    <>
      <textarea className="f" defaultValue="[]" />
      <Minibuffer />
      <Helm />
    </>
  )
}

async function press(el: Element, key: string, code: string, mods: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...mods }))
    await new Promise((r) => setTimeout(r, 20)) // 读剪贴板、弹列表、落字,各隔着几个微任务
  })
}
const altZ = (el: Element): Promise<void> => press(el, 'Ω', 'KeyZ', { altKey: true })
const altY = (el: Element): Promise<void> => press(el, '¥', 'KeyY', { altKey: true })
const listInput = (): HTMLInputElement | null => document.querySelector<HTMLInputElement>('.minibuf input')

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>'
  kbRef.current = { ...defaultKeybindings('darwin') }
  resetKillRing()
  configureKillRingUi(completingRead)
  root = createRoot(document.getElementById('root') as HTMLElement)
  act(() => root.render(<App />))
  copyText('旧的')
  copyText('新的')
})
afterEach(() => {
  act(() => resetHelm())
  act(() => root.unmount())
})

/** 光标放进输入框的方括号中间,按 ⌥Y。 */
async function openList(): Promise<HTMLTextAreaElement> {
  const el = document.querySelector<HTMLTextAreaElement>('.f')!
  el.focus()
  el.setSelectionRange(1, 1)
  await altY(el)
  expect(document.activeElement).toBe(listInput())
  return el
}

it('★ 弹出来直接回车:粘高亮的那条,焦点回到原来的框', async () => {
  const el = await openList()
  await press(listInput()!, 'Enter', 'Enter')
  expect([el.value, listInput(), document.activeElement === el]).toEqual(['[新的]', null, true])
})

it('★ 打几个字筛一下再回车:粘筛剩的那条', async () => {
  const el = await openList()
  act(() => replaceIn(listInput()!, 0, 0, '旧'))
  await press(listInput()!, 'Enter', 'Enter')
  expect(el.value).toBe('[旧的]')
})

/** 按 ⌥Z,在底栏里打字。`composing`:输入法还没上屏的那次。 */
async function answer(text: string, composing = false): Promise<void> {
  await act(async () => {
    const box = listInput()!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, text)
    box.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, isComposing: composing }))
    await new Promise((r) => setTimeout(r, 20))
  })
}

it('★ ⌥Z:打一个字就剪,不用回车;空格也是字', async () => {
  const el = document.querySelector<HTMLTextAreaElement>('.f')!
  act(() => replaceIn(el, 0, 2, 'one two three'))
  el.focus()
  el.setSelectionRange(0, 0)
  await altZ(el)
  expect(document.activeElement).toBe(listInput())
  await answer('t')
  expect([el.value, listInput(), document.activeElement === el]).toEqual(['wo three', null, true])
  await altZ(el)
  await answer(' ')
  expect(el.value).toBe('three')
})

it('★ ⌥Z 等输入法上屏:拼音不算,上屏的那个汉字才算', async () => {
  const el = document.querySelector<HTMLTextAreaElement>('.f')!
  act(() => replaceIn(el, 0, 2, 'niu 先看日志。再改'))
  el.focus()
  el.setSelectionRange(0, 0)
  await altZ(el)
  await answer('n', true)
  await answer('日', true)
  expect(listInput(), '还没上屏,不许先剪').not.toBeNull()
  await act(async () => {
    listInput()!.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日' }))
    await new Promise((r) => setTimeout(r, 20))
  })
  expect([el.value, listInput()]).toEqual(['志。再改', null])
})

it('⌥Z 按 Esc 取消:什么都不剪,焦点回来', async () => {
  const el = document.querySelector<HTMLTextAreaElement>('.f')!
  el.focus()
  await altZ(el)
  await press(listInput()!, 'Escape', 'Escape')
  expect([el.value, listInput(), document.activeElement === el]).toEqual(['[]', null, true])
})

it('helm 的输入框里也一样:列表盖在上面,粘完回到 helm', async () => {
  const none = (): void => {}
  await act(async () => {
    void openHelm({
      name: '试',
      initial: 'q-',
      sources: [{ id: 'one', title: '一', keyOf: (s: string) => s, candidates: () => ['x'], render: (s: string) => ({ main: s }), actions: [{ key: 'a', label: '就它', bulk: false, run: none }] }]
    })
  })
  const el = document.querySelector<HTMLInputElement>('.helm input')!
  el.setSelectionRange(2, 2)
  await altY(el)
  await press(listInput()!, 'Enter', 'Enter')
  expect([el.value, document.activeElement === el]).toEqual(['q-新的', true])
})
