// `files` namespace factory for window.api. Returns SelenaApi['files'].

import { ipcRenderer, webUtils } from 'electron'
import type { SelenaApi } from '../../shared/api'
import { CH } from '../../shared/api/channels'

export function createFilesApi(): SelenaApi['files'] {
  return {
    pick: (projectId) => ipcRenderer.invoke(CH.files.pick, projectId),
    read: (paths, projectId) => ipcRenderer.invoke(CH.files.read, paths, projectId),
    // ⚠️ `File.path` 在 Electron 32 里被移除了 —— 沙箱渲染层拿到的 File 对象**没有**路径,
    //    只有 preload 里的 `webUtils.getPathForFile` 问得出来。所以「拖进来的文件在磁盘哪儿」
    //    这件事必须在这一层完成:渲染层只是把 File 递过来。
    //    从网页里拖出来的 File(不落盘)按文档回 '';传进来不是 File 时它会抛,包住回 ''
    //    —— 那种情形下由调用方走"只收图片"的兜底(见 file-intake.ts)。
    pathFor: (file) => {
      try {
        return webUtils.getPathForFile(file)
      } catch {
        return ''
      }
    }
  }
}
