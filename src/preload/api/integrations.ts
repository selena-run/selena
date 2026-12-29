// Factory for `window.api.integrations` — 外部集成的通用插槽。见 shared/api/integrations.ts。

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { IntegrationsApi } from '../../shared/api/integrations'
import type { IntegPrompt } from '../../shared/integrations'
import { CH } from '../../shared/api/channels'

export function createIntegrationsApi(): IntegrationsApi {
  return {
    list: () => ipcRenderer.invoke(CH.integrations.list),
    badges: () => ipcRenderer.invoke(CH.integrations.badges),
    section: (taskId) => ipcRenderer.invoke(CH.integrations.section, taskId),
    settings: (integrationId) => ipcRenderer.invoke(CH.integrations.settings, integrationId),
    layer: (start, end) => ipcRenderer.invoke(CH.integrations.layer, start, end),
    bulkActions: () => ipcRenderer.invoke(CH.integrations.bulkActions),
    runAction: (req) => ipcRenderer.invoke(CH.integrations.runAction, req),
    onChanged: (cb) => {
      const listener = (_e: IpcRendererEvent, ids: unknown): void =>
        cb(Array.isArray(ids) && ids.every((x) => typeof x === 'string') ? (ids as string[]) : null)
      ipcRenderer.on(CH.integrations.changed, listener)
      return () => {
        ipcRenderer.removeListener(CH.integrations.changed, listener)
      }
    },
    onPrompt: (cb) => {
      const listener = (_e: IpcRendererEvent, p: unknown): void => {
        if (p && typeof p === 'object' && typeof (p as IntegPrompt).id === 'string') cb(p as IntegPrompt)
      }
      ipcRenderer.on(CH.integrations.prompt, listener)
      return () => {
        ipcRenderer.removeListener(CH.integrations.prompt, listener)
      }
    }
  }
}
