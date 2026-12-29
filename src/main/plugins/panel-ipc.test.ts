// panels.ts 接到 Electron 的那一层:按窗口发、窗口没了清账、参数不对不往下传、项目和 remote 的变化转过去。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  on: new Map<string, (...a: any[]) => any>(),
  wcs: new Map<number, any>(),
  tabs: null as null | ((id: string | null) => void),
  remotes: null as null | (() => void),
  open: null as string[] | null
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (c: string, f: any) => h.on.set(c, f), on: (c: string, f: any) => h.on.set(c, f) },
  webContents: { fromId: (id: number) => h.wcs.get(id) },
  BrowserWindow: { getAllWindows: () => [...h.wcs.values()].map((webContents) => ({ isDestroyed: () => false, webContents })) }
}))
vi.mock('../projects', () => ({
  currentProjectId: () => 'cur',
  isGeneralProject: (id: string) => id === 'daily',
  listProjects: () => ({ projects: [{ id: 'A', name: '甲', kind: 'opened', harnessId: 'vm' }, { id: 'daily', name: '日常', kind: 'general' }] }),
  onProjectTabs: (f: any) => (h.tabs = f),
  openProjectIds: () => h.open
}))
vi.mock('../harness-store', () => ({ isRemoteHarness: (id: string) => id === 'vm' }))
vi.mock('../git-run', () => ({ onRemotesTouched: (f: any) => (h.remotes = f) }))
vi.mock('../git-ipc/project-remotes', () => ({ projectRemotes: vi.fn() }))

import { CH } from '../../shared/api/channels'
import { panelHost, wirePanels } from './panel-ipc'

const wc = (id: number): any => {
  const ls: Record<string, () => void> = {}
  const c = { ls, dead: false, on: (e: string, f: () => void) => (ls[e] = f), once: (e: string, f: () => void) => (ls[e] = f), send: vi.fn(), isDestroyed: () => c.dead } as any
  Object.defineProperty(c, 'id', {
    get: () => {
      if (c.dead) throw new Error('Object has been destroyed')
      return id
    }
  })
  h.wcs.set(id, c)
  return c
}
const at = { plugin: 'p', panel: 'rel', projectId: 'A' }
let panels: Record<string, ReturnType<typeof vi.fn>>
const ask = (ch: string, sender: any, ...a: unknown[]): any => h.on.get(ch)!({ sender }, ...a)

beforeEach(() => {
  h.on.clear()
  h.wcs.clear()
  h.open = null
  panels = Object.fromEntries(['views', 'setVisible', 'render', 'action', 'close', 'logOpen', 'logClose', 'windowGone', 'projectsChanged', 'projectSelected', 'remotesChanged'].map((k) => [k, vi.fn(() => k)]))
  wirePanels(panels as never)
})

describe('panel-ipc', () => {
  it('窗口重新加载 / 崩了 / 关了都清账;关了之后读不到 id 也不抛', () => {
    const w = wc(7)
    ask(CH.plugins.panelVisible, w, at, true)
    ask(CH.plugins.panelLogOpen, w, at, 'out')
    expect(panels.setVisible).toHaveBeenCalledWith(at, 7, true)
    expect(panels.logOpen).toHaveBeenCalledWith(at, 'out', 7)
    w.ls['did-navigate']()
    w.ls['render-process-gone']()
    w.dead = true
    w.ls['destroyed']()
    expect(panels.windowGone.mock.calls).toEqual([[7], [7], [7]])
  })

  it('参数不对的不往下传', () => {
    const w = wc(1)
    for (const bad of [null, 'x', { ...at, panel: 'a b' }, { ...at, projectId: '' }, { ...at, plugin: 1 }]) {
      expect(ask(CH.plugins.panelVisible, w, bad, true)).toEqual({ stale: true })
      expect(ask(CH.plugins.panelRender, w, bad)).toMatchObject({ ok: false })
      ask(CH.plugins.panelClose, w, bad)
    }
    expect(ask(CH.plugins.panelAction, w, { integrationId: 'p', actionId: 'a' })).toMatchObject({ kind: 'error' })
    for (const k of ['setVisible', 'render', 'close', 'action']) expect(panels[k]).not.toHaveBeenCalled()
  })

  it('只发给点名的窗口,已经没了的跳过', () => {
    const [a, b, c] = [wc(1), wc(2), wc(3)]
    c.dead = true
    panelHost.dirty([1, 3, 9], at)
    expect(a.send).toHaveBeenCalledWith(CH.plugins.panelDirty, at)
    expect(b.send).not.toHaveBeenCalled()
    expect(c.send).not.toHaveBeenCalled()
  })

  it('「日常」不算项目;标签条还没报过时按当前项目', () => {
    expect(panelHost.project('A')).toEqual({ id: 'A', name: '甲', remote: true })
    expect(panelHost.project('daily')).toBeNull()
    expect(panelHost.project('没有')).toBeNull()
    expect(panelHost.openProjects()).toEqual(['cur'])
    h.open = ['daily', 'A']
    expect(panelHost.openProjects()).toEqual(['A'])
  })

  it('标签条变了 / 切了项目 / 动过 remote:转过去', () => {
    h.tabs!(null)
    h.tabs!('A')
    h.remotes!()
    expect(panels.projectsChanged).toHaveBeenCalledTimes(1)
    expect(panels.projectSelected).toHaveBeenCalledWith('A')
    expect(panels.remotesChanged).toHaveBeenCalledTimes(1)
  })
})
