// @vitest-environment jsdom
//
// 聊天正文里点 `docs/foo.md:433` 这类带行号的 md 文件提及(file-mentions.ts → openInEditor →
// cmd.current.openFile(rel, line, ...))。md 默认打开的是**渲染预览**(MarkdownView),而预览
// 里没有「第 433 行」这个概念 —— gotoLine 只接进了 CodeEditor(源码视图)。2026-10-21 之前
// doOpen 无条件 `setMdPreview(kind === 'markdown')`,带着行号目标打开也照样进预览,行号被
// 静默吞掉,表现是「点了跳进去,停在文档开头」。
//
// 脚手架抄 external-files.test.tsx:文件级 docblock 开 jsdom、monaco/xterm 用万能 Proxy 顶替。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsEntry, FsReadResult } from '../../../shared/fs'
import type { GitCommand } from '../../../shared/store'
import type { SaveTarget } from './save-report'
import type { OpenDoc } from '../write-file'

const anything = (): unknown =>
  new Proxy(function noop() {} as unknown as object, {
    get: (_t, k) => (k === 'then' ? undefined : anything()),
    apply: () => anything(),
    construct: () => anything() as object
  })
vi.mock('../monaco', () => ({ default: anything(), monacoLangFor: () => 'plaintext' }))
vi.mock('./emacs-keys', () => ({ attachEmacsKeys: () => ({ dispose: () => {} }), emacsCommandFor: () => null }))
vi.mock('@xterm/xterm', () => ({ Terminal: anything() }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: anything() }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
})) as unknown as typeof window.matchMedia
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

const textFile = (content: string): FsReadResult => ({
  content,
  mtime: 1,
  truncated: false,
  binary: false,
  bytes: content.length
})

const PROJECT_ENTRIES: FsEntry[] = [{ name: 'docs', type: 'dir' }]

let readAnswer: () => Promise<FsReadResult | null>

const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n')

const api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn() },
  fs: {
    list: vi.fn(async () => PROJECT_ENTRIES),
    read: vi.fn(() => readAnswer()),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null),
    findFiles: vi.fn(async () => []),
    findDirs: vi.fn(async () => []),
    watch: vi.fn(),
    unwatch: vi.fn(),
    onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
  },
  verify: {
    state: vi.fn(async () => ({ dir: null, exists: false })),
    findFiles: vi.fn(async () => []),
    list: vi.fn(async () => []),
    read: vi.fn(async () => null),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null)
  },
  git: {
    status: vi.fn(async () => ({ isRepo: false })),
    onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
  }
}

type CmdRef = {
  current: {
    openFile: (p: string, line?: number, endLine?: number, lines?: number[]) => void
    openGit: (command?: GitCommand) => void
    newFile: () => void
    save: SaveTarget
    openVerify: (dir?: string, file?: string) => void
    revealDir: (rel: string) => void
    revealFile: (rel: string) => void
    focusTree: () => void
    collapseTree: () => void
    doc: () => OpenDoc | null
    fileHistory: (rel: string) => void
    moved: (from: string | null, to: string | null) => void
  } | null
}
type PendingRef = {
  current:
    | { path: string; line?: number; endLine?: number; lines?: number[] }
    | { git: true; command?: GitCommand }
    | { verify: true; dir?: string; file?: string }
    | null
}

let host: HTMLDivElement
let root: Root
let EditorPane: typeof import('./index').EditorPane

beforeEach(async () => {
  readAnswer = async () => textFile(lines)
  localStorage.clear()
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = api
  EditorPane = (await import('./index')).EditorPane
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.clearAllMocks()
})

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

const fresh = (): { cmd: CmdRef; pending: PendingRef } => ({ cmd: { current: null }, pending: { current: null } })

async function mount(cmdRef: CmdRef, pending: PendingRef): Promise<void> {
  await act(async () => {
    root.render(
      <EditorPane active autoSave={false} projectId="p1" projectDir="/proj" cmdRef={cmdRef} pendingOpen={pending} />
    )
  })
  await settle()
}

async function open(cmd: CmdRef, rel: string, line?: number): Promise<void> {
  await act(async () => {
    cmd.current?.openFile(rel, line)
  })
  await settle()
}

describe('带行号打开 md 文件', () => {
  it('不带行号 ⇒ 照旧进渲染预览', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await open(cmd, 'docs/foo.md')
    expect(host.querySelector('.editor__mdview')).toBeTruthy()
    expect(host.querySelector('.editor__monaco')).toBeFalsy()
  })

  it('带行号(`docs/foo.md:433`)⇒ 落到源码视图,gotoLine 才有地方接', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await open(cmd, 'docs/foo.md', 433)
    expect(host.querySelector('.editor__monaco')).toBeTruthy()
    expect(host.querySelector('.editor__mdview')).toBeFalsy()
  })
})
