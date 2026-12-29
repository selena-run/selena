// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IntegActionResult, IntegDialog } from '../../shared/integrations'
import type { PluginInfo, PluginPanelAt, PluginPanelCard, PluginPanelView, PluginsSnapshot } from '../../shared/plugins'

const AT: PluginPanelAt = { plugin: 'rel', panel: 'main', projectId: 'p1' }
const card = (title: string): IntegDialog => ({
  id: 'main',
  integrationId: 'rel',
  panel: 'main@p1',
  title,
  blocks: [],
  buttons: [{ label: '刷新', id: 'go' }]
})
const view = (over: Partial<PluginPanelView> = {}): PluginPanelView => ({ ...AT, title: '发布', glyph: '🚀', name: '发布', fit: 'yes', live: true, ...over })
const snapOf = (p: Partial<PluginInfo> | null, host: PluginsSnapshot['host']['state'] = 'running'): PluginsSnapshot =>
  ({ apiVersion: '0.1.5', host: { state: host, crashes: 0 }, plugins: p ? [{ id: 'rel', name: '发布', enabled: true, state: 'active', ...p }] : [] }) as unknown as PluginsSnapshot

let renders: Array<(v: PluginPanelCard) => void> = []
let dirty: (a: PluginPanelAt) => void = () => {}
let action: (r: IntegActionResult) => void = () => {}
let shown: { card?: IntegDialog; stale: boolean }
let snapshot: PluginsSnapshot
const panelVisible = vi.fn(async (_a: PluginPanelAt, on: boolean) => (on ? shown : { stale: false }))
;(window as unknown as { api: unknown }).api = {
  integrations: { list: async () => [], runAction: vi.fn() },
  plugins: {
    panelVisible,
    panelRender: () => new Promise<PluginPanelCard>((r) => renders.push(r)),
    panelAction: () => new Promise<IntegActionResult>((r) => (action = r)),
    onPanelDirty: (cb: typeof dirty) => ((dirty = cb), () => (dirty = () => {})),
    list: async () => snapshot,
    onChanged: () => () => {}
  }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const { PluginPanelPane, whyDown } = await import('./plugin-panel')

let el: HTMLElement
let root: Root
const render = async (visible = true, v: PluginPanelView | undefined = view()): Promise<void> =>
  act(async () => root.render(<PluginPanelPane at={AT} view={v} visible={visible} />))
const reply = (n: number, v: PluginPanelCard): Promise<void> => act(async () => renders[n](v))
const ok = (title: string): PluginPanelCard => ({ ok: true, card: card(title) })
const wait = (ms: number): Promise<void> => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
const click = (text: string): Promise<void> =>
  act(async () => [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!.click())

beforeEach(() => {
  vi.useFakeTimers()
  renders = []
  shown = { stale: true }
  snapshot = snapOf({})
  panelVisible.mockClear()
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  vi.useRealTimers()
})

describe('什么时候取卡', () => {
  it('★ 看不见时不取;看见了先摆上次那张,旧了再取新的', async () => {
    await render(false)
    expect(panelVisible).not.toHaveBeenCalled()
    shown = { card: card('上次的'), stale: true }
    await render(true)
    expect(el.textContent).toContain('上次的')
    expect(renders).toHaveLength(1)
    await reply(0, ok('新的'))
    expect(el.textContent).toContain('新的')
    await render(false)
    expect(panelVisible).toHaveBeenLastCalledWith(AT, false)
  })

  it('手上那张不旧就不取', async () => {
    shown = { card: card('上次的'), stale: false }
    await render()
    expect(renders).toHaveLength(0)
  })

  it('★ 插件说有新内容才再取;取的途中又说了,取完补一趟;别的项目的不理', async () => {
    shown = { card: card('一'), stale: false }
    await render()
    act(() => dirty({ ...AT, projectId: 'p2' }))
    expect(renders).toHaveLength(0)
    act(() => dirty(AT))
    act(() => dirty(AT))
    act(() => dirty(AT))
    expect(renders).toHaveLength(1)
    await reply(0, ok('二'))
    expect(renders).toHaveLength(2)
    await reply(1, ok('三'))
    expect(el.textContent).toContain('三')
    expect(renders).toHaveLength(2)
  })

  it('★ 取卡途中按钮的结果先回来:取到的那张是旧的,不盖上去', async () => {
    shown = { card: card('一'), stale: false }
    await render()
    act(() => dirty(AT))
    await click('刷新')
    await act(async () => action({ kind: 'dialog', dialog: card('按完的') }))
    expect(el.textContent).toContain('按完的')
    await reply(0, ok('旧的'))
    expect(el.textContent).toContain('按完的')
    expect(renders).toHaveLength(2)
    await reply(1, ok('最新的'))
    expect(el.textContent).toContain('最新的')
  })
})

describe('取不到', () => {
  it('★ 留着旧卡写原因,隔 1、2、5 秒再试,好了提示就撤', async () => {
    shown = { card: card('上次的'), stale: true }
    await render()
    await reply(0, { ok: false, error: '超时' })
    expect(el.textContent).toContain('上次的')
    expect(el.textContent).toContain('刷新失败:超时')
    expect(el.textContent).toContain('1 秒后重试')
    await wait(1000)
    expect(renders).toHaveLength(2)
    await reply(1, { ok: false, error: '超时' })
    await wait(1900)
    expect(renders).toHaveLength(2)
    await wait(100)
    expect(renders).toHaveLength(3)
    await reply(2, ok('好了'))
    expect(el.textContent).not.toContain('刷新失败')
    await wait(60_000)
    expect(renders).toHaveLength(3)
  })

  it('一张都没有时说没取到;「现在重试」不等倒计时', async () => {
    await render()
    expect(el.textContent).toContain('读取中')
    await reply(0, { ok: false, error: '炸了' })
    expect(el.textContent).toContain('没取到内容:炸了')
    await click('现在重试')
    expect(renders).toHaveLength(2)
    await wait(5000)
    expect(renders).toHaveLength(2)
  })

  it('★ 看不见之后不再重试', async () => {
    await render()
    await reply(0, { ok: false, error: '炸了' })
    await render(false)
    await wait(60_000)
    expect(renders).toHaveLength(1)
  })
})

describe('插件没在跑', () => {
  it('★ 写明原因,最后那张卡留着但点不动', async () => {
    shown = { card: card('上次的'), stale: false }
    await render()
    snapshot = snapOf({ enabled: false, state: 'disabled' })
    await render(true, view({ live: false }))
    expect(el.textContent).toContain('插件已停用')
    expect(el.textContent).toContain('上次的')
    expect(el.querySelector('.plugin-panel__card')?.hasAttribute('inert')).toBe(true)
  })

  it('各种原因各说各的', () => {
    expect(whyDown(snapOf(null), 'rel')).toBe('插件已经卸载了')
    expect(whyDown(snapOf({ state: 'starting' }), 'rel')).toBe('插件正在重启…')
    expect(whyDown(snapOf({ state: 'active' }), 'rel')).toBe('插件现在没有这个面板')
    expect(whyDown(snapOf({ state: 'failed', problem: { kind: 'host', message: '连崩三次,停了' } as PluginInfo['problem'] }), 'rel')).toContain('连崩三次')
    expect(whyDown(snapOf({}, 'safe-mode'), 'rel')).toContain('没有加载')
  })
})
