// ─────────────────────────────────────────────────────────────────────────────
// Git helpers — MAIN PROCESS ONLY.  (S5 file diff + 代码库管理 source-control panel)
// ─────────────────────────────────────────────────────────────────────────────
//
// Uses the system `git` via execFile (args array — NEVER a shell string, so a path
// can't inject). Reads (status / log / show) are free-running; WRITES exist only as
// explicit user actions from the panel (commit-all, checkout, create/delete branch,
// discard file). Works when the current project is a git repo whose root is the project
// dir; managed projects usually aren't repos → isRepo:false everywhere.
//
// ⚠️ **联网的只有 fetch / pull / push 这几条,它们的真风险是凭据交互会挂住 handler** ——
// 一个等在密码提示符上的 git 会让面板永久转圈,
// 而用户看到的只是"点了没反应"。所以联网那几条一律经 {@link netEnv}:关掉所有交互式提示、
// 给 ssh 加 BatchMode,再压一道墙钟超时 ⇒ **要么成、要么立刻带着原因失败,永不挂着**。
//
// P3-5(见 设计文档,2026-09-06):这个文件原本 4153 行,
// 91 条 `git:*` 通道 + `git:proc-list` 那 1 条例外全挤在一起。现在按域拆成了 `git-ipc/` 下的
// 12 个文件(staging / branch / tag-ref / status / diff / remote / patch-notes /
// worktree-submodule / stash / commit / sequence / bisect-clone-config),两个基础文件
// (shared.ts 收「2 个以上域用到」的运行时原语,args.ts 收全部入参校验器)。这个文件现在只做
// 一件事:把 12 个 `registerXxxHandlers()` 都喊一遍,再原样保留 `git:proc-list` 那条不走
// `on()` 的例外。纯结构改造,零行为变化 —— 逐条通道的实现细节见各自的域文件。

import { ipcMain } from 'electron'
import { listGitProc } from './git-proc-log'
import type { GitProcPage } from '../shared/git-proc'
import { registerStagingHandlers } from './git-ipc/staging'
import { registerBranchHandlers } from './git-ipc/branch'
import { registerTagRefHandlers } from './git-ipc/tag-ref'
import { registerStatusHandlers } from './git-ipc/status'
import { registerDiffHandlers } from './git-ipc/diff'
import { registerCommitRefsHandlers } from './git-ipc/commit-refs'
import { registerRemoteHandlers } from './git-ipc/remote'
import { registerPatchNotesHandlers } from './git-ipc/patch-notes'
import { registerWorktreeSubmoduleHandlers } from './git-ipc/worktree-submodule'
import { registerStashHandlers } from './git-ipc/stash'
import { registerCommitHandlers } from './git-ipc/commit'
import { registerSequenceHandlers } from './git-ipc/sequence'
import { registerBisectCloneConfigHandlers } from './git-ipc/bisect-clone-config'
import { registerMagitHandlers } from './magit/ipc'
import { CH } from '../shared/api/channels'

export { gitEnv, netEnv } from './git-run'
export { classifyLocal, classifyNet } from './git-classify'

/** Register git:* IPC handlers. Called once from registerIpcHandlers().
 *  Every channel takes the project id LAST (see dirForRequest): with resident editor
 *  panes for several projects, "the current project" is not the same thing as "the
 *  project this panel is showing", and a write must never guess. */
export function registerGitHandlers(): void {
  registerStagingHandlers()
  registerBranchHandlers()
  registerTagRefHandlers()
  registerStatusHandlers()
  registerDiffHandlers()
  registerCommitRefsHandlers()
  registerRemoteHandlers()
  registerPatchNotesHandlers()
  registerWorktreeSubmoduleHandlers()
  registerStashHandlers()
  registerCommitHandlers()
  registerSequenceHandlers()
  registerBisectCloneConfigHandlers()
  registerMagitHandlers()

  // ── magit 的 `$`:真正跑过的每一条 git ────────────────────────────────────
  //
  // **拉,不推。** 这个面板平时是关着的,而 git 命令跟着 fs-watch tick 走(每秒几十条)——
  // 为一个关着的界面在每次 tick 上给 N 个窗口做 IPC 广播是纯浪费。界面打开时自己轮询,
  // 带上 `since` 增量取。这是 log-bus 已经验证过的模式。
  //
  // ⚠️ 它**不经过 `on()`**:这一条不跑任何 git,包一层操作上下文只会让 `$` 里多出一条
  // "查看 $ 面板"的空记录。这是唯一的例外,所以在这儿写清楚。
  ipcMain.handle(CH.git.procList, (_event, opts: unknown): GitProcPage => {
    const o = (opts ?? {}) as Record<string, unknown>
    return listGitProc({
      since: typeof o['since'] === 'number' ? o['since'] : undefined,
      limit: typeof o['limit'] === 'number' ? o['limit'] : undefined,
      projectId: typeof o['projectId'] === 'string' ? o['projectId'] : undefined
    })
  })
}
