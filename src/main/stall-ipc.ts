// IPC —— 设置→诊断→卡顿监测 的唯一数据来源。见 stall-watchdog.ts / stall-store.ts 文件头。

import { ipcMain, shell } from 'electron'
import { join } from 'node:path'
import { CH } from '../shared/api/channels'
import type { StallEvent as PublicStallEvent, StallRun } from '../shared/api/stall'
import { clearStallEvents, diagDir, isStallEnabled, listStallEvents, setStallEnabled } from './stall-store'
import { startStallWatchdog, stopStallWatchdog } from './stall-watchdog'
import { analyzeCpuProfile } from './stall-analyze'

function toPublic(ev: ReturnType<typeof listStallEvents>[number]): PublicStallEvent {
  // 刻意不转发 `files`:盘上的文件名不该出现在渲染层,要打开走 CH.stall.reveal。
  return { id: ev.id, at: ev.at, stallMs: ev.stallMs, cause: ev.cause, busyMs: ev.busyMs, load1: ev.load1, cpus: ev.cpus }
}

export function registerStallHandlers(): void {
  ipcMain.handle(CH.stall.getEnabled, () => isStallEnabled())

  ipcMain.handle(CH.stall.setEnabled, (_e, on: unknown) => {
    const v = on === true
    setStallEnabled(v)
    if (v) startStallWatchdog()
    else stopStallWatchdog()
  })

  ipcMain.handle(CH.stall.list, () => listStallEvents().map(toPublic))

  ipcMain.handle(CH.stall.analyze, (_e, id: unknown): StallRun[] => {
    if (typeof id !== 'string') return []
    const ev = listStallEvents().find((e) => e.id === id)
    const f = ev?.files[0]
    if (!f) return []
    try {
      return analyzeCpuProfile(join(diagDir(), f))
    } catch {
      return []
    }
  })

  ipcMain.handle(CH.stall.reveal, (_e, id: unknown) => {
    if (typeof id !== 'string') return
    const ev = listStallEvents().find((e) => e.id === id)
    const f = ev?.files[0]
    if (f) shell.showItemInFolder(join(diagDir(), f))
  })

  ipcMain.handle(CH.stall.clear, () => clearStallEvents())
}
