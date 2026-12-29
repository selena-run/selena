// Factory for `window.api.profile` — 设置→使用→个人。

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ProfileApi } from '../../shared/api/profile'
import type { UserProfile } from '../../shared/profile'
import { CH } from '../../shared/api/channels'

export function createProfileApi(): ProfileApi {
  return {
    get: () => ipcRenderer.invoke(CH.profile.get),
    set: (p) => ipcRenderer.invoke(CH.profile.set, p),
    onChange: (cb) => {
      const listener = (_event: IpcRendererEvent, value: unknown): void => {
        if (value && typeof value === 'object') cb(value as UserProfile)
      }
      ipcRenderer.on(CH.profile.changed, listener)
      return () => {
        ipcRenderer.removeListener(CH.profile.changed, listener)
      }
    }
  }
}
