// @vitest-environment jsdom
//
// 录一遍、放一遍,结果得一样 —— 录打字和放打字各测各的都绿,合起来照样可能对不上。
//
// 主进程那一跳用假的:记账原样转回来(它只管排先后),重放一律答「归渲染层自己执行」。浏览器自己
// 做的事(打字、退格、方向键挪光标)jsdom 不做,由下面 `key` 替它做;事件次序照 undo-ring.test.ts
// 文首那段在真 Electron 里录下来的。
//
// ⚠️ 桥必须先立、再动态 import(ui-shared 加载时就读 window.api.platform)。同 emacs-keys.test.ts。

import { act, type JSX } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MacroNote } from '../../shared/api/shortcuts'
import { defaultKeybindings } from '../../shared/store'

let recordCb: (on: boolean) => void = () => {}
let stepCb: (note: MacroNote) => void = () => {}
let commandCb: (cmd: string) => void = () => {}
let clip = ''
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: (t: string) => (clip = t), readText: async () => clip },
  shortcuts: {
    onMacroRecord: (f: typeof recordCb) => ((recordCb = f), () => {}),
    onMacroStep: (f: typeof stepCb) => ((stepCb = f), () => {}),
    onMacroCommand: (f: typeof commandCb) => ((commandCb = f), () => {}),
    noteLocalCommand: (note: MacroNote) => act(() => stepCb(note)),
    replayCommand: async () => 'local',
    onRepeat: () => () => {},
    onLeader: () => () => {},
    setCapture: () => {},
    cancelLeader: () => {}
  }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useMacros } = await import('./useMacros')
const { useFieldFallback } = await import('./emacs-field-fallback')
const { typedText } = await import('./macro-record')
const { currentMessage, resetEcho } = await import('./echo')
const { pushDigit, pushMinus, pushUniversal, resetPrefixArg, startCommandArgs, takeArg, takeFullArg } = await import('./prefix-arg')
const { configureKillRingUi, resetKillRing, yankSettled } = await import('./kill-ring')
const { isearchActive, resetIsearch, startIsearch } = await import('./isearch')
const { useEmacsPaging } = await import('./emacs-scroll')
const { configureDabbrev } = await import('./dabbrev')
const { parkTextInput, unparkTextInput } = await import('./leader-ime')
const { kbRef } = await import('./ui-shared')
const { fieldMarks, fieldPoint } = await import('./text-mark')
const { runLocalCommandAtFocus } = await import('./emacs-keys')

type Field = HTMLTextAreaElement | HTMLInputElement
type Mods = { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }

// jsdom 没有排版,这两个得垫:光标走一个字、量命中在哪儿。
Range.prototype.getBoundingClientRect ??= () => new DOMRect()
;(window.getSelection() as unknown as { modify: (how: string, dir: string) => void }).modify = (how, dir) => {
  const el = document.activeElement as HTMLTextAreaElement
  const { selectionStart: a, selectionEnd: b } = el
  const [anchor, focus] = el.selectionDirection === 'backward' ? [b, a] : [a, b]
  const at = Math.max(0, focus + (dir === 'backward' ? -1 : 1))
  const from = how === 'extend' ? anchor : at
  el.setSelectionRange(Math.min(from, at), Math.max(from, at), at < from ? 'backward' : 'forward')
}

let root: Root
/** 那块列表走到第几行。 */
let row = 0
let steps: ReturnType<typeof useMacros>['macroSteps'] = []

function App(): JSX.Element {
  useFieldFallback()
  useEmacsPaging({ current: document.getElementById('scroll') })
  steps = useMacros().macroSteps
  return (
    <>
      <textarea className="f" />
      <input className="one" />
      <textarea className="paper" data-focus-region="scratch" />
      <input className="secret" type="password" />
      <div className="note" contentEditable suppressContentEditableWarning tabIndex={0} />
      <div className="xterm" tabIndex={0} />
      <div
        className="list"
        data-focus-region="tasks"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.ctrlKey ? !/^[nv]$/.test(e.key) : e.key !== 'j') return
          row += takeArg()
          e.preventDefault()
          e.stopPropagation()
        }}
      />
      <input className="inline" onKeyDown={(e) => e.stopPropagation()} />
      <div className="helm" data-layer-transparent="">
        <input className="q" />
      </div>
    </>
  )
}
const $ = <T extends HTMLElement = HTMLTextAreaElement>(css: string): T => document.querySelector<T>(css)!

function edit(el: Field, inputType: string, from: number, to: number, text: string, isComposing = false): void {
  const init = { inputType, data: text, isComposing, bubbles: true }
  el.dispatchEvent(new InputEvent('beforeinput', init))
  el.value = el.value.slice(0, from) + text + el.value.slice(to)
  el.setSelectionRange(from + text.length, from + text.length)
  el.dispatchEvent(new InputEvent('input', init))
}

/** 按一下。没人接的话,替浏览器做它自己会做的那一下。 */
function key(el: HTMLElement, k: string, mods: Mods = {}, code = /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : k): void {
  const e = new KeyboardEvent('keydown', {
    key: k,
    code,
    bubbles: true,
    cancelable: true,
    ctrlKey: !!mods.ctrl,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
    metaKey: !!mods.meta
  })
  el.dispatchEvent(e)
  if (e.defaultPrevented || !(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) return
  const [a, b] = [el.selectionStart!, el.selectionEnd!]
  const go = (to: number): void => el.setSelectionRange(to, to)
  if (k === 'Backspace') {
    if (a < b || a > 0) edit(el, 'deleteContentBackward', a < b ? a : a - 1, b, '')
  }
  else if (k === 'Delete') edit(el, 'deleteContentForward', a, a < b ? b : b + 1, '')
  else if (k === 'ArrowLeft' || (mods.ctrl && k === 'b')) go(a - 1)
  else if (k === 'ArrowRight' || (mods.ctrl && k === 'f')) go(b + 1)
  else if (k === 'Enter' && el instanceof HTMLTextAreaElement) edit(el, 'insertLineBreak', a, b, '\n')
  else if (k.length === 1 && !mods.ctrl && !mods.alt && !mods.meta) edit(el, 'insertText', a, b, k)
}
const type = (el: HTMLElement, text: string): void => {
  for (const ch of text) key(el, ch === '\n' ? 'Enter' : ch)
}

function compose(el: Field, ...shown: string[]): void {
  const from = el.selectionStart!
  let to = el.selectionEnd!
  el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  for (const s of shown) {
    edit(el, 'insertCompositionText', from, to, s, true)
    to = from + s.length
  }
  el.dispatchEvent(new CompositionEvent('compositionend', { data: shown.at(-1), bubbles: true }))
}

function fill(css: string, value: string, at = value.length): Field {
  const el = $<Field>(css)
  el.value = value
  el.focus()
  el.setSelectionRange(at, at)
  return el
}

/** 在 `value` 里从 `at` 录一遍,换回原样再放一遍。返回 [录完的样子, 放完的样子]。 */
async function twice(value: string, at: number, run: (el: Field) => void | Promise<void>): Promise<[string, string]> {
  const el = fill('.f', value, at)
  act(() => recordCb(true))
  await run(el)
  act(() => recordCb(false))
  const look = (): string => `${el.value.slice(0, el.selectionStart!)}|${el.value.slice(el.selectionStart!)}`
  const first = look()
  fill('.f', value, at)
  commandCb('macro-play')
  await vi.waitFor(() => expect(currentMessage()).toMatch(/^(放完了|停在)/))
  expect(currentMessage()).toBe('放完了 1 遍')
  return [first, look()]
}

/** 前缀键、M-x 来的:主进程先记这一步,再让焦点处去做。 */
function prefixed(id: string): void {
  act(() => stepCb(id))
  runLocalCommandAtFocus(id, null)
}

beforeEach(() => {
  // jsdom 的 beforeinput 是真事件,可它不会自己改值 —— 都由 `edit` 做。
  document.body.innerHTML = '<div id="root"></div><div id="scroll"></div>'
  root = createRoot(document.getElementById('root') as HTMLElement)
  kbRef.current = { ...defaultKeybindings('darwin') }
  resetPrefixArg()
  startCommandArgs() // 排在界面自己的订阅前面,同 main.tsx
  resetKillRing()
  resetEcho()
  clip = ''
  act(() => root.render(<App />))
})
afterEach(() => {
  act(() => recordCb(false))
  act(() => root.unmount())
  resetIsearch()
  resetEcho()
})

describe('★ 录一遍、放一遍,结果一样', () => {
  it('打字、退格、换行、往后删', async () => {
    const [a, b] = await twice('xyz', 1, (el) => {
      type(el, 'helo')
      key(el, 'Backspace')
      type(el, 'lo\n')
      key(el, 'Delete')
    })
    expect(a).toBe('xhello\n|z')
    expect(b).toBe(a)
    expect(steps, '连着的合成一步').toEqual([{ kind: 'text', text: 'hello\n\x7f' }])
  })

  it('退格退过了头:连原来的字一起删;表情算一个字', async () => {
    const [a, b] = await twice('ab😀', 4, (el) => {
      type(el, 'x')
      key(el, 'Backspace')
      edit(el, 'deleteContentBackward', 2, 4, '') // 浏览器退掉一个表情是一次、两个 UTF-16 单位
      key(el, 'Backspace')
    })
    expect(a).toBe('a|')
    expect(b).toBe(a)
  })

  it('组字只记上屏的结果,拼音不进来;中间按的键算在组字里', async () => {
    const [a, b] = await twice('', 0, (el) => {
      compose(el, 'n', 'ni', '你')
      compose(el, 'h', 'ha', '') // 取消掉的不算
      type(el, '!')
    })
    expect(a).toBe('你!|')
    expect(b).toBe(a)
    expect(steps).toEqual([{ kind: 'text', text: '你!' }])
  })

  it('夹着 emacs 命令、mac 自己接的 ⌃F、方向键', async () => {
    const [a, b] = await twice('one two three', 0, (el) => {
      type(el, '- ')
      key(el, 'ƒ', { alt: true }, 'KeyF')
      key(el, 'f', { ctrl: true })
      key(el, 'ArrowRight')
      type(el, '*')
      key(el, 'k', { ctrl: true })
      key(el, 'ArrowLeft')
    })
    expect(a).toBe('- one t|*')
    expect(b).toBe(a)
  })

  it('带了 ⌃U 的方向键和 ⌫、正选着的方向键:各记一条命令', async () => {
    const [a, b] = await twice('one two three', 0, (el) => {
      pushUniversal()
      pushDigit(5)
      key(el, 'ArrowRight')
      pushUniversal()
      pushDigit(2)
      key(el, 'Backspace')
      key(el, ' ', { ctrl: true }, 'Space')
      key(el, 'ArrowRight')
      key(el, 'ArrowRight')
      key(el, 'w', { ctrl: true })
      expect(currentMessage()).not.toContain('录不进宏')
    })
    expect(a).toBe('one| three')
    expect(b).toBe(a)
    const step = (id: string, n?: number): object => ({ kind: 'command', id, ...(n && { n }) })
    expect(steps).toEqual([
      ...Array(5).fill(step('forward-char')), // 重复几次就记几条
      step('delete-char', -2),
      step('set-mark'),
      ...Array(2).fill(step('forward-char')),
      step('kill-region')
    ])
  })

  it('粘贴:放的时候粘的是那一刻剪贴板里的', async () => {
    const [a, b] = await twice('', 0, (el) => {
      clip = 'PASTED'
      el.dispatchEvent(new Event('paste', { bubbles: true, cancelable: true }))
      edit(el, 'insertFromPaste', 0, 0, clip)
      type(el, '.')
    })
    expect(a).toBe('PASTED.|')
    expect(b).toBe(a)
    expect(steps.map((s) => s.kind)).toEqual(['command', 'text'])
  })

  it('★ ⌥Z 剪到某个字:答的那个字跟着记,放的时候不再问', async () => {
    const asked = vi.fn(async () => 'o')
    configureKillRingUi(asked)
    const [a, b] = await twice('ab foo boo', 0, async (el) => {
      pushUniversal()
      pushDigit(2)
      key(el, 'Ω', { alt: true }, 'KeyZ')
      await vi.waitFor(() => expect(el.value).toBe(' boo'))
      type(el, '!')
    })
    expect(a).toBe('!| boo')
    expect(b).toBe(a)
    expect(asked).toHaveBeenCalledTimes(1)
    expect(steps).toEqual([
      { kind: 'command', id: 'zap-to-char', n: 2, text: 'o' },
      { kind: 'text', text: '!' }
    ])
  })

  it('★ ⌃Q:记的是插了哪个字符,放的时候不再等人按键', async () => {
    const [a, b] = await twice('xy', 1, (el) => {
      pushUniversal()
      pushDigit(2)
      key(el, 'q', { ctrl: true })
      key(el, 'Tab')
      key(el, 'q', { ctrl: true })
      for (const d of '101') key(el, d, {}, `Digit${d}`)
      key(el, 'Enter')
      type(el, '!')
    })
    expect(a).toBe('x\t\tA!|y')
    expect(b).toBe(a)
    expect(steps).toEqual([
      { kind: 'command', id: 'quoted-insert', n: 2, text: '\t' },
      { kind: 'command', id: 'quoted-insert', text: 'A' },
      { kind: 'text', text: '!' }
    ])
  })

  it('断行、对调、接上一次剪切', async () => {
    const [a, b] = await twice('aa bb cc', 0, async (el) => {
      key(el, '∂', { alt: true }, 'KeyD')
      key(el, 'ArrowRight')
      key(el, 'w', { ctrl: true, alt: true })
      key(el, '∂', { alt: true }, 'KeyD')
      key(el, 'o', { ctrl: true })
      key(el, 'y', { ctrl: true })
      await vi.waitFor(() => expect(el.value).toContain('aabb'))
      key(el, 't', { ctrl: true, alt: true })
    })
    expect(a).toBe(' cc\n aabb|')
    expect(b).toBe(a)
  })

  it('⌥M x 那一组:连着挪缩进、换写法,放出来一样;接着打字不会把挪过的那块盖掉', async () => {
    const [a, b] = await twice('fooBar\nbb\ncc', 0, (el) => {
      const cycle = 'string-inflection-all-cycle'
      const right = 'indent-rigidly-right'
      for (const id of [cycle, cycle, 'mark-whole-buffer', 'indent-rigidly', right, right]) prefixed(id)
      type(el, '!')
    })
    expect(a).toBe('!|  Foo_Bar\n  bb\n  cc')
    expect(b).toBe(a)
  })

  it.each([
    ['=>', 'a      => 1 2\nlonger => 2 3'],
    ['', 'a      => 1 2\nlonger => 2 3']
  ])('⌥M x a r:答的「%s」补到主进程记下的那一步上,放的时候不再问', async (typed, want) => {
    const asked = vi.fn(async () => typed)
    configureKillRingUi(asked)
    const [a, b] = await twice('a => 1 2\nlonger => 2 3', 0, async (el) => {
      prefixed('align-repeat')
      await vi.waitFor(() => expect(el.value).toBe(want))
      type(el, '!')
    })
    expect(a).toBe(`!|${want}`)
    expect(b).toBe(a)
    expect(asked).toHaveBeenCalledTimes(1)
    expect(steps).toEqual([{ kind: 'command', id: 'align-repeat', text: typed }, { kind: 'text', text: '!' }])
  })

  it('★ 停在「接着按 e」里放宏时输入框是摘成只读的:答案隔一拍才到,照样改得进去', async () => {
    configureKillRingUi(vi.fn(async () => '=>'))
    const el = fill('.f', 'a => 1\nlonger => 2', 0)
    act(() => recordCb(true))
    prefixed('align-repeat')
    await vi.waitFor(() => expect(el.value).toContain('a      =>'))
    act(() => recordCb(false))
    fill('.f', 'a => 1\nlonger => 2', 0)
    parkTextInput({ composing: false })
    expect(el.readOnly, '前提:摘着').toBe(true)
    commandCb('macro-play')
    await vi.waitFor(() => expect(currentMessage()).toMatch(/^(放完了|停在)/))
    unparkTextInput()
    expect(el.value).toBe('a      => 1\nlonger => 2')
  })

  it('⌥Z 从 M-x 来、问了没答:那一步留着,下一次答的补在下一次上', async () => {
    const asked = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce(null).mockResolvedValue('b')
    configureKillRingUi(asked)
    const el = fill('.f', 'abab', 0)
    act(() => recordCb(true))
    prefixed('zap-to-char')
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1))
    await yankSettled()
    prefixed('zap-to-char')
    await vi.waitFor(() => expect(el.value).toBe('ab'))
    expect(steps).toEqual([
      { kind: 'command', id: 'zap-to-char' },
      { kind: 'command', id: 'zap-to-char', text: 'b' }
    ])
  })

  it('按句走、剪到句尾、并行、打 %:⌃U 的数字也记着', async () => {
    const [a, b] = await twice('一。二。三\n四', 0, async (el) => {
      key(el, '´', { alt: true }, 'KeyE')
      key(el, '˚', { alt: true }, 'KeyK')
      pushUniversal()
      key(el, 'ˆ', { alt: true, shift: true }, 'Digit6')
      pushUniversal()
      pushDigit(3)
      key(el, 'ﬁ', { alt: true, shift: true }, 'Digit5')
    })
    expect(a).toBe('一。三%%%|四')
    expect(b).toBe(a)
    expect(steps).toEqual([
      { kind: 'command', id: 'forward-sentence' },
      { kind: 'command', id: 'kill-sentence' },
      { kind: 'command', id: 'delete-indentation', n: 4, bare: true },
      { kind: 'command', id: 'goto-match-paren', n: 3 }
    ])
  })

  it('⌥/ 换到第二个候选;要读盘才找得到的,放的时候也等它读完再往下走', async () => {
    const api = (window as unknown as { api: { fs?: unknown } }).api
    api.fs = { listAllFiles: () => new Promise((r) => setTimeout(() => r(['src/yak.ts']), 20)), read: async () => null }
    configureDabbrev({ chat: () => ['zebra2 zebra1'], project: () => ({ id: 'p', open: [] }) })
    const [a, b] = await twice('', 0, async (el) => {
      type(el, 'zeb')
      key(el, '÷', { alt: true }, 'Slash')
      key(el, '÷', { alt: true }, 'Slash')
      type(el, ' ya')
      key(el, '÷', { alt: true }, 'Slash')
      await vi.waitFor(() => expect(el.value).toBe('zebra2 yak.ts'))
      type(el, '!')
    })
    configureDabbrev({ chat: () => [], project: () => null })
    expect(a).toBe('zebra2 yak.ts!|')
    expect(b).toBe(a)
    expect(steps.filter((s) => s.kind === 'command').map((s) => s.id)).toEqual(Array(3).fill('dabbrev-expand'))
  })

  it('按括号走、选、剪', async () => {
    const [a, b] = await twice('f(a, [b]) g', 0, (el) => {
      const alt = { ctrl: true, alt: true }
      key(el, 'ƒ', alt, 'KeyF')
      key(el, '∂', alt, 'KeyD')
      key(el, '\u00a0', alt, 'Space')
      key(el, 'w', { ctrl: true })
      type(el, 'x')
      key(el, '¨', alt, 'KeyU')
      pushUniversal()
      pushDigit(2)
      key(el, '˚', alt, 'KeyK')
    })
    expect(a).toBe('f|')
    expect(b).toBe(a)
    expect(steps.map((s) => (s.kind === 'command' ? [s.id, s.n] : s.kind))).toEqual([
      ['forward-sexp', undefined], ['down-list', undefined], ['mark-sexp', undefined], ['kill-region', undefined],
      'text', ['backward-up-list', undefined], ['kill-sexp', 2] // 剪两段是一条命令,进环也是一条
    ])
  })

  it('⌃R 搜:记的是找什么、第几处;中间按了几下不记', async () => {
    const [a, b] = await twice('foo bar foo baz foo', 5, (el) => {
      startIsearch('forward', { kind: 'field', el: el as HTMLTextAreaElement })
      const sink = document.activeElement as HTMLElement
      for (const ch of 'foo') key(sink, ch)
      key(sink, 's', { ctrl: true })
      key(sink, 'Enter')
      type(el, '!')
    })
    expect(a).toBe('foo bar foo baz foo!|')
    expect(b).toBe(a)
    expect(steps).toEqual([
      { kind: 'search', text: 'foo', dir: 'forward', n: 2 },
      { kind: 'text', text: '!' }
    ])
    expect(fieldMarks(document.querySelector<HTMLTextAreaElement>('.f')!), '放的时候也记下出发处').toMatchObject({
      mark: 5,
      active: false
    })
  })

  it('⌃⎵ 之后搜:放的时候选区一样跟过去', async () => {
    const [a, b] = await twice('one two three', 4, (el) => {
      key(el, ' ', { ctrl: true }, 'Space')
      startIsearch('forward', { kind: 'field', el: el as HTMLTextAreaElement })
      const sink = document.activeElement as HTMLElement
      for (const ch of 'thr') key(sink, ch)
      key(sink, 'Enter')
      key(el, 'w', { ctrl: true })
    })
    expect(a).toBe('one |ee')
    expect(b).toBe(a)
  })

  // 期望是真 Emacs 里接连放两遍的结果:录的时候是第一遍。
  it.each([
    ['⌃⎵ ⌥F ⌃X⌃X ⌃F ⌃W', 'one two  | five six', { mark: 9, active: false, ring: [] }],
    ['⌃⎵ ⌥F ⌃⎵ ⌥F ⌃U⌃⎵ ⌃U⌃⎵ ⌃D', 'one two|hree four five six', { mark: 11, active: false, ring: [7, 11, 7] }],
    ['⌃⎵ ⌥F ⌃U⌃X⌃X ⌃F', 'one two t|hree four five six', { mark: 13, active: false, ring: [13] }],
    ['⌃⎵ ⌃-2⌃F ⌃X⌃X ⌃W', 'one| three four five six', { mark: 3, active: false, ring: [] }]
  ])('★ 标记的那几条,接着再放一遍,标记和它的历史也一样:%s', async (chords, want, marks) => {
    const el = fill('.f', 'one two three four five six', 7)
    act(() => recordCb(true))
    for (const chord of chords.split(' ')) {
      if (chord.startsWith('⌃U')) pushUniversal()
      if (chord.startsWith('⌃-2')) {
        pushUniversal()
        pushMinus()
        pushDigit(2)
      }
      const ctrl = !chord.startsWith('⌥')
      if (chord.endsWith('⌃X⌃X')) {
        // 前缀键在主进程认:它先记这一步,再让焦点处去做。
        act(() => stepCb('exchange-point-and-mark'))
        const arg = takeFullArg()
        runLocalCommandAtFocus('exchange-point-and-mark', arg.given ? arg : null)
      } else if (chord.endsWith('⎵')) key(el, ' ', { ctrl }, 'Space')
      else key(el, chord.at(-1)!.toLowerCase(), { ctrl, alt: !ctrl })
    }
    act(() => recordCb(false))
    resetEcho()
    commandCb('macro-play')
    await vi.waitFor(() => expect(currentMessage()).toBe('放完了 1 遍'))
    expect(`${el.value.slice(0, fieldPoint(el))}|${el.value.slice(fieldPoint(el))}`).toBe(want)
    expect(fieldMarks(el)).toEqual(marks)
  })

  it('搜到一半来了主进程的命令(⌘ 键、⌃X …):搜的那一步记在它前面;缩放不收掉搜索,前后两段都记', () => {
    const el = fill('.f', 'foo bar foo baz foo', 0) as HTMLTextAreaElement
    act(() => recordCb(true))
    startIsearch('forward', { kind: 'field', el })
    const sink = document.activeElement as HTMLElement
    for (const ch of 'foo') key(sink, ch)
    act(() => stepCb('zoom-in'))
    key(sink, 's', { ctrl: true })
    act(() => stepCb('new-tab'))
    key(sink, 'Enter')
    expect(steps).toEqual([
      { kind: 'search', text: 'foo', dir: 'forward', n: 1 },
      { kind: 'command', id: 'zoom-in' },
      { kind: 'search', text: 'foo', dir: 'forward', n: 1 },
      { kind: 'command', id: 'new-tab' }
    ])
  })

  it('搜到一半按 F4:搜的那一步算在里面,搜索落定;搜着的时候按 F3 不算', () => {
    const el = fill('.f', 'foo bar foo', 0) as HTMLTextAreaElement
    const search = (): void => {
      startIsearch('forward', { kind: 'field', el })
      for (const ch of 'foo') key(document.activeElement as HTMLElement, ch)
    }
    search()
    act(() => recordCb(true))
    expect([isearchActive(), steps]).toEqual([false, []])
    search()
    act(() => recordCb(false))
    expect(isearchActive()).toBe(false)
    expect(steps).toEqual([{ kind: 'search', text: 'foo', dir: 'forward', n: 1 }])
    expect(currentMessage()).toBe('录完了,共 1 步')
  })
})

describe('放的时候经同一条改字管线', () => {
  it('⌃/ 一记撤回放进去的那段字', async () => {
    await twice('a', 1, (el) => type(el, 'bcd'))
    const el = $('.f')
    expect(el.value).toBe('abcd')
    key(el, '/', { ctrl: true }, 'Slash')
    expect(el.value).toBe('a')
  })
})

describe('记不下来的当场说,别等放的时候才发现', () => {
  const recording = (): void => act(() => recordCb(true))

  it('密码框:一个字都不留,连长度也不留', () => {
    recording()
    type(fill('.secret', ''), 'hunter2')
    expect(steps).toEqual([])
    expect(currentMessage()).toContain('密码框里打的字,录不进宏')
  })

  it.each([
    ['.xterm', '终端'],
    ['.note', '备注']
  ])('%s 里按的键', (css, name) => {
    recording()
    const el = $(css)
    el.focus()
    type(el, 'ls')
    expect(steps).toEqual([])
    expect(currentMessage()).toMatch(new RegExp(`^${name}.*录不进宏$`))
  })

  it('叠上来的那几块(M-x、底栏)不记也不说:它们跑的那条命令自己会记', () => {
    recording()
    const was = currentMessage()
    type(fill('.q', ''), 'new\n')
    expect(steps).toEqual([])
    expect(currentMessage()).toBe(was)
  })

  it('⇧ 方向键选字、单行框的回车', () => {
    recording()
    key(fill('.f', 'abc', 0), 'ArrowRight', { shift: true })
    expect(currentMessage()).toContain('录不进宏')
    resetEcho()
    key(fill('.one', 'abc'), 'Enter')
    expect(currentMessage()).toContain('单行框里的回车')
    expect(steps).toEqual([])
  })

  it.each([
    ['⌘A 全选', 'a', { meta: true }, '全选'],
    ['Tab 换到别的框', 'Tab', {}, 'Tab']
  ] as const)('%s', (_name, k, mods, what) => {
    recording()
    key(fill('.f', 'abc'), k, mods)
    expect(currentMessage()).toMatch(new RegExp(`${what}.*录不进宏$`))
    expect(steps).toEqual([])
  })

  it('草稿纸里的 ⌃V:系统自己翻的,光标跟着走', () => {
    recording()
    key(fill('.paper', 'abc'), 'v', { ctrl: true })
    expect(currentMessage()).toContain('录不进宏')
    expect(steps).toEqual([])
  })

  it('没选中就 ⌘C;界面自己接走的粘贴', () => {
    recording()
    const el = fill('.f', 'abc')
    el.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }))
    expect(currentMessage()).toContain('录不进宏')
    resetEcho()
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    el.addEventListener('paste', (e) => e.preventDefault(), { once: true })
    el.dispatchEvent(paste)
    expect(currentMessage()).toContain('录不进宏')
    expect(steps).toEqual([])
  })
})

it('选中了再 ⌘X / ⌘C:记成剪、复制', () => {
  act(() => recordCb(true))
  const el = fill('.f', 'abc')
  el.setSelectionRange(0, 2)
  el.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }))
  el.dispatchEvent(new Event('cut', { bubbles: true, cancelable: true }))
  edit(el, 'deleteByCut', 0, 2, '')
  expect(steps).toEqual([
    { kind: 'command', id: 'kill-ring-save' },
    { kind: 'command', id: 'kill-region' }
  ])
})

it('⌃V 翻屏连着 ⌃U 的数一起记', () => {
  act(() => recordCb(true))
  const el = fill('.f', 'abc')
  key(el, 'u', { ctrl: true })
  key(el, '3')
  key(el, 'v', { ctrl: true })
  expect(steps).toEqual([{ kind: 'command', id: 'page-down', n: 3 }])
  expect(el.value).toBe('abc')
})

describe('面板接走之后不让键往上冒的,照样记得到', () => {
  it('列表里的 ⌃N、⌃V(连着 ⌃U 的数)放得出来,单键说一句', async () => {
    act(() => recordCb(true))
    const el = $('.list')
    el.focus()
    row = 0
    key(el, 'n', { ctrl: true })
    pushUniversal()
    pushDigit(3)
    key(el, 'v', { ctrl: true })
    expect(steps).toEqual([
      { kind: 'command', id: 'next-line' },
      { kind: 'command', id: 'page-down', n: 3 }
    ])
    key(el, 'j')
    expect(currentMessage()).toContain('面板里的单键')
    act(() => recordCb(false))
    row = 0
    commandCb('macro-play')
    await vi.waitFor(() => expect(currentMessage()).toBe('放完了 1 遍'))
    expect(row).toBe(1 + 3)
  })

  it('就地输入框里的字和 ⌃F 各记一次', () => {
    act(() => recordCb(true))
    const el = fill('.inline', 'ab', 0)
    key(el, 'f', { ctrl: true })
    type(el, 'x')
    expect(steps).toEqual([
      { kind: 'command', id: 'forward-char' },
      { kind: 'text', text: 'x' }
    ])
  })
})

it('没在录:什么都不记,也什么都不说', () => {
  const el = fill('.f', '')
  type(el, 'abc')
  key($('.xterm'), 'x')
  expect(steps).toEqual([])
  expect(currentMessage()).toBe('')
})

describe('★ 哪些算没放成,照真 Emacs(29.3 逐条跑过:哪条会报错)', () => {
  /** 在 `s` 里(`|` 是光标)放一步 `note`。返回停下的原因,放成了是空串。 */
  async function play(s: string, note: MacroNote): Promise<string> {
    act(() => recordCb(true))
    act(() => stepCb(note))
    act(() => recordCb(false))
    fill('.f', s.replace('|', ''), s.indexOf('|'))
    resetEcho()
    commandCb('macro-play')
    await vi.waitFor(() => expect(currentMessage()).toMatch(/^(放完了|停在)/))
    return currentMessage().match(/^停在[^:]*:(.*)/)?.[1] ?? ''
  }

  it.each<[string, MacroNote, string]>([
    ['ab|', 'forward-char', '已经到末尾了'],
    ['|ab', 'backward-char', '已经到开头了'],
    ['ab|', 'kill-line', '已经到末尾了'],
    ['ab|', 'kill-sentence', '已经到末尾了'],
    ['ab|', 'forward-sentence', '已经到末尾了'],
    ['|(ab', 'goto-match-paren', '这个括号没有配对的另一半'],
    ['zebr|', 'dabbrev-expand', '没有可以补的词'],
    ['ab |', 'dabbrev-expand', '没有可以补的词'],
    ['a|b', 'transpose-lines', '只有一行,没有可以对调的'],
    ['(a|)', 'transpose-sexps', '光标前后没有两段可以对调'],
    ['a.|', 'transpose-sentences', '光标前后没有两段可以对调'],
    ['a|', 'transpose-paragraphs', '光标前后没有两段可以对调'],
    ['a|b', { kind: 'command', id: 'open-line', n: 0 }, ''], // 0 行不算错,负数才报
    ['a|b', { kind: 'command', id: 'open-line', n: -1 }, '这里断不开一行'],
    ['a|b', { kind: 'command', id: 'quoted-insert', text: '\0' }, '那个字符没有插进去'],
    ['ab|', 'delete-char', '已经到末尾了'],
    ['|ab', 'transpose-chars', '没有两个字可以对调'],
    ['ab|', 'transpose-words', '没有两个词可以对调'],
    ['ab|', 'undo', '没有可以撤销的改动了'],
    ['ab|', 'yank', '没有可以粘贴的内容'],
    ['(a|)', 'forward-sexp', '这层括号里后面没有了'],
    ['(a|)', 'kill-sexp', '这层括号里后面没有了'],
    ['(a|)', 'mark-sexp', '这层括号里后面没有了'],
    ['ab|', 'backward-up-list', '外面没有括号了'],
    ['ab|', 'down-list', '后面没有括号可以进去'],
    ['(a |b)', { kind: 'command', id: 'forward-sexp', n: 9 }, '这层括号里后面没有了,不够 9 段'],
    // 按句的也要数够:走完剩下的那几句,照样算错。
    ['A|a.  Bb.', { kind: 'command', id: 'forward-sentence', n: 3 }, '已经到末尾了'],
    ['A|a.  Bb.', { kind: 'command', id: 'backward-sentence', n: -3 }, '已经到末尾了'],
    ['A|a.  Bb.', { kind: 'command', id: 'kill-sentence', n: 3 }, '已经到末尾了'],
    // 一个标记都没设过。
    ['a|b', 'exchange-point-and-mark', '这里还没设过标记'],
    ['a|b', { kind: 'command', id: 'set-mark', n: 4, bare: true }, '这里还没设过标记'],
    ['a|b', { kind: 'command', id: 'set-mark', n: -1 }, '这里还没设过标记']
  ])('%s 按 %s:停', async (s, id, why) => {
    expect(await play(s, id)).toBe(why)
  })

  it.each<[string, MacroNote]>([
    ['ab|', 'forward-word'],
    ['ab|', 'kill-word'],
    ['ab|', 'end-of-line'],
    ['|ab', 'beginning-of-line'],
    ['ab|', 'end-of-buffer'],
    ['ab|', 'upcase-word'],
    ['|ab', 'backward-sentence'],
    ['|ab', 'delete-indentation'],
    ['ab|', 'mark-paragraph'],
    ['ab\n|cd', 'kill-line'],
    ['ab|', 'forward-sexp'],
    ['|ab', 'backward-list'],
    ['ab|', 'kill-sexp'],
    ['ab|', 'mark-sexp'],
    ['a| b', { kind: 'command', id: 'forward-sexp', n: 9 }],
    ['|ab', { kind: 'command', id: 'forward-sexp', n: -1 }],
    // 带参数的剪是「剪掉 n 行」,行数不够有多少剪多少;往回剪到头同理。
    ['ab|', { kind: 'command', id: 'kill-line', n: 3 }],
    ['|ab', { kind: 'command', id: 'kill-line', n: -2 }],
    ['|ab', { kind: 'command', id: 'kill-sentence', n: -1 }],
    ['A|a.  Bb.', { kind: 'command', id: 'forward-sentence', n: 2 }],
    ['A|a.  Bb.', { kind: 'command', id: 'kill-sentence', n: 2 }],
    ['a|b', 'set-mark'],
    ['a|b', { kind: 'command', id: 'set-mark', n: 16, bare: true }]
  ])('%s 按 %s:到头也不算错', async (s, id) => {
    expect(await play(s, id)).toBe('')
  })

  it('⌥Z 要的字后面没有', async () => {
    expect(await play('|ab', { kind: 'command', id: 'zap-to-char', text: 'q' })).toBe('后面没有那个字')
  })

  it('⌃U 5 ⌃F 只剩三个字:走完那三个,照样算错', async () => {
    expect(await play('a|bcd', { kind: 'command', id: 'forward-char', n: 5 })).toBe('已经到末尾了')
    expect($('.f').selectionStart).toBe(4)
  })

  it('退格退到文首、搜不到、光标不在能打字的地方', async () => {
    expect(await play('a|b', { kind: 'text', text: '\b\b' })).toBe('已经到开头了')
    expect($('.f').value, '退得掉的那几个照退').toBe('b')
    expect(await play('a|b', { kind: 'search', text: 'zz', dir: 'forward', n: 1 })).toContain('后面找不到「zz」')
    act(() => recordCb(true))
    act(() => stepCb({ kind: 'text', text: 'x' }))
    act(() => recordCb(false))
    $('.secret').focus()
    commandCb('macro-play')
    await vi.waitFor(() => expect(currentMessage()).toContain('光标不在能打字的地方'))
    expect($<HTMLInputElement>('.secret').value).toBe('')
  })
})

describe('从改之前 / 改之后认出打了什么', () => {
  const snap = (s: string): { value: string; selectionStart: number; selectionEnd: number } => {
    const [a, b = a] = [s.indexOf('|'), s.lastIndexOf('|')].map((i, n) => i - (n && s.indexOf('|') !== s.lastIndexOf('|') ? 1 : 0))
    return { value: s.replaceAll('|', ''), selectionStart: a, selectionEnd: b }
  }
  it.each([
    ['insertText', 'a|b', 'ax|b', 'x'],
    ['insertText', 'a|bc|d', 'ax|d', 'x'],
    ['deleteContentBackward', 'a|bc|d', 'a|d', '\b'],
    ['deleteContentForward', 'a|😀d', 'a|d', '\x7f'],
    ['insertReplacementText', 'teh |', 'the |', '\b\b\b' + 'he '], // 自动更正换掉光标前面那个词
    ['insertText', 'a|b', 'xb|', null], // 光标跳到别处去了
    ['deleteSoftLineBackward', 'ab|', '|', null]
  ] as const)('%s:%s → %s', (type, pre, now, want) => {
    expect(typedText(type, snap(pre), snap(now))).toBe(want)
  })
})
