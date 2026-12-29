// magit status buffer 的一帧 —— 一次 IPC 把它要画的东西全拿回来。
//
// 与 `GitRepoStatus`(shared/git.ts)的关系:**那一条不动**。经典面板与顶部工具条都在用它,
// 让一个稳定件跟着换解析器是拿它去赌;而两者的一致性由一条交叉单测钉住(见 git-state.test.ts)。
//
// 这一帧多出来的东西正是 magit 比 VSCode 式面板多出来的那些:未推/未拉的**提交列表**(不只是
// 数字)、冲突文件的三个 stage、**中间态**(rebase/merge/cherry-pick 停在半路)、仓库根与项目
// 目录的差异。

import type { GitBisectTally, GitLogCommit, GitStashEntry } from './git'

/** 工作区里一个文件的状态(porcelain=v2 解出来,比 v1 多了模式位与 rename 分数)。 */
export interface GitStateFile {
  /** 仓库根相对路径。 */
  path: string
  /** 索引侧的状态字(HEAD → 索引):'.' 表示这一侧没动。 */
  x: string
  /** 工作区侧的状态字(索引 → 工作区)。 */
  y: string
  /** rename/copy 的旧路径。 */
  origPath?: string
  /** rename 相似度(0-100),只有 rename/copy 有。 */
  score?: number
  /** HEAD / 索引 / 工作区 三侧的文件模式。**纯 chmod 变更靠它认** —— 那种文件零个 hunk。 */
  modeHead: string
  modeIndex: string
  modeWorktree: string
  /** 未跟踪。porcelain 会把整个未跟踪目录折成一条 `dir/`(见 isDir)。 */
  untracked?: true
  /** 这一条其实是个目录(尾斜杠)。展开要另发一次 IPC 懒加载。 */
  isDir?: true
  /** 子模块(模式位 160000)。它的 diff 是 `-Subproject commit …`,没有可选的行。 */
  submodule?: true
  /**
   * 子模块**具体哪里变了** —— porcelain v2 每条记录的第三格(`S<c><m><u>`)。
   *
   * ⚠️ 这一格**一直在输出里,而我们一直丢着**(2026-08-13 补)。丢掉它的后果不是少一个字段:
   * 界面上一个子模块只能说"子模块",而"指向的提交换了"和"它自己那个仓库里有没提交的改动"
   * 是**两件完全不同的事** —— 前者你该提交,后者你该进去处理。分不出来的话人只能自己去猜,
   * 而猜错的那一次会把一个没提交完的子模块指针提上去。
   */
  sub?: {
    /** `C` —— 指向的提交变了(这是你该在**外层**提交的东西)。 */
    commitChanged: boolean
    /** `M` —— 子模块自己的工作区有已跟踪文件被改了。 */
    modified: boolean
    /** `U` —— 子模块里有未跟踪的文件。 */
    untracked: boolean
  }
}

/** 一个有冲突的文件(porcelain=v2 的 `u` 记录)。 */
export interface GitConflictFile {
  path: string
  /** 两个字母的冲突类型:'DD' 双删 / 'AU' 我加的 / 'UD' 他删的 … */
  xy: string
  /** 三个 stage 的 blob sha:1=共同祖先(add/add 冲突时为空) / 2=ours / 3=theirs。 */
  base: string
  ours: string
  theirs: string
}

/** rebase -i 的 todo 里的一条。 */
export interface GitTodoItem {
  cmd: string
  oid: string
  subject: string
}

/**
 * 仓库正停在哪一种"做了一半"的状态里。
 *
 * magit 的 status buffer 顶部会显式画出来,并给 继续 / 跳过 / 放弃。**这是 VSCode 式面板
 * 完全没有的一块** —— 那边一次 rebase 冲突之后,界面上只是多了几个冲突文件,而"你正在 rebase"
 * 这件事一个字都不说。
 */
export type GitSequencer =
  | { kind: 'none' }
  | { kind: 'merge'; heads: string[] }
  | {
      kind: 'rebase'
      /**
       * ⚠️ **这里刻意没有 `interactive` 字段。**
       *
       * 2026-08-12 实测(git 2.49):普通 `git rebase` 停下来时,`.git/rebase-merge/interactive`
       * 这个文件**照样存在** —— 现代 git 默认就用 merge 后端(原 interactive 后端),那个文件
       * 标记的是"用哪个后端",不是"用户按了 -i"。拿它当判据会一律报成交互式。
       *
       * 而且界面上也不需要区分:停下来的 rebase 能做的动作(继续/跳过/放弃/退出)完全一样,
       * todo 列表本身就是它的界面。**别再加回来。**
       */
      /** rebase 到的那个基底。 */
      onto: string
      /** 正在被 rebase 的分支名。 */
      headName: string
      /** 停在哪一条上(有冲突时)。 */
      stoppedSha?: string
      step: number
      total: number
      todo: GitTodoItem[]
    }
  | { kind: 'am'; step: number; total: number }
  | { kind: 'cherry-pick' | 'revert'; head: string }
  /**
   * 正卡在一次 `git bisect` 里。
   *
   * ⚠️ 这一档带着账本本身,而不是让界面回头再发一次 `git:bisect-state` —— bisect 恰好是
   * "走开五分钟回来就忘了自己走到哪儿"的那种操作,状态页上看不到进度的话它等于不存在。
   * 代价是零:`.git/BISECT_LOG` 是**读文件**,和判"在不在 bisect 里"是同一次 IO
   * (见 main/git-state.ts 的 readSequencer),**没有多一次子进程**。
   *
   * ⚠️ `tally.firstBad` 有值**不等于**结束了 —— git 找到之后那堆 `BISECT_*` 照样在、HEAD
   * 还停在被测的那条上。判据仍然只有"这一档存不存在"。理由见 `GitBisectState` 的注释。
   */
  | { kind: 'bisect'; tally: GitBisectTally; log: string }

/** 这个中间态支持哪几个动作 —— **由主进程从状态推导**,界面不许自己猜。 */
export interface GitSequencerActions {
  canContinue: boolean
  canSkip: boolean
  canAbort: boolean
  canQuit: boolean
}

export interface GitRepoState {
  isRepo: boolean
  /**
   * 仓库根的绝对路径。
   *
   * ⚠️ 和 `projectDir` 可能**不一样**(monorepo 里开 `packages/app`)。magit 是仓库级的,
   * 所以它作用于整个仓库 —— 其中一部分文件在项目目录之外、编辑器打不开。两者不同时
   * status buffer 顶部要**常驻一条横幅**说清楚(2026-08-12 拍板)。
   */
  root: string
  projectDir: string
  /**
   * 项目目录相对仓库根的前缀(`git rev-parse --show-prefix`,带结尾 `/`;项目目录就是仓库根时为
   * 空串)。同 GitRepoStatus.prefix。
   *
   * `files` / `conflicts` 里的路径是**仓库根相对**的,编辑器(App 的 `openProjectFile`)要的是
   * **项目相对**的 —— 访问文件(RET)之前走 shared/git.ts 的 `toProjectPath` 换算。
   *
   * ⚠️ 不在渲染层拿 `root` / `projectDir` 两个字符串相减:`root` 是 git 给的真实路径(realpath),
   *    `projectDir` 是项目登记的那条,经过符号链接(macOS 的 /tmp → /private/tmp)时两者前缀
   *    对不上,一减就算不出来。git 自己按 cwd 算的这一格不受影响。
   */
  prefix: string
  /**
   * 这个 worktree **自己的** gitdir。
   *
   * ⚠️ 中间态那些文件(MERGE_HEAD / rebase-merge/ …)是 **per-worktree** 的,必须读这个而
   * **不是** `commonDir`。读错的后果是静默的:在 linked worktree 里 rebase 时会得出「没有
   * 正在进行的 rebase」,继续/放弃的按钮根本不出现。而普通仓库里两者相同 ——
   * **开发机上永远测不出来**,必须造一个 worktree 才验得到。
   */
  gitDir: string
  /** 共用的 gitdir(refs / packed-refs 在这儿)。linked worktree 里与 gitDir 不同。 */
  commonDir: string
  isLinkedWorktree: boolean
  head: {
    oid: string
    /** 分支名;detached 时为空。 */
    branch: string
    detached: boolean
    /** 仓库还没有任何提交。 */
    unborn: boolean
  }
  upstream?: { ref: string; ahead: number; behind: number }
  /**
   * 这条分支的 **pushRemote**(magit 里 `p` 那一档的落点)。
   *
   * ⚠️ 它和 `upstream` **是两件事**,magit 把它们分成两个键正是因为这个:upstream 是"我跟谁
   * 比领先落后"(`branch.<x>.merge`),pushRemote 是"我推到哪儿"(`branch.<x>.pushRemote`,
   * 兜底 `remote.pushDefault`)。fork 工作流里前者是 upstream/main、后者是 origin —— 混成
   * 一个的话按 `P p` 会把改动推到别人的仓库上。
   *
   * 两个都没配时**整个字段不给**(而不是给一个空串):"没配 pushRemote" 和 "pushRemote 是
   * 空字符串"在界面上要说不同的话。
   */
  pushRemote?: string
  /**
   * 未推的提交(HEAD 独有),新到旧。**列表而不只是数字** —— magit 那一段是可展开的。
   *
   * ⚠️ 这两条比的是 **upstream**(`@{upstream}...HEAD`)。pushRemote 那一侧在 {@link push}。
   */
  unpushed: GitLogCommit[]
  /** 未拉的提交(upstream 独有),新到旧。 */
  unpulled: GitLogCommit[]
  /**
   * pushRemote 那一侧的同一对数字(magit 的 `unpushed-to-pushremote` /
   * `unpulled-from-pushremote` 两段)。
   *
   * ⚠️ **只有 `<pushRemote>/<当前分支>` 和 upstream 不是同一条 ref 时才给这个字段。** 绝大多数
   * 仓库里两者相同,给了就是把同一份提交在状态页上画两遍。fork 工作流里它们不同 ——
   * upstream 是 `upstream/main`(我跟谁比),pushRemote 是 `origin`(我往哪儿推),
   * 而"我有几条没推"对这两者的答案不一样。只有一套的话,那些人看到的数字是错的。
   *
   * ⚠️ 这一档要**多一次子进程**(算的是另一对 ref 之间的差),所以它是**条件发的**:
   * 没配 pushRemote、或者配了但和上游同一条时,一个 spawn 都不多。见 main/git-state.ts。
   * `<pushRemote>/<分支>` 这条 remote-tracking ref 在本地不存在(从没 fetch 过)时也不给,
   * 并往 `partial` 里记一笔 —— 那种情况下"未推 0 条"是假的。
   */
  push?: { ref: string; unpushed: GitLogCommit[]; unpulled: GitLogCommit[] }
  files: GitStateFile[]
  conflicts: GitConflictFile[]
  stashes: GitStashEntry[]
  sequencer: GitSequencer
  sequencerActions: GitSequencerActions
  /** 装了会真的跑起来的钩子 —— 界面据此说「提交前要先跑本地检查,可能要等一会」。 */
  hooks: { preCommit: boolean; prePush: boolean }
  /**
   * 这一帧的世代号。界面拿它**丢弃过期的响应**:刷新是并发发出去的,回来的顺序不保证。
   */
  generation: number
  /**
   * 哪一部分没取全(某条命令失败/超时了)。
   *
   * ⚠️ 空数组才是"全都拿到了"。纪律①:静默地少一段比整帧失败更坏 —— 界面会把
   * 「读不到 stash」画成「你没有 stash」。
   */
  partial: string[]
}

/** 未跟踪目录展开(porcelain 把整个目录折成一条 `dir/`)的结果。有上限,超了 `truncated` 说出来。 */
export interface UntrackedListResult {
  paths: string[]
  truncated: boolean
}
