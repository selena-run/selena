// `project` namespace factory for window.api. Returns SelenaApi['project'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createProjectApi(): SelenaApi['project'] {
  return {
    list: () => ipcRenderer.invoke(CH.project.list),
    create: (name, dir, harnessId) => ipcRenderer.invoke(CH.project.create, name, dir, harnessId),
    openFolder: (harnessId) => ipcRenderer.invoke(CH.project.openFolder, harnessId),
    setCurrent: (id) => ipcRenderer.invoke(CH.project.setCurrent, id),
    rename: (id, name) => ipcRenderer.invoke(CH.project.rename, id, name),
    reorder: (ids) => ipcRenderer.invoke(CH.project.reorder, [...ids]),
    close: (id) => ipcRenderer.invoke(CH.project.close, id),
    remove: (id) => ipcRenderer.invoke(CH.project.remove, id),
    setEngine: (id, pick) => ipcRenderer.invoke(CH.project.setEngine, id, pick),
    setLayer: (id, layer) => ipcRenderer.invoke(CH.project.setLayer, id, layer),
    // 通知,没有回值 —— 用 `send` 而不是 `invoke`:调用点在一个 effect 里,每次标签条一变
    // 就发一次,没有人等它的结果。
    setOpen: (ids) => ipcRenderer.send(CH.project.setOpen, [...ids]),
    // 同上,fire-and-forget:打字心跳没人等回值,也不该让一次 invoke 的往返挂在键盘事件上。
    noteTyping: (projectId) => ipcRenderer.send(CH.project.typing, projectId)
  }
}
