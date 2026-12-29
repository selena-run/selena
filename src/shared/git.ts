// Git wire types — the editor's compare-changes view (S5) plus the 代码库管理
// (source-control) panel: working-tree status, commit graph log, commit details.

export interface GitFileDiff {
  /** False when the current project isn't a git repo (managed projects usually aren't). */
  isRepo: boolean
  /** False for an untracked / newly-added file (no HEAD version to compare). */
  tracked: boolean
  /** The file's content at HEAD (empty unless tracked, and empty when `blocked`). */
  head: string
  /**
   * HEAD 那一半**为什么没法逐行对比**:`''` 能比 / `'binary'` 内容里有 NUL(图片、字体、压缩包)
   * / `'too-big'` 超过对比上限。
   *
   * ⚠️ 这一格是 2026-08-12 补的,补的正是一次**静默失效**:原先只有 `tracked`/`head` 两格,
   * 二进制文件走的是「`head` = 一坨 utf8 解出来的乱码」,而工作区那侧 `fs.read` 对二进制直接给
   * 空串 —— 界面上就是**左边乱码、右边全白、一个字的解释都没有**,和"这文件没改动"长得一模一样。
   * 「读不到 ≠ 没有」得说出口,所以这里必须能把原因带到界面上。
   */
  blocked: '' | 'binary' | 'too-big'
  /** HEAD 那个 blob 有多少字节 —— 提示里要说出"多大"(说"太大了"等于没说)。拿不到时 0。 */
  headBytes: number
}

/** One changed file in the working tree (git status). A path can appear TWICE —
 *  once staged (index vs HEAD) and once unstaged (worktree vs index), VSCode-style. */
export interface GitStatusFile {
  /** Project-relative path (rename: the NEW path). */
  path: string
  /** Single-letter kind for the badge: M(改) A(增) D(删) R(改名) U(未跟踪) C(冲突). */
  status: 'M' | 'A' | 'D' | 'R' | 'U' | 'C'
  /** True = this entry describes the STAGED (index) side. U/C are always unstaged. */
  staged: boolean
  /** For staged renames: the old path. */
  renamedFrom?: string
  /**
   * 这条 U 其实是**一整个还没跟踪的文件夹**(`path` 带尾斜杠)。
   *
   * `git status` 不带 `-uall` 时会把"里面全都没跟踪"的文件夹折成一条 `dir/` —— 那一条根本不是
   * 文件,`fs.read` 读它必然 EISDIR。不标出来的话对比视图就挂一个两边全白的 Monaco(用户
   * 2026-08-12 报的就是这个)。⚠️ **刻意不改成 `-uall`**:一个漏进来的大目录(没写 .gitignore 的
   * `node_modules`)会把改动列表撑成几千行,那比"折成一条"糟得多。
   */
  isDir?: boolean
}

/** Working-tree summary for the source-control panel **and 顶部工具条左侧那条常驻状态**.
 *
 *  后三个字段是为顶部条加的。它们本来在 {@link GitBranchList} 里已经有一份(git 面板读的是
 *  那份),但顶部条**只**要这三个数 —— 让它去调 `branches()` 等于每次文件变动白 spawn 两条
 *  分支列表命令。同一条 `rev-list` 在这里再算一次更便宜,而且顶部条一次 IPC 就拿全。
 *  ⚠️ 两处必须保持同义:改了这里的算法,`branchList` 那份也要跟着改,否则面板和顶部条会
 *  就"领先几个"给出两个不同的数。 */
export interface GitRepoStatus {
  isRepo: boolean
  /** Current branch name, or a short hash marker when detached; '' outside a repo. */
  branch: string
  /** True when the repo has no commits yet (unborn HEAD). */
  unborn: boolean
  files: GitStatusFile[]
  /** 相对 upstream 领先几个提交 = **提交了还没推**。没有 upstream / unborn 时是 0。 */
  ahead: number
  /**
   * 落后几个。⚠️ 读的是**上次 fetch 留下的** remote-tracking ref,**不联网** —— 不点「取回」
   * 的话它永远是 0。所以顶部条**刻意不常驻显示 behind**:一个永远是 0 的数字会被读成
   * "我是最新的",那比不显示更糟。它只出现在 tooltip 里,并且带上"上次取回时"这句限定。
   */
  behind: number
  /** 有没有 upstream。没有时 ahead/behind 都是 0,但含义和"已同步"完全不同。 */
  hasUpstream: boolean
  /** 「放一边」的改动有几组(`git stash list` 的行数)。 */
  stashes: number
  /**
   * 项目目录相对仓库根的前缀(`git rev-parse --show-prefix`:带结尾 `/`;项目目录就是仓库根时、
   * 以及不在仓库里时为空串)。
   *
   * git 通道的路径参数一律**仓库根相对**(见 main/git-ipc/shared.ts 的 withRepoDir),`files`
   * 里的路径也是;文件树、编辑器手上的是**项目相对**的。两边换算走 {@link toRepoPath} /
   * {@link toProjectPath},别在调用点手拼。
   */
  prefix: string
}

/** 项目相对路径 → 仓库根相对(git 通道要的那种)。`prefix` 见 {@link GitRepoStatus.prefix}。 */
export function toRepoPath(prefix: string, projectRel: string): string {
  return prefix + projectRel
}

/**
 * 仓库根相对路径 → 项目相对;落在项目目录**之外**回 null。
 *
 * ⚠️ 回 null 而不是原样还回去:子目录项目里仓库根那份 `README.md` 和项目里那份同名,原样还回去
 *    就是拿项目里的文件冒充它(B9 那条就是这么来的)。调用方必须对 null 给一个看得见的说法。
 */
export function toProjectPath(prefix: string, repoRel: string): string | null {
  if (!prefix) return repoRel
  return repoRel.startsWith(prefix) && repoRel.length > prefix.length ? repoRel.slice(prefix.length) : null
}

/** One commit as the graph view needs it (one `git log` row). */
export interface GitLogCommit {
  hash: string
  /** Parent hashes, first parent first (empty for a root commit). */
  parents: string[]
  /** Decorations from %D, split: 'HEAD -> main', 'origin/main', 'tag: v1.0'… */
  refs: string[]
  author: string
  /** Unix seconds. */
  date: number
  subject: string
  /** Change magnitude = insertions + deletions (from --shortstat); 0 for merges /
   *  empty commits / when stats weren't requested. Drives the graph dot's size. */
  changed: number
}

/**
 * 取历史时的筛选(magit 的 `L` 那张菜单)。**全是只读的筛子** —— 一条都不改仓库。
 *
 * ⚠️ 这里存的是**意图**不是命令行:`author` 是一段要匹配的文字,不是 `--author=xxx`。
 * 拼 argv 是主进程的事(同全应用那条:渲染层不许拼命令行)。
 *
 * ⚠️ 缺省(整个对象不传 / 每一格都空)必须等于**从前那份行为** —— 所有 ref 的 topo 序。
 * 经典面板的关系图就是这么取的,任何一格的默认值改了都会当场改掉它画出来的图。
 */
export interface GitLogOpts {
  /** 只留作者匹配这段文字的(`--author=`)。git 当**正则**用,不是子串相等。 */
  author?: string
  /** 只留说明里匹配这段文字的(`--grep=`)。同上,是正则。 */
  grep?: string
  /** 上面那两条不分大小写(`--regexp-ignore-case`)。两条都空时无意义。 */
  ignoreCase?: boolean
  /**
   * 只走第一父(`--first-parent`)—— 合并进来的那一大串折叠成"合并"这一条。
   *
   * ⚠️ 这不是"隐藏":那些提交**真的不在**结果里,所以关系图上会缺一整条侧枝。
   *
   * ⚠️ 它**顺带**把 ref 集合收成只有 HEAD(等同于 `headOnly`)。不这么做的话开关等于没开:
   * `--first-parent` 是"从每个起点只走第一父",而那条侧枝自己的 ref 就是一个起点,默认的
   * 所有 ref 集合会把它整条送回来。两件事绑在一起是**故意**的,理由见主进程 `refs` 那一行。
   */
  firstParent?: boolean
  /**
   * 只看当前分支(HEAD)。**默认是反的** —— 不给这一格时列的是所有分支/标签/远端,
   * 因为 log 视图和经典面板的关系图都是拿它当"整个仓库长什么样"看的。
   */
  headOnly?: boolean
}

export interface GitLogResult {
  isRepo: boolean
  commits: GitLogCommit[]
  /** More commits exist beyond this page (drive「加载更多」). */
  hasMore: boolean
  /**
   * `git log` 自己失败了的原因。**空 `commits` + 空 `error` 才是「真的没有提交」。**
   *
   * ⚠️ 分开这两件事不是洁癖:原先失败那条路直接 `return { commits: [] }`,于是「命令挂了」
   * 和「筛出来 0 条」在界面上一模一样 —— 而这正是纪律①点名的「读不到 ≠ 没有」。
   * 现在还看不出毛病只是因为不带筛选的 `git log` 几乎不会失败;等 `-S` / `--grep` /
   * `--author` 进来之后,这两件事会天天撞在一起(一个错的 revision、一个坏的正则都在这条路上)。
   */
  error?: string
}

/** One file touched by a commit. */
export interface GitCommitFile {
  path: string
  status: 'M' | 'A' | 'D' | 'R' | 'C'
  renamedFrom?: string
  /**
   * 这一条是个子模块(gitlink,模式位 160000)。
   *
   * ⚠️ 不是装饰。一个 gitlink **没有 blob** —— `git show <rev>:<path>` 在**两侧都会失败**,
   * 而那个失败和「这一侧本来就没有这个文件」(被这条提交新增 / 删除)长得一模一样。
   * 不专门分辨的话,提交详情里点开它就是一片空白(2026-09-20 之前正是如此,而且不报错)。
   * 判据是 `--raw` 的模式位 —— 和 git-apply.ts 判工作区子模块用的是同一条。
   */
  submodule?: true
  /** 子模块在**第一父**里指向的 commit(40 位)。被这条提交新加时没有这一侧。 */
  subFrom?: string
  /** 子模块在**这条提交**里指向的 commit(40 位)。被这条提交移掉时没有这一侧。 */
  subTo?: string
}

/** Full details of one commit (the graph's detail view). */
export interface GitCommitDetail {
  hash: string
  parents: string[]
  author: string
  email: string
  date: number
  /** Full message (subject + body). */
  message: string
  /** Files vs the FIRST parent (or vs the empty tree for a root commit). */
  files: GitCommitFile[]
}

/**
 * 一条提交的分支/标签关系 —— magit revision 分栏(`SPC`)头部的 `Merged`/`Contained`/`Follows`
 * 三行 + 分支/标签装饰。`merged` 目前和 `contains` 是同一条查询,见 `commit-refs.ts` 的注释。
 */
export interface GitCommitRefInfo {
  /** `%D`(直接装饰:分支/标签/HEAD)按 `, ` 切开。 */
  decos: string[]
  /** 本地分支里哪些已经包含这条提交(这条提交是那些分支尖端的祖先)。 */
  contains: string[]
  merged: string[]
  /** 离这条提交最近的、之后的标签(`git describe --tags --contains`);没有就是 `null`。 */
  follows: string | null
}

/**
 * 「比哪两条 ref」—— magit 的 `d r`。
 *
 * ⚠️ `symmetric` 是 `A...B`(三个点):比的是**从共同祖先到 B**,也就是"这条分支自己干了
 * 什么"。两个点的 `A..B` 里还混着"A 上有而 B 没有"的那些改动的反向 —— 分支落后主干时两者
 * 差别很大,而**两边都不报错**。所以它是显式的一格,没有"随便给个默认"这个选项。
 */
export interface GitRange {
  from: string
  to: string
  symmetric: boolean
}

/**
 * 两条 ref 之间那一屏的头一帧:两端解析成了什么、隔着几条提交、改了哪些文件。
 *
 * ⚠️ **读不到就说读不到**(`ok: false` + `error`),不许退化成"文件列表是空的" —— 那两种
 * 情况在屏幕上一模一样,而一个是"这两条 ref 没差别",另一个是"你打错了一个名字"。
 */
export interface GitRangeDetail extends GitRange {
  ok: boolean
  /** 两端 `rev-parse` 之后的完整 sha(解析不了时为空)。用来在标题上说清"到底比的是哪两个点"。 */
  fromHash: string
  toHash: string
  /** 这一段里有几条提交(`A..B` 的口径;`symmetric` 时是共同祖先到 B)。 */
  commits: number
  files: GitCommitFile[]
  error?: string
}

/** Branches for the branch switcher. */
export interface GitBranchList {
  isRepo: boolean
  /** Current branch name ('' when detached / unborn). */
  current: string
  /** Local branches. */
  branches: string[]
  /**
   * Remote-tracking branches as 'origin/main' (excluding the origin/HEAD alias). These are
   * what the LAST fetch left behind. ⚠️ Selena **can** fetch now (2026-08-05),但只在你点了
   * 「拉取」/「同步」时 —— 所以这份列表仍然可能是旧的,界面上要说清"上次取回来的样子"。
   */
  remotes: string[]
  /**
   * 当前分支相对它的 upstream:领先 / 落后几个提交。没有 upstream 时两个都是 0 且
   * `hasUpstream:false`(那时「推送」要先 `-u`,界面据此改文案)。
   *
   * ⚠️ 它读的是**上次 fetch 留下的** remote-tracking ref,不联网 —— 所以 `behind` 是"上次取回来
   * 时落后几个",不是"现在落后几个"。界面必须把这句说出来,否则 ↓0 会被读成"我是最新的"。
   */
  ahead: number
  behind: number
  hasUpstream: boolean
  /**
   * 这个仓库装了可执行的 `pre-push` 钩子 —— 也就是说**推送会先在本地跑一遍检查**,可能要一两
   * 分钟(本仓库的那条是 `npm run verify`,93.8s)。
   *
   * 挂在这儿是因为界面必须**在点下去之前和转圈的时候**都说出这件事:一个 94 秒不动的 spinner
   * 和"卡死了"长得一模一样,人会去force-quit。主进程那边同一个判据还决定了墙钟上限
   * (main/git-ipc.ts 的 PRE_PUSH_TIMEOUT_MS)。
   */
  prePushHook: boolean
}

/** upstream 指歪了的修法:`branch` 现在跟踪 `from`('origin/master'),该跟踪 `to`('origin/feat/x')。 */
export interface GitRetrack {
  branch: string
  from: string
  to: string
}

/**
 * 一次联网操作(fetch / pull / push)的结果。
 *
 * ⚠️ `error` 在这里是**可省的**(`GitOpResult` 里它必填):成功的联网操作没有 error,而要它必填
 * 只会让每个成功分支多写一个 `error: ''` —— 那种占位字段迟早会被谁当成"有错"去判。
 *
 * ⚠️ `kind` 也要从基类里 Omit 掉:联网与本地是**两套刻意分开的枚举**(见 {@link GitFailKind}
 * 的注释)。不排除的话这里会变成两者的交集,而那个交集里连 `auth` 都没有。
 */
export interface GitNetResult extends Omit<GitOpResult, 'error' | 'kind'> {
  error?: string
  /**
   * 失败的种类 —— 界面据此给不同的下一步,而不是把一段 stderr 原样糊上去。
   *
   * `auth` 要凭据(而我们**刻意不弹任何交互提示**,见 main/git-ipc.ts 的 netEnv:挂着比失败糟)
   * / `network` 连不上 / `no-upstream` 没有上游 / `not-fast-forward` 远端有别人的新提交
   * / `conflict` 拉下来冲突了 / `timeout` 超时 / `other` 其它
   * / `upstream-mismatch` 拉取被拒,但原因是 upstream 指着别的分支(常是 master)而远端有同名分支
   *   —— 这时**不该**给强制推送,该给「改为跟踪」,见 {@link GitNetResult.retrack}。
   */
  kind?: 'auth' | 'network' | 'no-upstream' | 'not-fast-forward' | 'upstream-mismatch' | 'conflict' | 'timeout' | 'other'
  /** `upstream-mismatch` 时带上:把 `branch` 的 upstream 从 `from` 改成 `to` 就对了。 */
  retrack?: GitRetrack
  /** 成功时的一句话摘要(推了几个提交 / 取回来什么都没变…),直接显示。 */
  summary?: string
}

/** Outcome of a write operation (commit / checkout / branch / discard / stash…). */
/**
 * 一次**本地** git 失败属于哪一类。主进程的 `classifyLocal` 产出,界面据此决定给什么建议。
 *
 * 与 `GitNetResult.kind`(联网那三条)刻意分开:同一段 stderr 在两种上下文里该说的话不一样 ——
 * `conflict` 在 pull 之后是「先解决冲突」,在 rebase 中途是「用 继续 / 跳过 / 放弃」。
 */
export type GitFailKind =
  | 'index-lock'
  | 'editor'
  | 'gpg'
  | 'hook'
  | 'dirty'
  | 'unmerged'
  | 'in-progress'
  | 'unborn'
  | 'detached'
  | 'not-found'
  | 'nothing-to-do'
  | 'timeout'
  | 'other'

export interface GitOpResult {
  ok: boolean
  /** git's stderr (trimmed) when !ok — the panel maps common ones to 大白话. */
  error: string
  /**
   * **成功时**要额外说的一句话(`ok:true` 时才有)。
   *
   * ⚠️ 只在"做成了,但和你按下去时想的**不完全一样**"时给。目前唯一的用处是 spin-out:
   * 工作区脏的时候它会自动变成 spin-off(切过去),而那个自动切换必须说出来 —— 不说的话
   * 人会以为"我明明按的是 S 却切过去了"。
   *
   * 界面拿它**追加**在自己那句话后面,不是替换 —— 我们那句说的是"做成了什么",这句说的是
   * "有一处和你想的不一样"。
   */
  note?: string
  /**
   * 失败的分类(!ok 时才有)。
   *
   * ⚠️ **是补充,不是替代**:`error` 仍然是 git 的原话,经典面板的 `friendlyGitError` 照旧读它。
   * 加这一格是为了让 magit 那边不必再猜 —— 尤其是 `index-lock`(重试是安全的,因为它的含义是
   * 「什么都没发生」)和 `editor`(出现即说明禁编辑器那道闸漏了,是 bug 不是用户的问题)。
   */
  kind?: GitFailKind
}

/**
 * 一次**改写历史**的结果(`reset` / `commit --amend`)。
 *
 * 只比 {@link GitOpResult} 多一格 `previous` —— 动手**之前** HEAD 指着哪。这一格不是记账,
 * 它是**唯一的退路**:两条命令都会让原来那条提交从任何 ref 上消失,之后只有 reflog 还记得
 * (而 reflog 的写法 `HEAD@{1}` 会随着下一次操作滑动,不能拿去当凭据)。
 *
 * ⚠️ 界面**必须把它原样打出来**,和行级丢弃的 `undoSha` 是同一条纪律:留了退路却不说等于
 * 没留。这也是为什么它由主进程回读(`rev-parse HEAD`)而不是渲染层从上一帧状态里翻 ——
 * 渲染层手上那一帧可能已经旧了,而这一格错了就是把人指向另一条提交。
 *
 * unborn(还没有任何提交)时没有 previous,那时这两条命令本来也做不了。
 */
export interface GitRewriteResult extends GitOpResult {
  previous?: string
}

/**
 * `X f`(把一个文件倒回某条提交的样子)的结果。
 *
 * ⚠️ 退路有**两种形状**,所以不能只回一个 sha。那个文件本来就干净的话,倒回去没有埋掉任何
 * 未提交的内容,退路是 `git checkout HEAD -- <路径>`;它脏着的话我们动手前先 `stash create`
 * 存了**整棵工作树**的快照,退路是 `git stash apply <sha>` —— 而那会把树上**别的**改动一起
 * 带回来。这两句话在界面上必须分开说:合成一句的话,总有一半是错的,而人是照着它去救数据的。
 */
export interface GitResetFileResult extends GitOpResult {
  undo?: { kind: 'stash' | 'head'; sha: string }
}

/**
 * 发起一次会**进中间态**的操作(revert / cherry-pick / merge)的结果。
 *
 * 这三条和别的写操作不一样:它们可能**没做完就停下来等你解冲突**,而那不是失败 ——
 * 报成失败的话人以为什么都没发生,而实际上仓库已经在中间态里了(下一条命令会撞上
 * 「你正在 cherry-pick」)。所以停在冲突上时是 `ok: true` + `conflicted: true`,
 * 界面据此指路到 `r` / `!` 的继续 / 放弃。
 */
export interface GitSequenceStart extends GitOpResult {
  /** 有冲突,已经停在中间态。**不是失败**。 */
  conflicted?: boolean
  /**
   * 交互式 rebase **照计划停下来了**,todo 就等着编排。不是失败,也**不是** {@link conflicted}。
   *
   * ⚠️ 两者在界面上要说完全不同的话:一个是"来排吧",一个是"撞车了,先解决冲突"。而它们
   * 在 git 那边长得一模一样(都是"跑完之后仍在 rebase 中间态"),只有发起方知道自己给了
   * `-i` —— 所以这个标志只能由主进程在发起那一刻打上,界面事后看状态是分不出来的。
   */
  stopped?: boolean
  /**
   * 目标是一条**合并提交**,已按第一父(`-m 1`)处理。
   *
   * ⚠️ 界面**必须说出来**:反做一条合并提交时"相对哪个父"是个有实质差别的选择,而我们替他
   * 选了第一父(和这一层其它地方的口径一致)。不说的话结果对不上他的预期时无从判断原因。
   * 不给 `-m` 的话 git 直接拒绝(实测:「是一个合并提交但未提供 -m 选项」)。
   */
  mainline?: boolean
}

/** One stash entry (「放一边的改动」). */
export interface GitStashEntry {
  /** N in stash@{N}. */
  index: number
  /** Reflog subject, e.g. 'WIP on main: abc123 fix' / 'On main: msg'. */
  message: string
  /** Unix seconds. */
  date: number
  /** The stash commit's own sha. 「丢掉」carries it back so a stale index can't kill the
   *  wrong entry, and it's what `git stash apply <sha>` needs to undo one. */
  hash: string
}

/**
 * `git stash list` 的结果。**包一层是为了让「读不到」和「一条都没有」分得开** ——
 * 同 {@link GitLogResult.error},见那儿的长注释。
 *
 * 这一条的代价比 log 那条更实在:界面上「放一边的改动」整段是**读不到就不画**的,
 * 于是一次失败看起来就是「你没有 stash」—— 而人会照着这个结论去做下一步。
 */
export interface GitStashList {
  ok: boolean
  entries: GitStashEntry[]
  /** !ok 时 git 的 stderr(截断)。 */
  error: string
}

/**
 * 仓库里的标签,**新的在前**(按打标签的时间排,不是按字母)。
 *
 * ⚠️ 和 {@link GitStashList} 同一个包法:`ok:false` 是「读不到」,`ok:true` + 空 `tags` 才是
 * 「一个都没有」。在打标签这件事上这个区别尤其要紧 —— 读不到时界面若画成"一个都没有",
 * 人会拿一个**已经存在**的名字去打,然后撞上一句 git 的拒绝。
 */
export interface GitTagList {
  ok: boolean
  tags: string[]
  error: string
}

/** 一个远端。`url` 是 fetch 那一侧的地址(push 那侧另配的情形少见,列表里只画 fetch 的)。 */
export interface GitRemote {
  name: string
  url: string
}

/** 配着的远端。包法同 {@link GitTagList}。 */
export interface GitRemoteList {
  ok: boolean
  remotes: GitRemote[]
  error: string
}

/**
 * `y`(列出所有 ref)那一屏里的一行。
 *
 * ⚠️ `hash` 一律是它最终指到的**提交** —— annotated tag 自己是一个 tag 对象,`%(objectname)`
 * 给的是那个对象的 sha,拿去 `show` 是能用,但和 log 里那条提交的 sha **对不上**,人会以为
 * 标签打在别处。所以取的是 deref 之后的 `%(*objectname)`,只有它是空(lightweight)才退回本体。
 * `subject` 同理:annotated tag 的 `%(contents:subject)` 是**打标签时写的那句话**,不是提交标题。
 */
export interface GitRefRow {
  /** 短名:本地 `main`、远端 `origin/main`、标签 `v1.2`。 */
  name: string
  /** 它指到的提交(全长 sha)。 */
  hash: string
  /** 那条提交的标题。 */
  subject: string
  /** 只有本地分支可能有:它跟着的那条(`origin/main`)。没配就是空串。 */
  upstream: string
  /**
   * 相对 upstream 领先 / 落后几条。没有 upstream 时都是 0。
   *
   * ⚠️ 同 {@link GitBranchList} 那条:读的是**上次 fetch 留下的** remote-tracking ref,不联网。
   */
  ahead: number
  behind: number
  /** upstream 配着、但那条 ref 已经不在了(`[gone]`)—— 远端删了分支而本地还留着配置。 */
  gone: boolean
  /** HEAD 此刻就指着这条(只可能落在本地分支上)。 */
  isHead: boolean
}

/**
 * 三组 ref。包法同 {@link GitTagList}:`ok:false` 是「读不到」,`ok:true` + 三个空数组才是
 * 「一条都没有」(新仓库确实会这样)。
 */
export interface GitRefList {
  ok: boolean
  branches: GitRefRow[]
  remotes: GitRefRow[]
  tags: GitRefRow[]
  error: string
}

/** `Y` 那一屏的一条提交。 */
export interface GitCherry {
  hash: string
  subject: string
  /**
   * `git cherry` 的那个符号:`+` = 上游**还没有**这条;`-` = 上游已经有一条 patch-id 相同的了
   * (被 cherry-pick 或 rebase 过去的,sha 不一样但改动一样)。
   */
  mark: '+' | '-'
}

/**
 * 「我这条分支上,哪些还没进上游」。包法同 {@link GitTagList}。
 *
 * ⚠️ 比的是 **patch-id 而不是 sha**,所以 `-` 那些是"内容已经过去了"。这也意味着改过一个字的
 * cherry-pick 会算成 `+` —— 界面上要说"按改动内容比",别写成"上游有没有这条提交"。
 */
export interface GitCherryList {
  ok: boolean
  /** 两端解析后的**短名原样**(界面标题要说清比的是哪两条)。 */
  upstream: string
  head: string
  commits: GitCherry[]
  error: string
}

/**
 * 一个 worktree(`git worktree list --porcelain` 的一组)。
 *
 * ⚠️ `branch` 是**短名**(`main`),porcelain 给的是 `refs/heads/main` —— 在主进程那儿就切掉了。
 * detached 的 worktree 没有 branch,那时它是空串(而不是编一个)。
 */
export interface GitWorktree {
  path: string
  /** 它当前指着哪条提交(全长 sha)。 */
  head: string
  /** 短分支名;detached 时是空串。 */
  branch: string
  bare: boolean
  locked: boolean
}

/** 列出全部 worktree 的结果(magit 的 `w`)。`ok:false` 时 `items` 恒空。 */
export interface WorktreeListResult {
  ok: boolean
  items: GitWorktree[]
  error: string
}

/**
 * 一个子模块(magit 的 `o`)—— `git submodule status` 的一行 + `.gitmodules` 里那条地址。
 *
 * ⚠️ 子模块的**身份是 path 不是 name**:两者常常一样,但 `.gitmodules` 里的 name 是可以和
 * 目录名不同的(改过目录名的仓库就会这样)。所有命令都按 path 走,name 只用来把地址对回来。
 */
export interface GitSubmodule {
  /** 相对仓库根的路径。 */
  path: string
  /** `.gitmodules` 里登记的地址;那个文件不在 / 没这一条时是空串。 */
  url: string
  /**
   * 全长 sha。⚠️ 它是**子模块此刻真的停在哪条**,不是父仓库记的那条 —— 两者不一样时
   * `state` 就是 `modified`(实测:子模块里再提一条,这里给的是新那条,前面多个 `+`)。
   * 还没 populate(`-`)时盘上没东西可读,git 才退回给父仓库记的那条。
   */
  sha: string
  /**
   * `git submodule status` 行首那个字符,四档:
   *
   * `ok`(空格)对得上 / `uninitialized`(`-`)目录还是空的 / `modified`(`+`)子模块里
   * checkout 的**不是**父仓库记的那条 / `conflict`(`U`)正卡在合并冲突里。
   *
   * ⚠️ `modified` 和「子模块里有没提交的改动」是两件事 —— 前者说的是 HEAD 对不上,
   * 后者 `git submodule status` 根本不看。界面上的话要照这个意思写。
   */
  state: 'ok' | 'uninitialized' | 'modified' | 'conflict'
  /** 行尾 `(v1.2-3-gabc)` 那一段,git 给什么就是什么;没有就是空串。 */
  describe: string
}

export interface GitSubmoduleList {
  ok: boolean
  items: GitSubmodule[]
  error: string
}

/**
 * 一次 `git bisect` 的现场(magit 的 `B`)。
 *
 * ⚠️ **找到了不等于结束了**(2026-08-16 实测):git 打完 "<sha> is the first bad commit"
 * 之后,`.git/BISECT_*` 那一堆**照样在**、HEAD 还停在那条被测的提交上 —— 必须再按一次
 * `reset` 才回得到出发的那条分支。所以 `firstBad` 有值时 `active` 仍然是 `true`,
 * 界面得把"回去"这一步说出来,否则人会以为已经完事了,然后在一个 detached HEAD 上接着干活。
 */
/**
 * 从 bisect 的账本里数出来的那几个数。**这一份是纯函数的产物**,所以状态页那一帧
 * (`GitSequencer` 的 bisect 档,直接读 `.git/BISECT_LOG`)和 `git:bisect-state`
 * (跑 `git bisect log`)用的是**同一个解析器** —— 两处各数一遍的话,迟早对同一次
 * bisect 报出两组不同的数字。
 */
export interface GitBisectTally {
  /** 标过好的几条、标过坏的几条、跳过几条。 */
  good: number
  bad: number
  skipped: number
  /** 定位到的那条**第一个坏提交**(全长 sha);还没定位到是空串。 */
  firstBad: string
  /** 那条提交的标题(账本里就带着,不用再跑一次 `git show`)。 */
  firstBadSubject: string
}

/**
 * 解析 `git bisect log` / `.git/BISECT_LOG` 的正文。两者是同一份东西 ——
 * `git bisect log` 就是把那个文件原样打出来。
 *
 * 账本长这样(git 自己每标一次就追加一行):
 * ```
 * git bisect start 'HEAD' 'v1.0'
 * # bad: [<40 位 sha>] 标题
 * git bisect bad <sha>
 * # good: [<40 位 sha>] 标题
 * git bisect good <sha>
 * # first bad commit: [<40 位 sha>] 标题
 * ```
 *
 * ⚠️ 只认 `# ` 开头的注释行。下面那些 `git bisect bad <sha>` 是**可回放的命令**
 * (`git bisect replay` 吃的就是它),一条标记会同时产生一行注释和一行命令 ——
 * 两种都数的话每个数字都会翻倍。
 *
 * ⚠️ "还剩几步"(`Bisecting: N revisions left to test`)**不在这份账里** —— 那句只出现在
 * 每次 good / bad 的**命令输出**里,所以它走 `GitOpResult.note`(见 git-ipc 的 bisectRun)。
 */
export function parseBisectLog(log: string): GitBisectTally {
  const lines = log.split('\n')
  const count = (re: RegExp): number => lines.filter((l) => re.test(l)).length
  // git 2.56 起这一行写成 `# first 'bad' commit:`(术语加了引号),老版本没有引号 —— 两种都认。
  // 不认的后果是静默的:firstBad 恒为空,界面永远不说"找到了"(2026-10-31 CI 的 git 2.56 撞到)。
  const first = /^# first '?bad'? commit: \[([0-9a-f]{40})\] ?(.*)$/m.exec(log)
  return {
    good: count(/^# good: /),
    bad: count(/^# bad: /),
    skipped: count(/^# skip: /),
    firstBad: first ? first[1] : '',
    firstBadSubject: first ? first[2].trim() : ''
  }
}

/** 账本里的一笔标记 —— 你在某条提交上说过"这条好 / 这条坏 / 这条跳过"。 */
export interface GitBisectMark {
  kind: 'good' | 'bad' | 'skip'
  oid: string
  subject: string
}

/**
 * 把账本里那些标记逐条拆出来(状态页的 bisect 段就是拿它画的)。
 *
 * ⚠️ 和 {@link parseBisectLog} 一样**只认 `# ` 开头的注释行** —— 下面那些
 * `git bisect good <sha>` 是给 `git bisect replay` 吃的可回放命令,一笔标记会产生两行。
 *
 * ⚠️ 刻意**不返回** `# first bad commit:` 那一行:它不是"你标的",是 git 的结论。混进来
 * 的话界面会把结论画成第 N 笔标记,而人正是靠"我标了几笔"判断自己走了多远。
 */
export function parseBisectMarks(log: string): GitBisectMark[] {
  const out: GitBisectMark[] = []
  const re = /^# (good|bad|skip): \[([0-9a-f]{40})\] ?(.*)$/
  for (const line of log.split('\n')) {
    const m = re.exec(line)
    if (m) out.push({ kind: m[1] as GitBisectMark['kind'], oid: m[2], subject: m[3].trim() })
  }
  return out
}

export interface GitBisectState extends GitBisectTally {
  ok: boolean
  /** 正卡在一次 bisect 里。判据是 `.git/BISECT_LOG`(与状态栏那个中间态同一个判据)。 */
  active: boolean
  /** `git bisect log` 的正文,原样。不在 bisect 里时是空串 —— 那**不是**错误。 */
  log: string
  error: string
}

/** A file's content before/after one commit (drives the Monaco diff). */
export interface GitCommitFileDiff {
  ok: boolean
  /** Content at `hash^` (empty when the file was added by the commit). */
  before: string
  /** Content at `hash` (empty when the commit deleted the file). */
  after: string
  /** Either side looked binary / exceeded the size cap — show a notice, not a diff. */
  truncated: boolean
}

// ── P1-5:剩下几个一次性形状的挂钩契约(增量,git 域)────────────────────────────

/** 把改动导出成 patch 文件(magit 的 `W`)的结果。`ok:false` 时 `files` 恒空。 */
export interface PatchFilesResult {
  ok: boolean
  files: string[]
  error: string
}

/** 一条提交的 note(`git notes show`)。没有 note **不是错误** —— `ok:true, note:''`。 */
export interface NoteReadResult {
  ok: boolean
  note: string
  error: string
}

/** 读一段 git config(某个 scope 下的键值表)。`ok:false` 时 `values` 恒空。 */
export interface ConfigReadResult {
  ok: boolean
  values: Record<string, string>
  error: string
}
