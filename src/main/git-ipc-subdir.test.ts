// 项目是仓库**子目录**(monorepo 里把 `<repo>/pkg/web` 当项目打开)—— B2 / B9 / B16 的「第二格」。
//
// git-ipc.test.ts 的仓库全部拿**仓库根**当项目目录,于是「项目目录 == 仓库根」这个前提从来没被
// 拆开过:整文件通道(stage / unstage / 丢弃 / untrack / reset-file / file-log …)用项目目录当 cwd,
// 而 magit 和经典面板递过来的路径是**仓库根相对**的(porcelain 的原样)。两层各有一个同名文件时,
// 丢弃会打到另一份上 —— 未提交的改动就此没了,而且那条路没有备份。
//
// 这里钉的是**约定**(见 git-ipc/shared.ts 的 withRepoDir):git 通道的路径参数一律仓库根相对,
// cwd 一律仓库根。每一条都用**两层同名**的文件:断言打到的是对的那份,另一份原样不动。
// 「项目目录 == 仓库根」的对照组留在最后,同一批动作在那儿必须照旧。
//
// ⚠️ 全是**真 git + 真 handler**,只替身 projects(项目 id → 目录)与 electron(ipcMain)——
//    被测的那一层(cwd 怎么定、路径怎么解析)一行都没 mock。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type {
  GitCommitFileDiff,
  GitFileDiff,
  GitLogResult,
  GitOpResult,
  GitRepoStatus,
  GitResetFileResult
} from '../shared/git'
import type { GitRepoState, UntrackedListResult } from '../shared/git-state'

/** 仓库根(本机真目录)。 */
let repo = ''
/** 子目录项目 `<repo>/pkg/web`。 */
let web = ''
/**
 * 「远程项目」那一格:项目目录写成**执行节点上的路径**(`base` 开头,这台机器上不存在),
 * 节点那一侧由下面 remote-fs 的替身把它映射回本机的 `repo`。这样任何一条**漏判成本机**的
 * git 都会在不存在的 cwd 上 ENOENT,而不是碰巧在本机跑通。
 */
let remote: { id: string; base: string } | null = null
const remoteProjectDir = (): string => (remote ? `${remote.base}/pkg/web` : '')

/** 经过符号链接登记的子目录项目(`<tmp>/link → repo`,项目目录写成 `<tmp>/link/pkg/web`)。 */
let linkedWeb = ''
const DIRS: Record<string, () => string> = {
  pS: () => web, // 子目录项目
  pR: () => repo, // 对照组:项目目录 == 仓库根
  pX: () => remoteProjectDir(), // 远程的子目录项目
  pL: () => linkedWeb // 符号链接下的子目录项目
}
const dirFor = (id: unknown): string | null => (typeof id === 'string' && DIRS[id]?.()) || null
/** 前缀匹配**项目目录**,和 projects.ts 的 remoteTargetForPath 同一个判据。 */
const remoteFor = (abs: string): string | null => {
  const d = remoteProjectDir()
  return remote && d && (abs === d || abs.startsWith(`${d}/`)) ? remote.id : null
}
vi.mock('./projects', () => ({
  addFolderProject: (dir: string) => ({ id: 'oTest', name: 'x', kind: 'opened' as const, dir }),
  currentProjectDir: () => web,
  currentProjectId: () => 'pS',
  dirForProject: (id: string) => dirFor(id),
  dirForRequest: (id?: unknown) => dirFor(id),
  idForRequest: (id?: unknown) => (dirFor(id) ? (id as string) : ''),
  remoteHarnessForPath: (abs: string) => remoteFor(abs),
  isRemoteProjectPath: (abs: string) => remoteFor(abs) !== null
}))

/** 发到「执行节点」的每一条 RPC —— 远程那一格断言「真的走了节点、cwd 是那边的仓库根」。 */
const RPC: Array<{ id: string; op: string; cwd?: string }> = []
const toLocal = (p: string): string => (remote && p.startsWith(remote.base) ? repo + p.slice(remote.base.length) : p)
const toRemote = (s: string): string => (remote ? s.split(repo).join(remote.base) : s)
vi.mock('./harness/remote-fs', () => ({
  // 节点那侧 `git.run` 的替身:在映射回来的本机目录里真跑 git,输出里的本机路径再换回节点写法。
  remoteFs: async (
    id: string,
    req: { op: string; cwd?: string; argv?: string[]; stdin?: string; env?: Record<string, string> }
  ): Promise<unknown> => {
    RPC.push({ id, op: req.op, ...(req.cwd === undefined ? {} : { cwd: req.cwd }) })
    if (req.op === 'git.run') {
      const r = spawnSync('git', req.argv ?? [], {
        cwd: toLocal(req.cwd ?? ''),
        input: req.stdin ?? '',
        env: { ...process.env, ...(req.env ?? {}) },
        encoding: 'utf8'
      })
      return {
        code: r.error ? null : r.status,
        signal: r.signal,
        stdout: toRemote(r.stdout ?? ''),
        stderr: r.error ? String(r.error) : (r.stderr ?? ''),
        timedOut: false,
        bufferOverflow: false
      }
    }
    if (req.op === 'git.sequencer') return { kind: 'none' }
    return null
  }
}))

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
const userDataDir = mkdtempSync(join(tmpdir(), 'selena-git-subdir-userdata-'))
vi.mock('electron', () => ({
  app: { on: () => {}, getPath: (n: string) => (n === 'userData' ? userDataDir : tmpdir()) },
  ipcMain: { handle: (ch: string, cb: Handler) => handlers.set(ch, cb), on: (ch: string, cb: Handler) => handlers.set(ch, cb) }
}))

import { registerGitHandlers } from './git-ipc'

registerGitHandlers()
const call = <T>(ch: string, ...args: unknown[]): Promise<T> => {
  const h = handlers.get(ch)
  if (!h) throw new Error(`没注册 ${ch}`)
  return Promise.resolve(h(null, ...args) as T)
}
const g = (...args: string[]): string => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString()
/** 读仓库根相对的一个文件;不在了回 null。 */
const rd = (rel: string): string | null => (existsSync(join(repo, rel)) ? readFileSync(join(repo, rel), 'utf8') : null)
const put = (rel: string, text: string): void => writeFileSync(join(repo, rel), text, 'utf8')
const cached = (): string[] => g('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort()
const tracked = (rel: string): boolean => g('ls-files', '--', rel).trim() !== ''

let c1 = ''
let c2 = ''
beforeEach(() => {
  // realpath:git 的 --show-toplevel 给的是解析过符号链接的路径(mac 的 /var → /private/var)。
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'selena-git-subdir-')))
  web = join(repo, 'pkg', 'web')
  remote = null
  RPC.length = 0
  mkdirSync(web, { recursive: true })
  g('init', '-q')
  g('checkout', '-q', '-b', 'main')
  g('config', 'user.email', 'test@example.com')
  g('config', 'user.name', 'Test')
  g('config', 'commit.gpgsign', 'false')
  put('README.md', 'root-base\n')
  put('top.txt', 'top-base\n')
  put('pkg/web/README.md', 'web-base\n')
  put('pkg/web/main.ts', 'main-base\n')
  g('add', '-A')
  g('commit', '-qm', 'c1')
  // 第二条只动子目录那份 README —— 两份的历史条数因此不同(根 1 条、子目录 2 条),
  // file-log 解析错基准时数出来的数会对不上。
  put('pkg/web/README.md', 'web-v2\n')
  g('commit', '-qam', 'c2')
  c1 = g('rev-parse', 'HEAD~1').trim()
  c2 = g('rev-parse', 'HEAD').trim()
})
afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

describe('项目是仓库子目录(pkg/web),两层各有一个同名 README.md', () => {
  it('status 带回项目目录在仓库里的前缀;改动路径照旧是仓库根相对', async () => {
    put('pkg/web/main.ts', 'main-EDIT\n')
    const s = await call<GitRepoStatus>('git:status', 'pS')
    expect(s.isRepo).toBe(true)
    expect(s.prefix).toBe('pkg/web/')
    expect(s.files).toContainEqual({ path: 'pkg/web/main.ts', status: 'M', staged: false })
  })

  it('丢弃 README.md:复原的是仓库根那份,子目录那份没提交的改动原样不动', async () => {
    put('README.md', 'root-EDIT\n')
    put('pkg/web/README.md', 'web-PRECIOUS\n')
    const r = await call<GitOpResult>('git:discard', 'README.md', 'pS')
    expect(r.ok).toBe(true)
    expect(rd('README.md')).toBe('root-base\n')
    expect(rd('pkg/web/README.md')).toBe('web-PRECIOUS\n')
  })

  it('丢弃未跟踪的 scratch.txt(clean):删的是仓库根那份,子目录那份还在', async () => {
    put('scratch.txt', 'root-scratch\n')
    put('pkg/web/scratch.txt', 'web-scratch-PRECIOUS\n')
    const r = await call<GitOpResult>('git:discard', 'scratch.txt', 'pS')
    expect(r.ok).toBe(true)
    expect(rd('scratch.txt')).toBeNull()
    expect(rd('pkg/web/scratch.txt')).toBe('web-scratch-PRECIOUS\n')
  })

  it('丢弃 pkg/web/main.ts:真的复原了(不是报成功却什么都没做)', async () => {
    put('pkg/web/main.ts', 'main-EDIT\n')
    const r = await call<GitOpResult>('git:discard', 'pkg/web/main.ts', 'pS')
    expect(r.ok).toBe(true)
    expect(rd('pkg/web/main.ts')).toBe('main-base\n')
  })

  it('暂存:pkg/web/main.ts 能进索引;暂存 README.md 进去的只有仓库根那份', async () => {
    put('pkg/web/main.ts', 'main-EDIT\n')
    put('README.md', 'root-EDIT\n')
    put('pkg/web/README.md', 'web-EDIT\n')
    expect((await call<GitOpResult>('git:stage', 'pkg/web/main.ts', 'pS')).ok).toBe(true)
    expect((await call<GitOpResult>('git:stage', 'README.md', 'pS')).ok).toBe(true)
    expect(cached()).toEqual(['README.md', 'pkg/web/main.ts'])
  })

  it('移出暂存区:pkg/web/main.ts 真的移出来了;README.md 只移根那份', async () => {
    put('pkg/web/main.ts', 'main-EDIT\n')
    put('README.md', 'root-EDIT\n')
    put('pkg/web/README.md', 'web-EDIT\n')
    g('add', '-A')
    expect((await call<GitOpResult>('git:unstage', 'pkg/web/main.ts', undefined, 'pS')).ok).toBe(true)
    expect((await call<GitOpResult>('git:unstage', 'README.md', undefined, 'pS')).ok).toBe(true)
    expect(cached()).toEqual(['pkg/web/README.md'])
  })

  it('全部移出暂存区:项目目录之外的(仓库根上的 top.txt)也一起移出', async () => {
    put('top.txt', 'top-EDIT\n')
    put('pkg/web/main.ts', 'main-EDIT\n')
    g('add', '-A')
    expect(cached()).toEqual(['pkg/web/main.ts', 'top.txt'])
    expect((await call<GitOpResult>('git:unstage-all', 'pS')).ok).toBe(true)
    expect(cached()).toEqual([])
  })

  it('不再跟踪:pkg/web/main.ts 能取消跟踪、盘上留着;README.md 只动仓库根那份', async () => {
    expect((await call<GitOpResult>('git:untrack', 'pkg/web/main.ts', 'pS')).ok).toBe(true)
    expect(tracked('pkg/web/main.ts')).toBe(false)
    expect(rd('pkg/web/main.ts')).toBe('main-base\n')
    expect((await call<GitOpResult>('git:untrack', 'README.md', 'pS')).ok).toBe(true)
    expect(tracked('README.md')).toBe(false)
    expect(tracked('pkg/web/README.md')).toBe(true)
  })

  it('reset-file:pkg/web/README.md 倒回 c1;仓库根那份不动', async () => {
    const r = await call<GitResetFileResult>('git:reset-file', 'pkg/web/README.md', c1, { confirmDestructive: true }, 'pS')
    expect(r.ok).toBe(true)
    expect(rd('pkg/web/README.md')).toBe('web-base\n')
    expect(rd('README.md')).toBe('root-base\n')
  })

  it('reset-file README.md:「那时有没有」「脏不脏」「倒回」三步看的是同一份(仓库根那份)', async () => {
    put('README.md', 'root-EDIT\n')
    put('pkg/web/README.md', 'web-PRECIOUS\n')
    const r = await call<GitResetFileResult>('git:reset-file', 'README.md', 'HEAD', { confirmDestructive: true }, 'pS')
    expect(r.ok).toBe(true)
    // 根那份脏 ⇒ 先留了备份(stash 那一支),而不是按「干净」走 head 那一支。
    expect(r.undo?.kind).toBe('stash')
    expect(rd('README.md')).toBe('root-base\n')
    expect(rd('pkg/web/README.md')).toBe('web-PRECIOUS\n')
  })

  it('file-diff:两份 README 各拿各的 HEAD 版本', async () => {
    const root = await call<GitFileDiff>('git:file-diff', 'README.md', 'pS')
    const sub = await call<GitFileDiff>('git:file-diff', 'pkg/web/README.md', 'pS')
    expect(root).toMatchObject({ isRepo: true, tracked: true, head: 'root-base\n' })
    expect(sub).toMatchObject({ isRepo: true, tracked: true, head: 'web-v2\n' })
  })

  it('file-log:按仓库根相对路径数提交 —— 根 README 1 条,pkg/web/README.md 2 条', async () => {
    const root = await call<GitLogResult>('git:file-log', 'README.md', 0, 50, 'pS')
    const sub = await call<GitLogResult>('git:file-log', 'pkg/web/README.md', 0, 50, 'pS')
    expect(root.error ?? '').toBe('')
    expect(root.commits.map((c) => c.hash)).toEqual([c1])
    expect(sub.commits.map((c) => c.hash)).toEqual([c2, c1])
  })

  it('commit-file-diff:pkg/web/README.md 在 c2 前后两版', async () => {
    const d = await call<GitCommitFileDiff>('git:commit-file-diff', c2, 'pkg/web/README.md', undefined, 'pS')
    expect(d).toMatchObject({ ok: true, before: 'web-base\n', after: 'web-v2\n' })
  })

  it('untracked-list:前缀和回来的路径都是仓库根相对(和 repo-state 的 files 同一套)', async () => {
    mkdirSync(join(web, 'newdir'))
    put('pkg/web/newdir/a.txt', 'a\n')
    const r = await call<UntrackedListResult>('git:untracked-list', 'pkg/web/newdir/', 50, 'pS')
    expect(r.paths).toEqual(['pkg/web/newdir/a.txt'])
  })

  // 编辑器那一侧拿到的是**项目相对**路径(文件树、打开的文件)。按约定它要先拼上 status 的
  // prefix 再进通道 —— 这条钉的是"编辑器自己的文件历史"在子目录项目里照常能用(它今天传项目
  // 相对路径恰好是对的,只改 cwd 不改调用方的话它会坏)。
  // magit 的 RET 拿 GitRepoState.prefix 把仓库根相对的状态行换算成项目相对路径再交给编辑器
  // (2026-11-07 复核补的那一处);这里钉主进程那一半:前缀和 status 的同一个值,files 照旧仓库根相对。
  it('repo-state 带回 prefix(magit 访问文件靠它换算);files 照旧是仓库根相对', async () => {
    put('README.md', 'root-EDIT\n')
    put('pkg/web/main.ts', 'main-EDIT\n')
    const s = await call<GitRepoState>('git:repo-state', 'pS')
    expect(s.isRepo).toBe(true)
    expect(s.prefix).toBe('pkg/web/')
    expect(s.root).toBe(repo)
    expect(s.files.map((f) => f.path).sort()).toEqual(['README.md', 'pkg/web/main.ts'])
  })

  // 为什么不在渲染层拿 root / projectDir 两个字符串相减:root 是 realpath,项目目录可能是经过
  // 符号链接登记的那条(mac 的 /tmp → /private/tmp),两者前缀对不上。git 按 cwd 算的前缀不受影响。
  it('项目目录经过符号链接登记:root 和 projectDir 字面前缀对不上,prefix 照样是 pkg/web/', async () => {
    const linkParent = mkdtempSync(join(tmpdir(), 'selena-git-subdir-link-'))
    try {
      symlinkSync(repo, join(linkParent, 'link'))
      linkedWeb = join(linkParent, 'link', 'pkg', 'web')
      const s = await call<GitRepoState>('git:repo-state', 'pL')
      expect(s.projectDir.startsWith(`${s.root}/`)).toBe(false) // 字符串相减这条路确实走不通
      expect(s.prefix).toBe('pkg/web/')
    } finally {
      linkedWeb = ''
      rmSync(linkParent, { recursive: true, force: true })
    }
  })

  it('编辑器那条路:项目相对路径 + status.prefix 再问 file-log / file-diff', async () => {
    const { prefix } = await call<GitRepoStatus>('git:status', 'pS')
    const log = await call<GitLogResult>('git:file-log', `${prefix}README.md`, 0, 50, 'pS')
    expect(log.commits.map((c) => c.hash)).toEqual([c2, c1])
    const main = await call<GitLogResult>('git:file-log', `${prefix}main.ts`, 0, 50, 'pS')
    expect(main.commits.map((c) => c.hash)).toEqual([c1])
    const d = await call<GitFileDiff>('git:file-diff', `${prefix}README.md`, 'pS')
    expect(d).toMatchObject({ tracked: true, head: 'web-v2\n' })
  })
})

describe('对照组:项目目录就是仓库根', () => {
  it('status 的前缀是空串', async () => {
    expect((await call<GitRepoStatus>('git:status', 'pR')).prefix).toBe('')
  })

  it('repo-state 的前缀也是空串', async () => {
    const s = await call<GitRepoState>('git:repo-state', 'pR')
    expect(s.isRepo).toBe(true)
    expect(s.prefix).toBe('')
  })

  it('丢弃 / clean 照旧打到仓库根那份', async () => {
    put('README.md', 'root-EDIT\n')
    put('pkg/web/README.md', 'web-PRECIOUS\n')
    put('scratch.txt', 'root-scratch\n')
    put('pkg/web/scratch.txt', 'web-scratch-PRECIOUS\n')
    expect((await call<GitOpResult>('git:discard', 'README.md', 'pR')).ok).toBe(true)
    expect((await call<GitOpResult>('git:discard', 'scratch.txt', 'pR')).ok).toBe(true)
    expect(rd('README.md')).toBe('root-base\n')
    expect(rd('pkg/web/README.md')).toBe('web-PRECIOUS\n')
    expect(rd('scratch.txt')).toBeNull()
    expect(rd('pkg/web/scratch.txt')).toBe('web-scratch-PRECIOUS\n')
  })

  it('暂存 / 全部移出 / file-log / untracked-list 照旧', async () => {
    put('pkg/web/main.ts', 'main-EDIT\n')
    put('top.txt', 'top-EDIT\n')
    expect((await call<GitOpResult>('git:stage', 'pkg/web/main.ts', 'pR')).ok).toBe(true)
    expect((await call<GitOpResult>('git:stage', 'top.txt', 'pR')).ok).toBe(true)
    expect(cached()).toEqual(['pkg/web/main.ts', 'top.txt'])
    expect((await call<GitOpResult>('git:unstage-all', 'pR')).ok).toBe(true)
    expect(cached()).toEqual([])
    const sub = await call<GitLogResult>('git:file-log', 'pkg/web/README.md', 0, 50, 'pR')
    expect(sub.commits.map((c) => c.hash)).toEqual([c2, c1])
    mkdirSync(join(web, 'newdir'))
    put('pkg/web/newdir/a.txt', 'a\n')
    const u = await call<UntrackedListResult>('git:untracked-list', 'pkg/web/newdir/', 50, 'pR')
    expect(u.paths).toEqual(['pkg/web/newdir/a.txt'])
  })
})

// §8.2 / H7:远程项目的 git 走执行节点,判据是「cwd 落在哪个远程项目目录下」(前缀匹配)。
// cwd 换成仓库根之后,子目录项目的仓库根在**项目目录之外** —— 光靠那条前缀判据它会被判成本机,
// 在这台机器上 ENOENT。这一格钉的是:同一套 handler、同一个约定,远程那条路照样走节点。
describe('远程的子目录项目:整文件通道照样走执行节点,cwd 是节点上的仓库根', () => {
  it('丢弃 README.md 打到节点上仓库根那份,status 的前缀照常', async () => {
    remote = { id: 'h1', base: `/selena-remote-${process.pid}-${Date.now()}/repo` }
    put('README.md', 'root-EDIT\n')
    put('pkg/web/README.md', 'web-PRECIOUS\n')
    const r = await call<GitOpResult>('git:discard', 'README.md', 'pX')
    expect(r.error).toBe('')
    expect(r.ok).toBe(true)
    expect(rd('README.md')).toBe('root-base\n')
    expect(rd('pkg/web/README.md')).toBe('web-PRECIOUS\n')
    const runs = RPC.filter((x) => x.op === 'git.run')
    expect(runs.length).toBeGreaterThan(0)
    expect(runs.every((x) => x.id === 'h1')).toBe(true)
    // 丢弃那条(checkout)的 cwd 是**节点上的**仓库根,不是本机路径,也不是项目目录。
    expect(runs.some((x) => x.cwd === remote?.base)).toBe(true)

    const s = await call<GitRepoStatus>('git:status', 'pX')
    expect(s.isRepo).toBe(true)
    expect(s.prefix).toBe('pkg/web/')
  })
})
