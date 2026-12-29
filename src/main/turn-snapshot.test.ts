// turn-snapshot.ts 的真仓库端到端 —— 每条用例都真 `git init`。
//
// 钉的是这几件只有真 git 才答得出来的事:
//  · 真索引**一个字节不动**(这条是整个设计的前提:拍快照不能和 agent 自己的 `git add` 抢锁);
//  · 已跟踪的改/删、新冒出来的未跟踪文件都拍进去,被 ignore 的不进;
//  · 超大 / 太多的未跟踪文件被跳过,个数如实报;git 早就认得的(提交过、硬加的)不过这道闸;
//  · 没拍进来的有哪些,事后问得出来;
//  · 对比提交的 diff 就是两张快照之差,而且同一对拼两次是同一个 sha(applyFromCommit 靠它);
//  · 空仓库、没配身份、私有索引坏了、快照被回收 —— 这几种边角都有一句人话,不是一条 fatal。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { foldsCase, SNAP_INDEX_NAME, SNAP_UNTRACKED_BYTES_CAP, SNAP_UNTRACKED_COUNT_CAP, snapshotWorktree, turnPairCommit, unsnappedAt } from './turn-snapshot'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 })

let repo = ''
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8' })
const write = (rel: string, body: string | Buffer): void => writeFileSync(join(repo, rel), body)
/** 快照里有哪些文件(按路径排好)。 */
const filesIn = (sha: string): string[] => git('ls-tree', '-r', '--name-only', sha).split('\n').filter(Boolean)
const show = (sha: string, rel: string): string => git('show', `${sha}:${rel}`)

function snapOk(r: Awaited<ReturnType<typeof snapshotWorktree>>): { sha: string; skipped: number } {
  if (!r.ok) throw new Error(`快照失败:${r.error}`)
  return r
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'selena-turnsnap-'))
  git('init', '-q')
  git('checkout', '-q', '-b', 'main')
  git('config', 'user.email', 't@e.com')
  git('config', 'user.name', 'T')
  git('config', 'commit.gpgsign', 'false')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

function seed(): void {
  write('a.txt', 'a1\n')
  write('b.txt', 'b1\n')
  write('.gitignore', 'ignored.log\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
}

describe('snapshotWorktree', () => {
  it('真索引一个字节不动,也不留 index.lock', async () => {
    seed()
    write('a.txt', 'a2\n')
    git('add', 'a.txt') // 人自己暂存了一半
    write('b.txt', 'b2\n')
    const before = readFileSync(join(repo, '.git', 'index'))
    const stagedBefore = git('diff', '--cached')
    snapOk(await snapshotWorktree(repo))
    expect(readFileSync(join(repo, '.git', 'index')).equals(before)).toBe(true)
    expect(git('diff', '--cached')).toBe(stagedBefore)
    expect(existsSync(join(repo, '.git', 'index.lock'))).toBe(false)
    // HEAD 和 refs 也没动
    expect(git('for-each-ref', '--format=%(refname)').trim()).toBe('refs/heads/main')
  })

  it('拍的是工作区此刻的样子:改的、删的、新建的都在,被 ignore 的不在', async () => {
    seed()
    write('a.txt', 'a2\n')
    rmSync(join(repo, 'b.txt'))
    mkdirSync(join(repo, 'sub'))
    write('sub/new.txt', 'n\n')
    write('ignored.log', 'x\n')
    const { sha, skipped } = snapOk(await snapshotWorktree(repo))
    expect(skipped).toBe(0)
    expect(filesIn(sha)).toEqual(['.gitignore', 'a.txt', 'sub/new.txt'])
    expect(show(sha, 'a.txt')).toBe('a2\n')
    // 父提交挂的是当时的 HEAD
    expect(git('rev-parse', `${sha}^`).trim()).toBe(git('rev-parse', 'HEAD').trim())
  })

  it('连拍两张:第二张认得第一张之后的新改动(常驻私有索引不会卡在旧状态)', async () => {
    seed()
    const s1 = snapOk(await snapshotWorktree(repo)).sha
    write('a.txt', 'a3\n')
    write('c.txt', 'c\n')
    const s2 = snapOk(await snapshotWorktree(repo)).sha
    expect(show(s1, 'a.txt')).toBe('a1\n')
    expect(show(s2, 'a.txt')).toBe('a3\n')
    expect(filesIn(s1)).not.toContain('c.txt')
    expect(filesIn(s2)).toContain('c.txt')
    // 再删掉 —— 上一张拍进去过的未跟踪文件消失了,这一张里也得消失
    rmSync(join(repo, 'c.txt'))
    const s3 = snapOk(await snapshotWorktree(repo)).sha
    expect(filesIn(s3)).not.toContain('c.txt')
  })

  it('文件名里的通配符是字面字符', async () => {
    seed()
    write('[a].txt', 'lit\n')
    const { sha } = snapOk(await snapshotWorktree(repo))
    expect(filesIn(sha)).toContain('[a].txt')
    expect(show(sha, '[a].txt')).toBe('lit\n')
  })

  it('超过大小上限的未跟踪文件跳过,个数照报;上限本身那一个照拍', async () => {
    seed()
    write('big.bin', Buffer.alloc(SNAP_UNTRACKED_BYTES_CAP + 1, 1))
    write('edge.bin', Buffer.alloc(SNAP_UNTRACKED_BYTES_CAP, 2))
    write('small.txt', 's\n')
    const { sha, skipped } = snapOk(await snapshotWorktree(repo))
    expect(skipped).toBe(1)
    expect(filesIn(sha)).toContain('small.txt')
    expect(filesIn(sha)).toContain('edge.bin')
    expect(filesIn(sha)).not.toContain('big.bin')
  })

  it('一次冒出太多未跟踪文件 ⇒ 整批不拍,个数照报;已跟踪的改动照拍', async () => {
    seed()
    mkdirSync(join(repo, 'deps'))
    for (let i = 0; i <= SNAP_UNTRACKED_COUNT_CAP; i++) write(`deps/f${i}.js`, '')
    write('a.txt', 'a9\n')
    const { sha, skipped } = snapOk(await snapshotWorktree(repo))
    expect(skipped).toBe(SNAP_UNTRACKED_COUNT_CAP + 1)
    expect(filesIn(sha).some((p) => p.startsWith('deps/'))).toBe(false)
    expect(show(sha, 'a.txt')).toBe('a9\n')
  })

  it('★ 提交进来的不过那道闸:一次提交两千多个、提交过又太大的,往后都看得见', async () => {
    seed()
    snapOk(await snapshotWorktree(repo))
    mkdirSync(join(repo, 'v'))
    for (let i = 0; i <= SNAP_UNTRACKED_COUNT_CAP; i++) write(`v/f${i}`, 'x')
    write('m.bin', Buffer.alloc(SNAP_UNTRACKED_BYTES_CAP + 1, 97))
    git('add', '-A')
    git('commit', '-q', '-m', 'many')
    const { sha, skipped } = snapOk(await snapshotWorktree(repo))
    expect(skipped).toBe(0)
    expect(filesIn(sha)).toHaveLength(SNAP_UNTRACKED_COUNT_CAP + 1 + 1 + 3)
    // 删到上限以下也不会一夜之间「都没了」
    rmSync(join(repo, 'v/f0'))
    rmSync(join(repo, 'v/f1'))
    expect(filesIn(snapOk(await snapshotWorktree(repo)).sha)).toHaveLength(SNAP_UNTRACKED_COUNT_CAP + 1 + 1 + 3 - 2)
  })

  it('★ 硬加进去的被忽略文件(git add -f):刚 add、提交之后都拍得进', async () => {
    seed()
    snapOk(await snapshotWorktree(repo))
    write('ignored.log', 'l1\n')
    git('add', '-f', 'ignored.log')
    write('ignored.log', 'l2\n')
    expect(show(snapOk(await snapshotWorktree(repo)).sha, 'ignored.log')).toBe('l2\n')
    git('commit', '-q', '-m', 'log')
    expect(show(snapOk(await snapshotWorktree(repo)).sha, 'ignored.log')).toBe('l2\n')
  })

  it('★ 有一个加不进去的(刚 git init、还没提交过的子目录):别的照拍,那个算没拍进来', async () => {
    seed()
    mkdirSync(join(repo, 'fresh'))
    execFileSync('git', ['init', '-q'], { cwd: join(repo, 'fresh') })
    write('fresh/x.txt', 'x\n')
    write('new.txt', 'n\n')
    const { sha, skipped } = snapOk(await snapshotWorktree(repo))
    expect([filesIn(sha), skipped]).toEqual([['.gitignore', 'a.txt', 'b.txt', 'new.txt'], 1])
  })

  it('★ 没拍进来的记着:被忽略的、太大的问得出来;那之后新建的不算', async () => {
    seed()
    write('.gitignore', 'ignored.log\nnm/\n')
    mkdirSync(join(repo, 'nm/deep'), { recursive: true })
    mkdirSync(join(repo, 'empty'))
    write('nm/deep/i.js', 'i\n')
    write('ignored.log', 'l\n')
    write('big.bin', Buffer.alloc(SNAP_UNTRACKED_BYTES_CAP + 1))
    const { sha } = snapOk(await snapshotWorktree(repo))
    const was = await unsnappedAt(repo, sha)
    expect(['nm/deep/i.js', 'ignored.log', 'big.bin', 'a.txt', 'empty/x', 'new.txt'].map((f) => was?.(f))).toEqual([true, true, true, false, false, false])
    // 从子目录问,路径相对子目录
    expect((await unsnappedAt(join(repo, 'nm'), sha))?.('deep/i.js')).toBe(true)
    // 被忽略的目录只占一条:node_modules 逐个列的话,每一轮都要往对象库里塞几兆清单
    const list = git('cat-file', 'blob', /unsnapped (\w+)/.exec(git('show', '-s', '--format=%b', sha))?.[1] ?? '')
    expect(list.split('\0').sort()).toEqual(['big.bin', 'ignored.log', 'nm/'])
  })

  it('★ 大仓库稀疏检出(HEAD 里有十几万个文件不在盘上):照拍;其中一个回到盘上也认得', async () => {
    seed()
    const blob = git('rev-parse', 'HEAD:a.txt').trim()
    const dir = `apps/${'x'.repeat(60)}`
    const rows = Array.from({ length: 120_000 }, (_, i) => `100644 ${blob}\t${dir}/${i}.log\n`).join('')
    execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: repo, input: rows })
    git('commit', '-q', '-m', 'huge')
    write('new.txt', 'n\n')
    expect(filesIn(snapOk(await snapshotWorktree(repo)).sha)).toEqual(['.gitignore', 'a.txt', 'b.txt', 'new.txt'])
    mkdirSync(join(repo, dir), { recursive: true })
    write('.gitignore', '*.log\n')
    write(`${dir}/7.log`, 'a1\n')
    expect(filesIn(snapOk(await snapshotWorktree(repo)).sha)).toContain(`${dir}/7.log`)
  })

  it('★ 被忽略的零散文件多到列不下(按扩展名忽略的数据集):照拍;那之后多出来的都算说不准', async () => {
    seed()
    write('.gitignore', '*.jpg\n')
    // mac 的路径最长 1024 字节,只能靠个数凑到 8MB
    const deep = Array.from({ length: 3 }, () => 'd'.repeat(250)).join('/')
    mkdirSync(join(repo, deep), { recursive: true })
    for (let i = 0; i < 11_500; i++) writeFileSync(join(repo, deep, `${i}.jpg`), '')
    write('n.txt', 'n\n')
    write('kept.jpg', 'k\n')
    git('add', '-f', 'kept.jpg')
    const { sha, skipped } = snapOk(await snapshotWorktree(repo))
    expect(skipped).toBe(0)
    expect(filesIn(sha)).toEqual(['.gitignore', 'a.txt', 'b.txt', 'kept.jpg', 'n.txt'])
    const was = await unsnappedAt(repo, sha)
    expect(['whatever.txt', `${deep}/1.jpg`].map((f) => was?.(f))).toEqual([true, true])
    git('commit', '-qm', 'jpg')
    rmSync(join(repo, 'kept.jpg'))
    expect(filesIn(snapOk(await snapshotWorktree(repo)).sha)).not.toContain('kept.jpg')
  })

  it.each([false, true])('★ 嵌套仓库的 .git 被删、当普通目录用了(提交了:%s):里面的改动往后都拍得进', async (committed) => {
    seed()
    mkdirSync(join(repo, 'vendor/x'), { recursive: true })
    const inner = (...args: string[]): void => void execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { cwd: join(repo, 'vendor/x') })
    inner('init', '-q')
    write('vendor/x/lib.js', '1\n')
    inner('add', '-A')
    inner('commit', '-qm', 'x')
    expect(git('ls-tree', snapOk(await snapshotWorktree(repo)).sha, 'vendor/x')).toContain('160000')
    expect(git('ls-tree', snapOk(await snapshotWorktree(repo)).sha, 'vendor/x')).toContain('160000')
    rmSync(join(repo, 'vendor/x/.git'), { recursive: true })
    if (committed) {
      git('add', '-A')
      git('commit', '-qm', 'vendor')
    }
    write('vendor/x/lib.js', '2\n')
    expect(show(snapOk(await snapshotWorktree(repo)).sha, 'vendor/x/lib.js')).toBe('2\n')
  })

  it('★ 大小写不敏感的盘:改名(只差大小写)提交之后,快照里也是新名字', async (ctx) => {
    if (!foldsCase(join(repo, '.git'))) ctx.skip()
    mkdirSync(join(repo, 'ui'))
    write('ui/Button.tsx', '1\n')
    seed()
    snapOk(await snapshotWorktree(repo))
    git('mv', 'ui/Button.tsx', 'ui/button.tsx')
    git('commit', '-qm', 'rename')
    expect(readdirSync(join(repo, 'ui'))).toEqual(['button.tsx'])
    write('ui/button.tsx', '2\n')
    expect(filesIn(snapOk(await snapshotWorktree(repo)).sha).filter((f) => f.startsWith('ui/'))).toEqual(['ui/button.tsx'])
    // 还没提交过的也一样
    write('Note.md', 'n\n')
    snapOk(await snapshotWorktree(repo))
    renameSync(join(repo, 'Note.md'), join(repo, 'note.md'))
    expect(filesIn(snapOk(await snapshotWorktree(repo)).sha).filter((f) => /note/i.test(f))).toEqual(['note.md'])
  })

  it('★ 盘不分大小写、core.ignorecase 却关着:改名提交没提交,都只记盘上那个名字(文件、目录都是)', async (ctx) => {
    if (!foldsCase(join(repo, '.git'))) ctx.skip()
    git('config', 'core.ignorecase', 'false')
    write('Button.tsx', 'b\n')
    mkdirSync(join(repo, 'Comp'))
    write('Comp/A.tsx', 'a\n')
    seed()
    snapOk(await snapshotWorktree(repo))
    renameSync(join(repo, 'Button.tsx'), join(repo, 'button.tsx'))
    renameSync(join(repo, 'Comp'), join(repo, 'comp'))
    const now = ['.gitignore', 'a.txt', 'b.txt', 'button.tsx', 'comp/A.tsx']
    for (let i = 0; i < 2; i++) expect(filesIn(snapOk(await snapshotWorktree(repo)).sha)).toEqual(now)
    // 提交里两个名字都有,git 就是这么记的
    git('add', '-A')
    git('commit', '-qm', 'rename')
    expect(filesIn('HEAD')).toEqual(expect.arrayContaining(['Button.tsx', 'button.tsx']))
    for (const name of [SNAP_INDEX_NAME, 'fresh-index']) expect(filesIn(snapOk(await snapshotWorktree(repo, name)).sha)).toEqual(now)
  })

  it('空仓库(还没有提交):照拍,没有父提交', async () => {
    write('x.txt', 'x\n')
    const { sha } = snapOk(await snapshotWorktree(repo))
    expect(filesIn(sha)).toEqual(['x.txt'])
    expect(git('rev-list', '--parents', '-n1', sha).trim().split(' ')).toHaveLength(1)
  })

  it('仓库没配 user.name/email 也拍得出来', async () => {
    seed()
    git('config', '--unset', 'user.name')
    git('config', '--unset', 'user.email')
    const prev = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_NOSYSTEM }
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    try {
      write('a.txt', 'who\n')
      const r = await snapshotWorktree(repo)
      expect(r.ok).toBe(true)
    } finally {
      if (prev.g === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = prev.g
      if (prev.s === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
      else process.env.GIT_CONFIG_NOSYSTEM = prev.s
    }
  })

  it('私有索引坏了 ⇒ 删掉重建,这一张照拍', async () => {
    seed()
    snapOk(await snapshotWorktree(repo))
    write(join('.git', SNAP_INDEX_NAME), 'garbage, not an index')
    write('a.txt', 'after-corrupt\n')
    const { sha } = snapOk(await snapshotWorktree(repo))
    expect(show(sha, 'a.txt')).toBe('after-corrupt\n')
  })

  it('★ 私有索引里的对象被 gc 收走了,又有一个加不进去的东西:照拍,不是从此每张都失败', async () => {
    seed()
    write('note.txt', 'n\n')
    // 时间戳往前拨:和索引同一秒写的文件 git 会重读一遍,对象就又写回去了
    const old = Date.now() / 1000 - 3600
    utimesSync(join(repo, 'note.txt'), old, old)
    snapOk(await snapshotWorktree(repo))
    write('a.txt', 'changed\n')
    const blob = git('hash-object', 'note.txt').trim()
    rmSync(join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)))
    mkdirSync(join(repo, 'demo'))
    execFileSync('git', ['init', '-q'], { cwd: join(repo, 'demo') })
    const { sha } = snapOk(await snapshotWorktree(repo))
    expect(show(sha, 'note.txt')).toBe('n\n')
  })

  it('硬杀的 git 留下的私有索引锁:放久了的清掉;刚上的不动(可能真有人在写)', async () => {
    seed()
    snapOk(await snapshotWorktree(repo))
    const lock = join(repo, '.git', `${SNAP_INDEX_NAME}.lock`)
    writeFileSync(lock, '')
    expect(await snapshotWorktree(repo)).toMatchObject({ ok: false, error: expect.stringContaining('File exists') })
    expect(existsSync(lock)).toBe(true)
    const old = Date.now() / 1000 - 3600
    utimesSync(lock, old, old)
    snapOk(await snapshotWorktree(repo))
  })

  it('同一个仓库上同时拍两张:都成(排队,不撞私有索引的锁)', async () => {
    seed()
    write('a.txt', 'par\n')
    const [r1, r2] = await Promise.all([snapshotWorktree(repo), snapshotWorktree(repo)])
    expect(r1.ok && r2.ok).toBe(true)
  })

  it('不是 git 仓库 ⇒ notGit,不是一条错误', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'selena-turnsnap-plain-'))
    try {
      const r = await snapshotWorktree(plain)
      expect(r).toMatchObject({ ok: false, notGit: true })
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })
})

describe('turnPairCommit', () => {
  it('对比提交相对父提交的 diff 就是两张快照之差;同一对拼两次是同一个 sha', async () => {
    seed()
    const from = snapOk(await snapshotWorktree(repo)).sha
    write('a.txt', 'a-turn\n')
    write('n.txt', 'new\n')
    const to = snapOk(await snapshotWorktree(repo)).sha
    const p1 = await turnPairCommit(repo, from, to)
    const p2 = await turnPairCommit(repo, from, to)
    if (!p1.ok || !p2.ok) throw new Error('拼对比提交失败')
    expect(p1.hash).toBe(p2.hash)
    expect(git('rev-parse', `${p1.hash}^`).trim()).toBe(from)
    expect(git('diff', from, p1.hash)).toBe(git('diff', from, to))
    expect(git('diff', '--name-only', `${p1.hash}^`, p1.hash).trim().split('\n')).toEqual(['a.txt', 'n.txt'])
  })

  it('快照被回收了 ⇒ gone,话里说了是 gc', async () => {
    seed()
    const from = snapOk(await snapshotWorktree(repo)).sha
    const r = await turnPairCommit(repo, from, 'deadbeef'.repeat(5))
    expect(r).toMatchObject({ ok: false, gone: true })
    expect(r.ok ? '' : r.error).toContain('gc')
  })
})
