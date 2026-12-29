// ─────────────────────────────────────────────────────────────────────────────
// 执行节点的**节点级 RPC** 协议 —— 文件、Git、以及给它俩兜底的裸 fs。  (§8.2 / H7)
// ─────────────────────────────────────────────────────────────────────────────
//
// ★ 为什么和 `/ws` 上那套 ControlMsg/NodeMsg **不是一回事**:那一套的每条消息都以「哪段会话」
//   为前提(runId 是必填),而这里全是**节点级**的一次性问答 —— 「把这个目录列一下」和任何
//   一段对话都没有关系。为它捏一个假 runId 是纯粹的谎,所以这条走隧道上的 HTTP
//   (`POST /rpc`,Bearer 鉴权),和 `/health`、`/ls` 同一层。
//
// ★ 为什么不把 `/ls` 拓宽成通用 fs 接口:`HarnessDirListing` 被刻意收窄成只给子目录名
//   (那三条收窄写在 shared/harness.ts:124-129,是安全设计不是偷懒)。拓宽它等于把那三条
//   收窄悄悄作废。所以新开一条,收窄的那条原样留着。
//
// ── 三条硬约束 ────────────────────────────────────────────────────────────────
//  1. **根由节点自己判,控制面不抄一份规矩**。`root` / `cwd` / `path` 全部按
//     `SELENA_NODE_CWD_ROOT` 判(harness/node/root-guard.ts 的 isWithinRoot)—— 抄了就会漂,
//     根是远端 shell 展开的,mac 侧的副本随时可能是旧的。
//     ⚠️ 唯一一组落在沙箱根**之外**的是只读的 `ext.*`(见下面那一段)。它多出来的面同样是
//     **节点自己声明**的(`extReadRoots`),不是入参撑开的 —— 这一条纪律没有例外。
//  2. **读有上限**。远端文件经隧道回控制面,没上限就是拿一个 200MB 的 log 把界面卡死。
//     上限沿用 shared/fs.ts 的 `READ_CAP`(那个数还要被界面上的提示文案说出口)。
//  3. **回包一律 UNTRUSTED**。控制面收到后只校形状,形状不对返回 null,**不补默认值** ——
//     补出来的空 `hits`/`entries` 会被界面当真画出来,而「读不到」和「这儿是空的」在屏幕上
//     长得一模一样。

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
} from '../shared/fs'
import type { GitSequencer } from '../shared/git-state'
// 版本检测那三个回包形状定义在 shared(渲染层要画它们,而 shared 不许反向依赖 main ——
// 同 `RemoteFsFailure` 当初挪过去的理由)。这里原样转发,既有的
// `import type { NodeVersions } from './harness-fs'` 一个字都不用改。
import type { NodeSdkInstall, NodeSdkLatest, NodeVersions } from '../shared/harness-version'
export type { NodeSdkInstall, NodeSdkLatest, NodeVersions } from '../shared/harness-version'
import type { EngineUsageDay, EngineUsageReading, ForkResult, ModelChoice, RewindPreview, TranscriptItem } from '../shared/agent'
import type { EngineInstall, NodeEngineStatus } from '../shared/engine-detect'
import type { HarnessRuntime } from '../shared/harness'
import type { UsageDigest } from '../shared/usage-detail'
import type { NotesState } from '../shared/notes'
import type {
  LspDefinitionResult,
  LspDiagnostic,
  LspHoverResult,
  LspInstallState,
  LspInstanceStatus,
  LspToolchain,
  LspPlatform,
  LspRuntime,
  LspRuntimeTrouble,
  LspPrepareRenameResult,
  LspReferencesResult,
  LspRenameResult,
  LspResolvedFrom,
  LspServerSpec,
  LspSymbolsResult
} from '../shared/lsp'

/** 节点侧一个项目根的「有没有动过」计数(见 NodeRpcResults['fs.poll'])。 */
export interface NodeFsTick {
  /** 工作区改动的累计次数(单调递增)。 */
  fs: number
  /** `.git` 里改动的累计次数(单调递增)。 */
  git: number
  /** 节点侧能不能真的监视这棵树。false ⇒ 控制面别再轮询,老实告诉人「要手点 ↻」。 */
  watching: boolean
}

/** `raw.stat` 的回包。`executable` 是给 git 钩子探测用的(hasHook 要的就是这一位)。 */
export interface NodeRawStat {
  exists: boolean
  file: boolean
  dir: boolean
  size: number
  mtimeMs: number
  executable: boolean
}

/**
 * 一段**已存在**会话在引擎上的原始形状 —— SDK `listSessions()` / `getSessionInfo()` 里我们真用到的四格。
 *
 * ⚠️ 刻意**不含** Selena 自己那两层覆盖(用户重命名 `session-titles`、标签 `session-tags`):
 *    它们存在**控制面**的 sidecar 里,和会话跑在哪台机器上没有一点关系。让节点也报一份的话,
 *    「这段会话叫什么」就有了两个来源,而两边分叉的表现是"改了名字,过一会儿又变回去了"。
 * ⚠️ `summary` 的语义直接照抄 SDK:CLI 还没生成 ai-title 时它**回落成 firstPrompt**。所以
 *    「有没有真标题」的判据是 `summary !== firstPrompt`,不是 `summary` 非空 —— 两个字段都得回。
 */
export interface NodeSessionRow {
  sessionId: string
  /** epoch ms —— SDK 的 `lastModified`(那份 jsonl 的 mtime)。 */
  lastModified: number
  summary?: string
  firstPrompt?: string
}

/**
 * 「这个项目下最近动过的那些会话」里的一行 —— 只有 id 和 mtime。
 *
 * ⚠️ 刻意**不复用** `NodeSessionRow`:那一条要 parse 出 summary/firstPrompt(SDK 的
 *    `listSessions` 会把每份 jsonl 读一遍),而这里的调用方(episodic 建索引、秘书日扫)
 *    只需要「哪些动过、什么时候」——「动过没」的判据就是 mtime,一次 statSync 就够。
 *    一天几百份 jsonl,两者差的是"数文件"和"读几百 MB"。
 */
export interface NodeRecentSession {
  sessionId: string
  /** epoch ms —— 那份 jsonl 的 mtime。 */
  mtimeMs: number
}

/**
 * 一份会话 jsonl 的用量摘要 + 它在**那台机器上**的身份(见 `NodeRpcResults['usage.scan']`)。
 *
 * ⚠️ `path` 只被控制面当**缓存键**用(`<机器键>:<path>`),不解释、不拼接、不拿去读文件 ——
 *    它是远端那台机器的路径,在 mac 上没有意义。
 * ⚠️ `digest === null` 是**正常情形**,意思是「你请求里 `known` 报的 mtime/size 和我这儿一致,
 *    我没重扫」。控制面据此原样留用缓存里那份;它**不是**「读不到」(那是 `ok:false`)。
 */
export interface NodeUsageFile {
  path: string
  mtimeMs: number
  size: number
  digest: UsageDigest | null
}

/**
 * `usage.scan` / `usage.scanCodex` / `usage.scanCursor` 的整个回包。
 *
 * 为什么不直接回数组:节点侧有一道文件数上限(它也得挡 `sinceMs=0` 这种 UNTRUSTED 的请求),
 * 而「超上限没扫的那些」必须让控制面知道 —— 用量面板上「这周花了 X」和「这周**至少**花了 X」
 * 是两个不同的结论,静默截断就是把后者说成前者。
 */
export interface NodeUsageScan {
  files: NodeUsageFile[]
  /** 落在窗口内、但超过节点那道上限**没扫**的份数。 */
  dropped: number
  /**
   * 想扫但读不了的份数(权限、扫的时候正好被删)。
   *
   * 这些文件**不出现在 `files` 里** —— 报一条 `digest:null` 会被控制面理解成「你缓存里那份
   * 还新鲜」,而它缓存里可能什么都没有,于是那一份的账凭空消失。所以这里只报个数,由控制面
   * 并进它自己的 `unreadableFiles`。
   */
  unreadable: number
}

/**
 * 在节点上跑完一条 git 的结果 —— **和本机 `GitRun` 同形状的那部分**。
 *
 * 刻意不包含 `ok` / `ms` / `argv`:那三样由控制面的 `git-run.ts` 自己合成(它本来就在合成),
 * 让节点也报一份的话,两边对「什么算成功」的判断就有了两个来源。
 */
export interface NodeGitRun {
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
  timedOut: boolean
  bufferOverflow: boolean
}

/**
 * 一条节点 RPC 怎么发 —— 目前只有一位:**允不允许为了它把一台睡着的引擎叫起来**。
 *
 * ── 为什么需要这一位 ────────────────────────────────────────────────────────────
 * 控制面对节点的读分两类,而它们对「引擎没连着」的正确反应**相反**:
 *  · **人正盯着的那一次**(桌面点开某个远程项目的历史、浏览它的目录、打开一段正文)——
 *    该把节点叫起来,十几秒也认,那是他要的东西。
 *  · **枚举 / 装饰 / 后台扫描**(手机端列全部对话、项目下拉里的段数、标题轮询、episodic
 *    每轮扫一遍)—— 这些是**顺手**问的,一台睡着的引擎在这里只该贡献一句「这台没连着」,
 *    绝不该让人等。它们的共同点是**按项目扇出**:代价要乘以项目数。
 *
 * 少了这一位的真实后果(2026-08-26 用户实测):PWA 里翻历史会话一片空白 + 「等超时了」——
 * `chat.list` 在手机端只有 10 秒预算,而它在两个绑到离线引擎的项目上串着白等了 23 秒。
 * 那 12 秒一次的账是 `pollHealth` 的(24×500ms),见 colima-node 的 `downUntil`。
 */
export interface RemoteRpcOpts {
  /**
   * 只在**已经连着**时发这一条;没连着立刻当「读不到」(不去起隧道、不等 health)。
   *
   * ⚠️ 它**不是**降级开关:回来的仍然是「读不到那台引擎」这个明确答案,调用方照旧要把它
   *    说给人听。省掉的只是那 12 秒,不是那句话。
   */
  ifLive?: boolean
}

/**
 * 节点那条 `GET /file`(§3.5(B):预览字节)在**每一个**响应上都带的标记头,值恒为 '1'。
 *
 * ★ 它是控制面分辨这两件事的**唯一**依据:
 *     404 带它   → 新节点,文件真的不在(或越界);
 *     404 不带它 → 老节点,它压根没有 `/file` 这条路,落到了 entry.ts 末尾那个兜底 404。
 *   合并之后用户看到的会是「文件不存在」,而真相是「去 harness 面板重启一下引擎」——
 *   一句指错方向的提示比没有提示更贵。
 *
 * ★ 住在 shared 而不是 `node/file-route.ts`:那边的 import 链一路挂到 ws / headless-driver,
 *   主进程为了一个字符串常量把整条链拖进来不值当(同 `colima-manifest.ts` 独立成文件那条)。
 *   和 `remote-fs.ts` 的 `UNKNOWN_OP_PREFIX` 同理:认出旧节点只能靠"旧节点当年**发过/没发过**
 *   什么",因为病人是过去的自己 —— 所以这枚头的名字和值只许追加意义,不许改。
 */
export const FILE_ROUTE_MARK = 'x-selena-file'

/**
 * 一条节点 RPC 请求。
 *
 * `fs.*` 的 `root` 是**项目根在节点上的绝对路径**,`path`/`from`/`to` 是相对它的(和渲染层
 * 一直在用的形状一致);`raw.*` 与 `git.*` 收绝对路径,因为它们服务的是 git 内部那些本来就
 * 拿绝对路径说事的地方(gitdir、rebase-todo、sequence editor)。
 */
export type NodeRpcRequest =
  // ── 项目文件(fs-core 的那一套,在节点上跑)────────────────────────────────────
  | { op: 'fs.list'; root: string; path: string }
  | { op: 'fs.read'; root: string; path: string }
  | { op: 'fs.write'; root: string; path: string; content: string; expectMtime: number }
  | { op: 'fs.create'; root: string; path: string; isDir: boolean }
  | { op: 'fs.rename'; root: string; from: string; to: string }
  | { op: 'fs.copy'; root: string; from: string; toDir: string }
  | { op: 'fs.trash'; root: string; path: string }
  | { op: 'fs.search'; root: string; query: string; flags: SearchFlags }
  | { op: 'fs.image'; root: string; path: string }
  | { op: 'fs.findFiles'; root: string; query: string; limit: number }
  | { op: 'fs.findDirs'; root: string; query: string; limit: number }
  | { op: 'fs.listAll'; root: string }
  | { op: 'fs.indexStatus'; root: string }
  // ── 改动通知(节点侧 watcher + 控制面轮询;见 NodeFsTick)────────────────────────
  | { op: 'fs.watch'; root: string }
  | { op: 'fs.poll'; root: string }
  | { op: 'fs.unwatch'; root: string }
  // ── Git(控制面 git-run.ts 的 runOnce 分流到这里)──────────────────────────────
  | {
      op: 'git.run'
      cwd: string
      argv: string[]
      stdin?: string
      /** 额外 env(只覆盖,不替换节点自己的 PATH/HOME)。 */
      env?: Record<string, string>
      timeoutMs: number
      maxBuffer: number
    }
  /**
   * 「仓库正停在哪一种做了一半的状态里」整帧。
   *
   * ⚠️ 这条**不是** `raw.read` 的语法糖:`readSequencer` 本机要摸十来个文件,拆成十来个
   * RPC 的话每次 fs tick 都要过十来趟隧道。让节点 import 同一份 `git-sequencer.ts` 在 VM
   * 里跑完再回整帧,一次往返。
   */
  | { op: 'git.sequencer'; gitDir: string }
  // ── 会话历史(历史侧栏 / 手机端的「聊过几段」;见 NodeSessionRow)────────────────────
  //
  // ⚠️ 这三条为什么必须存在:一段会话的 JSONL 落在**跑它的那台机器**的 `~/.claude/projects/`
  //    下。控制面拿 SDK 在 mac 上读,读的是 mac 的那棵树 —— 对远程项目它一条都读不到,而
  //    `listProjectSessions` 的 catch 会**如实地**回 `[]`,于是界面说「这个项目还没聊过」。
  //    这是这套东西里最坏的一类失效:没有任何报错,而 231 段会话就在 VM 里躺着。
  // ⚠️ `count` 不做成 `list().length`:count 要的是**全量**(手机下拉里那个「231 段」),
  //    而 list 带 limit。两者在节点侧走的也是两条路(count 只 readdir 数文件,不 parse)。
  | { op: 'sessions.list'; cwd: string; limit: number }
  | { op: 'sessions.info'; cwd: string; sessionId: string }
  | { op: 'sessions.count'; cwd: string }
  /**
   * 一段历史会话的**正文**(点开侧栏那条、手机端「继续」要看到的东西)。
   *
   * ⚠️ 回的是已经 parse 好的 `TranscriptItem[]`,**不是** jsonl 原文。选这个而不是「把 raw
   *    传回来控制面再 parse」的理由是量级:原文里每条工具输出都是完整的(读一次 500KB 的
   *    文件就是 500KB 进 payload),而 `TranscriptItem.output` 在节点侧就已经被
   *    `MAX_OUTPUT=4000` 截过 —— 实测差一个数量级。代价是 remote-fs 得写这个联合的 coerce。
   * ⚠️ 节点侧 parse 时**不注入 saveImage**(那是 Electron 的边车图库),所以远程历史里的图
   *    退回「🖼 ×N」占位。这是一个看得见的降级,而不是静默少几轮对话。
   * ⚠️ 这条在 `NULLABLE` 里:`ok + null` = 那台机器上确实没有这个 id(照本机 `[]` 的语义),
   *    `!ok` = 读不到那台引擎。界面上是两句不同的话。
   */
  | { op: 'sessions.transcript'; cwd: string; sessionId: string }
  /** 删掉一段历史会话的 jsonl。`{ok:false}` = 那台机器上没这个文件(或删不动)。 */
  | { op: 'sessions.delete'; cwd: string; sessionId: string }
  /**
   * 分叉一段**没在跑的**会话(历史侧栏 / 历史标签上那个 ✎「改写重发」)。2026-08-26 新增,
   * 设计文档 §3.2。
   *
   * ⚠️ 为什么这条必须是 RPC、而不是复用 ws 上那条 `fork` 控制消息:ws 那条以「哪段会话在跑」
   *    为前提(它打到 `session.fork()`)。历史标签手上**没有会话对象** —— 从历史里点开、还没
   *    在里面发过话的标签,`sessions.get(tabId)` 是空的。控制面本机对这种处境的答案是
   *    `agent.ts:forkResumed`(不起进程,直接 `forkSession`),这条 op 就是它在节点侧的对位。
   * ⚠️ 为什么不能让控制面自己 `forkSession`:那份 JSONL 在**这台节点**的
   *    `~/.claude/projects/<slug>/` 里,而 `forkSession` 按 `dir` 算 slug、读本机盘。
   *    在 mac 上对着一条 VM 路径调它,得到的是"没有这段会话" —— 一句假话。
   * ⚠️ `cwd` 是**节点上**的项目路径(和其余 `sessions.*` 一样)。控制面那边别顺手传 mac 路径。
   */
  | { op: 'sessions.fork'; cwd: string; sessionId: string; upToMessageId: string; title?: string; before?: true }
  /**
   * 回退一段**没在跑的**会话的项目文件(历史标签上那个 ↩ / 它的预览卡)。2026-08-27 新增,
   * 设计文档 §3.3。
   *
   * 存在的理由和 `sessions.fork` 同构(ws 上那条 `rewind` 控制消息以「哪段会话在跑」为前提,
   * 历史标签手上没有会话对象),但这条**更不能在控制面做**:除了那份 jsonl 在节点上,
   * **要被还原的工作区文件也在节点上**。
   *
   * ⚠️⚠️ **`dryRun` 必须由控制面原样带过来,节点侧不许有默认值。** 预览和真回退共用这一条 op,
   *      漏一个布尔的下场是"用户点了预览、VM 上的文件已经被改了" —— 而界面上没有任何区别。
   *      节点侧收到非布尔一律判废(`bad`),不猜成 false。
   * ⚠️ 回的是 `RewindPreview`(**两支同一个形状**):真回退那一支也回文件清单和行数,由控制面
   *    自己收窄成 `{ok, filesChanged: n}`。同一个形状省掉"两侧各猜一遍"。
   * ⚠️ 这条 op **慢**(mac 实测 7.7–8.4s,VM 更慢,大头在算 diff)—— 它是 `remote-client` 那边
   *    `call` 要按消息类型给超时的由来。
   */
  | { op: 'sessions.rewind'; cwd: string; sessionId: string; userMessageId: string; dryRun: boolean }
  /**
   * 若干段会话各自的 mtime(手机端列表那一行时间)。
   *
   * 回 `Record<string,number>` 而不是 `Map`:Map 过不了 JSON。控制面收到后转回 Map,
   * 保持 `sessionMtimes` 的既有签名。读不到的 id **不出现在结果里**(别编一个时间)。
   */
  | { op: 'sessions.mtimes'; cwd: string; ids: string[] }
  /**
   * 这个项目下 `sinceMs` 之后动过的会话(**新的在前**)—— episodic 建索引 / 秘书日扫要的。
   *
   * ⚠️ 为什么按 **cwd** 而不是「把这台节点的整棵 projects 树报上来」:后者听着更省往返,但它
   *    会把**没有登记成 Selena 项目**的目录也一起报出来(VM 里手工 claude 过的路径),于是
   *    索引里会出现界面上根本点不开的会话。控制面手上有 `listProjects()`,按项目问是它已经
   *    知道的事;而"这台机器上还有什么"不是它该猜的。
   * ⚠️ 只回 id + mtime,不 parse。正文按需再走 `sessions.transcript` —— 一天动过几百份的话,
   *    这一条是 readdir + stat,那一条才是真读。
   */
  | { op: 'sessions.recent'; cwd: string; sinceMs: number }
  /**
   * 这个项目下每份会话日志的**用量摘要**(近 7 天那张账单)。
   *
   * ⚠️ 为什么在节点侧算、只回摘要:那些 jsonl 加起来是几百 MB(本机实测 742 份 / 291 MB),
   *    而摘要一份几百字节。把原文拉回控制面只为了算几个合计,是为一次面板刷新付几十秒的
   *    隧道时间(同 `sessions.transcript` 那条取舍,只是这里的比例更极端)。跑的是和本机
   *    **同一份** `main/usage-scan.ts:scanTranscript`。
   * ⚠️ `known` 是控制面缓存的「我已经有这些了」:路径 → `"<mtimeMs>:<size>"`。对得上的那些
   *    节点回 `digest:null`(省掉重扫),对不上或没报的才真扫。会话文件只追加,所以历史那批
   *    每次都命中,真扫的只有今天在写的那几份。
   */
  | { op: 'usage.scan'; cwd: string; sinceMs: number; known: Record<string, string> }
  /**
   * 这台机器上 **Codex** 的用量摘要,`known` 和回包的形状都同 `usage.scan`。
   *
   * 没有 `cwd`:Codex 的日志按日期放,不分项目,所以一台机器问一次;每份摘要自己带着启动目录(`digest.cwd`),
   * 归到哪个项目由控制面定。节点只报启动目录在沙箱根之内的。
   * ⚠️ 必须是一个**新的 op 名**,不能给 `usage.scan` 加一格「要哪个引擎的」:旧节点不认识那一格,会照旧
   *    回 Claude Code 的日志,于是这些钱被记到 Codex 头上。新名字在旧节点上是「不认识的 op」,控制面看得出来。
   */
  | { op: 'usage.scanCodex'; sinceMs: number; known: Record<string, string> }
  /** 同 `usage.scanCodex`,这台机器上 **Cursor** 的那份(日志是 Selena 自己记的)。 */
  | { op: 'usage.scanCursor'; sinceMs: number; known: Record<string, string> }
  // ── 裸 fs:补 git 那些**绕过 run()** 直接摸盘的地方(gitdir 探测 / rebase-todo / 钩子)──
  | { op: 'raw.read'; path: string }
  | { op: 'raw.write'; path: string; content: string; mode?: number }
  | { op: 'raw.unlink'; path: string }
  | { op: 'raw.readdir'; path: string }
  | { op: 'raw.stat'; path: string }
  | { op: 'raw.mkdtemp'; prefix: string }
  // ── ext:沙箱根**之外**的只读访问 ────────────────────────────────────────────
  //
  // 服务的是 harness 自己按项目写的那批文件 —— 会话记录、计划、**记忆** —— 它们住在节点
  // 用户的 `~/.claude/` 下,而沙箱根是 `$HOME/selena-node/work`。原来的后果是一句很贵的
  // 误导:文件好端端躺在 VM 里,Selena 说「这个路径在本项目里不存在」。
  //
  // ⚠️ 三件事让这组 op **不是**「把沙箱根放宽了」:
  //   ① 只读。`ext.write` 这种东西压根不存在,不靠纪律维持(同 verify-ipc 的结构性只读);
  //   ② 根由**节点自己**现算(`extReadRoots`,rpc.ts),控制面报什么路径都改不了这组根;
  //   ③ `relInRoot` / `absWithin` / `rootWithin` 一个字没动 —— `fs.*` 和 `raw.*` 的面没变。
  | { op: 'ext.list'; path: string }
  | { op: 'ext.read'; path: string }
  | { op: 'ext.image'; path: string }
  /**
   * 「你那组只读根到底是哪几个」—— 节点把 `extReadRoots` 原样说出来。**无入参**。
   *
   * ⚠️ 为什么控制面非问不可:它要回答「这条绝对路径归哪台机器读」,而今天的判据只有
   *    **项目根前缀**(`projects.ts:remoteTargetForPath`)。节点上项目根**之外**那些路径
   *    (`~/.claude/…`、`<tmpdir>/claude-<uid>/…/tasks/*.output`)不是任何项目根的前缀,于是
   *    判成"本机",然后在这台 mac 上 realpath 一抛 —— 手机上得到的是「多半是刚才被删掉或
   *    改名了」,而文件好端端在节点上。这条 op 就是把那个判据补完整。
   *
   * ⚠️ 这**不是**把面撑开:根仍然是节点自己算的,控制面只是**读**了一遍它早就在用的那组根。
   *    真正的读取照走 `ext.read`,那边一个字没松。
   *
   * ⚠️ 老节点不认这条 op(回「不认识的 op」)⇒ 控制面退回今天的行为,不许因此报错。
   */
  | { op: 'ext.roots' }
  /**
   * 这个项目的**记忆目录**在节点上的哪儿(`<harness 家目录>/projects/<slug>/memory`)。
   *
   * ⚠️ 为什么必须问节点,不能控制面自己算:那条路径里有节点用户的 home(VM 里是
   *    `/home/<vm 用户>/.claude`),而控制面只知道项目目录。硬编一个 `/home/<猜的>` 是
   *    「算对了九次、第十次指到别人家目录」那类错 —— 而且它读不到东西时的表现是「空清单」,
   *    和「真的还没记过」一模一样。
   *
   * 回的是**路径,不是内容**:内容照走 `ext.list` / `ext.read`(同一组闸,一处收口)。
   */
  | { op: 'notes.dir'; cwd: string }
  // ── lsp:语言服务(§12)──────────────────────────────────────────────────────
  //
  // ⚠️ **报的是 `gates`,不是 argv,也不是"已经筛好的 server 列表"。** 命令由节点自己
  //    查 catalog 解析 —— 开 argv 这个口,节点就成了任意命令执行端点(§12.5 否掉
  //    「瘦节点」方案的那条理由)。
  //
  // ⚠️ `gates` 里**没提到**的 server 在节点侧按 `'unset'` 办(回一条 `needs-opt-in`),
  //    于是 VM 项目第一次按 ⌥. 弹的是「这个项目的 typescript 要不要开」,和本机档
  //    完全同一条路。不用为远程项目另写一套 opt-in。
  //
  // ⚠️ `text` 是**编辑器里那份 buffer**(可能是脏的),不是节点磁盘上那份。这正是
  //    LSP 要它的原因 —— 没保存的改动也要能跳。
  //
  // ⚠️ `extraIds` 是「用户在设置页加过哪些语言」那串 **id**(§3.2 扩容)。为什么非带不可:
  //    那份名单记在控制面的 `userData/lsp/servers.json`,节点读的是自己的 `~/.selena-lsp`,
  //    看不见。不带的话,用户加了 Kotlin,在 VM 项目里按 ⌥. 收到的是「这个后缀没有条目」。
  //
  // ⚠️⚠️ **带的只能是 id,不能是 spec。** 节点拿 id 去查**它自己编译进去的那张表**
  //    (`lsp/known.ts`),认不出就安静跳过。整条 spec 过线的那一刻,`command.argv`
  //    就成了控制面说了算的东西 —— 和报 argv、报包名是同一条红线。
  | {
      op: 'lsp.definition' | 'lsp.references' | 'lsp.hover'
      root: string
      path: string
      line: number
      column: number
      text: string
      gates: Record<string, 'on' | 'off'>
      includeDeclaration?: boolean
      extraIds?: string[]
    }
  | {
      op: 'lsp.symbols'
      root: string
      path: string
      text: string
      gates: Record<string, 'on' | 'off'>
      extraIds?: string[]
    }
  /**
   * 改名那两条(⌥⇧R)。闸、`gates`、`text`、`extraIds` 的规矩和上面三条**一模一样**。
   *
   * ⚠️ **这两条也一个字节都不写。** `lsp.rename` 回的是一份改动清单,落盘仍然走已有的
   *    `fs.write`(带 `expectMtime` 冲突检测)。在这儿开第二条写路的后果有两个:
   *    开着的脏 buffer 会被磁盘那份盖掉(而偏移量是按脏 buffer 算的,改的是错位置),
   *    以及「她同时改了这个文件」这种冲突有一半时候检测不到。
   *
   * ⚠️ `newName` **不在节点上验合法性**,只验非空。合法标识符是每种语言各自的事
   *    (Rust 的 `r#match`、Scala 的反引号),写一套"通用规则"会把合法的改名拒掉,
   *    而那条拒绝在屏幕上长得像「引擎拒绝了这趟请求」—— 一句让人去查隧道的假话。
   */
  | {
      op: 'lsp.prepareRename'
      root: string
      path: string
      line: number
      column: number
      text: string
      gates: Record<string, 'on' | 'off'>
      extraIds?: string[]
    }
  | {
      op: 'lsp.rename'
      root: string
      path: string
      line: number
      column: number
      text: string
      newName: string
      gates: Record<string, 'on' | 'off'>
      extraIds?: string[]
    }
  /**
   * 诊断的推送路在远程档上的三条 op(§17.4)。
   *
   * ⚠️ **为什么是轮询而不是推送**:`/rpc` 是严格的一问一答,没有长连接。给诊断单开一条
   *    WebSocket 被否掉了,理由不是实现难,是多一条进节点的通道就多一个要守的鉴权面,
   *    而现在只有一个 Bearer 令牌 —— 为"快一秒"开这个口性价比是反的。
   *    代价要说在明处:远程档最坏是**节流 800ms + 轮询 1200ms ≈ 2s** 才见红线。
   *
   * ⚠️ `docSync` **一条顶 didOpen + didChange 两件事**。控制面那三条 IPC 是本机函数调用,
   *    丢一条只可能是写错了;这一条要跨隧道,丢包是正常的物理事实。分成两条的话,丢掉的
   *    那条 open 会让后面每一条 change 都被安静丢弃 —— 这个文件从此没有诊断,一句话不说。
   */
  | {
      op: 'lsp.docSync'
      root: string
      path: string
      /** 编辑器里此刻那份(可能是脏的)。全量,不是增量。 */
      text: string
      /** **渲染层编的号**,一路透传到这儿,节点不重编(§17.2)。 */
      version: number
      gates: Record<string, 'on' | 'off'>
      extraIds?: string[]
    }
  /** 关掉一份 buffer。不碰文件系统 —— `path` 在这儿是表的键,不是要去解析的路径。 */
  | { op: 'lsp.docClose'; root: string; path: string }
  /**
   * 「变了没有」。`since` 和节点手上的 `rev` 一样 ⇒ 回 `items: null`,一个诊断都不传
   * (照抄 `fs.poll` 的"天然合并、零风暴")。
   *
   * ⚠️ 这条**同时是租约的续期动作**(节点侧 30s 没人问就把那组 buffer 关掉)。所以控制面
   *    不许"没变化就少问几拍" —— 稳态恰恰是一直没变化。
   */
  | { op: 'lsp.diagnostics'; root: string; since?: number }
  | { op: 'lsp.status'; root: string; extraIds?: string[] }
  /** `serverId` 缺席 = 全收(关了项目总开关 / 关了全局)。这条不碰文件,所以没有路径闸。 */
  | { op: 'lsp.dispose'; serverId?: string }
  /**
   * 在**那台机器上**装一个 server(§4 + §12.3 ①)。
   *
   * ⚠️ 报的是 `serverId`,**不是包名、不是 URL、不是 argv**。条目由节点自己查 catalog
   *    三层合并出来 —— 开了包名这个口,一条 RPC 就能让 VM 去 npm 上装任意东西,
   *    而鉴权只有一个 Bearer 令牌。这和 `lsp.definition` 不报 argv 是同一条红线。
   *
   * ⚠️ **立刻返回**,不等装完。npm 实测 ~21s(慢网络上几分钟),而 `/rpc` 是一问一答、
   *    没有推送通道 —— 阻塞那么久的话,一次隧道抖动就会让控制面以为失败,用户再点一次,
   *    两个 `npm i` 并发写同一个 node_modules 写出随机损坏的产物。进度靠 `lsp.installStatus`
   *    轮询。
   *
   * `root` 是为了读项目层的 `.selena/lsp.json` —— 设置页那一行画的是三层合并后的条目,
   * 点安装装的必须是同一条。
   */
  | { op: 'lsp.install'; root: string; serverId: string; extraIds?: string[] }
  /** 轮询上面那条。null = 那台机器上没有这个任务的记录(节点重启过)。没有路径闸。 */
  | { op: 'lsp.installStatus'; serverId: string }
  /**
   * 这台节点上 SDK / CLI 的真实版本。不碰文件,所以没有路径闸;也不带任何入参 ——
   * 问的是「你是什么版本」,控制面没有任何东西可以报给它。
   */
  | { op: 'node.versions' }
  /**
   * 这台节点**能从它自己的 registry 装到**的最新 SDK 版本。同样没有路径闸、没有入参。
   *
   * ⚠️ 和上一条分开是刻意的:上一条读本地文件(毫秒),这一条要出网(实测 1.1~1.9s,
   *    网差时更久)。合成一条的话,每次想看一眼版本都得等一趟网络。
   */
  | { op: 'node.sdkLatest' }
  /**
   * 把这台节点的 SDK 装到 `version`。**立刻回**,真正的 npm 在后台跑(同 `lsp.install`:
   * `/rpc` 是一问一答,阻塞几十秒的话一次隧道抖动就会被读成失败,用户再点一次 ⇒
   * 两个 npm 并发写同一棵 node_modules)。进度走下面那条轮询。
   *
   * ⚠️⚠️ `version` 是**不可信输入**,节点侧必须按严格三段数字校验后才敢拼进命令。
   *      `npm install <包名>@<spec>` 里的 spec 不止是版本号 —— 它可以是 tarball URL、
   *      git 仓库、`file:` 路径。包名是我们写死的,但 spec 这一半一旦放行任意串,
   *      一条 RPC 就能让节点去装任意代码。见 node/sdk-install.ts 的 `isExactVersion`。
   *      (同 `lsp.install` 只收 serverId 不收包名/argv,是同一条守则。)
   */
  | { op: 'node.sdkInstall'; version: string }
  /**
   * 轮询上面那条。没有入参:一台节点上这件事同时**只有一个** —— 不像 lsp 那样按 serverId
   * 分,所以也不需要 id。`null` = 这台机器上没有记录(节点重启过,或压根没起过)。
   */
  | { op: 'node.sdkInstallStatus' }
  /**
   * 外部引擎(Codex)在那台机器上:装没装、登没登录、登录命令是什么、有没有在装。
   * `engine.*` 都只报引擎名:二进制路径、包名、命令行由节点自己定。
   */
  | { op: 'engine.status'; runtime: HarnessRuntime }
  /** 装(或升到)最新版。立刻回,进度看上一条的 `install`。 */
  | { op: 'engine.install'; runtime: HarnessRuntime }
  /** 那台机器上引擎自己的登录还剩多少额度。 */
  | { op: 'engine.usage'; runtime: HarnessRuntime }
  | { op: 'engine.usageDays'; runtime: HarnessRuntime }
  /** 那台机器上引擎自己的登录能选哪些模型(会为此把引擎起起来)。 */
  | { op: 'engine.models'; runtime: HarnessRuntime }

/** op → 回包类型。`remoteRpc` 拿它把返回值钉死,免得两侧各猜一遍形状。 */
export interface NodeRpcResults {
  'fs.list': FsEntry[]
  'fs.read': FsReadResult | null
  'fs.write': FsWriteResult
  'fs.create': FsOpResult
  'fs.rename': FsOpResult
  'fs.copy': FsCopyResult
  'fs.trash': FsOpResult
  'fs.search': SearchResult
  'fs.image': FsImage | null
  'fs.findFiles': string[]
  'fs.findDirs': string[]
  'fs.listAll': string[]
  'fs.indexStatus': FileIndexStatus
  'fs.watch': NodeFsTick
  'fs.poll': NodeFsTick
  'fs.unwatch': { ok: boolean }
  'git.run': NodeGitRun
  'git.sequencer': GitSequencer
  'sessions.list': NodeSessionRow[]
  'sessions.info': NodeSessionRow | null
  'sessions.count': number
  'sessions.transcript': TranscriptItem[] | null
  'sessions.delete': { ok: boolean }
  // 和本机 `forkResumed` 回的是**同一个** `ForkResult`,所以控制面那边不用再翻一次形状。
  'sessions.fork': ForkResult
  // 同理:和本机 `rewindResumed` 回的是**同一个** `RewindPreview`(真回退那一支也回清单+行数)。
  'sessions.rewind': RewindPreview
  'sessions.mtimes': Record<string, number>
  'sessions.recent': NodeRecentSession[]
  'usage.scan': NodeUsageScan
  'usage.scanCodex': NodeUsageScan
  'usage.scanCursor': NodeUsageScan
  'raw.read': string | null
  'raw.write': { ok: boolean }
  'raw.unlink': { ok: boolean }
  'raw.readdir': string[] | null
  'raw.stat': NodeRawStat
  'raw.mkdtemp': string | null
  'ext.list': FsEntry[]
  'ext.read': FsReadResult | null
  'ext.image': FsImage | null
  /** 节点声明的那组只读根,**realpath 过的绝对路径**。空数组不是合法答案(至少有沙箱根)。 */
  'ext.roots': string[]
  'notes.dir': NotesState
  'lsp.definition': LspDefinitionResult
  'lsp.references': LspReferencesResult
  'lsp.symbols': LspSymbolsResult
  'lsp.hover': LspHoverResult
  'lsp.prepareRename': LspPrepareRenameResult
  /** ⚠️ 一份**还没落盘的改动清单**。落盘在控制面(见这条 op 的请求类型注释)。 */
  'lsp.rename': LspRenameResult
  /**
   * ⚠️ 只有**这台机器上的事实**(条目表、找没找到可执行文件、跑着几个、内存)。
   *    开关那几档是控制面的真相,不跨线回传 —— 回传一份等于让同一件事有两个出处。
   */
  /**
   * ⚠️ `synced: false` **不是失败**:要么这个后缀在那台机器上没有条目(带 `noSpec`),
   *    要么……没有别的要么。分开报是为了 c2-3 那个常驻指示 —— 它要分清"代码没问题"和
   *    "这个文件压根没有语言服务",而那两件事在屏幕上长得一模一样。
   */
  'lsp.docSync': { synced: boolean; noSpec?: string }
  'lsp.docClose': { closed: boolean }
  /**
   * `items: null` = 「和你手上那个 `rev` 一样,没变化」,**不是**「没有诊断」。
   * 这两件事混掉的表现是:每 1.2s 把全屏红线清一次再画回来。
   */
  'lsp.diagnostics': NodeLspDiagnostics
  'lsp.status': NodeLspStatus
  'lsp.dispose': { disposed: boolean }
  /**
   * 两条装的 op 回的是**同一个形状**,所以 coerce 只有一份。差别只在 `null`:
   * 起那条闸没过就走 `bad(...)`(不是 null);轮询那条的 `null` 是**合法答案** ——
   * 「那台机器上没有这个任务的记录」,和「失败了」是两句话。
   */
  'lsp.install': LspInstallState
  'lsp.installStatus': LspInstallState | null
  'node.versions': NodeVersions
  'node.sdkLatest': NodeSdkLatest
  'node.sdkInstall': NodeSdkInstall
  /** `null` 是**合法回包** —— 「没有这个任务的记录」和「装失败了」是两句话。 */
  'node.sdkInstallStatus': NodeSdkInstall | null
  /** `null` = 这台节点不认识这个引擎。 */
  'engine.status': NodeEngineStatus | null
  'engine.install': EngineInstall | null
  /** `null` = 引擎还没起过,此刻不知道。 */
  'engine.usage': NodeEngineUsage | null
  'engine.usageDays': EngineUsageDay[] | null
  'engine.models': ModelChoice[]
}

/** 引擎自己那份登录的额度。字段含义同 `EngineUsageReading`(是哪个账号的由控制面补)。 */
export type NodeEngineUsage = Omit<EngineUsageReading, 'account'>

/**
 * {@link NodeRpcResults} 里 `lsp.diagnostics` 那条。
 *
 * ⚠️ `items` 是**全量快照**(那个 root 下此刻开着的每一份 buffer × 每一个 server),不是
 *    增量。轮询这条路会丢拍,增量一旦丢一拍就永远对不齐 —— 表现是某个文件的红线停在
 *    几分钟前,没有任何人会报错。
 *
 * ⚠️ 某一条的 `items: []` 是**有意义的**:「这个 server 认为这个文件干净了」。
 *    滤掉空的那条,刚修好的错误会一直挂在屏幕上。
 */
export interface NodeLspDiagnostics {
  rev: number
  items: { path: string; serverId: string; items: LspDiagnostic[] }[] | null
}

/** {@link NodeRpcResults} 里 `lsp.status` 那条。见它的注释:不含任何开关档。 */
export interface NodeLspStatus {
  servers: {
    spec: LspServerSpec
    resolvedPath: string | null
    resolvedFrom?: LspResolvedFrom
    running: LspInstanceStatus[]
  }[]
  configErrors: string[]
  totalRss: number
  /** 节点上放 server 的目录(`~/.selena-lsp`)。 */
  lspDir: string
  /**
   * 这台机器算哪一档**下载产物**(§16.3)。
   *
   * 三个值是三件不同的事,界面上也得是三句不同的话:
   * · `LspPlatform`  —— 认出来了,照着它查有没有产物
   * · `null`         —— 认出来了但我们不支持(比如 freebsd / 32 位 arm):**永远没有产物**
   * · `undefined`    —— **没问出来**:节点比控制面旧,它那一版根本不报这个字段。
   *                     这时候不许猜"那就按控制面这台算" —— 控制面是 mac、节点是 linux 是常态。
   */
  platform?: LspPlatform | null
  /**
   * 这台机器上有哪几个**语言工具链**(§16.2 的 B 档,P5-c)。
   *
   * 两态,和 `platform` 同一条纪律:
   * · `LspToolchain[]` —— 探过了。**空数组 = 探过了,一个都没有**,是确切答案。
   * · `undefined`      —— **没问出来**(节点比控制面旧,那一版不报这个字段)。
   *
   * ⚠️ 缺席时不许拿控制面这台顶,理由同 `platform`:我的 mac 上有 cargo,不代表那台
   *    linux VM 上有 rust。顶的后果是界面画出一个「安装」按钮,点下去必然失败。
   */
  toolchains?: LspToolchain[]
  /**
   * 这台机器上有哪几个**语言运行时**、各自什么版本(§16.2 的 A′ 档,P5-d)。
   *
   * 两态,同 `toolchains`:`{}` = 探过了一个都没有;`undefined` = 没问出来。
   *
   * ⚠️ 这一格的**值是对面给的字符串**,不是我们自己的枚举 —— 它在
   *    `remote-fs.ts` 的 `lspStatus()` 里要额外卡一道形状(点分数字、≤24 字符)。
   *    理由写在那儿:今天它只喂版本比较,但它会一路走到渲染层,而红线是不信对面。
   */
  runtimes?: Partial<Record<LspRuntime, string>>
  /**
   * 这台机器上哪几门运行时**探出了确切的坏消息**(§16.12 ④)。两态同 `runtimes`。
   *
   * ⚠️ 和 `runtimes` 是互补的两格,不是一格的两种写法:两格都空 = 这台机器上没有
   *    Java;这一格有 `home-invalid` = **有 Java,但按启动脚本的口径跑不到它**。
   *
   * ⚠️⚠️ `LspRuntimeTrouble.detail`(那个坏掉的目录)**不从这条线收** ——
   *    `remote-fs.ts` 的 `lspStatus()` 会把它丢掉。理由写在那儿:路径没有形状可卡,
   *    而这一格会原样显示给用户。
   */
  runtimeProblems?: Partial<Record<LspRuntime, LspRuntimeTrouble>>
}

/** 回包信封。`ok:false` = 这条没干成(越界 / 不认识的 op / 节点内部抛了)。 */
export type NodeRpcResponse = { ok: true; value: unknown } | { ok: false; reason: string }

/**
 * 一条 RPC 没成的缘由。分开的唯一理由是**跟人说的话不一样** —— 尤其 `stale-node`:
 * 那不是"读不到",是"你该重连一次这台引擎"。
 *
 * ⚠️ 本该跟着 `remoteFsTry` 放在 `main/harness/remote-fs.ts`(P2-1 之前就在那儿),挪到这儿
 * 是为了打破一条循环依赖:`main/session-repo.ts` 只是要拿这个类型标注一个字段(见
 * `SessionsUnreachable`),之前从 `harness/remote-fs.ts` 里 `import type`,而
 * `harness/remote-fs.ts → harness/registry.ts → harness/claude-code-driver.ts → agent.ts/mcp.ts
 * → butler-tools/* → episodic.ts/session-repo.ts` 这条链会绕回来闭环。这个类型本身只依赖
 * `NodeRpcRequest`(同文件),没有任何主进程符号 —— 挪到 shared 层零成本,`harness/remote-fs.ts`
 * 照旧 `export type { RemoteFsFailure }` 转发,不破坏原有的 `@link` 引用。
 * 见 `main/import-cycles.test.ts` 的 `ALLOWED_CYCLES`。
 */
export type RemoteFsFailure =
  /** 没送到 / 没回来:节点没起来、隧道断了、超时。 */
  | { kind: 'unreachable' }
  /** 节点回了「不认识的 op」⇒ **那台机器上的节点程序比控制面旧**。 */
  | { kind: 'stale-node'; op: NodeRpcRequest['op'] }
  /** 节点明确拒了(越界、内部抛了……)。`reason` 是它的原话。 */
  | { kind: 'refused'; reason: string }
  /** 回包形状不对。 */
  | { kind: 'malformed' }
