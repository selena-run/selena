/* eslint-disable max-lines -- 拆分计划见 设计文档 P3-5 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type {
  GitBranchList,
  GitCherryList,
  GitCommitDetail,
  GitCommitFileDiff,
  GitRefList,
  GitFileDiff,
  GitRepoStatus,
  GitLogResult,
  GitNetResult,
  GitOpResult,
  GitRangeDetail,
  GitRewriteResult,
  GitRemoteList,
  GitSequenceStart,
  GitStashEntry,
  GitStashList,
  GitSubmoduleList,
  GitTagList
} from '../shared/git'

// `repoDir` is the CURRENT project; `otherRepo` is a second registered project used by
// the scoping tests (a git panel is resident per project, so a commit must land in the
// repo its panel is showing, not in whichever project happens to be current).
let repoDir = ''
let otherRepo = ''
const PROJECTS: Record<string, () => string> = { pA: () => repoDir, pB: () => otherRepo }
/** 单条用例临时注册的项目(空仓库、worktree 之类)。用完必须 delete —— 留着会串到别的用例。 */
const EXTRA_PROJECTS: Record<string, string> = {}
const dirFor = (id: string): string | null => PROJECTS[id]?.() ?? EXTRA_PROJECTS[id] ?? null
/** `git:clone` 克完会来登记一个项目。这里只记下"它拿什么路径来登记过" —— 断言就靠这一格。 */
const ADDED: string[] = []
vi.mock('./projects', () => ({
  addFolderProject: (dir: string) => {
    ADDED.push(dir)
    return { id: 'oTest', name: 'cloned', kind: 'opened' as const, dir }
  },
  currentProjectDir: () => repoDir,
  currentProjectId: () => 'pA',
  dirForProject: (id: string) => dirFor(id),
  dirForRequest: (id?: unknown) => (typeof id === 'string' && id ? dirFor(id) : repoDir),
  idForRequest: (id?: unknown) => (typeof id === 'string' && id ? (dirFor(id) ? id : '') : 'pA'),
  // §8.2 / H7:`runOnce` 每条命令都要问一句「这个 cwd 属于哪个远程 harness」。这个文件里的仓库
  // 全是**真的建在本机临时目录**上的,所以一律 null(= 本机跑)—— 忠实,不是敷衍。
  remoteHarnessForPath: () => null,
  // B9:git-ipc 那两处是**闸**用途(只问"是不是远程",不问"是哪一台"),换成了只回是非的
  // 那一位。这里同样一律 false —— 理由和上面那句一模一样。
  isRemoteProjectPath: () => false
}))

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
/** `rebase -i` 那条会往 userData 里写它自己的 sequence editor(git-seq-editor.ts)。 */
const userDataDir = mkdtempSync(join(tmpdir(), 'selena-git-userdata-'))
vi.mock('electron', () => ({
  app: { on: () => {}, getPath: (n: string) => (n === 'userData' ? userDataDir : tmpdir()) },
  ipcMain: { handle: (ch: string, cb: Handler) => handlers.set(ch, cb), on: (ch: string, cb: Handler) => handlers.set(ch, cb) }
}))

import { classifyNet, gitEnv, netEnv, registerGitHandlers } from './git-ipc'
import { __resetGitProcForTest } from './git-proc-log'
import type { GitProcPage } from '../shared/git-proc'

registerGitHandlers()
const call = <T>(ch: string, ...args: unknown[]): Promise<T> => Promise.resolve(handlers.get(ch)!(null, ...args) as T)
const git = (...args: string[]): void => {
  execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' })
}
const status = () => call<GitRepoStatus>('git:status')

beforeEach(() => {
  repoDir = mkdtempSync(join(tmpdir(), 'selena-git-'))
  git('init')
  git('checkout', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(repoDir, 'README.md'), '# hi\n', 'utf8')
  git('add', 'README.md')
  git('commit', '-m', 'init')
})
afterEach(() => {
  rmSync(repoDir, { recursive: true, force: true })
})

describe('git:status state machine (codifies the hand-verified M/A/D/U states)', () => {
  it('a fresh repo with one commit is a clean repo', async () => {
    const s = await status()
    expect(s.isRepo).toBe(true)
    expect(s.unborn).toBe(false)
    expect(s.files).toEqual([])
  })

  it('an untracked file shows as U (unstaged)', async () => {
    writeFileSync(join(repoDir, 'new.txt'), 'x', 'utf8')
    const s = await status()
    expect(s.files).toContainEqual(expect.objectContaining({ path: 'new.txt', status: 'U', staged: false }))
  })

  it('staging an untracked file flips it to A (staged)', async () => {
    writeFileSync(join(repoDir, 'new.txt'), 'x', 'utf8')
    const r = await call<GitOpResult>('git:stage', 'new.txt')
    expect(r.ok).toBe(true)
    const s = await status()
    expect(s.files).toContainEqual(expect.objectContaining({ path: 'new.txt', status: 'A', staged: true }))
  })

  it('a modified tracked file shows as M unstaged, then M staged after stage', async () => {
    writeFileSync(join(repoDir, 'README.md'), '# changed\n', 'utf8')
    expect((await status()).files).toContainEqual(expect.objectContaining({ path: 'README.md', status: 'M', staged: false }))
    await call<GitOpResult>('git:stage', 'README.md')
    expect((await status()).files).toContainEqual(expect.objectContaining({ path: 'README.md', status: 'M', staged: true }))
  })

  it('a deleted tracked file shows as D', async () => {
    unlinkSync(join(repoDir, 'README.md'))
    expect((await status()).files).toContainEqual(expect.objectContaining({ path: 'README.md', status: 'D' }))
  })

  // git 不带 -uall 时把「里面全都没跟踪」的文件夹折成一条 `dir/`。那一条不是文件 —— 对比视图
  // 读它必然 EISDIR,不标出来就是一个两边全白的 Monaco(2026-08-12 用户报的那个)。
  it('一个整个都没跟踪的文件夹折成带尾斜杠的一条,并标上 isDir', async () => {
    mkdirSync(join(repoDir, 'shots'))
    writeFileSync(join(repoDir, 'shots', 'a.txt'), 'x', 'utf8')
    writeFileSync(join(repoDir, 'shots', 'b.txt'), 'y', 'utf8')
    const files = (await status()).files
    expect(files).toContainEqual({ path: 'shots/', status: 'U', staged: false, isDir: true })
    // 普通的未跟踪**文件**不该被打上这个标记。
    writeFileSync(join(repoDir, 'loose.txt'), 'z', 'utf8')
    expect((await status()).files).toContainEqual({ path: 'loose.txt', status: 'U', staged: false })
  })
})

/**
 * `git:file-diff` 的 `blocked` —— 「拿不到内容」和「没有内容」必须分开报。
 *
 * ⚠️ 这几条钉的是一次**静默失效**:二进制文件两边都拿不到正文,界面上就是左右全白的对比,
 * 和"这文件没改动"一模一样。少了 blocked 这一格,代码不报错、测试也全绿。
 */
describe('git:file-diff 说得出「为什么比不了」', () => {
  const fileDiff = (p: string) => call<GitFileDiff>('git:file-diff', p)

  it('普通文本文件照常给出 HEAD 正文', async () => {
    writeFileSync(join(repoDir, 'README.md'), '# changed\n', 'utf8')
    expect(await fileDiff('README.md')).toMatchObject({ isRepo: true, tracked: true, head: '# hi\n', blocked: '' })
  })

  it('二进制文件(内容里有 NUL)报 blocked:binary,且不把乱码当正文送出去', async () => {
    writeFileSync(join(repoDir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x00]))
    git('add', 'logo.png')
    git('commit', '-m', 'add logo')
    const d = await fileDiff('logo.png')
    expect(d).toMatchObject({ isRepo: true, tracked: true, blocked: 'binary', headBytes: 8 })
    expect(d.head).toBe('')
  })

  it('超过对比上限的文件报 blocked:too-big,并带上字节数(提示里要说出"多大")', async () => {
    writeFileSync(join(repoDir, 'big.txt'), 'a'.repeat(3 * 1024 * 1024), 'utf8')
    git('add', 'big.txt')
    git('commit', '-m', 'add big')
    const d = await fileDiff('big.txt')
    expect(d).toMatchObject({ isRepo: true, tracked: true, blocked: 'too-big', head: '' })
    expect(d.headBytes).toBe(3 * 1024 * 1024)
  })

  it('未跟踪的文件仍然是 tracked:false(不是 blocked)—— 两件事,给的话不一样', async () => {
    writeFileSync(join(repoDir, 'new.txt'), 'x', 'utf8')
    expect(await fileDiff('new.txt')).toMatchObject({ isRepo: true, tracked: false, head: '', blocked: '' })
  })
})

describe('git:commit / discard / log', () => {
  it('commits the staged index and returns to a clean tree', async () => {
    writeFileSync(join(repoDir, 'new.txt'), 'x', 'utf8')
    await call<GitOpResult>('git:stage', 'new.txt')
    const r = await call<GitOpResult>('git:commit', 'add new', true)
    expect(r.ok).toBe(true)
    expect((await status()).files).toEqual([])
  })

  it('discard restores a modified tracked file', async () => {
    writeFileSync(join(repoDir, 'README.md'), '# tampered\n', 'utf8')
    const r = await call<GitOpResult>('git:discard', 'README.md')
    expect(r.ok).toBe(true)
    expect((await status()).files).toEqual([])
  })

  it('log returns commits newest-first', async () => {
    writeFileSync(join(repoDir, 'b.txt'), 'b', 'utf8')
    git('add', 'b.txt')
    git('commit', '-m', 'second')
    const log = await call<GitLogResult>('git:log', 0, 10)
    expect(log.commits.length).toBeGreaterThanOrEqual(2)
    expect(log.commits[0].subject).toBe('second')
  })

  it('a failed op surfaces ok:false (deleting an unmerged/nonexistent branch)', async () => {
    const r = await call<GitOpResult>('git:delete-branch', 'no-such-branch')
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
  })

  // ★ 纪律①「读不到 ≠ 没有」。旧实现里 `git log` 失败直接 `return { commits: [] }`,于是
  // 「命令挂了」和「一条都没有」在界面上一模一样。不带筛选的 log 几乎不会失败,所以这条
  // 现在看着多余 —— 等 `-S` / `--grep` / `--author` 进来,两者会天天撞(见 GitLogResult.error)。
  it('★ 刚 init 的空仓库:commits 为空但 error 也为空(是「真的没有」不是「读不到」)', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'selena-git-empty-'))
    try {
      execFileSync('git', ['init'], { cwd: bare, stdio: 'pipe' })
      execFileSync('git', ['checkout', '-b', 'main'], { cwd: bare, stdio: 'pipe' })
      EXTRA_PROJECTS['pEmpty'] = bare
      const log = await call<GitLogResult>('git:log', 0, 10, undefined, 'pEmpty')
      expect(log.isRepo).toBe(true)
      expect(log.commits).toEqual([])
      // 关键就是这一格:未出生的 HEAD 不是失败,不许借 error 这条路报出来
      expect(log.error ?? '').toBe('')
    } finally {
      delete EXTRA_PROJECTS['pEmpty']
      rmSync(bare, { recursive: true, force: true })
    }
  })
})

/**
 * `git:log` 的筛子(magit 的 `L`)。
 *
 * 自己起一个仓库:上面那个 describe 的 repoDir 被一堆用例接力改着,而这里要的是**已知的**
 * 作者、说明和分叉 —— 借别人的仓库验筛选,红了根本分不清是筛子坏了还是上一条用例多提交了一次。
 */
describe('git:log —— L 的筛子', () => {
  let dir = ''
  const g = (...a: string[]): void => {
    execFileSync('git', a, { cwd: dir, stdio: 'pipe' })
  }
  const commit = (msg: string, author: string, file: string): void => {
    writeFileSync(join(dir, file), `${msg}\n`, 'utf8')
    g('add', file)
    g('-c', `user.name=${author}`, '-c', `user.email=${author}@x.test`, 'commit', '-m', msg, '--author', `${author} <${author}@x.test>`)
  }
  const subjects = async (opts?: unknown): Promise<string[]> =>
    (await call<GitLogResult>('git:log', 0, 50, opts, 'pFilter')).commits.map((c) => c.subject)

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'selena-git-filter-'))
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' })
    // commit() 自带 -c user.*,但下面那次 merge 没有 —— 没有全局 git 身份的机器(CI runner)上
    // 会报 Committer identity unknown,整组 10 条全红。仓库级配一份,和本文件其它组一个做法。
    g('config', 'user.email', 'test@example.com')
    g('config', 'user.name', 'Test')
    commit('第一条', 'alice', 'a.txt')
    commit('修了个 BUG', 'bob', 'b.txt')
    // 一条侧枝 + 一次合并 —— --first-parent 和「只看当前分支」都要有分叉才验得出来。
    g('checkout', '-q', '-b', 'side')
    commit('侧枝上的活', 'carol', 'c.txt')
    g('checkout', '-q', 'main')
    g('merge', '--no-ff', '-m', '合进来', 'side')
    EXTRA_PROJECTS['pFilter'] = dir
  })
  afterEach(() => {
    delete EXTRA_PROJECTS['pFilter']
    rmSync(dir, { recursive: true, force: true })
  })

  // ★ 这条是全组的地基:任何一格的默认值漂了,经典面板那张关系图当场变形。
  it('★ 不传 opts = 从前那份行为(所有 ref,侧枝也在)', async () => {
    const s = await subjects()
    expect(s).toContain('侧枝上的活')
    expect(s).toContain('第一条')
  })

  it('author 只留那个人的', async () => {
    expect(await subjects({ author: 'bob' })).toEqual(['修了个 BUG'])
  })

  it('grep 只留说明匹配的', async () => {
    expect(await subjects({ grep: '侧枝' })).toEqual(['侧枝上的活'])
  })

  it('ignoreCase 管着 author / grep 那两条', async () => {
    expect(await subjects({ grep: 'bug' })).toEqual([])
    expect(await subjects({ grep: 'bug', ignoreCase: true })).toEqual(['修了个 BUG'])
  })

  // ★ --first-parent 不是"折叠显示":那些提交**真的不在**结果里。说成折叠的话,人会在
  //   一份缺了整条侧枝的历史上找一条提交,找不到就以为它没进主干。
  it('★ firstParent 之后侧枝那条真的不在结果里', async () => {
    const s = await subjects({ firstParent: true })
    expect(s).toContain('合进来')
    expect(s).not.toContain('侧枝上的活')
  })

  // ★ 这条钉的是上面那条**为什么**成立 —— 不是 --first-parent 一个人的功劳。
  //   它是"从每个起点只走第一父",而 `side` 这个 ref 自己就是一个起点:带着 --branches
  //   时侧枝照样整条列出来,开关等于没开。所以主进程在开了它的时候把 ref 集合收成只有 HEAD
  //   (git-ipc.ts 里 `refs` 那一行)。这里直接验那个后果:别的分支独有的提交也一起不在了。
  //   ⚠️ 哪天有人觉得"这两件事应该拆开"而把 refs 那行改回去,先看这条测试再动。
  it('★ firstParent 顺带只看 HEAD —— 侧枝的 ref 还在也照样不列', async () => {
    g('checkout', '-q', '-b', 'far')
    commit('只有 far 上有', 'erin', 'f.txt')
    g('checkout', '-q', 'main')
    expect(await subjects()).toContain('只有 far 上有')
    expect(await subjects({ firstParent: true })).not.toContain('只有 far 上有')
  })

  it('headOnly 只走 HEAD —— 别的分支独有的提交不在', async () => {
    g('checkout', '-q', '-b', 'lonely')
    commit('只有 lonely 上有', 'dave', 'd.txt')
    g('checkout', '-q', 'main')
    expect(await subjects()).toContain('只有 lonely 上有')
    expect(await subjects({ headOnly: true })).not.toContain('只有 lonely 上有')
  })

  // ★ 作者名里有空格是常态。safeRef 那把尺子(挡一切空白)套在这一格上的话,这条会退化成
  //   「筛出 0 条」—— 看着像"这个人没提交过",而不是"你的筛子被扔了"。
  it('★ 带空格的作者名筛得动(不能拿 safeRef 那把尺子量它)', async () => {
    commit('两个字的名字', 'Wen Biao', 'e.txt')
    expect(await subjects({ author: 'Wen Biao' })).toEqual(['两个字的名字'])
  })

  // 坏的那一格单独扔掉,别的照筛 —— 整个对象一起丢的话,一个打错的作者名会把同时开着的
  // grep 一起吞掉,而屏幕上只是少了几条提交。
  it('一格不合法只丢那一格', async () => {
    expect(await subjects({ author: 'bad\nname', grep: '侧枝' })).toEqual(['侧枝上的活'])
    expect(await subjects({ author: 42, grep: '侧枝' })).toEqual(['侧枝上的活'])
  })

  // ★ 纪律①:筛坏了(一段 git 不认的正则)要走 error,**不许**退化成空 commits。
  it('★ 坏正则报 error,而不是"一条都没有"', async () => {
    const r = await call<GitLogResult>('git:log', 0, 50, { grep: '[unclosed' }, 'pFilter')
    expect(r.isRepo).toBe(true)
    expect(r.commits).toEqual([])
    expect(r.error ?? '').not.toBe('')
  })
})

// magit 的 `$` —— 真正跑过的每一条 git。它挂在 git-run 那个唯一的咽喉上,所以这里验的是
// 「那条链真的接上了」,而不是环本身(环的行为在 git-proc-log.test.ts)。
describe('git:proc-list —— 命令日志', () => {
  // 'pB' 的仓库只在 scoping 那个 describe 里建 —— 这儿用不了它(dirForRequest 会返回空串,
  // handler 直接短路,一条 git 都不会跑)。自己注册一个指向当前仓库的第二个 id 就够验过滤。
  beforeEach(() => {
    __resetGitProcForTest()
    EXTRA_PROJECTS['pLog'] = repoDir
  })
  afterEach(() => {
    delete EXTRA_PROJECTS['pLog']
  })

  it('跑过的命令进得来,argv 是逐字的', async () => {
    await status()
    const p = await call<GitProcPage>('git:proc-list', {})
    expect(p.entries.length).toBeGreaterThan(0)
    // status 那一帧里必然有一条 porcelain
    expect(p.entries.some((e) => e.argv.join(' ').includes('--porcelain'))).toBe(true)
  })

  // ★ 归属必须对:`$` 里出现一批不知道属于谁的命令,比没有这个面板更糟。
  it('★ channel 与 projectId 挂对了 —— 靠 on() 那层包装,不靠谁记得逐条传', async () => {
    await call<GitLogResult>('git:log', 0, 5, undefined, 'pLog')
    const p = await call<GitProcPage>('git:proc-list', {})
    const mine = p.entries.filter((e) => e.channel === 'git:log')
    expect(mine.length).toBeGreaterThan(0)
    expect(mine.every((e) => e.projectId === 'pLog')).toBe(true)
  })

  it('同一次逻辑操作的多条命令共用一个 opId(界面据它折成一组)', async () => {
    await status() // repoStatus 一帧里并发跑好几条
    const p = await call<GitProcPage>('git:proc-list', {})
    const ids = new Set(p.entries.filter((e) => e.channel === 'git:status').map((e) => e.opId))
    expect(ids.size).toBe(1)
  })

  it('失败的命令也记 —— 而且带得出退出码', async () => {
    await call<GitOpResult>('git:delete-branch', 'no-such-branch')
    const p = await call<GitProcPage>('git:proc-list', {})
    const bad = p.entries.find((e) => e.argv.includes('branch') && e.code !== 0)
    expect(bad).toBeDefined()
    expect(bad!.code).toBeGreaterThan(0)
    expect(bad!.stderrHead).not.toBe('')
  })

  it('projectId 过滤 + since 增量', async () => {
    await status()
    const first = await call<GitProcPage>('git:proc-list', {})
    await call<GitLogResult>('git:log', 0, 5, undefined, 'pLog')
    const inc = await call<GitProcPage>('git:proc-list', { since: first.latest })
    expect(inc.entries.length).toBeGreaterThan(0)
    expect(inc.entries.every((e) => e.seq > first.latest)).toBe(true)
    expect(inc.entries.every((e) => e.projectId === 'pLog')).toBe(true)
  })
})

// 「放一边」/「取回」/「丢掉」。
//
// 「丢掉」是这一列里唯一**不可逆**的动作(git 只解引用、提交还在,但面板上再也找不到),
// 而 stash 的下标**会滑动** —— 丢掉 stash@{0},原来的 stash@{1} 就顶上来变成 stash@{0}。
// 所以契约不是"丢第 N 条",而是"丢我看到的那一条":调用方带回 sha,对不上就拒绝。
// 下面第三条正是那个场景的**真实重演**(在"面板"背后又 push 了一条,列表就旧了)。
describe('git:stash push / list / pop / drop', () => {
  const listRaw = () => call<GitStashList>('git:stash-list')
  const list = async (): Promise<GitStashEntry[]> => (await listRaw()).entries
  const stashOne = (text: string): void => {
    writeFileSync(join(repoDir, 'README.md'), text, 'utf8')
    execFileSync('git', ['stash', 'push', '-u'], { cwd: repoDir, stdio: 'pipe' })
  }

  it('list 带回每条自己的 sha(rev-parse 认它)', async () => {
    stashOne('# one\n')
    const [s] = await list()
    expect(s.hash).toMatch(/^[0-9a-f]{40}$/)
    expect(execFileSync('git', ['rev-parse', 'stash@{0}'], { cwd: repoDir, encoding: 'utf8' }).trim()).toBe(s.hash)
    // 消息里有换行/分隔符也不该串行 —— %gs 排在最后一个字段正是为此
    expect(s.message).toContain('WIP on main')
  })

  it('drop 丢掉指定那条,工作区一个字不动', async () => {
    stashOne('# one\n')
    // 放一边**之后**才动的工作区(stash push -u 会把之前的未跟踪文件一起卷走,所以顺序有讲究)
    writeFileSync(join(repoDir, 'keep.txt'), 'x', 'utf8')
    const [s] = await list()
    const r = await call<GitOpResult>('git:stash-drop', s.index, s.hash)
    expect(r.ok).toBe(true)
    expect(await list()).toEqual([])
    // 丢的是 stash,不是工作区:那个未跟踪文件还在
    expect(readFileSync(join(repoDir, 'keep.txt'), 'utf8')).toBe('x')
    // 而且提交本身还在(捞得回来)—— 这正是面板那句 `git stash apply <sha>` 的底气
    expect(execFileSync('git', ['cat-file', '-t', s.hash], { cwd: repoDir, encoding: 'utf8' }).trim()).toBe('commit')
  })

  it('★ 列表旧了就拒绝下手 —— 同一个下标此刻是另一条改动', async () => {
    stashOne('# 旧的那条\n')
    const stale = (await list())[0] // 面板上看到的是它
    stashOne('# 后来又放的一条\n') // 别处又放了一份 ⇒ 它顶到了 stash@{0}
    const r = await call<GitOpResult>('git:stash-drop', stale.index, stale.hash)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('列表旧了')
    // 两条都还在 —— 关键是**那条无辜的**没被误杀
    const now = await list()
    expect(now.map((s) => s.hash)).toContain(stale.hash)
    expect(now).toHaveLength(2)
  })

  it('下标合法但那个位置空了 → 如实说不在了,不是崩', async () => {
    stashOne('# one\n')
    const [s] = await list()
    const r = await call<GitOpResult>('git:stash-drop', 5, s.hash)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('已经不在了')
  })

  it('乱七八糟的入参一律拒绝(下标/sha 都要过校验)', async () => {
    stashOne('# one\n')
    const [s] = await list()
    for (const args of [
      [-1, s.hash],
      [1.5, s.hash],
      ['0', s.hash],
      [0, ''],
      [0, '--upload-pack=evil'],
      [0, undefined]
    ] as unknown[][]) {
      expect((await call<GitOpResult>('git:stash-drop', ...args)).ok).toBe(false)
    }
    expect(await list()).toHaveLength(1)
  })

  it('pop 把改动取回工作区', async () => {
    stashOne('# stashed\n')
    expect((await status()).files).toEqual([])
    const r = await call<GitOpResult>('git:stash-pop', 0)
    expect(r.ok).toBe(true)
    expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toBe('# stashed\n')
    expect(await list()).toEqual([])
  })

  // ★ 纪律①「读不到 ≠ 没有」。这一段在界面上是**空就整个不画**的,所以一次读失败长得和
  // 「你没有 stash」一模一样 —— 而人会照着那个结论去切分支。旧实现两条路都 `return []`。
  it('★ 一条都没有 → ok:true;不是仓库 → ok:false,两者分得开', async () => {
    const empty = await listRaw()
    expect([empty.ok, empty.entries.length, empty.error]).toEqual([true, 0, ''])

    const notRepo = await call<GitStashList>('git:stash-list', 'pNone')
    expect(notRepo.ok).toBe(false)
    expect(notRepo.entries).toEqual([])
    expect(notRepo.error).not.toBe('') // 空 error + 空列表 的组合只许属于「真的没有」
  })
})

// Remote-tracking branches in the switcher (P3-17). Nothing here touches the network:
// the "remote" is a second local repo cloned over the filesystem.
describe('git:branches remotes + git:checkout-remote', () => {
  let originDir = ''
  beforeEach(() => {
    // Give the origin a second branch, then clone it into the "project" repo.
    originDir = mkdtempSync(join(tmpdir(), 'selena-git-origin-'))
    const o = (...args: string[]): void => {
      execFileSync('git', args, { cwd: originDir, stdio: 'pipe' })
    }
    o('init', '-b', 'main')
    o('config', 'user.email', 'test@example.com')
    o('config', 'user.name', 'Test')
    o('config', 'commit.gpgsign', 'false')
    writeFileSync(join(originDir, 'o.txt'), 'o\n', 'utf8')
    o('add', '-A')
    o('commit', '-m', 'origin init')
    o('checkout', '-b', 'feature')
    writeFileSync(join(originDir, 'f.txt'), 'f\n', 'utf8')
    o('add', '-A')
    o('commit', '-m', 'feature work')
    o('checkout', 'main')

    rmSync(repoDir, { recursive: true, force: true })
    const parent = mkdtempSync(join(tmpdir(), 'selena-git-clone-'))
    repoDir = join(parent, 'work')
    execFileSync('git', ['clone', '-q', originDir, repoDir], { stdio: 'pipe' })
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    git('config', 'commit.gpgsign', 'false')
  })
  afterEach(() => {
    rmSync(originDir, { recursive: true, force: true })
  })

  it('lists remote-tracking branches and drops the origin/HEAD alias', async () => {
    const b = await call<GitBranchList>('git:branches')
    expect(b.branches).toEqual(['main'])
    expect(b.remotes.sort()).toEqual(['origin/feature', 'origin/main'])
    // `%(refname:short)` renders refs/remotes/origin/HEAD as a bare 'origin' — the
    // reason branchList reads the FULL refname. Guard against a regression to :short.
    expect(b.remotes).not.toContain('origin')
  })

  it('checking out a remote branch creates a LOCAL tracking branch (never detached)', async () => {
    const r = await call<GitOpResult>('git:checkout-remote', 'origin/feature')
    expect(r.ok).toBe(true)
    const b = await call<GitBranchList>('git:branches')
    expect(b.current).toBe('feature') // '' would mean a detached HEAD
    expect(b.branches.sort()).toEqual(['feature', 'main'])
  })

  it('reuses the existing local branch on a second checkout', async () => {
    expect((await call<GitOpResult>('git:checkout-remote', 'origin/feature')).ok).toBe(true)
    expect((await call<GitOpResult>('git:checkout', 'main')).ok).toBe(true)
    expect((await call<GitOpResult>('git:checkout-remote', 'origin/feature')).ok).toBe(true)
    const b = await call<GitBranchList>('git:branches')
    expect(b.current).toBe('feature')
    expect(b.branches.sort()).toEqual(['feature', 'main']) // no duplicate/renamed branch
  })

  it('rejects anything that is not a remote-tracking ref', async () => {
    expect((await call<GitOpResult>('git:checkout-remote', 'origin/nope')).ok).toBe(false)
    expect((await call<GitOpResult>('git:checkout-remote', 'main')).ok).toBe(false) // no remote prefix
    expect((await call<GitOpResult>('git:checkout-remote', '--upload-pack=evil')).ok).toBe(false)
  })

  it('a dirty worktree fails with the message the「先放一边」action keys off', async () => {
    writeFileSync(join(repoDir, 'f.txt'), 'conflicting untracked\n', 'utf8')
    const r = await call<GitOpResult>('git:checkout-remote', 'origin/feature')
    expect(r.ok).toBe(false)
    expect(/would be overwritten|local changes/i.test(r.error)).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The project is a REQUEST PARAMETER (multi-project tabs).
// ─────────────────────────────────────────────────────────────────────────────
//
// Git panels are resident per project. A commit / checkout / discard aimed at the panel
// the user is looking at must never be executed in the project that happens to be
// current — that would rewrite the wrong repository, which no undo in the panel covers.
describe('project scoping', () => {
  beforeEach(() => {
    otherRepo = mkdtempSync(join(tmpdir(), 'selena-git-b-'))
    const g = (...args: string[]): void => {
      execFileSync('git', args, { cwd: otherRepo, stdio: 'pipe' })
    }
    g('init')
    g('checkout', '-b', 'other-main')
    g('config', 'user.email', 'test@example.com')
    g('config', 'user.name', 'Test')
    g('config', 'commit.gpgsign', 'false')
    writeFileSync(join(otherRepo, 'B.md'), '# b\n', 'utf8')
    g('add', 'B.md')
    g('commit', '-m', 'init-b')
  })
  afterEach(() => {
    rmSync(otherRepo, { recursive: true, force: true })
    otherRepo = ''
  })

  it('reads status from the NAMED repo (branch names prove which one)', async () => {
    expect((await call<GitRepoStatus>('git:status', 'pB')).branch).toBe('other-main')
    expect((await call<GitRepoStatus>('git:status', 'pA')).branch).toBe('main')
    expect((await call<GitRepoStatus>('git:status')).branch).toBe('main') // unnamed → current
  })

  it('COMMITS into the named repo, leaving the current one alone', async () => {
    writeFileSync(join(otherRepo, 'new-b.txt'), 'x', 'utf8')
    writeFileSync(join(repoDir, 'new-a.txt'), 'x', 'utf8')
    const r = await call<GitOpResult>('git:commit', 'from B panel', false, 'pB')
    expect(r.ok).toBe(true)
    // B has the commit...
    expect(execFileSync('git', ['log', '--oneline'], { cwd: otherRepo, encoding: 'utf8' })).toContain('from B panel')
    // ...and A still has its file uncommitted.
    expect(execFileSync('git', ['log', '--oneline'], { cwd: repoDir, encoding: 'utf8' })).not.toContain('from B panel')
    expect((await call<GitRepoStatus>('git:status', 'pA')).files.map((f) => f.path)).toContain('new-a.txt')
  })

  it('branches / log / checkout all follow the id', async () => {
    expect((await call<GitBranchList>('git:branches', 'pB')).current).toBe('other-main')
    const log = await call<GitLogResult>('git:log', 0, 10, undefined, 'pB')
    expect(log.commits.map((c) => c.subject)).toEqual(['init-b'])
    expect((await call<GitOpResult>('git:checkout', 'other-main', 'pB')).ok).toBe(true)
    // 'other-main' doesn't exist in A — proof the checkout didn't run there.
    expect((await call<GitOpResult>('git:checkout', 'other-main', 'pA')).ok).toBe(false)
  })

  it('DISCARDS in the named repo only', async () => {
    writeFileSync(join(otherRepo, 'B.md'), 'wrecked\n', 'utf8')
    writeFileSync(join(repoDir, 'README.md'), 'wrecked\n', 'utf8')
    expect((await call<GitOpResult>('git:discard', 'B.md', 'pB')).ok).toBe(true)
    expect(readFileSync(join(otherRepo, 'B.md'), 'utf8')).toBe('# b\n')
    expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toBe('wrecked\n') // untouched
  })

  it('treats an unknown project as "not a repo" — writes refuse, reads come back empty', async () => {
    const commit = await call<GitOpResult>('git:commit', 'nowhere', false, 'removed')
    expect(commit.ok).toBe(false)
    expect((await call<GitRepoStatus>('git:status', 'removed')).isRepo).toBe(false)
    expect((await call<GitOpResult>('git:stage-all', 'removed')).ok).toBe(false)
    expect((await call<GitLogResult>('git:log', 0, 10, undefined, 'removed')).commits).toEqual([])
  })
})

// ── 联网:fetch / pull / push(2026-08-05)──────────────────────────────────────
//
// 这一层唯一的真风险是**挂住** —— 一个等在密码提示符上的 git 会让面板永久转圈,而用户看到的
// 只是"点了没反应"(那正是当初不做联网的理由)。所以这组用例里最要紧的两条是:
//  ① 打一个**要凭据但没有凭据**的远端 → 必须**很快**带着 kind:'auth' 失败,不是超时、不是挂着;
//  ② 打一个**解析不了的主机** → kind:'network'。
// 两条都用**本地裸仓库 / 假地址**,不碰真实网络。
describe('git 联网:fetch / pull / push —— 永不挂住', () => {
  let bare = ''
  /** 本地裸仓库当远端:能真的推/拉,而且完全不碰网络。 */
  const addBare = (): void => {
    bare = mkdtempSync(join(tmpdir(), 'selena-git-bare-'))
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare, stdio: 'pipe' })
    git('remote', 'add', 'origin', bare)
  }
  afterEach(() => {
    if (bare) rmSync(bare, { recursive: true, force: true })
    bare = ''
  })

  it('第一次推送带 -u:推上去,并且之后 hasUpstream 为真', async () => {
    addBare()
    const r = await call<{ ok: boolean; summary?: string; error?: string }>('git:push', { setUpstream: true })
    expect(r.ok, r.error).toBe(true)
    const b = await call<GitBranchList>('git:branches')
    expect(b.hasUpstream).toBe(true)
    expect(b.ahead).toBe(0)
    expect(b.behind).toBe(0)
  })

  it('本地又提交了 → ahead 涨;推完归零', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    writeFileSync(join(repoDir, 'a.txt'), 'a\n', 'utf8')
    git('add', 'a.txt')
    git('commit', '-m', 'second')
    expect((await call<GitBranchList>('git:branches')).ahead).toBe(1)
    const r = await call<{ ok: boolean; error?: string }>('git:push', {})
    expect(r.ok, r.error).toBe(true)
    expect((await call<GitBranchList>('git:branches')).ahead).toBe(0)
  })

  it('没有上游时 hasUpstream 为假,且 ahead/behind 都是 0(不是瞎猜一个数)', async () => {
    const b = await call<GitBranchList>('git:branches')
    expect(b.hasUpstream).toBe(false)
    expect(b.ahead).toBe(0)
    expect(b.behind).toBe(0)
  })

  it('fetch 什么都没变时**明说**"远端没有新东西" —— 空 stderr 也是有用的信息', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    const r = await call<{ ok: boolean; summary?: string }>('git:fetch')
    expect(r.ok).toBe(true)
    expect(r.summary).toContain('没有新东西')
  })

  it('pull 只允许快进:远端有新提交时能快进下来', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    // 另开一个克隆推一个提交上去,模拟"同事推了东西"
    const other = mkdtempSync(join(tmpdir(), 'selena-git-other-'))
    execFileSync('git', ['clone', bare, '.'], { cwd: other, stdio: 'pipe' })
    for (const kv of [['user.email', 'o@example.com'], ['user.name', 'Other'], ['commit.gpgsign', 'false']])
      execFileSync('git', ['config', ...kv], { cwd: other, stdio: 'pipe' })
    writeFileSync(join(other, 'b.txt'), 'b\n', 'utf8')
    execFileSync('git', ['add', 'b.txt'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'from other'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['push'], { cwd: other, stdio: 'pipe' })
    const r = await call<{ ok: boolean; error?: string }>('git:pull')
    expect(r.ok, r.error).toBe(true)
    expect(readFileSync(join(repoDir, 'b.txt'), 'utf8')).toBe('b\n')
    rmSync(other, { recursive: true, force: true })
  })

  it('★ pull **只允许快进**:两边各有新提交时拒绝,而且不许悄悄造一个 merge 提交', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim()
    const other = mkdtempSync(join(tmpdir(), 'selena-git-ff-'))
    execFileSync('git', ['clone', bare, '.'], { cwd: other, stdio: 'pipe' })
    for (const kv of [['user.email', 'o@example.com'], ['user.name', 'Other'], ['commit.gpgsign', 'false']])
      execFileSync('git', ['config', ...kv], { cwd: other, stdio: 'pipe' })
    writeFileSync(join(other, 'theirs.txt'), 't\n', 'utf8')
    execFileSync('git', ['add', 'theirs.txt'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'theirs'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['push'], { cwd: other, stdio: 'pipe' })
    // 我这边也提交一个 ⇒ 分叉
    writeFileSync(join(repoDir, 'mine.txt'), 'm\n', 'utf8')
    git('add', 'mine.txt')
    git('commit', '-m', 'mine')
    const mine = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim()
    const r = await call<{ ok: boolean; kind?: string; error?: string }>('git:pull')
    expect(r.ok).toBe(false)
    expect(r.kind).toBe('not-fast-forward')
    // ★ 这一句才是"只允许快进"的判据:HEAD 一动都没动(允许 merge 的话这里会多出一个提交)
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim()).toBe(mine)
    expect(mine).not.toBe(before)
    // 话里要说清"这是个有主张的决定,去终端按你的习惯来"
    expect(r.error).toMatch(/merge|rebase/)
    rmSync(other, { recursive: true, force: true })
  })

  it('★ 两边各有新提交 → push 被拒并归成 not-fast-forward,而且话里说得出下一步', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    const other = mkdtempSync(join(tmpdir(), 'selena-git-other2-'))
    execFileSync('git', ['clone', bare, '.'], { cwd: other, stdio: 'pipe' })
    for (const kv of [['user.email', 'o@example.com'], ['user.name', 'Other'], ['commit.gpgsign', 'false']])
      execFileSync('git', ['config', ...kv], { cwd: other, stdio: 'pipe' })
    writeFileSync(join(other, 'theirs.txt'), 't\n', 'utf8')
    execFileSync('git', ['add', 'theirs.txt'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'theirs'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['push'], { cwd: other, stdio: 'pipe' })
    writeFileSync(join(repoDir, 'mine.txt'), 'm\n', 'utf8')
    git('add', 'mine.txt')
    git('commit', '-m', 'mine')
    const r = await call<{ ok: boolean; kind?: string; error?: string }>('git:push', {})
    expect(r.ok).toBe(false)
    expect(r.kind).toBe('not-fast-forward')
    expect(r.error).toContain('拉取')
    expect(r.error).toContain('强制推送')
    rmSync(other, { recursive: true, force: true })
  })

  it('★ upstream 分支名和当前分支对不上 → 自动改成明确点名重推,不甩一段读不全的英文报错', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    // 模拟"这条分支改过名,但本地记的 upstream 目标名没跟着换"(2026-09-21 warloc 仓库那次的真实成因)。
    git('config', 'branch.main.merge', 'refs/heads/elsewhere')
    writeFileSync(join(repoDir, 'a.txt'), 'a\n', 'utf8')
    git('add', 'a.txt')
    git('commit', '-m', 'second')
    const r = await call<{ ok: boolean; summary?: string; error?: string }>('git:push', {})
    expect(r.ok, r.error).toBe(true)
    expect(r.summary).toContain('main')
    // ★ 不是假装成功:远端真的收到了这条提交。
    expect(execFileSync('git', ['log', '-1', '--format=%s', 'refs/heads/main'], { cwd: bare }).toString().trim()).toBe(
      'second'
    )
  })

  // ── upstream 指歪了(2026-12-14 pagerbell):`checkout -b feat/x origin/master` 让 feat/x 跟踪
  //    master,按名字推出 origin/feat/x 后 upstream 没人改,于是拉取在把 master 往功能分支上拉。
  const otherPushesMain = (tag: string): void => {
    const other = mkdtempSync(join(tmpdir(), `selena-git-${tag}-`))
    execFileSync('git', ['clone', '-q', bare, '.'], { cwd: other, stdio: 'pipe' })
    for (const kv of [['user.email', 'o@example.com'], ['user.name', 'Other'], ['commit.gpgsign', 'false']])
      execFileSync('git', ['config', ...kv], { cwd: other, stdio: 'pipe' })
    writeFileSync(join(other, 'theirs.txt'), 't\n', 'utf8')
    execFileSync('git', ['add', 'theirs.txt'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'theirs on main'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: other, stdio: 'pipe' })
    rmSync(other, { recursive: true, force: true })
  }
  /** 建一条**跟踪 origin/main** 的 feat/x 并提交一次。`--track` 写死:不依赖机器上的 autoSetupMerge。 */
  const featTrackingMain = (): void => {
    git('checkout', '-q', '-b', 'feat/x', '--track', 'origin/main')
    writeFileSync(join(repoDir, 'feat.txt'), 'f\n', 'utf8')
    git('add', 'feat.txt')
    git('commit', '-q', '-m', 'feat')
  }
  const cfg = (k: string): string => {
    try {
      return execFileSync('git', ['config', '--get', k], { cwd: repoDir }).toString().trim()
    } catch {
      return ''
    }
  }

  it('★ 推送兜底按名字推成功后,**顺手把 upstream 改成同名远端分支**,话里说出原来跟踪的是谁', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    featTrackingMain()
    expect(cfg('branch.feat/x.merge')).toBe('refs/heads/main')
    const r = await call<{ ok: boolean; summary?: string; error?: string }>('git:push', {})
    expect(r.ok, r.error).toBe(true)
    // ★ 判据:upstream 真的换了(旧行为这里还是 refs/heads/main)
    expect(cfg('branch.feat/x.merge')).toBe('refs/heads/feat/x')
    expect(r.summary).toContain('origin/main')
    expect(r.summary).toContain('origin/feat/x')
    expect(r.summary).not.toContain('改过名')
    // 推到的是同名分支,main 没被碰
    expect(execFileSync('git', ['log', '-1', '--format=%s', 'refs/heads/feat/x'], { cwd: bare }).toString().trim()).toBe('feat')
    expect(execFileSync('git', ['log', '-1', '--format=%s', 'refs/heads/main'], { cwd: bare }).toString().trim()).not.toBe('feat')
  })

  it('推送兜底在 --dry-run 下**不动** upstream(什么都没推,远端没有那条分支可跟)', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    featTrackingMain()
    const r = await call<{ ok: boolean; summary?: string; error?: string }>('git:push', { dryRun: true })
    expect(r.ok, r.error).toBe(true)
    expect(r.summary).toContain('干跑')
    expect(cfg('branch.feat/x.merge')).toBe('refs/heads/main')
  })

  it('★ 拉取被拒且 upstream 指着别的分支、远端又有同名分支 → kind:upstream-mismatch + 给出改法,HEAD 不动', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    featTrackingMain()
    // 绕开 Selena 按名字推(模拟终端里 `git push origin feat/x`)—— 这样 upstream 仍是 origin/main
    git('push', '-q', 'origin', 'feat/x')
    otherPushesMain('mis')
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim()
    const r = await call<{ ok: boolean; kind?: string; error?: string; retrack?: unknown }>('git:pull')
    expect(r.ok).toBe(false)
    expect(r.kind).toBe('upstream-mismatch')
    expect(r.retrack).toEqual({ branch: 'feat/x', from: 'origin/main', to: 'origin/feat/x' })
    expect(r.error).toContain('origin/main')
    expect(r.error).toContain('origin/feat/x')
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim()).toBe(head)
    // 照着改:改跟踪之后再拉 —— 自己的远端分支没新东西,成功
    const s = await call<{ ok: boolean; error?: string }>('git:set-upstream', 'feat/x', 'origin/feat/x')
    expect(s.ok, s.error).toBe(true)
    expect(cfg('branch.feat/x.merge')).toBe('refs/heads/feat/x')
    const again = await call<{ ok: boolean; error?: string }>('git:pull')
    expect(again.ok, again.error).toBe(true)
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim()).toBe(head)
  })

  it('对照:远端**没有**同名分支时(spin-off 故意跟踪 main)仍是普通的 not-fast-forward', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    featTrackingMain()
    otherPushesMain('mis2')
    const r = await call<{ ok: boolean; kind?: string; retrack?: unknown }>('git:pull')
    expect(r.ok).toBe(false)
    expect(r.kind).toBe('not-fast-forward')
    expect(r.retrack).toBeUndefined()
  })

  it('set-upstream 只认真实存在的远端跟踪分支,不存在就拒、配置不动', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    const r = await call<{ ok: boolean; error?: string }>('git:set-upstream', 'main', 'origin/nope')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('origin/nope')
    expect(cfg('branch.main.merge')).toBe('refs/heads/main')
    const bad = await call<{ ok: boolean }>('git:set-upstream', 'main', '--evil')
    expect(bad.ok).toBe(false)
  })

  it('★ --force-with-lease 在"远端有你没见过的提交"时**拒绝**(这才是它存在的意义)', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    const other = mkdtempSync(join(tmpdir(), 'selena-git-other3-'))
    execFileSync('git', ['clone', bare, '.'], { cwd: other, stdio: 'pipe' })
    for (const kv of [['user.email', 'o@example.com'], ['user.name', 'Other'], ['commit.gpgsign', 'false']])
      execFileSync('git', ['config', ...kv], { cwd: other, stdio: 'pipe' })
    writeFileSync(join(other, 'theirs.txt'), 't\n', 'utf8')
    execFileSync('git', ['add', 'theirs.txt'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'theirs'], { cwd: other, stdio: 'pipe' })
    execFileSync('git', ['push'], { cwd: other, stdio: 'pipe' })
    writeFileSync(join(repoDir, 'mine.txt'), 'm\n', 'utf8')
    git('add', 'mine.txt')
    git('commit', '--amend', '-m', 'rewritten')
    const lease = await call<{ ok: boolean; kind?: string }>('git:push', { force: 'lease' })
    expect(lease.ok).toBe(false) // ← 别人的提交救回来了
    // 而裸 --force 会覆盖掉 —— 这正是界面上要多点一次确认的那一档
    const hard = await call<{ ok: boolean; error?: string }>('git:push', { force: 'hard' })
    expect(hard.ok, hard.error).toBe(true)
    rmSync(other, { recursive: true, force: true })
  })

  // ★★ 这一层"永不挂住"的**真正**闸:直接断言那几个环境变量。
  //
  // ⚠️ 别再改成"拿一个假地址跑一次看它多久失败" —— 2026-08-05 变异验证实测:那种用例在
  // **摘掉 `GIT_TERMINAL_PROMPT=0` 之后照样绿**,因为 example.invalid 在 DNS 就失败了、git
  // 压根走不到要凭据那一步。要凭据才挂住,而"要凭据"在单测里造不出来(得有个真会盘问身份的
  // 服务器),所以判据只能落在**我们真正控制的那件事**上:传给 git 的 env。
  it('★ 联网操作的 env 关掉了所有交互提示 —— 这是"永不挂住"的全部保障', () => {
    const e = netEnv()
    expect(e['GIT_TERMINAL_PROMPT']).toBe('0') // HTTPS 用户名/密码提示 → 直接失败
    expect(e['GIT_ASKPASS']).toBe('') // 不去弹图形密码框(弹了也没人看得见)
    expect(e['SSH_ASKPASS']).toBe('')
    expect(e['SSH_ASKPASS_REQUIRE']).toBe('never')
    expect(e['GIT_SSH_COMMAND']).toContain('BatchMode=yes') // ssh passphrase / 首连确认 → 失败
    expect(e['GIT_SSH_COMMAND']).toContain('ConnectTimeout=10')
    // 刻意继承 process.env:代理 / ssh-agent / PATH 都在里面,清空等于把能用的凭据也掐掉
    expect(e['PATH']).toBe(process.env['PATH'])
    // 联网失败的文案也要被 friendlyGitError 认出来 —— 语言那一格跟 gitEnv 走(见下一条)
    expect(e['LC_ALL']).toBe('C')
  })

  // ★ 报错文案钉死在英文。渲染层的 `friendlyGitError`(editor/git.tsx)按英文子串认失败类型,
  // 而 git 的消息跟着 locale 走:开发机上的 git 2.49 装了中文消息,「本地修改将被覆盖」那条
  // 于是一条大白话都不匹配、面板甩生输出给用户,「先放一边,再切到 X」也不出现。
  // ⚠️ `LANGUAGE` 必须一起清:gettext 里它的优先级**高于** `LC_ALL`,只钉后者仍会被翻回中文。
  it('★ 传给 git 的 env 把消息语言钉死在英文(大白话错误提示的前提)', () => {
    const e = gitEnv()
    expect(e['LC_ALL']).toBe('C')
    expect(e['LANGUAGE']).toBe('')
    expect(e['PATH']).toBe(process.env['PATH']) // 同样刻意继承 process.env
  })

  it('连不上的远端:很快带着原因失败,不会等到墙钟上限', async () => {
    git('remote', 'add', 'origin', 'https://example.invalid/nope/nope.git')
    const t0 = Date.now()
    const r = await call<{ ok: boolean; kind?: string; error?: string }>('git:fetch')
    expect(r.ok).toBe(false)
    expect(r.kind).not.toBe('timeout')
    expect(Date.now() - t0).toBeLessThan(20_000) // 25s 是墙钟上限
  }, 30_000)

  it('★ 远端名不合法:**由我们的校验器拒掉**,不是靠 git 自己报错', async () => {
    addBare()
    for (const bad of ['--upload-pack=evil', 'a b', 'a;b', '', 'a/b']) {
      const r = await call<{ ok: boolean; error?: string }>('git:fetch', bad)
      expect(r.ok).toBe(false)
      // ⚠️ 只断言 ok:false 是**空虚的** —— 这些名字交给 git 自己也会失败(2026-08-05 变异验证:
      // 把校验器整个去掉,那版断言照样绿)。所以要认**我们自己那句话**。
      expect(r.error, `远端名 ${JSON.stringify(bad)} 应该被我们的校验器拒掉`).toBe('远端名不合法。')
    }
  })

  it('force 只认三个字面量:别的字符串一律当"不强推"', async () => {
    addBare()
    await call('git:push', { setUpstream: true })
    writeFileSync(join(repoDir, 'c.txt'), 'c\n', 'utf8')
    git('add', 'c.txt')
    git('commit', '-m', 'third')
    // 传一个乱值:应该走普通推送(这次能成,因为是快进)
    const r = await call<{ ok: boolean; error?: string }>('git:push', { force: '--force -x' })
    expect(r.ok, r.error).toBe(true)
  })

  it('detached HEAD 推不了,而且说得出为什么', async () => {
    addBare()
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim()
    git('checkout', head)
    const r = await call<{ ok: boolean; error?: string }>('git:push', {})
    expect(r.ok).toBe(false)
    expect(r.error).toContain('detached')
  })

  // ── pre-push 钩子:推送的墙钟里包着它(2026-08-10)──────────────────────────────
  //
  // 起因:这个仓库自己的 pre-push 是 `npm run verify`(typecheck + lint + 3421 个单测,实测
  // 93.8s),而 push 当时和 fetch 共用 25s 的墙钟 —— 于是「推送」在这个仓库里**永远**失败,
  // 报的还是「网络慢,或者远端没响应」,而网络那一步根本还没开始。
  /** 装一个 pre-push 钩子。`mode` 拿来造"没有执行位"那种(git 会跳过它)。 */
  const installHook = (body: string, opts: { dir?: string; mode?: number } = {}): void => {
    const dir = opts.dir ?? join(repoDir, '.git', 'hooks')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'pre-push'), `#!/bin/sh\n${body}\n`, { mode: opts.mode ?? 0o755 })
  }

  // ⚠️ "没装"和"装了"分成两条用例、各用一个新仓库,不是洁癖:探到的结果按目录记 5s
  // (HOOK_TTL,给 fs-watch tick 那种高频刷新用),同一个仓库里先探再装会读到旧答案。
  it('没装 pre-push 钩子的仓库:prePushHook 为假', async () => {
    expect((await call<GitBranchList>('git:branches')).prePushHook).toBe(false)
  })

  it('装了 pre-push 钩子的仓库:prePushHook 为真(界面据此说"要先跑本地检查")', async () => {
    installHook('exit 0')
    expect((await call<GitBranchList>('git:branches')).prePushHook).toBe(true)
  })

  it('★ core.hooksPath 改过的仓库照样探到 —— 直接拼 .git/hooks 会漏掉(本仓库就是 .githooks)', async () => {
    git('config', 'core.hooksPath', '.githooks')
    installHook('exit 0', { dir: join(repoDir, '.githooks') })
    // ⚠️ 这条是**变异验证过的**判据:把实现改成拼 `.git/hooks`,上一条用例照样绿,只有这条红。
    expect((await call<GitBranchList>('git:branches')).prePushHook).toBe(true)
  })

  it('没有执行位的钩子不算 —— git 自己也会跳过它,那种仓库的推送是快的', async () => {
    installHook('exit 0', { mode: 0o644 })
    expect((await call<GitBranchList>('git:branches')).prePushHook).toBe(false)
  })

  // ★ 真的睡过 25s 那道闸 —— 这是唯一能证明"push 用的不再是联网那个上限"的写法:任何不真
  // 等过去的用例,在修复被回退之后照样绿(闸门值的 bug 只有拿墙钟才照得出来)。
  // ⚠️ 代价老实说在这儿:它给每次 push 加约 27 秒。要是嫌贵,删的是这条、不是上面那三条。
  it('★ 慢 pre-push 钩子:推送不再被 25 秒掐掉', async () => {
    addBare()
    installHook('sleep 26')
    const t0 = Date.now()
    const r = await call<{ ok: boolean; error?: string; kind?: string }>('git:push', { setUpstream: true })
    expect(r.ok, `${r.kind}: ${r.error}`).toBe(true)
    expect(Date.now() - t0).toBeGreaterThan(25_000)
  }, 90_000)

  // 归因错了的提示比没有提示糟:说成"网络慢"会让人去查 VPN、去 ls-remote,查半天全是对的,
  // 却和真正的原因(本地钩子)毫无关系。真实条件下这两句话要等五分钟才现一次,所以直接断言。
  it('★ 超时那句话:有钩子时归因到钩子并给出下一步,没钩子时才说网络', () => {
    const hook = classifyNet('', true, { ms: 300_000, hook: true })
    expect(hook.kind).toBe('timeout')
    expect(hook.error).toContain('300 秒') // 报的是这次真用的上限,不是写死的 25
    expect(hook.error).toContain('pre-push')
    expect(hook.error).toContain('--no-verify') // 说得出下一步
    expect(hook.error).not.toContain('网络慢')
    const net = classifyNet('', true)
    expect(net.error).toContain('25 秒')
    expect(net.error).toContain('远端没响应')
    expect(net.error).not.toContain('pre-push')
  })

  it('不是 git 仓库时三条都如实拒(而不是抛)', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'selena-plain-'))
    const saved = repoDir
    repoDir = plain
    for (const ch of ['git:fetch', 'git:pull', 'git:push']) {
      const r = await call<{ ok: boolean; error?: string }>(ch, {})
      expect(r.ok).toBe(false)
      expect(r.error).toContain('不是 git 仓库')
    }
    repoDir = saved
    rmSync(plain, { recursive: true, force: true })
  })
})

// ── 顶部工具条那条状态要的三个数 ─────────────────────────────────────────────
//
// ahead / behind / hasUpstream / stashes 都进了 `git:status`,而不是让顶部条去调
// `git:branches` —— 后者会为它白 spawn 两条分支列表命令(见 shared/git.ts 的注释)。
// 代价是**两处算同一件事**,所以这一组的核心是:两处必须给出同一个数。
describe('git:status 里给顶部条的那几个数', () => {
  let bare = ''
  const addBare = (): void => {
    bare = mkdtempSync(join(tmpdir(), 'selena-git-bare-'))
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare, stdio: 'pipe' })
    git('remote', 'add', 'origin', bare)
  }
  afterEach(() => {
    if (bare) rmSync(bare, { recursive: true, force: true })
    bare = ''
  })

  it('没有上游时 hasUpstream 为假,而且 ahead/behind 都是 0(和"已同步"含义完全不同)', async () => {
    const s = await status()
    expect(s.hasUpstream).toBe(false)
    expect(s.ahead).toBe(0)
    expect(s.behind).toBe(0)
  })

  it('★ ahead 和 git:branches 报的是同一个数 —— 两处算同一件事,不许各说各的', async () => {
    addBare()
    await call<GitOpResult>('git:push', { setUpstream: true })
    writeFileSync(join(repoDir, 'a.txt'), 'a\n', 'utf8')
    git('add', 'a.txt')
    git('commit', '-m', 'a')
    writeFileSync(join(repoDir, 'b.txt'), 'b\n', 'utf8')
    git('add', 'b.txt')
    git('commit', '-m', 'b')
    const [s, b] = [await status(), await call<GitBranchList>('git:branches')]
    expect(s.ahead).toBe(2)
    expect(s.ahead).toBe(b.ahead)
    expect(s.behind).toBe(b.behind)
    expect(s.hasUpstream).toBe(b.hasUpstream)
  })

  it('stash 计数:没有时是 0,放两组就是 2,取回一组变 1', async () => {
    expect((await status()).stashes).toBe(0)
    writeFileSync(join(repoDir, 'README.md'), '# one\n', 'utf8')
    await call<GitOpResult>('git:stash-push')
    writeFileSync(join(repoDir, 'README.md'), '# two\n', 'utf8')
    await call<GitOpResult>('git:stash-push')
    expect((await status()).stashes).toBe(2)
    await call<GitOpResult>('git:stash-pop', 0)
    expect((await status()).stashes).toBe(1)
  })

  it('★ stash 的消息里带换行也只算一组 —— 默认格式会把它数成两行', async () => {
    // 这就是那条 `--format=%H` 的理由。用 git 原生命令造(我们自己的 stashPush 不带消息)。
    writeFileSync(join(repoDir, 'README.md'), '# x\n', 'utf8')
    git('stash', 'push', '-m', '第一行\n第二行')
    expect((await status()).stashes).toBe(1)
  })

  it('unborn 仓库不炸:四个数都是安全的 0/false', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'selena-git-unborn-'))
    execFileSync('git', ['init', '-b', 'main'], { cwd: fresh, stdio: 'pipe' })
    const prev = repoDir
    repoDir = fresh
    try {
      const s = await status()
      expect(s.unborn).toBe(true)
      expect([s.ahead, s.behind, s.stashes]).toEqual([0, 0, 0])
      expect(s.hasUpstream).toBe(false)
    } finally {
      repoDir = prev
      rmSync(fresh, { recursive: true, force: true })
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 阶段 3:改历史(reset / amend)、中间态、储藏的另外两条
// ─────────────────────────────────────────────────────────────────────────────

/** 当前 HEAD 的完整 sha。 */
const headSha = (): string => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim()
/** 当前 HEAD 的提交说明(第一行)。 */
const headMsg = (): string =>
  execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repoDir }).toString().trim()

describe('git:reset —— 三档,以及唯一那条会丢工作区的路', () => {
  let base = ''
  beforeEach(() => {
    base = headSha()
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', 'a.txt')
    git('commit', '-m', 'add a')
  })

  it('soft:HEAD 退回去,那次改动变成**已暂存**,工作区一个字节没动', async () => {
    const r = await call<GitRewriteResult>('git:reset', { mode: 'soft', ref: base })
    expect(r.ok).toBe(true)
    expect(headSha()).toBe(base)
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('one\n')
    const s = await status()
    expect(s.files.map((f) => [f.path, f.staged])).toEqual([['a.txt', true]])
  })

  it('mixed:HEAD 退回去,改动落到**未暂存**,工作区照样没动', async () => {
    const r = await call<GitRewriteResult>('git:reset', { mode: 'mixed', ref: base })
    expect(r.ok).toBe(true)
    expect(headSha()).toBe(base)
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('one\n')
    // 未跟踪:a.txt 在 base 那条提交里根本不存在
    const s = await status()
    expect(s.files.map((f) => f.path)).toEqual(['a.txt'])
    expect(s.files[0].staged).toBe(false)
  })

  // ★ 这一条是这条通道的**防线本身**。界面那道两步确认只是好看 —— IPC 是可以被直接调的。
  it('★ hard 不带 confirmDestructive 一律拒,而且 HEAD 一动不动', async () => {
    const before = headSha()
    const r = await call<GitRewriteResult>('git:reset', { mode: 'hard', ref: base })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('必须显式确认')
    expect(headSha()).toBe(before)
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('one\n')
  })

  it('hard 带确认:工作区真的回到那条提交', async () => {
    const r = await call<GitRewriteResult>('git:reset', { mode: 'hard', ref: base, confirmDestructive: true })
    expect(r.ok).toBe(true)
    expect(headSha()).toBe(base)
    expect((await status()).files).toEqual([])
  })

  // ★ previous 是**唯一的退路**。回读顺序写反(先 reset 再读 HEAD)的话它会等于 `ref` ——
  //    一个语法合法、界面照常显示、而那句「后悔了就跑 git reset --hard <sha>」把人指回
  //    他刚刚已经在的位置的 bug。所以断言的是"它等于动手前那条",不是"它非空"。
  it('★ previous 是动手**之前**的 HEAD(不是之后,也不是目标)', async () => {
    const before = headSha()
    const r = await call<GitRewriteResult>('git:reset', { mode: 'mixed', ref: base })
    expect(r.previous).toBe(before)
    expect(r.previous).not.toBe(base)
    // 拿它真能走回去 —— 退路要能用,不是一个好看的字段。
    execFileSync('git', ['reset', '--hard', r.previous!], { cwd: repoDir, stdio: 'pipe' })
    expect(headSha()).toBe(before)
  })

  it('解析不出的 ref → not-found,而且什么都没做', async () => {
    const before = headSha()
    const r = await call<GitRewriteResult>('git:reset', { mode: 'mixed', ref: 'no-such-ref' })
    expect(r.ok).toBe(false)
    expect(r.kind).toBe('not-found')
    expect(headSha()).toBe(before)
  })

  it('mode 只认三个字面量;ref 挡掉选项样子的和带控制字符的', async () => {
    for (const bad of [{ mode: 'HARD', ref: base }, { mode: '', ref: base }, { mode: 'hard --x', ref: base }]) {
      expect((await call<GitRewriteResult>('git:reset', bad)).ok).toBe(false)
    }
    for (const ref of ['--hard', '-f', 'a b', 'a\nb', '']) {
      expect((await call<GitRewriteResult>('git:reset', { mode: 'mixed', ref })).ok).toBe(false)
    }
    expect(headSha()).not.toBe(base) // 一条都没落地
  })

  // refish 不是分支名:`HEAD~1` / `<sha>^` 里那些字符在分支名里非法、在这里是语法。
  it('refish 写法收得下(HEAD~1 / sha^),能不能解析交给 git 说', async () => {
    const r = await call<GitRewriteResult>('git:reset', { mode: 'soft', ref: 'HEAD~1' })
    expect(r.ok).toBe(true)
    expect(headSha()).toBe(base)
  })
})

describe('git:amend —— 重写上一条', () => {
  beforeEach(() => {
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', 'a.txt')
    git('commit', '-m', '第一版')
  })

  it('noEdit:沿用原说明,把暂存的并进上一条', async () => {
    const before = headSha()
    writeFileSync(join(repoDir, 'b.txt'), 'two\n', 'utf8')
    git('add', 'b.txt')
    const r = await call<GitRewriteResult>('git:amend', { noEdit: true })
    expect(r.ok).toBe(true)
    expect(headMsg()).toBe('第一版')
    expect(headSha()).not.toBe(before)
    expect(r.previous).toBe(before)
    const files = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: repoDir })
      .toString()
      .split('\n')
      .filter(Boolean)
    expect(files.sort()).toEqual(['a.txt', 'b.txt'])
  })

  it('给了 message 就换说明', async () => {
    const r = await call<GitRewriteResult>('git:amend', { message: '第二版' })
    expect(r.ok).toBe(true)
    expect(headMsg()).toBe('第二版')
  })

  // ★ `--no-edit` 与 `-m` 互斥:两个都拼上去时 git 用 `-m` 而**静默忽略** `--no-edit`。
  //   于是「扩展」(沿用原说明)会变成「用调用方碰巧传的那个 message 重写」——
  //   拼错的后果是提交说明被悄悄换掉,而命令退出码是 0。
  it('★ noEdit 为真时说明**不受** message 影响(两个参数互斥,不许都拼上)', async () => {
    const r = await call<GitRewriteResult>('git:amend', { noEdit: true, message: '不该出现的说明' })
    expect(r.ok).toBe(true)
    expect(headMsg()).toBe('第一版')
  })

  it('不给 noEdit 也不给说明 → 拒绝(而不是用空说明重写)', async () => {
    const before = headSha()
    const r = await call<GitRewriteResult>('git:amend', {})
    expect(r.ok).toBe(false)
    expect(headSha()).toBe(before)
  })

  it('unborn 仓库:说清「没有上一条」,不抛', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'selena-git-amend-'))
    execFileSync('git', ['init', '-b', 'main'], { cwd: fresh, stdio: 'pipe' })
    const prev = repoDir
    repoDir = fresh
    try {
      const r = await call<GitRewriteResult>('git:amend', { message: 'x' })
      expect(r.ok).toBe(false)
      expect(r.kind).toBe('unborn')
      expect(r.error).toContain('没有上一条')
    } finally {
      repoDir = prev
      rmSync(fresh, { recursive: true, force: true })
    }
  })
})

describe('git:sequencer —— 继续 / 跳过 / 放弃 / 退出', () => {
  /** 造一次真的合并冲突:两条分支各改同一行。 */
  const conflictingMerge = (): void => {
    writeFileSync(join(repoDir, 'c.txt'), 'base\n', 'utf8')
    git('add', 'c.txt')
    git('commit', '-m', 'base')
    git('checkout', '-b', 'other')
    writeFileSync(join(repoDir, 'c.txt'), 'theirs\n', 'utf8')
    git('commit', '-am', 'theirs')
    git('checkout', 'main')
    writeFileSync(join(repoDir, 'c.txt'), 'ours\n', 'utf8')
    git('commit', '-am', 'ours')
    try {
      git('merge', 'other')
    } catch {
      // 冲突 = 预期结果,merge 的退出码非 0。
    }
  }

  it('没有中间态时:拒绝并归成 nothing-to-do(而不是打一条没有意义的 git)', async () => {
    const r = await call<GitOpResult>('git:sequencer', 'abort')
    expect(r.ok).toBe(false)
    expect(r.kind).toBe('nothing-to-do')
  })

  it('合并冲突中 abort:退回冲突之前,冲突文件消失', async () => {
    conflictingMerge()
    expect((await call<GitRepoStatus>('git:status')).files.length).toBeGreaterThan(0)
    const r = await call<GitOpResult>('git:sequencer', 'abort')
    expect(r.ok).toBe(true)
    expect(readFileSync(join(repoDir, 'c.txt'), 'utf8')).toBe('ours\n')
    expect((await call<GitRepoStatus>('git:status')).files).toEqual([])
  })

  // ★ `git merge --skip` **不存在**。渲染层拼子命令的话,这颗按钮只有按下去那一刻才报错
  //   (而且报的是一段 usage)。判据由主进程从 `.git` 里的真实状态推导。
  it('★ 合并没有「跳过」:在这一层就拒掉,并说得出是哪种中间态', async () => {
    conflictingMerge()
    const r = await call<GitOpResult>('git:sequencer', 'skip')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('合并')
    expect(r.error).toContain('跳过')
    // 仍然停在合并中间态 —— 拒绝不该顺手把状态弄没。
    expect((await call<GitRepoStatus>('git:status')).files.length).toBeGreaterThan(0)
  })

  it('cherry-pick 冲突中 abort 也能退回去(子命令由状态决定,不是写死 merge)', async () => {
    writeFileSync(join(repoDir, 'c.txt'), 'base\n', 'utf8')
    git('add', 'c.txt')
    git('commit', '-m', 'base')
    git('checkout', '-b', 'other')
    writeFileSync(join(repoDir, 'c.txt'), 'theirs\n', 'utf8')
    git('commit', '-am', 'theirs')
    const pick = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim()
    git('checkout', 'main')
    writeFileSync(join(repoDir, 'c.txt'), 'ours\n', 'utf8')
    git('commit', '-am', 'ours')
    try {
      git('cherry-pick', pick)
    } catch {
      /* 冲突 = 预期 */
    }
    const r = await call<GitOpResult>('git:sequencer', 'abort')
    expect(r.ok).toBe(true)
    expect(readFileSync(join(repoDir, 'c.txt'), 'utf8')).toBe('ours\n')
  })

  it('动作名只认四个字面量', async () => {
    for (const bad of ['--abort', 'reset', '', 1, null]) {
      expect((await call<GitOpResult>('git:sequencer', bad)).ok).toBe(false)
    }
  })
})

describe('git:stash-apply / pop —— 下标会滑动,凭据必须是内容', () => {
  /** 放一条 stash,返回它自己的 sha。 */
  const stashOne = async (content: string): Promise<GitStashEntry> => {
    writeFileSync(join(repoDir, 'README.md'), content, 'utf8')
    await call<GitOpResult>('git:stash-push')
    const l = await call<GitStashList>('git:stash-list')
    return l.entries[0]
  }

  it('apply 之后那条**还在**(和 pop 的唯一区别)', async () => {
    const s = await stashOne('# stashed\n')
    const r = await call<GitOpResult>('git:stash-apply', s.index, s.hash)
    expect(r.ok).toBe(true)
    expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toBe('# stashed\n')
    expect((await call<GitStashList>('git:stash-list')).entries).toHaveLength(1)
  })

  // ★ pop 以前**没有**这道校验,而它比 drop 更该有:drop 丢的是你正看着的那条,
  //   pop 会把另一条合进工作区**然后删掉**。
  it('★ 列表旧了:带 sha 的 pop 被拒,工作区一个字节没动、那条 stash 也还在', async () => {
    const first = await stashOne('# 第一条\n')
    await stashOne('# 第二条\n')
    // 现在 stash@{0} 是第二条,first.hash 对应的已经滑到 {1} 去了。
    const before = readFileSync(join(repoDir, 'README.md'), 'utf8')
    const r = await call<GitOpResult>('git:stash-pop', 0, first.hash)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('列表旧了')
    expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toBe(before)
    expect((await call<GitStashList>('git:stash-list')).entries).toHaveLength(2)
  })

  // 经典面板那颗按钮只有下标。省掉 sha 的默认必须是"不校验",而不是"拿空串去比" ——
  // 后者会让老调用点全部失败,而那是一次静默的功能回退。
  it('不带 sha 照旧能用(经典面板那条路没被这次改动带坏)', async () => {
    await stashOne('# 无 sha\n')
    const r = await call<GitOpResult>('git:stash-pop', 0)
    expect(r.ok).toBe(true)
    expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toBe('# 无 sha\n')
  })

  it('sha 给了但不是 sha 的样子 → 直接拒(不是"当没给")', async () => {
    const s = await stashOne('# x\n')
    expect((await call<GitOpResult>('git:stash-apply', s.index, 'zzzz')).ok).toBe(false)
    expect((await call<GitOpResult>('git:stash-apply', s.index, '')).ok).toBe(false)
  })
})

describe('git:fetch 的 --all', () => {
  beforeEach(() => {
    __resetGitProcForTest()
  })

  // ⚠️ `git fetch --all origin` 在 git 里是**合法**的,只是意思变成「只取 origin」——
  //    一个静默把 --all 吃掉的组合。所以断言的是 argv 本身,而不是"命令成功了没有"
  //    (没有远端时它本来就会失败,那对这条 bug 完全无感)。
  it('★ --all 与远端名互斥:argv 里不会两个都出现', async () => {
    await call('git:fetch', { all: true })
    const p = await call<GitProcPage>('git:proc-list', {})
    const f = p.entries.find((e) => e.argv[0] === 'fetch')
    expect(f).toBeDefined()
    expect(f!.argv).toEqual(['fetch', '--prune', '--all'])
  })

  it('老签名(直接传远端名字符串)照样收 —— preload 那层还隔着一道', async () => {
    await call('git:fetch', 'origin')
    const p = await call<GitProcPage>('git:proc-list', {})
    const f = p.entries.find((e) => e.argv[0] === 'fetch')
    expect(f!.argv).toEqual(['fetch', '--prune', 'origin'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// revert / cherry-pick / merge —— 会**进中间态**的三条
// ─────────────────────────────────────────────────────────────────────────────
//
// 这三条和别的写操作不一样:它们可能没做完就停在冲突上,而那时仓库**已经在中间态里**了。
// 报成失败的话人以为什么都没发生,下一条命令却会撞上「你正在 cherry-pick」。

describe('git:revert / cherry-pick / merge', () => {
  const sha = (ref = 'HEAD'): string => git2('rev-parse', ref).trim()
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const subjects = (): string[] => git2('log', '--format=%s').trim().split('\n')

  it('revert 一条普通提交:造出一条反向提交,原来那条还在', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', 'a.txt')
    git('commit', '-m', '加了 a')
    const target = sha()
    const r = await call<{ ok: boolean; conflicted?: boolean; mainline?: boolean }>('git:revert', target, {})
    expect(r.ok).toBe(true)
    expect(r.conflicted).toBeUndefined()
    expect(r.mainline).toBeUndefined() // 不是合并提交,不该带这一格
    expect(subjects()[0]).toContain('Revert')
    expect(subjects()).toContain('加了 a') // 原来那条还在历史里 —— 这正是 revert 与 reset 的区别
    expect(existsSync(join(repoDir, 'a.txt'))).toBe(false)
  })

  it('--no-commit:改动落到工作区,不提交', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', 'a.txt')
    git('commit', '-m', '加了 a')
    const n = subjects().length
    const r = await call<{ ok: boolean }>('git:revert', sha(), { noCommit: true })
    expect(r.ok).toBe(true)
    expect(subjects()).toHaveLength(n) // 没多出提交
    expect((await status()).files.length).toBeGreaterThan(0) // 改动在工作区
  })

  /** 造一个合并提交,返回它的 sha。 */
  const makeMerge = (): string => {
    writeFileSync(join(repoDir, 'base.txt'), 'base\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'base')
    git('checkout', '-q', '-b', 'topic')
    writeFileSync(join(repoDir, 'topic.txt'), 't\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'topic')
    git('checkout', '-q', 'main')
    writeFileSync(join(repoDir, 'mainly.txt'), 'm\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'mainly')
    git('merge', '-q', '--no-ff', 'topic', '-m', '合并 topic')
    return sha()
  }

  // ★ 不给 `-m` 的话 git **直接拒绝**(实测:「是一个合并提交但未提供 -m 选项」)。
  //   给了就等于替他选了一个父,所以必须**说出来** —— `mainline` 那一格就是为这句话存在的。
  it('★ revert 一条合并提交:自动按第一父,并且**报出来**', async () => {
    const m = makeMerge()
    const r = await call<{ ok: boolean; mainline?: boolean; error: string }>('git:revert', m, {})
    expect(r.ok, r.error).toBe(true)
    expect(r.mainline).toBe(true)
    // 按第一父反做 = 撤掉 topic 带进来的东西。
    expect(existsSync(join(repoDir, 'topic.txt'))).toBe(false)
    expect(existsSync(join(repoDir, 'mainly.txt'))).toBe(true)
  })

  it('★ cherry-pick 一条合并提交同理', async () => {
    const m = makeMerge()
    git('checkout', '-q', '-b', 'other', `${m}^1`)
    const r = await call<{ ok: boolean; mainline?: boolean; error: string }>('git:cherry-pick', m, {})
    expect(r.ok, r.error).toBe(true)
    expect(r.mainline).toBe(true)
  })

  // ★ 停在冲突上**不是失败**。报成失败的话人以为什么都没发生,而仓库已经在中间态里了。
  it('★ cherry-pick 撞冲突:ok=true + conflicted=true,而且真的进了中间态', async () => {
    writeFileSync(join(repoDir, 'c.txt'), 'base\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'base')
    const base = sha()
    git('checkout', '-q', '-b', 'topic')
    writeFileSync(join(repoDir, 'c.txt'), 'theirs\n', 'utf8')
    git('commit', '-qam', 'theirs')
    const pick = sha()
    git('checkout', '-q', 'main')
    git('reset', '-q', '--hard', base)
    writeFileSync(join(repoDir, 'c.txt'), 'ours\n', 'utf8')
    git('commit', '-qam', 'ours')

    const r = await call<{ ok: boolean; conflicted?: boolean }>('git:cherry-pick', pick, {})
    expect(r.ok).toBe(true) // ← 不是失败
    expect(r.conflicted).toBe(true)
    // 而且中间态是真的:`!` / `r` 的放弃这时该能用。
    const abort = await call<GitOpResult>('git:sequencer', 'abort')
    expect(abort.ok).toBe(true)
    expect(readFileSync(join(repoDir, 'c.txt'), 'utf8')).toBe('ours\n')
  })

  it('merge:--ff-only 在两边分叉时拒绝,而且什么都没做', async () => {
    writeFileSync(join(repoDir, 'c.txt'), 'base\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'base')
    const base = sha()
    git('checkout', '-q', '-b', 'topic')
    writeFileSync(join(repoDir, 't.txt'), 't\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'topic')
    git('checkout', '-q', 'main')
    git('reset', '-q', '--hard', base)
    writeFileSync(join(repoDir, 'm.txt'), 'm\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'mainly')
    const before = sha()

    const r = await call<{ ok: boolean; error: string }>('git:merge', 'topic', { ff: 'only' })
    expect(r.ok).toBe(false)
    expect(sha()).toBe(before)

    // --no-ff 就能合(而且一定造一个合并提交)
    const r2 = await call<{ ok: boolean; error: string }>('git:merge', 'topic', { ff: 'no' })
    expect(r2.ok, r2.error).toBe(true)
    expect(git2('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(/\s+/)).toHaveLength(3)
  })

  it('merge --squash:改动进工作区,**不产生**合并提交', async () => {
    writeFileSync(join(repoDir, 'c.txt'), 'base\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'base')
    git('checkout', '-q', '-b', 'topic')
    writeFileSync(join(repoDir, 't.txt'), 't\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'topic')
    git('checkout', '-q', 'main')
    const n = subjects().length
    const r = await call<{ ok: boolean; error: string }>('git:merge', 'topic', { squash: true })
    expect(r.ok, r.error).toBe(true)
    expect(subjects()).toHaveLength(n)
    expect(existsSync(join(repoDir, 't.txt'))).toBe(true)
  })

  it('解析不出的 ref / 不合法的 sha:拒,不抛', async () => {
    expect((await call<GitOpResult>('git:merge', 'no-such-branch', {})).ok).toBe(false)
    expect((await call<GitOpResult>('git:revert', 'zzz', {})).ok).toBe(false)
    expect((await call<GitOpResult>('git:cherry-pick', '', {})).ok).toBe(false)
  })
})

describe('照 magit 补的那几条:fixup / --no-verify / reset --keep / 改名 / autostash', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const sha = (ref = 'HEAD'): string => git2('rev-parse', ref).trim()
  const subjects = (): string[] => git2('log', '--format=%s').trim().split('\n')

  it('fixup:造一条 `fixup! <标题>`,不折进去', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '目标那条')
    const target = sha()
    writeFileSync(join(repoDir, 'a.txt'), 'two\n', 'utf8')
    git('add', '-A')
    const r = await call<GitOpResult>('git:commit-fixup', target, {})
    expect(r.ok, r.error).toBe(true)
    expect(subjects()[0]).toBe('fixup! 目标那条')
  })

  // ★ 造完立刻折 —— 这一条同时验了两件事:`--autosquash` 真的会折,以及 `--autostash` 让
  //   "工作区还脏着"这个**最常见的场景**不会直接失败。
  //
  // ⚠️ 这条测试**一直是红的**(2026-08-13 之前),而它红得完全正确:代码里当时不带 `-i`,
  //    而 git 2.40 之前的非交互 rebase **不认 `--autosquash`** —— exit 0、打出
  //    "Successfully rebased",`fixup!` 原样留着。本机是 git 2.39.5,所以 `c F` 在这台机器上
  //    一直是静默无效的。别再把 `-i` 拿掉。
  it('★ instant:折进去之后那条 fixup 不见了,而且工作区脏着也能跑', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '目标那条')
    const target = sha()
    writeFileSync(join(repoDir, 'b.txt'), 'x\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '后面还有一条')
    writeFileSync(join(repoDir, 'a.txt'), 'two\n', 'utf8')
    git('add', '-A')
    // 再放一个**没暂存**的改动 —— 不带 --autostash 的话 rebase 会直接拒绝。
    writeFileSync(join(repoDir, 'dirty.txt'), 'd\n', 'utf8')

    const r = await call<{ ok: boolean; error: string; conflicted?: boolean }>('git:commit-fixup', target, { instant: true })
    expect(r.ok, r.error).toBe(true)
    expect(r.conflicted).toBeUndefined()
    expect(subjects().some((x) => x.startsWith('fixup!'))).toBe(false) // 折进去了
    expect(subjects()).toContain('目标那条')
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('two\n') // 改动真的进了那条
    expect(existsSync(join(repoDir, 'dirty.txt'))).toBe(true) // autostash 把它取回来了
  })

  it('暂存区空着时 fixup 拒绝,并指路到 s', async () => {
    const r = await call<GitOpResult>('git:commit-fixup', sha(), {})
    expect(r.ok).toBe(false)
    expect(r.error).toContain('按 s 暂存')
  })

  // ★ `--no-verify` 那条闸:装一个必然失败的 pre-commit,不给 -n 时提交必须失败,给了必须成功。
  //   只验"给了能过"的话,钩子根本没装上也照样绿。
  it('★ --no-verify 真的跳过钩子(正反都验)', async () => {
    const hooks = join(repoDir, '.git', 'hooks')
    mkdirSync(hooks, { recursive: true })
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', '-A')

    const blocked = await call<GitOpResult>('git:commit', '会被钩子拦下', { stagedOnly: true })
    expect(blocked.ok).toBe(false)

    const passed = await call<GitOpResult>('git:commit', '跳过钩子', { stagedOnly: true, noVerify: true })
    expect(passed.ok, passed.error).toBe(true)
    expect(subjects()[0]).toBe('跳过钩子')
  })

  it('老签名(第二个参数是布尔)照旧收 —— 经典面板那颗按钮走的是它', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    const r = await call<GitOpResult>('git:commit', '老签名', false)
    expect(r.ok, r.error).toBe(true)
    expect(subjects()[0]).toBe('老签名')
  })

  // ★ keep 是 hard 的安全替代:HEAD 挪回去,而**没提交的改动留着**。
  it('★ reset --keep:HEAD 退回去,未提交的改动一个不少', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'a')
    const base = sha()
    writeFileSync(join(repoDir, 'b.txt'), 'b\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'b')
    writeFileSync(join(repoDir, 'keepme.txt'), 'keep\n', 'utf8') // 没提交的

    const r = await call<{ ok: boolean; error: string }>('git:reset', { mode: 'keep', ref: base })
    expect(r.ok, r.error).toBe(true)
    expect(sha()).toBe(base)
    expect(existsSync(join(repoDir, 'keepme.txt'))).toBe(true) // ← hard 会把它删掉
    expect(existsSync(join(repoDir, 'b.txt'))).toBe(false)
  })

  it('keep **不需要** confirmDestructive(它不丢工作区)', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'a')
    expect((await call<GitOpResult>('git:reset', { mode: 'keep', ref: 'HEAD' })).ok).toBe(true)
  })

  it('改名:用 -m 不用 -M —— 重名时拒绝而不是覆盖', async () => {
    git('branch', 'other')
    const clash = await call<GitOpResult>('git:rename-branch', 'main', 'other')
    expect(clash.ok).toBe(false)
    const ok2 = await call<GitOpResult>('git:rename-branch', 'main', 'renamed')
    expect(ok2.ok, ok2.error).toBe(true)
    expect(git2('branch', '--show-current').trim()).toBe('renamed')
  })

  it('pull 的老签名(直接传 pid)照旧收', async () => {
    // 没有上游 —— 这里只验它没把 pid 当成 opts 而把项目搞错(报的该是 upstream 那类错)。
    const r = await call<{ ok: boolean; error?: string }>('git:pull')
    expect(r.ok).toBe(false)
    expect(r.error).not.toContain('不是 git 仓库')
  })
})

describe('第四批:K 取消跟踪 / X f 单文件倒回 / P -n 干跑', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const read = (name: string): string => readFileSync(join(repoDir, name), 'utf8')

  // ★ 这一条钉的是 `--cached` 那三个字符。少了它就是 `git rm` —— 文件会从磁盘上消失,
  //   而这个键的全部意思恰恰是"文件我还要"。所以两件事都验:索引里没了 + 盘上还在。
  it('★ K:索引里拿掉,但文件**留在盘上**', async () => {
    writeFileSync(join(repoDir, 'keep-me.txt'), 'still here\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '加一个文件')

    const r = await call<GitOpResult>('git:untrack', 'keep-me.txt')
    expect(r.ok, r.error).toBe(true)
    expect(git2('ls-files').split('\n')).not.toContain('keep-me.txt')
    expect(existsSync(join(repoDir, 'keep-me.txt'))).toBe(true)
    expect(read('keep-me.txt')).toBe('still here\n')
  })

  it('对未跟踪的文件按 K:拒绝,而不是让 git 回一句 pathspec 的话', async () => {
    writeFileSync(join(repoDir, 'never-added.txt'), 'x\n', 'utf8')
    const r = await call<GitOpResult>('git:untrack', 'never-added.txt')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('本来就没被 git 跟踪')
    expect(existsSync(join(repoDir, 'never-added.txt'))).toBe(true)
  })

  it('X f 没有 confirmDestructive 时拒绝(界面那道确认是好看,这道才是防线)', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v1')
    writeFileSync(join(repoDir, 'a.txt'), 'v2\n', 'utf8')
    const r = await call<GitOpResult>('git:reset-file', 'a.txt', 'HEAD', {})
    expect(r.ok).toBe(false)
    expect(read('a.txt')).toBe('v2\n') // 一个字节没动
  })

  // ★ 脏文件那条路:退路必须是 stash 的 sha,而且那个 sha 真的**能把内容找回来**。
  //   只断言"回了个 sha"是不够的 —— 一个存在但内容不对的 sha 与没有退路是一回事。
  it('★ X f 倒回一个**脏**文件:内容换了,而退路 sha 真的能找回原样', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v1')
    writeFileSync(join(repoDir, 'a.txt'), '改到一半没保存的东西\n', 'utf8')

    const r = await call<{ ok: boolean; error: string; undo?: { kind: string; sha: string } }>(
      'git:reset-file',
      'a.txt',
      'HEAD',
      { confirmDestructive: true }
    )
    expect(r.ok, r.error).toBe(true)
    expect(read('a.txt')).toBe('v1\n')
    expect(r.undo?.kind).toBe('stash')
    // 退路真的通:从那个快照里把文件掏出来,内容得是动手前那份。
    expect(git2('show', `${r.undo?.sha}:a.txt`)).toBe('改到一半没保存的东西\n')
  })

  // ★ 干净文件那条路。照 discard 那条"造不出备份就不许往下走"写的话,这条**最常见**的用法
  //   会直接失败(clean tree 时 `stash create` 什么都不输出),而且报的是一句"没能留下备份"。
  it('★ X f 倒回一个**干净**文件:照样成功,退路换成 HEAD 那一句', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v1')
    const v1 = git2('rev-parse', 'HEAD').trim()
    writeFileSync(join(repoDir, 'a.txt'), 'v2\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v2')

    const r = await call<{ ok: boolean; error: string; undo?: { kind: string; sha: string } }>(
      'git:reset-file',
      'a.txt',
      v1,
      { confirmDestructive: true }
    )
    expect(r.ok, r.error).toBe(true)
    expect(read('a.txt')).toBe('v1\n')
    expect(r.undo?.kind).toBe('head')
    // 索引也跟着换了 —— 只换工作区的话,下一次 `git status` 会说这个文件被改了,
    // 而人刚刚做的事在他看来是"倒回去",不是"改了它"。
    expect(git2('diff', '--cached', '--name-only').trim()).toBe('a.txt')
  })

  it('那条提交里根本没有这个文件时:说清是"那时还没有它",不是让 checkout 回一句 pathspec', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v1')
    const before = git2('rev-parse', 'HEAD').trim()
    writeFileSync(join(repoDir, 'later.txt'), 'later\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '后来才有的')

    const r = await call<GitOpResult>('git:reset-file', 'later.txt', before, { confirmDestructive: true })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('那时还没有')
    expect(read('later.txt')).toBe('later\n')
  })
})

// ★ 干跑那条只能拿一个**真的远端**验:它的输出和真推一模一样,唯一分得清的证据是
//   「远端那条 ref 动没动」。造一个本地 bare 仓库当 origin —— 不联网,也不需要凭据。
describe('git:push --dry-run —— 唯一分得清"干跑"和"真推"的证据是远端那条 ref', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  let remoteDir = ''

  beforeEach(() => {
    __resetGitProcForTest()
    remoteDir = mkdtempSync(join(tmpdir(), 'selena-remote-'))
    execFileSync('git', ['init', '--bare', '-b', 'main', remoteDir], { stdio: 'pipe' })
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '第一条')
    git('remote', 'add', 'origin', remoteDir)
    git('push', '-u', 'origin', 'main')
    writeFileSync(join(repoDir, 'a.txt'), 'two\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '第二条 —— 这条不该被干跑推上去')
  })

  afterEach(() => {
    if (remoteDir) rmSync(remoteDir, { recursive: true, force: true })
  })

  const remoteHead = (): string =>
    execFileSync('git', ['rev-parse', 'main'], { cwd: remoteDir, encoding: 'utf8', stdio: 'pipe' }).trim()

  it('★ -n:远端那条 ref 一动不动,而且 summary 自己说了"什么都没推"', async () => {
    const before = remoteHead()
    const r = await call<{ ok: boolean; summary?: string; error?: string }>('git:push', { dryRun: true })
    expect(r.ok, r.error).toBe(true)
    expect(remoteHead()).toBe(before) // ← 这一条是全部
    // 输出和真推长得一样,所以前缀必须在 —— 没有它人会以为推上去了。
    expect(r.summary).toContain('什么都没推')
  })

  it('不给 -n 时同一条路真的把 ref 推过去了(反面对照,否则上一条可能只是推失败了)', async () => {
    const before = remoteHead()
    const r = await call<{ ok: boolean; summary?: string; error?: string }>('git:push', {})
    expect(r.ok, r.error).toBe(true)
    expect(remoteHead()).not.toBe(before)
    expect(remoteHead()).toBe(git2('rev-parse', 'HEAD').trim())
    expect(r.summary).not.toContain('什么都没推')
  })

  it('干跑时 argv 里 --dry-run 排在 --force 前面,而且两个开关能同时在', async () => {
    await call('git:push', { dryRun: true, force: 'lease' })
    const p = await call<GitProcPage>('git:proc-list', {})
    const f = p.entries.find((e) => e.argv[0] === 'push')
    expect(f!.argv).toEqual(['push', '--dry-run', '--force-with-lease'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// git:rebase-start —— **发起**一次 rebase
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ 每一条都看**提交序列**,不只看"命令成功了没有"。rebase 最容易出的错是"搬走了另一段"
// (`--onto` 那两个 ref 反了),而那是完全成功、完全不报错的。

describe('git:rebase-start —— 发起一次 rebase', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  /** 从旧到新的标题列表。 */
  const subjects = (ref = 'HEAD'): string[] => git2('log', '--reverse', '--format=%s', ref).trim().split('\n')
  const commit = (name: string): void => {
    writeFileSync(join(repoDir, `${name}.txt`), `${name}\n`, 'utf8')
    git('add', '-A')
    git('commit', '-m', name)
  }

  it('★ 挪到另一条分支上:那条分支的提交进来了,自己那几条排在后面', async () => {
    commit('base')
    git('checkout', '-qb', 'feature')
    commit('mine-1')
    commit('mine-2')
    git('checkout', '-q', 'main')
    commit('theirs')
    git('checkout', '-q', 'feature')

    const r = await call<{ ok: boolean; error: string; conflicted?: boolean }>('git:rebase-start', { onto: 'main' })
    expect(r.ok, r.error).toBe(true)
    expect(r.conflicted).toBeFalsy()
    // ⚠️ 头一条 `init` 是 beforeEach 里种的。
    expect(subjects()).toEqual(['init', 'base', 'theirs', 'mine-1', 'mine-2'])
  })

  // ★★ `--onto` 那两个 ref 是整条命令唯一会"完全成功但搬错东西"的地方。
  it('★★ --onto:只搬 upstream 之后那一段,更早的留在原地', async () => {
    commit('base')
    commit('keep-me') // 这条在 upstream 里,不该被搬
    git('branch', 'cut')
    commit('move-1')
    commit('move-2')
    git('checkout', '-qb', 'target', 'cut')
    commit('target-1')
    git('checkout', '-q', 'main')

    // 把 cut..HEAD(move-1 / move-2)挪到 target 上。
    const r = await call<{ ok: boolean; error: string }>('git:rebase-start', { onto: 'target', upstream: 'cut' })
    expect(r.ok, r.error).toBe(true)
    // base / keep-me 还在(它们是 cut 之前的),target-1 进来了,move-* 排最后。
    expect(subjects()).toEqual(['init', 'base', 'keep-me', 'target-1', 'move-1', 'move-2'])
  })

  it('★ --autostash:工作区脏着也跑得起来,而且那些改动完好无损', async () => {
    commit('base')
    git('checkout', '-qb', 'feature')
    commit('mine')
    git('checkout', '-q', 'main')
    commit('theirs')
    git('checkout', '-q', 'feature')
    writeFileSync(join(repoDir, 'dirty.txt'), '改到一半\n', 'utf8')
    git('add', '-A') // 已暂存的脏

    const r = await call<{ ok: boolean; error: string }>('git:rebase-start', { onto: 'main' })
    expect(r.ok, r.error).toBe(true)
    expect(subjects()).toEqual(['init', 'base', 'theirs', 'mine'])
    expect(readFileSync(join(repoDir, 'dirty.txt'), 'utf8')).toBe('改到一半\n')
  })

  it('★ autosquash:攒着的 fixup! 折进去,序列里不再有它', async () => {
    commit('base')
    const target = git2('rev-parse', 'HEAD').trim()
    commit('after')
    writeFileSync(join(repoDir, 'base.txt'), 'base 改过了\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', `fixup! base`)
    expect(subjects()).toContain('fixup! base')

    const r = await call<{ ok: boolean; error: string }>('git:rebase-start', {
      onto: `${target}^`,
      autosquash: true
    })
    expect(r.ok, r.error).toBe(true)
    expect(subjects()).toEqual(['init', 'base', 'after'])
    expect(readFileSync(join(repoDir, 'base.txt'), 'utf8')).toBe('base 改过了\n')
  })

  // ★ 停在冲突上**不是失败**(同 revert / cherry-pick / merge 那条)。
  it('★ 撞上冲突:ok:true + conflicted,而且仓库真的在中间态里', async () => {
    writeFileSync(join(repoDir, 'c.txt'), 'base\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'base')
    git('checkout', '-qb', 'feature')
    writeFileSync(join(repoDir, 'c.txt'), 'mine\n', 'utf8')
    git('commit', '-am', 'mine')
    git('checkout', '-q', 'main')
    writeFileSync(join(repoDir, 'c.txt'), 'theirs\n', 'utf8')
    git('commit', '-am', 'theirs')
    git('checkout', '-q', 'feature')

    const r = await call<{ ok: boolean; error: string; conflicted?: boolean }>('git:rebase-start', { onto: 'main' })
    expect(r.ok, r.error).toBe(true)
    expect(r.conflicted).toBe(true)
    expect(existsSync(join(repoDir, '.git', 'rebase-merge'))).toBe(true)
  })

  it('解析不出的 ref:说清是哪一个(这条命令有两个 ref 参数)', async () => {
    commit('base')
    const bad1 = await call<{ ok: boolean; error: string }>('git:rebase-start', { onto: '不存在的分支' })
    expect(bad1.ok).toBe(false)
    expect(bad1.error).toContain('目标')
    const bad2 = await call<{ ok: boolean; error: string }>('git:rebase-start', { onto: 'HEAD', upstream: '也不存在' })
    expect(bad2.ok).toBe(false)
    expect(bad2.error).toContain('起点')
  })

  // ⚠️ 默认**不给** `-i`:给了就要起 sequence editor(多一个进程、多一次写盘),而
  //    `u` / `e` / `o` / `f` 那四条本来就不需要停下来。要停是菜单里 `-i` 那一下的事。
  it('不给 interactive 时命令里没有 -i', async () => {
    commit('base')
    await call('git:rebase-start', { onto: 'HEAD' })
    const p = await call<GitProcPage>('git:proc-list', {})
    const rb = p.entries.find((e) => e.argv[0] === 'rebase')
    expect(rb).toBeDefined()
    expect(rb!.argv).not.toContain('-i')
    expect(rb!.argv).not.toContain('--interactive')
    expect(rb!.argv).toContain('--autostash')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 交互式 rebase(`r i` / `-i` 开关)—— 停在 todo 上,而不是一路跑完
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一段的失效**不报错**:sequence editor 没接上,rebase 就一路跑到底,界面说"变基成功",
// 而人以为马上要去编排的那份 todo 根本没出现过 —— 历史已经按原顺序改写完了。
// 所以每一条都看**盘上的 rebase-merge 目录**,不只看返回值。

describe('git:rebase-start —— 交互式(停在 todo 上)', () => {
  type Start = { ok: boolean; error: string; conflicted?: boolean; stopped?: boolean }
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const subjects = (): string[] => git2('log', '--reverse', '--format=%s').trim().split('\n')
  const commit = (name: string): void => {
    writeFileSync(join(repoDir, `${name}.txt`), `${name}\n`, 'utf8')
    git('add', '-A')
    git('commit', '-m', name)
  }
  const todo = (): string => readFileSync(join(repoDir, '.git', 'rebase-merge', 'git-rebase-todo'), 'utf8')

  it('★★ interactive:停在 todo 上,一条 pick 都没跑', async () => {
    commit('一')
    commit('二')
    const r = await call<Start>('git:rebase-start', { onto: 'HEAD~2', interactive: true })
    expect(r.ok, r.error).toBe(true)
    expect(existsSync(join(repoDir, '.git', 'rebase-merge'))).toBe(true)
    expect(todo()).toContain('一')
    expect(todo()).toContain('二')
    // 还没动过历史。
    expect(git2('log', '--format=%s', '-1').trim()).toBe('init')
  })

  // ★ `stopped` 与 `conflicted` 是**两件事**,界面上要说完全不同的话。它们在 git 那边长得
  //   一模一样(都是"跑完之后还在 rebase 里"),只有发起方知道自己给了 `-i`。
  it('★ 停在 todo 上是 stopped 而不是 conflicted', async () => {
    commit('一')
    const r = await call<Start>('git:rebase-start', { onto: 'HEAD~1', interactive: true })
    expect(r.ok, r.error).toBe(true)
    expect(r.stopped).toBe(true)
    expect(r.conflicted).toBeFalsy()
  })

  it('★ 不给 interactive 的同一条命令:一路跑完,既不 stopped 也不留中间态', async () => {
    commit('一')
    const r = await call<Start>('git:rebase-start', { onto: 'HEAD~1' })
    expect(r.ok, r.error).toBe(true)
    expect(r.stopped).toBeFalsy()
    expect(existsSync(join(repoDir, '.git', 'rebase-merge'))).toBe(false)
  })

  // ★★ `since` 的语义是「从这条(含)起」⇒ 落点是它的**父**。搞反了的话想改的那条根本不在
  //   列表里,而命令完全成功。
  it('★★ since:光标那条**自己也在**列表里,更早的不在', async () => {
    commit('一')
    commit('二')
    commit('三')
    const two = git2('rev-parse', 'HEAD~1').trim()
    const r = await call<Start>('git:rebase-start', { since: two })
    expect(r.ok, r.error).toBe(true)
    expect(r.stopped).toBe(true)
    expect(todo()).toContain('二')
    expect(todo()).toContain('三')
    expect(todo()).not.toContain('一')
  })

  // ★ 根提交没有父,`<它>^` 解析不出来 —— 不退到 `--root` 的话这里会甩一句"解析不出那条提交",
  //   而在只有两三条提交的新仓库里,那恰恰是最想编排一次的时候。
  it('★ since 是根提交 → 退到 --root,整段历史都进 todo', async () => {
    commit('一')
    const root = git2('rev-list', '--max-parents=0', 'HEAD').trim()
    const r = await call<Start>('git:rebase-start', { since: root })
    expect(r.ok, r.error).toBe(true)
    expect(r.stopped).toBe(true)
    expect(todo()).toContain('init')
    expect(todo()).toContain('一')
  })

  it('since 与 onto / upstream 互斥 —— 同时给说明调用方算错了,猜一个会挪走另一段', async () => {
    commit('一')
    expect((await call<Start>('git:rebase-start', { since: 'HEAD', onto: 'main' })).ok).toBe(false)
    expect((await call<Start>('git:rebase-start', { since: 'HEAD', upstream: 'main' })).ok).toBe(false)
  })

  it('since 解析不出来时说清是哪一个', async () => {
    commit('一')
    const r = await call<Start>('git:rebase-start', { since: '并不存在的东西' })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('那条提交')
  })

  // ★★ 整条路走完:停下来 → 改 todo 换顺序(走 git:rebase-todo,和界面上按 ⌥↑↓ 同一条路)
  //    → continue → 顺序真的变了。上面那些只证明"停住了"。
  it('★★ 停下来之后换顺序,继续之后历史真的按新顺序重放', async () => {
    commit('一')
    commit('二')
    const r = await call<Start>('git:rebase-start', { onto: 'HEAD~2', interactive: true })
    expect(r.ok, r.error).toBe(true)
    const oids = todo()
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
      .map((l) => l.split(/\s+/)[1])
    expect(oids).toHaveLength(2)
    const w = await call<GitOpResult>('git:rebase-todo', [
      { oid: oids[1], cmd: 'pick' },
      { oid: oids[0], cmd: 'pick' }
    ])
    expect(w.ok, w.error).toBe(true)
    const c = await call<GitOpResult>('git:sequencer', 'continue')
    expect(c.ok, c.error).toBe(true)
    expect(subjects()).toEqual(['init', '二', '一'])
  })

  it('autosquash 也能先停下来看一眼(-i 和 --autosquash 不冲突)', async () => {
    commit('base')
    const target = git2('rev-parse', 'HEAD').trim()
    commit('after')
    writeFileSync(join(repoDir, 'base.txt'), 'base 改过了\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'fixup! base')
    const r = await call<Start>('git:rebase-start', { onto: `${target}^`, autosquash: true, interactive: true })
    expect(r.ok, r.error).toBe(true)
    expect(r.stopped).toBe(true)
    // autosquash 已经把 fixup 排到 base 后面了 —— 这正是"先看一眼"想看的东西。
    const lines = todo()
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
    // git 2.56 起 todo 行是 `pick <oid> # base`,老版本是 `pick <oid> base` —— 这里看的是 git 写的原文。
    expect(lines[0]).toMatch(/^pick \S+ (# )?base$/)
    expect(lines[1]).toMatch(/^fixup /)
  })
})

// ── 2026-08-13 补的那一批:照 magit 把参数和几条动作接上 ───────────────────────
//
// 这一批全是"已有通道 + 一个 flag",而那正是最容易**接错却不报错**的形状:flag 没拼进 argv
// 时命令照常成功,只是没干那件事。所以每一条都验**盘上的结果**,不验返回值。

describe('照 magit 补上的参数与动作(2026-08-13)', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const subjects = (): string[] => git2('log', '--format=%s').trim().split('\n')
  const staged = (): string[] =>
    git2('diff', '--cached', '--name-only').trim().split('\n').filter(Boolean)
  const unstaged = (): string[] =>
    git2('diff', '--name-only').trim().split('\n').filter(Boolean)

  it('commit -e:暂存区空着也能提交(--allow-empty)', async () => {
    const before = subjects().length
    const r = await call<GitOpResult>('git:commit', '空的一条', { stagedOnly: true, allowEmpty: true })
    expect(r.ok, r.error).toBe(true)
    expect(subjects().length).toBe(before + 1)
    expect(subjects()[0]).toBe('空的一条')
    // 不给这个开关时照旧被拦(而且拦在**主进程**,不是靠界面自觉)。
    const no = await call<GitOpResult>('git:commit', '又一条空的', { stagedOnly: true })
    expect(no.ok).toBe(false)
  })

  // ★ `--staged` 只存**已暂存**的那部分。没暂存的必须还在手上 —— 这正是它和 `z z` 的
  //   全部区别,而"其实全存走了"在界面上和成功长得一模一样。
  it('★ stash i(--staged):只存已暂存的,没暂存的留在工作区', async () => {
    writeFileSync(join(repoDir, 'A.txt'), 'A 改了\n', 'utf8')
    git('add', 'A.txt')
    // ⚠️ 没暂存的那一半必须用**已跟踪**的文件(README.md 是种子里唯一那个):新建的文件是
    //    未跟踪的,`git diff` 根本不列它 —— 拿它当对照的话这条断言永远是空对空。
    writeFileSync(join(repoDir, 'README.md'), '# 改了没暂存\n', 'utf8')
    const r = await call<GitOpResult>('git:stash-push', { scope: 'index' })
    // git < 2.35 没有 --staged —— 那时应该收到一句**说清是 git 太老**的话,而不是一段 usage。
    if (!r.ok) {
      expect(r.error).toContain('2.35')
      return
    }
    expect(staged(), '已暂存的那份被存走了').toEqual([])
    expect(unstaged(), 'README.md 的改动还在手上').toContain('README.md')
    expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toBe('# 改了没暂存\n')
  })

  // ★ `--keep-index`:全都存一份,但索引原样。存完之后已暂存的那几处还得在索引里。
  it('★ stash x(--keep-index):存了一份,但索引保持原样', async () => {
    writeFileSync(join(repoDir, 'A.txt'), 'A 改了\n', 'utf8')
    git('add', 'A.txt')
    const before = git2('stash', 'list').trim().split('\n').filter(Boolean).length
    const r = await call<GitOpResult>('git:stash-push', { scope: 'keep-index' })
    expect(r.ok, r.error).toBe(true)
    expect(git2('stash', 'list').trim().split('\n').filter(Boolean).length).toBe(before + 1)
    expect(staged(), '索引没被清掉').toContain('A.txt')
  })

  // ★ 只倒索引:HEAD 和工作区**一个字节不动**。这三样里动错哪一样都是丢东西,
  //   而三样在界面上都不显眼。
  it('★ reset i(index):索引换了,HEAD 和工作区都没动', async () => {
    writeFileSync(join(repoDir, 'A.txt'), 'A 改了\n', 'utf8')
    git('add', '-A')
    const head = git2('rev-parse', 'HEAD').trim()
    const r = await call<{ ok: boolean; error: string; previous?: string }>('git:reset', {
      mode: 'index',
      ref: 'HEAD'
    })
    expect(r.ok, r.error).toBe(true)
    expect(git2('rev-parse', 'HEAD').trim(), 'HEAD 没动').toBe(head)
    expect(readFileSync(join(repoDir, 'A.txt'), 'utf8'), '工作区没动').toBe('A 改了\n')
    expect(staged(), '索引被清回 HEAD 的样子').toEqual([])
    // ⚠️ **不给 previous**:历史一条没变,给一个"退回 HEAD"的 sha 会让人以为刚才改写了什么。
    expect(r.previous).toBeUndefined()
  })

  it('branch n(checkout:false):分支建出来了,但人还在原来那条上', async () => {
    const cur = git2('branch', '--show-current').trim()
    const r = await call<GitOpResult>('git:create-branch', '不切过去的那条', { checkout: false })
    expect(r.ok, r.error).toBe(true)
    expect(git2('branch', '--list', '不切过去的那条').trim()).toContain('不切过去的那条')
    expect(git2('branch', '--show-current').trim(), '还在原来那条上').toBe(cur)
    // 不给 opts 时是老行为:建了并且切过去。
    const r2 = await call<GitOpResult>('git:create-branch', '切过去的那条')
    expect(r2.ok, r2.error).toBe(true)
    expect(git2('branch', '--show-current').trim()).toBe('切过去的那条')
    git('checkout', cur)
  })
})

// ── 标签与远端(2026-08-13,照 magit 的 `t` / `M` 补的)────────────────────────

describe('git:tag-* —— 打标签', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const tagsOnDisk = (): string[] => git2('tag', '-l').trim().split('\n').filter(Boolean)

  it('打一个轻量标签,列表里读得到', async () => {
    const r = await call<GitOpResult>('git:tag-create', 'v1.0', {})
    expect(r.ok, r.error).toBe(true)
    expect(tagsOnDisk()).toEqual(['v1.0'])
    const list = await call<GitTagList>('git:tags')
    expect(list.ok).toBe(true)
    expect(list.tags).toEqual(['v1.0'])
    // 轻量标签**不是**一个 tag 对象 —— 这正是它和带注释那种的区别。
    expect(git2('cat-file', '-t', 'v1.0').trim()).toBe('commit')
  })

  it('给了说明就是**带注释**的标签(一个真的 tag 对象)', async () => {
    const r = await call<GitOpResult>('git:tag-create', 'v2.0', { message: '第二版' })
    expect(r.ok, r.error).toBe(true)
    expect(git2('cat-file', '-t', 'v2.0').trim()).toBe('tag')
    expect(git2('tag', '-l', '--format=%(contents:subject)', 'v2.0').trim()).toBe('第二版')
  })

  // ★ 重名时**不许悄悄移动** —— 一个已经推出去的标签被移走,别人那边拉不到新的,
  //   而这件事没有任何本地痕迹。所以默认拒绝,并且那句话要指出 -f 在哪。
  it('★ 重名:默认拒绝并指路到 -f;开了 -f 才真的移动它', async () => {
    await call<GitOpResult>('git:tag-create', 'v1.0', {})
    const first = git2('rev-parse', 'v1.0').trim()
    execFileSync('git', ['commit', '--allow-empty', '-m', '又一条'], { cwd: repoDir, stdio: 'pipe' })

    const no = await call<GitOpResult>('git:tag-create', 'v1.0', {})
    expect(no.ok).toBe(false)
    expect(no.error).toContain('-f')
    expect(git2('rev-parse', 'v1.0').trim(), '没被移动').toBe(first)

    const yes = await call<GitOpResult>('git:tag-create', 'v1.0', { force: true })
    expect(yes.ok, yes.error).toBe(true)
    expect(git2('rev-parse', 'v1.0').trim(), '移到新的 HEAD 上了').not.toBe(first)
  })

  it('打在光标那条提交上(at),而不是 HEAD', async () => {
    const first = git2('rev-parse', 'HEAD').trim()
    execFileSync('git', ['commit', '--allow-empty', '-m', '后来的'], { cwd: repoDir, stdio: 'pipe' })
    const r = await call<GitOpResult>('git:tag-create', 'old', { at: first })
    expect(r.ok, r.error).toBe(true)
    expect(git2('rev-parse', 'old').trim()).toBe(first)
  })

  it('删标签:只动本地那份', async () => {
    await call<GitOpResult>('git:tag-create', 'gone', {})
    const r = await call<GitOpResult>('git:tag-delete', 'gone')
    expect(r.ok, r.error).toBe(true)
    expect(tagsOnDisk()).toEqual([])
  })

  it('名字不合法时一个字都不写进去', async () => {
    for (const bad of ['', '有 空格', '-开头', 'a..b', 'x.lock']) {
      const r = await call<GitOpResult>('git:tag-create', bad, {})
      expect(r.ok, `${bad} 应该被拒`).toBe(false)
    }
    expect(tagsOnDisk()).toEqual([])
  })
})

describe('git:remote-* —— 远端', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })

  it('加 / 列 / 改名 / 删', async () => {
    const add = await call<GitNetResult>('git:remote-add', 'origin', 'https://example.com/x.git', {})
    expect(add.ok, add.error).toBe(true)
    let list = await call<GitRemoteList>('git:remotes')
    expect(list.ok).toBe(true)
    expect(list.remotes).toEqual([{ name: 'origin', url: 'https://example.com/x.git' }])

    expect((await call<GitOpResult>('git:remote-rename', 'origin', 'upstream')).ok).toBe(true)
    list = await call<GitRemoteList>('git:remotes')
    expect(list.remotes.map((r) => r.name)).toEqual(['upstream'])

    expect((await call<GitOpResult>('git:remote-remove', 'upstream')).ok).toBe(true)
    expect((await call<GitRemoteList>('git:remotes')).remotes).toEqual([])
  })

  // ★ 每个远端在 `git remote -v` 里占两行(fetch / push)。收两行的话列表里会出现两个同名的,
  //   而人会以为自己配重了。
  it('★ 一个远端只出现一次(不是 fetch/push 两行)', async () => {
    git2('remote', 'add', 'origin', 'https://example.com/x.git')
    const list = await call<GitRemoteList>('git:remotes')
    expect(list.remotes.length).toBe(1)
  })

  it('名字与地址各自的闸:不合法的一个都不写进去', async () => {
    for (const [n, u] of [
      ['', 'https://a/b.git'],
      ['有 空格', 'https://a/b.git'],
      ['origin', ''],
      ['origin', '-上来就是选项'],
      ['origin', 'https://a/ b.git']
    ] as const) {
      const r = await call<GitNetResult>('git:remote-add', n, u, {})
      expect(r.ok, `${n} / ${u} 应该被拒`).toBe(false)
    }
    expect((await call<GitRemoteList>('git:remotes')).remotes).toEqual([])
  })

  // ★ 加上了但取回失败时,**两件事都要说** —— 只说失败的话人会再加一次,然后撞上
  //   "remote origin already exists",那时他完全不知道发生了什么。
  it('★ -f 取回失败:整条仍是 ok,而且话里同时有"加好了"和"取回没成"', async () => {
    const r = await call<GitNetResult>('git:remote-add', 'origin', 'https://127.0.0.1:1/nope.git', { fetch: true })
    expect(r.ok, r.error).toBe(true)
    expect(r.summary).toContain('加好了')
    expect(r.summary).toContain('取回没成')
    // 而且它**真的加上了**(这正是要两件事都说的理由)。
    expect((await call<GitRemoteList>('git:remotes')).remotes.map((x) => x.name)).toEqual(['origin'])
  }, 40_000)
})

// ── 分支的另外几条 + 只倒工作区(2026-08-14) ──────────────────────────────────

describe('git:branch-reset / branch-spinoff / reset-worktree', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const sha = (ref = 'HEAD'): string => git2('rev-parse', ref).trim()
  const commit = (name: string): void => {
    writeFileSync(join(repoDir, `${name}.txt`), `${name}\n`, 'utf8')
    git('add', '-A')
    git('commit', '-m', name)
  }

  // ★ 不是当前分支时**只动 ref** —— 工作区一个字节不动。动了的话人会以为"我只是挪了个
  //   分支指针"却发现手上的活儿没了。
  it('★ 倒别的分支:ref 挪了,工作区和 HEAD 都没动', async () => {
    commit('one')
    const first = sha()
    git('branch', 'side')
    commit('two')
    writeFileSync(join(repoDir, 'dirty.txt'), '改到一半\n', 'utf8')
    const head = sha()

    const r = await call<GitRewriteResult>('git:branch-reset', 'side', first, {})
    expect(r.ok, r.error).toBe(true)
    expect(sha('side')).toBe(first)
    expect(sha()).toBe(head)
    expect(readFileSync(join(repoDir, 'dirty.txt'), 'utf8'), '工作区没动').toBe('改到一半\n')
    // 退路要回带 —— 它是唯一走得回去的东西。
    expect(r.previous).toBeTruthy()
  })

  // ★ 是当前分支时它就是 reset --hard:**工作区脏着 + 没确认 ⇒ 必须拒绝**。
  //   这道闸在主进程,不是靠界面自觉(有人绕过界面直接调这条通道时它是唯一挡得住的)。
  it('★ 倒当前分支:工作区脏着又没确认 → 拒绝,而且一个字节没动', async () => {
    commit('one')
    const first = sha()
    commit('two')
    writeFileSync(join(repoDir, 'dirty.txt'), '改到一半\n', 'utf8')
    const head = sha()

    const no = await call<GitRewriteResult>('git:branch-reset', 'main', first, {})
    expect(no.ok).toBe(false)
    expect(no.error).toContain('确认')
    expect(sha()).toBe(head)
    expect(readFileSync(join(repoDir, 'dirty.txt'), 'utf8')).toBe('改到一半\n')

    const yes = await call<GitRewriteResult>('git:branch-reset', 'main', first, { confirmDestructive: true })
    expect(yes.ok, yes.error).toBe(true)
    expect(sha()).toBe(first)
  })

  // ★ spin-off 的两件事都要成:新分支拿走那几条,**原分支退回分叉点**。只做前一半的话
  //   两条分支指向同一个地方,而人以为自己"把活儿挪走了"。
  it('★ spin-off:新分支拿走没推的那几条,原分支退回分叉点', async () => {
    git('remote', 'add', 'origin', join(repoDir, '.git'))
    commit('base')
    const base = sha()
    // 造一个"上游":把 origin/main 指到 base 上。
    git('update-ref', 'refs/remotes/origin/main', base)
    git('branch', '--set-upstream-to=origin/main', 'main')
    commit('mine-1')
    commit('mine-2')
    const tip = sha()

    const r = await call<GitOpResult>('git:branch-spinoff', 'feature', {})
    expect(r.ok, r.error).toBe(true)
    expect(git2('branch', '--show-current').trim(), '切过去了').toBe('feature')
    expect(sha('feature'), '新分支拿着那两条').toBe(tip)
    expect(sha('main'), '原分支退回分叉点').toBe(base)
  })

  // ★ spin-out(不切过去)在工作区**脏**时会自动变成 spin-off,而且必须**说出来**。
  //   不说的话人以为"我按的是 S 怎么切过去了"。
  it('★ spin-out 遇到脏工作区:自动切过去,并且在 note 里说明', async () => {
    git('remote', 'add', 'origin', join(repoDir, '.git'))
    commit('base')
    git('update-ref', 'refs/remotes/origin/main', sha())
    git('branch', '--set-upstream-to=origin/main', 'main')
    commit('mine')
    writeFileSync(join(repoDir, 'dirty.txt'), '改到一半\n', 'utf8')

    const r = await call<GitOpResult>('git:branch-spinoff', 'feature', { checkout: false })
    expect(r.ok, r.error).toBe(true)
    expect(git2('branch', '--show-current').trim(), '自动切过去了').toBe('feature')
    expect(r.note ?? '', '而且说出来了').toContain('切过去')
    // 而且**没丢**那份改动 —— 这正是自动切换要防的事。
    expect(readFileSync(join(repoDir, 'dirty.txt'), 'utf8')).toBe('改到一半\n')
  })

  it('spin-off:名字已经存在时拒绝(不覆盖任何东西)', async () => {
    commit('one')
    git('branch', 'taken')
    const at = sha('taken')
    const r = await call<GitOpResult>('git:branch-spinoff', 'taken', {})
    expect(r.ok).toBe(false)
    expect(sha('taken')).toBe(at)
  })

  // ★ 只倒工作区:HEAD 和索引**一个字节不动**。这三样动错哪一样都是丢东西。
  it('★ reset-worktree:工作区换了,HEAD 和索引都没动', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v1')
    const first = sha()
    writeFileSync(join(repoDir, 'a.txt'), 'v2\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v2')
    const head = sha()
    // 索引里放一处改动,验它没被碰。
    writeFileSync(join(repoDir, 'staged.txt'), 'in index\n', 'utf8')
    git('add', 'staged.txt')

    const r = await call<GitOpResult>('git:reset-worktree', first, { confirmDestructive: true })
    expect(r.ok, r.error).toBe(true)
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8'), '工作区回到 v1').toBe('v1\n')
    expect(sha(), 'HEAD 没动').toBe(head)
    expect(git2('diff', '--cached', '--name-only').trim(), '索引没动').toContain('staged.txt')
  })

  it('reset-worktree:没确认就拒绝(它会覆盖没提交的改动)', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v1')
    writeFileSync(join(repoDir, 'a.txt'), '改到一半\n', 'utf8')
    const r = await call<GitOpResult>('git:reset-worktree', 'HEAD', {})
    expect(r.ok).toBe(false)
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('改到一半\n')
  })

  // ★ 临时索引**不许留在 .git 里**:留一个的话下一次 `git status` 不受影响(它读的是真索引),
  //   但 .git 里会慢慢积垃圾,而这种垃圾没人会去看。
  it('★ 跑完之后 .git 里不留临时索引', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v1')
    await call<GitOpResult>('git:reset-worktree', 'HEAD', { confirmDestructive: true })
    const left = execFileSync('ls', [join(repoDir, '.git')], { encoding: 'utf8' })
      .split('\n')
      .filter((x) => x.startsWith('selena-tmp-index'))
    expect(left).toEqual([])
  })
})

describe('git:stash-snapshot / stash-branch / stash-format-patch', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const stashCount = (): number => git2('stash', 'list').trim().split('\n').filter(Boolean).length

  // ★ 快照和「放一边」的**全部区别**就是做完之后工作区还在不在。这一条要是错了,
  //   人按 `z Z` 想的是"存个档继续干",结果手上的活儿全没了。
  it('★ 快照:存下来了,而且工作区一个字节没动', async () => {
    writeFileSync(join(repoDir, 'README.md'), '# 改过了\n', 'utf8')
    const r = await call<GitOpResult>('git:stash-snapshot', '存个档')
    expect(r.ok, r.error).toBe(true)
    expect(stashCount()).toBe(1)
    expect(readFileSync(join(repoDir, 'README.md'), 'utf8'), '工作区没动').toBe('# 改过了\n')
    // 对照:普通的「放一边」会把工作区清干净。
    await call<GitOpResult>('git:stash-push', {})
    expect(readFileSync(join(repoDir, 'README.md'), 'utf8')).toBe('# hi\n')
  })

  it('工作区干净时:说清"没什么可存的",而不是甩一句 refs 那层的话', async () => {
    const r = await call<GitOpResult>('git:stash-snapshot', '空的')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('干净')
    expect(stashCount()).toBe(0)
  })

  // ★ `z b` 从**那条 stash 当时的提交**上长,不是从当前 HEAD。落错基线的话改动会应用到
  //   一个完全不同的上下文上 —— 冲突还算好的,悄悄合得上才要命。
  it('★ z b:新分支落在那条储藏当时的提交上', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v1')
    const when = git2('rev-parse', 'HEAD').trim()
    writeFileSync(join(repoDir, 'a.txt'), '改到一半\n', 'utf8')
    await call<GitOpResult>('git:stash-push', {})
    // 之后又提交了一条 —— 现在 HEAD 和"当时"不是一个地方了。
    writeFileSync(join(repoDir, 'b.txt'), 'v2\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v2')

    const r = await call<GitOpResult>('git:stash-branch', 'from-stash', 0, {})
    expect(r.ok, r.error).toBe(true)
    expect(git2('branch', '--show-current').trim()).toBe('from-stash')
    // 新分支的**父**是当时那条(工作区改动作为未提交的改动躺在上面)。
    expect(git2('rev-parse', 'HEAD').trim()).toBe(when)
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('改到一半\n')
  })

  it('z B:从当前 HEAD 长,再把那条应用上去', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v1')
    writeFileSync(join(repoDir, 'a.txt'), '改到一半\n', 'utf8')
    await call<GitOpResult>('git:stash-push', {})
    writeFileSync(join(repoDir, 'b.txt'), 'v2\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'v2')
    const head = git2('rev-parse', 'HEAD').trim()

    const r = await call<GitOpResult>('git:stash-branch', 'here', 0, { here: true })
    expect(r.ok, r.error).toBe(true)
    expect(git2('rev-parse', 'HEAD').trim(), '从当前 HEAD 长').toBe(head)
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8')).toBe('改到一半\n')
  })

  // ★ 落点必须回给界面 —— 一句"导出成功"而不说导到哪儿等于没导。
  it('★ 导补丁:文件真的写出来了,而且回带了落点', async () => {
    writeFileSync(join(repoDir, 'README.md'), '# 改过了\n', 'utf8')
    await call<GitOpResult>('git:stash-push', {})
    const r = await call<GitOpResult & { path?: string }>('git:stash-format-patch', 0)
    expect(r.ok, r.error).toBe(true)
    expect(r.path, '回带了落点').toBeTruthy()
    expect(existsSync(r.path!)).toBe(true)
    expect(readFileSync(r.path!, 'utf8')).toContain('README.md')
  })

  it('没有那一条时说清楚(而不是写出一个空补丁)', async () => {
    const r = await call<GitOpResult & { path?: string }>('git:stash-format-patch', 7)
    expect(r.ok).toBe(false)
    expect(r.path).toBeUndefined()
  })
})

describe('merge 的 message / absorb + tag prune', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })

  const sideBranch = (): void => {
    git('checkout', '-b', 'side')
    writeFileSync(join(repoDir, 'side.txt'), 'side\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'side 那条')
    git('checkout', 'main')
  }

  it('给了 message 就用它当合并提交的说明', async () => {
    sideBranch()
    const r = await call<GitSequenceStart>('git:merge', 'side', { ff: 'no', message: '我自己写的合并说明' })
    expect(r.ok, r.error).toBe(true)
    expect(git2('log', '-1', '--format=%s').trim()).toBe('我自己写的合并说明')
  })

  // ★ absorb 的两件事都要成:合进来 **且** 那条分支没了。只做前一半的话人以为清理过了,
  //   而分支列表里还挂着它。
  it('★ absorb:合进来了,而且那条分支删掉了', async () => {
    sideBranch()
    const r = await call<GitSequenceStart>('git:merge', 'side', { absorb: true })
    expect(r.ok, r.error).toBe(true)
    expect(existsSync(join(repoDir, 'side.txt')), '合进来了').toBe(true)
    expect(git2('branch', '--list', 'side').trim(), '分支没了').toBe('')
    expect(r.note ?? '').toContain('side')
  })

  // ★ 停在冲突上时**不删** —— 那条分支还没真的被合进来,删了就是丢提交。
  it('★ absorb 撞上冲突:停在半路,而且那条分支还在', async () => {
    writeFileSync(join(repoDir, 'c.txt'), 'base\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'base')
    git('checkout', '-b', 'side')
    writeFileSync(join(repoDir, 'c.txt'), 'theirs\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'theirs')
    git('checkout', 'main')
    writeFileSync(join(repoDir, 'c.txt'), 'mine\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'mine')

    const r = await call<GitSequenceStart>('git:merge', 'side', { absorb: true })
    expect(r.ok, r.error).toBe(true)
    expect(r.conflicted).toBe(true)
    expect(git2('branch', '--list', 'side').trim(), '分支还在').toContain('side')
    execFileSync('git', ['merge', '--abort'], { cwd: repoDir, stdio: 'pipe' })
  })

  // ★ 远端一个标签都没有时**整条不做**:照字面"清掉本地多出来的"会把本地标签清光,
  //   而那多半只是"这个远端从没推过标签"。
  it('★ 远端没有任何标签:一个都不删,并且说清为什么', async () => {
    const bare = `${repoDir}-bare.git`
    execFileSync('git', ['init', '--bare', bare], { stdio: 'pipe' })
    git('remote', 'add', 'origin', bare)
    await call<GitOpResult>('git:tag-create', 'v1', {})
    const r = await call<GitNetResult>('git:tag-prune', 'origin')
    expect(r.ok, r.error).toBe(true)
    expect(r.summary ?? '').toContain('一个标签都没有')
    expect(git2('tag', '-l').trim(), '本地那个还在').toBe('v1')
    rmSync(bare, { recursive: true, force: true })
  }, 30_000)
})

describe('commit --reset-author + revert/cherry 自己写说明', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })

  it('--author 指定作者', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'x\n', 'utf8')
    git('add', '-A')
    const r = await call<GitOpResult>('git:commit', '换个作者', {
      stagedOnly: true,
      author: '别人 <other@example.com>'
    })
    expect(r.ok, r.error).toBe(true)
    expect(git2('log', '-1', '--format=%an <%ae>').trim()).toBe('别人 <other@example.com>')
  })

  // ★ `-e` 那条路是**两步**(--no-commit 之后自己 commit -m),所以要验的是**结果只有一条
  //   提交**、而且说明是我们给的那句。做成两条提交的话历史里凭空多一条,而那不可见。
  it('★ revert 带说明:一条提交,说明是给的那句', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '要被反做的')
    const target = git2('rev-parse', 'HEAD').trim()
    const before = git2('rev-list', '--count', 'HEAD').trim()

    const r = await call<GitSequenceStart>('git:revert', target, { message: '因为它把 CI 弄挂了' })
    expect(r.ok, r.error).toBe(true)
    expect(git2('log', '-1', '--format=%s').trim()).toBe('因为它把 CI 弄挂了')
    expect(Number(git2('rev-list', '--count', 'HEAD').trim()), '只多了一条').toBe(Number(before) + 1)
    // 而且**真的反做了** —— 只写说明不干活是这条最容易出的静默失效。
    expect(existsSync(join(repoDir, 'a.txt'))).toBe(false)
  })

  it('cherry-pick 带说明:同上', async () => {
    git('checkout', '-b', 'side')
    writeFileSync(join(repoDir, 'side.txt'), 'side\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '原来的说明')
    const target = git2('rev-parse', 'HEAD').trim()
    git('checkout', 'main')

    const r = await call<GitSequenceStart>('git:cherry-pick', target, { message: '我自己写的' })
    expect(r.ok, r.error).toBe(true)
    expect(git2('log', '-1', '--format=%s').trim()).toBe('我自己写的')
    expect(existsSync(join(repoDir, 'side.txt'))).toBe(true)
  })

  // ★ 撞上冲突时**不提交** —— 那时该由人解决完再自己提交。硬提交的话会把一份带冲突标记的
  //   文件提交进去,而那种提交事后极难发现。
  it('★ 带说明但撞上冲突:停在半路,没有多出一条提交', async () => {
    writeFileSync(join(repoDir, 'c.txt'), 'base\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'base')
    git('checkout', '-b', 'side')
    writeFileSync(join(repoDir, 'c.txt'), 'theirs\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'theirs')
    const target = git2('rev-parse', 'HEAD').trim()
    git('checkout', 'main')
    writeFileSync(join(repoDir, 'c.txt'), 'mine\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'mine')
    const before = git2('rev-list', '--count', 'HEAD').trim()

    const r = await call<GitSequenceStart>('git:cherry-pick', target, { message: '不该被用上' })
    expect(r.ok, r.error).toBe(true)
    expect(r.conflicted).toBe(true)
    expect(git2('rev-list', '--count', 'HEAD').trim(), '没多出提交').toBe(before)
    execFileSync('git', ['cherry-pick', '--abort'], { cwd: repoDir, stdio: 'pipe' })
  })
})

describe('commit A / n / W —— amend! 与 reword 型的 fixup', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const subjects = (): string[] => git2('log', '--format=%s').trim().split('\n')

  const target = (): string => {
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '目标那条')
    const t = git2('rev-parse', 'HEAD').trim()
    // 再来一条,让"折进去"真的要挪东西。
    writeFileSync(join(repoDir, 'b.txt'), 'b\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '后来的')
    return t
  }

  // ★ `A`(alter)造的是 `amend!`,而且**说明是我们给的那段** —— 说明没写进去的话,折进去时
  //   那条提交的说明不会变,而人以为改了。
  it('★ A:造一条 amend!,正文是给的说明', async () => {
    const t = target()
    writeFileSync(join(repoDir, 'a.txt'), 'v2\n', 'utf8')
    git('add', '-A')
    const r = await call<GitSequenceStart>('git:commit-fixup', t, { mode: 'amend', message: '改好之后的说明' })
    expect(r.ok, r.error).toBe(true)
    expect(subjects()[0]).toBe('amend! 目标那条')
    expect(git2('log', '-1', '--format=%b').trim()).toBe('改好之后的说明')
  })

  // ★ `W`(revise)**不要求暂存区里有东西** —— 它只换说明。要求了的话这条键在最常见的场景
  //   (什么都没改,只想改一句话)下直接用不了。
  it('★ W:暂存区空着也能挂(它只换说明)', async () => {
    const t = target()
    const r = await call<GitSequenceStart>('git:commit-fixup', t, { mode: 'reword', message: '换个说法' })
    expect(r.ok, r.error).toBe(true)
    expect(subjects()[0]).toBe('amend! 目标那条')
    expect(git2('log', '-1', '--format=%b').trim()).toBe('换个说法')
    // 而且它**不带内容**(reword 型)。
    expect(git2('show', '--stat', '--format=', 'HEAD').trim()).toBe('')
  })

  // 对照:别的三档照旧要求暂存区非空。
  it('f / s / A 在暂存区空着时照旧拒绝', async () => {
    const t = target()
    for (const mode of ['fixup', 'squash', 'amend']) {
      const r = await call<GitSequenceStart>('git:commit-fixup', t, { mode })
      expect(r.ok, `${mode} 应该被拒`).toBe(false)
      expect(r.kind).toBe('nothing-to-do')
    }
  })

  // ★ 折进去之后:那条 amend! 不见了,而且目标那条的**说明真的换了**。这是整条路的终点,
  //   前面每一步对了但这一步不对的话,人得到的是一条永远躺在历史里的 amend!。
  it('★ A 之后 autosquash:amend! 没了,目标那条的说明换成了新的', async () => {
    const t = target()
    writeFileSync(join(repoDir, 'a.txt'), 'v2\n', 'utf8')
    git('add', '-A')
    await call<GitSequenceStart>('git:commit-fixup', t, { mode: 'amend', message: '换好的说明' })
    const r = await call<GitSequenceStart>('git:rebase-start', { onto: `${t}^`, autosquash: true })
    expect(r.ok, r.error).toBe(true)
    expect(subjects().some((x) => x.startsWith('amend!')), 'amend! 折掉了').toBe(false)
    expect(subjects()).toContain('换好的说明')
    expect(readFileSync(join(repoDir, 'a.txt'), 'utf8'), '内容也并进去了').toBe('v2\n')
  })
})

describe('rebase 的 mark 模式 —— r m(停到那条)/ r k(删掉那条)', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const subjects = (): string[] => git2('log', '--reverse', '--format=%s').trim().split('\n')
  const commit = (name: string): string => {
    writeFileSync(join(repoDir, `${name}.txt`), `${name}\n`, 'utf8')
    git('add', '-A')
    git('commit', '-m', name)
    return git2('rev-parse', 'HEAD').trim()
  }

  // ★ `k`(drop)要**一步跑完** —— 插了 break 的话它会停在第一条上等人,而人按那个键的
  //   预期是"删完就完了"。所以这里同时验:那条没了 **且** 仓库不在中间态里。
  it('★ drop:那条从历史里没了,而且没停在半路', async () => {
    commit('base')
    const gone = commit('要删掉的')
    commit('后面的')
    const r = await call<GitSequenceStart>('git:rebase-start', {
      onto: `${gone}^`,
      mark: { hash: gone, cmd: 'drop' }
    })
    expect(r.ok, r.error).toBe(true)
    expect(r.stopped, '不该停下来').toBeFalsy()
    expect(subjects()).toEqual(['init', 'base', '后面的'])
    expect(existsSync(join(repoDir, '要删掉的.txt'))).toBe(false)
    expect(existsSync(join(repoDir, '.git', 'rebase-merge')), '不在中间态里').toBe(false)
  })

  // ★ `m`(edit)要**停在那一条上** —— 停错地方(比如停在第一条)的话人会对着另一条提交改。
  it('★ edit:停在那一条上,而且 HEAD 就是它', async () => {
    commit('base')
    const target = commit('要改的')
    commit('后面的')
    const r = await call<GitSequenceStart>('git:rebase-start', {
      onto: `${target}^`,
      mark: { hash: target, cmd: 'edit' }
    })
    expect(r.ok, r.error).toBe(true)
    expect(existsSync(join(repoDir, '.git', 'rebase-merge')), '停在半路了').toBe(true)
    expect(git2('log', '-1', '--format=%s').trim(), 'HEAD 正是那一条').toBe('要改的')
    execFileSync('git', ['rebase', '--abort'], { cwd: repoDir, stdio: 'pipe' })
  })

  // ★ todo 里找不到那条 → **整次 rebase 被放弃**,而不是照原样跑完。后者会静默地什么都
  //   没改,而人以为改了。
  it('★ 目标不在这次 rebase 的范围里:整次放弃,历史一个字节没动', async () => {
    const outside = commit('范围外的')
    commit('base')
    const from = commit('起点')
    const before = git2('rev-parse', 'HEAD').trim()
    const r = await call<GitSequenceStart>('git:rebase-start', {
      onto: `${from}^`,
      mark: { hash: outside, cmd: 'drop' }
    })
    expect(r.ok).toBe(false)
    expect(git2('rev-parse', 'HEAD').trim(), '历史没动').toBe(before)
    expect(existsSync(join(repoDir, '.git', 'rebase-merge')), '也没留下中间态').toBe(false)
  })

  it('cmd 只认 edit / drop', async () => {
    const t = commit('x')
    const r = await call<GitSequenceStart>('git:rebase-start', {
      onto: `${t}^`,
      mark: { hash: t, cmd: 'pick' }
    })
    // 认不出的 cmd 会被整条 mark 丢掉 → 退化成普通 rebase(不会拿一个乱值去改 todo)。
    expect(r.ok, r.error).toBe(true)
    expect(subjects()).toContain('x')
  })
})

describe('git:cherry-move —— 搬一条提交(A h / A d / A n / A s)', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const subjectsOf = (ref: string): string[] => git2('log', '--reverse', '--format=%s', ref).trim().split('\n')
  const commit = (name: string): string => {
    writeFileSync(join(repoDir, `${name}.txt`), `${name}\n`, 'utf8')
    git('add', '-A')
    git('commit', '-m', name)
    return git2('rev-parse', 'HEAD').trim()
  }

  // ★ 「搬」和「捡」的区别就是**原处还在不在**。只捡不删的话人以为搬走了,而两边各有一份。
  it('★ donate:那条到了目标分支上,而且**从来源分支上没了**', async () => {
    commit('base')
    git('branch', 'target')
    const moving = commit('要搬走的')
    const r = await call<GitOpResult>('git:cherry-move', moving, { from: 'main', to: 'target' })
    expect(r.ok, r.error).toBe(true)
    expect(subjectsOf('target'), '到了目标分支上').toContain('要搬走的')
    expect(subjectsOf('main'), '来源分支上没了').not.toContain('要搬走的')
    expect(git2('branch', '--show-current').trim(), '你留在原地').toBe('main')
  })

  // ★ 搬**历史中间**那一条 —— 这正是 update-ref 那种简化做法会出错的地方(它会把后面的
  //   提交一起丢掉,而且不报错)。
  it('★ 搬中间那一条:它没了,而它后面的提交还在', async () => {
    commit('base')
    git('branch', 'target')
    const middle = commit('中间那条')
    commit('后面的')
    const r = await call<GitOpResult>('git:cherry-move', middle, { from: 'main', to: 'target' })
    expect(r.ok, r.error).toBe(true)
    expect(subjectsOf('main')).toEqual(['init', 'base', '后面的'])
    expect(subjectsOf('target')).toContain('中间那条')
  })

  it('spinoff:新分支从「那条之前」长,做完停在新分支上', async () => {
    commit('base')
    const moving = commit('甩出去的')
    const r = await call<GitOpResult>('git:cherry-move', moving, {
      from: 'main',
      to: 'spun',
      createAt: `${moving}^`,
      checkoutDst: true
    })
    expect(r.ok, r.error).toBe(true)
    expect(git2('branch', '--show-current').trim()).toBe('spun')
    expect(subjectsOf('spun')).toEqual(['init', 'base', '甩出去的'])
    expect(subjectsOf('main')).toEqual(['init', 'base'])
  })

  it('harvest(from 不给)= 只捡过来,原处不动', async () => {
    commit('base')
    git('checkout', '-b', 'side')
    const c = commit('别处那条')
    git('checkout', 'main')
    const r = await call<GitOpResult>('git:cherry-move', c, { to: 'main' })
    expect(r.ok, r.error).toBe(true)
    expect(subjectsOf('main')).toContain('别处那条')
    expect(subjectsOf('side'), '原处还在').toContain('别处那条')
  })

  // ★ 工作区脏着**直接拒绝**:这条路要切两次分支,而切分支在脏工作区上会失败或者把改动
  //   带过去 —— 两种都是在"做到一半"的时候出事。
  it('★ 工作区脏着:一步都不做,并且指路到 z z', async () => {
    commit('base')
    git('branch', 'target')
    const c = commit('x')
    writeFileSync(join(repoDir, 'dirty.txt'), '改到一半\n', 'utf8')
    const before = git2('rev-parse', 'HEAD').trim()
    const r = await call<GitOpResult>('git:cherry-move', c, { from: 'main', to: 'target' })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('z z')
    expect(git2('rev-parse', 'HEAD').trim()).toBe(before)
    expect(git2('branch', '--show-current').trim()).toBe('main')
  })
})

describe('git:merge-preview / merge-dissolve', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const commit = (name: string, file = name): void => {
    writeFileSync(join(repoDir, `${file}.txt`), `${name}\n`, 'utf8')
    git('add', '-A')
    git('commit', '-m', name)
  }

  // ★ preview 的全部意义是"我还没决定要不要合" —— 所以它**一个字节都不能动**。
  //   真 merge 一次再 abort 的做法在这条断言上会立刻露馅。
  it('★ preview:报告出来了,而且工作区/HEAD/索引一个字节没动', async () => {
    commit('base')
    git('checkout', '-b', 'side')
    commit('那边的', 'theirs')
    git('checkout', 'main')
    commit('这边的', 'mine')
    const head = git2('rev-parse', 'HEAD').trim()

    const r = await call<GitOpResult>('git:merge-preview', 'side')
    expect(r.ok, r.error).toBe(true)
    expect(r.note ?? '').toContain('没有冲突')
    expect(git2('rev-parse', 'HEAD').trim()).toBe(head)
    expect(git2('status', '--porcelain').trim(), '工作区干净').toBe('')
    expect(existsSync(join(repoDir, 'theirs.txt')), '那边的文件没被写进来').toBe(false)
  })

  it('★ preview 认得出冲突,并说是哪几个文件', async () => {
    commit('base', 'c')
    git('checkout', '-b', 'side')
    writeFileSync(join(repoDir, 'c.txt'), 'theirs\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'theirs')
    git('checkout', 'main')
    writeFileSync(join(repoDir, 'c.txt'), 'mine\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'mine')

    const r = await call<GitOpResult>('git:merge-preview', 'side')
    expect(r.ok, r.error).toBe(true)
    expect(r.note ?? '').toContain('有冲突')
    expect(r.note ?? '').toContain('c.txt')
    expect(git2('status', '--porcelain').trim(), '还是没动工作区').toBe('')
  })

  it('preview:已经在里面了要单独说(和"没冲突"是两件事)', async () => {
    commit('base')
    git('branch', 'old')
    const r = await call<GitOpResult>('git:merge-preview', 'old')
    expect(r.ok, r.error).toBe(true)
    expect(r.note ?? '').toContain('已经在当前分支里')
  })

  // ★ dissolve 的三件事都要成:合进去、原分支没了、你停在目标上。
  it('★ dissolve:并进去了、当前分支删了、人在目标分支上', async () => {
    commit('base')
    git('branch', 'target')
    git('checkout', '-b', 'feature')
    commit('功能', 'feat')
    const r = await call<GitOpResult>('git:merge-dissolve', 'target', {})
    expect(r.ok, r.error).toBe(true)
    expect(git2('branch', '--show-current').trim()).toBe('target')
    expect(git2('branch', '--list', 'feature').trim(), 'feature 删掉了').toBe('')
    expect(existsSync(join(repoDir, 'feat.txt')), '内容并进来了').toBe(true)
  })

  it('dissolve:目标就是自己 / 工作区脏 → 一步都不做', async () => {
    commit('base')
    expect((await call<GitOpResult>('git:merge-dissolve', 'main', {})).ok).toBe(false)
    git('branch', 'target')
    writeFileSync(join(repoDir, 'dirty.txt'), 'x\n', 'utf8')
    const r = await call<GitOpResult>('git:merge-dissolve', 'target', {})
    expect(r.ok).toBe(false)
    expect(git2('branch', '--show-current').trim()).toBe('main')
  })
})

describe('git:config-read / config-write —— 白名单内的 git config', () => {
  type Read = { ok: boolean; values: Record<string, string>; error: string }

  it('写了能读回来;留空 = 删掉那一项', async () => {
    expect((await call<GitOpResult>('git:config-write', 'branch', 'main', 'description', '主干')).ok).toBe(true)
    expect((await call<Read>('git:config-read', 'branch', 'main')).values['description']).toBe('主干')
    expect((await call<GitOpResult>('git:config-write', 'branch', 'main', 'description', '')).ok).toBe(true)
    expect((await call<Read>('git:config-read', 'branch', 'main')).values['description']).toBeUndefined()
  })

  // ★ 「没配」和「配成空」是两件事:前者用 git 的默认,后者是显式的空。读回来时**没配的键
  //   根本不出现** —— 给成空串的话界面会把"用默认"画成"设成了空"。
  it('★ 没配过的键根本不出现在 values 里', async () => {
    const r = await call<Read>('git:config-read', 'branch', 'main')
    expect(r.ok).toBe(true)
    expect('description' in r.values).toBe(false)
  })

  // ★★ 白名单是这条路唯一的闸。放开的话 `core.editor` / `core.hooksPath` /
  //    `credential.helper` 都能被写 —— 那三个各自都能变成一次远程代码执行或凭据泄露。
  it('★★ 白名单外的键一个都写不进去', async () => {
    for (const [scope, name, key] of [
      ['repo', undefined, 'core.editor'],
      ['repo', undefined, 'core.hooksPath'],
      ['repo', undefined, 'credential.helper'],
      ['branch', 'main', 'core.editor'],
      ['remote', 'origin', 'url; rm -rf /'],
      ['nope', undefined, 'pull.rebase']
    ] as const) {
      const r = await call<GitOpResult>('git:config-write', scope, name, key, '坏东西')
      expect(r.ok, `${scope}/${key} 应该被拒`).toBe(false)
    }
    // 而且盘上**真的**一个字都没写进去。
    const raw = readFileSync(join(repoDir, '.git', 'config'), 'utf8')
    expect(raw).not.toContain('editor')
    expect(raw).not.toContain('hooksPath')
    expect(raw).not.toContain('credential')
  })

  it('分支名 / 远端名不合法时也拒绝(键是拼出来的,那一段同样要过闸)', async () => {
    for (const [scope, name] of [
      ['branch', '有 空格'],
      ['branch', '-开头'],
      ['remote', 'a b'],
      ['remote', '有;分号']
    ] as const) {
      const r = await call<GitOpResult>('git:config-write', scope, name, scope === 'branch' ? 'rebase' : 'url', 'x')
      expect(r.ok, `${scope}/${name} 应该被拒`).toBe(false)
    }
  })

  it('仓库级那几项也能读写', async () => {
    expect((await call<GitOpResult>('git:config-write', 'repo', undefined, 'pull.rebase', 'true')).ok).toBe(true)
    expect((await call<Read>('git:config-read', 'repo')).values['pull.rebase']).toBe('true')
  })
})

describe('git:worktree-* —— 同一个仓库开在几个目录上', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  type List = {
    ok: boolean
    items: { path: string; head: string; branch: string; bare: boolean; locked: boolean }[]
    error: string
  }

  it('列表里第一条是主工作树,分支名是短名', async () => {
    const r = await call<List>('git:worktrees')
    expect(r.ok, r.error).toBe(true)
    expect(r.items.length).toBe(1)
    // ⚠️ 短名而不是 refs/heads/main —— porcelain 给的是全名,那一段切在主进程里。
    expect(r.items[0].branch).toBe('main')
    expect(r.items[0].head).toMatch(/^[0-9a-f]{40}$/)
  })

  it('新建分支 + worktree:目录出来了,列表里多一条', async () => {
    const at = `${repoDir}-wt`
    const r = await call<GitOpResult>('git:worktree-add', at, { newBranch: 'wt-branch' })
    expect(r.ok, r.error).toBe(true)
    expect(existsSync(join(at, 'README.md'))).toBe(true)
    const l = await call<List>('git:worktrees')
    expect(l.items.map((x) => x.branch)).toContain('wt-branch')
    rmSync(at, { recursive: true, force: true })
    git2('worktree', 'prune')
  })

  // ★ **不带 `--force`** —— 强删等于把另一个目录里没提交的活儿悄悄删掉,而那个目录当时
  //   可能根本没开着,人看不到自己丢了什么。这条钉住那个"不给"。
  it('★ 里面有没提交的改动时:删不掉,而且那个目录还在', async () => {
    const at = `${repoDir}-wt2`
    expect((await call<GitOpResult>('git:worktree-add', at, { newBranch: 'wt2' })).ok).toBe(true)
    writeFileSync(join(at, 'README.md'), '# 改到一半\n', 'utf8')
    const r = await call<GitOpResult>('git:worktree-remove', at)
    expect(r.ok, '应该被 git 拒绝').toBe(false)
    expect(existsSync(join(at, 'README.md')), '目录还在').toBe(true)
    expect(readFileSync(join(at, 'README.md'), 'utf8'), '改动也还在').toBe('# 改到一半\n')
    rmSync(at, { recursive: true, force: true })
    git2('worktree', 'prune')
  })

  it('干净的能删掉', async () => {
    const at = `${repoDir}-wt3`
    expect((await call<GitOpResult>('git:worktree-add', at, { newBranch: 'wt3' })).ok).toBe(true)
    expect((await call<GitOpResult>('git:worktree-remove', at)).ok).toBe(true)
    expect(existsSync(at)).toBe(false)
  })

  it('路径 / 分支名不合法时一步都不做', async () => {
    for (const bad of ['', '-开头']) {
      expect((await call<GitOpResult>('git:worktree-add', bad, {})).ok, `${bad} 应该被拒`).toBe(false)
    }
    expect((await call<GitOpResult>('git:worktree-add', `${repoDir}-x`, { newBranch: '有 空格' })).ok).toBe(false)
    expect((await call<List>('git:worktrees')).items.length).toBe(1)
  })
})

describe('git:submodule-* / git:subtree —— 把别人的仓库放进来(magit 的 o / O)', () => {
  /** 当上游用的那个小仓库(本地目录当地址)。 */
  let upstream = ''

  beforeEach(() => {
    upstream = mkdtempSync(join(tmpdir(), 'selena-git-up-'))
    const up = (...a: string[]): void => {
      execFileSync('git', a, { cwd: upstream, stdio: 'pipe' })
    }
    up('init')
    up('checkout', '-b', 'main')
    up('config', 'user.email', 'up@example.com')
    up('config', 'user.name', 'Up')
    up('config', 'commit.gpgsign', 'false')
    writeFileSync(join(upstream, 'lib.txt'), 'v1\n', 'utf8')
    up('add', '-A')
    up('commit', '-m', '上游第一条')
    // ⚠️ 新版 git 默认**禁掉 file:// 传输**(CVE-2022-39253)。测试里拿本地目录当地址,
    //    不开这一格的话 `submodule add` 会一句 "transport 'file' not allowed" 拒掉 ——
    //    那是测试环境的事,不是被测代码的事。
    //    只能走**环境变量**这一路:`submodule add` 真正做 clone 的是它 fork 出去的子进程,
    //    父仓库 .git/config 里那条它读不到(实测照样 128);GIT_CONFIG_* 会沿着 env 传下去。
    process.env.GIT_CONFIG_COUNT = '1'
    process.env.GIT_CONFIG_KEY_0 = 'protocol.file.allow'
    process.env.GIT_CONFIG_VALUE_0 = 'always'
  })
  afterEach(() => {
    delete process.env.GIT_CONFIG_COUNT
    delete process.env.GIT_CONFIG_KEY_0
    delete process.env.GIT_CONFIG_VALUE_0
    rmSync(upstream, { recursive: true, force: true })
  })

  const list = (): Promise<GitSubmoduleList> => call<GitSubmoduleList>('git:submodules')

  it('没有子模块时:ok 但是空表(不是失败)', async () => {
    const r = await list()
    expect(r.ok, r.error).toBe(true)
    expect(r.items).toEqual([])
  })

  it('加一个:路径 / 地址 / sha 都对得上,而且已经在暂存区里', async () => {
    const r = await call<GitNetResult>('git:submodule-add', upstream, 'vendor/lib')
    expect(r.ok, r.error).toBe(true)
    const l = await list()
    expect(l.items.length).toBe(1)
    expect(l.items[0].path).toBe('vendor/lib')
    expect(l.items[0].url).toBe(upstream)
    expect(l.items[0].sha).toMatch(/^[0-9a-f]{40}$/)
    expect(l.items[0].state).toBe('ok')
    // ⚠️ `submodule add` **自己 stage**。摘要里那句"已经在暂存区里"就是靠这一条钉住的 ——
    //    说错的话人会以为还得自己按 s,然后发现按了也没变化。
    const s = await status()
    expect(s.files.map((f) => f.path).sort()).toEqual(['.gitmodules', 'vendor/lib'])
    expect(s.files.every((f) => f.staged)).toBe(true)
  })

  // ★ 这条钉的是「登记」和「拉起」的分界 —— 菜单上 `r` 和 `p` 的全部区别。
  it('★ deinit 之后目录是空的、登记还在;populate 能拉回来', async () => {
    expect((await call<GitNetResult>('git:submodule-add', upstream, 'vendor/lib')).ok).toBe(true)
    expect(existsSync(join(repoDir, 'vendor/lib/lib.txt'))).toBe(true)
    // ⚠️ 得先提交:`submodule add` 把 .gitmodules 和那条 gitlink 留在暂存区里,而 deinit 撞见
    //    暂存区里有这一条就退 128("has changes staged in the index")。这不是我们的闸,
    //    是 git 自己的 —— 我们**刻意没给 `--force`**,所以这条路只能先提交。
    git('commit', '-m', '加子模块')

    const de = await call<GitOpResult>('git:submodule-unpopulate', 'vendor/lib')
    expect(de.ok, de.error).toBe(true)
    expect(existsSync(join(repoDir, 'vendor/lib/lib.txt')), '内容应该没了').toBe(false)
    const after = await list()
    expect(after.items.length, '登记还在').toBe(1)
    expect(after.items[0].state, '状态要变成"还没拉起来"').toBe('uninitialized')

    // 四档共用一条通道,模式是第一个参数(路径留空 = 全部)。
    const pop = await call<GitNetResult>('git:submodule-update', 'populate', undefined)
    expect(pop.ok, pop.error).toBe(true)
    expect(existsSync(join(repoDir, 'vendor/lib/lib.txt')), '拉回来了').toBe(true)
    expect((await list()).items[0].state).toBe('ok')
  })

  it('register 只写 .git/config,盘上一个字节不动', async () => {
    expect((await call<GitNetResult>('git:submodule-add', upstream, 'vendor/lib')).ok).toBe(true)
    git('commit', '-m', '加子模块') // 同上:deinit 不接受暂存区里还挂着这一条
    expect((await call<GitOpResult>('git:submodule-unpopulate', 'vendor/lib')).ok).toBe(true)
    // deinit 顺手把 .git/config 里那条地址也抹了 —— 这正是 register 要补回来的东西。
    expect(() => execFileSync('git', ['config', '--get', 'submodule.vendor/lib.url'], { cwd: repoDir, stdio: 'pipe' })).toThrow()

    const r = await call<GitNetResult>('git:submodule-update', 'register', undefined)
    expect(r.ok, r.error).toBe(true)
    const cfg = execFileSync('git', ['config', '--get', 'submodule.vendor/lib.url'], { cwd: repoDir, encoding: 'utf8' })
    expect(cfg.trim(), '地址抄进 .git/config 了').toBe(upstream)
    expect(existsSync(join(repoDir, 'vendor/lib/lib.txt')), '⚠️ 但盘上还是空的').toBe(false)
  })

  // ★ 「子模块停在别的提交上」是这张表最该说出来的一件事(`+` 那一档)。
  it('★ 子模块里 checkout 到别处:state 变成 modified', async () => {
    expect((await call<GitNetResult>('git:submodule-add', upstream, 'vendor/lib')).ok).toBe(true)
    const sub = join(repoDir, 'vendor/lib')
    const inSub = (...a: string[]): string =>
      execFileSync('git', a, { cwd: sub, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    writeFileSync(join(sub, 'lib.txt'), 'v2\n', 'utf8')
    inSub('config', 'user.email', 'up@example.com')
    inSub('config', 'user.name', 'Up')
    inSub('config', 'commit.gpgsign', 'false')
    inSub('add', '-A')
    inSub('commit', '-m', '子模块里又提了一条')

    const l = await list()
    expect(l.items[0].state).toBe('modified')
    // ⚠️ 实测:`git submodule status` 给的是**子模块此刻停的那条**(所以这里等于子模块的 HEAD),
    //    不是父仓库记的那条;`+` 只是在说"这两条对不上"。界面上的话得照这个意思写。
    expect(l.items[0].sha).toBe(inSub('rev-parse', 'HEAD').trim())
    // 而父仓库记的确实还是老那条 —— 从索引里读才看得见。
    expect(execFileSync('git', ['rev-parse', ':vendor/lib'], { cwd: repoDir, encoding: 'utf8' }).trim()).not.toBe(
      l.items[0].sha
    )
  })

  // ★ 提交详情里点开一个子模块文件:emacs-magit 画的是 `-/+Subproject commit <sha>`,
  //   我们这边曾经是一片空白 —— gitlink 没有 blob,`git show <hash>:<path>` 两侧都失败,
  //   和「这一侧本来就没有这个文件」长得一模一样,不专门分辨就会真的什么都不画。
  it('★ 提交详情里的子模块 bump:commit-file-diff 给出 Subproject commit 两行,不是空白', async () => {
    expect((await call<GitNetResult>('git:submodule-add', upstream, 'vendor/lib')).ok).toBe(true)
    git('commit', '-m', '加子模块')
    const addSha = execFileSync('git', ['rev-parse', ':vendor/lib'], { cwd: repoDir, encoding: 'utf8' }).trim()

    const sub = join(repoDir, 'vendor/lib')
    const inSub = (...a: string[]): string =>
      execFileSync('git', a, { cwd: sub, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    writeFileSync(join(sub, 'lib.txt'), 'v2\n', 'utf8')
    inSub('config', 'user.email', 'up@example.com')
    inSub('config', 'user.name', 'Up')
    inSub('config', 'commit.gpgsign', 'false')
    inSub('add', '-A')
    inSub('commit', '-m', '子模块里又提了一条')
    const bumpSha = inSub('rev-parse', 'HEAD').trim()

    git('add', 'vendor/lib')
    git('commit', '-m', 'bump vendor/lib')
    const hash = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

    const d = await call<GitCommitFileDiff>('git:commit-file-diff', hash, 'vendor/lib', undefined)
    expect(d.ok, JSON.stringify(d)).toBe(true)
    expect(d.truncated).toBe(false)
    expect(d.before).toBe(`Subproject commit ${addSha}\n`)
    expect(d.after).toBe(`Subproject commit ${bumpSha}\n`)

    // 同一件事在**文件列表**上也要说得出来 —— 那条命令本来就要跑,两个 sha 是白送的。
    const det = await call<GitCommitDetail>('git:commit-detail', hash)
    const row = det!.files.find((f) => f.path === 'vendor/lib')
    expect(row!.submodule, JSON.stringify(det!.files)).toBe(true)
    expect(row!.subFrom).toBe(addSha)
    expect(row!.subTo).toBe(bumpSha)
    // ★ `git diff --raw` **默认把 sha 缩到 7 位**,而根提交那条分支走的 diff-tree 给的是完整
    //   40 位。不统一不会报错,只会在某天拿去和一个完整 sha 比较时静悄悄地不相等 ——
    //   这条钉的就是 `--abbrev=40` 那个 flag 还在。
    expect(row!.subFrom).toHaveLength(40)
    expect(row!.subTo).toHaveLength(40)
    // 普通文件不许被认成子模块(模式位判据别写反了)。
    expect(det!.files.find((f) => f.path === '.gitmodules')?.submodule).toBeUndefined()
  })

  // ★ 「文件历史」那条路自己造 GitCommitFile,里头没有 submodule 这一格(git.tsx 的
  //   fileHistory)。所以判断必须留在主进程那一侧 —— 这条模拟的就是那个调用形状。
  it('★ 调用方什么都不告诉它,commit-file-diff 也得自己认出子模块', async () => {
    expect((await call<GitNetResult>('git:submodule-add', upstream, 'vendor/lib')).ok).toBe(true)
    git('commit', '-m', '加子模块')
    const hash = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
    const addSha = execFileSync('git', ['rev-parse', 'HEAD:vendor/lib'], { cwd: repoDir, encoding: 'utf8' }).trim()

    const d = await call<GitCommitFileDiff>('git:commit-file-diff', hash, 'vendor/lib', undefined)
    expect(d.ok).toBe(true)
    // 这条提交**加进来**这个子模块 —— 旧的一侧本来就不存在,是空的(不是"读不到")。
    expect(d.before).toBe('')
    expect(d.after).toBe(`Subproject commit ${addSha}\n`)
  })

  it('彻底移掉:要确认;确认之后 .gitmodules 里那条也没了', async () => {
    expect((await call<GitNetResult>('git:submodule-add', upstream, 'vendor/lib')).ok).toBe(true)
    git('commit', '-m', '加子模块')

    const no = await call<GitOpResult>('git:submodule-remove', 'vendor/lib', false)
    expect(no.ok, '没确认不许动').toBe(false)
    expect((await list()).items.length, '一步都没做').toBe(1)

    const yes = await call<GitOpResult>('git:submodule-remove', 'vendor/lib', true)
    expect(yes.ok, yes.error).toBe(true)
    expect((await list()).items).toEqual([])
    expect(existsSync(join(repoDir, '.gitmodules')) && readFileSync(join(repoDir, '.gitmodules'), 'utf8').includes('vendor/lib')).toBe(false)
  })

  it('地址 / 路径不合法时一步都不做', async () => {
    for (const bad of ['', '-e/x', '/abs', '../跑出去']) {
      expect((await call<GitNetResult>('git:submodule-add', upstream, bad)).ok, `路径 ${bad} 应该被拒`).toBe(false)
    }
    for (const bad of ['', '-upload-pack=x', 'has space']) {
      expect((await call<GitNetResult>('git:submodule-add', bad, 'vendor/x')).ok, `地址 ${bad} 应该被拒`).toBe(false)
    }
    expect((await list()).items).toEqual([])
  })

  // ★ subtree 和 submodule 的分界:内容**真的进这个仓库的历史**,不用 init 任何东西。
  it('★ subtree add:文件直接在工作区里,而且没有 .gitmodules', async () => {
    const r = await call<GitNetResult>('git:subtree', 'add', {
      prefix: 'vendor/sub',
      repo: upstream,
      ref: 'main',
      squash: true
    })
    expect(r.ok, r.error).toBe(true)
    expect(readFileSync(join(repoDir, 'vendor/sub/lib.txt'), 'utf8')).toBe('v1\n')
    expect(existsSync(join(repoDir, '.gitmodules')), '⚠️ subtree 不产生 .gitmodules').toBe(false)
    expect((await list()).items, '在子模块表里也不该露面').toEqual([])
    // 已经是一条提交了(不是待暂存的改动)—— 这正是 add 和 submodule add 的区别。
    expect((await status()).files).toEqual([])
  })

  it('subtree pull:上游的新提交合得进来', async () => {
    expect(
      (await call<GitNetResult>('git:subtree', 'add', { prefix: 'vendor/sub', repo: upstream, ref: 'main', squash: true })).ok
    ).toBe(true)
    writeFileSync(join(upstream, 'lib.txt'), 'v2\n', 'utf8')
    execFileSync('git', ['add', '-A'], { cwd: upstream, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', '上游第二条'], { cwd: upstream, stdio: 'pipe' })

    const r = await call<GitNetResult>('git:subtree', 'pull', { prefix: 'vendor/sub', repo: upstream, ref: 'main', squash: true })
    expect(r.ok, r.error).toBe(true)
    expect(readFileSync(join(repoDir, 'vendor/sub/lib.txt'), 'utf8')).toBe('v2\n')
  })

  it('subtree 的三格参数不合法时一步都不做', async () => {
    const bad = [
      { prefix: '', repo: upstream, ref: 'main' },
      { prefix: '../跑出去', repo: upstream, ref: 'main' },
      { prefix: 'vendor/x', repo: '', ref: 'main' },
      { prefix: 'vendor/x', repo: upstream, ref: '' },
      { prefix: 'vendor/x', repo: upstream, ref: '有 空格' }
    ]
    for (const o of bad) {
      expect((await call<GitNetResult>('git:subtree', 'add', o)).ok, `${JSON.stringify(o)} 应该被拒`).toBe(false)
    }
    expect(existsSync(join(repoDir, 'vendor')), '一个目录都不该建出来').toBe(false)
  })
})

describe('git:init / git:note-* (magit 的 I / T)', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  type NoteRead = { ok: boolean; note: string; error: string }

  // ★ 已经是仓库时**直接拒绝**:`git init` 在已有仓库里是"重新初始化",而那句话对着一个
  //   按了 I 的人毫无意义,还会让他以为出事了。
  it('★ 已经是仓库:拒绝,并且说的是人话', async () => {
    const r = await call<GitOpResult>('git:init')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('已经是')
    expect(r.kind).toBe('nothing-to-do')
  })

  it('写 note、读回来、留空删掉', async () => {
    const h = git2('rev-parse', 'HEAD').trim()
    expect((await call<GitOpResult>('git:note-write', h, '这条是给自己看的')).ok).toBe(true)
    expect((await call<NoteRead>('git:note-read', h)).note).toBe('这条是给自己看的')
    // 再写一次要能覆盖(不给 -f 的话 git 会撞 "Found existing notes")。
    expect((await call<GitOpResult>('git:note-write', h, '改了一版')).ok).toBe(true)
    expect((await call<NoteRead>('git:note-read', h)).note).toBe('改了一版')
    expect((await call<GitOpResult>('git:note-write', h, '')).ok).toBe(true)
    expect((await call<NoteRead>('git:note-read', h)).note).toBe('')
  })

  // ★ 「没有 note」**不是错误** —— 回 ok:true + 空串。判成错误的话界面会画一句红字,
  //   而"这条提交没写过 note"是常态。
  it('★ 没有 note 时是 ok:true + 空串,不是失败', async () => {
    const h = git2('rev-parse', 'HEAD').trim()
    const r = await call<NoteRead>('git:note-read', h)
    expect(r.ok).toBe(true)
    expect(r.note).toBe('')
    expect(r.error).toBe('')
  })

  it('本来就没有 note 时删它也算成功(不是错误)', async () => {
    const h = git2('rev-parse', 'HEAD').trim()
    expect((await call<GitOpResult>('git:note-write', h, '')).ok).toBe(true)
  })
})

describe('git:bisect-* —— 二分找坏提交(magit 的 B)', () => {
  type Bisect = {
    ok: boolean
    active: boolean
    log: string
    good: number
    bad: number
    skipped: number
    firstBad: string
    error: string
  }
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  /** 在 beforeEach 那条 init 之上再堆 7 条,好让二分真的有得分。 */
  const stack = (): string[] => {
    const shas: string[] = []
    for (let i = 1; i <= 7; i++) {
      writeFileSync(join(repoDir, `c${i}.txt`), `${i}\n`, 'utf8')
      git('add', `c${i}.txt`)
      git('commit', '-m', `c${i}`)
      shas.push(git2('rev-parse', 'HEAD').trim())
    }
    return shas
  }

  // ★ 「没在 bisect 里」**不是错误**:`git bisect log` 那时退非 0,拿它当失败的话状态页每次
  //   刷新都会画一句红字,而"没在二分"是常态。
  it('★ 没在 bisect 里:ok:true + active:false,不是失败', async () => {
    const b = await call<Bisect>('git:bisect-state')
    expect(b.ok).toBe(true)
    expect(b.active).toBe(false)
    expect(b.error).toBe('')
  })

  it('start 之后 active:true,并在 note 里说还剩几步', async () => {
    stack()
    const r = await call<GitOpResult>('git:bisect-start', 'HEAD', 'HEAD~7')
    expect(r.ok).toBe(true)
    // 「还剩几步」只在**命令输出**里,文件里没有 —— 所以它必须走 note。
    expect(r.note).toMatch(/^Bisecting: /)
    const b = await call<Bisect>('git:bisect-state')
    expect(b.active).toBe(true)
    expect(b.good).toBe(1)
    expect(b.bad).toBe(1)
  })

  it('good / bad 一路标下去,计数跟着涨', async () => {
    stack()
    await call<GitOpResult>('git:bisect-start', 'HEAD', 'HEAD~7')
    const r = await call<GitOpResult>('git:bisect-mark', 'good', undefined)
    expect(r.ok).toBe(true)
    const b = await call<Bisect>('git:bisect-state')
    expect(b.good).toBe(2)
    expect(b.log).toContain('git bisect start')
  })

  it('skip 也记在账本上', async () => {
    stack()
    await call<GitOpResult>('git:bisect-start', 'HEAD', 'HEAD~7')
    expect((await call<GitOpResult>('git:bisect-mark', 'skip', undefined)).ok).toBe(true)
    expect((await call<Bisect>('git:bisect-state')).skipped).toBe(1)
  })

  // ★ 这条是整块的重点:**找到了不等于结束了**。git 打完 "is the first bad commit" 之后
  //   BISECT_* 那一堆还在、HEAD 还游离着 —— 所以 active 仍然是 true,而那句"还要按 r"
  //   必须由我们自己说(git 不说)。
  it('★ 定位到之后仍然 active:true,并且 note 里点名还得收摊', async () => {
    const shas = stack()
    // c7 是最后一条(HEAD),c1..c7 里让 c4(shas[3])开始变坏。
    await call<GitOpResult>('git:bisect-start', 'HEAD', 'HEAD~7')
    // 一路标:比 c4 早的算好、c4 及以后算坏。最多 7 步,够到底了。
    let guard = 0
    let note = ''
    while (guard++ < 10) {
      const head = git2('rev-parse', 'HEAD').trim()
      const bad = shas.indexOf(head) >= 3
      const r = await call<GitOpResult>('git:bisect-mark', bad ? 'bad' : 'good', undefined)
      expect(r.ok).toBe(true)
      note = r.note ?? ''
      if (note.includes('第一条坏的')) break
    }
    expect(note).toContain('第一条坏的')
    expect(note).toContain('按 r')
    const b = await call<Bisect>('git:bisect-state')
    expect(b.active).toBe(true)
    expect(b.firstBad).toBe(shas[3])
  })

  it('reset 之后 active:false,而且回到了 main', async () => {
    stack()
    await call<GitOpResult>('git:bisect-start', 'HEAD', 'HEAD~7')
    const r = await call<GitOpResult>('git:bisect-mark', 'reset', undefined)
    expect(r.ok).toBe(true)
    expect((await call<Bisect>('git:bisect-state')).active).toBe(false)
    expect(git2('rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main')
  })

  // ★ 没开始就按 g:git 那时印的是一句英文 usage 并退 1,屏幕上看着像"按了没反应"。
  //   拦在我们这一层,给一句中文 + `nothing-to-do`。
  it('★ 没在 bisect 里按 good:一句中文的拒绝,不是 git 的 usage', async () => {
    const r = await call<GitOpResult>('git:bisect-mark', 'good', undefined)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('没有正在进行')
    expect(r.kind).toBe('nothing-to-do')
  })

  // reset 是唯一允许在"没开始"时按的 —— 收摊本来就该随时能按。
  it('没在 bisect 里按 reset:放行(git 自己当无事发生)', async () => {
    expect((await call<GitOpResult>('git:bisect-mark', 'reset', undefined)).ok).toBe(true)
  })

  it('两端只要有一端不合法就拒绝,一条 git 都不发', async () => {
    expect((await call<GitOpResult>('git:bisect-start', 'HEAD', '')).ok).toBe(false)
    expect((await call<GitOpResult>('git:bisect-start', '--upload-pack=evil', 'HEAD~1')).ok).toBe(false)
    expect((await call<Bisect>('git:bisect-state')).active).toBe(false)
  })
})

describe('git:clone —— 克一个仓库下来(magit 的 C)', () => {
  let sandbox = ''
  beforeEach(() => {
    ADDED.length = 0
    sandbox = mkdtempSync(join(tmpdir(), 'selena-clone-'))
  })
  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true })
  })

  it('克下来,并且登记成项目', async () => {
    const dest = join(sandbox, 'copy')
    const r = await call<GitNetResult>('git:clone', repoDir, dest, {})
    expect(r.ok).toBe(true)
    expect(existsSync(join(dest, '.git'))).toBe(true)
    expect(existsSync(join(dest, 'README.md'))).toBe(true)
    expect(ADDED).toEqual([dest])
    expect(r.summary).toContain('登记成项目')
  })

  // ★ 目标目录已经在时**我们自己拒**,不交给 git:git 肯用一个空目录,而那个空目录多半是
  //   手滑打错的路径 —— 克完就散在盘上没人管。
  it('★ 目标目录已经在:拒绝(哪怕它是空的)', async () => {
    const dest = join(sandbox, 'empty')
    mkdirSync(dest)
    const r = await call<GitNetResult>('git:clone', repoDir, dest, {})
    expect(r.ok).toBe(false)
    expect(r.error).toContain('已经在了')
    expect(ADDED).toEqual([])
  })

  it('上一层不在时说的是上一层,不是 git 的原话', async () => {
    const r = await call<GitNetResult>('git:clone', repoDir, join(sandbox, 'a', 'b', 'c'), {})
    expect(r.ok).toBe(false)
    expect(r.error).toContain('先建好上一层')
  })

  // ★ bare 里没有工作区,项目那一侧打不开 —— 所以克得下来但**不登记**。
  it('★ --bare:克得下来,但不登记成项目', async () => {
    const dest = join(sandbox, 'mirror.git')
    const r = await call<GitNetResult>('git:clone', repoDir, dest, { bare: true })
    expect(r.ok).toBe(true)
    expect(existsSync(join(dest, 'HEAD'))).toBe(true)
    expect(existsSync(join(dest, 'README.md'))).toBe(false)
    expect(ADDED).toEqual([])
  })

  // ★ `--depth` 对**本地路径**的 clone 是**静默失效**的(git 走 local transport,只印一句
  //   warning 就当没看见)。要它真的浅克隆必须写成 `file://` —— 这一条在这儿钉住,免得哪天
  //   有人看见"给了 depth 却克回来一整部历史"以为是我们丢了参数。
  it('★ --depth 对本地路径静默失效,file:// 才真的浅', async () => {
    writeFileSync(join(repoDir, 'b.txt'), 'b\n', 'utf8')
    git('add', 'b.txt')
    git('commit', '-m', 'second')
    const count = (d: string): string =>
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: d, encoding: 'utf8' }).trim()

    const plain = join(sandbox, 'shallow-local')
    expect((await call<GitNetResult>('git:clone', repoDir, plain, { depth: 1 })).ok).toBe(true)
    expect(count(plain)).toBe('2') // ← 给了 depth,拿到的仍是全部

    const viaUrl = join(sandbox, 'shallow-url')
    expect((await call<GitNetResult>('git:clone', `file://${repoDir}`, viaUrl, { depth: 1 })).ok).toBe(true)
    expect(count(viaUrl)).toBe('1')
  })

  it('相对路径 / 不是整数的 depth:拒绝', async () => {
    expect((await call<GitNetResult>('git:clone', repoDir, 'copy', {})).ok).toBe(false)
    expect((await call<GitNetResult>('git:clone', repoDir, join(sandbox, 'x'), { depth: 'abc' })).ok).toBe(false)
    expect((await call<GitNetResult>('git:clone', '', join(sandbox, 'y'), {})).ok).toBe(false)
    expect(ADDED).toEqual([])
  })
})

describe('git:format-patch / am / apply-patch (magit 的 W / w)', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  type Files = { ok: boolean; files: string[]; error: string }

  const commit = (name: string): void => {
    writeFileSync(join(repoDir, `${name}.txt`), `${name}\n`, 'utf8')
    git('add', '-A')
    git('commit', '-m', name)
  }

  // ★ 导出必须回带**文件名** —— 一句"导出成功"而不说导到哪儿等于没导(同 stash 那条)。
  it('★ format-patch:文件真的写出来了,而且回带了名字', async () => {
    commit('第一条')
    commit('第二条')
    const r = await call<GitOpResult & { files?: string[] }>('git:format-patch', '2')
    expect(r.ok, r.error).toBe(true)
    expect(r.files?.length).toBe(2)
    for (const f of r.files ?? []) expect(existsSync(join(repoDir, f)), `${f} 在盘上`).toBe(true)
  })

  // ★ 范围里没有提交时 git **退 0 且什么都不打** —— 不特判的话界面会说"导出成功"而盘上
  //   一个文件都没有。
  it('★ 范围里没提交:说清楚,而不是假装成功', async () => {
    const r = await call<GitOpResult & { files?: string[] }>('git:format-patch', 'HEAD..HEAD')
    expect(r.ok).toBe(false)
    expect(r.kind).toBe('nothing-to-do')
  })

  // ★ `am` **产生提交**,而且作者/说明来自补丁 —— 这正是它和 `apply` 的全部区别。
  it('★ am:提交出来了,说明来自补丁', async () => {
    commit('要导出的')
    const made = await call<GitOpResult & { files?: string[] }>('git:format-patch', '1')
    const patch = (made.files ?? [])[0]
    // 回退一条,再用补丁打回来。
    git('reset', '--hard', 'HEAD~1')
    expect(existsSync(join(repoDir, '要导出的.txt'))).toBe(false)

    const r = await call<GitSequenceStart>('git:am', [patch], {})
    expect(r.ok, r.error).toBe(true)
    expect(git2('log', '-1', '--format=%s').trim()).toBe('要导出的')
    expect(existsSync(join(repoDir, '要导出的.txt'))).toBe(true)
  })

  // ★ `apply` **不产生提交** —— 混起来的代价是历史里少了原作者,而那不可见。
  it('★ apply:改动铺到工作区了,但一条提交都没多', async () => {
    commit('要导出的')
    const made = await call<GitOpResult & { files?: string[] }>('git:format-patch', '1')
    const patch = (made.files ?? [])[0]
    git('reset', '--hard', 'HEAD~1')
    const before = git2('rev-list', '--count', 'HEAD').trim()

    const r = await call<GitOpResult>('git:apply-patch', patch, {})
    expect(r.ok, r.error).toBe(true)
    expect(existsSync(join(repoDir, '要导出的.txt')), '铺到工作区了').toBe(true)
    expect(git2('rev-list', '--count', 'HEAD').trim(), '没多出提交').toBe(before)
    // 而且**没进索引**(这条路的用处是"先看看它改了什么")。
    expect(git2('diff', '--cached', '--name-only').trim()).toBe('')
  })

  // ★★ 补丁名的闸:`..` 和绝对路径都不许 —— 这一格直接进 argv,放开等于让渲染层读写仓库外
  //    的任意文件。
  it('★★ 补丁名不许有 .. / 绝对路径 / - 开头', async () => {
    for (const bad of ['../../etc/passwd', '/etc/passwd', '-x', '']) {
      expect((await call<GitSequenceStart>('git:am', [bad], {})).ok, `${bad} 应该被拒`).toBe(false)
      expect((await call<GitOpResult>('git:apply-patch', bad, {})).ok, `${bad} 应该被拒`).toBe(false)
    }
  })

  it('patch-files 只列仓库根下的 .patch / .diff', async () => {
    commit('x')
    await call<GitOpResult>('git:format-patch', '1')
    const r = await call<Files>('git:patch-files')
    expect(r.ok, r.error).toBe(true)
    expect(r.files.length).toBeGreaterThan(0)
    expect(r.files.every((f) => /\.(patch|diff)$/i.test(f))).toBe(true)
  })
})

/**
 * `git:commit-detail` 的**文件列表** —— 2026-09-20 之前这一块一条真机测试都没有,而它底下那个
 * parser 刚从 `--name-status` 换成 `--raw`(理由见 status.ts 的 parseRawDiff)。
 * 换 parser 的风险不在"子模块认不认得出",而在**原本好好的那几类被解歪了还不报错**:
 * 改名少一个路径、根提交走另一条命令、合并提交整个变空。所以这几条都得钉住。
 */
describe('git:commit-detail 的文件列表 —— --raw 解析的四类记录', () => {
  const detailOf = (h: string): Promise<GitCommitDetail | null> => call<GitCommitDetail>('git:commit-detail', h)
  const head = (): string => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

  it('改动 / 新增 / 删除三类都认得', async () => {
    writeFileSync(join(repoDir, 'keep.txt'), 'k\n', 'utf8')
    writeFileSync(join(repoDir, 'gone.txt'), 'g\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '底子')
    writeFileSync(join(repoDir, 'keep.txt'), 'k2\n', 'utf8')
    writeFileSync(join(repoDir, 'added.txt'), 'a\n', 'utf8')
    unlinkSync(join(repoDir, 'gone.txt'))
    git('add', '-A')
    git('commit', '-m', '三类齐活')

    const d = await detailOf(head())
    const by = new Map(d!.files.map((f) => [f.path, f.status]))
    expect(by.get('keep.txt')).toBe('M')
    expect(by.get('added.txt')).toBe('A')
    expect(by.get('gone.txt')).toBe('D')
  })

  // ★ 改名那条记录比别的**多跟一个路径**(`R100\0old\0new\0`)—— 解析器少吃一个 token 的话,
  //   后面所有记录全部错位,而错位的结果照样是一份像模像样的文件列表。
  it('★ 改名:status 是 R,旧路径在 renamedFrom 上,且后面那条记录没被吃掉', async () => {
    writeFileSync(join(repoDir, 'old.txt'), 'x'.repeat(200), 'utf8')
    git('add', '-A')
    git('commit', '-m', '先有 old')
    git('mv', 'old.txt', 'new.txt')
    writeFileSync(join(repoDir, 'tail.txt'), 't\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '改名 + 再加一个')

    const d = await detailOf(head())
    const r = d!.files.find((f) => f.path === 'new.txt')
    expect(r, JSON.stringify(d!.files)).toBeTruthy()
    expect(r!.status).toBe('R')
    expect(r!.renamedFrom).toBe('old.txt')
    // 错位的话这一条会整个不见 —— 它就是那个"吃多了一个 token"的探针。
    expect(d!.files.some((f) => f.path === 'tail.txt')).toBe(true)
  })

  // ★ 根提交没有父,走的是 `diff-tree --root` 那条**另一个子命令** —— 两条分支的输出格式必须
  //   能被同一个解析器吃下去。
  it('★ 根提交:照样列得出文件(走的是 diff-tree --root 那条分支)', async () => {
    const root = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8'
    }).trim()
    const d = await detailOf(root)
    expect(d!.parents).toEqual([])
    expect(d!.files.map((f) => f.path)).toEqual(['README.md'])
    expect(d!.files[0].status).toBe('A')
  })

  // ★★ 合并提交:`diff-tree <merge>` 不带 -m/-c/--cc 时**一个字都不输出**,而"没输出"在上层
  //    会被读成"这条提交没有改动"—— 一条合并提交因此整个变空,还不报错。rawFilesOf 就是为了
  //    这件事才在有父时必须写成 `diff <parent> <hash>`。
  it('★★ 合并提交列得出第一父口径的改动,不是空列表', async () => {
    writeFileSync(join(repoDir, 'base.txt'), 'b\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'base')
    git('checkout', '-b', 'side')
    writeFileSync(join(repoDir, 'side.txt'), 's\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'side 改了一个')
    git('checkout', 'main')
    git('merge', '--no-ff', '-m', '并进来', 'side')

    const d = await detailOf(head())
    expect(d!.parents.length, '这确实是一条合并提交').toBe(2)
    expect(d!.files.map((f) => f.path), '相对第一父,side.txt 是新进来的').toEqual(['side.txt'])
  })
})

// ── git:range-detail ────────────────────────────────────────────────────────
describe('git:range-detail · 两条 ref 之间那一屏的头一帧', () => {
  const detail = (from: string, to: string, symmetric: boolean): Promise<GitRangeDetail> =>
    call<GitRangeDetail>('git:range-detail', { from, to, symmetric })

  /** main 改 a.txt,topic 改 b.txt —— 两边各动一个文件,好分辨。 */
  function diverge(): void {
    writeFileSync(join(repoDir, 'a.txt'), 'a1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'a')
    git('checkout', '-b', 'topic')
    writeFileSync(join(repoDir, 'b.txt'), 'b1\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'b')
    git('checkout', 'main')
    writeFileSync(join(repoDir, 'a.txt'), 'a2\n', 'utf8')
    git('commit', '-am', 'a 又改')
  }

  it('★★ 两个点和三个点给的是两份不同的文件列表 —— 少了这条,`...` 写成 `..` 永远没人发现', async () => {
    diverge()
    const two = await detail('main', 'topic', false)
    const three = await detail('main', 'topic', true)
    expect(two.ok, two.error).toBe(true)
    expect(three.ok, three.error).toBe(true)
    // 两个点:topic 相对 main 既多了 b.txt,又"少了"main 那一次对 a.txt 的改。
    expect(two.files.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt'])
    // 三个点:从共同祖先算起,只有 topic 自己干的那一件。
    expect(three.files.map((f) => f.path)).toEqual(['b.txt'])
    // ★★ 条数两边都是 1(topic 自己那一条)。钉这条是因为 `rev-list` 的 `A...B` 是
    //    **对称差** —— 和 `diff` 的三个点不是一个意思。照抄 spec 递给 rev-list 的话
    //    这里会是 2(把 main 那条也数进来),而它照样成功、照样是个像模像样的数字。
    expect(three.commits, '三个点:共同祖先到 topic').toBe(1)
    expect(two.commits, '两个点:topic 有而 main 没有的').toBe(1)
  })

  it('★ 两端解析不了时是 ok:false + 说得出是哪一端,不是一个空列表', async () => {
    const r = await detail('main', 'no-such-thing', false)
    expect(r.ok).toBe(false)
    expect(r.files).toEqual([])
    // 「没差别」和「你打错了名字」在屏幕上长得一模一样 —— 所以必须点名。
    expect(r.error).toContain('no-such-thing')
  })

  it('★ symmetric 不是布尔就整个拒 —— 不许悄悄按两个点算', async () => {
    const r = await call<GitRangeDetail>('git:range-detail', { from: 'main', to: 'main' })
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
  })

  it('★ 选项样子的 ref 被 safeRef 挡掉(它是原样拼进 A..B 一个 token 的)', async () => {
    for (const bad of ['--output=/tmp/x', '-x', '', 'a b']) {
      expect((await detail(bad, 'main', false)).ok, `${bad} 应该被拒`).toBe(false)
    }
  })

  it('两端一样:ok,文件列表空,commits 是 0(这是"没差别",不是失败)', async () => {
    const r = await detail('main', 'main', false)
    expect(r.ok).toBe(true)
    expect(r.files).toEqual([])
    expect(r.commits).toBe(0)
    expect(r.fromHash).toBe(r.toHash)
    expect(r.fromHash).toMatch(/^[0-9a-f]{40}$/)
  })
})

// ── 「只存一半」(magit 的 `z w` / `z I` / `z W`)────────────────────────────────
//
// ⚠️ 这一组**必须跑真 git 的往返**(存进去 → 铲平 → 取回来 → 比内容)。这条路是我们手工
//    `write-tree` / `commit-tree` 拼出来的三父提交,而拼错的表现**不是报错**:存下来了、
//    `stash list` 上也有、看着一切正常,直到取回时才发现少了一半改动。断几句字符串等于没测。
describe('git:stash-half —— 只存一半(手工拼的三父 stash)', () => {
  const git2 = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repoDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const staged = (): string[] => git2('diff', '--cached', '--name-only').trim().split('\n').filter(Boolean)
  const unstaged = (): string[] => git2('diff', '--name-only').trim().split('\n').filter(Boolean)
  const stashCount = (): number => git2('stash', 'list').trim().split('\n').filter(Boolean).length
  const read = (f: string): string => readFileSync(join(repoDir, f), 'utf8')
  const half = (opts: Record<string, unknown>): Promise<GitOpResult> => call<GitOpResult>('git:stash-half', opts)

  // 每条用例的地形都一样:A.txt 的改动**已暂存**,B.txt 的改动**没暂存**。
  // 两个都必须是**已跟踪**的文件 —— 未跟踪的文件 `git diff` 根本不列,拿它当对照是空对空。
  beforeEach(() => {
    writeFileSync(join(repoDir, 'A.txt'), 'A0\n', 'utf8')
    writeFileSync(join(repoDir, 'B.txt'), 'B0\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', 'seed')
    writeFileSync(join(repoDir, 'A.txt'), 'A1 已暂存\n', 'utf8')
    git('add', 'A.txt')
    writeFileSync(join(repoDir, 'B.txt'), 'B1 没暂存\n', 'utf8')
  })

  it('★ z W(只工作区的快照):一个字节不动,而且取回时**只**带回没暂存的那半', async () => {
    const r = await half({ part: 'worktree', keep: true })
    expect(r.ok, r.error).toBe(true)
    expect(stashCount()).toBe(1)
    expect(read('A.txt'), '工作区没动').toBe('A1 已暂存\n')
    expect(read('B.txt'), '工作区没动').toBe('B1 没暂存\n')
    expect(staged(), '索引没被碰过').toEqual(['A.txt'])
    // 往返:把地形铲平再取回来 —— 回来的必须**只有** B 那一半。
    git('reset', '--hard', 'HEAD')
    git2('stash', 'pop')
    expect(read('B.txt'), '没暂存的那半回来了').toBe('B1 没暂存\n')
    expect(read('A.txt'), '已暂存的那半不该在这条 stash 里').toBe('A0\n')
  })

  it('★ z I(只索引的快照):一个字节不动,而且取回时**只**带回已暂存的那半', async () => {
    const r = await half({ part: 'index', keep: true })
    expect(r.ok, r.error).toBe(true)
    expect(stashCount()).toBe(1)
    expect(read('A.txt')).toBe('A1 已暂存\n')
    expect(read('B.txt')).toBe('B1 没暂存\n')
    expect(staged(), '索引没被碰过').toEqual(['A.txt'])
    git('reset', '--hard', 'HEAD')
    git2('stash', 'pop')
    expect(read('A.txt'), '已暂存的那半回来了').toBe('A1 已暂存\n')
    expect(read('B.txt'), '没暂存的那半不该在这条 stash 里').toBe('B0\n')
  })

  // ★ 这是三条里**唯一**会动手的:存完之后要把工作区按索引还原。做法必须是 `checkout -- .`
  //   而不是 `reset --hard` —— 后者连索引一起清掉,正好毁掉这条命令的全部意义。
  it('★ z w(只放工作区那些):没暂存的那半被收走,**已暂存的还在索引里**', async () => {
    const r = await half({ part: 'worktree', keep: false })
    expect(r.ok, r.error).toBe(true)
    expect(stashCount()).toBe(1)
    expect(read('B.txt'), 'B 回到索引的样子').toBe('B0\n')
    expect(read('A.txt'), 'A 还是暂存的那个样子').toBe('A1 已暂存\n')
    expect(staged(), '索引里那半留着 —— 这条命令的全部意义').toEqual(['A.txt'])
    expect(unstaged(), '手上没有"改了没暂存"的东西了').toEqual([])
    git2('stash', 'pop')
    expect(read('B.txt'), '取回来了').toBe('B1 没暂存\n')
    expect(read('A.txt'), 'A 那半自始至终没被动过').toBe('A1 已暂存\n')
  })

  it('z w 带 -u:未跟踪的跟着走并且取回时回来;不带 -u 就原地不动', async () => {
    writeFileSync(join(repoDir, 'C.txt'), 'C\n', 'utf8')
    const r1 = await half({ part: 'worktree', keep: false, include: 'none' })
    expect(r1.ok, r1.error).toBe(true)
    expect(existsSync(join(repoDir, 'C.txt')), '没开 -u:未跟踪的留在原地').toBe(true)
    const r2 = await half({ part: 'worktree', keep: false, include: 'untracked' })
    expect(r2.ok, r2.error).toBe(true)
    expect(existsSync(join(repoDir, 'C.txt')), '开了 -u:被收走了').toBe(false)
    git2('stash', 'pop')
    expect(read('C.txt'), '取回时回来').toBe('C\n')
  })

  it('z I:`-u` / `-a` 一律当没给 —— 未跟踪的按定义就不在索引里', async () => {
    writeFileSync(join(repoDir, 'C.txt'), 'C\n', 'utf8')
    const r = await half({ part: 'index', keep: true, include: 'all' })
    expect(r.ok, r.error).toBe(true)
    git('reset', '--hard', 'HEAD')
    rmSync(join(repoDir, 'C.txt')) // 先挪开:要证明它不是从 stash 里回来的
    git2('stash', 'pop')
    expect(existsSync(join(repoDir, 'C.txt')), 'C 没被存进去').toBe(false)
    expect(read('A.txt')).toBe('A1 已暂存\n')
  })

  it('那一半是空的:说清"没什么可存的",而且一条 stash 都不写', async () => {
    git('reset', '--hard', 'HEAD')
    const a = await half({ part: 'index', keep: true })
    expect(a.ok).toBe(false)
    expect(a.error).toContain('已暂存')
    expect(a.kind).toBe('nothing-to-do')
    const b = await half({ part: 'worktree', keep: true })
    expect(b.ok).toBe(false)
    expect(b.error).toContain('没暂存')
    expect(stashCount(), '一条都没写进去').toBe(0)
  })

  // ⚠️ 白名单的**默认档要落在"什么都不动"那一边**:认不出来的 `keep` 要是落到 false,
  //    一次版本错配就能把工作区清掉。
  it('keep 给了个认不出来的值:落在**不动工作区**那一档', async () => {
    const r = await call<GitOpResult>('git:stash-half', { part: 'worktree', keep: 'yes-please' })
    expect(r.ok, r.error).toBe(true)
    expect(read('B.txt'), '工作区没动').toBe('B1 没暂存\n')
    expect(unstaged()).toContain('B.txt')
  })

  it('说明里标着是哪一半 —— 两条 stash 在列表上长得一模一样,不标就分不清', async () => {
    await half({ part: 'index', keep: true })
    await half({ part: 'worktree', keep: true })
    const list = git2('stash', 'list')
    expect(list).toContain('只索引')
    expect(list).toContain('只工作区')
  })
})

// ── git:refs / git:cherries (magit 的 `y` / `Y`)────────────────────────────────
describe('git:refs —— 一次把三段 ref 取回来', () => {
  const refs = (): Promise<GitRefList> => call<GitRefList>('git:refs')

  it('本地分支带上 HEAD 标记和提交标题', async () => {
    const r = await refs()
    expect(r.ok, r.error).toBe(true)
    expect(r.branches.map((b) => b.name)).toEqual(['main'])
    const [main] = r.branches
    expect(main.isHead).toBe(true)
    expect(main.subject).toBe('init')
    expect(main.hash).toMatch(/^[0-9a-f]{40}$/)
    expect(r.remotes).toEqual([]) // 没有远端就是空,不是失败
  })

  // ★★ annotated tag 的 `%(objectname)` 是 **tag 对象自己**的 sha,和它指的提交对不上;
  //    `%(contents:subject)` 是打标签时写的那句话,不是提交标题。屏幕上的样子是一条
  //    "点进去什么都没有"的 ref —— 而且完全不报错。所以一律优先取 deref 过的那一对。
  it('★★ annotated tag 取的是它指的提交,不是 tag 对象自己', async () => {
    git('tag', '-a', 'v1', '-m', '这是标签自己的说明')
    git('tag', 'light') // 轻量标签:没有 tag 对象,得退回本体
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
    const tagObj = execFileSync('git', ['rev-parse', 'v1'], { cwd: repoDir, encoding: 'utf8' }).trim()
    expect(tagObj).not.toBe(head) // 前提:这两个确实不是一个东西

    const r = await refs()
    const v1 = r.tags.find((t) => t.name === 'v1')!
    expect(v1.hash, 'annotated tag 要 deref 到提交').toBe(head)
    expect(v1.subject, '要提交标题,不是打标签时写的话').toBe('init')
    const light = r.tags.find((t) => t.name === 'light')!
    expect(light.hash, '轻量标签本来就指着提交').toBe(head)
    expect(light.subject).toBe('init')
  })

  describe('有远端时', () => {
    let bare = ''
    beforeEach(() => {
      bare = mkdtempSync(join(tmpdir(), 'selena-git-bare-'))
      execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare, stdio: 'pipe' })
      git('remote', 'add', 'origin', bare)
      git('push', '-q', '-u', 'origin', 'main')
    })
    afterEach(() => {
      if (bare) rmSync(bare, { recursive: true, force: true })
      bare = ''
    })

    it('★ 跳过 refs/remotes/*/HEAD —— 它是别名,不跳的话同一条提交出现两次', async () => {
      // clone 才会有 origin/HEAD;这里手工造一条,效果一样。
      git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
      const r = await refs()
      expect(r.remotes.map((x) => x.name)).toEqual(['origin/main'])
    })

    it('★ upstream 的领先/落后读得出来', async () => {
      writeFileSync(join(repoDir, 'x.txt'), 'x\n', 'utf8')
      git('add', '-A')
      git('commit', '-m', '本地又提了一条')
      const [main] = (await refs()).branches
      expect(main.upstream).toBe('origin/main')
      expect(main.ahead).toBe(1)
      expect(main.behind).toBe(0)
      expect(main.gone).toBe(false)
    })

    // ★ 远端把分支删了之后,`%(upstream:track)` 给的是 `[gone]` —— 不是 `[ahead 0]`。
    //   读不出这一档的话屏幕上写着 ↑0 ↓0,意思正好反过来("我是最新的")。
    it('★ 远端那条 ref 没了就是 gone,不是 ahead/behind 都是 0', async () => {
      git('checkout', '-b', 'tmp')
      git('push', '-q', '-u', 'origin', 'tmp')
      execFileSync('git', ['branch', '-D', 'tmp'], { cwd: bare, stdio: 'pipe' })
      git('fetch', '-q', '--prune', 'origin')
      const tmp = (await refs()).branches.find((b) => b.name === 'tmp')!
      expect(tmp.gone).toBe(true)
      expect(tmp.upstream).toBe('origin/tmp')
    })
  })
})

describe('git:cherries —— 上游少了我的哪些提交', () => {
  const cherries = (up: unknown, head?: unknown): Promise<GitCherryList> =>
    call<GitCherryList>('git:cherries', up, head)

  /**
   * main 上一条「甲」,topic 从分叉点岔出去、先自己提一条「丙」,再把「甲」cherry-pick
   * 过来,最后又提一条「乙」。
   *
   * ⚠️ topic 必须**先岔开**(那条「丙」不能省):直接从分叉点 cherry-pick「甲」的话,
   *    parent、树、作者、信息全都和 main 上那条一模一样,同一秒内连 committer date 都
   *    相同 —— 算出来就是**同一个 sha**,这条测试等于什么都没证明(实测踩过)。
   */
  function setup(): void {
    writeFileSync(join(repoDir, 'a.txt'), 'a\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '甲')
    const jia = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
    git('checkout', '-q', '-b', 'topic', 'HEAD~1')
    writeFileSync(join(repoDir, 'c.txt'), 'c\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '丙') // 先岔开,下面那次 cherry-pick 才会是另一个 sha
    git('cherry-pick', jia) // 同一份改动,不同的 sha
    writeFileSync(join(repoDir, 'b.txt'), 'b\n', 'utf8')
    git('add', '-A')
    git('commit', '-m', '乙')
  }

  // ★★ 这一条是整个 `Y` 的意义所在:比的是 **patch-id 不是 sha**。按 sha 比的话「甲」
  //    会算成"上游还没有",而它的改动早就在 main 上了 —— 于是人跑去再推一次,推出一条
  //    重复的提交。
  it('★★ 按 patch-id 比:cherry-pick 过去的算 `-`,自己新加的算 `+`', async () => {
    setup()
    const r = await cherries('main')
    expect(r.ok, r.error).toBe(true)
    const byMark = Object.fromEntries(r.commits.map((c) => [c.subject, c.mark]))
    expect(byMark['甲'], 'sha 不同但改动一样 —— 上游已经有了').toBe('-')
    expect(byMark['乙'], '这条是真的还没过去').toBe('+')
    // sha 确实不一样(否则这条测试什么都没证明)
    const jiaOnMain = execFileSync('git', ['rev-parse', 'main'], { cwd: repoDir, encoding: 'utf8' }).trim()
    expect(r.commits.find((c) => c.subject === '甲')!.hash).not.toBe(jiaOnMain)
  })

  it('head 省略就是 HEAD;两端回显在结果里', async () => {
    setup()
    const r = await cherries('main')
    expect(r.upstream).toBe('main')
    expect(r.head).toBe('HEAD')
  })

  // ★ 对一条不存在的 upstream,`git cherry` 自己会失败,但更危险的是拼错成一条**存在**的
  //   空 ref 时整棵历史都算 `+` —— 看起来像"一条都没推上去"。所以两端都先 rev-parse,
  //   并且说得出是哪一端。
  it('★ 解析不了的 ref 是 ok:false 并且点名是哪一端,不是一屏 `+`', async () => {
    const r = await cherries('no-such-upstream')
    expect(r.ok).toBe(false)
    expect(r.commits).toEqual([])
    expect(r.error).toContain('no-such-upstream')
    const r2 = await cherries('main', 'no-such-head')
    expect(r2.ok).toBe(false)
    expect(r2.error).toContain('no-such-head')
  })

  it('★ 选项样子的 ref 被 safeRef 挡掉', async () => {
    for (const bad of ['--output=/tmp/x', '-x', '', 'a b']) {
      expect((await cherries(bad)).ok, `${bad} 应该被拒`).toBe(false)
    }
  })

  it('两端一样:ok,一条都不差(这是"没差别",不是失败)', async () => {
    const r = await cherries('main', 'main')
    expect(r.ok, r.error).toBe(true)
    expect(r.commits).toEqual([])
  })
})
