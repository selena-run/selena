// @vitest-environment jsdom
//
// 代码编辑器的 emacs 层。**起的是真 Monaco**(产品自己那份 ../monaco,连同它那张键位规则表),
// 按键也是真往 DOM 上派 keydown —— 走一遍窗口捕获阶段的取消链、Monaco 的 onKeyDown、
// 再到 Monaco 自己的键位表,和真窗口里同一个次序。
//
// 量不到的只有两样:像素(jsdom 没有布局,行高取的是 Monaco 的默认值)和输入法。

import { act, createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  const g = globalThis as unknown as Record<string, unknown> & { window: Record<string, unknown> }
  // Monaco 按 `process.platform` 认系统 —— 沙箱模式的入口是 `vscode.process`,借它装成 mac,
  // 否则 ⌃ 会被当成 Linux 的主修饰键,键位规则一条都对不上。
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
  // jsdom 的 UA 会被 Monaco 认成 Safari,走上它那套剪贴板补丁。
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0.0.0 Electron/40.0.0 Safari/537.36' })
  // ui-shared 在模块加载时就读 platform。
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

import { defaultKeybindings } from '../../../shared/store'
import { CANCEL_LEVEL, cancelStackDepth, configureCancelRouting, registerCancel, resetCancelStack } from '../cancel-stack'
import { configureDabbrev } from '../dabbrev'
import { currentMessage, resetEcho } from '../echo'
import { runLocalCommandAtFocus, setMacroRecording } from '../emacs-keys'
import { isearchActive, resetIsearch } from '../isearch'
import { configureKillRingUi, resetKillRing, ringSnapshot, yankHead, yankSettled } from '../kill-ring'
import { useLeaderImePark } from '../leader-ime'
import { currentPlace, localRunnerAt } from '../local-command'
import { Minibuffer, resetMinibuffer } from '../minibuffer'
import monaco from '../monaco'
import { argPending, cancelArg, resetPrefixArg } from '../prefix-arg'
import { eventSignature, kbRef } from '../ui-shared'
import { setCodeNavDeps } from './code-nav'
import { activeCodeNavSite, registerCodeNavSite, type CodeNavSite } from './code-nav'
import { landAt } from './code-site'
import { editorMarks } from './editor-mark'
import { attachEmacsKeys, editorHasMark, lastEditorMark } from './emacs-keys'
import { CodeEditor, MonacoDiffHost, ToolDetailView } from './monaco-views'
import { ProjectScopeProvider } from './project-scope'

type Editor = ReturnType<typeof monaco.editor.create>

const LINES = Array.from({ length: 200 }, (_, i) => `line ${i + 1} aa bb`).join('\n')

let editor: Editor
let emacs: { dispose: () => void }
const cleanup: (() => void)[] = []

function open(text: string, line = 1, column = 1, readOnly = false, opts: Parameters<typeof attachEmacsKeys>[1] = {}): Editor {
  const host = document.createElement('div')
  document.body.append(host)
  editor = monaco.editor.create(host, {
    value: text,
    language: 'plaintext',
    readOnly,
    automaticLayout: false,
    minimap: { enabled: false },
    dimension: { width: 600, height: 400 }
  })
  emacs = attachEmacsKeys(editor, opts)
  editor.setPosition({ lineNumber: line, column })
  editor.focus()
  const mine = editor
  cleanup.push(() => {
    emacs.dispose()
    mine.dispose() // 模型是它自己造的,一起走
    host.remove()
  })
  return editor
}

const NAMED: Record<string, [key: string, code: string, keyCode: number]> = {
  SPC: [' ', 'Space', 32],
  ESC: ['Escape', 'Escape', 27],
  DEL: ['Backspace', 'Backspace', 8],
  '<up>': ['ArrowUp', 'ArrowUp', 38],
  '<down>': ['ArrowDown', 'ArrowDown', 40],
  '<left>': ['ArrowLeft', 'ArrowLeft', 37],
  '<right>': ['ArrowRight', 'ArrowRight', 39],
  '<home>': ['Home', 'Home', 36],
  '<end>': ['End', 'End', 35],
  '/': ['/', 'Slash', 191],
  '-': ['-', 'Minus', 189],
  '*': ['*', 'Digit8', 56],
  '%': ['%', 'Digit5', 53],
  '^': ['^', 'Digit6', 54],
  ';': [';', 'Semicolon', 186],
  '\\': ['\\', 'Backslash', 220],
  // mac 上按着 ⇧ 的 . , 报的是 > <
  '>': ['>', 'Period', 190],
  '<': ['<', 'Comma', 188],
  '{': ['{', 'BracketLeft', 219],
  '}': ['}', 'BracketRight', 221]
}

/** 按一记(Emacs 写法:`C-n` `M-d` `s-<right>`)。没人拦的可打印字符照浏览器那样打进正文。 */
function press(chord: string, extra: KeyboardEventInit = {}): KeyboardEvent {
  const parts = chord.split(/-(?=.)/)
  const base = parts.pop() as string
  const [key, code, keyCode] =
    NAMED[base] ?? (/\d/.test(base) ? [base, `Digit${base}`, base.charCodeAt(0)] : [base, `Key${base.toUpperCase()}`, base.toUpperCase().charCodeAt(0)])
  const e = new KeyboardEvent('keydown', {
    key,
    code,
    keyCode,
    ctrlKey: parts.includes('C'),
    altKey: parts.includes('M'),
    metaKey: parts.includes('s'),
    shiftKey: parts.includes('S') || '*%^<>{}'.includes(base),
    bubbles: true,
    cancelable: true,
    ...extra
  } as KeyboardEventInit)
  document.activeElement?.dispatchEvent(e)
  const typed = !e.defaultPrevented && !e.isComposing && key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey
  if (typed && editor.hasTextFocus()) editor.trigger('keyboard', 'type', { text: key })
  return e
}
const keys = (s: string): void => s.split(' ').forEach((k) => void press(k))

const at = (): [number, number] => {
  const p = editor.getPosition()
  return [p?.lineNumber ?? 0, p?.column ?? 0]
}
const selected = (): string => editor.getModel()?.getValueInRange(editor.getSelection()!) ?? ''
const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
/** 补全框开着吗。它的 DOM 类名晚一拍才挂上,所以问控制器的状态。 */
const suggesting = (): boolean =>
  (editor.getContribution('editor.contrib.suggestController') as unknown as { model: { state: number } }).model.state !== 0
const visible = (cls: string): boolean => !!editor.getContainerDomNode().querySelector(`${cls}.visible`)
const provide = (d: { dispose(): void }): void => void cleanup.push(() => d.dispose())
/** 在外层挂一条,量「这一记有没有传到外面去」。 */
function outer(level: number = CANCEL_LEVEL.RUNNING): { hits: number } {
  const seen = { hits: 0 }
  cleanup.push(registerCancel(level, () => (seen.hits++, true)))
  return seen
}

beforeEach(() => {
  kbRef.current = { ...defaultKeybindings('darwin') }
  resetCancelStack()
  configureCancelRouting({ signatureOf: () => kbRef.current.cancel, signatureFor: eventSignature, capturing: () => false })
  resetPrefixArg()
  resetKillRing()
  resetEcho()
})
afterEach(() => {
  resetIsearch()
  for (const f of cleanup.splice(0)) f()
})

// ── 组字 ────────────────────────────────────────────────────────────────────

describe('★ 拼音打到一半', () => {
  /** 组字时按的键:真编辑器里 `isComposing` 恒是 false(见 leader-ime.ts 的 composingKey),只有键码是 229。 */
  const mid = (chord: string): KeyboardEvent => press(chord, { keyCode: 229 } as KeyboardEventInit)
  /** 真编辑器的组字事件发在 `EditContext` 上;jsdom 没有这个 API,Monaco 退回一个 textarea,在它身上补一个。 */
  const composition = (type: 'compositionstart' | 'compositionend'): void => {
    const el = document.activeElement as HTMLElement & { editContext?: EventTarget }
    if (!el.editContext) {
      el.editContext = new EventTarget()
      el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    }
    el.editContext.dispatchEvent(new Event(type))
  }

  beforeEach(() => {
    const api = window.api as unknown as { shortcuts?: object }
    const silent = (): (() => void) => () => {}
    api.shortcuts = { onLeader: silent, onDescribeArm: silent, onDescribeKey: silent }
    const root = createRoot(document.createElement('div'))
    act(() => root.render(createElement(() => (useLeaderImePark(), null))))
    cleanup.push(() => {
      act(() => root.unmount())
      delete api.shortcuts
    })
  })

  it.each(['C-n', 'C-f', 'C-k', 'C-s', 'C-j'])('%s 归输入法:光标不走,正文不动', (chord) => {
    open('ab\ncd\nef')
    composition('compositionstart')
    expect(mid(chord).defaultPrevented).toBe(false)
    expect([at(), editor.getValue(), isearchActive()]).toEqual([[1, 1], 'ab\ncd\nef', false])
  })

  it('Esc 收的是候选框,外面那层不跟着关', () => {
    open('ab')
    const seen = outer()
    composition('compositionstart')
    mid('ESC')
    expect(seen.hits).toBe(0)
  })

  it('选完字,命令立刻又管用', () => {
    open('ab\ncd')
    composition('compositionstart')
    composition('compositionend')
    press('C-n')
    expect(at()).toEqual([2, 1])
  })
})

// ── 补全框 / 参数提示 ───────────────────────────────────────────────────────

describe('补全框开着时', () => {
  async function openSuggest(): Promise<void> {
    provide(
      monaco.languages.registerCompletionItemProvider('plaintext', {
        provideCompletionItems: () => ({
          suggestions: ['bar1', 'bar2', 'bar3'].map((label) => ({ label, kind: 1, insertText: label, range: undefined as never }))
        })
      })
    )
    open('foo\nbar\nbaz', 2, 4)
    expect(send('complete-at-point')).toBe('done')
    await vi.waitFor(() => expect(suggesting()).toBe(true))
    await tick(20)
  }
  const accept = (): string => {
    editor.trigger('t', 'acceptSelectedSuggestion', null)
    return editor.getValue()
  }

  it('「补全单子」叫得出来;⌃N ⌃P 在候选里走,正文光标不动', async () => {
    await openSuggest()
    keys('C-n C-n C-p')
    expect(at()).toEqual([2, 4])
    expect(suggesting()).toBe(true)
    expect(accept()).toBe('foo\nbar2\nbaz')
  })

  it('⌃U 2 ⌃N、⌃U - ⌃N:走几条、反着走', async () => {
    await openSuggest()
    keys('C-u 2 C-n C-u - C-n')
    expect(at()).toEqual([2, 4])
    expect(accept()).toBe('foo\nbar2\nbaz')
  })

  it('⌃V / ⌥V 归它翻页,正文不滚', async () => {
    await openSuggest()
    expect(press('C-v').defaultPrevented).toBe(true)
    expect(at()).toEqual([2, 4])
    expect(suggesting()).toBe(true)
    expect(accept()).toBe('foo\nbar3\nbaz')
  })

  it.each(['C-g', 'ESC'])('%s 只关它:选区还在,外层也收不到', async (k) => {
    await openSuggest()
    keys('C-SPC')
    const out = outer()
    press(k)
    expect(suggesting()).toBe(false)
    expect(editorHasMark(editor)).toBe(true)
    expect(out.hits).toBe(0)
    expect(editor.hasTextFocus()).toBe(true)
  })

  it('选区激活时上下键仍归补全框', async () => {
    await openSuggest()
    keys('C-SPC <down>')
    expect(at()).toEqual([2, 4])
    expect(suggesting()).toBe(true)
  })
})

describe('参数提示', () => {
  async function openHints(n: number): Promise<void> {
    provide(
      monaco.languages.registerSignatureHelpProvider('plaintext', {
        signatureHelpTriggerCharacters: ['('],
        provideSignatureHelp: () => ({
          value: {
            signatures: Array.from({ length: n }, (_, i) => ({ label: `f(sig${i})`, parameters: [] })),
            activeSignature: 0,
            activeParameter: 0
          },
          dispose() {}
        })
      })
    )
    open('one\nf(\nthree', 2, 3)
    editor.trigger('t', 'editor.action.triggerParameterHints', null)
    await vi.waitFor(() => expect(visible('.parameter-hints-widget')).toBe(true))
  }
  const signature = (): string => editor.getContainerDomNode().querySelector('.parameter-hints-widget .signature')?.textContent ?? ''

  it('不止一条时 ⌃N ⌃P 换重载', async () => {
    await openHints(3)
    keys('C-n C-n C-p')
    expect(at()).toEqual([2, 3])
    expect(signature()).toContain('sig1')
  })

  it('只有一条时 ⌃N 照常下移', async () => {
    await openHints(1)
    keys('C-n')
    expect(at()[0]).toBe(3)
  })

  it('⌃G 关掉', async () => {
    await openHints(1)
    press('C-g')
    expect(visible('.parameter-hints-widget')).toBe(false)
  })
})

// ── 查找框 ──────────────────────────────────────────────────────────────────

describe('查找框', () => {
  const input = (): HTMLTextAreaElement => editor.getContainerDomNode().querySelector('.find-widget .find-part textarea')!
  const openFind = async (text: string, word: string): Promise<void> => {
    open(text)
    press('s-f')
    await vi.waitFor(() => expect(document.activeElement).toBe(input()))
    input().value = word
    input().dispatchEvent(new Event('input', { bubbles: true }))
    await tick(300) // 它自己攒一下再搜
  }
  const box = (): { isRegex: boolean; matchCase: boolean; wholeWord: boolean; searchScope: unknown } =>
    (editor.getContribution('editor.contrib.findController') as unknown as { getState: () => ReturnType<typeof box> }).getState()

  it('⌘F 打开,光标进框;⌃S / ⌃R 往下、往上一处,焦点不动', async () => {
    await openFind('foo a\nfoo b\nfoo c', 'foo')
    const line = (): number | undefined => editor.getSelection()?.startLineNumber
    press('C-s')
    press('C-s')
    expect(line()).toBe(2)
    press('C-s')
    expect(line()).toBe(3)
    press('C-r')
    expect(line()).toBe(2)
    expect(document.activeElement).toBe(input())
    expect(isearchActive()).toBe(false)
  })

  it('⌥R 正则、⌥C 大小写、⌥L 只在选区里找,⌥S W 整词', async () => {
    await openFind('foo a\nfoo b', 'foo')
    const now = (): boolean[] => [box().isRegex, box().matchCase, !!box().searchScope, box().wholeWord]
    expect(now()).toEqual([false, false, false, false]) // 开关是记着的,这条得排在别的动它们的用例前面
    press('M-r')
    expect(now()).toEqual([true, false, false, false])
    press('M-c')
    expect(now()).toEqual([true, true, false, false])
    expect(runLocalCommandAtFocus('isearch-toggle-word', null)).toBe('done') // 前缀键走完,主进程按命令送来
    expect(now()).toEqual([true, true, false, true])
    expect(isearchActive()).toBe(false)
    editor.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 2 })
    press('M-l')
    expect(now()).toEqual([true, true, true, true])
    expect(input().value).toBe('foo') // ⌥L 在框里不是「转小写」
  })

  it('按钮提示上印的是现在的键', async () => {
    await openFind('foo', 'foo')
    const labels = [...editor.getContainerDomNode().querySelectorAll('.find-widget [aria-label]')].map((x) => x.getAttribute('aria-label'))
    const key = (name: RegExp): string | undefined => labels.find((x) => x && name.test(x))?.replace(/^[^(]*\((.*)\)$/, '$1')
    expect([key(/Regular/), key(/Match Case/), key(/Whole/), key(/Selection/)]).toEqual(['⌥R', '⌥C', '⌥S W', '⌥L'])
  })

  it('焦点在正文时 ⌥R ⌥C ⌥L 不归查找框', async () => {
    await openFind('foo', 'foo')
    const was = [box().isRegex, box().matchCase]
    editor.focus()
    await tick() // Monaco 认「焦点走了」晚一拍
    press('M-c')
    press('M-r')
    expect([box().isRegex, box().matchCase]).toEqual(was)
    expect(editor.getValue()).toBe('Foo')
  })
})

// ── ⌃G / Esc ────────────────────────────────────────────────────────────────

describe('⌃G 一次退一级', () => {
  it('没有可取消的:放行给外层;外层也没有就说一声,不弹「转到行」', () => {
    open('foo\nbar', 2, 1)
    const out = outer()
    press('C-g')
    expect(out.hits).toBe(1)
    resetCancelStack()
    configureCancelRouting({ signatureOf: () => kbRef.current.cancel, signatureFor: eventSignature, capturing: () => false })
    press('C-g')
    expect(editor.hasTextFocus()).toBe(true)
    expect(currentMessage()).not.toBe('')
  })

  it('焦点在查找框里也关得掉它,并回到正文', async () => {
    open('foo\nbar')
    press('s-f')
    await vi.waitFor(() => expect(visible('.find-widget')).toBe(true))
    await vi.waitFor(() => expect(editor.hasTextFocus()).toBe(false))
    const out = outer()
    press('C-g')
    expect(visible('.find-widget')).toBe(false)
    expect(editor.hasTextFocus()).toBe(true)
    expect(out.hits).toBe(0)
  })

  it('没挂 emacs 层的查找框也关得掉,没有查找框时不弹「转到行」', async () => {
    open('foo\nbar')
    emacs.dispose()
    press('C-s')
    await vi.waitFor(() => expect(visible('.find-widget')).toBe(true))
    press('C-g')
    expect(visible('.find-widget')).toBe(false)
    press('C-g')
    await tick(50)
    expect(editor.hasTextFocus()).toBe(true)
  })

  it('问题说明条 → 查找框 → 多光标 → 选区,各占一记', async () => {
    open('foo\nfoo\nfoo')
    monaco.editor.setModelMarkers(editor.getModel()!, 't', [
      { severity: 8, message: '坏了', startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 4 }
    ])
    press('s-f')
    await vi.waitFor(() => expect(visible('.find-widget')).toBe(true))
    editor.focus()
    editor.trigger('t', 'editor.action.marker.next', null)
    const marker = (): boolean => !!editor.getContainerDomNode().querySelector('.marker-widget')
    await vi.waitFor(() => expect(marker()).toBe(true))
    editor.focus()
    editor.setSelections([
      { selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 4 },
      { selectionStartLineNumber: 2, selectionStartColumn: 1, positionLineNumber: 2, positionColumn: 4 }
    ])
    const out = outer()
    const state = (): unknown[] => [marker(), visible('.find-widget'), editor.getSelections()?.length, selected()]
    expect(state()).toEqual([true, true, 2, 'foo'])
    press('C-g')
    expect(state()).toEqual([false, true, 2, 'foo'])
    press('C-g')
    expect(state()).toEqual([false, false, 2, 'foo'])
    press('C-g')
    expect(state()).toEqual([false, false, 1, 'foo'])
    press('C-g')
    expect(state()).toEqual([false, false, 1, ''])
    expect(out.hits).toBe(0)
    press('C-g')
    expect(out.hits).toBe(1)
  })

  it.each(['C-g', 'ESC'])('%s 收起选区和选择状态,光标留在原处', (k) => {
    open('foo bar\nbaz')
    keys('C-SPC C-f C-f C-f')
    const out = outer()
    press(k)
    expect(editorHasMark(editor)).toBe(false)
    expect(selected()).toBe('')
    expect(at()).toEqual([1, 4])
    expect(out.hits).toBe(0)
  })

  it('重命名框开着时 Esc 只关它', async () => {
    provide(monaco.languages.registerRenameProvider('plaintext', { provideRenameEdits: () => ({ edits: [] }) }))
    open('foo bar')
    keys('C-SPC')
    editor.trigger('t', 'editor.action.rename', null)
    const box = (): boolean => !!document.activeElement?.closest('.rename-box')
    await vi.waitFor(() => expect(box()).toBe(true))
    press('ESC')
    await vi.waitFor(() => expect(box()).toBe(false))
    expect(editorHasMark(editor)).toBe(true)
  })

  it('焦点不在编辑器里:不抢这一记,选区也不动', async () => {
    open('foo bar')
    keys('C-SPC C-f C-f')
    editor.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 3 })
    const other = document.body.appendChild(document.createElement('input'))
    cleanup.push(() => other.remove())
    other.focus()
    await tick() // Monaco 认「焦点走了」晚一拍
    const out = outer()
    press('C-g')
    expect(out.hits).toBe(1)
    expect(selected()).toBe('fo')
  })

  it('后来才进的全屏阅读排在它外面:先收选区,再退全屏', () => {
    open('foo bar')
    keys('C-SPC C-f')
    const full = outer(CANCEL_LEVEL.MODE) // 全屏阅读是进了全屏才登记的,同档里后登记的先收
    press('C-g')
    expect([editorHasMark(editor), full.hits]).toEqual([false, 0])
    press('C-g')
    expect(full.hits).toBe(1)
  })

  it('装在弹窗里:先关查找框、收选区,再关弹窗', async () => {
    open('foo bar')
    emacs.dispose()
    const host = editor.getContainerDomNode()
    host.setAttribute('role', 'dialog')
    host.setAttribute('aria-modal', 'true')
    cleanup.push(attachEmacsKeys(editor).dispose)
    const modal = outer(CANCEL_LEVEL.OVERLAY)
    keys('C-SPC C-f s-f')
    await vi.waitFor(() => expect(visible('.find-widget')).toBe(true))
    press('ESC')
    expect([visible('.find-widget'), editorHasMark(editor), modal.hits]).toEqual([false, true, 0])
    keys('C-u C-g')
    expect([argPending(), editorHasMark(editor), modal.hits]).toEqual([false, true, 0])
    press('C-g')
    expect([editorHasMark(editor), modal.hits]).toEqual([false, 0])
    press('C-g')
    expect(modal.hits).toBe(1)
  })

  // 工具详情的 diff 形态。这一条挂的是产品那个组件,量的是「两侧都接上了」。
  it('弹窗里的对比视图,左右两侧都一样:⌘F 开查找框、⌃S 边打边找,Esc / ⌃G 只收它们', async () => {
    const host = document.createElement('div')
    host.setAttribute('role', 'dialog')
    host.setAttribute('aria-modal', 'true')
    document.body.append(host)
    const root = createRoot(host)
    const before = cancelStackDepth()
    flushSync(() => root.render(createElement(ToolDetailView, { variant: 'diff', path: 'a.txt', before: 'foo bar', after: 'foo baz' })))
    await vi.waitFor(() => expect(monaco.editor.getDiffEditors()).toHaveLength(1))
    const diff = monaco.editor.getDiffEditors()[0]
    const modal = outer(CANCEL_LEVEL.OVERLAY)
    for (const [side, close] of [
      [diff.getOriginalEditor(), 'ESC'],
      [diff.getModifiedEditor(), 'C-g']
    ] as const) {
      editor = side as Editor
      editor.focus()
      press('s-f')
      await vi.waitFor(() => expect(visible('.find-widget')).toBe(true))
      press(close)
      expect([visible('.find-widget'), modal.hits]).toEqual([false, 0])
      editor.focus()
      press('C-s')
      expect(isearchActive()).toBe(true)
      press(close)
      expect([isearchActive(), modal.hits]).toEqual([false, 0])
    }
    root.unmount()
    host.remove()
    expect(cancelStackDepth()).toBe(before + 1) // 只剩上面那条 outer
  })

  it('卸载时注销', () => {
    const before = cancelStackDepth()
    open('foo')
    expect(cancelStackDepth()).toBeGreaterThan(before)
    emacs.dispose()
    expect(cancelStackDepth()).toBe(before)
  })
})

// ── ⌃U ──────────────────────────────────────────────────────────────────────

describe('⌃U 数字参数', () => {
  it('⌃U 5 ⌃N 下移 5 行,5 不进正文;⌃U ⌃F 是 4', () => {
    open(LINES)
    keys('C-u 5 C-n')
    expect(at()[0]).toBe(6)
    expect(editor.getValue()).toBe(LINES)
    keys('C-u C-f')
    expect(at()[1]).toBe(5)
    keys('C-n')
    expect(at()[0]).toBe(7)
  })

  it('⌃U 8 ⌃D 删 8 个字,撤销一次全回来', () => {
    open('abcdefghij')
    keys('C-u 8 C-d')
    expect(editor.getValue()).toBe('ij')
    keys('C-/')
    expect(editor.getValue()).toBe('abcdefghij')
  })

  // 期望值取自真 Emacs 29.3,输入框那边是同一张表(prefix-arg.test.ts)。
  it.each<[chord: string, before: string, after: string, killed: string]>([
    ['C-u 2 C-k', 'one\nt|wo\nthree', 'one\nt|', 'wo\nthree'],
    ['C-u 0 C-k', 'one\nt|wo\nthree', 'one\n|wo\nthree', 't'],
    ['C-u - C-k', 'one\nt|wo\nthree', '|wo\nthree', 'one\nt'],
    ['C-u 2 C-d', 'a|bcd', 'a|d', 'bc'],
    ['C-u - 2 C-d', 'abc|d', 'a|d', 'bc'],
    ['C-u 3 M-d', '|one two three four', '| four', 'one two three'],
    ['C-u - M-d', 'one two|', 'one |', 'two'],
    ['C-u 4 C-t', 'a|bcdef', 'bcdea|f', ''],
    ['C-u - M-c', 'one two|', 'one Two|', ''],
    ['C-u 2 M-u', '|one\ntwo three', 'ONE\nTWO| three', ''],
    ['C-u - 2 M-f', 'one two three|', 'one |two three', ''],
    ['C-u 3 C-a', 'a|a\nbb\ncc', 'aa\nbb\n|cc', ''],
    ['C-u 2 C-e', '|aa\nbb\ncc', 'aa\nbb\ncc|', ''],
    ['C-u 3 DEL', 'abcd|e', 'a|e', 'bcd'],
    ['C-u 2 <down>', '|aa\nbb\ncc', 'aa\nbb\n|cc', ''],
    ['C-u - <right>', 'ab|c', 'a|bc', '']
  ])('%s:%j → %j', (chord, before, after, killed) => {
    for (const eol of ['\n', '\r\n']) {
      const i = before.indexOf('|')
      const head = before.slice(0, i).split('\n')
      open(before.replace('|', '').replaceAll('\n', eol), head.length, head[head.length - 1].length + 1)
      resetKillRing()
      keys(chord)
      const [line, column] = at()
      const got = editor.getModel()!.getValue(1).split('\n')
      got[line - 1] = got[line - 1].slice(0, column - 1) + '|' + got[line - 1].slice(column - 1)
      expect(got.join('\n'), JSON.stringify(eol)).toBe(after)
      expect(yankHead()).toBe(killed)
    }
  })

  it('剪几整行也是一步撤销', () => {
    open('one\ntwo\nthree')
    keys('C-u 2 C-k')
    expect(editor.getValue()).toBe('three')
    keys('C-/')
    expect(editor.getValue()).toBe('one\ntwo\nthree')
  })

  it('不够的整个不做,说一声', () => {
    open('abc', 1, 2)
    keys('C-u 9 C-d')
    expect(editor.getValue()).toBe('abc')
    expect(currentMessage()).not.toBe('')
  })

  it('裸 ⌃U ⌃Y:光标留在前面;接着 ⌥Y 换掉的还是那一段', async () => {
    open('one two')
    keys('M-d C-f M-d') // 环里:two、one
    expect(editor.getValue()).toBe(' ')
    keys('C-u C-y')
    await tick(5)
    expect([editor.getValue(), at()]).toEqual([' two', [1, 2]])
    keys('M-y')
    expect([editor.getValue(), at()]).toEqual([' one', [1, 2]])
  })

  it('⌃U 2 ⌃Y:环里第二条', async () => {
    open('one two')
    keys('M-d C-f M-d C-u 2 C-y')
    await tick(5)
    expect(editor.getValue()).toBe(' one')
  })

  it('⌃U - ⌃N 是往上;⌃U 0 ⌃N 不动、说一声', () => {
    open(LINES, 5)
    keys('C-u - 2 C-n')
    expect(at()[0]).toBe(3)
    keys('C-u 0 C-n')
    expect(at()[0]).toBe(3)
    expect(currentMessage()).not.toBe('')
  })

  it('⌃U 8 * 插 8 个,撤销一次全回来;再打的数字是字', () => {
    open('ab', 1, 2)
    keys('C-u 8 *')
    expect(editor.getValue()).toBe('a********b')
    expect(at()).toEqual([1, 10])
    keys('5')
    expect(editor.getValue()).toBe('a********5b')
    keys('C-/ C-/')
    expect(editor.getValue()).toBe('ab')
  })

  it('⌃U 之后按了没绑的键:等待结束,这一记照它本来的意思走', () => {
    open(LINES)
    keys('C-u S-<right>')
    expect(argPending()).toBe(false)
    expect(selected()).toBe('l')
    keys('5')
    expect(editor.getModel()?.getLineContent(1)).toBe('5ine 1 aa bb')
  })

  it('单按修饰键不算数', () => {
    open(LINES)
    keys('C-u')
    press('x', { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } as KeyboardEventInit)
    expect(argPending()).toBe(true)
  })

  it('组字中的键不拿来重复,但等待到此为止', () => {
    open('ab')
    keys('C-u')
    expect(press('n', { keyCode: 229 } as KeyboardEventInit).defaultPrevented).toBe(false)
    expect(argPending()).toBe(false)
  })

  it('焦点切走就结束', () => {
    open('ab')
    keys('C-u 5')
    const other = document.body.appendChild(document.createElement('input'))
    cleanup.push(() => other.remove())
    other.focus()
    expect(argPending()).toBe(false)
  })

  it('⌃G 取消参数并说一声;选区留着', () => {
    cleanup.push(registerCancel(CANCEL_LEVEL.LEADER, () => cancelArg())) // App 里登记的就是这一条
    open('abcdef')
    keys('C-SPC C-f C-u 5 C-g')
    expect(argPending()).toBe(false)
    expect(currentMessage()).not.toBe('')
    expect(editorHasMark(editor)).toBe(true)
    keys('C-f')
    expect(at()).toEqual([1, 3])
  })

  it('只读编辑器里打字不重复,也不留着参数', () => {
    open('ab', 1, 1, true)
    keys('C-u x')
    expect(editor.getValue()).toBe('ab')
    expect(argPending()).toBe(false)
  })
})

// ── 选区 ────────────────────────────────────────────────────────────────────

describe('选择状态什么时候失活', () => {
  it('复制之后:选区收起,再走不会拉出新选区', () => {
    open('foo bar baz')
    keys('C-SPC C-f C-f C-f M-w')
    expect(yankHead()).toBe('foo')
    expect(editorHasMark(editor)).toBe(false)
    expect([selected(), at()]).toEqual(['', [1, 4]])
    keys('C-f C-f')
    expect(selected()).toBe('')
  })

  it('往回选的,复制完光标留在光标那头', () => {
    open('foo bar baz', 1, 8)
    keys('C-SPC M-b M-w')
    expect(yankHead()).toBe('bar')
    expect(at()).toEqual([1, 5])
  })

  it('剪切之后、打字之后', () => {
    open('foo bar baz')
    keys('C-SPC C-f C-f C-w')
    expect(editorHasMark(editor)).toBe(false)
    keys('C-SPC x C-f C-f')
    expect(editorHasMark(editor)).toBe(false)
    expect(selected()).toBe('')
  })

  it('选着一段按 ⌥D:改完选区也收起', () => {
    open('foo bar baz')
    keys('C-SPC C-f C-f C-f M-d')
    expect(editor.getValue()).toBe('foo baz')
    expect([editorHasMark(editor), selected()]).toEqual([false, ''])
  })

  it('点鼠标', () => {
    open('foo bar baz')
    keys('C-SPC C-f')
    const line = editor.getContainerDomNode().querySelector('.view-lines') as HTMLElement
    line.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 100, clientY: 5 }))
    expect(editorHasMark(editor)).toBe(false)
  })

  it('⌘C 复制', () => {
    open('foo bar baz')
    keys('C-SPC C-f C-f')
    const copy = new Event('copy', { bubbles: true, cancelable: true })
    Object.assign(copy, { clipboardData: { setData() {}, getData: () => '', types: [], files: [] } })
    document.activeElement?.dispatchEvent(copy)
    expect(editorHasMark(editor)).toBe(false)
    keys('C-f C-f')
    expect(selected()).toBe('')
  })

  it('失活之后位置还记着', () => {
    open('foo bar\nbaz', 1, 3)
    keys('C-SPC C-n M-w')
    expect(lastEditorMark(editor)).toMatchObject({ lineNumber: 1, column: 3 })
  })

  it('原地连按两次 ⌃⎵:不选了,标记留着', () => {
    open('foo')
    keys('C-SPC C-SPC')
    expect(editorHasMark(editor)).toBe(false)
    expect(lastEditorMark(editor)).toMatchObject({ lineNumber: 1, column: 1 })
  })

  it('走开过再按 ⌃⎵:在新位置重设,接着的移动从那儿拉', () => {
    open('foo bar baz')
    keys('C-SPC C-f C-f C-SPC C-f')
    expect(editorHasMark(editor)).toBe(true)
    expect(selected()).toBe('o')
  })

  it('走开又回到原处再按:也是重设', () => {
    open('foo')
    keys('C-SPC C-f C-b C-SPC')
    expect(editorHasMark(editor)).toBe(true)
  })

  it('留着别的选区时按 ⌃⎵:从光标处重新开始选', () => {
    open('foo bar baz')
    editor.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 4 })
    keys('C-SPC C-f')
    expect(selected()).toBe(' ')
  })
})

// ── mark 的历史 ─────────────────────────────────────────────────────────────

describe('mark 的历史', () => {
  /** ⌃X ⌃X 走的是主进程那边的前缀;这儿借 ⌃X 一个键直接按它。 */
  beforeEach(() => void (kbRef.current = { ...kbRef.current, 'exchange-point-and-mark': 'ctrl+x' }))

  it('⌃U ⌃⎵ 依次跳回,转一圈再来;跳过去不选', () => {
    open(LINES)
    keys('C-SPC C-n C-n C-SPC C-n C-n C-SPC C-n C-n')
    const rows: number[] = []
    for (let i = 0; i < 4; i++) {
      keys('C-u C-SPC')
      rows.push(at()[0])
    }
    expect(rows).toEqual([5, 3, 1, 5])
    expect([editorHasMark(editor), selected()]).toEqual([false, ''])
  })

  it('⌃U ⌃⎵ 跳回去之后马上按 ⌃⎵:在那儿重设,不是把更早的那个标记选上', () => {
    open(LINES)
    keys('C-SPC C-n C-n C-SPC C-n C-n C-u C-SPC C-SPC')
    expect(at()[0]).toBe(3)
    expect([editorHasMark(editor), selected()]).toEqual([true, ''])
  })

  // 期望值都是真 Emacs 29.3 跑出来的,同 ../text-mark.test.ts。
  it.each<[string, string]>([
    ['紧接着撤', 'C-/'],
    ['重做了再撤', 'C-/ M-S-- C-/'],
    ['剪完打过字', 'x C-/ C-/'],
    ['剪完在原地粘回来过', 'C-y C-/ C-/']
  ])('倒着选一段剪掉,%s:标记回到剪之前的地方,⌃X ⌃X 又选得上', async (_, then) => {
    open('one two three four', 1, 14)
    keys('C-SPC M-b M-b C-w')
    expect(editorMarks(editor).mark).toBe(4)
    for (const k of then.split(' ')) {
      keys(k)
      await tick(5)
    }
    expect([editor.getValue(), editorMarks(editor).mark]).toEqual(['one two three four', 13])
    keys('C-x')
    expect(selected()).toBe('two three')
  })

  it('剪完标记又设到了别处:撤的时候照常跟着字挪', async () => {
    open('one two three four', 1, 14)
    keys('C-SPC M-b M-b C-w M-> C-y')
    await tick(5)
    keys('C-/ C-/')
    expect([editor.getValue(), editorMarks(editor).mark]).toEqual(['one two three four', 18])
  })

  it('剪掉的那段把标记和历史一起包在里头,撤了各回各的;粘回一样的字不算撤', async () => {
    open('one two three four', 1, 5)
    keys('C-SPC C-f C-f C-SPC C-a M-f C-k')
    expect(editorMarks(editor)).toEqual({ mark: 3, active: false, ring: [3] })
    keys('C-/')
    expect(editorMarks(editor)).toEqual({ mark: 6, active: false, ring: [4] })
    keys('C-k C-y')
    await tick(5)
    expect([editor.getValue(), editorMarks(editor)]).toEqual(['one two three four', { mark: 3, active: false, ring: [3, 3] }])
  })

  it('没设过:光标不动,说一声', () => {
    open('foo', 1, 2)
    keys('C-u C-SPC')
    expect(at()).toEqual([1, 2])
    expect(currentMessage()).not.toBe('')
  })

  it('⌥> 之前的位置记着;正选着就不另记', () => {
    open(LINES, 7, 3)
    kbRef.current = { ...kbRef.current, 'end-of-line': '', 'end-of-buffer': 'ctrl+e' }
    keys('C-e C-u C-SPC')
    expect(at()).toEqual([7, 3])
    keys('C-SPC C-e')
    expect(lastEditorMark(editor)).toMatchObject({ lineNumber: 7, column: 3 })
    expect(editorHasMark(editor)).toBe(true)
  })

  it('改了字,位置跟着走', () => {
    open('aaa\nbbb\nccc', 2, 2)
    keys('C-SPC')
    editor.executeEdits('t', [{ range: new monaco.Range(1, 1, 1, 1), text: 'new\nnew\n' }])
    expect(lastEditorMark(editor)).toMatchObject({ lineNumber: 4, column: 2 })
    // 一次改两处(多光标):前面那处把它推下去,后面那处不碍事
    editor.executeEdits('t', [
      { range: new monaco.Range(1, 1, 3, 1), text: '' },
      { range: new monaco.Range(5, 1, 5, 4), text: 'c' }
    ])
    expect(lastEditorMark(editor)).toMatchObject({ lineNumber: 2, column: 2 })
  })

  it('⌃X ⌃X:失活了也对调,换完重新选上', () => {
    open('foo bar\nbaz', 1, 5)
    keys('C-SPC C-f C-f x')
    expect(editorHasMark(editor)).toBe(false)
    keys('C-x')
    expect(at()).toEqual([1, 5])
    expect(editorHasMark(editor)).toBe(true)
    expect(selected()).toBe('x')
    keys('C-x')
    expect(at()).toEqual([1, 6])
  })

  it('按文件各记各的:换过去再换回来还在', () => {
    open('one two', 1, 5)
    emacs.dispose()
    let file = 'a'
    emacs = attachEmacsKeys(editor, { doc: () => file })
    keys('C-SPC')
    file = 'b'
    editor.setValue('another')
    expect(lastEditorMark(editor)).toBeNull()
    keys('C-SPC')
    file = 'a'
    editor.setValue('one two')
    expect(lastEditorMark(editor)).toMatchObject({ lineNumber: 1, column: 5 })
  })

  it('查找框开着时换了文件:上一份里出发的地方不记到这一份头上', async () => {
    open('foo bar\nbaz bar', 1, 1)
    emacs.dispose()
    let file = 'a'
    emacs = attachEmacsKeys(editor, { doc: () => file })
    press('s-f')
    await vi.waitFor(() => expect(document.activeElement?.closest('.find-widget')).not.toBeNull())
    file = 'b'
    editor.setValue('another\nfile')
    editor.setPosition({ lineNumber: 2, column: 3 })
    editor.focus()
    await tick(20)
    expect(lastEditorMark(editor)).toBeNull()
  })

  it('从查找框回来、光标挪过了:出发的地方记着', async () => {
    open('foo bar\nbaz bar', 1, 1)
    press('s-f')
    await vi.waitFor(() => expect(document.activeElement?.closest('.find-widget')).not.toBeNull())
    editor.setPosition({ lineNumber: 2, column: 5 })
    editor.getContribution<{ closeFindWidget(): void } & monaco.editor.IEditorContribution>('editor.contrib.findController')?.closeFindWidget()
    editor.focus()
    await tick(20)
    expect(at()).toEqual([2, 5])
    keys('C-u C-SPC')
    expect(at()).toEqual([1, 1])
  })

  it('粘完 ⌃X ⌃X 选中的就是刚粘的那段', async () => {
    open('one two', 1, 5)
    keys('M-d')
    keys('C-y')
    await tick(5)
    expect([editor.getValue(), at()]).toEqual(['one two', [1, 8]])
    keys('C-x')
    expect(selected()).toBe('two')
  })

  it('盖着一段粘也一样', async () => {
    open('one two', 1, 1)
    keys('M-d')
    editor.setSelection(new monaco.Range(1, 2, 1, 5)) // 「two」
    keys('C-y')
    await tick(5)
    expect(editor.getValue()).toBe(' one')
    keys('C-x')
    expect(selected()).toBe('one')
  })
})

describe('选区激活时的方向键', () => {
  it.each<[string, string]>([
    ['<right> <right>', 'fo'],
    ['<down> <left>', 'foo b'],
    ['<end>', 'foo b'],
    ['s-<right>', 'foo b'],
    ['M-<right>', 'foo'],
    ['s-<down>', 'foo b\nqux'],
    ['<end> <home> <right>', 'f']
  ])('⌃⎵ %s 选中 %j', (chord, want) => {
    open('foo b\nqux')
    keys(`C-SPC ${chord}`)
    expect(selected().slice(0, want.length)).toBe(want)
    expect(editorHasMark(editor)).toBe(true)
  })

  it('选到一半换 ⌃N 接着长', () => {
    open(LINES, 5, 3)
    keys('C-SPC <right> C-n <down>')
    expect(editor.getSelection()).toMatchObject({ startLineNumber: 5, startColumn: 3, endLineNumber: 7, endColumn: 4 })
  })

  it('没激活时照旧归 Monaco,走了不选', () => {
    open('foo b\nqux')
    keys('<right> <down>')
    expect([at(), selected()]).toEqual([[2, 2], ''])
  })
})

// ── ⌥{ ⌥} ───────────────────────────────────────────────────────────────────

describe('⌥} / ⌥{', () => {
  const TEXT = 'p1\np1\n\np2\n \t\np3'

  // 借 ⌃N ⌃P 按它们:花括号那两个键的 code 上面的 press 造不出来。
  beforeEach(() => {
    kbRef.current = {
      ...kbRef.current,
      'next-line': '',
      'previous-line': '',
      'forward-paragraph': 'ctrl+n',
      'backward-paragraph': 'ctrl+p'
    }
  })

  it('停在段后、段前的空行上,只有空白的行也算;没有了就到头', () => {
    open(TEXT)
    const rows = (chord: string): number[] => {
      keys(chord)
      return at()
    }
    expect(rows('C-n')).toEqual([3, 1])
    expect(rows('C-n')).toEqual([5, 1])
    expect(rows('C-n')).toEqual([6, 3])
    expect(rows('C-p')).toEqual([5, 1])
    expect(rows('C-p')).toEqual([3, 1])
    expect(rows('C-p')).toEqual([1, 1])
  })

  it('选着就跟着长,往回也拉得动', () => {
    open(TEXT, 4, 2)
    keys('C-SPC C-n')
    expect(selected()).toBe('2\n')
    keys('C-p')
    expect(selected()).toBe('\np')
    keys('C-p')
    expect(selected()).toBe('p1\np1\n\np')
  })
})

// ── ⌃L ──────────────────────────────────────────────────────────────────────

describe('⌃L', () => {
  const LINE = 18
  const top = (): number => editor.getScrollTop()
  /** 看得见字的那一截(底下的横向滚动条不算)。 */
  const view = (): number => 400 - editor.getLayoutInfo().horizontalScrollbarHeight

  it('连按:居中 → 顶 → 底 → 居中;隔了别的键从头来', () => {
    open(LINES, 100)
    const y = 99 * LINE
    const tops = [1, 2, 3, 4].map(() => {
      keys('C-l')
      return top()
    })
    const middle = y - (view() - LINE) / 2
    expect(tops).toEqual([middle, y, y - view() + LINE, middle])
    keys('C-f C-l')
    expect(top()).toBe(middle)
  })

  it('⌃U n ⌃L:放到第 n 行,负数从底下数', () => {
    open(LINES, 100)
    keys('C-u 3 C-l')
    expect(top()).toBe((99 - 3) * LINE)
    keys('C-u - 2 C-l')
    expect(top()).toBe(99 * LINE - view() + 2 * LINE)
  })

  it('滚不动了说一声', () => {
    open('a\nb')
    keys('C-l')
    expect(currentMessage()).not.toBe('')
  })
})

// ── 翻屏 ────────────────────────────────────────────────────────────────────

describe('⌃V / ⌥V', () => {
  const PAGE = Math.floor(400 / 18) - 2

  it('滚一屏减两行,光标停在屏内同一行', () => {
    open(LINES, 6, 3)
    const line = editor.getOption(monaco.editor.EditorOption.lineHeight)
    const row = (): number => at()[0] - 1 - editor.getScrollTop() / line
    const before = row()
    keys('C-v')
    expect(at()).toEqual([6 + PAGE, 3])
    expect(editor.getScrollTop()).toBe(PAGE * line)
    expect(row()).toBe(before)
    keys('M-v')
    expect(at()).toEqual([6, 3])
    expect(editor.getScrollTop()).toBe(0)
  })

  // 光标在屏幕最上面 5 行(吸附行盖得住的地方)时,Monaco 会把画面往回拉到光标上方留出 5 行。
  it.each([1, 3])('光标在第 %i 行:一样滚够一屏减两行,光标停在看得见的地方', (line) => {
    open(LINES, line)
    keys('C-v')
    expect(editor.getScrollTop() / 18).toBe(PAGE)
    expect(at()[0]).toBe(PAGE + 6)
    keys('C-n')
    expect(editor.getScrollTop() / 18).toBe(PAGE) // 接着走一行,画面不往回跳
    keys('C-v')
    expect(editor.getScrollTop() / 18).toBe(2 * PAGE)
  })

  // 反过来那头:光标贴着屏底时会被多拉下去几行,中间那几行就从没在屏幕上出现过。
  it('光标贴着屏底:也只滚一屏减两行,不跳过几行', () => {
    open(LINES)
    editor.setPosition({ lineNumber: 22, column: 1 })
    editor.setScrollTop(0)
    keys('C-v')
    expect(editor.getScrollTop() / 18).toBe(PAGE)
    expect(at()[0]).toBeLessThanOrEqual(PAGE + 22)
  })

  // 产品里的代码编辑器开着平滑滚动:Monaco 往回拉的那一下是动画,当场读滚动量看不出来。
  it.each([1, 22])('开着平滑滚动也一样:光标在第 %i 行,停稳之后还是一屏减两行', async (line) => {
    open(LINES)
    editor.updateOptions({ smoothScrolling: true })
    editor.setPosition({ lineNumber: line, column: 1 })
    editor.setScrollTop(0)
    keys('C-v')
    await tick(300)
    expect(editor.getScrollTop() / 18).toBe(PAGE)
    expect(editor.getRawOptions().smoothScrolling).toBe(true)
  })

  // 对比视图的一侧比另一侧少几十行时,中间是一段没有行的空带,光标停不进去。
  it.each([10, 25, 60])('隔着 %i 行高的空带:每一记都滚一屏减两行,不卡住,也不谎报到头', (rows) => {
    open(LINES)
    editor.changeViewZones((z) => void z.addZone({ afterLineNumber: 12, heightInLines: rows, domNode: document.createElement('div') }))
    const tops = (chord: string): number[] => Array.from({ length: 6 }, () => (press(chord), editor.getScrollTop() / 18))
    expect(tops('C-v')).toEqual([1, 2, 3, 4, 5, 6].map((i) => i * PAGE))
    expect(at()[0]).toBeGreaterThan(6 * PAGE - rows) // 过了空带,光标跟上来了
    expect(at()[0]).toBeLessThan(6 * PAGE - rows + 400 / 18)
    expect(tops('M-v')).toEqual([5, 4, 3, 2, 1, 0].map((i) => i * PAGE))
    expect(at()[0]).toBeLessThanOrEqual(12)
    expect(currentMessage()).toBe('')
  })

  it('⌃U 3 ⌃V 只滚 3 行', () => {
    open(LINES, 6, 1)
    keys('C-u 3 C-v')
    expect(at()[0]).toBe(9)
    expect(editor.getScrollTop()).toBe(3 * 18)
  })

  it('光标在第 1 行 ⌃U 2 ⌃V:真的滚 2 行,不是原地不动', () => {
    open(LINES)
    keys('C-u 2 C-v')
    expect(editor.getScrollTop()).toBe(2 * 18)
  })

  it('⌃U - 3 ⌃V 反着滚 3 行', () => {
    open(LINES, 50, 1)
    editor.setScrollTop(40 * 18)
    keys('C-u - 3 C-v')
    expect([at()[0], editor.getScrollTop()]).toEqual([47, 37 * 18])
  })

  it('滚轮滚远了再按:从眼前这一屏往下翻,不跳回光标原来那儿', () => {
    open(LINES, 6, 3)
    const paged = (chord: string): number => {
      editor.setScrollTop(100 * 18)
      keys(chord)
      const top = editor.getScrollTop() / 18
      expect(at()[0]).toBeGreaterThan(top)
      expect(at()[0]).toBeLessThan(top + 400 / 18)
      return top
    }
    expect(paged('C-v')).toBe(100 + PAGE)
    editor.setPosition({ lineNumber: 200, column: 1 })
    expect(paged('M-v')).toBe(100 - PAGE)
  })

  it('到头了说一声', () => {
    open(LINES)
    keys('M-v')
    expect(currentMessage()).toContain('开头')
    editor.setPosition({ lineNumber: 200, column: 1 })
    editor.setScrollTop(1e9)
    keys('C-v C-v')
    expect(currentMessage()).toContain('末尾')
  })

  it('选区激活时跟着长', () => {
    open(LINES, 6)
    keys('C-SPC C-v')
    expect(editor.getSelection()).toMatchObject({ startLineNumber: 6, endLineNumber: 6 + PAGE })
  })
})

// ── 撤销 ────────────────────────────────────────────────────────────────────

describe('一条命令一步撤销', () => {
  it('连剪两次、前后打的字,各自一步', () => {
    open('one\ntwo')
    keys('x y C-k C-k z w')
    expect(editor.getValue()).toBe('xyzwtwo')
    keys('C-/')
    expect(editor.getValue()).toBe('xytwo')
    keys('C-/')
    expect(editor.getValue()).toBe('xy\ntwo')
    keys('C-/')
    expect(editor.getValue()).toBe('xyone\ntwo')
    keys('C-/')
    expect(editor.getValue()).toBe('one\ntwo')
  })

  it('粘贴也是自己一步:紧挨着按两次,一次撤一段', async () => {
    open('one')
    keys('C-k a C-y C-y')
    await tick(5)
    expect(editor.getValue()).toBe('aoneone')
    keys('C-/')
    expect(editor.getValue()).toBe('aone')
    keys('C-/')
    expect(editor.getValue()).toBe('a')
  })
})

// ── 杀死环的词序 ────────────────────────────────────────────────────────────

describe('往回删的词拼在前面', () => {
  it.each<[string, number, string, string]>([
    ['连按两次 ⌥⌫', 16, 'M-DEL M-DEL', 'world foo'],
    ['⌥D 接 ⌥⌫', 13, 'M-d M-DEL', 'world foo'],
    ['⌃U 2 ⌥⌫', 16, 'C-u 2 M-DEL', 'world foo']
  ])('%s:环头等于原文那一段,粘回来一字不差', async (_name, column, chord, want) => {
    open('hello world foo', 1, column)
    keys(chord)
    expect(editor.getValue()).toBe('hello ')
    expect(yankHead()).toBe(want)
    keys('C-y')
    await tick(5)
    expect(editor.getValue()).toBe('hello world foo')
  })
})

// ── 按句、按段、按空白 ──────────────────────────────────────────────────────
// 算法本身在 emacs/edit-ops.test.ts,这儿钉的是接到编辑器上:键、光标落点、选中、撤销一步、说的那句话。

/** 这份换成这种语言,等它的规则装好(Monaco 的语言包是用到才装的)。 */
async function asLanguage(lang: string): Promise<void> {
  monaco.editor.setModelLanguage(editor.getModel()!, lang)
  await vi.waitFor(() => expect(monaco.languages.getEncodedLanguageId(lang)).toBeGreaterThan(0))
  await tick(50)
}

describe('按句走、按句剪', () => {
  const TEXT = '第一句。第二句!\n\nOne here.  Two (yes?)  tail'

  it('⌥E 一句句走到句尾,⌥A 走回句首,⌃U 2 走两句', () => {
    open(TEXT)
    expect(walk('M-e', 5)).toEqual([[1, 5], [1, 9], [3, 10], [3, 22], [3, 28]])
    expect(currentMessage()).toBe('')
    keys('M-e')
    expect(currentMessage()).toBe('已经到末尾了')
    expect(walk('M-a', 4)).toEqual([[3, 24], [3, 12], [3, 1], [1, 5]])
    keys('M-a M-a')
    expect(currentMessage()).toBe('已经到开头了')
    keys('C-u 2 M-e')
    expect(at()).toEqual([1, 9])
  })

  it('选着的时候接着长', () => {
    open(TEXT)
    keys('C-SPC M-e')
    expect(selected()).toBe('第一句。')
  })

  it('⌥K 剪到句尾,连按接成一条,一次撤销退一步', () => {
    open(TEXT)
    keys('M-k M-k')
    expect(editor.getValue()).toBe('\n\nOne here.  Two (yes?)  tail')
    expect(ringSnapshot().entries).toEqual(['第一句。第二句!'])
    keys('C-/')
    expect(editor.getValue()).toBe(TEXT.slice(4))
  })

  it('CRLF 的文件里,跨行照样落得准', () => {
    open('one\r\ntwo\r\n\r\nthree.  four', 1, 1)
    keys('M-e')
    expect(at()).toEqual([2, 4])
    keys('M-e')
    expect(at()).toEqual([4, 7])
    keys('M-a')
    expect(at()).toEqual([4, 1])
  })
})

describe('⌥H、⌃X h', () => {
  const TEXT = 'a1\na2\n\nb1\n\nc1\n'

  it('⌥H 选中这一段,连按往下扩,mark 在下面那头', () => {
    open(TEXT, 2, 2)
    keys('M-h')
    expect(selected()).toBe('a1\na2\n')
    expect(at()).toEqual([1, 1])
    keys('M-h')
    expect(selected()).toBe('a1\na2\n\nb1\n')
    keys('M-h M-h')
    expect(selected()).toBe(TEXT)
    expect(currentMessage()).toBe('下面没有别的段落了')
    expect(at()).toEqual([1, 1])
  })

  it('⌃U 2 ⌥H 一次两段;接着移动会收放选区', () => {
    open(TEXT, 1, 1)
    keys('C-u 2 M-h')
    expect(selected()).toBe('a1\na2\n\nb1\n')
    keys('C-n')
    expect(selected()).toBe('a2\n\nb1\n')
  })

  it('⌃U -1 ⌥H 往上选:光标在下面那头', () => {
    open(TEXT, 4, 3)
    keys('C-u - M-h')
    expect(selected()).toBe('\nb1\n')
    expect(at()).toEqual([5, 1])
  })

  it('⌃X h 选中全部,光标在开头;空的说一声', () => {
    open(TEXT, 2, 2)
    expect(send('mark-whole-buffer')).toBe('done')
    expect(selected()).toBe(TEXT)
    expect(at()).toEqual([1, 1])
    keys('C-w')
    expect(editor.getValue()).toBe('')
    send('mark-whole-buffer')
    expect(currentMessage()).toBe('这里还没有字')
    expect(editorHasMark(editor)).toBe(false)
  })
})

// 断行、对调、照字面插的细节对过真 Emacs(scripts/emacs-oracle 的 ol* tx* ts* tp* qi* ak*),那边一侧就是这块
// 编辑器。这儿看的是按键接没接上、一次撤销退几步、几个光标,和 ⌃Q 等键的那一段。
describe('★ ⌃O 断开一行', () => {
  it('光标不动,只断一行(Monaco 自己也认 ⌃O);⌃U 3 断三行,一次撤销退一步', () => {
    open('hello world', 1, 6)
    keys('C-o')
    expect([editor.getValue(), at()]).toEqual(['hello\n world', [1, 6]])
    keys('C-u 3 C-o')
    expect([editor.getValue(), at()]).toEqual(['hello\n\n\n\n world', [1, 6]])
    keys('C-/')
    expect(editor.getValue()).toBe('hello\n world')
  })

  it('只读的:说一声,不断', () => {
    open('ab', 1, 2, true)
    keys('C-o')
    expect([editor.getValue(), !!currentMessage()]).toEqual(['ab', true])
  })
})

describe('★ ⌃⌥T 对调', () => {
  it('对调两段括号,一次撤销退一步;换不成说一声,光标不动', () => {
    open('f(a) [b] c', 1, 5)
    keys('C-M-t')
    expect([editor.getValue(), at()]).toEqual(['f[b] (a) c', [1, 9]])
    keys('C-/')
    expect(editor.getValue()).toBe('f(a) [b] c')
    editor.setPosition({ lineNumber: 1, column: 4 })
    keys('C-M-t')
    expect([editor.getValue(), at(), currentMessage()]).toEqual(['f(a) [b] c', [1, 4], '光标前后没有两段可以对调'])
  })
})

describe('★ ⌃⌥W 下一次剪切接上', () => {
  it('走开再剪也接得上;往回剪的接在前面', () => {
    open('aa bb cc')
    keys('M-d C-e C-M-w M-DEL')
    expect([editor.getValue(), ringSnapshot().entries]).toEqual([' bb ', ['ccaa']])
  })
})

describe('★ ⌃⌥R 往上按正则找', () => {
  it('起手就是正则;再按是更上面一处', () => {
    open('a1\na2\na3\n', 4, 1)
    keys('C-M-r')
    for (const k of ['a', '\\', 'd']) press(k)
    expect(currentMessage()).toMatch(/^往上找\(正则\)/)
    keys('C-M-r')
    expect(currentMessage()).toMatch(/^往上找\(正则\)/)
    press('ESC') // 落定或退掉都行,别漏给下一条
    resetIsearch()
  })
})

describe('★ ⌥R 到眼前第几行', () => {
  const LINE = 18
  /** 眼前头一行、末一行(整行露出来的)。 */
  const seen = (): [number, number] => {
    const top = Math.ceil(editor.getScrollTop() / LINE)
    return [top + 1, Math.floor((editor.getScrollTop() + 400) / LINE)]
  }

  it('连按:中 → 顶 → 底 → 中,停在行首,画面不动;隔了别的键从头来', () => {
    open(LINES, 100, 3)
    keys('C-l')
    const y = editor.getScrollTop()
    const [first, last] = seen()
    const middle = first + Math.floor((last - first + 1) / 2)
    const stops = [1, 2, 3, 4].map(() => {
      keys('M-r')
      return at()
    })
    expect(stops).toEqual([[middle, 1], [first, 1], [last, 1], [middle, 1]])
    keys('C-f M-r')
    expect([at(), editor.getScrollTop()]).toEqual([[middle, 1], y])
  })

  it('⌃U n:第 n 行,0 是最上面,负数从底下数', () => {
    open(LINES, 100)
    keys('C-l')
    const [first, last] = seen()
    keys('C-u 3 M-r')
    expect(at()).toEqual([first + 3, 1])
    keys('C-u 0 M-r')
    expect(at()).toEqual([first, 1])
    keys('C-u - 2 M-r')
    expect(at()).toEqual([last - 1, 1])
  })

  it('只露半截的不算;横向滚动条没出来就不占地方,最下一行贴着底也算', () => {
    open(LINES)
    editor.setScrollTop(80 * LINE + 14) // 底边正好是第 103 行的下沿
    keys('C-u - 1 M-r')
    expect(at()).toEqual([103, 1])
    keys('C-u 0 M-r')
    expect(at(), '第 81 行只露着下半截,不算').toEqual([82, 1])
    vi.spyOn(editor, 'getScrollWidth').mockReturnValue(5000) // 有一行放不下(jsdom 里字没有宽度,量不出来)
    keys('C-u - 1 M-r')
    expect(at()).toEqual([102, 1])
  })

  it('顶上粘着的那几行盖住的不算:最上一行是它们底下的头一行', () => {
    open(LINES)
    editor.setScrollTop(80 * LINE)
    const real = editor.getContribution.bind(editor)
    vi.spyOn(editor, 'getContribution').mockImplementation((id) =>
      id === 'store.contrib.stickyScrollController' ? ({ findScrollWidgetState: () => ({ startLineNumbers: [1, 9] }) } as never) : real(id)
    )
    keys('C-u 0 M-r')
    expect(at()).toEqual([83, 1])
  })

  it('文件没写满一屏:那一行下面没有字了就到文末;选着的接着选', () => {
    open('ab\ncd\nef', 1, 1)
    keys('M-r')
    expect(at()).toEqual([3, 3])
    keys('M-r')
    expect(at()).toEqual([1, 1])
    keys('C-f C-SPC M-r')
    expect([at(), selected()]).toEqual([[3, 3], 'b\ncd\nef'])
  })
})

describe('★ ⌃Q 照字面插', () => {
  let stopped = false
  beforeEach(() => {
    stopped = false
    ;(window.api as unknown as { shortcuts: unknown }).shortcuts = {
      setCapture: (on: boolean) => void (stopped = on),
      onLeader: () => () => {},
      noteLocalCommand: () => {}
    }
  })
  afterEach(() => {
    window.dispatchEvent(new Event('blur')) // 没收掉的等待别漏进下一条
    delete (window.api as unknown as { shortcuts?: unknown }).shortcuts
  })

  it('下一记插进去,连着 ⌃U 的份数;一次撤销退一步', () => {
    open('ab', 1, 2)
    keys('C-u 3 C-q')
    expect([stopped, currentMessage()]).toEqual([true, expect.stringContaining('照字面插入')])
    press('x')
    expect([editor.getValue(), at(), stopped]).toEqual(['axxxb', [1, 5], false])
    keys('C-/')
    expect(editor.getValue()).toBe('ab')
  })

  it('★ 控制字符在这儿插得进去:Esc、⌃G 不是「算了」', () => {
    open('ab', 1, 2)
    keys('C-q ESC C-q C-g')
    expect(editor.getValue()).toBe('a\x1b\x07b')
    expect(currentMessage()).toBe('插入了⌃G')
  })

  it('每个光标各插一份,选着的不换掉', () => {
    open('ab\nab', 1, 1)
    editor.setSelections([new monaco.Selection(1, 1, 1, 2), new monaco.Selection(2, 1, 2, 2)])
    keys('C-q x')
    expect(editor.getValue()).toBe('axb\naxb')
  })

  it('只读的:不等,说一声', () => {
    open('ab', 1, 2, true)
    keys('C-q')
    expect([stopped, currentMessage()]).toEqual([false, '这里是只读的,改不了'])
  })
})

describe('⌥Z 剪到某个字', () => {
  const answer = (ch: string | null): { asked: unknown[] } => {
    const asked: unknown[] = []
    configureKillRingUi(async (opts) => {
      asked.push(opts)
      ;(document.activeElement as HTMLElement).blur() // 问字的时候焦点在底栏
      return ch
    })
    return { asked }
  }

  it('连那个字一起剪,焦点回来,一次撤销退一步', async () => {
    open('foo-bar-baz', 1, 2)
    const { asked } = answer('-')
    keys('M-z')
    await tick(5)
    expect(asked).toHaveLength(1)
    expect(editor.getValue()).toBe('fbar-baz')
    expect(editor.hasTextFocus()).toBe(true)
    expect(yankHead()).toBe('oo-')
    keys('C-/')
    expect(editor.getValue()).toBe('foo-bar-baz')
  })

  it('⌃U 2 是第二个那个字;没有就说一声,一个字不动', async () => {
    open('foo-bar-baz')
    answer('-')
    keys('C-u 2 M-z')
    await tick(5)
    expect(editor.getValue()).toBe('baz')
    keys('M-z')
    await tick(5)
    expect(editor.getValue()).toBe('baz')
    expect(currentMessage()).toContain('-')
    expect(yankHead()).toBe('foo-bar-')
  })

  it('没答:什么都不动', async () => {
    open('foo-bar', 1, 2)
    answer(null)
    keys('M-z')
    await tick(5)
    expect([editor.getValue(), at(), yankHead()]).toEqual(['foo-bar', [1, 2], ''])
    expect(editor.hasTextFocus()).toBe(true)
  })
})

describe('改字的那几条', () => {
  it.each<[name: string, text: string, pos: [number, number], go: () => void, want: string, caret: [number, number]]>([
    ['⌥⇧6 并到上一行', 'foo  \n   bar', [2, 5], () => keys('M-^'), 'foo bar', [1, 4]],
    ['⌥\\ 删两侧空白', 'a   b', [1, 3], () => keys('M-\\'), 'ab', [1, 2]],
    ['⌥⎵ 并成一个', 'a   b', [1, 3], () => keys('M-SPC'), 'a b', [1, 3]],
    ['⌥⎵ 本来就一个:只挪光标', 'a b', [1, 2], () => keys('M-SPC'), 'a b', [1, 3]],
    ['⌃X ⌃O', 'a\n\n\n\nb', [3, 1], () => void send('delete-blank-lines'), 'a\n\nb', [2, 1]],
    ['⌃X ⌃T', 'a\nb\nc', [2, 2], () => void send('transpose-lines'), 'b\na\nc', [3, 1]],
    ['⌥Q', '一行\n断开\n\n下一段', [2, 1], () => keys('M-q'), '一行断开\n\n下一段', [1, 3]],
    ['⌃U 2 ⌃X ⌃T', 'a\nb\nc\nd', [2, 1], () => void send('transpose-lines', 2), 'b\nc\na\nd', [4, 1]]
  ])('%s,一次撤销退一步', (_name, text, [line, col], go, want, caret) => {
    open(text, line, col)
    go()
    expect(editor.getValue()).toBe(want)
    expect(at()).toEqual(caret)
    expect(currentMessage()).toBe('')
    if (want === text) return
    keys('C-/')
    expect(editor.getValue()).toBe(text)
  })

  it('选着一段按 ⌃T:照样对调光标两边的字,选区收起', () => {
    open('abcd')
    keys('C-SPC C-f C-f C-t')
    expect([editor.getValue(), at(), selected()]).toEqual(['acbd', [1, 4], ''])
    expect(editorHasMark(editor)).toBe(false)
  })

  it('⌃X ⌃U 选中的变大写,选区收起;没选中说一声', () => {
    open('foo bar', 1, 1)
    send('upcase-region')
    expect(editor.getValue()).toBe('foo bar')
    expect(currentMessage()).not.toBe('')
    keys('C-SPC M-f')
    send('upcase-region')
    expect(editor.getValue()).toBe('FOO bar')
    expect(selected()).toBe('')
  })

  it.each<[string, () => void]>([
    ['⌥⇧6', () => keys('M-^')],
    ['⌥\\', () => keys('M-\\')],
    ['⌃X ⌃O', () => void send('delete-blank-lines')],
    ['⌃X ⌃T', () => void send('transpose-lines')],
    ['⌥Q', () => keys('M-q')],
    ['⌥;', () => keys('M-;')]
  ])('%s 没东西可改:说一声,不往正文里落字', (_name, go) => {
    open('foo')
    go()
    expect(editor.getValue()).toBe('foo')
    expect(currentMessage()).not.toBe('')
  })

  it('只读的:每一条都说改不了', () => {
    for (const id of ['delete-indentation', 'delete-horizontal-space', 'delete-blank-lines', 'transpose-lines', 'unfill-paragraph', 'indent-region']) {
      open('a\n\n\n  b', 2, 1, true)
      resetEcho()
      expect(send(id)).toBe('done')
      expect([id, currentMessage()]).toEqual([id, '这里是只读的,改不了'])
      expect(editor.getValue()).toBe('a\n\n\n  b')
    }
  })

  it('代码里不接行', async () => {
    open('const a = 1\nconst b = 2')
    await asLanguage('typescript')
    keys('M-q')
    expect(editor.getValue()).toBe('const a = 1\nconst b = 2')
    expect(currentMessage()).toContain('这是代码')
  })
})

describe('⌥/ 按前文补全', () => {
  /** 走空了要去读盘(这儿没有项目,读回来是空的),等它一下。 */
  const next = async (): Promise<string> => {
    keys('M-/')
    await yankSettled()
    return shown()
  }

  it('★ 一个个换,走完说一声并还原,再按从头来', async () => {
    cursors('zeb1 zeb2 zeb| zeb3')
    expect(await next()).toBe('zeb1 zeb2 zeb2| zeb3')
    expect(await next()).toBe('zeb1 zeb2 zeb1| zeb3')
    expect(await next()).toBe('zeb1 zeb2 zeb3| zeb3')
    expect(currentMessage()).toBe('')
    expect(await next()).toBe('zeb1 zeb2 zeb| zeb3')
    expect(currentMessage()).toBe('「zeb」没有别的可补了,已经还原')
    expect(await next()).toBe('zeb1 zeb2 zeb2| zeb3')
  })

  it('★ 换过几个之后,⌃/ 一次回到没补的时候;再撤才轮到补之前打的字', async () => {
    cursors('zeb1 zeb2 |')
    keys('z e b')
    await next()
    expect(await next()).toBe('zeb1 zeb2 zeb1|')
    keys('C-/')
    expect(shown()).toBe('zeb1 zeb2 zeb|')
    keys('C-/')
    expect(shown()).toBe('zeb1 zeb2 |')
  })

  it('★ 撤掉补全,停在词尾的标记还在词尾', async () => {
    cursors('foobar fo|')
    expect(await next()).toBe('foobar foobar|')
    keys('C-SPC C-a')
    expect(editorMarks(editor).mark).toBe(13)
    keys('C-/')
    expect([editor.getValue(), editorMarks(editor).mark]).toEqual(['foobar fo', 9])
  })

  it('读完盘才补上的也是单独一步,不和前后的改动连在一起', async () => {
    const api = window.api as unknown as { fs?: unknown }
    api.fs = { listAllFiles: async () => ['src/zebra.ts'], read: async () => null }
    configureDabbrev({ chat: () => [], project: () => ({ id: 'p', open: [] }) })
    cursors('|')
    keys('z e b')
    expect(await next()).toBe('zebra.ts|')
    // 别处写进来的(格式化、文件在外面改了)不自己断撤销
    editor.executeEdits('t', [{ range: new monaco.Range(1, 1, 1, 1), text: '// ' }])
    expect(shown()).toBe('// zebra.ts|')
    keys('C-/')
    expect(shown()).toBe('zebra.ts|')
    keys('C-/')
    expect(shown()).toBe('zeb|')
    configureDabbrev({ chat: () => [], project: () => null })
  })

  it('打了字再按,是拿新的这半个词重新找;打一个字又退掉也算动过', async () => {
    cursors('zeb1xy zeb1 zeb|')
    await next()
    keys('x')
    expect(await next()).toBe('zeb1xy zeb1 zeb1xy|')
    cursors('zeb1xy zeb1 zeb|')
    await next()
    keys('x DEL')
    expect(await next()).toBe('zeb1xy zeb1 zeb1xy|')
  })

  it('几个光标写着同一半个词的一起补;写着别的那个不动,撤销也是一步', async () => {
    cursors('zebra\nzeb|\nzeb|\nfoo|')
    expect(await next()).toBe('zebra\nzebra|\nzebra|\nfoo|')
    keys('C-/')
    expect(shown()).toBe('zebra\nzeb|\nzeb|\nfoo|')
  })

  it('★ 光标后面还连着字:不拿自己刚拼出来的那个词当候选', async () => {
    const api = window.api as unknown as { fs?: unknown }
    // 盘上那份也是它自己
    api.fs = { listAllFiles: async () => [], read: async () => ({ content: 'zebra zebx' }) }
    configureDabbrev({ chat: () => [], project: () => ({ id: 'p', open: ['a.ts'] }) })
    open('zebra zebx', 1, 10, false, { path: () => 'a.ts' })
    expect(await next()).toBe('zebra zebra|x')
    expect(await next()).toBe('zebra zeb|x')
    expect(currentMessage()).toBe('「zeb」没有别的可补了,已经还原')
    configureDabbrev({ chat: () => [], project: () => null })
  })

  it('没得补、只读:说一句,字不动', async () => {
    cursors('foo |')
    expect(await next()).toBe('foo |')
    expect(currentMessage()).toBe('光标前面没有写到一半的词')
    cursors('zebra zeb|', true)
    expect(await next()).toBe('zebra zeb|')
    expect(currentMessage()).toBe('这里是只读的,改不了')
  })
})

describe('⌥⇧5 跳到配对的括号', () => {
  it('在括号上或刚过右括号:跳过去;再按跳回来', () => {
    open('f(a, [b])', 1, 2)
    expect(walk('M-%', 2)).toEqual([[1, 9], [1, 2]])
    editor.setPosition({ lineNumber: 1, column: 10 })
    keys('M-%')
    expect(at()).toEqual([1, 2])
    expect(editor.getValue()).toBe('f(a, [b])')
  })

  it('代码里认得字符串:引号里那个不算', async () => {
    open('f(")", a)')
    await asLanguage('typescript')
    editor.setPosition({ lineNumber: 1, column: 2 })
    keys('M-%')
    expect(at()).toEqual([1, 9])
  })

  it('不在括号上:打一个 %,⌃U 3 打三个;配不上的说一声', () => {
    open('ab (', 1, 2)
    keys('M-%')
    expect(editor.getValue()).toBe('a%b (')
    keys('C-u 3 M-%')
    expect(editor.getValue()).toBe('a%%%%b (')
    keys('C-e C-b M-%')
    expect(editor.getValue()).toBe('a%%%%b (')
    expect(currentMessage()).not.toBe('')
  })
})

describe('⌥; 注释', () => {
  const TEXT = 'const a = 1\nconst b = 2\nconst c = 3'

  it('没选中是当前行,再按去掉;光标跟着字走', async () => {
    open(TEXT, 2, 7)
    await asLanguage('typescript')
    keys('M-;')
    expect(editor.getValue()).toBe('const a = 1\n// const b = 2\nconst c = 3')
    expect(at()).toEqual([2, 10])
    keys('M-;')
    expect(editor.getValue()).toBe(TEXT)
    keys('C-/ C-/')
    expect(editor.getValue()).toBe(TEXT)
  })

  it('选中几行、⌃U 2:都是那几行,做完收起选区,一次撤销退一步', async () => {
    open(TEXT)
    await asLanguage('typescript')
    keys('C-SPC C-n C-e M-;')
    const two = '// const a = 1\n// const b = 2\nconst c = 3'
    expect(editor.getValue()).toBe(two)
    expect(editorHasMark(editor)).toBe(false)
    keys('C-/')
    expect(editor.getValue()).toBe(TEXT)
    editor.setPosition({ lineNumber: 1, column: 3 })
    keys('C-u 2 M-;')
    expect(editor.getValue()).toBe(two)
    expect(selected()).toBe('')
    expect(at()).toEqual([1, 6])
  })

  it('只读的说改不了', async () => {
    open(TEXT, 1, 1, true)
    await asLanguage('typescript')
    keys('M-;')
    expect(currentMessage()).toBe('这里是只读的,改不了')
  })
})

describe('⌃⌥\\ 重排缩进', () => {
  it('整个文件;选了几行就只动那几行;一次撤销退一步', async () => {
    const TEXT = 'function f() {\nreturn [\n1\n]\n}'
    open(TEXT)
    await asLanguage('typescript')
    editor.getModel()?.updateOptions({ tabSize: 2, insertSpaces: true })
    keys('C-M-\\')
    expect(editor.getValue()).toBe('function f() {\n  return [\n    1\n  ]\n}')
    expect(currentMessage()).toBe('重排了 3 行')
    keys('C-M-\\')
    expect(currentMessage()).toBe('缩进都是对的')
    keys('C-/')
    expect(editor.getValue()).toBe(TEXT)
    editor.setSelection({ startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 2 })
    keys('C-M-\\')
    expect(editor.getValue()).toBe('function f() {\nreturn [\n  1\n]\n}')
  })

  it('★ 选到一行注释为止:注释和选区下面那行代码对齐着的,不动', async () => {
    const text = 'type A =\n  | { a: 1 }\n  /** 说一句 */\n  | { b: 1 }\n\nx\n  .a()\n  // 说一句\n\n  .b()'
    open(text)
    await asLanguage('typescript')
    editor.getModel()?.updateOptions({ tabSize: 2, indentSize: 2, insertSpaces: true })
    for (const [from, to] of [[2, 3], [7, 8]]) {
      editor.setSelection({ startLineNumber: from, startColumn: 1, endLineNumber: to, endColumn: 9 })
      keys('C-M-\\')
      expect([currentMessage(), editor.getValue()]).toEqual(['缩进都是对的', text])
    }
  })

  // 改了就是改了字符串的内容,程序跟着变。
  it.each([
    ['typescript', '拿 ${ 开头的行、上一行拿 } 收尾的行、单独的收尾反引号', 'function f() {\nconst a = `\n${b} {\n${c}\n"d ${e({ g: `\n${h}\n` })}\n`\ni()\n}', 'function f() {\n  const a = `\n${b} {\n${c}\n"d ${e({ g: `\n${h}\n` })}\n`\n  i()\n}'],
    ['typescript', '引号、正则里的反引号不是开头', "function f() {\na('`', /`/, `\\``)\nb()\n}", "function f() {\n  a('`', /`/, `\\``)\n  b()\n}"],
    ['go', '原样字符串', 'func f() {\na := `\n${b}\n"c"\n`\nd()\n}', 'func f() {\n  a := `\n${b}\n"c"\n`\n  d()\n}']
  ])('★ %s 多行的反引号字符串里头一个字都不碰:%s', async (lang, _name, text, want) => {
    open(text)
    await asLanguage(lang)
    editor.getModel()?.updateOptions({ tabSize: 2, indentSize: 2, insertSpaces: true })
    keys('C-M-\\')
    expect(editor.getValue()).toBe(want)
  })

  it('★ 只选了标签的一截(没选到 `/>`)也认得出是 JSX;标签里头那段回调照排', async () => {
    const text = 'const f = <T extends A>(a: T) => a\nconst g = (\n  <B\n      c={1}\n    d={() => {\n   e()\n    }}\n  />\n)\nfunction h() {\nreturn 1\n}'
    open(text)
    await asLanguage('typescript')
    editor.getModel()?.updateOptions({ tabSize: 2, indentSize: 2, insertSpaces: true })
    const pick = (from: number, to: number): string => {
      editor.setSelection({ startLineNumber: from, startColumn: 1, endLineNumber: to, endColumn: 99 })
      keys('C-M-\\')
      return currentMessage()
    }
    for (const [from, to] of [[3, 3], [4, 4], [4, 5]]) expect(pick(from, to)).toContain('有 JSX 标签')
    expect(editor.getValue()).toBe(text)
    expect(pick(6, 6)).toBe('重排了 1 行')
    expect(pick(11, 11)).toBe('重排了 1 行')
    expect(editor.getValue()).toBe(text.replace('   e()', '      e()').replace('return', '  return'))
    expect(pick(1, 1)).toBe('缩进都是对的')
  })

  it.each<[string, string, string]>([
    ['认不了的语言', 'python', '这种文件的缩进规则还不认识,没动'],
    ['夹着 JSX', 'typescript', '这里面有 JSX 标签,缩进规则认不全,没动'],
    ['括号对不上', 'go', '括号对不上,没动']
  ])('%s:整段不动,说一声', async (_name, lang, want) => {
    const text = { python: 'if a:\nb', typescript: 'const a = (\n<b>x</b>\n)', go: 'func f() {\na()\n]' }[lang]!
    open(text)
    await asLanguage(lang)
    keys('C-M-\\')
    expect(currentMessage()).toBe(want)
    expect(editor.getValue()).toBe(text)
  })
})

// ── 不是按键来的:M-x / 前缀键 / 宏重放 ─────────────────────────────────────

/** 主进程请渲染层就地执行的一条,走到编辑器里的那条路(前一段在 context-commands.test.ts)。 */
const send = (id: string, n: number | null = null): string => runLocalCommandAtFocus(id, n)

describe('★ 送进来的命令和按键是同一回事', () => {
  const state = (): unknown => [editor.getValue(), at(), selected(), editorHasMark(editor), editor.getScrollTop(), yankHead()]
  const TEXT = 'one two three four\nfive six seven\n\neight nine\n' + LINES

  it.each<[key: string, id: string, n: number | null]>([
    ['C-f', 'forward-char', null],
    ['C-u 5 C-n', 'next-line', 5],
    ['C-u 2 M-f', 'forward-word', 2],
    ['C-u 3 C-d', 'delete-char', 3],
    ['C-k', 'kill-line', null],
    ['C-u 2 M-d', 'kill-word', 2],
    ['M-u', 'upcase-word', null],
    ['C-SPC', 'set-mark', null],
    ['C-v', 'page-down', null],
    ['C-u 3 C-v', 'page-down', 3]
  ])('%s = %s(%s)', (chord, id, n) => {
    const mark = (): void => keys('C-SPC C-f C-f')
    for (const before of [() => {}, mark]) {
      const after = (go: () => void): unknown => {
        resetKillRing()
        open(TEXT, 1, 5)
        before()
        go()
        return state()
      }
      expect(after(() => expect(send(id, n)).toBe('done'))).toEqual(after(() => keys(chord)))
    }
  })

  it('连着剪两次还是接成一条,一次撤销只退一步 —— 杀死环和撤销断点也是同一份', () => {
    open('one\ntwo\nthree')
    send('kill-line')
    send('kill-line')
    expect(yankHead()).toBe('one\n')
    editor.trigger('t', 'undo', null)
    expect(editor.getValue()).toBe('\ntwo\nthree')
  })

  it('参数是 0 自己说一声;不认识的分得清', () => {
    open('foo')
    expect(send('forward-word', 0)).toBe('done')
    expect(currentMessage()).toBe('参数是 0,什么都没动')
    expect(send('send')).toBe('unknown')
    expect(editor.getValue()).toBe('foo')
  })

  it('⌃S:挂了 swoop 的开 swoop', () => {
    const swoop = vi.fn()
    open('foo', 1, 1, false, { swoop })
    send('isearch-forward')
    expect(swoop).toHaveBeenCalledTimes(1)
  })

  it('录宏时主进程自己记过账了,这儿不再捎一次;按键的照记', () => {
    const noteLocalCommand = vi.fn()
    ;(window.api as unknown as { shortcuts: unknown }).shortcuts = { noteLocalCommand }
    open('foo bar')
    setMacroRecording(true)
    send('forward-word')
    expect(noteLocalCommand).not.toHaveBeenCalled()
    keys('C-a')
    expect(noteLocalCommand.mock.calls).toEqual([['beginning-of-line']])
    setMacroRecording(false)
  })

  it('只读的:走得动、复制得了,改不动时说一声', () => {
    open('foo bar', 1, 1, true)
    send('forward-word')
    expect(at()).toEqual([1, 4])
    expect(send('kill-line')).toBe('done')
    expect(currentMessage()).toContain('只读')
    expect(editor.getValue()).toBe('foo bar')
  })

  it('编辑器拆了就不再认领', () => {
    const e = open('foo bar')
    const inner = document.activeElement
    emacs.dispose()
    expect(document.activeElement).toBe(inner)
    expect(send('forward-word')).toBe('unknown')
    expect(e.getPosition()?.column).toBe(1)
  })
})

describe('★ 从 M-x 里选出来的:焦点被借走了,命令还是落回这儿', () => {
  /** 开一个 M-x 那样的输入框,把焦点借走。 */
  async function borrow(): Promise<() => void> {
    const box = document.body.appendChild(document.createElement('div'))
    box.setAttribute('data-layer-transparent', '')
    const input = box.appendChild(document.createElement('input'))
    cleanup.push(() => box.remove())
    input.focus()
    await tick() // Monaco 的失焦晚一拍才报
    return () => box.remove()
  }

  it('它关掉之后、焦点还没还回来:送得到', async () => {
    open('one two three')
    ;(await borrow())()
    expect(document.activeElement).toBe(document.body)
    expect(send('forward-word')).toBe('done')
    expect(at()).toEqual([1, 4])
  })

  it('★ 底栏还开着时按的 ⌃X ⌃X 归它自己的输入框,背后的文件一个字都不动', async () => {
    open('one two three')
    keys('C-SPC C-f C-f C-f')
    await borrow()
    const input = document.activeElement as HTMLInputElement
    input.value = 'ab'
    input.setSelectionRange(0, 0)
    send('exchange-point-and-mark')
    expect([at(), selected(), editorHasMark(editor)]).toEqual([[1, 4], 'one', false])
    send('kill-line')
    await tick()
    expect([input.value, editor.getValue()]).toEqual(['', 'one two three'])
  })

  it('选着一段打开 M-x,选出来的命令接着用这个选区', async () => {
    open('one two three')
    keys('C-SPC C-f C-f C-f')
    ;(await borrow())()
    expect(send('forward-word')).toBe('done')
    expect(selected()).toBe('one two')
  })

  // 真 Emacs:C-SPC C-f M-x C-g C-f,选区还在,接着长。
  it('打开又 ⌃G 退出来:还选着,接着走接着长', async () => {
    open('one two three')
    keys('C-SPC C-f C-f C-f')
    ;(await borrow())()
    editor.focus()
    expect(editorHasMark(editor)).toBe(true)
    keys('C-f C-f')
    expect(selected()).toBe('one t')
  })

  it('期间选区被别的动过,就不算数了', async () => {
    open('one two three')
    keys('C-SPC C-f')
    ;(await borrow())()
    editor.setPosition({ lineNumber: 1, column: 5 })
    send('forward-word')
    expect([selected(), at()]).toEqual(['', [1, 8]])
  })
})

// 真 Emacs:M-. / M-, 不进 mark 的历史;正选着就跟过去,从 mark 一直选到落点。
describe('⌥. ⌥, 落在这份文件里的时候正选着', () => {
  function mount(): void {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const nop = (): void => {}
    act(() => root.render(createElement(CodeEditor, { path: 'src/a.ts', value: 'ab cd\nef gh\nij kl', docVersion: 0, readOnly: false, gotoSeq: 0, onChange: nop, onSave: nop })))
    cleanup.push(() => {
      act(() => root.unmount())
      host.remove()
    })
    editor = monaco.editor.getEditors().at(-1) as Editor
    editor.focus()
  }

  it.each<[string, (line: number, column: number) => void]>([
    ['跳到定义', (line, column) => activeCodeNavSite()?.reveal?.(line, column)],
    ['跳回来', (line, column) => landAt(editor, { line, column, focus: true })]
  ])('%s:选区跟到落点,没在选就只挪光标', async (_name, go) => {
    mount()
    editor.setPosition({ lineNumber: 1, column: 4 })
    go(2, 4)
    expect([at(), selected(), editorMarks(editor)]).toEqual([[2, 4], '', { mark: null, active: false, ring: [] }])
    keys('C-SPC C-f')
    go(3, 2)
    expect([at(), selected(), editorHasMark(editor)]).toEqual([[3, 2], 'gh\ni', true])
    keys('C-f')
    expect(selected()).toBe('gh\nij')
  })
})

describe('⌃X ⌃X 对调光标和标记', () => {
  const xx = (): string => send('exchange-point-and-mark')

  it('选着的时候:光标到另一头,选区不变,再来一次回去', () => {
    open('foo bar baz')
    keys('C-SPC C-f C-f C-f')
    xx()
    expect([at(), selected()]).toEqual([[1, 1], 'foo'])
    xx()
    expect([at(), selected()]).toEqual([[1, 4], 'foo'])
  })

  it('复制完选区收起了:照样对调,而且重新亮起来,接着走就接着选', () => {
    open('foo bar baz')
    keys('C-SPC C-f C-f C-f M-w')
    expect(selected()).toBe('')
    xx()
    expect([at(), selected(), editorHasMark(editor)]).toEqual([[1, 1], 'foo', true])
    xx()
    keys('C-f')
    expect(selected()).toBe('foo ')
  })

  it('标记停在后来被删掉的地方:落到最近的合法位置,不报错', () => {
    open('foo\nbar', 2, 3)
    keys('C-SPC C-g')
    editor.setPosition({ lineNumber: 1, column: 1 })
    editor.setValue('ab')
    xx()
    expect(at()).toEqual([1, 3])
  })

  it('从没设过:说一声', () => {
    open('foo')
    expect(xx()).toBe('done')
    expect(currentMessage()).toContain('还没设过标记')
  })
})

describe('光标此刻在哪份文件的哪儿', () => {
  it('文件、行列、选区起止行;停在下一行行首的不算那一行', () => {
    let path = 'src/a.ts'
    open(LINES, 3, 2, false, { path: () => path })
    expect(currentPlace()).toMatchObject({ path: 'src/a.ts', line: 3, column: 2, selection: null })
    keys('C-a C-SPC C-n C-n')
    path = 'src/b.ts' // 同一个实例会换文件
    expect(currentPlace()).toMatchObject({ path: 'src/b.ts', line: 5, column: 1, selection: { from: 3, to: 4 } })
    path = 'src/a.ts' // 标记是按文件记的
    keys('C-f')
    expect(currentPlace()?.selection).toEqual({ from: 3, to: 5 })
  })

  it('手上的字:选中的那段;没选中是光标处那个词,不挨着词是空的', () => {
    open('call fooBar(1)  x', 1, 8)
    expect(currentPlace()?.text).toBe('fooBar')
    keys('C-a C-SPC C-f C-f')
    expect(currentPlace()?.text).toBe('ca')
    editor.setPosition({ lineNumber: 1, column: 16 })
    expect(currentPlace()?.text).toBe('')
  })

  it('没有文件的给 null 路径', () => {
    open('foo')
    expect(currentPlace()).toMatchObject({ path: null, line: 1, column: 1 })
  })
})

describe('⌘J 按字跳', () => {
  const screen = (): NonNullable<ReturnType<NonNullable<NonNullable<ReturnType<typeof localRunnerAt>>['screen']>>> =>
    localRunnerAt(editor.getContainerDomNode())!.screen!()
  /** 第几行里的「word」。 */
  const at = (line: string, word: string): [ReturnType<typeof screen>[number], number] => {
    const t = screen().find((s) => s.text === line)!
    return [t, line.indexOf(word)]
  }

  it('★ 只给眼前这一屏的行,翻到哪儿给哪儿;空行不给', () => {
    open(LINES.replace('line 2 aa bb', ''))
    expect(screen()[0].text).toBe('line 1 aa bb')
    expect(screen()[1].text).toBe('line 3 aa bb')
    expect(screen().length).toBeLessThan(40)
    editor.setScrollTop(editor.getTopForLineNumber(100), 1)
    expect(screen().map((s) => s.text)).toContain('line 105 aa bb')
    expect(screen().map((s) => s.text)).not.toContain('line 1 aa bb')
  })

  it('折起来的行不给', () => {
    open('a\n  b\n  c\nd')
    ;(editor as unknown as { setHiddenAreas: (r: unknown[]) => void }).setHiddenAreas([new monaco.Range(2, 1, 3, 1)])
    expect(screen().map((s) => s.text)).toEqual(['a', 'd'])
  })

  it('位置跟着滚动和缩放走', () => {
    open(LINES)
    const host = editor.getContainerDomNode()
    const spy = vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 100, 600, 400))
    const line = editor.getTopForLineNumber(2)
    const top = (): number => at('line 3 aa bb', 'aa')[0].rect(7)!.top
    expect(top()).toBe(100 + line * 2)
    editor.setScrollTop(line, 1)
    expect(top()).toBe(100 + line)
    Object.defineProperty(host, 'offsetWidth', { configurable: true, value: 300 })
    expect(top()).toBe(100 + line * 2)
    spy.mockRestore()
  })

  it('★ 光标放到那个字前面;放着 mark 就是扩选', () => {
    open('one two\nthree four')
    let [t, i] = at('three four', 'four')
    t.go(i)
    expect(editor.getPosition()).toMatchObject({ lineNumber: 2, column: 7 })
    expect(lastEditorMark(editor)).toMatchObject({ lineNumber: 1, column: 1 }) // ⌃U ⌃⎵ 回得来
    editor.setPosition({ lineNumber: 1, column: 5 })
    press('C-SPC')
    ;[t, i] = at('three four', 'four')
    t.go(i)
    expect(editor.getModel()!.getValueInRange(editor.getSelection()!)).toBe('two\nthree ')
    expect(editorHasMark(editor)).toBe(true)
  })
})

describe('光标处的说明(⌥M h h)', () => {
  const card = (): boolean => !!editor.getContainerDomNode().querySelector('.monaco-hover:not(.hidden)')
  const hovers = (text: string | null): void =>
    provide(
      monaco.languages.registerHoverProvider('plaintext', {
        provideHover: () => (text ? { contents: [{ value: text }] } : null)
      })
    )

  it('弹得出来,焦点留在正文里;⌃G 收掉它,选区还在', async () => {
    hovers('一个数')
    open('foo bar')
    keys('C-SPC C-f')
    expect(send('describe-at-point')).toBe('done')
    await vi.waitFor(() => expect(card()).toBe(true))
    expect(editor.hasTextFocus()).toBe(true)
    press('C-g')
    expect([card(), selected()]).toEqual([false, 'f'])
    press('C-g')
    expect(selected()).toBe('')
  })

  it('没有说明可给:说一声', async () => {
    vi.useFakeTimers()
    cleanup.push(() => vi.useRealTimers())
    hovers(null)
    open('foo bar')
    send('describe-at-point')
    await vi.advanceTimersByTimeAsync(3500)
    expect(currentMessage()).toContain('没有可说明的')
  })

  it('等的工夫里光标挪走了:不提了', async () => {
    vi.useFakeTimers()
    cleanup.push(() => vi.useRealTimers())
    open('foo bar')
    send('describe-at-point')
    keys('C-f')
    await vi.advanceTimersByTimeAsync(3500)
    expect(currentMessage()).toBe('')
  })
})

describe('对比视图', () => {
  it('左右两边各归各的,都答得出是哪份文件;只读,改不动', async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    act(() => root.render(createElement(MonacoDiffHost, { before: 'old one\nx', after: 'new one two\nx', path: 'src/a.ts' })))
    cleanup.push(() => {
      act(() => root.unmount())
      host.remove()
    })
    const [left, right] = monaco.editor.getEditors().slice(-2) as Editor[]
    for (const [side, text] of [[left, 'old one'], [right, 'new one two']] as const) {
      side.focus()
      expect(side.getModel()?.getLineContent(1)).toBe(text)
      expect(send('end-of-line')).toBe('done')
      expect(currentPlace()).toMatchObject({ path: 'src/a.ts', line: 1, column: text.length + 1 })
      send('kill-region')
      expect(currentMessage()).toContain('只读')
    }
  })
})

// ── 「一个词」到哪儿 ─────────────────────────────────────────────────────────
// 期望值都是真 Emacs 29.3 跑出来的(中文整段算一个词是用户定的那一处)。

/** 连按 n 次,每次落在哪儿。 */
const walk = (chord: string, n: number): [number, number][] =>
  Array.from({ length: n }, () => {
    keys(chord)
    return at()
  })

describe('按词走、按词改', () => {
  it('⌥F ⌥B:中文一整段、标点断开、中英文交界断开、行尾没词了去下一行', () => {
    open('foo.bar(看git状态)\n\n  snake_case', 1, 1)
    expect(walk('M-f', 7)).toEqual([[1, 4], [1, 8], [1, 10], [1, 13], [1, 15], [3, 8], [3, 13]])
    expect(walk('M-b', 7)).toEqual([[3, 9], [3, 3], [1, 13], [1, 10], [1, 9], [1, 5], [1, 1]])
  })

  it('后面没有词了:走到文末;前面没有了走到开头', () => {
    open('  foo ..', 1, 6)
    keys('M-f')
    expect(at()).toEqual([1, 9])
    keys('M-b M-b')
    expect(at()).toEqual([1, 1])
  })

  it('隔着一大片空行也找得到', () => {
    open(`foo${'\n'.repeat(100)}bar`, 1, 4)
    keys('M-f')
    expect(at()).toEqual([101, 4])
    keys('M-b M-b')
    expect(at()).toEqual([1, 1])
  })

  it('选着的时候接着长,往回走也从同一头算', () => {
    open('aa bb cc', 1, 4)
    keys('C-SPC M-f M-f')
    expect(selected()).toBe('bb cc')
    keys('M-b M-b M-b')
    expect(selected()).toBe('aa ')
    expect(at()).toEqual([1, 1])
  })

  it('多光标各走各的', () => {
    open('aa bb\ncccc dd')
    editor.setSelections([1, 2].map((n) => new monaco.Selection(n, 1, n, 1)))
    keys('M-f')
    expect(editor.getSelections()?.map((s) => [s.positionLineNumber, s.positionColumn])).toEqual([[1, 3], [2, 5]])
  })

  it('⌥D ⌥⌫ 跨行,和 ⌥F ⌥B 走的是同一段', () => {
    open('foo\n  bar baz', 1, 4)
    keys('M-d')
    expect(editor.getValue()).toBe('foo baz')
    expect(yankHead()).toBe('\n  bar')
    editor.setPosition({ lineNumber: 1, column: 5 })
    keys('M-DEL')
    expect(editor.getValue()).toBe('baz')
    expect(yankHead()).toBe('foo ')
  })

  it('⌥C 其余小写;⌥U 在行尾改的是下一行的词', () => {
    open('fOO bar\nbaz', 1, 1)
    keys('M-c')
    expect(editor.getValue()).toBe('Foo bar\nbaz')
    keys('M-u M-u')
    expect(editor.getValue()).toBe('Foo BAR\nBAZ')
    expect(at()).toEqual([2, 4])
  })

  it('⌥T:标点留在原地', () => {
    open('foo, (bar)', 1, 4)
    keys('M-t')
    expect(editor.getValue()).toBe('bar, (foo)')
    expect(at()).toEqual([1, 10])
  })

  it('没东西可改时说一声', () => {
    open('foo', 1, 4)
    for (const k of ['M-u', 'C-d']) {
      resetEcho()
      keys(k)
      expect(currentMessage(), k).toBe('后面没有内容了')
    }
    resetEcho()
    keys('M-t')
    expect(currentMessage()).toBe('这里没有两样东西可以对调')
    expect(editor.getValue()).toBe('foo')
  })

  it('只读:说清楚是只读,不说成没内容', () => {
    open('foo bar', 1, 1, true)
    for (const k of ['M-u', 'C-d', 'C-t', 'C-j', 'C-/']) {
      resetEcho()
      keys(k)
      expect(currentMessage(), k).toBe('这里是只读的,改不了')
    }
    keys('M-d')
    expect(currentMessage()).toBe('这里是只读的,没有剪掉,只复制了一份')
    expect(yankHead()).toBe('foo')
    keys('C-y')
    expect(editor.getValue()).toBe('foo bar')
  })

  it('表情按整个字符走和删', () => {
    open('a👨‍👩‍👧b', 1, 2)
    keys('C-d')
    expect(editor.getValue()).toBe('ab')
    open('a👨‍👩‍👧b', 1, 2)
    keys('C-f')
    expect(at()).toEqual([1, 10])
    keys('C-t')
    expect(editor.getValue()).toBe('ab👨‍👩‍👧')
    keys('C-b')
    expect(at()).toEqual([1, 3])
    // ⌫ 归 Monaco:拼出来的表情一次退一个人(emacs 的 DEL 也是),剩下的仍是完整的表情。
    keys('C-e DEL')
    expect(editor.getValue()).toBe('ab👨‍👩')
  })
})

// ── ⌃A ⌃E 的第二下 ──────────────────────────────────────────────────────────

describe('⌃A / ⌃E 连按', () => {
  it('⌃A:先到第一个字,再到行首,再按又回来', () => {
    open('   foo', 1, 6)
    expect(walk('C-a', 3)).toEqual([[1, 4], [1, 1], [1, 4]])
  })

  it.each<[string, string, number[]]>([
    ['行尾注释', 'a = 1  # hi', [12, 6, 12]],
    ['字符串里的不算注释', 'a = "# x"', [10, 10]],
    ['没有注释也没有空白:停着', 'a = 1', [6, 6]],
    ['行尾空白', 'a = 1   ', [9, 6, 9]],
    ['整行都是注释', '  # hi  ', [9, 7, 9]]
  ])('⌃E:%s', (_name, text, want) => {
    open(text)
    monaco.editor.setModelLanguage(editor.getModel()!, 'toml')
    expect(walk('C-e', want.length).map(([, c]) => c)).toEqual(want)
  })

  it('选着的时候接着长;不是全都到了行尾就先都到行尾', () => {
    open('a = 1 # x\nb = 2 # y', 1, 3)
    monaco.editor.setModelLanguage(editor.getModel()!, 'toml')
    keys('C-SPC C-e C-e')
    expect(selected()).toBe('= 1')
    keys('C-g')
    editor.setSelections([new monaco.Selection(1, 10, 1, 10), new monaco.Selection(2, 1, 2, 1)])
    const cols = (): number[] => (editor.getSelections() ?? []).map((s) => s.positionColumn)
    keys('C-e')
    expect(cols()).toEqual([10, 10])
    keys('C-e')
    expect(cols()).toEqual([6, 6])
  })
})

// ── ⌃J ──────────────────────────────────────────────────────────────────────

describe('⌃J', () => {
  it('换行并缩进,不是并行;⌃U n 换 n 行', () => {
    open('  foo bar\nbaz', 1, 6)
    keys('C-j')
    expect(editor.getValue()).toBe('  foo\n   bar\nbaz')
    keys('C-/')
    expect(editor.getValue()).toBe('  foo bar\nbaz')
    keys('C-u 2 C-j')
    expect(editor.getModel()?.getLineCount()).toBe(4)
  })

  it('解绑了也不会变成并行', () => {
    open('foo\nbar')
    kbRef.current = { ...kbRef.current, 'insert-newline': '' }
    keys('C-j')
    expect(editor.getValue()).toBe('foo\nbar')
  })
})

// ── 剪切 / 复制 / 粘贴 ───────────────────────────────────────────────────────

describe('杀死环', () => {
  let clip: string
  let wrote: string[]
  beforeEach(() => {
    clip = ''
    wrote = []
    ;(window as unknown as { api: { clipboard: unknown } }).api.clipboard = {
      writeText: (t: string) => void wrote.push((clip = t)),
      readText: async () => clip
    }
  })

  it('⌃W 没选中:往回剪一个词,接着剪拼在前面', () => {
    open('foo.bar(baz)', 1, 13)
    keys('C-w C-w')
    expect(editor.getValue()).toBe('foo.')
    expect(ringSnapshot().entries).toEqual(['bar(baz)'])
  })

  it('刚按过 ⌃⎵、光标没动时 ⌃W:一个字不剪,收掉标记并说一声;再按才往回剪', () => {
    open('foo bar', 1, 8)
    keys('C-SPC C-w')
    expect([editor.getValue(), editorHasMark(editor), ringSnapshot().entries]).toEqual(['foo bar', false, []])
    expect(currentMessage()).toContain('没选中')
    keys('C-w')
    expect(editor.getValue()).toBe('foo ')
  })

  it('⌃K 后面只剩空白:连换行一起', () => {
    open('ab  \ncd', 1, 3)
    keys('C-k')
    expect([editor.getValue(), ringSnapshot().entries]).toEqual(['abcd', ['  \n']])
  })

  it('CRLF 的文件:剪和复制进环、进剪贴板的都是 \\n', async () => {
    open('one\r\ntwo\r\nthree')
    keys('C-SPC C-n C-n M-w')
    await tick(5)
    expect([clip, ringSnapshot().entries[0]]).toEqual(['one\ntwo\n', 'one\ntwo\n'])
    keys('s-<up> C-u 2 C-k')
    expect(ringSnapshot().entries[0]).toBe('one\ntwo\n')
  })

  it('⌥W 没选中:复制到行尾,光标不动;行尾没内容不碰剪贴板', async () => {
    open('foo bar', 1, 5)
    keys('M-w')
    await tick(5)
    expect(clip).toBe('bar')
    expect(at()).toEqual([1, 5])
    expect(currentMessage()).toBe('已复制到行尾:bar')
    keys('C-e M-w')
    await tick(5)
    expect(wrote).toEqual(['bar'])
    expect(currentMessage()).toBe('这一行后面没有内容,没有复制')
  })

  it.each<[string, () => void, string[]]>([
    ['紧挨着:拼成一条', () => keys('C-k C-k'), ['one\n']],
    ['中间复制过:另起一条', () => keys('C-k C-SPC C-n M-w C-k'), ['two', '\n', 'one']],
    ['中间打过字', () => keys('C-k x C-k'), ['\n', 'one']],
    ['中间点过鼠标', () => {
      keys('C-k')
      editor.setPosition({ lineNumber: 2, column: 1 })
      keys('C-k')
    }, ['two', 'one']],
    ['中间撤销过', () => keys('C-k C-/ C-k'), ['one', 'one']]
  ])('连着剪 —— %s', (_name, act, want) => {
    open('one\ntwo', 1, 1)
    act()
    expect(ringSnapshot().entries).toEqual(want)
  })

  it('剪之前剪贴板里是别处复制的:先收进环,⌃Y ⌥Y 找得回', async () => {
    open('one')
    clip = '外来'
    keys('C-k C-y')
    await tick(5)
    expect(editor.getValue()).toBe('one')
    keys('M-y')
    expect(editor.getValue()).toBe('外来')
  })

  it('⌥Y 接在 ⌃Y 后面一直轮换,不写剪贴板', async () => {
    open('a b c')
    keys('M-d C-f M-d C-f M-d C-y')
    await tick(5)
    const before = wrote.length
    const base = editor.getValue().slice(0, -1)
    const seen = [1, 2, 3, 4].map(() => {
      keys('M-y')
      return editor.getValue().slice(base.length)
    })
    expect(seen).toEqual(['b', 'a', 'c', 'b'])
    await tick(5)
    expect(wrote).toHaveLength(before)
    expect(ringSnapshot().entries).toHaveLength(3)
  })

  it('⌥Y 前面不是 ⌃Y:打开列表,挑中的插在光标处,焦点回来', async () => {
    const asked: string[][] = []
    configureKillRingUi(async (opts) => {
      asked.push(opts.candidates as string[])
      ;(document.activeElement as HTMLElement).blur() // 列表开着时焦点在底栏
      return opts.candidates[1]
    })
    open('a b')
    keys('M-d C-f M-d')
    await tick(5)
    keys('C-a M-y')
    await tick(5)
    expect(asked).toEqual([['1. b', '2. a']])
    expect(editor.getValue()).toBe('a ')
    expect(editor.hasTextFocus()).toBe(true)
  })

  it('环是空的,⌃Y 说一声', async () => {
    open('')
    keys('C-y')
    await tick(5)
    expect(currentMessage()).toBe('粘贴环是空的')
  })

  it('反着选的,⌥W 之后光标还在开头那边', () => {
    open('foo bar', 1, 8)
    keys('C-SPC M-b M-w')
    expect(at()).toEqual([1, 5])
    expect(selected()).toBe('')
    expect(yankHead()).toBe('bar')
  })
})

// ── 去哪儿:转到行、上次改动的地方 ──────────────────────────────────────────

describe('转到行(⌥G g)', () => {
  const root = (): void => {
    const el = document.createElement('div')
    document.body.append(el)
    const r = createRoot(el)
    flushSync(() => r.render(createElement(Minibuffer)))
    cleanup.push(() => {
      resetMinibuffer()
      flushSync(() => r.unmount())
      el.remove()
    })
  }
  const answer = async (text: string): Promise<void> => {
    await vi.waitFor(() => expect(document.querySelector('.minibuf input')).not.toBeNull())
    const input = document.querySelector<HTMLInputElement>('.minibuf input')!
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    act(() => void input.dispatchEvent(new Event('input', { bubbles: true })))
    act(() => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    await tick()
  }

  it('给了数字就直接去,停在行首;⌥, 回得来', () => {
    const pushJump = vi.fn()
    setCodeNavDeps({ message: () => {}, open: () => {}, pushJump })
    cleanup.push(() => setCodeNavDeps(null))
    open(LINES, 3, 5)
    expect(send('goto-line', 120)).toBe('done')
    expect(at()).toEqual([120, 1])
    expect(pushJump).toHaveBeenCalledTimes(1)
    keys('C-u C-SPC')
    expect(at()).toEqual([3, 5])
    send('goto-line', -3)
    expect(at()).toEqual([1, 1])
  })

  it('光一个 ⌃U 照样问,不是去第 4 行', async () => {
    root()
    open(LINES, 3, 5)
    runLocalCommandAtFocus('goto-line', { n: 4, given: true, bare: true })
    await answer('42')
    expect(at()).toEqual([42, 1])
  })

  it('没给就在底栏问,行:列 都认;焦点回到正文', async () => {
    root()
    open(LINES, 3, 5)
    send('goto-line')
    await answer('42:4')
    expect(at()).toEqual([42, 4])
    expect(editor.hasTextFocus()).toBe(true)
  })

  it('比文件还长:停在末尾,说一声', () => {
    open('a\nb\nc')
    send('goto-line', 99)
    expect(at()).toEqual([3, 2])
    expect(currentMessage()).toContain('只有 3 行')
  })

  it('不是行号:不动,说一声', async () => {
    root()
    open(LINES, 3, 5)
    send('goto-line')
    await answer('foo')
    expect(at()).toEqual([3, 5])
    expect(currentMessage()).toContain('「foo」不是行号')
  })

  it('选中态里从 mark 一直选到那一行,问话中途也不丢', async () => {
    root()
    open('a\nb\nc\nd', 1, 1)
    press('C-SPC')
    send('goto-line')
    await answer('3')
    expect(selected()).toBe('a\nb\n')
    expect(editorHasMark(editor)).toBe(true)
  })
})

describe('上次改动的地方(⌥G l)', () => {
  const type = (line: number, column: number, text: string): void => {
    editor.setPosition({ lineNumber: line, column })
    editor.trigger('keyboard', 'type', { text })
  }

  it('回到最近改的那一处,停在那儿再按就再往前;到头说一声', () => {
    open(LINES)
    type(10, 1, 'x')
    type(50, 1, 'y')
    type(90, 1, 'z')
    editor.setPosition({ lineNumber: 1, column: 1 })
    const seen = [1, 2, 3].map(() => (send('goto-last-change'), at()))
    expect(seen).toEqual([[90, 2], [50, 2], [10, 2]])
    send('goto-last-change')
    expect(at()).toEqual([10, 2])
    expect(currentMessage()).toContain('再往前没有')
    send('goto-last-change', -1)
    expect(at()).toEqual([50, 2])
  })

  it('刚改完就按:去的是前一处', () => {
    open(LINES)
    type(10, 1, 'x')
    type(50, 1, 'y')
    send('goto-last-change')
    expect(at()).toEqual([10, 2])
  })

  it('前面又加了几行,记着的那处跟着往下挪', () => {
    open(LINES)
    type(50, 1, 'y')
    type(5, 1, 'a\nb\nc\n')
    send('goto-last-change')
    expect(at()).toEqual([53, 2])
  })

  it('换一份文件再换回来还记得;各记各的', () => {
    let doc = 'p\0a.ts'
    open(LINES, 1, 1, false, { doc: () => doc })
    type(50, 1, 'y')
    const a = editor.getValue()
    doc = 'p\0b.ts'
    editor.setValue('另一份')
    send('goto-last-change')
    expect(currentMessage()).toContain('还没改过')
    doc = 'p\0a.ts'
    editor.setValue(a)
    send('goto-last-change')
    expect(at()).toEqual([50, 2])
  })

  it('★ 两个项目里同名的文件各记各的 —— 每个项目的编辑器都常驻着', () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const mount = (pid: string): Editor => {
      const host = document.body.appendChild(document.createElement('div'))
      const root = createRoot(host)
      const nop = (): void => {}
      const view = createElement(CodeEditor, { path: 'src/a.ts', value: LINES, docVersion: 0, readOnly: false, gotoSeq: 0, onChange: nop, onSave: nop })
      act(() => root.render(createElement(ProjectScopeProvider, { value: pid }, view)))
      cleanup.push(() => {
        act(() => root.unmount())
        host.remove()
      })
      return monaco.editor.getEditors().at(-1) as Editor
    }
    const [one, two] = [mount('p1'), mount('p2')]
    editor = one
    type(50, 1, 'y')
    editor = two
    two.focus()
    send('goto-last-change')
    expect(currentMessage()).toContain('还没改过')
    editor = one
    one.setPosition({ lineNumber: 1, column: 1 })
    one.focus()
    send('goto-last-change')
    expect(at()).toEqual([50, 2])
  })
})

// ── 多光标 ──────────────────────────────────────────────────────────────────

/** `|` 是光标,`[` `]` 夹着选中的;主光标是 `getSelections()` 的第一个,单独看 `at()`。 */
function shown(): string {
  const model = editor.getModel()!
  const marks = editor.getSelections()!.flatMap((s) => {
    const [a, b, p] = [s.getStartPosition(), s.getEndPosition(), s.getPosition()].map((x) => model.getOffsetAt(x))
    return a === b ? [[p, '|']] : [[a, p === a ? '|[' : '['], [b, p === b ? ']|' : ']']]
  }) as [number, string][]
  return marks.sort((x, y) => y[0] - x[0]).reduce((t, [i, m]) => t.slice(0, i) + m + t.slice(i), model.getValue())
}

/** 照 `|` 的写法开一份,第一个 `|` 是主光标。 */
function cursors(text: string, readOnly = false): void {
  const parts = text.split('|')
  open(parts.join(''), 1, 1, readOnly)
  let n = 0
  const model = editor.getModel()!
  editor.setSelections(
    parts.slice(0, -1).map((p) => {
      const { lineNumber: l, column: c } = model.getPositionAt((n += p.length))
      return new monaco.Selection(l, c, l, c)
    })
  )
}

const mx = (id: string, n: number | null = null): unknown => runLocalCommandAtFocus(id, n)

describe('改字、移动认每一个光标', () => {
  it.each([
    ['C-k', 'aa |bb\ncc |dd', 'aa |\ncc |'],
    ['C-k C-k', 'a|a\nbb\nc|c\ndd', 'a|bb\nc|dd'],
    ['M-d', '|aa bb\n|cc dd', '| bb\n| dd'],
    ['M-DEL', 'aa bb|\ncc dd|', 'aa |\ncc |'],
    ['C-w', 'aa bb|\ncc dd|', 'aa |\ncc |'],
    ['C-d', 'a|bc\nd|ef', 'a|c\nd|f'],
    ['C-t', 'a|b\nc|d', 'ba|\ndc|'],
    ['M-u', '|aa bb\n|cc dd', 'AA| bb\nCC| dd'],
    ['M-c', '|aa bb\n|cc dd', 'Aa| bb\nCc| dd'],
    ['M-t', 'aa| bb\ncc| dd', 'bb aa|\ndd cc|'],
    ['C-M-k', '|(a) b\n|[c] d', '| b\n| d'],
    ['M-\\', 'a | b\nc | d', 'a|b\nc|d'],
    ['M-f', '|aa bb\n|cc dd', 'aa| bb\ncc| dd'],
    ['M-e', '|Aa. B.\n\n|Cc. D.', 'Aa.| B.\n\nCc.| D.'],
    ['C-M-f', '|(a) b\n|[c] d', '(a)| b\n[c]| d'],
    // 带着 ⌃U:每一个光标都各走各的、各剪各的
    ['C-u 3 M-d', '|a b c d\n|e f g h', '| d\n| h'],
    ['C-u 2 C-M-k', '|(a) [b] c\n|{d} e f', '| c\n| f'],
    ['C-u - C-M-k', '(a)| b\n[c]| d', '| b\n| d'],
    ['C-u 2 C-k', '|a\nb\nc|\nd\ne', '|c|e'],
    ['C-u - M-f', 'aa bb|\ncc dd|', 'aa |bb\ncc |dd'],
    ['C-u 2 C-M-f', '|(a) b c\n|[c] d e', '(a) b| c\n[c] d| e'],
    ['C-u - C-M-f', '(a)| b\n[c]| d', '|(a) b\n|[c] d'],
    // 各改两个词,改的是同一截的:后一个接着改剩下的,光标不并过去
    ['C-u 2 M-u', '|aa |bb cc dd', 'AA BB| CC| dd'],
    ['C-u 2 M-c', '|aa |bb |cc dd', 'Aa Bb| Cc| Dd|'],
    ['C-u - 2 M-u', 'aa bb| cc|', 'AA BB| CC|'],
    // 段落落在它后面那个空行上
    ['M-}', 'a|\n\nb\n\nc|\n\nd\n\ne', 'a\n|\nb\n\nc\n|\nd\n\ne']
  ])('%s', (chord, before, after) => {
    cursors(before)
    keys(chord)
    expect(shown()).toBe(after)
  })

  it('两个光标在同一个词里:只改一遍,并成一个', () => {
    cursors('a|a|a bb')
    keys('M-u')
    expect(shown()).toBe('aAA| bb')
  })

  it('有一个光标没东西可改:别的照改,它跟着字走', () => {
    cursors('|aa\nbb\n|')
    editor.getModel()!.setEOL(monaco.editor.EndOfLineSequence.CRLF)
    keys('M-u')
    expect(shown()).toBe('AA|\r\nbb\r\n|')
    expect(at()).toEqual([1, 3])
  })

  it('每个光标改的字数不一样,后面的不串位;一步撤销', () => {
    cursors('a   | b\nc | d\ne  |  f')
    keys('M-SPC')
    expect(shown()).toBe('a |b\nc |d\ne |f')
    keys('C-/')
    expect(editor.getValue()).toBe('a    b\nc  d\ne    f')
  })

  it('选着的时候 ⌃⌥F 每一个都接着长;⌃G 先收成一个光标', () => {
    cursors('|(a) b\n|[c] d')
    keys('C-SPC C-M-f')
    expect(shown()).toBe('[(a)]| b\n[[c]]| d')
    keys('C-g')
    expect(editor.getSelections()).toHaveLength(1)
  })

  it('⌃X ⌃X:每一段各换到自己的另一头', () => {
    cursors('|aa\n|bb')
    keys('C-SPC M-f')
    send('exchange-point-and-mark')
    expect(shown()).toBe('|[aa]\n|[bb]')
    send('exchange-point-and-mark')
    expect(shown()).toBe('[aa]|\n[bb]|')
  })
})

describe('多光标的杀死环', () => {
  const paste = async (): Promise<void> => {
    keys('C-y')
    await tick(5)
  }

  it('剪的按行拼成一条;光标数一样就各贴各的,包括剪的是换行的', async () => {
    cursors('|aa 1\n|bbb 2')
    keys('M-d')
    expect(ringSnapshot().entries).toEqual(['aa\nbbb'])
    keys('C-e')
    await paste()
    expect(shown()).toBe(' 1aa|\n 2bbb|')

    cursors('a|\nb|\nc')
    keys('C-k')
    expect(editor.getValue()).toBe('abc')
    await paste()
    expect(editor.getValue()).toBe('a\nb\nc')
  })

  it('⌃U 3 ⌥D 是一条;光一个 ⌃U 的 ⌃Y 光标都留在前面,粘的那头记进历史,只记主光标的', async () => {
    cursors('|a b c d\n|e f g h')
    keys('C-u 3 M-d')
    expect(ringSnapshot().entries).toEqual(['a b c\ne f g'])
    keys('C-u')
    await paste()
    expect(shown()).toBe('|a b c d\n|e f g h')
    expect(lastEditorMark(editor)).toMatchObject({ lineNumber: 1, column: 6 })
    expect(editorHasMark(editor)).toBe(false)
  })

  it('连着剪,各接各的;往回剪的接在前面', () => {
    cursors('|a b\n|c d')
    keys('M-d M-d')
    expect(ringSnapshot().entries).toEqual(['a b\nc d'])
    cursors('a b|\nc d|')
    keys('M-DEL M-DEL')
    expect(ringSnapshot().entries[0]).toBe('a b\nc d')
  })

  it('光标数不一样:每个光标贴一整份', async () => {
    cursors('|aa\n|bb')
    keys('M-d')
    editor.setPosition({ lineNumber: 1, column: 1 })
    await paste()
    expect(editor.getValue()).toBe('aa\nbb\n')
    cursors('|\n\n|\n\n|')
    await paste()
    expect(editor.getValue()).toBe('aa\nbb\n\naa\nbb\n\naa\nbb')
  })

  it('⌥Y 换掉每一个光标刚贴的', async () => {
    open('one')
    keys('M-d')
    cursors('|aa\n|bb')
    keys('M-d')
    await paste()
    keys('M-y')
    expect(shown()).toBe('one|\none|')
  })

  it('选中的几段挨在一起:粘完各停在自己那份后面,⌥Y 换得准', async () => {
    open('one')
    keys('M-d')
    open('two')
    keys('M-d')
    open('foofoo bar')
    editor.setSelections([new monaco.Selection(1, 4, 1, 7), new monaco.Selection(1, 1, 1, 4)])
    await paste()
    expect(shown()).toBe('two|two| bar')
    expect(at()).toEqual([1, 7])
    keys('M-y')
    expect(shown()).toBe('one|one| bar')
  })

  it('⌥W 只复制,各自的选区都收掉;只读的地方剪不掉,照样进环', () => {
    cursors('|aa\n|bb')
    keys('C-SPC M-f M-w')
    expect(yankHead()).toBe('aa\nbb')
    expect(shown()).toBe('aa|\nbb|')
    cursors('|cc\n|dd', true)
    keys('M-d')
    expect(yankHead()).toBe('cc\ndd')
    expect(editor.getValue()).toBe('cc\ndd')
    expect(currentMessage()).toContain('只读')
  })
})

describe('加光标', () => {
  it('⌃⇧. 从光标处的词起头,往下一处一处加;词里头的不算;到头了说一声,不绕回去', () => {
    open('foo x\nfoobar foo\nfoo', 2, 9)
    keys('C->')
    expect(shown()).toBe('foo x\nfoobar [foo]|\n[foo]|')
    expect(at()).toEqual([2, 11])
    keys('C->')
    expect(editor.getSelections()).toHaveLength(2)
    expect(currentMessage()).toBe('下面没有一样的了,一共选上 2 处')
    keys('C-<')
    expect(shown()).toBe('[foo]| x\nfoobar [foo]|\n[foo]|')
    keys('C-<')
    expect(currentMessage()).toBe('上面没有一样的了,一共选上 3 处')
  })

  it('按着 ⇧ 却报 . 的键盘也认;⌃U 2 一次加两处', () => {
    open('a a a a')
    press('C->', { key: '.' })
    expect(editor.getSelections()).toHaveLength(2)
    keys('C-u 2 C->')
    expect(editor.getSelections()).toHaveLength(4)
  })

  it('⌃U 负数去掉最外面的几个;0 是跳过最外面那处、换成再下一处', () => {
    open('a a a a')
    keys('C-u - C->')
    expect(currentMessage()).toBe('下面没有加上去的光标')
    keys('C-u 2 C->')
    expect(shown()).toBe('[a]| [a]| [a]| a')
    keys('C-u 0 C->')
    expect(shown()).toBe('[a]| [a]| a [a]|')
    keys('C-u 0 C->')
    expect(shown()).toBe('[a]| [a]| a [a]|') // 下面没有了,不能白丢一个
    keys('C-u - 2 C->')
    expect(shown()).toBe('[a]| a a a')
  })

  it('自己选的字:词里的也算,分大小写;往回选的,新光标也在开头', () => {
    open('foo FOO foobar', 1, 4)
    keys('C-SPC M-b C->')
    expect(shown()).toBe('|[foo] FOO |[foo]bar')
    keys('C-f')
    expect(shown()).toBe('f|[oo] FOO f|[oo]bar')
  })

  it('选中的跨了行也找得到(CRLF)', () => {
    open('a\r\nb\r\na\r\nb')
    editor.setSelection(new monaco.Selection(1, 1, 2, 2))
    keys('C->')
    expect(editor.getSelections()?.map(String)).toEqual(['[1,1 -> 2,2]', '[3,1 -> 4,2]'])
  })

  it('已经有好几个光标:一个都不丢,各自选上自己那个词,再从最外面那个接着找', () => {
    cursors('aa |x\naa |y\nz x\nx')
    keys('C->')
    expect(shown()).toBe('aa [x]|\naa [y]|\nz [x]|\nx')
    // 选好的挪开了再加,也一样
    cursors('b\nfo|o\nfo|o')
    keys('C-e C-<')
    expect(shown()).toBe('b\n[foo]|\n[foo]|')
    expect(currentMessage()).toBe('上面没有一样的了,一共选上 2 处')
  })

  it('光标不在词上:说一声,什么都不选', () => {
    open('a  b', 1, 3)
    keys('C->')
    expect(shown()).toBe('a | b')
    expect(currentMessage()).toBe('光标不在词上,先选中要找的字')
  })

  it('全部加上:主光标不挪;只有一处的说一声', () => {
    open('foo a foo foobar foo', 1, 8)
    expect(mx('mark-all-like-this')).toBe('done')
    expect(shown()).toBe('[foo]| a [foo]| foobar [foo]|')
    expect(at()).toEqual([1, 10])
    expect(currentMessage()).toBe('一共选上 3 处')
    open('foo bar')
    mx('mark-all-like-this')
    expect(currentMessage()).toBe('只有这一处')
  })

  it('⌃⇧C:每行一个光标,都在光标那一列,短的在行尾;按两下和一下一样', () => {
    open('aaaa\nb\ncccc\ndd', 1, 3)
    keys('C-SPC C-n C-n C-S-c')
    expect(shown()).toBe('aa|aa\nb|\ncc|cc\ndd')
    expect(at()).toEqual([3, 3])
    keys('C-S-c')
    expect(shown()).toBe('aa|aa\nb|\ncc|cc\ndd')
    // 选择状态也跟着收了:接着走不会拉出选区
    keys('C-b')
    expect(shown()).toBe('a|aaa\n|b\nc|ccc\ndd')
  })

  it('⌃⇧C:选区停在下一行行首,那一行不算;没选中说一声', () => {
    open('aa\nbb\ncc')
    keys('C-SPC C-n C-n C-S-c')
    expect(shown()).toBe('|aa\n|bb\ncc')
    open('aa\nbb')
    keys('C-S-c')
    expect(currentMessage()).toBe('先选中几行,再给每行放一个光标')
  })
})

// ── 按括号 / 引号整段 ────────────────────────────────────────────────────────

describe('按括号 / 引号整段走', () => {
  it('前后、同级、里外', () => {
    open('f(a, [b]) (c) 「中文」')
    const go = (k: string): number => {
      keys(k)
      return at()[1]
    }
    expect([go('C-M-f'), go('C-M-f'), go('C-M-n'), go('C-M-f')]).toEqual([2, 10, 14, 19])
    expect([go('C-M-b'), go('C-M-p'), go('C-M-p'), go('C-M-d')]).toEqual([15, 11, 2, 3])
    expect(go('C-M-u')).toBe(2)
    keys('C-M-u')
    expect(at()).toEqual([1, 2])
    expect(currentMessage()).not.toBe('')
  })

  it('⌃⌥⎵ 连按往后扩,光标不动;⌃U 2 一次两段', () => {
    open('(a) [b] c', 1, 1)
    keys('C-M-SPC')
    expect(shown()).toBe('|[(a)] [b] c')
    keys('C-M-SPC')
    expect(shown()).toBe('|[(a) [b]] c')
    keys('C-g C-u 2 C-M-SPC')
    expect(shown()).toBe('|[(a) [b]] c')
    expect(editorHasMark(editor)).toBe(true)
  })

  it('⌃U 几段、负数往回;走不够就不动,走到头不算不够;0 不动', () => {
    const go = (text: string, col: number, ks: string): [number, string] => {
      open(text, 1, col)
      resetEcho()
      keys(ks)
      return [at()[1], currentMessage()]
    }
    expect(go('(a) b [c] d', 1, 'C-u 3 C-M-f')).toEqual([10, ''])
    expect(go('(a) b [c] d', 10, 'C-u - 2 C-M-f')).toEqual([5, ''])
    expect(go('(a) b [c] d', 1, 'C-u - 2 C-M-b')).toEqual([6, ''])
    expect(go('(a) b [c] d', 1, 'C-u 9 C-M-f')).toEqual([12, ''])
    expect(go('(a b) c', 2, 'C-u 9 C-M-f')).toEqual([2, '这层括号里后面没有了,不够 9 段'])
    expect(go('(a b) c', 2, 'C-u 0 C-M-f')).toEqual([2, '参数是 0,什么都没动'])
    expect(go('(a (b (c)))', 8, 'C-u 2 C-M-u')).toEqual([4, ''])
    expect(go('(a (b (c)))', 8, 'C-u 9 C-M-u')).toEqual([1, '外面没有括号了'])
  })

  it('⌃U - ⌃⌥⎵ 往前选,光标还在原地', () => {
    open('(a) [b] c', 1, 8)
    keys('C-u - C-M-SPC')
    expect(shown()).toBe('(a) [[b]]| c')
    keys('C-M-SPC') // 没给数字:接着往 mark 那头要
    expect(shown()).toBe('[(a) [b]]| c')
  })

  it('⌃U 2 ⌃⌥K 剪两段进一条,负数往前剪;不够就一段都不剪', () => {
    open('a b c d')
    keys('C-u 2 C-M-k')
    expect([editor.getValue(), ringSnapshot().entries]).toEqual([' c d', ['a b']])
    keys('C-e C-u - 2 C-M-k')
    expect([editor.getValue(), ringSnapshot().entries]).toEqual([' ', ['c d', 'a b']])
    open('(a b) c', 1, 2)
    keys('C-u 9 C-M-k')
    expect([editor.getValue(), ringSnapshot().entries.length]).toEqual(['(a b) c', 2])
    expect(currentMessage()).toContain('不够 9 段')
  })

  it('⌃⌥⎵ 几个光标一起扩:先走到头的那个,选好的那段还在', () => {
    cursors('|(a) [b]\n(|(c))')
    keys('C-M-SPC')
    expect(shown()).toBe('|[(a)] [b]\n(|[(c)])')
    keys('C-M-SPC')
    expect(shown()).toBe('|[(a) [b]]\n(|[(c)])')
    // 主光标走不动,别的照走,和 ⌃⌥F 一样
    cursors('(a|)\n|(b)')
    keys('C-M-SPC')
    expect(shown()).toBe('(a|)\n|[(b)]')
    expect(currentMessage()).toBe('这层括号里后面没有了')
  })

  it('⌃⌥K 连剪接成一条;走不过右括号就不剪,说一声', () => {
    open('((a) [b])', 1, 2)
    keys('C-M-k C-M-k')
    expect(ringSnapshot().entries).toEqual(['(a) [b]'])
    keys('C-M-k')
    expect(editor.getValue()).toBe('()')
    expect(currentMessage()).not.toBe('')
  })

  it('补全框开着时 ⌃⌥⎵ 归它', async () => {
    provide(
      monaco.languages.registerCompletionItemProvider('plaintext', {
        provideCompletionItems: () => ({ suggestions: [{ label: 'bar1', kind: 1, insertText: 'bar1', range: undefined as never }] })
      })
    )
    open('b (a)', 1, 2)
    editor.trigger('test', 'editor.action.triggerSuggest', {})
    await vi.waitFor(() => expect(suggesting()).toBe(true))
    await tick(50)
    keys('C-M-SPC')
    expect(editorHasMark(editor)).toBe(false)
    expect(selected()).toBe('')
  })
})

// ── 函数 ────────────────────────────────────────────────────────────────────

describe('函数开头 / 结尾 / 选中整个', () => {
  const CODE = 'import x\n\n// about f\nfunction f() {\n  a()\n\n  b()\n}\n\nfunction g() {\n  c()\n}\n\nx()'

  function code(line: number, column = 1): void {
    open(CODE, line, column)
    monaco.editor.setModelLanguage(editor.getModel()!, 'typescript')
  }

  it('没有语言服务:按缩进走,到头了说一声', () => {
    code(7, 3)
    keys('C-M-a')
    expect(at()).toEqual([4, 1])
    keys('C-M-a')
    expect(at()).toEqual([4, 1])
    expect(currentMessage()).toBe('上面没有函数了')
    keys('C-M-e')
    expect(at()).toEqual([9, 1])
    keys('C-M-e C-M-e')
    expect(at()).toEqual([13, 1])
    expect(currentMessage()).toBe('下面没有函数了')
    keys('C-u 2 C-M-a')
    expect(at()).toEqual([4, 1])
  })

  it('⌃⌥H:连上面的注释和一个空行一起选,连按再加一个', () => {
    code(7, 3)
    keys('C-M-h')
    expect(editor.getSelection()?.toString()).toBe('[9,1 -> 2,1]')
    keys('C-M-h')
    expect(editor.getSelection()?.toString()).toBe('[13,1 -> 2,1]')
    keys('C-M-h')
    expect(currentMessage()).toBe('下面没有函数了')
  })

  it('⌃U 负数反着走:⌃⌥E 停在前一个函数后面,⌃⌥A 停在下一个开头;0 不动', () => {
    code(11, 3)
    keys('C-u - C-M-e')
    expect(at()).toEqual([9, 1])
    code(5, 3)
    keys('C-u - C-M-a')
    expect(at()).toEqual([10, 1])
    keys('C-u 0 C-M-a')
    expect([at(), currentMessage()]).toEqual([[10, 1], '参数是 0,什么都没动'])
  })

  it('出发的地方进 mark 的历史,连按只记头一下;⌃U ⌃⎵ 回得来', () => {
    code(11, 3)
    keys('C-M-a C-M-a')
    expect([at(), editorHasMark(editor)]).toEqual([[4, 1], false])
    keys('C-u C-SPC')
    expect(at()).toEqual([11, 3])
  })

  it('⌃U 2 ⌃⌥H 选两个;负数往上选,光标在上面', () => {
    code(7, 3)
    keys('C-u 2 C-M-h')
    expect(editor.getSelection()?.toString()).toBe('[13,1 -> 2,1]')
    code(11, 3)
    keys('C-u - 2 C-M-h')
    expect([editor.getSelection()?.toString(), at()]).toEqual(['[13,1 -> 2,1]', [2, 1]])
  })

  it('选着的时候 ⌃⌥E 接着长', () => {
    code(4)
    keys('C-SPC C-M-e')
    expect(editor.getSelection()?.toString()).toBe('[4,1 -> 9,1]')
  })

  it('文章里没有函数,说一声', () => {
    open('a\n  b')
    keys('C-M-e')
    expect(currentMessage()).toBe('这是文章,没有函数')
  })

  /** 装一个语言服务:`f` 在 4–8 行,别的一概不报。 */
  function serve(answer: Promise<unknown>): { asked: number } {
    const seen = { asked: 0 }
    const model = editor.getModel()
    provide({ dispose: registerCodeNavSite(() => ({ path: 'a.ts', projectId: 'p', position: () => null, text: () => '', focused: () => true, ownsModel: (m) => m === model }) as CodeNavSite) })
    ;(window as unknown as { api: Record<string, unknown> }).api.lsp = { symbols: () => (seen.asked++, answer) }
    return seen
  }
  const F = { name: 'f', kind: 12, line: 4, column: 10, depth: 0, serverId: 'ts', range: { startLine: 4, startColumn: 1, endLine: 8, endColumn: 2 } }

  it('有语言服务:听它的,同一份内容只问一次', async () => {
    code(11, 3)
    const seen = serve(Promise.resolve({ symbols: [F], asked: ['ts'], problems: [] }))
    keys('C-M-a')
    await tick(5)
    expect(at()).toEqual([4, 1]) // g 它没报
    keys('C-M-e C-M-a')
    expect(at()).toEqual([4, 1])
    expect(seen.asked).toBe(1)
    editor.trigger('keyboard', 'type', { text: ' ' })
    keys('C-M-e')
    await tick(5)
    expect(seen.asked).toBe(2)
  })

  it('等语言服务的工夫里人挪了光标:不动他的', async () => {
    code(11, 3)
    let reply = (_: unknown): void => {}
    serve(new Promise((r) => (reply = r)))
    keys('C-M-a C-n')
    reply({ symbols: [F], asked: ['ts'], problems: [] })
    await tick(5)
    expect(at()).toEqual([12, 2])
  })

  it('语言服务报错:照缩进走', async () => {
    code(11, 3)
    serve(Promise.reject(new Error('no')))
    keys('C-M-a')
    await tick(5)
    expect(at()).toEqual([10, 1])
  })
})

// ── 只从 M-x 叫的 ────────────────────────────────────────────────────────────

describe('按行整理', () => {
  it('没选中动整份,一步撤销回来,光标还在那一行那一列,底栏说改了几行', () => {
    open('c\nbb\na', 2, 3)
    mx('sort-lines')
    expect(editor.getValue()).toBe('a\nbb\nc')
    expect(at()).toEqual([2, 3])
    expect(currentMessage()).toBe('3 行排好了')
    keys('C-/')
    expect(editor.getValue()).toBe('c\nbb\na')
  })

  it('选中了只动那几行;CRLF 的文件还是 CRLF', () => {
    open('d\r\nc\r\nb\r\na')
    editor.setSelection(new monaco.Selection(2, 1, 3, 2))
    mx('sort-lines')
    expect(editor.getValue()).toBe('d\r\nb\r\nc\r\na')
    expect(selected()).toBe('')
  })

  it('⌃U 2 复制两份,光标不动;多光标各复制各的', () => {
    open('aa\nbb', 1, 2)
    mx('duplicate-line', 2)
    expect(shown()).toBe('a|a\naa\naa\nbb')
    cursors('a|a\nb|b')
    mx('duplicate-line')
    expect(shown()).toBe('a|a\naa\nb|b\nbb')
    mx('duplicate-line', 0)
    expect(currentMessage()).toContain('复制不出 0 份')
    expect(shown()).toBe('a|a\naa\nb|b\nbb')
  })

  it('选了好几处:各排各的,第一处没变也报得出别处改了', () => {
    open('a\nb\n-\nd\nc')
    editor.setSelections([new monaco.Selection(1, 1, 2, 2), new monaco.Selection(4, 1, 5, 2)])
    mx('sort-lines')
    expect(editor.getValue()).toBe('a\nb\n-\nc\nd')
    expect(currentMessage()).toBe('2 行排好了')
  })

  it('有的光标选了、有的没选:只动选中的那几行', () => {
    open('d\nc\nb\na')
    editor.setSelections([new monaco.Selection(1, 1, 1, 1), new monaco.Selection(2, 1, 3, 2)])
    mx('count-words')
    expect(currentMessage()).toContain('选中了 2 行')
    mx('sort-lines')
    expect(editor.getValue()).toBe('d\nb\nc\na')
    expect(currentMessage()).toBe('2 行排好了')
  })

  it('选了好几处:字数加在一起报', () => {
    open('foo a\nfoo b\nfoo')
    keys('C-u 2 C->')
    mx('count-words')
    expect(currentMessage()).toBe('选中了 3 行 3 词 9 字(字数不算空白)')
  })

  it('没什么可改、数字数:只说话,不留撤销记录', () => {
    open('a b\nc')
    const v = editor.getModel()!.getVersionId()
    mx('sort-lines')
    expect(currentMessage()).toBe('这 2 行本来就是排好的')
    mx('count-words')
    expect(currentMessage()).toBe('一共 2 行 3 词 3 字(字数不算空白)')
    expect(editor.getModel()!.getVersionId()).toBe(v)
  })

  it('只读:改的说改不了,数字数照数', () => {
    open('b\na', 1, 1, true)
    mx('sort-lines')
    expect(currentMessage()).toBe('这里是只读的,改不了')
    mx('count-words')
    expect(currentMessage()).toContain('2 行')
  })
})

describe('扩选、折叠', () => {
  it('扩大一级一级来,缩小退回去;扩完接着移动会往外长', async () => {
    open('f(foo bar)', 1, 4)
    mx('expand-region')
    await vi.waitFor(() => expect(selected()).toBe('foo'))
    mx('expand-region')
    await vi.waitFor(() => expect(selected()).toBe('foo bar'))
    mx('contract-region')
    await vi.waitFor(() => expect(selected()).toBe('foo'))
    keys('M-f')
    expect(selected()).toBe('foo bar')
  })

  it('⌃U 2 扩两层,负数是缩,0 退回扩大之前;出发的地方进 mark 的历史', async () => {
    open('f(foo bar)', 1, 4)
    mx('expand-region', 2)
    await vi.waitFor(() => expect(selected()).toBe('foo bar'))
    mx('expand-region', -1)
    await vi.waitFor(() => expect(selected()).toBe('foo'))
    mx('expand-region')
    await vi.waitFor(() => expect(selected()).toBe('foo bar'))
    mx('expand-region', 0)
    await vi.waitFor(() => expect([selected(), editorHasMark(editor)]).toEqual(['', false]))
    editor.setPosition({ lineNumber: 1, column: 1 })
    keys('C-u C-SPC C-u C-SPC')
    expect(at()).toEqual([1, 4])
  })

  it('没扩过就缩:说一声', async () => {
    open('foo')
    mx('contract-region')
    await vi.waitFor(() => expect(currentMessage()).toContain('不能再缩了'))
  })

  it('折叠当前、全部、展开全部;没得折的说一声', async () => {
    open('a\n  b\nc\n  d', 1, 1)
    const does = async (id: string, want: number[]): Promise<void> => {
      mx(id)
      await yankSettled()
      const c = editor.getContribution('editor.contrib.folding') as unknown as {
        getFoldingModel(): Promise<{ regions: { length: number; isCollapsed(i: number): boolean } }>
      }
      const { regions } = await c.getFoldingModel()
      expect(Array.from({ length: regions.length }, (_, i) => Number(regions.isCollapsed(i)))).toEqual(want)
    }
    await does('fold-toggle', [1, 0])
    await does('fold-toggle', [0, 0])
    await does('fold-all', [1, 1])
    expect(currentMessage()).toBe('')
    await does('fold-all', [1, 1])
    expect(currentMessage()).toBe('已经全折起来了')
    await does('unfold-all', [0, 0])
    open('a\nb')
    mx('fold-toggle')
    await yankSettled()
    expect(currentMessage()).toBe('这份文件里没有能折起来的')
  })
})
