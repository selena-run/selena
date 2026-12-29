// @vitest-environment jsdom
//
// 输入框和草稿纸里的逐个替换,从按键走到正文。底栏用真的;⌃⌥⇧5 本来由主进程送来,这里直接调
// `queryReplace(true)`。代码编辑器那半在 editor/editor-replace.test.ts。
//
// ⚠️ 桥必须先立、再动态 import(ui-shared 加载时就读 window.api.platform)。

import { act, type JSX } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultKeybindings } from '../../shared/store'

/** 主进程送来一条命令。 */
let arrive: (id: string) => void
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText() {}, readText: async () => '' },
  shortcuts: {
    noteLocalCommand() {},
    cancelLeader() {},
    onLocalCommand: (f: (id: string) => void) => void (arrive = f),
    onLeader() {},
    onRepeat() {}
  }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useFieldFallback } = await import('./emacs-field-fallback')
const { configureCancelRouting, resetCancelStack } = await import('./cancel-stack')
const { currentMessage, message, resetEcho } = await import('./echo')
const { runEmacsInField } = await import('./emacs-keys')
const { configureIsearch, resetIsearch, startIsearch, toggleWordSearch } = await import('./isearch')
const { Minibuffer, resetMinibuffer } = await import('./minibuffer')
const { runTextPointCommand } = await import('./point')
const { resetPrefixArg, startCommandArgs } = await import('./prefix-arg')
const { queryReplace, replacing } = await import('./query-replace')
const { writeValue } = await import('./text-edit')
const { fieldMarks, pushFieldMark } = await import('./text-mark')
const { eventSignature, kbRef } = await import('./ui-shared')

type Field = HTMLTextAreaElement | HTMLInputElement

// jsdom 没有排版。
Range.prototype.getBoundingClientRect ??= () => new DOMRect()

let root: Root
let el: Field
const pushed = vi.fn()

function App(): JSX.Element {
  useFieldFallback()
  return (
    <>
      <textarea className="f" />
      <input className="one" type="text" />
      <button className="else" />
      <Minibuffer />
    </>
  )
}

const settle = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 5)))

/** 按一下。没人接的可打印字符替浏览器打进去(只读的框打不进)。 */
function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const on = document.activeElement ?? document.body
  const code = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key
  const e = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...init })
  act(() => void on.dispatchEvent(e))
  const typed = !e.defaultPrevented && key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey
  if (typed && (on instanceof HTMLTextAreaElement || on instanceof HTMLInputElement) && !on.readOnly)
    act(() => on.setRangeText(key, on.selectionStart!, on.selectionEnd!, 'end'))
  return e
}

const bar = (): HTMLInputElement | null => document.querySelector<HTMLInputElement>('.minibuf input')
const prompt = (): string => document.querySelector('.minibuf')?.textContent ?? ''
async function reply(text: string): Promise<void> {
  const box = bar()!
  act(() => writeValue(box, text, text.length, text.length))
  press('Enter')
  await settle()
}

function fill(css: string, value: string, from = 0, to = from): void {
  el = document.querySelector<Field>(css)!
  el.focus()
  act(() => writeValue(el, value, from, to))
}
async function start(from: string, to: string): Promise<void> {
  act(() => queryReplace(true))
  await settle()
  await reply(from)
  await reply(to)
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>'
  kbRef.current = { ...defaultKeybindings('darwin') }
  resetCancelStack()
  resetPrefixArg()
  startCommandArgs()
  configureCancelRouting({ signatureOf: () => kbRef.current.cancel, signatureFor: eventSignature, capturing: () => false })
  resetEcho()
  pushed.mockClear()
  configureIsearch({ siteNow: () => ({}) as never, pushSite: pushed, replace: () => queryReplace(false) })
  root = createRoot(document.getElementById('root') as HTMLElement)
  act(() => root.render(<App />))
})
afterEach(() => {
  if (replacing()) press('q')
  act(() => {
    resetMinibuffer()
    resetIsearch()
  })
  act(() => root.unmount())
})

describe('一处一处地问', () => {
  it('问两句再开始;y 换、n 跳过,光标跟着走,说清楚第几处', async () => {
    fill('.f', 'cat dog cat dog cat')
    await start('cat', 'bird')
    expect(currentMessage()).toMatch('1/3 把「cat」换成「bird」')
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, 3])
    press('y')
    expect([el.value, el.selectionStart, el.selectionEnd]).toEqual(['bird dog cat dog cat', 9, 12])
    press('n')
    press('y')
    expect(el.value).toBe('bird dog cat dog bird')
    expect(currentMessage()).toBe('换了 2 处')
    expect([replacing(), el.readOnly, el.selectionStart, el.selectionEnd]).toEqual([false, false, 21, 21])
    expect(pushed).toHaveBeenCalledTimes(1)
  })

  it('出发的地方进 mark 的历史:换到老远也回得来,没有在选', async () => {
    fill('.f', 'x cat dog cat', 1)
    await start('cat', 'bird')
    press('y')
    press('y')
    expect([el.selectionStart, fieldMarks(el)]).toEqual([15, { mark: 1, active: false, ring: [] }])
  })

  // 期望值都是真 Emacs 29.3 跑出来的(历史里的旧标记,最近的在前)。
  describe('旧标记各跟各的字走', () => {
    /** 从开头换起,`marks` 依次设过。返回换完之后历史里的那几个。 */
    async function run(text: string, marks: number[], [from, to]: [string, string], keys: string): Promise<readonly number[]> {
      fill('.f', text)
      for (const at of marks) act(() => pushFieldMark(el, at))
      await start(from, to)
      for (const k of keys) press(k)
      const { mark, active, ring } = fieldMarks(el)
      expect([mark, active]).toEqual([0, false])
      return ring
    }
    const five = 'aa bb aa bb aa'

    it.each<[string, [string, string], string, number[]]>([
      ['一处一处换', ['aa', 'ccc'], 'yyy', [11, 10, 7, 7]],
      ['! 一下全换', ['aa', 'ccc'], '!', [11, 10, 7, 7]],
      ['换短了', ['aa', 'c'], '!', [7, 6, 5, 5]],
      ['换上一样长的', ['aa', 'cc'], '!', [9, 8, 6, 6]],
      ['删掉', ['aa', ''], '!', [5, 4, 4, 4]],
      ['只换第一处', ['aa', 'ccc'], 'yq', [10, 9, 8, 7]],
      ['换了又撤', ['aa', 'ccc'], 'yyuq', [10, 9, 7, 7]]
    ])('%s:贴在词尾的跟到新词尾,夹在词里的停在词头', async (_, ask, keys, ring) => {
      expect(await run(five, [6, 7, 8, 9], ask, keys)).toEqual(ring)
    })

    it('在行尾加字:停在那儿的跟到加的字后面', async () => {
      expect(await run('ab\nab', [2, 3, 5], ['$', ';'], '!')).toEqual([7, 4, 3])
    })

    it('⌃/ 撤掉整轮:各回各的;再重做也对得上', async () => {
      await run(five, [6, 7, 8, 9], ['aa', 'ccc'], 'yy!')
      press('/', { ctrlKey: true, code: 'Slash' })
      expect([el.value, fieldMarks(el)]).toEqual([five, { mark: 0, active: false, ring: [9, 8, 6, 6] }])
      act(() => void runEmacsInField('redo', el))
      expect([el.value, fieldMarks(el).ring]).toEqual(['ccc bb ccc bb ccc', [11, 10, 7, 7]])
    })

    it('连着两轮,一轮一轮撤:各走各的', async () => {
      await run('aaa b', [3, 2, 1], ['a', 'xy'], 'y!')
      el.setSelectionRange(0, 0)
      await start('x', '')
      press('!')
      expect(fieldMarks(el).ring.slice(-3)).toEqual([1, 2, 3])
      act(() => void runEmacsInField('undo', el))
      expect([el.value, fieldMarks(el).ring.slice(-3)]).toEqual(['xyxyxy b', [2, 4, 6]])
      act(() => void runEmacsInField('undo', el))
      expect([el.value, fieldMarks(el).ring.slice(-3)]).toEqual(['aaa b', [1, 2, 3]])
      act(() => void runEmacsInField('redo', el))
      expect([el.value, fieldMarks(el).ring.slice(-3)]).toEqual(['xyxyxy b', [2, 4, 6]])
    })
  })

  it('一记 ⌃/ 撤掉整轮,光标回到开始的地方', async () => {
    fill('.f', 'a a a', 1)
    act(() => writeValue(el, 'a a a', 1, 1))
    await start('a', 'long')
    for (const k of 'yy') press(k)
    expect(el.value).toBe('a long long')
    press('/', { ctrlKey: true, code: 'Slash' })
    expect([el.value, el.selectionStart]).toEqual(['a a a', 1])
  })

  it('正换着的时候按 ⌃/:先停下,再撤掉整轮', async () => {
    fill('.f', 'a a a')
    await start('a', 'b')
    press('y')
    press('/', { ctrlKey: true, code: 'Slash' })
    expect([replacing(), el.value]).toEqual([false, 'a a a'])
  })

  it('问着的时候主进程送来别的命令(⌃X U):先停下,那条命令轮到的是正文', async () => {
    fill('.f', 'a a a')
    await start('a', 'b')
    press('y')
    act(() => arrive('undo'))
    expect([replacing(), el.readOnly, el.value]).toEqual([false, false, 'b a a'])
    expect(document.activeElement).toBe(el)
  })

  it('⌃G 停下,换过的留着', async () => {
    fill('.f', 'a a a')
    await start('a', 'b')
    press('y')
    press('g', { ctrlKey: true })
    expect([replacing(), el.value, currentMessage()]).toEqual([false, 'b a a', '换了 1 处'])
  })

  it('打错的字不落进正文,只说能按什么;说明一直留着', async () => {
    fill('.f', 'a a')
    await start('a', 'b')
    for (const k of 'x ') press(k)
    expect([el.value, replacing()]).toEqual(['a a', true])
    expect(currentMessage()).toMatch('y 换')
    await settle()
    press('?')
    expect(currentMessage()).toMatch('y 换')
    press('y')
    expect(currentMessage()).toMatch('2/2')
  })

  it('组字中的按键不归它', async () => {
    fill('.f', 'a a')
    await start('a', 'b')
    press('y', { isComposing: true } as KeyboardEventInit)
    press('y', { keyCode: 229 } as KeyboardEventInit)
    expect(el.value).toBe('a a')
  })

  it('点别处、焦点走了就停,不把焦点抢回来', async () => {
    fill('.f', 'a a')
    await start('a', 'b')
    act(() => document.querySelector<HTMLElement>('.else')!.focus())
    await settle()
    expect([replacing(), el.readOnly, document.activeElement?.className]).toEqual([false, false, 'else'])
  })

  it('那块正文整个没了(标签关了):接下来的键还给别处', async () => {
    fill('.f', 'a a')
    await start('a', 'b')
    const home = el.parentElement!
    el.remove() // 摘掉的元素不一定发 focusout
    const e = press('x')
    home.prepend(el)
    expect([e.defaultPrevented, replacing()]).toEqual([false, false])
  })

  it('正文被别处改了就停,不往错的地方换', async () => {
    fill('.f', 'a a')
    await start('a', 'b')
    act(() => writeValue(el, 'zz a a', 0, 0))
    press('y')
    expect([replacing(), el.value]).toEqual([false, 'zz a a'])
    expect(currentMessage()).toMatch('正文刚被别处改了')
  })
})

describe('在哪儿找', () => {
  it('有选区只在选区里', async () => {
    fill('.f', 'a a a a', 2, 5)
    await start('a', 'b')
    press('!')
    expect([el.value, currentMessage()]).toEqual(['a b b a', '换了 2 处'])
  })

  it('⌃⎵ 选的也算,换完不会又从那儿选起来', async () => {
    fill('.f', 'a a a a')
    act(() => void runTextPointCommand('set-mark', el))
    act(() => el.setSelectionRange(0, 3))
    await start('a', 'b')
    for (const k of 'nn') press(k)
    act(() => void runTextPointCommand('end-of-buffer', el))
    expect(el.selectionStart).toBe(el.selectionEnd)
  })

  it('从光标往后;后面没有就说前面有几处', async () => {
    fill('.f', 'a a b', 4)
    await start('a', 'x')
    expect(replacing()).toBe(false)
    expect(currentMessage()).toMatch('光标往后没有「a」,前面有 2 处')
  })

  it('单行框:换上去的换行变成空格', async () => {
    fill('.one', 'a,b')
    await start(',', '\\n')
    press('y')
    expect(el.value).toBe('a b')
  })

  it('只读的框、不在打字的地方:说一声,不弹底栏', async () => {
    fill('.f', 'a')
    el.readOnly = true
    act(() => queryReplace(true))
    await settle()
    expect([bar(), currentMessage()]).toEqual([null, '这里是只读的,改不了'])
    act(() => message(''))
    act(() => document.querySelector<HTMLElement>('.else')!.focus())
    act(() => queryReplace(true))
    await settle()
    expect([bar(), currentMessage()]).toEqual([null, '先把光标放到代码、输入框或者草稿纸里'])
  })
})

describe('那两句问话', () => {
  it('写坏的正则:说哪儿坏了,接着问,打过的还在', async () => {
    fill('.f', 'a')
    act(() => queryReplace(true))
    await settle()
    await reply('(a')
    expect(bar()!.value).toBe('(a')
    expect(prompt()).toMatch('这条正则写坏了')
    await reply('(a)')
    await reply('[\\1]')
    press('y')
    expect(el.value).toBe('[a]')
  })

  it('第二句空着 = 删掉;第一句空着 = 再来一次', async () => {
    fill('.f', 'xa xa')
    await start('x', '')
    press('!')
    expect(el.value).toBe('a a')
    fill('.f', 'xx')
    act(() => queryReplace(true))
    await settle()
    await reply('')
    expect(currentMessage()).toMatch('1/2 删掉「x」')
  })

  it('问到一半退掉:什么都没发生', async () => {
    fill('.f', 'a')
    act(() => queryReplace(true))
    await settle()
    await reply('a')
    press('g', { ctrlKey: true })
    await settle()
    expect([bar(), replacing(), el.value]).toEqual([null, false, 'a'])
  })
})

describe('搜到一半按 ⌥⇧5', () => {
  const search = (word: string): void => {
    act(() => void startIsearch('forward', { kind: 'field', el: el as HTMLTextAreaElement }))
    for (const ch of word) press(ch)
  }
  const swap = async (): Promise<void> => {
    press('ﬁ', { code: 'Digit5', altKey: true, shiftKey: true })
    await settle()
  }

  it('直接问换成什么,从停着的那一处算起;特殊字符照原样找', async () => {
    fill('.f', 'a. ab a. a.', 1)
    search('a.')
    await swap()
    expect(prompt()).toMatch('把「a.」换成')
    await reply('$1')
    expect([el.selectionStart, el.selectionEnd]).toEqual([6, 8])
    press('!')
    expect(el.value).toBe('a. ab $1 $1')
  })

  // 真 Emacs:搜索出发的地方、停着的那一处的开头,两个都记。
  it('两个出发的地方都进 mark 的历史', async () => {
    fill('.f', 'aa foo bb foo', 1)
    search('foo')
    await swap()
    await reply('XYZW')
    press('!')
    expect([el.value, fieldMarks(el)]).toEqual(['aa XYZW bb XYZW', { mark: 3, active: false, ring: [1] }])
  })

  it('搜的时候是正则、整词、分大小写,换的时候也是', async () => {
    fill('.f', 'a1 b a2')
    search('')
    press('r', { altKey: true })
    for (const ch of 'a.') press(ch)
    await swap()
    expect(prompt()).toMatch('把「a.」换成')
    await reply('<$&>')
    press('!')
    expect(el.value).toBe('<a1> b <a2>')

    fill('.f', 'foobar foo foo')
    search('')
    act(() => void toggleWordSearch(null))
    for (const ch of 'foo') press(ch)
    await swap()
    await reply('x')
    press('!')
    expect(el.value).toBe('foobar x x')

    fill('.f', 'foo Foo foo')
    search('foo')
    press('c', { altKey: true })
    await swap()
    await reply('x')
    press('!')
    expect(el.value).toBe('x Foo x')
  })

  it('正则写到一半:回到第一句,说哪儿写坏了', async () => {
    fill('.f', 'a[ b')
    search('')
    press('r', { altKey: true })
    for (const ch of 'a[') press(ch)
    await swap()
    expect(prompt()).toMatch('写坏了')
    expect(bar()!.value).toBe('a[')
    await reply('a.')
    await reply('x')
    press('!')
    expect(el.value).toBe('x b')
  })

  it('还没打字:照原样找的那种,从第一句问起', async () => {
    fill('.f', 'ab a.')
    search('')
    await swap()
    expect(prompt()).toMatch('换掉什么')
    await reply('a.')
    await reply('x')
    press('!')
    expect(el.value).toBe('ab x')
  })

  it('两边不同时开着:换到一半又搜起来(M-x、宏里来的那种,没有一记键可听),换的那边先收掉', async () => {
    fill('.f', 'cat dog cat')
    await start('cat', 'bird')
    press('y')
    act(() => void startIsearch('backward', { kind: 'field', el: el as HTMLTextAreaElement }))
    expect([replacing(), el.readOnly]).toEqual([false, false])
    press('d') // 进查询串,不是答它的话
    expect(currentMessage()).toMatch(/^往上找:d/)
    expect(el.value).toBe('bird dog cat')
  })
})
