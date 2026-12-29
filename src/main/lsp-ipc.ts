// ─────────────────────────────────────────────────────────────────────────────
// 语言服务(LSP)的 IPC 口 —— 多 server 聚合、去重、失败隔离。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §3.4 / §9 / §11 / §12.4。
//
// ## 这一层只做三件事,别往里塞第四件
//
//  ① **决定问谁**:后缀 → 条目 → root → 可执行文件,四步里任何一步落空都是 §11 那张表里
//     的一行,不是一个异常。
//  ② **同时问,各自失败**:§3.4 的核心语义 —— 一个文件被多个 server 认领是**常态**。
//     VSCode 的做法是全部调用、并发、合并,一个 provider 抛了不影响别人。照抄。
//  ③ **合并去重**:这是我们**刻意偏离 VSCode** 的一处。VSCode 原样保留重复项(它的
//     peek 界面能一眼看出"两个 provider 指向同一处"),我们的落点是一个 helm 单子 ——
//     两条长得一模一样的候选在单子上是纯噪声,用户选哪条都一样。所以按
//     `(path, line, column)` 去重,但 `asked` 里仍然记着问过谁(「谁都没说有」和
//     「压根没问」在屏幕上是两句话)。
//
// 不做的:**不打开文件**。跳不跳、跳到哪儿是渲染层的事(`pushJumpFor` 推环 →
// `openFileMentionAt` 落点),主进程一碰这件事,⌥. 和 Monaco 两条入口就会各自长出一套
// 跳转策略来。
//
// ## ⚠️ 远程项目:server 起在**执行节点**上(§12)
//
// 2026-10-21 之前这儿写的是「远程项目禁掉跳转,而且要说出来」。那条限制已经没有了。
//
// 判据仍然是 §12.4 ② 那条(这个仓库**为这个错误付过两次补丁的代价**,见
// `harness-degrade.ts`):**「界面上给不给用户这个操作」,不是「进程起在哪台机器上」**。
// 按后者判的话远程项目的一切都该禁掉,包括那些明明能用的 —— 而语言服务恰恰是能用的,
// 只要 server 跟着源码一起待在节点上(§12.1:它要读源码、跑编译器、建索引,
// 在 mac 上起一个去服务 VM 里的项目**不是慢,是看不见文件**)。
//
// 所以这边的远程分支只做一件事:把「哪个项目、哪个文件、开关是什么样」送过去,
// 节点那侧(`harness/node/lsp.ts`)转调 `lsp/ask.ts` —— **和本机档同一份实现**。
//
// ⚠️ 那一趟**没说成话**的时候(VM 没开、节点比控制面旧、回包形状不对)仍然要**说出来**,
//    而且四种分开说(`LspProblem.remote-failed`)。静默回空的后果是最坏的那种:用户在
//    VM 项目里按 ⌥. 什么都没发生,他会以为"这个符号没有定义",而真相可能只是 VM 没开机。

import { ipcMain, app } from 'electron'
import { CH } from '../shared/api/channels'
import type {
  LspApplyRenameRequest,
  LspApplyRenameResult,
  LspDefinitionRequest,
  LspDefinitionResult,
  LspDocCloseRequest,
  LspDocState,
  LspDocStatePush,
  LspDocSyncRequest,
  LspDownloadAsk,
  LspDownloadConsent,
  LspHoverRequest,
  LspHoverResult,
  LspInstallOutcome,
  LspInstallProgress,
  LspKnownEntry,
  LspPositionRequest,
  LspPrepareRenameResult,
  LspProblem,
  LspReferencesRequest,
  LspReferencesResult,
  LspRenameRequest,
  LspRenameResult,
  LspServerStatus,
  LspStatus,
  LspSymbolsRequest,
  LspSymbolsResult,
  LspTextEdit
} from '../shared/lsp'
import { dirForRequest, harnessForRequest, idForRequest, listProjects, projectLsp, setProjectLsp } from './projects'
import { isRemoteHarness, listHarnessRecords } from './harness-store'
import { machineKeyOf } from './machine-key'
import { remoteFsTry } from './harness/remote-fs'
// 「那台引擎的沙箱根是什么」—— 跨机器查装机情况时拿它当 root。会**先把节点叫起来**,
// 所以只在 status/install 这两条显式操作上用,不往每趟跳转请求里放。
import { remoteCwdRoot } from './harness/registry'
// ⚠️ 落盘走它,不自己 `writeFileSync` —— 这是整个 fs 层**唯一**决定「本机还是远端」
//    的地方,也是 `expectMtime` 冲突检测唯一的入口(见 `applyRename` 的注释)。
import { rewriteIoFor } from './fs-ipc'
import type { NodeRpcRequest, RemoteFsFailure } from './harness-fs'
import type { LspGates } from './harness/node/lsp'
import { builtinSpecs, resolveCommand, specsForFile } from './lsp/catalog'
import { builtinKeywords, knownServers } from './lsp/known'
import { addServer, readAdded, removeServer } from './lsp/added'
import { LspPool } from './lsp/pool'
import { DEFAULT_REQUEST_TIMEOUT_MS } from './lsp/client'
import { DocBuffers } from './lsp/doc-buffers'
import { RemoteDiagnostics } from './lsp/remote-diagnostics'
import {
  lspDownloadConsent,
  lspGloballyEnabled,
  setLspDownloadConsent,
  setLspGloballyEnabled
} from './lsp/settings'
// ⚠️ 「问 server」那一段住在 `lsp/ask.ts` —— **控制面和执行节点跑的是同一份**。
//    那个文件的顶注写了为什么(两份实现分叉的表现是"同一个项目在 VM 里结果不一样",
//    而且两边都不报错)。这边只留「这台机器上的设置说给不给问」。
import {
  absFor,
  askDefinition,
  askHover,
  askPrepareRename,
  askReferences,
  askRename,
  askSymbols,
  dedupe,
  fillPreviews,
  PREVIEW_MAX_CHARS,
  problemFor,
  realDir,
  REFERENCE_LIMIT,
  specsFor,
  toLocation,
  within,
  type AskSite
} from './lsp/ask'
import { thisPlatform } from './lsp/download'
import { installServer, probeRuntimes, probeToolchains } from './lsp/install'
import { broadcast as fanout } from './fanout'

const pool = new LspPool({
  onCrash: ({ serverId, root, code }) => {
    // 只记一行。真正要让用户看见的是**下一次请求**里的 problem —— 崩溃发生在
    // 没人看着的时候弹一个全局提示,是在他正打字的时候插一句他此刻帮不上忙的话。
    console.warn(`[lsp] ${serverId} @ ${root} 退出,code=${code}`)
    // 诊断是**例外**:它已经画在屏幕上了。不收走的话那组红线会一直挂着,而且再也不更新
    // (见 `DocBuffers.clear`)。这不是"弹一句话",是把一个已经失效的东西擦掉。
    docBuffers.clear({ serverId, root })
  },
  // ⚠️ 箭头函数不是摆设:`docBuffers` 在这个文件更下面才声明(它要 `pool` 当入参),
  //    写成 `onDiagnostics: docBuffers.publish` 会在模块初始化时就撞上 TDZ。
  onDiagnostics: (info) => docBuffers.publish(info)
})

/**
 * **同步**杀光所有 server 进程。退出 Selena 时 `before-quit` 叫。
 *
 * ⚠️ 同步,不是 `await pool.disposeAll()` —— 见 `LspClient.kill` 的注释:
 *    `before-quit` 之后待定的 Promise 不再跑,优雅关闭那条路会停在第一个 await 上,
 *    留下一堆吃着几百 MB 的孤儿 server。
 */
export function killLspServers(): void {
  pool.killAll()
}

// ── 开关(§9 的三档交叉) ───────────────────────────────────────────────────────

/**
 * 这个项目的这个 server 此刻是什么状态。
 *
 * 三态,不是布尔 —— 见 `ProjectLspSettings` 的注释。`'unset'` 该弹「这个项目要开
 * <server 名> 吗」,`'off'` 是用户已经说过不要了,再问就是骚扰。
 */
function serverGate(projectId: string, serverId: string): 'on' | 'off' | 'unset' {
  const v = projectLsp(projectId)?.servers?.[serverId]
  return v === true ? 'on' : v === false ? 'off' : 'unset'
}

/**
 * 这个项目的**总**开关(§9 第二档)。缺席 = 跟随全局(= 开)。
 *
 * ⚠️ 刻意**不**把它折进 `serverGate` —— 折进去的话"项目整个关着"会伪装成"这个 server
 *    关着",于是屏幕上说的是「typescript 在这个项目上是关着的」,用户去设置页找那一个
 *    server 的开关、发现它好端端开着,只能得出"程序坏了"的结论。两档关着的原因不同,
 *    说出来的话就必须不同(§11)。
 */
function projectEnabled(projectId: string): boolean {
  return projectLsp(projectId)?.enabled !== false
}

// ── 「这台机器上的设置说给不给问」—— 四个请求共用的前半段 ──────────────────────

/**
 * 问 server **之前**这台机器上的设置说了算的那几件事。
 *
 * 四条路(definition / references / documentSymbol / hover)共用它,然后把算出来的
 * `AskSite` 交给 `lsp/ask.ts` —— **那一半控制面和执行节点跑的是同一份**。
 * 这一半不能共用,因为它问的全是"这台机器上的设置":全局开关、项目注册表、
 * 项目×server 的三档开关。节点上没有这些东西,也不该有(存了就是第二处真相)。
 *
 * 早退的顺序**有意义,别重排**(每一条都在 §11 那张表上,而且先命中的那条才是真话):
 *   全局关 → 没有项目 → 项目关 → 远程 → 这个后缀没有条目
 * 比如远程项目要排在"装没装"前面 —— 远程项目上装没装**这台**机器根本不重要,
 * 报「没装」会让用户去装一个装了也没用的东西。
 */
type Precheck =
  | { ok: false; problems: LspProblem[] }
  | { ok: true; where: 'local'; site: AskSite }
  /**
   * 项目在执行节点上(§12.1):**server 要在那台机器上起**,因为源码在那台机器上。
   * 这儿只负责把「哪个项目、哪个文件、开关是什么样」送过去。
   */
  | { ok: true; where: 'remote'; harnessId: string; root: string; path: string; gates: LspGates }

/**
 * 这个项目的开关表,拍平成节点认的形状。
 *
 * ⚠️ 只放**明确表过态**的(`true`/`false`)。没表过态的不放 —— 节点那边缺席按 `'unset'` 办,
 *    于是会回一条 `needs-opt-in`,和本机档第一次按 ⌥. 完全同一条路。
 *    补一个 `'on'` 进去的话,用户还没答应就在 VM 里起进程了。
 */
function gatesFor(projectId: string): LspGates {
  const servers = projectLsp(projectId)?.servers ?? {}
  const out: LspGates = {}
  for (const [id, v] of Object.entries(servers)) {
    if (v === true) out[id] = 'on'
    else if (v === false) out[id] = 'off'
  }
  return out
}

async function precheck(req: { path: string; projectId?: string }): Promise<Precheck> {
  const no = (problems: LspProblem[]): Precheck => ({ ok: false, problems })

  if (!lspGloballyEnabled()) return no([{ kind: 'globally-disabled' }])

  const dir = dirForRequest(req.projectId)
  if (!dir) return no([])
  const projectId = idForRequest(req.projectId)
  // 项目整个关着 ⇒ 一条,不是每个 server 各一条(见 `projectEnabled` 的注释)。
  if (!projectEnabled(projectId)) return no([{ kind: 'project-disabled' }])

  // ⚠️ 远程这一支**必须在这儿分叉,而且要赶在所有碰本机文件系统的代码前面**:
  //    下面 `realDir` 走的是 `realpathSync`,而 `dir` 是**节点上的**路径 —— 在控制面
  //    这台机器上它多半根本不存在,解出来是原样返回(catch 那支),接着 `specsFor` 去读
  //    一个不存在的 `.selena/lsp.json`、`specsForFile` 拿空条目表一匹配就回 `no-spec`。
  //    那条路的终点是一句「这个后缀没有语言服务条目」—— 一句**彻底的假话**,而且
  //    它不报错,只是静静地把 VM 项目的跳转变成"不支持这种文件"。
  const harnessId = harnessForRequest(req.projectId)
  if (isRemoteHarness(harnessId)) {
    return { ok: true, where: 'remote', harnessId, root: dir, path: req.path, gates: gatesFor(projectId) }
  }

  const root = realDir(dir)
  const absPath = absFor(root, req.path)

  const { specs } = await specsFor(root, app.getPath('userData'))
  const matched = specsForFile(specs, absPath)
  if (matched.length === 0) {
    const i = absPath.lastIndexOf('.')
    return no([{ kind: 'no-spec', ext: i >= 0 ? absPath.slice(i) : absPath }])
  }

  return {
    ok: true,
    where: 'local',
    site: {
      root,
      absPath,
      specs: matched,
      userDataDir: app.getPath('userData'),
      pool,
      gateOf: (serverId) => serverGate(projectId, serverId)
    }
  }
}

/**
 * 把一条请求送到执行节点上问,回已验形状的结果。
 *
 * ⚠️ 失败时回的是 `empty` + **一条说得出缘由的 problem**,不是空结果。
 *    静默回空的后果是最坏的那种:用户在 VM 项目里按 ⌥. 什么都没发生,他会以为
 *    "这个符号没有定义",而真相可能只是 VM 没开机。
 */
async function remoteAsk<T extends { asked: string[]; problems: LspProblem[] }>(
  pre: Extract<Precheck, { where: 'remote' }>,
  rest:
    | {
        op: 'lsp.definition' | 'lsp.references' | 'lsp.hover' | 'lsp.prepareRename'
        line: number
        column: number
        text: string
        includeDeclaration?: boolean
      }
    | { op: 'lsp.rename'; line: number; column: number; text: string; newName: string }
    | { op: 'lsp.symbols'; text: string },
  empty: T
): Promise<T> {
  // ⚠️ `extraIds` 是「我在设置页加过哪些语言」那串 id。**非带不可**:那份名单记在
  //    控制面的 `userData/lsp/servers.json` 里,节点读的是它自己的 `~/.selena-lsp`,
  //    看不见这一份。不带的话,用户加了 Kotlin、在 VM 项目里按 ⌥. ,节点会回
  //    「这个后缀没有条目」—— 而设置页上那一行明明写着 Kotlin 装好了。
  //
  // ⚠️ 带的只有 **id**。整条 spec 过线 = 控制面说了算的 `argv` 在节点上被 spawn,
  //    那就是一个任意命令执行端点(§12.5 的红线)。
  const req = {
    ...rest,
    root: pre.root,
    path: pre.path,
    gates: pre.gates,
    extraIds: await readAdded(app.getPath('userData'))
  }
  // ⚠️ 这个断言只是把 `op` 的 union 钉成一个字面量好让 `remoteFsTry` 的泛型收敛 ——
  //    **回包并没有因此被信任**:`remote-fs.ts` 的 COERCE 表照常逐字段验形状,
  //    验不过会走到下面 `!r.ok` 那支(`malformed`)。
  const r = await remoteFsTry(pre.harnessId, req as Extract<NodeRpcRequest, { op: 'lsp.definition' }>)
  if (!r.ok) return { ...empty, problems: [remoteProblem(pre.harnessId, r.failure)] }
  return (r.value as unknown as T | null) ?? empty
}

/**
 * 一趟远程 RPC 没说成话 → §11 那张表里的一行。
 *
 * ⚠️ 四种 `why` 分开报,理由在 `LspProblem` 的 `remote-failed` 注释里:它们的修法
 *    毫无关系,合成一句「远程跳转失败」会让人去重启 VM,而最常见的那种(节点比控制面旧)
 *    真正要做的只是断开重连一次。
 */
function remoteProblem(harnessId: string, failure: RemoteFsFailure): LspProblem {
  switch (failure.kind) {
    case 'unreachable':
      return { kind: 'remote-failed', harnessId, why: 'unreachable' }
    case 'stale-node':
      return { kind: 'remote-failed', harnessId, why: 'stale-node', detail: failure.op }
    case 'refused':
      return { kind: 'remote-failed', harnessId, why: 'refused', detail: failure.reason }
    default:
      return { kind: 'remote-failed', harnessId, why: 'malformed' }
  }
}

// ── 跳定义 ──────────────────────────────────────────────────────────────────────

async function definition(req: LspDefinitionRequest): Promise<LspDefinitionResult> {
  const pre = await precheck(req)
  if (!pre.ok) return { locations: [], asked: [], problems: pre.problems }
  if (pre.where === 'remote') {
    return remoteAsk<LspDefinitionResult>(pre, { op: 'lsp.definition', line: req.line, column: req.column, text: req.text }, {
      locations: [],
      asked: [],
      problems: []
    })
  }
  return askDefinition(pre.site, req)
}



// ── 找引用(⌥⇧/) ───────────────────────────────────────────────────────────────


async function references(req: LspReferencesRequest): Promise<LspReferencesResult> {
  const pre = await precheck(req)
  if (!pre.ok) return { references: [], asked: [], problems: pre.problems }
  if (pre.where === 'remote') {
    return remoteAsk<LspReferencesResult>(
      pre,
      {
        op: 'lsp.references',
        line: req.line,
        column: req.column,
        text: req.text,
        ...(req.includeDeclaration === undefined ? {} : { includeDeclaration: req.includeDeclaration })
      },
      { references: [], asked: [], problems: [] }
    )
  }
  return askReferences(pre.site, req)
}

// ── 文件内跳符号(⌥M j s) ───────────────────────────────────────────────────────

async function symbols(req: LspSymbolsRequest): Promise<LspSymbolsResult> {
  const pre = await precheck(req)
  if (!pre.ok) return { symbols: [], asked: [], problems: pre.problems }
  if (pre.where === 'remote') {
    return remoteAsk<LspSymbolsResult>(pre, { op: 'lsp.symbols', text: req.text }, { symbols: [], asked: [], problems: [] })
  }
  return askSymbols(pre.site, req)
}

// ── 悬停说明(鼠标) ─────────────────────────────────────────────────────────────

async function hover(req: LspHoverRequest): Promise<LspHoverResult> {
  const pre = await precheck(req)
  if (!pre.ok) return { hovers: [], asked: [], problems: pre.problems }
  if (pre.where === 'remote') {
    // ⚠️ hover 这条**吞掉远程失败**,和它吞掉 `needs-opt-in` 是同一个理由:鼠标划过就
    //    触发。VM 睡着的时候在代码上扫一眼就弹十几张「引擎连不上」,那不是提示是骚扰。
    //    ⌥. 那条路会把同一件事说清楚 —— 用户真想跳的时候一定会按它。
    const r = await remoteAsk<LspHoverResult>(pre, { op: 'lsp.hover', line: req.line, column: req.column, text: req.text }, {
      hovers: [],
      asked: [],
      problems: []
    })
    return r.problems.some((p) => p.kind === 'remote-failed') ? { hovers: [], asked: [], problems: [] } : r
  }
  return askHover(pre.site, req)
}

// ── 改名(⌥⇧R) ─────────────────────────────────────────────────────────────────
//
// 三步,**三条通道**,中间那一步的产物要先给用户看一眼:
//
//   ① `prepareRename` —— 这儿能不能改?输入框预填什么?
//   ② `rename`        —— 问出一份**还没落盘**的改动清单。
//   ③ `applyRename`   —— 只把**没开着**的那些文件写磁盘(开着的由渲染层 executeEdits)。
//
// ⚠️ ③ 为什么不并进 ②:主进程不知道哪些 buffer 开着、哪些是脏的。②就落盘的话,一个
//    有未保存改动的文件会被磁盘上那份旧内容覆盖 —— 而且更坏:edits 的行列号是按**脏
//    buffer** 算出来的,拿去改旧内容改的是**错的位置**,两边都不报错。

async function prepareRename(req: LspPositionRequest): Promise<LspPrepareRenameResult> {
  const pre = await precheck(req)
  // ⚠️ 早退这一格 `canRename: true`,不是 false。这儿的 false 在契约里的意思是
  //    「server 明确说这个位置不能改」,而此刻我们**一个 server 都没问到**(全局关着、
  //    项目没注册…)。报 false 会让界面说出「这儿不能改名」—— 一句假话,而真话
  //    (在 `problems` 里)会因为那句话根本不显示。
  const empty = { range: null, placeholder: null, canRename: true, by: null }
  if (!pre.ok) return { ...empty, asked: [], problems: pre.problems }
  if (pre.where === 'remote') {
    return remoteAsk<LspPrepareRenameResult>(
      pre,
      { op: 'lsp.prepareRename', line: req.line, column: req.column, text: req.text },
      { ...empty, asked: [], problems: [] }
    )
  }
  return askPrepareRename(pre.site, req)
}

async function rename(req: LspRenameRequest): Promise<LspRenameResult> {
  const empty = { edits: [], by: null, refusedFileOps: 0, refusedOutside: 0 }
  const pre = await precheck(req)
  if (!pre.ok) return { ...empty, asked: [], problems: pre.problems }
  if (pre.where === 'remote') {
    return remoteAsk<LspRenameResult>(
      pre,
      { op: 'lsp.rename', line: req.line, column: req.column, text: req.text, newName: req.newName },
      { ...empty, asked: [], problems: [] }
    )
  }
  return askRename(pre.site, req)
}

/**
 * 把一份改动清单写到磁盘上。
 *
 * **两段式,中间不交叉**:先把要改的文件全读进来、在内存里改完;**一份读不到就整件事
 * 不做**(一个字节都不写)。然后才逐份写。
 *
 * ⚠️ 为什么要分两段:改名这件事最怕的不是失败,是**改了一半**。先写后读的话,第三份
 *    文件读不到时前两份已经改了,工程编译不过,而用户手里没有"该回滚哪几份"的信息。
 *    分两段之后,唯一还会留下一半的是写那一段 —— 而那一段的失败(mtime 冲突)每一份
 *    都会落到 `conflicts` / `failed` 名单上,界面说得出话。
 *
 * ⚠️ 走的是 `rewriteIoFor` —— 这个仓库里「本机还是远端」**唯一**的判断点,也是
 *    `fs.write` + `expectMtime` 冲突检测**唯一**的入口。自己 `writeFileSync` 一份
 *    的后果是:AI 在这几十毫秒里改过的文件被我们按旧内容整份盖掉,悄无声息。
 */
async function applyRename(req: LspApplyRenameRequest): Promise<LspApplyRenameResult> {
  const out: LspApplyRenameResult = { ok: false, written: [], conflicts: [], failed: [] }
  const io = rewriteIoFor(req.projectId)
  if (!io) return out

  // 按文件分组。清单本身已经是"同一文件内从后往前"排好的(askRename 排的),分组时
  // **保持原顺序** —— 重排一次就等于把那道保证作废。
  const byFile = new Map<string, LspTextEdit[]>()
  for (const e of req.edits) {
    const list = byFile.get(e.path)
    if (list) list.push(e)
    else byFile.set(e.path, [e])
  }
  if (byFile.size === 0) return { ...out, ok: true }

  // ── 第一段:全读进来、全改完,一个字节都不写 ──
  const staged: { path: string; content: string; mtime: number }[] = []
  for (const [path, edits] of byFile) {
    const r = await io.read(path)
    // ⚠️ `truncated` 也要拒。二进制/超上限的那份 `content` 是**截断过的** ——
    //    照它写回去等于把文件后半截删了,而这一步本来只想改几个标识符。
    if (!r || r.truncated) {
      out.failed.push(path)
      continue
    }
    const next = applyEdits(r.content, edits)
    if (next === null) {
      out.failed.push(path)
      continue
    }
    staged.push({ path, content: next, mtime: r.mtime })
  }
  if (out.failed.length > 0) return out

  // ── 第二段:逐份写 ──
  for (const s of staged) {
    const w = await io.write(s.path, s.content, s.mtime)
    if (w.ok) out.written.push(s.path)
    else if (w.conflict) out.conflicts.push(s.path)
    else out.failed.push(s.path)
  }
  out.ok = out.conflicts.length === 0 && out.failed.length === 0
  return out
}

/**
 * 把一份文件的改动应用上去。`null` = 清单和这份内容对不上(行号超出、列号超出行长)。
 *
 * ⚠️ 对不上就整份判废,不"尽力而为"。对不上的唯一原因是**磁盘上这份已经不是算 edits
 *    时那一份了**,这时候按行列号去切是在随便一个位置下刀 —— 而那一刀落在哪儿,
 *    编译器可能都不会抱怨(改了一个字符串字面量、一段注释)。
 *
 * ⚠️ 依赖"同一文件内从后往前"这个前序(见 {@link LspRenameResult.edits})。从前往后
 *    的话第二处的行列号已经被第一处挪过了。这儿**不重排** —— 重排需要知道 edits 是
 *    按哪种坐标给的,而排序那件事已经在 `askRename` 做过一次了,做两次就有两处真相。
 */
function applyEdits(content: string, edits: LspTextEdit[]): string | null {
  // ⚠️ 只按 `\n` 切。CRLF 的 `\r` 留在行尾当普通字符 —— LSP 的 character 是 UTF-16
  //    code unit 偏移,server 数的也是同一份带 `\r` 的行。剥掉 `\r` 会让 CRLF 文件上
  //    每一处靠近行尾的改动都偏一格。
  const lines = content.split('\n')
  for (const e of edits) {
    const sl = e.startLine - 1
    const el = e.endLine - 1
    if (sl < 0 || el < sl || el >= lines.length) return null
    const sc = e.startColumn - 1
    const ec = e.endColumn - 1
    if (sc < 0 || sc > lines[sl].length) return null
    if (ec < 0 || ec > lines[el].length) return null
    const head = lines[sl].slice(0, sc)
    const tail = lines[el].slice(ec)
    lines.splice(sl, el - sl + 1, head + e.newText + tail)
  }
  return lines.join('\n')
}

// ── 装到哪台机器(§16.4)─────────────────────────────────────────────────────────

/**
 * 「这次要问/要装的是哪台机器」解出来的结果。
 *
 * ⚠️ 为什么要显式选目标,而不是永远跟着项目走:跟着项目走的话,「把 clangd 先装进 VM 里
 *    备着」这件事**根本没有入口** —— 用户得先新建一个跑在那台引擎上的项目。而反过来
 *    (项目在 VM 里,想看看 mac 上装没装)连入口都想不出来。
 */
interface LspTarget {
  harnessId: string
  remote: boolean
  /**
   * 在那台机器上拿哪个目录当 root。**null = 问不出来**(远程引擎起不来)。
   *
   * ⚠️ null 的调用方必须报「连不上」,不能退回本机那一支 —— 退回去的后果是用户以为
   *    自己在给 VM 装,东西落在了 mac 上,而界面上一个字都没说。
   */
  root: string | null
  /** 这台就是项目自己跑的那台。false 时那张表说的不是这个项目的事,界面上要讲出来。 */
  isProjectMachine: boolean
}

/** 选择器里的一台机器。`id` 是代表这台机器的那条节点记录。 */
type LspMachine = LspStatus['targets'][number]

/**
 * 可以挑的机器,一台一条。节点记录是「一个引擎 + 一个位置」,同一台机器上可以有好几条(Claude Code 一条、
 * Codex 一条),而 server 是装在机器上的,列两条等于让人在两个一样的东西里选。
 *
 * 代表优先取项目自己绑的那条:界面靠 `id === projectHarnessId` 认出「这个项目跑在这儿」。
 */
function machineList(projectHarnessId: string): LspMachine[] {
  const byMachine = new Map<string | null, LspMachine>()
  for (const h of listHarnessRecords()) {
    const machine = machineKeyOf(h.id)
    if (byMachine.has(machine) && h.id !== projectHarnessId) continue
    byMachine.set(machine, { id: h.id, name: h.name, remote: h.location === 'remote' })
  }
  return [...byMachine.values()]
}

/**
 * `target` 不认识就**退回项目自己那台**,不报错。
 *
 * 它可能是一台刚被用户删掉的引擎(设置页开着的时候删的),这时候最该做的是把表画成
 * 项目自己那台 —— 而不是整页报一个用户没做过的错。
 *
 * 认识的也先换成那台机器的代表(见 {@link machineList}):项目换过引擎之后,设置页手里可能还是
 * 换之前那条记录的 id,那仍然是项目自己那台机器。
 */
async function resolveTarget(projectId: string | undefined, target?: string): Promise<LspTarget> {
  const dir = dirForRequest(projectId)
  const projectHarnessId = harnessForRequest(projectId)
  const known = !!target && listHarnessRecords().some((h) => h.id === target)
  const picked = known ? machineList(projectHarnessId).find((m) => machineKeyOf(m.id) === machineKeyOf(target)) : undefined
  const harnessId = picked?.id ?? projectHarnessId
  const isProjectMachine = harnessId === projectHarnessId

  if (!isRemoteHarness(harnessId)) {
    // 项目不在本机时 `dir` 是**那台机器上的路径**,拿来当本机的 root 会去 stat 一个
    // 不存在的目录(或者更糟:本机上恰好同名的另一个目录)。所以只有同一台才用它。
    return {
      harnessId,
      remote: false,
      root: isProjectMachine && dir ? realDir(dir) : app.getPath('home'),
      isProjectMachine
    }
  }
  // 远程:同一台就用项目目录(那张表要带上项目层的 `.selena/lsp.json`);不同台就问节点
  // 要它自己的沙箱根 —— 「那台机器上装没装」本来就和任何项目无关。
  const root = isProjectMachine && dir ? dir : await remoteCwdRoot(harnessId)
  return { harnessId, remote: true, root, isProjectMachine }
}

// ── 状态(设置页那张表) ─────────────────────────────────────────────────────────

async function status(projectId?: string, target?: string): Promise<LspStatus> {
  const id = idForRequest(projectId)
  const t = await resolveTarget(projectId, target)
  const { harnessId, remote } = t

  // 这几样是**控制面自己的真相**,两条路共用:开关在这台机器上,项目名也在。
  //
  // ⚠️ 开关(`projectEnabled` / 每个 server 的 `enabled`)**不跟着 target 变**,这是有意的:
  //    「这个项目要不要用 gopls」是项目的属性,和"我现在在看哪台机器装没装"无关。
  //    让它跟着变的话,同一个开关在两个 target 下显示不同的值 —— 那就又成了一个
  //    说不出自己在说谁的开关(见 `globalEnabled` 的注释)。
  const shell = {
    globalEnabled: lspGloballyEnabled(),
    projectEnabled: projectEnabled(id),
    projectName: listProjects().projects.find((p) => p.id === id)?.name ?? null,
    remote,
    target: harnessId,
    projectHarnessId: harnessForRequest(projectId),
    targets: machineList(harnessForRequest(projectId)),
    // ⚠️ 跟着**控制面这台**走,不跟 target 变 —— 方案 B 的一次同意管住所有后续下载,
    //    含装进 VM 的那些。放进 `shell` 是因为远程那三条提前 return 的路也要带上它:
    //    漏掉的话,VM 没开机时设置页上「已允许」那行会凭空消失,看起来像被撤销了。
    downloadConsent: lspDownloadConsent()
  }

  if (remote) {
    // ⚠️ 这张表必须去**那台机器**上要。拿本机的条目表顶替的后果是一张彻头彻尾说错话的表:
    //    用户在 VM 项目的设置页里看到 mac 上 gopls 装没装、mac 上跑着几个进程、mac 的 RSS。
    //    那不是"数不准",是**在说另一台机器的事**,而界面上没有任何地方能看出来。
    // `extraIds` 同 `remoteAsk` 那段:不带的话,用户加过的语言在 VM 项目的设置页上
    // **整个不出现** —— 那张表会被读成"这台机器上没有 Kotlin 这条条目",
    // 而真相是节点压根不知道他加过。
    // `root` 为 null = 连不上那台引擎(节点起不来 ⇒ 问不出它的沙箱根)。这时候**不能**
    // 退回本机那一支:用户正在看/正在装的是另一台机器,退回去等于悄悄换了台机器。
    if (!t.root) {
      return {
        ...shell,
        harnessId,
        remoteProblem: { kind: 'remote-failed', harnessId, why: 'unreachable' },
        servers: [],
        configErrors: [],
        totalRss: 0,
        budgetBytes: null
      }
    }
    const r = await remoteFsTry(harnessId, {
      op: 'lsp.status',
      root: t.root,
      extraIds: await readAdded(app.getPath('userData'))
    })
    if (!r.ok) {
      return {
        ...shell,
        harnessId,
        remoteProblem: remoteProblem(harnessId, r.failure),
        servers: [],
        configErrors: [],
        totalRss: 0,
        // 预算是**节点那台**的事,这里不能拿本机 pool 的值顶 —— 那会把 mac 的封顶数
        // 画在 VM 的用量旁边。节点此刻没设预算,所以是 null(决策 ⑥ 还没定阈值)。
        budgetBytes: null
      }
    }
    const node = r.value
    return {
      ...shell,
      harnessId,
      servers: (node?.servers ?? []).map((s) => ({
        ...s,
        // 「开/关」那一位节点**不回**(它是控制面的真相,回传一份就有了两个出处),
        // 在这儿填。
        enabled: serverGate(id, s.spec.id) === 'on'
      })),
      configErrors: node?.configErrors ?? [],
      totalRss: node?.totalRss ?? 0,
      // ⚠️ 下面两格老节点都不报 ⇒ 这里就是 undefined,**不补**。见 `targetPlatform`
      //    的注释:拿控制面这台顶会画出一个能点、但装完跑不了的按钮。
      //    `targetToolchains` / `targetRuntimes` 同理 —— 我这台有 cargo、有 JDK 21,
      //    都不代表那台 VM 上有。
      ...(node?.platform !== undefined ? { targetPlatform: node.platform } : {}),
      ...(node?.toolchains !== undefined ? { targetToolchains: node.toolchains } : {}),
      ...(node?.runtimes !== undefined ? { targetRuntimes: node.runtimes } : {}),
      ...(node?.runtimeProblems !== undefined ? { targetRuntimeProblems: node.runtimeProblems } : {}),
      budgetBytes: null
    }
  }

  // 本机那一支。`t.root` 在这条路上恒非 null(`resolveTarget` 只给远程留 null)。
  const root = t.root ?? app.getPath('home')
  const { specs, errors } = await specsFor(root, app.getPath('userData'))
  await pool.sample()

  const servers: LspServerStatus[] = await Promise.all(
    specs.map(async (spec) => {
      const resolved = await resolveCommand(spec, { userDataDir: app.getPath('userData'), root })
      return {
        spec,
        resolvedPath: resolved?.argv[0] ?? null,
        ...(resolved ? { resolvedFrom: resolved.from } : {}),
        // 这张表上的「开/关」只画**明确开着**那一档。`unset`(没表过态)在界面上是
        // 关的样子 —— 和 §9 的「默认全关」一致,它的"开"由 ⌥. 那条就地开的路走。
        enabled: serverGate(id, spec.id) === 'on',
        running: pool.snapshot(spec.id)
      }
    })
  )

  const runtimes = await probeRuntimes()
  return {
    ...shell,
    servers,
    configErrors: errors,
    totalRss: pool.totalRss(),
    targetPlatform: thisPlatform(),
    // 本机那一支问的就是这台机器,所以这里探的是对的那一台(远程那一支在上面,
    // 用的是节点回的那份)。
    targetToolchains: await probeToolchains(),
    targetRuntimes: runtimes.versions,
    // ⚠️ 本机档这一格**带得动 `detail`**(那个坏掉的目录路径);远程档带不动,
    //    `remote-fs.ts` 的 coerce 会把它丢掉。整段理由在 `LspRuntimeTrouble`。
    targetRuntimeProblems: runtimes.problems,
    budgetBytes: pool.budgetBytes
  }
}

/**
 * 收进程。本机那边总是收;项目在节点上的话,**那边也要收**。
 *
 * ⚠️ 两边都收不是冗余:用户关掉开关恰恰是为了那几百 MB,而进程可能在任意一边。
 *    只收本机的表现是"开关拨了、VM 里的 server 还在跑" —— 他合理地认为开关坏了。
 *
 * ⚠️ 范围只到**当前项目那台节点**。别的 VM 上要是也跑着 server,这一趟收不到它们
 *    (控制面没有一张"哪些节点上有活着的 server"的账)。这是已知的代价,不是遗漏 ——
 *    记在这儿,真成为问题的时候再谈那本账该不该建。
 */
async function disposeBoth(projectId: string | undefined, serverId?: string): Promise<void> {
  if (serverId) {
    for (const inst of pool.snapshot(serverId)) await pool.dispose(serverId, inst.root)
  } else {
    await pool.disposeAll()
  }
  // 进程没了,它画的红线也得收走 —— 理由见 `DocBuffers.clear`(不收的结果是一组
  // 永远不再更新的红线挂在屏幕上)。`serverId` 为空 = 全收。
  docBuffers.clear(serverId ? { serverId } : {})
  const harnessId = harnessForRequest(projectId)
  if (!isRemoteHarness(harnessId)) return
  // 收不掉就算了(VM 没开机的话本来也没有进程在跑),但**不要**因此让开关这一下失败 ——
  // 开关的真相已经落在控制面了,那才是下一趟请求认的东西。
  await remoteFsTry(harnessId, { op: 'lsp.dispose', ...(serverId ? { serverId } : {}) })
}

// ── 可以挑的那张单子(§3.2 扩容)────────────────────────────────────────────────

/**
 * 设置页「添加语言」那个单子的全部内容:内置的 7 条 + 可挑的那几十条。
 *
 * ⚠️ **内置那 7 条也在单子里**,标成 `builtin`。不列的话,一个搜「typescript」
 *    的人会什么都搜不到,然后得出「这里不支持 TypeScript」的结论 —— 而它不但支持,
 *    还是默认就在表里的那一条。宁可多给一行写着「已内置」,也别让人搜了个空。
 *
 * ⚠️ 这张单子**不分本机/远程**:它是编译进程序里的一张固定表,不是"那台机器上有什么"。
 *    「那台机器上装没装」是另一件事,由 `status()` 那张表回答(远程项目上它问的是节点)。
 *    两件事混在一起的话,VM 没开机时这个单子会变成空的,而用户只是想加一个语言。
 */
async function known(): Promise<LspKnownEntry[]> {
  const added = new Set(await readAdded(app.getPath('userData')))
  const kw = builtinKeywords()
  const builtin: LspKnownEntry[] = builtinSpecs().map((s) => ({
    id: s.id,
    name: s.name,
    fileMatch: s.fileMatch,
    keywords: kw[s.id] ?? [],
    ...(s.install ? { install: s.install } : {}),
    state: 'builtin' as const
  }))
  const rest: LspKnownEntry[] = knownServers().map((k) => ({
    id: k.spec.id,
    name: k.spec.name,
    fileMatch: k.spec.fileMatch,
    keywords: k.keywords,
    ...(k.spec.install ? { install: k.spec.install } : {}),
    state: added.has(k.spec.id) ? ('added' as const) : ('available' as const)
  }))
  return [...builtin, ...rest]
}

// ── 装一个 server(§4 + §12.3 ①)────────────────────────────────────────────────

/**
 * 正在跑的那些安装,**按 serverId 一人一把**。
 *
 * ⚠️ 不是一个全局的 `AbortController`。一个项目里同时跑三个 server 是常态(§9 的开关
 *    粒度就是为此),用户完全可能点完 typescript 再点 gopls —— 共用一把的话第二下会把
 *    第一下掐掉,而屏幕上那一行会写「没装上:取消了」。**用户从没按过取消**,那句话
 *    是假的。两次安装写的是两个 `--prefix` 目录,并发没有风险;同一个 server 点两下
 *    由 `install.ts` 的 `inflight` 接住(跟着同一次,不另起)。
 *
 * ⚠️ 只掐得住**本机那一档**。远程那一档的 npm 跑在 VM 里的节点进程下,控制面这边
 *    abort 掉的只是自己的轮询 —— VM 里那个 npm 会继续跑到完。这不是疏漏,是 `/rpc`
 *    一问一答的结构后果(没有一条"取消"的推送路)。写在这儿是为了**不让它被当成
 *    「取消了就停了」** —— 真要停,得给节点加一条 `lsp.cancelInstall` op,现在没有。
 */
const installing = new Map<string, AbortController>()

/** 两条路共用的出口:把每一拍进度广播给渲染层。 */
function sayInstall(p: LspInstallProgress): void {
  fanout(CH.lsp.installProgress, p)
}

/** 远程那一档的轮询间隔。npm 的一步通常以秒计,500ms 已经比用户的感知快一档。 */
const POLL_MS = 500

/**
 * 远程:起一次安装,然后**轮询**到终态。
 *
 * ⚠️ 为什么不是一条阻塞 RPC:`/rpc` 是严格的一问一答,没有推送通道。装 npm 实测 ~21s
 *    (慢网络几分钟),阻塞那么久的话一次隧道抖动就会让这边报失败,而 npm 其实还在
 *    VM 里好好跑着 —— 用户再点一次,两个 `npm i --prefix` 并发写同一个 node_modules,
 *    产物随机损坏而退出码都是 0。
 */
async function remoteInstall(harnessId: string, root: string, serverId: string): Promise<LspInstallOutcome> {
  const fail = (error: string): LspInstallOutcome => {
    sayInstall({ serverId, phase: 'failed', note: error })
    return { serverId, ok: false, error }
  }

  // `extraIds` 同上:不带的话,点「安装到引擎」会收到「这台机器上没有叫 kotlin 的条目」,
  // 而那一行就是我们自己画出来的。
  const started = await remoteFsTry(harnessId, {
    op: 'lsp.install',
    root,
    serverId,
    extraIds: await readAdded(app.getPath('userData'))
  })
  if (!started.ok) return fail(explainRemote(harnessId, started.failure))
  // 这条 op 的 null 不是合法答案(闸没过走的是 `bad(...)`),但 `remoteFsTry` 的签名
  // 对所有 op 一视同仁。不接住的话下面那句广播会发一个 null 出去。
  if (!started.value) return fail('节点收下了这条请求,却回了个空 —— 两侧版本对不上')
  sayInstall(started.value)

  // 上限:节点自己给 npm 的是 10 分钟,这边留一点余量。
  const deadline = Date.now() + 11 * 60_000
  for (;;) {
    if (Date.now() > deadline) return fail('等了 11 分钟还没装完,放弃等待(VM 里那个 npm 可能还在跑)')
    await new Promise((r) => setTimeout(r, POLL_MS))

    const r = await remoteFsTry(harnessId, { op: 'lsp.installStatus', serverId })
    if (!r.ok) return fail(explainRemote(harnessId, r.failure))
    const st = r.value
    // null = 那台机器上没有这个任务的记录。**不是失败** —— 最可能的原因是节点重启了
    // (npm 子进程跟着没了)。说清楚是哪一种,用户才知道该不该再点一次。
    if (!st) return fail('节点上查不到这次安装(它多半重启过)—— 再点一次')
    sayInstall(st)
    if (st.phase === 'done') {
      return { serverId, ok: true, ...(st.resolvedPath ? { resolvedPath: st.resolvedPath } : {}) }
    }
    if (st.phase === 'failed') return { serverId, ok: false, error: st.error ?? '装失败了,节点没说原因' }
  }
}

/** 远程 RPC 的四种失败 → 一句能照着做的话。和 `remoteProblem` 同源,只是这条要的是字符串。 */
function explainRemote(harnessId: string, failure: RemoteFsFailure): string {
  const p = remoteProblem(harnessId, failure)
  if (p.kind !== 'remote-failed') return '远程调用失败'
  switch (p.why) {
    case 'unreachable':
      return `连不上节点「${harnessId}」—— 先把它开起来`
    case 'stale-node':
      return `节点「${harnessId}」上的程序比这边旧,还不认识「装 server」这条 —— 断开重连一次会自动推新的`
    case 'refused':
      return `节点「${harnessId}」拒绝了:${p.detail ?? '(没说原因)'}`
    default:
      return `节点「${harnessId}」的回包形状不对 —— 两侧版本对不上`
  }
}

/**
 * 装一个 server。**装到 `target` 那台机器上**;没给 target 就跟着项目走(§16.4)。
 *
 * ⚠️ 入参只有 `serverId` + 一个 harness id,条目在这儿按 id 重新查一遍四层合并表 ——
 *    spec 从渲染层传下来的话,一个被篡改的渲染层就能指定装什么包。和节点那侧不收 argv
 *    是同一条红线;`target` 也一样只是个 id,查的是控制面自己的引擎表。
 */
/**
 * 这一次安装要不要先问过用户(§4 的权限卡,方案 B)。回 null = 不用问,直接装。
 *
 * ## 闸为什么在主进程,而不是在那张卡旁边
 *
 * 渲染层那张卡是**界面**,这个函数才是**闸**。只在渲染层判的话,任何一条新的安装入口
 * (以后 ⌥. 那条路上顺手加一个「装上它」按钮是很可能的)都会绕过去,而且绕过去的时候
 * 不会有任何报错 —— 它只是不弹卡了。和 LSP 路径那三道闸是同一条纪律:**界面可以漏,
 * 闸不能漏**。
 *
 * ## 为什么借 `status()` 来查
 *
 * 要判 tier 就得拿到那条 spec,而**远程那一档的 spec 只有节点知道**(它自己的
 * `servers.json` + 那个项目的 `.selena/lsp.json`,控制面两份都看不见)。自己在控制面
 * 查一遍表的话,对远程就有一块盲区:一条在那台机器上被改写成 download 档的条目会
 * 悄悄绕过这个闸。`status()` 对远程是去问节点要的,借它就没有这块盲区。
 *
 * ⚠️ 代价是多一趟 RPC,所以 `lspDownloadConsent()` 那一判必须在最前面:**同意过之后
 *    这个函数一行多余的活都不干**。没同意时装 npm 档会白花一趟 —— 可接受,安装是
 *    用户手点的、以秒计的操作,而且只在同意之前。
 */
async function downloadAsk(
  serverId: string,
  projectId: string | undefined,
  target: string | undefined
): Promise<LspDownloadAsk | null> {
  if (lspDownloadConsent()) return null

  const st = await status(projectId, target)
  const spec = st.servers.find((s) => s.spec.id === serverId)?.spec
  const i = spec?.install
  // 查不到条目 / 不是 download 档 ⇒ 这一趟不会碰下载那条路,下游该报什么报什么
  // (「没有叫 xx 的条目」那句话比一张问得莫名其妙的卡有用得多)。
  if (!spec || i?.kind !== 'download') return null

  // 没产物就**不问**:问了也没用,这一趟注定失败在「上游不出这个构建」上,而那句话
  // 才是他要的。先弹一张卡再给他一个失败,等于让他为一件没发生的事签字。
  //
  // ⚠️ `targetPlatform` 为 `undefined`(= 没问出来)也走这一支,而它是**唯一一条
  //    能从这个闸旁边过去**的路 —— 值得说清楚为什么现在不是洞:
  //    `undefined` 只有一个来源,就是**那台机器上的节点程序比控制面旧、那一版压根不报
  //    这个字段**(问不到那台机器的话,上面 `!spec` 那一判已经先拦住了)。而「报
  //    platform」和「实现 download 档」是同一期(P5-b)进去的 —— 旧到不报 platform 的
  //    节点,它自己的 `known.ts` 里一条 download 档的条目都没有,根本没有 url 可下。
  //    这是一层**偶然**的耦合,不是设计出来的防线:哪天节点先有了下载能力、却没跟上
  //    报 platform,这儿就得改成"问不出平台 ⇒ 拒绝安装并说明原因"。
  const asset = st.targetPlatform ? i.assets[st.targetPlatform] : undefined
  if (!asset) return null

  return {
    serverId,
    serverName: spec.name,
    url: asset.url,
    sha256: asset.sha256,
    targetName: st.targets.find((x) => x.id === st.target)?.name ?? st.target
  }
}

async function install(serverId: string, projectId?: string, target?: string): Promise<LspInstallOutcome> {
  // ⚠️ 在**分发之前**。放进任何一条分支里都会漏掉另一条 —— 而漏掉的那条恰好是
  //    「装进虚拟机」,也就是这个功能最该问一句的那次。
  const ask = await downloadAsk(serverId, projectId, target)
  if (ask) {
    // 不广播 `failed`:什么都还没开始,广播出去设置页那一行会写「没装上」。
    return {
      serverId,
      ok: false,
      // 这句话是给**不认识 `needsConsent` 的调用方**留的退路(见那个字段的注释)。
      error: `要先同意 Selena 从上游下载 ${ask.serverName} 的程序(${ask.url})`,
      needsConsent: ask
    }
  }

  const t = await resolveTarget(projectId, target)

  if (t.remote) {
    if (!t.root) {
      const error = `连不上节点「${t.harnessId}」—— 先把它开起来`
      sayInstall({ serverId, phase: 'failed', note: error })
      return { serverId, ok: false, error }
    }
    return remoteInstall(t.harnessId, t.root, serverId)
  }

  const root = t.root ?? app.getPath('home')
  const userDataDir = app.getPath('userData')
  const { specs } = await specsFor(root, userDataDir)
  const spec = specs.find((s) => s.id === serverId)
  if (!spec) {
    const error = `没有叫「${serverId}」的条目`
    sayInstall({ serverId, phase: 'failed', note: error })
    return { serverId, ok: false, error }
  }

  const ac = new AbortController()
  installing.set(serverId, ac)
  try {
    return await installServer(spec, {
      userDataDir,
      onProgress: sayInstall,
      signal: ac.signal
    })
  } finally {
    // 只删自己那把:这期间用户可能又点了别的 server,删错会让那一次变成掐不掉的。
    if (installing.get(serverId) === ac) installing.delete(serverId)
  }
}

// ── 诊断:推送路(§17) ─────────────────────────────────────────────────────────
//
// 这张表和它的全部规矩住在 `lsp/doc-buffers.ts`(那边的顶注写了为什么要有这张表、
// 为什么**不去重**、以及搭便车的代价)。这边只留两件这个文件才知道的事:
//   ① 这条请求该不该受理、文件解到哪个 root、认领它的是哪几条 spec(`precheck`);
//   ② 推出去走哪条管子(控制面是 `fanout`,节点那侧是另一条,所以才注进来)。

const docBuffers = new DocBuffers({
  pool,
  gateOf: serverGate,
  push: (p) => fanout(CH.lsp.diagnostics, p)
})

// ── 这份文件有没有人在替它看病(P3-c2-3,§17.7)────────────────────────────────
//
// 诊断的失败形态是「屏幕上干干净净」,而那同时也是「代码没问题」的样子 —— 用户分不出
// 这两件事,静默的假成功是最坏的失效。所以每次 `didOpen` 都把这份文件
// 此刻的**处境**推一遍,由渲染层画成底部那一行常驻的字。
//
// ⚠️ 这里**一格都不报"有几条红线"**。红线的数目渲染层自己数得出来(marker 就在它手上),
//    跨线再报一份的话两份一定会不一致,而表现是指示牌写着"没有问题"、屏幕上画着三条红线。

const EMPTY_DOC_STATE: LspDocState = { disabled: null, noSpec: null, ready: [], needsOptIn: [], remote: null }

function sayDocState(projectId: string, path: string, state: LspDocState): void {
  fanout(CH.lsp.docState, { projectId, path, state } satisfies LspDocStatePush)
}

/**
 * `precheck` 的结论 → 那一行字要说的处境。
 *
 * ⚠️ **把几件事并排报出去,不替用户挑一个"最重要的"。** 一个 `.tsx` 可以同时被
 *    typescript(开着)和 eslint(还没表过态)认领 —— 挑一个的那一刻,另一件事就被藏了,
 *    而那正是这条指示要消灭的病。
 *
 * ⚠️ 远程档这儿只能报 `'pending'`:这台机器上根本不知道那边有没有条目、开关是什么样
 *    (那是节点自己查 catalog 的事,§12.5 的红线)。真正的答案由第一趟 `lsp.docSync`
 *    回来时经 `onRemoteStatus` 再推一次。两秒的"正在问"是**真实状态**,不是占位符。
 */
function docStateOf(pre: Precheck, projectId: string): LspDocState {
  if (!pre.ok) {
    const state: LspDocState = { ...EMPTY_DOC_STATE }
    for (const p of pre.problems) {
      if (p.kind === 'globally-disabled') state.disabled = 'global'
      else if (p.kind === 'project-disabled') state.disabled = 'project'
      else if (p.kind === 'no-spec') state.noSpec = p.ext
    }
    return state
  }
  if (pre.where === 'remote') {
    return { ...EMPTY_DOC_STATE, remote: { harnessId: pre.harnessId, status: 'pending' } }
  }
  const ready: string[] = []
  const needsOptIn: string[] = []
  for (const spec of pre.site.specs) {
    const g = serverGate(projectId, spec.id)
    // `'off'` 的一条都不报:用户自己关的,在这儿再提一遍是唠叨。
    if (g === 'on') ready.push(spec.id)
    else if (g === 'unset') needsOptIn.push(spec.id)
  }
  return { ...EMPTY_DOC_STATE, ready, needsOptIn }
}

/**
 * 开关拨了 —— 把**此刻开着的每一份文件**的处境重说一遍。
 *
 * ⚠️ 不重说的话,那行字会一直停在它自己 `didOpen` 那一刻的结论上,而开关是**之后**才拨的。
 *    2026-10-23 真 Electron 探针逮到的 E0 就是这个:关掉总开关之后那行字写着「没有问题」,
 *    绿的 —— 而真相是「一个人都没在看」。两件事长得一模一样,正是 §17.7 要消灭的那张脸。
 *    (另一半在 `LspDiagnosticsPush.cleared`:光重说处境、计数还留着的话,它照样写绿的。)
 *
 * ⚠️ **开和关都要重说**,不是只有关。重新打开总开关之后那行字要是还写着「诊断已关」,
 *    用户会以为开关没生效 —— 和 E0 是同一个病,只是方向反过来。
 *
 * ⚠️ 只管**本机那半边**(`docBuffers`)。远程项目的处境是那台节点说了算,这边硬算一个
 *    出来就是替别人机器编话(§12.5 的红线);那半边由 `remoteDiagnostics` 下一拍的
 *    `docSync` 经 `onRemoteStatus` 自己纠正。
 *
 * ⚠️ 已知缺口:`addServer` / `removeServer` 改的是**条目表**不是开关,这儿不接。接了的话
 *    报出去的 `specIds` 是 `didOpen` 那一刻钉在 buffer 上的那份,已经不是真相了 ——
 *    与其报一份过期的名单,不如不报(那条路上 `disposeBoth` 会把计数清掉,那行字退回
 *    「还没有结果」,不会说假话)。
 */
function resayOpenDocs(): void {
  const globally = lspGloballyEnabled()
  for (const d of docBuffers.openDocs()) {
    if (!globally) {
      sayDocState(d.projectId, d.path, { ...EMPTY_DOC_STATE, disabled: 'global' })
      continue
    }
    if (!projectEnabled(d.projectId)) {
      sayDocState(d.projectId, d.path, { ...EMPTY_DOC_STATE, disabled: 'project' })
      continue
    }
    const ready: string[] = []
    const needsOptIn: string[] = []
    for (const id of d.specIds) {
      const g = serverGate(d.projectId, id)
      if (g === 'on') ready.push(id)
      else if (g === 'unset') needsOptIn.push(id)
    }
    sayDocState(d.projectId, d.path, { ...EMPTY_DOC_STATE, ready, needsOptIn })
  }
}

/**
 * 远程项目那一半(P3-c2-2,§17.4)。规矩全住在 `lsp/remote-diagnostics.ts`,这边只注三件
 * 这个文件才知道的事:三条 op 怎么发、`gates`/`extraIds` 从哪儿取、推到哪条管子。
 *
 * ⚠️ 推的是**同一个** `fanout(CH.lsp.diagnostics, …)`:渲染层那头分不出、也不该分出
 *    这包红线是本机算的还是 VM 里算的。两条管子的表现会是"远程项目的 marker 清不掉",
 *    因为 Monaco 按 `serverId` 当 owner 分组,而清空那一包走了另一条路。
 *
 * ⚠️ `gates` 每次**现取**(`gatesFor`),不在 `open` 那一刻固化。用户在设置页关掉一个
 *    server 之后,下一个节流周期送过去的就是新的开关表 —— 固化的话,那个 server 会在
 *    VM 里一直替一个已经关掉的项目算下去。
 */
const remoteDiagnostics = new RemoteDiagnostics({
  sync: async (a) => {
    const r = await remoteFsTry(a.harnessId, {
      op: 'lsp.docSync',
      root: a.root,
      path: a.path,
      text: a.text,
      version: a.version,
      gates: gatesFor(a.projectId),
      // 同 `remoteAsk`:带的只有 **id**,整条 spec 过线就是把 argv 交给控制面说了算。
      extraIds: await readAdded(app.getPath('userData'))
    })
    return r.ok ? r.value : null
  },
  close: (a) => remoteFsTry(a.harnessId, { op: 'lsp.docClose', root: a.root, path: a.path }),
  onRemoteStatus: ({ projectId, path, status }) => {
    const harnessId = harnessForRequest(projectId)
    sayDocState(projectId, path, {
      disabled: null,
      noSpec: null,
      ready: [],
      needsOptIn: [],
      remote: { harnessId, status }
    })
  },
  poll: async (a) => {
    const r = await remoteFsTry(a.harnessId, { op: 'lsp.diagnostics', root: a.root, since: a.since })
    return r.ok ? r.value : null
  },
  push: (p) => fanout(CH.lsp.diagnostics, p)
})

async function didOpen(req: LspDocSyncRequest): Promise<void> {
  const pre = await precheck(req)
  const projectId = idForRequest(req.projectId)
  // ⚠️ **在早退之前推**。`!pre.ok` 的那几支(全局关着 / 项目关着 / 这个后缀没条目)
  //    恰恰是 §17.7 那张表里最该说出口的几种 —— 它们现在的表现全是"屏幕干干净净"。
  //    把这句话挪到早退后面,整条 c2-3 就只在"一切正常"时才说话,等于白做。
  sayDocState(projectId, req.path, docStateOf(pre, projectId))
  if (!pre.ok) return
  if (pre.where === 'remote') {
    remoteDiagnostics.open({
      projectId: idForRequest(req.projectId),
      harnessId: pre.harnessId,
      root: pre.root,
      path: req.path,
      text: req.text,
      version: req.version
    })
    return
  }
  docBuffers.open({
    projectId: idForRequest(req.projectId),
    path: req.path,
    absPath: pre.site.absPath,
    specs: pre.site.specs,
    text: req.text,
    version: req.version
  })
}

// ── 注册 ────────────────────────────────────────────────────────────────────────

/**
 * 带位置的三条请求(definition / references / hover)的形状校验。
 *
 * ⚠️ 这不是防御性编程的客套。三个字段各有各的静默失效:
 *   · `text` 不是字符串 ⇒ `syncDoc` 会把 `"undefined"` 当成文件内容 didChange 给 server,
 *     于是 server 在一份**只有一行 `undefined`** 的文件上回答问题 —— 一次静默跳错行。
 *   · `line`/`column` 不是数字 ⇒ `toLspPosition` 里 `Math.max(0, NaN - 1)` 还是 `NaN`,
 *     一个 NaN 的 position 发出去,server 要么崩要么回空 —— 两种都不会说出真正的原因。
 */
function wellFormed(req: LspPositionRequest | undefined | null): req is LspPositionRequest {
  return (
    !!req &&
    typeof req.path === 'string' &&
    typeof req.text === 'string' &&
    Number.isFinite(req.line) &&
    Number.isFinite(req.column)
  )
}

/**
 * 文档同步三条的形状校验。理由同 {@link wellFormed},外加一条它没有的:
 *
 * ⚠️ `version` 不是数字 ⇒ `changeDoc` 里 `args.version <= known.pushVersion` 碰上 `NaN`
 *    **恒为 false**,于是每一条 didChange 都过,乱序那条也过 —— 表现是红线偶尔倒退到
 *    几秒前的位置,而且复现不了。
 */
function wellFormedDoc(req: LspDocSyncRequest | undefined | null): req is LspDocSyncRequest {
  return !!req && typeof req.path === 'string' && typeof req.text === 'string' && Number.isFinite(req.version)
}

export function registerLspIpc(): void {
  ipcMain.handle(CH.lsp.didOpen, async (_e, req: LspDocSyncRequest) => {
    if (wellFormedDoc(req)) await didOpen(req)
  })

  // ⚠️ 这两条**同步,而且不走 `precheck`**:didChange 是按键节流打上来的(决策 ㉔:
  //    300ms 一发),而 `precheck` 每次要 `realpathSync` + 重读两个 json(`specsFor` 的
  //    注释写了那是刻意不缓存的)。该解的在 didOpen 已经解过并钉在 `OpenBuffer` 里了。
  //
  // ⚠️ 两张表**都发一遍**,不先判这个项目是本机还是远程。两边各自"没 open 过就丢掉",
  //    所以同一个 (projectId, path) 只可能落在其中一张里。判一次的代价是 `precheck`
  //    (realpathSync + 重读两个 json),而这条路是按键节流打上来的 —— 为省一次 Map
  //    查找去付那个代价是反的。
  ipcMain.handle(CH.lsp.didChange, (_e, req: LspDocSyncRequest) => {
    if (!wellFormedDoc(req)) return
    const a = { projectId: idForRequest(req.projectId), path: req.path, text: req.text, version: req.version }
    docBuffers.change(a)
    remoteDiagnostics.change(a)
  })

  ipcMain.handle(CH.lsp.didClose, (_e, req: LspDocCloseRequest) => {
    if (!req || typeof req.path !== 'string') return
    const a = { projectId: idForRequest(req.projectId), path: req.path }
    docBuffers.close(a)
    remoteDiagnostics.close(a)
  })

  ipcMain.handle(CH.lsp.definition, async (_e, req: LspDefinitionRequest) => {
    if (!wellFormed(req)) return { locations: [], asked: [], problems: [] } satisfies LspDefinitionResult
    return definition(req)
  })

  ipcMain.handle(CH.lsp.references, async (_e, req: LspReferencesRequest) => {
    if (!wellFormed(req)) return { references: [], asked: [], problems: [] } satisfies LspReferencesResult
    return references(req)
  })

  ipcMain.handle(CH.lsp.symbols, async (_e, req: LspSymbolsRequest) => {
    // 这条**没有** line/column 可校(它问的是整份文件),所以单独判一遍形状。
    if (!req || typeof req.path !== 'string' || typeof req.text !== 'string') {
      return { symbols: [], asked: [], problems: [] } satisfies LspSymbolsResult
    }
    return symbols(req)
  })

  ipcMain.handle(CH.lsp.hover, async (_e, req: LspHoverRequest) => {
    if (!wellFormed(req)) return { hovers: [], asked: [], problems: [] } satisfies LspHoverResult
    return hover(req)
  })

  ipcMain.handle(CH.lsp.prepareRename, async (_e, req: LspPositionRequest) => {
    // 形状不对那一格也是 `canRename: true` —— 同 `prepareRename` 里早退那一处的理由。
    if (!wellFormed(req)) {
      return {
        range: null,
        placeholder: null,
        canRename: true,
        by: null,
        asked: [],
        problems: []
      } satisfies LspPrepareRenameResult
    }
    return prepareRename(req)
  })

  ipcMain.handle(CH.lsp.rename, async (_e, req: LspRenameRequest) => {
    // ⚠️ 空 `newName` 在这儿**直接拒**(见 `LspRenameRequest.newName`):空串的
    //    WorkspaceEdit 是一份「把这个符号的每一处都删掉」的清单。
    if (!wellFormed(req) || typeof req.newName !== 'string' || req.newName === '') {
      return { edits: [], by: null, refusedFileOps: 0, refusedOutside: 0, asked: [], problems: [] } satisfies LspRenameResult
    }
    return rename(req)
  })

  ipcMain.handle(CH.lsp.applyRename, async (_e, req: LspApplyRenameRequest) => {
    const fail = { ok: false, written: [], conflicts: [], failed: [] } satisfies LspApplyRenameResult
    if (!req || !Array.isArray(req.edits)) return fail
    // ⚠️ 逐条验形状,而且**一条不对就整件事不做**。少验一条的后果不是"少改一处" ——
    //    `applyEdits` 拿 NaN 去 slice 会切出一份内容不对的文件,然后**真的写下去**。
    for (const e of req.edits) {
      if (!e || typeof e.path !== 'string' || typeof e.newText !== 'string') return fail
      if (!Number.isFinite(e.startLine) || !Number.isFinite(e.startColumn)) return fail
      if (!Number.isFinite(e.endLine) || !Number.isFinite(e.endColumn)) return fail
    }
    return applyRename(req)
  })

  // ⚠️ 下面每一条回 `LspStatus` 的 handler 都收一个尾参 `target`,**一条都不能漏**。
  //    漏掉哪一条,用户在「装到 VM」这个视角下按了那个按钮,回来的表就是**本机**那张 ——
  //    而界面上只会表现为「那一行的装没装自己变了」。切机器这件事在屏幕上没有任何痕迹。
  ipcMain.handle(CH.lsp.status, (_e, projectId?: string, target?: string) => status(projectId, target))

  ipcMain.handle(CH.lsp.setGlobalEnabled, async (_e, on: boolean, target?: string) => {
    setLspGloballyEnabled(!!on)
    // 关总开关要**立刻**把所有进程收掉。等下次请求的话,用户关了开关、活动监视器里
    // 几个 server 还在吃内存 —— 而他关它恰恰就是为了那几百 MB。
    if (!on) await disposeBoth(undefined)
    resayOpenDocs()
    return status(undefined, target)
  })

  ipcMain.handle(CH.lsp.setEnabled, async (_e, on: boolean, projectId?: string, target?: string) => {
    setProjectLsp(idForRequest(projectId), undefined, !!on)
    if (!on) await disposeBoth(projectId)
    resayOpenDocs()
    return status(projectId, target)
  })

  ipcMain.handle(
    CH.lsp.setServerEnabled,
    async (_e, serverId: string, on: boolean, projectId?: string, target?: string) => {
      setProjectLsp(idForRequest(projectId), serverId, !!on)
      // 关掉一个 server 要**立刻收掉它的进程**,不是等下次请求。否则用户关了开关、
      // 内存还占着几百 MB,他会合理地认为开关没生效。
      //
      // ⚠️ 收的是**项目那台**机器上的进程,不是 `target` 那台 —— 开关是项目的属性
      //    (见 `status()` 里 shell 那段),`disposeBoth` 跟着项目走才对得上。
      if (!on) await disposeBoth(projectId, serverId)
      resayOpenDocs()
      return status(projectId, target)
    }
  )

  ipcMain.handle(CH.lsp.restart, async (_e, projectId?: string, target?: string) => {
    await disposeBoth(projectId)
    // ⚠️ 今天这一声是 **no-op**:重启不动开关,算出来的处境和刚才逐字一样。真正让那行字
    //    从「没有问题」退回「还没有结果」的是 `disposeBoth` 里那包 `cleared` 的诊断。
    //    留着它是为了「凡动了开关/进程的 handler 都重说一遍」这条规矩**没有例外要记**。
    resayOpenDocs()
    return status(projectId, target)
  })

  ipcMain.handle(CH.lsp.known, () => known())

  ipcMain.handle(CH.lsp.addServer, async (_e, id: string, target?: string) => {
    if (typeof id !== 'string' || !id) {
      return { ok: false, error: '没说要加哪个', status: await status(undefined, target) }
    }
    const r = await addServer(app.getPath('userData'), id)
    // 不管成败都回一张**重新算过**的表:成功了要让它立刻出现在「语言服务器」那一节
    // (而且「装没装」那一列是真走了一遍发现链的 —— 有人系统里本来就有 clangd,
    // 加完那一行直接就是「系统里的 · /usr/bin/clangd」,不用再点安装)。
    return { ...r, status: await status(undefined, target) }
  })

  ipcMain.handle(CH.lsp.removeServer, async (_e, id: string, target?: string) => {
    if (typeof id !== 'string' || !id) {
      return { ok: false, error: '没说要移除哪个', status: await status(undefined, target) }
    }
    const r = await removeServer(app.getPath('userData'), id)
    // ⚠️ 移除要**立刻收掉它的进程**,和关开关同一个理由:它此刻可能正吃着几百 MB,
    //    而用户刚刚说了"我不要这个语言了"。等下一次请求的话,那几百 MB 会一直挂着。
    if (r.ok) await disposeBoth(undefined, id)
    return { ...r, status: await status(undefined, target) }
  })

  ipcMain.handle(CH.lsp.install, async (_e, serverId: string, projectId?: string, target?: string) => {
    if (typeof serverId !== 'string' || !serverId) {
      return { serverId: String(serverId), ok: false, error: '没说要装哪个' } satisfies LspInstallOutcome
    }
    return install(serverId, projectId, target)
  })

  /**
   * 用户在那张权限卡上点了「好」—— 或者在设置页上点了「撤销」。
   *
   * ⚠️ `at` 是**这边盖的章**,不收渲染层传过来的时间。收的话,那行「2026-10-22 允许的」
   *    就成了一个由界面说了算的事实,而它存在的唯一理由是让用户能核对自己的记忆。
   *
   * ⚠️ `serverId` / `url` 收的是渲染层回声过来的那张卡上印的东西 —— 它们是**出处记录**,
   *    不是能力:这条通道能做的事只有"记下同意"这一件,记成哪个 url 都不会多下载一个
   *    字节(真正装什么由 `install()` 自己查表决定,和 §12.5 那条红线同源)。
   */
  ipcMain.handle(CH.lsp.allowDownloads, (_e, grant: unknown): LspDownloadConsent | null => {
    if (grant === null) return setLspDownloadConsent(null)
    const g = grant && typeof grant === 'object' ? (grant as Record<string, unknown>) : {}
    const serverId = g['serverId']
    const url = g['url']
    // 形状不对就**什么都不做**,尤其不能退化成"同意了"。
    if (typeof serverId !== 'string' || !serverId || typeof url !== 'string' || !url) {
      return lspDownloadConsent()
    }
    return setLspDownloadConsent({ at: Date.now(), serverId, url })
  })

  // 没有「取消哪一个」这个入参:界面上那条路是关掉设置页/退出,语义是"都别装了"。
  ipcMain.handle(CH.lsp.cancelInstall, () => {
    for (const ac of installing.values()) ac.abort()
    installing.clear()
  })
}

/** 单测要的内部件。产品代码别从这儿拿。 */
export const __testing = {
  downloadAsk,
  dedupe,
  within,
  toLocation,
  problemFor,
  serverGate,
  projectEnabled,
  wellFormed,
  wellFormedDoc,
  didOpen,
  docBuffers,
  remoteDiagnostics,
  fillPreviews,
  REFERENCE_LIMIT,
  PREVIEW_MAX_CHARS,
  DEFAULT_REQUEST_TIMEOUT_MS
}
