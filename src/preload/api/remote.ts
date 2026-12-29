// `remote` namespace factory for window.api. Returns SelenaApi['remote'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createRemoteApi(): SelenaApi['remote'] {
  return {
    status: () => ipcRenderer.invoke(CH.remote.status),
    setConfig: (patch) => ipcRenderer.invoke(CH.remote.setConfig, patch),
    pair: () => ipcRenderer.invoke(CH.remote.pair),
    renameDevice: (id, label) => ipcRenderer.invoke(CH.remote.renameDevice, id, label),
    revoke: (id) => ipcRenderer.invoke(CH.remote.revoke, id),
    revokeAll: () => ipcRenderer.invoke(CH.remote.revokeAll),
    revealCa: () => ipcRenderer.invoke(CH.remote.revealCa),
    suggestAddress: () => ipcRenderer.invoke(CH.remote.suggestAddress),
    pushTest: () => ipcRenderer.invoke(CH.remote.pushTest)
  }
}
