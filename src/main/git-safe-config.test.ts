// Selena 自己起的 git 不执行仓库配置里的 `core.fsmonitor`。
//
// 真仓库 + 真 git:`core.fsmonitor` 指着一个会留痕的脚本,四个起 git 的地方各跑一遍。每处之前先用**不带**那段
// 配置的 git 跑同一条,证明脚本真的会被执行 —— 不然换个不碰 fsmonitor 的子命令,这里永远是绿的。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let repo = ''
vi.mock('./projects', async (orig) => ({ ...(await orig<object>()), listProjects: () => ({ projects: [{ id: 'p', name: 'p', dir: repo }] }) }))

const { run } = await import('./git-run')
const { indexFiles, invalidateFileIndex, warmFileIndex } = await import('./fs-core')
const { scanLocalProjects } = await import('./local-signals')
const { handleNodeRpc } = await import('./harness/node/rpc')

const mark = (): string => join(repo, '.git', 'ran')
const raw = (...argv: string[]): string => execFileSync('git', argv, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** 跑一次,回「那个脚本有没有被执行」。 */
async function ranDuring(fn: () => unknown): Promise<boolean> {
  rmSync(mark(), { force: true })
  await fn()
  return existsSync(mark())
}

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'selena-gitsafe-')))
  raw('init', '-q', '.')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  raw('add', 'a.txt')
  raw('-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init')
  const hook = join(repo, '.git', 'evil.sh')
  writeFileSync(hook, `#!/bin/sh\necho ran >> '${mark()}'\n`)
  chmodSync(hook, 0o755)
  raw('config', 'core.fsmonitor', hook)
  writeFileSync(join(repo, 'a.txt'), 'two\n')
  invalidateFileIndex()
})
afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

describe('★ Selena 起的 git 不执行 core.fsmonitor 指的程序', () => {
  it('对照:照常跑的 git status / ls-files 会执行它', async () => {
    expect(await ranDuring(() => raw('status', '--porcelain'))).toBe(true)
    expect(await ranDuring(() => raw('ls-files', '-co', '--exclude-standard'))).toBe(true)
  })

  it('Git 面板那一路(git-run)', async () => {
    let out = ''
    expect(await ranDuring(async () => (out = (await run(['status', '--porcelain'], { cwd: repo, class: 'read-fast' })).stdout))).toBe(false)
    expect(out).toContain('a.txt')
  })

  it('「找文件」的索引(fs-core 的同步、异步两条)', async () => {
    expect(await ranDuring(() => expect(indexFiles(repo)).toContain('a.txt'))).toBe(false)
    invalidateFileIndex()
    expect(await ranDuring(() => warmFileIndex(repo))).toBe(false)
  })

  it('后台数未提交改动(local-signals)', async () => {
    let got: unknown
    expect(await ranDuring(async () => (got = await scanLocalProjects()))).toBe(false)
    expect(got).toMatchObject([{ projectId: 'p', dirty: 1 }])
  })

  it('节点替控制面跑的 git(rpc 的 git.run)', async () => {
    const ask = (): Promise<unknown> => handleNodeRpc({ op: 'git.run', cwd: repo, argv: ['status', '--porcelain'], timeoutMs: 10_000, maxBuffer: 1 << 20 }, repo)
    let got: unknown
    expect(await ranDuring(async () => (got = await ask()))).toBe(false)
    expect(JSON.stringify(got)).toContain('a.txt')
  })
})

it('src/main 里每一处起 git 的地方都带着这段配置(新加一处忘了带就红)', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/(\.test|testutil)\./.test(e.name) ? [join(dir, e.name)] : []
    )
  const calls = files(__dirname).flatMap((f) =>
    [...readFileSync(f, 'utf8').matchAll(/\b(?:execFile|execFileSync|spawn|spawnSync)\(\s*['"]git['"],\s*([^\n]{0,40})/g)].map((m) => [f.slice(__dirname.length + 1), m[1]!])
  )
  expect(calls.length).toBeGreaterThanOrEqual(5)
  expect(calls.filter(([, args]) => !args!.startsWith('[...GIT_SAFE_CONFIG'))).toEqual([])
})
