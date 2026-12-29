// 画面引擎 vs 真 magit 4.5.0。golden/*.txt 是真 magit 在 scripts/magit-oracle/fixture.sh 那个仓库上
// 画出来的 buffer-string,由 scripts/magit-oracle/run.sh 重导;对不上就是我们画得不一样。
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { flatten, isSection, type BufferReq, type Section } from '../../shared/magit/buffer'
import { renderBuffer } from './render'
import { fxEnv, makeFixture, testIo } from './testutil'

let fx: { dir: string; repo: string }
beforeAll(() => { fx = makeFixture() })
afterAll(() => rmSync(dirname(fx.dir), { recursive: true, force: true }))

const golden = (n: string): string => readFileSync(resolve('src/main/magit/golden', `${n}.txt`), 'utf8')
const draw = async (q: BufferReq): Promise<Section> => {
  const r = await renderBuffer(testIo(fx.repo, fx.dir), q)
  if (!r.ok || !r.section) throw new Error(r.error ?? 'no section')
  return r.section
}
/** 行尾空白也要一致;只有整份末尾的空行不比(真 magit 有的 buffer 末行没有换行)。 */
const norm = (s: string): string => s.replace(/\n+$/, '')

const CASES: [string, BufferReq][] = [
  ['status-open', { mode: 'status' }],
  ['log', { mode: 'log', revs: ['HEAD'], args: ['--graph', '--decorate', '-n256'] }],
  ['refs', { mode: 'refs', revs: ['HEAD'] }],
  ['revision', { mode: 'revision', revs: ['HEAD'], args: ['--stat'] }],
  ['diff', { mode: 'diff', revs: ['HEAD~2'], args: ['--stat'] }],
  ['stash', { mode: 'stash', revs: ['stash@{0}'] }],
  ['reflog', { mode: 'reflog', revs: ['HEAD'] }],
  ['cherry', { mode: 'cherry', revs: ['HEAD', 'origin/main'] }]
]

describe('画面与真 magit 逐行一致', () => {
  it.each(CASES)('%s', async (name, q) => {
    expect(norm(flatten(await draw(q)))).toBe(norm(golden(name)))
  })
  it('合并提交(真 magit 末尾多一颗 [back] 按钮,那是它的前进后退,不是内容)', async () => {
    expect(norm(flatten(await draw({ mode: 'revision', revs: ['HEAD~1'], args: ['--stat'] })))).toBe(norm(golden('merge-revision').replace('[back]', '')))
  })
  it('stashes(真 magit 的标题写成 Stashes (t),是它自己的 bug,我们写条数)', async () => {
    expect(norm(flatten(await draw({ mode: 'stashes' })))).toBe(norm(golden('stashes').replace('(t)', '(1)')))
  })
})

const git = (...a: string[]): string => {
  try { return execFileSync('git', a, { cwd: fx.repo, env: fxEnv(fx.dir), encoding: 'utf8', stdio: 'pipe' }) } catch (e) { return String((e as { stdout?: string }).stdout ?? '') }
}
const titles = (s: Section): string[] => (s.b ?? []).filter(isSection).map((x) => flatten({ ...x, b: [], raw: [] }).trim())

describe('做了一半的状态', () => {
  it('冲突的 merge / rebase / cherry-pick / bisect 各有自己的段', async () => {
    git('stash', 'push', '-u', '-q'); git('checkout', '-q', '-b', 'c1'); writeFileSync(join(fx.repo, 'b.js'), 'one\n'); git('commit', '-qam', 'c1 edit')
    git('checkout', '-q', '-b', 'c2', 'main'); writeFileSync(join(fx.repo, 'b.js'), 'two\n'); git('commit', '-qam', 'c2 edit')
    git('merge', 'c1')
    let t = flatten(await draw({ mode: 'status' }))
    expect(t).toMatch(/Merging c1 \(1\)\n[0-9a-f]+ c1 c1 edit\n/)
    expect(t).toMatch(/Unstaged changes \(1\)\nunmerged {3}b\.js\n@@@/)
    expect(t).toMatch(/Staged changes \(1\)\nunmerged {3}b\.js\n/)
    git('merge', '--abort')
    git('rebase', 'c1')
    t = flatten(await draw({ mode: 'status' }))
    expect(t).toMatch(/Rebasing c2 onto c1\njoin [0-9a-f]+ c2 edit\nonto [0-9a-f]+ c1 edit\n/)
    git('rebase', '--abort')
    git('cherry-pick', 'c1')
    t = flatten(await draw({ mode: 'status' }))
    expect(t).toMatch(/Cherry Picking\njoin [0-9a-f]+ c1 edit\nonto [0-9a-f]+ c2 edit\n/)
    git('cherry-pick', '--abort')
    git('bisect', 'start', 'HEAD', 'v1.0')
    const s = await draw({ mode: 'status' })
    expect(titles(s).filter((x) => /isect/.test(x))).toEqual(['Bisecting: (no saved bisect output)', expect.stringMatching(/^Bisect Rest \(\d+\)$/), 'Bisect Log (1)'])
    git('bisect', 'reset')
  }, 30_000)
})
