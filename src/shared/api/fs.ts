// Bridge contract fragment: the `fs` namespace of window.api. See ./index.ts.

import type {
  FileIndexStatus,
  FsCopyResult,
  FsEntry,
  FsImage,
  FsOpResult,
  FsReadResult,
  FsWriteResult,
  SearchFlags,
  SearchResult
} from '../fs'

/**
 * Read/write files in ONE project (editor drawer, S5). All paths are relative to that
 * project's dir and confined to it by the main process.
 *
 * `projectId` names the project. Omitting it means "whatever project is current", which
 * is only safe for one-shot reads: several editor panes are resident at once, so a
 * background pane's write must say which project it belongs to or main would resolve its
 * relative path against the project the user happens to be looking at. Inside the editor
 * domain, don't call these directly — `useProjectFs()` binds the id for you.
 */
export interface FsApi {
  /** List a directory (relative path; '.' = project root). Ignores node_modules/.git/etc. */
  list: (path: string, projectId?: string) => Promise<FsEntry[]>
  /** Read a file. Resolves null if it escapes / doesn't exist; `truncated` if too big/binary. */
  read: (path: string, projectId?: string) => Promise<FsReadResult | null>
  /**
   * Write a file (created within the project only). Pass the `mtime` from the last read
   * as `expectMtime` to refuse the write when the AI changed the file meanwhile
   * (`conflict: true`); omit it / pass 0 to force the overwrite.
   */
  write: (path: string, content: string, expectMtime?: number, projectId?: string) => Promise<FsWriteResult>
  /** Project-wide search. Flags: 大小写/全词/正则 (all default off). Bounded/capped. */
  search: (query: string, flags?: SearchFlags, projectId?: string) => Promise<SearchResult>
  /**
   * Fuzzy find project FILES by path (composer 附件 / @ 引用, ⌘P 快速打开, 文件树过滤框).
   * Unlike `search` (which scans file CONTENT), this matches on the relative path. Empty
   * query → the first N files. Ignores node_modules/.git/etc.; bounded and capped.
   *
   * `limit` raises the result cap (default 50, hard ceiling 500) — a popover list wants a
   * short list, a filtered tree wants as much as it can show. Getting exactly `limit`
   * results back means "there may be more".
   */
  findFiles: (query: string, projectId?: string, limit?: number) => Promise<string[]>
  /**
   * 同 `findFiles`,但候选池是**目录**(输入框 `@` 的文件夹源)。
   *
   * ⚠️ 目录表是从文件索引**派生**的(main/fs-core.ts 的 `indexDirs`),于是**空目录不在
   *    里面** —— 下面一条文件都没有的目录搜不到。忽略规则、上限、limit 的钳位都与
   *    `findFiles` 共用同一份。
   */
  findDirs: (query: string, projectId?: string, limit?: number) => Promise<string[]>
  /**
   * `projectId` 绑的那台机器的 home 目录 —— 正文里点开 `~/foo.md` 这类提及前,渲染层得先把
   * `~` 换成真实绝对路径:渲染层自己不认识 home 在哪儿,`isAbsolute` 对 `~` 开头的字符串
   * 恒为 false,换完之后走的就是已有的"绝对路径 = 项目外转义口"那条老路(fs-core.ts
   * 的 `resolveExternalFile`),不需要另开一道闸。
   *
   * ⚠️ `projectId` 不是可省的装饰:项目绑在远端 harness 上时,"这台机器" 指的是 VM,不是 mac
   * (同 `targetFor(pid)` 的分流,见 main/fs-ipc.ts)。远端目前没有对应的 RPC,回空串——
   * 调用方(`expandHomeMention`)拿到空串时原样返回,退回"点了报错"这个没有变得更差的老行为,
   * 而不是拼一条 mac 路径送去 VM 换一句更费解的「越界」。
   */
  homeDir: (projectId?: string) => Promise<string>
  /**
   * ALL of the project's file paths in one shot (⌘P 快速打开).
   *
   * The palette fetches this once when it opens and ranks locally on every keystroke —
   * `findFiles` per keystroke means an IPC round-trip plus (before the index cache) a full
   * tree walk on the main thread, which is what made ⌘P feel laggy next to VSCode. Main
   * caches the walk, so reopening the palette is free unless files were added/removed.
   * Capped at 50,000 paths (the index cap) — same list the ranking in main sees. In a git
   * repo the list is `git ls-files` of the repo plus every nested repo (untracked clones,
   * submodules, repos inside ignored dirs); the outer repo always fits, nested repos are
   * taken in path order until the cap. Ask {@link FsApi.indexStatus} whether it was hit.
   */
  listAllFiles: (projectId?: string) => Promise<string[]>
  /**
   * How the index behind {@link FsApi.listAllFiles} was built — git or tree walk, whether
   * it hit the cap, how many nested repos made it in. `null` = unknown (no project, or a
   * remote node too old to know this op). Call it right after `listAllFiles`: main caches
   * the index for 5s, so both answers come from the same build.
   */
  indexStatus: (projectId?: string) => Promise<FileIndexStatus | null>
  /** Create an empty file or a folder (refuses to overwrite). */
  create: (path: string, isDir: boolean, projectId?: string) => Promise<FsOpResult>
  /** Rename/move within the project (refuses to overwrite). */
  rename: (from: string, to: string, projectId?: string) => Promise<FsOpResult>
  /**
   * Copy a file/folder INTO the folder `toDir` (树右键 复制→粘贴 / 复制副本). A name clash
   * is auto-uniquified (`a.txt` → `a 副本.txt`) — pasting into the same folder IS how you
   * duplicate — so the destination comes back in `path`.
   */
  copy: (from: string, toDir: string, projectId?: string) => Promise<FsCopyResult>
  /** Delete = move to the OS trash (recoverable — never a hard rm). */
  trash: (path: string, projectId?: string) => Promise<FsOpResult>
  /**
   * Show the file in Finder / the OS file manager ('.' = the project folder itself).
   * false = 没显示:盘上没有它、路径越界,或者它在别的机器上。
   */
  reveal: (path: string, projectId?: string) => Promise<boolean>
  /**
   * 交给系统默认应用打开(等于在访达里双击):.html 归浏览器,.png 归预览,文件夹开一个访达
   * 窗口。编辑器那枚内嵌 iframe 不趁手时的出口。
   *
   * 单向、没有回执 —— 打不开(路径越界/系统没有关联应用)这边**看不出来**。
   */
  openInApp: (path: string, projectId?: string) => void
  /** An image file as base64 for the editor preview (null: missing/too big). */
  readImage: (path: string, projectId?: string) => Promise<FsImage | null>
  /**
   * md 文件预览里的远程图(http/https)由主进程代取,回 base64(main/remote-image.ts)。
   * null = 拉不到 / 不是图片 / 超过 10 MB / 超时。**只给 md 文件预览用** —— CSP 不放行远程图,
   * 别的面板没有这条路就一张远程图都显示不了,这是有意的。
   */
  fetchRemoteImage: (url: string) => Promise<FsImage | null>
  /**
   * 一个文件的**预览 URL**(`selena-preview://…`):.html/.pdf 塞给 iframe,音视频塞给
   * `<video>`/`<audio>`;null = 不给预览(这个后缀没有预览这回事 / 越界 / 不存在)。
   * 放行的后缀由 `shared/file-kind` 的 `needsPreviewTicket` 说,和手机端同一张表。
   *
   * 每次开预览都要重新要一次:这个调用同时是**授权**动作 —— 主进程借它把该文件的根目录
   * 登记进协议的白名单,页面里的相对路径(css/图/脚本)才读得到。光凭 URL 猜是打不开的。
   */
  previewUrl: (path: string, projectId?: string) => Promise<string | null>
  /** Start watching ONE project for changes (fires `onChanged`). The id is required —
   *  a watch started as "current" could be unwatched as a different project and leak. */
  watch: (projectId: string) => void
  /** Stop watching that project. */
  unwatch: (projectId: string) => void
  /** Subscribe to file-change notifications; the callback gets the project that changed
   *  so a resident pane can ignore other projects' churn. Returns an unsubscribe fn. */
  onChanged: (callback: (projectId: string) => void) => () => void
}
