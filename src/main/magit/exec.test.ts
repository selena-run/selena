import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fxEnv, makeFixture } from './testutil'
import { editTodo, finishEdit, killProc, pendingEdits, procLog, readGit, repoOf, resolveDir, runFs, runGit, type Repo } from './exec'
import type { EditAsk, RunRes } from '../../shared/magit/wire'

let dir = '', repo = '', r: Repo
const g = (...a: string[]): string => execFileSync('git', a, { cwd: repo, env: fxEnv(dir), encoding: 'utf8' }).trim()
const asked = (x: RunRes): EditAsk => { if (!('edit' in x)) throw new Error(`没有停下来等人:${JSON.stringify(x)}`); return x.edit }
const done = (x: RunRes): { ok: boolean; out: string; err: string } => { if (!('done' in x)) throw new Error(`还在等人:${x.edit.name}`); return x.done }
const leftovers = (): string[] => readdirSync(join(r.gitDir, 'selena-magit')).filter((f) => f !== 'edit.sh')
const deps = { trash: async (p: string) => { rmSync(p, { recursive: true }); return true } }

beforeAll(() => { for (const [k, v] of Object.entries({ GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' })) vi.stubEnv(k, v) })
beforeEach(async () => {
  if (dir) rmSync(dirname(dir), { recursive: true, force: true })
  const f = makeFixture()
  dir = realpathSync(f.dir); repo = join(dir, 'r')
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(dir, 'gitconfig'))
  g('reset', '--hard', '-q'); g('clean', '-fdq')
  r = (await repoOf(repo))!
})
afterAll(() => { vi.unstubAllEnvs(); if (dir) rmSync(dirname(dir), { recursive: true, force: true }) })

describe('提交说明递给人写', () => {
  it('写完就提交,盘上不留东西', async () => {
    writeFileSync(join(repo, 'new.txt'), 'x\n'); g('add', 'new.txt')
    const e = asked(await runGit(r, ['commit'], {}))
    expect(e.name).toBe('COMMIT_EDITMSG')
    expect(e.text).toContain('# Please enter the commit message')
    expect(pendingEdits(repo).map((x) => x.id)).toEqual([e.id])
    expect(done(await finishEdit(repo, e.id, '中文说明 "q" $x\n'))).toMatchObject({ ok: true })
    expect(g('log', '-1', '--format=%s')).toBe('中文说明 "q" $x')
    expect(leftovers()).toEqual([])
    expect(pendingEdits(repo)).toEqual([])
  })
  it('放弃:git 失败、没有提交、暂存还在', async () => {
    writeFileSync(join(repo, 'new.txt'), 'x\n'); g('add', 'new.txt')
    const head = g('rev-parse', 'HEAD')
    const e = asked(await runGit(r, ['commit'], {}))
    expect(done(await finishEdit(repo, e.id, null)).ok).toBe(false)
    expect(g('rev-parse', 'HEAD')).toBe(head)
    expect(g('diff', '--cached', '--name-only')).toBe('new.txt')
    expect(leftovers()).toEqual([])
  })
  it('等人的时候别处照样能暂存', async () => {
    writeFileSync(join(repo, 'new.txt'), 'x\n'); writeFileSync(join(repo, 'b.txt'), 'y\n'); g('add', 'new.txt')
    const e = asked(await runGit(r, ['commit'], {}))
    expect(done(await runGit(r, ['tag', 'while-waiting'], {})).ok).toBe(true)
    done(await finishEdit(repo, e.id, 'later\n'))
  })
  it('noedit 不问人', async () => {
    writeFileSync(join(repo, 'new.txt'), 'x\n'); g('add', 'new.txt')
    expect(done(await runGit(r, ['commit', '--amend'], { noedit: true })).ok).toBe(true)
  })
  it('别的仓库的编号交不回来', async () => {
    writeFileSync(join(repo, 'new.txt'), 'x\n'); g('add', 'new.txt')
    const e = asked(await runGit(r, ['commit'], {}))
    expect(done(await finishEdit('/elsewhere', e.id, 'x\n')).ok).toBe(false)
    done(await finishEdit(repo, e.id, null))
  })
})

describe('变基', () => {
  const seed = (): void => { for (const n of ['one', 'two', 'three']) { writeFileSync(join(repo, `${n}.txt`), n); g('add', `${n}.txt`); g('commit', '-qm', n) } }
  it.each(['exec touch pwned', '  x touch pwned', 'exec\ttouch pwned'])('清单里多出来的 %j 不放行,变基作废', async (line) => {
    seed()
    const head = g('rev-parse', 'HEAD')
    const t = asked(await runGit(r, ['rebase', '-i', 'HEAD~3'], {}))
    const out = done(await finishEdit(repo, t.id, `${line}\n${t.text}`))
    expect([out.ok, out.err]).toEqual([false, 'Running shell commands from a rebase is disabled in Selena'])
    expect([existsSync(join(repo, 'pwned')), existsSync(join(repo, '.git/rebase-merge')), g('rev-parse', 'HEAD')]).toEqual([false, false, head])
    expect(leftovers()).toEqual([])
  })
  it('清单交给人改,reword 再问一次', async () => {
    seed()
    const t = asked(await runGit(r, ['rebase', '-i', 'HEAD~3'], {}))
    expect(t.name).toBe('git-rebase-todo')
    const m = asked(await finishEdit(repo, t.id, t.text.replace(/^pick (\S+)( # | )two/m, 'reword $1$2two')))
    expect([m.name, m.text.split('\n')[0]]).toEqual(['COMMIT_EDITMSG', 'two'])
    expect(done(await finishEdit(repo, m.id, 'TWO\n')).ok).toBe(true)
    expect(g('log', '-3', '--format=%s').split('\n')).toEqual(['three', 'TWO', 'one'])
    expect(leftovers()).toEqual([])
  })
  it('给了 todo 就不问', async () => {
    seed()
    expect(done(await runGit(r, ['rebase', '-i', 'HEAD~2'], { todo: { act: 'remove' } })).ok).toBe(true)
    expect(g('log', '-2', '--format=%s').split('\n')).toEqual(['three', 'one'])
  })
  it('todo 停在 edit 上', async () => {
    seed()
    await runGit(r, ['rebase', '-i', 'HEAD~2'], { todo: { act: 'edit' } })
    expect(existsSync(join(r.gitDir, 'rebase-merge'))).toBe(true)
    expect(g('log', '-1', '--format=%s')).toBe('two')
  })
  it('改清单:只动第一条 / 按 hash 删 / 注释不动', () => {
    const s = 'pick abc1234 a\npick def5678 b\n\n# pick x\n'
    expect(editTodo(s, { act: 'reword' })).toBe('reword abc1234 a\npick def5678 b\n\n# pick x\n')
    expect(editTodo(s, { act: 'remove' })).toBe('noop\npick def5678 b\n\n# pick x\n')
    expect(editTodo(s, { act: 'drop', hashes: ['def5678901234'] })).toBe('pick abc1234 a\n\n# pick x\n')
    expect(editTodo(s, { act: 'keep' })).toBe(s)
  })
})

describe('环境', () => {
  it('临时索引不碰仓库自己的', async () => {
    writeFileSync(join(repo, 'new.txt'), 'x\n')
    expect(done(await runGit(r, ['read-tree', 'HEAD'], { index: 'tmp' })).ok).toBe(true)
    expect(done(await runGit(r, ['add', '--', 'new.txt'], { index: 'tmp' })).ok).toBe(true)
    expect(g('diff', '--cached', '--name-only')).toBe('')
    expect(done(await runGit(r, ['write-tree'], { index: 'tmp' })).ok).toBe(true)
    expect(await runFs(r, { op: 'drop-index', index: 'tmp' }, deps)).toEqual({ ok: true })
    expect(existsSync(join(r.gitDir, 'magit-index-tmp'))).toBe(false)
  })
  it('stdin 送得进去(打补丁)', async () => {
    const f = g('ls-files').split('\n')[0]
    writeFileSync(join(repo, f), `${readFileSync(join(repo, f), 'utf8')}tail\n`)
    const patch = execFileSync('git', ['diff'], { cwd: repo, env: fxEnv(dir), encoding: 'utf8' })
    expect(done(await runGit(r, ['apply', '--cached', '-'], { stdin: patch }))).toMatchObject({ ok: true })
    expect(g('diff', '--cached', '--name-only')).toBe(f)
  })
  it('跑过的都记着,带退出码和输出', async () => {
    await runGit(r, ['tag', 'ok-tag'], {}); await runGit(r, ['tag', 'ok-tag'], {})
    expect(procLog(repo).slice(-2).map((p) => [p.argv.join(' '), p.code === 0, /already exists/.test(p.out)])).toEqual([['tag ok-tag', true, false], ['tag ok-tag', false, true]])
  })
  it('还在跑的能停下来;已经跑完的停不了', async () => {
    writeFileSync(join(repo, '.git/hooks/pre-push'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 })
    const p = runGit(r, ['push', 'origin', 'main:refs/heads/slow'], {}), t = Date.now()
    await vi.waitFor(() => expect(procLog(repo).at(-1)?.stop).toBeTypeOf('function'))
    await new Promise((f) => setTimeout(f, 200))
    const id = procLog(repo).at(-1)!.id
    expect(killProc(repo, id)).toBe(true)
    const out = done(await p)
    expect(out.ok).toBe(false)
    expect(Date.now() - t).toBeLessThan(10_000)
    expect(killProc(repo, id)).toBe(false)
  })
  it('表外的命令不跑', async () => {
    expect(done(await runGit(r, ['-c', 'alias.x=!touch pwned', 'x'], {})).ok).toBe(false)
    expect(existsSync(join(repo, 'pwned'))).toBe(false)
    expect(await readGit(repo, ['rev-parse', 'HEAD'], {})).toBe(`${g('rev-parse', 'HEAD')}\n`)
    expect(await readGit(repo, ['tag', 'sneaky'], {})).toBeNull()
    expect(g('tag', '-l', 'sneaky')).toBe('')
  })
})

describe('目录和文件不越界', () => {
  it('换目录:仓库里、worktree、刚建的可以;别处不行', async () => {
    g('worktree', 'add', '-q', join(dir, 'wt'), '-b', 'wt-b')
    mkdirSync(join(dir, 'other'))
    expect(await resolveDir(r, 'sub/x')).toBe(join(repo, 'sub/x'))
    expect(await resolveDir(r, join(dir, 'wt'))).toBe(join(dir, 'wt'))
    expect(await resolveDir(r, join(dir, 'other'))).toBeNull()
    expect(await resolveDir(r, '../r-evil')).toBeNull()
    expect(done(await runGit(r, ['init', '--', join(dir, 'fresh')], {}))).toMatchObject({ ok: true })
    expect(await resolveDir(r, join(dir, 'fresh'))).toBe(join(dir, 'fresh'))
  })
  it('废纸篓只收仓库里的', async () => {
    writeFileSync(join(repo, 'junk'), ''); writeFileSync(join(dir, 'precious'), '')
    expect((await runFs(r, { op: 'trash', files: ['junk'] }, deps)).ok).toBe(true)
    expect(existsSync(join(repo, 'junk'))).toBe(false)
    for (const f of ['../precious', join(dir, 'precious'), '.', '.git', '.git/config']) expect((await runFs(r, { op: 'trash', files: [f] }, deps)).ok, f).toBe(false)
    expect(existsSync(join(dir, 'precious'))).toBe(true)
    expect(existsSync(join(repo, '.git/config'))).toBe(true)
  })
  it('有一个越界就一个都不删', async () => {
    writeFileSync(join(repo, 'junk'), '')
    expect((await runFs(r, { op: 'trash', files: ['junk', '../precious'] }, deps)).ok).toBe(false)
    expect(existsSync(join(repo, 'junk'))).toBe(true)
  })
  it('经软链跑到外面去的也不行', async () => {
    mkdirSync(join(dir, 'outside')); writeFileSync(join(dir, 'outside/f'), 'keep'); symlinkSync(join(dir, 'outside'), join(repo, 'link'))
    expect((await runFs(r, { op: 'write', path: 'link/f', text: 'gone' }, deps)).ok).toBe(false)
    expect((await runFs(r, { op: 'trash', files: ['link/f'] }, deps)).ok).toBe(false)
    expect(readFileSync(join(dir, 'outside/f'), 'utf8')).toBe('keep')
  })
  it('改名 / 忽略 / 存在与否', async () => {
    writeFileSync(join(repo, 'a1'), ''); writeFileSync(join(repo, 'a2'), '')
    expect((await runFs(r, { op: 'mv', from: 'a1', to: 'a2' }, deps)).ok).toBe(false)
    expect((await runFs(r, { op: 'mv', from: 'a1', to: 'a3' }, deps)).ok).toBe(true)
    writeFileSync(join(repo, '.gitignore'), 'no-newline')
    expect(await runFs(r, { op: 'append', where: 'top', line: '*.o' }, deps)).toEqual({ ok: true, out: join(repo, '.gitignore') })
    expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('no-newline\n*.o\n')
    expect(await runFs(r, { op: 'exists', path: 'a3' }, deps)).toEqual({ ok: true, out: 'file' })
    expect(await runFs(r, { op: 'exists', path: 'nope' }, deps)).toEqual({ ok: false })
  })
})
