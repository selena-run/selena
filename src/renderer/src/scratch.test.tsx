// @vitest-environment jsdom
//
// 草稿纸这张纸本身:存成文件之后拿得回来、收起再打开还是离开时的样子。
// 主进程那一半用一个照着 main/scratch.ts 写的假的顶着(存完会把那份字清掉),它自己的用例在
// main/scratch.test.ts。

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// ui-shared 加载期就读 window.api.platform,桥要先立好。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
Element.prototype.scrollIntoView = () => {} // jsdom 没有

const { defaultKeybindings } = await import('../../shared/store')
const { currentMessage } = await import('./echo')
const { resetKillRing, ringSnapshot } = await import('./kill-ring')
const { ScratchPad } = await import('./scratch')
const { forgetScratch } = await import('./scratch-keep')
const { resetScratchLayout } = await import('./scratch-layout')
const { resultDrawer } = await import('./scratch-result')
const { replaceIn } = await import('./text-edit')
const { kbRef } = await import('./ui-shared')

const KB = defaultKeybindings('darwin')

/** 主进程手里的那份字。 */
let main = ''
let recovered = false
/** 存盘的回执先压着,等用例放行 —— 「存的途中又发生了什么」只有这样才摆得出来。 */
let holdSave: Promise<void> | null = null
let saved: string[] = []

const scratch = {
  get: vi.fn(async () => {
    const was = recovered
    recovered = false
    return { text: main, recovered: was }
  }),
  set: vi.fn((t: string) => {
    main = t
  }),
  saveAsJunk: vi.fn(async () => {
    if (!main.trim()) return { ok: false as const, error: '草稿是空的,没有可存的东西' }
    saved.push(main)
    main = ''
    await holdSave
    return { ok: true as const, path: '/home/u/Documents/selena-junk/a.md' }
  })
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  main = ''
  recovered = false
  holdSave = null
  saved = []
  forgetScratch()
  resetScratchLayout()
  kbRef.current = { ...KB }
  ;(window as unknown as { api: unknown }).api = { platform: 'darwin', scratch }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.replaceChildren()
})

const wait = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40))
  })
}
const render = (leaving = false): void =>
  act(() => root.render(<ScratchPad bindings={KB} mac leaving={leaving} onClose={() => {}} />))
const open = async (): Promise<HTMLTextAreaElement> => {
  render()
  await wait()
  return host.querySelector<HTMLTextAreaElement>('.scratch__ta')!
}
/** 收起:先演一段退场再卸载(少动效那一档没有前半段)。 */
const close = (how: 'fade' | 'still' = 'fade'): void => {
  if (how === 'fade') render(true)
  act(() => root.render(null))
}
const press = async (el: Element, key: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> => {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  await act(async () => {
    el.dispatchEvent(e)
  })
  return e
}
/** 换掉整张纸的字,算一步。 */
const write = (ta: HTMLTextAreaElement, text: string, at = text.length): void =>
  act(() => {
    replaceIn(ta, 0, ta.value.length, text)
    ta.setSelectionRange(at, at)
  })
const undo = (ta: HTMLTextAreaElement): Promise<KeyboardEvent> => press(ta, '/', { code: 'Slash', ctrlKey: true })
const save = (ta: HTMLTextAreaElement): Promise<KeyboardEvent> => press(ta, 's', { code: 'KeyS', metaKey: true })

describe('存成文件', () => {
  it('★★ 存完纸清空,⌃/ 一步拿回来,主进程那份也跟着回来', async () => {
    const ta = await open()
    write(ta, '一段\n笔记', 2)
    await save(ta)
    expect(ta.value).toBe('')
    expect(saved).toEqual(['一段\n笔记'])
    expect(currentMessage(), '说得出按什么拿回来').toBe('存好了:/home/u/Documents/selena-junk/a.md,⌃/ 拿回来')
    await undo(ta)
    expect(ta.value).toBe('一段\n笔记')
    expect(main, '崩溃保险那一份也得是它').toBe('一段\n笔记')
    await undo(ta)
    expect(ta.value, '存之前的历史还接着撤得动').toBe('')
  })

  it('★★ 存的途中又打了字:不清,说一声', async () => {
    const ta = await open()
    write(ta, '甲')
    let go = (): void => {}
    holdSave = new Promise((r) => (go = r))
    await save(ta)
    write(ta, '甲乙')
    await act(async () => go())
    expect(ta.value).toBe('甲乙')
    expect(main).toBe('甲乙')
    expect(currentMessage()).toContain('存好了:/home/u/Documents/selena-junk/a.md')
    expect(currentMessage()).toContain('没清')
  })

  it('★ 存的途中把纸收了:再打开是空的,⌃/ 照样拿得回来', async () => {
    const ta = await open()
    write(ta, '甲')
    let go = (): void => {}
    holdSave = new Promise((r) => (go = r))
    await save(ta)
    close()
    await act(async () => go())
    const again = await open()
    expect(again.value).toBe('')
    await undo(again)
    expect(again.value).toBe('甲')
    expect(main).toBe('甲')
  })

  it('没存成:字一个不动', async () => {
    const ta = await open()
    write(ta, '甲')
    scratch.saveAsJunk.mockResolvedValueOnce({ ok: false, error: '写不进' } as never)
    await save(ta)
    expect(ta.value).toBe('甲')
    expect(currentMessage()).toContain('写不进')
  })
})

describe('收起再打开', () => {
  it.each(['fade', 'still'] as const)('★★ 光标、选区方向、滚动、撤销历史都在(%s)', async (how) => {
    const ta = await open()
    write(ta, 'one')
    write(ta, 'one\ntwo\nthree')
    ta.setSelectionRange(1, 6, 'backward')
    ta.scrollTop = 30
    ta.scrollLeft = 7
    close(how)
    const again = await open()
    expect(again).not.toBe(ta)
    expect([again.selectionStart, again.selectionEnd, again.selectionDirection]).toEqual([1, 6, 'backward'])
    expect([again.scrollTop, again.scrollLeft]).toEqual([30, 7])
    expect(document.activeElement).toBe(again)
    await undo(again)
    expect(again.value).toBe('one')
    expect(main).toBe('one')
  })

  it('★ 半屏也记着', async () => {
    const ta = await open()
    write(ta, 'one')
    await press(ta, 'F', { code: 'KeyF', metaKey: true, shiftKey: true })
    expect(host.querySelector('.scratch.is-left')).not.toBeNull()
    close()
    await open()
    expect(host.querySelector('.scratch.is-left')).not.toBeNull()
  })

  it('★ 字已经不是离开时那份了:放末尾,旧历史不接', async () => {
    const ta = await open()
    write(ta, 'one\ntwo', 1)
    close()
    main = '别处换过的'
    const again = await open()
    expect(again.selectionStart).toBe(5)
    await undo(again)
    expect(again.value, '撤不出另一份字来').toBe('别处换过的')
  })

  it('★ 上次没退干净捡回来的:放末尾', async () => {
    const ta = await open()
    write(ta, 'one\ntwo', 1)
    close()
    recovered = true
    const again = await open()
    expect(again.selectionStart).toBe(7)
    expect(host.textContent).toContain('上次没退干净')
  })

  it('打开还没来得及取回字就收了:不拿那张白纸盖掉记着的', async () => {
    const ta = await open()
    write(ta, 'one\ntwo', 1)
    close()
    render()
    close()
    const again = await open()
    expect(again.selectionStart).toBe(1)
  })
})

describe('TAB / ⇧TAB', () => {
  const tab = (ta: HTMLTextAreaElement, init: KeyboardEventInit = {}): Promise<KeyboardEvent> => press(ta, 'Tab', { code: 'Tab', ...init })
  const sel = (ta: HTMLTextAreaElement): unknown[] => [ta.selectionStart, ta.selectionEnd, ta.selectionDirection]

  it('★★ 没选区:对齐上一行,再按补两格;⇧TAB 退;一下撤一步;光标哪儿都不去', async () => {
    const ta = await open()
    write(ta, '    a\nb')
    const e = await tab(ta)
    expect(e.defaultPrevented, '不拦的话浏览器把光标送到旁边的按钮上去了').toBe(true)
    expect([ta.value, main]).toEqual(['    a\n    b', '    a\n    b'])
    await tab(ta)
    expect(ta.value).toBe('    a\n      b')
    await tab(ta, { shiftKey: true })
    expect(ta.value).toBe('    a\n    b')
    await undo(ta)
    expect(ta.value).toBe('    a\n      b')
    await undo(ta)
    await undo(ta)
    expect(ta.value).toBe('    a\nb')
    expect(document.activeElement).toBe(ta)
  })

  it('★★ 选着一段:整段挪,选区和方向都留着,能接着按;一步撤回', async () => {
    const ta = await open()
    write(ta, 'ab\n  cd\nef')
    ta.setSelectionRange(0, 7, 'backward')
    await tab(ta)
    expect(ta.value).toBe('  ab\n    cd\nef')
    expect(sel(ta)).toEqual([0, 11, 'backward'])
    await tab(ta, { shiftKey: true })
    await tab(ta, { shiftKey: true })
    expect(ta.value).toBe('ab\ncd\nef')
    await undo(ta)
    expect(ta.value).toBe('ab\n  cd\nef')
  })

  it('⌃U 3 TAB:挪三下', async () => {
    const ta = await open()
    write(ta, 'a')
    await press(ta, 'u', { code: 'KeyU', ctrlKey: true })
    await press(ta, '3', { code: 'Digit3' })
    await tab(ta)
    expect(ta.value).toBe('      a')
  })

  it('顶格了再退:说一声', async () => {
    const ta = await open()
    write(ta, 'a')
    await tab(ta, { shiftKey: true })
    expect([ta.value, currentMessage()]).toEqual(['a', '已经顶格了'])
  })

  it('组字的时候不接', async () => {
    const ta = await open()
    write(ta, 'a')
    const e = await tab(ta, { isComposing: true })
    expect([ta.value, e.defaultPrevented]).toEqual(['a', false])
  })

  it('★ 工具菜单开着时照旧换分组,字不动', async () => {
    const ta = await open()
    write(ta, '{"a":1}')
    ta.setSelectionRange(0, 7)
    await press(ta, 'k', { code: 'KeyK', metaKey: true })
    expect(host.ownerDocument.querySelector('.scratch__toolsmenu')).not.toBeNull()
    const rows = (): number => document.querySelectorAll('.scratch__toolitem').length
    const few = rows()
    await tab(ta)
    expect(ta.value).toBe('{"a":1}')
    expect(rows(), '换成「全部」,条数该变多').toBeGreaterThan(few)
  })
})

describe('结果抽屉', () => {
  const JSON_TEXT = '{"a":{"b":[1,2]},"名字":"甲\\n乙","空":{}}'
  const box = (): HTMLElement | null => host.querySelector('.scratch__resultdrawer')
  const rows = (): string[] => [...host.querySelectorAll<HTMLElement>('.jtree__row')].map((r) => r.textContent!.replace(/^[▾▸ ]\s*/, ''))
  const at = (): HTMLElement => document.activeElement as HTMLElement
  const here = (): string => at().textContent!.replace(/^[▾▸ ]\s*/, '')
  const key = (k: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> => press(at(), k, init)
  const taken = (): string | undefined => ringSnapshot().entries[0]

  /** 摊开一段 JSON,光标走进抽屉(⌃X o 那一下由 App 发起,落点是它)。 */
  const openTree = async (into = true): Promise<HTMLTextAreaElement> => {
    resetKillRing()
    const ta = await open()
    write(ta, JSON_TEXT)
    ta.setSelectionRange(0, JSON_TEXT.length)
    await press(ta, 'k', { code: 'KeyK', metaKey: true })
    const tool = [...document.querySelectorAll<HTMLElement>('.scratch__toolitem')].find((b) => b.textContent?.includes('可视化'))!
    await act(async () => {
      // 真鼠标按下去就把光标带到按钮上了,除非有人拦着;jsdom 不做这一步。
      if (tool.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))) tool.focus()
      tool.click()
    })
    expect(document.activeElement, '摊开之后光标还在正文里,接着写就是接着写').toBe(ta)
    if (into) act(() => resultDrawer()!.focus())
    return ta
  }

  it('★★ 进来落在头一行;n / p、↓ / ↑、⌃N / ⌃P、⌃U 2 n、g / ⇧G 走行', async () => {
    await openTree()
    expect(rows()).toEqual(['{ 3 个键 }', 'a: { 1 个键 }', 'b: [ 2 项 ]', '名字: "甲\n乙"', '空: { 0 个键 }'])
    expect(here()).toBe('{ 3 个键 }')
    await key('n')
    expect(here()).toBe('a: { 1 个键 }')
    await key('ArrowDown')
    expect(here()).toBe('b: [ 2 项 ]')
    await key('p')
    await key('ArrowUp')
    expect(here()).toBe('{ 3 个键 }')
    await key('n', { code: 'KeyN', ctrlKey: true })
    expect(here()).toBe('a: { 1 个键 }')
    await key('u', { code: 'KeyU', ctrlKey: true })
    await key('2', { code: 'Digit2' })
    await key('n')
    expect(here()).toContain('名字')
    await key('G')
    expect(here()).toContain('空')
    await key('g')
    expect(here()).toBe('{ 3 个键 }')
  })

  it('★ TAB / ⏎ / 空格 收放;光标留在这一行;没有下级的说一声', async () => {
    await openTree()
    await key('n')
    expect(at().getAttribute('aria-expanded')).toBe('true')
    expect((await key('Tab')).defaultPrevented, '不拦的话焦点会走到旁边的按钮上').toBe(true)
    expect(rows()).toHaveLength(4)
    expect([here(), at().getAttribute('aria-expanded')]).toEqual(['a: { 1 个键 }', 'false'])
    await key('Enter')
    expect(rows()).toHaveLength(5)
    await key(' ')
    expect(rows()).toHaveLength(4)
    for (const [k, on] of [['G', '空'], ['p', '名字']]) {
      await key(k)
      expect(here()).toContain(on)
      await key('Tab')
      expect(currentMessage()).toBe('这一行没有下级')
    }
  })

  it('★★ ⌥W 和 w 复制这一行的值:字符串不带引号,一段照 JSON 写开', async () => {
    await openTree()
    await key('n')
    await key('w')
    expect(taken()).toBe('{\n  "b": [\n    1,\n    2\n  ]\n}')
    await key('G')
    await key('p')
    const e = await key('∑', { code: 'KeyW', altKey: true })
    expect([taken(), e.defaultPrevented]).toEqual(['甲\n乙', true])
    expect(currentMessage()).toContain('已复制这一行的值')
  })

  it('⌥W:选着字就复制选中的', async () => {
    await openTree()
    getSelection()!.selectAllChildren(host.querySelector('.jtree__key')!)
    await key('w')
    expect(taken()).toBe('a: ')
    getSelection()!.removeAllRanges()
  })

  it('★ v 换图形再换回来,光标一直在抽屉里;图形里没有行可走', async () => {
    await openTree()
    await key('n')
    await key('v')
    expect(host.querySelector('.jgraph')).not.toBeNull()
    expect(at()).toBe(box())
    expect((await key('n')).defaultPrevented).toBe(false)
    await key('w')
    expect([taken(), currentMessage()]).toEqual([undefined, '图形里没有「这一行」—— 按 v 换成树形再复制'])
    await key('v')
    expect(at().closest('.jtree')).not.toBeNull()
  })

  it('★★ q、Esc、✕ 收起它,光标回正文;纸还开着', async () => {
    const ta = await openTree()
    const again = async (): Promise<void> => {
      await act(async () => host.querySelector<HTMLElement>('.scratch__resulttoggle')!.click())
      act(() => resultDrawer()!.focus())
      expect(at().closest('.scratch__resultdrawer')).toBe(box())
    }
    await key('q')
    expect([box(), at()]).toEqual([null, ta])
    expect(resultDrawer()).toBeNull()
    await again()
    await key('Escape')
    expect([box(), at()]).toEqual([null, ta])
    await again()
    await act(async () => host.querySelector<HTMLElement>('.scratch__viewclose')!.click())
    expect([box(), at()]).toEqual([null, ta])
  })

  it('去正文转一圈再回来,接着原来那一行', async () => {
    const ta = await openTree()
    await key('n')
    await key('n')
    ta.focus()
    act(() => resultDrawer()!.focus())
    expect(here()).toBe('b: [ 2 项 ]')
    act(() => box()!.focus()) // 点了一下空白处
    await key('n')
    expect(here(), '头一步先落回原来那一行').toBe('b: [ 2 项 ]')
  })

  it('★★ 草稿纸自己那几条在这儿照样算数:⌘S 存的是草稿,⌘⇧F 换大小,⌘K 开工具菜单', async () => {
    const ta = await openTree()
    await key('f', { code: 'KeyF', metaKey: true, shiftKey: true })
    expect(host.querySelector('.scratch.is-left')).not.toBeNull()
    expect(at().closest('.scratch__resultdrawer'), '换大小不挪光标').toBe(box())
    await key('k', { code: 'KeyK', metaKey: true })
    expect(document.querySelector('.scratch__toolsmenu')).not.toBeNull()
    expect(at(), '菜单的按键由正文那个框接').toBe(ta)
    await key('Escape')
    act(() => resultDrawer()!.focus())
    await key('s', { code: 'KeyS', metaKey: true })
    expect([saved, ta.value]).toEqual([[JSON_TEXT], ''])
  })
})

describe('算一行', () => {
  it('★ 给它绑了直接键的话那一记也算数,带 ⌃U 就写上去', async () => {
    kbRef.current = { ...KB, 'scratch-eval': 'meta+ctrl+e' }
    const ta = await open()
    write(ta, '3 * 4')
    const once = (): Promise<KeyboardEvent> => press(ta, 'e', { code: 'KeyE', ctrlKey: true, metaKey: true })
    expect((await once()).defaultPrevented).toBe(true)
    expect([ta.value, currentMessage()]).toEqual(['3 * 4', '3 * 4 = 12'])
    await press(ta, 'u', { code: 'KeyU', ctrlKey: true })
    await once()
    expect(ta.value).toBe('3 * 4 = 12')
    await undo(ta)
    expect(ta.value).toBe('3 * 4')
  })
})
