// `model` namespace factory for window.api. Returns SelenaApi['model'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createModelApi(): SelenaApi['model'] {
  return {
    status: () => ipcRenderer.invoke(CH.model.status),
    setConfig: (patch) => ipcRenderer.invoke(CH.model.setConfig, patch),
    setDefaultEngine: (pick, accountOnly) => ipcRenderer.invoke(CH.model.setDefaultEngine, pick, accountOnly),
    engineModels: (pick) => ipcRenderer.invoke(CH.model.engineModels, pick),
    setToken: (token) => ipcRenderer.invoke(CH.model.setToken, token),
    testGateway: (url) => ipcRenderer.invoke(CH.model.testGateway, url),
    spend: () => ipcRenderer.invoke(CH.model.spend)
  }
}
