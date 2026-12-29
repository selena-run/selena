// 做了一半的仓库、子模块表、仓库表、旧版文件、blame vs 真 magit。仓库由 scripts/magit-oracle/states.sh 造,
// golden 由 states.el 让真 magit 在同样的仓库上画出来。
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { flatten, isSection, lineText, type BufferReq, type BufferRes } from '../../shared/magit/buffer'
import { renderBuffer } from './render'
import { makeFixture, testIo } from './testutil'

let fx: { dir: string; repo: string }
beforeAll(() => {
  vi.stubEnv('TZ', 'Asia/Shanghai')
  fx = makeFixture()
  execFileSync('bash', [resolve('scripts/magit-oracle/states.sh'), fx.dir], { stdio: 'pipe' })
})
afterAll(() => { vi.unstubAllEnvs(); rmSync(dirname(fx.dir), { recursive: true, force: true }) })

const DIR = resolve('src/main/magit/golden')
const golden = (n: string): string => readFileSync(join(DIR, `${n}.txt`), 'utf8').replace(/\n+$/, '')
const io = (repo: string): ReturnType<typeof testIo> => testIo(join(fx.dir, 's', repo), fx.dir)
const text = (r: BufferRes): string => { if (!r.ok) throw new Error(r.error); return flatten(r.section!).replace(/\n+$/, '') }
const chunks = (r: BufferRes): string => { if (!r.ok) throw new Error(r.error); return r.section!.b!.filter(isSection).map((c) => `${c.v} ${c.bl!.line} ${c.bl!.at} ${c.bl!.n} ${c.bl!.file}|${lineText(c.h).trimEnd()}`).join('\n') }

describe('与真 magit 逐行一致', () => {
  it.each(readdirSync(DIR).filter((f) => f.startsWith('state-')).map((f) => f.slice(6, -4)))('做了一半:%s', async (s) => {
    expect(text(await renderBuffer(io(s), { mode: 'status' }))).toBe(golden(`state-${s}`))
  })
  it('子模块表', async () => { expect(text(await renderBuffer(io('sub'), { mode: 'submodules' }))).toBe(golden('submodules')) })
  it('仓库表', async () => {
    const names = golden('repos').split('\n').map((l) => l.split(' ')[0])
    const got = text(await renderBuffer(io('sub'), { mode: 'repos' }, { repos: () => names.map((n) => ({ name: n, dir: io(n).root, io: io(n) })) }))
    // 路径一列各在各的临时目录里,只比前几列。
    const cut = (s: string): string => s.split('\n').map((l) => l.slice(0, 60).trimEnd()).join('\n')
    expect(cut(got)).toBe(cut(golden('repos')))
  })
  it('旧版文件', async () => { expect(text(await renderBuffer(io('base'), { mode: 'blob', revs: ['HEAD~3'], files: ['b.js'] }))).toBe(golden('blob')) })
  const BLAME: [string, BufferReq][] = [['blame', { mode: 'blame', files: ['dir/d.txt'] }], ['blame-removal', { mode: 'blame', revs: ['v1.0'], files: ['b.js'], typearg: 'removal' }]]
  it.each(BLAME)('%s', async (n, q) => { expect(chunks(await renderBuffer(io('base'), q))).toBe(golden(n)) })
})
