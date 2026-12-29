// Factory for `window.api.stall` — 设置→诊断→卡顿监测。

import { ipcRenderer } from 'electron'
import type { StallApi } from '../../shared/api/stall'
import { CH } from '../../shared/api/channels'

export function createStallApi(): StallApi {
  return {
    getEnabled: () => ipcRenderer.invoke(CH.stall.getEnabled),
    setEnabled: (on) => ipcRenderer.invoke(CH.stall.setEnabled, on),
    list: () => ipcRenderer.invoke(CH.stall.list),
    analyze: (id) => ipcRenderer.invoke(CH.stall.analyze, id),
    reveal: (id) => ipcRenderer.invoke(CH.stall.reveal, id),
    clear: () => ipcRenderer.invoke(CH.stall.clear)
  }
}
