// `slotBindings` namespace factory for window.api. Returns SelenaApi['slotBindings'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createSlotBindingsApi(): SelenaApi['slotBindings'] {
  return {
    list: () => ipcRenderer.invoke(CH.slotBindings.list),
    patch: (slot, patch) => ipcRenderer.invoke(CH.slotBindings.patch, slot, patch),
    clear: (slot) => ipcRenderer.invoke(CH.slotBindings.clear, slot)
  }
}
