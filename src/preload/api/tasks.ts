// `tasks` namespace factory for window.api. Returns SelenaApi['tasks'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { TaskEvent } from '../../shared/tasks'
import type { TaskSchedPrefs } from '../../shared/task-sched'
import type { ProjectGuess } from '../../shared/task-project-guess'
import type { WorkcalSnapshot } from '../../shared/workcal'
import type { SelenaApi } from '../../shared/api'
import { isTaskEvent } from '../guards'
import { CH } from '../../shared/api/channels'

export function createTasksApi(): SelenaApi['tasks'] {
  return {
    list: () => ipcRenderer.invoke(CH.tasks.list),
    add: (input) => ipcRenderer.invoke(CH.tasks.add, input),
    update: (id, patch) => ipcRenderer.invoke(CH.tasks.update, id, patch),
    remove: (id) => ipcRenderer.invoke(CH.tasks.remove, id),
    restore: (id) => ipcRenderer.invoke(CH.tasks.restore, id),
    removePermanent: (id) => ipcRenderer.invoke(CH.tasks.removePermanent, id),
    emptyTrash: () => ipcRenderer.invoke(CH.tasks.emptyTrash),
    complete: (id) => ipcRenderer.invoke(CH.tasks.complete, id),
    setState: (id, state) => ipcRenderer.invoke(CH.tasks.setState, id, state),
    clockIn: (taskId) => ipcRenderer.invoke(CH.tasks.clockIn, taskId),
    clockOut: (taskId) => ipcRenderer.invoke(CH.tasks.clockOut, taskId),
    setWorkflow: (workflow) => ipcRenderer.invoke(CH.tasks.setWorkflow, workflow),
    import: (batch) => ipcRenderer.invoke(CH.tasks.import, batch),
    addMany: (inputs) => ipcRenderer.invoke(CH.tasks.addMany, inputs),
    updateMany: (items) => ipcRenderer.invoke(CH.tasks.updateMany, items),
    discardMany: (ids) => ipcRenderer.invoke(CH.tasks.discardMany, ids),
    schedPrefs: () => ipcRenderer.invoke(CH.tasks.schedPrefs),
    setSchedPrefs: (prefs) => ipcRenderer.invoke(CH.tasks.setSchedPrefs, prefs),
    planDraft: (req) => ipcRenderer.invoke(CH.tasks.planDraft, req),
    projectGuesses: () => ipcRenderer.invoke(CH.tasks.projectGuesses),
    decideProjectGuesses: (items) => ipcRenderer.invoke(CH.tasks.decideProjectGuesses, items),
    onProjectGuesses: (callback) => {
      const listener = (_event: IpcRendererEvent, value: unknown): void => {
        if (value && typeof value === 'object' && !Array.isArray(value)) callback(value as Record<string, ProjectGuess>)
      }
      ipcRenderer.on(CH.tasks.projectGuessesChanged, listener)
      return () => {
        ipcRenderer.removeListener(CH.tasks.projectGuessesChanged, listener)
      }
    },
    onSchedPrefs: (callback) => {
      const listener = (_event: IpcRendererEvent, value: unknown): void => {
        if (value && typeof value === 'object') callback(value as TaskSchedPrefs)
      }
      ipcRenderer.on(CH.tasks.schedPrefsChanged, listener)
      return () => {
        ipcRenderer.removeListener(CH.tasks.schedPrefsChanged, listener)
      }
    },
    workcal: () => ipcRenderer.invoke(CH.tasks.workcal),
    workcalEnsureYear: (year) => ipcRenderer.invoke(CH.tasks.workcalEnsureYear, year),
    workcalRefresh: () => ipcRenderer.invoke(CH.tasks.workcalRefresh),
    workcalSetOverride: (date, value) => ipcRenderer.invoke(CH.tasks.workcalSetOverride, date, value),
    onWorkcal: (callback) => {
      const listener = (_event: IpcRendererEvent, value: unknown): void => {
        if (value && typeof value === 'object' && Array.isArray((value as WorkcalSnapshot).years)) callback(value as WorkcalSnapshot)
      }
      ipcRenderer.on(CH.tasks.workcalChanged, listener)
      return () => {
        ipcRenderer.removeListener(CH.tasks.workcalChanged, listener)
      }
    },

    /** Subscribe to task events pushed from main. The raw Electron event is stripped and
     *  malformed payloads dropped before the page callback runs. Returns unsubscribe. */
    onChange: (callback: (event: TaskEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, value: unknown): void => {
        if (isTaskEvent(value)) callback(value)
      }
      ipcRenderer.on(CH.tasks.event, listener)
      return () => {
        ipcRenderer.removeListener(CH.tasks.event, listener)
      }
    }
  }
}
