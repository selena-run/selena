// @vitest-environment jsdom
//
// 代码编辑器里边打边找(⌃R / ⌃⌥S,没有 swoop 的那几处还有 ⌃S)。起的是真 Monaco,按键真往 DOM 上派。
// 往哪儿找、怎么退、历史怎么翻是 ../emacs/isearch.test.ts 的事,这里量的是落到编辑器里的那一半。
//
// 量不到的:高亮长什么样、输入法候选框停在哪儿。

import { flushSync } from 'react-dom'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 同 emacs-keys.test.ts:Monaco 按这几样认系统,jsdom 又没有画布和排版。
vi.hoisted(() => {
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
  g.window.api = { platform: 'darwin', clipboard: { writeText() {}, readText: async () => '' } }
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

const answers = vi.hoisted(() => [] as (string | null)[])
vi.mock('../minibuffer', async (real) => ({ ...(await real<object>()), readString: async () => answers.shift() ?? null }))

import { defaultKeybindings } from '../../../shared/store'
import { configureCancelRouting, resetCancelStack } from '../cancel-stack'
import { currentMessage, resetEcho } from '../echo'
import { configureIsearch, isearchActive, resetIsearch } from '../isearch'
import { resetKillRing } from '../kill-ring'
import monaco from '../monaco'
import { queryReplace, replacing } from '../query-replace'
import { eventSignature, kbRef } from '../ui-shared'
import { editorMarks } from './editor-mark'
import { attachEmacsKeys, editorHasMark, lastEditorMark } from './emacs-keys'
import { ToolDetailView } from './monaco-views'

type Editor = ReturnType<typeof monaco.editor.create>
let editor: Editor
const swooped = vi.fn()
const cleanup: (() => void)[] = []
const pushed: unknown[] = []
const at = (): [number, number] => [editor.getPosition()!.lineNumber, editor.getPosition()!.column]

function open(text: string, line = 1, column = 1, readOnly = false): void {
  const host = document.createElement('div')
  document.body.append(host)
  editor = monaco.editor.create(host, { value: text, language: 'plaintext', readOnly, automaticLayout: false, minimap: { enabled: false }, dimension: { width: 600, height: 400 } })
  const emacs = attachEmacsKeys(editor, { swoop: swooped })
  editor.setPosition({ lineNumber: line, column })
  editor.focus()
  const mine = editor
  cleanup.push(() => {
    emacs.dispose()
    mine.dispose()
    host.remove()
  })
}

const NAMED: Record<string, [string, string, number]> = {
  RET: ['Enter', 'Enter', 13],
  DEL: ['Backspace', 'Backspace', 8],
  ESC: ['Escape', 'Escape', 27],
  SPC: [' ', 'Space', 32],
  down: ['ArrowDown', 'ArrowDown', 40],
  '%': ['%', 'Digit5', 53]
}
/** 一串 emacs 写法的键(`C-r f o RET`)。编辑器认「焦点来了」晚一拍,落定之后还要接着按的记得 `tick()`。 */
function keys(chords: string, extra: KeyboardEventInit = {}): KeyboardEvent {
  let e!: KeyboardEvent
  for (const chord of chords.split(' ')) {
    const parts = chord.split(/-(?=.)/)
    const base = parts.pop()!
    const [key, code, keyCode] = NAMED[base] ?? [base, `Key${base.toUpperCase()}`, base.toUpperCase().charCodeAt(0)]
    e = new KeyboardEvent('keydown', {
      key,
      code,
      keyCode,
      ctrlKey: parts.includes('C'),
      altKey: parts.includes('M'),
      shiftKey: base === '%' || /^[A-Z]$/.test(base),
      bubbles: true,
      cancelable: true,
      ...extra
    } as KeyboardEventInit)
    document.activeElement?.dispatchEvent(e)
  }
  return e
}
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms))
const selected = (): string => editor.getModel()!.getValueInRange(editor.getSelection()!)
/** 点亮的几处:`[行, 起列, 止列]`,当前那处另列。 */
function lit(): { now: number[][]; rest: number[][] } {
  const pick = (cls: string): number[][] =>
    editor
      .getModel()!
      .getAllDecorations()
      .filter((d) => d.options.className === cls)
      .map(({ range: r }) => [r.startLineNumber, r.startColumn, r.endColumn])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  return { now: pick('currentFindMatch'), rest: pick('findMatch') }
}

beforeEach(() => {
  kbRef.current = { ...defaultKeybindings('darwin') }
  resetCancelStack()
  configureCancelRouting({ signatureOf: () => kbRef.current.cancel, signatureFor: eventSignature, capturing: () => false })
  resetKillRing()
  pushed.length = answers.length = 0
  swooped.mockClear()
  configureIsearch({ siteNow: () => ({ from: at() }) as never, pushSite: (s) => pushed.push(s), replace: () => queryReplace(false) })
})
afterEach(() => {
  if (replacing()) keys('q')
  resetIsearch()
  for (const f of cleanup.splice(0)) f()
  resetEcho() // 最后那句话的定时器别留到环境拆掉之后:那时没有 window 了
})

const THREE = 'foo a\nbar\nfoo b\nFoo c\n'

describe('代码编辑器里边打边找', () => {
  it('⌃⌥S 往下、⌃R 往上;光标跟着走,当前那处另一色,底栏数着第几处', () => {
    open(THREE, 2, 1)
    keys('C-M-s f o')
    expect([at(), lit()]).toEqual([[3, 3], { now: [[3, 1, 3]], rest: [[1, 1, 3], [4, 1, 3]] }])
    expect(currentMessage()).toContain('往下找(正则):fo 2/3')
    keys('C-s')
    expect([at(), lit().now]).toEqual([[4, 3], [[4, 1, 3]]])
    keys('C-r C-r')
    expect([at(), lit().now, currentMessage()]).toEqual([[3, 1], [[3, 1, 3]], expect.stringContaining('往上找(正则):fo 2/3')])
    keys('RET')
    expect([isearchActive(), at(), lit()]).toEqual([false, [3, 1], { now: [], rest: [] }])
    expect([editor.hasTextFocus(), currentMessage()]).toEqual([true, ''])
    expect(swooped).not.toHaveBeenCalled()
  })

  it('⌃S 在有 swoop 的编辑器里还是 swoop', () => {
    open(THREE)
    keys('C-s')
    expect([swooped.mock.calls.length, isearchActive()]).toEqual([1, false])
  })

  it('⌃G 一级一级退:先回到找得到的那段,再回原处,光标和滚动都放回去', () => {
    const text = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n')
    open(text, 150, 3)
    editor.revealLineInCenter(150, 1)
    const top = editor.getScrollTop()
    keys('C-r l i n e SPC 7 7')
    expect(at()).toEqual([77, 1])
    expect(editor.getScrollTop()).toBeLessThan(top) // 屏外的滚进来了
    expect(editor.getVisibleRanges().some((r) => r.startLineNumber <= 77 && r.endLineNumber >= 77)).toBe(true)
    keys('x')
    expect(currentMessage()).toContain('找不到')
    keys('C-g')
    expect([isearchActive(), at(), currentMessage()]).toEqual([true, [77, 1], expect.stringContaining('line 77 ')])
    keys('C-g')
    expect([isearchActive(), at(), editor.getScrollTop()]).toEqual([false, [150, 3], top])
    expect(pushed).toEqual([])
  })

  it('⏎ 落定记的是出发的那一处;没挪窝的不记', () => {
    open(THREE, 2, 2)
    keys('C-r f RET')
    expect(pushed).toEqual([{ from: [2, 2] }])
    keys('C-r RET')
    expect(pushed).toHaveLength(1)
  })

  it('⌃W 取后面的词、⌫ 退一步、⌃Y 粘、⌥P 翻找过的词', async () => {
    open('foo.bar baz\nfoo.bar qux\n', 1, 1)
    keys('C-M-s M-r f o o C-w')
    expect([at(), currentMessage()]).toEqual([[1, 8], expect.stringContaining('foo.bar 1/2')])
    keys('DEL')
    expect(currentMessage()).toContain('foo 1/2')
    keys('RET')
    await tick()
    window.api.clipboard.readText = async () => 'qux'
    keys('C-M-s C-y')
    await tick()
    expect([at(), currentMessage()]).toEqual([[2, 12], expect.stringContaining('qux 1/1')])
    keys('C-g')
    await tick()
    keys('C-r M-p')
    expect(currentMessage()).toContain('往上找:foo')
  })

  it('⌥C 大小写、⌥R 正则、整词', () => {
    open('ab a.b AB\nabc\n', 2, 4)
    keys('C-r a b')
    expect(currentMessage()).toContain('3/3')
    keys('M-c')
    expect(currentMessage()).toMatch(/分大小写.*2\/2/)
    keys('C-g')
    keys('C-r a . b')
    expect(currentMessage()).toContain('1/1')
    keys('C-g C-r M-r a . b')
    expect(currentMessage()).toContain('1/1')
  })

  it('放着 mark 搜:搜到哪儿选到哪儿,⌃G 放回去,落定后选区留着', async () => {
    open(THREE, 1, 1)
    keys('C-SPC C-r')
    keys('b')
    expect(editorHasMark(editor)).toBe(true)
    keys('C-g')
    await tick()
    keys('C-M-s b RET')
    expect([selected(), editorHasMark(editor)]).toEqual(['foo a\nb', true])
  })

  it('落定之后 ⌃U ⌃⎵ 回到出发的地方;⌃G 退回去的、正选着搜的不记', async () => {
    open(THREE, 4, 1)
    keys('C-r b C-g')
    await tick()
    expect(lastEditorMark(editor)).toBeNull()
    keys('C-r b RET')
    await tick()
    expect([at(), lastEditorMark(editor)]).toEqual([[3, 5], expect.objectContaining({ lineNumber: 4, column: 1 })])
    keys('C-u C-SPC')
    expect(at()).toEqual([4, 1])
    editor.setPosition({ lineNumber: 1, column: 1 })
    keys('C-SPC')
    keys('C-M-s b RET')
    await tick()
    expect(lastEditorMark(editor)).toMatchObject({ lineNumber: 1, column: 1 })
  })

  it('只读的也能用', () => {
    open(THREE, 4, 1, true)
    keys('C-r b')
    expect(at()).toEqual([3, 5])
    keys('RET')
    expect([at(), editor.getValue()]).toEqual([[3, 5], THREE])
  })

  it('Windows 换行的文件:后面几行的位置不偏', () => {
    open('ab\r\ncd\r\nef x\r\n')
    keys('C-M-s x')
    expect([at(), lit().now]).toEqual([[3, 5], [[3, 4, 5]]])
    keys('C-g')
    editor.setPosition({ lineNumber: 3, column: 5 })
    keys('C-r d')
    expect(at()).toEqual([2, 2])
    keys('C-g')
    keys('C-r d C-j e')
    expect([at(), selected()]).toEqual([[2, 2], ''])
    keys('C-g C-g')
    editor.setPosition({ lineNumber: 3, column: 5 })
    keys('C-r x') // 紧挨着光标的那一处:每一行差一个字,到第三行就够不着它了
    expect(at()).toEqual([3, 4])
  })

  it('命中太多:数到顶就说超过多少处,只点亮眼前这一屏', () => {
    open('e e e e\n'.repeat(5000), 1, 1)
    keys('C-M-s e')
    expect(currentMessage()).toContain('第 1 处,一共超过 9999 处')
    const lines = lit().rest.map((r) => r[0])
    expect(Math.max(...lines)).toBeLessThan(60)
    editor.setScrollTop(20000)
    expect(Math.min(...lit().rest.map((r) => r[0]))).toBeGreaterThan(500) // 滚到哪儿补到哪儿
  })

  it('折着的代码里也找得到,进去就展开;⌃G 再折回去', async () => {
    open('a {\n  one\n  two\n}\nend\n', 5, 1)
    editor.setPosition({ lineNumber: 1, column: 1 })
    await editor.getAction('editor.foldAll')!.run()
    editor.setPosition({ lineNumber: 5, column: 1 })
    const hidden = (): boolean => editor.getTopForLineNumber(3) === editor.getTopForLineNumber(1)
    expect(hidden()).toBe(true)
    keys('C-r t w o')
    await tick(300) // Monaco 等光标停稳才展开
    expect([at(), hidden()]).toEqual([[3, 3], false])
    keys('C-g')
    await tick()
    expect([at(), hidden()]).toEqual([[5, 1], true])
    keys('C-r o')
    await tick(300)
    expect(lit(), '露出来的那一行没点亮').toEqual({ now: [[3, 5, 6]], rest: [[2, 3, 4]] })
  })

  it('放着 mark 搜进折着的代码:照样展开', async () => {
    open('a {\n  b {\n    two\n  }\n}\nend two\n', 1, 1)
    await editor.getAction('editor.foldAll')!.run()
    const hidden = (): boolean => editor.getTopForLineNumber(3) === editor.getTopForLineNumber(1)
    expect(hidden()).toBe(true)
    keys('C-SPC C-M-s t w o')
    await tick(300)
    expect([at(), hidden(), lit()]).toEqual([[3, 8], false, { now: [[3, 5, 8]], rest: [[6, 5, 8]] }])
    keys('C-g')
    await tick()
    expect([at(), hidden()]).toEqual([[1, 1], true])
  })

  it.each(['', 'C-SPC '])('折着的那段很长:展开之后命中还在眼前(%s)', async (mark) => {
    open(`a {\n${'  x\n'.repeat(200)}  two\n${'  x\n'.repeat(200)}}\n`, 1, 1)
    await editor.getAction('editor.foldAll')!.run()
    keys(`${mark}C-M-s t w o`)
    await tick(300)
    const { startLineNumber, endLineNumber } = editor.getVisibleRanges()[0]
    expect(at()[0]).toBe(202)
    expect(startLineNumber <= 202 && endLineNumber >= 202, `眼前是 ${startLineNumber}–${endLineNumber}`).toBe(true)
  })

  it('搜到一半换了文件、编辑器被拆掉:收掉,不留高亮', () => {
    open('')
    const [was, other] = [THREE, 'zzz'].map((x) => monaco.editor.createModel(x))
    editor.setModel(was)
    keys('C-M-s f')
    editor.setModel(other)
    expect([isearchActive(), was.getAllDecorations().filter((d) => /findMatch/i.test(d.options.className ?? ''))]).toEqual([false, []])
    expect(editor.hasTextFocus()).toBe(true)
    was.dispose()
    keys('C-M-s z')
    expect(isearchActive()).toBe(true)
    cleanup.pop()!()
    keys('x')
    expect(isearchActive()).toBe(false)
    other.dispose()
  })

  it('不归它管的键:先落定,再在编辑器里照原样执行', () => {
    open(THREE, 1, 1)
    keys('C-M-s b C-k')
    expect([isearchActive(), editor.getValue()]).toEqual([false, 'foo a\nb\nfoo b\nFoo c\n'])
  })

  it('组字中的键一律不抢', () => {
    open(THREE)
    keys('C-M-s')
    expect(keys('f', { isComposing: true }).defaultPrevented).toBe(false)
    expect(keys('RET', { isComposing: true }).defaultPrevented).toBe(false)
    expect([isearchActive(), at()]).toEqual([true, [1, 1]])
  })

  it('批量编辑那一种(没有 swoop)和对比视图两侧:⌃S 就是往下找', async () => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanup.push(() => {
      root.unmount()
      host.remove()
    })
    flushSync(() => root.render(createElement(ToolDetailView, { variant: 'diff', path: 'a.txt', before: 'x\nfoo bar', after: 'x\nfoo baz' })))
    await vi.waitFor(() => expect(monaco.editor.getDiffEditors()).toHaveLength(1))
    const diff = monaco.editor.getDiffEditors()[0]
    for (const side of [diff.getOriginalEditor(), diff.getModifiedEditor()]) {
      editor = side as Editor
      editor.setPosition({ lineNumber: 1, column: 1 })
      editor.focus()
      keys('C-s b a')
      expect([at(), lit().now]).toEqual([[2, 7], [[2, 5, 7]]])
      keys('RET')
      expect([isearchActive(), at()]).toEqual([false, [2, 7]])
    }
  })
})

describe('搜到一半 ⌥⇧5 接着换', () => {
  it('换的是正在搜的词,从停着的那处起;只读的说一声', async () => {
    open('foo\nfoo\nfoo', 2, 1)
    answers.push('X')
    keys('C-M-s f o o M-%')
    await tick()
    expect([isearchActive(), replacing()]).toEqual([false, true])
    keys('y y')
    expect(editor.getValue()).toBe('foo\nX\nX')
  })

  // 真 Emacs:搜索出发的地方、停着的那一处的开头,两个都记。
  it('两个出发的地方都进 mark 的历史', async () => {
    open('aa foo bb foo', 1, 2)
    answers.push('XYZW')
    keys('C-M-s f o o M-%')
    await tick()
    keys('!')
    expect([editor.getValue(), editorMarks(editor)]).toEqual(['aa XYZW bb XYZW', { mark: 3, active: false, ring: [1] }])
  })

  it('逐个替换着按 ⌃R:收掉替换,搜起来', async () => {
    open('foo\nfoo', 1, 1)
    answers.push('foo', 'X')
    queryReplace(false)
    await tick()
    expect(replacing()).toBe(true)
    keys('C-r')
    expect([replacing(), isearchActive()]).toEqual([false, true])
  })
})
