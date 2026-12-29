// @vitest-environment jsdom
//
// ⌥M x 那一组在代码编辑器里:起真 Monaco,看写进去的样子、撤销算几步、好几个光标、只读。
// 改成什么样在 ../emacs/text-ops.test.ts;输入框那一侧在 ../text-ops-field.test.ts。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const bridge = vi.hoisted(() => {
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
  const bridge = { left: 0, leader: [] as ((s: unknown) => void)[] }
  g.window.api = {
    platform: 'darwin',
    clipboard: { writeText() {}, readText: async () => '' },
    shortcuts: {
      cancelLeader: () => void bridge.left++,
      onLeader: (f: (s: unknown) => void) => (bridge.leader.push(f), () => {})
    }
  }
  return bridge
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

import { currentMessage, resetEcho } from '../echo'
import { runLocalCommandAtFocus } from '../emacs-keys'
import type { Given } from '../emacs/prefix-arg'
import { resetKillRing, ringSnapshot } from '../kill-ring'
import monaco from '../monaco'
import { editorMarks } from './editor-mark'
import { attachEmacsKeys } from './emacs-keys'

let editor: ReturnType<typeof monaco.editor.create>
let close = (): void => {}

/** `|` 光标,`[` 它的另一头,可以有好几对。 */
function open(marked: string, { language = 'plaintext', readOnly = false, eol = '\n' } = {}): void {
  close()
  const sels: { at: number; mark: number }[] = []
  let [text, mark] = ['', -1]
  for (const ch of marked) {
    if (ch === '[') mark = text.length
    else if (ch === '|') {
      sels.push({ at: text.length, mark: mark < 0 ? text.length : mark })
      mark = -1
    } else text += ch
  }
  const host = document.body.appendChild(document.createElement('div'))
  editor = monaco.editor.create(host, {
    value: text,
    language,
    readOnly,
    tabSize: 2,
    detectIndentation: false,
    minimap: { enabled: false },
    dimension: { width: 600, height: 400 }
  })
  const model = editor.getModel()!
  const emacs = attachEmacsKeys(editor)
  const pos = (i: number): monaco.Position => model.getPositionAt(i)
  editor.setSelections(sels.map((s) => monaco.Selection.fromPositions(pos(s.mark), pos(s.at))))
  if (eol !== '\n') model.setEOL(monaco.editor.EndOfLineSequence.CRLF)
  editor.focus()
  const mine = editor
  close = () => {
    close = () => {}
    emacs.dispose()
    mine.dispose()
    host.remove()
  }
}
function shown(): string {
  const model = editor.getModel()!
  const text = model.getValue(monaco.editor.EndOfLinePreference.LF)
  const lines = text.split('\n')
  const offset = (line: number, column: number): number => lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, column - 1)
  const marks = editor.getSelections()!.flatMap((s) => [
    [offset(s.positionLineNumber, s.positionColumn), '|'] as const,
    ...(s.isEmpty() ? [] : [[offset(s.selectionStartLineNumber, s.selectionStartColumn), '['] as const])
  ])
  return marks.sort((a, b) => b[0] - a[0]).reduce((s, [i, ch]) => s.slice(0, i) + ch + s.slice(i), text)
}
const text = (): string => shown().replace(/[[|]/g, '')
const send = (id: string, given: Given = null): string => runLocalCommandAtFocus(id, given)
const ended = (): void => bridge.leader.forEach((f) => f(null))

beforeEach(() => {
  resetEcho()
  resetKillRing()
  bridge.left = 0
})
afterEach(() => {
  ended()
  close()
})

describe('整块挪缩进', () => {
  it('连着挪一直亮着,一步撤销;主进程那边收场了高亮就收', () => {
    open('[aa\nbb|')
    send('indent-rigidly')
    send('indent-rigidly-right')
    send('indent-rigidly-right-to-tab-stop')
    expect(shown()).toBe('[  aa\n  bb|')
    ended()
    expect(shown()).toBe('  aa\n  bb|')
    expect(editorMarks(editor).active).toBe(false)
    send('undo')
    expect(text()).toBe('aa\nbb')
  })

  it('CRLF 的文件:一行不多一行不少,行尾还是 CRLF', () => {
    open('[aa\nbb\ncc|', { eol: '\r\n' })
    send('indent-rigidly', 2)
    expect(editor.getModel()!.getValue()).toBe('  aa\r\n  bb\r\n  cc')
    send('undo')
    expect(editor.getModel()!.getValue()).toBe('aa\r\nbb\r\ncc')
  })

  it('用制表符缩进的文件,按制表位挪写的是制表符', () => {
    open('[aa\nbb|')
    editor.getModel()!.updateOptions({ insertSpaces: false, tabSize: 4, indentSize: 4 })
    send('indent-rigidly-right-to-tab-stop')
    expect(text()).toBe('\taa\n\tbb')
  })
})

describe('写进去、撤回来', () => {
  it('每一条都是一步撤销', () => {
    for (const [id, was] of [
      ['align', '[a = 1\nlonger = 2|'],
      ['sort-lines-reverse', 'a|\nb\nc'],
      ['string-inflection-camelcase', 'foo_b|ar'],
      ['drag-stuff-down', 'a|a\nbb'],
      ['multi-line', 'f(a, |b)'],
      ['randomize-lines', 'a|\nb\nc']
    ]) {
      open(was)
      const before = text()
      send(id)
      expect(text(), id).not.toBe(before)
      send('undo')
      expect(text(), id).toBe(before)
    }
  })

  it('换出来的减号是我们写的:JS 里接着换也还是一整个名字;动过别的字就不算了', () => {
    open('foo|Bar', { language: 'javascript' })
    send('string-inflection-kebab-case')
    expect(shown()).toBe('foo|-bar')
    send('string-inflection-all-cycle')
    expect(shown()).toBe('Foo|_Bar')
    open('foo|Bar', { language: 'javascript' })
    send('string-inflection-kebab-case')
    editor.trigger('keyboard', 'type', { text: 'x' })
    send('string-inflection-upcase')
    expect(shown()).toBe('FOOX|-bar')
  })

  it('旁边是一模一样的行:光标照样走过去,接着按就挪得过去', () => {
    open('}|\n}\nx')
    send('drag-stuff-down')
    expect(shown()).toBe('}\n}|\nx')
    send('drag-stuff-down')
    expect(shown()).toBe('}\nx\n}|')
  })

  it('几个光标一起改:各挪各的行、各换各的名字', () => {
    open('a|a\nbb\nc|c\ndd')
    send('drag-stuff-down')
    expect(shown()).toBe('bb\na|a\ndd\nc|c')
    open('foo_b|ar x_|y')
    send('string-inflection-camelcase')
    expect(shown()).toBe('FooBa|r XY|')
  })

  it('语言是编辑器认的那个:JS 里减号不是名字的一部分', () => {
    open('a-foo|Bar', { language: 'javascript' })
    send('string-inflection-upcase')
    expect(shown()).toBe('a-FOO|_BAR')
  })

  it('选中的挪行,选区跟着', () => {
    open('[aa|\nbb\ncc')
    send('drag-stuff-down')
    send('drag-stuff-down')
    expect(shown()).toBe('bb\ncc\n[aa|')
  })

  it('⌥M x l k 接着 ⌥D 的拼在后面(同 Emacs)', () => {
    open('  foo| bar')
    send('kill-word')
    send('kill-back-to-indentation')
    expect(shown()).toBe('  |')
    expect(ringSnapshot().entries).toEqual([' barfoo'])
  })
})

it('只读的编辑器:一个字不动,说一句,提示面板跟着收', () => {
  open('foo_b|ar', { readOnly: true })
  send('string-inflection-camelcase')
  expect(shown()).toBe('foo_b|ar')
  expect(currentMessage()).toBe('这里是只读的,改不了')
  expect(bridge.left).toBe(1)
})
