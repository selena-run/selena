// 每张菜单在 11 种仓库状态下的整张排版、初始开着的参数、点不动的条目 vs 真 transient。
// oracle/menus.json 由 scripts/magit-oracle/menus.el 导出。
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { BufferReq } from '../../shared/magit/buffer'
import { loadCtx } from '../../shared/magit/ctx'
import { argsOf, draw, loadFacts, menuText, nextChoice, parseValue, setArg, type MenuFacts } from '../../shared/magit/menu'
import { MENUS } from '../../shared/magit/spec.gen'
import type { MenuItem } from '../../shared/magit/spec-types'
import { renderBuffer } from './render'
import { makeFixture, testIo } from './testutil'

type Shot = { text?: string; on?: string[]; inapt?: string[]; err?: string }
const ORACLE = JSON.parse(readFileSync(resolve('src/main/magit/oracle/menus.json'), 'utf8')) as Record<string, Record<string, Shot>>
const facts = new Map<string, MenuFacts>()
const STATUS: BufferReq = { mode: 'status' }
let fx: { dir: string; repo: string }

beforeAll(async () => {
  vi.stubEnv('TZ', 'Asia/Shanghai')
  fx = makeFixture()
  execFileSync('bash', [resolve('scripts/magit-oracle/states.sh'), fx.dir], { stdio: 'pipe' })
  await Promise.all(Object.keys(ORACLE).map(async (r) => {
    const io = testIo(r === 'r' ? fx.repo : join(fx.dir, 's', r), fx.dir)
    const buf = await renderBuffer(io, STATUS)
    facts.set(r, await loadFacts(await loadCtx(io), STATUS, buf.section ?? null, null))
  }))
}, 60_000)
afterAll(() => { vi.unstubAllEnvs(); rmSync(dirname(fx.dir), { recursive: true, force: true }) })

/** 真 transient 的行尾空格是补齐列宽留下的;`branch.nil` 是批处理下没有 scope 的假象。 */
const clean = (s: string, b: string | null): string =>
  s.split('\n').map((l) => l.trimEnd()).join('\n').replaceAll('branch.nil.', `branch.${b}.`).replace(/\n+$/, '')

describe('每张菜单的整张排版与真 transient 一致', () => {
  for (const [repo, shots] of Object.entries(ORACLE)) {
    it(repo, () => {
      const f = facts.get(repo)!
      const bad: string[] = []
      for (const [k, s] of Object.entries(shots)) {
        if (s.err !== undefined) continue
        const [menu, lv] = [k.slice(0, k.lastIndexOf('/')), Number(k.slice(k.lastIndexOf('/') + 1))]
        const at: MenuFacts = { ...f, scope: menu === 'magit-branch-configure' ? f.c.branch ?? 'main' : menu === 'magit-remote-configure' ? 'origin' : null }
        const on = s.on!.map((x) => JSON.parse(x) as string)
        const v = parseValue(menu, on)
        const blocks = draw(menu, at, v, lv)
        const got = clean(menuText(blocks), null), want = clean(s.text!, f.c.branch)
        if (got !== want) bad.push(`── ${k}\n${got}\n── 真\n${want}`)
        const back = argsOf(menu, v, at, lv)
        if (back.join(' ') !== on.join(' ')) bad.push(`── ${k} 参数 ${back.join(' ')} ≠ ${on.join(' ')}`)
        const inapt = blocks.flatMap((b) => b.cols.flatMap((c) => c.rows.flatMap((e) => (e?.inapt ? [e.key.trim()] : []))))
        if (inapt.join() !== s.inapt!.map((x) => x.trim()).join()) bad.push(`── ${k} 点不动 ${inapt.join()} ≠ ${s.inapt!.join()}`)
      }
      expect(bad.join('\n')).toBe('')
    })
  }
})

describe('开关怎么变', () => {
  const find = (menu: string, a: string): MenuItem => {
    for (const g of MENUS[menu].groups) for (const h of [g, ...(g.cols ?? [])]) for (const i of h.items ?? []) if (i?.a === a) return i
    throw new Error(a)
  }
  it('互斥的只留后开的', () => {
    const v = setArg('magit-merge', parseValue('magit-merge', ['--ff-only']), find('magit-merge', '--no-ff'), '')
    expect(argsOf('magit-merge', v, null, 9)).toEqual(['--no-ff'])
  })
  it('单选转一圈回到都不要', () => {
    const o = find('magit-log', '--%s-order')
    const seen = [undefined, 'topo', 'author-date', 'date'].map((c) => nextChoice(o, c))
    expect(seen).toEqual(['topo', 'author-date', 'date', null])
    expect(argsOf('magit-log', parseValue('magit-log', ['--date-order', '-n256', '--nope']), null, 9)).toEqual(['-n256', '--date-order'])
  })
  it('可以留空的参数留空也算开着', () => {
    expect(argsOf('magit-diff', parseValue('magit-diff', ['-M', '-C5', '-U7']), null, 9)).toEqual(['-U7', '-M', '-C5'])
  })
})
