// `activity` namespace factory for window.api. Returns SelenaApi['activity'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createActivityApi(): SelenaApi['activity'] {
  return {
    pending: () => ipcRenderer.invoke(CH.activity.pending),
    reconcile: (day) => ipcRenderer.invoke(CH.activity.reconcile, day),
    apply: (day, decisions) => ipcRenderer.invoke(CH.activity.apply, day, decisions),
    timeline: (day) => ipcRenderer.invoke(CH.activity.timeline, day),
    undo: (u) => ipcRenderer.invoke(CH.activity.undo, u),
    editClock: (edit) => ipcRenderer.invoke(CH.activity.editClock, edit),
    /** 无载荷的「该刷新了」信号 —— 渲染层收到就重新调 `pending()`。 */
    onPendingChanged: (callback: () => void): (() => void) => {
      const listener = (): void => callback()
      ipcRenderer.on(CH.activity.pendingChanged, listener)
      return () => {
        ipcRenderer.removeListener(CH.activity.pendingChanged, listener)
      }
    }
  }
}
