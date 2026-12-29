// @vitest-environment jsdom
//
// 设置 → 快捷键那张表:附加键(shared/key-aliases.ts)灰字列出来、录键撞上时照录并说清代价;
// 直接键清空、录到不存在的前缀、搜索、按键反查。
//
// 列错的表现不是报错,是一行灰字教人按一个已经归了别人的键。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { KeybindAction } from '../../shared/store'

;(window as unknown as { api: unknown }).api = { platform: 'darwin', shortcuts: { setCapture: vi.fn() } }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { ShortcutSettings } = await import('./shortcut-settings')

type Keys = Partial<Record<KeybindAction, string>>
let host: HTMLDivElement
let root: Root
let saved: { direct: Keys; leader: Keys }

/** 和真的设置页一样:录完就落进状态,表跟着重画。 */
function Host(p: { direct: Keys; leader: Keys }): React.JSX.Element {
  const [direct, setDirect] = useState(p.direct)
  const [leader, setLeader] = useState(p.leader)
  saved = { direct, leader }
  return <ShortcutSettings overrides={direct} onChange={setDirect} leaderKeys={leader} onLeaderKeys={setLeader} />
}
const mount = (direct: Keys = {}, leader: Keys = {}): void => act(() => root.render(<Host direct={direct} leader={leader} />))

/** 换一份存档重来(Host 的 state 只认第一次给的)。 */
const mountFresh = (direct: Keys, leader: Keys): void => {
  act(() => root.unmount())
  root = createRoot(host)
  mount(direct, leader)
}

const row = (a: KeybindAction): HTMLElement => host.querySelector<HTMLElement>(`.kb__row[data-action="${a}"]`)!
const also = (a: KeybindAction): string => row(a).querySelector('.kb__name .settings__hint')?.textContent?.trim() ?? ''
const click = (el: Element | null | undefined): void => act(() => (el as HTMLElement).click())
/** 开始录:前缀路径那一格,或者直接键那一格。 */
const record = (a: KeybindAction, slot: 'direct' | 'leader'): void =>
  click([...row(a).querySelectorAll('button.kb__keys')].find((b) => b.classList.contains('kb__keys--leader') === (slot === 'leader')))
const err = (): string => host.querySelector('.kb__err')?.textContent ?? ''
/** 表里此刻列着哪几条命令。 */
const listed = (): string[] => [...host.querySelectorAll<HTMLElement>('.kb__row[data-action]')].map((r) => r.dataset.action!)
/** 搜索框底下那句话。 */
const said = (): string => host.querySelector('[role="status"]')?.firstChild?.textContent ?? ''
const lookUp = (): void => click(host.querySelector('.kb__find button'))
const search = (q: string): void =>
  act(() => {
    const el = host.querySelector<HTMLInputElement>('.kb__find input')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, q)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
const press = (key: string, code: string, mod: KeyboardEventInit = {}): void =>
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key, code, ...mod, bubbles: true, cancelable: true })))
/** 这一行正下方的那句提醒。 */
const warn = (a: KeybindAction): string => {
  const next = row(a).nextElementSibling
  return next?.classList.contains('kb__warn') ? (next.textContent ?? '') : ''
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('列出来', () => {
  it('直接键和路径都列,主键那两格照旧', () => {
    mount()
    expect(also('undo')).toBe('也能按 ⌃⇧-、⌘Z、⌃X u')
    expect(also('save-file')).toBe('也能按 ⌃X ⌃S、⌃X s')
    expect(also('close-tab'), '同一格上的两条,各自那一行都列').toBe('也能按 ⌃X k、⌃X t 0、⌥M b d')
    expect(also('close-right-tab')).toBe('也能按 ⌃X k、⌥M b d')
    expect(also('close-panel')).toContain('⌃X k')
    expect(also('new-file'), '没有附加键的就什么都不多画').toBe('')
    expect([...row('close-tab').querySelectorAll('.kb__keys')].map((b) => b.textContent)).toEqual(['t w', '⌘W'])
  })

  it('被用户自己的键占走的不列', () => {
    mount({ 'toggle-terminal': 'ctrl+shift+-' }, { 'toggle-terminal': 'ctrl+x k' })
    expect(also('undo')).toBe('也能按 ⌘Z、⌃X u')
    expect(also('close-right-tab')).toBe('也能按 ⌥M b d')
    expect(also('redo'), '没被占的照列').toBe('也能按 ⌥⇧-、⌘⇧Z')
  })
})

describe('出厂的路径后来改了,撞上他早先录的那条', () => {
  it('★ 让位的那条显示成没有路径,不冒充按得动', () => {
    mount({}, { 'copy-message': 'w u' })
    const path = (a: KeybindAction): string => row(a).querySelector('.kb__keys')?.textContent ?? ''
    expect(path('copy-message')).toBe('w u')
    expect(path('layout-undo')).not.toContain('w')
  })
})

describe('录键撞上附加键:照录,并说清盖掉了哪条', () => {
  it('直接键', () => {
    mount()
    record('toggle-terminal', 'direct')
    press('_', 'Minus', { ctrlKey: true, shiftKey: true })
    expect(saved.direct['toggle-terminal']).toBe('ctrl+shift+-')
    expect(warn('toggle-terminal')).toMatch(/^已绑上 —— 但「撤销.*」的 ⌃⇧- 被它盖掉了。$/)
    expect(also('undo')).toBe('也能按 ⌘Z、⌃X u')
    click(row('toggle-terminal').querySelector('.kb__reset'))
    expect(warn('toggle-terminal'), '撤回之后那句话就不成立了').toBe('')
    expect(also('undo')).toBe('也能按 ⌃⇧-、⌘Z、⌃X u')
  })

  it('路径:一格上有两条就两条都说;一条是另一条的前缀也算', () => {
    mount()
    record('toggle-terminal', 'leader')
    press('x', 'KeyX', { ctrlKey: true })
    press('k', 'KeyK')
    press('z', 'KeyZ')
    press('Enter', 'Enter')
    expect(saved.leader['toggle-terminal']).toBe('ctrl+x k z')
    expect(warn('toggle-terminal')).toMatch(/^已绑上 —— 但「.+」的 ⌃X k、「.+」的 ⌃X k 被它盖掉了。$/)
    expect(also('close-tab')).toBe('也能按 ⌃X t 0、⌥M b d')
  })

  it('盖的是自己那条就不说', () => {
    mount()
    record('undo', 'direct')
    press('_', 'Minus', { ctrlKey: true, shiftKey: true })
    expect(saved.direct['undo']).toBe('ctrl+shift+-')
    expect(warn('undo')).toBe('')
  })

  it('没撞上的不多话;撞主键仍旧录不上', () => {
    mount()
    record('toggle-terminal', 'leader')
    press('q', 'KeyQ')
    press('Enter', 'Enter')
    expect(saved.leader['toggle-terminal']).toBe('q')
    expect(warn('toggle-terminal')).toBe('')
    record('undo', 'direct')
    press('w', 'KeyW', { metaKey: true })
    expect(saved.direct['undo']).toBeUndefined()
    expect(host.querySelector('.kb__err')?.textContent).toContain('占用')
  })
})

describe('直接键清空', () => {
  const directText = (a: KeybindAction): string => [...row(a).querySelectorAll('button.kb__keys')].at(-1)?.textContent ?? ''

  it('★ 录制时按 ⌫ = 不绑,和「恢复默认」是两回事', () => {
    mount()
    record('close-tab', 'direct')
    press('Backspace', 'Backspace')
    expect(saved.direct).toEqual({ 'close-tab': '' })
    expect(directText('close-tab')).toBe('未绑定')
    click(row('close-tab').querySelector('.kb__reset'))
    expect(saved.direct).toEqual({})
    expect(directText('close-tab')).toBe('⌘W')
  })

  it('出厂就没键的那条,清空就是回到默认,不多存一格', () => {
    mount({ 'quick-open': 'meta+p' })
    record('quick-open', 'direct')
    press('Backspace', 'Backspace')
    expect(saved.direct).toEqual({})
  })

  it('★ 前缀键和「取消」清不空,而且当场说为什么', () => {
    mount()
    for (const a of ['leader', 'cancel'] as const) {
      record(a, 'direct')
      press('Backspace', 'Backspace')
      expect(err()).toContain('不能清空')
      press('Escape', 'Escape')
    }
    expect(saved.direct).toEqual({})
  })

  it('★ 腾出来的键给了别人之后不恢复,说清楚归了谁', () => {
    mount({ 'close-tab': '', 'toggle-terminal': 'meta+w' })
    click(row('close-tab').querySelector('.kb__reset'))
    expect(saved.direct['close-tab']).toBe('')
    expect(warn('close-tab')).toMatch(/^没有恢复 —— ⌘W 现在归「.+」/)
  })

  it('★ 出厂就共用一个键的两条(⌘S)不算被占,照样恢复得了', () => {
    mount({ 'save-file': '' })
    click(row('save-file').querySelector('.kb__reset'))
    expect(saved.direct).toEqual({})
    expect(warn('save-file')).toBe('')
  })

  it('只改过前缀路径的那一行也有「恢复默认」;默认的路径被占了一样不恢复', () => {
    mount({}, { 'close-tab': 'q' })
    click(row('close-tab').querySelector('.kb__reset'))
    expect(saved.leader).toEqual({})
    expect(row('close-tab').querySelector('.kb__reset')).toBeNull()
    mountFresh({}, { 'close-tab': '', 'toggle-terminal': 't w' })
    click(row('close-tab').querySelector('.kb__reset'))
    expect(saved.leader['close-tab']).toBe('')
    expect(warn('close-tab')).toMatch(/^没有恢复 —— ⌥M t w 现在归/)
  })
})

describe('录到不存在的前缀', () => {
  it('★ 第一记带修饰键又不是前缀键:当场说存下来是什么', () => {
    mount()
    record('toggle-terminal', 'leader')
    press('o', 'KeyO', { ctrlKey: true })
    expect(warn('toggle-terminal')).toContain('没有 ⌃O 这个前缀,存下来是 ⌥M ⌃O')
    press('y', 'KeyY')
    expect(warn('toggle-terminal')).toContain('存下来是 ⌥M ⌃O y')
  })

  it('⌃X 是真前缀,光一个字母也是正经写法:都不说', () => {
    mount()
    record('toggle-terminal', 'leader')
    press('x', 'KeyX', { ctrlKey: true })
    expect(warn('toggle-terminal')).toBe('')
    press('Backspace', 'Backspace')
    press('q', 'KeyQ')
    expect(warn('toggle-terminal')).toBe('')
  })

  it('前缀键自己录不进去 —— 等待态里再按一次它是「关掉」', () => {
    mount()
    record('toggle-terminal', 'leader')
    press('µ', 'KeyM', { altKey: true })
    expect(err()).toContain('⌥M 不用录')
    press('q', 'KeyQ')
    press('Enter', 'Enter')
    expect(saved.leader['toggle-terminal']).toBe('q')
  })
})

describe('搜', () => {
  it('名字、画出来的键、命令 id 都搜得着', () => {
    mount()
    search('关闭当前对话')
    expect(listed()).toContain('close-tab')
    expect(listed().length).toBeLessThan(5)
    search('⌘W')
    expect(listed()).toContain('close-tab')
    search('⌃X ⌃S')
    expect(listed(), '附加键也算').toEqual(['scratch-save-junk', 'save-file'])
    search('close-tab')
    expect(listed()).toEqual(['close-tab'])
    search('没有这种东西')
    expect(listed()).toEqual([])
    expect(said()).toBe('没有对得上的快捷键。')
  })

  it('筛着的时候改完,那一行还在眼前', () => {
    mount()
    search('⌘W')
    record('close-tab', 'direct')
    press('Backspace', 'Backspace')
    expect(listed()).toContain('close-tab')
    search('')
    search('⌘W')
    expect(listed()).not.toContain('close-tab')
  })
})

describe('按键反查', () => {
  it('★ 按一个键就查完,键盘还回去;期间主进程不动手', () => {
    const setCapture = vi.mocked(window.api.shortcuts.setCapture)
    mount()
    setCapture.mockClear()
    lookUp()
    expect(setCapture.mock.calls).toEqual([[true]])
    press('w', 'KeyW', { metaKey: true })
    expect(setCapture.mock.calls).toEqual([[true], [false]])
    expect(listed()).toEqual(['close-tab'])
    expect(said()).toBe('⌘W 绑着下面这一条。')
    click(host.querySelector('[role="status"] button'))
    expect(listed().length).toBeGreaterThan(50)
  })

  it('★ 前缀键接着按,表跟着越筛越少;附加键也查得到', () => {
    mount()
    lookUp()
    press('x', 'KeyX', { ctrlKey: true })
    expect(said()).toContain('⌃X … 接着按')
    expect(listed()).toContain('save-file')
    press('k', 'KeyK')
    expect(said()).toMatch(/^⌃X k 绑着下面这 \d+ 条/)
    expect(listed()).toEqual(expect.arrayContaining(['close-tab', 'close-right-tab']))
    lookUp()
    press('µ', 'KeyM', { altKey: true })
    expect(listed()).toContain('leader')
    expect(listed(), '⌃X 那棵树不在 ⌥M 后面').not.toContain('exchange-point-and-mark')
    press('t', 'KeyT')
    press('w', 'KeyW')
    expect(listed()).toEqual(['close-tab'])
  })

  it('数字那一族按哪个数字都算', () => {
    mount()
    lookUp()
    press('3', 'Digit3', { metaKey: true })
    expect(listed()).toHaveLength(1)
  })

  it('★ 不在表里的不说「没有绑定」:系统键、⌘C、光一个字母', () => {
    mount()
    const ask = (...a: Parameters<typeof press>): string => {
      lookUp()
      press(...a)
      return said()
    }
    expect(ask('c', 'KeyC', { metaKey: true })).toContain('⌘C 是 复制')
    expect(ask('Escape', 'Escape')).toContain('Esc 是 取消')
    expect(ask('∑', 'KeyW', { metaKey: true, altKey: true })).toContain('「关闭窗口」')
    expect(ask('j', 'KeyJ')).toContain('按 ? 看')
    expect(ask('F9', 'F9')).toBe('F9 没有绑定。')
  })

  // 键盘让给录制那边的时候,反查不能把主进程的闸一起关了:关了的话要录的那记 ⌘W 会真的关掉标签。
  it('★ 还在等反查就去点某一行录键:闸一直是开的', () => {
    const setCapture = vi.mocked(window.api.shortcuts.setCapture)
    mount()
    lookUp()
    record('toggle-terminal', 'direct')
    expect(setCapture.mock.lastCall).toEqual([true])
    press('Escape', 'Escape')
    expect(setCapture.mock.lastCall).toEqual([false])
    expect(said(), '录完不接着反查').toBe('')
    record('toggle-terminal', 'direct')
    lookUp()
    expect(setCapture.mock.lastCall).toEqual([true])
  })

  it('前缀按到一半的 Esc 是算了;再点一次按钮也是', () => {
    mount()
    lookUp()
    press('x', 'KeyX', { ctrlKey: true })
    press('Escape', 'Escape')
    expect(said()).toBe('')
    lookUp()
    lookUp()
    expect(said()).toBe('')
  })
})
