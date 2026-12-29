// @vitest-environment jsdom
//
// 跳走再回来,代码编辑器里**光标**在不在原处。起的是真 Monaco + 真的 CodeEditor(同
// emacs-keys.test.ts),因为这儿的坑全在它的次序里:换文件那一次提交先换路径后换内容、
// 刚建好的编辑器会把光标异步打回 1:1、`setValue` 不给改动清单。

import { act, useLayoutEffect, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  const g = globalThis as unknown as Record<string, unknown> & { window: Record<string, unknown> }
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  g.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  document.queryCommandSupported ??= () => false
  const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 8 }) : () => undefined), set: () => true })
  HTMLCanvasElement.prototype.getContext = (() => ctx) as never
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

import { currentMessage, resetEcho } from '../echo'
import { SCROLL_OTHER_EVENT, type ScrollOther } from '../emacs-scroll'
import { configureSiteShift, currentSite, DOC_GOTO_EVENT, type DocGoto } from '../jump-sites'
import type { SiteEdit } from '../emacs/jump-ring'
import monaco from '../monaco'
import { landAt, listenScrollOther, siteCaret } from './code-site'
import { CodeEditor } from './monaco-views'

type Editor = ReturnType<typeof monaco.editor.create>

const H = 18
const lines = (n: number, tag = 'line'): string => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`).join('\n')

describe('siteCaret / landAt', () => {
  let editor: Editor
  beforeEach(() => {
    const host = document.createElement('div')
    document.body.append(host)
    editor = monaco.editor.create(host, { value: lines(200), lineHeight: H, dimension: { width: 600, height: 400 }, scrollBeyondLastLine: false })
  })
  afterEach(() => {
    editor.dispose()
    document.body.innerHTML = ''
  })
  const at = (): number[] => [editor.getPosition()!.lineNumber, editor.getPosition()!.column]

  it('光标看得见 ⇒ 就是它', () => {
    editor.setPosition({ lineNumber: 5, column: 3 })
    expect(siteCaret(editor)).toEqual({ line: 5, column: 3 })
  })

  it('★★ 滚轮把光标甩出屏幕了 ⇒ 算眼前这一屏里离它最近的那一行', () => {
    editor.setPosition({ lineNumber: 5, column: 3 })
    editor.setScrollTop(100 * H)
    expect(siteCaret(editor)).toEqual({ line: 101, column: 1 })
    editor.setPosition({ lineNumber: 190, column: 2 })
    editor.setScrollTop(100 * H)
    expect(siteCaret(editor)!.line).toBeLessThan(130)
    expect(siteCaret(editor)!.line).toBeGreaterThan(115)
  })

  it('★★ 光标和画面都回到记下的样子', () => {
    landAt(editor, { line: 60, column: 4, scrollTop: 50 * H })
    expect(at()).toEqual([60, 4])
    expect(editor.getScrollTop()).toBe(50 * H)
  })

  it('★ 记下的滚动位置已经照不到光标(上头插了一大段)⇒ 以光标为准', () => {
    landAt(editor, { line: 150, column: 1, scrollTop: 10 * H })
    const top = editor.getScrollTop() / H
    expect(149, '光标在这一屏里').toBeGreaterThan(top)
    expect(149).toBeLessThan(top + 400 / H)
  })

  it('★ 文件变短了 ⇒ 夹到最后一行、行尾', () => {
    editor.setValue('a\nbcd')
    landAt(editor, { line: 90, column: 40, scrollTop: 0 })
    expect(at()).toEqual([2, 4])
  })

  it('★★ 从另一侧滚它:画面走一屏(少两行),光标留在原处', () => {
    const host = editor.getDomNode()!.parentElement!
    const off = listenScrollOther(host, editor)
    const ask = (detail: ScrollOther): boolean => host.dispatchEvent(new CustomEvent(SCROLL_OTHER_EVENT, { detail, cancelable: true }))
    editor.setPosition({ lineNumber: 5, column: 3 })
    expect(ask({ dir: 1, lines: null }), '接住了要 preventDefault').toBe(false)
    expect(editor.getScrollTop()).toBe((Math.floor(400 / H) - 2) * H)
    expect(at()).toEqual([5, 3])
    ask({ dir: -1, lines: 3 })
    expect(editor.getScrollTop()).toBe((Math.floor(400 / H) - 5) * H)
    editor.setScrollTop(0)
    resetEcho()
    ask({ dir: -1, lines: null })
    expect(currentMessage()).toBe('另一侧已经到开头了')
    off()
    expect(ask({ dir: 1, lines: null })).toBe(true)
  })
})

describe('CodeEditor:换文件、重挂、磁盘重载', () => {
  let host: HTMLElement
  let root: Root
  let shifts: { project: string; file: string; edits: readonly SiteEdit[] }[]

  const tree = (path: string, value: string, seq: number, line?: number, extra?: ReactNode): ReactNode => (
    <div className="editor" data-project="p1">
      <div data-focus-region="code">
        <CodeEditor
          path={path}
          value={value}
          docVersion={seq}
          readOnly={false}
          gotoLine={line}
          gotoSeq={seq}
          onChange={() => {}}
          onSave={() => {}}
        />
        {extra}
      </div>
    </div>
  )
  const render = (path: string, value: string, seq: number): void => act(() => root.render(tree(path, value, seq)))
  const shell = (): HTMLElement => host.querySelector<HTMLElement>('[data-doc-path]')!
  /** jsdom 里没有尺寸,不手动给一个的话整个编辑器是 0 高 —— 「看得见的行」只剩第一行。 */
  const ed = (): Editor => {
    const e = monaco.editor.getEditors()[0] as Editor
    e.layout({ width: 600, height: 400 })
    return e
  }
  const at = (): number[] => [ed().getPosition()!.lineNumber, ed().getPosition()!.column]
  const goto = (d: DocGoto): void => void shell().dispatchEvent(new CustomEvent(DOC_GOTO_EVENT, { detail: d }))
  const frame = (): Promise<void> => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())))

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    shifts = []
    configureSiteShift((project, file, edits) => shifts.push({ project, file, edits }))
  })
  afterEach(() => {
    act(() => root.unmount())
    document.body.innerHTML = ''
    configureSiteShift(() => {})
  })

  it('★★ 采得到第几行第几列', async () => {
    render('a.ts', lines(200), 1)
    await frame()
    ed().setPosition({ lineNumber: 7, column: 3 })
    ed().focus()
    expect(currentSite('p1', 't1')).toMatchObject({ file: 'a.ts', line: 7, column: 3 })
    ed().setScrollTop(100 * H)
    expect(currentSite('p1', 't1').line, '滚到别处去看了,记的是眼前那一屏').toBeGreaterThan(50)
  })

  it('★★ 刚建好就要它落 ⇒ 等它安顿下来再落,光标不会被打回开头', async () => {
    render('a.ts', lines(200), 1)
    goto({ line: 60, column: 4, scrollTop: 0 })
    expect(at(), '还没安顿好').toEqual([1, 1])
    await frame()
    expect(at()).toEqual([60, 4])
  })

  it('★★ 路径换了、内容还没换 ⇒ 等新内容进来再落', async () => {
    render('a.ts', 'short', 1)
    await frame()
    ed()
    // 提交之后、effect 之前那一下:data-doc-path 已经是 b.ts,编辑器里还是 a.ts 的字。
    // MutationObserver 就挂在这个缝里 —— restoreSite 等的也是它。
    let early: number[] | null = null
    const Probe = (): null => {
      useLayoutEffect(() => {
        goto({ line: 250, column: 2, scrollTop: 0 })
        early = at()
      }, [])
      return null
    }
    act(() => root.render(tree('b.ts', lines(300, 'b'), 2, undefined, <Probe />)))
    expect(early, '旧内容里没有第 250 行,这时候落就夹在末尾了').toEqual([1, 1])
    expect(at()).toEqual([250, 2])
  })

  it('★★ 落好之后同一份文件又带着行号重开了一遍 ⇒ 列和滚动都不丢', async () => {
    // 「代码」标签被别的标签盖着、里头正好还是这份文件时,⌥, 就是这个次序:落点当场就能给,
    // 而重开要先过一趟读盘,晚到。
    render('a.ts', lines(200), 1)
    await frame()
    ed()
    goto({ line: 60, column: 4, scrollTop: 50 * H })
    act(() => root.render(tree('a.ts', lines(200), 2, 60)))
    expect(at()).toEqual([60, 4])
    expect(ed().getScrollTop()).toBe(50 * H)
    // 过了那一小会儿,再点同一行就是一次正经的跳转:落在行首。
    const later = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 5000)
    act(() => root.render(tree('a.ts', lines(200), 3, 60)))
    later.mockRestore()
    expect(at()).toEqual([60, 1])
  })

  it('★★ 藏着的时候文件被改过,露面那一下才补上重载 ⇒ 落点跟着字走,重开那一下也不拽回旧行号', async () => {
    render('a.ts', lines(200), 1)
    await frame()
    ed()
    goto({ line: 60, column: 4, scrollTop: 50 * H })
    const now = `new\nnew\n${lines(200)}`
    // 先到的是补的磁盘重载(不动 gotoSeq),后到的是带着旧行号的重开。
    act(() => root.render(tree('a.ts', now, 2)))
    expect(at()).toEqual([62, 4])
    act(() => root.render(tree('a.ts', now, 3, 60)))
    expect(at()).toEqual([62, 4])
  })

  it('★ 早就落好了,之后的磁盘重载不把人拽回去', async () => {
    render('a.ts', lines(200), 1)
    await frame()
    ed()
    goto({ line: 60, column: 4, scrollTop: 50 * H })
    const later = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 5000)
    ed().setScrollTop(0)
    render('a.ts', `new\n${lines(200)}`, 2)
    later.mockRestore()
    expect(ed().getScrollTop()).toBe(0)
  })

  it('★★ 同一份文件开在两处(「代码」藏着、右侧又摊着)⇒ 一次改动只挪一遍', async () => {
    const other = document.createElement('div')
    document.body.append(other)
    const root2 = createRoot(other)
    render('two.ts', 'a\nb\nc', 1)
    act(() => root2.render(tree('two.ts', 'a\nb\nc', 1)))
    await frame()
    const total = (): number => shifts.reduce((n, s) => n + s.edits.length, 0)
    // 两处先后从磁盘重载成同一份。
    render('two.ts', 'NEW\na\nb\nc', 2)
    expect(total()).toBe(1)
    act(() => root2.render(tree('two.ts', 'NEW\na\nb\nc', 2)))
    expect(total(), '另一处报的是同一次改动').toBe(1)
    // 在一处敲字、存盘,另一处随后重载。
    const here = monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()))!
    act(() => void here.executeEdits('t', [{ range: new monaco.Range(1, 1, 1, 1), text: 'x\n' }]))
    expect(total()).toBe(2)
    act(() => root2.render(tree('two.ts', 'x\nNEW\na\nb\nc', 3)))
    expect(total()).toBe(2)
    act(() => root2.unmount())
  })

  it('★ 代码编辑器接得住「从另一侧滚」:派给 .editor__monaco 那一层', async () => {
    render('a.ts', lines(200), 1)
    await frame()
    ed().setPosition({ lineNumber: 7, column: 3 })
    const box = host.querySelector('.editor__monaco')!
    box.dispatchEvent(new CustomEvent<ScrollOther>(SCROLL_OTHER_EVENT, { detail: { dir: 1, lines: 10 }, cancelable: true }))
    expect(ed().getScrollTop()).toBeGreaterThan(0)
    expect(at()).toEqual([7, 3])
  })

  it('★ 敲字 / 磁盘重载都报「改了哪几处」;换文件不算改', async () => {
    render('edit.ts', 'a\nb\nc', 1)
    await frame()
    ed().executeEdits('t', [{ range: new monaco.Range(1, 1, 1, 1), text: 'x\n' }])
    expect(shifts).toEqual([
      { project: 'p1', file: 'edit.ts', edits: [{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, text: 'x\n' }] }
    ])
    shifts.length = 0
    render('edit.ts', 'x\na\nb\nNEW\nc', 2)
    expect(shifts).toEqual([
      { project: 'p1', file: 'edit.ts', edits: [{ startLine: 4, startColumn: 1, endLine: 4, endColumn: 1, text: 'NEW\n' }] }
    ])
    shifts.length = 0
    render('b.ts', 'other', 3)
    expect(shifts).toEqual([])
  })
})
