// @vitest-environment jsdom
//
// 子目录项目(monorepo 里把 `<repo>/pkg/web` 当项目打开)里,编辑器这一侧的**两套路径基准**
// (B9 / B16):文件树、打开的文件是**项目相对**的;git 通道的路径参数按约定一律**仓库根相对**
// (见 main/git-ipc/shared.ts 的 withRepoDir),status 回来的改动路径也是仓库根相对。
//
// 这份钉的是渲染层两个方向的换算:
//  · 项目相对 → 仓库根相对:编辑器工具条的「对比改动」(fileDiff)、「文件历史」(fileLog);
//  · 仓库根相对 → 项目相对:文件树的 git 着色、经典面板 diff 旁边那条 `fs.read`、「在编辑器打开」。
// 「项目目录 == 仓库根」(prefix 为空)的对照组在最后。
//
// 做法同 index.test.tsx:文件级 docblock 开 jsdom、react-dom/client 直挂、monaco / xterm 用万能
// Proxy 顶替(被测的是递进 IPC 的路径,不是 Monaco)。

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsEntry, FsReadResult } from '../../../shared/fs'
import type { GitOpResult, GitRepoStatus, GitStatusFile } from '../../../shared/git'
import type { GitCommand } from '../../../shared/store'
import type { GitSel } from './git'
import type { GitRepoState } from '../../../shared/git-state'

// `waitForDiff` 是 MonacoDiffHost 里唯一一处拿返回值当 Promise 用的(`.then`)—— 给它一个永远不回的,
// 对比视图就停在"算 diff 中";别的取值照旧回 Proxy 自己。
const anything = (): unknown =>
  new Proxy(function noop() {} as unknown as object, {
    get: (_t, k) => (k === 'then' ? undefined : k === 'waitForDiff' ? () => new Promise(() => {}) : anything()),
    apply: () => anything(),
    construct: () => anything() as object
  })
vi.mock('../monaco', () => ({ default: anything(), monacoLangFor: () => 'plaintext' }))
/** 挂上去的每块编辑器各报「光标在这儿时算哪个文件」。 */
const cursorIn = vi.hoisted(() => [] as (() => string | null)[])
vi.mock('./emacs-keys', () => ({
  attachEmacsKeys: (_ed: unknown, o: { path?: () => string | null } = {}) => {
    cursorIn.push(o.path ?? (() => null))
    return { dispose: () => {} }
  },
  emacsCommandFor: () => null
}))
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

const textFile = (content: string): FsReadResult => ({ content, mtime: 1, truncated: false, binary: false, bytes: content.length })

/** 项目(`pkg/web`)根上的两个文件。仓库根上**也有**一个 README.md —— 不在这棵树里。 */
const ENTRIES: FsEntry[] = [
  { name: 'README.md', type: 'file', size: 9 },
  { name: 'main.ts', type: 'file', size: 10 }
]

const status = (prefix: string, files: GitStatusFile[]): GitRepoStatus => ({
  isRepo: true,
  branch: 'main',
  unborn: false,
  files,
  ahead: 0,
  behind: 0,
  hasUpstream: false,
  stashes: 0,
  prefix
})
/** 子目录项目:改了的是 `pkg/web/main.ts` 和**仓库根**那份 README.md(不是项目里的那份)。 */
const SUBDIR = status('pkg/web/', [
  { path: 'pkg/web/main.ts', status: 'M', staged: false },
  { path: 'README.md', status: 'M', staged: false }
])
/** 对照组:项目目录就是仓库根。 */
const ROOT = status('', [{ path: 'main.ts', status: 'M', staged: false }])

let gitStatus: GitRepoStatus = SUBDIR

/** 仓库状态(只用到 `root`:项目目录之外的文件按 `${root}/${path}` 走外部文件那条口子)。 */
function repoState(root: string, projectDir: string, prefix: string): GitRepoState {
  return {
    isRepo: true,
    root,
    projectDir,
    prefix,
    gitDir: `${root}/.git`,
    commonDir: `${root}/.git`,
    isLinkedWorktree: false,
    head: { oid: 'a'.repeat(40), branch: 'main', detached: false, unborn: false },
    unpushed: [],
    unpulled: [],
    files: [],
    conflicts: [],
    stashes: [],
    sequencer: { kind: 'none' },
    sequencerActions: { canContinue: false, canSkip: false, canAbort: false, canQuit: false },
    hooks: { preCommit: false, prePush: false },
    generation: 1,
    partial: []
  }
}

/** 被测的那几条显式桩;其余 git 通道一律"永远不回"(面板挂上去会去要分支、stash 之类,
 *  那些不是这份测的东西 —— 不回 = 那几段停在读取中,不会拿一个编出来的形状去喂它)。 */
const gitStubs = {
  status: vi.fn(async () => gitStatus),
  fileDiff: vi.fn(async () => ({ isRepo: true, tracked: true, head: 'main-base\n', blocked: '' as const, headBytes: 10 })),
  fileLog: vi.fn(async () => ({ isRepo: true, commits: [], hasMore: false })),
  commitFileDiff: vi.fn(async (): Promise<{ ok: boolean; truncated: boolean; before: string; after: string }> => ({
    ok: false,
    truncated: false,
    before: '',
    after: ''
  })),
  repoState: vi.fn(async () => repoState('/repo', '/repo/pkg/web', 'pkg/web/')),
  stage: vi.fn(async (_p: string): Promise<GitOpResult> => ({ ok: true, error: '' })),
  onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
}
const gitApi = new Proxy(gitStubs as Record<string, unknown>, {
  get: (t, k: string) => (k in t ? t[k] : (t[k] = vi.fn(() => new Promise(() => {}))))
})

const api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn() },
  fs: {
    list: vi.fn(async () => ENTRIES),
    read: vi.fn(async (_p: string): Promise<FsReadResult | null> => textFile('main-EDIT\n')),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null),
    findFiles: vi.fn(async () => []),
    findDirs: vi.fn(async () => []),
    watch: vi.fn(),
    unwatch: vi.fn(),
    reveal: vi.fn(),
    openInApp: vi.fn(),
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
  git: gitApi
}

let host: HTMLDivElement
let root: Root

// 先把编辑器模块加载好:冷加载要好几秒,算进第一条用例会撞 5 秒超时,没收干净的 act() 再把后面全带红。
beforeAll(async () => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = api
  await import('./index')
}, 60_000)

beforeEach(() => {
  vi.useFakeTimers()
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = api
  gitStatus = SUBDIR
  cursorIn.length = 0
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.clearAllMocks()
})

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve()
  })
}

async function mountEditor(projectDir: string): Promise<void> {
  const { EditorPane } = await import('./index')
  await act(async () => {
    root.render(
      <EditorPane
        active
        autoSave={false}
        projectId="p1"
        projectDir={projectDir}
        cmdRef={{ current: null }}
        pendingOpen={{ current: null }}
      />
    )
  })
  await flush()
}

async function openRow(rel: string): Promise<void> {
  const row = host.querySelector<HTMLDivElement>(`[data-rel="${rel}"]`)
  if (!row) throw new Error(`没找到 ${rel} 那一行`)
  await act(async () => row.click())
  await flush()
}

async function clickLabel(label: string): Promise<void> {
  const btn = host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
  if (!btn) throw new Error(`没找到「${label}」按钮`)
  await act(async () => btn.click())
  await flush()
}

const HISTORY = '查看这个文件的提交历史(git log --follow)'
const DIFF = '对比自上次提交以来的改动(git)'
const badge = (rel: string): string | null =>
  host.querySelector(`[data-rel="${rel}"] .ftree__gitbadge`)?.textContent ?? null

describe('子目录项目(prefix = pkg/web/):编辑器 → git 通道', () => {
  it('文件树着色按项目相对路径对上:main.ts 标 M,仓库根那份 README.md 的改动不染到项目里的同名文件', async () => {
    await mountEditor('/repo/pkg/web')
    expect(badge('main.ts')).toBe('M')
    expect(badge('README.md')).toBeNull()
  })

  it('「文件历史」递给 fileLog 的是仓库根相对路径', async () => {
    await mountEditor('/repo/pkg/web')
    await openRow('main.ts')
    await clickLabel(HISTORY)
    expect(gitStubs.fileLog).toHaveBeenCalled()
    for (const c of gitStubs.fileLog.mock.calls) expect((c as unknown[])[0]).toBe('pkg/web/main.ts')
  })

  it('「对比改动」递给 fileDiff 的是仓库根相对路径', async () => {
    await mountEditor('/repo/pkg/web')
    await openRow('main.ts')
    await clickLabel(DIFF)
    expect(gitStubs.fileDiff).toHaveBeenCalled()
    for (const c of gitStubs.fileDiff.mock.calls) expect((c as unknown[])[0]).toBe('pkg/web/main.ts')
  })
})

describe('子目录项目:经典面板的工作区对比(仓库根相对 → 项目相对)', () => {
  async function mountWorking(file: GitStatusFile, onOpenFile = vi.fn()): Promise<typeof onOpenFile> {
    const { GitPane } = await import('./git')
    const { ProjectScopeProvider } = await import('./project-scope')
    await act(async () => {
      root.render(
        <ProjectScopeProvider value="p1">
          <GitPane
            sel={{ view: 'working', file }}
            onSelect={() => {}}
            refreshKey={0}
            repoPrefix="pkg/web/"
            onOpenFile={onOpenFile}
          />
        </ProjectScopeProvider>
      )
    })
    await flush()
    return onOpenFile
  }

  it('项目里的文件:fileDiff 拿仓库根相对、fs.read 拿项目相对;「在编辑器打开」给项目相对', async () => {
    const onOpenFile = await mountWorking({ path: 'pkg/web/main.ts', status: 'M', staged: false })
    expect(gitStubs.fileDiff.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['pkg/web/main.ts'])
    expect(api.fs.read.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['main.ts'])
    const open = [...host.querySelectorAll('button')].find((b) => b.textContent === '在编辑器打开')
    if (!open) throw new Error('没找到「在编辑器打开」')
    act(() => open.click())
    expect(onOpenFile).toHaveBeenCalledWith('main.ts')
  })

  // ⌥M f y / f d / f R / c i 拿的就是这条路径。照抄 git 的写法,`⌥M f d` 删的会是项目里的同名文件。
  it('★ 光标在对比里:报的是项目相对路径;仓库根那份报绝对路径,不冒充项目里的同名文件', async () => {
    await mountWorking({ path: 'pkg/web/README.md', status: 'M', staged: false })
    expect(new Set(cursorIn.map((at) => at()))).toEqual(new Set(['README.md']))
    cursorIn.length = 0
    act(() => root.render(null))
    await mountWorking({ path: 'README.md', status: 'M', staged: false })
    expect(new Set(cursorIn.map((at) => at()))).toEqual(new Set(['/repo/README.md']))
  })

  it('★ 某次提交里的对比也一样;不在这个项目里的就不认', async () => {
    const { GitPane } = await import('./git')
    const { ProjectScopeProvider } = await import('./project-scope')
    gitStubs.commitFileDiff.mockResolvedValue({ ok: true, truncated: false, before: 'a', after: 'b' })
    for (const [path, want] of [['pkg/web/README.md', 'README.md'], ['README.md', null]] as const) {
      cursorIn.length = 0
      await act(async () => {
        root.render(
          <ProjectScopeProvider value="p1">
            <GitPane
              key={path}
              sel={{ view: 'commitFile', hash: 'a'.repeat(40), file: { path, status: 'M' } }}
              onSelect={() => {}}
              refreshKey={0}
              repoPrefix="pkg/web/"
            />
          </ProjectScopeProvider>
        )
      })
      await flush()
      expect(new Set(cursorIn.map((at) => at())), path).toEqual(new Set([want]))
    }
  })

  // 2026-11-07 拍板:项目目录之外的文件**按外部文件**读 / 打开(绝对路径 `${repo.root}/${path}`,
  // 走 fs-ipc 的 isAbsolute → resolveExternalFile),不再说"这里不读"。
  it('项目目录之外的文件(仓库根那份 README.md):按绝对路径读、照常画对比;「在编辑器打开」给绝对路径', async () => {
    const onOpenFile = await mountWorking({ path: 'README.md', status: 'M', staged: false })
    // 不拿项目里的同名文件冒充(B9):读的是仓库根那份的绝对路径,不是 'README.md'。
    expect(api.fs.read.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['/repo/README.md'])
    expect(gitStubs.fileDiff.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['README.md'])
    expect(host.querySelector('.editor__empty')).toBeNull() // 画的是对比,不是一句话
    const open = [...host.querySelectorAll('button')].find((b) => b.textContent === '在编辑器打开')
    if (!open) throw new Error('没找到「在编辑器打开」')
    act(() => open.click())
    expect(onOpenFile.mock.calls).toEqual([['/repo/README.md']])
  })

  it('项目目录之外、按绝对路径也没读到:说实话(没读到),不说「打不开」,也不给打开按钮', async () => {
    api.fs.read.mockImplementation(async (p: string) => (p.startsWith('/') ? null : textFile('x\n')))
    try {
      await mountWorking({ path: 'README.md', status: 'M', staged: false })
    } finally {
      api.fs.read.mockImplementation(async () => textFile('main-EDIT\n'))
    }
    expect(host.textContent).toContain('项目目录之外')
    expect(host.textContent).toContain('没读到')
    expect(host.textContent).not.toContain('打不开')
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === '在编辑器打开')).toBe(false)
  })
})

// 经典改动列表接前缀键 g 组的命令。鼠标开的这块面板没有 magit,「暂存哪些文件」得它自己问。
describe('子目录项目:git-stage-files(先问暂存哪几个)', () => {
  let cmdRef: { current: ((c: GitCommand) => void) | null }
  /** 挂上改动列表和 helm 面板。`first` = 面板挂上之前就到了的那一条。 */
  async function mount(first: GitCommand | null, sel: GitSel = { view: 'none' }): Promise<void> {
    const { GitChangesPanel } = await import('./git')
    const { ProjectScopeProvider } = await import('./project-scope')
    const { Helm } = await import('../helm')
    cmdRef = { current: null }
    await act(async () => {
      root.render(
        <ProjectScopeProvider value="p1">
          <GitChangesPanel refreshKey={0} sel={sel} onSelect={() => {}} cmdRef={cmdRef} pendingCommand={{ current: first }} onOpenFile={() => {}} projectDir="/repo/pkg/web" />
          <Helm />
        </ProjectScopeProvider>
      )
    })
    await flush()
  }
  const box = (): HTMLInputElement | null => host.querySelector<HTMLInputElement>('.helm__box input')
  const rows = (): string[] => [...host.querySelectorAll('.helm__box .helm__row')].map((r) => r.getAttribute('title') ?? '')
  const press = async (key: string, code: string, ctrlKey = false): Promise<void> => {
    await act(async () => void box()!.dispatchEvent(new KeyboardEvent('keydown', { key, code, ctrlKey, bubbles: true, cancelable: true })))
    await flush()
  }
  const staged = (): unknown[] => gitStubs.stage.mock.calls.map((c) => c[0])
  const FILES: GitStatusFile[] = [
    { path: 'pkg/web/done.ts', status: 'M', staged: true },
    { path: 'pkg/web/a.ts', status: 'M', staged: false },
    { path: 'pkg/web/b.ts', status: 'M', staged: false },
    { path: 'README.md', status: 'U', staged: false }
  ]
  let said: () => string
  beforeEach(async () => {
    const echo = await import('../echo')
    echo.resetEcho()
    said = echo.currentMessage
    gitStubs.stage.mockImplementation(async () => ({ ok: true, error: '' }))
  })
  afterEach(async () => (await import('../helm')).resetHelm())

  it.each([['面板挂上之前就到了', true], ['面板已经开着', false]])('★★ %s:列没暂存和没跟踪的,问完才动手', async (_, early) => {
    gitStatus = status('pkg/web/', FILES)
    await mount(early ? 'git-stage-files' : null)
    if (!early) {
      await act(async () => cmdRef.current!('git-stage-files'))
      await flush()
    }
    expect(rows()).toEqual(['pkg/web/a.ts', 'pkg/web/b.ts', 'README.md'])
    expect(staged()).toEqual([])
    await press('Enter', 'Enter')
    expect(staged()).toEqual(['pkg/web/a.ts'])
    expect(said()).toBe('暂存了 pkg/web/a.ts')
    // 问完焦点回到改动列表上,接着用键盘走。
    expect(document.activeElement?.className).toContain('gitpanel__scroll')
  })

  it('★ 默认停在光标所在那个文件上', async () => {
    gitStatus = status('pkg/web/', FILES)
    await mount('git-stage-files', { view: 'working', file: FILES[2] })
    await press('Enter', 'Enter')
    expect(staged()).toEqual(['pkg/web/b.ts'])
  })

  it('★ 树状视图里光标停在目录上:默认是那个目录里的,不是先前选着的文件', async () => {
    gitStatus = status('pkg/web/', [...FILES, { path: 'docs/x.md', status: 'M', staged: false }, { path: 'docs/y.md', status: 'M', staged: false }])
    localStorage.setItem('selena.gitView', 'tree')
    try {
      await mount(null, { view: 'working', file: FILES[2] })
      const dir = [...host.querySelectorAll<HTMLElement>('.gitdir')].find((d) => d.textContent?.includes('docs'))
      await act(async () => dir!.click())
      await act(async () => cmdRef.current!('git-stage-files'))
      await flush()
      await press('Enter', 'Enter')
      expect(staged()).toEqual(['docs/x.md'])
    } finally {
      localStorage.removeItem('selena.gitView')
    }
  })

  it('★ 标了几个一次全暂存,只有一个没成也说得出是哪个、为什么', async () => {
    gitStatus = status('pkg/web/', FILES)
    gitStubs.stage.mockImplementation(async (p: string) => (p === 'README.md' ? { ok: false, error: '锁着' } : { ok: true, error: '' }))
    await mount('git-stage-files')
    await press(' ', 'Space', true)
    await press('n', 'KeyN', true)
    await press(' ', 'Space', true)
    await press('Enter', 'Enter')
    expect(staged()).toEqual(['pkg/web/a.ts', 'README.md'])
    expect(said()).toBe('暂存了 1 个 · README.md:锁着')
  })

  it('★ 取消:一个都不暂存', async () => {
    gitStatus = status('pkg/web/', FILES)
    await mount('git-stage-files')
    expect(box()).not.toBeNull()
    await act(async () => void (await import('../cancel-stack')).fireCancel())
    await flush()
    expect(box()).toBeNull()
    expect(staged()).toEqual([])
  })

  it('★ 没有可以暂存的:说一句,不开一块空面板', async () => {
    gitStatus = status('pkg/web/', [FILES[0]])
    await mount('git-stage-files')
    expect(box()).toBeNull()
    expect(said()).toBe('没有可以暂存的改动')
  })
})

// 前缀还没到(GitPane 的 repoPrefix 为 null —— 编辑器第一帧 status 没回来)时,不拿空串顶,先问一次。
describe('子目录项目:前缀还没到时先问 status,不拿空串顶', () => {
  async function mountWorkingNoPrefix(file: GitStatusFile): Promise<void> {
    const { GitPane } = await import('./git')
    const { ProjectScopeProvider } = await import('./project-scope')
    await act(async () => {
      root.render(
        <ProjectScopeProvider value="p1">
          <GitPane sel={{ view: 'working', file }} onSelect={() => {}} refreshKey={0} repoPrefix={null} onOpenFile={() => {}} />
        </ProjectScopeProvider>
      )
    })
    await flush()
  }

  it('项目里的文件:问过 status 之后 fileDiff 拿仓库根相对、fs.read 拿项目相对', async () => {
    await mountWorkingNoPrefix({ path: 'pkg/web/main.ts', status: 'M', staged: false })
    expect(gitStubs.fileDiff.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['pkg/web/main.ts'])
    expect(api.fs.read.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['main.ts'])
    expect(gitStubs.status).toHaveBeenCalled()
  })

  it('仓库根那份 README.md:问过 status 之后认出它在项目目录之外,按绝对路径读,不读项目里的同名文件', async () => {
    await mountWorkingNoPrefix({ path: 'README.md', status: 'M', staged: false })
    expect(api.fs.read.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['/repo/README.md'])
    expect(gitStubs.status).toHaveBeenCalled()
  })
})

// 经典面板改动列表的右键菜单:「在编辑器中打开」「在访达中显示」「用系统默认应用打开」要项目相对路径;
// 项目目录之外的那条灰着说为什么(悄悄少一行,人会以为菜单坏了)。
describe('子目录项目:改动列表右键菜单', () => {
  async function mountChanges(onOpenFile = vi.fn(), engineRemote = false, onSelect = vi.fn()): Promise<typeof onOpenFile> {
    const { GitChangesPanel } = await import('./git')
    const { ProjectScopeProvider } = await import('./project-scope')
    await act(async () => {
      root.render(
        <ProjectScopeProvider value="p1">
          <GitChangesPanel
            refreshKey={0}
            sel={{ view: 'none' }}
            onSelect={onSelect}
            cmdRef={{ current: null }}
            pendingCommand={{ current: null }}
            onOpenFile={onOpenFile}
            projectDir="/repo/pkg/web"
            engineRemote={engineRemote}
          />
        </ProjectScopeProvider>
      )
    })
    await flush()
    return onOpenFile
  }

  async function rightClick(repoRel: string): Promise<void> {
    const row = host.querySelector<HTMLElement>(`.gitfile[aria-label^="${repoRel}("]`)
    if (!row) throw new Error(`改动列表里没找到「${repoRel}」;现有:${[...host.querySelectorAll('.gitfile')].map((e) => e.getAttribute('aria-label')).join(' | ')}`)
    await act(async () => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }))
    })
    await flush()
  }

  const item = (act_: string): HTMLButtonElement => {
    const b = document.querySelector<HTMLButtonElement>(`[data-act="${act_}"]`)
    if (!b) throw new Error(`菜单里没有 ${act_}`)
    return b
  }

  it('★ q 离开改动列表、回到来处,一处改动都没有时也一样', async () => {
    const code = document.createElement('div')
    code.setAttribute('data-focus-region', 'code')
    code.tabIndex = -1
    document.body.append(code)
    for (const files of [[{ path: 'pkg/web/a.ts', status: 'M', staged: false }], []] as GitStatusFile[][]) {
      gitStatus = status('pkg/web/', files)
      await mountChanges()
      const list = host.querySelector<HTMLElement>('.gitpanel__scroll')!
      expect(list.querySelectorAll('.gitfile')).toHaveLength(files.length)
      code.focus()
      list.focus()
      const e = new KeyboardEvent('keydown', { key: 'q', bubbles: true, cancelable: true })
      act(() => void list.dispatchEvent(e))
      expect(document.activeElement, `${files.length} 处改动`).toBe(code)
      expect(e.defaultPrevented).toBe(true)
      act(() => root.render(null))
    }
    code.remove()
  })

  it('⌃U N ⌃N 走 N 行,⌃U N ⌃V 也是', async () => {
    gitStatus = status('pkg/web/', ['a', 'b', 'c', 'd', 'e'].map((n) => ({ path: `pkg/web/${n}.ts`, status: 'M', staged: false })))
    const onSelect = vi.fn()
    await mountChanges(undefined, false, onSelect)
    const list = host.querySelector<HTMLElement>('.gitpanel__scroll')!
    const press = (key: string, code: string, ctrlKey: boolean): void =>
      void list.dispatchEvent(new KeyboardEvent('keydown', { key, code, ctrlKey, bubbles: true, cancelable: true }))
    // 选中的那行由外面回灌,这儿没有灌,所以每一记都是从头数起。
    for (const [key, n] of [['n', '2'], ['v', '4'], ['n', null]] as const) {
      await act(async () => {
        if (n) {
          press('u', 'KeyU', true)
          press(n, `Digit${n}`, false)
        }
        press(key, `Key${key.toUpperCase()}`, true)
      })
    }
    const files = [...host.querySelectorAll('.gitfile')].map((e) => e.getAttribute('aria-label')!.split('(')[0])
    expect(onSelect.mock.calls.map(([s]) => s.file.path)).toEqual([files[1], files[3], files[0]])
  })

  it('项目里的文件:打开 / 访达 / 默认应用拿的都是项目相对路径', async () => {
    const onOpenFile = await mountChanges()
    await rightClick('pkg/web/main.ts')
    expect(item('open').disabled).toBe(false)
    await act(async () => item('open').click())
    expect(onOpenFile.mock.calls).toEqual([['main.ts']])
    await rightClick('pkg/web/main.ts')
    await act(async () => item('reveal').click())
    expect(api.fs.reveal.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['main.ts'])
    await rightClick('pkg/web/main.ts')
    await act(async () => item('open-app').click())
    expect(api.fs.openInApp.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['main.ts'])
  })

  it('仓库根那份 README.md:「在编辑器中打开」按外部文件走绝对路径;访达 / 默认应用仍灰着、说原因不说打不开', async () => {
    const onOpenFile = await mountChanges()
    await rightClick('README.md')
    expect(item('open').disabled).toBe(false)
    expect(item('open').title).toContain('外部文件')
    await act(async () => item('open').click())
    // 绝对路径 = 编辑器那条「外部文件」口子(fs-ipc isAbsolute → resolveExternalFile);不是项目里的同名文件。
    expect(onOpenFile.mock.calls).toEqual([['/repo/README.md']])
    await rightClick('README.md')
    for (const k of ['reveal', 'open-app']) {
      expect(item(k).disabled).toBe(true)
      expect(item(k).title).toContain('项目目录之外')
      expect(item(k).title).not.toContain('打不开')
    }
    expect(api.fs.reveal).not.toHaveBeenCalled()
    expect(api.fs.openInApp).not.toHaveBeenCalled()
  })

  it('远程项目:项目目录之外的那条「在编辑器中打开」灰着,说是没接,不说打不开', async () => {
    const onOpenFile = await mountChanges(vi.fn(), true)
    await rightClick('README.md')
    expect(item('open').disabled).toBe(true)
    expect(item('open').title).toContain('远程')
    expect(item('open').title).not.toContain('打不开')
    await act(async () => item('open').click())
    expect(onOpenFile).not.toHaveBeenCalled()
  })
})

describe('对照组:项目目录就是仓库根(prefix 为空)', () => {
  it('着色、文件历史、对比改动都是原样的项目相对路径', async () => {
    gitStatus = ROOT
    await mountEditor('/repo')
    expect(badge('main.ts')).toBe('M')
    await openRow('main.ts')
    await clickLabel(DIFF)
    expect(gitStubs.fileDiff.mock.calls.map((c) => (c as unknown[])[0])).toContain('main.ts')
    await clickLabel(HISTORY)
    expect(gitStubs.fileLog.mock.calls.map((c) => (c as unknown[])[0])).toContain('main.ts')
  })
})
