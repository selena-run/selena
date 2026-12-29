// @vitest-environment jsdom
//
// 从「验证」那一档打开镜像里的文件 —— verify-tab.test.tsx 没覆盖到的那两格(2026-11-07)。
//
// ① B10:**buffer 脏着**的时候打开。verify-tab.test.tsx 的用例全在干净 buffer 上开,而那一档
//    走的是 `doOpen(…, 'verify')` 直通;脏的时候中间多一道「有未保存的改动」横幅,横幅那两颗
//    按钮从前只记住了**路径**、没记住**哪个根** ⇒ 点下去开的是**项目里**同名的那个文件,
//    可编辑、能存回项目,镜像路径还顺手落进了「上次打开的文件」。界面上看不出来:正文照常
//    出现,只是另一个文件的内容。触发条件(自动保存默认开着):手动关了自动保存,或者那一下
//    存不下去(冲突 / 写盘失败)。
// ② B15:验证档下打开失败时那句「宿主镜像里没有它」只画在「文件」档里 —— 验证档下屏幕上
//    什么都不变,切回文件档才冒出一条过时的报错。
// ③ ②的修法(换档就清)的反面:第一版只把报错条补进了验证档,而「换档就清」套在**所有**换档
//    上 ⇒ 搜索档 / Git 档里打不开的那句话一换档就被清掉、而那两档本身又不画它 —— 从此谁都
//    看不见(HEAD 上切回文件档至少还看得见)。复核时抓出来的,所以四档都要画。
//
// 脚手架同 verify-tab.test.tsx,只有一处不同:monaco 不是纯万能 Proxy,而是**点名把四样做真**
// (create 时的 value/readOnly、getValue/setValue、内容变更回调、updateOptions)。理由:
//   · 要把 buffer 弄脏就得「敲字」—— `CodeEditor` 只经 `onDidChangeModelContent` 往上报;
//   · 要断言「只读」就得读到 `readOnly` 最后落到编辑器上的值;
//   · `CodeEditor` 本身**不桩**:被测的那一层(横幅、pendingOpen、doOpen 的根、左列四档)和它
//     下面那层(readOnly 怎么传给编辑器)都按真身跑。桩落在 monaco 和 IPC(window.api)两处,
//     外加 `./emacs-keys` —— 它只往 monaco 实例上挂键位,和被测这一层无关,桩法照抄其它编辑器
//     测试的惯例(verify-tab / index / external-files 同一行)。
//   ⚠️ 桩上的「敲字」照着 monaco 的真行为在只读时什么都不做 —— 不照抄这条,「改不了、存不
//      回项目」那两条断言测的就是桩而不是产品。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsEntry, FsReadResult, FsWriteResult, SearchResult } from '../../../shared/fs'
import type { VerifyState } from '../../../shared/verify'
// 键名直接借真身 —— 手抄一份的下场是测试里设的那一格谁也读不到,而用例看起来还「过了」。
import { editorFileKey } from '../editor-local-keys'
import type { GitCommand } from '../../../shared/store'
import type { FilePreviewGuard, SaveReport, SaveTarget } from './save-report'
import type { OpenDoc } from '../write-file'
import { clearMessage, currentMessage } from '../echo'

const fake = vi.hoisted(() => {
  const anything = (): unknown =>
    new Proxy(function noop() {} as unknown as object, {
      get: (_t, k) => (k === 'then' ? undefined : anything()),
      apply: () => anything(),
      construct: () => anything() as object
    })
  /** 点名的几样走真身,其余一律万能桩(和 verify-tab.test.tsx 那份同一个行为)。 */
  const partial = <T extends object>(real: T): T =>
    new Proxy(real, {
      get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : k === 'then' ? undefined : anything())
    })
  type Ed = { value: string; readOnly: boolean; alive: boolean; listeners: Set<() => void> }
  const editors: Ed[] = []
  const fire = (ed: Ed): void => ed.listeners.forEach((cb) => cb())
  /** 下一次有人来拿 model 时先跑一下它:插在「这一帧画完」和「跟着跑的那几个 effect」之间。 */
  const beforeEffect: { run: (() => void) | null } = { run: null }
  const monaco = partial({
    editor: partial({
      create: (_host: unknown, opts: { value?: string; readOnly?: boolean }) => {
        const ed: Ed = { value: opts.value ?? '', readOnly: !!opts.readOnly, alive: true, listeners: new Set() }
        editors.push(ed)
        const model = partial({ getValue: () => ed.value })
        return partial({
          getValue: () => ed.value,
          // 真 monaco 的 setValue 会同步触发 onDidChangeModelContent —— CodeEditor 靠
          // `applyingRef` 把这一下挡在 onChange 外面,桩也得触发,否则那道挡测不到。
          setValue: (v: string) => {
            ed.value = v
            fire(ed)
          },
          getModel: () => {
            const run = beforeEffect.run
            beforeEffect.run = null
            run?.()
            return model
          },
          onDidChangeModelContent: (cb: () => void) => {
            ed.listeners.add(cb)
            return { dispose: () => ed.listeners.delete(cb) }
          },
          updateOptions: (o: { readOnly?: boolean }) => {
            if (o.readOnly !== undefined) ed.readOnly = o.readOnly
          },
          dispose: () => {
            ed.alive = false
          }
        })
      }
    })
  })
  /** 此刻挂着的那一个编辑器(EditorPane 里只有一个 CodeEditor,换文件不重建)。 */
  const current = (): Ed | undefined => editors.filter((e) => e.alive).at(-1)
  /** 人在编辑器里敲了一笔。只读时真 monaco 根本不接这一下 ⇒ 返回 false、什么都不变。 */
  const type = (text: string): boolean => {
    const ed = current()
    if (!ed || ed.readOnly) return false
    ed.value = text
    fire(ed)
    return true
  }
  return { anything, monaco, editors, current, type, beforeEffect }
})

vi.mock('../monaco', () => ({ default: fake.monaco, monacoLangFor: () => 'plaintext' }))
vi.mock('./emacs-keys', () => ({ attachEmacsKeys: () => ({ dispose: () => {} }), emacsCommandFor: () => null }))
vi.mock('@xterm/xterm', () => ({ Terminal: fake.anything() }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: fake.anything() }))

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

const PROJECT_A = '项目里的 a.ts'
const MY_EDIT = '项目里的 a.ts + 我改的'
const PROJECT_DOC = '# 一\n\n第一段。\n'
const PROJECT_OUT = '项目里的 out.txt'
const MIRROR_OUT = '镜像里的 out.txt'

/** 项目里有没有 `out.txt` —— 「项目里没有同路径文件」那一条把它关掉。 */
let projectHasOut = true
/** 写盘怎么答 —— 「存不下去」那一条换成冲突。 */
let writeAnswer: () => FsWriteResult = () => ({ ok: true, conflict: false, mtime: 2 })
/** 是不是 git 仓库 —— 只有 Git 档那一条打开(要一行改动给它右键)。 */
let gitRepo = false
/**
 * 「最近打开」(`⌥M p f` 第二档,App 那头的 noteFileOpened)。镜像路径记进去的后果和
 * 「上次打开的文件」同一个:相对路径长得和项目里一模一样,下次从那儿点开的是项目里那个。
 */
const onFileOpened = vi.fn((_rel: string) => {})

const PROJECT_ENTRIES: FsEntry[] = [
  { name: 'a.ts', type: 'file', size: 5 },
  { name: 'out.txt', type: 'file', size: 5 }
]
const MIRROR_ENTRIES: FsEntry[] = [
  { name: 'out.txt', type: 'file', size: 3 },
  { name: 'gone.txt', type: 'file', size: 3 }
]

const api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn() },
  fs: {
    list: vi.fn(async (path: string) =>
      path === '.' ? PROJECT_ENTRIES.filter((e) => projectHasOut || e.name !== 'out.txt') : []
    ),
    read: vi.fn(async (p: string) =>
      p === 'a.ts'
        ? textFile(PROJECT_A)
        : p === 'doc.md'
          ? textFile(PROJECT_DOC)
          : p === 'out.txt' && projectHasOut
            ? textFile(PROJECT_OUT)
            : null
    ),
    write: vi.fn(async (_p: string, _content: string, _mtime: number, _projectId: string) => writeAnswer()),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null),
    findFiles: vi.fn(async () => []),
    findDirs: vi.fn(async () => []),
    // 搜索档:命中一条,而那个文件在点下去之前已经被删掉 / 挪走了(上面 `read` 对它回 null)。
    search: vi.fn(async (): Promise<SearchResult> => ({
      hits: [{ path: 'deleted.ts', line: 3, preview: 'needle' }],
      truncated: false
    })),
    watch: vi.fn(),
    unwatch: vi.fn(),
    onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
  },
  verify: {
    state: vi.fn(async (): Promise<VerifyState> => ({ dir: '/Users/me/workspace/demo-verify', exists: true })),
    findFiles: vi.fn(async () => []),
    list: vi.fn(async (path: string) => (path === '.' ? MIRROR_ENTRIES : [])),
    // `gone.txt` 在树上还挂着、读的时候已经没了 —— rsync --delete 的下一趟把它清掉了。
    read: vi.fn(async (p: string) => (p === 'out.txt' ? textFile(MIRROR_OUT) : p === 'doc.md' ? textFile(PROJECT_DOC) : null)),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null)
  },
  git: {
    // Git 档那一条:改动列表里挂着一行 `moved.ts`(M),而它在点「在编辑器中打开」之前已经
    // 不在了(fs.read 回 null)—— 改动列表是上一次刷新时的样子。
    status: vi.fn(async () =>
      gitRepo
        ? {
            isRepo: true,
            branch: 'main',
            unborn: false,
            files: [{ path: 'moved.ts', status: 'M', staged: false }],
            ahead: 0,
            behind: 0,
            hasUpstream: false,
            stashes: 0
          }
        : { isRepo: false }
    ),
    // 下面这几样只为让 Git 档的左列(GitChangesPanel)和主区(GitPane)挂得起来。
    branches: vi.fn(async () => ({
      isRepo: gitRepo,
      current: 'main',
      branches: ['main'],
      remotes: [],
      ahead: 0,
      behind: 0,
      hasUpstream: false,
      prePushHook: false
    })),
    repoState: vi.fn(async () => null),
    stashList: vi.fn(async () => ({ ok: true, entries: [], error: '' })),
    log: vi.fn(async () => ({ isRepo: gitRepo, commits: [], hasMore: false })),
    fileLog: vi.fn(async () => ({ isRepo: gitRepo, commits: [], hasMore: false })),
    // 右键那一下也会把主区换成这一行的对比视图(VSCode 的手感,见 git.tsx 的 onRowContextMenu)。
    // 那块是 monaco 的 diff 编辑器,和这里测的事无关 —— 让它停在「读取中」,不去桩 diff 编辑器。
    fileDiff: vi.fn(() => new Promise<never>(() => {})),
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

let host: HTMLDivElement
let root: Root
let EditorPane: typeof import('./index').EditorPane

beforeEach(async () => {
  projectHasOut = true
  writeAnswer = () => ({ ok: true, conflict: false, mtime: 2 })
  gitRepo = false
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
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }
}

async function mount(autoSave: boolean): Promise<CmdRef> {
  const cmd: CmdRef = { current: null }
  await act(async () => {
    root.render(
      <EditorPane
        active
        autoSave={autoSave}
        projectId="p1"
        projectDir="/proj"
        cmdRef={cmd}
        pendingOpen={{ current: null }}
        onFileOpened={onFileOpened}
      />
    )
  })
  await settle()
  return cmd
}

/** 挂上、打开项目里的 a.ts、敲一笔 ⇒ buffer 脏着。返回时所有 IPC 记录清零,只剩之后的。 */
async function mountDirty(autoSave: boolean): Promise<CmdRef> {
  const cmd = await mount(autoSave)
  await act(async () => {
    cmd.current?.openFile('a.ts')
  })
  await settle()
  expect(fake.current()?.value).toBe(PROJECT_A)
  let typed = false
  await act(async () => {
    typed = fake.type(MY_EDIT)
  })
  await settle()
  expect(typed).toBe(true)
  expect(localStorage.getItem(editorFileKey('p1'))).toBe('a.ts')
  // 判据有分辨力的前提:这条钩子本来是接着的(打开项目里的 a.ts 就记一笔)。
  expect(onFileOpened).toHaveBeenCalledWith('a.ts')
  api.fs.read.mockClear()
  api.fs.write.mockClear()
  api.verify.read.mockClear()
  onFileOpened.mockClear()
  return cmd
}

const treeBtn = (label: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll<HTMLButtonElement>('.editor__treemode-btn')].find((b) => b.textContent === label)
const guardBtn = (label: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll<HTMLButtonElement>('.editor__guard button')].find((b) => b.textContent === label)
/** 左列里此刻挂着的报错条(只认左列:主区那几条横幅是另一回事)。 */
const treeAlerts = (): string[] =>
  [...host.querySelectorAll('.editor__tree [role="alert"]')].map((e) => e.textContent ?? '')

/** 入口一:run_on_host 工具卡那颗「在验证文件里打开」(走桥上的 openVerify)。 */
async function viaCard(cmd: CmdRef, rel: string): Promise<void> {
  await act(async () => {
    cmd.current?.openVerify('', rel)
  })
  await settle()
}
/** 入口二:切到验证档,在那棵树上点那一行。 */
async function viaTree(_cmd: CmdRef, rel: string): Promise<void> {
  await act(async () => {
    treeBtn('验证')?.click()
  })
  await settle()
  const row = host.querySelector<HTMLElement>(`.editor__tree .ftree__row[data-rel="${rel}"]`)
  expect(row, '验证树上没画出这一行').not.toBeNull()
  await act(async () => {
    row?.click()
  })
  await settle()
}
const ENTRIES: Array<[string, (cmd: CmdRef, rel: string) => Promise<void>]> = [
  ['工具卡', viaCard],
  ['验证树', viaTree]
]

/**
 * 开出来的必须是**镜像那一份**,而且只读、存不回项目、不进「上次打开的文件」。
 *
 * 用 `expect.soft`:这几条是同一件事的几个侧面,红的时候要一次看全「错在哪几样」
 * (开错根之后,只读/写回/上次打开的文件是一串连带),第一条一断后面就看不见了。
 */
async function expectMirrorOpened(cmd: CmdRef): Promise<void> {
  expect.soft(api.verify.read, '没走镜像那个口').toHaveBeenCalledWith('out.txt', 'p1')
  // 项目里同名的那个也在 —— 走错根的表现就是正文照常出现,只是另一个文件的内容。
  expect.soft(api.fs.read, '碰了项目那个口').not.toHaveBeenCalledWith('out.txt', expect.anything())
  expect.soft(fake.current()?.value, '正文').toBe(MIRROR_OUT)
  expect.soft(fake.current()?.readOnly, '只读').toBe(true)
  // 存不回项目:先试着改一笔(只读 ⇒ 改不动),再走一次「保存」(⌥M f s 那条桥)。
  let typed = true
  await act(async () => {
    typed = fake.type('在镜像那份上改了一笔')
  })
  let report: SaveReport | null | undefined
  await act(async () => {
    report = await cmd.current?.save()
  })
  await settle()
  expect.soft(typed, '改得动').toBe(false)
  expect.soft(report, '报的是').toEqual({ path: 'out.txt', result: 'clean' })
  expect.soft(api.fs.write.mock.calls.map((c) => c[0]), '写回了项目').not.toContain('out.txt')
  // 镜像里的相对路径和项目里的长得一模一样 —— 记进去的话,下次进编辑器会去项目根里恢复它。
  expect.soft(localStorage.getItem(editorFileKey('p1')), '上次打开的文件').toBe('a.ts')
  expect.soft(onFileOpened, '最近打开').not.toHaveBeenCalledWith('out.txt')
}

describe('B10 buffer 脏着时从验证档打开镜像里的文件(自动保存关)', () => {
  for (const [entry, open] of ENTRIES) {
    it(`${entry} → 横幅「不保存」⇒ 开的是镜像那一份,脏改动丢掉、项目一个字节没写`, async () => {
      const cmd = await mountDirty(false)
      await open(cmd, 'out.txt')
      expect(host.textContent).toContain('有未保存的改动')
      // 横幅还在的时候什么都还没读 —— 不然就是「先斩后奏」。
      expect(api.verify.read).not.toHaveBeenCalled()
      await act(async () => {
        guardBtn('不保存')?.click()
      })
      await settle()
      await expectMirrorOpened(cmd)
      expect(api.fs.write).not.toHaveBeenCalled()
    })

    it(`${entry} → 横幅「保存并打开」⇒ 先把 a.ts 存回项目,再开镜像那一份`, async () => {
      const cmd = await mountDirty(false)
      await open(cmd, 'out.txt')
      expect(host.textContent).toContain('有未保存的改动')
      await act(async () => {
        guardBtn('保存并打开')?.click()
      })
      await settle()
      expect(api.fs.write).toHaveBeenCalledWith('a.ts', MY_EDIT, 1, 'p1')
      await expectMirrorOpened(cmd)
    })
  }

  it('项目里没有同路径文件 ⇒「不保存」照样开出镜像那一份,不冒「本项目里不存在」', async () => {
    // HEAD 上这一格的表现:什么都不打开、脏改动还留在屏幕上,报错要切回「文件」档才露出来。
    projectHasOut = false
    const cmd = await mountDirty(false)
    await viaCard(cmd, 'out.txt')
    await act(async () => {
      guardBtn('不保存')?.click()
    })
    await settle()
    expect(host.textContent).not.toContain('本项目里不存在')
    await expectMirrorOpened(cmd)
  })

  it('自动保存开着、但这一下存不下去(冲突)⇒ 同一道横幅,「不保存」照样开镜像那一份', async () => {
    writeAnswer = () => ({ ok: false, conflict: true, mtime: 0 })
    const cmd = await mountDirty(true)
    await viaCard(cmd, 'out.txt')
    expect(host.textContent).toContain('有未保存的改动')
    await act(async () => {
      guardBtn('不保存')?.click()
    })
    await settle()
    await expectMirrorOpened(cmd)
  })

  it('对照组:自动保存开着、存得下去 ⇒ 不弹横幅,a.ts 先落盘,直接开镜像那一份', async () => {
    const cmd = await mountDirty(true)
    await viaCard(cmd, 'out.txt')
    expect(host.textContent).not.toContain('有未保存的改动')
    expect(api.fs.write).toHaveBeenCalledWith('a.ts', MY_EDIT, 1, 'p1')
    await expectMirrorOpened(cmd)
  })
})

describe('保存命令那条桥报存的是哪个、存没存上', () => {
  const save = async (cmd: CmdRef): Promise<SaveReport | null | undefined> => {
    let r: SaveReport | null | undefined
    await act(async () => {
      r = await cmd.current?.save()
    })
    await settle()
    return r
  }

  it('有没存的 → 写盘并报 saved;再按一次没有改动可存', async () => {
    const cmd = await mountDirty(false)
    expect(await save(cmd)).toEqual({ path: 'a.ts', result: 'saved' })
    expect(api.fs.write).toHaveBeenCalledWith('a.ts', MY_EDIT, 1, 'p1')
    api.fs.write.mockClear()
    expect(await save(cmd)).toEqual({ path: 'a.ts', result: 'clean' })
    expect(api.fs.write).not.toHaveBeenCalled()
  })

  it('磁盘上那份也被改过 → 报 failed,不说存了', async () => {
    writeAnswer = () => ({ ok: false, conflict: true, mtime: 0 })
    expect(await save(await mountDirty(false))).toEqual({ path: 'a.ts', result: 'failed' })
  })

  it('没开着文件 → null', async () => {
    expect(await save(await mount(false))).toBeNull()
  })

  // 单独改一个字符串(⌥M x e)时按 ⌘S:字刚放回代码里就存,中间没有渲染的空当。
  it('★ 刚写进代码里的字,同一拍里就存 → 存的是新的,不说「没有改动」', async () => {
    const cmd = await mount(false)
    await act(async () => cmd.current?.openFile('a.ts'))
    await settle()
    let r: SaveReport | null | undefined
    await act(async () => {
      fake.type(MY_EDIT)
      r = await cmd.current?.save()
    })
    expect(r).toEqual({ path: 'a.ts', result: 'saved' })
    expect(api.fs.write.mock.calls.map((c) => c[1])).toEqual([MY_EDIT])
  })

  it('★ 右侧单独打开的那种文件标签也一样', async () => {
    const guard: { current: FilePreviewGuard | null } = { current: null }
    const { FilePreviewPane } = await import('./monaco-views')
    await act(async () => {
      root.render(<FilePreviewPane projectId="p1" path="a.ts" onOpenInEditor={() => {}} autoSave={false} guardRef={guard} />)
    })
    await settle()
    let r: SaveReport | null | undefined
    await act(async () => {
      fake.type(MY_EDIT)
      r = await guard.current?.save()
    })
    expect(r).toEqual({ path: 'a.ts', result: 'saved' })
    expect(api.fs.write.mock.calls.map((c) => c[1])).toEqual([MY_EDIT])
  })
})

describe('整块面板被卸掉(收起右侧、换布局、关掉项目)', () => {
  const unmount = (): Promise<void> =>
    act(async () => {
      root.render(null)
    })
  beforeEach(() => clearMessage())

  it('没存的字存回项目再走,存不上就在底栏说', async () => {
    await mountDirty(false)
    await unmount()
    expect(api.fs.write.mock.calls).toEqual([['a.ts', MY_EDIT, 1, 'p1']])
    expect(currentMessage()).toBe('')

    writeAnswer = () => ({ ok: false, conflict: true, mtime: 9 })
    await mountDirty(false)
    await unmount()
    expect(currentMessage()).toContain('没存上 a.ts')
  })

  it('另存走的、已经从盘上删掉的,不写回原处', async () => {
    const saved = await mountDirty(false)
    await act(async () => {
      saved.current?.doc()?.settled()
      root.render(null)
    })
    const gone = await mountDirty(false)
    await act(async () => gone.current?.moved('a.ts', null))
    await unmount()
    expect(api.fs.write).not.toHaveBeenCalled()
  })
})

describe('md 预览里改一块的框还开着、没失焦,人就走了(⌥, 退回上一处、⌃X ⌃S 这类键不动焦点)', () => {
  const DRAFT = '# 一\n\n改过的第一段。\n'
  const box = (): HTMLTextAreaElement | null => host.querySelector('.mdview-edit__input')
  async function mountBox(autoSave: boolean, typed = '改过的第一段。'): Promise<CmdRef> {
    const cmd = await mount(autoSave)
    await act(async () => cmd.current?.openFile('doc.md'))
    await settle()
    act(() => void host.querySelector('.editor__mdview p')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    const el = box()
    if (!el) throw new Error('没开出改块的框')
    expect(document.activeElement).toBe(el)
    el.value = typed
    api.fs.write.mockClear()
    return cmd
  }
  const shown = (): string => host.querySelector('.editor__mdview')?.textContent ?? ''
  beforeEach(() => clearMessage())

  it('换到另一个文件:先存回原来那份再换', async () => {
    const cmd = await mountBox(true)
    await act(async () => cmd.current?.openFile('a.ts'))
    await settle()
    expect(api.fs.write.mock.calls).toEqual([['doc.md', DRAFT, 1, 'p1']])
    expect(fake.current()?.value).toBe(PROJECT_A)
  })

  it('自动保存关着:照样停在那条横幅上问,「保存并打开」存的是改过的', async () => {
    const cmd = await mountBox(false)
    await act(async () => cmd.current?.openFile('a.ts'))
    await settle()
    expect(host.textContent).toContain('有未保存的改动')
    expect(api.fs.write).not.toHaveBeenCalled()
    expect(shown()).toContain('改过的第一段。')
    await act(async () => guardBtn('保存并打开')?.click())
    await settle()
    expect(api.fs.write.mock.calls).toEqual([['doc.md', DRAFT, 1, 'p1']])
    expect(fake.current()?.value).toBe(PROJECT_A)
  })

  it('框开着但没改字:不写盘,直接换', async () => {
    const cmd = await mountBox(true, '第一段。')
    await act(async () => cmd.current?.openFile('a.ts'))
    await settle()
    expect(api.fs.write).not.toHaveBeenCalled()
    expect(fake.current()?.value).toBe(PROJECT_A)
  })

  it('保存命令:存的是框里这会儿的字,不说「没有改动」', async () => {
    const cmd = await mountBox(false)
    let r: SaveReport | null | undefined
    await act(async () => {
      r = await cmd.current?.save()
    })
    await settle()
    expect(r).toEqual({ path: 'doc.md', result: 'saved' })
    expect(api.fs.write.mock.calls).toEqual([['doc.md', DRAFT, 1, 'p1']])
    expect(shown()).toContain('改过的第一段。')
  })

  it('切到 Git 档再切回来,字还在', async () => {
    const cmd = await mountBox(false)
    await act(async () => cmd.current?.openGit())
    await settle()
    await act(async () => treeBtn('文件')?.click())
    await settle()
    expect(shown()).toContain('改过的第一段。')
  })

  it('文件历史(⌃X v l)看完再切回来,字还在', async () => {
    gitRepo = true
    const cmd = await mountBox(false)
    await act(async () => cmd.current?.fileHistory('doc.md'))
    await settle()
    expect(box()).toBeNull()
    await act(async () => treeBtn('文件')?.click())
    await settle()
    expect(shown()).toContain('改过的第一段。')
  })

  it('框开着时盘上那份被别处改了:两边的改动都在,也不报冲突', async () => {
    const cmd = await mountBox(false)
    const elsewhere = '# 别处加的\n\n' + PROJECT_DOC + '\n别处又补了一段。\n'
    api.fs.read.mockResolvedValueOnce({ ...textFile(elsewhere), mtime: 7 })
    vi.useFakeTimers()
    act(() => api.fs.onChanged.mock.calls.at(-1)?.[0]('p1'))
    await act(async () => void vi.advanceTimersByTime(250))
    vi.useRealTimers()
    await settle()
    expect(shown()).toContain('别处加的')
    await act(async () => void (await cmd.current?.save()))
    await settle()
    expect(api.fs.write.mock.calls).toEqual([['doc.md', elsewhere.replace('第一段。', '改过的第一段。'), 7, 'p1']])
  })

  it('验证镜像里的 md 存不回去,双击不开框,也没有「编辑模式」', async () => {
    const cmd = await mount(false)
    await viaCard(cmd, 'doc.md')
    expect(shown()).toContain('第一段。')
    act(() => void host.querySelector('.editor__mdview p')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(box()).toBeNull()
    expect(host.querySelector('[aria-label="编辑模式"]')).toBeNull()
  })

  it('⌃X ⌃W 问路径之前就拿到了这份文件:写出去的仍是框里的字', async () => {
    const cmd = await mountBox(false)
    const doc = cmd.current?.doc()
    const bar = document.createElement('button')
    bar.setAttribute('data-layer-transparent', '')
    host.appendChild(bar)
    await act(async () => bar.focus())
    await settle()
    expect(doc?.text).toBe(DRAFT)
  })

  it('整块面板被卸掉:存回去再走', async () => {
    await mountBox(false)
    await act(async () => root.render(null))
    expect(api.fs.write.mock.calls).toEqual([['doc.md', DRAFT, 1, 'p1']])
  })
})

describe('自动保存之后磁盘重读那一跳,不许冲掉刚打的字', () => {
  /** 打开 a.ts、存过一次,读盘那一问已经发出去、还没回来。给回「让它回来」。 */
  async function reading(): Promise<() => void> {
    const cmd = await mountDirty(false)
    await act(async () => void (await cmd.current?.save()))
    await settle()
    let land = (): void => {}
    api.fs.read.mockImplementationOnce(() => new Promise((ok) => (land = () => ok({ ...textFile(MY_EDIT), mtime: 2 }))))
    vi.useFakeTimers()
    act(() => api.fs.onChanged.mock.calls.at(-1)?.[0]('p1'))
    await act(async () => void vi.advanceTimersByTime(250))
    vi.useRealTimers()
    expect(api.fs.read, '前提:真去读了一遍').toHaveBeenCalledTimes(1)
    return () => land()
  }

  it('★ 字刚打进去、还没画出来,读盘的结果就到了', async () => {
    const land = await reading()
    await act(async () => {
      fake.type(MY_EDIT + 'x')
      land()
    })
    await settle()
    expect(fake.current()?.value).toBe(MY_EDIT + 'x')
  })

  it('★ 读盘的结果先到,画出来之前又打了一个字', async () => {
    const land = await reading()
    await act(async () => {
      land()
      await Promise.resolve()
      await Promise.resolve()
      fake.type(MY_EDIT + 'x')
    })
    await settle()
    expect(fake.current()?.value).toBe(MY_EDIT + 'x')
  })

  it('★ 读回来的那份已经画完、还没往编辑器里写,这时打了一个字', async () => {
    const land = await reading()
    await act(async () => {
      fake.beforeEffect.run = () => fake.type(MY_EDIT + 'x')
      land()
    })
    await settle()
    expect(fake.beforeEffect.run, '前提:真插进去了').toBeNull()
    expect(fake.current()?.value).toBe(MY_EDIT + 'x')
  })
})

describe('B15 验证档下打开失败 —— 那句话要在验证档下看得见,换档不留过时的报错', () => {
  const MIRROR_GONE = '宿主镜像里没有它'
  const PROJECT_GONE = '本项目里不存在'

  it('工具卡指向一个镜像里已经没有的文件 ⇒ 验证档下当场报;切回文件档、再切回来都不再冒出来', async () => {
    const cmd = await mount(true)
    await act(async () => {
      cmd.current?.openVerify('', 'gone.txt')
    })
    await settle()
    expect(api.verify.read).toHaveBeenCalledWith('gone.txt', 'p1')
    expect(treeBtn('验证')?.classList.contains('is-active')).toBe(true)
    expect(treeAlerts().join('\n')).toContain(MIRROR_GONE)
    await act(async () => {
      treeBtn('文件')?.click()
    })
    await settle()
    // HEAD 上这一下才冒出那条报错 —— 说的是另一档里早先那一次。
    expect(host.textContent).not.toContain(MIRROR_GONE)
    await act(async () => {
      treeBtn('验证')?.click()
    })
    await settle()
    expect(host.textContent).not.toContain(MIRROR_GONE)
  })

  it('反过来:文件档下的报错照旧画在文件档,换到验证档不跟过去', async () => {
    const cmd = await mount(true)
    await act(async () => {
      cmd.current?.openFile('nope.ts')
    })
    await settle()
    expect(treeAlerts().join('\n')).toContain(PROJECT_GONE)
    await act(async () => {
      treeBtn('验证')?.click()
    })
    await settle()
    expect(host.textContent).toContain('宿主镜像 · 只读')
    expect(host.textContent).not.toContain(PROJECT_GONE)
  })

  it('横幅等着的时候换了档,再点「不保存」打开失败 ⇒ 报错落在眼前这一档,不是静默', async () => {
    const cmd = await mountDirty(false)
    await viaTree(cmd, 'gone.txt')
    expect(host.textContent).toContain('有未保存的改动')
    await act(async () => {
      treeBtn('文件')?.click()
    })
    await settle()
    await act(async () => {
      guardBtn('不保存')?.click()
    })
    await settle()
    expect(api.verify.read).toHaveBeenCalledWith('gone.txt', 'p1')
    expect(treeAlerts().join('\n')).toContain(MIRROR_GONE)
  })
})

/** 受控 input 要走原生 setter + input 事件,React 的 onChange 才接得到(直接赋 value 它看不见)。 */
function typeInto(input: HTMLInputElement, v: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, v)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
/**
 * 等到 `probe` 有东西为止。搜索框有一段 250ms 的防抖(SearchPanel 里那个 setTimeout),
 * 这里等的是**那一段**,不是在给一个会飘的断言加宽限 —— 上限只是让"永远等不到"变成一条红。
 */
async function waitFor(probe: () => unknown, what: string): Promise<void> {
  for (let i = 0; i < 40 && !probe(); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
  }
  expect(probe(), what).toBeTruthy()
}
const activeTab = (): string | null | undefined => host.querySelector('.editor__treemode-btn.is-active')?.textContent

describe('换档就清 不许把搜索档 / Git 档里打不开的那句话吞掉', () => {
  // 第一版的样子:报错条只补进了验证档,「换档就清」却套在所有换档上 ⇒ 这两档里打不开的那句话
  // 当场看不见、一换档又被清掉 —— 比 HEAD 还糟(HEAD 上切回文件档至少还冒得出来)。
  const MIRROR_GONE = '宿主镜像里没有它'

  it('搜索档里点一条命中、文件已经不在 ⇒ 那句话当场画在搜索档;换到文件档不跟过去', async () => {
    await mount(true)
    await act(async () => {
      treeBtn('搜索')?.click()
    })
    await settle()
    const input = host.querySelector<HTMLInputElement>('.search .search__input')
    if (!input) throw new Error('搜索框没画出来')
    await act(async () => {
      typeInto(input, 'needle')
    })
    await waitFor(() => host.querySelector('.search__hit'), '搜索命中没画出来')
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.search__hit')?.click()
    })
    await settle()
    expect(api.fs.read).toHaveBeenCalledWith('deleted.ts', 'p1')
    expect(activeTab()).toBe('搜索')
    expect(treeAlerts().join('\n')).toContain('打不开「deleted.ts」')
    await act(async () => {
      treeBtn('文件')?.click()
    })
    await settle()
    expect(host.textContent).not.toContain('打不开「deleted.ts」')
  })

  it('横幅等着时换到「搜索」,再点「不保存」打开失败 ⇒ 那句话当场画在搜索档', async () => {
    const cmd = await mountDirty(false)
    await viaTree(cmd, 'gone.txt')
    expect(host.textContent).toContain('有未保存的改动')
    await act(async () => {
      treeBtn('搜索')?.click()
    })
    await settle()
    // 主区只在 Git 档才换成 GitPane —— 搜索档下横幅照样在,点得到。
    expect(guardBtn('不保存'), '搜索档下横幅还在').toBeTruthy()
    await act(async () => {
      guardBtn('不保存')?.click()
    })
    await settle()
    expect(api.verify.read).toHaveBeenCalledWith('gone.txt', 'p1')
    expect(activeTab()).toBe('搜索')
    expect(treeAlerts().join('\n')).toContain(MIRROR_GONE)
  })

  it('Git 档左列右键「在编辑器中打开」、文件已经不在 ⇒ 那句话当场画在 Git 档', async () => {
    gitRepo = true
    await mount(true)
    await act(async () => {
      treeBtn('Git')?.click()
    })
    await settle()
    const row = [...host.querySelectorAll<HTMLElement>('.editor__tree .gitfile')].find((e) =>
      (e.getAttribute('aria-label') ?? '').startsWith('moved.ts')
    )
    if (!row) throw new Error('改动列表里没画出 moved.ts')
    await act(async () => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
    })
    await settle()
    // 菜单走 PopoverPortal,挂在 body 上、不在 host 里。
    const item = [...document.querySelectorAll<HTMLButtonElement>('.gitmenu__item')].find((b) =>
      (b.textContent ?? '').includes('在编辑器中打开')
    )
    if (!item) throw new Error('右键菜单里没有「在编辑器中打开」')
    await act(async () => {
      item.click()
    })
    await settle()
    expect(activeTab()).toBe('Git')
    expect(treeAlerts().join('\n')).toContain('打不开「moved.ts」')
  })
})
