// Bridge contract fragment: the `lsp` namespace of window.api. See ./index.ts.

import type {
  LspApplyRenameRequest,
  LspApplyRenameResult,
  LspDefinitionRequest,
  LspDefinitionResult,
  LspDiagnosticsPush,
  LspDocStatePush,
  LspDocCloseRequest,
  LspDocSyncRequest,
  LspDownloadConsent,
  LspHoverRequest,
  LspHoverResult,
  LspInstallOutcome,
  LspInstallProgress,
  LspKnownEntry,
  LspPositionRequest,
  LspPrepareRenameResult,
  LspReferencesRequest,
  LspReferencesResult,
  LspRenameRequest,
  LspRenameResult,
  LspStatus,
  LspSymbolsRequest,
  LspSymbolsResult
} from '../lsp'

/**
 * 语言服务(LSP)。方案:设计文档。
 *
 * 这一层**只负责问和答**,跳不跳、跳到哪儿由渲染层决定 —— 现成的下游(`pushJumpFor` 推环、
 * `openFileMentionAt` 落点、多候选进 helm)一行都不用改,所以主进程不碰"打开文件"这件事。
 *
 * ⚠️ 看 {@link LspDefinitionResult} 的注释再用 `definition`:**空结果不等于失败**,
 *    `problems` 非空也不等于全败。四种组合都有意义,判错一种就会在屏幕上说错话。
 */
export interface LspApi {
  /**
   * 跳定义。⌥. 和 Monaco 的 `registerDefinitionProvider` **走的是这同一条**(决策 ⑩)——
   * 两条入口共用一个合并结果,语义不分叉。
   */
  definition: (req: LspDefinitionRequest) => Promise<LspDefinitionResult>
  /**
   * 找引用(⌥⇧/ = emacs 的 `M-?`)。
   *
   * ⚠️ 结果可能**被截断**,看 {@link LspReferencesResult.truncated} —— 有值时界面上必须
   *    说出来,否则用户会把「前 200 条」读成「一共 200 条」。
   */
  references: (req: LspReferencesRequest) => Promise<LspReferencesResult>
  /**
   * 这份文件里有哪些符号(⌥M j s)。emacs 里这叫 imenu。
   *
   * 和上面两条的形状差异:**不带位置** —— 它问的是整份文件。
   */
  symbols: (req: LspSymbolsRequest) => Promise<LspSymbolsResult>
  /**
   * 悬停说明。**只有鼠标那条入口**(Monaco 的 hover widget),没有键位。
   *
   * ⚠️ 这条路的失败语义和另外三条**不一样**:鼠标划过就触发,一次移动打十几次,所以
   *    「这个项目还没开这个 server」在这儿**不回 problem**(回了就是骚扰),超时也短得多。
   *    读 {@link LspHoverResult} 的注释再用它。
   */
  hover: (req: LspHoverRequest) => Promise<LspHoverResult>
  /**
   * 改名第一步:这儿能不能改、输入框预填什么(⌥⇧R = emacs 的 `M-x lsp-rename`)。
   *
   * ⚠️ `canRename: false` 的意思是 **server 明确说不行**。「没问到任何 server」不算 ——
   *    那一格看 `asked` 是不是空的。把两者合起来说会在屏幕上变成一句假话
   *    (「这儿不能改名」,而真相是 VM 没开机)。
   *
   * ⚠️ 别拿 `placeholder` 当「选中了哪段字」—— 它可能和源码里那段**不一样**
   *    (Rust 的 `r#type`)。选区看 `range`,预填看 `placeholder`,两件事。
   */
  prepareRename: (req: LspPositionRequest) => Promise<LspPrepareRenameResult>
  /**
   * 改名第二步:问出一份**还没落盘**的改动清单。
   *
   * ⚠️ 调完它**什么都还没改**。落盘分两路,由调用方按"这个文件开着没"分:
   *    开着的走 `editor.executeEdits`(留在脏 buffer 里,⌘Z 撤得回来),
   *    没开的走 {@link applyRename}。全走磁盘会吃掉未保存的改动。
   *
   * ⚠️ `refusedFileOps` / `refusedOutside` 非 0 时界面上**必须说**:那意味着
   *    这一刀没改全,而"改了一半"正是改名最坏的结局。
   */
  rename: (req: LspRenameRequest) => Promise<LspRenameResult>
  /**
   * 改名第三步:把**没开着**的那些文件写到磁盘。
   *
   * ⚠️ 开着的文件别放进来 —— 它会被磁盘上那份覆盖,而 edits 的行列号本来就是按脏
   *    buffer 算的,落到旧内容上改的是**错的位置**,两边都不报错。
   */
  applyRename: (req: LspApplyRenameRequest) => Promise<LspApplyRenameResult>

  // ── 诊断(P3-c2:**推送模型**,方案 §17)──────────────────────────────────────
  //
  // 上面那七条全是"问一次答一次"。下面这四条不是:三条**只发不收**的文档同步 +
  // 一条主进程推过来的事件。形状上最像 `onInstallProgress`,语义上完全不同 ——
  // 安装进度是一次性的一串,诊断是跟着每次敲键走的长流。

  /**
   * 文档同步:打开了一份 buffer。
   *
   * ⚠️ **发了这一条,这份文档的版本号就归你编了**(§17.2)。从此主进程不再为它自增 ——
   *    读请求(`definition` / `rename` …)里带的 `text` 对它**不再触发** `didChange`。
   *    所以 `didOpen` 之后每次改动都必须发 {@link didChange},漏发的表现是 server
   *    手上停在旧内容:红线画错行、⌥. 跳错行,**两边都不报错**。
   *
   * ⚠️ 按决策 ㉓(搭便车),这一条**不会为你起 server**。没有活着的实例时它是空操作 ——
   *    这是刻意的:诊断不改变常驻资源画像,server 由 ⌥. / hover 那些路照旧按需起。
   */
  didOpen: (req: LspDocSyncRequest) => Promise<void>
  /**
   * 文档同步:内容变了。节流由**调用方**做(决策 ㉔:本机 300ms)。
   *
   * ⚠️ `version` 必须严格递增。主进程原样透传,不重编(§17.2)。
   */
  didChange: (req: LspDocSyncRequest) => Promise<void>
  /**
   * 文档同步:关掉了。版本号的归属降回主进程。
   *
   * ⚠️ 漏发不会报错,代价是 server 手上"打开着的文档"只增不删。
   */
  didClose: (req: LspDocCloseRequest) => Promise<void>
  /**
   * 诊断来了(主进程 → 渲染层的**事件**,不是 invoke)。回的是退订函数。
   *
   * ⚠️ 一次推送是**某个 server 对某个文件的全量快照**,`items` 空数组 = 它认为干净了,
   *    收到必须真的把那一组清掉 —— 当成"没变化"跳过的话,修好的错误会一直挂在屏幕上。
   *
   * ⚠️ **按 `serverId` 分组画,不许合并去重**(§17.3,和决策 ⑨ 方向相反)。
   *    Monaco 的 `setModelMarkers(model, owner, markers)` 的 `owner` 就放 `serverId`。
   */
  onDiagnostics: (cb: (p: LspDiagnosticsPush) => void) => () => void

  /**
   * 这份文件此刻有没有人在替它看病(**事件**,不是 invoke)。回的是退订函数。
   *
   * ⚠️ 这条和 `onDiagnostics` 是**两件事,不能互相替代**:一条红线都没收到,可能是
   *    「代码没问题」,也可能是「这个语言根本没配 server」。整条通道存在的全部理由就是
   *    把那两件事分开 —— 详见 `LspDocState` 的注释。
   */
  onDocState: (cb: (p: LspDocStatePush) => void) => () => void

  /**
   * 设置页那张 server 表 + 观察期要看的 RSS。
   *
   * ⚠️ `target` = **这张表说的是哪台机器**(§16.4),一个 harness id。缺席 = 跟着项目走。
   *    认不出来的 id 也退回项目那台(用户可能刚把那台引擎删了),不报错 —— 但回的
   *    `LspStatus.target` 会是真正用的那台,界面上照着它画,别照着自己传的那个画。
   */
  status: (projectId?: string, target?: string) => Promise<LspStatus>
  /**
   * 可以挑的那五十来条语言(§3.2 扩容)。设置页「添加语言」那个单子的全部内容。
   *
   * ⚠️ 这张单子是**固定的、编译进程序里的**,不随项目/机器变 —— 变的只有每条的
   *    `state`(内置 / 已加 / 可加),而 `state` 取决于当前用户层配置,所以它仍然
   *    得走一趟主进程,不能在渲染层写死。
   */
  known: () => Promise<LspKnownEntry[]>
  /**
   * 把一条加进条目表(落盘到 `userData/lsp/servers.json` 的 `added`)。
   *
   * ⚠️ 落盘的是**一个 id**,不是整条 spec。存整条的话,以后我们修了那条条目,
   *    用户那份冻结的副本会按「后层盖前层」静默赢 —— 他永远用着旧的那条。
   *
   * 幂等:已经加过了回 `ok: true`。回的是刷新后的整张表,省一次 `status()`。
   */
  addServer: (id: string, target?: string) => Promise<{ ok: boolean; error?: string; status: LspStatus }>
  /**
   * 从条目表里去掉一条。
   *
   * ⚠️ **不删已经装好的东西**(`userData/lsp/<id>/`)。想要的多半只是"别在表里占一行",
   *    而删掉等于丢掉一次几十秒的下载。
   */
  removeServer: (id: string, target?: string) => Promise<{ ok: boolean; error?: string; status: LspStatus }>
  /**
   * **全局**总开关(§9 第一档)。落盘,重启后还在 —— 会去关它的人是为了省内存,
   * 关完重启又自己开回来的开关等于没有。
   */
  setGlobalEnabled: (on: boolean, target?: string) => Promise<LspStatus>
  /**
   * **这个项目**的总开关(§9 第二档)。和上面那条不是一回事:
   * 「我这台机器不跑语言服务」和「这个项目别跑」是两个决定。
   */
  setEnabled: (on: boolean, projectId?: string, target?: string) => Promise<LspStatus>
  /**
   * 单个 server 在这个项目上的开关。
   *
   * ⚠️ 粒度是 `项目 × server` **交叉**,不是按项目一个布尔(决策 ⑬)—— 一个项目里
   *    同时跑三个 server 是常态,「这个项目关掉 LSP」和「这个项目别跑 sourcekit」
   *    是两件不同的事。
   */
  setServerEnabled: (serverId: string, on: boolean, projectId?: string, target?: string) => Promise<LspStatus>
  /** 关掉一个项目下所有活着的实例(改了配置、或者想让它重新握手时用)。 */
  restart: (projectId?: string, target?: string) => Promise<LspStatus>
  /**
   * 装一个 server(§4 + §16.4)。**装到 `target` 那台机器上**;缺席就跟着项目走 ——
   * 远程项目装进 VM 的 `~/.selena-lsp`,本机项目装进 `userData/lsp`。
   *
   * ⚠️ `target` 存在的理由是「把 clangd 先装进 VM 里备着」这件事本来没有入口 ——
   *    不给它,用户得先新建一个跑在那台引擎上的项目才能装。
   *
   * ⚠️ 只认 `serverId`。设置页上那一行画的是三层合并后的条目,这里按 id 再查一次
   *    同一张表 —— 把 spec 从渲染层传下来的话,一个被篡改的渲染层就能指定装什么包。
   *
   * ⚠️ 等的是**整个安装**(npm 实测 ~21s,慢网络上几分钟),不是"已提交"。
   *    进度看 {@link onInstallProgress}。
   */
  install: (serverId: string, projectId?: string, target?: string) => Promise<LspInstallOutcome>
  /** 掐掉正在跑的那次安装(只对本机那一档有效,见实现里的说明)。 */
  cancelInstall: () => Promise<void>
  /**
   * 记下「允许 Selena 从上游下载 server 的二进制」这次同意(§4 的权限卡,方案 B),
   * 或者 `null` **撤销**它。回的是落盘之后的真实状态。
   *
   * ⚠️ 入参那两个字段是**出处记录**,不是能力:记成哪个 url 都不会多下载一个字节
   *    (真要装什么由主进程自己查表决定)。它们只为了让设置页那行说得出
   *    「哪天、为哪条 server 允许的」。
   *
   * ⚠️ 已经同意过的话**不覆盖**,原样回旧的那份 —— 要的是"第一次是怎么来的"。
   */
  allowDownloads: (grant: { serverId: string; url: string } | null) => Promise<LspDownloadConsent | null>
  /**
   * 安装进度。返回取消订阅的函数。
   *
   * ⚠️ **没有百分比**,只有阶段 + 最近一行输出。远程那一档走节点轮询,拿不到 npm 的
   *    字节进度(`/rpc` 一问一答,没有推送通道)。编一个假的百分比比没有更坏 ——
   *    它会在 90% 上停三分钟。
   */
  onInstallProgress: (cb: (p: LspInstallProgress) => void) => () => void
}
