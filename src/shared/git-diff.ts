// 一个文件的 unified diff —— **hunk / 行级暂存**的数据形状与解析器。
//
// 与 `GitFileDiff`(shared/git.ts)的关系:那一条是给经典面板的 Monaco **并排**对比用的
// (两侧全文,不分块),这一条是给 magit buffer 用的(逐 hunk、逐行,而且要能反过来生成补丁)。
// 两者刻意不合并:并排对比不需要 hunk 边界,而按 hunk 操作不需要全文,硬凑成一个类型
// 会让两边都带着自己用不上的一半。
//
// 解析器放在 shared 是因为它**必须能被单测直接喂字符串** —— 它是整套里唯一能悄悄弄坏用户
// 代码的那条路的第一步(见 git-patch.ts 的长注释)。

/**
 * 一行在 diff 里的角色。
 *
 * `'\\'` 是 `\ No newline at end of file` —— ⚠️ **它是一个标记,不是一行**:
 * 不计入 `@@` 头的行数,而且必须跟着它前面那一行走(见 git-patch 的 atomic 组)。
 */
export type GitDiffLineKind = ' ' | '+' | '-' | '\\'

export interface GitDiffLine {
  kind: GitDiffLineKind
  /** 正文,**不含**前缀字符。`'\\'` 那种存 git 给的原句。 */
  text: string
}

export interface GitHunk {
  /** 原样的 `@@ -a,b +c,d @@ 后面那截` —— 输出补丁时**不复用**它(计数要重算),但界面要显示。 */
  header: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: GitDiffLine[]
}

/**
 * 这个文件为什么做不了 hunk 级操作。每一种都必须**说得出原因** ——
 * 「有改动但展开是空的、按什么都没反应」是这一层最容易造出来的死胡同。
 */
export type GitDiffBlocked =
  | 'binary'
  /** 超过单文件上限。`blockedWhy` 里必须带上**具体多大**。 */
  | 'too-large'
  | 'submodule'
  /** 只改了权限位(0 个 hunk)。 */
  | 'mode-only'
  /** 冲突文件是 combined diff(`@@@`),按 unified 解析会静默错位成一堆假 hunk。 */
  | 'conflict'
  /** diff 命令自己失败了。**不是「没有改动」** —— 那是 `hunks: []` 且没有 blocked。 */
  | 'failed'

/**
 * `D` 那张菜单调得动的、**只影响这一份 diff 长什么样**的参数。
 *
 * 刻意与上下文行数(`context`)分成两处:上下文是"看多宽",这两条是"怎么算差异" ——
 * 后者会让 hunk 的**坐标**和普通 diff 对不上(见 {@link GitDiffFile.applyBlockedWhy}),
 * 前者不会(换上下文只是让 token 变掉,旧选择被凭据闸拒掉,不会贴错)。
 *
 * ⚠️ 住在 shared 是因为 IPC 两侧都要认它:渲染层照它发,主进程照它**逐字段白名单**校验。
 * 值不认识的字段**整条丢掉**(不是整个请求失败)—— 与 `GitLogOpts` 同一条规矩。
 */
export interface GitDiffTune {
  /**
   * 忽略空白:`all` = `-w`(全部空白)、`change` = `-b`(空白量的变化)、`eol` = 行尾。
   *
   * ⚠️ 开着它取到的 diff **不能拿去 apply**。理由写在 `applyBlockedWhy` 上,这里只重复
   * 结论:hunk 坐标来自一份看不见空白差异的 diff,而生成补丁按的是普通 diff 的行。
   */
  ignoreWhitespace?: 'all' | 'change' | 'eol'
  /** 差异算法。只改**怎么切块**,不改改动本身 —— 所以它不进 apply 的闸。 */
  algorithm?: 'patience' | 'histogram' | 'minimal'
}

/** 三档忽略空白各自怎么念。只在下面那句话里用。 */
const WS_WORD: Record<NonNullable<GitDiffTune['ignoreWhitespace']>, string> = {
  all: '全部空白',
  change: '空白量变化',
  eol: '行尾空白'
}

/**
 * 这份 tune 为什么让**整份** diff 贴不得。没有理由就是空串。
 *
 * ⚠️ 放在 shared 是因为**两边都要说这句话**:主进程把它写进 {@link GitDiffFile.applyBlockedWhy}
 * (那是防线),渲染层在按 `s` 的时候先拦一道(那是别让人白按)。各写一遍的话迟早只有一边
 * 跟着改,而不一致的表现是"主进程拒绝了,界面上却是另一个理由"。
 *
 * ⚠️ 算法(`--diff-algorithm=`)**不进这句话**:它只改怎么切块,每一行的内容和普通 diff
 * 一致,补丁照贴不误。一起挡掉省事,但那会教人以为换个算法也危险。
 */
export function whyTuneBlocksApply(tune: GitDiffTune): string {
  if (!tune.ignoreWhitespace) return ''
  return `这份 diff 是按「忽略${WS_WORD[tune.ignoreWhitespace]}」算的 —— 上面这些行号对不上真正的改动,照它暂存会贴错位置而且看不出来。要按行/按块操作,先按 D w 关掉。`
}

/**
 * 一句 `main...topic` 拆成结构。看不懂就返回 `null`(**不猜**)。
 *
 * ⚠️ 两个点和三个点是这里唯一要紧的事,而它**由人打进来的那句话决定**,没有默认:
 * `A..B` 是 diff(A,B) —— 里面混着 A 上有而 B 上没有的东西的**反向**;`A...B` 是
 * diff(共同祖先, B) —— "这个分支自己干了什么"。分支落后主干时两者差得很远,而**两边都
 * 不报错**、都给出一份像模像样的 diff。所以这一层不许替人挑一个,只许照着他写的那句话来。
 *
 * ⚠️ 省略一侧照 git 的规矩补 `HEAD`(`main..` = `main..HEAD`,`..main` = `HEAD..main`)——
 * 抄 git 而不是自己定,是因为人手里的肌肉记忆来自命令行。两侧都省(只打 `..`)也成立,
 * 那是 `HEAD..HEAD`;而两侧都空**且没有点**的空串则是 `null`。
 */
export function parseRangeSpec(spec: string): { from: string; to: string; symmetric: boolean } | null {
  const s = spec.trim()
  if (!s.includes('..')) return null
  // ⚠️ 先试三个点。反过来的话 `A...B` 会被两个点的规则切成 `A` 和 `.B`,而 `.B` 是个
  //    合法得下不去手的 ref 名字 —— git 那时报的是"找不到 .B",和人打的那句话对不上。
  const symmetric = s.includes('...')
  const i = s.indexOf(symmetric ? '...' : '..')
  const from = s.slice(0, i).trim() || 'HEAD'
  const to = s.slice(i + (symmetric ? 3 : 2)).trim() || 'HEAD'
  // 再多的点(`A....B`)不是任何一种写法 —— 拆出来的 `.B` 只会变成一句找不着的 ref。
  if (from.endsWith('.') || to.startsWith('.')) return null
  return { from, to, symmetric }
}

/** 反过来:结构拼回人看的那句话。标题栏和提示条共用这一份,不许各拼各的。 */
export function formatRangeSpec(r: { from: string; to: string; symmetric: boolean }): string {
  return `${r.from}${r.symmetric ? '...' : '..'}${r.to}`
}

export interface GitDiffFile {
  ok: boolean
  /** 仓库根相对路径。 */
  path: string
  /**
   * 这一份 diff 是哪一侧的:索引(`--cached`)、工作区、未跟踪文件,还是**一条已经提交的改动**。
   *
   * ⚠️ `'commit'` 那一档**不可 apply**。它不是"另一种工作区侧" —— 暂存/取消暂存/丢弃对一条
   * 已经在历史里的改动没有意义,而 `applySelection` 是按 `action` 反推侧的(stage ⇒ 未暂存),
   * 于是一份 commit diff 的 token 只会**被判成 stale**、给出一句"文件在这期间变过"的错话。
   * 真正的拒绝写在渲染层的 `whyNotApplyable`(magit-tree),那里说得出该按哪个键。
   */
  side: 'staged' | 'unstaged' | 'untracked' | 'commit'
  /**
   * 文件头(`diff --git` / `index` / `old mode` / `rename from|to` / `---` / `+++`)。
   *
   * ⚠️ 生成补丁时**逐字复用它**,不自己拼。自己拼的话 rename、mode 变更、`index` 行的
   * blob sha 三样里必然有一样对不上,而 `git apply` 的报错("does not match index")
   * 指向的是内容而不是这几行,查错方向会整个偏掉。
   */
  fileHeader: string
  hunks: GitHunk[]
  /**
   * 这一份 diff 原始文本的 sha1 —— **乐观并发的凭据**。
   *
   * apply 之前主进程会重跑一次 diff、重算 token 比对,不同就整个拒绝、一个字节不动。
   * 这是 `stashDrop` 那条 sha 回读校验的同型:**坐标会滑动,凭据必须是内容**。
   * 差别是 stash 不可逆所以必须校验,而 hunk 贴错内容**看不出来** —— 比不可逆更坏。
   */
  token: string
  blocked?: GitDiffBlocked
  /** 说人话的原因,**必须带上数字**(多大、几个 hunk)。 */
  blockedWhy?: string
  /**
   * 行级的**工作区**操作(丢弃选中行)为什么不能做。
   *
   * CRLF / `.gitattributes` 的 text/eol/filter/working-tree-encoding 生效时,`git diff` 比的是
   * **过滤后**的内容:补丁是 LF、工作区是 CRLF,要么匹配失败、要么匹配上了顺手把整个文件的
   * 换行改掉。索引那两条路(暂存 / 取消暂存)是安全的 —— 补丁和索引都在规范化空间里。
   * 宁可说「我不做」,不要做一半。
   */
  lineOpsBlockedWhy?: string
  /**
   * **整份** diff 为什么不能 apply(不只是行级 —— hunk 级也不行)。
   *
   * 现在只有一个来源:`D` 那张菜单开了忽略空白(`-w` / `-b` / `--ignore-space-at-eol`)。
   *
   * ⚠️ 这是**正确性**的闸,不是谨慎:开着它取到的 hunk 坐标来自一份"看不见空白差异"的 diff,
   * 而 `applySelection` 生成补丁时按的是**普通** diff 的行。两边对不上的地方恰恰是那些
   * 只差空白的行 —— 贴出去的补丁会少一行、多一行,或者贴到隔壁去。而且**贴错了看不出来**
   * (git apply 会成功)。magit 自己在这种情况下也是直接不让暂存。
   *
   * ⚠️ 主进程另有一道独立的闸:`applySelection` 会用**默认**空白设置重跑一次 diff 比 token,
   * 对不上就整个拒绝。所以就算渲染层哪天忘了读这一格,也贴不出错补丁 —— 只是报出来的话
   * 会是「文件在这期间变过」,而文件根本没变。这一格存在的意义就是让那句话变成真话。
   *
   * 省略 = 没有这道闸(`blocked` 那几种是另一回事:那是**连看都看不了**)。
   */
  applyBlockedWhy?: string
}

/**
 * 一次 hunk / 行级操作的结果。
 *
 * 住在 shared 是因为渲染层要读它 —— 主进程那边 `git-apply.ts` 的 `ApplyResult` 就是它。
 */
export interface GitApplyResult {
  ok: boolean
  error: string
  /** 失败分类(见 shared/git 的 GitFailKind)。 */
  kind?: string
  /** 凭据对不上 —— 界面要说「文件在这期间变过,按 g 刷新后重来」,而不是甩一句失败。 */
  stale?: boolean
  /** 这一次实际动了多少行。「暂存了 3 行」比「已暂存」有用得多。 */
  added: number
  removed: number
  /**
   * 丢弃之前留下的**后悔 sha**(`git stash create` 造的提交对象,不进 stash 列表)。
   * 丢错了可以 `git stash apply <sha>` 拿回来 —— 界面要把它**显示出来**,不然等于没留。
   */
  undoSha?: string
  /**
   * `undoSha` 是**哪一种**退路。
   *
   * ⚠️ 两种形状,而它们的救命命令完全不同 —— 只回一个 sha 的话界面必然有一半的时候说错话:
   *  · `'stash'`:动手前工作区**脏着**,`git stash create` 存了**整棵树**的快照。
   *    退路 `git stash apply <sha>` ——⚠️ 那会把树上**别的**改动一起带回来。
   *  · `'head'`:动手前工作区是干净的,没有任何未提交内容需要救。
   *    退路 `git checkout <sha> -- <路径>`,只影响这一个文件。
   *
   * 省略 = 这条路本来就没留退路(现有的 stage / unstage —— 它们不丢东西)。
   */
  undoKind?: 'stash' | 'head'
}

/** 空壳 —— 「读不到」和「没有改动」要分得开,所以 `ok` 与 `blocked` 各管各的。 */
export function emptyDiff(path: string, side: GitDiffFile['side']): GitDiffFile {
  return { ok: true, path, side, fileHeader: '', hunks: [], token: '' }
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/**
 * 把 `git diff` 的输出解析成一个文件的 hunk 列表。
 *
 * 只吃**单个文件**的 diff(我们一次只问一个文件)。喂进来多个文件时只认第一个 ——
 * 静默拼在一起会让 `fileHeader` 和 hunk 对不上号,那正是最坏的一种。
 *
 * ⚠️ 三处判据都是踩出来的:
 *  · **`@@@` 必须当场拒绝**。冲突文件是 combined diff,每行有**两个**前缀字符,按 unified
 *    解析会得到一堆语法上合法、语义上全错的 hunk,而且不报错。
 *  · `@@ -a +c @@`(不带 `,count`)是合法写法,意思是 count=1。漏了这条会把它当成 0 行。
 *  · 空 diff(没有任何 `@@`)是**正常**的:纯 mode 变更就是这样。调用方靠 `hunks.length===0`
 *    加模式位判断,不靠这里报错。
 */
export function parseUnifiedDiff(raw: string, path: string, side: GitDiffFile['side']): GitDiffFile {
  const out = emptyDiff(path, side)
  if (!raw) return out
  const lines = raw.split('\n')
  const headerLines: string[] = []
  let i = 0
  for (; i < lines.length; i++) {
    const l = lines[i]
    if (l.startsWith('@@@')) {
      out.blocked = 'conflict'
      out.blockedWhy = '这是一个冲突文件(combined diff,每行两个前缀字符)—— 按行暂存对它没有意义,先解决冲突。'
      return out
    }
    if (HUNK_RE.test(l)) break
    // GIT binary patch / Binary files … differ:两种写法都要认。
    if (/^(GIT binary patch|Binary files )/.test(l)) {
      out.blocked = 'binary'
      out.blockedWhy = '二进制文件 —— 没有可选的行,只能整文件暂存或丢弃。'
      out.fileHeader = headerLines.join('\n')
      return out
    }
    headerLines.push(l)
  }
  out.fileHeader = headerLines.length ? `${headerLines.join('\n')}\n` : ''

  let cur: GitHunk | null = null
  for (; i < lines.length; i++) {
    const l = lines[i]
    if (l.startsWith('@@@')) {
      out.blocked = 'conflict'
      out.blockedWhy = '这是一个冲突文件(combined diff)—— 按行暂存对它没有意义,先解决冲突。'
      return out
    }
    const m = HUNK_RE.exec(l)
    if (m) {
      cur = {
        header: l,
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
        lines: []
      }
      out.hunks.push(cur)
      continue
    }
    if (!cur) continue
    if (l.startsWith('\\')) {
      cur.lines.push({ kind: '\\', text: l })
      continue
    }
    const c = l[0]
    if (c === ' ' || c === '+' || c === '-') {
      cur.lines.push({ kind: c, text: l.slice(1) })
      continue
    }
    // 空字符串 = diff 末尾那个换行切出来的空段;别把它当成一行上下文。
    if (l === '') continue
    // 认不出来的行(下一个文件的 `diff --git`,或者 `git diff` 的尾巴)—— 到此为止。
    if (l.startsWith('diff --git')) break
  }
  return out
}

/**
 * 一段 `diff --git a/… b/…` 到下一段之间的文本(不含开头那一行的换行符,已经按行拆好)
 * 属于**哪个路径**——magit revision 分栏用来给 `commitChildren` 的 `diffs` map 配 key。
 *
 * ⚠️ **不直接读 `diff --git a/X b/Y` 这一行去猜**:纯 mode 变更时 X 和 Y 恰好长得一样,容易让人
 * 以为"没重命名就该从这行读"——但 `-M` 重命名时这一行的 X≠Y,而这里更想要的是**新路径**
 * (跟 `GitCommitFile.path` 的约定一致,重命名前的名字在 `renamedFrom`)。优先级:
 *  1. `rename to <Y>` —— 无歧义,重命名一定有这一行;
 *  2. `+++ b/<Y>`(新增/修改都有,删除时这一行是 `+++ /dev/null` 不会命中);
 *  3. `--- a/<X>`(删除时唯一还留着路径的一行);
 *  4. 都没有(纯 mode 变更,没有 `+++`/`---`)才退回第一行自己的 `diff --git` 头。
 */
function pathOfChunk(text: string): string {
  const renameTo = /^rename to (.+)$/m.exec(text)
  if (renameTo) return renameTo[1]
  const plus = /^\+\+\+ b\/(.+)$/m.exec(text)
  if (plus) return plus[1]
  const minus = /^--- a\/(.+)$/m.exec(text)
  if (minus) return minus[1]
  // ⚠️ 路径本身含 " b/" 这个子串时会切错——和 git 自己一样的已知限制,不额外加固。
  const header = /^diff --git a\/.* b\/(.+)$/m.exec(text)
  return header ? header[1] : ''
}

/**
 * 把 `git diff-tree -p`(不带 pathspec)取回来的**整条提交**多文件 patch 切成每个文件一份
 * `GitDiffFile`——magit 的分栏(`SPC` 展示的那个 revision buffer)一次性摊开一条提交所有文件用。
 *
 * ⚠️ **不改 {@link parseUnifiedDiff} 本身**,它"只吃单文件"的契约照旧:这里只负责先按
 * `diff --git` 的边界切开,再把每一段连同它自己的路径喂过去,复用同一份 hunk 解析器。
 */
export function parseMultiFileDiff(raw: string): GitDiffFile[] {
  if (!raw) return []
  const lines = raw.split('\n')
  const chunks: string[] = []
  for (const l of lines) {
    if (l.startsWith('diff --git ')) chunks.push(l)
    else if (chunks.length) chunks[chunks.length - 1] += `\n${l}`
  }
  return chunks.map((text) => parseUnifiedDiff(text, pathOfChunk(text), 'commit'))
}

/** 这个 hunk 里有几行是真的改动(渲染层用它决定要不要默认折起来)。 */
export function changedLineCount(h: GitHunk): number {
  let n = 0
  for (const l of h.lines) if (l.kind === '+' || l.kind === '-') n++
  return n
}

/**
 * 一对 `-`/`+` 行里**真正变了的那一段**(magit 的 `magit-diff-refine-hunk`)。
 *
 * 返回两侧各自的 `[起, 止)`。剥掉公共前缀和公共后缀就够了 —— 不做真正的字符级 diff:
 * 那要 O(n²) 的 DP,而这一层是给眼睛看的,"改了中间这一段"已经是有用的那一半。
 *
 * ⚠️ 前后缀不能重叠。`'aaa' → 'aaaa'` 的公共前缀是 3、公共后缀也是 3,不夹一下的话会算出
 * 一个负长度的区间,渲染时 `slice` 出空串 —— 表现是「加粗高亮忽然整行消失」。
 */
export function refineSpan(a: string, b: string): { aFrom: number; aTo: number; bFrom: number; bTo: number } {
  const n = Math.min(a.length, b.length)
  let p = 0
  while (p < n && a[p] === b[p]) p++
  let s = 0
  while (s < n - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  return { aFrom: p, aTo: a.length - s, bFrom: p, bTo: b.length - s }
}
