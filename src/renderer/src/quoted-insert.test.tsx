// @vitest-environment jsdom
//
// `⌃Q` 等着的那一段:等的时候键盘归谁、什么算不等了、插不了的说没说。哪个键是哪个字符在
// emacs/quoted-char.test.ts。
//
// ⚠️ 桥必须先立、再动态 import(ui-shared 加载时就读 window.api.platform)。同 emacs-keys.test.ts。

import { act, type JSX } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MacroNote } from '../../shared/api/shortcuts'
import type { LeaderSignal } from '../../shared/keybinds'
import { defaultKeybindings } from '../../shared/store'

/** 主进程那半边停没停(设置页录键同一个开关)。 */
let mainStopped = false
const leaders = new Set<(view: LeaderSignal | null) => void>()
let arrive: (id: string) => void = () => {}
const noted: MacroNote[] = []
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') },
  shortcuts: {
    setCapture: (on: boolean) => void (mainStopped = on),
    noteLocalCommand: (n: MacroNote) => void noted.push(n),
    onLeader: (f: (view: LeaderSignal | null) => void) => (leaders.add(f), () => void leaders.delete(f)),
    onAppCommand: (f: typeof arrive) => ((arrive = f), () => {}),
    onRepeat: () => () => {},
    onDescribeArm: () => () => {},
    onDescribeKey: () => () => {}
  }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useFieldFallback } = await import('./emacs-field-fallback')
const { currentMessage, resetEcho } = await import('./echo')
const { resetKillRing, answerChar } = await import('./kill-ring')
const { imeSwitch, isTextInputParked, useLeaderImePark } = await import('./leader-ime')
const { runEmacsInField, setMacroRecording } = await import('./emacs-keys')
const { pushMinus, resetPrefixArg, startCommandArgs, usedArg } = await import('./prefix-arg')
const { kbRef, shortcutCaptureRef } = await import('./ui-shared')
startCommandArgs()

type Field = HTMLTextAreaElement | HTMLInputElement
type Mods = Partial<Record<'ctrl' | 'alt' | 'shift' | 'meta' | 'composing' | 'repeat', boolean>>

let root: Root

function Host({ line = false }: { line?: boolean }): JSX.Element {
  useLeaderImePark()
  useFieldFallback()
  return (
    <>
      {line ? <input className="f" defaultValue="ab" /> : <textarea className="f" defaultValue="ab" />}
      <input className="other" />
    </>
  )
}

/** 光标停在 a 和 b 中间。 */
function open(line = false): Field {
  act(() => root.render(<Host line={line} />))
  const el = document.querySelector<Field>('.f')!
  el.focus()
  el.setSelectionRange(1, 1)
  return el
}

/** 按一记,返回被接住没有。没人接的可打印字符照浏览器那样打进去。 */
function press(key: string, code: string, m: Mods = {}): boolean {
  const el = document.activeElement as Field
  const e = new KeyboardEvent('keydown', {
    key,
    code,
    bubbles: true,
    cancelable: true,
    ctrlKey: !!m.ctrl,
    altKey: !!m.alt,
    shiftKey: !!m.shift,
    metaKey: !!m.meta,
    isComposing: !!m.composing,
    repeat: !!m.repeat
  })
  act(() => void el.dispatchEvent(e))
  if (!e.defaultPrevented && key.length === 1 && !m.ctrl && !m.alt && !m.meta) el.setRangeText(key, el.selectionStart!, el.selectionEnd!, 'end')
  return e.defaultPrevented
}
const ctrl = (k: string, m: Mods = {}): boolean => press(k, `Key${k.toUpperCase()}`, { ...m, ctrl: true })
const quote = (): boolean => ctrl('q')
const digits = (s: string): void => [...s].forEach((d) => void press(d, `Digit${d}`))
/** 还等着吗:主进程那半边和渲染层这半边。 */
const waiting = (): boolean[] => [mainStopped, shortcutCaptureRef.current]

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
  kbRef.current = { ...defaultKeybindings('darwin') }
  noted.length = 0
  setMacroRecording(false)
  resetPrefixArg()
  resetKillRing()
  resetEcho()
})
afterEach(() => {
  act(() => window.dispatchEvent(new Event('blur'))) // 没收掉的等待别漏进下一条
  act(() => root.unmount())
  expect(waiting()).toEqual([false, false])
})

describe('⌃Q 之后的那一记', () => {
  it('等着:提示一直挂着,快捷键和输入法都停掉;插完全还回去', () => {
    const el = open()
    expect(quote()).toBe(true)
    expect(currentMessage()).toMatch(/^照字面插入:按下一个键/)
    expect([waiting(), isTextInputParked(), imeSwitch(el)]).toEqual([[true, true], true, null])
    expect(press('x', 'KeyX')).toBe(true)
    expect([el.value, el.selectionStart]).toEqual(['axb', 2])
    expect([waiting(), isTextInputParked(), currentMessage() || '']).toEqual([[false, false], false, ''])
  })

  it.each<[string, () => void, string, string]>([
    ['TAB', () => press('Tab', 'Tab'), 'a\tb', '插入了TAB'],
    ['⌃J', () => ctrl('j'), 'a\nb', '插入了换行'],
    ['⏎', () => press('Enter', 'Enter'), 'a\nb', '插入了换行'],
    ['⌥⎵', () => press('\xa0', 'Space', { alt: true }), 'a\xa0b', '插入了不断开的空格(U+00A0)'],
    ['⌥X(合成字形不算数)', () => press('≈', 'KeyX', { alt: true }), 'aøb', '']
  ])('%s:照字面插,看不见的说一声', (_n, key, out, said) => {
    const el = open()
    quote()
    key()
    expect([el.value, currentMessage() || '']).toEqual([out, said])
  })

  it('单按 ⌃ ⌥ ⇧ 不算一记,⌃Q 按住没松也不算', () => {
    const el = open()
    quote()
    press('Shift', 'ShiftLeft', { shift: true })
    ctrl('q', { repeat: true })
    expect(waiting()).toEqual([true, true])
    press('X', 'KeyX', { shift: true })
    expect(el.value).toBe('aXb')
  })

  it('一次就是一步撤销;选着的那段不换掉', () => {
    const el = open()
    el.setSelectionRange(0, 1)
    quote()
    press('x', 'KeyX')
    expect([el.value, el.selectionStart, el.selectionEnd]).toEqual(['axb', 2, 2])
    press('/', 'Slash', { ctrl: true })
    expect(el.value).toBe('ab')
  })
})

describe('数字按八进制', () => {
  it('101 ⏎ = A:一位一位报着是什么,⏎ 只是打完了', () => {
    const el = open()
    quote()
    digits('101')
    expect(currentMessage()).toBe('照字面插入:八进制 101 = 「A」 · 回车插进去')
    expect(press('Enter', 'Enter')).toBe(true)
    expect(el.value).toBe('aAb')
  })

  it('★ 打了头一位,主进程的快捷键就还回去(接着按的 ⌃X ⌥M 得有人干);输入法还停着', () => {
    open()
    quote()
    digits('1')
    expect([waiting(), isTextInputParked()]).toEqual([[false, true], true])
    digits('01')
    expect(isTextInputParked()).toBe(true)
  })

  it('接着按别的键:先插进去,那一记照常做它自己的事', () => {
    const el = open()
    quote()
    digits('101')
    expect(press('x', 'KeyX')).toBe(false)
    expect(el.value).toBe('aAxb')
    quote()
    digits('102')
    ctrl('k')
    expect(el.value).toBe('aAxB')
  })

  it('接着按的被主进程拿走了(⌃X、⌥M、⌘ 那些):也先插进去', () => {
    const el = open()
    quote()
    digits('101')
    act(() => leaders.forEach((f) => f({} as LeaderSignal)))
    expect([el.value, waiting()]).toEqual(['aAb', [false, false]])
    quote()
    digits('102')
    act(() => arrive('new-chat'))
    expect([el.value, waiting()]).toEqual(['aABb', [false, false]])
  })

  it('★ 是前缀键收掉的:它那边还等着下一记,输入法等它完事再还(不然中文模式下一个字母就成了拼音)', () => {
    const el = open()
    quote()
    digits('101')
    act(() => leaders.forEach((f) => f({} as LeaderSignal)))
    expect([el.value, isTextInputParked()]).toEqual(['aAb', true])
    act(() => leaders.forEach((f) => f(null)))
    expect([el.readOnly, isTextInputParked()]).toEqual([false, false])
  })

  it('8 和 9 就是它们自己', () => {
    const el = open()
    quote()
    digits('8')
    expect(el.value).toBe('a8b')
  })

  it('不是哪个字符的编码:说清楚,不插', () => {
    const el = open()
    quote()
    digits('154000')
    expect(currentMessage()).toContain('不是哪个字符的编码')
    press('Enter', 'Enter')
    expect([el.value, currentMessage()]).toEqual(['ab', '八进制 154000 不是哪个字符的编码,没有插'])
  })
})

describe('不插了', () => {
  it.each<[string, () => unknown, string]>([
    ['点了一下鼠标', () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })), '不插了'],
    ['按了 ⌘', () => press('Meta', 'MetaLeft', { meta: true }), '⌘ 打不出字符'],
    ['方向键这类没有字符的', () => press('ArrowLeft', 'ArrowLeft'), '没有对应的字符'],
    ['输入法接走了', () => press('Process', 'KeyN', { composing: true }), '被输入法接走了'],
    ['焦点去了别处', () => document.querySelector<Field>('.other')!.focus(), '光标不在那儿了'],
    ['切去别的窗口', () => window.dispatchEvent(new Event('blur')), '光标不在那儿了']
  ])('%s:说一声,键盘全还回去', (_n, leave, said) => {
    const el = open()
    quote()
    act(() => void leave())
    expect([el.value, waiting(), isTextInputParked()]).toEqual(['ab', [false, false], false])
    expect(currentMessage()).toContain(said)
    el.focus()
    el.setSelectionRange(1, 1)
    press('x', 'KeyX')
    expect(el.value).toBe('axb')
  })

  it('⌘C 那一记放行', () => {
    open()
    quote()
    expect(press('c', 'KeyC', { meta: true })).toBe(false)
  })

  it('焦点走了的话,打好的编码也不插', () => {
    const el = open()
    quote()
    digits('101')
    act(() => document.querySelector<Field>('.other')!.focus())
    expect(el.value).toBe('ab')
  })
})

describe('那儿放不下的字符', () => {
  it('单行框里没有第二行', () => {
    const el = open(true)
    quote()
    press('Enter', 'Enter')
    expect([el.value, currentMessage()]).toEqual(['ab', '这个框只有一行,放不下'])
    quote()
    press('Tab', 'Tab')
    expect(el.value).toBe('a\tb')
  })

  // Emacs 里 ⌃G、Esc 也是字面字符,所以取消不了 —— 但输入框里那几个控制字符画不出样子。
  it.each<[string, () => boolean, string]>([
    ['⌃G', () => ctrl('g'), '⌃G'],
    ['Esc', () => press('Escape', 'Escape'), 'ESC'],
    ['⌫', () => press('Backspace', 'Backspace'), 'DEL']
  ])('输入框里的 %s:吃掉它、说一声,不插看不见的', (_n, key, name) => {
    const el = open()
    quote()
    expect(key()).toBe(true)
    expect(el.value).toBe('ab')
    expect(currentMessage()).toBe(`${name} 在这种输入框里看不见,没有插 —— 代码编辑器里可以`)
  })

  it('NUL 哪儿都不插', () => {
    const el = open()
    quote()
    press(' ', 'Space', { ctrl: true })
    expect(el.value).toBe('ab')
    expect(currentMessage()).toMatch(/^NUL 没有插/)
  })
})

describe('⌃U 的份数', () => {
  it('⌃U 3:三份,选中的是一份也一样;算一步', () => {
    const el = open()
    ctrl('u')
    digits('3')
    quote()
    press('x', 'KeyX')
    expect([el.value, el.selectionStart]).toEqual(['axxxb', 4])
    press('/', 'Slash', { ctrl: true })
    expect(el.value).toBe('ab')
  })

  it('⌃U 3 ⌃Q 101:后面的数字是编码,不是份数', () => {
    const el = open()
    ctrl('u')
    digits('3')
    quote()
    digits('101')
    press('Enter', 'Enter')
    expect(el.value).toBe('aAAAb')
  })

  it('负的份数:不等下一记,说一声', () => {
    const el = open()
    ctrl('u')
    pushMinus()
    quote()
    expect([waiting(), !!currentMessage()]).toEqual([[false, false], true])
    press('x', 'KeyX')
    expect(el.value).toBe('axb')
  })

  it('★ 插完还记得带了几份:⌃X z 才照样重复', () => {
    startCommandArgs() // beforeEach 把「再按一记就忘掉」的那道监听拆了,没有它这条恒绿
    open()
    ctrl('u')
    digits('3')
    quote()
    press('x', 'KeyX')
    expect(usedArg()?.n).toBe(3)
  })
})

describe('录宏、放宏', () => {
  it('录下来的是哪个字符,连份数;没插成的不记', () => {
    open()
    setMacroRecording(true)
    ctrl('u')
    digits('2')
    quote()
    press('Tab', 'Tab')
    expect(noted.at(-1)).toMatchObject({ id: 'quoted-insert', text: '\t', n: 2 })
    const before = noted.length
    quote()
    act(() => void document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })))
    expect(noted.length).toBe(before)
  })

  it('★ 放的时候当场就插,不再等人按键', () => {
    const el = open()
    answerChar('\t')
    act(() => void runEmacsInField('quoted-insert', el))
    answerChar(null)
    expect([el.value, waiting()]).toEqual(['a\tb', [false, false]])
  })
})
