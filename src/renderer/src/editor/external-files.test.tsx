// @vitest-environment jsdom
//
// 「外部」那个虚拟节点 —— 项目根**之外**、在这个项目里打开过的那些文件。
//
// 这份测试分两组:上半组是那张便签本身(纯函数 + localStorage),下半组是它和 doOpen 的接线。
// 下半组里最要紧的那条是「**打不开的路径不许进表**」:它靠的不是一个判断,而是那行
// `setExternals(...)` 在 doOpen 里的**位置**(排在 `reportOpenFailed` 那几个 return 之后)。
// 位置这种东西静态看不出来,挪上去一行,界面上的表现是"清单慢慢攒满点不开的行",没有任何报错。
//
// 脚手架同 verify-tab.test.tsx:文件级 docblock 开 jsdom、不引 @testing-library、
// monaco/xterm 用万能 Proxy 顶替。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsEntry, FsReadResult } from '../../../shared/fs'
import type { GitCommand } from '../../../shared/store'
import type { SaveTarget } from './save-report'
import type { OpenDoc } from '../write-file'
// 键名借真身,不手抄 —— 抄错的下场是测试里设的那一格谁也读不到,而用例看起来还「过了」。
import { editorExternalKey } from '../editor-local-keys'
import {
  EXTERNAL_MAX,
  baseOf,
  dirHint,
  dirOf,
  forgetExternalFile,
  listExternalFiles,
  noteExternalFile
} from './external-files'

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

/** 真实形状:另一个会话写进 `~/.claude/projects/<slug>/memory/` 的那种文件。 */
const MEMO = '/home/vmuser/.claude/projects/-home-vmuser-selena-node-work-dune/memory/记忆.md'

describe('那张便签本身', () => {
  beforeEach(() => localStorage.clear())

  it('记一笔 ⇒ 新的在最前;再打开一次会被提上来,而不是多一行', () => {
    noteExternalFile('p1', '/a/one.md')
    noteExternalFile('p1', '/b/two.md')
    expect(listExternalFiles('p1')).toEqual(['/b/two.md', '/a/one.md'])
    expect(noteExternalFile('p1', '/a/one.md')).toEqual(['/a/one.md', '/b/two.md'])
  })

  it('按项目分格 —— 另一个项目看不见这一条', () => {
    noteExternalFile('p1', MEMO)
    expect(listExternalFiles('p2')).toEqual([])
    expect(localStorage.getItem(editorExternalKey('p1'))).toContain(MEMO)
  })

  it(`满了丢最老的那条(上限 ${EXTERNAL_MAX})`, () => {
    for (let i = 0; i <= EXTERNAL_MAX; i++) noteExternalFile('p1', `/x/f${i}.md`)
    const list = listExternalFiles('p1')
    expect(list).toHaveLength(EXTERNAL_MAX)
    expect(list[0]).toBe(`/x/f${EXTERNAL_MAX}.md`)
    expect(list).not.toContain('/x/f0.md')
  })

  it('⚠️ 相对路径不收 —— 它在界面上和项目内文件长得一样,点下去读的却是另一个根', () => {
    expect(noteExternalFile('p1', 'src/a.ts')).toEqual([])
    expect(noteExternalFile('p1', '')).toEqual([])
    expect(noteExternalFile('', MEMO)).toEqual([])
  })

  it('★ 存的东西形状不对 ⇒ 整条判废,不挑能用的留下', () => {
    localStorage.setItem(editorExternalKey('p1'), JSON.stringify(['/a/ok.md', 42, 'rel.md']))
    expect(listExternalFiles('p1')).toEqual([])
    localStorage.setItem(editorExternalKey('p1'), '{不是 json')
    expect(listExternalFiles('p1')).toEqual([])
  })

  it('划掉一条只动这张表', () => {
    noteExternalFile('p1', '/a/one.md')
    noteExternalFile('p1', '/b/two.md')
    expect(forgetExternalFile('p1', '/a/one.md')).toEqual(['/b/two.md'])
    expect(forgetExternalFile('p1', '/b/没有这条.md')).toEqual(['/b/two.md'])
  })

  it('切路径:文件名 / 目录 / 行上那截暗字', () => {
    expect(baseOf(MEMO)).toBe('记忆.md')
    expect(dirOf(MEMO)).toBe('/home/vmuser/.claude/projects/-home-vmuser-selena-node-work-dune/memory')
    expect(baseOf('/hosts')).toBe('hosts')
    expect(dirOf('/hosts')).toBe('/')
    expect(dirHint('/hosts')).toBe('/')
  })

  it('★ 行上那截暗字截的是**头**,而且带 `…/` 明示 —— 尾巴才是区分同名文件的那一截', () => {
    expect(dirHint(MEMO)).toBe('…/-home-vmuser-selena-node-work-dune/memory')
    expect(dirHint('/a/b/c.md')).toBe('/a/b')
    expect(dirHint('/a/b/c/d.md')).toBe('…/b/c')
    expect(dirHint('/a/b/c/d.md', 1)).toBe('…/c')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 接线
// ─────────────────────────────────────────────────────────────────────────────

const textFile = (content: string): FsReadResult => ({
  content,
  mtime: 1,
  truncated: false,
  binary: false,
  bytes: content.length
})

const PROJECT_ENTRIES: FsEntry[] = [{ name: 'a.ts', type: 'file', size: 5 }]

/** `fs.read` 这一趟要怎么答 —— 读不到(null)那条用例自己改它。 */
let readAnswer: () => Promise<FsReadResult | null>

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
  // 这组用例跟镜像没关系 —— dir 为 null,「验证」那一档整颗不画。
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
  readAnswer = async () => textFile('另一个会话写的那份')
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

const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.ftree__row')]
const rowNamed = (name: string): HTMLElement | undefined =>
  rows().find((r) => r.querySelector('.ftree__name')?.textContent === name)

async function openAbs(cmd: CmdRef, abs: string): Promise<void> {
  await act(async () => {
    cmd.current?.openFile(abs)
  })
  await settle()
}

describe('「外部」节点和 doOpen 的接线', () => {
  it('空的时候整个节点不画 —— 一个常驻的空目录只是噪声', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    expect(rowNamed('外部')).toBeUndefined()
  })

  it('打开一条项目外的绝对路径 ⇒ 节点自己展开,行上是文件名 + 末两级目录,整条在 title 里', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await openAbs(cmd, MEMO)
    expect(rowNamed('外部')).toBeTruthy()
    const row = rowNamed('记忆.md')
    expect(row).toBeTruthy()
    expect(row?.getAttribute('title')).toBe(MEMO)
    expect(row?.querySelector('.ftree__extdir')?.textContent).toBe(dirHint(MEMO))
    // 重进这个项目还得在 —— 这张表的意义就是"看完能找回去"。
    expect(listExternalFiles('p1')).toEqual([MEMO])
  })

  it('★ 读不到的路径**不许进表**(否则这张便签会慢慢攒满点不开的行)', async () => {
    readAnswer = async () => null
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await openAbs(cmd, MEMO)
    expect(listExternalFiles('p1')).toEqual([])
    expect(rowNamed('外部')).toBeUndefined()
  })

  it('★ 表上已有的一行后来读不到了(会话把 scratchpad 清了)⇒ 点它当场划掉,报错说"不在了"', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await openAbs(cmd, MEMO)
    expect(listExternalFiles('p1')).toEqual([MEMO])
    readAnswer = async () => null
    await act(async () => {
      rowNamed('记忆.md')?.click()
    })
    await settle()
    expect(listExternalFiles('p1')).toEqual([])
    expect(rowNamed('记忆.md')).toBeUndefined()
    expect(host.textContent).toContain('已经不在磁盘上了')
    expect(host.textContent).toContain('已从「外部」里移除')
    // 绝对路径不许再说"在本项目里不存在" —— 它本来就不在项目里。
    expect(host.textContent).not.toContain('在本项目里不存在')
  })

  it('⚠️ 远程项目读不到 ⇒ 行留着(可能只是隧道断了),话说成"节点上读不到"', async () => {
    const { cmd, pending } = fresh()
    await act(async () => {
      root.render(
        <EditorPane active autoSave={false} projectId="p1" projectDir="/proj" cmdRef={cmd} pendingOpen={pending} engineRemote />
      )
    })
    await settle()
    await openAbs(cmd, MEMO)
    readAnswer = async () => null
    await act(async () => {
      rowNamed('记忆.md')?.click()
    })
    await settle()
    expect(listExternalFiles('p1')).toEqual([MEMO])
    expect(host.textContent).toContain('执行节点上读不到它')
  })

  it('项目内的相对路径一条都不进这张表', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await openAbs(cmd, 'a.ts')
    expect(listExternalFiles('p1')).toEqual([])
    expect(rowNamed('外部')).toBeUndefined()
  })

  it('⚠️ 这几行**不挂 data-rel** —— 那套键盘层按它认行,而且带着 d(删除)', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await openAbs(cmd, MEMO)
    // 项目里真有一个 a.ts,它该有 data-rel;外部那两行一个都不许有。
    expect(rowNamed('a.ts')?.getAttribute('data-rel')).toBe('a.ts')
    expect(rowNamed('外部')?.hasAttribute('data-rel')).toBe(false)
    expect(rowNamed('记忆.md')?.hasAttribute('data-rel')).toBe(false)
  })

  it('点那颗 ✕ 只划掉这一行,**不打开它、也不动文件**', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await openAbs(cmd, MEMO)
    api.fs.read.mockClear()
    const x = rowNamed('记忆.md')?.querySelector<HTMLButtonElement>('.ftree__extforget')
    expect(x).toBeTruthy()
    await act(async () => {
      x?.click()
    })
    await settle()
    expect(rowNamed('记忆.md')).toBeUndefined()
    expect(listExternalFiles('p1')).toEqual([])
    // stopPropagation 没写的话这一下会连带触发整行的 onClick(把它又读了一遍)。
    expect(api.fs.read).not.toHaveBeenCalled()
  })

  it('点行本身 ⇒ 还是照常打开它', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await openAbs(cmd, MEMO)
    api.fs.read.mockClear()
    await act(async () => {
      rowNamed('记忆.md')?.click()
    })
    await settle()
    expect(api.fs.read).toHaveBeenCalledWith(MEMO, 'p1')
  })
})
