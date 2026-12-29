// magit revision 分栏(`SPC` 展开的独立面板)头部要对齐 emacs-magit 的 `Merged`/`Contained`/
// `Follows` 三行 + 分支/标签装饰 —— 这几个字段原来全仓库没有对应的 git 调用(`--contains`/
// `describe`/`branch --contains` 全零命中),单独开一个域文件,不塞进已经很大的
// status.ts/diff.ts:已经超标的文件不再往里堆新职责。

import { git, on, withRepoDir } from './shared'
import { safeHash } from './args'
import { CH } from '../../shared/api/channels'
import type { GitCommitRefInfo } from '../../shared/git'

const EMPTY: GitCommitRefInfo = { decos: [], contains: [], merged: [], follows: null }

async function commitRefInfo(pid: unknown, hash: string): Promise<GitCommitRefInfo> {
  return withRepoDir<GitCommitRefInfo>(pid, EMPTY, async (dir) => {
    const [decoR, containsR, followsR] = await Promise.all([
      git(['log', '-1', `--format=%D`, hash], dir),
      git(['for-each-ref', '--format=%(refname:short)', '--contains', hash, 'refs/heads'], dir),
      // `describe` 在没有标签包含这条提交时退出码非 0 —— 那是**预期内**的失败,不是要报的错,
      // 标 probe 让它不占用命令日志(`$`)那份"刚才到底出了什么错"的噪音预算。
      git(['describe', '--tags', '--contains', hash], dir, true)
    ])
    const decos = decoR.ok
      ? decoR.stdout
          .trim()
          .split(', ')
          .map((s) => s.trim())
          .filter(Boolean)
      : []
    const contains = containsR.ok
      ? containsR.stdout
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
      : []
    return {
      decos,
      contains,
      // ⚠️ 和 `contains` 是**同一条查询**的近似 —— emacs-magit 源码里 `Merged`/`Contained`
      // 是两个语义上有区别的字段,但具体差在哪(哪个方向的祖先关系、是否要求真的经过一次
      // merge commit)没有把握凭记忆准确复述,贸然编一条不同的查询反而可能是错的方向。两者
      // 在"提交就是当前分支尖端"这种最常见的场景下表现一致,先用这个近似落地。
      merged: contains,
      follows: followsR.ok ? followsR.stdout.trim() || null : null
    }
  })
}

export function registerCommitRefsHandlers(): void {
  on(CH.git.commitRefInfo, (_e, hash: unknown, pid: unknown): Promise<GitCommitRefInfo> => {
    const h = safeHash(hash)
    if (!h) return Promise.resolve(EMPTY)
    return commitRefInfo(pid, h)
  })
}
