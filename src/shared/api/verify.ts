// Bridge contract fragment: the `verify` namespace of window.api. See ./index.ts.

import type { FsEntry, FsImage, FsReadResult } from '../fs'
import type { VerifyState } from '../verify'

/**
 * 只读访问一个项目的**验证镜像**(宿主执行把代码同步过去的那份,`~/workspace/<项目>-verify`)。
 *
 * 和 {@link FsApi} 的关系:同一套 `fs-core` 逻辑、不同的根。之所以单开一个命名空间而不是给
 * `fs.*` 加一个 scope 参数 —— **这里刻意一个写方法都没有**。只读因此是结构性的,不靠在
 * `write`/`create`/`rename`/`copy`/`trash` 那 5 个 handler 里各记得补一道闸。
 *
 * ⚠️ 镜像是 `rsync -az --delete` 的下游:在那儿改东西,下一次 `sync:refresh` 就没了。
 *    所以它**不该**可编辑,也不该进 Git 面板 —— 给写能力是误导。
 *
 * ⚠️ 所有 `path` 都是**相对镜像根**的。绝对路径主进程一律拒(否则这个面板会变成整台 mac
 *    的读取器,见 main/verify-ipc.ts 文件头)。
 */
export interface VerifyApi {
  /** 这个项目有没有镜像、镜像在哪、跑过没有。面板据它区分"没有这回事"和"还没跑过"。 */
  state: (projectId?: string) => Promise<VerifyState>
  /** 在镜像里模糊搜文件名(同 `fs.findFiles`,另一个根)。正文里提到的文件名只在镜像里
   *  存在时,靠它才找得到——见 renderer/App.tsx 的 `openFileMentionAt`。 */
  findFiles: (query: string, projectId?: string, limit?: number) => Promise<string[]>
  /** 列一个目录(相对镜像根;'.' = 镜像根本身)。忽略规则同项目树。 */
  list: (path: string, projectId?: string) => Promise<FsEntry[]>
  /** 读一个文件。越界/不存在回 null;太大或二进制回 `truncated`。 */
  read: (path: string, projectId?: string) => Promise<FsReadResult | null>
  /** 图片转 base64(截图是这一档的主要用途)。 */
  readImage: (path: string, projectId?: string) => Promise<FsImage | null>
  /** html / pdf / 音视频的预览票。同 `fs.previewUrl`:这个调用同时是**授权**动作。 */
  previewUrl: (path: string, projectId?: string) => Promise<string | null>
}
