// `terminal` namespace factory for window.api. Returns SelenaApi['terminal'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { SelenaApi } from '../../shared/api'
import type { ExitReason } from '../../shared/api/terminal'
import { CH } from '../../shared/api/channels'

export function createTerminalApi(): SelenaApi['terminal'] {
  return {
    start: (termId, cols, rows, command, projectId): void => {
      ipcRenderer.send(CH.terminal.start, termId, cols, rows, command, projectId)
    },
    write: (termId, data): void => {
      ipcRenderer.send(CH.terminal.write, termId, data)
    },
    resize: (termId, cols, rows): void => {
      ipcRenderer.send(CH.terminal.resize, termId, cols, rows)
    },
    kill: (termId): void => {
      ipcRenderer.send(CH.terminal.kill, termId)
    },
    list: (projectId) => ipcRenderer.invoke(CH.terminal.list, projectId),
    replay: (termId) => ipcRenderer.invoke(CH.terminal.replay, termId),
    onData: (callback: (termId: string, data: string) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, termId: unknown, data: unknown): void => {
        if (typeof termId === 'string' && typeof data === 'string') callback(termId, data)
      }
      ipcRenderer.on(CH.terminal.data, listener)
      return () => {
        ipcRenderer.removeListener(CH.terminal.data, listener)
      }
    },
    onExit: (callback: (termId: string, code: number, reason: ExitReason, signal: number) => void): (() => void) => {
      const listener = (
        _e: IpcRendererEvent,
        termId: unknown,
        code: unknown,
        reason: unknown,
        signal: unknown
      ): void => {
        if (typeof termId !== 'string') return
        // 认不出的 reason 兜底成 'signal' 而不是 'exit' —— 兜错方向的代价是把"我停的"
        // 画成"成功了",而反过来只是少一个绿勾。
        const r: ExitReason = reason === 'exit' || reason === 'killed' ? reason : 'signal'
        callback(termId, Number(code) || 0, r, Number(signal) || 0)
      }
      ipcRenderer.on(CH.terminal.exit, listener)
      return () => {
        ipcRenderer.removeListener(CH.terminal.exit, listener)
      }
    }
  }
}
