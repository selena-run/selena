// 界面 ↔ 主进程之间的一条通道:问什么、回什么。
import type { BufferReq, BufferRes, Section } from './buffer'
import type { FsOp, GitOut, RunOpts } from './cx'

/** `at`:换一个仓库看(子模块 / 别的 worktree / 刚 clone 出来的);不给就是项目所在的仓库。 */
export type MagitAsk =
  | { k: 'where' }
  | { k: 'read'; argv: string[]; stdin?: string; okCodes?: number[] }
  | { k: 'file'; path: string }
  | { k: 'list'; path: string }
  | { k: 'buffer'; req: BufferReq }
  /** refs 里展开一个分支:它比 focus 多哪些提交。 */
  | { k: 'cherries'; focus: string; ref: string }
  /** 进程屏里按 k:结束那条还在跑的 git。 */
  | { k: 'kill'; id: string }
  | { k: 'run'; argv: string[]; o: RunOpts }
  | { k: 'edit'; id: string; text: string | null }
  | { k: 'edits' }
  | { k: 'fs'; op: FsOp }

/** git 停下来等人写东西:提交说明、变基清单、标签说明 …… 写完用 `edit` 交回去(null = 放弃)。 */
export interface EditAsk {
  id: string
  /** 文件名,如 COMMIT_EDITMSG / git-rebase-todo。 */
  name: string
  text: string
  argv: string[]
}
export type RunRes = { done: GitOut } | { edit: EditAsk }

export interface MagitReply {
  /** `none`:项目目录还不是仓库,`root` 是那个目录。 */
  where: { root: string; prefix: string; none?: true } | null
  read: string | null
  file: string | null
  list: string[]
  buffer: BufferRes
  cherries: Section['b']
  kill: boolean
  run: RunRes
  edit: RunRes
  edits: EditAsk[]
  fs: { ok: boolean; out?: string; error?: string }
}
