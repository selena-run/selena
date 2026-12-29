// Factory for `window.api.plugins` — 设置→插件。见 shared/api/plugins.ts。

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { PluginsApi } from '../../shared/api/plugins'
import type { PluginPanelAt, PluginPanelLog, PluginsSnapshot, PluginTerminalView } from '../../shared/plugins'
import { CH } from '../../shared/api/channels'

export function createPluginsApi(): PluginsApi {
  return {
    list: () => ipcRenderer.invoke(CH.plugins.list),
    setEnabled: (id, on) => ipcRenderer.invoke(CH.plugins.setEnabled, id, on),
    pick: (kind) => ipcRenderer.invoke(CH.plugins.pick, kind),
    commit: (token) => ipcRenderer.invoke(CH.plugins.commit, token),
    marketView: (refresh) => ipcRenderer.invoke(CH.plugins.marketView, refresh),
    marketSetSources: (sources) => ipcRenderer.invoke(CH.plugins.marketSetSources, sources),
    marketInstall: (id) => ipcRenderer.invoke(CH.plugins.marketInstall, id),
    discard: (token) => ipcRenderer.invoke(CH.plugins.discard, token),
    uninstall: (dir) => ipcRenderer.invoke(CH.plugins.uninstall, dir),
    removeDev: (dir) => ipcRenderer.invoke(CH.plugins.removeDev, dir),
    restartHost: () => ipcRenderer.invoke(CH.plugins.restartHost),
    onChanged: (cb) => {
      const listener = (_e: IpcRendererEvent, s: unknown): void => {
        if (s && typeof s === 'object' && Array.isArray((s as PluginsSnapshot).plugins)) cb(s as PluginsSnapshot)
      }
      ipcRenderer.on(CH.plugins.changed, listener)
      return () => {
        ipcRenderer.removeListener(CH.plugins.changed, listener)
      }
    },
    chips: () => ipcRenderer.invoke(CH.plugins.chips),
    runChip: (key) => ipcRenderer.invoke(CH.plugins.chipRun, key),
    onChipsChanged: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CH.plugins.chipsChanged, listener)
      return () => {
        ipcRenderer.removeListener(CH.plugins.chipsChanged, listener)
      }
    },
    stamps: () => ipcRenderer.invoke(CH.plugins.stamps),
    onStampsChanged: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CH.plugins.stampsChanged, listener)
      return () => {
        ipcRenderer.removeListener(CH.plugins.stampsChanged, listener)
      }
    },
    terminalStart: (termId, cols, rows) => ipcRenderer.invoke(CH.plugins.terminalStart, termId, cols, rows),
    terminalClose: (termId) => ipcRenderer.send(CH.plugins.terminalClose, termId),
    terminalPending: () => ipcRenderer.invoke(CH.plugins.terminalPending),
    onTerminalOpen: (cb) => {
      const listener = (_e: IpcRendererEvent, v: unknown): void => {
        if (v && typeof v === 'object' && typeof (v as PluginTerminalView).termId === 'string') cb(v as PluginTerminalView)
      }
      ipcRenderer.on(CH.plugins.terminalOpen, listener)
      return () => {
        ipcRenderer.removeListener(CH.plugins.terminalOpen, listener)
      }
    },
    onTerminalDismissed: (cb) => {
      const listener = (_e: IpcRendererEvent, termId: unknown): void => {
        if (typeof termId === 'string') cb(termId)
      }
      ipcRenderer.on(CH.plugins.terminalDismissed, listener)
      return () => {
        ipcRenderer.removeListener(CH.plugins.terminalDismissed, listener)
      }
    },
    panels: () => ipcRenderer.invoke(CH.plugins.panels),
    onPanelsChanged: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CH.plugins.panelsChanged, listener)
      return () => {
        ipcRenderer.removeListener(CH.plugins.panelsChanged, listener)
      }
    },
    panelVisible: (at, on) => ipcRenderer.invoke(CH.plugins.panelVisible, at, on),
    panelRender: (at) => ipcRenderer.invoke(CH.plugins.panelRender, at),
    panelAction: (req) => ipcRenderer.invoke(CH.plugins.panelAction, req),
    panelClose: (at) => ipcRenderer.send(CH.plugins.panelClose, at),
    onPanelDirty: (cb) => {
      const listener = (_e: IpcRendererEvent, at: unknown): void => {
        if (at && typeof at === 'object' && typeof (at as PluginPanelAt).panel === 'string') cb(at as PluginPanelAt)
      }
      ipcRenderer.on(CH.plugins.panelDirty, listener)
      return () => {
        ipcRenderer.removeListener(CH.plugins.panelDirty, listener)
      }
    },
    panelLogOpen: (at, stream) => ipcRenderer.invoke(CH.plugins.panelLogOpen, at, stream),
    panelLogClose: (at, stream) => ipcRenderer.send(CH.plugins.panelLogClose, at, stream),
    onPanelLog: (cb) => {
      const listener = (_e: IpcRendererEvent, v: unknown): void => {
        if (v && typeof v === 'object' && typeof (v as PluginPanelLog).stream === 'string') cb(v as PluginPanelLog)
      }
      ipcRenderer.on(CH.plugins.panelLog, listener)
      return () => {
        ipcRenderer.removeListener(CH.plugins.panelLog, listener)
      }
    }
  }
}
