// @vitest-environment jsdom
//
// 代码编辑器里的逐个替换。起的是真 Monaco(产品自己那份 ../monaco),按键真往 DOM 上派。底栏问的
// 那两句用假的,那一半在 ../query-replace.test.tsx。
//
// 量不到的:高亮长什么样、输入法开着时按 y。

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
import monaco from '../monaco'
import { queryReplace, replacing } from '../query-replace'
import { eventSignature, kbRef } from '../ui-shared'
import { editorMarks, pushEditorMark } from './editor-mark'
import { attachEmacsKeys, editorHasMark } from './emacs-keys'

let editor: ReturnType<typeof monaco.editor.create>
const cleanup: (() => void)[] = []

function open(text: string, line = 1, column = 1, readOnly = false): void {
  const host = document.createElement('div')
  document.body.append(host)
  editor = monaco.editor.create(host, { value: text, language: 'plaintext', readOnly, automaticLayout: false, minimap: { enabled: false }, dimension: { width: 600, height: 400 } })
  const emacs = attachEmacsKeys(editor, {})
  editor.setPosition({ lineNumber: line, column })
  editor.focus()
  const mine = editor
  cleanup.push(() => {
    emacs.dispose()
    mine.dispose()
    host.remove()
  })
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5))
function press(key: string, init: KeyboardEventInit = {}): void {
  const named: Record<string, [string, number]> = { ArrowDown: ['ArrowDown', 40], '/': ['Slash', 191] }
  const [code, keyCode] = named[key] ?? [`Key${key.toUpperCase()}`, key.toUpperCase().charCodeAt(0)]
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, code, keyCode, bubbles: true, cancelable: true, ...init } as KeyboardEventInit))
}
async function start(from: string, to: string): Promise<void> {
  answers.push(from, to)
  queryReplace(true)
  await tick()
}
const at = (): [number, number] => [editor.getPosition()!.lineNumber, editor.getPosition()!.column]
/** 此刻点亮的那几个字。 */
const lit = (): string[] => {
  const m = editor.getModel()!
  return m
    .getAllDecorations()
    .filter((d) => d.options.inlineClassName === 'swoop-hit')
    .map((d) => m.getValueInRange(d.range))
}

beforeEach(() => {
  kbRef.current = { ...defaultKeybindings('darwin') }
  resetCancelStack()
  configureCancelRouting({ signatureOf: () => kbRef.current.cancel, signatureFor: eventSignature, capturing: () => false })
  resetEcho()
  answers.length = 0
})
afterEach(() => {
  if (replacing()) press('q')
  for (const f of cleanup.splice(0)) f()
})

describe('代码编辑器里一处一处地换', () => {
  it('点亮停着的那一处,y 换、n 跳过;停下之后高亮收走、焦点还给正文', async () => {
    open('foo x\nfoo y\nfoo z')
    await start('foo', 'quux')
    expect(lit()).toEqual(['foo'])
    expect(editor.hasTextFocus()).toBe(false) // 收字的那块没焦点,输入法接不到键
    expect(editor.hasWidgetFocus()).toBe(true)
    press('y')
    expect([lit(), at()]).toEqual([['foo'], [2, 4]])
    press('n')
    press('y')
    expect(editor.getValue()).toBe('quux x\nfoo y\nquux z')
    expect([lit(), at(), currentMessage()]).toEqual([[], [3, 5], '换了 2 处'])
    expect(editor.hasTextFocus()).toBe(true)
  })

  it('整轮一步撤销,前后改的字不并进来', async () => {
    open('a a a')
    editor.trigger('keyboard', 'type', { text: 'z' })
    await start('a', 'bb')
    for (const k of 'yyy') press(k)
    editor.executeEdits('t', [{ range: new monaco.Range(1, 10, 1, 10), text: '!' }])
    expect(editor.getValue()).toBe('zbb bb bb!')
    editor.trigger('t', 'undo', null)
    expect(editor.getValue()).toBe('zbb bb bb')
    editor.trigger('t', 'undo', null)
    expect(editor.getValue()).toBe('za a a')
    expect(at()).toEqual([1, 2])
  })

  // 期望值都是真 Emacs 29.3 跑出来的(同 ../query-replace.test.tsx 那组)。
  describe('旧标记各跟各的字走,出发的地方进历史', () => {
    const spot = (at: number): unknown => editor.getModel()!.getPositionAt(at)
    const run = async (marks: number[], ask: [string, string], keys: string): Promise<unknown[]> => {
      for (const p of marks) pushEditorMark(editor, spot(p) as never)
      await start(...ask)
      for (const k of keys) press(k)
      return Object.values(editorMarks(editor))
    }

    it.each<[string, string, string, number[]]>([
      ['一处一处换', 'ccc', 'yyy', [11, 10, 7, 7]],
      ['一下全换', 'ccc', '!', [11, 10, 7, 7]],
      ['换上一样长的', 'cc', '!', [9, 8, 6, 6]],
      ['换了又撤', 'ccc', 'yyuq', [10, 9, 7, 7]]
    ])('%s', async (_, to, keys, ring) => {
      open('aa bb aa bb aa')
      expect(await run([6, 7, 8, 9], ['aa', to], keys)).toEqual([0, false, ring])
    })

    it('撤掉整轮:各回各的;再重做也对得上。前后改的字各算各的', async () => {
      open('aa bb aa bb aa')
      await run([6, 7, 8, 9], ['aa', 'ccc'], 'yy!')
      editor.executeEdits('t', [{ range: new monaco.Range(1, 1, 1, 1), text: '--' }])
      expect(editorMarks(editor).ring).toEqual([13, 12, 9, 9])
      editor.trigger('t', 'undo', null)
      editor.trigger('t', 'undo', null)
      expect([editor.getValue(), editorMarks(editor)]).toEqual(['aa bb aa bb aa', { mark: 0, active: false, ring: [9, 8, 6, 6] }])
      editor.trigger('t', 'redo', null)
      expect(editorMarks(editor).ring).toEqual([11, 10, 7, 7])
    })

    // Monaco 把紧挨着的几处合成一处撤,单看改动分不出各是哪几个字。期望值是真 Emacs 跑出来的。
    it.each<[string, string, string, string, number[], number[]]>([
      ['紧挨着的几处', 'aaa b', 'a', 'xy', [1, 2, 3, 5], [2, 4, 6, 8]],
      ['中间撤过一处', 'aaa b', 'a', 'xy', [1, 2, 3, 5], [2, 4, 5, 7]],
      ['每行末尾添字', 'ab\ncd', '$', ';', [1, 2, 3, 5], [1, 3, 4, 7]]
    ])('撤掉整轮再重做:%s', async (name, text, from, to, was, now) => {
      open(text)
      await run([...was].reverse(), [from, to], name === '中间撤过一处' ? 'yyuyq' : 'y!')
      const after = [editor.getValue(), editorMarks(editor).ring]
      expect(after[1]).toEqual(now)
      editor.trigger('t', 'undo', null)
      expect([editor.getValue(), editorMarks(editor).ring]).toEqual([text, was])
      editor.trigger('t', 'redo', null)
      expect([editor.getValue(), editorMarks(editor).ring]).toEqual(after)
    })

    it('连着两轮,一轮一轮撤:各走各的', async () => {
      open('aaa b')
      await run([3, 2, 1], ['a', 'xy'], '!')
      editor.setPosition({ lineNumber: 1, column: 1 })
      await start('x', '')
      press('!')
      expect(editorMarks(editor).ring.slice(-3)).toEqual([1, 2, 3])
      editor.trigger('t', 'undo', null)
      expect(editorMarks(editor).ring.slice(-3)).toEqual([2, 4, 6])
      editor.trigger('t', 'undo', null)
      expect([editor.getValue(), editorMarks(editor).ring.slice(-3)]).toEqual(['aaa b', [1, 2, 3]])
    })

    it('撤回去之后另改了一笔,再撤再重做:不按那一趟挪', async () => {
      open('aaa b')
      await run([3, 2, 1], ['a', 'xy'], 'y!')
      editor.trigger('t', 'undo', null)
      editor.executeEdits('t', [{ range: new monaco.Range(1, 1, 1, 1), text: '--' }])
      editor.trigger('t', 'undo', null)
      expect(editorMarks(editor).ring.slice(-3)).toEqual([1, 2, 3])
      editor.trigger('t', 'redo', null)
      expect([editor.getValue(), editorMarks(editor).ring.slice(-3)]).toEqual(['--aaa b', [3, 4, 5]])
    })

    it('撤回去之后另改的那一笔剪掉了标记所在的一段:也一样不按那一趟挪', async () => {
      open('aaa b')
      await run([3, 2, 1], ['a', 'xy'], 'y!')
      editor.trigger('t', 'undo', null)
      editor.executeEdits('t', [{ range: new monaco.Range(1, 1, 1, 3), text: '' }])
      expect(editorMarks(editor).ring.slice(-3)).toEqual([0, 0, 1])
      editor.trigger('t', 'undo', null)
      expect(editorMarks(editor).ring.slice(-3), '撤了回原处').toEqual([1, 2, 3])
      editor.trigger('t', 'redo', null)
      expect([editor.getValue(), editorMarks(editor).ring.slice(-3)]).toEqual(['a b', [0, 0, 1]])
    })

    it('连着删掉的几个字是一步撤:标记回到第一记之前的地方;中间又设过的不拽回老地方', () => {
      const press = (id: string, times: number): void => {
        for (let i = 0; i < times; i++) editor.trigger('keyboard', id, null)
      }
      open('one two', 1, 8)
      pushEditorMark(editor, editor.getPosition()!)
      press('deleteLeft', 3)
      expect([editor.getValue(), editorMarks(editor).mark]).toEqual(['one ', 4])
      editor.trigger('t', 'undo', null)
      expect([editor.getValue(), editorMarks(editor).mark]).toEqual(['one two', 7])

      editor.setPosition({ lineNumber: 1, column: 6 })
      press('deleteRight', 2)
      expect([editor.getValue(), editorMarks(editor).mark]).toEqual(['one t', 5])
      editor.trigger('t', 'undo', null)
      expect([editor.getValue(), editorMarks(editor).mark]).toEqual(['one two', 7])

      editor.setPosition({ lineNumber: 1, column: 8 })
      press('deleteLeft', 1)
      pushEditorMark(editor, editor.getPosition()!)
      press('deleteLeft', 1)
      editor.trigger('t', 'undo', null)
      expect([editor.getValue(), editorMarks(editor).mark]).toEqual(['one two', 5])
    })

    // 标记按 Monaco 的字数记,这种文件里一个换行算两个。
    it('Windows 换行的文件', async () => {
      open('aa\r\naa x\r\naa')
      expect(await run([2, 4, 6], ['aa', 'b\\nb'], '!')).toEqual([0, false, [10, 6, 4]])
      expect(editor.getModel()!.getValue()).toBe('b\r\nb\r\nb\r\nb x\r\nb\r\nb')
      editor.trigger('t', 'undo', null)
      expect(editorMarks(editor)).toEqual({ mark: 0, active: false, ring: [6, 4, 2] })
    })
  })

  it('Windows 换行的文件:行首行尾照样对得上', async () => {
    open('ab\r\nab\r\nab')
    await start('b$\\n^a', '-')
    press('y')
    press('q')
    expect(editor.getModel()!.getValue()).toBe('a-b\r\nab')
    editor.setPosition({ lineNumber: 1, column: 1 })
    await start('$', ';')
    press('!')
    expect(editor.getModel()!.getValue()).toBe('a-b;\r\nab;')
  })

  it('有选区只在选区里;⌃⎵ 的选中态收掉', async () => {
    open('a\na\na')
    press('a') // 让 Monaco 先收到过一记键
    press(' ', { ctrlKey: true, code: 'Space', keyCode: 32 } as KeyboardEventInit)
    expect(editorHasMark(editor)).toBe(true)
    editor.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 2 })
    await start('a', 'b')
    expect(editorHasMark(editor)).toBe(false)
    press('!')
    expect(editor.getValue()).toBe('b\nb\na')
  })

  it('别的命令:先停下,这一记照它本来的意思走', async () => {
    open('a\na\na\na')
    await start('a', 'b')
    press('y')
    press('n', { ctrlKey: true })
    expect([replacing(), at()]).toEqual([false, [3, 2]])
  })

  it('打错的字不落进正文', async () => {
    open('a a')
    await start('a', 'b')
    press('x')
    expect([editor.getValue(), replacing()]).toEqual(['a a', true])
  })

  it('只读的说一声', async () => {
    open('a', 1, 1, true)
    await start('a', 'b')
    expect([replacing(), currentMessage()]).toEqual([false, '这里是只读的,改不了'])
  })

  it('这块编辑器中途换了文件:停下,新文件一个字不动', async () => {
    open('a a')
    await start('a', 'b')
    const other = monaco.editor.createModel('a a', 'plaintext')
    cleanup.push(() => other.dispose())
    editor.setModel(other)
    press('y')
    expect([replacing(), other.getValue()]).toEqual([false, 'a a'])
  })
})
