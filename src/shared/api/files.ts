// Bridge contract fragment: the `files` namespace of window.api. See ./index.ts.

import type { PickedFile } from '../fs'

/**
 * Arbitrary-file access — 系统对话框选的(composer「从电脑上传」)**和**拖进输入框的。
 * Distinct from the `fs` namespace, which is confined to the current project — these
 * files may live ANYWHERE. The main process reads them and returns self-contained
 * payloads (see {@link PickedFile}); absolute paths never reach the renderer.
 */
export interface FilesApi {
  /** Open the OS file dialog (multi-select). Resolves the picked files (empty if canceled).
   *  `projectId` 只影响归类:落在那个项目里的文件回 `project-file`(按相对路径引用)。 */
  pick: (projectId?: string) => Promise<PickedFile[]>
  /**
   * 读一批**绝对路径**(拖进输入框的那些,路径由 {@link FilesApi.pathFor} 取得),
   * 分类同 `pick`。一次最多 20 个,只读,不写不删。
   */
  read: (paths: string[], projectId?: string) => Promise<PickedFile[]>
  /**
   * 一个拖放/粘贴来的 `File` 在磁盘上的绝对路径,没有(从网页里拖的、JS 造的)就是 ''。
   * 只有 preload 问得出来 —— 沙箱渲染层的 File 对象自 Electron 32 起不带 `path`。
   */
  pathFor: (file: File) => string
}
