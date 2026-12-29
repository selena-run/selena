// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PanelFit, PluginPanelView } from '../../shared/plugins'
import type { RightTab } from './chat-types'
import type { ClosedPanels } from './plugin-tabs'
import { CODE_ID } from './project-strip'

const ID = 'plugin:rel/main'
const view = (projectId: string, fit: PanelFit): PluginPanelView => ({ plugin: 'rel', panel: 'main', projectId, title: '发布', glyph: '🚀', name: '发布', fit, live: true })

let replies: Array<(v: PluginPanelView[]) => void> = []
let changed: () => void = () => {}
const panelClose = vi.fn()
;(window as unknown as { api: unknown }).api = {
  plugins: {
    panels: () => new Promise<PluginPanelView[]>((r) => replies.push(r)),
    onPanelsChanged: (cb: () => void) => ((changed = cb), () => (changed = () => {})),
    panelClose
  }
}
const { usePluginPanels } = await import('./usePluginPanels')
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let pinned: Record<string, RightTab[]> = {}
let close: (id: string) => void = () => {}
const select = vi.fn()

function Probe({ ready, open, sel, closed0 }: { ready: boolean; open: readonly string[]; sel: string | null; closed0: ClosedPanels }): null {
  const [tabs, setTabs] = useState<Record<string, RightTab[]>>({})
  const [closed, setClosed] = useState(closed0)
  pinned = tabs
  close = (id) => {
    setTabs((p) => ({ ...p, p1: (p.p1 ?? []).filter((r) => r.id !== id) }))
    setClosed({ p1: [id] })
  }
  usePluginPanels({
    ready,
    openProjectIds: open,
    pinnedTabs: tabs,
    setPinnedTabs: (pid, next) => setTabs((p) => ({ ...p, [pid]: next })),
    closed,
    rightSelOf: () => sel,
    selectRightSurface: select
  })
  return null
}
const ids = (pid: string): string[] => (pinned[pid] ?? []).map((r) => r.id)
const OPEN = ['p1', 'p2']
const NONE: ClosedPanels = {}
const render = (o: Partial<Parameters<typeof Probe>[0]> = {}): void => act(() => root.render(<Probe ready open={OPEN} sel={CODE_ID} closed0={NONE} {...o} />))
const reply = async (n: number, v: PluginPanelView[]): Promise<void> => act(async () => replies[n](v))

beforeEach(() => {
  replies = []
  select.mockClear()
  panelClose.mockClear()
  root = createRoot(document.createElement('div'))
})
afterEach(() => act(() => root.unmount()))

describe('usePluginPanels', () => {
  it('★ 适用的自动出现,不选中;没打开的项目不管', async () => {
    render()
    await reply(0, [view('p1', 'yes'), view('p3', 'yes')])
    expect(ids('p1')).toEqual([ID])
    expect(pinned.p3).toBeUndefined()
    expect(select).not.toHaveBeenCalled()
  })

  it('★ 「关过的」还没读回来之前不对账', async () => {
    render({ ready: false, closed0: { p1: [ID] } })
    await reply(0, [view('p1', 'yes'), view('p2', 'yes')])
    expect(ids('p2')).toEqual([])
    render({ ready: true, closed0: { p1: [ID] } })
    expect(ids('p1')).toEqual([])
    expect(ids('p2')).toEqual([ID])
  })

  it('他关掉以后,名单再变也不出现', async () => {
    render()
    await reply(0, [view('p1', 'yes')])
    act(() => close(ID))
    expect(ids('p1')).toEqual([])
    act(() => changed())
    await reply(1, [view('p1', 'yes')])
    expect(ids('p1')).toEqual([])
  })

  it('★ 不再适用:撤掉、通知主进程;正看着它就切回「代码」', async () => {
    render({ sel: ID })
    await reply(0, [view('p1', 'yes')])
    act(() => changed())
    await reply(1, [view('p1', 'no')])
    expect(ids('p1')).toEqual([])
    expect(panelClose).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith('p1', CODE_ID)
  })

  it('没在看它时撤掉,不动选中项', async () => {
    render({ sel: 'rt-9' })
    await reply(0, [view('p1', 'yes')])
    act(() => changed())
    await reply(1, [view('p1', 'no')])
    expect(ids('p1')).toEqual([])
    expect(select).not.toHaveBeenCalled()
  })

  it('先发的后到:以后发的为准', async () => {
    render()
    act(() => changed())
    await reply(1, [view('p1', 'yes')])
    await reply(0, [])
    expect(ids('p1')).toEqual([ID])
  })
})
