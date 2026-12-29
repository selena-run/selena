import { describe, expect, it } from 'vitest'
import type { MarketEntryView } from '../../shared/plugin-market'
import type { PluginInfo, PluginManifest } from '../../shared/plugins'
import { categoryName, dedupe, failedIds, groupByCategory, marketStatus, mineOf, newerProblem, shadowedNote } from './plugin-list'

const man = (over: Partial<PluginManifest> = {}): PluginManifest => ({
  id: 'x',
  name: 'x',
  version: '1.0.0',
  engines: { selena: '^0.1.0' },
  capabilities: [],
  egress: [],
  ...over
})
const p = (id: string, over: Partial<PluginInfo> = {}): PluginInfo => ({
  id,
  name: id,
  version: '1.0.0',
  source: 'builtin',
  dir: '/' + id,
  enabled: true,
  state: 'active',
  dependents: [],
  removable: false,
  manifest: man(),
  ...over
})
const entry = (version: string | null): MarketEntryView => ({ id: 'a', pick: version ? { version } : null }) as MarketEntryView

describe('同 id 几份只留在用的那份', () => {
  const shadow = p('a', { dir: '/shadow', state: 'disabled', shadowed: { next: true } })
  it.each([['在前', [shadow, p('a'), p('b')]], ['在后', [p('a'), shadow, p('b')]]])('被压住的%s', (_n, all) => {
    expect(mineOf(all, 'a')!.dir).toBe('/a')
    expect(dedupe(all).map((x) => x.dir)).toEqual(['/a', '/b'])
  })
  it('没有这个 id', () => expect(mineOf([shadow], 'zzz')).toBeUndefined())
})

describe('没在用的那一份怎么说', () => {
  const inst = (version: string, next: boolean, over: Partial<PluginInfo> = {}): PluginInfo => p('a', { source: 'installed', version, shadowed: { next }, ...over })
  const own = (version: string, next: boolean): PluginInfo => p('a', { source: 'builtin', version, shadowed: { next } })
  it('三份并存:只有真会接上的那份写「会换回它」,另一份点名会换成谁', () => {
    const dev = p('a', { source: 'dev', version: '0.8.0' })
    const all = [dev, inst('0.6.1', false), own('0.7.0', true)]
    expect(shadowedNote(all[1]!, dev, all)).toBe('移除本地目录后换成的是自带的 0.7.0。')
    expect(shadowedNote(all[2]!, dev, all)).toBe('移除本地目录后会换回它。')
  })
  it('在用的是装的 / 自带的', () => {
    const mine = p('a', { source: 'installed', version: '0.8.0' })
    expect(shadowedNote(own('0.7.0', true), mine, [mine, own('0.7.0', true)])).toBe('卸载在用的这份后会换回它。')
    expect(shadowedNote(inst('0.6.0', true), p('a', { version: '0.7.0' }), [])).toBe('自带的这份版本更高。')
  })
  it('它自己就跑不了:写原因,不说「版本更高」', () => {
    const broken = inst('?', true, { problem: { kind: 'engine', message: '需要更新 Selena' } })
    expect(shadowedNote(broken, p('a', { version: '0.7.0' }), [])).toBe('需要更新 Selena。')
  })
})

describe('newerProblem:市场上更新的那版这台用不了', () => {
  const e = (over: Partial<MarketEntryView>): MarketEntryView => ({ id: 'a', pick: null, latest: { version: '2.0.0' }, ...over }) as MarketEntryView
  it('装着的:最新那版用不了、或者一个能用的版本都没有,都给原因;不比本机新就不提', () => {
    expect(newerProblem(e({ latestProblem: '需要更新 Selena' }), p('a'))).toBe('需要更新 Selena')
    expect(newerProblem(e({ incompatible: '只支持 win32' }), p('a'))).toBe('只支持 win32')
    expect(newerProblem(e({ latestProblem: '需要更新 Selena' }), p('a', { version: '2.0.0' }))).toBeUndefined()
    expect(newerProblem(e({}), p('a'))).toBeUndefined()
  })
  it('没装、一个能用的版本都没有:原因已经写在安装按钮那一行,这里不重复', () => {
    expect(newerProblem(e({ incompatible: '只支持 win32' }), undefined)).toBeUndefined()
    expect(newerProblem(e({ latestProblem: '需要更新 Selena' }), undefined)).toBe('需要更新 Selena')
  })
})

describe('failedIds', () => {
  it('没起来的在里面;重启途中(启动中)留着,起来了 / 关了就出去;本来好好的启动中不进来', () => {
    const s = failedIds(new Set(), [p('a', { state: 'failed' }), p('b')])
    expect([...s]).toEqual(['a'])
    expect([...failedIds(s, [p('a', { state: 'starting' }), p('b', { state: 'starting' })])]).toEqual(['a'])
    expect(failedIds(s, [p('a')]).size).toBe(0)
    expect(failedIds(s, [p('a', { state: 'disabled' })]).size).toBe(0)
  })
})

describe('marketStatus', () => {
  it('没装 / 有更新 / 一样 / 本机更新 / 用不了', () => {
    expect(marketStatus(entry('1.0.0'), undefined)).toEqual({ act: '安装', update: false })
    expect(marketStatus(entry('1.1.0'), p('a'))).toEqual({ act: '升级到 1.1.0', update: true })
    expect(marketStatus(entry('1.0.0'), p('a'))).toEqual({ update: false, note: '已是最新' })
    expect(marketStatus({ ...entry('1.0.0'), latestProblem: '需要更新 Selena' }, p('a'))).toEqual({ update: false, note: '已是这台能用的最新版' })
    expect(marketStatus(entry('0.9.0'), p('a')).note).toContain('0.9.0')
    expect(marketStatus(entry(null), p('a'))).toEqual({ update: false })
  })
  it('在用的是本地开发目录:不提示升级(装了也不生效),只说一句', () => {
    const s = marketStatus(entry('1.1.0'), p('a', { source: 'dev' }))
    expect(s.update).toBe(false)
    expect(s.act).toBeUndefined()
    expect(s.note).toContain('1.1.0')
  })
})

describe('用途分组', () => {
  it('没写用途:带皮肤的归外观,别的归其他;表外的归其他;清单无效的归其他', () => {
    expect(categoryName({ category: 'work' })).toBe('工作')
    expect(categoryName(man({ capabilities: ['ui.skin'] }))).toBe('外观')
    expect(categoryName(man())).toBe('其他')
    expect(categoryName({ category: '新分组' })).toBe('其他')
    expect(categoryName(undefined)).toBe('其他')
  })
  it('组按固定顺序、其他垫底、组内按名字排,一个都不丢', () => {
    const c = (category?: string): Partial<PluginInfo> => ({ manifest: man(category ? { category } : {}) })
    const all = [p('z'), p('乙', c('dev')), p('甲', c('dev')), p('s', c('skin')), p('w', c('work'))]
    const g = groupByCategory(all)
    expect(g.map((x) => x.name)).toEqual(['工作', '开发', '外观', '其他'])
    expect(g[1]!.list.map((x) => x.name)).toEqual(['甲', '乙'])
    expect(g.flatMap((x) => x.list)).toHaveLength(all.length)
  })
})
