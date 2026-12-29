// `memory` namespace factory for window.api. Returns SelenaApi['memory'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { SelenaApi } from '../../shared/api'
import type { MemoryItem } from '../../shared/memory'
import { CH } from '../../shared/api/channels'

export function createMemoryApi(): SelenaApi['memory'] {
  return {
    list: () => ipcRenderer.invoke(CH.memory.list),
    add: (text, scope) => ipcRenderer.invoke(CH.memory.add, text, scope),
    edit: (id, text) => ipcRenderer.invoke(CH.memory.edit, id, text),
    approve: (id) => ipcRenderer.invoke(CH.memory.approve, id),
    remove: (id) => ipcRenderer.invoke(CH.memory.remove, id),
    archive: (id) => ipcRenderer.invoke(CH.memory.archive, id),
    pin: (id, pinned) => ipcRenderer.invoke(CH.memory.pin, id, pinned),
    indexState: () => ipcRenderer.invoke(CH.memory.indexState),
    indexNow: () => ipcRenderer.invoke(CH.memory.indexNow),
    setIndexRetention: (retention) => ipcRenderer.invoke(CH.memory.indexRetention, retention),
    indexCompact: () => ipcRenderer.invoke(CH.memory.indexCompact),
    onChange: (callback: (items: MemoryItem[]) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, event: unknown): void => {
        // main 是唯一发送方,但形状仍然守一道:坏 payload 不该把界面打空。
        const items = (event as { items?: unknown } | null)?.items
        if (Array.isArray(items)) callback(items as MemoryItem[])
      }
      ipcRenderer.on(CH.memory.event, listener)
      return () => {
        ipcRenderer.removeListener(CH.memory.event, listener)
      }
    }
  }
}
