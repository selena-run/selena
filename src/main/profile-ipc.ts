// IPC —— 设置→使用→个人。见 profile.ts。

import { ipcMain } from 'electron'
import { CH } from '../shared/api/channels'
import { getProfile, setProfile } from './profile'

export function registerProfileHandlers(): void {
  ipcMain.handle(CH.profile.get, () => getProfile())
  ipcMain.handle(CH.profile.set, (_e, p: unknown) => setProfile(p))
}
