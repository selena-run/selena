// 回退 / 撤销碰到「盘和 git 说的不是一回事」的那些 —— 每条用例都真 `git init`,接着 turn-restore.test.ts。
//
// 钉的是:
//  · 大小写不敏感的盘(mac 默认):只差大小写的两个名字是同一个文件,不许删没;
//  · 过滤器藏起来的改动:撤销之前按字节认「又改过没有」;
//  · 撤销途中文件一直在:半路进程没了,也不会两头都没有;
//  · 做到一半失败、放回原样:权限也放回去。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { restoreWorktree, undoRestore, type UndoPoint } from './turn-restore'
import { foldsCase, snapshotWorktree } from './turn-snapshot'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 })

let repo = ''
const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8' })
const write = (rel: string, body: string): void => {
  mkdirSync(join(repo, rel, '..'), { recursive: true })
  writeFileSync(join(repo, rel), body)
}
const read = (rel: string): string => readFileSync(join(repo, rel), 'utf8')
const mv = (a: string, b: string): void => renameSync(join(repo, a), join(repo, b))
const ls = (rel = '.'): string[] => readdirSync(join(repo, rel)).filter((f) => !f.startsWith('.git'))
const commit = (msg: string): void => {
  git('add', '-A')
  git('commit', '-qm', msg)
}

async function snap(): Promise<string> {
  const r = await snapshotWorktree(repo)
  if (!r.ok) throw new Error(r.error)
  return r.sha
}
async function back(sha: string): Promise<UndoPoint> {
  const r = await restoreWorktree(repo, sha)
  if (!r.ok || !r.undo) throw new Error(r.ok ? '没有动过什么' : r.error)
  return r.undo
}
async function undo(u: UndoPoint): Promise<void> {
  const r = await undoRestore(repo, u, false)
  if (!r.ok) throw new Error(r.error)
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'selena-restoredisk-'))
  git('init', '-q')
  git('checkout', '-q', '-b', 'main')
  git('config', 'user.email', 't@e.com')
  git('config', 'user.name', 'T')
  git('config', 'commit.gpgsign', 'false')
  write('app.txt', 'v1\n')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

describe('大小写不敏感的盘', () => {
  for (const ignorecase of ['true', 'false']) {
    it(`★ 只改大小写的改名(core.ignorecase=${ignorecase}):退、撤都不丢文件`, async (ctx) => {
      if (!foldsCase(join(repo, '.git'))) ctx.skip()
      git('config', 'core.ignorecase', ignorecase)
      write('Button.tsx', 'btn\n')
      write('Comp/A.tsx', 'a\n')
      commit('init')
      const sha = await snap()
      mv('Button.tsx', 'button.tsx')
      mv('Comp', 'comp')
      write('app.txt', 'v2\n')
      const u = await back(sha)
      expect([read('Button.tsx'), read('Comp/A.tsx'), read('app.txt')]).toEqual(['btn\n', 'a\n', 'v1\n'])
      if (ignorecase === 'false') expect(ls()).toContain('Button.tsx')
      await undo(u)
      expect([read('button.tsx'), read('comp/A.tsx'), read('app.txt')]).toEqual(['btn\n', 'a\n', 'v2\n'])
    })
  }

  it('★ 上一轮删掉、这一轮换个大小写重建:退得回去,名字也对;撤得回来', async (ctx) => {
    if (!foldsCase(join(repo, '.git'))) ctx.skip()
    write('Button.tsx', 'old\n')
    commit('init')
    const sha = await snap()
    rmSync(join(repo, 'Button.tsx'))
    await snap()
    write('button.tsx', 'new\n')
    const u = await back(sha)
    expect([ls().filter((f) => /button/i.test(f)), read('Button.tsx')]).toEqual([['Button.tsx'], 'old\n'])
    await undo(u)
    expect([ls().filter((f) => /button/i.test(f)), read('button.tsx')]).toEqual([['button.tsx'], 'new\n'])
  })
})

describe('git 看不全的改动', () => {
  it('★ 过滤器藏起来的(notebook 重跑出来的输出):撤销认得出又改过,整个不做', async () => {
    git('config', 'filter.strip.clean', 'sed /^OUT/d')
    git('config', 'filter.strip.smudge', 'cat')
    write('.gitattributes', '*.ipynb filter=strip\n')
    write('n.ipynb', 'lr=0.1\nOUT 1\n')
    commit('init')
    const sha = await snap()
    write('n.ipynb', 'lr=0.5\nOUT 2\n')
    write('app.txt', 'v2\n')
    const u = await back(sha)
    expect(read('n.ipynb')).toBe('lr=0.1\n')
    write('n.ipynb', 'lr=0.1\nOUT 重跑了三小时\n')
    expect(await undoRestore(repo, u, true)).toMatchObject({ ok: false, error: expect.stringContaining('n.ipynb') })
    expect(await undoRestore(repo, u, false)).toMatchObject({ ok: false })
    expect([read('n.ipynb'), read('app.txt')]).toEqual(['lr=0.1\nOUT 重跑了三小时\n', 'v1\n'])
    // 放回回退之后的样子就又撤得掉
    write('n.ipynb', 'lr=0.1\n')
    await undo(u)
    expect([read('n.ipynb'), read('app.txt')]).toEqual(['lr=0.5\nOUT 2\n', 'v2\n'])
  })
})

describe('半路上', () => {
  it('★ 撤销途中每个文件一直都在(先删后放的话,进程死在中间就少一个文件,凭据也再认不出它)', async () => {
    const files = Array.from({ length: 60 }, (_, i) => `f${i}.txt`)
    for (const f of files) write(f, 'old\n')
    commit('init')
    const sha = await snap()
    for (const f of files) write(f, 'new\n')
    const u = await back(sha)
    let gone = 0
    let looks = 0
    let done = false
    const watch = (): void => {
      if (done) return
      looks++
      gone += files.filter((f) => !existsSync(join(repo, f))).length
      setImmediate(watch)
    }
    watch()
    await undo(u)
    done = true
    expect(looks).toBeGreaterThan(files.length)
    expect(gone).toBe(0)
    expect(read('f59.txt')).toBe('new\n')
  })

  it('★ 失败放回原样:只改了权限的也放回去', async () => {
    git('config', 'filter.boom.clean', 'cat')
    git('config', 'filter.boom.smudge', 'cat')
    git('config', 'filter.boom.required', 'true')
    write('.gitattributes', '*.bin filter=boom\n')
    write('z.bin', '1\n')
    write('run.sh', 'x\n')
    commit('init')
    const sha = await snap()
    write('z.bin', '2\n')
    chmodSync(join(repo, 'run.sh'), 0o755)
    git('config', 'filter.boom.smudge', 'false')
    expect(await restoreWorktree(repo, sha)).toMatchObject({ ok: false, error: expect.stringContaining('已经放回原来的样子') })
    expect([statSync(join(repo, 'run.sh')).mode & 0o777, read('z.bin')]).toEqual([0o755, '2\n'])
  })
})
