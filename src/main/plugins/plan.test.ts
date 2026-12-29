import { describe, expect, it } from 'vitest'
import type { PluginManifest } from '../../shared/plugins'
import { byPreference, dependentsOf, planPlugins, type Discovered, type PlanInput } from './plan'

function d(id: string, extra: Partial<PluginManifest> = {}, source: Discovered['source'] = 'installed'): Discovered {
  return {
    id,
    dir: `/p/${source}/${id}`,
    source,
    manifest: { id, name: id, version: '1.0.0', engines: { selena: '^0.1.0' }, main: 'main.js', capabilities: [], egress: [], ...extra }
  }
}

const base = { platform: 'darwin', apiVersion: '0.1.0', quarantine: new Map() as PlanInput['quarantine'] }

describe('planPlugins', () => {
  it('没有开关记录:内置默认开,装的 / 本地目录默认关', () => {
    const p = planPlugins({ ...base, discovered: [d('a', {}, 'builtin'), d('b'), d('c', {}, 'dev')], enabled: {} })
    expect(p.runOrder.map((x) => x.id)).toEqual(['a'])
  })

  it('依赖在前;依赖没启用时被依赖方带原因失败,不静默跳过', () => {
    const p = planPlugins({ ...base, discovered: [d('agenda', { requires: ['calendar'] }), d('calendar')], enabled: { agenda: true, calendar: true } })
    expect(p.runOrder.map((x) => x.id)).toEqual(['calendar', 'agenda'])
    const off = planPlugins({ ...base, discovered: [d('agenda', { requires: ['calendar'] }), d('calendar')], enabled: { agenda: true, calendar: false } })
    expect(off.runOrder).toEqual([])
    expect(off.plugins.find((x) => x.d.id === 'agenda')?.problem).toMatchObject({ kind: 'requires', message: expect.stringContaining('calendar 没启用') })
  })

  it('依赖链两层:最底层坏了,上面两层都倒', () => {
    const p = planPlugins({
      ...base,
      discovered: [d('a', { requires: ['b'] }), d('b', { requires: ['c'] }), d('c', { engines: { selena: '^9.0.0' } })],
      enabled: { a: true, b: true, c: true }
    })
    expect(p.runOrder).toEqual([])
    expect(p.plugins.find((x) => x.d.id === 'c')?.problem?.kind).toBe('engine')
    expect(p.plugins.find((x) => x.d.id === 'a')?.problem?.kind).toBe('requires')
  })

  it('成环的报成环', () => {
    const p = planPlugins({ ...base, discovered: [d('a', { requires: ['b'] }), d('b', { requires: ['a'] })], enabled: { a: true, b: true } })
    expect(p.runOrder).toEqual([])
    expect(p.plugins.every((x) => x.problem?.message.includes('成环'))).toBe(true)
  })

  it('同一个 id 三份:只跑一份,另外两份照样列出来,并标明拿掉在用的那份之后换成谁', () => {
    const three = (installed: string, builtin: string) =>
      planPlugins({ ...base, discovered: [d('x', { version: builtin }, 'builtin'), d('x', { version: installed }), d('x', {}, 'dev')], enabled: { x: true } })
    const next = (p: ReturnType<typeof three>) => p.plugins.map((x) => [x.d.source, x.shadowed?.next])
    expect(three('0.6.1', '0.7.0').runOrder.map((r) => r.source)).toEqual(['dev'])
    expect(next(three('0.6.1', '0.7.0'))).toEqual([['dev', undefined], ['installed', false], ['builtin', true]])
    expect(next(three('0.8.0', '0.7.0'))).toEqual([['dev', undefined], ['installed', true], ['builtin', false]])
  })

  describe('同一个 id 用哪一份', () => {
    const v = (version: string, source: Discovered['source'], extra: Partial<PluginManifest> = {}): Discovered => d('x', { version, ...extra }, source)
    const unreadable: Discovered = { id: 'x', dir: '/p/installed/x', source: 'installed', manifestErrors: ['需要更新'], needsUpdate: '需要更新 Selena' }
    it.each<[string, Discovered[], string]>([
      ['自带的更新 → 自带', [v('1.0.0', 'installed'), v('1.2.0', 'builtin')], 'builtin'],
      ['装的更新 → 装的', [v('1.10.0', 'installed'), v('1.9.0', 'builtin')], 'installed'],
      ['一样新 → 装的', [v('1.0.0', 'builtin'), v('1.0.0', 'installed')], 'installed'],
      ['本地目录最优先,哪怕最旧、跑不了', [v('9.0.0', 'installed'), v('8.0.0', 'builtin'), v('0.0.1', 'dev', { platforms: ['win32'] })], 'dev'],
      ['装的更新但要更新的 Selena → 自带', [v('2.0.0', 'installed', { engines: { selena: '^0.2.0' } }), v('1.0.0', 'builtin')], 'builtin'],
      ['装的更新但不支持这台 → 自带', [v('2.0.0', 'installed', { platforms: ['win32'] }), v('1.0.0', 'builtin')], 'builtin'],
      ['装的清单读不懂 → 自带', [unreadable, v('1.0.0', 'builtin')], 'builtin'],
      ['自带的更新但不支持这台 → 装的', [v('1.0.0', 'installed'), v('2.0.0', 'builtin', { platforms: ['win32'] })], 'installed']
    ])('%s', (_n, discovered, want) => {
      for (const list of [discovered, [...discovered].reverse()]) {
        expect(byPreference(list, '0.1.0', 'darwin')[0]!.source).toBe(want)
        const p = planPlugins({ ...base, discovered: list, enabled: { x: true } })
        expect(p.plugins.filter((q) => !q.shadowed).map((q) => q.d.source)).toEqual([want])
      }
    })

    it('没在用的那份:只是版本低就没有 problem;本来就跑不了的带着原因,不让人当成旧版', () => {
      const other = (installed: Discovered) => {
        const p = planPlugins({ ...base, discovered: [installed, v('1.2.0', 'builtin')], enabled: { x: true } })
        expect(p.runOrder.map((r) => r.manifest?.version)).toEqual(['1.2.0'])
        const q = p.plugins.find((r) => r.shadowed)!
        expect(q).toMatchObject({ enabled: false, d: { source: 'installed' } })
        return q.problem
      }
      expect(other(v('1.0.0', 'installed'))).toBeUndefined()
      expect(other(unreadable)).toEqual({ kind: 'engine', message: '需要更新 Selena', detail: '需要更新' })
      expect(other(v('2.0.0', 'installed', { engines: { selena: '^0.2.0' } }))?.message).toMatch(/需要更新 Selena.*0\.2\.0/)
      expect(other(v('2.0.0', 'installed', { platforms: ['win32'] }))?.kind).toBe('platform')
      expect(other({ id: 'x', dir: '/p/installed/x', source: 'installed', manifestErrors: ['缺少字段 "name"'] })).toMatchObject({ kind: 'manifest', detail: '缺少字段 "name"' })
    })

    it('谁依赖它:没在用的那份写的依赖不算,两份都写了也只数一次', () => {
      const dep = (installed: string[], builtin: string[]) =>
        dependentsOf(
          'calendar',
          planPlugins({ ...base, discovered: [d('calendar'), v('0.1.0', 'installed', { requires: installed }), v('0.1.1', 'builtin', { requires: builtin })], enabled: { x: true } }).plugins
        )
      expect(dep(['calendar'], ['calendar'])).toEqual(['x'])
      expect(dep([], ['calendar'])).toEqual(['x'])
      expect(dep(['calendar'], [])).toEqual([])
    })

    it('换了哪份在用,不挪别的插件的加载顺序', () => {
      const run = (builtin: string): string[] =>
        planPlugins({ ...base, discovered: [v(builtin, 'builtin'), d('a', { version: '0.0.1' }), v('1.0.0', 'installed'), d('z', { version: '9.0.0' })], enabled: { a: true, x: true, z: true } }).runOrder.map((r) => r.id)
      expect(run('0.9.0')).toEqual(['a', 'x', 'z'])
      expect(run('1.1.0')).toEqual(['a', 'z', 'x'])
    })
  })

  it('Selena 太旧:没启用也说(清单读不懂的那种没有别的信息);清单有效的只在启用时说', () => {
    const old: Discovered = { id: 'n', dir: '/p/n', source: 'installed', manifestErrors: ['x'], needsUpdate: '需要更新 Selena(…)' }
    const p = planPlugins({ ...base, discovered: [old, d('m', { engines: { selena: '^0.2.0' } })], enabled: { m: true } })
    expect(p.runOrder).toEqual([])
    expect(p.plugins.map((x) => x.problem)).toEqual([
      { kind: 'engine', message: expect.stringMatching(/需要更新 Selena.*0\.2\.0/) },
      { kind: 'engine', message: '需要更新 Selena(…)', detail: 'x' }
    ])
  })

  it('Selena 比插件写的下限新一截(次版本号都不同):照跑', () => {
    const list = ['^0.1.0', '~0.1.0', '0.1.0', '>=0.1.0', '*'].map((selena, i) => d(`p${i}`, { engines: { selena } }))
    const p = planPlugins({ ...base, apiVersion: '0.3.0', discovered: list, enabled: Object.fromEntries(list.map((x) => [x.id, true])) })
    expect(p.runOrder).toHaveLength(list.length)
  })

  it('平台不符 / 隔离中的不跑;隔离只认崩的那一份,同 id 换了一份就不算', () => {
    const run = (dir: string) => {
      const quarantine: PlanInput['quarantine'] = new Map([['b', { dir, problem: { kind: 'host', message: '崩过' } }]])
      return planPlugins({ ...base, quarantine, discovered: [d('a', { platforms: ['win32'] }), d('b')], enabled: { a: true, b: true } })
    }
    expect(run('/p/installed/b').runOrder).toEqual([])
    expect(run('/p/installed/b').plugins.map((x) => x.problem?.kind)).toEqual(['platform', 'host'])
    expect(run('/p/dev/b').runOrder.map((x) => x.id)).toEqual(['b'])
  })

  it('清单无效的就算没启用也带着原因', () => {
    const bad: Discovered = { id: 'broken', dir: '/p/broken', source: 'installed', manifestErrors: ['缺少字段 "name"'] }
    const p = planPlugins({ ...base, discovered: [bad], enabled: {} })
    expect(p.plugins[0].problem).toMatchObject({ kind: 'manifest', detail: '缺少字段 "name"' })
  })
})
