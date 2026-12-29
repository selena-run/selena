// `scratch` namespace factory for window.api. Returns SelenaApi['scratch'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createScratchApi(): SelenaApi['scratch'] {
  return {
    get: () => ipcRenderer.invoke(CH.scratch.get),
    // 单向 send —— 跟着打字走,不等回执(理由见契约那边)。
    set: (text): void => {
      ipcRenderer.send(CH.scratch.set, text)
    },
    saveAsJunk: () => ipcRenderer.invoke(CH.scratch.saveAsJunk)
  }
}
