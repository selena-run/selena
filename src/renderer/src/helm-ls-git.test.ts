// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitStatusFile } from '../../shared/git'
import type { Branch, Change, LsGitDeps } from './helm-ls-git'
import type { AnyHelmSource } from './helm'

const said: string[] = []
vi.mock('./echo', () => ({ message: (s: string) => void said.push(s) }))
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn() },
  fs: { listAllFiles: async () => ['src/a.ts', 'src/b.ts', 'README.md'], indexStatus: async () => null }
}
const { branchRows, lsGit, mergeChanges, stageFilesSource } = await import('./helm-ls-git')
const { assertSource } = await import('./emacs/helm')

const st = (path: string, status: GitStatusFile['status'], staged = false, more: Partial<GitStatusFile> = {}): GitStatusFile => ({
  path,
  status,
  staged,
  ...more
})

describe('mergeChanges', () => {
  it('同一个文件的两条并成一行,说得出一半暂存了;状态认工作区那条', () => {
    const { rows } = mergeChanges([st('a.ts', 'A', true), st('a.ts', 'M')], '')
    expect(rows).toEqual([expect.objectContaining({ path: 'a.ts', status: 'M', staged: true, unstaged: true, gone: false })])
  })
  it('暂存了删除、又重新写了一份:盘上有它,打得开', () => {
    expect(mergeChanges([st('a.ts', 'D', true), st('a.ts', 'U')], '').rows[0].gone).toBe(false)
    expect(mergeChanges([st('a.ts', 'D', true)], '').rows[0].gone).toBe(true)
  })
  it('项目是仓库的子目录:路径换成从项目根写起的,外面的数出来不列', () => {
    const { rows, outside } = mergeChanges([st('web/src/a.ts', 'M'), st('api/x.go', 'M'), st('api/x.go', 'M', true)], 'web/')
    expect(rows.map((r) => [r.path, r.rel])).toEqual([['web/src/a.ts', 'src/a.ts']])
    expect(outside).toBe(1)
  })
})

it('branchRows:当前那条最前;本地已经有同名的远程分支不再列一遍', () => {
  const rows = branchRows({ current: 'dev', branches: ['a', 'dev'], remotes: ['origin/dev', 'origin/feat/x'] })
  expect(rows.map((b) => [b.name, b.current, b.remote])).toEqual([
    ['dev', true, false],
    ['a', false, false],
    ['origin/feat/x', false, true]
  ])
})

const OK = { ok: true, error: '' }
type Any = ReturnType<typeof vi.fn>
function make(over: { files?: GitStatusFile[]; isRepo?: boolean; opened?: LsGitDeps['opened']; yes?: boolean } = {}): {
  src: (id: string) => AnyHelmSource
  all: AnyHelmSource[]
  git: Record<string, Any>
  deps: LsGitDeps & { open: Any; openDir: Any; ask: Any }
} {
  const git: Record<string, Any> = {
    status: vi.fn(async () => ({ isRepo: over.isRepo ?? true, prefix: '', files: over.files ?? [] })),
    branches: vi.fn(async () => ({ current: 'main', branches: ['main', 'dev'], remotes: ['origin/feat'] })),
    stashList: vi.fn(async () => ({ ok: true, error: '', entries: [{ index: 1, message: 'WIP on main', date: 0, hash: 'abcdef0123456' }] }))
  }
  for (const k of ['checkout', 'checkoutRemote', 'createBranch', 'stage', 'unstage', 'discard', 'stashPush', 'stashApply', 'stashPop', 'stashDrop'])
    git[k] = vi.fn(async () => OK)
  const deps = {
    open: vi.fn(),
    openDir: vi.fn(),
    attach: vi.fn(),
    ask: vi.fn(async () => over.yes ?? true),
    git: git as unknown as LsGitDeps['git'],
    opened: over.opened ?? [],
    recent: ['README.md']
  }
  const { sources, load } = lsGit('p', deps)
  load()
  return { src: (id) => sources.find((s) => s.id === id)!, all: sources, git, deps }
}
const run = async (s: AnyHelmSource, key: string, picks: unknown[]): Promise<void> => {
  await s.actions.find((a) => a.key === key)!.run(picks)
}
beforeEach(() => void (said.length = 0))

describe('六段', () => {
  it('次序照 helm-ls-git,id 不重,每段的动作串立得住', async () => {
    const { all } = make()
    expect(all.map((s) => s.title)).toEqual(['改动的文件', '分支', '已打开的', '文件', '放一边的改动', '新建分支'])
    expect(new Set(all.map((s) => s.id)).size).toBe(6)
    for (const s of all) expect(() => assertSource(s)).not.toThrow()
  })
  it('不是 git 仓库:说一句,git 那几段空着,文件照列', async () => {
    const { src } = make({ isRepo: false })
    expect(await src('ls-git-status').candidates('')).toEqual([])
    expect(await src('ls-git-branches').candidates('')).toEqual([])
    expect(await src('ls-git-new-branch').candidates('x')).toEqual([])
    expect(await src('file').candidates('read')).toEqual(['README.md'])
    expect(said).toEqual(['这个项目不是 git 仓库,只列文件'])
  })
  it('git 那一趟抛了:说出原因,不是一直转圈', async () => {
    const { src, git } = make()
    git.status.mockRejectedValueOnce(new Error('炸了'))
    const again = lsGit('p', { ...make().deps, git: git as unknown as LsGitDeps['git'] })
    again.load()
    expect(await again.sources[0].candidates('')).toEqual([])
    expect(said.at(-1)).toBe('读不到 git 状态:炸了')
    expect(src('ls-git-status')).toBeTruthy()
  })
})

describe('改动的文件', () => {
  const rows = async (files: GitStatusFile[], yes?: boolean): Promise<ReturnType<typeof make> & { s: AnyHelmSource; cs: Change[] }> => {
    const m = make({ files, yes })
    const s = m.src('ls-git-status')
    return { ...m, s, cs: [...(await s.candidates(''))] as Change[] }
  }
  it('回车打开;整个新目录去文件树里摊开;删掉的说打不开', async () => {
    const { s, cs, deps } = await rows([st('src/a.ts', 'M'), st('new/', 'U', false, { isDir: true }), st('gone.ts', 'D')])
    await s.actions[0].run(cs)
    expect(deps.open.mock.calls).toEqual([['src/a.ts']])
    expect(deps.openDir.mock.calls).toEqual([['new']])
    expect(said).toEqual(['gone.ts 已经删掉了,打不开'])
  })
  it('暂存 / 取消暂存只动够得着的那几条', async () => {
    const { s, cs, git } = await rows([st('a', 'M'), st('b', 'R', true, { renamedFrom: 'old' })])
    await run(s, 'g', cs)
    await run(s, 'u', cs)
    expect(git.stage.mock.calls).toEqual([['a', 'p']])
    expect(git.unstage.mock.calls).toEqual([['b', 'old', 'p']])
  })
  it('放弃改动先问:不答应就一条都不动', async () => {
    const no = await rows([st('a', 'M')], false)
    await run(no.s, 'k', no.cs)
    expect(no.git.discard).not.toHaveBeenCalled()
    const yes = await rows([st('a', 'M'), st('b', 'M', true)])
    await run(yes.s, 'k', yes.cs)
    // b 全暂存了,git 那边放弃的是「和暂存区不一样」的部分 —— 对它没有动作可做。
    expect(yes.git.discard.mock.calls).toEqual([['a', 'p']])
  })
  it('放弃新的:说清楚是删掉;一行其实是整个文件夹的也说出来', async () => {
    const m = await rows([st('a', 'U'), st('new/', 'U', false, { isDir: true })])
    await run(m.s, 'k', m.cs)
    expect(m.deps.ask.mock.calls[0][2]).toEqual(['a(新文件,放弃就是删掉)', 'new(整个新文件夹,放弃就是连里面的全删掉)'])
  })
})

describe('问暂存哪些文件(经典改动列表的 git-stage-files)', () => {
  it('打字按路径筛;行上说得出是哪一种改动;回车就是暂存,标了几个一次全给', async () => {
    const stage = vi.fn()
    const s = stageFilesSource([st('src/a.ts', 'M'), st('lib/b.ts', 'U'), st('docs/', 'U', false, { isDir: true })], stage)
    expect(() => assertSource(s)).not.toThrow()
    const all = await s.candidates('')
    expect(all.map((f) => f.path)).toEqual(['src/a.ts', 'lib/b.ts', 'docs/'])
    expect(all.map((f) => { const r = s.render(f, ''); return [r.main, r.meta, r.key, r.iconDir] })).toEqual([
      ['a.ts', 'src', '改动', false],
      ['b.ts', 'lib', '新文件', false],
      ['docs', '', '新文件', true]
    ])
    expect((await s.candidates('lib')).map((f) => f.path)).toEqual(['lib/b.ts'])
    expect(s.markable).not.toBe(false)
    await s.actions[0].run([all[0], all[1]])
    expect(stage).toHaveBeenCalledWith([all[0], all[1]])
  })
})

describe('分支', () => {
  const pick = async (m: ReturnType<typeof make>, name: string): Promise<{ s: AnyHelmSource; b: Branch }> => {
    const s = m.src('ls-git-branches')
    return { s, b: ((await s.candidates(name)) as Branch[]).find((x) => x.name === name)! }
  }
  it('没打字只摆本地的,远程的打了字才出来,抬头报得出还有几条', async () => {
    const s = make().src('ls-git-branches')
    expect(((await s.candidates('')) as Branch[]).map((b) => b.name)).toEqual(['main', 'dev'])
    expect(s.overflow).toBe(1)
    expect(((await s.candidates('feat')) as Branch[]).map((b) => b.name)).toEqual(['origin/feat'])
    expect(s.title).toBe('分支 · 现在在 main')
  })
  it('回车切过去;远程的走 checkoutRemote;当前那条只说一句', async () => {
    const m = make()
    const dev = await pick(m, 'dev')
    await dev.s.actions[0].run([dev.b])
    expect(m.git.checkout.mock.calls).toEqual([['dev', 'p']])
    const feat = await pick(m, 'origin/feat')
    await feat.s.actions[0].run([feat.b])
    expect(m.git.checkoutRemote.mock.calls).toEqual([['origin/feat', 'p']])
    const main = await pick(m, 'main')
    await main.s.actions[0].run([main.b])
    expect(m.git.checkout).toHaveBeenCalledTimes(1)
    expect(said).toEqual(['切到 dev', '切到 feat', '已经在 main 上了'])
  })
  const CONFLICT = { ok: false, error: 'error: Your local changes to the following files would be overwritten by checkout' }
  it('没提交的改动挡着:问一句,答应才放一边再切', async () => {
    const m = make()
    m.git.checkout.mockResolvedValueOnce(CONFLICT)
    const { s, b } = await pick(m, 'dev')
    await s.actions[0].run([b])
    expect(m.deps.ask).toHaveBeenCalledTimes(1)
    expect(m.git.stashPush).toHaveBeenCalledTimes(1)
    expect(m.git.checkout).toHaveBeenCalledTimes(2)
    expect(said.at(-1)).toMatch(/^切到 dev,.*放在一边/)
  })
  it('不答应:不放一边、不切', async () => {
    const m = make({ yes: false })
    m.git.checkout.mockResolvedValueOnce(CONFLICT)
    const { s, b } = await pick(m, 'dev')
    await s.actions[0].run([b])
    expect(m.git.stashPush).not.toHaveBeenCalled()
    expect(m.git.checkout).toHaveBeenCalledTimes(1)
  })
  it('放一边之后还是切不过去:别再问一遍,而且要说改动在哪儿', async () => {
    const m = make()
    m.git.checkout.mockResolvedValue(CONFLICT)
    const { s, b } = await pick(m, 'dev')
    await s.actions[0].run([b])
    expect(m.git.stashPush).toHaveBeenCalledTimes(1)
    expect(said.at(-1)).toContain('放在一边')
  })
})

describe('其余几段', () => {
  it('已打开的:回车切到那一枚,不是重新打开;没存的标出来', async () => {
    const show = vi.fn()
    const m = make({ opened: [{ path: 'src/a.ts', dirty: true, show }] })
    const s = m.src('ls-git-opened')
    expect(await s.candidates('')).toEqual(['src/a.ts'])
    expect(s.render('src/a.ts', '').key).toBe('没存')
    await s.actions[0].run(['src/a.ts'])
    expect(show).toHaveBeenCalledTimes(1)
    expect(m.deps.open).not.toHaveBeenCalled()
  })
  it('放一边的:取回带着那条自己的 sha;丢掉先问,丢完说得出怎么捞', async () => {
    const m = make()
    const s = m.src('ls-git-stashes')
    const [e] = await s.candidates('')
    await run(s, 'a', [e])
    await run(s, 'd', [e])
    expect(m.git.stashApply.mock.calls).toEqual([[1, 'abcdef0123456', 'p']])
    expect(m.git.stashDrop.mock.calls).toEqual([[1, 'abcdef0123456', 'p']])
    expect(said.at(-1)).toContain('git stash apply abcdef0123')
  })
  it('新建分支:空着、带空格、已经有的都不给这一行', async () => {
    const m = make()
    const s = m.src('ls-git-new-branch')
    for (const q of ['', 'a b', 'dev']) expect(await s.candidates(q)).toEqual([])
    expect(await s.candidates(' feat/y ')).toEqual(['feat/y'])
    await s.actions[0].run(['feat/y'])
    expect(m.git.createBranch.mock.calls).toEqual([['feat/y', { checkout: true }, 'p']])
  })
})
