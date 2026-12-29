// 真 git;只替身「项目 id → 目录 / 机器」和远端那一头。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let root = ''
const h = vi.hoisted(() => ({ dirs: {} as Record<string, string>, remote: null as string | null, rpc: [] as Array<{ op: string; opts?: unknown }>, answer: (_op: string): unknown => null }))
vi.mock('../projects', () => ({
  dirForProject: (id: string) => h.dirs[id] ?? null,
  harnessForProject: () => h.remote ?? 'local',
  remoteHarnessForPath: () => null
}))
vi.mock('../harness-store', () => ({ isRemoteHarness: (id: string) => id === 'vm' }))
vi.mock('../harness/remote-fs', () => ({
  remoteFsTry: async (_id: string, req: { op: string }, opts: unknown) => {
    h.rpc.push({ op: req.op, opts })
    return h.answer(req.op)
  },
  remoteFs: async (_id: string, req: { op: string }) => {
    h.rpc.push({ op: req.op })
    return h.answer(req.op)
  }
}))

import { onRemotesTouched, run } from '../git-run'
import { projectRemotes } from './project-remotes'

const g = (...a: string[]): void => void execFileSync('git', a, { cwd: root, stdio: 'pipe' })
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-remotes-')))
  h.dirs = { p: root }
  h.remote = null
  h.rpc = []
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('projectRemotes', () => {
  it('去凭据、不列本机路径;子目录项目带上相对仓库根的路径', async () => {
    g('init', '-q')
    g('remote', 'add', 'origin', 'https://me:tok@git.example.com/o/r.git')
    g('remote', 'add', 'here', '/tmp/x')
    mkdirSync(join(root, 'svc/a b'), { recursive: true })
    h.dirs.sub = join(root, 'svc/a b')
    const remotes = [{ name: 'origin', url: 'https://git.example.com/o/r.git' }]
    expect(await projectRemotes('p')).toEqual({ ok: true, remotes, subdir: '' })
    expect(await projectRemotes('sub')).toEqual({ ok: true, remotes, subdir: 'svc/a b' })
  })

  it('不是仓库 = 空名单;目录没了 / git 报错 = 没取到', async () => {
    expect(await projectRemotes('p')).toEqual({ ok: true, remotes: [], subdir: '' })
    expect(await projectRemotes('没这个')).toEqual({ ok: false, error: '项目目录现在打不开' })
    h.dirs.gone = join(root, 'gone')
    expect(await projectRemotes('gone')).toMatchObject({ ok: false })
  })

  it('远程没连着:不发 git(那会把机器叫起来),直接算没取到', async () => {
    h.remote = 'vm'
    h.answer = () => ({ ok: false, failure: { kind: 'unreachable' } })
    expect(await projectRemotes('p')).toEqual({ ok: false, error: '项目所在的机器没连上' })
    expect(h.rpc).toEqual([{ op: 'raw.stat', opts: { ifLive: true } }])
  })

  it('远程连着:git 在那台机器上跑', async () => {
    h.remote = 'vm'
    let n = 0
    h.answer = (op) =>
      op === 'raw.stat'
        ? { ok: true, value: null }
        : { code: 0, signal: null, stdout: n++ ? 'o\tgit@h.com:a/b (fetch)\n' : 'web/\n', stderr: '', timedOut: false, bufferOverflow: false }
    expect(await projectRemotes('p')).toEqual({ ok: true, remotes: [{ name: 'o', url: 'h.com:a/b' }], subdir: 'web' })
    expect(h.rpc.map((r) => r.op)).toEqual(['raw.stat', 'git.run', 'git.run'])
  })
})

describe('onRemotesTouched', () => {
  it('改 remote 的写命令跑完就通知;读的和别的写不通知', async () => {
    const fn = vi.fn()
    const off = onRemotesTouched(fn)
    await run(['init', '-q'], { cwd: root, class: 'write' })
    expect(fn).toHaveBeenCalledTimes(1)
    await run(['remote', 'add', 'o', 'https://h/x'], { cwd: root, class: 'write' })
    expect(fn).toHaveBeenCalledTimes(2)
    await run(['remote', '-v'], { cwd: root, class: 'read-fast' })
    await run(['config', 'user.name', 'x'], { cwd: root, class: 'write' })
    expect(fn).toHaveBeenCalledTimes(2)
    off()
    await run(['remote', 'rm', 'o'], { cwd: root, class: 'write' })
    expect(fn).toHaveBeenCalledTimes(2)
  })
})
