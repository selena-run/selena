// `verify` namespace factory for window.api. Returns SelenaApi['verify'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createVerifyApi(): SelenaApi['verify'] {
  return {
    state: (projectId) => ipcRenderer.invoke(CH.verify.state, projectId),
    findFiles: (query, projectId, limit) => ipcRenderer.invoke(CH.verify.findFiles, query, projectId, limit),
    list: (path, projectId) => ipcRenderer.invoke(CH.verify.list, path, projectId),
    read: (path, projectId) => ipcRenderer.invoke(CH.verify.read, path, projectId),
    readImage: (path, projectId) => ipcRenderer.invoke(CH.verify.readImage, path, projectId),
    previewUrl: (path, projectId) => ipcRenderer.invoke(CH.verify.previewUrl, path, projectId)
  }
}
