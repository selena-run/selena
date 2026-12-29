// `stt` namespace factory for window.api. Returns SelenaApi['stt'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createSttApi(): SelenaApi['stt'] {
  return {
    status: () => ipcRenderer.invoke(CH.stt.status),
    setCredentials: (appId, accessToken) => ipcRenderer.invoke(CH.stt.setCredentials, appId, accessToken),
    setConfig: (patch) => ipcRenderer.invoke(CH.stt.setConfig, patch),
    transcribe: (pcm, opts) => ipcRenderer.invoke(CH.stt.transcribe, pcm, opts)
  }
}
