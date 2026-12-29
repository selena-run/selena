// `preview` namespace factory for window.api. Returns SelenaApi['preview'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { PreviewError, PreviewFindResult } from '../../shared/agent'
import type { SelenaApi } from '../../shared/api'
import type { PreviewPopupOpened } from '../../shared/api/preview'
import { CH } from '../../shared/api/channels'

export function createPreviewApi(): SelenaApi['preview'] {
  return {
    sync: (viewId, rect, visible): void => {
      ipcRenderer.send(CH.preview.sync, viewId, rect, visible)
    },
    close: (viewId): void => {
      ipcRenderer.send(CH.preview.close, viewId)
    },
    capture: (viewId) => ipcRenderer.invoke(CH.preview.capture, viewId),
    loadLatest: (viewId, projectId) => ipcRenderer.invoke(CH.preview.loadLatest, viewId, projectId),
    listHtml: (projectId, limit) => ipcRenderer.invoke(CH.preview.listHtml, projectId, limit),
    listPorts: (projectId) => ipcRenderer.invoke(CH.preview.listPorts, projectId),
    loadFile: (viewId, filePath, projectId) => ipcRenderer.invoke(CH.preview.loadFile, viewId, filePath, projectId),
    openUrl: (viewId, url, projectId, retries, keysToPage): void => {
      ipcRenderer.send(CH.preview.openUrl, viewId, url, projectId, retries, keysToPage)
    },
    reload: (viewId): void => {
      ipcRenderer.send(CH.preview.reload, viewId)
    },
    find: (viewId, query, forward): void => {
      ipcRenderer.send(CH.preview.find, viewId, query, forward !== false)
    },
    findStop: (viewId): void => {
      ipcRenderer.send(CH.preview.findStop, viewId)
    },
    onFound: (callback: (r: PreviewFindResult) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, raw: unknown): void => {
        // 逐字段验(同 onError 的理由):`matches` / `ordinal` 直接进查找栏上那个 `3/17`,
        // 一个 undefined 画出来就是「NaN/NaN」,而那看起来像功能坏了,不像 IPC 脏了。
        const r = raw as Partial<PreviewFindResult> | null
        if (
          r &&
          typeof r === 'object' &&
          typeof r.viewId === 'string' &&
          typeof r.matches === 'number' &&
          typeof r.ordinal === 'number'
        ) {
          callback(r as PreviewFindResult)
        }
      }
      ipcRenderer.on(CH.preview.found, listener)
      return () => {
        ipcRenderer.removeListener(CH.preview.found, listener)
      }
    },
    onError: (callback: (err: PreviewError) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, err: unknown): void => {
        const e = err as Partial<PreviewError> | null
        if (e && typeof e === 'object' && typeof e.viewId === 'string' && typeof e.message === 'string') {
          callback(e as PreviewError)
        }
      }
      ipcRenderer.on(CH.preview.error, listener)
      return () => {
        ipcRenderer.removeListener(CH.preview.error, listener)
      }
    },
    onPopupOpened: (callback: (e: PreviewPopupOpened) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, raw: unknown): void => {
        const e = raw as Partial<PreviewPopupOpened> | null
        if (
          e &&
          typeof e === 'object' &&
          typeof e.openerViewId === 'string' &&
          typeof e.viewId === 'string' &&
          typeof e.url === 'string' &&
          typeof e.background === 'boolean'
        ) {
          callback(e as PreviewPopupOpened)
        }
      }
      ipcRenderer.on(CH.preview.popupOpened, listener)
      return () => {
        ipcRenderer.removeListener(CH.preview.popupOpened, listener)
      }
    },
    onViewGone: (callback: (viewId: string) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, viewId: unknown): void => {
        if (typeof viewId === 'string') callback(viewId)
      }
      ipcRenderer.on(CH.preview.viewGone, listener)
      return () => {
        ipcRenderer.removeListener(CH.preview.viewGone, listener)
      }
    }
  }
}
