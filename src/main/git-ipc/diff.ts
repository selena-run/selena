// hunk 级别的 diff / 行级暂存这一域(P3-5,见 设计文档)——
// 给行级暂存那套 UI 用:渲染层**只送坐标**(哪个文件、哪一块、哪几行),补丁一律由主进程按
// `main/git-patch.ts` 的规则生成。
//
// ⚠️ 与 status.ts 的「整份文件文本对比」**并存不替代**:那边(`git:file-diff` /
// `git:commit-file-diff`)给的是两侧全文,给经典面板的 Monaco 并排对比用;这边给的是
// hunk/行,两者要的东西恰好互补(见 shared/git-diff 头部那段)。
import { afterWrite, on, readRange } from './shared'
import { safeHash, safeRef, safeRelPath } from './args'
import { dirForRequest } from '../projects'
import {
  applyFromCommit,
  applySelection,
  clampContext,
  commitFullDiff,
  commitHunks,
  fileHunks,
  rangeHunks,
  type ApplyResult
} from '../git-apply'
import { emptyDiff, type GitDiffFile, type GitDiffTune } from '../../shared/git-diff'
import { turnPairCommit } from '../turn-snapshot'
import { CH } from '../../shared/api/channels'

/**
 * `D` 那张菜单送来的 diff 参数 —— **逐字段白名单**,认不出来的值那一格当没给。
 *
 * ⚠️ 这两个值最后会拼进 argv(`--diff-algorithm=<x>`),所以不能"是字符串就放行"。
 *    白名单在这里而不是在 git-apply,是因为 git-apply 的入参已经是**类型正确**的
 *    `GitDiffTune`;边界在这一层,越界的东西不该走到那里去。
 *
 * ⚠️ 认不出来就**整条丢掉**,不是整个请求失败 —— 与 `GitLogOpts` 同一条规矩:一个新版本
 *    渲染层送来的新档次,在旧主进程上应该退化成"没开这个开关",而不是让文件展不开。
 */
function readTune(o: Record<string, unknown>): GitDiffTune {
  const t: GitDiffTune = {}
  const w = o['ignoreWhitespace']
  if (w === 'all' || w === 'change' || w === 'eol') t.ignoreWhitespace = w
  const a = o['algorithm']
  if (a === 'patience' || a === 'histogram' || a === 'minimal') t.algorithm = a
  return t
}

export function registerDiffHandlers(): void {
  /**
   * magit 的 `a` / `v` —— 把**一条提交里**的一块搬到工作区(照搬 / 反做)。
   *
   * ⚠️ 坐标校验和 `git:apply-selection` 那条一字不差,但**故意不抽成一个函数**:两条通道
   * 的字段不同(这条有 hash / origPath / direction、没有 confirmDestructive),抽出来之后
   * 那个函数得同时认两种形状 —— 而"不信任渲染层"这道闸最怕的就是它自己变复杂。
   */
  on(CH.git.commitApply, (_e, req: unknown, pid: unknown): Promise<ApplyResult> => {
    const o = (req ?? {}) as Record<string, unknown>
    const h = safeHash(o['hash'])
    const p = safeRelPath(o['path'])
    const origRaw = o['origPath']
    const op = origRaw === undefined || origRaw === null ? undefined : safeRelPath(origRaw)
    const badOrig = origRaw !== undefined && origRaw !== null && op === null
    const direction = o['direction'] === 'reverse' ? ('reverse' as const) : ('forward' as const)
    // 认不出来就当缺省(工作区)—— ⚠️ 反过来(认不出就当索引)会让一个拼错字段名的调用方
    // 以为在暂存,实际却在改工作区。缺省那一侧是 magit 原本的 `a`/`v`,行为没变。
    const target = o['target'] === 'index' ? ('index' as const) : ('worktree' as const)
    if (!h || p === null || badOrig) {
      return Promise.resolve({ ok: false, error: '参数不合法。', added: 0, removed: 0 })
    }
    const rawHunks = (o['selection'] as Record<string, unknown> | undefined)?.['hunks']
    if (!Array.isArray(rawHunks) || rawHunks.length === 0) {
      return Promise.resolve({ ok: false, error: '没有选中任何东西。', added: 0, removed: 0 })
    }
    const hunks: { index: number; lines?: number[] }[] = []
    for (const x of rawHunks) {
      const hi = (x ?? {}) as Record<string, unknown>
      const index = hi['index']
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        return Promise.resolve({ ok: false, error: '块的坐标不合法。', added: 0, removed: 0 })
      }
      const lines = hi['lines']
      if (lines === undefined) {
        hunks.push({ index })
        continue
      }
      if (!Array.isArray(lines) || lines.some((n) => typeof n !== 'number' || !Number.isInteger(n) || n < 0)) {
        return Promise.resolve({ ok: false, error: '行的坐标不合法。', added: 0, removed: 0 })
      }
      hunks.push({ index, lines: lines as number[] })
    }
    return afterWrite(
      applyFromCommit(dirForRequest(pid), {
        hash: h,
        path: p,
        ...(op ? { origPath: op } : {}),
        selection: { hunks },
        token: typeof o['token'] === 'string' ? o['token'] : '',
        context: clampContext(o['context']),
        direction,
        target,
        sourceIsBackup: o['sourceIsBackup'] === true
      })
    )
  })

  /**
   * 「逐块看这一轮的 diff」:把一轮首尾两张工作区快照拼成一条对比提交(main/turn-snapshot.ts),
   * 回它的 sha —— 之后取 diff、按块暂存/丢弃都走上面那几条现成的通道。
   */
  on(CH.git.turnPair, (_e, from: unknown, to: unknown, pid: unknown) => {
    const f = safeHash(from)
    const t = safeHash(to)
    if (!f || !t) return Promise.resolve({ ok: false as const, error: '参数不合法。' })
    const dir = dirForRequest(pid)
    if (!dir) return Promise.resolve({ ok: false as const, error: '不知道是哪个项目。' })
    return turnPairCommit(dir, f, t)
  })

  // ── hunk / 行级暂存 ────────────────────────────────────────────────────────
  //
  // 渲染层**只送坐标**(哪个文件、哪一块、哪几行),补丁一律由主进程按
  // `main/git-patch.ts` 的规则生成。让渲染层送 patch 文本会省很多事,但那等于
  // 「渲染层可以给 git 喂任意补丁」—— 把能力中心让出去了。
  on(CH.git.diff, (_e, relPath: unknown, side: unknown, opts: unknown, pid: unknown): Promise<GitDiffFile> => {
    const p = safeRelPath(relPath)
    const s = side === 'staged' || side === 'untracked' ? side : 'unstaged'
    if (p === null) return Promise.resolve({ ...emptyDiff('', s), ok: false, blocked: 'failed' as const, blockedWhy: '路径不合法。' })
    const o = (opts ?? {}) as Record<string, unknown>
    return fileHunks(dirForRequest(pid), p, s, clampContext(o['context']), readTune(o))
  })
  /**
   * 一条**已经提交的**改动里某个文件的 hunk(阶段 4 的 `RET`)。
   *
   * ⚠️ 与 `git:commit-file-diff`(v1,给经典面板的 Monaco 并排对比)**并存不替代**:那一条给的
   * 是两侧全文,这一条给的是 hunk/行。两者要的东西恰好互补(见 shared/git-diff 头部那段)。
   */
  on(CH.git.commitDiff, (_e, hash: unknown, relPath: unknown, opts: unknown, pid: unknown): Promise<GitDiffFile> => {
    const h = safeHash(hash)
    const p = safeRelPath(relPath)
    const o = (opts ?? {}) as Record<string, unknown>
    const origPath = o['origPath']
    // ⚠️ `origPath` 省略是常态,但**给了却不合法**要拒 —— 悄悄当没给的话,改名那条会退化成
    //    「新增整份文件」,而那一份看起来完全正常(ok 为真、blocked 为空)。
    const op = origPath === undefined || origPath === null ? undefined : safeRelPath(origPath)
    const badOrig = origPath !== undefined && origPath !== null && op === null
    if (!h || p === null || badOrig) {
      return Promise.resolve({ ...emptyDiff(p ?? '', 'commit'), ok: false, blocked: 'failed' as const, blockedWhy: '参数不合法。' })
    }
    return commitHunks(dirForRequest(pid), h, p, op ?? undefined, clampContext(o['context']), readTune(o))
  })
  /**
   * 一条提交**所有文件**的 diff,一次取全——magit 分栏(`SPC` 展示的 revision buffer)专用。
   * 与 `git:commit-diff` 并存不替代:那条是逐文件懒加载,这条是一次性摊开整条提交。
   */
  on(
    CH.git.commitFullDiff,
    (_e, hash: unknown, opts: unknown, pid: unknown): Promise<{ ok: true; files: GitDiffFile[] } | { ok: false; error: string }> => {
      const h = safeHash(hash)
      if (!h) return Promise.resolve({ ok: false, error: '参数不合法。' })
      const o = (opts ?? {}) as Record<string, unknown>
      return commitFullDiff(dirForRequest(pid), h, clampContext(o['context']), readTune(o))
    }
  )
  on(CH.git.rangeDiff, (_e, range: unknown, relPath: unknown, opts: unknown, pid: unknown): Promise<GitDiffFile> => {
    const r = readRange(range, safeRef)
    const p = safeRelPath(relPath)
    const o = (opts ?? {}) as Record<string, unknown>
    const origPath = o['origPath']
    // ⚠️ 同 `git:commit-diff`:`origPath` 给了却不合法要拒,悄悄当没给会让改名退化成"整份新增"。
    const op = origPath === undefined || origPath === null ? undefined : safeRelPath(origPath)
    const badOrig = origPath !== undefined && origPath !== null && op === null
    if (!r || p === null || badOrig) {
      return Promise.resolve({ ...emptyDiff(p ?? '', 'commit'), ok: false, blocked: 'failed' as const, blockedWhy: '参数不合法。' })
    }
    return rangeHunks(dirForRequest(pid), r.from, r.to, r.symmetric, p, op ?? undefined, clampContext(o['context']), readTune(o))
  })
  on(CH.git.applySelection, (_e, req: unknown, pid: unknown): Promise<ApplyResult> => {
    const o = (req ?? {}) as Record<string, unknown>
    const p = safeRelPath(o['path'])
    const action = o['action']
    if (p === null || (action !== 'stage' && action !== 'unstage' && action !== 'discard')) {
      return Promise.resolve({ ok: false, error: '参数不合法。', added: 0, removed: 0 })
    }
    // 坐标做一次形状校验。**不信任渲染层** —— 这条通道是可以被直接调的,而它会改索引。
    const rawHunks = (o['selection'] as Record<string, unknown> | undefined)?.['hunks']
    if (!Array.isArray(rawHunks)) return Promise.resolve({ ok: false, error: '没有选中任何东西。', added: 0, removed: 0 })
    const hunks: { index: number; lines?: number[] }[] = []
    for (const h of rawHunks) {
      const hi = (h ?? {}) as Record<string, unknown>
      const index = hi['index']
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        return Promise.resolve({ ok: false, error: '块的坐标不合法。', added: 0, removed: 0 })
      }
      const lines = hi['lines']
      if (lines === undefined) {
        hunks.push({ index })
        continue
      }
      if (!Array.isArray(lines) || lines.some((n) => typeof n !== 'number' || !Number.isInteger(n) || n < 0)) {
        return Promise.resolve({ ok: false, error: '行的坐标不合法。', added: 0, removed: 0 })
      }
      hunks.push({ index, lines: lines as number[] })
    }
    return afterWrite(
      applySelection(dirForRequest(pid), {
        path: p,
        action,
        selection: { hunks },
        token: typeof o['token'] === 'string' ? o['token'] : '',
        // ⚠️ 只认**字面 true**。`'yes'`、`1` 这类真值都不算 —— 唯一会真丢数据的那条路上,
        // "宽松一点"没有任何好处。
        confirmDestructive: o['confirmDestructive'] === true,
        // ⚠️ 拿到那份 diff 时的上下文行数。夹一次再往下送 —— 重取比凭据必须用**同一个**值,
        //    否则 token 必然对不上,报出来的却是一句「文件在你选中之后又变过了」的错话。
        context: clampContext(o['context'])
      })
    )
  })
}
