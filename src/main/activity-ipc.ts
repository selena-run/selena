// 活动对账卡的 IPC。所有入参都是 UNTRUSTED,在 activity-reconcile 里校验。

import { ipcMain } from 'electron'
import { CH } from '../shared/api/channels'
import { applyDecisions, buildCard, editClock, pendingDays, timelineForDay, undoLedger } from './activity-reconcile'

export function registerActivityHandlers(): void {
  ipcMain.handle(CH.activity.pending, () => pendingDays())
  ipcMain.handle(CH.activity.reconcile, (_e, day: unknown) => buildCard(typeof day === 'string' ? day : ''))
  ipcMain.handle(CH.activity.timeline, (_e, day: unknown) => timelineForDay(typeof day === 'string' ? day : ''))
  ipcMain.handle(CH.activity.apply, (_e, day: unknown, decisions: unknown) => applyDecisions(typeof day === 'string' ? day : '', decisions))
  ipcMain.handle(CH.activity.undo, (_e, u: unknown) => undoLedger(u))
  ipcMain.handle(CH.activity.editClock, (_e, edit: unknown) => editClock(edit))
}
