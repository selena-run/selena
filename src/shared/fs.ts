// File-access wire types (S5 editor drawer). All paths are RELATIVE to the current
// project's directory; the main process resolves + confines them (realpath + prefix)
// so the renderer can never read/write outside the project (see src/main/fs-ipc.ts).

/**
 * `1.2 MB` 这种。**凡是说"太大/不展开"的地方都得带上它** —— 光说"太大了"是句没有信息的话。
 *
 * 放在 shared 是因为三处都要用而它们分属三个 bundle:手机端的文件视图、桌面端 git 对比视图的
 * 「比不了」提示、编辑器只读提示。
 */
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '?'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 编辑器的读取上限:超过这个数的文件只回 `truncated`(内容空串),于是编辑器只读、
 * 对比视图不展开。2026-08-21 从 512 KB 抬到 1 MB(用户要的:717 KB 的文件要看得了对比);
 * 2026-09-30 从 1 MB 抬到 10 MB(单个 md 文件把多个话题堆一起,常规写着写着就过 1 MB)。
 *
 * ⚠️ 这个数**只能住在 shared** —— 主进程拿它判闸,而渲染层的两句提示("超过 X,已只读"、
 *    "超过 X 的读取上限,不展开对比")要把这个数说出口。两边各写一份的坏法没有任何报错:
 *    闸抬了、话还是旧的,用户读到的是一句假话(上一版就是这样,512 硬编码在三个文件里)。
 *
 * 上限本身的取舍:再往上抬要先想 Monaco —— 它对单文件行数敏感,而且 `content` 是整串
 * 走一次 IPC 结构化克隆,10 MB 的字符串一次性拷贝已经能摸到卡顿。
 */
export const READ_CAP = 10 * 1024 * 1024

/** One entry in a directory listing. */
export interface FsEntry {
  name: string
  type: 'dir' | 'file'
  /** Byte size for files (omitted for dirs). */
  size?: number
}

/** Result of reading a file. `truncated` = the file exceeded the read cap or looked binary. */
export interface FsReadResult {
  content: string
  truncated: boolean
  /**
   * `truncated` 的**原因**是"这是二进制"而不是"太大了"。
   *
   * 编辑器本身只要知道"别渲染",所以 `truncated` 一个布尔就够 —— 但**对比视图**要把话说出口
   * (「这是二进制文件」还是「这份 3.2 MB,超过上限」是两句不同的话,合成一个布尔就必然有一半
   * 时候在说假话)。`truncated` 为假时恒为 false。
   */
  binary: boolean
  /** 磁盘上的字节数。提示里要说出"多大" —— "太大了"是句没有信息的话。 */
  bytes: number
  /**
   * Disk mtime (ms) at read time. The editor keeps it and hands it back to `write` so a
   * save can detect that the AI rewrote the file in the meantime (设计文档 P0-2).
   * 0 when unknown (stat failed) — treated as "don't check".
   */
  mtime: number
}

/**
 * Result of writing a file. `conflict` = the file on disk is NEWER than the mtime the
 * caller passed (someone else — usually the agent — wrote it while the user was typing),
 * so nothing was written; the UI offers 用我的覆盖 / 重新加载.
 */
export interface FsWriteResult {
  ok: boolean
  conflict: boolean
  /** The file's mtime after a successful write (feed it back into the next save). */
  mtime: number
}

/** Outcome of a file operation (create / rename / trash). */
export interface FsOpResult {
  ok: boolean
  /** 大白话 error when !ok. */
  error: string
}

/**
 * Outcome of a copy (右键 复制→粘贴 / 复制副本). `path` is where the copy actually
 * landed: pasting into a folder that already has that name auto-uniquifies
 * (`a.txt` → `a 副本.txt`), so the caller can't compute the destination itself.
 */
export interface FsCopyResult extends FsOpResult {
  /** Project-relative path of the new entry; '' when !ok. */
  path: string
}

/** An image file's payload for the editor's preview (data-URL friendly). */
export interface FsImage {
  dataBase64: string
  mime: string
  /** File size in bytes. */
  size: number
}

/** Project-search options (VSCode's Aa / ab / .* toggles). */
export interface SearchFlags {
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
  /**
   * Limit the walk to this project-relative sub-directory (树右键「在此文件夹中搜索」).
   * Omitted or '.' = the whole project. Hits keep project-relative paths either way, so
   * clicking one still opens the right file.
   */
  dir?: string
  /**
   * 只搜点名的这几个文件(相对项目根的路径),不翻目录;给了它 `dir` 就不看了。空数组 = 一个都不搜。
   *
   * 点名的是人已经打开着的那几个,所以点开头的、在忽略名单里的也照搜。
   */
  files?: string[]
  /**
   * 连点开头的目录/文件一起搜(默认 false = 老行为,跳过一切 `.` 开头的)。
   *
   * 为什么要开这个口子:B5b 要扫的「换了目录就该跟着改」的引用,价值最高的三类恰好全在点目录
   * 里 —— `.claude/settings.local.json`、`.vscode/*.json`、`.idea/*`。默认行为把它们整片跳过,
   * 于是"扫过一遍,没找到"和"根本没去看"长得一模一样,这是最坏的一种沉默。
   *
   * ⚠️ 它**放行的只是「点开头」这一条规则**,`IGNORED`(含 `.git`、`node_modules`、`dist`…)照旧
   *    整片跳过 —— `.git` 里的路径引用(index、reflog、hooks)绝不能被文本替换碰到,那是
   *    §5.3 的硬规矩,所以这里刻意不给"连 .git 一起搜"的能力。
   *
   * 界面上的搜索框**不给**这个开关:用户搜代码时不想在 `.venv` 里翻。它只服务程序化的扫描。
   */
  hidden?: boolean
}

/**
 * One file taken in by the composer —「从电脑上传」的对话框(files:pick)**和**拖进输入框
 * (files:read)走的是同一个分类器。这些文件可能在项目沙箱**之外**,所以由主进程读、回给
 * 渲染层一个自洽的载荷:图片变 base64(汇进既有的图片管线)、文本内联(有上限)、
 * 认不出的那些明确标成 unsupported(带一句人话原因,**绝不静默丢弃**)。
 *
 * `name` 只有 basename —— 绝对路径不越界到沙箱渲染层。唯一的例外是 `project-file`:
 * 它给的是**项目内的相对路径**,那本来就是渲染层已经在用的形状(@ 引用同一件事),
 * 而且这一档不内联内容 —— AI 自己 Read 得到,比塞一份快照进上下文划算。
 */
export type PickedFile =
  | { kind: 'image'; name: string; mediaType: string; dataBase64: string }
  | { kind: 'text'; name: string; content: string; truncated: boolean }
  /** 落在当前项目里的文件:按相对路径引用,不读内容(和 @ 引用同一档)。 */
  | { kind: 'project-file'; name: string; path: string }
  | { kind: 'unsupported'; name: string; reason: string }

/** One match from a project-wide search. */
export interface SearchHit {
  /** Project-relative path. */
  path: string
  /** 1-based line number. */
  line: number
  /** The matched line's text (trimmed, capped). */
  preview: string
}

/** Result of a project-wide search. `truncated` = hit the result/file cap (more exist). */
export interface SearchResult {
  hits: SearchHit[]
  truncated: boolean
  /** Set when the query itself was unusable (e.g. an invalid regex). */
  error?: string
}

/** 最近一次建「找文件」索引的结果说明 —— ⌘P 靠它画「索引已满」(main/fs-core.ts 的 fileIndexStatus)。 */
export interface FileIndexStatus {
  /** `git` = git ls-files(含嵌套仓库);`walk` = 不是 git 仓库(或 git 不可用),走树。 */
  source: 'git' | 'walk'
  /** 撞到封顶、有文件没收进来。 */
  capped: boolean
  /** 封顶是多少(提示里要写出来)。 */
  cap: number
  /** 发现的嵌套仓库个数(未跟踪的嵌套仓库 + 子模块 + 被外层忽略的目录里的仓库)。 */
  nestedRepos: number
  /** 其中**完整**收进索引的个数。capped 时 < nestedRepos。 */
  nestedListed: number
}
