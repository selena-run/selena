// ─────────────────────────────────────────────────────────────────────────────
// 「git 那一层直接摸盘的地方」在哪台机器上做 —— MAIN PROCESS ONLY.   (§8.2 / H7)
// ─────────────────────────────────────────────────────────────────────────────
//
// `run()` 那条咽喉已经在 git-run.ts 里分流了(远程项目的命令跑进 VM)。但 git 这一层还有一批
// **绕过 run() 直接 readFileSync / writeFileAtomic / readdirSync** 的地方,它们摸的是 `.git`
// 里那些"做了一半"的状态文件:
//
//  · `readSequencer` —— rebase-merge / MERGE_HEAD / BISECT_LOG …(十来个 existsSync+read);
//  · `git-rebase-todo` 的读与改写;
//  · `GIT_SEQUENCE_EDITOR` 那个小脚本;
//  · git-ipc 里几个探针(`.git/MERGE_MSG`、`sequencer/` 目录、`COMMIT_EDITMSG` …)。
//
// 这些在远程项目上全都指着**执行节点里的路径**,在这台 mac 上一律 ENOENT。而它们的失效方式
// 是这套东西里最坏的一类:`readSequencer` 读不到不会报错,它会**如实地**回 `{kind:'none'}` ——
// 于是界面说「现在没有正在进行的操作」,而 VM 里那次 rebase 正停在冲突上等人。
//
// 所以这里把它们统一收成一组"在哪台机器上做"的小函数。判据和 git-run 是**同一个**
// {@link gitHostFor}:先看这次操作的仓库根归谁(withRepoDir 挂上的),否则按项目目录前缀匹配。
//
// ⚠️ 已知缺口:判据吃的是**路径**,所以 gitDir 落在**仓库根**之外的那几种布局
//    (linked worktree、submodule、`--separate-git-dir`)在远程项目上会被判成本机 → ENOENT →
//    退化成"没有正在进行的操作"。本机不受影响。§8.2 的已知缺口清单里记了这条。
//    (子目录项目 —— `.git` 在项目目录**上面**但在仓库根里 —— 走 withRepoDir 的通道已经认得;
//    不经 withRepoDir 的那几条(repo-state、hunk 那一摊)仍是这个缺口。)

import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { readSequencer } from './git-sequencer'
import { gitHostFor } from './git-run'
import { loadRemoteFs } from './git-where'
import { writeFileAtomic } from './store-file'
import type { GitSequencer } from '../shared/git-state'

/** 这条路径归哪台远程执行节点管;本机的回 null。 */
function remoteOf(path: string): string | null {
  return gitHostFor(path)
}

/**
 * 仓库正停在哪一种"做了一半"的状态里。
 *
 * ⚠️ 远程走的是 `git.sequencer` **一次往返**,不是把 {@link readSequencer} 里那十来次
 *    existsSync/readFileSync 拆成十来个 RPC —— 后者每次 fs-watch tick 都要过一趟隧道。
 * ⚠️ 隧道没回来时回 `{kind:'none'}` 是**不得已**的降级,和"真的没有正在进行的操作"长得一样。
 *    这一层没法区分,所以调用方(repoState)自己带 `partial` 位去说"这一帧不全"。
 */
export async function sequencerAt(gitDir: string): Promise<GitSequencer> {
  const id = remoteOf(gitDir)
  if (!id) return readSequencer(gitDir)
  const r = await (await loadRemoteFs())(id, { op: 'git.sequencer', gitDir })
  return r ?? { kind: 'none' }
}

/** 读一个 git 自己的状态文件。读不到(不存在 / 送不到)一律 null —— 调用方本来就都当"没有"。 */
export async function gitReadFile(path: string): Promise<string | null> {
  const id = remoteOf(path)
  if (!id) {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  }
  return (await (await loadRemoteFs())(id, { op: 'raw.read', path })) ?? null
}

/** 这个文件在不在。**别拿它当"读得到"用** —— 远程那支读不到和不存在回同一个答案。 */
export async function gitExists(path: string): Promise<boolean> {
  const id = remoteOf(path)
  if (!id) return existsSync(path)
  const st = await (await loadRemoteFs())(id, { op: 'raw.stat', path })
  return st?.exists === true
}

/**
 * 写一个 git 自己的状态文件。回 false = 没写成(调用方必须据此拒绝动作,不能当写成了)。
 *
 * ⚠️ 两边都是**原子写**:本机走 {@link writeFileAtomic},节点那侧的 `raw.write` 同样是
 *    tmp→rename。半截的 `git-rebase-todo` 会让 git 少跑几条提交,而且看起来像正常结束。
 * ⚠️ 刻意**不带 mode**:本机的 `writeFileAtomic` 没有那一格,带上就得在两侧写出不同的行为 ——
 *    而"同一个函数在本机和远程给出不同结果"正是这一整套东西最难查的失效。目前也没人需要它
 *    (seq-editor 那个脚本两边都是当参数喂给解释器,不靠执行位)。
 */
export async function gitWriteFile(path: string, content: string): Promise<boolean> {
  const id = remoteOf(path)
  if (!id) return writeFileAtomic(path, content)
  const r = await (await loadRemoteFs())(id, { op: 'raw.write', path, content })
  return r?.ok === true
}

/** 删一个 git 自己的状态文件(`MERGE_MSG` 之类)。不存在也算成功 —— 调用方要的是"它没了"。 */
export async function gitUnlink(path: string): Promise<boolean> {
  const id = remoteOf(path)
  if (!id) {
    try {
      unlinkSync(path)
      return true
    } catch {
      return false
    }
  }
  const r = await (await loadRemoteFs())(id, { op: 'raw.unlink', path })
  return r?.ok === true
}

/** 列一个 `.git` 下的目录。读不到回空数组(调用方一律当"这个中间态不在")。 */
export async function gitReaddir(path: string): Promise<string[]> {
  const id = remoteOf(path)
  if (!id) {
    try {
      return readdirSync(path)
    } catch {
      return []
    }
  }
  return (await (await loadRemoteFs())(id, { op: 'raw.readdir', path })) ?? []
}
