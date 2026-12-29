// P3-5(见 设计文档)从 git-ipc.ts 拆出来的一域:
// 远端(magit 的 `M`)+ 联网(fetch / pull / push)。

import { git, gitWrite, gitNet, withRepoDir, opResult, NOT_REPO, BAD_INPUT, ERR_CAP, afterWrite, on } from './shared'
import { safeBranchName, safeRefspec, safeRemote } from './args'
import { hookedTimeout, hasHook } from '../git-run'
import { classifyNet } from '../git-classify'
import { parseRemoteV } from '../git-remote-url'
import type { GitRemoteList, GitOpResult, GitNetResult } from '../../shared/git'
import { CH } from '../../shared/api/channels'

// ── 远端(magit 的 `M`)───────────────────────────────────────────────────────

async function remoteList(pid: unknown): Promise<GitRemoteList> {
  return withRepoDir(pid, { ok: false, remotes: [], error: '这个项目不是 git 仓库。' }, async (dir) => {
    // `git remote -v` 每个远端两行(fetch / push)。只收 fetch 那行 —— push 那侧另配地址的情形
    // 少见,而列表里画两行同名的会让人以为配重了。
    const r = await git(['remote', '-v'], dir, true)
    if (!r.ok) return { ok: false, remotes: [], error: r.stderr.trim().slice(0, ERR_CAP) }
    return { ok: true, remotes: parseRemoteV(r.stdout), error: '' }
  })
}

/**
 * 加一个远端。`fetch` 时**顺手取回一次** —— 那一下要联网,所以整条回 {@link GitNetResult}。
 *
 * ⚠️ URL 不过 `safeRemote`(那是远端**名字**的闸):地址里合法地含 `:` `/` `@` `~`。这里只挡
 * 两样 —— 空白字符(argv 里那会被拆开)和开头的 `-`(那会被 git 当成选项)。
 */
async function remoteAdd(name: unknown, url: unknown, doFetch: boolean, pid: unknown): Promise<GitNetResult> {
  const n = safeRemote(name)
  if (!n) return { ok: false, error: '远端名只能是字母、数字、点、下划线和短横。' }
  const u = typeof url === 'string' ? url.trim() : ''
  if (!u || u.length > 500 || u.startsWith('-') || /[\s\x00-\x1f]/.test(u))
    return { ok: false, error: '地址不能为空、不能有空格、也不能以 - 开头。' }
  return withRepoDir(pid, { ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    // ⚠️ 分两步而不是 `remote add -f`:`-f` 那一下的**网络失败会连带整条命令失败**,而那时远端
    //    其实已经加上了 —— 界面说"加不上"而 .git/config 里已经有它,是最难查的那种不一致。
    const add = await gitWrite(['remote', 'add', n, u], dir)
    if (!add.ok) return { ok: false, error: (add.stderr.trim() || '加不上这个远端。').slice(0, ERR_CAP) }
    if (!doFetch) return { ok: true, summary: `加好了 ${n} → ${u}。` }
    const res = await gitNet(['fetch', '--prune', n], dir)
    if (!res.ok) {
      // 加成功了但取回失败 —— 必须**两件事都说**,否则人以为整条都失败了,会再加一次。
      const { error } = classifyNet(res.stderr, res.timedOut)
      return { ok: true, summary: `加好了 ${n} → ${u},但取回没成:${error}\n之后按 f 再试。` }
    }
    return { ok: true, summary: `加好了 ${n} → ${u},并取回了一次。` }
  })
}

async function remoteRename(from: unknown, to: unknown, pid: unknown): Promise<GitOpResult> {
  const a = safeRemote(from)
  const b = safeRemote(to)
  if (!a || !b) return { ok: false, error: '远端名只能是字母、数字、点、下划线和短横。' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    return opResult(await gitWrite(['remote', 'rename', a, b], dir))
  })
}

async function remoteRemove(name: unknown, pid: unknown): Promise<GitOpResult> {
  const n = safeRemote(name)
  if (!n) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    return opResult(await gitWrite(['remote', 'remove', n], dir))
  })
}

/** `git remote prune` —— **要联网**(git 得去问远端现在有哪些分支)。 */
async function remotePrune(name: unknown, pid: unknown): Promise<GitNetResult> {
  const n = safeRemote(name)
  if (!n) return { ok: false, error: '远端名不合法。' }
  return withRepoDir<GitNetResult>(pid, { ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    const res = await gitNet(['remote', 'prune', n], dir)
    if (!res.ok) return { ok: false, ...classifyNet(res.stderr, res.timedOut) }
    const out = (res.stdout + res.stderr).trim()
    // 一条都没清时 git 什么都不打 —— 那本身是有用的信息(同 fetch 那条)。
    return { ok: true, summary: out ? `清掉了:\n${out.split('\n').slice(0, 8).join('\n')}` : `${n} 上没有要清的。` }
  })
}

// ── upstream 指歪了 ──────────────────────────────────────────────────────────────
//
// 典型来路:`git checkout -b feat/x origin/master`。git 默认的 `branch.autoSetupMerge=true`
// 会顺手把起点 `origin/master` 设成 feat/x 的 upstream;后来按名字推出了 `origin/feat/x`,
// upstream 却没人改。于是 ↑↓ 一直在跟 master 比,拉取是在把 master 往功能分支上拉 ——
// 别人往 master 合了东西就分叉、被拒,而拒绝那句话看起来像"你和远端各有新提交"
// (2026-12-14 pagerbell 那次实测:↑2 ↓11,11 个全是别人合进 master 的)。

/**
 * 当前分支的 upstream 是不是"别的分支",同时远端又有一条**同名**的。是就回
 * `{ branch, from: 'origin/master', to: 'origin/feat/x' }`,否则 null。
 *
 * ⚠️ 只在"同名远端分支已经存在"时才算指歪 —— 光是名字不一样不够:magit 的 spin-off 就是
 *    故意让新分支跟踪 master 的,那时远端还没有同名分支,那不是错。
 */
async function upstreamMismatch(dir: string): Promise<{ branch: string; from: string; to: string } | null> {
  const cur = (await git(['branch', '--show-current'], dir, true)).stdout.trim()
  if (!cur) return null
  const [rem, merge, up] = await Promise.all([
    git(['config', '--get', `branch.${cur}.remote`], dir, true),
    git(['config', '--get', `branch.${cur}.merge`], dir, true),
    git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${cur}@{upstream}`], dir, true)
  ])
  const remote = rem.stdout.trim()
  const mergeName = merge.stdout.trim().replace(/^refs\/heads\//, '')
  const from = up.ok ? up.stdout.trim() : ''
  // `remote = .` 是跟踪本地分支(`checkout -b x master` 在 autoSetupMerge=always 下),不归这里管。
  if (!remote || remote === '.' || !mergeName || !from || mergeName === cur) return null
  const to = `${remote}/${cur}`
  if (!(await git(['show-ref', '--verify', '--quiet', `refs/remotes/${to}`], dir, true)).ok) return null
  return { branch: cur, from, to }
}

/** `git branch --set-upstream-to <upstream> <branch>`。upstream 必须是已存在的远端跟踪分支。 */
async function setUpstream(branch: unknown, upstream: unknown, pid: unknown): Promise<GitOpResult> {
  const b = safeBranchName(branch)
  const u = safeBranchName(upstream)
  if (!b || !u) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // 只认 refs/remotes/ 下真有的 —— 别让这条通道变成"随便指一个 ref 当 upstream"。
    if (!(await git(['show-ref', '--verify', '--quiet', `refs/remotes/${u}`], dir, true)).ok)
      return { ok: false, error: `找不到远端分支 ${u}(可能还没取回,先取回一次试试)。` }
    return opResult(await gitWrite(['branch', `--set-upstream-to=${u}`, b], dir))
  })
}

// ── 联网:fetch / pull / push ──────────────────────────────────────────────────
//
// 三条都经 {@link gitNet}(不弹任何交互提示 + 墙钟),所以最坏结果是"带着原因失败",不会挂住。
// 墙钟 fetch/pull 是 25s;push 装了 pre-push 钩子时放宽 —— 它那一段里还包着本地钩子,
// 按"网络该多快"去定就必然误杀。钩子探测与放宽后的上限都在 git-run.ts 的 hookedTimeout。

/**
 * `git fetch --prune <remote>` —— 只更新 remote-tracking ref,**不动工作区**。
 *
 * `all=true` 换成 `--all`(magit 的 `f a`)。⚠️ 它和 `remote` **互斥**,而且这里是 if/else
 * 而不是"两个都拼上":`git fetch --all origin` 在 git 2.49 里是合法的,但它的意思变成了
 * 「只取 origin」—— 一个静默把 `--all` 吃掉的组合,界面上完全看不出来。
 */
async function fetchRemote(
  remote: unknown,
  all: boolean,
  pid: unknown,
  extra: { tags?: boolean; force?: boolean; refspec?: unknown; submodules?: boolean } = {}
): Promise<GitNetResult> {
  return withRepoDir(pid, { ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    const r = all ? '' : safeRemote(remote ?? 'origin')
    if (!all && !r) return { ok: false, error: '远端名不合法。' }
    // ⚠️ `--prune` 是**写死的**,不是漏了开关:留着一堆早就删掉的 origin/xxx 会让分支列表
    //    和「未推送到」那一段说谎,而那正是这块界面要回答的问题。magit 把它做成可选,我们不。
    const flags = [
      ...(extra.tags ? ['--tags'] : []),
      ...(extra.force ? ['--force'] : []),
      // ⚠️ `--recurse-submodules` 而不是 magit 的 `magit-fetch-modules`(它是 `git submodule
      //    update --remote`,那会**动工作区**)。取回这条线的承诺是"只更新 remote-tracking ref,
      //    不动工作区",所以走 fetch 自己的递归开关。
      ...(extra.submodules ? ['--recurse-submodules'] : [])
    ]
    // `refspec` 给了就只取那一条(magit 的 `f o` 只取某一条分支 / `f r` 手写 refspec)。
    // ⚠️ 它跟在**远端后面**,所以和 `--all` 互斥 —— `git fetch --all <refspec>` 是句没有意义的
    //    话。同时给时以"指定的那一条"为准:人明确指了一条,那就是他要的。
    const spec = extra.refspec === undefined || extra.refspec === null || extra.refspec === '' ? null : safeRefspec(extra.refspec)
    if (extra.refspec !== undefined && extra.refspec !== null && extra.refspec !== '' && !spec)
      return { ok: false, error: 'refspec 里不能有空格或控制字符,也不能以 - 开头。' }
    const res = await gitNet(
      spec
        ? ['fetch', '--prune', ...flags, all ? 'origin' : (r as string), spec]
        : all
          ? ['fetch', '--prune', ...flags, '--all']
          : ['fetch', '--prune', ...flags, r as string],
      dir
    )
    if (!res.ok) return { ok: false, ...classifyNet(res.stderr, res.timedOut) }
    // fetch 什么都没变时 stderr 是空的 —— 那本身是有用的信息("已经是最新的"),要说出来。
    const changed = res.stderr.trim() || res.stdout.trim()
    return { ok: true, summary: changed ? `取回来了:\n${changed.split('\n').slice(0, 6).join('\n')}` : '取回来了 —— 远端没有新东西。' }
  })
}

/**
 * `git pull --ff-only` —— **刻意只允许快进**。
 *
 * 为什么不默认 merge/rebase:那两种都会**造出一个新提交或改写历史**,而这颗按钮点下去之前你
 * 看不到会发生什么。快进失败时错误里已经说了"先拉取合进来",那时你可以在终端里按自己的习惯
 * (merge 还是 rebase)处理 —— 那是个有主张的决定,不该由一颗按钮替你选。
 */
async function pullFf(autostash: boolean, pid: unknown, remote?: unknown, force = false): Promise<GitNetResult> {
  return withRepoDir(pid, { ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    // `remote` 给了就是「从那个远端的同名分支拉」(magit 的 `F p`:pushRemote 那一档)。
    // ⚠️ 必须同时给分支名:只给远端的话 git 会去查那条分支配的 upstream —— 而这一档的全部
    //    意义正是"**不**走 upstream"。detached 时没有分支名可给,那时直接拒绝比猜一个好。
    let where: string[] = []
    if (remote !== undefined && remote !== null && remote !== '') {
      const r = safeRemote(remote)
      if (!r) return { ok: false, error: '远端名不合法。' }
      const cur = (await git(['branch', '--show-current'], dir)).stdout.trim()
      if (!cur) return { ok: false, error: '当前是 detached HEAD(没有分支),说不出要从 ' + r + ' 拉哪一条。' }
      where = [r, cur]
    }
    // `--autostash`:工作区脏的时候先自动放一边、拉完再取回来。不给的话 git 直接拒绝,
    // 而"手上有活儿的时候想拉一下"恰恰是最常见的场景。
    const res = await gitNet(
      ['pull', '--ff-only', ...(autostash ? ['--autostash'] : []), ...(force ? ['--force'] : []), ...where],
      dir
    )
    if (!res.ok) {
      const c = classifyNet(res.stderr, res.timedOut)
      // 快进不了是最常见的一种,单独给一句能照着做的话。
      if (c.kind === 'not-fast-forward' || /not possible to fast-forward|diverging/i.test(res.stderr)) {
        // ⚠️ 先排除"upstream 指歪了"—— 那时分叉的根本不是你和你的远端分支,而是你和 master,
        //    再劝人 merge/rebase 就是把 master 拉进功能分支。只在走 upstream 时查(给了 remote
        //    就是明确点名拉同名分支,upstream 指哪儿与这一下无关)。
        const mis = where.length === 0 ? await upstreamMismatch(dir) : null
        if (mis)
          return {
            ok: false,
            kind: 'upstream-mismatch',
            retrack: mis,
            error: `这条分支跟踪的是 ${mis.from},不是它自己的远端分支 ${mis.to} —— 拉取是在把 ${mis.from} 往这儿拉,分叉了才被拒。多半是从 ${mis.from} 切出来时 git 顺手设成了 upstream。改成跟踪 ${mis.to} 再拉。`
          }
        return { ok: false, kind: 'not-fast-forward', error: '你和远端各有新提交,没法直接快进。要 merge 还是 rebase 是个有主张的决定,去终端里按你的习惯处理。' }
      }
      return { ok: false, ...c }
    }
    const out = (res.stdout + res.stderr).trim()
    return { ok: true, summary: /already up to date/i.test(out) ? '已经是最新的。' : out.split('\n').slice(0, 6).join('\n') || '拉下来了。' }
  })
}

/**
 * 推送。`force` 三档:
 *  · `false` 普通推送;
 *  · `'lease'` **`--force-with-lease`** —— 远端如果有你没见过的提交就拒绝。这是"我只想覆盖我
 *    自己那次"的正确工具,所以它是强推的**默认**;
 *  · `'hard'` 裸 `--force` —— 会覆盖别人的提交。界面上要再点一次确认,并写明这句话。
 *
 * `setUpstream` 给第一次推送用(`-u`)。
 */
async function pushBranch(
  opts: {
    setUpstream?: boolean
    force?: false | 'lease' | 'hard'
    remote?: unknown
    dryRun?: boolean
    noVerify?: boolean
    tags?: 'all' | 'follow'
    /** 手写的 refspec / 分支名(magit 的 `P o` `P r`)。给了就**顶掉**"推当前分支"。 */
    refspec?: unknown
    /** `--matching` —— 推所有两边同名的分支(magit 的 `P m`)。 */
    matching?: boolean
  },
  pid: unknown
): Promise<GitNetResult> {
  return withRepoDir(pid, { ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    const cur = (await git(['branch', '--show-current'], dir)).stdout.trim()
    if (!cur) return { ok: false, error: '当前是 detached HEAD(没有分支),推不了。先切到一个分支。' }
    const args = ['push']
    // ⚠️ `--dry-run` 排在最前面,而且**下面那句 summary 必须自己说清"什么都没推"**:干跑的输出
    //    和真推**一模一样**(`To github.com:… \n  abc..def  main -> main`),照原样显示的话人
    //    会以为推上去了。这个开关存在的意义正是"强推之前先看一眼",而看错了比不看更糟。
    if (opts.dryRun) args.push('--dry-run')
    if (opts.force === 'lease') args.push('--force-with-lease')
    else if (opts.force === 'hard') args.push('--force')
    if (opts.noVerify) args.push('--no-verify')
    // 两档标签互斥(见 api 那条注释),所以是 if/else 不是两个 push。
    if (opts.tags === 'all') args.push('--tags')
    else if (opts.tags === 'follow') args.push('--follow-tags')
    // ⚠️ `remote` 从前**只在 `setUpstream` 时**才拼进 argv,别的时候是裸 `git push` —— 那会落在
    //    git 自己算出来的远端上,而配了 `pushRemote` 的仓库里那是**另一个地方**(fork 工作流里
    //    是别人的仓库)。现在两种情形都拼:给了远端就明确推到它。
    const r = opts.remote === undefined || opts.remote === null || opts.remote === '' ? null : safeRemote(opts.remote)
    if (opts.remote !== undefined && opts.remote !== null && opts.remote !== '' && !r)
      return { ok: false, error: '远端名不合法。' }
    const spec = opts.refspec === undefined || opts.refspec === null || opts.refspec === '' ? null : safeRefspec(opts.refspec)
    if (opts.refspec !== undefined && opts.refspec !== null && opts.refspec !== '' && !spec)
      return { ok: false, error: 'refspec 里不能有空格或控制字符,也不能以 - 开头。' }
    // ⚠️ 三种落点**互斥**,顺序就是优先级:手写的 refspec > 推所有同名 > 推当前分支。
    //    人明确指了要推什么时,不该再被"当前分支"顶掉。
    if (opts.matching) args.push('--matching', r ?? 'origin')
    else if (spec) args.push(r ?? 'origin', spec)
    else if (opts.setUpstream) args.push('-u', r ?? 'origin', cur)
    else if (r) args.push(r, cur)
    // 推送这一段墙钟里还包着本地 pre-push 钩子,所以上限跟着"有没有钩子"走(见 git-run 的 hookedTimeout)。
    // ⚠️ 上限只算**一次**,同一个 `limit` 既交给 gitNet 也交给文案 —— 两处各写一遍那个三元表达式的话,
    // 改动只落一边就会报出「等了 300 秒」而其实 25 秒就被掐了(2026-08-10 变异验证时真的看到了这句)。
    // ⚠️ `--no-verify` 时**不给钩子上限**:它本来就不跑 pre-push,给了等于让一次卡住的推送把
    //    面板转五分钟(同提交那边 `-n` 的处理)。
    const hook = !opts.noVerify && (await hasHook(dir, 'pre-push'))
    const limit = await hookedTimeout('net', dir, opts.noVerify ? [] : ['pre-push'])
    const res = await gitNet(args, dir, limit)
    if (!res.ok) {
      // ⚠️ 只在**裸推送**时才试这条路 —— 手写了 refspec / --matching / -u / 明确给了 remote 时,
      //    落点已经是人自己定的,不该被这里的"自动改法"顶掉。
      //    这条 fatal 的意思是"远端和分支名都没错,只是本地记的 upstream **目标名**歪了"(常见于
      //    分支改过名、或者从别的分支 checkout -b 出来时继承了旧的 tracking)。git 自己在 stderr
      //    第二段建议里给的做法就是明确点名重推 —— 按名字推不改写历史也不会覆盖别人的提交,是
      //    安全的,没必要让人自己把一大段英文读完再抄一遍命令(2026-09-21 warloc 仓库那次实测:
      //    面板只挤得下前 3 行,那条能抄的命令刚好被截在了外面)。
      const bare = !opts.matching && !spec && !opts.setUpstream && !r
      // ⚠️ 只挑第一行(git 这句是它自己 hardcode 的换行,不是终端折的):"does not match" 后面
      //    紧跟着一个真的 `\n` 就到了 "the name of your current branch",拼起来匹配的话在这台
      //    真实 git 上永远失配。
      if (bare && /the upstream branch of your current branch does not match/i.test(res.stderr)) {
        const remoteCfg = await git(['config', '--get', `branch.${cur}.remote`], dir, true)
        const remoteName = remoteCfg.stdout.trim() || 'origin'
        const oldUp = (await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${cur}@{upstream}`], dir, true)).stdout.trim()
        const retry = await gitNet(['push', ...args.slice(1), remoteName, cur], dir, limit)
        if (retry.ok) {
          const out = (retry.stdout + retry.stderr).trim()
          const body = /everything up-to-date/i.test(out) ? '远端已经是最新的,没什么要推。' : out.split('\n').slice(0, 6).join('\n') || '推上去了。'
          const was = oldUp ? `本地记的 upstream 是 ${oldUp},和当前分支名对不上` : '本地记的 upstream 分支名和当前分支对不上'
          // 干跑什么都没推,远端没有这条分支也就无从跟踪 —— 不动 upstream,照实说。
          if (opts.dryRun) return { ok: true, summary: `【干跑,什么都没推】${was};真推会改成明确点名 ${remoteName}/${cur}:\n${body}` }
          // ⚠️ 推成功了**就地改 upstream**。只推不改等于把隐患留着:↑↓ 继续跟旧 upstream(常是 master)比,下次
          //    拉取是在把它拉进这条分支,分叉了才被拒、而那句话看不出原因(pagerbell 那次就是)。
          //    不用重推带 `-u`:改 upstream 是本地一步,分开做的话推上去了但没改成时能照实说。
          const fix = await gitWrite(['branch', `--set-upstream-to=${remoteName}/${cur}`, cur], dir)
          return {
            ok: true,
            summary: fix.ok
              ? `${was},已经按名字推到 ${remoteName}/${cur},并把 upstream 改成了它(以后拉取和 ↑↓ 都对着它):\n${body}`
              : `${was},已经按名字推到 ${remoteName}/${cur};但 upstream 没改成(${fix.stderr.trim().split('\n')[0]}),拉取仍会对着旧的那条:\n${body}`
          }
        }
        return { ok: false, ...classifyNet(retry.stderr, retry.timedOut, { ms: limit, hook }) }
      }
      return { ok: false, ...classifyNet(res.stderr, res.timedOut, { ms: limit, hook }) }
    }
    const out = (res.stdout + res.stderr).trim()
    const body = /everything up-to-date/i.test(out) ? '远端已经是最新的,没什么要推。' : out.split('\n').slice(0, 6).join('\n') || '推上去了。'
    return { ok: true, summary: opts.dryRun ? `【干跑,什么都没推】真推的话会是这样:\n${body}` : body }
  })
}

export function registerRemoteHandlers(): void {
  // 联网三条。⚠️ 它们**只由用户显式点按钮触发**(没有任何定时 fetch)—— 定时动网络 + 凭据
  //    不该是默认行为;而且 gitNet 保证最坏是"带原因失败",不会挂住 handler。
  on(CH.git.fetch, (_e, opts: unknown, pid: unknown): Promise<GitNetResult> => {
    // ⚠️ 老签名是 `(remote: string, pid)`,新的是 `({remote?, all?}, pid)`。两种都收 ——
    // 经典面板那颗按钮传的是 `undefined`,而中间还隔着一层 preload,一次改全的代价是
    // "有一处没改到就静默取回了错的远端"。字符串一律当远端名。
    if (typeof opts === 'string' || opts === undefined || opts === null) return fetchRemote(opts, false, pid)
    const o = opts as Record<string, unknown>
    return fetchRemote(o['remote'], o['all'] === true, pid, {
      tags: o['tags'] === true,
      force: o['force'] === true,
      refspec: o['refspec'],
      submodules: o['submodules'] === true
    })
  })
  on(CH.git.pull, (_e, opts: unknown, pid: unknown): Promise<GitNetResult> => {
    // 老签名是 `(pid)`,新的是 `({autostash?}, pid)` —— 两种都收(同 fetch / commit 那两条)。
    if (typeof opts === 'string' || opts === undefined || opts === null) return afterWrite(pullFf(false, opts ?? pid))
    const o = opts as Record<string, unknown>
    return afterWrite(pullFf(o['autostash'] === true, pid, o['remote'], o['force'] === true))
  })
  on(
    CH.git.push,
    (_e, opts: unknown, pid: unknown): Promise<GitNetResult> => {
      // UNTRUSTED:force 只认三个字面量(别让别的字符串落进 argv);setUpstream 只认 true。
      const o = (opts ?? {}) as Record<string, unknown>
      const force = o['force'] === 'lease' ? 'lease' : o['force'] === 'hard' ? 'hard' : false
      return afterWrite(
        pushBranch(
          {
            force,
            setUpstream: o['setUpstream'] === true,
            remote: o['remote'],
            dryRun: o['dryRun'] === true,
            noVerify: o['noVerify'] === true,
            // UNTRUSTED:同 force —— 只认两个字面量,别的一律当"不带标签"。
            tags: o['tags'] === 'all' ? 'all' : o['tags'] === 'follow' ? 'follow' : undefined,
            refspec: o['refspec'],
            matching: o['matching'] === true
          },
          pid
        )
      )
    }
  )
  on(CH.git.setUpstream, (_e, branch: unknown, upstream: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(setUpstream(branch, upstream, pid))
  )
  on(CH.git.remotes, (_e, pid: unknown): Promise<GitRemoteList> => remoteList(pid))
  on(CH.git.remoteAdd, (_e, name: unknown, url: unknown, opts: unknown, pid: unknown): Promise<GitNetResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(remoteAdd(name, url, o['fetch'] === true, pid))
  })
  on(CH.git.remoteRename, (_e, from: unknown, to: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(remoteRename(from, to, pid))
  )
  on(CH.git.remoteRemove, (_e, name: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(remoteRemove(name, pid))
  )
  on(CH.git.remotePrune, (_e, name: unknown, pid: unknown): Promise<GitNetResult> => afterWrite(remotePrune(name, pid)))
}
