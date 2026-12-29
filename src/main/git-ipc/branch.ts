// P3-5(见 设计文档)从 git-ipc.ts 拆出来的一域:分支操作 ——
// 列表 / 切换(含远程跟踪)/ 建 / 改名 / 删 / 重置 / spin-off 这 9 条通道。

import { hasHook } from '../git-run'
import { git, gitWrite, withRepoDir, opResult, NOT_REPO, BAD_INPUT, ERR_CAP, splitRefs, anythingModified, afterWrite, on } from './shared'
import { safeBranchName, safeHash, safeRef } from './args'
import type { GitBranchList, GitOpResult, GitRewriteResult } from '../../shared/git'
import { CH } from '../../shared/api/channels'

async function branchList(pid: unknown): Promise<GitBranchList> {
  return withRepoDir<GitBranchList>(pid, { isRepo: false, current: '', branches: [], remotes: [], ahead: 0, behind: 0, hasUpstream: false, prePushHook: false }, async (dir) => {
    const [cur, list, remoteList, counts, hook] = await Promise.all([
      git(['branch', '--show-current'], dir),
      git(['branch', '--format=%(refname:short)'], dir),
      // Remote-tracking refs only — read from what a previous fetch left in refs/remotes;
      // this never talks to the network. FULL refname (not :short) so the origin/HEAD alias
      // stays recognizable: :short renders refs/remotes/origin/HEAD as a bare 'origin'
      // (verified against git), which no HEAD-suffix filter would catch.
      git(['branch', '-r', '--format=%(refname)'], dir),
      // 领先 / 落后。⚠️ 读的是**上次 fetch 留下的** remote-tracking ref,**不联网** —— 所以
      // behind 是"上次取回来时落后几个"。没有 upstream 时这条会失败(退出码非 0),那正是
      // `hasUpstream:false` 的判据,不用另起一条命令去问。
      // 失败即答案:没有上游时这条必然非 0,那正是 hasUpstream:false 的判据。
      git(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], dir, true),
      // 「推送会先跑本地检查」也是界面要说的话之一(见 GitBranchList.prePushHook)。走 5s 记忆,
      // 所以常驻面板的每次刷新并不会真的各起一个 git。
      hasHook(dir, 'pre-push')
    ])
    // 输出形如 `3\t5`:左边是 upstream 独有的(= 我落后几个),右边是 HEAD 独有的(= 我领先几个)。
    const lr = /^(\d+)\s+(\d+)/.exec(counts.stdout.trim())
    return {
      isRepo: true,
      current: cur.stdout.trim(),
      branches: splitRefs(list.stdout),
      // Drop the origin/HEAD alias — it points at the remote's default branch rather than
      // being a branch of its own, so listing it would just duplicate that entry.
      remotes: splitRefs(remoteList.stdout)
        .filter((r) => r.startsWith('refs/remotes/') && !r.endsWith('/HEAD'))
        .map((r) => r.slice('refs/remotes/'.length)),
      behind: counts.ok && lr ? Number(lr[1]) : 0,
      ahead: counts.ok && lr ? Number(lr[2]) : 0,
      hasUpstream: counts.ok && !!lr,
      prePushHook: hook
    }
  })
}

// ── 分支的另外几条(magit 的 `b s` / `b S` / `b x` / `X b`)──────────────────

/**
 * 把一条分支重置到别处(magit 的 `b x` / `X b` —— 它们是**同一条命令**)。
 *
 * ⚠️ 分两条路,照 magit:
 *  · 不是当前分支 → `update-ref`,**工作区一个字节不动**(所以不用确认);
 *  · 是当前分支   → 那就是 `reset --hard`,**会丢掉没提交的改动** ⇒ 必须显式确认。
 *
 * 混成一条(比如一律 `branch --force`)是不行的:git 拒绝 `branch --force` 当前分支,
 * 而那句拒绝说的是 refs 那一层的话,和人按下去想做的事对不上。
 */
async function branchReset(
  name: unknown,
  to: unknown,
  confirmDestructive: boolean,
  pid: unknown
): Promise<GitRewriteResult> {
  const n = safeBranchName(name)
  const t = safeRef(to)
  if (!n || !t) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const at = await git(['rev-parse', '--verify', '-q', `${t}^{commit}`], dir, true)
    if (!at.ok) return { ok: false, error: `解析不出 ${t} 是哪条提交。`, kind: 'not-found' }
    const exists = await git(['show-ref', '--verify', '--quiet', `refs/heads/${n}`], dir, true)
    if (!exists.ok) return { ok: false, error: `没有一条叫 ${n} 的本地分支。`, kind: 'not-found' }
    const cur = (await git(['branch', '--show-current'], dir)).stdout.trim()
    const before = await git(['rev-parse', '--verify', '-q', `refs/heads/${n}`], dir, true)
    const previous = before.ok ? before.stdout.trim() : ''

    if (n !== cur) {
      const r = await gitWrite(['update-ref', '-m', `reset: moving to ${t}`, `refs/heads/${n}`, at.stdout.trim()], dir)
      const out = opResult(r)
      return out.ok && previous ? { ...out, previous } : out
    }
    // 当前分支 = reset --hard。⚠️ 这道闸和 resetTo 那条同一个理由:界面那道两步确认是好看,
    //    这道才是防线(有人绕过界面直接调这条通道时,它是唯一挡得住的东西)。
    if (await anythingModified(dir)) {
      if (!confirmDestructive)
        return { ok: false, error: `${n} 就是当前分支,重置它等于 reset --hard —— 工作区里没提交的东西会丢,必须显式确认。` }
    }
    const r = await gitWrite(['reset', '--hard', at.stdout.trim()], dir)
    const out = opResult(r)
    return out.ok && previous ? { ...out, previous } : out
  })
}

/**
 * 把当前分支上**还没推**的那几条甩成一条新分支(magit 的 `b s` spin-off / `b S` spin-out)。
 *
 * 做完之后:新分支拿着那几条提交,**原分支退回到它和上游的分叉点**。
 *
 * ⚠️ `checkout: false`(spin-out)在工作区脏时会**自动变成 spin-off**(照 magit)。理由是
 * 留在原分支就得 `reset --hard` 把原分支退回去 —— 那会丢掉没提交的改动。切过去则用
 * `update-ref` 退原分支,工作区一个字节不动。这个自动切换必须**说出来**,不然人会以为
 * "我明明按的是 S 却切过去了"。
 *
 * ⚠️ 没有上游时**只建分支、不退原分支**:没有上游就没有"哪几条还没推"这个概念,
 * 硬退到某处等于凭空丢提交。
 */
async function branchSpinoff(name: unknown, checkout: boolean, pid: unknown): Promise<GitOpResult> {
  const n = safeBranchName(name)
  if (!n) return { ok: false, error: '分支名不能为空,且不能包含空格或特殊字符' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    if ((await git(['show-ref', '--verify', '--quiet', `refs/heads/${n}`], dir, true)).ok)
      return { ok: false, error: `已经有一条叫 ${n} 的分支了。` }

    let stayed = ''
    let co = checkout
    if (!co && (await anythingModified(dir))) {
      co = true
      stayed = '(工作区还有没提交的改动,所以**切过去了** —— 留在原地要 reset --hard,那会丢掉它们)'
    }
    const cur = (await git(['branch', '--show-current'], dir)).stdout.trim()
    if (!cur) {
      // detached:只建一条,没有"原分支"可退。
      const r = await gitWrite(co ? ['checkout', '-b', n] : ['branch', n], dir, co ? ['post-checkout'] : [])
      const out = opResult(r)
      return out.ok && stayed ? { ...out, note: stayed } : out
    }
    const mk = await gitWrite(co ? ['checkout', '-b', n, cur] : ['branch', n, cur], dir, co ? ['post-checkout'] : [])
    if (!mk.ok) return opResult(mk)

    const up = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${cur}@{upstream}`], dir, true)
    if (!up.ok || !up.stdout.trim()) return { ok: true, error: '', ...(stayed ? { note: stayed } : {}) }
    const upstream = up.stdout.trim()
    // 新分支跟上同一个上游(照 magit)——不然它一建出来就"没有上游",而它装的正是要推的东西。
    await gitWrite(['branch', '--set-upstream-to', upstream, n], dir)
    const mb = await git(['merge-base', cur, upstream], dir, true)
    const base = mb.ok ? mb.stdout.trim() : ''
    const head = (await git(['rev-parse', 'HEAD'], dir, true)).stdout.trim()
    // 分叉点就是当前位置 = 一条没推的提交都没有,没什么可退的。
    if (!base || base === head) return { ok: true, error: '', ...(stayed ? { note: stayed } : {}) }
    const back = co
      ? // 已经切走了,原分支只是一个 ref —— 动 ref 不碰工作区。
        await gitWrite(['update-ref', '-m', `reset: moving to ${base}`, `refs/heads/${cur}`, base], dir)
      : // 还在原分支上,只能 reset --hard(上面那道闸保证了工作区是干净的)。
        await gitWrite(['reset', '--hard', base], dir)
    if (!back.ok) return { ok: false, error: `${n} 建好了,但原分支 ${cur} 没退回去:${back.stderr.trim()}`.slice(0, ERR_CAP) }
    return { ok: true, error: '', ...(stayed ? { note: stayed } : {}) }
  })
}

async function checkoutBranch(name: unknown, pid: unknown): Promise<GitOpResult> {
  const n = safeBranchName(name)
  if (!n) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // 切分支会跑 post-checkout —— 配了 LFS 的仓库那一下要 smudge 整棵树,可以很慢。
    return opResult(await gitWrite(['checkout', n], dir, ['post-checkout']))
  })
}

/**
 * Switch to a REMOTE-tracking branch ('origin/main') the useful way: check out the local
 * branch of the same name if it already exists, else create one that tracks the remote
 * ref. Plain `checkout origin/main` would leave a detached HEAD, which is never what the
 * user meant by clicking a branch. No network involved (see 不做清单 — no fetch).
 */
async function checkoutRemoteBranch(remoteRef: unknown, pid: unknown): Promise<GitOpResult> {
  const r = safeBranchName(remoteRef)
  if (!r) return BAD_INPUT
  const slash = r.indexOf('/')
  const local = slash > 0 ? r.slice(slash + 1) : ''
  if (!local) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // Must really be a remote-tracking ref — keeps this op from becoming a generic
    // "check out any refish string" primitive.
    if (!(await git(['show-ref', '--verify', '--quiet', `refs/remotes/${r}`], dir)).ok)
      return { ok: false, error: `找不到远程分支 ${r}(可能已经被删除,刷新试试)` }
    // 失败即答案:本地还没有这个同名分支 ⇒ 要 checkout -b --track。
    const hasLocal = await git(['show-ref', '--verify', '--quiet', `refs/heads/${local}`], dir, true)
    if (hasLocal.ok) return opResult(await gitWrite(['checkout', local], dir, ['post-checkout']))
    return opResult(await gitWrite(['checkout', '-b', local, '--track', r], dir, ['post-checkout']))
  })
}

async function createBranch(name: unknown, pid: unknown, checkout = true): Promise<GitOpResult> {
  const n = safeBranchName(name)
  if (!n) return { ok: false, error: '分支名不能为空,且不能包含空格或特殊字符' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // ⚠️ 不切过去的那一条(magit 的 `b n`)**不跑 post-checkout** —— 它压根没 checkout。
    //    钩子清单跟着空,否则配了 LFS 的仓库会为一条 `git branch` 白等一次 smudge 的宽限。
    return checkout
      ? opResult(await gitWrite(['checkout', '-b', n], dir, ['post-checkout']))
      : opResult(await gitWrite(['branch', n], dir))
  })
}

/**
 * `git branch -m <old> <new>` —— 改名。
 *
 * ⚠️ 用 `-m` 不是 `-M`:`-M` 会**覆盖**一个已经存在的同名分支,而那是不可逆的丢失。
 * 重名时让 git 自己拒绝,把"要不要覆盖"留给人去终端决定。
 */
async function renameBranch(from: unknown, to: unknown, pid: unknown): Promise<GitOpResult> {
  const a = safeBranchName(from)
  const b = safeBranchName(to)
  if (!a || !b) return { ok: false, error: '分支名不能为空,且不能包含空格或特殊字符' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    return opResult(await gitWrite(['branch', '-m', a, b], dir))
  })
}

async function deleteBranch(name: unknown, pid: unknown): Promise<GitOpResult> {
  const n = safeBranchName(name)
  if (!n) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // -d only (safe delete): git refuses the current branch and unmerged work itself.
    return opResult(await gitWrite(['branch', '-d', n], dir))
  })
}

/** Create + switch to a branch rooted at a specific commit (graph row action). */
async function createBranchAt(name: unknown, hash: unknown, pid: unknown): Promise<GitOpResult> {
  const n = safeBranchName(name)
  const h = safeHash(hash)
  if (!n) return { ok: false, error: '分支名不能为空,且不能包含空格或特殊字符' }
  if (!h) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    return opResult(await gitWrite(['checkout', '-b', n, h], dir, ['post-checkout']))
  })
}

export function registerBranchHandlers(): void {
  on(CH.git.branches, (_event, pid: unknown): Promise<GitBranchList> => branchList(pid))
  on(CH.git.checkout, (_event, name: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(checkoutBranch(name, pid))
  )
  on(CH.git.checkoutRemote, (_event, ref: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(checkoutRemoteBranch(ref, pid))
  )
  on(CH.git.createBranch, (_event, name: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    // ⚠️ `checkout` 默认 **true**(`!== false` 不是 `=== true`):不给 opts 时就是老行为
    //    「新建并切过去」。写成 `=== true` 的话一次漏传会静默变成"建了但没切",而人看着
    //    还在原来的分支上,只会以为这个键坏了。
    const o = (opts ?? {}) as Record<string, unknown>
    return createBranch(name, pid, o['checkout'] !== false)
  })
  on(CH.git.deleteBranch, (_event, name: unknown, pid: unknown): Promise<GitOpResult> =>
    deleteBranch(name, pid)
  )
  on(CH.git.renameBranch, (_event, from: unknown, to: unknown, pid: unknown): Promise<GitOpResult> =>
    renameBranch(from, to, pid)
  )
  on(CH.git.branchReset, (_e, name: unknown, to: unknown, opts: unknown, pid: unknown): Promise<GitRewriteResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    // UNTRUSTED:确认位只认字面 true(同 reset --hard / discard 那两条)。
    return afterWrite(branchReset(name, to, o['confirmDestructive'] === true, pid))
  })
  on(CH.git.branchSpinoff, (_e, name: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    // ⚠️ `checkout` 默认 **true**(spin-off);`false` 才是 spin-out。同 create-branch 那条。
    return afterWrite(branchSpinoff(name, o['checkout'] !== false, pid))
  })
  on(CH.git.createBranchAt, (_event, name: unknown, hash: unknown, pid: unknown): Promise<GitOpResult> =>
    createBranchAt(name, hash, pid)
  )
}
