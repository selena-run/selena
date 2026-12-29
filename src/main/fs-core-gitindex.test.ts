// 「找文件」索引的 git ls-files 那条路(fs-core.ts 的 gitIndexSteps,2026-12-11)。
//
// 起因:Orbit 里搜 `docs/impl/context-budget.md` 只出 `.claude/worktrees/` 下 7 份副本,根目录
// 那份不在索引里 —— 走树不认 .gitignore,8000 条封顶被 worktree 吃光。改成 git ls-files 之后
// 这一份钉的是**错了也不报错、只是列表悄悄不对**的那几件事:
//  · gitignore 生效,但被忽略的**点文件**要补回来(c9d8f54:看得见隐藏文件);
//  · 工作区里删掉的文件不许出现(`-c` 会照列 index 里的条目);
//  · 嵌套仓库三种来源都要收:未跟踪的嵌套仓库、子模块、**被外层忽略的目录里**的仓库;
//  · linked worktree 不收(那就是那 7 份重复);
//  · 封顶时外层先收全、嵌套仓库按顺序收、status 说实话;
//  · 不是 git 仓库 / 外层一条都没列出来 → 退回走树。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  _setIndexCapForTest,
  fileIndexStatus,
  findFilesIn,
  indexFiles,
  invalidateFileIndex,
  parseLsFiles,
  warmFileIndex
} from './fs-core'

let root = ''

function file(rel: string, body = 'x'): void {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
}

/** 在 `dir`(相对 root)里跑 git。钉死身份/签名/协议,不吃跑测试那台机器的 ~/.gitconfig 脾气。 */
function git(dir: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', '-c', 'init.defaultBranch=main', ...args],
    { cwd: join(root, dir), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  )
}

/** 在 `dir` 建一个仓库,把 `files` 提交进去。 */
function repo(dir: string, files: string[]): void {
  mkdirSync(join(root, dir), { recursive: true })
  git(dir, 'init', '-q', '.')
  for (const f of files) file(dir ? `${dir}/${f}` : f)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'init')
}

const sorted = (xs: readonly string[]): string[] => [...xs].sort()

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'selena-gitidx-'))
  invalidateFileIndex()
})
afterEach(() => {
  _setIndexCapForTest()
  invalidateFileIndex()
  rmSync(root, { recursive: true, force: true })
})

describe('parseLsFiles', () => {
  it('已跟踪 / 未跟踪 / 已删 / 子模块 / 嵌套仓库 / sparse / 冲突 stage 去重', () => {
    const out = [
      '? src/new.ts',
      '? vendor/clone/',
      'H 100644 aaaa 0\tsrc/a.ts',
      'H 100644 bbbb 0\tsrc/gone.ts',
      'R 100644 bbbb 0\tsrc/gone.ts',
      'H 160000 cccc 0\tmods/m1',
      'S 100644 dddd 0\tsparse/out.ts',
      'M 100644 eeee 1\tconflict.ts',
      'M 100644 ffff 2\tconflict.ts',
      'M 100644 9999 3\tconflict.ts',
      'H 100644 abcd 0\twith\ttab.ts',
      ''
    ].join('\0')
    expect(parseLsFiles(out)).toEqual({
      files: ['src/new.ts', 'src/a.ts', 'conflict.ts', 'with\ttab.ts'],
      nested: ['vendor/clone', 'mods/m1']
    })
  })
})

describe('git 仓库走 ls-files', () => {
  it('★ gitignore 生效;被忽略的点文件补回;已删文件不出现;IGNORED 段照样挡', () => {
    file('.gitignore', '.env\nscratch/\n*.log\n')
    repo('', ['src/a.ts', 'src/gone.ts', 'dist/bundle.js', 'README.md'])
    file('.env')
    file('x.log')
    file('scratch/s1.ts')
    file('src/untracked.ts')
    unlinkSync(join(root, 'src/gone.ts'))
    expect(sorted(indexFiles(root))).toEqual(['.env', '.gitignore', 'README.md', 'src/a.ts', 'src/untracked.ts'])
    expect(fileIndexStatus(root)).toEqual({ source: 'git', capped: false, cap: 50_000, nestedRepos: 0, nestedListed: 0 })
  })

  it('★★ 嵌套仓库三种来源都收:未跟踪的嵌套仓库 / 子模块 / 被外层忽略目录里的仓库', () => {
    repo('', ['src/a.ts'])
    repo('vendor/clone', ['c.ts'])
    // 子模块:从一个旁边的仓库 add 进来
    repo('../sub-src-' + root.slice(-6), ['m.ts'])
    git('', 'submodule', 'add', '-q', join(root, '..', 'sub-src-' + root.slice(-6)), 'mods/m1')
    git('', 'commit', '-qm', 'sub')
    // Orbit 的形状:`gitlab/.gitignore` 是 `*`,里面按组放 clone
    file('gitlab/.gitignore', '*\n')
    repo('gitlab/g1/app', ['club.go'])
    repo('gitlab/g2/feed', ['feed.java', 'deep/x/y.java'])
    git('', 'add', '-A')
    git('', 'commit', '-qm', 'more')
    const got = indexFiles(root)
    expect(got).toEqual(
      expect.arrayContaining([
        'src/a.ts',
        'vendor/clone/c.ts',
        'mods/m1/m.ts',
        'gitlab/g1/app/club.go',
        'gitlab/g2/feed/feed.java',
        'gitlab/g2/feed/deep/x/y.java'
      ])
    )
    // 子模块那条 gitlink 本身是目录,不许当文件进来;`.gitmodules` 是普通文件,在。
    expect(got).not.toContain('mods/m1')
    expect(got).toContain('.gitmodules')
    expect(fileIndexStatus(root)).toMatchObject({ source: 'git', capped: false, nestedRepos: 4, nestedListed: 4 })
    rmSync(join(root, '..', 'sub-src-' + root.slice(-6)), { recursive: true, force: true })
  })

  it('★★ linked worktree 不收 —— 那正是 Orbit 里那 7 份重复', () => {
    file('.gitignore', '.claude/worktrees/\n')
    repo('', ['docs/impl/context-budget.md'])
    git('', 'worktree', 'add', '-q', '.claude/worktrees/agent-a', '-b', 'wt-a')
    const got = indexFiles(root)
    expect(got.filter((p) => p.endsWith('context-budget.md'))).toEqual(['docs/impl/context-budget.md'])
    expect(fileIndexStatus(root)).toMatchObject({ nestedRepos: 0 })
  })

  it('★ 嵌套仓库里的 node_modules 一类照样挡(被外层忽略目录里找仓库时也不进去)', () => {
    file('.gitignore', 'ext/\n')
    repo('', ['a.ts'])
    repo('ext/node_modules/pkg', ['index.js'])
    repo('ext/lib', ['lib.ts'])
    const got = indexFiles(root)
    expect(got).toContain('ext/lib/lib.ts')
    expect(got.some((p) => p.includes('node_modules'))).toBe(false)
  })

  it('★★ 封顶:外层先收全,嵌套仓库按路径顺序收到满为止,status 说实话', () => {
    file('.gitignore', 'gitlab/\n')
    repo('', ['a1.ts', 'a2.ts', 'a3.ts'])
    repo('gitlab/r1', ['f1.ts', 'f2.ts'])
    repo('gitlab/r2', ['f1.ts', 'f2.ts'])
    repo('gitlab/r3', ['f1.ts', 'f2.ts'])
    _setIndexCapForTest(7) // 外层 4 条(含 .gitignore)+ r1 两条 + r2 一条 → 满
    const got = indexFiles(root)
    expect(got).toHaveLength(7)
    expect(sorted(got.slice(0, 4))).toEqual(['.gitignore', 'a1.ts', 'a2.ts', 'a3.ts'])
    expect(got.slice(4)).toEqual(['gitlab/r1/f1.ts', 'gitlab/r1/f2.ts', 'gitlab/r2/f1.ts'])
    // r2 只收了一半 → 不算"完整收进来";r3 一条都没收。
    expect(fileIndexStatus(root)).toEqual({ source: 'git', capped: true, cap: 7, nestedRepos: 3, nestedListed: 1 })
  })

  it('★ 新建文件:标脏后立刻搜得到(外层不走嵌套仓库那份缓存)', () => {
    repo('', ['src/a.ts'])
    expect(findFilesIn(root, 'b.ts')).toEqual([])
    file('src/b.ts')
    invalidateFileIndex(root)
    expect(findFilesIn(root, 'b.ts')).toEqual(['src/b.ts'])
  })

  it('异步建(主进程那条)与同步建逐条一致', async () => {
    file('.gitignore', 'gitlab/\n.env\n')
    repo('', ['src/a.ts', 'src/b.ts'])
    file('.env')
    for (let i = 0; i < 10; i++) repo(`gitlab/r${i}`, [`f${i}.ts`])
    const warmed = await warmFileIndex(root)
    invalidateFileIndex()
    expect(indexFiles(root)).toEqual(warmed)
    expect(warmed).toHaveLength(14)
  })
})

describe('退回走树', () => {
  it('不是 git 仓库 → 走树(status 标 walk)', () => {
    file('src/a.ts')
    file('.hidden/x.ts')
    expect(sorted(indexFiles(root))).toEqual(['.hidden/x.ts', 'src/a.ts'])
    expect(fileIndexStatus(root)).toMatchObject({ source: 'walk', capped: false })
  })

  it('★ 项目躺在一个忽略了一切的上层仓库里(外层一条都列不出来)→ 走树,而不是空索引', () => {
    file('.gitignore', '*\n')
    git('', 'init', '-q', '.')
    file('proj/src/a.ts')
    const proj = join(root, 'proj')
    invalidateFileIndex()
    expect(indexFiles(proj)).toEqual(['src/a.ts'])
    expect(fileIndexStatus(proj)).toMatchObject({ source: 'walk' })
  })
})
