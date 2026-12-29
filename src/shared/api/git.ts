// Bridge contract fragment: the `git` namespace of window.api. See ./index.ts.

import type {
  ConfigReadResult,
  GitNetResult,
  GitBisectState,
  GitBranchList,
  GitCherryList,
  GitCommitDetail,
  GitCommitFileDiff,
  GitCommitRefInfo,
  GitFileDiff,
  GitLogOpts,
  GitLogResult,
  GitOpResult,
  GitRange,
  GitRangeDetail,
  GitRefList,
  GitRemoteList,
  GitRepoStatus,
  GitResetFileResult,
  GitRewriteResult,
  GitSequenceStart,
  GitStashList,
  GitSubmoduleList,
  GitTagList,
  NoteReadResult,
  PatchFilesResult,
  WorktreeListResult
} from '../git'
import type { MagitAsk, MagitReply } from '../magit/wire'
import type { GitProcPage } from '../git-proc'
import type { GitRepoState, UntrackedListResult } from '../git-state'
import type { GitApplyResult, GitDiffFile, GitDiffTune } from '../git-diff'

/**
 * Git — the editor's compare-changes view (S5) + the 代码库管理 panel. Reads are
 * free-running; writes are explicit user actions and never touch the network.
 *
 * Every method takes the `projectId` LAST: git panels are resident per project, so "the
 * current project" is not necessarily "the repo this panel is showing" — a commit or a
 * checkout must never guess. Inside the editor domain use `useProjectGit()`, which binds
 * the id for you. Omitted → the current project (compat).
 *
 * **路径参数一律仓库根相对**(主进程的 cwd 是仓库根,见 main/git-ipc/shared.ts 的 withRepoDir),
 * 回来的路径(`status().files`、repoState、hunk 那一摊)也是。项目可以只是仓库里的一个子目录
 * (monorepo 里把 `<repo>/pkg/web` 当项目打开)—— 文件树、编辑器手上的项目相对路径调用前要拼上
 * `status().prefix`,拿回来的要换算回去才能交给 `fs.*`。换算走 shared/git.ts 的
 * `toRepoPath` / `toProjectPath`。
 */
export interface GitApi {
  /** The file's HEAD version + repo/tracked flags, to diff against current content.
   *  `path` 是仓库根相对的(见上面的路径约定)。 */
  fileDiff: (path: string, projectId?: string) => Promise<GitFileDiff>
  /** Working-tree summary: current branch + changed files (git status). */
  status: (projectId?: string) => Promise<GitRepoStatus>
  /**
   * A page of commits across all branches/tags (topo order) for the graph view.
   *
   * `opts` 是 magit 那张 `L` 菜单的筛子(作者、说明、只走第一父…)。**不传 = 从前那份行为**,
   * 所以经典面板的关系图一个字都不用改。筛坏了(比如一段坏正则)走 `GitLogResult.error`,
   * **不是**空 commits —— 「读不到」和「筛出来 0 条」是两件事。
   */
  /** 新 magit 的唯一一条通道。`at`:换一个仓库(子模块 / worktree),空 = 项目所在的那个。 */
  magit: <K extends MagitAsk['k']>(ask: Extract<MagitAsk, { k: K }>, at?: string, projectId?: string) => Promise<MagitReply[K]>
  log: (skip: number, limit: number, opts?: GitLogOpts, projectId?: string) => Promise<GitLogResult>
  /** One commit's full message + changed-file list (vs its first parent). */
  commitDetail: (hash: string, projectId?: string) => Promise<GitCommitDetail | null>
  /** A file's before/after content for one commit (Monaco diff payload). */
  commitFileDiff: (hash: string, path: string, oldPath?: string, projectId?: string) => Promise<GitCommitFileDiff>
  /** Local + remote-tracking branches and the current one (branch switcher). */
  branches: (projectId?: string) => Promise<GitBranchList>
  /**
   * 取回远端(`fetch --prune`)—— **只更新 remote-tracking ref,不动工作区**。
   *
   * ⚠️ 这三条是全应用**唯一**会碰网络的 git 操作,而且只在你点按钮时跑(没有定时 fetch:
   * 定时动网络 + 凭据不该是默认行为)。主进程那边保证"要么成、要么带着原因失败",绝不挂着。
   */
  fetch: (
    opts?: {
      remote?: string
      all?: boolean
      /** `--tags` —— 把标签也取回来(git 默认只取指到已取回提交上的那些)。 */
      tags?: boolean
      /**
       * `--force` —— 允许**非快进**地覆盖本地那份远端跟踪 ref。
       *
       * ⚠️ 它动的只是 `refs/remotes/…`,不碰你的工作区和本地分支。远端被强推过之后本地那份
       * 对不上、fetch 一直拒绝时才用得到。
       */
      force?: boolean
      /**
       * 只取这一条(magit 的 `f o` 挑一条分支 / `f r` 手写 refspec)。
       *
       * ⚠️ 和 `all` **互斥**:`git fetch --all <refspec>` 是句没有意义的话。两个都给时以
       * 这一条为准 —— 人明确指了要取什么。
       */
      refspec?: string
      /** `--recurse-submodules` —— 子模块的 remote-tracking ref 也一起更新(**不动工作区**)。 */
      submodules?: boolean
    },
    projectId?: string
  ) => Promise<GitNetResult>
  /**
   * 拉取,**只允许快进**(merge 还是 rebase 是有主张的决定,不该由一颗按钮替你选)。
   *
   * `autostash`:工作区脏的时候先自动放一边、拉完再取回来。不给的话 git 直接拒绝,而
   * "手上有活儿的时候想拉一下"恰恰是最常见的场景。
   */
  pull: (
    opts?: {
      autostash?: boolean
      /**
       * 从**这个远端的同名分支**拉(magit 的 `F p`:pushRemote 那一档)。
       *
       * ⚠️ 不给 = 走这条分支配的 upstream(`F u`)。两者在 fork 工作流里是**两个地方** ——
       * 这也正是 magit 把它们分成两个键的理由。
       */
      remote?: string
      /** `--force` —— 只有在远端被重写过、而你确定要跟着它走时才用得上。 */
      force?: boolean
    },
    projectId?: string
  ) => Promise<GitNetResult>
  /**
   * 推送。`force`:`'lease'` = `--force-with-lease`(远端有你没见过的提交就拒绝,这是强推的
   * 默认档)、`'hard'` = 裸 `--force`(**会覆盖别人的提交**,界面上要再确认一次)。
   */
  /**
   * ⚠️ `dryRun`(magit 的 `P -n`):跑 `--dry-run`,**什么都不推**。它的输出和真推一模一样,
   * 所以 summary 由主进程加上「干跑,什么都没推」的前缀 —— 这个开关存在的意义是"强推之前
   * 先看一眼",看错了比不看更糟。
   */
  push: (
    opts?: {
      setUpstream?: boolean
      force?: 'lease' | 'hard'
      remote?: string
      dryRun?: boolean
      /** `--no-verify` —— 跳过本地 pre-push 钩子(同提交那边的 `-n`)。 */
      noVerify?: boolean
      /**
       * 标签怎么带:`'all'` = `--tags`(全部推上去),`'follow'` = `--follow-tags`(只推**指到
       * 这次要推的提交上**的那些带注释标签)。
       *
       * ⚠️ 两者互斥,所以做成一个字段而不是两个布尔 —— 两个布尔的话"都开着"是个说不出来的
       * 状态,而 git 那时的行为不是两者之和。
       */
      tags?: 'all' | 'follow'
      /**
       * 手写的 refspec / 分支名(magit 的 `P o` 推别的分支、`P r` 手写 refspec)。
       *
       * ⚠️ 三种落点互斥,优先级:`refspec` > `matching` > 推当前分支。
       */
      refspec?: string
      /** `--matching` —— 推所有两边同名的分支(magit 的 `P m`)。 */
      matching?: boolean
    },
    projectId?: string
  ) => Promise<GitNetResult>
  /** Switch to a local branch (git checkout). */
  checkout: (name: string, projectId?: string) => Promise<GitOpResult>
  /**
   * Switch to a remote-tracking branch ('origin/main'): checks out the same-named local
   * branch if there is one, else creates one tracking the remote. Never fetches.
   */
  checkoutRemote: (remoteRef: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 新建一条分支。默认**切过去**(`git checkout -b`,magit 的 `b c`);
   * `checkout: false` 则留在原地(`git branch`,magit 的 `b n`)。
   */
  createBranch: (name: string, opts?: { checkout?: boolean }, projectId?: string) => Promise<GitOpResult>
  /** Delete a merged local branch (git branch -d — refuses current/unmerged). */
  deleteBranch: (name: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 改分支名(`git branch -m`)。
   *
   * ⚠️ 用 `-m` 不是 `-M`:后者会**覆盖**一个已存在的同名分支,而那不可逆。重名时让 git 自己拒。
   */
  renameBranch: (from: string, to: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 改分支的 upstream(`git branch --set-upstream-to=<upstream> <branch>`)。`upstream` 必须是
   * 已存在的远端跟踪分支('origin/feat/x')。拉取报 `upstream-mismatch` 时那颗按钮走这里。
   */
  setUpstream: (branch: string, upstream: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 提交。`stagedOnly` 只提交索引里的;否则先把所有改动暂存起来。
   *
   * ⚠️ 第二个参数**两种形状都收**:老的是 `stagedOnly: boolean`(经典面板那颗按钮),新的是
   * `{stagedOnly?, noVerify?}`。`noVerify` = `--no-verify`,这一次跳过钩子 —— 本仓的
   * pre-commit 要跑近百秒,急着提交时它是唯一的出路。
   */
  commit: (
    message: string,
    opts?: boolean | {
      stagedOnly?: boolean
      noVerify?: boolean
      allowEmpty?: boolean
      /** `--author=` —— 只挡空白/控制字符和开头的 `-`,**格式交给 git 判**(它自己会明确报)。 */
      author?: string
    },
    projectId?: string
  ) => Promise<GitOpResult>
  /**
   * 造一条 `fixup!` / `squash!` 提交挂到某一条上;`instant` 的话造完**立刻** autosquash 折进去。
   *
   * magit 最被称道的工作流之一:review 意见回来了,改完不必回头 rebase,直接挂一条 fixup,
   * 攒够了再一把折。折那一步带 `--autostash`(这条路的典型用法就是"刚改完东西",工作区是脏的)。
   */
  commitFixup: (
    hash: string,
    opts?: {
      /**
       * 挂哪一种(magit 的 `c f` / `c s` / `c A` / `c n` / `c W`):
       *  · `fixup`  —— `--fixup=<c>`,折进去时**静静**并进那条(说明不变);
       *  · `squash` —— `--squash=<c>`,折的时候让你合并说明;
       *  · `amend`  —— `--fixup=amend:<c>`,折进去时**连说明一起替换**(git 2.32+);
       *  · `reword` —— `--fixup=reword:<c>`,**只换说明、不动内容**(所以它不要求索引里有东西)。
       */
      mode?: 'fixup' | 'squash' | 'amend' | 'reword'
      instant?: boolean
      noVerify?: boolean
      /**
       * 现在就写好最终说明(magit 那三条带 `--edit` 的:`A` / `n` / `W`)。
       *
       * ⚠️ 实现是**生成之后 amend**:`--fixup=amend:` 和 `-m` 在 git 里**不能同用**
       * (2.39 实测直接 fatal)。amend 那一步走 `-F -`,因为这种说明是多段结构。
       */
      message?: string
    },
    projectId?: string
  ) => Promise<GitSequenceStart>
  /** Throw away a file's UNSTAGED changes (restore from index / delete untracked). */
  discard: (path: string, projectId?: string) => Promise<GitOpResult>
  /** Stage one file (git add -- path). */
  stage: (path: string, projectId?: string) => Promise<GitOpResult>
  /** Unstage one file (renames unstage both paths). */
  unstage: (path: string, renamedFrom?: string, projectId?: string) => Promise<GitOpResult>
  /** Stage everything (git add -A). */
  stageAll: (projectId?: string) => Promise<GitOpResult>
  /** Unstage everything. */
  unstageAll: (projectId?: string) => Promise<GitOpResult>
  /**
   * 「放一边」——默认连未跟踪的一起(`git stash push -u`,magit 的 `z z`)。
   *
   * `include`:`'untracked'`(默认,`-u`)/ `'all'`(`-a`,连 .gitignore 掉的)/ `'none'`(只跟踪的)。
   * `scope`:`'both'`(默认)/ `'index'`(只存已暂存的,`--staged`)/ `'keep-index'`(都存,但索引
   * 保持原样,`--keep-index`)。
   *
   * ⚠️ `'index'` 走的是 `git stash push --staged`,**git 2.35 才有**。老版本上主进程会把它
   * 翻译成一句人话的失败,而不是甩一段 usage —— 见 stashPush 的实现。
   */
  stashPush: (
    opts?: { include?: 'untracked' | 'all' | 'none'; scope?: 'both' | 'index' | 'keep-index' },
    projectId?: string
  ) => Promise<GitOpResult>
  /**
   * **只存一半**(magit 的 `z w` / `z I` / `z W`)—— porcelain 里没有这件事,主进程是手工
   * `write-tree` / `commit-tree` 拼出那条 stash 的。
   *
   * `part`:`'index'` 只存**已暂存**的那半 / `'worktree'` 只存**改了但没暂存**的那半。
   * `keep`:`true`(默认)= 快照,工作区和索引一个字节不动;`false` 只有 `z w` 给 —— 存完之后
   * 把工作区按索引还原(`checkout -- .`),**索引里那半留着**。
   * `include`:未跟踪的文件,**只对 `'worktree'` 有意义**(未跟踪按定义不在索引里)。
   *
   * ⚠️ `keep: false` 那条路上,"存进 refs/stash"和"清工作区"是**两步**。第二步失败时 `error`
   * 里会明说「已经存下了,别重按」—— 那句话必须原样显示,重按一次就是第二条一样的 stash。
   */
  stashHalf: (
    opts: { part: 'index' | 'worktree'; keep?: boolean; include?: 'untracked' | 'all' | 'none'; message?: string },
    projectId?: string
  ) => Promise<GitOpResult>
  /** Stashed change-sets, newest first. ⚠️ 包了一层:`ok:false` 是「读不到」,
   *  `ok:true` + 空 `entries` 才是「一条都没有」—— 两者在界面上必须画成不同的东西。 */
  stashList: (projectId?: string) => Promise<GitStashList>
  /**
   * 「取回」— `git stash pop stash@{index}`(应用之后把这条删掉)。
   *
   * `hash` 可省,但**给了才安全**:下标会滑动(在终端里 pop 过一次,面板上的列表就旧了),
   * 那时同一个下标指的是**另一条**改动 —— 而 pop 会把它合进工作区然后删掉。给了 sha 主进程
   * 就先回读比对,对不上整个拒绝。magit 一律给;经典面板那颗按钮只有下标(所以可省)。
   */
  stashPop: (index: number, hash?: string, projectId?: string) => Promise<GitOpResult>
  /** 「应用」— `git stash apply`。和 pop 的唯一区别:**那条 stash 留着**(先试试看)。 */
  stashApply: (index: number, hash?: string, projectId?: string) => Promise<GitOpResult>
  /** 「丢掉」— git stash drop stash@{index}. `hash` is that entry's own sha (from
   *  stashList): the drop refuses unless it still matches, so a stale list can't
   *  take out the wrong change-set. */
  stashDrop: (index: number, hash: string, projectId?: string) => Promise<GitOpResult>
  /**
   * `git commit --amend` —— 把暂存的东西并进**上一条**提交。
   *
   * `noEdit: true` 沿用原说明(magit 的 `c e` 扩展);否则 `message` 必给。两种都**重写上一
   * 条**,原来那条从此只在 reflog 里 —— 所以结果里带 `previous`,界面必须原样打出来。
   *
   * ⚠️ 主进程**不拦**「这条已经推上去了」:改一条已推送的提交再 force-with-lease 是正当
   * 工作流。判断和警告都在渲染层(它手上有 `unpushed` 那一帧)。
   */
  amend: (opts: { message?: string; noEdit?: boolean }, projectId?: string) => Promise<GitRewriteResult>
  /**
   * `git reset --soft|--mixed|--hard <ref>`。
   *
   * ⚠️ 只有 `hard` 会动工作区,所以只有它要 `confirmDestructive: true`(只认字面 true)。
   * 对 soft/mixed 也要确认只会让人学会闭眼按确认。
   *
   * `ref` 是 refish(`HEAD~1` / sha / `origin/main`),能不能解析由主进程 `rev-parse` 说了算。
   * 结果里的 `previous` 是**动手之前** HEAD 的 sha —— 那是唯一的退路。
   */
  /**
   * ⚠️ `'index'` 是**另一类东西**,别被摆在一起骗了:前四档都挪 HEAD(会改写历史,所以带
   * `previous` 退路),而 `'index'` 只把索引换成那条提交的样子(`git reset <ref> -- .`),
   * **HEAD 和工作区一个字节不动**。magit 也把它单列(`X i`)。
   */
  reset: (
    opts: { mode: 'soft' | 'mixed' | 'hard' | 'keep' | 'index'; ref: string; confirmDestructive?: boolean },
    projectId?: string
  ) => Promise<GitRewriteResult>
  /**
   * 把一个动作打到**当前那个**中间态上(rebase / merge / cherry-pick / revert / am / bisect)。
   *
   * ⚠️ 渲染层**只送动作名**,打到哪个子命令由主进程按 `.git` 里的真实状态决定 —— 界面手上
   * 那一帧可能旧了,而 `git merge --skip` 根本不存在、`rebase --quit` 与 `--abort` 的后果
   * 完全不同。能不能做由 `GitRepoState.sequencerActions` 说了算(同样是主进程推导的)。
   */
  /**
   * `git revert` —— 造一条**反向提交**。撤掉一条**已经推出去**的提交,唯一正确的做法
   * (reset 一条已推送的提交等于强迫强推)。
   *
   * `noCommit: true` = magit 的 `v`「Revert changes」:只把反向改动放进工作区,不提交。
   * ⚠️ 目标是合并提交时主进程会自动按**第一父**(`-m 1`)反做,并在结果里带 `mainline: true`
   * —— 界面必须说出来(不给 `-m` 的话 git 直接拒绝,而给了就等于替他选了一个父)。
   */
  revert: (
    hash: string,
    opts?: {
      noCommit?: boolean
      /** `--strategy=`,白名单同 {@link merge}。 */
      strategy?: string
      /**
       * `-m <n>` —— 反做一条**合并提交**时以第几个父为准(1..16)。
       *
       * ⚠️ 不给时主进程会自己判:是合并提交就用第 1 个父。给了就**顶掉**那份自动值 ——
       * 人手填这个数的唯一场合正是"我要的不是第 1 个父"。
       */
      mainline?: number
      /**
       * 反做出来那条提交的说明(magit 的 `-e`)。
       *
       * ⚠️ 实现是**两步**:先 `--no-commit` 反做进索引,再 `commit -m`。不走 git 的 `-e` 是
       * 因为那会起编辑器,而在子进程里那等于挂住。结果和 `-e` 一样:一条提交、说明是你写的。
       * ⚠️ 撞上冲突时**不提交**(那时该由你解决完再自己提交)。
       */
      message?: string
    },
    projectId?: string
  ) => Promise<GitSequenceStart>
  /** `git cherry-pick` —— 把一条提交捡到当前分支上。`noCommit` 同 {@link revert}。 */
  cherryPick: (
    hash: string,
    opts?: {
      noCommit?: boolean
      /**
       * `-x` —— 在说明末尾加一行 `(cherry picked from commit …)`。
       *
       * ⚠️ 只在 `noCommit` 为假时有意义(不提交就没有说明可写),主进程会忽略这种组合。
       */
      recordOrigin?: boolean
      /** 同 {@link revert} 那几个。 */
      strategy?: string
      mainline?: number
      message?: string
    },
    projectId?: string
  ) => Promise<GitSequenceStart>
  /**
   * `git merge <ref>`。
   *
   * ⚠️ `ff` 是**有主张的选择**,所以它在界面上是一个看得见的开关而不是默认:`'only'` 只快进、
   * `'no'` 一定造合并提交、省略 = git 自己决定。和 {@link pull} 那条「只允许快进」不同 ——
   * 那条是我们替用户定的,而 merge 是他明确要合并,该由他选。
   */
  merge: (
    ref: string,
    opts?: {
      ff?: 'only' | 'no'
      squash?: boolean
      noCommit?: boolean
      /** `--strategy=` —— **白名单**:ort / recursive / resolve / octopus / ours / subtree。 */
      strategy?: string
      /** 合并提交的说明(magit 的 `m e`)。不给就用 git 生成的那句。 */
      message?: string
      /**
       * 合并完**把那条分支删掉**(magit 的 `m a` Absorb)。
       *
       * ⚠️ 只在**干净合完**之后才删 —— 停在冲突上时那条分支还没真的进来。删不掉时整条仍是
       * 成功(合并做成了),原因放在 `note` 里。
       */
      absorb?: boolean
    },
    projectId?: string
  ) => Promise<GitSequenceStart>
  /**
   * **发起**一次 rebase(magit 的 `r` 菜单;我们原来只有"停在半路之后"那一半)。
   *
   * ⚠️ 四种形状共用这一条,分岔只在参数上:
   *  · 只给 `onto`              → `rebase <onto>`,把当前分支挪到它上面;
   *  · `onto` + `upstream`      → `rebase --onto <onto> <upstream>`,**只挪 upstream..HEAD
   *    那一段**(magit 的 subset)—— 唯一能"只搬走一半提交"的形式;
   *  · `autosquash`             → 顺带把攒着的 `fixup!` / `squash!` 折进去;
   *  · `since`                  → 编排**从这条(含)起**的那一段(magit 的 `r i`)。它和
   *    `onto` / `upstream` **互斥**,而且自带 `interactive`。落点是 `<since>^`;`since` 是
   *    根提交时主进程退到 `--root`。
   *
   * ⚠️ `interactive` 会让 rebase **一开始就停下来**,todo 原样摆在「进行中」那一段里等你用
   * `p r e s f d` 和 `⌥↑↓` 排,排完按 `r` 继续。实现是主进程把 `GIT_SEQUENCE_EDITOR` 指到
   * 一个只插一行 `break` 的自带脚本上 —— 渲染层送的只是这个布尔,**没有任何命令文本**。
   *
   * ⚠️ 一律带 `--autostash`:rebase 在工作区脏时直接拒绝,而"改到一半才想起来先 rebase"
   * 恰恰是最常见的场景。
   * ⚠️ 撞上冲突时和 merge / revert 一样是 `ok: true` + `conflicted: true`;按计划停在 todo 上
   * 是 `ok: true` + `stopped: true`。**两者不是一回事**,见 GitSequenceStart。
   */
  rebaseStart: (
    opts: {
      onto?: string
      upstream?: string
      since?: string
      autosquash?: boolean
      interactive?: boolean
      /** `--keep-empty` —— 挪的时候保住那些不改任何东西的空提交(默认会被扔掉)。 */
      keepEmpty?: boolean
      /**
       * 日期怎么算。`'committer-is-author'` = `--committer-date-is-author-date`(提交日期
       * 沿用原作者日期);`'now'` = `--ignore-date`(作者日期改成现在)。
       *
       * ⚠️ 互斥,所以是一个字段:两个布尔的话"都开着"在 git 那儿是**后一个赢**,而界面说不出
       * 是哪个。
       */
      dates?: 'committer-is-author' | 'now'
      /**
       * `--rebase-merges` —— 挪的时候保住合并结构。
       *
       * 空串 / `'true'` = 不带值那种;另外只认 `'rebase-cousins'` / `'no-rebase-cousins'`。
       */
      rebaseMerges?: string
      /** `--update-refs`(git 2.38+)—— 挪的时候把路过的那些分支指针一起带上。 */
      updateRefs?: boolean
      /** `--no-verify` —— 跳过 rebase 期间的钩子。 */
      noVerify?: boolean
      /**
       * 一步到位地把某条提交标成 `edit`(停在它上面让你改)或 `drop`(删掉它)——
       * magit 的 `r m` / `r k`。
       *
       * ⚠️ 和 `since`(`r i`,停下来让你自己排)是**两条路**:这一条不停在第一条上,
       * 它直接跑到那儿。todo 里找不到那条提交时整次 rebase 被放弃(而不是照原样跑完 ——
       * 后者会静默地什么都没改)。
       */
      mark?: { hash: string; cmd: 'edit' | 'drop' }
    },
    projectId?: string
  ) => Promise<GitSequenceStart>
  sequencer: (action: 'continue' | 'skip' | 'abort' | 'quit', projectId?: string) => Promise<GitOpResult>
  /**
   * 改写停在半路的交互式 rebase 的 todo(重排 / 改动作 / 丢弃)。
   *
   * ⚠️ 只送 `{oid, cmd}`,**永远不送命令文本** —— todo 里的 `exec` 会原样丢给 shell 跑。
   * 两道闸都在主进程:`cmd` 走六项白名单,`oid` 必须是**现有 todo 里已经有的**(于是渲染层
   * 造不出新行)。现有 todo 里但凡有一条非白名单指令,整个拒绝编辑并说出是哪一条。
   */
  rebaseTodo: (
    items: readonly { oid: string; cmd: 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop' }[],
    projectId?: string
  ) => Promise<GitOpResult>
  /**
   * 往仓库根的 `.gitignore` 里**追加**一条规则(magit 的 `i`)。
   *
   * ⚠️ 追加不重写 —— `.gitignore` 是用户的文件,有注释、分组、顺序。已经有同样一条时不重复加
   * (连按两下不该留两行一样的),那时回 `nothing-to-do`。
   */
  ignoreAdd: (rule: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 让 git 不再跟踪一个文件,但**盘上留着**(magit 的 `K`,即 `git rm --cached`)。
   *
   * ⚠️ 和 `discard` 是两件完全不同的事:那个删的是**改动**,这个删的是**跟踪关系**,文件本身
   * 一个字节不动。未跟踪的文件按这个键会被拒绝(回 `nothing-to-do`)。
   */
  untrack: (path: string, projectId?: string) => Promise<GitOpResult>
  // ── 补丁(magit 的 `W` 生成 / `w` 应用)──────────────────────────────────
  /** 仓库根下的 `.patch` / `.diff`(给"应用哪个"当候选)。**只看根这一层**,不递归。 */
  patchFiles: (projectId?: string) => Promise<PatchFilesResult>
  /**
   * `git format-patch` —— 把一段提交导成 `.patch`(magit 的 `W c`)。
   *
   * `range` 是 `HEAD~3..HEAD` 这种,或者一个数字 N(= 最近 N 条)。
   * ⚠️ 落在**仓库根**,而且回带 `files` —— 一句"导出成功"而不说导到哪儿等于没导。
   */
  formatPatch: (range: string, projectId?: string) => Promise<GitOpResult & { files?: string[] }>
  /**
   * `git am` —— 应用邮件补丁,**会产生提交**(作者/日期/说明都来自补丁)。
   *
   * ⚠️ 和 {@link applyPatch} 是两件事:后者只把改动铺到工作区。混起来的代价是历史里少了
   * 原作者,而那不可见。撞冲突时进中间态(`kind:'am'`),`r`/`s`/`a` 照旧能用。
   */
  am: (
    files: string[],
    opts?: {
      threeWay?: boolean
      scissors?: boolean
      keep?: boolean
      keepNonPatch?: boolean
      dates?: 'committer-is-author' | 'now'
      /** `-p<n>` —— 去掉路径前面几层。 */
      strip?: number
    },
    projectId?: string
  ) => Promise<GitSequenceStart>
  /**
   * `git apply` —— 只把补丁铺到工作区(magit 的 `w a`),**不产生提交、也不进索引**。
   *
   * 这条路的用处是"先看看这个补丁改了什么"。
   */
  applyPatch: (
    file: string,
    opts?: { threeWay?: boolean; strip?: number; reverse?: boolean },
    projectId?: string
  ) => Promise<GitOpResult>
  /**
   * 在当前项目目录里 `git init`(magit 的 `I`)。
   *
   * ⚠️ 已经是仓库时**直接拒绝** —— `git init` 在已有仓库里是"重新初始化",而那句话对着一个
   * 按了 `I` 的人毫无意义。初始分支名跟着用户的 `init.defaultBranch` 走,我们不替他定。
   */
  init: (projectId?: string) => Promise<GitOpResult>
  /** 读一条提交的 note。**没有 note 不是错误** —— `ok:true` + 空 `note`。 */
  noteRead: (hash: string, projectId?: string) => Promise<NoteReadResult>
  /**
   * 给一条提交写 note(magit 的 `T`)。**空值 = 删掉它**。
   *
   * ⚠️ note **不会跟着推送走**(它在 `refs/notes/commits` 里,默认 refspec 不含它)——
   * 界面必须把这句说出来,否则人以为写完别人就看得见。
   */
  noteWrite: (hash: string, message: string, projectId?: string) => Promise<GitOpResult>
  // ── worktree(magit 的 `Z`)───────────────────────────────────────────────
  /** 这个仓库的所有 worktree(含主工作树本身)。 */
  worktrees: (projectId?: string) => Promise<WorktreeListResult>
  /**
   * 加一个 worktree。`newBranch` 给了就**新建一条分支**(`-b`);否则 `branch` 是要 checkout
   * 的已有分支。两者互斥(给了 `newBranch` 时 `branch` 被忽略)。
   *
   * ⚠️ 一条分支不能同时在两个 worktree 里 checkout —— git 自己拦,那句拒绝已经说得清楚。
   */
  worktreeAdd: (
    path: string,
    opts?: { branch?: string; newBranch?: string },
    projectId?: string
  ) => Promise<GitOpResult>
  worktreeMove: (from: string, to: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 删一个 worktree。
   *
   * ⚠️ **不带 `--force`**:git 会拒绝一个还有未提交改动的 worktree,而那道拒绝正是要的 ——
   * 强删等于把另一个目录里没提交的活儿悄悄删掉,而那个目录当时可能根本没开着。
   */
  worktreeRemove: (path: string, projectId?: string) => Promise<GitOpResult>
  // ── 子模块(magit 的 `o`)/ subtree(`O`)────────────────────────────────────
  /**
   * 这个仓库的子模块。
   *
   * ⚠️ 只列**这一层**(不递归):子模块里的子模块是那个仓库的事,把它们摊平进同一张表,人
   * 会分不清哪一条 `deinit` 是在动谁。
   */
  submodules: (projectId?: string) => Promise<GitSubmoduleList>
  /**
   * 加一个子模块(clone + 登记 + 暂存)。**会联网**。
   *
   * ⚠️ 成功之后 `.gitmodules` 和那个目录**已经在暂存区里**了,还差一次提交。
   */
  submoduleAdd: (url: string, path: string, projectId?: string) => Promise<GitNetResult>
  /**
   * 登记 / 拉起 / 更新 / 对地址,四选一。`path` 不给就是**所有**子模块。
   *
   * · `register`   只把地址抄进 `.git/config`,盘上不动
   * · `populate`   该 clone 的 clone(= `update --init --recursive`)
   * · `update`     把已拉起的挪到父仓库记着的那条 sha
   * · `sync`       `.gitmodules` 里的地址改了之后,把 `.git/config` 里那份跟着改
   */
  submoduleUpdate: (
    mode: 'register' | 'populate' | 'update' | 'sync',
    path?: string,
    projectId?: string
  ) => Promise<GitNetResult>
  /**
   * 卸掉一个子模块的内容(`deinit`)—— 目录清空,登记还在,随时能 `populate` 回来。
   *
   * ⚠️ **不带 `--force`**:子模块里有没提交的改动时 git 会拒绝(同 `worktreeRemove`)。
   */
  submoduleUnpopulate: (path: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 彻底移掉一个子模块(deinit + `git rm`)。🔴 `confirm` 必须是 `true`。
   *
   * ⚠️ 第一步成了、第二步没成时 `error` 里会明说「目录已经空了、登记还在」—— 那句要原样显示。
   */
  submoduleRemove: (path: string, confirm: boolean, projectId?: string) => Promise<GitOpResult>
  /**
   * subtree:把另一个仓库的内容**真的合进**一个子目录。三条都**会联网**。
   *
   * ⚠️ `squash` 只对 `add` / `pull` 有效(push 不认它,主进程按模式拼,不透传)。
   */
  subtree: (
    mode: 'add' | 'pull' | 'push',
    opts: { prefix: string; repo: string; ref: string; squash?: boolean },
    projectId?: string
  ) => Promise<GitNetResult>
  // ── 二分找坏提交(magit 的 `B`)/ 克隆(`C`)──────────────────────────────
  /**
   * 现在这次 bisect 走到哪儿了。**不在 bisect 里不是错误** —— 回一份 `active:false` 的空表。
   */
  bisectState: (projectId?: string) => Promise<GitBisectState>
  /**
   * 开一次 bisect。两端都要给。
   *
   * ⚠️ 参数顺序:**先坏的、后好的**。反着给不会报错,只会得出一个错的结论。
   */
  bisectStart: (bad: string, good: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 给一条提交表态,或者收摊。`ref` 留空 = 说当前这条(最常用)。
   *
   * ⚠️ `'reset'` 之外的三条在**没有正在进行的 bisect** 时会被主进程拦下(`nothing-to-do`),
   * 因为 git 那时只会印一句英文 usage,屏幕上看起来就是"按了没反应"。
   */
  bisectMark: (
    action: 'good' | 'bad' | 'skip' | 'reset',
    ref?: string,
    projectId?: string
  ) => Promise<GitOpResult>
  /**
   * 克一个仓库下来,并把它**登记成项目**(但**不切过去** —— 见 `summary`)。
   *
   * ⚠️ `dest` 要绝对路径,而且**必须还不存在**:git 自己肯用空目录,但那个空目录常常是
   * 手滑打错的路径,克完就散在盘上没人管。这里比 git 严一格。
   *
   * ⚠️ `bare` 的仓库**不登记成项目** —— 里头没有工作区,项目那一侧打不开。
   */
  clone: (
    url: string,
    dest: string,
    opts?: { bare?: boolean; depth?: number },
    projectId?: string
  ) => Promise<GitNetResult>
  // ── git config(magit 的 `b C` / `f C` / `F C` / `P C` / `M C`)────────────
  /**
   * 读一批 git config(**白名单内的**)。
   *
   * `scope`:`'branch'`(要 `name` = 分支名)/ `'remote'`(要 `name` = 远端名)/ `'repo'`(仓库级)。
   *
   * ⚠️ 回来的 `values` 里**没配过的键根本不出现**,不是空串 —— "没配"和"配成空"在 git 里是
   * 两件事(前者用默认值,后者是显式的空)。
   */
  configRead: (
    scope: 'branch' | 'remote' | 'repo',
    name?: string,
    projectId?: string
  ) => Promise<ConfigReadResult>
  /**
   * 写一个 git config。**值传空串 = 删掉这一项**(恢复默认)。
   *
   * ⚠️ 键走**白名单**(见主进程的 CONFIG_KEYS):放开成任意键等于把 `core.editor` /
   * `core.hooksPath` / `credential.helper` 交给渲染层 —— 那三个各自都能变成一次远程代码执行
   * 或者凭据泄露。
   */
  configWrite: (
    scope: 'branch' | 'remote' | 'repo',
    name: string | undefined,
    key: string,
    value: string,
    projectId?: string
  ) => Promise<GitOpResult>
  /**
   * **只算不做**:合并 `ref` 会是什么样(magit 的 `m p` Preview)。报告放在 `note` 里
   * (能不能快进 / 会带进来多少改动 / 有没有冲突、哪几个文件)。
   *
   * ⚠️ 走 `merge-tree --write-tree`(git 2.38+),**一个字节都不写工作区** —— 不是"真合一次
   * 再 abort"。这条键的全部意义正是"我还没决定要不要合"。
   */
  mergePreview: (ref: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 把**当前分支**并进另一条,然后删掉当前这条(magit 的 `m d` Dissolve)——`merge` 的
   * `absorb` 的反向。
   *
   * ⚠️ 撞上冲突时**不删也不切回来**(你正停在目标分支上解冲突),情况写在 `note` 里。
   */
  mergeDissolve: (into: string, opts?: { ff?: 'only' | 'no' }, projectId?: string) => Promise<GitOpResult>
  /**
   * 把**一条提交**从一条分支搬到另一条(magit 的 `A h` / `A d` / `A n` / `A s`)。
   *
   * 四步:建目标分支(不存在时,从 `createAt` 长)→ 切过去 → `cherry-pick` → 回到 `from`
   * 并用 `rebase --onto <c>^ <c>` 把它从那边删掉。`from` 不给 = 只捡过来、不删。
   *
   * ⚠️ 中途出事时整条仍是 `ok: true`,**做到哪儿了写在 `note` 里** —— 它会动两条分支,
   * 半路停下时人必须知道自己现在在哪。
   * ⚠️ 工作区脏着直接拒绝(要切两次分支)。
   */
  cherryMove: (
    hash: string,
    opts: { from?: string; to: string; createAt?: string; checkoutDst?: boolean },
    projectId?: string
  ) => Promise<GitOpResult>
  // ── 储藏的另外几条(magit 的 `z Z` / `z b` / `z B` / `z f`)─────────────────
  /**
   * **快照**:存一份 stash,但工作区一个字节不动(magit 的 `z Z`)。
   *
   * ⚠️ 和 {@link stashPush} 的区别是**做完之后工作区还在不在** —— 那正是"存个档继续干"和
   * "先收起来"的全部差别。
   */
  stashSnapshot: (message?: string, projectId?: string) => Promise<GitOpResult>
  /**
   * 拿一条 stash 开一条新分支。
   *
   * `here: false`(默认,magit 的 `z b`)从**那条 stash 被造出来时**的提交上长(应用干净时
   * git 顺手删掉那条 stash);`here: true`(`z B`)从**当前 HEAD** 长,再把 stash 应用上去。
   */
  stashBranch: (name: string, index: number, opts?: { here?: boolean }, projectId?: string) => Promise<GitOpResult>
  /** 把一条 stash 写成 `0001-<标题>.patch`(落在仓库根)。`path` 是落点 —— 必须显示出来。 */
  stashFormatPatch: (index: number, projectId?: string) => Promise<GitOpResult & { path?: string }>
  // ── 分支的另外几条(magit 的 `b s` / `b S` / `b x`,以及 `X b` / `X w`)──────
  /**
   * 把一条分支重置到别处(magit 的 `b x` 和 `X b` —— 它们是同一条命令)。
   *
   * ⚠️ 两条路:**不是当前分支**时只动 ref(工作区一个字节不动,不用确认);**是当前分支**时
   * 它就是 `reset --hard`,工作区里没提交的东西会丢 ⇒ 必须 `confirmDestructive`。
   */
  branchReset: (
    name: string,
    to: string,
    opts?: { confirmDestructive?: boolean },
    projectId?: string
  ) => Promise<GitRewriteResult>
  /**
   * 把当前分支上**还没推**的几条甩成一条新分支(magit 的 `b s` / `b S`)。
   *
   * 做完之后新分支拿着那几条,**原分支退回它和上游的分叉点**。`checkout: false`(spin-out)
   * 在工作区脏时会**自动变成 spin-off**(切过去)—— 留在原地要 `reset --hard`,那会丢东西。
   * 那次自动切换会放在 `note` 里说出来。
   */
  branchSpinoff: (name: string, opts?: { checkout?: boolean }, projectId?: string) => Promise<GitOpResult>
  /**
   * 只把**工作区**换成某条提交的样子(magit 的 `X w`)—— HEAD 和索引不动。
   *
   * ⚠️ 会覆盖没提交的改动 ⇒ 必须 `confirmDestructive`。
   * ⚠️ 只铺那条提交里**有的**文件:后来新增的文件会留在原地(git 层面的事实,界面要说出来)。
   */
  resetWorktree: (ref: string, opts: { confirmDestructive?: boolean }, projectId?: string) => Promise<GitOpResult>
  // ── ref 总览与 cherries(magit 的 `y` / `Y`)──────────────────────────────
  /**
   * 三组 ref(本地分支 / 远端跟踪 / 标签),每条带它指到的提交、标题、upstream 和领先落后。
   *
   * ⚠️ 远端那组和 `ahead/behind` 一样,读的是**上次 fetch 留下的**东西,不联网。
   */
  refs: (projectId?: string) => Promise<GitRefList>
  /**
   * `git cherry -v`:这条分支上哪些提交上游还没有(`+`)、哪些上游已有等价的(`-`)。
   *
   * `head` 省略 = `HEAD`。⚠️ 比的是 **patch-id 不是 sha**,见 GitCherryList。
   */
  cherries: (upstream: string, head?: string, projectId?: string) => Promise<GitCherryList>
  // ── 标签(magit 的 `t`)────────────────────────────────────────────────────
  /** 仓库里的标签,新的在前。 */
  tags: (projectId?: string) => Promise<GitTagList>
  /**
   * 打一个标签。
   *
   * `at` 省略 = 打在 HEAD 上;给了就打在那条提交上(magit 的语义:光标停在哪条就打哪条)。
   *
   * ⚠️ `message` 给了就是**带注释的标签**(`-a -m`),不给是轻量标签。这个区别不是风格问题:
   * 轻量标签只是一个指针,没有打标签的人、时间和说明 —— `git describe` 默认也看不见它。
   * 界面上 `-a` 开着时会先问一句说明。
   *
   * ⚠️ `force` 会**移动一个已经存在的标签**。已经推出去的标签被移动是分发上的麻烦事
   * (别人拉不到新的),所以界面那边有一道两步确认。
   */
  tagCreate: (
    name: string,
    opts?: {
      at?: string
      message?: string
      sign?: boolean
      force?: boolean
      /** `--local-user=` —— 用哪个 gpg key 签。给了就**隐含签名**,不用另给 `sign`。 */
      localUser?: string
    },
    projectId?: string
  ) => Promise<GitOpResult>
  /**
   * 清掉**远端已经没有**的本地标签(magit 的 `t p`)。**要联网**。
   *
   * ⚠️ 只做一个方向(删本地多出来的)。远端一个标签都没有时整条不做 —— 那多半是"它从没推过
   * 标签",照字面做会把本地标签清光。
   */
  tagPrune: (remote?: string, projectId?: string) => Promise<GitNetResult>
  /** 删一个本地标签(`git tag -d`)。⚠️ **不动远端** —— 远端那份要另外推一次删除。 */
  tagDelete: (name: string, projectId?: string) => Promise<GitOpResult>
  // ── 远端(magit 的 `M`)────────────────────────────────────────────────────
  /** 配着的远端(名字 + fetch 那一侧的地址)。 */
  remotes: (projectId?: string) => Promise<GitRemoteList>
  /** 加一个远端。`fetch: true` 加完顺手取回一次(magit 的 `-f`)—— 那一下会联网。 */
  remoteAdd: (name: string, url: string, opts?: { fetch?: boolean }, projectId?: string) => Promise<GitNetResult>
  remoteRename: (from: string, to: string, projectId?: string) => Promise<GitOpResult>
  /** 删一个远端 —— 连它的 remote-tracking ref 一起没了(git 自己做的)。 */
  remoteRemove: (name: string, projectId?: string) => Promise<GitOpResult>
  /**
   * `git remote prune <name>` —— 清掉那些**远端已经没有**的 remote-tracking 分支。
   *
   * ⚠️ 它**要联网**(git 得去问远端现在有哪些分支),所以回的是 {@link GitNetResult}。
   */
  remotePrune: (name: string, projectId?: string) => Promise<GitNetResult>
  /**
   * 把**一个文件**倒回某条提交的样子(magit 的 `X f`)。
   *
   * ⚠️ 会同时覆盖索引和工作区里的那个文件,所以和 `reset --hard` / `discard` 同一档:必须
   * `confirmDestructive: true`,而且退路有两种形状(见 `GitResetFileResult`)。
   */
  resetFile: (
    path: string,
    ref: string,
    opts: { confirmDestructive: boolean },
    projectId?: string
  ) => Promise<GitResetFileResult>
  /** Create + switch to a branch at a specific commit (graph row action). */
  createBranchAt: (name: string, hash: string, projectId?: string) => Promise<GitOpResult>
  /** One file's commit history (follows renames), paged like log. */
  fileLog: (path: string, skip: number, limit: number, projectId?: string) => Promise<GitLogResult>
  /**
   * magit 的 `$` —— 真正跑过的每一条 git(参数原文、退出码、耗时、喂进去的补丁头部)。
   *
   * **拉不推**:面板平时关着,而 git 命令跟着 fs-watch tick 走(每秒几十条)。打开时自己轮询,
   * 用 `since` 增量取(`latest` 是下一次的游标)。
   *
   * ⚠️ 参数是一个对象而不是 `projectId` 在最后 —— 这一条不作用于某个仓库,它是那条流本身。
   */
  procList: (opts?: { since?: number; limit?: number; projectId?: string }) => Promise<GitProcPage>
  /**
   * magit status buffer 的一帧 —— 一次拿全:HEAD / 上游 / 未推未拉的**提交列表** / 文件 /
   * 冲突 / stash / **中间态**(rebase 停在半路那种)/ 钩子。
   *
   * ⚠️ 与 {@link status}(v1)并存,不替代它:经典面板与顶部工具条还用那条。
   */
  repoState: (projectId?: string) => Promise<GitRepoState>
  /** 展开一个未跟踪目录(porcelain 把整个目录折成一条 `dir/`)。有上限,`truncated` 要说出来。 */
  untrackedList: (prefix: string, limit: number, projectId?: string) => Promise<UntrackedListResult>
  /**
   * 一个文件在某一侧的 hunk 列表(magit 展开一个文件时懒加载它)。
   *
   * 里面那个 `token` 是**乐观并发的凭据** —— 原样带回 {@link applySelection},主进程会重跑
   * 一次 diff 比对,对不上就整个拒绝、一个字节不动。
   */
  diff: (
    path: string,
    side: 'staged' | 'unstaged' | 'untracked',
    opts?: { context?: number } & GitDiffTune,
    projectId?: string
  ) => Promise<GitDiffFile>
  /**
   * 一条**已经提交的**改动里某个文件的 hunk(magit 的 `RET` 在提交/储藏行上展开时用)。
   *
   * ⚠️ 与 {@link commitFileDiff} **并存不替代**:那一条给两侧全文(经典面板的 Monaco 并排对比),
   * 这一条给 hunk/行。两边要的东西恰好互补,硬凑成一个类型会让两边都带着用不上的一半。
   *
   * ⚠️ 结果的 `side` 是 `'commit'` —— **不可 apply**。三种提交(根 / 普通 / 合并)走同一条
   * `diff-tree --diff-merges=first-parent`,与 {@link commitDetail} 的文件列表口径一致。
   */
  commitDiff: (
    hash: string,
    path: string,
    opts?: { origPath?: string; context?: number } & GitDiffTune,
    projectId?: string
  ) => Promise<GitDiffFile>
  /**
   * 一条提交**所有文件**的 diff,一次 `git diff-tree -p`(不带 pathspec)取回来再切开
   * ——magit 分栏(`SPC` 展示的 revision buffer,对齐 emacs-magit)专用。
   *
   * ⚠️ 与 {@link commitDiff} 并存不替代:那一条是逐文件懒加载(点开一个文件才发一次 IPC),
   * 这一条是一次性摊开整条提交(打开分栏那一刻发一次)。太大(见主进程
   * `COMMIT_FULL_DIFF_BYTES_CAP`)时是 `ok: false` + 一句说清楚多大的 `error`,不是截断。
   */
  commitFullDiff: (
    hash: string,
    opts?: { context?: number } & GitDiffTune,
    projectId?: string
  ) => Promise<{ ok: true; files: GitDiffFile[] } | { ok: false; error: string }>
  /**
   * 一条提交的分支/标签关系(magit 分栏头部的 `Merged`/`Contained`/`Follows` 三行 + 装饰)。
   *
   * ⚠️ `merged` 目前和 `contains` 是**同一条查询**(本地分支里哪些包含这条提交)——emacs-magit
   * 源码里这两个字段的精确语义区别没有把握凭记忆复述准,贸然编一条不同的查询反而可能是错的
   * 方向,先给一致的近似(两者在"提交就是当前分支尖端"这种最常见的场景下本来就一致)。
   */
  commitRefInfo: (hash: string, projectId?: string) => Promise<GitCommitRefInfo>
  /**
   * 两条 ref 之间那一屏的头一帧(magit 的 `d r`):两端解析成什么、隔着几条提交、改了哪些文件。
   *
   * ⚠️ 两端解析不了时是 `ok: false` + `error`,**不是**一个空的文件列表 —— 见 GitRangeDetail。
   */
  rangeDetail: (range: GitRange, projectId?: string) => Promise<GitRangeDetail>
  /**
   * 两条 ref 之间某个文件的 hunk 列表 —— {@link commitDiff} 的同胞,共用同一个内核。
   *
   * ⚠️ 结果的 `side` 同样是 `'commit'`,**不可 apply**:索引里根本没有对应的东西可暂存。
   */
  rangeDiff: (
    range: GitRange,
    path: string,
    opts?: { origPath?: string; context?: number } & GitDiffTune,
    projectId?: string
  ) => Promise<GitDiffFile>
  /**
   * 把选中的块 / 行暂存、取消暂存或**丢弃**。
   *
   * ⚠️ 只送**坐标**,不送补丁文本 —— 补丁由主进程按 `main/git-patch.ts` 的规则生成。
   * 让渲染层送 patch 等于「渲染层可以给 git 喂任意补丁」。
   * ⚠️ `discard` 必须显式带 `confirmDestructive: true`,主进程不认就拒绝(界面那道两步确认
   * 是好看,这道才是防线)。它会先 `git stash create` 留一个后悔 sha,在结果里带回来。
   */
  applySelection: (
    req: {
      path: string
      action: 'stage' | 'unstage' | 'discard'
      selection: { hunks: { index: number; lines?: number[] }[] }
      token: string
      confirmDestructive?: boolean
      /**
       * ⚠️ 拿到那份 diff 时的上下文行数(`+` / `-` / `0` 调过的话)——**必须原样带回来**。
       * 主进程要用**同一个**值重跑一次 diff 才能比对 token;不带的话它按默认 3 重取,于是
       * token 必然对不上,而报出来的是一句「这个文件在你选中之后又变过了」—— 文件根本没变。
       */
      context?: number
    },
    projectId?: string
  ) => Promise<GitApplyResult>
  /**
   * magit 的 `a` / `v` —— 把**一条提交里**的一块搬到工作区(照搬 / 反做)。
   *
   * ⚠️ 和 {@link applySelection} 是两件事,不要合并:那一条的源是工作区/索引现在的样子、
   * 动的是索引;这一条的源是**历史里某条提交**、只动工作区。
   * ⚠️ **不需要** `confirmDestructive`:`git apply` 是全有或全无的,贴不上就整个失败、一个
   * 字节不动 —— 它只往工作区里加一处改动,不会删掉你没提交的东西。真会丢东西的是 discard
   * 和 reset --hard;给一个丢不了东西的操作也套一道确认,只会让那两道也变成闭眼按的。
   * 留的是**退路**(`undoSha` + `undoKind`,见 GitApplyResult),界面必须原样打出来。
   */
  commitApply: (
    req: {
      hash: string
      path: string
      origPath?: string
      selection: { hunks: { index: number; lines?: number[] }[] }
      token: string
      context?: number
      /** `'forward'` = 照搬到工作区(`a`);`'reverse'` = 反做掉(`v`)。 */
      direction: 'forward' | 'reverse'
      /**
       * 缺省 `'worktree'`。`'index'` = 只动索引(「逐块看这一轮的 diff」的暂存 / 撤销暂存),
       * 不留备份(索引上这两步互为逆操作)。
       */
      target?: 'worktree' | 'index'
      /**
       * 只对工作区生效:这条提交(连同父提交)本身就是备份,不另造 stash(一轮里新建的未跟踪
       * 文件 stash 收不进去,不给这个就丢不掉、丢了也撤不回)。见 main/git-apply.ts 的 CommitApplyRequest。
       */
      sourceIsBackup?: boolean
    },
    projectId?: string
  ) => Promise<GitApplyResult>
  /**
   * 「逐块看这一轮的 diff」:一轮首尾两张工作区快照(AgentEvent `turn-snapshot` 的 sha)拼成
   * 一条对比提交,回它的 sha。之后用 {@link commitDetail} / {@link commitDiff} 看、用
   * {@link commitApply} 按块暂存(`target:'index'`)或丢弃(`direction:'reverse'`)。
   *
   * 同一对 (from,to) 每次拼出同一个 sha。`gone` = 快照已经被 git gc 回收了。
   */
  turnPair: (
    from: string,
    to: string,
    projectId?: string
  ) => Promise<{ ok: true; hash: string } | { ok: false; gone?: true; error: string }>
  /**
   * 仓库状态变了(有人动了 `.git`:提交、暂存、切分支、stash……)。回调拿到的是**哪个项目**
   * 变了,好让常驻的面板忽略别的项目。返回退订函数。
   *
   * ⚠️ 信号源是 `fs.watch(projectId)` 起的那个递归 watcher —— **没 watch 就不会有这一条**。
   * 这不是巧合而是省一个 watcher:`.git` 本来就在被监视的那棵树里(见 fs-ipc 的
   * classifyWatchPath)。
   *
   * ⚠️ 为什么非要单独一条、不复用 `fs.onChanged`:一次 commit **只动 `.git`**,工作区一个
   * 字节都不变 —— 不给这条信号,提交完面板就还挂着刚提交掉的改动(用户报过的那种坏)。反过来
   * 也不能并进 fs:那条会重读整棵树和打开的文件,而 git 的动静和它们无关。
   */
  onChanged: (callback: (projectId: string) => void) => () => void
}
