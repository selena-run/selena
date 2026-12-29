// 设置面板的姊妹篇:P3-5(见 设计文档)把 git-ipc.ts 的
// 91 条 `on()` 通道(+ git:proc-list 那 1 条不走 on() 的例外)按域切成 12 个文件之后,这里放的
// 是**被 2 个以上域用到**的底层原语 —— 三档 git 调用(读/写/联网)、"是不是仓库"的判定+缓存、
// 写操作后的统一收尾、以及 91 条通道共用的那个 `on()` 注册包装器。各自的原调用点(搬来之前
// 都在 git-ipc.ts 里):
//   git/gitWrite/gitNet     —— 全部 12 个域文件都用
//   isRepo/withRepoDir      —— 除 remote.ts(它只联网,不判仓库)外的 11 个域文件都用
//   withProjectDir          —— init(patch-notes.ts)一处"允许非仓库"的例外(这里原先还写着
//                              reset-worktree(commit.ts),写错了:它一直走的是 withRepoDir)
//   opResult/NOT_REPO/BAD_INPUT/ERR_CAP —— 12 个域文件的写操作返回值全走这一套
//   splitRefs               —— branch.ts(branchList)
//   anythingModified        —— branch.ts(spinoff/reset)+ sequence.ts(mergeDissolve/cherryMove)两处都要
//   readRange/badRange      —— status.ts(git:range-detail)+ diff.ts(git:range-diff)两处都要解析同一种 range 入参
//   on()                    —— 12 个域文件注册各自通道时统一走这个包装器(命令日志上下文)
//   afterWrite              —— 写操作成功后通知"有活没管"重扫 + git 世代号 +1
import { ipcMain } from 'electron'
import { noteLocalWorkChanged } from '../local-signals'
import { dirForRequest } from '../projects'
import { gitHostFor, hookedTimeout, run, withGitOp, withRepoRoute, type GitRun } from '../git-run'
import { classifyLocal } from '../git-classify'
import { bumpGitGeneration } from '../git-state'
import type { GitOpResult, GitRange, GitRangeDetail } from '../../shared/git'

/**
 * 一条**本地只读**的 git(status / diff / rev-parse / log)。10s 墙钟,不跑任何钩子。
 *
 * `probe: true` 标记那些**拿失败当判据**的探测(没有上游 / 仓库还没提交 / 文件未跟踪 …)。
 * 它们在正常使用中每次刷新都会失败一遍,不标的话 log-bus 会被这种噪音填满 ——
 * 见 git-run.ts 的 `GitRunOpts.expectFailure`。**只影响那条桥,`$` 里照样逐条记着。**
 */
export function git(args: string[], cwd: string, probe = false): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  // ⚠️ `--no-optional-locks` 顶在最前面(它是 git 的**顶层**选项,必须在子命令之前)。
  // git 专为编辑器这类常驻工具加的:不为一次只读刷新去抢 `.git/index.lock`。
  // 默认行为里 `git status` 会把 stat 缓存**写回**索引 —— 那一下要拿锁,而 magit 的裸键让人
  // 连按十次 `s` 的同时 fs-watch 还在每 300ms 刷新一次,两者撞上就是一次莫名其妙的写失败。
  // 代价说清楚:stat 缓存不写回,后续 status 要多做点内容比较,略慢。换掉一整类竞争,值。
  return run(['--no-optional-locks', ...args], { cwd, class: 'read-fast', expectFailure: probe })
}

/**
 * 一次写的 git(commit / checkout / stage / stash …)。
 *
 * 与 {@link git} 的区别只有墙钟:30s 起,而 `hooks` 里那些真装了的话放宽到五分钟。
 *
 * ⚠️ 2026-08-12 修的就是这里:在这之前**所有**本地命令共用 10s,于是带 `pre-commit` 钩子的
 * 仓库里,一次 `git commit` 会在钩子跑完之前被掐掉 —— 这是 `PRE_PUSH_TIMEOUT_MS` 那条教训
 * (墙钟里包着本地钩子)在提交上的**一字不差的重演**,而且后果更重:被信号掐在写索引中途会
 * 留下 `.git/index.lock`,之后每一条写操作永久失败。
 *
 * `hooks` 要**逐条命令显式给**:`git add` 一个钩子都不跑,给它放宽到五分钟等于让一个卡住的
 * 暂存把面板转五分钟。见 hookedTimeout 的注释。
 */
export async function gitWrite(
  args: string[],
  cwd: string,
  hooks: readonly string[] = [],
  sequenceEditor?: string,
  stdin?: string
): Promise<GitRun> {
  // env 走 'no-edit':这一档里 commit / merge / rebase 都可能去起 `core.editor`,而在
  // execFile 起的子进程里那等于永远挂着(见 git-run 的 noEditEnv)。哪怕现在这几条都带了 `-m`,
  // 闸也要在 —— 下一条不带 `-m` 的命令加进来时,没人会记得回来补这一格。
  //
  // ⚠️ `sequenceEditor` 是那一档里**唯一**被允许顶掉的一格,而且只有 `rebase -i` 给
  //    (见 git-seq-editor.ts)。其余五格照旧 —— 顶掉的只是"todo 列表用什么编辑",
  //    提交说明 / 分页器那几条挂法一条都没放开。
  return run(args, {
    cwd,
    class: 'write',
    env: 'no-edit',
    timeoutMs: await hookedTimeout('write', cwd, hooks),
    ...(sequenceEditor ? { sequenceEditor } : {}),
    // ⚠️ 说明走 **stdin(`-F -`)而不是 `-m`**:`amend!` 那种说明是"第一行 + 空行 + 正文"的
    //    多段结构,拿 `-m` 拼要靠调用方自己插空行,而插错的表现是 autosquash 认不出它。
    ...(stdin === undefined ? {} : { stdin })
  })
}

/**
 * 跑一条**联网**的 git。与 {@link git} 的区别只有 env 和超时 —— 但那两样正是"永不挂住"的全部。
 *
 * `timedOut` 单独报出来:超时和"仓库拒绝了你"要给不同的话(一个是网络/凭据,一个是你得改做法)。
 *
 * `timeoutMs` 给推送用 —— 它那一段墙钟里还包着本地钩子(pre-push)。
 */
export function gitNet(
  args: string[],
  cwd: string,
  timeoutMs?: number
): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean }> {
  // 'net-no-edit' 而不是 'net':`pull` 里包着一次 merge,而 merge 在需要写合并信息时会去起
  // `core.editor`。现在 pull 是 `--ff-only`(不产生 merge 提交,碰不到那一步),但闸照样要在 ——
  // 哪天这儿多一条 `--no-ff` 或 `--rebase`,不会有人记得回来补。fetch / push 多设那几格无害。
  return run(args, { cwd, class: 'net', env: 'net-no-edit', timeoutMs })
}

/** 一个项目目录落在哪个仓库里:`root` 是工作树根(show-toplevel),`prefix` 是项目目录相对它的
 *  前缀(show-prefix:带结尾 `/`,项目目录就是仓库根时为空串)。 */
export type RepoAt = { root: string; prefix: string }

// Short-lived per-dir memo: EVERY handler re-asks "is this a repo?", and with resident
// editor panes for several projects a single fs tick would otherwise fan out to two
// `git` spawns per pane. 5s is short enough that `git init` still shows up promptly.
const REPO_TTL = 5000
const repoMemo = new Map<string, { at: number; repo: RepoAt | null }>()

/**
 * `dir` 在不在一个 git 工作树里;在的话,那棵树的根和 `dir` 相对它的前缀。
 *
 * 一条 rev-parse 同时问三件事(和原先只问 `--is-inside-work-tree` 一样是一次 spawn)。
 * ⚠️ 三行按行号取,**不 trim 整段**:prefix 在仓库根上是一个空行,trim 掉它行号就错位了。
 * ⚠️ 在 `.git` 目录里面问,第一行是 `false`、后两行 git 直接报错 —— 那就是"不是工作树",
 *    走占位值,和原先的判据一致。
 */
export async function repoAt(dir: string): Promise<RepoAt | null> {
  const hit = repoMemo.get(dir)
  const now = Date.now()
  if (hit && now - hit.at < REPO_TTL) return hit.repo
  const r = await git(['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--show-prefix'], dir)
  const lines = r.stdout.split('\n')
  const repo = r.ok && lines[0] === 'true' && lines[1] ? { root: lines[1], prefix: lines[2] ?? '' } : null
  repoMemo.set(dir, { at: now, repo })
  if (repoMemo.size > 64) for (const [k, v] of repoMemo) if (now - v.at >= REPO_TTL) repoMemo.delete(k)
  return repo
}

export async function isRepo(dir: string): Promise<boolean> {
  return (await repoAt(dir)) !== null
}

/**
 * 刚 `git init` 完之后要用 —— 把那 5 秒的"是不是仓库"记忆**打掉**。不打的话刚 init 完的这几秒
 * 里,每条 handler 都还认为这儿不是仓库,而人看到的是"建好了但面板还是空的"。
 */
export function forgetIsRepo(dir: string): void {
  repoMemo.delete(dir)
}

/**
 * P2-6(见 设计文档):87 个 handler 里几乎每一个的头两行
 * 都是「解出 dir、不是仓库就吐一个占位值」—— 唯一真正重复的是**怎么判定**该不该短路,
 * 占位值本身按各通道的返回形状给(GitRepoStatus / GitOpResult / GitStashList … 形状互不相同,
 * 收不成一个常量,也不该收 —— 错误文案是各 handler 的既有约定,不能因为重构顺手改了)。
 *
 * ── 路径约定(B2/B9/B16,2026-11-07)────────────────────────────────────────────
 * 交给 `fn` 的 `dir` 是**仓库根**(show-toplevel),不是项目目录;于是 git 通道的**所有路径参数
 * 一律按仓库根相对**解释 —— 和 `status --porcelain` 吐出来的路径、`HEAD:<path>` 的解析基准是
 * 同一个。这是 DECISIONS 08-12 那条「cwd 用仓库根」的定案落到每一条整文件通道上。
 *
 * 之前 cwd 是项目目录,子目录项目(monorepo 里把 `<repo>/pkg/web` 当项目打开)里同一条通道
 * 同时用着两套基准:pathspec(`-- p`)按 cwd 解析、`HEAD:p` 按仓库根解析、porcelain 输出又是
 * 仓库根相对的。点「丢弃」仓库根那份 README.md,实际被丢的是 `pkg/web/README.md`;
 * reset-file 的 cat-file 看的是一个文件、checkout 写的是另一个。
 *
 * 渲染层手上是**项目相对**路径的地方(文件树、编辑器)调用前要自己拼上 `prefix`
 * (repoStatus 把它带回去,见 shared/git.ts 的 GitRepoStatus.prefix / toRepoPath / toProjectPath)。
 *
 * ⚠️ 没选的路:让 cwd 留在项目目录、给每条 pathspec 加 `:(top)` 魔法前缀。那只修 pathspec,
 *    `ls-files` 的输出、`reset -- .` 的范围、`stash` 落盘的位置仍按 cwd —— 一半通道换基准、
 *    一半不换,正是这次要收掉的那种"两套基准并存"。
 * ⚠️ 仓库根在远程项目目录**之上**时,前缀匹配认不出它是谁的 —— 所以这里把「这个根归哪台
 *    机器」挂在操作上下文上(见 git-run.ts 的 withRepoRoute / gitHostFor)。
 */
export async function withRepoDir<T>(
  pid: unknown,
  notRepo: T,
  fn: (root: string, prefix: string) => Promise<T>
): Promise<T> {
  const dir = dirForRequest(pid)
  const repo = dir ? await repoAt(dir) : null
  if (!dir || !repo) return notRepo
  return withRepoRoute(repo.root, gitHostFor(dir), () => fn(repo.root, repo.prefix))
}

/**
 * 同上,但只判「这个项目有没有工作目录」——给 initRepo 那类"允许非仓库、甚至已经是仓库反倒
 * 要报错"的少数几条用,它们的语义和 withRepoDir 的"非仓库就短路"正相反,不能套。
 */
export async function withProjectDir<T>(pid: unknown, noProject: T, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = dirForRequest(pid)
  return dir ? fn(dir) : noProject
}

/** 回给界面的报错上限。一个数,别在各处各写一遍 —— 两个不同的上限只会让人以为其中一处截断是有意的。 */
export const ERR_CAP = 2000

/**
 * 一次写操作的结果。
 *
 * `error` 仍然是 **git 的原话**(截断),因为渲染层的 `friendlyGitError` 是按英文子串认它的;
 * `kind` 是**新加的一格**,给不想再猜一遍的调用方(magit)。两者并存不是冗余 —— 换掉 `error`
 * 会让经典面板那五条大白话一条都不匹配,而那正是 gitEnv 钉死英文所保护的东西。
 */
export function opResult(r: { ok: boolean; stderr: string; timedOut?: boolean }): GitOpResult {
  if (r.ok) return { ok: true, error: '' }
  const { kind } = classifyLocal(r.stderr, r.timedOut ?? false)
  return { ok: false, error: r.stderr.trim().slice(0, ERR_CAP) || '操作失败', kind }
}

export const NOT_REPO: GitOpResult = { ok: false, error: '当前项目不是 git 仓库' }
export const BAD_INPUT: GitOpResult = { ok: false, error: '无效的输入' }

export function splitRefs(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 工作区有没有**没提交**的改动(已暂存的也算)。spinout / reset / merge-dissolve / cherry-move
 *  都拿它当闸 —— branch.ts 和 sequence.ts 两个域文件都要用,放这儿避免其中一个 import 另一个。 */
export async function anythingModified(dir: string): Promise<boolean> {
  const r = await git(['status', '--porcelain'], dir, true)
  return r.ok ? r.stdout.trim().length > 0 : false
}

/**
 * 一个 range 请求的白名单。**两端都必须给**,`symmetric` 必须是布尔。
 *
 * ⚠️ 不给 `symmetric` 一个默认值 —— 两个点和三个点比出来的东西不一样,而两边都不报错。
 *    悄悄按两个点算的话,界面上写着"这条分支干了什么",给的却是另一个答案。
 *
 * status.ts(git:range-detail)+ diff.ts(git:range-diff)两条通道都要解析同一种入参,
 * 放这儿避免其中一个 import 另一个才能拿到这个函数。
 */
export function readRange(v: unknown, safeRef: (r: unknown) => string | null): GitRange | null {
  const o = (v ?? {}) as Record<string, unknown>
  const from = safeRef(o['from'])
  const to = safeRef(o['to'])
  if (!from || !to || typeof o['symmetric'] !== 'boolean') return null
  return { from, to, symmetric: o['symmetric'] }
}

export const badRange = (r: GitRange | null, why: string): GitRangeDetail => ({
  ok: false,
  from: r?.from ?? '',
  to: r?.to ?? '',
  symmetric: r?.symmetric ?? false,
  fromHash: '',
  toHash: '',
  commits: 0,
  files: [],
  error: why
})

/**
 * 注册一条 git 通道。**所有通道全都走这儿,一条都不许直接用 `ipcMain.handle`**
 *(唯一的例外是 `git:proc-list`,理由写在 git-ipc.ts 里那一条自己的注释上)。
 *
 * 它顺手把命令日志(`$`)的上下文挂上:这一层之下的每一条 git 都自动带上正确的 channel 与
 * opId,不需要谁记得逐条传。漏一条的后果不是"少记一条",是 `$` 里出现一批**不知道属于谁**
 * 的命令 —— 而那个面板存在的全部意义就是"刚才那一下到底跑了什么"。
 *
 * `projectId` 取**最后一个参数**,这是这一层的既定约定(见 git-ipc.ts 里 registerGitHandlers
 * 的注释)。
 */
export function on(channel: string, fn: (event: unknown, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    const pid = args[args.length - 1]
    return withGitOp(channel, typeof pid === 'string' ? pid : '', async () => fn(event, ...args))
  })
}

/**
 * 一次写操作**成功**之后:告诉「有活放着没管」那一层去重扫(见 local-signals.ts 的
 * `noteLocalWorkChanged`)。否则你在这儿提交完,抽屉里那条"改了一半没提交"还会挂最多半小时 ——
 * 而这次改动就发生在本应用里,它自己明明知道。
 *
 * 只包会改变 **未提交 / 未推** 这两个数的那几条:stage / unstage 只在暂存区里挪,两个数都不动
 * (`dirty` 数的是 `status --porcelain` 的行数,暂存与否都在里头);create/delete-branch 也不动。
 * 失败的那些一律不通知 —— 什么都没变,重扫只是白 spawn 一堆 git。
 */
export async function afterWrite<T extends { ok: boolean }>(op: Promise<T>): Promise<T> {
  const r = await op
  if (r.ok) {
    noteLocalWorkChanged()
    // 世代号 +1:界面据它丢弃过期的 repo-state 响应(刷新是并发发的,回来的顺序不保证),
    // 后面 hunk 那一摊的 diff 缓存也据它作废。
    bumpGitGeneration()
  }
  return r
}
