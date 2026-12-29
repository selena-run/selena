// `run` namespace factory for window.api. Returns SelenaApi['run'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { SelenaApi } from '../../shared/api'
import type { RunsChangedEvent, RunUrlEvent } from '../../shared/api/run'
import { CH } from '../../shared/api/channels'

export function createRunApi(): SelenaApi['run'] {
  return {
    list: (projectId) => ipcRenderer.invoke(CH.run.list, projectId),
    refresh: (projectId) => ipcRenderer.invoke(CH.run.refresh, projectId),
    setOverride: (id, patch, projectId) => ipcRenderer.invoke(CH.run.setOverride, id, patch, projectId),
    setOrder: (ids, projectId) => ipcRenderer.invoke(CH.run.setOrder, ids, projectId),
    markSeen: (ids, projectId) => ipcRenderer.invoke(CH.run.markSeen, ids, projectId),
    addCustom: (draft, projectId) => ipcRenderer.invoke(CH.run.addCustom, draft, projectId),
    removeCustom: (id, projectId) => ipcRenderer.invoke(CH.run.removeCustom, id, projectId),
    forget: (id, projectId) => ipcRenderer.invoke(CH.run.forget, id, projectId),
    autoName: (projectId) => ipcRenderer.invoke(CH.run.autoName, projectId),
    // 工具条那枚「在哪儿跑」的开关。回的是 main 侧改完之后的实况(本机项目回 null)。
    setOnHost: (projectId, value) => ipcRenderer.invoke(CH.run.setOnHost, projectId, value),
    // `opts` 今天只有 `onHost`(远程项目:人已经答过「在这台 mac 上跑」那一问)。
    start: (id, projectId, opts) => ipcRenderer.invoke(CH.run.start, id, projectId, opts),
    quick: (rel, code, projectId) => ipcRenderer.invoke(CH.run.quick, rel, code, projectId),
    stop: (id, projectId): void => {
      ipcRenderer.send(CH.run.stop, id, projectId)
    },
    onRunsChanged: (callback: (e: RunsChangedEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, payload: unknown): void => {
        // 形状判别(不是安全边界,见 guards.ts 的头注):认不出来的静默丢掉。
        if (!payload || typeof payload !== 'object') return
        const p = payload as { projectId?: unknown; running?: unknown }
        if (typeof p.projectId !== 'string' || !Array.isArray(p.running)) return
        callback({ projectId: p.projectId, running: p.running.filter((x): x is string => typeof x === 'string') })
      }
      ipcRenderer.on(CH.run.runsChanged, listener)
      return () => {
        ipcRenderer.removeListener(CH.run.runsChanged, listener)
      }
    },
    onUrl: (callback: (e: RunUrlEvent) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, payload: unknown): void => {
        if (!payload || typeof payload !== 'object') return
        const p = payload as Record<string, unknown>
        if (typeof p.projectId !== 'string' || typeof p.commandId !== 'string') return
        if (typeof p.termId !== 'string' || typeof p.url !== 'string' || !p.url) return
        callback({
          projectId: p.projectId,
          commandId: p.commandId,
          label: typeof p.label === 'string' ? p.label : '',
          termId: p.termId,
          url: p.url
        })
      }
      ipcRenderer.on(CH.run.url, listener)
      return () => {
        ipcRenderer.removeListener(CH.run.url, listener)
      }
    }
  }
}
