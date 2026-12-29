// ─────────────────────────────────────────────────────────────────────────────
// 把 git 的 stderr 归成一类失败,并给一句**说得出下一步**的话。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 两个入口:{@link classifyNet} 管联网那三条,{@link classifyLocal} 管其余全部。
// 分成两个而不是一个,是因为**同一段 stderr 在两种上下文里该说的话不一样**:`conflict`
// 在 pull 之后是"先解决冲突再继续",在 rebase 中途是"用 continue / skip / abort"。
//
// ⚠️ 判据只认那些**稳定的英文关键短语**。这条依赖是硬的:git 的消息跟着 locale 走,所以
// {@link gitEnv} 把 `LC_ALL` 钉死在 C —— 那一格没了,这里每一条都静默失配(2026-08-12 实测:
// 不带那个环境跑 `git apply` 拿到的是「错误:输入中没有合法的补丁」)。
//
// ⚠️ 认不出来就落 `other` 并把 stderr 头部**原样带上** —— 猜错分类比不分类糟:那会给出一句
// 自信的错建议(把网络问题说成"去配凭据"),而人会照着去做。
//
// ⚠️ 两个函数**都导出,只为了能被单测直接断言**。它们的失效是静默的:分类错了界面照样
// 显示一句通顺的中文,只是那句话把人送去查完全无关的方向(2026-08-10 为一句"网络慢"查了
// 两轮 VPN 和 ls-remote,而真正的原因是本地 pre-push 钩子跑了 93 秒)。

import type { GitFailKind, GitNetResult } from '../shared/git'
import { RUN_TIMEOUTS } from './git-run'

// `GitFailKind` 住在 shared/git.ts —— 它要跨进程(界面据它决定给什么建议)。
//
// 下面这张判据表的**顺序有讲究:越具体的越靠前**。`index-lock` 必须排在所有"写失败"之前,
// 因为它的 stderr 里也常常同时出现别的词;`editor` 排得很靠前是因为它一旦出现就说明
// noEditEnv 那道闸漏了 —— 那是 bug,要显眼,不能被归进 `other` 悄悄混过去。

export interface GitFailure {
  kind: GitFailKind
  /** 一句**能照着做**的中文。不是翻译 stderr,是告诉他下一步按什么。 */
  error: string
}

/** stderr 头部 —— 认不出分类时原样带上,别让人只看到一句"操作失败"。 */
function head(e: string, lines = 3, cap = 300): string {
  return e.split('\n').slice(0, lines).join(' ').slice(0, cap)
}

export function classifyLocal(stderr: string, timedOut = false, waited?: { ms: number }): GitFailure {
  const e = stderr.trim()
  const low = e.toLowerCase()

  if (timedOut) {
    const secs = waited ? waited.ms / 1000 : RUN_TIMEOUTS.write / 1000
    return {
      kind: 'timeout',
      error: `等了 ${secs} 秒还没完成,已经掐掉了 —— 多半是这个仓库的钩子(pre-commit / commit-msg)太慢或者卡住了。去终端跑一次同样的命令看它停在哪一步。`
    }
  }

  // ── index.lock:必须最先认 ────────────────────────────────────────────────
  // 它的含义是「**什么都没发生**」(git 连锁都没拿到),所以重试是安全的,而且和别的失败
  // 完全不是一回事。放在最前面是因为它的 stderr 里常常还跟着一句 "another git process…",
  // 那句里有 "process" 之类的词,靠后的规则可能先命中。
  if (low.includes('index.lock') || low.includes('unable to create') || low.includes('another git process'))
    return {
      kind: 'index-lock',
      error: '这个仓库正被另一个 git 占着(终端里?另一个编辑器?)。等一下再试;要是确认没有别的 git 在跑,那是一把残留的锁,可以手动删掉它。'
    }

  // ── 编辑器闸漏了:这是 bug,要显眼 ──────────────────────────────────────────
  // 走到这里说明某条命令没经过 noEditEnv。它不该在生产里出现,所以话说得像 bug 报告。
  if (low.includes('terminal is dumb') || low.includes('please supply the message') || low.includes('no editor'))
    return {
      kind: 'editor',
      error: 'git 想打开编辑器,但这条命令没走「禁编辑器」那道闸 —— 这是 Selena 的 bug,请把这条报出来(git-run.ts 的 noEditEnv)。'
    }

  // ── GPG:和 netEnv 同型的挂死风险 ─────────────────────────────────────────
  // 开了 commit.gpgsign 且 key 要 passphrase 时,git 会去起 pinentry;在无 tty 的子进程里
  // 那要么挂住要么报 "Inappropriate ioctl"。**刻意不替他关掉签名** —— 静默不签比失败糟。
  if (low.includes('gpg failed') || low.includes('gpg: ') || low.includes('inappropriate ioctl'))
    return {
      kind: 'gpg',
      error: '提交签名失败 —— 你的 GPG key 要输密码,而 Selena 不弹提示框。先在终端 git commit 一次让 gpg-agent 记住,或者配 pinentry-mac。'
    }

  if (low.includes('hook') && (low.includes('failed') || low.includes('declined') || low.includes('exited')))
    return { kind: 'hook', error: '本地钩子拒绝了这次操作 —— 上面那段是它的输出。修掉它说的问题,或者用「跳过检查」重试。' }

  // ── 已经在一个 sequencer 里了 ────────────────────────────────────────────
  // 排在 dirty / unmerged 前面:rebase 中途的失败常常同时带着那两类的词,但这时候唯一
  // 有用的建议是 continue / skip / abort,而不是"去暂存你的改动"。
  if (
    low.includes('rebase in progress') ||
    low.includes('cherry-pick is already in progress') ||
    low.includes('revert is already in progress') ||
    low.includes('you have not concluded your merge') ||
    low.includes('it seems that there is already a rebase')
  )
    return { kind: 'in-progress', error: '这个仓库正停在一次 rebase / merge / cherry-pick 中间 —— 先「继续」或「放弃」它,才能做别的。' }

  if (low.includes('needs merge') || low.includes('unmerged') || low.includes('you have unmerged files'))
    return { kind: 'unmerged', error: '还有没解决的冲突 —— 把冲突文件改好、暂存,再继续。' }

  if (
    low.includes('would be overwritten') ||
    low.includes('local changes') ||
    low.includes('cannot pull with rebase') ||
    low.includes('please commit your changes or stash them')
  )
    return { kind: 'dirty', error: '工作区还有没提交的改动,这一步会覆盖它们 —— 先提交,或者「放一边」(stash)。' }

  // "nothing to commit" 走的是 stdout 不是 stderr(见 commitAll),这里认的是其余几种空操作。
  if (low.includes('nothing to commit') || low.includes('nothing added to commit') || low.includes('no changes added'))
    return { kind: 'nothing-to-do', error: '没有要提交的改动。' }

  if (low.includes('does not have any commits yet') || low.includes('unborn') || low.includes("ambiguous argument 'head'"))
    return { kind: 'unborn', error: '这个仓库还没有任何提交 —— 先做第一次提交。' }

  if (low.includes('detached head') || low.includes('not currently on any branch'))
    return { kind: 'detached', error: '当前不在任何分支上(detached HEAD)—— 先切到一个分支,或者就地建一个。' }

  if (
    low.includes('did not match any file') ||
    low.includes('unknown revision') ||
    low.includes('pathspec') ||
    low.includes('not a valid object name') ||
    low.includes('no such path')
  )
    return { kind: 'not-found', error: `找不到这个对象或路径 —— 列表可能旧了,刷新一下再试。${head(e, 1, 120)}` }

  return { kind: 'other', error: head(e) || 'git 没说原因。' }
}

/**
 * 联网那三条(fetch / pull / push)的分类。
 *
 * `waited` 只管超时那一支:报的秒数必须是**这次真用的**上限(推送可能是 300s 不是 25s),而
 * `hook:true` 时连归因都得换 —— 说成"网络慢"会把人送去查 VPN,那儿什么都查不出来。
 */
export function classifyNet(
  stderr: string,
  timedOut: boolean,
  waited: { ms: number; hook?: boolean } = { ms: RUN_TIMEOUTS.net }
): { kind: NonNullable<GitNetResult['kind']>; error: string } {
  const e = stderr.trim()
  const low = e.toLowerCase()
  if (timedOut)
    return {
      kind: 'timeout',
      error: waited.hook
        ? `等了 ${waited.ms / 1000} 秒还没完成,已经掐掉了 —— 推送前要先在本地跑完这个仓库的 pre-push 钩子,是它太慢或者卡住了(不是网络)。去终端 git push 看它停在哪一步;确定要跳过检查就 git push --no-verify。`
        : `等了 ${waited.ms / 1000} 秒还没完成,已经掐掉了 —— 网络慢,或者远端没响应。`
    }
  if (low.includes('could not read username') || low.includes('authentication failed') || low.includes('permission denied (publickey'))
    return {
      kind: 'auth',
      // 刻意说清"我们不弹密码框"这件事:否则你会等一个永远不会出现的输入框(而那正是当初
      // 不做联网的理由 —— 挂着比失败糟)。
      error: '远端拒绝了你的身份。Selena 刻意不弹密码框(弹了也没人看得见,只会把操作挂住)—— 请在终端里配好凭据(ssh key / credential helper),配好后这儿就能用了。'
    }
  if (low.includes('terminal prompts disabled'))
    return { kind: 'auth', error: '这个远端需要交互式输入用户名/密码,而 Selena 不弹提示框。改用 ssh、或在终端里存一次凭据。' }
  if (low.includes('could not resolve host') || low.includes('unable to access') || low.includes('connection refused') || low.includes('operation timed out'))
    return { kind: 'network', error: '连不上远端 —— 检查网络/VPN,或者远端地址是不是变了。' }
  if (low.includes('no upstream') || low.includes('no tracking information'))
    return { kind: 'no-upstream', error: '这个分支还没有上游 —— 第一次推送时勾上「同时设为上游」。' }
  if (low.includes('non-fast-forward') || low.includes('fetch first') || low.includes('rejected') || low.includes('stale info'))
    return {
      kind: 'not-fast-forward',
      error: '远端有你这儿没有的提交,所以拒绝了。先「拉取」合进来再推;确实要用你本地的覆盖它,用「强制推送」。'
    }
  if (low.includes('conflict') || low.includes('needs merge'))
    return { kind: 'conflict', error: '拉下来有冲突,得先解决冲突再继续(在编辑器里改完、暂存、提交)。' }
  return { kind: 'other', error: head(e) || 'git 没说原因。' }
}
