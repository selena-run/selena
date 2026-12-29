// `notes` namespace factory for window.api. Returns SelenaApi['notes'].
//
// ⚠️ 别和 `./memory.ts` 搞混 —— 那个是 Selena 自己的长期记忆库(设置 → 记忆)。见 shared/notes.ts。

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createNotesApi(): SelenaApi['notes'] {
  return {
    state: (projectId) => ipcRenderer.invoke(CH.notes.state, projectId),
    list: (projectId) => ipcRenderer.invoke(CH.notes.list, projectId),
    read: (name, projectId) => ipcRenderer.invoke(CH.notes.read, name, projectId)
  }
}
