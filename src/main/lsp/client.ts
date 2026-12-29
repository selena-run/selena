// ─────────────────────────────────────────────────────────────────────────────
// lsp/client —— 一个 language server 实例的**语义层**。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 分层(方案 §2):`protocol.ts` 只管字节和 id 配对,这里管语义 —— 握手、能力协商、
// 文档同步、请求路由、超时、崩溃。字节怎么送由 `transport.ts` 决定(本机 spawn / 以后的远程),
// 这个文件**不知道进程在哪台机器上**,那是 §12.4 ① 刻意要的形状。
//
// 一个实例 = 一个 `(serverId, root)`。谁决定开几个、什么时候关,是 `pool.ts` 的事。
//
// ── 这个文件里最容易出错的两件事,都是"不报错地给错答案" ──────────────────────────
//
// ① **行列号的基数。** LSP 全程 **0-based**,我们对外的 `LspLocation` 和现成的
//    `openFileMentionAt(path, line)` 全程 **1-based**。差一行的表现不是报错,是跳到
//    隔壁那行 —— 静默的假成功,最坏的一类失效。
//    **所以全文件只在两个地方做转换**(`toLspPosition` / `fromLspPosition`),别的地方
//    一律按注释里写的基数理解,不许就地 ±1。
//
// ② **文档版本号 —— 发到线上的号永远是这边单调发的那个。** 两条路都会同步文档(读请求
//    带的 `text` 走 `syncDoc`,诊断那条走 `openDoc`/`changeDoc`)。渲染层也有一个 Monaco
//    model 号,但它**只用来定序**,从不原样发出去 —— 两个号没有可比性,原样发的表现是
//    server 按旧内容算、**两边都不报错**。整段理由见 `docs` 字段和 `DocOwner`。

import { pathToFileURL, fileURLToPath } from 'node:url'
import type { LspDiagnostic, LspServerSpec } from '../../shared/lsp'
import { LSP_SEVERITY } from '../../shared/lsp'
import { LspResponseError, LspRpc } from './protocol'
import { spawnLocalTransport, type LspTransport } from './transport'

/** 握手默认上限。超了算 `handshake-timeout`(§11 单独一行,和请求超时分开说)。 */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20_000
/** 单次请求默认上限。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 8_000
/**
 * hover 专用的请求上限,比 {@link DEFAULT_REQUEST_TIMEOUT_MS} 短得多。
 *
 * ⚠️ hover 是鼠标划过触发的,一次移动能连续打出十几次;等 8 秒的那次结果出来时鼠标早就
 *    移走了,没人要那个答案,它还占着 server 的一个请求槽位(有的 server 是单线程处理
 *    请求的,一个慢 hover 会拖慢排在它后面的真实请求)。2 秒依然够不上就别等了。
 */
export const DEFAULT_HOVER_TIMEOUT_MS = 2_000
/** stderr 留多少字节。§11 要的是"前几行",不是全部 —— 一个刷屏的 server 能把内存吃光。 */
const STDERR_KEEP_BYTES = 8 * 1024

/** 0-based,LSP 的坐标系。出现这个类型的地方一律是协议侧。 */
interface LspPosition {
  line: number
  character: number
}

/** LSP 回的原始位置。`targetUri` 那组是 LocationLink 的形状,见 `normalizeLocations`。 */
interface RawLocation {
  uri?: string
  range?: { start: LspPosition; end: LspPosition }
  targetUri?: string
  targetSelectionRange?: { start: LspPosition; end: LspPosition }
  targetRange?: { start: LspPosition; end: LspPosition }
}

/** client 吐出来的位置 —— **1-based**,和 `LspLocation` 对齐,但还没判项目内外。 */
export interface ClientLocation {
  /** 绝对路径(已经从 file:// URI 还原)。 */
  absPath: string
  /** 1-based。 */
  line: number
  /** 1-based。 */
  column: number
}

/**
 * `textDocument/references` 的结果形状和 `ClientLocation` 完全一样 ——
 * `preview`(那一行文本)是 `lsp-ipc.ts` 读磁盘后补上的,这一层不碰文件系统。
 */
export type ClientReference = ClientLocation

/** `textDocument/documentSymbol` 展平后的一个符号,喂给 `shared/lsp.ts` 的 `LspSymbol`。 */
export interface ClientSymbol {
  name: string
  /** LSP 的 1-based SymbolKind,原样透传 —— 转换只能在 monaco-lsp.ts 那一处做,见 shared/lsp.ts 的注释。 */
  kind: number
  /** 父节点的名字(层级形状)或 server 直接给的 containerName(扁平形状)。 */
  container?: string
  /** 1-based。 */
  line: number
  /** 1-based。 */
  column: number
  /** 展平前的层级深度,0 = 顶层。 */
  depth: number
  /** 整个符号从哪儿到哪儿,1-based。 */
  range?: { startLine: number; startColumn: number; endLine: number; endColumn: number }
}

/** 层级形状 `DocumentSymbol`。没有 `location` 字段是和扁平形状唯一的判别依据。 */
interface RawDocumentSymbol {
  name: string
  kind: number
  range: { start: LspPosition; end: LspPosition }
  selectionRange: { start: LspPosition; end: LspPosition }
  children?: RawDocumentSymbol[]
}

/** 扁平形状 `SymbolInformation`。有 `location` 字段,没有 `children`。 */
interface RawSymbolInformation {
  name: string
  kind: number
  location: { uri?: string; range: { start: LspPosition; end: LspPosition } }
  containerName?: string
}

/** 老的 `MarkedString` 对象形式:`{ language, value }`。 */
interface RawMarkedStringObj {
  language: string
  value: string
}

/** 新的 `MarkupContent`:`{ kind: 'markdown' | 'plaintext', value }`。 */
interface RawMarkupContent {
  kind: 'markdown' | 'plaintext'
  value: string
}

/** `hover.contents` 单个元素的三种可能形状,外面还可能再套一层数组。 */
type RawHoverContent = string | RawMarkedStringObj | RawMarkupContent

interface RawHover {
  contents: RawHoverContent | RawHoverContent[]
  range?: { start: LspPosition; end: LspPosition }
}

/** 0-based 的区间。协议侧,出现它的地方一律还没转基数。 */
interface RawRange {
  start: LspPosition
  end: LspPosition
}

/** `TextEdit` / `AnnotatedTextEdit`(后者多一个 `annotationId`,我们不用)。 */
interface RawTextEdit {
  range: RawRange
  newText: string
}

/**
 * `WorkspaceEdit` —— `textDocument/rename` 的返回。**两种互斥的装法**,见
 * {@link normalizeWorkspaceEdit} 的注释。
 */
interface RawWorkspaceEdit {
  /** 老装法:uri → 这个文件里的改动。 */
  changes?: Record<string, RawTextEdit[]>
  /**
   * 新装法:一个数组,元素**要么**是 `TextDocumentEdit`(带 `textDocument`+`edits`)、
   * **要么**是文件级操作(带 `kind: 'create'|'rename'|'delete'`)。
   */
  documentChanges?: Array<{
    textDocument?: { uri?: string; version?: number | null }
    edits?: RawTextEdit[]
    kind?: string
  }>
}

/** `textDocument/prepareRename` 的三种返回形状,见 {@link normalizePrepareRename}。 */
type RawPrepareRename =
  | RawRange
  | { range?: RawRange; placeholder?: string }
  | { defaultBehavior?: boolean }
  | null

/** client 吐出来的一处改动 —— **1-based**,绝对路径,还没判项目内外。 */
export interface ClientTextEdit {
  absPath: string
  /** 1-based。 */
  startLine: number
  startColumn: number
  /** 1-based,**开区间**(和 Monaco 的 IRange 同构,见 shared/lsp.ts 的 `LspTextEdit`)。 */
  endLine: number
  endColumn: number
  newText: string
}

/** 一次改名的全部产物。 */
export interface ClientWorkspaceEdit {
  /** 已经按文件分组、同一文件内**从后往前**排好序(见 {@link normalizeWorkspaceEdit})。 */
  edits: ClientTextEdit[]
  /**
   * server 要求的**文件级操作**(建/删/改名文件)有几件。**我们一件都不执行**,
   * 只把数目带出去让界面说出来 —— 整段理由在 shared/lsp.ts 改名那一节的 ②。
   */
  fileOps: number
}

/** `prepareRename` 的结果。三格的含义见 shared/lsp.ts 的 `LspPrepareRenameResult`。 */
export interface ClientPrepareRename {
  /** 1-based 闭开;null = 没给范围。 */
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | null
  placeholder: string | null
  /** false = server **明确说**这个位置不能改名。 */
  canRename: boolean
}

/**
 * 这份文档的版本号**由谁编**。
 *
 * ⚠️ 这不是个可有可无的标记,它是 §17.2 那个静默坑的闸。两条路都会同步文档:
 *   · **推送路**(诊断):渲染层每次敲键 `didChange`,号是渲染层编的;
 *   · **按需路**(读请求):`definition` / `rename` … 的签名里**仍然带 `text`**,
 *     进来就同步一次,号是这儿自增的。
 *
 * 两条路都给同一个 uri 编号 ⇒ 号会撞。撞了之后 server 按 LSP 规范**可以直接丢掉**
 * 那条 `didChange`(它认为自己手上那份更新),于是它停在几次编辑之前的内容 ——
 * 红线画在错的行、⌥. 跳到错的行,**两边都不报错**。和 §6 要防的是同一个失效。
 */
export type DocOwner = 'push' | 'ondemand'

export interface LspClientOptions {
  spec: LspServerSpec
  /** 已经解析好的绝对路径 argv(catalog 四档发现链的产物)。 */
  argv: string[]
  /** 这个实例的 rootUri 对应的绝对路径。 */
  root: string
  handshakeTimeoutMs?: number
  requestTimeoutMs?: number
  /** 注进来方便测试;缺省就是本机 spawn。 */
  createTransport?: (argv: string[], opts: { cwd: string }) => LspTransport
  /** 进程没了。pool 据它决定重启还是放手。 */
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void
  /**
   * server 吐诊断了(`textDocument/publishDiagnostics`,P3-c2)。
   *
   * ⚠️ 这一层**只认"哪个文件、哪些问题"**:`projectId` / `serverId` 不在这儿,
   *    因为这个文件不知道自己是谁的实例(同 `rss()` 那条的理由,§12.4 ①)。
   *
   * ⚠️ `items` 是那个文件的**全量快照**,空数组有意义(= 干净了,要真的清掉)。
   */
  onDiagnostics?: (absPath: string, items: LspDiagnostic[]) => void
}

/** 握手没成的三种结局,各自是 §11 表里不同的一行。 */
export class LspStartError extends Error {
  constructor(
    readonly reason: 'spawn-failed' | 'handshake-timeout' | 'handshake-rejected',
    readonly exitCode: number | null,
    readonly stderr: string,
    readonly ms: number,
    /**
     * 只有 `handshake-rejected` 有:**server 自己说的那句话**(JSON-RPC error 的
     * message 和 code)。不许丢 —— 这是整条链上唯一一处知道真原因的地方。
     */
    readonly rejected?: { code: number; message: string }
  ) {
    super(`${reason}: exit=${exitCode} ms=${ms}${rejected ? ` rpc=${rejected.code} ${rejected.message}` : ''}`)
    this.name = 'LspStartError'
  }
}

/**
 * 进程已经没了,还有人来发请求。
 *
 * ⚠️ 单开一个类型,**不能让它走超时那条路** —— 虽然"发出去没人回,等满超时再 reject"
 *    最终也会结束,但那样屏幕上说的是「请求超时 8 秒」,而真相是「server 崩了」。
 *    §11 那张表里这是两行不同的话,报错一行代价是让用户去查一个根本不存在的性能问题。
 *    顺带还白等 8 秒。
 */
export class LspDeadError extends Error {
  constructor(
    readonly stderrTail: string,
    readonly exitCode: number | null = null
  ) {
    super('server 已经退出')
    this.name = 'LspDeadError'
  }
}

export class LspClient {
  private rpc!: LspRpc
  private transport!: LspTransport
  /**
   * 已经 didOpen 过的文档 → 它当前的版本号、内容,和**谁在编号**。
   *
   * `owner` 见 {@link syncDoc} 的 ⚠️ —— 一份文档只能有一个编号源。
   *
   * ⚠️ 两个号是**两件事**,别合并(合并过一版,下面这段就是为什么不能):
   *   · `version` 是**发到线上的**那个号。永远由这边单调自增,和谁在编号无关。
   *   · `pushVersion` 是渲染层那个 Monaco model 的号,**只用来定序**(丢掉迟到/重放的
   *     那一条),从不原样发出去。
   *
   *   原因是搭便车(决策 ㉓)下**最常见**的那条路:server 是被 ⌥./hover 拉起来的,按需路
   *   顺手把文档 open 了(号从 1 开始自增)。此刻渲染层接管进来,它手上的 model 号和这边
   *   毫无可比性 —— 可能是 2(于是"比 server 手上那份旧",按规范被丢),也可能是 900
   *   (于是之后按需路再发就永远追不上)。两种都不报错,表现都是**红线停在某一刻不动了**。
   */
  private docs = new Map<string, { version: number; text: string; owner: DocOwner; pushVersion: number }>()
  private stderrBuf: Buffer[] = []
  private stderrBytes = 0
  private exited = false
  private closing = false
  /** 进程的退出码;还活着 / 被信号杀掉时是 null。 */
  private exitCode: number | null = null

  private constructor(private readonly opts: LspClientOptions) {}

  /** 握手完成前不返回 —— 拿到手的 client 一定是能用的。 */
  static async start(opts: LspClientOptions): Promise<LspClient> {
    const c = new LspClient(opts)
    await c.boot()
    return c
  }

  readonly capabilities: Record<string, unknown> = {}
  /** spawn 到 `initialize` 返回花了多久。§8.2 拿它当"冷启动有多贵"的粗代理。 */
  startupMs = 0

  get pid(): number {
    return this.transport?.pid ?? -1
  }
  get alive(): boolean {
    return !this.exited
  }
  /**
   * 当前 RSS(字节);量不到回 null。
   *
   * 只是把 transport 的同名方法转出去 —— pool 要算内存预算,而它**不该**知道这个实例
   * 的进程在哪台机器上(§12.4 ①)。转一道的成本是三行,省掉的是 pool 里一句
   * `ps -p <pid>`,那句话会把"进程在本机"焊死在内存预算这条路上。
   */
  rss(): Promise<number | null> {
    return this.exited ? Promise.resolve(null) : this.transport.rss()
  }

  /** server 到底支不支持跳定义。能力位是 false 的话根本不该发请求(发了多半是静默空结果)。 */
  get hasDefinitionProvider(): boolean {
    const v = this.capabilities['definitionProvider']
    return v === true || (typeof v === 'object' && v !== null)
  }

  /** server 支不支持找引用。 */
  get hasReferencesProvider(): boolean {
    const v = this.capabilities['referencesProvider']
    return v === true || (typeof v === 'object' && v !== null)
  }

  /** server 支不支持文件内符号。 */
  get hasDocumentSymbolProvider(): boolean {
    const v = this.capabilities['documentSymbolProvider']
    return v === true || (typeof v === 'object' && v !== null)
  }

  /** server 支不支持悬停说明。 */
  get hasHoverProvider(): boolean {
    const v = this.capabilities['hoverProvider']
    return v === true || (typeof v === 'object' && v !== null)
  }

  /**
   * server 支不支持改名。
   *
   * ⚠️ 这一条比上面四条**更要紧**:另外四条没有时最坏是"空结果",而改名发给一个不支持
   *    的 server,拿回来的要么是 null(当成"没有可改的",一句话都不说)要么是一条
   *    `MethodNotFound` 的 JSON-RPC error —— 后者会被当成"请求失败"报出去,而屏幕上该说的
   *    是「这个语言的服务不提供改名」(`LspProblem.rename-unsupported`,它没有修法)。
   */
  get hasRenameProvider(): boolean {
    const v = this.capabilities['renameProvider']
    return v === true || (typeof v === 'object' && v !== null)
  }

  /**
   * server 支不支持**改名之前**那一问(`textDocument/prepareRename`)。
   *
   * ⚠️ 和 {@link hasRenameProvider} 是**两件事**,不能用一个布尔顶替:`renameProvider`
   *    是 `true` 时(很多 server 就是这么回的)它照样能改名,只是没有 prepare —— 这时候
   *    发 `prepareRename` 拿回来的是 `MethodNotFound`,而那不是"不能改名"。
   *    只有 `renameProvider` 是**对象**且 `prepareProvider === true` 才有。
   */
  get hasPrepareRenameProvider(): boolean {
    const v = this.capabilities['renameProvider']
    return typeof v === 'object' && v !== null && (v as { prepareProvider?: unknown }).prepareProvider === true
  }

  private async boot(): Promise<void> {
    const t0 = Date.now()
    const create = this.opts.createTransport ?? ((argv, o) => spawnLocalTransport(argv, o))
    this.transport = create(this.opts.argv, { cwd: this.opts.root })

    this.rpc = new LspRpc({
      send: (data) => this.transport.write(data),
      // ⚠️ **必须接**:不接的话 `window/logMessage` 这类高频通知会堆在 rpc 里当成
      // "没人认领的消息",排查时看到的是一片噪声。认识的只有诊断一条,其余照旧吃掉。
      onNotification: (method, params) => {
        if (method === 'textDocument/publishDiagnostics') this.onPublishDiagnostics(params)
      },
      // server 反向请求我们(`window/workDoneProgress/create`、`client/registerCapability`)。
      // ⚠️ 必须回,哪怕回个空 —— 不回的话有的 server 会一直等,表现是**第一次请求之后
      //    整个实例静默卡死**,看起来像我们的超时写错了。
      onRequest: (_method, _params, id) => this.rpc.respond(id, null)
    })

    this.transport.onData((chunk) => this.rpc.receive(chunk))
    this.transport.onStderr((chunk) => this.keepStderr(chunk))
    this.transport.onExit((code, signal) => {
      this.exited = true
      // 留着给 LspStartError / LspDeadError 用。§11 那两行要的是「退出码 + stderr」**这一对**,
      // 只给 stderr 的话,一个安静退出的 server(stderr 全空、exit 127 = 命令不存在)
      // 在屏幕上就只剩一句「起不来」,而原因本来就在手上。
      this.exitCode = code
      this.rpc.dispose(`server 退出 (code=${code} signal=${signal})`)
      if (!this.closing) this.opts.onExit?.({ code, signal, stderr: this.stderr() })
    })

    const timeout = this.opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    try {
      const res = await this.rpc.request<{ capabilities?: Record<string, unknown> }>(
        'initialize',
        {
          processId: process.pid,
          rootUri: pathToFileURL(this.opts.root).toString(),
          // rootPath 是废弃字段,但**还得发** —— 有些 server(尤其老一点的)只读它。
          // 发一个废弃字段的代价是零,不发的代价是它把 root 当成了 cwd。
          rootPath: this.opts.root,
          workspaceFolders: [
            { uri: pathToFileURL(this.opts.root).toString(), name: this.opts.spec.id }
          ],
          capabilities: {
            textDocument: {
              synchronization: { dynamicRegistration: false },
              // ⚠️ `linkSupport: true` 是**刻意开的**:开了 server 可以回 LocationLink,
              //    那个形状带 `targetSelectionRange`(符号名本身的范围)而不只是整个定义
              //    的范围。落点因此更准 —— 跳到 `function foo` 的 `foo` 上,而不是跳到
              //    函数体的第一行。`normalizeDefinition` 要处理这个形状。
              definition: { dynamicRegistration: false, linkSupport: true },
              references: { dynamicRegistration: false },
              // ⚠️ `hierarchicalDocumentSymbolSupport: true` 是刻意开的:不开的话有的
              //    server 会直接回扁平的 SymbolInformation[],丢掉父子关系 —— 界面上
              //    一个类的方法和顶层函数混成一片,缩进(depth)全是 0。
              documentSymbol: { dynamicRegistration: false, hierarchicalDocumentSymbolSupport: true },
              hover: { dynamicRegistration: false, contentFormat: ['markdown', 'plaintext'] },
              // ⚠️ `prepareSupport: true` 不是可选的客套:不声明它,`renameProvider` 就永远
              //    回 `true` 而不是 `{ prepareProvider: true }`,于是我们**永远拿不到**
              //    「这个位置能不能改、原来那个词是什么」,输入框只能留空让用户自己敲旧名字。
              rename: { dynamicRegistration: false, prepareSupport: true }
            },
            workspace: {
              workspaceFolders: true,
              // ── ⚠️ 这一段是改名那条路上的**第一道闸,而且是最便宜的一道** ──────────
              //
              // `resourceOperations` 是"客户端**支持哪些文件级操作**"。我们一条都不支持,
              // 所以这里给的是**空数组**(不是省略 —— 省略在规范里同样是"都不支持",
              // 但明写一个空数组让下一个读代码的人知道这是**定下来的**,不是忘了填)。
              // 一个守规范的 server 看到它就不会在 `documentChanges` 里塞
              // `CreateFile` / `RenameFile` / `DeleteFile`。
              //
              // ⚠️ **但闸不止这一道**:`normalizeWorkspaceEdit` 仍然逐条数文件级操作并拒掉。
              //    不是冗余 —— 这一条是**请求 server 别发**,那一条是**它发了也不执行**,
              //    而 server 会不会守规范不归我们管。少了后一道,一个不守规范的 server
              //    (Java 那一族改类名必带改文件名)就能让这条路去动文件系统。
              //
              // `documentChanges: true` 照常开:它带的是**带版本号**的文档标识,比老的
              // `changes` 多一层"我是按哪一版算的"的信息。两者同时出现时按规范
              // **只认 documentChanges**(见 normalizeWorkspaceEdit —— 两份都认 = 同一处改两遍)。
              //
              // `failureHandling` 刻意**不声明**:那四个值(abort/transactional/undo/
              // textOnlyTransactional)全是对 server 的承诺,而我们的落盘是两条路
              // (开着的文件走 executeEdits、没开的走磁盘),给不出其中任何一条的保证。
              // 声明一个做不到的值,比不声明坏 —— 不声明只是少说一句,声明错了是说了假话。
              workspaceEdit: { documentChanges: true, resourceOperations: [] }
            }
          },
          initializationOptions: this.opts.spec.initializationOptions ?? null
        },
        timeout
      )
      Object.assign(this.capabilities, res?.capabilities ?? {})
    } catch (err) {
      const ms = Date.now() - t0
      this.transport.kill()
      // 握手失败有**三种**结局,在这儿分不出来的话后面也分不出来了(§11 是三行不同的话):
      //
      //   ① server 回了一条 JSON-RPC error —— 它听见了、看懂了、拒绝了,**并且说了原因**。
      //      放在最前面判是刻意的:这是唯一一种"有正面证据"的失败,比"它后来也退出了"
      //      这种旁证强。两件事会赛跑(拒绝完顺手退出),按进程状态先判的话,手上那张
      //      写着真原因的字条就被 `spawn-failed` 盖掉了。
      //   ② 进程已经没了 ⇒ 起不来(路径不对/没有执行位/立刻崩)。
      //   ③ 进程还在、也没拒绝 ⇒ 它不回话。
      //
      // ⚠️ 2026-10-22 之前这里是**通吃**的:只要进程还活着就一律报 `handshake-timeout`。
      //    于是 vim-language-server 在 62ms 内明确回的
      //    「-32603 Cannot read properties of null (reading 'isNeovim')」
      //    在屏幕上变成了「0 秒内没回话」—— 一个让人去查机器性能的假线索,而真因
      //    (我们把 `initializationOptions` 发成了 null)就在被丢掉的那个对象里。
      if (err instanceof LspResponseError) {
        throw new LspStartError('handshake-rejected', this.exitCode, this.stderr(), ms, {
          code: err.code,
          message: err.message
        })
      }
      throw new LspStartError(
        this.exited ? 'spawn-failed' : 'handshake-timeout',
        this.exitCode,
        this.stderr(),
        ms
      )
    }

    this.rpc.notify('initialized', {})
    this.startupMs = Date.now() - t0
  }

  /**
   * 跳定义。
   *
   * @param absPath 绝对路径
   * @param line    **1-based**
   * @param column  **1-based**
   * @param text    编辑器里此刻的内容(§6:送 buffer,不读磁盘)
   */
  async definition(args: {
    absPath: string
    line: number
    column: number
    text: string
    languageId: string
  }): Promise<ClientLocation[]> {
    // 先判死活再发。见 LspDeadError 的注释:不判的话这条请求会一路走到超时,
    // 然后以「请求超时」的名义失败,把一次崩溃说成一次性能问题。
    if (this.exited) throw new LspDeadError(this.stderr(), this.exitCode)
    this.syncDoc(args.absPath, args.text, args.languageId)
    const raw = await this.rpc.request<RawLocation | RawLocation[] | null>(
      'textDocument/definition',
      {
        textDocument: { uri: pathToFileURL(args.absPath).toString() },
        position: toLspPosition(args.line, args.column)
      },
      this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    )
    return normalizeLocations(raw)
  }

  /**
   * 找引用。
   *
   * @param absPath 绝对路径
   * @param line    **1-based**
   * @param column  **1-based**
   * @param text    编辑器里此刻的内容(§6:送 buffer,不读磁盘)
   * @param includeDeclaration 缺省 true —— 照抄 VSCode,见 shared/lsp.ts 的 `LspReferencesRequest` 注释:
   *   少一条的表现是计数对不上,他数到的条数和全文搜索对不上,会怀疑是不是漏了别的。
   */
  async references(args: {
    absPath: string
    line: number
    column: number
    text: string
    languageId: string
    includeDeclaration?: boolean
  }): Promise<ClientReference[]> {
    if (this.exited) throw new LspDeadError(this.stderr(), this.exitCode)
    this.syncDoc(args.absPath, args.text, args.languageId)
    const raw = await this.rpc.request<RawLocation | RawLocation[] | null>(
      'textDocument/references',
      {
        textDocument: { uri: pathToFileURL(args.absPath).toString() },
        position: toLspPosition(args.line, args.column),
        context: { includeDeclaration: args.includeDeclaration ?? true }
      },
      this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    )
    // 规范说 references 回 `Location[] | null`,不像 definition 有三种形状;但复用
    // `normalizeLocations` 不额外吃亏 —— 它本来就按「单个对象也认」写的,有的 server
    // 确实会在这条请求上也回单个对象而不是数组。
    return normalizeLocations(raw)
  }

  /**
   * 文件内符号。
   *
   * ⚠️ 没有 position 参数 —— 问的是整份文件,见 shared/lsp.ts 的 `LspSymbolsRequest` 注释。
   *
   * @param absPath 绝对路径
   * @param text    编辑器里此刻的内容(§6:送 buffer,不读磁盘)
   */
  async documentSymbol(args: {
    absPath: string
    text: string
    languageId: string
  }): Promise<ClientSymbol[]> {
    if (this.exited) throw new LspDeadError(this.stderr(), this.exitCode)
    this.syncDoc(args.absPath, args.text, args.languageId)
    const raw = await this.rpc.request<Array<RawDocumentSymbol | RawSymbolInformation> | null>(
      'textDocument/documentSymbol',
      { textDocument: { uri: pathToFileURL(args.absPath).toString() } },
      this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    )
    return normalizeSymbols(raw)
  }

  /**
   * 悬停说明。
   *
   * ⚠️ 超时用 {@link DEFAULT_HOVER_TIMEOUT_MS},**不走** `this.opts.requestTimeoutMs`
   *    的那条 fallback 链 —— 这个请求的失败语义和另外三个不一样(见 shared/lsp.ts
   *    `LspHoverResult` 的注释),它的超时也理应和实例配的「正常请求超时」脱钩,
   *    不然调长 requestTimeoutMs 会把 hover 一起拖长,鼠标早移走了还在等。
   *
   * @param absPath 绝对路径
   * @param line    **1-based**
   * @param column  **1-based**
   * @param text    编辑器里此刻的内容(§6:送 buffer,不读磁盘)
   * @returns 归一化后的 markdown;没有内容回 null。
   */
  async hover(args: {
    absPath: string
    line: number
    column: number
    text: string
    languageId: string
  }): Promise<string | null> {
    if (this.exited) throw new LspDeadError(this.stderr(), this.exitCode)
    this.syncDoc(args.absPath, args.text, args.languageId)
    const raw = await this.rpc.request<RawHover | null>(
      'textDocument/hover',
      {
        textDocument: { uri: pathToFileURL(args.absPath).toString() },
        position: toLspPosition(args.line, args.column)
      },
      DEFAULT_HOVER_TIMEOUT_MS
    )
    return normalizeHover(raw)
  }

  /**
   * 改名之前那一问:这个位置能不能改、原来那个词是什么。
   *
   * ⚠️ **发之前先看 {@link hasPrepareRenameProvider}。** 没有 prepare 的 server
   *    (`renameProvider: true` 那种)收到这条会回 `MethodNotFound` —— 而那**不是**
   *    "不能改名",它照样能改。调用方(`ask.ts`)判这个能力位,这儿不判。
   *
   * @param absPath 绝对路径
   * @param line    **1-based**
   * @param column  **1-based**
   * @param text    编辑器里此刻的内容(§6:送 buffer,不读磁盘)
   */
  async prepareRename(args: {
    absPath: string
    line: number
    column: number
    text: string
    languageId: string
  }): Promise<ClientPrepareRename> {
    if (this.exited) throw new LspDeadError(this.stderr(), this.exitCode)
    this.syncDoc(args.absPath, args.text, args.languageId)
    const raw = await this.rpc.request<RawPrepareRename>(
      'textDocument/prepareRename',
      {
        textDocument: { uri: pathToFileURL(args.absPath).toString() },
        position: toLspPosition(args.line, args.column)
      },
      this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    )
    return normalizePrepareRename(raw)
  }

  /**
   * 改名。回的是**一份还没落盘的改动清单** —— 这一层一个字节都不写。
   *
   * ⚠️ **发之前先看 {@link hasRenameProvider}**,理由在那个 getter 的注释里。
   *
   * ⚠️ `newName` 原样透传,**不校验**。合法性是每种语言各自的事(Rust 的 `r#match`、
   *    Scala 的反引号),在这儿写一套"通用标识符规则"的结果是把合法的改名拒掉。
   *    server 不认的话自己会回 JSON-RPC error,那条原样报出去。
   *
   * @param absPath 绝对路径
   * @param line    **1-based**
   * @param column  **1-based**
   * @param text    编辑器里此刻的内容(§6:送 buffer,不读磁盘)
   */
  async rename(args: {
    absPath: string
    line: number
    column: number
    text: string
    languageId: string
    newName: string
  }): Promise<ClientWorkspaceEdit> {
    if (this.exited) throw new LspDeadError(this.stderr(), this.exitCode)
    this.syncDoc(args.absPath, args.text, args.languageId)
    const raw = await this.rpc.request<RawWorkspaceEdit | null>(
      'textDocument/rename',
      {
        textDocument: { uri: pathToFileURL(args.absPath).toString() },
        position: toLspPosition(args.line, args.column),
        newName: args.newName
      },
      this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    )
    return normalizeWorkspaceEdit(raw)
  }

  /**
   * 把一份 buffer 的内容同步给 server —— **按需路**(§6 决策 A:送编辑器内容,不走"提示先存")。
   *
   * 读请求(`definition` / `references` / `hover` / `rename` …)每一条进来都会先过这儿。
   *
   * ⚠️ **这儿只给 `owner === 'ondemand'` 的文档编号。** 归推送路管的文档一个字都不发 ——
   *    理由整段写在 {@link DocOwner}:两套编号撞上之后 server 会按旧内容算,而且不报错。
   *    删掉下面那行 `owner === 'push'` 的提前返回,就是 §17.2 那个 bug 本身
   *    (`lsp/client-doc-sync.test.ts` 的 A 组专门钉它)。
   */
  private syncDoc(absPath: string, text: string, languageId: string): void {
    const uri = pathToFileURL(absPath).toString()
    const known = this.docs.get(uri)
    if (!known) {
      this.docs.set(uri, { version: 1, text, owner: 'ondemand', pushVersion: 0 })
      this.rpc.notify('textDocument/didOpen', {
        textDocument: { uri, languageId, version: 1, text }
      })
      return
    }
    // ⚠️ 就是这一行。推送路已经保证 server 手上是最新的 —— 这儿再发一条,号就撞了。
    if (known.owner === 'push') return
    // 内容没变就不发 —— 不是为了省那几 KB,是因为每条 didChange 都会让 server 重新
    // 分析一遍。在一个大工程里连按几次 ⌥. 都触发重分析的话,第二次开始会明显变慢。
    if (known.text === text) return
    known.version += 1
    known.text = text
    this.rpc.notify('textDocument/didChange', {
      textDocument: { uri, version: known.version },
      // 全量同步。增量(range 形式)要在主进程维护一份和渲染层逐字符一致的镜像,
      // 对不齐的表现又是**静默跳错行**。P0 不值得为这点带宽冒那个险。
      contentChanges: [{ text }]
    })
  }

  // ── 推送路(P3-c2):编号源在渲染层 ──────────────────────────────────────────

  /**
   * 渲染层打开了一份 buffer —— 从这一刻起这份文档的编号源是**渲染层**。
   *
   * ⚠️ **「这个文档已经被按需路 open 过了」是常态,不是边角**:按决策 ㉓(搭便车)
   *    server 正是被 ⌥. / hover 拉起来的,那条路顺手就把文档 open 了。所以这儿碰到
   *    已存在的条目时**不重发 `didOpen`**(server 会回 "already open" 或者更糟:
   *    有的直接把文档状态重置),只把编号权交过去、把内容对齐到渲染层这一版。
   *
   * ⚠️ `args.version` 是渲染层的号,**只落进 `pushVersion` 定序**,不往线上发(见 `docs`
   *    字段的注释)。
   */
  openDoc(args: { absPath: string; text: string; languageId: string; version: number }): void {
    if (this.exited) return
    const uri = pathToFileURL(args.absPath).toString()
    const known = this.docs.get(uri)
    if (known) {
      known.owner = 'push'
      known.pushVersion = args.version
      // 内容已经一致(搭便车下的常见情形:按需路刚拿这份内容问过 ⌥.)—— 只接管编号,
      // 不发通知。发一条内容相同的 didChange 只会让 server 白重分析一遍。
      if (known.text === args.text) return
      known.version += 1
      known.text = args.text
      this.rpc.notify('textDocument/didChange', {
        textDocument: { uri, version: known.version },
        contentChanges: [{ text: args.text }]
      })
      return
    }
    this.docs.set(uri, { version: 1, text: args.text, owner: 'push', pushVersion: args.version })
    this.rpc.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: args.languageId, version: 1, text: args.text }
    })
  }

  /**
   * 渲染层改了内容。节流是**调用方**的事(决策 ㉔:本机 300ms)。
   *
   * ⚠️ `args.version` 拿来和 `pushVersion` 比,**比不过就丢**(迟到的、重放的那一条)。
   *    不丢的话我们本地记的 `text` 会退回到一个旧版本,而下一次"内容没变就不发"是据着
   *    这份记录做判断的 —— 于是真正的那一版再也发不出去。
   *
   * ⚠️ 这儿**不**接管 owner。接管只在 {@link openDoc} 发生 —— 那条路会把内容整份对齐,
   *    而这条路只带一份 delta 的结果,碰上"按需路刚改过"的文档会漏掉中间那一段。
   */
  changeDoc(args: { absPath: string; text: string; version: number }): void {
    if (this.exited) return
    const uri = pathToFileURL(args.absPath).toString()
    const known = this.docs.get(uri)
    // 没 open 过就来 change:丢掉。凭空发一条 didChange,server 那边是未定义行为。
    if (!known) return
    if (args.version <= known.pushVersion) return
    known.pushVersion = args.version
    // 内容没变(比如只是挪了光标)。线上那个号不动 —— 没发出去的东西不该占一个号。
    if (known.text === args.text) return
    known.version += 1
    known.text = args.text
    this.rpc.notify('textDocument/didChange', {
      textDocument: { uri, version: known.version },
      // 全量同步,理由同 syncDoc:增量要在主进程维护逐字符一致的镜像,对不齐又是静默跳错行。
      contentChanges: [{ text: args.text }]
    })
  }

  /** 渲染层关掉了这份 buffer。编号权跟着条目一起没了,下次谁 open 谁重新拿。 */
  closeDoc(absPath: string): void {
    if (this.exited) return
    const uri = pathToFileURL(absPath).toString()
    if (!this.docs.delete(uri)) return
    this.rpc.notify('textDocument/didClose', { textDocument: { uri } })
  }

  /**
   * server 吐诊断了。
   *
   * ⚠️ **`version` 对不上也照报,不丢。** LSP 的 `publishDiagnostics` 带一个可选的
   *    `version`,比我们手上那份旧时很容易想着"过时了,丢掉" —— 但在连续打字时
   *    server 永远落后一两拍,丢的结果是**一条红线都画不出来**。错位最多持续一个
   *    节流周期,下一轮整组覆盖(§17.6)。
   */
  private onPublishDiagnostics(params: unknown): void {
    if (!this.opts.onDiagnostics) return
    if (!params || typeof params !== 'object') return
    const p = params as { uri?: unknown; diagnostics?: unknown }
    if (typeof p.uri !== 'string') return
    if (!Array.isArray(p.diagnostics)) return
    let absPath: string
    try {
      absPath = fileURLToPath(p.uri)
    } catch {
      // server 可能对**项目外**的文件报诊断(标准库、依赖),也可能用非 file: 的 scheme
      // (rust-analyzer 的 `rust-analyzer://`)。转不出路径就不是我们能画的东西。
      return
    }
    this.opts.onDiagnostics(absPath, normalizeDiagnostics(p.diagnostics))
  }

  /** 优雅关闭:shutdown → exit → 兜底 kill。 */
  async dispose(): Promise<void> {
    if (this.closing) return
    this.closing = true
    if (this.exited) return
    try {
      // 关的时候不值得等满 8 秒:一个连 shutdown 都不回的 server,等下去也是白等。
      await this.rpc.request('shutdown', null, 2_000)
      this.rpc.notify('exit', null)
    } catch {
      // 吞掉:下面无论如何都 kill。关进程时抛异常会让调用方(pool 的驱逐)以为驱逐失败,
      // 而其实进程已经不在了。
    }
    // 给它一点时间自己退,不退就杀。不等这一下的话,`exit` 通知可能还没写进管子
    // 进程就被我们干掉了,server 侧会留下"异常终止"的日志,查起来像是我们的 bug。
    await new Promise((r) => setTimeout(r, 300))
    this.transport.kill()
  }

  /**
   * **同步**杀掉,不走 shutdown 握手。
   *
   * ⚠️ 退出 Selena 那条路上只能用这个,不能用 {@link dispose}。`before-quit` 之后
   *    Node 的事件循环就不再跑待定的 Promise 和 timer 了 —— `dispose` 里那句
   *    `await rpc.request('shutdown')` 永远等不到回,后面的 `kill()` 那一行**根本不会执行**。
   *    结果是每个 language server 都变成孤儿进程:用户关掉了 Selena,活动监视器里
   *    还挂着一个吃几百 MB 的 tsserver,而且他没有任何办法把这件事和 Selena 联系起来。
   *    (同一个坑 index.ts 的模拟器那段已经踩过一次,注释就在那儿。)
   */
  kill(): void {
    this.closing = true
    this.transport?.kill()
  }

  /** 留最后那几 KB。头部而不是尾部 —— 起不来的原因总在第一行,刷屏的内容在后面。 */
  private keepStderr(chunk: Buffer): void {
    if (this.stderrBytes >= STDERR_KEEP_BYTES) return
    this.stderrBuf.push(chunk)
    this.stderrBytes += chunk.length
  }

  stderr(): string {
    return Buffer.concat(this.stderrBuf).toString('utf8').slice(0, STDERR_KEEP_BYTES)
  }
}

/** 1-based(我们)→ 0-based(LSP)。**全文件只有这一处**做这个方向的转换。 */
function toLspPosition(line: number, column: number): LspPosition {
  return { line: Math.max(0, line - 1), character: Math.max(0, column - 1) }
}

/** 0-based(LSP)→ 1-based(我们)。**全文件只有这一处**做这个方向的转换。 */
function fromLspPosition(p: LspPosition): { line: number; column: number } {
  return { line: (p?.line ?? 0) + 1, column: (p?.character ?? 0) + 1 }
}

/**
 * `textDocument/definition` 的返回**有三种形状**,规范允许 server 任选:
 *   ① `Location`        —— 单个 `{uri, range}`
 *   ② `Location[]`      —— 一串
 *   ③ `LocationLink[]`  —— `{targetUri, targetSelectionRange, targetRange}`(我们开了
 *                           `linkSupport: true`,所以这种会来)
 * 外加 `null` / `[]` 两种"没有定义"。
 *
 * `textDocument/references` 规范上只回 `Location[] | null`,但这个函数单个对象也认 ——
 * 实测有的 server 在 references 上也会回单个对象,两条请求共用同一套归一化逻辑最省心,
 * 多认一种形状不会把什么认错。
 *
 * ⚠️ 只处理其中一两种是这条路上最经典的坑:表现是**某些语言好好的,换个 server 就永远
 *    跳不动**,而且不报错(拿到对象却读不出 uri,就当成空结果了)。能认的形状都要认。
 */
function normalizeLocations(raw: RawLocation | RawLocation[] | null): ClientLocation[] {
  if (!raw) return []
  const arr = Array.isArray(raw) ? raw : [raw]
  const out: ClientLocation[] = []
  for (const r of arr) {
    if (!r) continue
    const uri = r.uri ?? r.targetUri
    // LocationLink 优先取 targetSelectionRange(符号名本身),没有才退回整个定义范围。
    const range = r.range ?? r.targetSelectionRange ?? r.targetRange
    if (!uri || !range) continue
    let absPath: string
    try {
      absPath = fileURLToPath(uri)
    } catch {
      // 不是 file:// 的 URI(有的 server 会回 `jdt://`、`sourcekit-lsp:` 这类自定义 scheme
      // 指向反编译出来的内容)。我们落不了地,跳过 —— 但别当成错误,它只是够不到。
      continue
    }
    const { line, column } = fromLspPosition(range.start)
    out.push({ absPath, line, column })
  }
  return out
}

/**
 * `textDocument/documentSymbol` 的返回**有两种形状**,和 definition 的三种同类:
 *   ① 层级 `DocumentSymbol[]` —— 带 `children`,没有 `location` 字段
 *   ② 扁平 `SymbolInformation[]` —— 带 `location`,没有 `children`
 *
 * ⚠️ 判别只能靠**有没有 `location` 字段**,不能靠「有没有 children」——层级形状的叶子
 *    节点(没有子符号的函数/字段)同样没有 children,拿它当判据会把叶子节点误判成扁平形状。
 *
 * 两种都展平成一维数组:层级形状递归展平,`depth` 是递归深度(顶层 0),`container` 是
 * 父节点的 `name`;扁平形状 `depth` 一律 0,`container` 取 `containerName`。
 *
 * 位置:层级形状优先取 `selectionRange.start`(符号名本身,和 definition 的
 * LocationLink 同一个道理),没有才退 `range.start`;扁平形状取 `location.range.start`。
 * 整个符号的 `range` 单独带一份(见 shared/lsp.ts)。
 */
function normalizeSymbols(raw: Array<RawDocumentSymbol | RawSymbolInformation> | null): ClientSymbol[] {
  if (!raw) return []
  const out: ClientSymbol[] = []
  const rangeOf = (r: RawDocumentSymbol['range'] | undefined): Pick<ClientSymbol, 'range'> => {
    if (!r?.start || !r.end) return {}
    const [s, e] = [fromLspPosition(r.start), fromLspPosition(r.end)]
    return { range: { startLine: s.line, startColumn: s.column, endLine: e.line, endColumn: e.column } }
  }

  function walk(items: Array<RawDocumentSymbol | RawSymbolInformation>, depth: number, container?: string): void {
    for (const item of items) {
      if (!item) continue
      if ('location' in item && item.location) {
        // 扁平形状:SymbolInformation。
        const { line, column } = fromLspPosition(item.location.range.start)
        out.push({
          name: item.name,
          kind: item.kind,
          container: item.containerName,
          line,
          column,
          depth: 0,
          ...rangeOf(item.location.range)
        })
        continue
      }
      // 层级形状:DocumentSymbol。
      const sym = item as RawDocumentSymbol
      const pos = sym.selectionRange?.start ?? sym.range?.start
      if (!pos) continue
      const { line, column } = fromLspPosition(pos)
      out.push({ name: sym.name, kind: sym.kind, container, line, column, depth, ...rangeOf(sym.range) })
      if (sym.children?.length) walk(sym.children, depth + 1, sym.name)
    }
  }

  walk(raw, 0)
  return out
}

/**
 * `hover.contents` **有三种形状**,外加任意一种的数组:
 *   ① `string`                             —— 老的 MarkedString
 *   ② `{ language, value }`                —— 老的 MarkedString 对象形式,包成对应语言的代码块
 *   ③ `{ kind: 'markdown'|'plaintext', value }` —— MarkupContent
 *
 * ⚠️ `plaintext` 不能当 markdown 直接拼进去 —— 里面的 `*`/`_` 会被当成 markdown 的
 *    格式符,把一段说明文字渲染成一堆斜体/粗体乱码。必须包成代码块。`markdown` 原样透传。
 *
 * 全部归一成一个 markdown 字符串,多段之间用 `\n\n---\n\n` 隔开(渲染层不合并成一段:
 * 两个 server 说的可能互相矛盾,拼在一起会读成一句自相矛盾的话)。全空回 null。
 */
/**
 * `textDocument/prepareRename` 的返回**有四种形状**:
 *   ① `Range`                        —— 光秃秃一个 `{start, end}`
 *   ② `{ range, placeholder }`       —— 多给一个"原来那个词"
 *   ③ `{ defaultBehavior: true }`    —— 3.16 加的:「能改,位置你自己按词边界算」
 *   ④ `null`                         —— **明确说这儿不能改名**
 *
 * ⚠️ ③ 和 ④ 最容易被折成同一件事(都没有 range),但它们是**相反**的答案:
 *    ③ 是"能改",④ 是"不能改"。折在一起的后果二选一 —— 要么把能改的拒掉
 *    (用户按 ⌥⇧R 永远被告知"这儿不能改名"),要么把不能改的放过去(他敲完新名字、
 *    按完回车,才在 `rename` 那一步撞一条看不懂的 server 错误)。
 *    所以 `canRename` 是独立的一格,不是 `range !== null` 推出来的。
 *
 * ⚠️ ① 和 ② 的判别靠**有没有 `start` 字段**,不能靠"有没有 range":形状 ② 里
 *    `range` 可能缺席(有的 server 只给 placeholder),那时它仍然是 ②。
 */
function normalizePrepareRename(raw: RawPrepareRename): ClientPrepareRename {
  // ④ null —— server 明确说不能改。唯一一处 canRename 为 false。
  if (!raw) return { range: null, placeholder: null, canRename: false }

  const asRange = (r: RawRange | undefined): ClientPrepareRename['range'] => {
    if (!r?.start || !r?.end) return null
    const s = fromLspPosition(r.start)
    const e = fromLspPosition(r.end)
    return { startLine: s.line, startColumn: s.column, endLine: e.line, endColumn: e.column }
  }

  // ① 光秃秃一个 Range:它自己就带 start/end。
  if ('start' in raw) return { range: asRange(raw as RawRange), placeholder: null, canRename: true }

  const o = raw as { range?: RawRange; placeholder?: string; defaultBehavior?: boolean }
  // ③ `{ defaultBehavior }`:**能改**,只是位置不给。注意 `defaultBehavior: false` 在规范里
  //    的意思也不是"不能改",它只是"别用默认的词边界算法" —— 真正的拒绝只有 null 一种。
  // ② `{ range, placeholder }`:两样都尽量取。
  return {
    range: asRange(o.range),
    placeholder: typeof o.placeholder === 'string' && o.placeholder ? o.placeholder : null,
    canRename: true
  }
}

/**
 * `textDocument/rename` 回的 `WorkspaceEdit` —— **两种互斥的装法**:
 *   ① `changes`          —— `{ "file:///a.ts": [TextEdit, …] }`,老装法
 *   ② `documentChanges`  —— 一个数组,元素要么是 `TextDocumentEdit`(带 textDocument+edits),
 *                           要么是文件级操作(`kind: 'create'|'rename'|'delete'`)
 *
 * ⚠️ **两样都给的时候只能认 `documentChanges`,不许合并。** 规范原话就是这样,而且后果
 *    具体得吓人:同一次改名的同一处改动会在两边各出现一次,合并 = 落盘两遍。
 *    `foo` → `bar` 改两遍,第二遍的区间是按**改之前**的偏移算的 —— 砍在新文本中间,
 *    文件就坏了,而**两边都不报错**。(去重也救不了:两份 edit 的区间可能只是部分重叠。)
 *
 * ⚠️ 文件级操作(建/删/改名文件)**一件都不执行**,只数个数。第一道闸在握手时的
 *    `resourceOperations: []`(请求 server 别发),这里是第二道(它发了也不执行)。
 *    理由在 shared/lsp.ts 改名那一节的 ② —— 静默跳过会让人看到"改好了"而工程编译不过。
 *
 * ⚠️ 同一个文件里的改动**从后往前排**。从前往后应用的话,第二处 edit 的行列号已经被
 *    第一处挪过了 —— 又是一种不报错的坏法。排序在这儿做一次,下游两条落盘路
 *    (Monaco 的 executeEdits / 写磁盘)就都能原样用。
 */
function normalizeWorkspaceEdit(raw: RawWorkspaceEdit | null): ClientWorkspaceEdit {
  const edits: ClientTextEdit[] = []
  let fileOps = 0
  if (!raw) return { edits, fileOps }

  const push = (uri: string | undefined, list: RawTextEdit[] | undefined): void => {
    if (!uri || !Array.isArray(list)) return
    let absPath: string
    try {
      absPath = fileURLToPath(uri)
    } catch {
      // 不是 file:// 的 URI(`jdt://` 这类反编译出来的内容)。落不了地,跳过 ——
      // 和 normalizeLocations 同一个取舍:够不到,不是错误。
      return
    }
    for (const e of list) {
      if (!e?.range?.start || !e.range.end || typeof e.newText !== 'string') continue
      const s = fromLspPosition(e.range.start)
      const en = fromLspPosition(e.range.end)
      edits.push({
        absPath,
        startLine: s.line,
        startColumn: s.column,
        endLine: en.line,
        endColumn: en.column,
        newText: e.newText
      })
    }
  }

  if (Array.isArray(raw.documentChanges)) {
    for (const dc of raw.documentChanges) {
      if (!dc) continue
      // 文件级操作:`kind` 是 'create' / 'rename' / 'delete'。它们**没有** edits 字段。
      if (typeof dc.kind === 'string') {
        fileOps += 1
        continue
      }
      push(dc.textDocument?.uri, dc.edits)
    }
  } else if (raw.changes) {
    // ⚠️ `else if` —— 见上面那条 ⚠️。两份都吃就是同一处改两遍。
    for (const [uri, list] of Object.entries(raw.changes)) push(uri, list)
  }

  // 同一个文件内从后往前。不同文件之间按路径排,只是为了让结果**稳定**(两次同样的
  // 改名给出一模一样的清单),界面上那张预览表才不会每次顺序都不一样。
  edits.sort((a, b) =>
    a.absPath !== b.absPath
      ? a.absPath < b.absPath
        ? -1
        : 1
      : b.startLine !== a.startLine
        ? b.startLine - a.startLine
        : b.startColumn - a.startColumn
  )
  return { edits, fileOps }
}

function normalizeHover(raw: RawHover | null): string | null {
  if (!raw?.contents) return null
  const items = Array.isArray(raw.contents) ? raw.contents : [raw.contents]
  const parts: string[] = []
  for (const item of items) {
    if (item == null) continue
    if (typeof item === 'string') {
      if (item.trim()) parts.push(item)
      continue
    }
    if ('kind' in item) {
      if (!item.value) continue
      parts.push(item.kind === 'plaintext' ? '```\n' + item.value + '\n```' : item.value)
      continue
    }
    if ('value' in item) {
      if (!item.value) continue
      parts.push('```' + (item.language ?? '') + '\n' + item.value + '\n```')
    }
  }
  return parts.length > 0 ? parts.join('\n\n---\n\n') : null
}

/**
 * server 吐的诊断 → 我们的 {@link LspDiagnostic}。
 *
 * 两件事在这儿定死,各自对应一种"不报错地给错答案":
 *
 * ① **0-based → 1-based**(顶注 ①)。全文件只有 `fromLspPosition` 这一处做转换。
 *
 * ② **severity 的数字 → 字符串**(见 `LSP_SEVERITY`)。`severity` 在 LSP 里是**可选**的,
 *    server 真的会漏发 —— 漏发时按规范当 `error`。缺省落在 `'error'` 而不是最轻那档,
 *    因为把一条错误显示成提示,用户会直接忽略它。
 *
 * ⚠️ 坏掉的条目**逐条跳过**,不是整包作废:一包诊断是某个文件的全量快照,整包丢掉在
 *    下游等价于"这个文件干净了",已有的红线会被清空(同 preload 那条 coerce 的理由)。
 */
function normalizeDiagnostics(raw: unknown[]): LspDiagnostic[] {
  const out: LspDiagnostic[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const d = item as {
      range?: { start?: { line?: unknown; character?: unknown }; end?: { line?: unknown; character?: unknown } }
      severity?: unknown
      code?: unknown
      source?: unknown
      message?: unknown
    }
    if (typeof d.message !== 'string' || !d.message) continue
    const s = d.range?.start
    const e = d.range?.end
    if (typeof s?.line !== 'number' || typeof s?.character !== 'number') continue
    if (typeof e?.line !== 'number' || typeof e?.character !== 'number') continue
    const start = fromLspPosition({ line: s.line, character: s.character })
    const end = fromLspPosition({ line: e.line, character: e.character })
    const sev = typeof d.severity === 'number' ? (LSP_SEVERITY[d.severity] ?? 'error') : 'error'
    out.push({
      line: start.line,
      column: start.column,
      endLine: end.line,
      endColumn: end.column,
      severity: sev,
      message: d.message,
      // ts 给的是数字(2304),eslint 给的是规则名。统一成字符串,显示层不用再判类型。
      code: typeof d.code === 'string' ? d.code : typeof d.code === 'number' ? String(d.code) : null,
      source: typeof d.source === 'string' ? d.source : null
    })
  }
  return out
}
