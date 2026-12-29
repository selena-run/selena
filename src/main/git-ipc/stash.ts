// P3-5(见 设计文档)从 git-ipc.ts 拆出来的一域:
// stash(「放一边」/储藏)—— push/list/pop/apply/drop 这套常规操作,加上 magit 风格的
// 快照(z Z)、只存一半(z w / z I / z W)、拿 stash 开分支(z b / z B)、导出补丁(z f)。
import { join } from 'node:path'
import { hookedTimeout, run, type GitRun } from '../git-run'
import { gitUnlink, gitWriteFile } from '../git-fs'
import { repoLayout } from '../git-state'
import type { GitOpResult, GitStashEntry, GitStashList } from '../../shared/git'
import { git, gitWrite, withRepoDir, opResult, NOT_REPO, BAD_INPUT, ERR_CAP, afterWrite, on } from './shared'
import { safeStashIndex, safeHash, safeBranchName } from './args'
import { CH } from '../../shared/api/channels'

// ── 储藏的另外几条(magit 的 `z Z` / `z b` / `z B` / `z f`)───────────────────

/**
 * **快照**:存一份 stash,但工作区一个字节不动(magit 的 `z Z`)。
 *
 * ⚠️ 两步,照 magit:`git stash create` 造出那个 commit(它**不动**工作区、也不写 refs/stash),
 * 再 `git stash store` 把它挂进 refs/stash。一步的 `git stash push` 做不到这件事 —— 它一定会
 * 把工作区清掉,而"存个档继续干"正是这一条的全部用处。
 *
 * ⚠️ 工作区干净时 `stash create` 输出**空串**且退出码是 0 —— 那不是失败,是"没什么可存的"。
 * 不特判的话会往 `stash store` 送一个空 sha,git 报的是一句 refs 那层的话。
 */
async function stashSnapshot(pid: unknown, message: unknown): Promise<GitOpResult> {
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const msg = typeof message === 'string' && message.trim() ? message.trim().slice(0, 500) : '快照'
    const made = await gitWrite(['stash', 'create', msg], dir)
    if (!made.ok) return opResult(made)
    const sha = made.stdout.trim()
    if (!sha) return { ok: false, error: '工作区是干净的,没什么可存的。', kind: 'nothing-to-do' }
    return opResult(await gitWrite(['stash', 'store', '-m', msg, sha], dir))
  })
}

/** 跑一条**指向临时索引**的 git —— 真索引全程不被碰。见 {@link stashHalf}。 */
async function gitTmpIndex(args: string[], dir: string, tmp: string, stdin?: string): Promise<GitRun> {
  return run(args, {
    cwd: dir,
    class: 'write',
    env: 'no-edit',
    timeoutMs: await hookedTimeout('write', dir, []),
    extraEnv: { GIT_INDEX_FILE: tmp },
    ...(stdin === undefined ? {} : { stdin })
  })
}

/**
 * **只存一半**(magit 的 `z w` / `z I` / `z W`)—— git 原生做不到,这一条是手工拼出来的。
 *
 * ⚠️ 为什么非要手工拼(2026-08-14 实测):`git stash create` 造的那个 commit **一定**含索引 +
 * 工作区两份,git 也没有 `--unstaged` 这种开关(`--staged` 是 2.35 才加的,反向的至今没有)。
 * 所以「只存没暂存的那半」在 porcelain 里根本无从表达。
 *
 * 一条 stash 就是一个**三父提交**:`tree` = 取回时工作区该长的样子,`^1` = 当时的 HEAD(应用时
 * 的比较基准),`^2` = 当时的索引,`^3`(可选)= 未跟踪的那些文件。**取回时 git 做的是
 * `diff(^1, 那个 commit)`** —— 所以"只存哪一半"这件事,全落在**把 `^1` 指到哪儿**上:
 *
 *  · `part: 'index'` (`z I`) —— `^1 = HEAD`,tree = 索引的树。差集正好是**已暂存**的那半。
 *  · `part: 'worktree'` (`z w` / `z W`) —— 先拿索引的树造一个 `pre-stash index` 提交当 `^1`,
 *    tree = 工作区的树。差集正好是**改了但没暂存**的那半;`^2` 与 `^1` 同树,所以
 *    `stash apply --index` 不会凭空多暂存点什么。这个 `pre-stash index` 是照 magit 的
 *    `magit-stash-create` 抄的,不是我们发明的。
 *
 * ⚠️ 工作区那棵树走**临时索引**:`read-tree` 读进索引的树、再 `add -u` 把工作区的改动叠上去、
 * `write-tree`。真索引全程没被碰过 —— 这正是 `z W`(快照)敢说"一个字节不动"的实现方式。
 *
 * ⚠️ `keep: false`(只有 `z w` 给)才动工作区,而且做法是 `checkout -- .`(按索引还原)**不是**
 * `reset --hard`(那会把索引也清掉,正好毁掉这条命令的全部意义)。这一步**在存进 refs/stash
 * 之后**,所以它失败时 stash 已经在了 —— 必须报成"存下了但没清干净",不能报成一句"失败了",
 * 否则人会重按一次,于是存出两条一样的 stash。
 *
 * ⚠️ 未跟踪的文件只对**工作区那半**有意义(未跟踪按定义就不在索引里)。`part: 'index'` 时
 * `-u` / `-a` 一律当没给。
 */
async function stashHalf(
  pid: unknown,
  part: 'index' | 'worktree',
  keep: boolean,
  include: 'none' | 'untracked' | 'all',
  message: unknown
): Promise<GitOpResult> {
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    const untracked = part === 'index' ? 'none' : include

    // 手工拼要有 HEAD 当 `^1`。空仓库上这条路走不通 —— 说清楚是**为什么**,别甩 rev-parse 的话。
    const head = await git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], dir, true)
    if (!head.ok)
      return { ok: false, error: '这个仓库还没有第一个提交 —— 手工拼 stash 要拿 HEAD 当基准。先提交一次。', kind: 'nothing-to-do' }
    const headSha = head.stdout.trim()

    // 有没有可存的。⚠️ 用 `--name-only` 看有没有输出,不用 `--quiet` 看退出码 —— 后者的"1"和
    //    "128"(真出错)在 {@link git} 的 `ok` 里长得一模一样。
    const changed = await git(['diff', '--name-only', ...(part === 'index' ? ['--cached'] : []), '--'], dir)
    if (!changed.ok) return opResult(changed)
    let untrackedList: string[] = []
    if (untracked !== 'none') {
      const ls = await git(['ls-files', '-o', '-z', ...(untracked === 'all' ? [] : ['--exclude-standard'])], layout.root)
      if (!ls.ok) return opResult(ls)
      untrackedList = ls.stdout.split('\0').filter((s) => s !== '')
    }
    if (!changed.stdout.trim() && untrackedList.length === 0)
      return {
        ok: false,
        error:
          part === 'index'
            ? '没有已暂存的改动 —— 没什么可存的。'
            : untracked === 'none'
              ? '没有「改了但没暂存」的改动 —— 没什么可存的(未跟踪的文件要开 -u 才算)。'
              : '没有「改了但没暂存」的改动,也没有未跟踪的文件。',
        kind: 'nothing-to-do'
      }

    const branch = await git(['symbolic-ref', '--short', '-q', 'HEAD'], dir, true)
    const desc = await git(['log', '-1', '--format=%h %s', headSha], dir)
    const on = branch.ok && branch.stdout.trim() ? branch.stdout.trim() : `(游离) ${headSha.slice(0, 7)}`
    // ⚠️ 说明里写死「只索引」/「只工作区」:这两条存出来的 stash 从列表上看和整条的一模一样,
    //    而取回时的差别是**真的会不一样**。不标的话,三天后没人分得清哪条是哪条。
    const what = part === 'index' ? '只索引' : '只工作区'
    const msg =
      typeof message === 'string' && message.trim()
        ? message.trim().slice(0, 500)
        : `${what} on ${on}: ${desc.stdout.trim()}`.slice(0, 500)

    const tmp = join(layout.gitDir, `selena-stash-index-${process.pid}`)
    const tmpU = join(layout.gitDir, `selena-stash-untracked-${process.pid}`)
    const rmTmp = async (p: string): Promise<void> => {
      await gitUnlink(p) // 没生成出来 / 已经没了,都不是问题
    }
    try {
      // 索引那棵树。冲突没解完时 write-tree 会拒绝 —— 那条错原样报出去就是对的。
      const iTreeR = await gitWrite(['write-tree'], dir)
      if (!iTreeR.ok) return opResult(iTreeR)
      const iTree = iTreeR.stdout.trim()

      // `^1`(比较基准)和这条 stash 的 tree —— 「只存哪一半」全在这两行上。
      let base = headSha
      let stashTree = iTree
      if (part === 'worktree') {
        const pre = await gitWrite(['commit-tree', '--no-gpg-sign', iTree, '-p', headSha, '-m', 'pre-stash index'], dir)
        if (!pre.ok) return opResult(pre)
        base = pre.stdout.trim()
        // ⚠️ 必须 **await**:下一句 `read-tree` 要往这个路径上重新造索引,删还没做完就先造,
        //    远程那支(一趟 RPC)会把刚写好的那份删掉。
        await rmTmp(tmp)
        const read = await gitTmpIndex(['read-tree', iTree], dir, tmp)
        if (!read.ok) return opResult(read)
        // `add -u`:把**已跟踪文件**在工作区里的样子叠上去(未跟踪的不进来,它们走 `^3`)。
        const addU = await gitTmpIndex(['add', '-u'], layout.root, tmp)
        if (!addU.ok) return opResult(addU)
        const wTree = await gitTmpIndex(['write-tree'], dir, tmp)
        if (!wTree.ok) return opResult(wTree)
        stashTree = wTree.stdout.trim()
      }

      const indexCommit = await gitWrite(['commit-tree', '--no-gpg-sign', iTree, '-p', base, '-m', `index on ${on}`], dir)
      if (!indexCommit.ok) return opResult(indexCommit)

      // `^3`:未跟踪的那些文件自成一棵树、一个**无父**提交 —— 和 git 自己的 stash 一个形状,
      // 所以 `git stash apply` / `pop` 认得出来、会把它们铺回去。
      let untrackedCommit = ''
      if (untrackedList.length) {
        await rmTmp(tmpU) // 同上:删要在 update-index 造它之前做完
        // ⚠️ 走 stdin 不走 argv:未跟踪的文件在 `-a` 档下可以是十万个(node_modules),
        //    拼进 argv 会直接撞 E2BIG。
        const upd = await gitTmpIndex(
          ['update-index', '-z', '--add', '--remove', '--stdin'],
          layout.root,
          tmpU,
          untrackedList.join('\0')
        )
        if (!upd.ok) return opResult(upd)
        const uTree = await gitTmpIndex(['write-tree'], dir, tmpU)
        if (!uTree.ok) return opResult(uTree)
        const uc = await gitWrite(['commit-tree', '--no-gpg-sign', uTree.stdout.trim(), '-m', `untracked files on ${on}`], dir)
        if (!uc.ok) return opResult(uc)
        untrackedCommit = uc.stdout.trim()
      }

      const made = await gitWrite(
        [
          'commit-tree',
          '--no-gpg-sign',
          stashTree,
          '-p',
          base,
          '-p',
          indexCommit.stdout.trim(),
          ...(untrackedCommit ? ['-p', untrackedCommit] : []),
          '-m',
          msg
        ],
        dir
      )
      if (!made.ok) return opResult(made)
      const sha = made.stdout.trim()
      const stored = await gitWrite(['stash', 'store', '-m', msg, sha], dir)
      if (!stored.ok) return opResult(stored)

      // 到这儿为止一个字节都没动过工作区。下面这段只有 `z w` 会走。
      if (keep)
        return {
          ok: true,
          error: '',
          note: `存了一份「${what}」的快照(${sha.slice(0, 7)})—— 工作区和索引一个字节没动。按 z p 取回。`
        }

      const co = await gitWrite(['checkout', '--', '.'], layout.root)
      if (!co.ok)
        return {
          ok: false,
          error: `已经存进「放一边的改动」了(${sha.slice(0, 7)}),但把工作区按索引还原那一步失败了 —— **别重按**,再按一次会存出第二条。原因:${co.stderr.trim().slice(0, ERR_CAP)}`
        }
      if (untrackedList.length) {
        const cl = await gitWrite(['clean', '--force', '-d', ...(untracked === 'all' ? ['-x'] : [])], layout.root)
        if (!cl.ok)
          return {
            ok: false,
            error: `已经存进「放一边的改动」了(${sha.slice(0, 7)}),工作区也还原了,但未跟踪的那些文件没删掉 —— **别重按**。原因:${cl.stderr.trim().slice(0, ERR_CAP)}`
          }
      }
      return {
        ok: true,
        error: '',
        note: `把「改了但没暂存」的那半放一边了(${sha.slice(0, 7)})—— **已暂存的还在索引里**。按 z p 取回。`
      }
    } finally {
      await rmTmp(tmp)
      await rmTmp(tmpU)
    }
  })
}

/**
 * 拿一条 stash 开一条新分支(magit 的 `z b` / `z B`)。
 *
 * ⚠️ 两条**不是同一件事**,差别在**从哪儿长**:
 *  · `here=false`(`z b`)= `git stash branch` —— 从**那条 stash 被造出来时**的提交上长。
 *    这是"当时那个上下文"的正确还原,而且 git 会在应用干净时顺手把 stash 删掉。
 *  · `here=true`(`z B`)= 从**当前 HEAD** 长一条,再把 stash 应用上去。
 * 混成一条的话,`z b` 会把改动落在一个和当时完全不同的基线上 —— 冲突或者更糟:悄悄合得上。
 */
async function stashBranch(name: unknown, index: unknown, here: boolean, pid: unknown): Promise<GitOpResult> {
  const n = safeBranchName(name)
  if (!n) return { ok: false, error: '分支名不能为空,且不能包含空格或特殊字符' }
  const i = typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : null
  if (i === null) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const ref = `stash@{${i}}`
    if (!here) return opResult(await gitWrite(['stash', 'branch', n, ref], dir, ['post-checkout']))
    const co = await gitWrite(['checkout', '-b', n], dir, ['post-checkout'])
    if (!co.ok) return opResult(co)
    return opResult(await gitWrite(['stash', 'apply', ref], dir))
  })
}

/**
 * 把一条 stash 写成 .patch(magit 的 `z f`)。
 *
 * ⚠️ 文件落在**仓库根**,名字照 magit 的 `0001-<标题>.patch`。落点必须回给界面 —— 一个
 * "导出成功"却不说导到哪儿的提示等于没导。
 * ⚠️ 文件名里的标题过一遍闸(只留字母数字和短横):stash 的说明是用户写的,里面可能有 `/`。
 */
async function stashFormatPatch(index: unknown, pid: unknown): Promise<GitOpResult & { path?: string }> {
  const i = typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : null
  if (i === null) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const ref = `stash@{${i}}`
    const subject = await git(['show', '-s', '--format=%f', ref], dir, true)
    if (!subject.ok) return { ok: false, error: `没有 ${ref} 这一条储藏。`, kind: 'not-found' }
    const slug = (subject.stdout.trim() || 'stash').replace(/[^A-Za-z0-9\u4e00-\u9fa5_-]/g, '-').slice(0, 60)
    const body = await git(['stash', 'show', '-p', ref], dir, true)
    if (!body.ok) return { ok: false, error: (body.stderr.trim() || '导不出来。').slice(0, ERR_CAP) }
    const file = join(dir, `0001-${slug}.patch`)
    // ⚠️ 走原子写(`.tmp` + rename)而不是裸 `writeFileSync`:后者先截断再写,进程中途死掉会
    //    留下**半截补丁** —— 而一份半截的 .patch 应用上去比没有更糟(它可能只打一半)。
    if (!(await gitWriteFile(file, body.stdout))) return { ok: false, error: `写不出补丁文件到 ${file}。` }
    return { ok: true, error: '', path: file }
  })
}

// ── Stash(「放一边」)─────────────────────────────────────────────────────────

async function stashPush(
  pid: unknown,
  opts: { include?: 'untracked' | 'all' | 'none'; scope?: 'both' | 'index' | 'keep-index' } = {}
): Promise<GitOpResult> {
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const scope = opts.scope ?? 'both'
    // ⚠️ `--staged` 和 `-u` 不能同用(未跟踪的文件按定义就不在索引里,git 会直接拒绝)。
    //    这不是"顺手兼容一下",是**这两个开关的语义本来就不相交**。
    const include = scope === 'index' ? 'none' : (opts.include ?? 'untracked')
    const args = ['stash', 'push']
    if (include === 'untracked') args.push('-u')
    else if (include === 'all') args.push('-a')
    if (scope === 'index') args.push('--staged')
    else if (scope === 'keep-index') args.push('--keep-index')
    // -u includes untracked files; "No local changes" exits 0 (harmless no-op).
    const r = await gitWrite(args, dir)
    // ⚠️ `--staged` 是 **git 2.35** 才有的。老版本上 git 甩的是一整段 usage —— 照原样显示的话
    //    人只会以为"这个功能坏了"。翻译成一句说清"是 git 太老"的话,并指出替代路径。
    if (!r.ok && scope === 'index' && /unknown option|usage: git stash/i.test(r.stderr))
      return { ok: false, error: '这台机器上的 git 太老,没有 `stash push --staged`(它是 2.35 才有的)。先用 z z 整个放一边。' }
    return opResult(r)
  })
}

/**
 * ⚠️ 「读不到」和「一条都没有」**必须分开报**(见 {@link GitStashList})。
 *
 * 这一条比 log 那条更要紧:界面上「放一边的改动」整段是读不到就不画的,于是一次失败
 * 长得和「你没有 stash」一模一样 —— 而人会照着这个结论去做下一步(比如放心地切分支)。
 */
async function stashList(pid: unknown): Promise<GitStashList> {
  return withRepoDir(pid, { ok: false, entries: [], error: '当前项目不是 git 仓库' }, async (dir) => {
    // %H = the stash commit itself. It's what makes 丢掉 safe (see stashDrop) — and it's
    // also the only way back after one: `git stash apply <sha>` still works until gc.
    const r = await git(['stash', 'list', '--format=%gd\x1f%at\x1f%H\x1f%gs\x1e'], dir)
    if (!r.ok) return { ok: false, entries: [], error: r.stderr.trim().slice(0, ERR_CAP) || '读取「放一边的改动」失败' }
    const out: GitStashEntry[] = []
    for (const rec of r.stdout.split('\x1e')) {
      const f = rec.replace(/^\n/, '').split('\x1f')
      if (f.length < 4) continue
      const m = /stash@\{(\d+)\}/.exec(f[0])
      if (!m) continue
      out.push({ index: Number(m[1]), date: Number(f[1]) || 0, hash: f[2], message: f[3] })
    }
    return { ok: true, entries: out, error: '' }
  })
}

async function stashPop(index: unknown, hash: unknown, pid: unknown): Promise<GitOpResult> {
  return stashUse('pop', index, hash, pid)
}

/**
 * 「丢掉」— `git stash drop stash@{N}`。
 *
 * ⚠️ **索引会滑动**:丢掉 stash@{0} 之后,原来的 stash@{1} 就变成了 stash@{0}。所以光凭
 * 一个下标丢东西是不安全的 —— 面板上那份列表但凡旧了一点(在终端里 pop 过一次就够了),
 * 同一个下标指的已经是**另一条**改动,而这一下不可逆。因此调用方必须把当初列表里那条的
 * **stash 提交 sha** 一起带上,这里先 rev-parse 回读比对,不是同一条就拒绝执行、让用户刷新
 * 后重来。这不是理论风险:本仓 2026-07 就靠 `git diff <被 drop 的 stash 提交>` 才把误丢的
 * 东西复原回来。
 */
async function stashDrop(index: unknown, hash: unknown, pid: unknown): Promise<GitOpResult> {
  const i = safeStashIndex(index)
  const h = safeHash(hash)
  if (i === null || !h) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const at = await git(['rev-parse', '--verify', '-q', `stash@{${i}}^{commit}`], dir)
    if (!at.ok) return { ok: false, error: '这条改动已经不在了(可能刚在别处取回或丢掉),刷新一下再看。' }
    // startsWith, not ===: safeHash also lets a short sha through, and a prefix is still
    // an unambiguous "同一条" (git's own abbreviations work the same way).
    if (!at.stdout.trim().startsWith(h.toLowerCase()))
      return { ok: false, error: '列表旧了 —— 这个位置上现在是另一条改动。刷新一下再确认要丢哪条。' }
    return opResult(await gitWrite(['stash', 'drop', `stash@{${i}}`], dir))
  })
}

/**
 * 「应用」— `git stash apply stash@{N}`。与 pop 的区别只有一个:**那条 stash 留着**。
 *
 * 为什么要它:pop 之后如果合出来的结果不对,那条改动已经从列表里消失了(只剩 reflog 里的
 * 悬空提交)。apply 是"先试试看"的正确工具 —— magit 的 `z a` 与 `z p` 并排存在就是这个理由。
 */
async function stashApply(index: unknown, hash: unknown, pid: unknown): Promise<GitOpResult> {
  return stashUse('apply', index, hash, pid)
}

/**
 * pop / apply 共用的那一段:**先按 sha 回读校验,再动手**。
 *
 * ⚠️ 这道校验以前只有 `drop` 有。补上它不是对称美学 —— **pop 比 drop 更该有**:drop 丢的是
 * 一条你正看着的改动,而 pop 会把**另一条**改动合进工作区(可能冲突、可能静默合上)**然后
 * 把它删掉**。下标滑动的成因和 drop 那条一字不差(在终端里 pop 过一次,面板上的列表就旧了)。
 *
 * `hash` 可省是为了不动经典面板那颗按钮的签名(它只有下标)。给了就校验 —— magit 一律给。
 * ⚠️ 可省的默认是**不校验**而不是"校验空串":后者会让老调用点全部失败,而那是一次静默的
 * 功能回退(按钮点了没反应),比这条 bug 本身更糟。
 */
async function stashUse(
  verb: 'pop' | 'apply',
  index: unknown,
  hash: unknown,
  pid: unknown
): Promise<GitOpResult> {
  const i = safeStashIndex(index)
  if (i === null) return BAD_INPUT
  const h = hash === undefined || hash === null ? null : safeHash(hash)
  if (hash !== undefined && hash !== null && !h) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    if (h) {
      const at = await git(['rev-parse', '--verify', '-q', `stash@{${i}}^{commit}`], dir)
      if (!at.ok) return { ok: false, error: '这条改动已经不在了(可能刚在别处取回或丢掉),刷新一下再看。' }
      if (!at.stdout.trim().startsWith(h.toLowerCase()))
        return { ok: false, error: '列表旧了 —— 这个位置上现在是另一条改动。刷新一下再确认要用哪条。' }
    }
    // stash pop/apply 会走一次 merge,冲突时留下冲突文件(退出码非 0)。不给钩子:
    // 这一步不跑 pre-commit,给它放宽上限等于让一次卡住的合并把面板转五分钟。
    return opResult(await gitWrite(['stash', verb, `stash@{${i}}`], dir))
  })
}

export function registerStashHandlers(): void {
  on(CH.git.stashPush, (_event, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    // UNTRUSTED:两个都只认字面量。不给 opts 时落到 `untracked` + `both`,也就是老行为
    // (`stash push -u`)—— 这两个默认值就是「按 z z」那一下。
    const o = (opts ?? {}) as Record<string, unknown>
    const include = o['include'] === 'all' ? 'all' : o['include'] === 'none' ? 'none' : 'untracked'
    const scope = o['scope'] === 'index' ? 'index' : o['scope'] === 'keep-index' ? 'keep-index' : 'both'
    return afterWrite(stashPush(pid, { include, scope }))
  })
  on(CH.git.stashHalf, (_event, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    // UNTRUSTED:三格都只认字面量。**`keep` 默认 true** —— 认不出来的时候要落在"什么都不动"
    // 那一档,而不是落在会清工作区的那一档。
    const o = (opts ?? {}) as Record<string, unknown>
    const part = o['part'] === 'index' ? 'index' : 'worktree'
    const keep = o['keep'] !== false
    const include = o['include'] === 'all' ? 'all' : o['include'] === 'untracked' ? 'untracked' : 'none'
    return afterWrite(stashHalf(pid, part, keep, include, o['message']))
  })
  on(CH.git.stashList, (_event, pid: unknown): Promise<GitStashList> => stashList(pid))
  on(CH.git.stashPop, (_event, index: unknown, hash: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(stashPop(index, hash, pid))
  )
  on(CH.git.stashApply, (_event, index: unknown, hash: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(stashApply(index, hash, pid))
  )
  on(CH.git.stashDrop, (_event, index: unknown, hash: unknown, pid: unknown): Promise<GitOpResult> =>
    stashDrop(index, hash, pid)
  )
  on(CH.git.stashSnapshot, (_e, message: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(stashSnapshot(pid, message))
  )
  on(CH.git.stashBranch, (_e, name: unknown, index: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(stashBranch(name, index, o['here'] === true, pid))
  })
  on(CH.git.stashFormatPatch, (_e, index: unknown, pid: unknown): Promise<GitOpResult & { path?: string }> =>
    afterWrite(stashFormatPatch(index, pid))
  )
}
