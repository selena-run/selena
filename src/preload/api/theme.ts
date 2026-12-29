// `theme` namespace factory for window.api. Returns SelenaApi['theme'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { SelenaApi } from '../../shared/api'
import type { SkinId, ThemeChoice } from '../../shared/store'
import { CH } from '../../shared/api/channels'

export function createThemeApi(): SelenaApi['theme'] {
  return {
    sync: (skinId, theme): void => {
      ipcRenderer.send(CH.theme.sync, { skinId, theme })
    },
    onChange: (callback: (skinId: SkinId, theme: ThemeChoice) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, raw: unknown): void => {
        const o = raw as Partial<{ skinId: SkinId; theme: ThemeChoice }> | null
        if (o && typeof o === 'object' && typeof o.skinId === 'string' && typeof o.theme === 'string') {
          callback(o.skinId, o.theme)
        }
      }
      ipcRenderer.on(CH.theme.push, listener)
      return () => {
        ipcRenderer.removeListener(CH.theme.push, listener)
      }
    }
  }
}
