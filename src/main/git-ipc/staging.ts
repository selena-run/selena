// P3-5(见 设计文档)拆出来的一个域:暂存区(已暂存/未暂存)。

import { git, gitWrite, withRepoDir, opResult, NOT_REPO, BAD_INPUT, on } from './shared'
import { safeRelPath } from './args'
import type { GitOpResult } from '../../shared/git'
import { CH } from '../../shared/api/channels'

// ── Staging area(已暂存/未暂存两区)──────────────────────────────────────────

async function stageFile(relPath: unknown, pid: unknown): Promise<GitOpResult> {
  const p = safeRelPath(relPath)
  if (!p) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // `add` also records deletions of tracked files (modern git default).
    return opResult(await gitWrite(['add', '--', p], dir))
  })
}

/** Unstage the given paths, or everything with ['.']. Works on an unborn HEAD too
 *  (`reset HEAD` has no commit to reset to → fall back to `rm --cached`).
 *
 *  ⚠️ `'.'` 是相对 cwd 的 pathspec,而 cwd 是仓库根(见 withRepoDir)—— 所以「全部取消暂存」
 *  真的是全部,和 stageAll 的 `add -A`(本来就是全仓库)对称。cwd 曾经是项目目录:子目录项目里
 *  「全部暂存」能把仓库根上的文件加进去,「全部取消暂存」却够不着它们。 */
async function unstagePaths(paths: string[], pid: unknown): Promise<GitOpResult> {
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const head = await git(['rev-parse', '--verify', '-q', 'HEAD'], dir)
    if (head.ok) return opResult(await gitWrite(['reset', '-q', 'HEAD', '--', ...paths], dir))
    return opResult(await gitWrite(['rm', '--cached', '-q', '-r', '--', ...paths], dir))
  })
}

async function unstageFile(relPath: unknown, fromPath: unknown, pid: unknown): Promise<GitOpResult> {
  const p = safeRelPath(relPath)
  if (!p) return BAD_INPUT
  const op = fromPath === undefined ? null : safeRelPath(fromPath)
  if (fromPath !== undefined && !op) return BAD_INPUT
  // A staged rename unstages BOTH sides (new + old path).
  return unstagePaths(op ? [p, op] : [p], pid)
}

async function stageAll(pid: unknown): Promise<GitOpResult> {
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    return opResult(await gitWrite(['add', '-A'], dir))
  })
}

export function registerStagingHandlers(): void {
  on(CH.git.stage, (_event, path: unknown, pid: unknown): Promise<GitOpResult> => stageFile(path, pid))
  on(CH.git.unstage, (_event, path: unknown, fromPath: unknown, pid: unknown): Promise<GitOpResult> =>
    unstageFile(path, typeof fromPath === 'string' ? fromPath : undefined, pid)
  )
  on(CH.git.stageAll, (_event, pid: unknown): Promise<GitOpResult> => stageAll(pid))
  on(CH.git.unstageAll, (_event, pid: unknown): Promise<GitOpResult> => unstagePaths(['.'], pid))
}
