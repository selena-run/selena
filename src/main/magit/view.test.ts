// 走动与折叠 vs 真 magit:oracle/nav.json 是在同一个仓库里、每一可见行上把每个键按一遍录下来的
// (scripts/magit-oracle/nav.el)。落点行号、报错原话、按完之后整屏看得见的文字都要一样。
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BufferReq, Section } from '../../shared/magit/buffer'
import { View } from '../../shared/magit/view'
import { refCherries, renderBuffer } from './render'
import { makeFixture, testIo } from './testutil'

type Fold = [row: number, cmd: string, to: number | string, n?: number, md5?: string]
const NAV = JSON.parse(readFileSync(resolve('src/main/magit/oracle/nav.json'), 'utf8')) as Record<string, { rows: number; lines: string[]; moves: (number | string)[][]; folds: Fold[] }>
const REQ: Record<string, BufferReq> = {
  status: { mode: 'status' }, 'status-open': { mode: 'status' }, refs: { mode: 'refs', revs: ['HEAD'] },
  revision: { mode: 'revision', revs: ['HEAD'], args: ['--stat'] }, log: { mode: 'log', revs: ['HEAD'], args: ['--graph', '--decorate', '-n256'] }
}
let fx: { dir: string; repo: string }
beforeAll(() => { fx = makeFixture() })
afterAll(() => rmSync(dirname(fx.dir), { recursive: true, force: true }))

const md5 = (v: View): string => createHash('md5').update(v.rows.map((r) => r.text).join('\n')).digest('hex')
async function open(name: string): Promise<() => View> {
  const io = testIo(fx.repo, fx.dir), r = await renderBuffer(io, REQ[name])
  const root = r.section as Section
  if (name === 'refs') for (const g of root.b ?? []) if ('t' in g) for (const s of g.b ?? []) if ('t' in s && s.lazy) { s.b = await refCherries(io, 'HEAD', s.v!); delete s.lazy }
  return () => { const v = new View(root); if (name === 'status-open') v.levelAll(0, 4); return v }
}
// 真 magit 里 -2 = 走到了最后一行之后的空位,这边没有那一行,停在最后一行;
// -1 = 停在刚折掉的第一行上(Emacs 画之前会自己挪出来),这边归到标题。
const same = (got: unknown, w: unknown, v: View, l: number): boolean => got === w || (w === -2 && (got === l || got === l - 1)) || (w === -1 && typeof got === 'number' && v.rows[got].k === 'head')
const tryIt = (f: () => number): number | string => { try { return f() } catch (e) { return (e as Error).message } }

describe.each(Object.keys(NAV))('%s', (name) => {
  const want = NAV[name]
  it('走动', async () => {
    const v = (await open(name))()
    expect(v.rows.map((r) => r.text)).toEqual(want.lines)
    const bad: unknown[] = []
    want.moves.forEach((w, i) => {
      const got = [v.forward, v.backward, v.nextSibling, v.prevSibling, v.parentRow].map((f) => tryIt(() => f.call(v, i)))
      if (got.some((g, j) => !same(g, w[j], v, want.rows))) bad.push({ i, on: v.rows[i].text.slice(0, 40), got, want: w })
    })
    expect(bad).toEqual([])
  })
  it('折叠', async () => {
    const make = await open(name), bad: unknown[] = []
    for (const [i, cmd, to, n, sum] of want.folds) {
      const v = make(), m = /level-(\d)(-all)?$/.exec(cmd)
      const got = tryIt(() => m ? (m[2] ? v.levelAll(i, +m[1]) : v.level(i, +m[1], null)) : cmd === 'magit-section-toggle' ? v.toggle(i) : cmd === 'magit-section-cycle' ? v.cycle(i) : v.cycleAll(i))
      const ok = same(got, to, v, v.rows.length) && (typeof to === 'string' || (v.rows.length === n && md5(v) === sum))
      if (!ok) bad.push([i, cmd, 'got', got, v.rows.length, 'want', to, n])
    }
    expect(bad).toEqual([])
  })
})
