import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { MarketEntryView } from '../../shared/plugin-market'
import type { PluginInfo, PluginManifest, PluginPanelView, PluginsSnapshot } from '../../shared/plugins'
import { PluginDetail } from './plugin-detail'

const man = (version: string, over: Partial<PluginManifest> = {}): PluginManifest => ({ id: 'a', name: 'A', version, engines: { selena: '^0.1.0' }, main: 'm.js', capabilities: [], egress: [], ...over })
const info = (source: PluginInfo['source'], version: string, over: Partial<PluginInfo> = {}): PluginInfo => ({
  id: 'a',
  name: 'A',
  version,
  source,
  dir: `/${source}/a`,
  enabled: true,
  state: 'active',
  dependents: [],
  removable: source !== 'builtin',
  manifest: man(version),
  ...over
})
const page = (plugins: PluginInfo[], entry?: MarketEntryView, panels: PluginPanelView[] = []): string => {
  const mine = plugins.find((p) => !p.shadowed)
  const snap: PluginsSnapshot = { apiVersion: '0.1.4', plugins, host: { state: 'running', crashes: 0 } }
  const none = (): void => {}
  return renderToStaticMarkup(
    <PluginDetail id="a" {...(mine ? { mine } : {})} snap={snap} {...(entry ? { entry } : {})} view={null} installing={false} panels={panels} onOpenPanel={none} onResult={none} onInstall={none} onBack={none} tail={null} />
  )
}
const market = (unread?: string[]): MarketEntryView =>
  ({
    id: 'a',
    name: 'A',
    source: 'https://s/index.json',
    alsoIn: [],
    pick: null,
    incompatible: '需要更新 Selena',
    latest: { version: '2.0.0', url: 'https://s/a.tgz', sha256: 'x', engines: { selena: '^0.2.0' }, capabilities: [], egress: [], ...(unread ? { unread } : {}) }
  }) as unknown as MarketEntryView

describe('插件详情页', () => {
  it('★ 有面板的给「在当前项目打开」,判为不适用的也给;没在跑的不给', () => {
    const v = (panel: string, over: Partial<PluginPanelView> = {}): PluginPanelView => ({ plugin: 'a', panel, projectId: 'p1', title: panel, glyph: 'A', name: 'A', fit: 'no', live: true, ...over })
    const mine = [info('installed', '1.0.0')]
    expect(page(mine, undefined, [v('main')])).toContain('>在当前项目打开</button>')
    expect(page(mine, undefined, [v('main', { live: false })])).not.toContain('在当前项目打开')
    expect(page(mine)).not.toContain('在当前项目打开')
    const two = page(mine, undefined, [v('甲'), v('乙')])
    expect(two).toContain('在当前项目打开「甲」')
    expect(two).toContain('在当前项目打开「乙」')
  })

  it('市场上那版有认不出的能力:不替它说「不调 Selena 的任何 API」「不联网」', () => {
    const html = page([], market(['能力 holo.deck']))
    expect(html).toContain('能力 holo.deck')
    expect(html).toContain('认得出的内容里没有用到 Selena 的 API。')
    expect(html).not.toContain('不调 Selena 的任何 API')
    expect(html).not.toContain('不联网')
    expect(page([], market())).toContain('不调 Selena 的任何 API。')
  })

  it('另一份:已安装的清单读不出来时写原因和原文,给卸载;自带的没有卸载', () => {
    const html = page([
      info('installed', '?', { state: 'disabled', enabled: false, shadowed: { next: true }, manifest: undefined, problem: { kind: 'engine', message: '需要更新 Selena(要 0.2.0)', detail: '认不出的能力 "holo.deck"' } }),
      info('builtin', '0.7.0')
    ])
    const other = html.slice(html.indexOf('data-plugin-other="installed"'))
    expect(other).toContain('已安装的那份没在用。需要更新 Selena(要 0.2.0)。')
    expect(other).toContain('holo.deck')
    expect(other).toContain('卸载</button>')
    expect(html).not.toContain('版本更高')
    const own = page([info('installed', '0.8.0'), info('builtin', '0.7.0', { state: 'disabled', enabled: false, shadowed: { next: true } })])
    expect(own.slice(own.indexOf('data-plugin-other="builtin"')).split('</dd>')[0]).not.toContain('卸载</button>')
  })
})
