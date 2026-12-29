import { describe, expect, it } from 'vitest'
import type { PanelFit, PluginPanelView } from '../../shared/plugins'
import type { RightTab } from './chat-types'
import { coerceClosedPanels, markPanelClosed, ownTabs, pluginTabId, pluginTabOf, reconcilePluginTabs } from './plugin-tabs'

const view = (fit: PanelFit, over: Partial<PluginPanelView> = {}): PluginPanelView => ({
  plugin: 'rel',
  panel: 'main',
  projectId: 'p1',
  title: '发布',
  glyph: '🚀',
  name: '发布平台',
  fit,
  live: true,
  ...over
})
const ID = 'plugin:rel/main'
const site: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }

describe('插件标签对账', () => {
  it('适用 → 加在末尾;关过的不加', () => {
    const r = reconcilePluginTabs([site], [view('yes')], [])
    expect(r.list.map((t) => t.id)).toEqual(['rt-1', ID])
    expect(r.list[1]).toEqual({ id: ID, kind: 'plugin', title: '发布', glyph: '🚀', at: { plugin: 'rel', panel: 'main', projectId: 'p1' } })
    const list = [site]
    expect(reconcilePluginTabs(list, [view('yes')], [ID]).list).toBe(list)
  })

  it.each(['manual', 'no', 'unknown', 'checking'] as const)('%s 不自动出现', (fit) => {
    const list: RightTab[] = []
    expect(reconcilePluginTabs(list, [view(fit)], []).list).toBe(list)
  })

  it.each(['unknown', 'checking', 'manual', 'yes'] as const)('已经在的,判成 %s 时原样留着', (fit) => {
    const list = [pluginTabOf(view('yes'), false), site]
    const r = reconcilePluginTabs(list, [view(fit)], [])
    expect(r.list).toBe(list)
    expect(r.dropped).toEqual([])
  })

  it('不再适用 → 撤掉;手动打开的不撤;判为适用后不再算手动', () => {
    const auto = pluginTabOf(view('yes'), false)
    expect(reconcilePluginTabs([auto, site], [view('no')], [])).toEqual({ list: [site], dropped: [auto] })
    const manual = [pluginTabOf(view('no'), true)]
    expect(reconcilePluginTabs(manual, [view('no')], []).list).toBe(manual)
    const now = reconcilePluginTabs(manual, [view('yes')], []).list
    expect(now[0]).not.toHaveProperty('manual')
    expect(reconcilePluginTabs(now, [view('no')], []).list).toEqual([])
  })

  it('插件卸载了(名单里没有)→ 手动打开的也撤', () => {
    expect(reconcilePluginTabs([pluginTabOf(view('no'), true)], [], []).list).toEqual([])
  })

  it('标题、图标跟着插件走,位置和手动标记不变', () => {
    const list = [pluginTabOf(view('no'), true), site]
    const r = reconcilePluginTabs(list, [view('unknown', { title: '上线', glyph: '🛫' })], [])
    expect(r.list[0]).toMatchObject({ id: ID, title: '上线', glyph: '🛫', manual: true })
    expect(r.list[1]).toBe(site)
    expect(r.dropped).toEqual([])
  })

  it('ownTabs 不算插件标签', () => {
    expect(ownTabs([pluginTabOf(view('yes'), false), site])).toEqual([site])
    expect(pluginTabId({ plugin: 'a', panel: 'b' })).toBe('plugin:a/b')
  })
})

describe('关过的', () => {
  it('记下、取消、没变就原样返回;空了不留空壳', () => {
    const a = markPanelClosed({}, 'p1', ID, true)
    expect(a).toEqual({ p1: [ID] })
    expect(markPanelClosed(a, 'p1', ID, true)).toBe(a)
    expect(markPanelClosed(a, 'p2', ID, false)).toBe(a)
    expect(markPanelClosed(a, 'p1', ID, false)).toEqual({})
  })
  it('读盘:形状不对的丢掉', () => {
    expect(coerceClosedPanels({ p1: [ID, ID, 3, 'x'], p2: 'no', p3: [] })).toEqual({ p1: [ID] })
    expect(coerceClosedPanels([1])).toEqual({})
    expect(coerceClosedPanels(undefined)).toEqual({})
  })
})
