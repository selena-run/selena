// @vitest-environment jsdom
//
// 代码编辑器里录一遍、放一遍,结果得一样。**起的是真 Monaco**,垫片同 emacs-keys.test.ts;
// 主进程那一跳用假的,同 ../macro-record.test.tsx。

import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const bus = vi.hoisted(() => {
  const g = globalThis as unknown as Record<string, unknown> & { window: Record<string, unknown> }
  g.vscode = { process: { platform: 'darwin', arch: 'arm64', env: {}, versions: {}, cwd: () => '/' } }
  g.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  g.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  document.queryCommandSupported ??= () => false
  const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 8 }) : () => undefined), set: () => true })
  HTMLCanvasElement.prototype.getContext = (() => ctx) as never
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0.0.0 Electron/40.0.0 Safari/537.36' })
  g.IS_REACT_ACT_ENVIRONMENT = true
  const bus = {
    record: (_on: boolean): void => {},
    step: (_note: unknown): void => {},
    command: (_cmd: string): void => {}
  }
  g.window.api = {
    platform: 'darwin',
    clipboard: { writeText() {}, readText: async () => '' },
    shortcuts: {
      onMacroRecord: (f: typeof bus.record) => ((bus.record = f), () => {}),
      onMacroStep: (f: typeof bus.step) => ((bus.step = f), () => {}),
      onMacroCommand: (f: typeof bus.command) => ((bus.command = f), () => {}),
      noteLocalCommand: (note: unknown) => bus.step(note),
      replayCommand: async () => 'local',
      cancelLeader: () => {}
    }
  }
  return bus
})

const idleWorker = vi.hoisted(() => ({
  default: class {
    postMessage(): void {}
    terminate(): void {}
    addEventListener(): void {}
    removeEventListener(): void {}
  }
}))
vi.mock('monaco-editor/editor/editor.worker?worker&inline', () => idleWorker)
vi.mock('monaco-editor/languages/features/json/json.worker?worker&inline', () => idleWorker)
vi.mock('monaco-editor/languages/features/css/css.worker?worker&inline', () => idleWorker)
vi.mock('monaco-editor/languages/features/html/html.worker?worker&inline', () => idleWorker)

import { defaultKeybindings } from '../../../shared/store'
import { configureCancelRouting, resetCancelStack } from '../cancel-stack'
import { currentMessage, resetEcho } from '../echo'
import { runLocalCommandAtFocus } from '../emacs-keys'
import type { MacroStep } from '../emacs/kbd-macro'
import { configureKillRingUi, resetKillRing } from '../kill-ring'
import { textHandle } from '../macro-play'
import monaco from '../monaco'
import { pushDigit, pushMinus, pushUniversal, resetPrefixArg, takeFullArg } from '../prefix-arg'
import { eventSignature, kbRef } from '../ui-shared'
import { useMacros } from '../useMacros'
import { editorMarks } from './editor-mark'
import { attachEmacsKeys } from './emacs-keys'

type Editor = ReturnType<typeof monaco.editor.create>

let editor: Editor
let steps: MacroStep[] = []
const cleanup: (() => void)[] = []

function Macros(): null {
  steps = useMacros().macroSteps
  return null
}

/** `|` 是光标。 */
function open(marked: string, readOnly = false): void {
  const host = document.createElement('div')
  document.body.append(host)
  editor = monaco.editor.create(host, { language: 'javascript', readOnly, minimap: { enabled: false }, dimension: { width: 600, height: 400 } })
  const emacs = attachEmacsKeys(editor)
  const mine = editor
  cleanup.push(() => {
    emacs.dispose()
    mine.dispose()
    host.remove()
  })
  put(marked)
}
function put(marked: string): void {
  editor.setValue(marked.replace('|', ''))
  editor.setPosition(editor.getModel()!.getPositionAt(marked.indexOf('|')))
  editor.focus()
}
function look(): string {
  const at = editor.getModel()!.getOffsetAt(editor.getPosition()!)
  const text = editor.getValue()
  return `${text.slice(0, at)}|${text.slice(at)}`
}

const CODES: Record<string, number> = { Backspace: 8, Tab: 9, Enter: 13, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 }

/** 按一记(`C-f`、`s-z`、`S-ArrowLeft`)。没人接的字照浏览器那样打进正文。 */
function press(chord: string): void {
  const parts = chord.length > 1 ? chord.split(/-(?=.)/) : [chord]
  const key = parts.pop() as string
  const e = new KeyboardEvent('keydown', {
    key,
    code: key === ' ' ? 'Space' : key.length === 1 ? `Key${key.toUpperCase()}` : key,
    keyCode: CODES[key] ?? (/^[a-z]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0), // 标点的码位和方向键的键码撞
    ctrlKey: parts.includes('C'),
    altKey: parts.includes('M'),
    metaKey: parts.includes('s'),
    shiftKey: parts.includes('S'),
    bubbles: true,
    cancelable: true
  } as KeyboardEventInit)
  act(() => void document.activeElement?.dispatchEvent(e))
  if (e.defaultPrevented || parts.some((m) => m !== 'S')) return
  if (key === 'Enter' || key.length === 1) act(() => editor.trigger('keyboard', 'type', { text: key === 'Enter' ? '\n' : key }))
}
const keys = (...chords: string[]): void => chords.forEach(press)

/** 剪贴板那一下。`late` = 按下去之后过一会儿才到,等着看结果的那一眼已经看完了。 */
async function clip(type: 'cut' | 'copy' | 'paste', text = '', late = true): Promise<void> {
  if (late) await new Promise((r) => setTimeout(r, 0))
  const e = new Event(type, { bubbles: true, cancelable: true })
  const clipboardData = { types: ['text/plain'], items: [], files: [], getData: () => text, setData() {} }
  act(() => void document.activeElement?.dispatchEvent(Object.assign(e, { clipboardData })))
}

function record(marked: string, run: () => void): string {
  put(marked)
  act(() => bus.record(true))
  run()
  act(() => bus.record(false))
  return look()
}
async function play(cmd = 'macro-play'): Promise<string> {
  resetEcho()
  bus.command(cmd)
  await vi.waitFor(() => expect(currentMessage()).toMatch(/^(放完了|停在|先|光标)/))
  return currentMessage() ?? ''
}
/** 录一遍,换回原样再放一遍:[录完的样子, 放完的样子]。 */
async function twice(marked: string, run: () => void): Promise<[string, string]> {
  const first = record(marked, run)
  put(marked)
  expect(await play()).toBe('放完了 1 遍')
  return [first, look()]
}

beforeEach(() => {
  kbRef.current = { ...defaultKeybindings('darwin') }
  resetCancelStack()
  configureCancelRouting({ signatureOf: () => kbRef.current.cancel, signatureFor: eventSignature, capturing: () => false })
  resetPrefixArg()
  resetKillRing()
  resetEcho()
  const root = createRoot(document.createElement('div'))
  act(() => root.render(createElement(Macros)))
  cleanup.push(() => act(() => root.unmount()))
})
afterEach(() => {
  act(() => bus.record(false))
  for (const f of cleanup.splice(0).reverse()) f()
  resetEcho() // 它挂监听要等一拍,测完环境就拆了
})

describe('★ 录一遍、放一遍,结果一样', () => {
  it('打字、退格、回车、往后删', async () => {
    open('|')
    const [a, b] = await twice('x|yz', () => keys('h', 'o', 'Backspace', 'i', 'Enter', 'Delete'))
    expect(a).toBe('xhi\n|z')
    expect(b).toBe(a)
    expect(steps).toEqual([{ kind: 'text', text: 'hi\n\x7f' }])
  })

  it('自动配对的那半个括号不重复打', async () => {
    open('|')
    const [a, b] = await twice('f|', () => keys('(', 'a', ')', ';'))
    expect(a).toBe('f(a);|')
    expect(b).toBe(a)
  })

  it('Tab 缩进', async () => {
    open('|')
    const [a, b] = await twice('|x', () => keys('Tab', 'a'))
    expect(a).toBe('    a|x')
    expect(b).toBe(a)
  })

  it('⌃J 换行带缩进,只记一次换行', async () => {
    open('|')
    const [a, b] = await twice('  x|', () => keys('C-j', 'a'))
    expect(a).toBe('  x\n  a|')
    expect(b).toBe(a)
    expect(steps).toEqual([{ kind: 'text', text: '\na' }])
  })

  it('方向键和光标命令夹在字中间', async () => {
    open('|')
    const [a, b] = await twice('ab|c\nxyz', () => keys('ArrowLeft', '1', 'C-e', '2', 'ArrowDown', '3', 'M-ArrowLeft', '4'))
    expect(b).toBe(a)
    expect(steps.map((s) => (s.kind === 'command' ? s.id : s.kind))).toEqual([
      'backward-char',
      'text',
      'end-of-line',
      'text',
      'next-line',
      'text',
      'backward-word',
      'text'
    ])
  })

  it('多光标加、剪、贴,到函数开头', async () => {
    open('|')
    const [a, b] = await twice('function f() {\n  aa 1\n  a|a 2\n}', () => {
      // M-x 里选出来的那种:主进程记这一步,再让焦点处去做
      bus.step('mark-previous-like-this')
      act(() => void runLocalCommandAtFocus('mark-previous-like-this', null))
      keys('C-w', 'C-M-f', 'x', 'C-M-a', 'y')
    })
    expect(a).toBe('y|function f() {\n   1x\n   2x\n}')
    expect(b).toBe(a)
  })

  it('边打边找:⌃R 往上、⌃⌥S 往下,接着改', async () => {
    open('|')
    const run = (): void => keys('C-r', 'b', 'a', 'r', 'Enter', 'x', 'C-M-s', 'z', 'C-s', 'Enter', 'y')
    expect(await twice('foo bar\n1 z z\nbaz|', run)).toEqual(Array(2).fill('foo xbar\n1 z zy|\nbaz'))
    expect(steps).toHaveLength(4)
  })

  it('放着 mark 边打边找,接着剪掉那一段', async () => {
    open('|')
    expect(await twice('foo bar baz| qux', () => keys('C- ', 'C-r', 'b', 'a', 'r', 'Enter', 'C-w'))).toEqual(Array(2).fill('foo | qux'))
  })

  // 同 ../macro-record.test.tsx 里那一组:期望是真 Emacs 里接连放两遍的结果。
  it.each([
    [['C- ', 'M-f', 'XX', 'C-f', 'C-w'], 'one two  | five six', { mark: 9, active: false, ring: [] }],
    [['C- ', 'M-f', 'C- ', 'M-f', 'u:C- ', 'u:C- ', 'C-d'], 'one two|hree four five six', { mark: 11, active: false, ring: [7, 11, 7] }],
    [['C- ', 'M-f', 'u:XX', 'C-f'], 'one two t|hree four five six', { mark: 13, active: false, ring: [13] }],
    [['C- ', '-2:C-f', 'XX', 'C-w'], 'one| three four five six', { mark: 3, active: false, ring: [] }]
  ])('标记的那几条,接着再放一遍,标记和它的历史也一样:%s', async (chords, want, marks) => {
    open('|')
    record('one two| three four five six', () => {
      for (const each of chords) {
        const [arg, chord] = each.includes(':') ? each.split(':') : ['', each]
        if (arg) pushUniversal()
        if (arg === '-2') {
          pushMinus()
          pushDigit(2)
        }
        if (chord !== 'XX') press(chord)
        else {
          bus.step('exchange-point-and-mark')
          const given = takeFullArg()
          act(() => void runLocalCommandAtFocus('exchange-point-and-mark', given.given ? given : null))
        }
      }
    })
    expect(await play()).toBe('放完了 1 遍')
    expect(look()).toBe(want)
    expect(editorMarks(editor)).toEqual(marks)
  })

  it('⌘Z 记成撤销', async () => {
    open('|')
    const [a, b] = await twice('|x', () => keys('a', 'C-f', 'b', 's-z'))
    expect(steps.at(-1)).toEqual({ kind: 'command', id: 'undo' })
    expect(b).toBe(a)
  })
})

describe('录', () => {
  /** 组字途中换一次字,`over` = 换掉前面几个。一个都不换的(头一个字母),Monaco 走的是打字那个入口。 */
  const compose = (text: string, over: number): void =>
    editor.trigger('keyboard', over ? 'compositionType' : 'type', { text, replacePrevCharCnt: over, replaceNextCharCnt: 0, positionDelta: 0 })

  it('组字只记上屏的结果', () => {
    open('|')
    record('甲|乙', () =>
      act(() => {
        editor.trigger('keyboard', 'compositionStart', {})
        compose('ni', 0)
        compose('你', 2)
        editor.trigger('keyboard', 'compositionEnd', {})
      })
    )
    expect(editor.getValue()).toBe('甲你乙')
    expect(steps).toEqual([{ kind: 'text', text: '你' }])
  })

  // 组字中的键在代码编辑器里看不出来(`isComposing` 恒是 false)。上屏的字和「按完看一眼」谁先谁后,两种都要对。
  it.each([true, false])('★ 组字中的每一记键都不当成改字(晚一拍才落进正文:%s)', async (late) => {
    open('|')
    const type = (text: string, over: number): void => act(() => compose(text, over))
    const hit = async (key: string, then: () => void): Promise<void> => {
      act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, keyCode: 229, bubbles: true, cancelable: true } as KeyboardEventInit)))
      if (late) await new Promise((r) => setTimeout(r, 0))
      then()
      await new Promise((r) => setTimeout(r, 0))
    }
    put('甲|乙')
    act(() => bus.record(true))
    await hit('n', () => {
      act(() => editor.trigger('keyboard', 'compositionStart', {}))
      type('n', 0)
    })
    await hit('i', () => type('ni', 1))
    await hit(' ', () => {
      type('你', 2)
      act(() => editor.trigger('keyboard', 'compositionEnd', {}))
    })
    act(() => bus.record(false))
    expect(look()).toBe('甲你|乙')
    expect(steps).toEqual([{ kind: 'text', text: '你' }])
  })

  it('好几个光标一起组字,只记一份', () => {
    open('甲|乙')
    act(() => bus.record(true))
    // 主光标在第二行:它前面那个光标上屏的字,会把它往后推。
    editor.setValue('甲乙\n丙丁')
    editor.setSelections([2, 1].map((line) => new monaco.Selection(line, 2, line, 2)))
    act(() => {
      editor.trigger('keyboard', 'compositionStart', {})
      compose('你好', 0)
      editor.trigger('keyboard', 'compositionEnd', {})
    })
    expect(editor.getValue()).toBe('甲你好乙\n丙你好丁')
    expect(steps).toEqual([{ kind: 'text', text: '你好' }])
  })

  it('⇧方向键选字录不了,当场说', () => {
    open('|')
    act(() => bus.record(true))
    put('ab|')
    keys('S-ArrowLeft')
    expect(currentMessage()).toContain('用方向键选字')
    expect(steps).toEqual([])
  })

  it.each([true, false])('粘贴只记一步,不连粘进来的字也记一遍(晚一拍才到:%s)', async (late) => {
    open('|')
    act(() => bus.record(true))
    keys('s-v')
    await clip('paste', '粘来的', late)
    keys('x')
    expect(look()).toBe('粘来的x|')
    expect(steps).toEqual([
      { kind: 'command', id: 'yank' },
      { kind: 'text', text: 'x' }
    ])
  })

  it.each([
    ['cut', 's-x', 'kill-region'],
    ['copy', 's-c', 'kill-ring-save']
  ] as const)('选中一段再 %s', async (type, chord, id) => {
    open('ab|c')
    act(() => bus.record(true))
    resetEcho()
    editor.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 3 })
    // 真机上 Monaco 收到 cut 当场就把字拿走,等事件冒到窗口时已经没有选区了。
    editor.getDomNode()!.addEventListener('cut', () => editor.executeEdits('t', [{ range: editor.getSelection()!, text: '' }]))
    keys(chord)
    await clip(type)
    keys('x')
    expect(steps[0]).toEqual({ kind: 'command', id })
    expect(currentMessage()).toBe('')
  })

  it('查找框里搜的录不了,当场说', () => {
    open('|')
    record('|a', () => {
      press('s-f')
      expect(currentMessage()).toContain('查找框')
    })
  })

  it('没动成的一记方向键,不把后面点的鼠标算成它', async () => {
    open('|')
    act(() => bus.record(true))
    put('|ab')
    keys('ArrowLeft')
    await new Promise((r) => setTimeout(r, 0))
    act(() => editor.setPosition({ lineNumber: 1, column: 3 }))
    keys('x')
    expect(steps).toEqual([{ kind: 'text', text: 'x' }])
  })

  it('录着的时候放宏打的字,不混进正在录的这段', async () => {
    open('|')
    record('|', () => keys('a', 'C-e', 'b'))
    put('|')
    resetEcho()
    bus.command('macro-play')
    act(() => bus.record(true)) // 放到一半按了 F3
    await vi.waitFor(() => expect(currentMessage()).toMatch(/^放完了/))
    expect(look()).toBe('ab|')
    expect(steps).toEqual([])
  })

  it('只读的编辑器里打不进去的字不记', () => {
    open('ab|', true)
    act(() => bus.record(true))
    editor.focus()
    keys('x', 'Backspace')
    expect(steps).toEqual([])
  })
})

describe('放', () => {
  it.each([
    ['退格退到头', '|x', ['Backspace'], 'a|x', '已经到开头了'],
    ['⌃F 走到末尾', '|x', ['C-f'], 'a|', '已经到末尾了'],
    ['⌃K 末尾没东西剪', '|x', ['C-k'], 'a|', '已经到末尾了'],
    ['⌃P 走到首行', 'a\n|b', ['C-p'], 'a|', '已经到开头了'],
    // 末行上再往下,光标会先挪到行尾 —— 动了,但没有下一行。
    ['⌃N 走到末行', '|a\nb', ['C-n'], 'a\n|bc', '已经到末尾了']
  ])('没放成就停:%s', async (_name, from, chords, at, why) => {
    open('|')
    // 退格在开头录不到东西,先垫一个字。
    record(from === '|x' && chords[0] === 'Backspace' ? 'a|x' : from, () => keys(...chords))
    put(chords[0] === 'Backspace' ? '|x' : at)
    expect(await play()).toMatch(new RegExp(`^停在第 1 遍第 1 步 .*${why}$`))
  })

  it('选中的每一行放一遍,一次撤一步', async () => {
    open('|')
    record('|', () => keys('-', 'C-e', ';'))
    put('|a\nb\nc')
    editor.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 3, endColumn: 1 })
    expect(await play('macro-play-lines')).toBe('放完了 2 行')
    expect(editor.getValue()).toBe('-a;\n-b;\nc')
    act(() => editor.trigger('t', 'undo', null))
    expect(editor.getValue()).toBe('-a;\n-b\nc')
  })

  it('单独一记 ⌥Y:等人从列表里挑完才走下一步', async () => {
    const answer = Promise.withResolvers<string | null>()
    configureKillRingUi(vi.fn(() => answer.promise).mockResolvedValueOnce(null)) // 录的时候没挑
    open('|')
    record('ab| cd', () => keys('C-k'))
    record('|', () => (keys('M-y'), keys('a')))
    await new Promise((r) => setTimeout(r, 0))
    put('|')
    resetEcho()
    bus.command('macro-play')
    await new Promise((r) => setTimeout(r, 50))
    expect(editor.getValue()).toBe('')
    answer.resolve('1. cd')
    await vi.waitFor(() => expect(currentMessage()).toMatch(/^放完了/))
    expect(editor.getValue()).toBe(' cda')
  })

  it('★ 回上次改动处:没有更早的了就算没放成(⌃U 0 F4 靠它收场)', async () => {
    // 这条有通道:主进程把它发给界面,只答「发出去了」。
    const replay = vi.spyOn(window.api.shortcuts, 'replayCommand').mockImplementation(async (id) => {
      runLocalCommandAtFocus(id, 1)
      return 'sent'
    })
    cleanup.push(() => replay.mockRestore())
    open('|')
    record('|', () => bus.step('goto-last-change'))
    put('|a\nb\nc\nd\ne\nf\ng')
    for (const line of [1, 4, 7]) {
      editor.setPosition({ lineNumber: line, column: 1 })
      act(() => editor.trigger('keyboard', 'type', { text: 'x' }))
    }
    expect(await play()).toBe('放完了 1 遍')
    expect(await play()).toBe('放完了 1 遍')
    expect(await play()).toMatch(/^停在第 1 遍第 1 步 .*没有改过的地方/)
    expect(editor.getPosition()).toMatchObject({ lineNumber: 1, column: 2 })
  })

  it('只读的说改不了', async () => {
    open('|')
    record('|', () => keys('a'))
    editor.updateOptions({ readOnly: true })
    expect(await play()).toContain('这份内容是只读的')
    expect(editor.getValue()).toBe('a')
  })
})

describe('换掉一段(单独改一个字符串时放回去)', () => {
  const handle = (): NonNullable<ReturnType<typeof textHandle>> => textHandle()!

  it('★ 换掉的正是那一段,光标停在给定的那个字上,一次撤销整段还原', () => {
    open('const a = "x|"\nb()')
    keys('a') // 前一步打的字不能和它并成一次撤销
    expect(handle().replace(10, '"xa"', '"长长的\\n一段"', 14)).toBe(true)
    expect(look()).toBe('const a = "长长的|\\n一段"\nb()')
    editor.trigger('test', 'undo', null)
    expect(editor.getValue()).toBe('const a = "xa"\nb()')
  })

  it('换行进了 CRLF 的文件,光标照样停在对的那个字上', () => {
    open('')
    const model = monaco.editor.createModel('f(`a`)\r\n', 'go')
    cleanup.push(() => model.dispose())
    editor.setModel(model)
    expect(handle().replace(2, '`a`', '`l1\nl2`', 8)).toBe(true)
    expect(editor.getValue()).toBe('f(`l1\r\nl2`)\r\n')
    expect(editor.getPosition()).toMatchObject({ lineNumber: 2, column: 3 })
  })

  it('★ 那儿已经不是那段字了,或者框里换了文件:不动', () => {
    open('f("a|")')
    const h = handle()
    expect(h.replace(1, '"a"', '"b"', 0)).toBe(false)
    const next = monaco.editor.createModel('f("a")')
    cleanup.push(() => next.dispose())
    editor.setModel(next)
    expect(h.replace(2, '"a"', '"b"', 0)).toBe(false)
    expect(editor.getValue()).toBe('f("a")')
  })
})
