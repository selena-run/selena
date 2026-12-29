// Factory for `window.api.skins` —— 皮肤目录。见 shared/api/skins.ts。

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { SkinsApi } from '../../shared/api/skins'
import type { SkinsSnapshot } from '../../shared/skin-plugin'
import { CH } from '../../shared/api/channels'

export function createSkinsApi(): SkinsApi {
  return {
    list: () => ipcRenderer.invoke(CH.skins.list),
    css: (id) => ipcRenderer.invoke(CH.skins.css, id),
    onChanged: (cb) => {
      const listener = (_e: IpcRendererEvent, s: unknown): void => {
        if (s && typeof s === 'object' && Array.isArray((s as SkinsSnapshot).entries)) cb(s as SkinsSnapshot)
      }
      ipcRenderer.on(CH.skins.changed, listener)
      return () => {
        ipcRenderer.removeListener(CH.skins.changed, listener)
      }
    }
  }
}
