// Factory for `window.api.logs` — 运行日志(设置→日志)。只读 + 一个清空。

import { ipcRenderer } from 'electron'
import type { LogsApi } from '../../shared/api/logs'
import { CH } from '../../shared/api/channels'

export function createLogsApi(): LogsApi {
  return {
    list: (opts) => ipcRenderer.invoke(CH.logs.list, opts ?? {}),
    clear: () => ipcRenderer.invoke(CH.logs.clear),
    path: () => ipcRenderer.invoke(CH.logs.path),
    reveal: () => ipcRenderer.invoke(CH.logs.reveal)
  }
}
