// Task-manager IPC handlers. Main owns the sidecar + engine; the renderer sends only
// ids/patches (all untrusted → coerced in tasks.ts). Thin — no shared session state.

import { ipcMain } from 'electron'
import {
  addTask,
  addTasks,
  discardTasks,
  updateTasks,
  clockIn,
  clockOut,
  completeTask,
  emptyTrash,
  getSnapshot,
  importTasks,
  removeTask,
  removeTaskPermanently,
  restoreTask,
  setTaskState,
  setWorkflow,
  updateTask
} from './tasks'
import { CH } from '../shared/api/channels'
import { getSchedPrefs, initTaskSchedPrefs, noteProjectForTitle, setSchedPrefs } from './task-sched-prefs'
import { planDraft } from './task-plan'
import { decideProjectGuesses, projectGuesses } from './task-project-guess'
import { initHolidays } from './holidays'
import { broadcast as fanout } from './fanout'

export function registerTasksHandlers(): void {
  // 同名会议继承项目的同步钩子(见 task-sched-prefs.ts)。挂在这里是因为它和这批 handler 同生命周期。
  initTaskSchedPrefs()
  // 法定节假日表:同步读盘(主进程里的 worktime / AI 排期从这一刻起就按它判),联网刷新延后。
  const holidays = initHolidays((snap) => fanout(CH.tasks.workcalChanged, snap))
  ipcMain.handle(CH.tasks.workcal, () => holidays.snapshot())
  ipcMain.handle(CH.tasks.workcalEnsureYear, (_e, year: unknown) => holidays.ensureYear(year))
  ipcMain.handle(CH.tasks.workcalRefresh, () => holidays.refresh([new Date().getFullYear(), new Date().getFullYear() + 1]))
  ipcMain.handle(CH.tasks.workcalSetOverride, (_e, date: unknown, value: unknown) => holidays.setOverride(date, value))
  ipcMain.handle(CH.tasks.list, () => getSnapshot())
  ipcMain.handle(CH.tasks.add, (_e, input: unknown) => addTask(input))
  ipcMain.handle(CH.tasks.update, (_e, id: unknown, patch: unknown) => {
    const t = updateTask(id, patch)
    // 人改了一场会的标签 → 记同名继承(见 noteProjectForTitle 的注释:只认这个入口)。
    if (t && patch && typeof patch === 'object' && 'userTags' in patch) noteProjectForTitle(t)
    return t
  })
  ipcMain.handle(CH.tasks.addMany, (_e, inputs: unknown) => addTasks(inputs))
  ipcMain.handle(CH.tasks.updateMany, (_e, items: unknown) => updateTasks(items))
  ipcMain.handle(CH.tasks.discardMany, (_e, ids: unknown) => discardTasks(ids))
  ipcMain.handle(CH.tasks.schedPrefs, () => getSchedPrefs())
  ipcMain.handle(CH.tasks.setSchedPrefs, (_e, input: unknown) => setSchedPrefs(input))
  ipcMain.handle(CH.tasks.planDraft, (_e, req: unknown) => planDraft(req))
  ipcMain.handle(CH.tasks.projectGuesses, () => projectGuesses())
  ipcMain.handle(CH.tasks.decideProjectGuesses, (_e, items: unknown) => decideProjectGuesses(items))
  ipcMain.handle(CH.tasks.remove, (_e, id: unknown) => removeTask(id))
  ipcMain.handle(CH.tasks.restore, (_e, id: unknown) => restoreTask(id))
  ipcMain.handle(CH.tasks.removePermanent, (_e, id: unknown) => removeTaskPermanently(id))
  ipcMain.handle(CH.tasks.emptyTrash, () => emptyTrash())
  ipcMain.handle(CH.tasks.complete, (_e, id: unknown) => completeTask(id))
  ipcMain.handle(CH.tasks.setState, (_e, id: unknown, state: unknown) => setTaskState(id, state))
  ipcMain.handle(CH.tasks.clockIn, (_e, id: unknown) => clockIn(id))
  ipcMain.handle(CH.tasks.clockOut, (_e, id: unknown) => clockOut(id))
  ipcMain.handle(CH.tasks.setWorkflow, (_e, input: unknown) => setWorkflow(input))
  ipcMain.handle(CH.tasks.import, (_e, batch: unknown) => importTasks(batch))
}
