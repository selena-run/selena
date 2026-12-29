// `fs` namespace factory for window.api. Returns SelenaApi['fs'].

import { ipcRenderer } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createFsApi(): SelenaApi['fs'] {
  return {
    list: (path, projectId) => ipcRenderer.invoke(CH.fs.list, path, projectId),
    read: (path, projectId) => ipcRenderer.invoke(CH.fs.read, path, projectId),
    write: (path, content, expectMtime, projectId) =>
      ipcRenderer.invoke(CH.fs.write, path, content, expectMtime, projectId),
    search: (query, flags, projectId) => ipcRenderer.invoke(CH.fs.search, query, flags, projectId),
    findDirs: (query, projectId, limit) => ipcRenderer.invoke(CH.fs.findDirs, query, projectId, limit),
    findFiles: (query, projectId, limit) => ipcRenderer.invoke(CH.fs.findFiles, query, projectId, limit),
    homeDir: (projectId) => ipcRenderer.invoke(CH.fs.homeDir, projectId),
    listAllFiles: (projectId) => ipcRenderer.invoke(CH.fs.listAllFiles, projectId),
    indexStatus: (projectId) => ipcRenderer.invoke(CH.fs.indexStatus, projectId),
    create: (path, isDir, projectId) => ipcRenderer.invoke(CH.fs.create, path, isDir, projectId),
    rename: (from, to, projectId) => ipcRenderer.invoke(CH.fs.rename, from, to, projectId),
    copy: (from, toDir, projectId) => ipcRenderer.invoke(CH.fs.copy, from, toDir, projectId),
    trash: (path, projectId) => ipcRenderer.invoke(CH.fs.trash, path, projectId),
    reveal: (path, projectId) => ipcRenderer.invoke(CH.fs.reveal, path, projectId),
    openInApp: (path, projectId): void => {
      ipcRenderer.send(CH.fs.openInApp, path, projectId)
    },
    readImage: (path, projectId) => ipcRenderer.invoke(CH.fs.readImage, path, projectId),
    fetchRemoteImage: (url) => ipcRenderer.invoke(CH.fs.fetchRemoteImage, url),
    previewUrl: (path, projectId) => ipcRenderer.invoke(CH.fs.previewUrl, path, projectId),
    watch: (projectId): void => {
      ipcRenderer.send(CH.fs.watch, projectId)
    },
    unwatch: (projectId): void => {
      ipcRenderer.send(CH.fs.unwatch, projectId)
    },
    onChanged: (callback: (projectId: string) => void): (() => void) => {
      const listener = (_e: unknown, projectId: unknown): void => callback(typeof projectId === 'string' ? projectId : '')
      ipcRenderer.on(CH.fs.changed, listener)
      return () => {
        ipcRenderer.removeListener(CH.fs.changed, listener)
      }
    }
  }
}
