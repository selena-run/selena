// @vitest-environment jsdom
//
// 「验证」那一档 —— 宿主执行把代码同步过去的那份镜像(`~/workspace/<项目>-verify`)。
//
// 这份测试钉的全是**跨根**那件事:镜像和项目的目录结构一模一样,相对路径因此长得完全
// 一样(`e2e/shots/a.png`)。所以"读到另一个根上去"这类错误在界面上**看不出来** ——
// 正文照常出现,只是内容是另一个文件的。用例因此一律同时断言「该走的那个口走了」和
// 「另一个口一次都没被碰」。
//
// 脚手架同 index.test.tsx / tree-inline-focus.test.tsx:文件级 docblock 开 jsdom、
// 不引 @testing-library、monaco/xterm 用万能 Proxy 顶替。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsEntry, FsReadResult } from '../../../shared/fs'
import type { VerifyState } from '../../../shared/verify'
// 键名直接借真身 —— 手抄一份的下场是测试里设的那一格谁也读不到,而用例看起来还「过了」。
import { editorFileKey } from '../editor-local-keys'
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

/** 项目根下那一份。 */
const PROJECT_ENTRIES: FsEntry[] = [{ name: 'a.ts', type: 'file', size: 5 }]
/** 镜像根下那两份 —— `e2e` 这个目录名在项目里也会有,是故意的(见文件头)。 */
const MIRROR_ENTRIES: FsEntry[] = [
  { name: 'e2e', type: 'dir', size: 0 },
  { name: 'out.txt', type: 'file', size: 3 }
]
const MIRROR_SHOTS: FsEntry[] = [{ name: 'a.png', type: 'file', size: 9 }]

/** `verify.state` 这一趟 IPC 要怎么答 —— 每个 it 自己定(含"永远不答",见那条 ★)。 */
let stateAnswer: () => Promise<VerifyState>

const api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn() },
  fs: {
    list: vi.fn(async () => PROJECT_ENTRIES),
    read: vi.fn(async () => textFile('项目里的那一份')),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null),
    findFiles: vi.fn(async () => []),
    findDirs: vi.fn(async () => []),
    watch: vi.fn(),
    unwatch: vi.fn(),
    onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
  },
  verify: {
    state: vi.fn(() => stateAnswer()),
    findFiles: vi.fn(async () => []),
    list: vi.fn(async (path: string) => (path === 'e2e' ? MIRROR_SHOTS : path === '.' ? MIRROR_ENTRIES : [])),
    read: vi.fn(async () => textFile('镜像里的那一份')),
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
  stateAnswer = async () => ({ dir: '/Users/me/workspace/demo-verify', exists: true })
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

async function mount(cmdRef: CmdRef, pending: PendingRef, onFileOpened?: (rel: string) => void): Promise<void> {
  await act(async () => {
    root.render(
      <EditorPane
        active
        autoSave={false}
        projectId="p1"
        projectDir="/proj"
        cmdRef={cmdRef}
        pendingOpen={pending}
        onFileOpened={onFileOpened}
      />
    )
  })
  await settle()
}

const fresh = (): { cmd: CmdRef; pending: PendingRef } => ({ cmd: { current: null }, pending: { current: null } })

/** 四档切换里那颗「验证」。null = 没画出来。 */
function verifyTabBtn(): HTMLButtonElement | null {
  return (
    [...host.querySelectorAll<HTMLButtonElement>('.editor__treemode-btn')].find((b) => b.textContent === '验证') ?? null
  )
}

describe('「验证」那一档在不在', () => {
  it('远程项目有镜像 ⇒ 第四档画出来,title 带全路径', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    expect(verifyTabBtn()?.title).toContain('/Users/me/workspace/demo-verify')
  })

  it('本机项目(dir 为 null)⇒ 整颗不画 —— 一颗按下去说"没有"的按钮比没有更糟', async () => {
    stateAnswer = async () => ({ dir: null, exists: false })
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    expect(verifyTabBtn()).toBeNull()
  })

  it('★「有镜像目录」和「还没跑过」是两句话:后者不画空树,画那句话', async () => {
    stateAnswer = async () => ({ dir: '/Users/me/workspace/demo-verify', exists: false })
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    act(() => verifyTabBtn()?.click())
    expect(host.textContent).toContain('还没有镜像')
    // 空树会调 list;这儿一次都不该调(画的是那句话,不是一棵空的树)。
    expect(api.verify.list).not.toHaveBeenCalled()
  })
})

describe('桥上的 openVerify(run_on_host 工具卡那颗按钮的落点)', () => {
  it('★ 读的是镜像那个口,项目那个口一次都没碰', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    api.fs.read.mockClear()
    await act(async () => {
      cmd.current?.openVerify('e2e/shots', 'e2e/shots/a.png')
    })
    await settle()
    expect(api.verify.readImage).toHaveBeenCalledWith('e2e/shots/a.png', 'p1')
    // 同名路径在项目里也可能存在 —— 走错根的表现是正文出现了,只是另一个文件的内容。
    expect(api.fs.read).not.toHaveBeenCalled()
    expect(api.fs.readImage).not.toHaveBeenCalled()
  })

  it('只给目录(glob 可能命中好几个)⇒ 摊开它,但不替他打开任何一个', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    api.verify.read.mockClear()
    api.verify.readImage.mockClear()
    await act(async () => {
      cmd.current?.openVerify('e2e')
    })
    await settle()
    expect(api.verify.list).toHaveBeenCalledWith('e2e', 'p1')
    expect(api.verify.read).not.toHaveBeenCalled()
    expect(api.verify.readImage).not.toHaveBeenCalled()
  })

  it('什么都不给 ⇒ 只切档,停在镜像根', async () => {
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await act(async () => {
      cmd.current?.openVerify()
    })
    await settle()
    expect(host.textContent).toContain('宿主镜像 · 只读')
    expect(api.verify.list).toHaveBeenCalledWith('.', 'p1')
  })

  it('★ `verify.state` 还没回来的那一瞬切过去,不许被守卫 effect 拨回「文件」档', async () => {
    // 这是真 bug 的回归:`openEditorFor` 先把面板挂上、命令随后到,那一刻 state 还在路上。
    // 初值合成 `{dir:null}` 的话,那个「没有镜像就退回文件档」的 effect 当场把档拨回去 ——
    // 表现是点了一下,左列闪一下又回文件树。
    let release: (s: VerifyState) => void = () => {}
    stateAnswer = () =>
      new Promise<VerifyState>((res) => {
        release = res
      })
    const { cmd, pending } = fresh()
    await mount(cmd, pending)
    await act(async () => {
      cmd.current?.openVerify('e2e')
    })
    await settle()
    // 还没答复 —— 这一瞬既不能说"还没有镜像"(假话),也不能被拨回文件树。
    expect(host.textContent).toContain('正在查这个项目的镜像')
    expect(host.querySelector('[data-rel="a.ts"]')).toBeNull()
    await act(async () => {
      release({ dir: '/Users/me/workspace/demo-verify', exists: true })
    })
    await settle()
    expect(api.verify.list).toHaveBeenCalledWith('e2e', 'p1')
  })
})

describe('面板还没挂载时就来的那一记(pending 槽)', () => {
  it('带文件 ⇒ 挂载后落在验证档并开那个产物,**不**再恢复上次那个文件', async () => {
    localStorage.setItem(editorFileKey('p1'), 'a.ts')
    const { cmd, pending } = fresh()
    pending.current = { verify: true, dir: 'e2e/shots', file: 'e2e/shots/a.png' }
    await mount(cmd, pending)
    expect(api.verify.readImage).toHaveBeenCalledWith('e2e/shots/a.png', 'p1')
    // ★ 两条都跑会是一次竞态:谁后落地谁赢,而 `selected` 连带 `openSrc` 一起被覆盖
    //   ⇒ 正文是镜像的、标记写着项目(或者反过来)。
    expect(api.fs.read).not.toHaveBeenCalled()
  })

  it('只切档、不带文件 ⇒ 上次那个文件照常恢复(主区不该是一片空白)', async () => {
    localStorage.setItem(editorFileKey('p1'), 'a.ts')
    const { cmd, pending } = fresh()
    pending.current = { verify: true, dir: 'e2e' }
    await mount(cmd, pending)
    expect(api.fs.read).toHaveBeenCalledWith('a.ts', 'p1')
  })
})

describe('镜像里的路径不许落进项目的那几张表', () => {
  it('★ 验证档打开的文件不记进「最近打开」—— 相对路径和项目里的一模一样', async () => {
    const onFileOpened = vi.fn()
    const { cmd, pending } = fresh()
    await mount(cmd, pending, onFileOpened)
    onFileOpened.mockClear()
    await act(async () => {
      cmd.current?.openVerify('', 'out.txt')
    })
    await settle()
    expect(api.verify.read).toHaveBeenCalledWith('out.txt', 'p1')
    // 记了的话,下次进编辑器会拿 `out.txt` 去**项目根**里恢复 —— 打开的是另一个文件,
    // 而且看不出来。
    expect(onFileOpened).not.toHaveBeenCalled()
    expect(localStorage.getItem(editorFileKey('p1'))).not.toBe('out.txt')
  })
})
