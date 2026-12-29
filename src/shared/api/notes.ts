// Bridge contract fragment: the `notes` namespace of window.api. See ./index.ts.

import type { FsEntry, FsReadResult } from '../fs'
import type { NotesState } from '../notes'

/**
 * 只读访问一个项目的**记忆**(agent 自己在 harness 家目录下攒的那份笔记:
 * `<harness 家目录>/projects/<slug>/memory/`)。
 *
 * ⚠️ 和 {@link MemoryApi} 不是一回事 —— 那个是 Selena 自己的长期记忆库(`memory.json`,
 *    设置 → 记忆)。两处界面都叫「记忆」,代码里按 `notes` / `memory` 分。整段在 shared/notes.ts。
 *
 * 和 {@link VerifyApi} 同构、同纪律:同一套 `fs-core` 逻辑、另一个根,**一个写方法都没有**。
 * 只读在这儿尤其要是结构性的 —— 那份笔记是她工作时自己在改的东西,界面上多一条写入路径
 * 就多一种"我存的和她正在写的撞车"的失败,而那种撞车不会报错。
 *
 * ⚠️ `name` 是**那个目录里的一个文件名**,不带任何目录分隔符 —— 主进程拒掉一切带 `/`、
 *    带 `..`、或绝对的入参。放松它等于把这个面板变成整台机器的读取器。
 */
export interface NotesApi {
  /** 这个项目有没有记忆、在哪、写过没有。面板据它区分"没有这回事"和"还没写过"。 */
  state: (projectId?: string) => Promise<NotesState>
  /**
   * 列那个目录。**平铺一层**,不递归 —— 记忆是一个文件一条事实(外加索引 `MEMORY.md`),
   * 本来就没有子目录;真冒出来一个也只会被当成一行列出来,点不开。
   */
  list: (projectId?: string) => Promise<FsEntry[]>
  /** 读其中一条。不存在 / 名字不合规回 null。 */
  read: (name: string, projectId?: string) => Promise<FsReadResult | null>
}
