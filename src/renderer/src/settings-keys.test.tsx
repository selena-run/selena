// @vitest-environment jsdom
//
// 设置页的键盘(settings.tsx):打开时光标在哪、左栏怎么走、⏎ 与 Esc 各做什么、⌃V 翻哪一块。
//
// 钉得最紧的一条是**打开时光标不在「个人主页」里** —— 那个框逐键落盘,而它以前带着 autoFocus:
// 打开设置随手按一个字母,就往个人主页的地址里多写了一个字符,界面上什么都不会说。
//
// 跟着 model-settings.test.tsx 的做法:文件级 jsdom,不引 @testing-library,桥在 import 之前立好。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { defaultKeybindings } from '../../shared/store'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// 走分类时会路过「外观」「输入」两页:前者的分段控件要量尺寸,后者一挂上就去问主进程。
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.mock('./shortcut-settings', () => {
  const none = (): null => null
  return { ShortcutSettings: none, LeaderSettings: none, TabNumberSettings: none, TerminalMetaSettings: none }
})
vi.mock('./voice-settings', () => ({ VoiceSettings: () => null }))

const { SettingsView } = await import('./settings')
const { kbRef } = await import('./ui-shared')
const { resetCancelStack } = await import('./cancel-stack')

let host: HTMLDivElement
let root: Root
const onSave = vi.fn()
const onClose = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  kbRef.current = defaultKeybindings('darwin')
  Element.prototype.scrollIntoView = () => {}
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  resetCancelStack()
})

type Props = React.ComponentProps<typeof SettingsView>
/** 只给这份测试看得见的几样,别的用一个「什么都能调」的空壳 —— 测的是键盘,不是每一页的内容。 */
function mount(over: Partial<Props> = {}): void {
  const props = {
    homepage: 'https://a.example',
    onSave,
    skinId: 'selena',
    theme: 'auto',
    keybindings: {},
    leaderKeys: {},
    presetTags: [],
    editorFontSize: 13,
    editorWordWrap: false,
    editorAutoSave: true,
    onEditorAutoSave: vi.fn(),
    onEditorFontSize: vi.fn(),
    onEditorWordWrap: vi.fn(),
    allowLocationWeather: false,
    onAllowLocationWeather: vi.fn(),
    weatherCity: null,
    defaultProjectDir: null,
    onClose,
    ...over
  } as unknown as Props
  act(() => root.render(<SettingsView {...props} />))
}

const frames = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 80))
  })
}
const search = (): HTMLInputElement => host.querySelector<HTMLInputElement>('.settings__search')!
const now = (): HTMLElement => document.activeElement as HTMLElement
const activePage = (): string => host.querySelector('.settings__navitem.is-active')?.textContent ?? ''
/** 按一记。返回「有没有被接走」。 */
const press = (key: string, over: KeyboardEventInit = {}): boolean => {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...over })
  act(() => {
    now().dispatchEvent(e)
  })
  return e.defaultPrevented
}
const type = (text: string): void => {
  const el = search()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('打开设置时光标在哪', () => {
  it('在搜索框里,不在「个人主页」里', () => {
    mount()
    expect(now()).toBe(search())
  })

  it('带着落点打开(某处的「去设置」)也停在搜索框:页切到了,别的输入框没被抢到光标', async () => {
    mount({ jump: { cat: 'editor', anchor: 'editor-display' } })
    await frames()
    expect(activePage()).toBe('编辑器')
    expect(now()).toBe(search())
  })

  it('落点写了 enter(左上角「Selena」还没设主页时):光标进那一格,接着就能打地址', async () => {
    mount({ homepage: '', jump: { cat: 'general', anchor: 'homepage', enter: true } })
    await frames()
    expect(now()).toBe(host.querySelector('#set-homepage input'))
  })
})

describe('搜索框', () => {
  it.each([
    ['↓', 'ArrowDown', {}],
    ['⌃N', 'n', { ctrlKey: true }]
  ])('%s 进第一条命中;列表里上下走,从第一条往上回搜索框', (_, key, mod) => {
    mount()
    type('预览配色')
    const labels = [...host.querySelectorAll('.settings__hit-label')].map((x) => x.textContent)
    expect(labels).toEqual(['html 预览配色', 'md 预览配色'])
    press(key, mod)
    expect(now().textContent).toContain('html 预览配色')
    press(key, mod)
    expect(now().textContent).toContain('md 预览配色')
    press('p', { ctrlKey: true })
    press('ArrowUp')
    expect(now()).toBe(search())
  })

  it('⏎ 跳第一条命中:页切过去,光标进那一节', async () => {
    mount()
    type('字号')
    press('Enter')
    await frames()
    expect(activePage()).toBe('编辑器')
    expect(search().value).toBe('')
    expect(now().closest('#set-editor-display')).not.toBeNull()
    expect(now().tagName).toBe('INPUT')
  })

  it('组字中的 ⏎ / ↓ 归输入法', () => {
    mount()
    type('字号')
    expect(press('Enter', { isComposing: true })).toBe(false)
    expect(press('Enter', { keyCode: 229 })).toBe(false)
    expect(press('ArrowDown', { isComposing: true })).toBe(false)
    expect(now()).toBe(search())
    expect(search().value).toBe('字号')
  })

  it('n / p 和 / 在搜索框里是字,不是导航', () => {
    mount()
    for (const k of ['n', 'p', '/']) expect(press(k)).toBe(false)
    expect(now()).toBe(search())
  })

  it('Esc:有字先清空,没字才关', () => {
    mount()
    type('字号')
    press('ArrowDown')
    press('Escape')
    expect(onClose).not.toHaveBeenCalled()
    expect(search().value).toBe('')
    expect(now(), '命中列表没了,光标要送回搜索框').toBe(search())
    press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('焦点已经在右侧时,Esc 直接关 —— 左栏剩着的查询词不拦', () => {
    mount()
    type('字号')
    act(() => host.querySelector<HTMLElement>('#set-homepage input')!.focus())
    press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('左侧分类', () => {
  it('↓ 进当前这一页;↑↓ / n p / ⌃N ⌃P 走到哪页就换到哪页', () => {
    mount()
    press('ArrowDown')
    expect(now().textContent).toBe('通用')
    press('n')
    expect(activePage()).toBe('外观')
    press('n', { ctrlKey: true })
    expect(activePage()).toBe('输入')
    press('ArrowDown')
    expect(activePage()).toBe('编辑器')
    press('p')
    expect(activePage()).toBe('输入')
    expect(now().textContent).toBe('输入')
  })

  it('⏎ 进右侧内容,/ 回搜索框', async () => {
    mount({ jump: { cat: 'editor' } })
    press('ArrowDown')
    press('Enter')
    await frames()
    expect(now().closest('.settings__panel')).not.toBeNull()
    expect(now().tagName).toBe('INPUT')
    act(() => host.querySelector<HTMLElement>('.settings__navitem.is-active')!.focus())
    expect(press('/')).toBe(true)
    expect(now()).toBe(search())
  })

  it('右侧表单里的字母键归表单', () => {
    mount()
    act(() => host.querySelector<HTMLElement>('#set-homepage input')!.focus())
    for (const k of ['n', 'p', '/']) expect(press(k)).toBe(false)
    expect(activePage()).toBe('通用')
  })
})

it('⌃V 翻右侧这一页(光标在搜索框里也一样)', () => {
  mount()
  const panel = host.querySelector<HTMLElement>('.settings__panel')!
  let top = 0
  Object.defineProperty(panel, 'scrollTop', { get: () => top, set: (v: number) => (top = v) })
  Object.defineProperty(panel, 'clientHeight', { get: () => 500 })
  expect(press('v', { ctrlKey: true, code: 'KeyV' })).toBe(true)
  expect(top).toBeGreaterThan(0)
})
