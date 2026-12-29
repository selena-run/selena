// 插件面板(panels.ts)接到 Electron 的那一层:IPC、按窗口发消息、窗口没了清账、项目和 remote 的变化。
import { ipcMain, webContents, BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { CH } from '../../shared/api/channels'
import type { IntegActionRequest, IntegActionResult } from '../../shared/integrations'
import { isPanelId, type PluginPanelAt, type PluginPanelCard, type PluginPanelShown } from '../../shared/plugins'
import { projectRemotes } from '../git-ipc/project-remotes'
import { onRemotesTouched } from '../git-run'
import { isRemoteHarness } from '../harness-store'
import { currentProjectId, isGeneralProject, listProjects, onProjectTabs, openProjectIds } from '../projects'
import type { PanelHost, PluginPanelsMain } from './panels'

function send(to: number[], channel: string, payload: unknown): void {
  for (const id of to) {
    const wc = webContents.fromId(id)
    if (wc && !wc.isDestroyed()) wc.send(channel, payload)
  }
}

let changedTimer: ReturnType<typeof setTimeout> | null = null

export const panelHost: PanelHost = {
  project: (id) => {
    const p = listProjects().projects.find((x) => x.id === id)
    return p && p.kind !== 'general' ? { id, name: p.name, remote: isRemoteHarness(p.harnessId) } : null
  },
  remotes: projectRemotes,
  // 渲染层还没报过标签条时,至少当前项目是开着的。
  openProjects: () => (openProjectIds() ?? [currentProjectId()]).filter((id) => !isGeneralProject(id)),
  // 只发给窗口,不走 broadcast:手机没有面板,而那条路会进补发的事件环。
  changed: () => {
    changedTimer ??= setTimeout(() => {
      changedTimer = null
      send(
        BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).map((w) => w.webContents.id),
        CH.plugins.panelsChanged,
        null
      )
    }, 50)
  },
  dirty: (to, at) => send(to, CH.plugins.panelDirty, at),
  log: (to, e) => send(to, CH.plugins.panelLog, e)
}

function atFrom(raw: unknown): PluginPanelAt | null {
  const o = raw as Partial<PluginPanelAt> | null
  if (!o || typeof o !== 'object' || typeof o.plugin !== 'string' || !isPanelId(o.panel) || typeof o.projectId !== 'string' || !o.projectId) return null
  return { plugin: o.plugin, panel: o.panel, projectId: o.projectId }
}

export function wirePanels(panels: PluginPanelsMain): void {
  const watched = new Set<number>()
  /** 发起的窗口。第一次见到就挂上清理:关了、崩了、重新加载了,它看着的和订着的都作废。 */
  function from(e: IpcMainEvent | IpcMainInvokeEvent): number {
    const wc = e.sender
    // 事件里再读 wc.id 会抛(那时它已经销毁了),先取出来。
    const id = wc.id
    if (!watched.has(id)) {
      watched.add(id)
      const gone = (): void => panels.windowGone(id)
      wc.on('did-navigate', gone)
      wc.on('render-process-gone', gone)
      wc.once('destroyed', () => {
        watched.delete(id)
        gone()
      })
    }
    return id
  }

  ipcMain.handle(CH.plugins.panels, () => panels.views())
  ipcMain.handle(CH.plugins.panelVisible, (e, raw: unknown, on: unknown): PluginPanelShown => {
    const at = atFrom(raw)
    return at ? panels.setVisible(at, from(e), on === true) : { stale: true }
  })
  ipcMain.handle(CH.plugins.panelRender, (_e, raw: unknown): Promise<PluginPanelCard> | PluginPanelCard => {
    const at = atFrom(raw)
    return at ? panels.render(at) : { ok: false, error: '参数不对' }
  })
  ipcMain.handle(CH.plugins.panelAction, (_e, raw: unknown): Promise<IntegActionResult> | IntegActionResult => {
    const r = raw as Partial<IntegActionRequest> | null
    if (!r || typeof r.integrationId !== 'string' || typeof r.actionId !== 'string' || typeof r.panel !== 'string') return { kind: 'error', message: '请求不完整' }
    return panels.action({
      integrationId: r.integrationId,
      actionId: r.actionId,
      panel: r.panel,
      ...(typeof r.dialogId === 'string' ? { dialogId: r.dialogId } : {}),
      ...(r.values && typeof r.values === 'object' ? { values: r.values } : {}),
      ...(r.input && typeof r.input === 'object' ? { input: r.input } : {})
    })
  })
  ipcMain.on(CH.plugins.panelClose, (e, raw: unknown) => {
    const at = atFrom(raw)
    if (at) panels.close(at, from(e))
  })
  ipcMain.handle(CH.plugins.panelLogOpen, (e, raw: unknown, stream: unknown) => {
    const at = atFrom(raw)
    return at && typeof stream === 'string' ? panels.logOpen(at, stream, from(e)) : null
  })
  ipcMain.on(CH.plugins.panelLogClose, (e, raw: unknown, stream: unknown) => {
    const at = atFrom(raw)
    if (at && typeof stream === 'string') panels.logClose(at, stream, from(e))
  })

  onProjectTabs((current) => {
    if (current === null) panels.projectsChanged()
    else panels.projectSelected(current)
  })
  onRemotesTouched(() => panels.remotesChanged())
}
