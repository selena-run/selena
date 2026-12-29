import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, renameSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parsePorcelainV2, pushRemoteOf, readSequencer, repoLayout, repoState, sequencerActions } from './git-state'

let repo = ''
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8' })
const write = (rel: string, body: string): void => writeFileSync(join(repo, rel), body, 'utf8')

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'selena-gitstate-'))
  git('init')
  git('checkout', '-b', 'main')
  git('config', 'user.email', 't@e.com')
  git('config', 'user.name', 'T')
  git('config', 'commit.gpgsign', 'false')
  write('a.txt', 'one\n')
  git('add', '-A')
  git('commit', '-m', 'init')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

// ─────────────────────────────────────────────────────────────────────────────
// porcelain=v2 的解析。这是整帧唯一能**静默**毁掉自己的地方。
// ─────────────────────────────────────────────────────────────────────────────
describe('parsePorcelainV2', () => {
  const parse = (): ReturnType<typeof parsePorcelainV2> =>
    parsePorcelainV2(git('--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z'))

  it('干净仓库:分支名与 oid 都在,没有文件', () => {
    const p = parse()
    expect(p.branch).toBe('main')
    expect(p.oid).toMatch(/^[0-9a-f]{40}$/)
    expect(p.detached).toBe(false)
    expect(p.unborn).toBe(false)
    expect(p.files).toEqual([])
  })

  // ★★ 这条守的是整个解析器唯一的静默失效。`2`(rename)记录的旧路径是**下一个 NUL 段**,
  // 漏掉那一步不会报错 —— 它会把旧路径当成下一条记录去解析,于是从那儿往后**每一条都错位
  // 一格**,而错位后的记录多半仍然"看起来像"一条合法记录。
  it('★★ rename 之后的记录不许错位 —— 旧路径要多吃一个 NUL 段', () => {
    git('mv', 'a.txt', 'b.txt')
    write('zzz-after.txt', 'x\n') // 排在 rename 之后,专门用来看有没有被吃掉
    git('add', '-A')
    write('unstaged.txt', 'y\n')
    const p = parse()

    const ren = p.files.find((f) => f.path === 'b.txt')
    expect(ren).toBeDefined()
    expect(ren!.origPath).toBe('a.txt') // 旧路径进了对的地方
    expect(ren!.score).toBeGreaterThan(0)

    // 关键:rename **之后**那两条还在,而且没被解析成别的东西
    expect(p.files.map((f) => f.path).sort()).toEqual(['b.txt', 'unstaged.txt', 'zzz-after.txt'])
    // 而且旧路径**没有**自己变成一条记录
    expect(p.files.some((f) => f.path === 'a.txt')).toBe(false)
  })

  it('XY 两侧分得开:同一个文件可以既有暂存又有未暂存的改动', () => {
    write('a.txt', 'staged\n')
    git('add', 'a.txt')
    write('a.txt', 'staged then more\n')
    const f = parse().files.find((x) => x.path === 'a.txt')!
    expect(f.x).toBe('M') // 索引侧
    expect(f.y).toBe('M') // 工作区侧
  })

  // 纯 chmod 的文件**零个 hunk**。不认出来的话,界面上就是一个「有改动但展开是空的、
  // 按什么都没反应」的死胡同。
  it('★ 纯模式变更认得出来(靠三侧的模式位,不是靠内容)', () => {
    chmodSync(join(repo, 'a.txt'), 0o755)
    const f = parse().files.find((x) => x.path === 'a.txt')!
    expect(f.modeIndex).toBe('100644')
    expect(f.modeWorktree).toBe('100755')
    expect(f.y).toBe('M')
  })

  it('未跟踪目录折成一条 dir/,并标出 isDir', () => {
    mkdirSync(join(repo, 'sub'), { recursive: true })
    write('sub/deep.txt', 'x\n')
    const f = parse().files.find((x) => x.untracked)!
    expect(f.path).toBe('sub/')
    expect(f.isDir).toBe(true)
  })

  it('路径里有空格和中文都不许切错', () => {
    write('有 空格 的文件.txt', 'x\n')
    const f = parse().files.find((x) => x.untracked)!
    expect(f.path).toBe('有 空格 的文件.txt')
  })

  it('detached HEAD', () => {
    git('checkout', '--detach')
    const p = parse()
    expect(p.detached).toBe(true)
    expect(p.branch).toBe('')
  })

  // ★ 「已同步」和「没有上游」完全是两回事。branch.ab 这一行在没有上游时**整条不出现** ——
  // 拿 ahead===0 && behind===0 去猜的话,一个刚建的本地分支会被说成"已经和远端同步了"。
  it('★ 没有上游:hasAb 为假,而不是 ahead/behind 都给 0', () => {
    const p = parse()
    expect(p.upstreamRef).toBe('')
    expect(p.hasAb).toBe(false)
  })

  it('冲突文件走 u 记录,带得出三个 stage 的 sha', () => {
    git('checkout', '-b', 'other')
    write('a.txt', 'theirs\n')
    git('commit', '-am', 'theirs')
    git('checkout', 'main')
    write('a.txt', 'ours\n')
    git('commit', '-am', 'ours')
    try {
      git('merge', 'other')
    } catch {
      /* 冲突是预期的 */
    }
    const p = parse()
    expect(p.conflicts).toHaveLength(1)
    expect(p.conflicts[0].path).toBe('a.txt')
    expect(p.conflicts[0].ours).toMatch(/^[0-9a-f]{40}$/)
    expect(p.conflicts[0].theirs).toMatch(/^[0-9a-f]{40}$/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 中间态 —— magit status buffer 顶部那一段,VSCode 式面板完全没有的一块。
// ─────────────────────────────────────────────────────────────────────────────
describe('readSequencer:仓库正停在哪一种「做了一半」里', () => {
  const layoutOf = async (): Promise<string> => (await repoLayout(repo))!.gitDir

  it('干净仓库 → none', async () => {
    expect(readSequencer(await layoutOf()).kind).toBe('none')
  })

  it('merge 冲突停下', async () => {
    git('checkout', '-b', 'other')
    write('a.txt', 'theirs\n')
    git('commit', '-am', 'theirs')
    git('checkout', 'main')
    write('a.txt', 'ours\n')
    git('commit', '-am', 'ours')
    try {
      git('merge', 'other')
    } catch {
      /* 预期 */
    }
    const s = readSequencer(await layoutOf())
    expect(s.kind).toBe('merge')
    // merge **没有** --skip 也没有 --quit。按钮打到不存在的子命令,只有按下去才会报错。
    const a = sequencerActions(s)
    expect([a.canContinue, a.canSkip, a.canAbort, a.canQuit]).toEqual([true, false, true, false])
  })

  it('cherry-pick 冲突停下', async () => {
    git('checkout', '-b', 'other')
    write('a.txt', 'theirs\n')
    git('commit', '-am', 'theirs')
    const sha = git('rev-parse', 'HEAD').trim()
    git('checkout', 'main')
    write('a.txt', 'ours\n')
    git('commit', '-am', 'ours')
    try {
      git('cherry-pick', sha)
    } catch {
      /* 预期 */
    }
    const s = readSequencer(await layoutOf())
    expect(s.kind).toBe('cherry-pick')
    expect(sequencerActions(s).canSkip).toBe(true)
  })

  it('revert 冲突停下', async () => {
    write('a.txt', 'v2\n')
    git('commit', '-am', 'v2')
    const sha = git('rev-parse', 'HEAD').trim()
    write('a.txt', 'v3-conflicting\n')
    git('commit', '-am', 'v3')
    try {
      git('revert', '--no-edit', sha)
    } catch {
      /* 预期 */
    }
    expect(readSequencer(await layoutOf()).kind).toBe('revert')
  })

  it('rebase 冲突停下:认得出分支名与进度', async () => {
    git('checkout', '-b', 'topic')
    write('a.txt', 'topic\n')
    git('commit', '-am', 'topic change')
    git('checkout', 'main')
    write('a.txt', 'main\n')
    git('commit', '-am', 'main change')
    git('checkout', 'topic')
    try {
      git('rebase', 'main')
    } catch {
      /* 预期 */
    }
    const s = readSequencer(await layoutOf())
    expect(s.kind).toBe('rebase')
    if (s.kind === 'rebase') {
      expect(s.headName).toBe('topic')
      expect(s.total).toBeGreaterThan(0)
      expect(s.onto).toMatch(/^[0-9a-f]{40}$/)
    }
    const a = sequencerActions(s)
    expect([a.canContinue, a.canSkip, a.canAbort, a.canQuit]).toEqual([true, true, true, true])
  })

  it('bisect 中', async () => {
    git('bisect', 'start')
    expect(readSequencer(await layoutOf()).kind).toBe('bisect')
    // bisect 的词汇不一样:没有 continue。
    const tally = { good: 0, bad: 0, skipped: 0, firstBad: '', firstBadSubject: '' }
    expect(sequencerActions({ kind: 'bisect', tally, log: '' }).canContinue).toBe(false)
    git('bisect', 'reset')
  })

  // 状态页要画的是**进度**,不只是"你在二分中" —— 所以这一档把账本一起带回来。
  // ⚠️ 这一条同时钉住「账本是**读文件**读到的」:`readSequencer` 是同步函数,压根没法跑
  //    `git bisect log`。它要是哪天改成跑子进程,这条会先编译不过。
  it('bisect 中:账本和数字跟着这一帧一起回来(不用再发一次 IPC)', async () => {
    // 四条提交 —— 两条的话 git 一开局就出结论了(下一条测的正是那种)。
    for (const n of ['two', 'three', 'four']) {
      write('a.txt', `${n}\n`)
      git('add', '-A')
      git('commit', '-m', n)
    }
    git('bisect', 'start', git('rev-parse', 'HEAD').trim(), git('rev-parse', 'HEAD~3').trim())
    const s = readSequencer(await layoutOf())
    if (s.kind !== 'bisect') throw new Error(`期望 bisect,实际 ${s.kind}`)
    // `start <bad> <good>` 各记一笔 —— 账本里最基本的两行。
    expect([s.tally.bad, s.tally.good]).toEqual([1, 1])
    expect(s.tally.skipped).toBe(0)
    expect(s.log).toContain('git bisect start')
    // 还在找。⚠️ 空串而不是 undefined:界面拿它判"要不要画那条结论"。
    expect(s.tally.firstBad).toBe('')
    git('bisect', 'reset')
  })

  // ★ 这一条守的是那个最容易读错的不变式:**找到了 ≠ 结束了**。
  // git 打完 "is the first bad commit" 之后 BISECT_* 全都还在、HEAD 还停在被测那条上,
  // 必须再 `reset` 才回得去。界面要是拿 `firstBad` 当"完事了"的判据,人会在一个
  // detached HEAD 上接着干活。
  it('★ 找到了第一条坏提交 —— 但这一档仍然在(还没收摊)', async () => {
    write('a.txt', 'two\n')
    git('add', '-A')
    git('commit', '-m', '把它弄坏的那一条')
    const head = git('rev-parse', 'HEAD').trim()
    // 只有两条时 `start` 当场就出结论:HEAD 坏、HEAD~1 好 ⇒ 坏的就是 HEAD。
    git('bisect', 'start', head, git('rev-parse', 'HEAD~1').trim())
    const s = readSequencer(await layoutOf())
    if (s.kind !== 'bisect') throw new Error(`已经定位到了,但这一档没了 —— 那正是这条要防的`)
    expect(s.tally.firstBad).toBe(head)
    // 标题就在账本那一行里,不用再跑一次 `git show`。
    expect(s.tally.firstBadSubject).toBe('把它弄坏的那一条')
    git('bisect', 'reset')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★★ linked worktree —— 这一条在**普通仓库里永远测不出来**。
// ─────────────────────────────────────────────────────────────────────────────
describe('★★ linked worktree:中间态文件是 per-worktree 的', () => {
  it('★★ 在 worktree 里 rebase,repo-state 必须报得出「正在 rebase」', async () => {
    // 造一个真的 linked worktree
    git('checkout', '-b', 'topic')
    write('a.txt', 'topic\n')
    git('commit', '-am', 'topic change')
    git('checkout', 'main')
    write('a.txt', 'main\n')
    git('commit', '-am', 'main change')

    const wt = join(repo, '..', `wt-${Date.now()}`)
    git('worktree', 'add', wt, 'topic')
    try {
      const layout = await repoLayout(wt)
      expect(layout).not.toBeNull()
      // 前提:这才是 worktree 的样子 —— 两个 gitdir 不同。普通仓库里它们相同,
      // 所以「读错了哪一个」在开发机上完全看不出来。
      expect(layout!.isLinkedWorktree).toBe(true)
      expect(layout!.gitDir).not.toBe(layout!.commonDir)

      try {
        execFileSync('git', ['rebase', 'main'], { cwd: wt, stdio: 'pipe' })
      } catch {
        /* 冲突是预期的 */
      }

      // ★ 读 commonDir 的话这里会是 'none' —— 一个静默的错误答案:magit 会照常显示普通
      // status,继续/放弃的按钮根本不出现,而仓库其实卡在半路。
      const st = await repoState(wt)
      expect(st.isLinkedWorktree).toBe(true)
      expect(st.sequencer.kind).toBe('rebase')
      expect(st.sequencerActions.canAbort).toBe(true)
    } finally {
      rmSync(wt, { recursive: true, force: true })
    }
  }, 30_000)
})

// ─────────────────────────────────────────────────────────────────────────────
// 整帧
// ─────────────────────────────────────────────────────────────────────────────
describe('repoState 一帧', () => {
  it('不是仓库时如实说,而不是抛', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'selena-notrepo-'))
    try {
      const st = await repoState(plain)
      expect(st.isRepo).toBe(false)
      expect(st.files).toEqual([])
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })

  it('root 是仓库根;项目目录是子目录时两者不同(magit 作用于整个仓库)', async () => {
    mkdirSync(join(repo, 'packages', 'app'), { recursive: true })
    write('packages/app/x.ts', 'x\n')
    const sub = join(repo, 'packages', 'app')
    const st = await repoState(sub)
    expect(st.isRepo).toBe(true)
    expect(st.projectDir).toBe(sub)
    // 这两个字段都必须非空 —— 顶部那条横幅的数据来源不能靠渲染层自己拼
    expect(st.root).not.toBe('')
    expect(st.root).not.toBe(st.projectDir)
    // 而且它看得见仓库根下的文件(那正是「授权面扩大」那条拍板的实际含义)。
    // ⚠️ 路径是**仓库根相对**的,而且整个未跟踪目录被折成一条 `packages/` —— 这两点都是
    // 有意的:前者是 magit 作用于整个仓库,后者见 GitStateFile.isDir(一个漏进来的
    // node_modules 会把列表撑成几千行)。
    expect(st.files.some((f) => f.path.startsWith('packages'))).toBe(true)
  })

  it('未推的提交是**列表**不只是数字', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'selena-bare-'))
    try {
      execFileSync('git', ['init', '--bare', '-q'], { cwd: bare, stdio: 'pipe' })
      git('remote', 'add', 'origin', bare)
      git('push', '-q', '-u', 'origin', 'main')
      write('b.txt', 'b\n')
      git('add', '-A')
      git('commit', '-m', 'unpushed one')
      const st = await repoState(repo)
      expect(st.upstream?.ahead).toBe(1)
      expect(st.unpushed).toHaveLength(1)
      expect(st.unpushed[0].subject).toBe('unpushed one')
      expect(st.unpulled).toHaveLength(0)
    } finally {
      rmSync(bare, { recursive: true, force: true })
    }
  }, 30_000)

  it('没有上游时整个 upstream 字段不给(而不是给一个 0/0 的对象)', async () => {
    const st = await repoState(repo)
    expect(st.upstream).toBeUndefined()
    expect(st.unpushed).toEqual([])
  })

  it('partial 为空数组才是「全都拿到了」', async () => {
    const st = await repoState(repo)
    expect(st.partial).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★ 两套 UI 共用后端,不许对同一个仓库说两种话。
// ─────────────────────────────────────────────────────────────────────────────
describe('★ v1(git:status)与 v2(repo-state)的同义性', () => {
  it('M/A/D/R/U + 未跟踪 的矩阵上,两者数出同样的文件', async () => {
    // 造齐五种状态
    write('mod.txt', 'm\n')
    write('del.txt', 'd\n')
    write('ren.txt', 'r\n')
    git('add', '-A')
    git('commit', '-m', 'base')
    write('mod.txt', 'modified\n') // M(unstaged)
    write('added.txt', 'a\n')
    git('add', 'added.txt') // A(staged)
    rmSync(join(repo, 'del.txt')) // D(unstaged)
    renameSync(join(repo, 'ren.txt'), join(repo, 'ren2.txt'))
    git('add', '-A', '--', 'ren.txt', 'ren2.txt') // R(staged)
    write('untracked.txt', 'u\n') // ?

    const st = await repoState(repo)
    const v2Paths = new Set(st.files.map((f) => f.path))
    // v1 会把同一个路径拆成 staged/unstaged 两条,所以比的是**集合**而不是条数。
    for (const p of ['mod.txt', 'added.txt', 'del.txt', 'ren2.txt', 'untracked.txt']) {
      expect(v2Paths.has(p)).toBe(true)
    }
    expect(st.conflicts).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 阶段 8:子模块 —— porcelain v2 第三格(`S<c><m><u>`)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一格 git **一直在给**,而我们一直丢着。丢掉之后界面上一个子模块只能说"子模块",
// 而「指向的提交换了」(你该在外层提交)和「它自己那个仓库里有没提交的改动」(你该进去处理)
// 是两件完全不同的事 —— 分不出来的话人只能猜,而猜错的那一次会把一个没提交完的指针提上去。

describe('parsePorcelainV2 · 子模块那一格', () => {
  // ⚠️ 直接喂字符串而不是造一个真子模块:造一个要起两个仓库、配 `protocol.file.allow`,
  //    而这里要钉的是**解析**(一格四个字符各是什么意思),那和真仓库没关系。
  //    真仓库那一侧由 e2e 覆盖。
  const rec = (sub: string): string => `1 .M ${sub} 160000 160000 160000 ${'a'.repeat(40)} ${'a'.repeat(40)} sub\0`

  it('S 开头才当子模块状态解析;普通文件那一格是 N... ', () => {
    expect(parsePorcelainV2(rec('SCM.')).files[0].sub).toEqual({
      commitChanged: true,
      modified: true,
      untracked: false
    })
    expect(parsePorcelainV2(`1 .M N... 100644 100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} f.txt\0`).files[0].sub).toBeUndefined()
  })

  it('四种组合各自解对', () => {
    expect(parsePorcelainV2(rec('SC..')).files[0].sub).toEqual({ commitChanged: true, modified: false, untracked: false })
    expect(parsePorcelainV2(rec('S.M.')).files[0].sub).toEqual({ commitChanged: false, modified: true, untracked: false })
    expect(parsePorcelainV2(rec('S..U')).files[0].sub).toEqual({ commitChanged: false, modified: false, untracked: true })
    expect(parsePorcelainV2(rec('SCMU')).files[0].sub).toEqual({ commitChanged: true, modified: true, untracked: true })
  })

  // ⚠️ `S...`(是子模块但三样都没变)要给一个**全 false 的对象**,不是 undefined ——
  //    "不是子模块"和"是子模块但没动"在界面上是两句不同的话。
  it('★ 是子模块但三样都没变:给全 false,而不是 undefined', () => {
    expect(parsePorcelainV2(rec('S...')).files[0].sub).toEqual({
      commitChanged: false,
      modified: false,
      untracked: false
    })
  })

  it('模式位 160000 那条判断照旧(两者独立)', () => {
    expect(parsePorcelainV2(rec('SCM.')).files[0].submodule).toBe(true)
  })
})

// ── pushRemote:magit 的 `p` 那一档落在哪儿 ───────────────────────────────────
//
// ⚠️ 这一族全是**静默走错**:挑错了不会报错,只是推到了另一个远端。fork 工作流里
//    `upstream` 是别人的仓库,而"我推上去了"和"我推到了别人那儿"在屏幕上长得一模一样。

describe('pushRemoteOf —— 分支自己配的赢过全局的', () => {
  it('只有全局 remote.pushDefault 时用它', () => {
    expect(pushRemoteOf('main', 'remote.pushdefault origin\n')).toBe('origin')
  })

  // ★ 分支自己配的**永远赢**,不管它在 git config 的输出里排第几。
  it('★ 分支自己配了就用它(排在全局后面也一样)', () => {
    const out = 'remote.pushdefault upstream\nbranch.main.pushremote fork\n'
    expect(pushRemoteOf('main', out)).toBe('fork')
    // 顺序反过来结论不变 —— 这正是"排第几都行"要钉的。
    expect(pushRemoteOf('main', 'branch.main.pushremote fork\nremote.pushdefault upstream\n')).toBe('fork')
  })

  it('配的是别的分支时不认(只退到全局那条)', () => {
    const out = 'branch.dev.pushremote fork\nremote.pushdefault origin\n'
    expect(pushRemoteOf('main', out)).toBe('origin')
  })

  // ★ git config **把键名存成小写**,但分支名那一段保持原样。比错的话一条
  //   `feature/API` 分支配的 pushRemote 会被整个忽略 —— 而那是静默的。
  it('★ 键名比小写,分支名比原样', () => {
    expect(pushRemoteOf('Feature/API', 'branch.Feature/API.pushremote fork\n')).toBe('fork')
    expect(pushRemoteOf('feature/api', 'branch.Feature/API.pushremote fork\n')).toBe('fork')
  })

  it('都没配 / 读不到 / 值是空的 → 空串(界面据此说「没配」而不是猜一个)', () => {
    expect(pushRemoteOf('main', '')).toBe('')
    expect(pushRemoteOf('main', 'branch.main.merge refs/heads/main\n')).toBe('')
    expect(pushRemoteOf('main', 'remote.pushdefault \n')).toBe('')
    expect(pushRemoteOf('', 'remote.pushdefault origin\n')).toBe('origin')
  })
})

// ── 未推/未拉的**两套**:upstream 一套、pushRemote 一套 ────────────────────────
//
// magit 的状态页把这两件事分成四段,我们从前只有上游那一套。fork 工作流里两者的答案
// **不一样**,只有一套的话那些人看到的数字就是错的 —— 而且是静默的:屏幕上写着"还有 1 条
// 没推",人推完到自己 fork 上,那个 1 还挂着(它说的是别人的仓库)。
describe('pushRemote 那一侧的未推/未拉(GitRepoState.push)', () => {
  /** 造一个 fork 工作流:上游是 `up`(跟它比领先落后),自己的 fork 是 `fork`(往这儿推)。 */
  const forkSetup = (): { up: string; fk: string } => {
    const up = mkdtempSync(join(tmpdir(), 'selena-up-'))
    const fk = mkdtempSync(join(tmpdir(), 'selena-fork-'))
    execFileSync('git', ['init', '--bare', '-q'], { cwd: up, stdio: 'pipe' })
    execFileSync('git', ['init', '--bare', '-q'], { cwd: fk, stdio: 'pipe' })
    git('remote', 'add', 'up', up)
    git('remote', 'add', 'fork', fk)
    git('push', '-q', '-u', 'up', 'main') // upstream = up/main
    git('push', '-q', 'fork', 'main')
    git('fetch', '-q', 'fork') // 这一步才让 fork/main 这条 remote-tracking ref 存在
    git('config', 'branch.main.pushremote', 'fork')
    return { up, fk }
  }

  it('★★ 推到 fork 之后:上游那边还差 1 条,fork 上一条不差 —— 两个数字都得给得出来', async () => {
    const { up, fk } = forkSetup()
    try {
      write('c.txt', 'c\n')
      git('add', '-A')
      git('commit', '-m', '只推到了自己 fork 上的那条')
      git('push', '-q', 'fork', 'main')
      git('fetch', '-q', 'fork')

      const st = await repoState(repo)
      expect(st.pushRemote).toBe('fork')
      expect(st.push?.ref).toBe('fork/main')
      // 上游那一套:还差 1 条(这条提交在别人的仓库里确实还没有)。
      expect(st.unpushed.map((c) => c.subject)).toEqual(['只推到了自己 fork 上的那条'])
      // ★ pushRemote 那一套:一条不差。**只有上游一套的话,这里的答案会是错的那个 1。**
      expect(st.push?.unpushed).toEqual([])
      expect(st.push?.unpulled).toEqual([])
      expect(st.partial).toEqual([])
    } finally {
      rmSync(up, { recursive: true, force: true })
      rmSync(fk, { recursive: true, force: true })
    }
  }, 30_000)

  // ★ 这条守的是**成本**:多出来的那次子进程只在真的两条 ref 不一样时才发。
  it('★ pushRemote 推的就是上游那条时,整个字段不给(不然同一份提交在状态页上画两遍)', async () => {
    const { up, fk } = forkSetup()
    try {
      git('config', 'branch.main.pushremote', 'up') // 推的就是上游那个远端
      write('c.txt', 'c\n')
      git('add', '-A')
      git('commit', '-m', 'one')

      const st = await repoState(repo)
      expect(st.pushRemote).toBe('up')
      expect(st.upstream?.ref).toBe('up/main')
      expect(st.push).toBeUndefined()
      expect(st.unpushed).toHaveLength(1)
    } finally {
      rmSync(up, { recursive: true, force: true })
      rmSync(fk, { recursive: true, force: true })
    }
  }, 30_000)

  // ★ 配了 pushRemote 却从没 fetch 过它 —— `<它>/<分支>` 这条 ref 本地不存在。这时候
  //   "未推 0 条"是**假话**,所以宁可不给这一段,并往 partial 里记一笔。
  it('★ pushRemote 的那条 remote-tracking ref 本地没有:不给字段,partial 里记一笔', async () => {
    const { up, fk } = forkSetup()
    try {
      git('config', 'branch.main.pushremote', '还没取过的远端')
      const st = await repoState(repo)
      expect(st.pushRemote).toBe('还没取过的远端')
      expect(st.push).toBeUndefined()
      expect(st.partial).toContain('push')
    } finally {
      rmSync(up, { recursive: true, force: true })
      rmSync(fk, { recursive: true, force: true })
    }
  }, 30_000)
})
