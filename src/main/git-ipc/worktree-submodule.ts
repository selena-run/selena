// ── 子模块(magit 的 `o`)与 subtree(magit 的 `O`)───────────────────────────
//
// 这两族解决的是同一件事(把**别人的仓库**放进自己的仓库),做法正相反:
//   · 子模块 —— 父仓库里只记一条"那个地址的那条 sha",内容不在父仓库的历史里。
//   · subtree —— 内容**真的合进来**,父仓库自己就是完整的,代价是历史里多一大段。
// 所以两张菜单**不合并**:它们唯一的共同点是"引入外部代码",而每一条命令、每一种失败方式
// 都不一样,合起来只会让人按错。
//
// P3-5(见 设计文档):本文件从 git-ipc.ts 原样搬来,收
// worktree(magit 的 `Z`)+ 子模块 / subtree 这两族共 10 条通道:
//   git:worktrees / git:worktree-add / git:worktree-move / git:worktree-remove
//   git:submodules / git:submodule-add / git:submodule-update / git:submodule-unpopulate /
//   git:submodule-remove / git:subtree
// 纯机械搬迁,注释与实现一字未改,只调整了 import 路径。
import { hookedTimeout } from '../git-run'
import { classifyNet } from '../git-classify'
import { git, gitWrite, gitNet, withRepoDir, opResult, NOT_REPO, BAD_INPUT, ERR_CAP, afterWrite, on } from './shared'
import { safeWorktreePath, safeSubmodulePath, safeGitUrl, safeBranchName, safeRef } from './args'
import type {
  WorktreeListResult,
  GitWorktree,
  GitOpResult,
  GitSubmoduleList,
  GitSubmodule,
  GitNetResult
} from '../../shared/git'
import { CH } from '../../shared/api/channels'

// ── worktree(magit 的 `Z`)──────────────────────────────────────────────────

/**
 * 列出这个仓库的所有 worktree。
 *
 * ⚠️ 走 `--porcelain`,不解析人类可读的那份:后者的列宽和标注(`(bare)`、`(detached HEAD)`)
 * 是**跟着 locale 和路径长度变的**,而 porcelain 是一行一个 `键 值`、以空行分组,稳定得多。
 */
async function worktreeList(pid: unknown): Promise<WorktreeListResult> {
  return withRepoDir<WorktreeListResult>(pid, { ok: false, items: [], error: '这个项目不是 git 仓库。' }, async (dir) => {
    const r = await git(['worktree', 'list', '--porcelain'], dir, true)
    if (!r.ok) return { ok: false, items: [], error: r.stderr.trim().slice(0, ERR_CAP) }
    const items: GitWorktree[] = []
    let cur: Partial<GitWorktree> = {}
    for (const line of r.stdout.split('\n')) {
      const t = line.trimEnd()
      if (!t) {
        if (cur.path) items.push({ path: cur.path, head: cur.head ?? '', branch: cur.branch ?? '', bare: !!cur.bare, locked: !!cur.locked })
        cur = {}
        continue
      }
      const sp = t.indexOf(' ')
      const key = sp < 0 ? t : t.slice(0, sp)
      const val = sp < 0 ? '' : t.slice(sp + 1)
      if (key === 'worktree') cur.path = val
      else if (key === 'HEAD') cur.head = val
      // porcelain 给的是全名(`refs/heads/main`),画出来要短的那个。
      else if (key === 'branch') cur.branch = val.startsWith('refs/heads/') ? val.slice('refs/heads/'.length) : val
      else if (key === 'bare') cur.bare = true
      else if (key === 'locked') cur.locked = true
    }
    if (cur.path) items.push({ path: cur.path, head: cur.head ?? '', branch: cur.branch ?? '', bare: !!cur.bare, locked: !!cur.locked })
    return { ok: true, items, error: '' }
  })
}

/**
 * 加一个 worktree(magit 的 `Z b` / `Z c`)。
 *
 * `branch` 给了就 checkout 那条已有分支;`newBranch` 给了就**新建一条**(`-b`)。两者互斥。
 *
 * ⚠️ 一条分支**不能同时在两个 worktree 里 checkout**(git 自己拦)。那句拒绝说的是
 * "already checked out at …",已经够清楚,这里不再包一层。
 */
async function worktreeAdd(
  path: unknown,
  opts: { branch?: unknown; newBranch?: unknown },
  pid: unknown
): Promise<GitOpResult> {
  const p = safeWorktreePath(path)
  if (!p) return { ok: false, error: '路径不能为空、不能以 - 开头、也不能有控制字符。' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const nb = opts.newBranch === undefined || opts.newBranch === null || opts.newBranch === '' ? null : safeBranchName(opts.newBranch)
    if (opts.newBranch && !nb) return { ok: false, error: '分支名不能包含空格或特殊字符。' }
    const br = opts.branch === undefined || opts.branch === null || opts.branch === '' ? null : safeRef(opts.branch)
    if (opts.branch && !br) return BAD_INPUT
    const args = ['worktree', 'add', ...(nb ? ['-b', nb] : []), p, ...(br && !nb ? [br] : [])]
    return opResult(await gitWrite(args, dir, ['post-checkout']))
  })
}

/** 挪一个 worktree(`git worktree move`)。 */
async function worktreeMove(from: unknown, to: unknown, pid: unknown): Promise<GitOpResult> {
  const a = safeWorktreePath(from)
  const b = safeWorktreePath(to)
  if (!a || !b) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    return opResult(await gitWrite(['worktree', 'move', a, b], dir))
  })
}

/**
 * 删一个 worktree。
 *
 * ⚠️ **不给 `--force`**:git 自己会拒绝一个还有未提交改动的 worktree,而那道拒绝正是这里
 * 要的。加上 `--force` 等于把"另一个目录里没提交的活儿"悄悄删掉 —— 那个目录当时可能根本
 * 没开着,人看不到自己丢了什么。
 */
async function worktreeRemove(path: unknown, pid: unknown): Promise<GitOpResult> {
  const p = safeWorktreePath(path)
  if (!p) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    return opResult(await gitWrite(['worktree', 'remove', p], dir))
  })
}

// ── 子模块(magit 的 `o`)与 subtree(magit 的 `O`)───────────────────────────
//
// 这两族解决的是同一件事(把**别人的仓库**放进自己的仓库),做法正相反:
//   · 子模块 —— 父仓库里只记一条"那个地址的那条 sha",内容不在父仓库的历史里。
//   · subtree —— 内容**真的合进来**,父仓库自己就是完整的,代价是历史里多一大段。
// 所以两张菜单**不合并**:它们唯一的共同点是"引入外部代码",而每一条命令、每一种失败方式
// 都不一样,合起来只会让人按错。

/**
 * 列出这个仓库的子模块。
 *
 * 两条命令拼出来:`submodule status` 给状态和 sha,`.gitmodules` 给地址。
 *
 * ⚠️ **`.gitmodules` 读不到不算失败**:一个仓库可以索引里有子模块条目而工作区没有那个文件
 * (刚 clone 还没 checkout、或者别人删了它)。那时地址是空串,别的照旧 —— 把整张表判失败
 * 的话人连"有哪几个子模块"都看不到了。
 */
async function submoduleList(pid: unknown): Promise<GitSubmoduleList> {
  return withRepoDir(pid, { ok: false, items: [], error: '这个项目不是 git 仓库。' }, async (dir) => {
    const st = await git(['submodule', 'status'], dir, true)
    if (!st.ok) return { ok: false, items: [], error: st.stderr.trim().slice(0, ERR_CAP) || '读不到子模块列表。' }
    // name → url。`--get-regexp` 在文件不存在时退 1(所以是 probe),空表就是空表。
    const cfg = await git(['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.(path|url)$'], dir, true)
    const byName = new Map<string, { path: string; url: string }>()
    if (cfg.ok) {
      for (const line of cfg.stdout.split('\n')) {
        const m = /^submodule\.(.+)\.(path|url) (.*)$/.exec(line.trim())
        if (!m) continue
        const e = byName.get(m[1]) ?? { path: '', url: '' }
        if (m[2] === 'path') e.path = m[3]
        else e.url = m[3]
        byName.set(m[1], e)
      }
    }
    const urlByPath = new Map<string, string>()
    for (const e of byName.values()) if (e.path) urlByPath.set(e.path, e.url)
    const items: GitSubmodule[] = []
    for (const raw of st.stdout.split('\n')) {
      // ⚠️ 行首那个字符**不能 trim 掉** —— 它就是状态(空格 = 一切正常)。所以只切行尾。
      const line = raw.replace(/\s+$/, '')
      if (!line) continue
      const m = /^([ +\-U])([0-9a-f]{40}) (.+?)(?: \((.+)\))?$/.exec(line)
      if (!m) continue
      const state = m[1] === '-' ? 'uninitialized' : m[1] === '+' ? 'modified' : m[1] === 'U' ? 'conflict' : 'ok'
      items.push({ path: m[3], url: urlByPath.get(m[3]) ?? '', sha: m[2], state, describe: m[4] ?? '' })
    }
    return { ok: true, items, error: '' }
  })
}

/**
 * 加一个子模块(magit 的 `o a`)。
 *
 * ⚠️ 这条**会联网**(它要去 clone 那个地址),所以走 {@link gitNet} 而不是 gitWrite ——
 * 走错档的后果是"一个私有仓库的 clone 卡在凭据提示上、10s 之后被当成本地写超时掐掉"。
 *
 * 成功之后 `.gitmodules` 和那个目录**都已经在索引里**(`submodule add` 自己 stage),
 * 摘要里要说出来 —— 否则人会以为还得自己 `s` 一下。
 */
async function submoduleAdd(url: unknown, path: unknown, pid: unknown): Promise<GitNetResult> {
  const u = safeGitUrl(url)
  if (!u) return { ok: false, error: '地址不能为空、不能有空格、也不能以 - 开头。' }
  const p = safeSubmodulePath(path)
  if (!p) return { ok: false, error: '路径要是仓库里的相对路径,不能以 - 或 / 开头、也不能有 ..。' }
  return withRepoDir<GitNetResult>(pid, { ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    const r = await gitNet(['submodule', 'add', '--', u, p], dir)
    if (!r.ok) return { ok: false, ...classifyNet(r.stderr, r.timedOut) }
    return { ok: true, summary: `加好了 ${p} → ${u}。.gitmodules 和这个目录**已经在暂存区里**,提交一下就固定下来了。` }
  })
}

/** `submodule` 那族的第二个参数:给了路径就只作用于它,没给就是全部。 */
function subPathArgs(path: unknown): { ok: boolean; args: string[]; one: string } {
  if (path === undefined || path === null || path === '') return { ok: true, args: [], one: '' }
  const p = safeSubmodulePath(path)
  if (!p) return { ok: false, args: [], one: '' }
  return { ok: true, args: ['--', p], one: p }
}

/**
 * 登记 / 拉起 / 更新 / 对地址(magit 的 `o r` / `o p` / `o u` / `o s`)—— 一个实现四种模式。
 *
 * · `register` = `submodule init`:只把 `.gitmodules` 里的地址抄进 `.git/config`,**不动盘上**。
 * · `populate` = `submodule update --init --recursive`:该 clone 的 clone,该 checkout 的 checkout。
 * · `update`   = `submodule update --recursive`:只把已经拉起来的那些挪到父仓库记的那条 sha。
 * · `sync`     = `submodule sync --recursive`:`.gitmodules` 里的地址改了之后,把 `.git/config`
 *               里那份**旧的**跟着改过来。
 *
 * ⚠️ `populate` 和 `update` 都可能联网(要 clone、要 fetch 缺的那条 sha),所以整族走
 * {@link gitNet}。`register` / `sync` 其实纯本地,但也走这一档 —— 多给点墙钟没有坏处,
 * 而按模式分档等于给自己留一个"哪天顺序改了就用错档"的坑。
 */
async function submoduleUpdate(
  mode: 'register' | 'populate' | 'update' | 'sync',
  path: unknown,
  pid: unknown
): Promise<GitNetResult> {
  const sub = subPathArgs(path)
  if (!sub.ok) return { ok: false, error: '路径要是仓库里的相对路径。' }
  return withRepoDir<GitNetResult>(pid, { ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    const args =
      mode === 'register'
        ? ['submodule', 'init', ...sub.args]
        : mode === 'sync'
          ? ['submodule', 'sync', '--recursive', ...sub.args]
          : ['submodule', 'update', ...(mode === 'populate' ? ['--init'] : []), '--recursive', ...sub.args]
    const r = await gitNet(args, dir)
    if (!r.ok) return { ok: false, ...classifyNet(r.stderr, r.timedOut) }
    const out = (r.stdout + r.stderr).trim()
    const who = sub.one || '所有子模块'
    const done =
      mode === 'register'
        ? `${who} 的地址抄进 .git/config 了(盘上还没动 —— 要内容按 p)。`
        : mode === 'sync'
          ? `${who} 的地址对过了。`
          : `${who} 更新完了。`
    return { ok: true, summary: out ? `${done}\n${out.split('\n').slice(0, 8).join('\n')}` : done }
  })
}

/**
 * 卸掉一个子模块的内容(magit 的 `o d`,`git submodule deinit`)—— **目录清空,登记还在**。
 *
 * ⚠️ **不给 `--force`**:子模块里有没提交的改动时 git 会拒绝,而那道拒绝正是要的 ——
 * 那些改动在父仓库里**一个字都没有**,删掉就是彻底没了(同 worktree remove 那条)。
 */
async function submoduleUnpopulate(path: unknown, pid: unknown): Promise<GitOpResult> {
  const p = safeSubmodulePath(path)
  if (!p) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    return opResult(await gitWrite(['submodule', 'deinit', '--', p], dir))
  })
}

/**
 * 彻底移掉一个子模块(magit 的 `o k`)—— deinit + `git rm`,两步。
 *
 * 🔴 要 `confirm === true`(同别的破坏性那几条):它把 `.gitmodules` 里那一条、索引里那一条
 * 和盘上那个目录**一起**去掉。
 *
 * ⚠️ 第一步成了、第二步没成时必须**说出来**:那时目录已经被清空、登记还在,是一个夹在中间
 * 的状态。不说的话人只看到一句"失败",然后发现自己的子模块目录空了。
 */
async function submoduleRemove(path: unknown, confirm: boolean, pid: unknown): Promise<GitOpResult> {
  if (confirm !== true) return { ok: false, error: '这一条要确认过才能跑。' }
  const p = safeSubmodulePath(path)
  if (!p) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const de = await gitWrite(['submodule', 'deinit', '--', p], dir)
    if (!de.ok) return opResult(de)
    const rm = await gitWrite(['rm', '--', p], dir)
    if (!rm.ok)
      return {
        ok: false,
        error: `${p} 里的内容已经卸掉了,但从索引里删这一步没成 —— 现在目录是空的、登记还在。\n${rm.stderr.trim().slice(0, ERR_CAP)}`
      }
    return { ok: true, error: '' }
  })
}

/**
 * subtree(magit 的 `O`)—— 把另一个仓库的内容**真的合进**这个仓库的一个子目录。
 *
 * 三种模式共用一个实现,差别只在子命令:
 * · `add`  第一次搬进来(那个目录**必须还不存在**,git 自己会拒)
 * · `pull` 把上游的新提交合进来
 * · `push` 把这个子目录里的改动推回它自己的仓库
 *
 * ⚠️ **`--squash` 只对 add / pull 有意义**,push 不认它(给了会被 git 骂)。这里按模式拼,
 * 不是把开关原样透传 —— 透传的话人在 push 那一屏打开 `-s` 会看到一句莫名其妙的报错。
 *
 * ⚠️ 三条**都联网**(repo 那一格可以是任意地址),一律走 {@link gitNet}。push 那条还额外
 * 给一档更长的墙钟 —— 它要先在本地把整个 subtree 的历史 split 出来,大仓库上那不是一两秒。
 */
async function subtreeOp(
  mode: 'add' | 'pull' | 'push',
  prefix: unknown,
  repo: unknown,
  ref: unknown,
  squash: boolean,
  pid: unknown
): Promise<GitNetResult> {
  const p = safeSubmodulePath(prefix)
  if (!p) return { ok: false, error: '子目录要是仓库里的相对路径,不能以 - 或 / 开头、也不能有 ..。' }
  const u = safeGitUrl(repo)
  if (!u) return { ok: false, error: '地址不能为空、不能有空格、也不能以 - 开头。' }
  const r = safeRef(ref)
  if (!r) return { ok: false, error: '要给一条 ref(分支名或标签)。' }
  return withRepoDir<GitNetResult>(pid, { ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    const args = ['subtree', mode, `--prefix=${p}`, ...(squash && mode !== 'push' ? ['--squash'] : []), '--', u, r]
    // ⚠️ push 那条要 `hookedTimeout('net', …, ['pre-push'])`:它跟 `P` 那边一样,墙钟里包着
    //    本地 pre-push 钩子(subtree push 最后就是一次真的 push)。add / pull 用默认的一档。
    const res = await gitNet(args, dir, mode === 'push' ? await hookedTimeout('net', dir, ['pre-push']) : undefined)
    if (!res.ok) return { ok: false, ...classifyNet(res.stderr, res.timedOut) }
    const out = (res.stdout + res.stderr).trim()
    const done =
      mode === 'add'
        ? `${u} 的 ${r} 合进 ${p}/ 了 —— 内容**在这个仓库的历史里**,不用再 init 什么。`
        : mode === 'pull'
          ? `${p}/ 跟 ${u} 的 ${r} 合过了。`
          : `${p}/ 里的改动推回 ${u} 的 ${r} 了。`
    return { ok: true, summary: out ? `${done}\n${out.split('\n').slice(0, 8).join('\n')}` : done }
  })
}

export function registerWorktreeSubmoduleHandlers(): void {
  on(CH.git.worktrees, (_e, pid: unknown) => worktreeList(pid))
  on(CH.git.worktreeAdd, (_e, path: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(worktreeAdd(path, { branch: o['branch'], newBranch: o['newBranch'] }, pid))
  })
  on(CH.git.worktreeMove, (_e, from: unknown, to: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(worktreeMove(from, to, pid))
  )
  on(CH.git.worktreeRemove, (_e, path: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(worktreeRemove(path, pid))
  )
  // ── 子模块 `o` / subtree `O` ────────────────────────────────────────────────
  // ⚠️ 这里的写操作**都过 afterWrite**,包括那几条"只动 .git/config"的(register / sync):
  //    它们改的是子模块状态的那一列,而那一列就长在状态页上。只有 `git:submodules` 是纯读。
  on(CH.git.submodules, (_e, pid: unknown): Promise<GitSubmoduleList> => submoduleList(pid))
  on(CH.git.submoduleAdd, (_e, url: unknown, path: unknown, pid: unknown): Promise<GitNetResult> =>
    afterWrite(submoduleAdd(url, path, pid))
  )
  on(CH.git.submoduleUpdate, (_e, mode: unknown, path: unknown, pid: unknown): Promise<GitNetResult> => {
    // UNTRUSTED:四档只认字面量,认不出来一律当 update(最温和的那档:不 init、不改地址)。
    const m = mode === 'register' ? 'register' : mode === 'populate' ? 'populate' : mode === 'sync' ? 'sync' : 'update'
    return afterWrite(submoduleUpdate(m, path, pid))
  })
  on(CH.git.submoduleUnpopulate, (_e, path: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(submoduleUnpopulate(path, pid))
  )
  on(CH.git.submoduleRemove, (_e, path: unknown, confirm: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(submoduleRemove(path, confirm === true, pid))
  )
  on(CH.git.subtree, (_e, mode: unknown, opts: unknown, pid: unknown): Promise<GitNetResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    // UNTRUSTED:认不出来的模式**不猜**——三条的后果差得太远(add 会新建目录、push 会往
    // 别人仓库写)。这里退到 add,是三条里唯一"目录已存在就自己拒绝"的那条。
    const m = mode === 'pull' ? 'pull' : mode === 'push' ? 'push' : 'add'
    return afterWrite(subtreeOp(m, o['prefix'], o['repo'], o['ref'], o['squash'] === true, pid))
  })
}
