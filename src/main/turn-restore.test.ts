// turn-restore.ts 的真仓库端到端 —— 每条用例都真 `git init`。
//
// 钉的是:
//  · 改过的、删掉的回到快照里的样子;快照之后新建的被删掉;被 ignore 的不碰;
//  · 预览只算不动(盘上一个字节不变),清单和行数是 now → 快照 的方向;
//  · 真索引不动(人暂存过的照样暂存着);
//  · 项目开在子目录里时,仓库别处不碰;
//  · 文件名里有通配符 / 空格照样还原;
//  · 不是 git 仓库、快照被回收 —— 各有一句人话;
//  · 撤销:回到回退前的样子,只动那次动过的文件;之后又改过就整个不做;
//  · 现在的样子没存下来的文件(超大)不许被盖掉;存得下的(被忽略、但提交过)点名补拍;
//  · 自带 git 仓库的目录一律不动;非得换掉它才能还原的整个不做;
//  · 那时就在盘上、只是没拍进快照的:不当新建的删;
//  · 过滤器、行尾换算、稀疏检出:回退铺得对,撤销一个字节不差;
//  · 做到一半失败:放回原样。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './git-run'
import { planRestore, RESTORE_GONE, RESTORE_NOT_GIT, restoreWorktree, undoRestore, type Snap, type UndoPoint } from './turn-restore'
import { SNAP_INDEX_NAME, SNAP_UNTRACKED_BYTES_CAP, SNAP_UNTRACKED_COUNT_CAP, snapshotWorktree } from './turn-snapshot'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 })

let repo = ''
const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8' })
const write = (rel: string, body: string): void => {
  mkdirSync(join(repo, rel, '..'), { recursive: true })
  writeFileSync(join(repo, rel), body)
}
const read = (rel: string): string => readFileSync(join(repo, rel), 'utf8')

async function snap(dir = repo): Promise<string> {
  const r = await snapshotWorktree(dir)
  if (!r.ok) throw new Error(r.error)
  return r.sha
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'selena-turnrestore-'))
  git('init', '-q')
  git('checkout', '-q', '-b', 'main')
  git('config', 'user.email', 't@e.com')
  git('config', 'user.name', 'T')
  git('config', 'commit.gpgsign', 'false')
  write('a.txt', 'a1\n')
  write('b.txt', 'b1\nb2\n')
  write('.gitignore', 'ignored.log\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

describe('planRestore / restoreWorktree', () => {
  it('改的回去、删的回来、新建的删掉、ignore 的不碰;未跟踪但快照里有的也回来', async () => {
    write('u.txt', 'untracked before\n')
    const sha = await snap()
    write('a.txt', 'a1\nA2\nA3\n')
    rmSync(join(repo, 'b.txt'))
    write('new.txt', 'new\n')
    write('u.txt', 'changed\n')
    write('ignored.log', 'log\n')

    const p = await planRestore(repo, sha)
    if (!p.ok) throw new Error(p.error)
    expect([...p.plan.files].sort()).toEqual(['a.txt', 'b.txt', 'new.txt', 'u.txt'])
    expect(p.plan.remove).toEqual(['new.txt'])
    // now → 快照:加回 b 的两行 + u 的一行;去掉 a 的两行 + new 的一行 + u 的一行
    expect(p.plan.insertions).toBe(3)
    expect(p.plan.deletions).toBe(4)
    // 预览不动盘
    expect(read('a.txt')).toBe('a1\nA2\nA3\n')
    expect(existsSync(join(repo, 'new.txt'))).toBe(true)

    const r = await restoreWorktree(repo, sha)
    expect(r.ok).toBe(true)
    expect(read('a.txt')).toBe('a1\n')
    expect(read('b.txt')).toBe('b1\nb2\n')
    expect(read('u.txt')).toBe('untracked before\n')
    expect(existsSync(join(repo, 'new.txt'))).toBe(false)
    expect(read('ignored.log')).toBe('log\n')
    // 回去之后再算一遍:没有差了
    const again = await planRestore(repo, sha)
    expect(again.ok && again.plan.files).toEqual([])
  })

  it('真索引不动:人暂存过的照样暂存着', async () => {
    const sha = await snap()
    write('a.txt', 'staged\n')
    git('add', 'a.txt')
    const cached = git('diff', '--cached')
    expect((await restoreWorktree(repo, sha)).ok).toBe(true)
    expect(read('a.txt')).toBe('a1\n')
    expect(git('diff', '--cached')).toBe(cached)
  })

  it('项目开在子目录:只管子目录,路径相对项目目录', async () => {
    write('sub/x.txt', 'x1\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'sub')
    const sub = join(repo, 'sub')
    const sha = await snap(sub)
    write('sub/x.txt', 'x2\n')
    write('sub/y.txt', 'y\n')
    write('a.txt', 'outside\n')
    const p = await planRestore(sub, sha)
    if (!p.ok) throw new Error(p.error)
    expect([...p.plan.files].sort()).toEqual(['x.txt', 'y.txt'])
    expect((await restoreWorktree(sub, sha)).ok).toBe(true)
    expect(read('sub/x.txt')).toBe('x1\n')
    expect(existsSync(join(repo, 'sub/y.txt'))).toBe(false)
    expect(read('a.txt')).toBe('outside\n')
  })

  it('文件名里的通配符 / 空格是字面字符', async () => {
    write('[a].txt', 'lit1\n')
    write('a b.txt', 'sp1\n')
    write('a.txt', 'a1\n')
    const sha = await snap()
    write('[a].txt', 'lit2\n')
    write('a b.txt', 'sp2\n')
    expect((await restoreWorktree(repo, sha)).ok).toBe(true)
    expect(read('[a].txt')).toBe('lit1\n')
    expect(read('a b.txt')).toBe('sp1\n')
  })

  it('不是 git 仓库 / 快照不在了 / sha 格式不对:各有一句人话', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'selena-turnrestore-plain-'))
    try {
      expect(await planRestore(plain, 'abcdef1')).toEqual({ ok: false, notGit: true, error: RESTORE_NOT_GIT })
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
    expect(await planRestore(repo, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef')).toEqual({ ok: false, gone: true, error: RESTORE_GONE })
    expect(await restoreWorktree(repo, 'HEAD; rm -rf /')).toMatchObject({ ok: false })
  })
})

describe('盖掉就找不回来的,不许盖', () => {
  it('★ 快照里有、现在被换成一个拍不进快照的大文件:整个不做,点名;盘上一个字节不变', async () => {
    write('u.bin', 'small\n')
    const sha = await snap()
    rmSync(join(repo, 'u.bin'))
    await snap() // 私有索引里把它忘掉,下一次它又是「未跟踪」
    write('u.bin', 'x'.repeat(SNAP_UNTRACKED_BYTES_CAP + 1))
    write('a.txt', 'A\n')
    for (const r of [await planRestore(repo, sha), await restoreWorktree(repo, sha)]) {
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('u.bin') })
      expect(r).not.toHaveProperty('undo')
    }
    expect(lstatSync(join(repo, 'u.bin')).size).toBe(SNAP_UNTRACKED_BYTES_CAP + 1)
    expect(read('a.txt')).toBe('A\n')
  })

  it('★ 快照里的文件现在是个目录,里面有拍不进来的(被忽略的):同样不做', async () => {
    write('d', 'file\n')
    const sha = await snap()
    rmSync(join(repo, 'd'))
    write('d/ignored.log', 'mine\n')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: false, error: expect.stringContaining('d/ignored.log') })
    expect(read('d/ignored.log')).toBe('mine\n')
  })

  it('★ 快照里的目录现在是个拍不进来的文件(半路上挡着):同样不做', async () => {
    write('ignored.log/in.txt', '以前是目录\n')
    git('add', '-f', '-A')
    git('commit', '-q', '-m', 'dir')
    const sha = await snap()
    rmSync(join(repo, 'ignored.log'), { recursive: true })
    await snap()
    write('ignored.log', 'mine\n')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: false, error: expect.stringContaining('ignored.log') })
    expect(read('ignored.log')).toBe('mine\n')
  })
})

/** 回退到 `sha`,交出撤销要用的那份。 */
async function back(sha: string, dir = repo): Promise<UndoPoint> {
  const r = await restoreWorktree(dir, sha)
  if (!r.ok || !r.undo) throw new Error(r.ok ? '没给 undo' : r.error)
  return r.undo
}

describe('undoRestore', () => {
  it('★ 回到回退前的样子:改的、删的、新建的都放回去;真索引不动;预览不动盘', async () => {
    const sha = await snap()
    write('a.txt', 'A\n')
    rmSync(join(repo, 'b.txt'))
    write('new/n.txt', 'n1\nn2\n')
    git('add', 'a.txt')
    const cached = git('diff', '--cached')
    const u = await back(sha)
    expect(read('a.txt')).toBe('a1\n')

    const dry = await undoRestore(repo, u, true)
    if (!dry.ok) throw new Error(dry.error)
    expect([...dry.plan.files].sort()).toEqual(['a.txt', 'b.txt', 'new/n.txt'])
    expect([dry.plan.insertions, dry.plan.deletions]).toEqual([3, 3])
    expect(read('a.txt')).toBe('a1\n')

    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true, plan: { files: dry.plan.files } })
    expect(read('a.txt')).toBe('A\n')
    expect(existsSync(join(repo, 'b.txt'))).toBe(false)
    expect(read('new/n.txt')).toBe('n1\nn2\n')
    expect(git('diff', '--cached')).toBe(cached)
  })

  it('★ 回退之后在别的文件上的活不受影响', async () => {
    const sha = await snap()
    write('a.txt', 'A\n')
    const u = await back(sha)
    write('b.txt', '回退之后改的\n')
    write('later.txt', 'later\n')
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true, plan: { files: ['a.txt'] } })
    expect(read('a.txt')).toBe('A\n')
    expect(read('b.txt')).toBe('回退之后改的\n')
    expect(read('later.txt')).toBe('later\n')
  })

  it('★ 那几个文件里有一个回退之后又改过(或者又冒出来一个同名的):整个不做,点名', async () => {
    const sha = await snap()
    write('a.txt', 'A\n')
    write('b.txt', 'B\n')
    write('new.txt', 'n\n')
    const u = await back(sha)
    write('a.txt', '又改了\n')
    const r = await undoRestore(repo, u, false)
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('a.txt') })
    expect(r.ok ? '' : r.error).not.toContain('b.txt')
    expect([read('a.txt'), read('b.txt'), existsSync(join(repo, 'new.txt'))]).toEqual(['又改了\n', 'b1\nb2\n', false])
    write('a.txt', 'a1\n')
    write('new.txt', '另一个\n')
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: false, error: expect.stringContaining('new.txt') })
    expect(read('new.txt')).toBe('另一个\n')
  })

  it('又冒出来的那个拍不进快照(超大)也认得出来', async () => {
    const sha = await snap()
    write('new.txt', 'n\n')
    const u = await back(sha)
    await snap() // 回退之后又开过一轮:私有索引里已经没有它了
    write('new.txt', 'x'.repeat(SNAP_UNTRACKED_BYTES_CAP + 1))
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: false, error: expect.stringContaining('new.txt') })
    expect(lstatSync(join(repo, 'new.txt')).size).toBe(SNAP_UNTRACKED_BYTES_CAP + 1)
  })

  it('撤销过再撤一次:没有要动的,不报错', async () => {
    const sha = await snap()
    write('a.txt', 'A\n')
    const u = await back(sha)
    await undoRestore(repo, u, false)
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true, plan: { files: [] } })
    expect(read('a.txt')).toBe('A\n')
  })

  it('★ 文件变目录、目录变文件:回退和撤销两头都走得通', async () => {
    write('x', '文件\n')
    write('y/in.txt', '目录里\n')
    const sha = await snap()
    rmSync(join(repo, 'x'))
    rmSync(join(repo, 'y'), { recursive: true })
    write('x/in.txt', '现在是目录\n')
    write('y', '现在是文件\n')
    const u = await back(sha)
    expect([read('x'), read('y/in.txt')]).toEqual(['文件\n', '目录里\n'])
    expect((await undoRestore(repo, u, false)).ok).toBe(true)
    expect([read('x/in.txt'), read('y')]).toEqual(['现在是目录\n', '现在是文件\n'])
  })

  it('项目开在子目录:仓库别处不碰', async () => {
    write('sub/x.txt', 'x1\n')
    const sub = join(repo, 'sub')
    const sha = await snap(sub)
    write('sub/x.txt', 'x2\n')
    write('a.txt', 'outside\n')
    const u = await back(sha, sub)
    write('a.txt', 'outside again\n')
    expect(await undoRestore(sub, u, false)).toMatchObject({ ok: true, plan: { files: ['x.txt'] } })
    expect([read('sub/x.txt'), read('a.txt')]).toEqual(['x2\n', 'outside again\n'])
  })

  it('两张快照少一张 / 格式不对 / 不是 git 仓库:说清楚,不动盘', async () => {
    const sha = await snap()
    write('a.txt', 'A\n')
    const u = await back(sha)
    const none = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
    expect(await undoRestore(repo, { ...u, before: none }, false)).toEqual({ ok: false, gone: true, error: RESTORE_GONE })
    expect(await undoRestore(repo, { ...u, to: none }, false)).toEqual({ ok: false, gone: true, error: RESTORE_GONE })
    expect(await undoRestore(repo, { ...u, to: 'HEAD; rm -rf /' }, false)).toMatchObject({ ok: false })
    const plain = mkdtempSync(join(tmpdir(), 'selena-turnrestore-plain-'))
    try {
      expect(await undoRestore(plain, u, false)).toMatchObject({ ok: false, notGit: true })
      expect(readdirSync(plain)).toEqual([])
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
    expect(read('a.txt')).toBe('a1\n')
  })
})

describe('自带 git 仓库的目录', () => {
  const inRepo = (rel: string, ...args: string[]): void =>
    void execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { cwd: join(repo, rel), stdio: 'pipe' })

  /** 在 `rel` 建一个有提交、还有没提交改动的仓库。 */
  function nestedRepo(rel: string): void {
    mkdirSync(join(repo, rel), { recursive: true })
    inRepo(rel, 'init', '-q')
    write(`${rel}/in.txt`, '提交过的\n')
    inRepo(rel, 'add', '-A')
    inRepo(rel, 'commit', '-q', '-m', 'x')
    write(`${rel}/in.txt`, '没提交的\n')
  }

  it('★ 这一轮新 clone 的:不动、报出来,别的文件照退;撤销也不碰它', async () => {
    const sha = await snap()
    write('a.txt', 'A\n')
    write('new.txt', 'n\n')
    nestedRepo('lib')
    expect(await planRestore(repo, sha)).toMatchObject({ ok: true, plan: { files: ['a.txt', 'new.txt'], nested: ['lib'] } })
    const u = await back(sha)
    expect([read('a.txt'), existsSync(join(repo, 'new.txt')), read('lib/in.txt'), existsSync(join(repo, 'lib/.git'))]).toEqual(['a1\n', false, '没提交的\n', true])
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true, plan: { files: ['a.txt', 'new.txt'] } })
    expect(read('lib/in.txt')).toBe('没提交的\n')
  })

  it.each([
    ['文件', () => write('lib', '原来是文件\n')],
    ['链接', () => symlinkSync('a.txt', join(repo, 'lib'))]
  ])('★ 快照里那儿是个%s,现在是仓库:整个不做,点名,一个字节不丢', async (_n, make) => {
    make()
    const sha = await snap()
    rmSync(join(repo, 'lib'))
    nestedRepo('lib')
    write('a.txt', 'A\n')
    for (const r of [await planRestore(repo, sha), await restoreWorktree(repo, sha)]) {
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/^lib 现在是一个单独的 git 仓库/) })
    }
    expect([read('a.txt'), read('lib/in.txt'), existsSync(join(repo, 'lib/.git'))]).toEqual(['A\n', '没提交的\n', true])
  })

  it('★ 快照里的文件现在是个目录,仓库在它下面:同样不做', async () => {
    write('d', '原来是文件\n')
    const sha = await snap()
    rmSync(join(repo, 'd'))
    nestedRepo('d/deep/lib')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: false, error: expect.stringMatching(/^d\/deep\/lib 现在是一个单独的 git 仓库/) })
    expect(read('d/deep/lib/in.txt')).toBe('没提交的\n')
  })

  it('★ 快照里那儿是个仓库,现在换成了普通目录:里面的文件不删', async () => {
    nestedRepo('lib')
    const sha = await snap()
    rmSync(join(repo, 'lib'), { recursive: true })
    await snap()
    write('lib/in.txt', '普通文件\n')
    write('a.txt', 'A\n')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: true, plan: { files: ['a.txt'], nested: ['lib'] } })
    expect(read('lib/in.txt')).toBe('普通文件\n')
  })

  it('★ 子模块换了提交,又配了 submodule.recurse / diff.ignoreSubmodules=all:里面没提交的不冲掉,照样报出来', async () => {
    nestedRepo('lib')
    git('add', 'lib')
    write('.gitmodules', '[submodule "lib"]\n\tpath = lib\n\turl = ./lib\n')
    git('add', '.gitmodules')
    git('commit', '-q', '-m', 'sub')
    git('config', 'submodule.recurse', 'true')
    git('config', 'diff.ignoreSubmodules', 'all')
    const sha = await snap()
    inRepo('lib', 'commit', '-q', '-a', '-m', 'y')
    write('lib/in.txt', '又改了,没提交\n')
    write('a.txt', 'A\n')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: true, plan: { files: ['a.txt'], nested: ['lib'] } })
    expect(read('lib/in.txt')).toBe('又改了,没提交\n')
  })
})

describe('那时就在、只是没拍进去的:不是新建的,不许删', () => {
  const gone = (rel: string): boolean => !existsSync(join(repo, rel))

  it('★ 改掉 .gitignore 那条规则:.env、被忽略的目录都不动、报出来;撤销也不受它们影响', async () => {
    write('.gitignore', '.env\ndata/\n')
    write('.env', 'SECRET=1\n')
    write('data/x.db', 'DB\n')
    const sha = await snap()
    write('.gitignore', '# 没了\n')
    write('a.txt', 'A\n')
    const p = await planRestore(repo, sha)
    if (!p.ok) throw new Error(p.error)
    expect([p.plan.files.sort(), p.plan.kept.sort()]).toEqual([
      ['.gitignore', 'a.txt'],
      ['.env', 'data/x.db']
    ])
    const u = await back(sha)
    expect([read('.env'), read('data/x.db'), read('a.txt')]).toEqual(['SECRET=1\n', 'DB\n', 'a1\n'])
    write('.env', 'SECRET=2\n')
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
    expect([read('.env'), read('a.txt'), read('.gitignore')]).toEqual(['SECRET=2\n', 'A\n', '# 没了\n'])
  })

  it('太大没拍、后来变小了的:同样不动', async () => {
    write('app.log', 'x'.repeat(SNAP_UNTRACKED_BYTES_CAP + 1))
    const sha = await snap()
    write('app.log', '轮转过了\n')
    write('a.txt', 'A\n')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: true, plan: { files: ['a.txt'], kept: ['app.log'] } })
    expect(read('app.log')).toBe('轮转过了\n')
  })

  it('★ 同一个目录里那之后新建的照删:空目录、只有被忽略文件的目录都不算「那时就在」', async () => {
    mkdirSync(join(repo, 'empty'))
    write('logs/ignored.log', 'log\n')
    const sha = await snap()
    write('empty/new.txt', 'n\n')
    write('logs/new.txt', 'n\n')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: true, plan: { remove: ['empty/new.txt', 'logs/new.txt'], kept: [] } })
    expect([gone('empty/new.txt'), gone('logs/new.txt'), read('logs/ignored.log')]).toEqual([true, true, 'log\n'])
  })

  it.skipIf(process.getuid?.() === 0)('不动的那个正好占着要还原的位置:整个不做,不许盖掉', async () => {
    write('priv/u.txt', 'u\n')
    git('add', '-A')
    git('commit', '-qm', 'priv')
    chmodSync(join(repo, 'priv'), 0)
    const sha = await snap()
    chmodSync(join(repo, 'priv'), 0o755)
    rmSync(join(repo, 'priv/u.txt'))
    write('priv/u.txt/mine.txt', '我的\n')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: false, error: expect.stringContaining('priv/u.txt/mine.txt') })
    expect(read('priv/u.txt/mine.txt')).toBe('我的\n')
  })

  it.skipIf(process.getuid?.() === 0)('读不了的目录里有什么不知道:也不动', async () => {
    write('priv/u.txt', 'u\n')
    chmodSync(join(repo, 'priv'), 0)
    const sha = await snap()
    chmodSync(join(repo, 'priv'), 0o755)
    expect(await planRestore(repo, sha)).toMatchObject({ ok: true, plan: { files: [], kept: ['priv/u.txt'] } })
  })

  it('★ 回退铺回来的文件落在当时被忽略的目录里:撤销照样删掉它', async () => {
    write('gen/i.js', '1\n')
    const sha = await snap()
    rmSync(join(repo, 'gen'), { recursive: true })
    write('gen/other.js', '一直在\n')
    write('.gitignore', 'ignored.log\ngen/\n')
    const u = await back(sha)
    expect(read('gen/i.js')).toBe('1\n')
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
    expect([gone('gen/i.js'), read('gen/other.js')]).toEqual([true, '一直在\n'])
  })

  it('那份清单读不出来:整个不做,不猜', async () => {
    const sha = await snap()
    write('new.txt', 'n\n')
    const [tree, parent] = git('rev-parse', `${sha}^{tree}`, `${sha}^`).split('\n')
    const bad = git('commit-tree', tree, '-p', parent, '-m', `selena turn snapshot\n\nunsnapped ${'1'.repeat(40)}`).trim()
    expect(await restoreWorktree(repo, bad)).toMatchObject({ ok: false, error: expect.stringContaining('没拍进来') })
    expect(read('new.txt')).toBe('n\n')
    // 加清单之前拍的(没有那一行):照老办法。
    const old = git('commit-tree', tree, '-p', parent, '-m', 'selena turn snapshot').trim()
    expect(await planRestore(repo, old)).toMatchObject({ ok: true, plan: { remove: ['new.txt'] } })
  })
})

describe('不点名就拍不进快照的那些', () => {
  /** 回退 → 撤销 → 再回退,每一步盘上都对;之后的快照也还看得见它。 */
  async function round(rel: string, old: string, now: string): Promise<void> {
    const sha = await snap()
    write('a.txt', 'A\n')
    write(rel, now)
    const u = await back(sha)
    expect(read(rel) === old).toBe(true)
    const r = await undoRestore(repo, u, false)
    if (!r.ok) throw new Error(r.error)
    expect(r.plan.files).toContain(rel)
    expect(read(rel) === now).toBe(true)
    await back(sha)
    expect([read(rel) === old, read('a.txt')]).toEqual([true, 'a1\n'])
    write(rel, now)
    expect(await planRestore(repo, sha)).toMatchObject({ ok: true, plan: { files: [rel] } })
  }

  it('★ 提交过、又被忽略的产物', async () => {
    write('dist/i.js', '旧\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    write('.gitignore', 'ignored.log\ndist/\n')
    await round('dist/i.js', '旧\n', '新\n')
  })

  it('★ 提交过的大文件', async () => {
    const big = (c: string): string => c.repeat(SNAP_UNTRACKED_BYTES_CAP + 1)
    write('m.bin', big('a'))
    git('add', '-A')
    git('commit', '-q', '-m', 'big')
    await round('m.bin', big('a'), big('b'))
  })

  it('★ 一次还原很多:往后的快照不失明,撤销一个不漏', async () => {
    const n = SNAP_UNTRACKED_COUNT_CAP + 5
    for (let i = 0; i < n; i++) write(`v/f${i}`, '旧\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'many')
    const sha = await snap()
    rmSync(join(repo, 'v'), { recursive: true })
    const u = await back(sha)
    expect(readdirSync(join(repo, 'v'))).toHaveLength(n)
    write('v/f0', '回退之后改的\n')
    expect(await planRestore(repo, sha)).toMatchObject({ ok: true, plan: { files: ['v/f0'] } })
    write('v/f0', '旧\n')
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
    expect(existsSync(join(repo, 'v/f1'))).toBe(false)
  })

  it('★ 上一轮删掉、这一轮重新生成的产物(被忽略):补拍进来,照样能退、能撤', async () => {
    write('dist/i.js', '旧\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    write('.gitignore', 'ignored.log\ndist/\n')
    const sha = await snap()
    rmSync(join(repo, 'dist'), { recursive: true })
    await snap()
    write('dist/i.js', '重新生成的\n')
    write('a.txt', 'A\n')
    const u = await back(sha)
    expect([read('dist/i.js'), read('a.txt')]).toEqual(['旧\n', 'a1\n'])
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
    expect([read('dist/i.js'), read('a.txt')]).toEqual(['重新生成的\n', 'A\n'])
  })

  it('★ 要补拍的太多:不补了,整个不做', async () => {
    const n = SNAP_UNTRACKED_COUNT_CAP + 5
    const all = (body: string, from = 0, to = n): void => {
      for (let i = from; i < to; i++) write(`dist/f${i}`, body)
    }
    // 从没提交过(提交过的不受个数限制);分两次,每次都没超。
    all('旧\n', 0, 1500)
    await snap()
    all('旧\n', 1500)
    await snap()
    write('.gitignore', 'ignored.log\ndist/\n')
    const sha = await snap()
    rmSync(join(repo, 'dist'), { recursive: true })
    await snap()
    all('重新生成的\n')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: false, error: expect.stringContaining(`等 ${n} 个文件`) })
    expect(read('dist/f0')).toBe('重新生成的\n')
  })

  it('补拍的文件名是 `:` 开头的(git 的 pathspec 前缀):收它自己,不是去掉冒号的那个', async () => {
    write(':a.js', '旧\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'js')
    write('.gitignore', 'ignored.log\n*.js\n')
    const sha = await snap()
    rmSync(join(repo, ':a.js'))
    await snap()
    write(':a.js', '新\n')
    write('a.js', '一直被忽略的\n')
    const u = await back(sha)
    expect(git('ls-tree', '--name-only', u.before).split('\n').filter((f) => f.endsWith('.js'))).toEqual([':a.js'])
    expect([read(':a.js'), read('a.js')]).toEqual(['旧\n', '一直被忽略的\n'])
  })
})

describe('盘上的字节和 git 存的不一样', () => {
  it('★ .gitattributes 是这一轮加的 / 改的:先还原它,别的文件才铺得对', async () => {
    const sha = await snap()
    write('.gitattributes', '* text eol=crlf\n')
    write('a.txt', 'A\r\n')
    const u = await back(sha)
    expect([read('a.txt'), existsSync(join(repo, '.gitattributes'))]).toEqual(['a1\n', false])
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
    expect([read('a.txt'), read('.gitattributes')]).toEqual(['A\r\n', '* text eol=crlf\n'])
  })

  it('排在 .gitattributes 前面的文件(.a.txt)也照还原后的规则铺', async () => {
    write('.gitattributes', '*.txt -text\n')
    write('.a.txt', '1\n')
    const sha = await snap()
    write('.gitattributes', '*.txt text eol=crlf\n')
    write('.a.txt', '2\r\n')
    await back(sha)
    expect([read('.a.txt'), read('.gitattributes')]).toEqual(['1\n', '*.txt -text\n'])
  })

  it('★ 盘上是 LF、规则却说铺成 CRLF:撤销不许顺手换行尾', async () => {
    write('.gitattributes', '*.txt text eol=crlf\n')
    const sha = await snap()
    write('a.txt', 'A\n')
    const u = await back(sha)
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
    expect(read('a.txt')).toBe('A\n')
  })

  it('★ 可不可执行 git 说了不算的仓库(core.fileMode=false):撤销把执行位也还回去', async () => {
    write('run.sh', '1\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'sh')
    git('config', 'core.fileMode', 'false')
    chmodSync(join(repo, 'run.sh'), 0o755)
    const sha = await snap()
    write('run.sh', '2\n')
    const u = await back(sha)
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
    expect([read('run.sh'), statSync(join(repo, 'run.sh')).mode & 0o777]).toEqual(['2\n', 0o755])
  })

  it('★ 会丢东西的 clean 过滤器(nbstripout 这类)、CRLF、不平常的文件名:撤销一个字节不差', async () => {
    git('config', 'filter.strip.clean', 'sed /^OUT/d')
    git('config', 'filter.strip.smudge', 'cat')
    git('config', 'core.autocrlf', 'input')
    write('.gitattributes', '*.nb filter=strip\n')
    const names = ['n.nb', 'd/"q" é.nb', 'crlf.txt']
    for (const f of names) write(f, 'v1\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'nb')
    const sha = await snap()
    const now: Record<string, string> = { 'n.nb': 'v2\nOUT 3\n', 'd/"q" é.nb': 'v2\nOUT 4\n', 'crlf.txt': 'v2\r\nx\r\n' }
    for (const f of names) write(f, now[f])
    chmodSync(join(repo, 'n.nb'), 0o755)
    const u = await back(sha)
    expect(names.map(read)).toEqual(['v1\n', 'v1\n', 'v1\n'])
    expect(Object.keys(u.raw ?? {}).sort()).toEqual([...names].sort())
    expect(await undoRestore(repo, JSON.parse(JSON.stringify(u)) as UndoPoint, false)).toMatchObject({ ok: true })
    expect(names.map(read)).toEqual(names.map((f) => now[f]))
    expect(statSync(join(repo, 'n.nb')).mode & 0o111).not.toBe(0)
    expect(readdirSync(join(repo, '.git')).filter((f) => f.startsWith('selena-restore'))).toEqual([])
  })

  it('★ 稀疏检出:范围外新建的也拍得进、退得掉、撤得回', async () => {
    write('in/i.txt', 'i\n')
    write('out/o.txt', 'o\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'dirs')
    git('sparse-checkout', 'set', 'in')
    const sha = await snap()
    write('out/new.txt', 'n\n')
    write('in/i.txt', 'I\n')
    const u = await back(sha)
    expect([existsSync(join(repo, 'out/new.txt')), read('in/i.txt')]).toEqual([false, 'i\n'])
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
    expect([read('out/new.txt'), read('in/i.txt'), existsSync(join(repo, 'out/o.txt'))]).toEqual(['n\n', 'I\n', false])
  })
})

describe('同时来的', () => {
  /** 动完手之后那张拍得很慢:后来的要是没在等,有的是时间插进来。 */
  const slow = (log: string[]): Snap => {
    let n = 0
    return async (dir, keep) => {
      if (++n > 1) await new Promise((r) => setTimeout(r, 400))
      const r = await snapshotWorktree(dir, SNAP_INDEX_NAME, keep)
      log.push(n > 1 ? '前一个做完' : '前一个看过')
      return r
    }
  }

  it('★ 两边同时退:后一个等前一个做完再算,不照着过期的清单动手', async () => {
    const one = await snap()
    write('a.txt', '2\n')
    write('new.txt', 'n\n')
    const two = await snap()
    write('a.txt', '3\n')
    const outside = AsyncLocalStorage.snapshot()
    const log: string[] = []
    let second: ReturnType<typeof restoreWorktree> | undefined
    const late: Snap = (dir, keep) => (log.push('后一个开始看'), snapshotWorktree(dir, SNAP_INDEX_NAME, keep))
    // 前一个拍完「此刻」、还没动手的时候,后一个来了。
    const x = await restoreWorktree(repo, one, slow(log), () => (second = outside(() => restoreWorktree(repo, two, late))))
    const y = await second
    if (!x.ok || !y?.ok || !y.undo) throw new Error('都该成')
    expect(log.slice(0, 3)).toEqual(['前一个看过', '前一个做完', '后一个开始看'])
    expect(y.plan.files.sort()).toEqual(['a.txt', 'new.txt'])
    expect([read('a.txt'), read('new.txt')]).toEqual(['2\n', 'n\n'])
    expect(git('show', `${y.undo.before}:a.txt`)).toBe('a1\n')
  })

  it('★ 退到一半时别处来拍快照:等退完再拍,不拍新旧混着的', async () => {
    const outside = AsyncLocalStorage.snapshot()
    const sha = await snap()
    write('a.txt', 'A\n')
    write('b.txt', 'B\n')
    const log: string[] = []
    let other: Promise<string> | undefined
    // 「此刻」那张拍完、还没动手的时候,别的标签开始新一轮。
    const r = await restoreWorktree(repo, sha, slow(log), () => {
      other = outside(() => snap())
      void other.then(() => log.push('别处拍完'))
    })
    if (!r.ok) throw new Error(r.error)
    const seen = (await other) ?? ''
    expect(log).toEqual(['前一个看过', '前一个做完', '别处拍完'])
    expect([git('show', `${seen}:a.txt`), git('show', `${seen}:b.txt`)]).toEqual(['a1\n', 'b1\nb2\n'])
  })

  it('★ 不排在推送后面:有一次写操作占着队列,照样立刻退', async () => {
    const sha = await snap()
    write('a.txt', 'A\n')
    let done = false
    const busy = run(['-c', 'alias.nap=!sleep 3', 'nap'], { cwd: repo, class: 'write', env: 'no-edit' }).then((x) => {
      done = true
      expect(x.ok).toBe(true)
    })
    expect((await restoreWorktree(repo, sha)).ok).toBe(true)
    expect(done).toBe(false)
    await busy
  })
})

describe('退得成、放得回', () => {
  it('★ 动手之前先交凭据(做到一半进程没了也撤得掉);没什么可退的不交', async () => {
    const sha = await snap()
    const got: UndoPoint[] = []
    const begin = (u: UndoPoint): void => void got.push(u, { before: read('a.txt'), to: '' })
    expect((await restoreWorktree(repo, sha, undefined, begin)).ok).toBe(true)
    expect(got).toEqual([])
    write('a.txt', 'A\n')
    const r = await restoreWorktree(repo, sha, undefined, begin)
    if (!r.ok || !r.undo) throw new Error('该成')
    expect(got[1].before).toBe('A\n')
    expect(got[0]).toEqual({ before: r.undo.before, to: sha })
    // 没有 after 的那份也撤得掉。
    expect(await undoRestore(repo, got[0], false)).toMatchObject({ ok: true })
    expect(read('a.txt')).toBe('A\n')
  })

  it('路过的目录里有互相指着的链接:数得完,不挡回退', async () => {
    write('t/x', 'x\n')
    write('.gitignore', 'ignored.log\nnm\n')
    const sha = await snap()
    rmSync(join(repo, 't'), { recursive: true })
    for (const [a, b] of [['p', 'q'], ['q', 'p']]) {
      mkdirSync(join(repo, 't/x/nm', a), { recursive: true })
      symlinkSync(`../${b}`, join(repo, 't/x/nm', a, b))
    }
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: false, error: expect.stringContaining('t/x/nm/') })
  })

  it('★ 真索引被锁着、文件标了 skip-worktree:照样退得成,不留临时索引', async () => {
    write('cfg.json', '1\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'cfg')
    const sha = await snap()
    git('update-index', '--skip-worktree', 'cfg.json')
    write('cfg.json', '2\n')
    write('a.txt', 'A\n')
    write('.git/index.lock', '')
    try {
      const u = await back(sha)
      expect([read('cfg.json'), read('a.txt')]).toEqual(['1\n', 'a1\n'])
      expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
      expect([read('cfg.json'), read('a.txt')]).toEqual(['2\n', 'A\n'])
    } finally {
      rmSync(join(repo, '.git/index.lock'))
    }
    expect(readdirSync(join(repo, '.git')).filter((f) => f.startsWith('selena-restore'))).toEqual([])
  })

  it('★ 权限:600 的文件回退、撤销之后还是 600;可不可执行听快照的', async () => {
    write('k.pem', 'k1\n')
    chmodSync(join(repo, 'k.pem'), 0o600)
    write('run.sh', 'r1\n')
    chmodSync(join(repo, 'run.sh'), 0o700)
    const sha = await snap()
    write('k.pem', 'k2\n')
    write('n.pem', 'n\n')
    chmodSync(join(repo, 'n.pem'), 0o600)
    chmodSync(join(repo, 'run.sh'), 0o600)
    const mode = (f: string): number => statSync(join(repo, f)).mode & 0o777
    const u = await back(sha)
    expect([read('k.pem'), mode('k.pem'), mode('run.sh')]).toEqual(['k1\n', 0o600, 0o700])
    // 凭据要落盘,过一遍 JSON
    expect((await undoRestore(repo, JSON.parse(JSON.stringify(u)) as UndoPoint, false)).ok).toBe(true)
    expect([read('k.pem'), mode('k.pem'), mode('n.pem'), mode('run.sh')]).toEqual(['k2\n', 0o600, 0o600, 0o600])
  })

  it('铺出来的和快照里存的不一样(有 smudge、没有 clean 的过滤器):不当成「又改过」,撤得掉', async () => {
    git('config', 'filter.up.smudge', 'tr a-z A-Z')
    write('.gitattributes', '*.dat filter=up\n')
    write('m.dat', 'one\n')
    const sha = await snap()
    write('m.dat', 'two\n')
    const u = await back(sha)
    expect(read('m.dat')).toBe('ONE\n')
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true, plan: { files: ['m.dat'] } })
    expect(read('m.dat')).toBe('two\n')
  })

  it('★ 目录变回链接:链接那头的同名文件不许被删', async () => {
    write('real/x.txt', '别处的\n')
    symlinkSync('real', join(repo, 'd'))
    const sha = await snap()
    rmSync(join(repo, 'd'))
    write('d/x.txt', '现在是目录\n')
    const u = await back(sha)
    expect([lstatSync(join(repo, 'd')).isSymbolicLink(), read('real/x.txt')]).toEqual([true, '别处的\n'])
    expect((await undoRestore(repo, u, false)).ok).toBe(true)
    expect([lstatSync(join(repo, 'd')).isDirectory(), read('d/x.txt'), read('real/x.txt')]).toEqual([true, '现在是目录\n', '别处的\n'])
  })

  // root 不受目录权限约束,这几条失败造不出来。
  describe.skipIf(process.getuid?.() === 0)('做到一半失败', () => {
    const lock = (on: boolean): void => chmodSync(join(repo, 'lock'), on ? 0o555 : 0o755)
    const state = (): unknown[] => [read('a.txt'), existsSync(join(repo, 'new.txt')), read('lock/l.txt')]
    const NOW = ['A\n', true, 'l2\n']
    const THEN = ['a1\n', false, 'l1\n']
    let sha = ''
    beforeEach(async () => {
      write('lock/l.txt', 'l1\n')
      sha = await snap()
      write('a.txt', 'A\n')
      write('new.txt', 'n\n')
      write('lock/l.txt', 'l2\n')
      lock(true)
    })
    afterEach(() => lock(false))

    it('★ 回退:放回原样,照实说,不给凭据;解开之后再来一次就成', async () => {
      const r = await restoreWorktree(repo, sha)
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('已经放回原来的样子') })
      expect(r).not.toHaveProperty('undo')
      expect(state()).toEqual(NOW)
      lock(false)
      expect((await restoreWorktree(repo, sha)).ok).toBe(true)
      expect(state()).toEqual(THEN)
    })

    it('★ 撤销:同样放回撤销前的样子,原来那份凭据还能用', async () => {
      lock(false)
      const u = await back(sha)
      lock(true)
      expect(await undoRestore(repo, u, false)).toMatchObject({ ok: false, error: expect.stringContaining('已经放回原来的样子') })
      expect(state()).toEqual(THEN)
      lock(false)
      expect((await undoRestore(repo, u, false)).ok).toBe(true)
      expect(state()).toEqual(NOW)
    })

    it('连快照都拍不成了(盘满):照样放得回去', async () => {
      let n = 0
      const once: Snap = async (d, keep) => (++n === 1 ? snapshotWorktree(d, SNAP_INDEX_NAME, keep) : { ok: false, error: '盘满' })
      expect(await restoreWorktree(repo, sha, once)).toMatchObject({ ok: false, error: expect.stringContaining('已经放回原来的样子') })
      expect(state()).toEqual(NOW)
    })
  })

  describe.skipIf(process.getuid?.() === 0)('做到一半失败,放也放不回去', () => {
    // 过滤器顺手把目录锁死再报错:铺到 m.dat 时 a.txt 已经换过了,而锁死之后谁都写不进去。
    const boom = (on: boolean): void => {
      chmodSync(repo, 0o755)
      git('config', 'filter.boom.smudge', on ? `sh -c 'chmod 555 "${repo}"; exit 1'` : 'cat')
    }
    const state = (): unknown[] => ['a.txt', 'm.dat', 'z.txt'].map((f) => (existsSync(join(repo, f)) ? read(f) : null))
    let sha = ''
    beforeEach(async () => {
      git('config', 'filter.boom.clean', 'cat')
      git('config', 'filter.boom.required', 'true')
      boom(false)
      write('.gitattributes', 'm.dat filter=boom\n')
      write('m.dat', 'm1\n')
      write('z.txt', 'z1\n')
      sha = await snap()
      write('a.txt', 'A\n')
      write('m.dat', 'm2\n')
      write('z.txt', 'z2\n')
    })
    afterEach(() => boom(false))

    /** 过一遍 JSON:凭据是要落盘的。 */
    const saved = (r: Awaited<ReturnType<typeof undoRestore>>): UndoPoint => {
      if (r.ok || !r.undo) throw new Error('该给凭据')
      expect(r.error).toContain('没能全部放回去')
      return JSON.parse(JSON.stringify(r.undo)) as UndoPoint
    }

    it('★ 回退:给凭据,过后撤得掉;停下来之后又改过的照样拦', async () => {
      boom(true)
      const u = saved(await restoreWorktree(repo, sha))
      expect(state()).not.toEqual(['A\n', 'm2\n', 'z2\n'])
      boom(false)
      write('a.txt', '停下来之后改的\n')
      expect(await undoRestore(repo, u, false)).toMatchObject({ ok: false, error: expect.stringMatching(/^回退之后 a\.txt 又改过/) })
      write('a.txt', 'a1\n')
      expect(await undoRestore(repo, u, false)).toMatchObject({ ok: true })
      expect(state()).toEqual(['A\n', 'm2\n', 'z2\n'])
    })

    it('★ 撤销:换一份凭据,过后接着撤', async () => {
      // 撤销按原字节写,碰不到过滤器 —— 除非写不成,退回照 git 铺。
      write('lock/m.dat', 'l2\n')
      const u = await back(sha)
      expect(state()).toEqual(['a1\n', 'm1\n', 'z1\n'])
      chmodSync(join(repo, 'lock'), 0o555)
      boom(true)
      const again = saved(await undoRestore(repo, u, false))
      boom(false)
      chmodSync(join(repo, 'lock'), 0o755)
      expect(await undoRestore(repo, again, false)).toMatchObject({ ok: true })
      expect(state()).toEqual(['A\n', 'm2\n', 'z2\n'])
    })
  })
})
