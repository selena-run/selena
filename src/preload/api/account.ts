// `account` namespace factory for window.api. Returns SelenaApi['account'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createAccountApi(): SelenaApi['account'] {
  return {
    list: () => ipcRenderer.invoke(CH.account.list),
    create: (input) => ipcRenderer.invoke(CH.account.create, input),
    update: (id, patch) => ipcRenderer.invoke(CH.account.update, id, patch),
    remove: (id) => ipcRenderer.invoke(CH.account.delete, id),
    tokenStatus: (id) => ipcRenderer.invoke(CH.account.tokenStatus, id),
    setToken: (id, token) => ipcRenderer.invoke(CH.account.setToken, id, token),
    refreshModelCatalog: (id) => ipcRenderer.invoke(CH.account.refreshModelCatalog, id),
    refreshUsage: (id) => ipcRenderer.invoke(CH.account.refreshUsage, id),
    providers: () => ipcRenderer.invoke(CH.account.providers),
    onProvidersChanged: (cb) => {
      const listener = (): void => cb()
      ipcRenderer.on(CH.account.providersChanged, listener)
      return () => {
        ipcRenderer.removeListener(CH.account.providersChanged, listener)
      }
    },
    providerLogin: (key) => ipcRenderer.invoke(CH.account.providerLogin, key)
  }
}
