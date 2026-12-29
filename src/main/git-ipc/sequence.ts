// P3-5(见 设计文档)从 git-ipc.ts 拆出来的一域:
// **会进中间态的操作** —— rebase / merge / cherry-pick / revert,以及它们停在半路之后的
// continue / skip / abort / quit。这几条的共同形状写在下面 `runSequenced` 那段注释里:
// 「停在冲突上」不是失败,判据是跑完之后仓库在不在中间态里,不是退出码。
//
// ⚠️ `runSequenced` 是这次拆分里**唯一**被其它域文件跨域 import 的业务函数
// (`git-ipc/commit.ts` 的 commitFixup、`git-ipc/patch-notes.ts` 的 amApply 都要用它)。
// 原因是 commit-fixup(自动 rebase --autosquash)和 git-am(逐条打补丁)本质上也是
// "起一段自动跑的命令,它可能没跑完就停在冲突/失败上,需要落地成一个中间态"——
// 和 rebase/merge/cherry-pick/revert 是同一套机制,不值得也不该在另外两个域里各写一份判据。

import { app } from 'electron'
import { dirForRequest } from '../projects'
import { classifyLocal } from '../git-classify'
import { gitHostFor } from '../git-run'
import { git, gitWrite, withRepoDir, opResult, NOT_REPO, BAD_INPUT, afterWrite, on, ERR_CAP, anythingModified } from './shared'
import { safeHash, safeRef, safeBranchName, safeStrategy, safeMainline } from './args'
import { gitWriteFile, sequencerAt } from '../git-fs'
import { repoLayout, sequencerActions } from '../git-state'
import {
  ensureSeqEditor,
  remoteSeqEditorCommand,
  remoteSeqEditorPath,
  seqEditorCommand,
  SEQ_EDITOR_JS
} from '../git-seq-editor'
import { rebaseTodoFor, TODO_CMDS, type TodoCmd } from '../git-rebase-todo'
import type { GitOpResult, GitSequenceStart } from '../../shared/git'
import { CH } from '../../shared/api/channels'

// ── 合并的另外两条(magit 的 `m p` / `m d`)──────────────────────────────────

/**
 * **只算不做**:合并 `ref` 会是什么样(magit 的 `m p` Preview)。
 *
 * ⚠️ 用 `merge-tree --write-tree`(git 2.38+)—— 它在**内存里**算出合并结果,一个字节都不写
 * 工作区。不走"真 merge 一次再 abort"那条路:那会真的动索引和工作区,而中途出事(掉电、被
 * 掐)就留下一个做了一半的合并 —— 而这条键的全部意义正是"我还没决定要不要合"。
 *
 * ⚠️ 老 git 上 `--write-tree` 不认。那时**说清是 git 太老**,而不是甩一段 usage。
 */
async function mergePreview(ref: unknown, pid: unknown): Promise<GitOpResult> {
  const r = safeRef(ref)
  if (!r) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const at = await git(['rev-parse', '--verify', '-q', `${r}^{commit}`], dir, true)
    if (!at.ok) return { ok: false, error: `解析不出 ${r} 是哪条提交。`, kind: 'not-found' }
    const base = await git(['merge-base', 'HEAD', r], dir, true)
    if (!base.ok || !base.stdout.trim())
      return { ok: false, error: `${r} 和当前分支没有共同祖先 —— 合不了。`, kind: 'not-found' }
    const mb = base.stdout.trim()
    // 已经在里面了 = 合了也没变化。这句要单独说 —— 它和"没冲突"是两件事。
    const already = await git(['merge-base', '--is-ancestor', r, 'HEAD'], dir, true)
    if (already.ok) return { ok: true, error: '', note: `${r} 已经在当前分支里了 —— 合了也不会有变化。` }
    const ff = await git(['merge-base', '--is-ancestor', 'HEAD', r], dir, true)
    const stat = await git(['diff', '--shortstat', `${mb}...${r}`], dir, true)
    const bring = stat.ok ? stat.stdout.trim() : ''

    const tree = await git(['merge-tree', '--write-tree', '--name-only', 'HEAD', r], dir, true)
    if (!tree.ok && /unknown option|usage: git merge-tree/i.test(tree.stderr))
      return { ok: false, error: '这台机器上的 git 太老,没有 `merge-tree --write-tree`(它是 2.38 才有的)。' }
    // ⚠️ 冲突时 `merge-tree` 的退出码是 **1**,而输出里第二段就是冲突的文件名 —— 拿退出码当
    //    "失败"的话,最该说话的那种情形反而什么都不说。
    const lines = tree.stdout.split('\n').map((x) => x.trim()).filter(Boolean)
    const conflicts = tree.ok ? [] : lines.slice(1).filter((x) => !x.startsWith('CONFLICT') && !x.includes(' '))
    const head = ff.ok ? '**能快进**(不会产生合并提交)' : '要造一条合并提交'
    const body = bring ? `会带进来:${bring}` : '没有内容变化'
    if (tree.ok) return { ok: true, error: '', note: `${head};${body};**没有冲突**。` }
    return {
      ok: true,
      error: '',
      note: `${head};${body};⚠️ **有冲突**,${conflicts.length} 个文件:${conflicts.slice(0, 6).join('、')}${
        conflicts.length > 6 ? ' …' : ''
      }`
    }
  })
}

/**
 * 把**当前分支**并进另一条,然后删掉当前这条(magit 的 `m d` Dissolve)。
 *
 * 三步:切到目标 → 合并原来那条 → `branch -d` 删掉它。它是 `m a`(Absorb)的反向 ——
 * absorb 是"把别人合进我这儿并删掉别人",dissolve 是"把我合进别人那儿并删掉我"。
 *
 * ⚠️ 撞上冲突时**不删**、也不切回来:那时人正停在目标分支上解冲突,而原分支还没真的进去。
 */
async function mergeDissolve(into: unknown, opts: { ff?: 'only' | 'no' }, pid: unknown): Promise<GitOpResult> {
  const dst = safeBranchName(into)
  if (!dst) return { ok: false, error: '目标分支名不能为空,且不能包含空格或特殊字符' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    const cur = (await git(['branch', '--show-current'], dir)).stdout.trim()
    if (!cur) return { ok: false, error: '当前是 detached HEAD(没有分支),没有"当前这条"可并。', kind: 'detached' }
    if (cur === dst) return { ok: false, error: '目标就是当前分支 —— 并不进自己。' }
    if (await anythingModified(dir))
      return { ok: false, error: '工作区里还有没提交的改动 —— 这一下要切分支,先按 z z 放一边。', kind: 'dirty' }

    const co = await gitWrite(['checkout', dst], dir, ['post-checkout'])
    if (!co.ok) return opResult(co)
    const args = ['merge', '--no-edit', ...(opts.ff === 'only' ? ['--ff-only'] : opts.ff === 'no' ? ['--no-ff'] : []), cur]
    const m = await runSequenced(args, dir, layout.gitDir, false)
    if (!m.ok) return { ok: false, error: `切到 ${dst} 了,但没合成:${m.error}`.slice(0, ERR_CAP) }
    if (m.conflicted)
      return { ok: true, error: '', note: `已经在 ${dst} 上,合的时候撞了冲突 —— 解决之后按 r 继续。${cur} **还没删**。` }
    const del = await gitWrite(['branch', '-d', cur], dir)
    if (!del.ok) return { ok: true, error: '', note: `并进 ${dst} 了,但 ${cur} 没删掉:${del.stderr.trim().slice(0, 200)}` }
    return { ok: true, error: '', note: `${cur} 并进 ${dst} 了,并且把 ${cur} 删掉了 —— 你现在在 ${dst} 上。` }
  })
}

// ── 搬一条提交(magit 的 `A h` / `A d` / `A n` / `A s`)──────────────────────

/**
 * 把**一条提交**从一条分支搬到另一条(magit 的 cherry-move,四个键都是它的参数组合)。
 *
 * 四种用法(照 magit):
 *  · `A h` Harvest —— 从别的分支搬到当前分支:`from=那条`,`to=当前`;
 *  · `A d` Donate  —— 把当前分支这条送给另一条已有分支:`from=当前`,`to=那条`,不切过去;
 *  · `A n` Spinout —— 甩到一条**新**分支,自己留在原地:`createAt` 给 `<c>^`;
 *  · `A s` Spinoff —— 同上,但切过去。
 *
 * 做的事按顺序是四步,**每一步失败都立刻回来并说清做到哪儿了** —— 这条路会动两条分支,
 * 半路停下时人必须知道现在在哪:
 *  1. 目标分支不存在就建(从 `createAt` 长);
 *  2. 切到目标分支;
 *  3. `cherry-pick` 那条;
 *  4. 回到来源分支,`rebase --onto <c>^ <c> <来源>` 把它从那边删掉。
 *
 * ⚠️ 第 4 步用 `rebase --onto` 而不是 `update-ref`:后者只在"那条正好是分支最新一条"时对,
 * 而人在历史中间选一条同样合理 —— 那时 update-ref 会把它**后面的提交一起丢掉**,而且不报错。
 *
 * ⚠️ `from` 不给(harvest 的一种)= 只捡过来、不从任何地方删。
 */
async function cherryMove(
  hash: unknown,
  opts: { from?: unknown; to?: unknown; createAt?: unknown; checkoutDst?: boolean },
  pid: unknown
): Promise<GitOpResult> {
  const h = safeHash(hash)
  if (!h) return BAD_INPUT
  const dst = safeBranchName(opts.to)
  if (!dst) return { ok: false, error: '目标分支名不能为空,且不能包含空格或特殊字符' }
  const src = opts.from === undefined || opts.from === null || opts.from === '' ? null : safeBranchName(opts.from)
  if (opts.from && !src) return { ok: false, error: '来源分支名不合法。' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    // ⚠️ 工作区脏着不许开始:这条路要切两次分支,而切分支在脏工作区上会失败或者把改动带过去 ——
    //    两种都是在**做到一半**的时候出事。
    if (await anythingModified(dir))
      return { ok: false, error: '工作区里还有没提交的改动 —— 这一下要切两次分支,先按 z z 放一边。', kind: 'dirty' }
    const cur = (await git(['branch', '--show-current'], dir)).stdout.trim()
    if (!cur) return { ok: false, error: '当前是 detached HEAD(没有分支),这条路要有个来源分支。', kind: 'detached' }

    const has = await git(['show-ref', '--verify', '--quiet', `refs/heads/${dst}`], dir, true)
    if (!has.ok) {
      const at = opts.createAt === undefined || opts.createAt === null ? cur : safeRef(opts.createAt)
      if (!at) return BAD_INPUT
      const mk = await gitWrite(['branch', dst, at], dir)
      if (!mk.ok) return opResult(mk)
    }
    if (dst !== cur) {
      const co = await gitWrite(['checkout', dst], dir, ['post-checkout'])
      if (!co.ok) return { ok: false, error: `建好了 ${dst},但切不过去:${co.stderr.trim()}`.slice(0, ERR_CAP) }
    }
    const pick = await runSequenced(['cherry-pick', h], dir, layout.gitDir, false)
    if (!pick.ok) return { ok: false, error: `切到 ${dst} 了,但没捡过来:${pick.error}`.slice(0, ERR_CAP) }
    if (pick.conflicted)
      return {
        ok: true,
        error: '',
        note: `已经在 ${dst} 上,捡的时候撞了冲突 —— 解决之后按 r 继续。⚠️ 那条还**留在 ${src ?? '原处'}** 上,继续完要自己删。`
      }
    if (!src) return { ok: true, error: '', ...(dst !== cur ? { note: `现在在 ${dst} 上。` } : {}) }

    // 回到来源分支,把那条从它上面删掉。
    const back = await gitWrite(['checkout', src], dir, ['post-checkout'])
    if (!back.ok)
      return { ok: true, error: '', note: `捡到 ${dst} 上了,但切不回 ${src}:${back.stderr.trim().slice(0, 200)}` }
    const cut = await runSequenced(['rebase', '--onto', `${h}^`, h], dir, layout.gitDir, false)
    if (!cut.ok || cut.conflicted)
      return {
        ok: true,
        error: '',
        note: `捡到 ${dst} 上了,但从 ${src} 上删它时${cut.conflicted ? '撞了冲突' : '失败了'} —— ${
          cut.conflicted ? '解决之后按 r 继续' : cut.error.slice(0, 200)
        }。`
      }
    if (opts.checkoutDst && dst !== src) {
      const fin = await gitWrite(['checkout', dst], dir, ['post-checkout'])
      if (!fin.ok) return { ok: true, error: '', note: `搬好了,但没切回 ${dst}(还在 ${src} 上)。` }
      return { ok: true, error: '', note: `搬到 ${dst} 上了,现在就在它上面。` }
    }
    return { ok: true, error: '', note: `搬到 ${dst} 上了,你还在 ${src} 上。` }
  })
}

// ── 会进中间态的三条:revert / cherry-pick / merge ────────────────────────────
//
// 三条的共同形状,以及为什么不能照抄别的写操作:
//
//  ① **停在冲突上不是失败**。它们可能没做完就等你解冲突,而那时仓库**已经在中间态里**了
//     (下一条命令会撞上「你正在 cherry-pick」)。报成失败的话人以为什么都没发生。
//     所以那种情况回 `ok: true` + `conflicted: true`,让界面指路到 `r` / `!`。
//  ② **合并提交必须给 `-m 1`**。不给的话 git 直接拒绝(实测:「是一个合并提交但未提供 -m
//     选项」)。给了就得**说出来** —— "相对哪个父反做"是个有实质差别的选择,我们替他选了
//     第一父(和这一层其它地方的口径一致)。
//  ③ 走 `gitWrite`(`no-edit` env + 写档墙钟):这三条都会起编辑器写提交说明,而在 execFile
//     起的子进程里那等于永远挂着。

/** 这条提交有几个父。拿不到时当 1(不给 `-m`)—— 猜"是合并"会让普通提交也带上 -m。 */
async function parentCount(dir: string, hash: string): Promise<number> {
  const r = await git(['rev-list', '--parents', '-n', '1', hash], dir, true)
  if (!r.ok) return 1
  return Math.max(1, r.stdout.trim().split(/\s+/).length - 1)
}

/**
 * 跑完一条会进中间态的命令,把「停在冲突上」和「真的失败了」分开。
 *
 * 判据是**跑完之后仓库在不在中间态里**,不是退出码 —— 退出码非 0 既可能是"有冲突停下了",
 * 也可能是"参数不对什么都没做",而这两件事在界面上要说完全不同的话。
 */
export async function runSequenced(
  args: string[],
  dir: string,
  gitDir: string,
  mainline: boolean,
  sequenceEditor?: string
): Promise<GitSequenceStart> {
  const r = await gitWrite(args, dir, ['pre-commit', 'commit-msg'], sequenceEditor)
  if (r.ok) return { ok: true, error: '', ...(mainline ? { mainline: true } : {}) }
  const stuck = (await sequencerAt(gitDir)).kind !== 'none'
  if (stuck) return { ok: true, error: '', conflicted: true, ...(mainline ? { mainline: true } : {}) }
  const { kind } = classifyLocal(r.stderr, r.timedOut ?? false)
  return { ok: false, error: (r.stderr.trim() || r.stdout.trim() || '操作失败').slice(0, ERR_CAP), kind }
}

/**
 * revert / cherry-pick 共用的那两个带值参数。返回**一句错话**或者两个校验过的值。
 *
 * ⚠️ 抽出来是因为这两条命令的参数完全一样,而各写一遍的必然结果是在其中一条上收紧了闸、
 * 另一条上没有 —— 而两者拼的是同一段 argv。
 */
function seqExtra(extra: { strategy?: unknown; mainline?: unknown }): string | { strategy: string | null; mainline: number | null } {
  const hasS = extra.strategy !== undefined && extra.strategy !== null && extra.strategy !== ''
  const hasM = extra.mainline !== undefined && extra.mainline !== null && extra.mainline !== ''
  if (hasS && !safeStrategy(extra.strategy))
    return '合并策略只能是 ort / recursive / resolve / octopus / ours / subtree。'
  if (hasM && !safeMainline(extra.mainline)) return '以第几个父为准:只能是 1 到 16 的整数。'
  return { strategy: hasS ? safeStrategy(extra.strategy) : null, mainline: hasM ? safeMainline(extra.mainline) : null }
}

/** `git revert` —— 造一条**反向提交**。撤掉一条已经推出去的提交,唯一正确的做法。 */
async function revertCommit(
  hash: unknown,
  noCommit: boolean,
  pid: unknown,
  extra: { strategy?: unknown; mainline?: unknown; message?: unknown } = {}
): Promise<GitSequenceStart> {
  const h = safeHash(hash)
  if (!h) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    const g = seqExtra(extra)
    if (typeof g === 'string') return { ok: false, error: g }
    const merge = (await parentCount(dir, h)) > 1
    // ⚠️ 手给的 `-m` **顶掉**自动那份。自动那份是"是合并提交就用第 1 个父",而人指定 2 的
    //    唯一场合正是"我要的不是第 1 个父" —— 两个 `-m` 都拼上去的话 git 只认后一个,
    //    而哪个在后完全取决于这里的拼接顺序。
    const mainline = g.mainline ?? (merge ? 1 : null)
    // ⚠️ 要自己写说明时:照常反做(它自己会提交),再 `commit --amend -m` 换掉说明。
    //    · 不走 git 的 `-e` —— 那会起编辑器,在 execFile 起的子进程里等于挂住(见 noEditEnv)。
    //    · **也不走 `--no-commit` 再 commit**(2026-08-14 试过,是错的):`--no-commit` 撞冲突时
    //      git **不进 sequencer 状态**,于是 runSequenced 把"停在冲突上"判成真失败 —— 人看到
    //      一句"操作失败",却发现工作区里全是冲突标记。
    //    amend 只在**干净做完**之后跑,所以冲突那条路和不带说明时一模一样。
    const msg = typeof extra.message === 'string' ? extra.message.trim().slice(0, 5000) : ''
    const args = [
      'revert',
      '--no-edit',
      ...(g.strategy ? [`--strategy=${g.strategy}`] : []),
      ...(mainline ? ['-m', String(mainline)] : []),
      ...(noCommit ? ['--no-commit'] : []),
      h
    ]
    const out = await runSequenced(args, dir, layout.gitDir, merge)
    // ⚠️ `noCommit` 时**没有提交可以 amend** —— 那一路本来就不提交,说明无处可写。
    if (!out.ok || !msg || out.conflicted || noCommit) return out
    const c = await gitWrite(['commit', '--amend', '-m', msg], dir, ['commit-msg'])
    if (!c.ok) return { ...out, ok: false, error: (c.stderr.trim() || c.stdout.trim() || '改说明失败').slice(0, ERR_CAP) }
    return out
  })
}

/** `git cherry-pick` —— 把一条提交捡到当前分支上。 */
async function cherryPickCommit(
  hash: unknown,
  noCommit: boolean,
  pid: unknown,
  recordOrigin = false,
  extra: { strategy?: unknown; mainline?: unknown; message?: unknown } = {}
): Promise<GitSequenceStart> {
  const h = safeHash(hash)
  if (!h) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    const g = seqExtra(extra)
    if (typeof g === 'string') return { ok: false, error: g }
    const merge = (await parentCount(dir, h)) > 1
    const mainline = g.mainline ?? (merge ? 1 : null)
    // 说明那一步同 revert(照常做完再 amend,不起编辑器、不走 --no-commit)。
    const msg = typeof extra.message === 'string' ? extra.message.trim().slice(0, 5000) : ''
    const args = [
      'cherry-pick',
      ...(g.strategy ? [`--strategy=${g.strategy}`] : []),
      ...(mainline ? ['-m', String(mainline)] : []),
      // ⚠️ `-x` 和 `--no-commit` 一起给时 git **直接报错**(它要往说明里写一行,而这一路根本
      //    不写说明)。这里静静忽略而不是报错:界面上这两个开关是可以同时点开的,而"你不能这么
      //    点"对人来说是句废话 —— 他要的是不提交,那 -x 本来就无处可写。
      ...(recordOrigin && !noCommit ? ['-x'] : []),
      ...(noCommit ? ['--no-commit'] : []),
      h
    ]
    const out = await runSequenced(args, dir, layout.gitDir, merge)
    // ⚠️ `noCommit` 时**没有提交可以 amend** —— 那一路本来就不提交,说明无处可写。
    if (!out.ok || !msg || out.conflicted || noCommit) return out
    const c = await gitWrite(['commit', '--amend', '-m', msg], dir, ['commit-msg'])
    if (!c.ok) return { ...out, ok: false, error: (c.stderr.trim() || c.stdout.trim() || '改说明失败').slice(0, ERR_CAP) }
    return out
  })
}

/**
 * `git merge <ref>`。
 *
 * ⚠️ `ff` 那一格是**有主张的选择**,所以它是界面上一个看得见的开关,不是这里的默认:
 * `'only'` 只快进(不产生合并提交)、`'no'` 一定造一个合并提交、省略 = git 自己决定。
 * 和 pull 那条「只允许快进」不同 —— 那条是我们替用户定的(见 pullFf),而 merge 是他明确
 * 要合并,该由他选。
 */
async function mergeRef(
  ref: unknown,
  opts: {
    ff?: 'only' | 'no'
    squash?: boolean
    noCommit?: boolean
    strategy?: unknown
    /** 合并提交的说明(magit 的 `m e`)。不给就用 git 生成的那句。 */
    message?: unknown
    /** 合并完**把那条分支删掉**(magit 的 `m a` Absorb)。 */
    absorb?: boolean
  },
  pid: unknown
): Promise<GitSequenceStart> {
  const r = safeRef(ref)
  if (!r) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    const at = await git(['rev-parse', '--verify', '-q', `${r}^{commit}`], dir, true)
    if (!at.ok) return { ok: false, error: `解析不出 ${r} 是哪条提交。`, kind: 'not-found' }
    // 白名单外的策略名一律**报错而不是忽略**:忽略的话人以为按 ours 合了,而 git 按默认合了 ——
    // 那是两个完全不同的结果,而且事后看不出来。
    if (opts.strategy !== undefined && opts.strategy !== null && opts.strategy !== '') {
      if (!safeStrategy(opts.strategy))
        return { ok: false, error: '合并策略只能是 ort / recursive / resolve / octopus / ours / subtree。' }
    }
    const strategy = safeStrategy(opts.strategy)
    const msg = typeof opts.message === 'string' ? opts.message.trim().slice(0, 5000) : ''
    // ⚠️ 给了说明就**不给 `--no-edit`**:两个一起给时 git 认 `-m`,但 `--no-edit` 在那儿是
    //    一句没有意义的话 —— 而没有意义的参数迟早被谁读成"这里不会起编辑器"(它确实不会,
    //    但那是因为 -m,不是因为 --no-edit)。
    const args = msg ? ['merge', '-m', msg] : ['merge', '--no-edit']
    if (strategy) args.push(`--strategy=${strategy}`)
    if (opts.ff === 'only') args.push('--ff-only')
    else if (opts.ff === 'no') args.push('--no-ff')
    if (opts.squash) args.push('--squash')
    if (opts.noCommit) args.push('--no-commit')
    args.push(r)
    const out = await runSequenced(args, dir, layout.gitDir, false)
    if (!out.ok || !opts.absorb) return out
    // ⚠️ 只在**干净合完**之后才删:停在冲突上时那条分支还没真的被合进来,删了就是丢提交。
    if (out.conflicted) return { ...out, error: '' }
    // `-d` 而不是 `-D`:git 自己会拒绝一条没合并干净的分支 —— 那道判断比我们自己写的准。
    const del = await gitWrite(['branch', '-d', r], dir)
    if (!del.ok)
      return { ...out, error: '', note: `合并好了,但 ${r} 没删掉:${del.stderr.trim().slice(0, 200)}` }
    return { ...out, note: `顺手把 ${r} 删掉了。` }
  })
}

/**
 * **发起**一次 rebase(magit 的 `r` 菜单的另一半)。
 *
 * 我们一直只有"停在半路之后"那一半:编辑 todo、继续 / 跳过 / 放弃。这条补的是起点。
 *
 * ⚠️ 四种形状用**同一条**命令,分岔只在参数上:
 *  · `onto` 给一条 ref            → `rebase <ref>`,把当前分支挪到它上面;
 *  · `onto` + `upstream` 都给     → `rebase --onto <onto> <upstream>`,只挪 upstream..HEAD
 *    那一段(magit 的 subset)—— 这是唯一能"只搬走一半提交"的形式;
 *  · `autosquash`                 → `rebase --autosquash <ref>`,把攒着的 fixup! 折进去;
 *  · `since` 给一条提交            → 编排**从它(含)起**的那一段,即 `rebase <since>^`
 *    (magit 的 `r i`)。`since` 自带 `interactive`,单独给它没有意义。
 *
 * ⚠️ `since` 是根提交时退到 `--root`。`<根提交>^` 解析不出来,而那句报错会长得像"你输错了
 * ref" —— 在只有两三条提交的新仓库里,那恰恰是最想用一次交互式 rebase 的时候。
 *
 * ⚠️ `interactive` 给的时候才起 sequence editor,而那个 editor 是**我们自己的**:一个只会
 * 往 todo 最前面插一行 `break` 的脚本(git-seq-editor.ts)。于是 rebase 一开始就停住,剩下
 * 的编排全在 magit buffer 里做。不给 `-i` 的那几条照旧走 `no-edit` 档里的 `true`。
 *
 * ⚠️ `--autosquash` **不需要** `-i`(git 2.49 实测,见 commitFixup 那条),所以 `f` 那条
 * 默认仍然是一把折完;想先看看它打算怎么折,就在菜单里把 `-i` 打开。
 *
 * ⚠️ `--autostash` **一律给**。rebase 在工作区脏的时候直接拒绝,而"我改到一半才想起来要
 * 先 rebase 一下"恰恰是最常见的场景;不给的话人得先手动 stash,那正是这个键要省掉的事。
 */
/**
 * 这次 rebase 用哪一个 `GIT_SEQUENCE_EDITOR` —— 写不出脚本回 null(调用方据此拒绝起这一趟)。
 *
 * 两条路的差别全在**脚本落在哪台机器上、由谁来跑**:
 *  · 本机:落 userData,由 Selena 自己那颗 Electron 二进制当 node 跑;
 *  · 远程:落**执行节点的 gitDir 里**,由 VM 里的 `node` 跑 —— userData 和 execPath 都是这台
 *    mac 上的东西,送过去一个都不存在(§8.2 / H7)。
 */
async function seqEditorFor(dir: string, gitDir: string, mark?: string): Promise<string | null> {
  // `dir` 是仓库根(见 withRepoDir),子目录项目里它在项目目录上面 —— 按项目目录前缀匹配的
  // isRemoteProjectPath 认不出它,得问和 run() 同一个判据。
  if (gitHostFor(dir) !== null) {
    const script = remoteSeqEditorPath(gitDir)
    if (!(await gitWriteFile(script, SEQ_EDITOR_JS))) return null
    return remoteSeqEditorCommand(script, mark)
  }
  const script = ensureSeqEditor(app.getPath('userData'))
  return script ? seqEditorCommand(process.execPath, script, mark) : null
}

async function rebaseStart(
  opts: {
    onto?: unknown
    upstream?: unknown
    since?: unknown
    autosquash?: boolean
    interactive?: boolean
    keepEmpty?: boolean
    dates?: 'committer-is-author' | 'now'
    rebaseMerges?: unknown
    updateRefs?: boolean
    noVerify?: boolean
    /**
     * 一步到位地把某条提交标成 `edit` / `drop`(magit 的 `r m` / `r k`)。
     *
     * ⚠️ 走的是 sequence editor 的**标记模式**(见 git-seq-editor)——**不插 break**:
     * 插了的话 `drop` 会停在第一条上等人,而人按那个键的预期是"删完就完了"。
     */
    mark?: { hash: unknown; cmd: 'edit' | 'drop' }
  },
  pid: unknown
): Promise<GitSequenceStart> {
  const hasSince = opts.since !== undefined && opts.since !== null
  const since = hasSince ? safeRef(opts.since) : undefined
  if (hasSince && !since) return BAD_INPUT
  // `since` 和另外两个 ref 是**两种不同的形状**,同时给说明调用方算错了 —— 猜一个会
  // 挪走另一段历史。
  if (hasSince && (opts.onto !== undefined && opts.onto !== null)) return BAD_INPUT
  if (hasSince && (opts.upstream !== undefined && opts.upstream !== null)) return BAD_INPUT
  const onto = hasSince ? undefined : safeRef(opts.onto)
  if (!hasSince && !onto) return BAD_INPUT
  const upstream = opts.upstream === undefined || opts.upstream === null ? undefined : safeRef(opts.upstream)
  if (opts.upstream !== undefined && opts.upstream !== null && !upstream) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    // 每个 ref 都要**真的解析得出来**。不验的话 git 回一句 "invalid upstream" —— 那句话里
    // 不说是哪一个错了,而这条命令有两个 ref 参数。
    for (const [name, ref] of [['目标', onto], ['起点', upstream], ['那条提交', since]] as const) {
      if (!ref) continue
      const at = await git(['rev-parse', '--verify', '-q', `${ref}^{commit}`], dir, true)
      if (!at.ok) return { ok: false, error: `解析不出${name} ${ref} 是哪条提交。`, kind: 'not-found' }
    }

    // `since` → 它的**父**才是 rebase 的落点(这样它自己也在被重放的范围里,同 commitFixup)。
    // ⚠️ 父解析不出来 = 它是根提交(`since` 上面刚验过,不可能是"ref 写错了")⇒ 走 `--root`。
    let base: string | null = onto ?? null
    let root = false
    if (since) {
      const parent = await git(['rev-parse', '--verify', '-q', `${since}^{commit}^`], dir, true)
      if (parent.ok) base = `${since}^`
      else root = true
    }

    /** 真要**停下来**让人编排(`r i`,或者菜单里开了 `-i`)。它决定挂不挂我们那个 seq editor。 */
    const wantStop = opts.interactive === true || hasSince
    /**
     * 命令行上给不给 `-i`。
     *
     * ⚠️ 比 `wantStop` **多一种**:`--autosquash` 在 git 2.40 之前的**非交互** rebase 里根本
     * 不生效 —— exit 0、打出 "Successfully rebased",而 `fixup!` 原样留在历史里(本机 git
     * 2.39.5 实测)。也就是说 `r f` 在老 git 上是静默无效的。加 `-i` 但**不挂** seq editor,
     * 走 no-edit 档的 `GIT_SEQUENCE_EDITOR=true`(照 autosquash 排好、直接跑完),正是 magit 的做法。
     */
    // 标记模式也要 `-i`(它改的就是 todo),但**不停下来**。
    const mark = opts.mark ? { hash: safeHash(opts.mark.hash), cmd: opts.mark.cmd } : null
    if (opts.mark && !mark?.hash) return BAD_INPUT
    if (mark && mark.cmd !== 'edit' && mark.cmd !== 'drop') return BAD_INPUT
    const interactive = wantStop || opts.autosquash === true || !!mark
    let seqEditor: string | undefined
    if (mark || wantStop) {
      // 写不出脚本就**别起这一趟**:没有 editor 的 `-i` 会走 `no-edit` 档里的 `true`,
      // 那等于"编辑器什么都不改就退出" —— rebase 会一路跑完。而人按下去时想的是"停下来让我排"。
      const cmd = await seqEditorFor(dir, layout.gitDir, mark ? `${mark.hash}:${mark.cmd}` : undefined)
      if (!cmd) return { ok: false, error: '写不出编排 todo 用的那个小脚本,所以没敢起这次 rebase。' }
      seqEditor = cmd
    }

    const args = ['rebase', '--autostash']
    if (interactive) args.push('-i')
    if (opts.autosquash) args.push('--autosquash')
    if (opts.keepEmpty) args.push('--keep-empty')
    // `--update-refs`:挪的时候把**路过的那些分支指针**一起带上(git 2.38+)。
    // ⚠️ 不探版本:老 git 上它会明确报 "unknown option",而那句话已经说清了。探版本反而多一次
    //    spawn,还得在两处维护"哪个版本有什么"。
    if (opts.updateRefs) args.push('--update-refs')
    if (opts.noVerify) args.push('--no-verify')
    // `--rebase-merges` 可以不带值,也可以带 rebase-cousins / no-rebase-cousins。
    // ⚠️ 值走白名单:写错的话 git 报的是 "Unknown rebase-merges mode" 加一段用法,而这个开关
    //    本来就只有两种取法 —— 界面说得出来的事不该等 git 来说。
    if (opts.rebaseMerges !== undefined && opts.rebaseMerges !== null) {
      const m = typeof opts.rebaseMerges === 'string' ? opts.rebaseMerges.trim() : ''
      if (m === '' || m === 'true') args.push('--rebase-merges')
      else if (m === 'rebase-cousins' || m === 'no-rebase-cousins') args.push(`--rebase-merges=${m}`)
      else return { ok: false, error: '连合并提交一起挪:值只能留空,或者 rebase-cousins / no-rebase-cousins。' }
    }
    // 两档日期互斥(见 api 那条注释)—— 同时给的话 git 是后一个赢,而界面说不出是哪个。
    if (opts.dates === 'committer-is-author') args.push('--committer-date-is-author-date')
    else if (opts.dates === 'now') args.push('--ignore-date')
    if (root) args.push('--root')
    else if (upstream && base) args.push('--onto', base, upstream)
    else if (base) args.push(base)
    else return BAD_INPUT
    const r = await runSequenced(args, dir, layout.gitDir, false, seqEditor)
    // 停在 `break` 上**不是冲突**,两者在界面上要说完全不同的话(一个是"照计划停了,来排吧",
    // 一个是"撞车了,先解决")。判据只能是跑完之后仓库还在不在 rebase 里 —— `break` 那一趟的
    // 退出码是 **0**(git 2.49 实测),光看退出码分不开"停住了"和"一路跑完了"。
    // ⚠️ 判据用 `wantStop` 不是 `interactive`:autosquash 那条也带 `-i`,但它**不该**被说成
    //    "停下来了" —— 它跑完就没了(下面那句 readSequencer 也会是 none,两道判断互为保险)。
    if (wantStop && r.ok && !r.conflicted && (await sequencerAt(layout.gitDir)).kind === 'rebase') {
      return { ...r, stopped: true }
    }
    return r
  })
}

// ── 中间态:继续 / 跳过 / 放弃 / 退出 ─────────────────────────────────────────

/**
 * 把一个动作打到**当前那个**中间态上。
 *
 * ⚠️ 子命令由主进程按 {@link readSequencer} 的结果决定,**渲染层只送动作名**。理由和
 * `sequencerActions` 由主进程推导是同一条:界面手上的状态可能旧了,而 `git merge --skip`
 * 根本不存在、`rebase --quit`(留在原地、只丢掉 rebase 状态)和 `--abort`(退回起点)的
 * 后果完全不同。让渲染层拼子命令,等于把"打到不存在的子命令"这种错留到按下去的那一刻。
 *
 * ⚠️ bisect 的词汇**不一样**:没有 continue,`--abort` 是 `bisect reset`。不特判的话
 * `git bisect --abort` 会报一句 usage,而界面上那颗按钮看起来完全正常。
 */
async function sequencerRun(action: unknown, pid: unknown): Promise<GitOpResult> {
  const a =
    action === 'continue' || action === 'skip' || action === 'abort' || action === 'quit' ? action : null
  if (!a) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    const seq = await sequencerAt(layout.gitDir)
    const can = sequencerActions(seq)
    if (seq.kind === 'none') return { ok: false, error: '现在没有正在进行的操作。', kind: 'nothing-to-do' }
    if (
      (a === 'continue' && !can.canContinue) ||
      (a === 'skip' && !can.canSkip) ||
      (a === 'abort' && !can.canAbort) ||
      (a === 'quit' && !can.canQuit)
    ) {
      return { ok: false, error: `${SEQ_NAME[seq.kind]}没有「${SEQ_ACTION_NAME[a]}」这个动作。`, kind: 'nothing-to-do' }
    }
    const args =
      seq.kind === 'bisect'
        ? ['bisect', a === 'abort' ? 'reset' : 'skip']
        : [seq.kind === 'cherry-pick' ? 'cherry-pick' : seq.kind, `--${a}`]
    // ⚠️ `--continue` 会**接着跑没跑完的那一步**:rebase 的下一条 pick 要跑 pre-commit,
    //    merge --continue 要写合并说明(commit-msg)。不给钩子的话带钩子的仓库必被墙钟掐掉,
    //    而被掐在写索引中途会留下 index.lock —— 与 commit 那条一字不差的失效。
    return opResult(await gitWrite(args, dir, a === 'continue' ? ['pre-commit', 'commit-msg'] : []))
  })
}

const SEQ_NAME: Record<string, string> = {
  merge: '合并',
  rebase: '变基',
  am: '打邮件补丁',
  'cherry-pick': '拣选',
  revert: '回退',
  bisect: '二分查找'
}
const SEQ_ACTION_NAME: Record<string, string> = { continue: '继续', skip: '跳过', abort: '放弃', quit: '退出' }

/** Register the 9 rebase/merge/cherry-pick/revert(+中间态)git:* IPC channels. */
export function registerSequenceHandlers(): void {
  on(CH.git.mergePreview, (_e, ref: unknown, pid: unknown): Promise<GitOpResult> => mergePreview(ref, pid))
  on(CH.git.mergeDissolve, (_e, into: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    const ff = o['ff'] === 'only' ? ('only' as const) : o['ff'] === 'no' ? ('no' as const) : undefined
    return afterWrite(mergeDissolve(into, { ...(ff ? { ff } : {}) }, pid))
  })
  on(CH.git.cherryMove, (_e, hash: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(
      cherryMove(hash, { from: o['from'], to: o['to'], createAt: o['createAt'], checkoutDst: o['checkoutDst'] === true }, pid)
    )
  })
  on(CH.git.revert, (_e, hash: unknown, opts: unknown, pid: unknown): Promise<GitSequenceStart> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(
      revertCommit(hash, o['noCommit'] === true, pid, {
        strategy: o['strategy'],
        mainline: o['mainline'],
        message: o['message']
      })
    )
  })
  on(CH.git.cherryPick, (_e, hash: unknown, opts: unknown, pid: unknown): Promise<GitSequenceStart> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(
      cherryPickCommit(hash, o['noCommit'] === true, pid, o['recordOrigin'] === true, {
        strategy: o['strategy'],
        mainline: o['mainline'],
        message: o['message']
      })
    )
  })
  on(CH.git.merge, (_e, ref: unknown, opts: unknown, pid: unknown): Promise<GitSequenceStart> => {
    const o = (opts ?? {}) as Record<string, unknown>
    // UNTRUSTED:`ff` 只认两个字面量,别的一律当"让 git 自己决定"。
    const ff = o['ff'] === 'only' ? ('only' as const) : o['ff'] === 'no' ? ('no' as const) : undefined
    return afterWrite(
      mergeRef(
        ref,
        {
          ...(ff ? { ff } : {}),
          squash: o['squash'] === true,
          noCommit: o['noCommit'] === true,
          strategy: o['strategy'],
          message: o['message'],
          absorb: o['absorb'] === true
        },
        pid
      )
    )
  })
  on(CH.git.rebaseStart, (_e, opts: unknown, pid: unknown): Promise<GitSequenceStart> => {
    const o = (opts ?? {}) as Record<string, unknown>
    // UNTRUSTED:三个 ref 各自过 safeRef(在 rebaseStart 里),两个开关只认 `true` 字面量。
    // ⚠️ `interactive` 会让主进程把 `GIT_SEQUENCE_EDITOR` 指到我们自己的脚本上 —— 渲染层
    // 能决定的只有"起不起这一趟",**命令文本一个字都不来自它**(见 git-seq-editor.ts)。
    return afterWrite(
      rebaseStart(
        {
          onto: o['onto'],
          upstream: o['upstream'],
          since: o['since'],
          autosquash: o['autosquash'] === true,
          interactive: o['interactive'] === true,
          keepEmpty: o['keepEmpty'] === true,
          rebaseMerges: o['rebaseMerges'],
          updateRefs: o['updateRefs'] === true,
          noVerify: o['noVerify'] === true,
          // UNTRUSTED:`cmd` 只认两个字面量;`hash` 在 rebaseStart 里过 safeHash。
          ...(o['mark'] && typeof o['mark'] === 'object'
            ? (() => {
                const m = o['mark'] as Record<string, unknown>
                const cmd = m['cmd'] === 'edit' ? ('edit' as const) : m['cmd'] === 'drop' ? ('drop' as const) : null
                return cmd ? { mark: { hash: m['hash'], cmd } } : {}
              })()
            : {}),
          // UNTRUSTED:两档日期只认字面量,别的一律当"不改日期"。
          dates:
            o['dates'] === 'committer-is-author'
              ? ('committer-is-author' as const)
              : o['dates'] === 'now'
                ? ('now' as const)
                : undefined
        },
        pid
      )
    )
  })
  on(CH.git.sequencer, (_event, action: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(sequencerRun(action, pid))
  )
  /**
   * 改写停在半路的交互式 rebase 的 todo(阶段 7)。
   *
   * ⚠️ 渲染层只送 `{oid, cmd}`,**永远不送命令文本** —— todo 里的 `exec` 是直接跑 shell 的。
   * 白名单 + "oid 必须是现有 todo 里已有的"两道闸,细节见 git-rebase-todo.ts 的文件头。
   */
  on(CH.git.rebaseTodo, (_event, items: unknown, pid: unknown): Promise<GitOpResult> => {
    if (!Array.isArray(items)) return Promise.resolve({ ok: false, error: '参数不合法。' })
    const next: { oid: string; cmd: TodoCmd }[] = []
    for (const raw of items) {
      const o = (raw ?? {}) as Record<string, unknown>
      const oid = safeHash(o['oid'])
      const cmd = o['cmd']
      // UNTRUSTED:两样都只认字面量。`cmd` 落到白名单外 = 一条能跑 shell 的指令。
      if (!oid || typeof cmd !== 'string' || !(TODO_CMDS as readonly string[]).includes(cmd)) {
        return Promise.resolve({ ok: false, error: '参数不合法。' })
      }
      next.push({ oid, cmd: cmd as TodoCmd })
    }
    return afterWrite(rebaseTodoFor(dirForRequest(pid), next))
  })
}
