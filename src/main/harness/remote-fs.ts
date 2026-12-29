// ─────────────────────────────────────────────────────────────────────────────
// remote-fs —— 控制面这一侧的节点 RPC 客户端。MAIN PROCESS ONLY.  (§8.2 / H7)
// ─────────────────────────────────────────────────────────────────────────────
//
// 一句话:`remoteFs(harnessId, req)` = 「把这条送到那台机器上跑,回来的东西**先验形状**,
// 验不过就当没读到」。上面是 registry 的位置轴分发(送到哪台),下面是 fs-ipc / git-run
// (谁在问)。
//
// ── 为什么每个 op 都要单独 coerce ────────────────────────────────────────────────
// 回包穿过一条 ssh 隧道从另一台机器上来。它可能是:一个版本对不上的旧节点、一个被中间某层
// 改写过的 JSON、或者干脆是节点里某段代码回了 undefined。这三种在界面上长得**一模一样** ——
// 一棵空的文件树、一个 0 命中的搜索、一个"没有改动"的 Git 面板。所以:
//   · 形状不对 ⇒ 返回 **null**,让上层说「读不到」;
//   · **绝不补默认值**。补出来的 `{hits:[],truncated:false}` 就是在替远端说"这儿没有东西",
//     而那句话没有任何人验证过。
//
// ── 超时按 op 分档 ─────────────────────────────────────────────────────────────
// 用一个常量套住所有 op 的坏处是双向的:定小了,大仓上的搜索必然失败;定大了,一次
// `fs.list` 卡住要等一分钟才画得出树。所以按"这条活该干多久"分档(见 TIMEOUTS)。

import { engineInstallOf, engineModelsOf, engineStatusOf, engineUsageDaysOf, engineUsageOf } from './engine-rpc-coerce'
import { remoteRpc } from './registry'
import type {
  NodeFsTick,
  NodeGitRun,
  NodeLspStatus,
  NodeLspDiagnostics,
  NodeRawStat,
  NodeRecentSession,
  NodeRpcRequest,
  NodeRpcResults,
  NodeSessionRow,
  NodeVersions,
  NodeSdkLatest,
  NodeSdkInstall,
  NodeUsageFile,
  NodeUsageScan,
  RemoteFsFailure,
  RemoteRpcOpts
} from '../harness-fs'
// `RemoteFsFailure` 本身定义在 shared 层(见那边的注释——打破一条循环依赖),这里原样转发,
// 好让 `@link RemoteFsFailure` 之类的引用和 `import { type RemoteFsFailure } from './harness/remote-fs'`
// 这种旧写法都不用改。
export type { RemoteFsFailure } from '../harness-fs'
// ⚠️ 这两个白名单是**值不是类型**(运行期要用),所以走普通 import。和 shared/lsp.ts 里
// `LspPlatform` / `LspDownloadAsset['unpack']` 两个类型必须同步,那边有留痕。
import {
  DOWNLOAD_PLATFORMS,
  DOWNLOAD_UNPACK,
  LSP_RUNTIME_PROBLEMS,
  LSP_RUNTIMES,
  LSP_TOOLCHAINS
} from '../../shared/lsp'
import {
  CONTEXT_BUCKETS,
  HABIT_COUNTERS,
  emptyFileHabit,
  type FileHabit,
  type LedgerRow,
  type UsageDigest
} from '../../shared/usage-detail'
import type {
  FileIndexStatus,
  FsCopyResult,
  FsEntry,
  FsImage,
  FsOpResult,
  FsReadResult,
  FsWriteResult,
  SearchHit,
  SearchResult
} from '../../shared/fs'
import type { GitSequencer, GitTodoItem } from '../../shared/git-state'
import type { NotesState } from '../../shared/notes'
import type { ImageRef, TodoItem, ToolFileChange, TranscriptItem } from '../../shared/agent'
import type { BgNote } from '../../shared/bg-note'
import type {
  LspDefinitionResult,
  LspHover,
  LspDiagnostic,
  LspSeverity,
  LspToolchain,
  LspRuntime,
  LspRuntimeProblem,
  LspRuntimeTrouble,
  LspHoverResult,
  LspDownloadAsset,
  LspInstallSpec,
  LspPlatform,
  LspInstallState,
  LspInstanceStatus,
  LspLocation,
  LspPrepareRenameResult,
  LspProblem,
  LspReference,
  LspReferencesResult,
  LspRenameResult,
  LspResolvedFrom,
  LspServerSpec,
  LspSymbol,
  LspSymbolsResult,
  LspTextEdit
} from '../../shared/lsp'

// ── 超时分档 ─────────────────────────────────────────────────────────────────

/**
 * 回退一段没在跑的会话(`sessions.rewind`)。这一档比"慢"还慢,是**照着节点侧的自杀闸**定的:
 * `node/rewind.ts` 自己 60s abort,所以控制面必须留出比它更长的窗口 —— 否则超时永远先在这一侧
 * 发生,而 VM 里那个 CLI 子进程还在跑、还可能**真的把文件改回去**。
 * (实测 mac 上一次 rewindFiles 7.7–8.4s,大头在算 diff;VM 里更慢。)
 */
const REWIND_MS = 90_000
/** 一次全项目搜索 / 建索引在大仓上真的要这么久(节点侧自己还有 4000 文件的天花板)。 */
const SLOW_MS = 60_000
/** 写盘、复制目录 —— 比列目录慢,但不该到分钟级。 */
const WRITE_MS = 30_000
/** 列目录、读文件、stat 这类:该在几百毫秒内回来,给足余量。 */
const FAST_MS = 15_000

function timeoutFor(req: NodeRpcRequest): number {
  switch (req.op) {
    // ⚠️ 每一档的说明都写在 `return` 上方、**不夹在 case 标签之间** —— eslint 的 `no-fallthrough`
    //    把"只有注释的 case 体"当成真的穿透(`allowEmptyCase` 默认不认注释),夹一句就是一个 error。
    case 'sessions.rewind':
      // 见 REWIND_MS 的注释:这一条必须比节点自己那道 60s abort 更宽。
      return REWIND_MS
    case 'fs.search':
    case 'fs.findFiles':
    case 'fs.findDirs':
    case 'fs.listAll':
    case 'fs.indexStatus':
    case 'usage.scan':
    case 'usage.scanCodex':
    case 'usage.scanCursor':
      // `usage.scan*`:第一次问一台引擎要用量,它得把窗口内每份 jsonl 都读一遍再 parse(本机同样
      // 的活实测 1.49 秒 / 742 份,VM 上还要加磁盘)。往后每次几乎全命中 `known`、只回几百字节。
      // 定在这一档而不是 30s:超时的后果是这台引擎的账整块缺席,而它是**最大**的一种偏小。
      return SLOW_MS
    case 'fs.write':
    case 'fs.copy':
    case 'sessions.transcript':
    case 'sessions.fork':
      // `sessions.transcript`:一段长会话的 jsonl 有几十 MB(节点侧要整份 parse,回包还要过隧道)。
      // 给到写盘那一档:15s 定在"列目录该多久"上,而这条本质上是一次大读。
      // `sessions.fork`:整份 jsonl 读进来 + 重映射 uuid + 写一份新的,同一个量级的活(回包只有
      // 一个 id,所以慢的全在节点侧)。⚠️ 这一条**超时太短比太长糟得多**:节点那边可能已经把新
      // 文件写出来了,而控制面报"分叉失败" ⇒ VM 里多一段没人认领的会话,且用户会再点一次。
      return WRITE_MS
    // git 自己报了预算(git-run 的 RUN_TIMEOUTS / 钩子那档 300s)。加 5s 余量给隧道往返:
    // 少了这一档,一条刚好跑满预算的命令会在**控制面这一侧**先超时,于是它明明在远端跑完了、
    // 这边却报「读不到」—— 一次看不见的写。
    case 'git.run':
      return req.timeoutMs + 5_000
    case 'node.sdkLatest':
      // 节点那边自己按 25s 掐(npm-latest.ts 的 NPM_TIMEOUT_MS)。这一头**必须更宽** ——
      // 反过来的话控制面先报超时,而节点还在跑那趟 npm,于是下一次查询撞上同一个进程。
      // 30s 留 5s 给隧道往返,和上面 git.run 同一个思路。
      return 30_000
    case 'engine.models':
      // 引擎进程可能要现起,起来之后还要联网取目录。
      return WRITE_MS
    default:
      return FAST_MS
  }
}

// ── coerce:回包一律 UNTRUSTED ────────────────────────────────────────────────

const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isBool = (v: unknown): v is boolean => typeof v === 'boolean'

/** 纯字符串数组;有一个不是就整条判废(局部丢弃 = 静默少了几个文件,没人看得出来)。 */
function strArray(v: unknown): string[] | null {
  return Array.isArray(v) && v.every(isStr) ? (v as string[]) : null
}

/** 索引状态。只在 ⌘P 标题上画一句提示,但数字是要写给人看的 —— 形状不对就整条不认(不画提示)。 */
function indexStatus(v: unknown): FileIndexStatus | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (o.source !== 'git' && o.source !== 'walk') return null
  if (!isBool(o.capped) || !isNum(o.cap) || !isNum(o.nestedRepos) || !isNum(o.nestedListed)) return null
  return { source: o.source, capped: o.capped, cap: o.cap, nestedRepos: o.nestedRepos, nestedListed: o.nestedListed }
}

function fsEntries(v: unknown): FsEntry[] | null {
  if (!Array.isArray(v)) return null
  const out: FsEntry[] = []
  for (const e of v) {
    if (!e || typeof e !== 'object') return null
    const o = e as Record<string, unknown>
    if (!isStr(o.name) || (o.type !== 'dir' && o.type !== 'file')) return null
    out.push(o.type === 'file' && isNum(o.size) ? { name: o.name, type: 'file', size: o.size } : { name: o.name, type: o.type })
  }
  return out
}

/** `null` 在这里是**合法值**(文件不存在),所以回包分三态:null / 形状对 / 形状错。 */
function fsRead(v: unknown): FsReadResult | null | undefined {
  if (v === null) return null
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  if (!isStr(o.content) || !isBool(o.truncated) || !isBool(o.binary) || !isNum(o.bytes) || !isNum(o.mtime))
    return undefined
  return { content: o.content, truncated: o.truncated, binary: o.binary, bytes: o.bytes, mtime: o.mtime }
}

function fsWrite(v: unknown): FsWriteResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isBool(o.ok) || !isBool(o.conflict) || !isNum(o.mtime)) return null
  return { ok: o.ok, conflict: o.conflict, mtime: o.mtime }
}

function fsOp(v: unknown): FsOpResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isBool(o.ok) || !isStr(o.error)) return null
  return { ok: o.ok, error: o.error }
}

function fsCopy(v: unknown): FsCopyResult | null {
  const base = fsOp(v)
  if (!base) return null
  const path = (v as Record<string, unknown>).path
  return isStr(path) ? { ...base, path } : null
}

function fsImage(v: unknown): FsImage | null | undefined {
  if (v === null) return null
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  if (!isStr(o.dataBase64) || !isStr(o.mime) || !isNum(o.size)) return undefined
  return { dataBase64: o.dataBase64, mime: o.mime, size: o.size }
}

function search(v: unknown): SearchResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!Array.isArray(o.hits) || !isBool(o.truncated)) return null
  const hits: SearchHit[] = []
  for (const h of o.hits) {
    if (!h || typeof h !== 'object') return null
    const x = h as Record<string, unknown>
    if (!isStr(x.path) || !isNum(x.line) || !isStr(x.preview)) return null
    hits.push({ path: x.path, line: x.line, preview: x.preview })
  }
  return { hits, truncated: o.truncated, ...(isStr(o.error) ? { error: o.error } : {}) }
}

function tick(v: unknown): NodeFsTick | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isNum(o.fs) || !isNum(o.git) || !isBool(o.watching)) return null
  return { fs: o.fs, git: o.git, watching: o.watching }
}

function okFlag(v: unknown): { ok: boolean } | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  return isBool(o.ok) ? { ok: o.ok } : null
}

function gitRun(v: unknown): NodeGitRun | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (o.code !== null && !isNum(o.code)) return null
  if (o.signal !== null && !isStr(o.signal)) return null
  if (!isStr(o.stdout) || !isStr(o.stderr) || !isBool(o.timedOut) || !isBool(o.bufferOverflow)) return null
  return {
    code: o.code as number | null,
    signal: o.signal as string | null,
    stdout: o.stdout,
    stderr: o.stderr,
    timedOut: o.timedOut,
    bufferOverflow: o.bufferOverflow
  }
}

function rawStat(v: unknown): NodeRawStat | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isBool(o.exists) || !isBool(o.file) || !isBool(o.dir) || !isNum(o.size) || !isNum(o.mtimeMs) || !isBool(o.executable))
    return null
  return { exists: o.exists, file: o.file, dir: o.dir, size: o.size, mtimeMs: o.mtimeMs, executable: o.executable }
}

function todos(v: unknown): GitTodoItem[] | null {
  if (!Array.isArray(v)) return null
  const out: GitTodoItem[] = []
  for (const t of v) {
    if (!t || typeof t !== 'object') return null
    const o = t as Record<string, unknown>
    if (!isStr(o.cmd) || !isStr(o.oid) || !isStr(o.subject)) return null
    out.push({ cmd: o.cmd, oid: o.oid, subject: o.subject })
  }
  return out
}

/**
 * 中间态整帧。逐档校验 —— 这一帧决定「继续 / 跳过 / 放弃」三个按钮出不出现,
 * 猜错的两个方向都很贵:该有的没有(人以为 rebase 没开始),不该有的有(点了报错)。
 */
function sequencer(v: unknown): GitSequencer | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  switch (o.kind) {
    case 'none':
      return { kind: 'none' }
    case 'merge': {
      const heads = strArray(o.heads)
      return heads ? { kind: 'merge', heads } : null
    }
    case 'rebase': {
      const todo = todos(o.todo)
      if (!isStr(o.onto) || !isStr(o.headName) || !isNum(o.step) || !isNum(o.total) || !todo) return null
      const stopped = o.stoppedSha
      if (stopped !== undefined && !isStr(stopped)) return null
      return {
        kind: 'rebase',
        onto: o.onto,
        headName: o.headName,
        ...(stopped === undefined ? {} : { stoppedSha: stopped }),
        step: o.step,
        total: o.total,
        todo
      }
    }
    case 'am':
      return isNum(o.step) && isNum(o.total) ? { kind: 'am', step: o.step, total: o.total } : null
    case 'cherry-pick':
    case 'revert':
      return isStr(o.head) ? { kind: o.kind, head: o.head } : null
    case 'bisect': {
      const t = o.tally
      if (!t || typeof t !== 'object' || !isStr(o.log)) return null
      const y = t as Record<string, unknown>
      if (!isNum(y.good) || !isNum(y.bad) || !isNum(y.skipped) || !isStr(y.firstBad) || !isStr(y.firstBadSubject))
        return null
      return {
        kind: 'bisect',
        tally: {
          good: y.good,
          bad: y.bad,
          skipped: y.skipped,
          firstBad: y.firstBad,
          firstBadSubject: y.firstBadSubject
        },
        log: o.log
      }
    }
    default:
      return null
  }
}

/**
 * 一行会话记录。`sessionId` / `lastModified` 缺一个就整条判废 —— 那两格是历史侧栏的
 * **主键和排序键**,补一个假值出来就是画一条点不开的记录。`summary`/`firstPrompt` 允许缺席
 * (CLI 还没写 ai-title 的会话就是没有),但类型不对同样判废。
 */
function sessionRow(v: unknown): NodeSessionRow | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isStr(o.sessionId) || !isNum(o.lastModified)) return null
  if (o.summary !== undefined && !isStr(o.summary)) return null
  if (o.firstPrompt !== undefined && !isStr(o.firstPrompt)) return null
  return {
    sessionId: o.sessionId,
    lastModified: o.lastModified,
    ...(o.summary !== undefined ? { summary: o.summary } : {}),
    ...(o.firstPrompt !== undefined ? { firstPrompt: o.firstPrompt } : {})
  }
}

/** 整条判废,不做局部丢弃 —— 少几段会话没人看得出来,而"少了几段"和"就这几段"没法区分。 */
function sessionRows(v: unknown): NodeSessionRow[] | null {
  if (!Array.isArray(v)) return null
  const out: NodeSessionRow[] = []
  for (const e of v) {
    const row = sessionRow(e)
    if (!row) return null
    out.push(row)
  }
  return out
}

/** `{oldText,newText}` 一对。两格都得是字符串 —— 少一格 diff 卡就画成"整个文件都是新增"。 */
function hunk(v: unknown): { oldText: string; newText: string } | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  return isStr(o.oldText) && isStr(o.newText) ? { oldText: o.oldText, newText: o.newText } : null
}

/** `ToolFileChange` —— diff 卡的全部内容。`created` 可缺席,缺席即 false(那是类型本身的语义)。 */
function fileChange(v: unknown): ToolFileChange | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isStr(o.filePath) || !Array.isArray(o.hunks)) return null
  if (o.created !== undefined && !isBool(o.created)) return null
  const hunks: Array<{ oldText: string; newText: string }> = []
  for (const h of o.hunks) {
    const one = hunk(h)
    if (!one) return null
    hunks.push(one)
  }
  return { filePath: o.filePath, ...(o.created !== undefined ? { created: o.created } : {}), hunks }
}

/** `ImageRef` —— 两格都必需:少 id 就是一条取不到图的引用(渲染层会画一个碎图标)。 */
function imageRef(v: unknown): ImageRef | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  return isStr(o.mediaType) && isStr(o.id) ? { mediaType: o.mediaType, id: o.id } : null
}

/** `TodoItem`。`status` 只认那三个字面量 —— 别的值会让进度格渲染成空白。 */
function todoItem(v: unknown): TodoItem | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isStr(o.content)) return null
  if (o.status !== 'pending' && o.status !== 'in_progress' && o.status !== 'completed') return null
  if (o.activeForm !== undefined && !isStr(o.activeForm)) return null
  return {
    content: o.content,
    status: o.status,
    ...(o.activeForm !== undefined ? { activeForm: o.activeForm } : {})
  }
}

/** `BgNote` —— taskId/summary 必需(铃铛标签的标题从 summary 翻),其余可缺席但缺席以外必须是对的类型。 */
function bgNote(v: unknown): BgNote | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isStr(o.taskId) || !isStr(o.summary)) return null
  const out: BgNote = { taskId: o.taskId, summary: o.summary }
  for (const k of ['toolUseId', 'status', 'outputFile', 'note', 'result', 'event', 'failures'] as const) {
    if (o[k] === undefined) continue
    if (!isStr(o[k])) return null
    out[k] = o[k]
  }
  for (const k of ['resultLen', 'at'] as const) {
    if (o[k] === undefined) continue
    if (!isNum(o[k])) return null
    out[k] = o[k]
  }
  if (o.usage !== undefined) {
    if (!o.usage || typeof o.usage !== 'object') return null
    const u = o.usage as Record<string, unknown>
    const usage: NonNullable<BgNote['usage']> = {}
    for (const k of ['tokens', 'toolUses', 'durationMs'] as const) {
      if (u[k] === undefined) continue
      if (!isNum(u[k])) return null
      usage[k] = u[k]
    }
    out.usage = usage
  }
  return out
}

/**
 * 一条历史条目。共有的 `at` 先校验、最后挂回去,中间按 `kind` 分派。
 *
 * ⚠️ 2026-12-17:`at`(054aea35)和 `bgnote`(5cb16820)加进 `TranscriptItem` 时这里没跟上。
 *    前者被静默剥掉(远程历史没有时间),后者让 `transcriptItems` 整条判废 —— 屏幕上是
 *    「读不到引擎「stable」上的会话记录」,而节点那边 140ms 就把 2.6MB 正文回过来了。
 *    往 `TranscriptItem` 加 kind / 字段,**这里必须同步加**(`remote-fs.test.ts` 有一条全 kind 往返用例钉着)。
 */
function transcriptItem(v: unknown): TranscriptItem | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (o.at !== undefined && !isNum(o.at)) return null
  const body = transcriptItemBody(o)
  if (!body) return null
  return o.at !== undefined ? { at: o.at, ...body } : body
}

/**
 * `kind` 那一半。认不出的 kind 判废 —— 不做"降级成一条 assistant 文本",
 * 那会让一次协议不匹配长得像"模型说了句奇怪的话"。
 */
function transcriptItemBody(o: Record<string, unknown>): TranscriptItem | null {
  switch (o.kind) {
    case 'user': {
      if (!isStr(o.text)) return null
      if (o.images !== undefined && !isNum(o.images)) return null
      if (o.rewindUuid !== undefined && !isStr(o.rewindUuid)) return null
      let imageData: ImageRef[] | undefined
      if (o.imageData !== undefined) {
        if (!Array.isArray(o.imageData)) return null
        imageData = []
        for (const r of o.imageData) {
          const one = imageRef(r)
          if (!one) return null
          imageData.push(one)
        }
      }
      return {
        kind: 'user',
        text: o.text,
        ...(o.images !== undefined ? { images: o.images } : {}),
        ...(imageData ? { imageData } : {}),
        ...(o.rewindUuid !== undefined ? { rewindUuid: o.rewindUuid } : {})
      }
    }
    case 'assistant':
    case 'thinking':
      return isStr(o.text) ? { kind: o.kind, text: o.text } : null
    case 'tool': {
      if (!isStr(o.toolUseId) || !isStr(o.tool)) return null
      if (o.argSummary !== undefined && !isStr(o.argSummary)) return null
      if (o.output !== undefined && !isStr(o.output)) return null
      if (o.isError !== undefined && !isBool(o.isError)) return null
      let change: ToolFileChange | undefined
      if (o.change !== undefined) {
        const c = fileChange(o.change)
        if (!c) return null
        change = c
      }
      return {
        kind: 'tool',
        toolUseId: o.toolUseId,
        tool: o.tool,
        ...(o.argSummary !== undefined ? { argSummary: o.argSummary } : {}),
        ...(o.output !== undefined ? { output: o.output } : {}),
        ...(o.isError !== undefined ? { isError: o.isError } : {}),
        ...(change ? { change } : {})
      }
    }
    case 'todos': {
      if (!Array.isArray(o.todos)) return null
      const todos: TodoItem[] = []
      for (const t of o.todos) {
        const one = todoItem(t)
        if (!one) return null
        todos.push(one)
      }
      return { kind: 'todos', todos }
    }
    case 'bgnote': {
      if (o.place !== 'wake' && o.place !== 'mid') return null
      if (!Array.isArray(o.notes)) return null
      const notes: BgNote[] = []
      for (const n of o.notes) {
        const one = bgNote(n)
        if (!one) return null
        notes.push(one)
      }
      return { kind: 'bgnote', place: o.place, notes }
    }
    default:
      return null
  }
}

/**
 * 一整段历史正文。**整条判废**,同 `sessionRows` 那条理由 —— 局部丢弃的表现是"这段历史里
 * 少了几轮对话",而屏幕上和"当时就聊了这几轮"完全一样。
 */
function transcriptItems(v: unknown): TranscriptItem[] | null {
  if (!Array.isArray(v)) return null
  const out: TranscriptItem[] = []
  for (const e of v) {
    const one = transcriptItem(e)
    if (!one) return null
    out.push(one)
  }
  return out
}

/**
 * `sessions.recent` 的一整批。两格都必需、**整条判废**。
 *
 * ⚠️ 为什么不做局部丢弃:这批是 episodic 的**候选集**,而水位是按 session_id 记的 ——
 *    悄悄漏掉一条,那一段就永远不会再被当成候选(下一轮它还是漏的),表现是「明明聊过却
 *    查不到」。整条判废则会让上层抛 `SessionsUnreachable`,下一轮原样重试。
 */
function recentRows(v: unknown): NodeRecentSession[] | null {
  if (!Array.isArray(v)) return null
  const out: NodeRecentSession[] = []
  for (const e of v) {
    if (!e || typeof e !== 'object') return null
    const o = e as Record<string, unknown>
    if (!isStr(o.sessionId) || !isNum(o.mtimeMs)) return null
    out.push({ sessionId: o.sessionId, mtimeMs: o.mtimeMs })
  }
  return out
}

/** 用量摘要里那些「相加就对了」的计数格,逐格必需 —— 少一格就是少一块账,见 `HABIT_COUNTERS`。 */
function fileHabit(v: unknown): FileHabit | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isBool(o.compacted)) return null
  const hours = numRecord(o.hours)
  const effort = numRecord(o.effort)
  if (!hours || !effort) return null
  const out = emptyFileHabit()
  for (const k of HABIT_COUNTERS) {
    const n = o[k]
    if (!isNum(n)) return null
    out[k] = n
  }
  out.compacted = o.compacted
  out.hours = hours
  out.effort = effort
  return out
}

/**
 * 一份 jsonl 的用量摘要。
 *
 * ⚠️ `hist` 的长度**必须**等于 `CONTEXT_BUCKETS.length`。短一截会静默丢掉尾部那几个桶,而
 *    那几个桶正是"上下文特别大"的那些请求 —— 分位数会一起往下偏,屏幕上是个看起来很正常的数。
 */
function usageDigest(v: unknown): UsageDigest | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!Array.isArray(o.rows) || !Array.isArray(o.hist)) return null
  if (o.hist.length !== CONTEXT_BUCKETS.length || !o.hist.every(isNum)) return null
  if (o.cwd !== undefined && !isStr(o.cwd)) return null
  const habit = fileHabit(o.habit)
  if (!habit) return null
  const rows: LedgerRow[] = []
  for (const e of o.rows) {
    if (!e || typeof e !== 'object') return null
    const x = e as Record<string, unknown>
    if (!isStr(x.day) || !isStr(x.model)) return null
    if (
      !isNum(x.input) ||
      !isNum(x.output) ||
      !isNum(x.cacheRead) ||
      !isNum(x.cacheWrite1h) ||
      !isNum(x.cacheWrite5m) ||
      !isNum(x.requests)
    )
      return null
    // 只认 `true` 或缺省。老节点不带这个字段 —— 那台机器上 Haiku 5.5 的长 prompt 请求会按短档
    // 计价(偏低),直到节点换上新 bundle;这是已知的过渡代价,不值得为它整条判废。
    if (x.longPrompt !== undefined && x.longPrompt !== true) return null
    rows.push({
      day: x.day,
      model: x.model,
      input: x.input,
      output: x.output,
      cacheRead: x.cacheRead,
      cacheWrite1h: x.cacheWrite1h,
      cacheWrite5m: x.cacheWrite5m,
      requests: x.requests,
      ...(x.longPrompt === true ? { longPrompt: true as const } : {})
    })
  }
  return { rows, hist: o.hist as number[], habit, ...(o.cwd !== undefined ? { cwd: o.cwd } : {}) }
}

/**
 * `usage.scan` / `usage.scanCodex` / `usage.scanCursor` 的整个回包。**整条判废**(同 `sessionRows` 那条理由)。
 *
 * ⚠️ `digest: null` 在**这一层**是合法值(「你缓存里那份还新鲜」),所以它和 `undefined`
 *    要分开:少一格 digest 会让控制面拿一份**不存在**的缓存当真,那一份的账就凭空消失了。
 */
function usageFiles(v: unknown): NodeUsageScan | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!Array.isArray(o.files) || !isNum(o.dropped) || !isNum(o.unreadable)) return null
  const files: NodeUsageFile[] = []
  for (const e of o.files) {
    if (!e || typeof e !== 'object') return null
    const x = e as Record<string, unknown>
    if (!isStr(x.path) || !isNum(x.mtimeMs) || !isNum(x.size)) return null
    // 只有**写明的** null 才是"用你缓存里那份"。缺席的键读出来是 undefined,它走下面这条:
    // `usageDigest(undefined)` 判废 ⇒ 整条回包废。所以不用再单独拦一次「键在不在」——
    // 拦了也永远不会被执行到(变异验证里那一行没有任何用例能抓住)。
    const digest = x.digest === null ? null : usageDigest(x.digest)
    if (x.digest !== null && !digest) return null
    files.push({ path: x.path, mtimeMs: x.mtimeMs, size: x.size, digest })
  }
  return { files, dropped: o.dropped, unreadable: o.unreadable }
}

/**
 * `ForkResult`(`sessions.fork`)。
 *
 * ⚠️ 刻意**不**用 `okFlag`:那个只看一个布尔,而这条回包里 `ok:true` 时的 `sessionId`
 * 是整件事的产物 —— 少了它控制面会以为分叉成了、然后去 resume 一个 `undefined`,
 * 表现是"点了改写重发,开出一个空标签"。所以 `ok:true` 必须带一个非空 id,否则整条判废。
 */
function forkResult(v: unknown): NodeRpcResults['sessions.fork'] | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (typeof o.ok !== 'boolean') return null
  if (o.ok) {
    // 唯一的例外:`fresh`(✎ 改写的就是第一条,前面没有可抄的)—— 这时**不许**带 id,
    // 渲染层据此开空白标签。两样都没有 / 两样都有,都判废。
    if (o.fresh === true) return o.sessionId === undefined ? { ok: true, fresh: true } : null
    if (!isStr(o.sessionId) || !o.sessionId) return null
    return { ok: true, sessionId: o.sessionId }
  }
  // 失败那一支:`error` 可以缺(界面自己有兜底话术),但给了就得是个字符串。
  if (o.error !== undefined && !isStr(o.error)) return null
  return { ok: false, error: isStr(o.error) ? o.error : undefined }
}

/**
 * `RewindPreview`(`sessions.rewind`,预览和真回退共用一个形状)。
 *
 * ⚠️ 这里**不允许缺字段补默认值**,和 `forkResult` 同一条理由、后果更重:
 *   · 少一格 `canRewind` ⇒ 补 false 的话,一次**已经改了 VM 上文件**的真回退会被界面说成"没能
 *     回退",用户接着自己去改文件 —— 改在一份已经被还原过的工作区上。
 *   · `filesChanged` 缺格补 `[]` ⇒ 预览弹窗写"0 个文件会变",而真按下去会变一堆。
 * 所以形状不对就整条判废,由 `remoteFs` 统一翻成"读不到那台引擎",让人重试而不是看一句假话。
 *
 * ⓘ 节点侧(`node/rewind.ts`)自己已经保证四格都在(失败也回一份完整的),所以这里的严格只针对
 *   "回包被中途改过 / 版本不匹配的老节点"这两种情形。
 */
function rewindPreview(v: unknown): NodeRpcResults['sessions.rewind'] | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (!isBool(o.canRewind) || !isNum(o.insertions) || !isNum(o.deletions)) return null
  const files = strArray(o.filesChanged)
  if (!files) return null
  // `error` 可以缺(成功那一支就没有),但给了就得是字符串。
  if (o.error !== undefined && !isStr(o.error)) return null
  // 这两格也是:缺席有意思(不是整目录还原 / 没有可撤销的),给了就得对。
  if (o.wholeTree !== undefined && o.wholeTree !== true) return null
  if (o.undo !== undefined && !isStr(o.undo)) return null
  if (o.undoGone !== undefined && o.undoGone !== true) return null
  const nested = o.nested === undefined ? [] : strArray(o.nested)
  const kept = o.kept === undefined ? [] : strArray(o.kept)
  if (!nested || !kept) return null
  return {
    canRewind: o.canRewind,
    filesChanged: files,
    insertions: o.insertions,
    deletions: o.deletions,
    ...(o.wholeTree ? { wholeTree: true as const } : {}),
    ...(nested.length > 0 ? { nested } : {}),
    ...(kept.length > 0 ? { kept } : {}),
    ...(isStr(o.undo) ? { undo: o.undo } : {}),
    ...(o.undoGone ? { undoGone: true as const } : {}),
    ...(isStr(o.error) ? { error: o.error } : {})
  }
}

/**
 * `notes.dir` 的回包 —— `{ dir: string | null; exists: boolean }`。
 *
 * ⚠️ `dir` 为 null 时 `exists` **必须**是 false,这里当场判废而不是"顺手纠正"成 false:
 *    一个说「没有记忆这回事、但它存在」的节点,要么是版本对不上,要么是回包被人改过,
 *    两种都不该被悄悄捏成一个看起来正常的值。
 */
function notesState(v: unknown): NotesState | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.exists !== 'boolean') return null
  if (o.dir === null) return o.exists ? null : { dir: null, exists: false }
  return isStr(o.dir) ? { dir: o.dir, exists: o.exists } : null
}

/** `Record<string,number>`(`sessions.mtimes`)。有一个值不是数就整条判废。 */
function numRecord(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, number> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!isNum(val)) return null
    out[k] = val
  }
  return out
}

// ── lsp.* 的 coerce ──────────────────────────────────────────────────────────
//
// 背景:server 跑在 VM 里的节点进程上,结果跨隧道回到控制面,和上面所有 op 一样 UNTRUSTED。
// 但这几条比别的 op 更要紧 ——「静默丢几条」在这里不是"树上少画一个文件",而是「用户照着
// 一份被腰斩的引用列表去删代码」(见 `shared/lsp.ts` 里 `LspReferencesResult.truncated` 那条
// 注释)。所以主结果(`locations`/`references`/`symbols`/`hovers`)继续照 `fsEntries` 的规矩:
// 一条形状不对,整条判废。

/** `LspLocation`。⚠️ `outside` 不补默认值 —— 漏了就是形状不对,判废;给了但不是 bool 同样判废。
 *  （不是"缺省当 false"：补成 false 会让一个项目外的绝对路径被当成项目内的相对路径,
 *  下游拿它 `resolve(root, path)` 会解析到错误的地方,且**不会报错**,表现是跳到一个不相关
 *  的文件而不自知 —— 比"跳不过去"坏得多。） */
function lspLocation(v: unknown): LspLocation | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isStr(o.path) || !isNum(o.line) || !isNum(o.column) || !isStr(o.serverId)) return null
  if (o.outside !== undefined && !isBool(o.outside)) return null
  return {
    path: o.path,
    line: o.line,
    column: o.column,
    serverId: o.serverId,
    ...(o.outside !== undefined ? { outside: o.outside } : {})
  }
}

/** `LspReference` = `LspLocation` + 可选 `preview`。 */
function lspReference(v: unknown): LspReference | null {
  const base = lspLocation(v)
  if (!base) return null
  const o = v as Record<string, unknown>
  if (o.preview !== undefined && !isStr(o.preview)) return null
  return { ...base, ...(o.preview !== undefined ? { preview: o.preview } : {}) }
}

/**
 * `LspSymbol`。`container` 可缺(顶层符号没有容器),缺席不是"没有容器名"的默认值,是协议本身的语义。
 * `range` 可缺:旧版本的节点不给。
 */
function lspSymbol(v: unknown): LspSymbol | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (
    !isStr(o.name) ||
    !isNum(o.kind) ||
    !isNum(o.line) ||
    !isNum(o.column) ||
    !isStr(o.serverId) ||
    !isNum(o.depth)
  )
    return null
  if (o.container !== undefined && !isStr(o.container)) return null
  const r = o.range as Record<string, unknown> | null | undefined
  if (r != null && (!isNum(r.startLine) || !isNum(r.startColumn) || !isNum(r.endLine) || !isNum(r.endColumn))) return null
  return {
    name: o.name,
    kind: o.kind,
    line: o.line,
    column: o.column,
    serverId: o.serverId,
    depth: o.depth,
    ...(o.container !== undefined ? { container: o.container } : {}),
    ...(r != null ? { range: { startLine: r.startLine, startColumn: r.startColumn, endLine: r.endLine, endColumn: r.endColumn } as LspSymbol['range'] } : {})
  }
}

/** `LspHover`。一段悬停说明,两格都必需(没有 serverId 就不知道该不该合并/分段)。 */
function lspHover(v: unknown): LspHover | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  return isStr(o.markdown) && isStr(o.serverId) ? { markdown: o.markdown, serverId: o.serverId } : null
}

/**
 * `LspInstallSpec`。三种 kind 各自的必需字段。
 *
 * ⚠️ `download` 的 `sha256` 不是可选项(shared/lsp.ts 里原话:"这是新开的一条联网出口") ——
 * 缺了就判废这一个 install,不补、不降级成"当作没有 sha256 校验"。
 */
function lspInstallSpec(v: unknown): LspInstallSpec | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  switch (o.kind) {
    case 'npm': {
      if (!isStr(o.pkg)) return undefined
      if (o.version !== undefined && !isStr(o.version)) return undefined
      // ⚠️ `extraPkgs` 形状不对就判废**整个 install**,不是"丢掉这个字段继续"。
      //    降级留下的是一条看着能用的 npm 条目,点了安装装出来的 server 起得来、
      //    回答全是空的(见 shared/lsp.ts 对这个字段的注释)—— 那比没有这条条目更坏。
      const extra = o.extraPkgs === undefined ? undefined : strArray(o.extraPkgs)
      if (o.extraPkgs !== undefined && !extra) return undefined
      return {
        kind: 'npm',
        pkg: o.pkg,
        ...(o.version !== undefined ? { version: o.version } : {}),
        ...(extra ? { extraPkgs: extra } : {})
      }
    }
    case 'download': {
      if (!o.assets || typeof o.assets !== 'object') return undefined
      const assets: Partial<Record<LspPlatform, LspDownloadAsset>> = {}
      for (const [plat, raw] of Object.entries(o.assets as Record<string, unknown>)) {
        // 平台键认白名单。放一个不认识的键过去,它会在设置页上画成"这台机器有产物",
        // 而真要装的时候才发现没有 —— 那一步在 VM 里,错误信息要绕一圈才回得来。
        if (!DOWNLOAD_PLATFORMS.includes(plat as LspPlatform)) return undefined
        if (!raw || typeof raw !== 'object') return undefined
        const a = raw as Record<string, unknown>
        // ⚠️ 这三条不是客套:`sha256` 是整个 download 档存在的前提(没它就是"往用户机器上
        //    落一个任意来源的可执行文件"),所以必须是**正好 64 位小写 hex**,不是"有个字符串"。
        //    `https` 同理 —— 一条 http 的 URL 配一个对得上的 sha256 仍然泄露你在装什么。
        if (!isStr(a.url) || !a.url.startsWith('https://')) return undefined
        if (!isStr(a.sha256) || !/^[0-9a-f]{64}$/.test(a.sha256)) return undefined
        if (!DOWNLOAD_UNPACK.includes(a.unpack as LspDownloadAsset['unpack'])) return undefined
        if (a.binPath !== undefined && !isStr(a.binPath)) return undefined
        assets[plat as LspPlatform] = {
          url: a.url,
          sha256: a.sha256,
          unpack: a.unpack as LspDownloadAsset['unpack'],
          ...(isStr(a.binPath) ? { binPath: a.binPath } : {})
        }
      }
      // 一条都没有 ⇒ 判废整条 install。留一个空 assets 的话,界面上那一行会画出
      // 「可以装」的按钮,点下去必然失败。
      if (o.hint !== undefined && !isStr(o.hint)) return undefined
      return Object.keys(assets).length > 0
        ? { kind: 'download', assets, ...(isStr(o.hint) ? { hint: o.hint } : {}) }
        : undefined
    }
    case 'system':
      return isStr(o.hint) ? { kind: 'system', hint: o.hint } : undefined
    default:
      return undefined
  }
}

/**
 * 一条 `LspProblem`(判别联合,13 种 kind)。
 *
 * ── 取舍(核过 `explainProblem`,`src/renderer/src/editor/code-nav.ts`):───────────
 * 那边是一个**穷尽 switch、没有 default**——它信任「送进来的 kind 只会是这 13 种之一」。
 * 这份信任在编译期成立,但 problems 是跨隧道来的 `unknown`:一个版本不对的节点完全可能回一个
 * 我们还不认识的 kind,或者某个必需字段漏填。两种选择:
 *   · 太严(一条不对就判废整个 `problems` 乃至整条回包)⇒ 节点侧某个 server 新加了一种 problem
 *     kind,所有**其它**server 的正常结果跟着一起消失,用户看到的是"什么都没发生"。
 *   · 太松(原样转发)⇒ `explainProblem` 的 switch 落空(TS 挡的是编译期,这里是运行期的
 *     unknown),或者拼出一句带 `undefined` 的空话。
 * 选择:**认不出的 kind / 关键字段形状不对,丢掉那一条 problem,不判废整个回包**——因为
 * `problems` 本身是"附带说明"(shared/lsp.ts 的原话),而 `locations`/`references`/… 才是主结果。
 * 丢一条 problem 的后果顶多是「这个 server 出了什么事」少说一句,比"连它找到的结果也一起没了"
 * 轻得多。
 */
function lspProblem(v: unknown): LspProblem | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  switch (o.kind) {
    case 'no-spec':
      return isStr(o.ext) ? { kind: 'no-spec', ext: o.ext } : undefined
    case 'not-installed': {
      if (!isStr(o.serverId) || !isStr(o.serverName)) return undefined
      // `install` 本身是可选字段;给了但形状不对时降级成"没给"——用户仍然看得到
      // "还没装"这句话,只是少了安装按钮该画哪种,比连这句话一起丢掉损失小。
      const install = lspInstallSpec(o.install)
      return { kind: 'not-installed', serverId: o.serverId, serverName: o.serverName, ...(install ? { install } : {}) }
    }
    case 'spawn-failed':
    case 'crashed': {
      if (!isStr(o.serverId) || !isStr(o.stderr)) return undefined
      if (o.exitCode !== null && !isNum(o.exitCode)) return undefined
      return { kind: o.kind, serverId: o.serverId, exitCode: o.exitCode as number | null, stderr: o.stderr }
    }
    case 'handshake-timeout':
    case 'request-timeout':
      return isStr(o.serverId) && isNum(o.ms) ? { kind: o.kind, serverId: o.serverId, ms: o.ms } : undefined
    case 'handshake-rejected':
      return isStr(o.serverId) && isNum(o.code) && isStr(o.message)
        ? { kind: 'handshake-rejected', serverId: o.serverId, code: o.code, message: o.message }
        : undefined
    case 'no-root': {
      const tried = strArray(o.tried)
      return isStr(o.serverId) && tried ? { kind: 'no-root', serverId: o.serverId, tried } : undefined
    }
    case 'no-compile-db': {
      const wanted = strArray(o.wanted)
      // `hint` 是**必填**:这条 problem 的全部价值就是那条生成命令,没有它剩下的半句
      // (「没有编译数据库」)只会让人去重装一个已经装好的 server。宁可整条丢掉。
      return isStr(o.serverId) && isStr(o.serverName) && wanted && isStr(o.hint)
        ? { kind: 'no-compile-db', serverId: o.serverId, serverName: o.serverName, wanted, hint: o.hint }
        : undefined
    }
    case 'disabled':
      return isStr(o.serverId) ? { kind: 'disabled', serverId: o.serverId } : undefined
    case 'needs-opt-in':
    case 'rename-unsupported':
      return isStr(o.serverId) && isStr(o.serverName)
        ? { kind: o.kind, serverId: o.serverId, serverName: o.serverName }
        : undefined
    case 'globally-disabled':
      return { kind: 'globally-disabled' }
    case 'project-disabled':
      return { kind: 'project-disabled' }
    case 'remote-failed': {
      if (!isStr(o.harnessId)) return undefined
      if (o.why !== 'unreachable' && o.why !== 'stale-node' && o.why !== 'refused' && o.why !== 'malformed')
        return undefined
      if (o.detail !== undefined && !isStr(o.detail)) return undefined
      return { kind: 'remote-failed', harnessId: o.harnessId, why: o.why, ...(o.detail !== undefined ? { detail: o.detail } : {}) }
    }
    default:
      // 认不出的 kind —— 见上面那段注释,丢这一条,不判废整个 problems。
      return undefined
  }
}

/** `problems` 整个字段。注意和主结果数组的不同:这里**局部丢弃**(理由见 `lspProblem`)。 */
function lspProblems(v: unknown): LspProblem[] | null {
  if (!Array.isArray(v)) return null
  const out: LspProblem[] = []
  for (const p of v) {
    const one = lspProblem(p)
    if (one) out.push(one)
  }
  return out
}

/** `LspAsked` 那两格(`asked`/`problems`),definition/references/symbols/hover 四条共用。 */
function lspAsked(o: Record<string, unknown>): { asked: string[]; problems: LspProblem[] } | null {
  const asked = strArray(o.asked)
  const problems = lspProblems(o.problems)
  return asked && problems ? { asked, problems } : null
}

function lspDefinitionResult(v: unknown): LspDefinitionResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const asked = lspAsked(o)
  if (!asked || !Array.isArray(o.locations)) return null
  const locations: LspLocation[] = []
  for (const l of o.locations) {
    const one = lspLocation(l)
    if (!one) return null
    locations.push(one)
  }
  return { ...asked, locations }
}

function lspReferencesResult(v: unknown): LspReferencesResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const asked = lspAsked(o)
  if (!asked || !Array.isArray(o.references)) return null
  const references: LspReference[] = []
  for (const r of o.references) {
    const one = lspReference(r)
    if (!one) return null
    references.push(one)
  }
  // `truncated` 的存在本身是用户必须看到的事实(见 shared/lsp.ts 那条「悄悄只给前 200 条」的
  // 注释);所以它不能被悄悄补成"没截断" —— 缺席合法,出现了就必须是个有限数字。
  if (o.truncated !== undefined && !isNum(o.truncated)) return null
  return { ...asked, references, ...(o.truncated !== undefined ? { truncated: o.truncated } : {}) }
}

/**
 * 一处改动。**整条判废,不补默认值** —— 这是 lsp.* 里唯一一组会落到磁盘上的数据,
 * 比 `lspLocation` 那条更不能将就:
 *   · 少一个数字就按 0 办 ⇒ 那一刀砍在文件开头,而它**不报错**
 *   · `newText` 缺了按空串办 ⇒ 那一处被**删掉**,用户要的是改名
 * 所以六格全必需,一格不对整个 rename 回包作废(走 `malformed`,屏幕上说得出"两边
 * 版本对不上"),而不是落一份半对的清单下去。
 */
function lspTextEdit(v: unknown): LspTextEdit | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isStr(o.path) || !isStr(o.newText)) return null
  if (!isNum(o.startLine) || !isNum(o.startColumn) || !isNum(o.endLine) || !isNum(o.endColumn)) return null
  return {
    path: o.path,
    startLine: o.startLine,
    startColumn: o.startColumn,
    endLine: o.endLine,
    endColumn: o.endColumn,
    newText: o.newText
  }
}

function lspPrepareRenameResult(v: unknown): LspPrepareRenameResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const asked = lspAsked(o)
  if (!asked) return null
  // ⚠️ `canRename` **不补默认值**。补 true 会让一个形状不对的回包变成"能改名",
  //    用户敲完新名字才在下一步撞墙;补 false 会把能改的说成不能改。两种都是说假话。
  if (!isBool(o.canRename)) return null
  if (o.by !== null && !isStr(o.by)) return null
  let range: LspPrepareRenameResult['range'] = null
  if (o.range !== null && o.range !== undefined) {
    const r = o.range as Record<string, unknown>
    if (!isNum(r.startLine) || !isNum(r.startColumn) || !isNum(r.endLine) || !isNum(r.endColumn)) return null
    range = { startLine: r.startLine, startColumn: r.startColumn, endLine: r.endLine, endColumn: r.endColumn }
  }
  if (o.placeholder !== null && o.placeholder !== undefined && !isStr(o.placeholder)) return null
  return {
    ...asked,
    range,
    placeholder: isStr(o.placeholder) ? o.placeholder : null,
    canRename: o.canRename,
    by: isStr(o.by) ? o.by : null
  }
}

/**
 * `LspRenameResult`。**一条 edit 形状不对就判废整条回包**(同 `fsEntries` 的规矩)。
 *
 * ⚠️ 这里绝不能学 `lspProblems` 的"局部丢弃"。丢掉一条引用最坏是单子上少一行;
 *    丢掉一条 **edit** 的后果是**一次只改了一半的改名**落到磁盘上 —— 工程编译不过,
 *    而屏幕上写着"改好了"。
 *
 * ⚠️ `refusedFileOps` / `refusedOutside` 同样是必需的数字,不补 0:补 0 等于把
 *    「我拒了 3 件文件级操作」悄悄变成「什么都没拒」,而那两句话正是用来告诉用户
 *    "这一刀没改全"的。
 */
function lspRenameResult(v: unknown): LspRenameResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const asked = lspAsked(o)
  if (!asked || !Array.isArray(o.edits)) return null
  if (!isNum(o.refusedFileOps) || !isNum(o.refusedOutside)) return null
  if (o.by !== null && !isStr(o.by)) return null
  const edits: LspTextEdit[] = []
  for (const e of o.edits) {
    const one = lspTextEdit(e)
    if (!one) return null
    edits.push(one)
  }
  return {
    ...asked,
    edits,
    by: isStr(o.by) ? o.by : null,
    refusedFileOps: o.refusedFileOps,
    refusedOutside: o.refusedOutside
  }
}

function lspSymbolsResult(v: unknown): LspSymbolsResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const asked = lspAsked(o)
  if (!asked || !Array.isArray(o.symbols)) return null
  const symbols: LspSymbol[] = []
  for (const s of o.symbols) {
    const one = lspSymbol(s)
    if (!one) return null
    symbols.push(one)
  }
  return { ...asked, symbols }
}

function lspHoverResult(v: unknown): LspHoverResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const asked = lspAsked(o)
  if (!asked || !Array.isArray(o.hovers)) return null
  const hovers: LspHover[] = []
  for (const h of o.hovers) {
    const one = lspHover(h)
    if (!one) return null
    hovers.push(one)
  }
  return { ...asked, hovers }
}

/**
 * `LspServerSpec`。这是设置页要画的那张表(§3.1),逐格必需 —— 和 `lspProblem.install` 那种
 * "坏了就降级"不同,这里坏一格就是**整条 server 判废**,见 `lspStatus` 里为什么不局部丢弃。
 */
function lspServerSpec(v: unknown): LspServerSpec | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isStr(o.id) || !isStr(o.name)) return null
  const languages = strArray(o.languages)
  const fileMatch = strArray(o.fileMatch)
  const rootMarkers = strArray(o.rootMarkers)
  if (!languages || !fileMatch || !rootMarkers) return null
  const cmd = o.command
  if (!cmd || typeof cmd !== 'object') return null
  const argv = strArray((cmd as Record<string, unknown>).argv)
  if (!argv) return null
  let install: LspInstallSpec | undefined
  if (o.install !== undefined) {
    install = lspInstallSpec(o.install)
    if (!install) return null
  }
  return {
    id: o.id,
    name: o.name,
    languages,
    fileMatch,
    rootMarkers,
    command: { argv },
    ...(install ? { install } : {}),
    ...(o.initializationOptions !== undefined ? { initializationOptions: o.initializationOptions } : {})
  }
}

/** `LspInstanceStatus` —— 一个活着的实例。设置页的 RSS/peakRss 都从这儿来,逐格必需。 */
function lspInstanceStatus(v: unknown): LspInstanceStatus | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (
    !isStr(o.root) ||
    !isNum(o.pid) ||
    !isBool(o.ready) ||
    !isNum(o.rss) ||
    !isNum(o.peakRss) ||
    !isNum(o.startupMs) ||
    !isNum(o.lastUsedAt)
  )
    return null
  return {
    root: o.root,
    pid: o.pid,
    ready: o.ready,
    rss: o.rss,
    peakRss: o.peakRss,
    startupMs: o.startupMs,
    lastUsedAt: o.lastUsedAt
  }
}

/** `LspResolvedFrom` 的全集。加一档要同时改这儿,否则新那一档会被判废成"回包坏了"。 */
const RESOLVED_FROM: ReadonlySet<LspResolvedFrom> = new Set<LspResolvedFrom>([
  'managed',
  'project',
  'global',
  'platform'
])

/** `NodeLspStatus['servers']` 的一行。 */
function lspServerRow(v: unknown): NodeLspStatus['servers'][number] | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const spec = lspServerSpec(o.spec)
  if (!spec) return null
  if (o.resolvedPath !== null && !isStr(o.resolvedPath)) return null
  // ⚠️ 这一位是**四选一**(§3.3 的发现链档位),不是随便一个字符串:设置页靠它画
  //    「在哪一档找到的」。放一个认不出的值过去,界面上会多出一行说不出名字的来源,
  //    而「装了但用的不是你以为的那个」恰恰只能靠这一行看出来。
  if (o.resolvedFrom !== undefined && !RESOLVED_FROM.has(o.resolvedFrom as LspResolvedFrom)) return null
  if (!Array.isArray(o.running)) return null
  const running: LspInstanceStatus[] = []
  for (const r of o.running) {
    const one = lspInstanceStatus(r)
    if (!one) return null
    running.push(one)
  }
  return {
    spec,
    resolvedPath: o.resolvedPath as string | null,
    ...(o.resolvedFrom !== undefined ? { resolvedFrom: o.resolvedFrom as LspResolvedFrom } : {}),
    running
  }
}

/**
 * `NodeLspStatus`(`lsp.status`)。
 *
 * ⚠️ `servers` 整条判废,不局部丢弃 —— 这是设置页那张表的**全部内容**,不是"附带说明"。
 * 丢一行的表现是"这台机器压根没配这个 server",用户据此去 `.selena/lsp.json` 里重新加一条
 * 本来就有的条目,和 `fsEntries`/`todos` 那条"局部丢弃=静默少文件"是同一类错。
 */
function lspStatus(v: unknown): NodeLspStatus | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!Array.isArray(o.servers)) return null
  const servers: NodeLspStatus['servers'] = []
  for (const s of o.servers) {
    const one = lspServerRow(s)
    if (!one) return null
    servers.push(one)
  }
  const configErrors = strArray(o.configErrors)
  if (!configErrors || !isNum(o.totalRss) || !isStr(o.lspDir)) return null
  // ⚠️ `platform` 三态,**缺席不补默认值**:老节点那一版不报这个字段,而「没问出来」
  //    和「这台机器我们不支持」在界面上是两句不同的话(一句叫"升级那台引擎的节点",
  //    一句叫"这台机器永远没有产物")。这里把缺席原样留成 undefined,别塞 null。
  const platform =
    o.platform === null ? null : DOWNLOAD_PLATFORMS.find((x) => x === o.platform)
  if (o.platform !== undefined && o.platform !== null && !platform) return null
  // ⚠️ `toolchains` 同一套两态规则(缺席原样留 undefined,别塞 `[]`)。**认白名单**:
  //    这个数组会一路走到设置页去决定画不画「安装」按钮,放一个认不出的值过去,
  //    `canInstall` 那边就对不上任何一档 —— 表现是"节点上明明有 cargo,界面却说没有"。
  //    认不出就整条判废(同 `resolvedFrom`),不局部丢弃:丢一个的表现是"那台机器
  //    没有 gem",用户据此去装 ruby,而它本来就装着。
  let toolchains: LspToolchain[] | undefined
  if (o.toolchains !== undefined) {
    if (!Array.isArray(o.toolchains)) return null
    for (const t of o.toolchains) {
      if (!LSP_TOOLCHAINS.includes(t as LspToolchain)) return null
    }
    toolchains = o.toolchains as LspToolchain[]
  }
  // ⚠️⚠️ `runtimes` 比上面那几格**多一道**:它的**值是对面那台机器给的字符串**,
  //    不是一个我们自己的枚举。键认白名单(同 toolchains),值必须**卡死形状** ——
  //    `/^\d+(\.\d+){0,3}$/`,最长 24 个字符。
  //
  //    这道闸挡的不是"版本号写得不规范",是**把它当路径片段用的那一天**。今天
  //    `targetRuntimes` 只喂 `versionAtLeast` 比大小,放一个 `../../x` 进来最多
  //    让比较回 false;但这个值一路到渲染层,而渲染层离"拿它拼一句话/拼一个 key"
  //    只有一行代码的距离。`/rpc` 的鉴权只有一个 Bearer 令牌,红线是**不信对面**,
  //    所以形状在进门这儿就卡死,不指望下游每一处都记得。
  //
  //    认不出就整条判废(同 `toolchains`),不局部丢弃。
  let runtimes: Partial<Record<LspRuntime, string>> | undefined
  if (o.runtimes !== undefined) {
    if (!o.runtimes || typeof o.runtimes !== 'object' || Array.isArray(o.runtimes)) return null
    const got: Partial<Record<LspRuntime, string>> = {}
    for (const [k, val] of Object.entries(o.runtimes as Record<string, unknown>)) {
      if (!LSP_RUNTIMES.includes(k as LspRuntime)) return null
      if (typeof val !== 'string' || val.length > 24 || !/^\d+(\.\d+){0,3}$/.test(val)) return null
      got[k as LspRuntime] = val
    }
    runtimes = got
  }
  // ⚠️⚠️ `runtimeProblems`:**键认白名单、值认枚举、`detail` 一律丢掉**。
  //
  //    `detail` 是那台机器上一个坏掉的目录路径(`JAVA_HOME` 指向的地方)。它在本机档
  //    很有用 —— 「你的 JAVA_HOME 指着 /Users/x/.jenv/versions/system」是整句提示里
  //    唯一可行动的部分。但它是一个**自由字符串**,而上面那一格为了一个点分版本号都
  //    卡死了形状;路径没有形状可卡,收下它就等于在这道闸上开一个"对面想写什么就写
  //    什么、而且会原样显示给用户"的口子。
  //
  //    丢掉的代价是真的:远程档那句提示少了路径,只剩「那台机器上的 JAVA_HOME 指着
  //    一个不存在的目录」。但它**仍然和「没装 Java」分得开** —— 而那才是这一格存在的
  //    理由。可行动性降一档,红线不动。
  let runtimeProblems: Partial<Record<LspRuntime, LspRuntimeTrouble>> | undefined
  if (o.runtimeProblems !== undefined) {
    if (!o.runtimeProblems || typeof o.runtimeProblems !== 'object' || Array.isArray(o.runtimeProblems)) return null
    const got: Partial<Record<LspRuntime, LspRuntimeTrouble>> = {}
    for (const [k, val] of Object.entries(o.runtimeProblems as Record<string, unknown>)) {
      if (!LSP_RUNTIMES.includes(k as LspRuntime)) return null
      const problem = (val as { problem?: unknown } | null)?.problem
      if (!LSP_RUNTIME_PROBLEMS.includes(problem as LspRuntimeProblem)) return null
      got[k as LspRuntime] = { problem: problem as LspRuntimeProblem }
    }
    runtimeProblems = got
  }
  return {
    servers,
    configErrors,
    totalRss: o.totalRss,
    lspDir: o.lspDir,
    ...(o.platform !== undefined ? { platform: platform ?? null } : {}),
    ...(toolchains !== undefined ? { toolchains } : {}),
    ...(runtimes !== undefined ? { runtimes } : {}),
    ...(runtimeProblems !== undefined ? { runtimeProblems } : {})
  }
}

/** `lsp.dispose` —— 一个布尔,照 `okFlag` 的写法但字段名不同(`disposed` 不是 `ok`)。 */
/** LSP 的四档 severity。**认白名单** —— 理由见下面 {@link lspDiagnostic}。 */
const DIAG_SEVERITIES: readonly LspSeverity[] = ['error', 'warning', 'info', 'hint']

/**
 * 一条诊断。
 *
 * ⚠️ `severity` 认**白名单,认不出就把这一条丢掉**,绝不兜一个默认值。这一格是整条链路上
 *    最容易被静默弄坏的:`shared/lsp.ts` 特地让它走**字符串**过线,就是因为两头各有一套
 *    互不相同的数字(LSP `1=Error…4=Hint` / Monaco `Error=8…Hint=1`),传串了不报错,
 *    表现只是屏幕上全变成一个颜色。在这儿兜一个 `'error'` 或 `'hint'` 等于把那番苦心
 *    原地拆掉:前者把提示画成错误,后者把错误画成提示 —— 用户会直接忽略它。
 *
 * ⚠️ 四个坐标**全必需**,一个不对整条丢。少一个按 0 办的话,波浪线画在文件开头,
 *    而它不报错(同 `lspTextEdit` 那条)。
 *
 * ⚠️ `code` / `source` 的 `null` 是**合法值**(「这条没有规则号」),所以单独判:
 *    不是 null 就必须是字符串,缺席按 null 办。
 */
function lspDiagnostic(v: unknown): LspDiagnostic | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const severity = DIAG_SEVERITIES.find((s) => s === o.severity)
  if (!severity || !isStr(o.message)) return null
  if (!isNum(o.line) || !isNum(o.column) || !isNum(o.endLine) || !isNum(o.endColumn)) return null
  if (o.code !== null && o.code !== undefined && !isStr(o.code)) return null
  if (o.source !== null && o.source !== undefined && !isStr(o.source)) return null
  return {
    line: o.line,
    column: o.column,
    endLine: o.endLine,
    endColumn: o.endColumn,
    severity,
    message: o.message,
    code: isStr(o.code) ? o.code : null,
    source: isStr(o.source) ? o.source : null
  }
}

/**
 * `lsp.diagnostics` 的回包。
 *
 * ⚠️ **`items: null` 和 `items: []` 是两句完全不同的话**,这条 coerce 必须把它们分开传到
 *    下游:`null` = 「和你手上那个 `rev` 一样,没变化」,`[]` = 「这个 root 下此刻一条
 *    诊断都没有,把屏幕上的红线全清掉」。把 `null` 兜成 `[]` 的表现是**每 1.2s 把全屏
 *    红线清一次再画回来**;反过来把 `[]` 兜成 `null`,修好的错误永远留在屏幕上。
 *
 * ⚠️ 单条诊断认不出就**丢那一条**,不作废整包。这和 `lspInstallState` 的"整条丢掉"相反,
 *    理由和 `lspProblem` 那边一样:这儿有主结果可留 —— 一包里 50 条有 1 条形状怪,
 *    作废整包等于让这个文件一条红线都没有,而那正是 §17.7 要消灭的那种静默。
 */
function lspDiagnosticsOf(v: unknown): NodeLspDiagnostics | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isNum(o.rev)) return null
  // ⚠️ **只认显式的 `null`,缺席当坏包。** `items: null` 在下游是一句有分量的话
  //    ——「和你手上那版一样,别动屏幕」。把"这个字段压根没有"也翻译成这句,
  //    一个坏回包就会被读成"没变化":红线停在旧的位置上,再也不更新,而且一声不吭。
  //    整包判废至少会掉进 `remoteFsTry` 那条日志里,而且下一拍 1.2s 后就会重问。
  if (o.items === null) return { rev: o.rev, items: null }
  if (!Array.isArray(o.items)) return null
  const items: NonNullable<NodeLspDiagnostics['items']> = []
  for (const row of o.items) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    if (!isStr(r.path) || !isStr(r.serverId) || !Array.isArray(r.items)) continue
    const ds: LspDiagnostic[] = []
    for (const d of r.items) {
      const one = lspDiagnostic(d)
      if (one) ds.push(one)
    }
    items.push({ path: r.path, serverId: r.serverId, items: ds })
  }
  return { rev: o.rev, items }
}

/** `lsp.docSync`。`noSpec` 缺席是常态(那是"这个后缀没有条目"才有的字段)。 */
function lspDocSync(v: unknown): { synced: boolean; noSpec?: string } | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isBool(o.synced)) return null
  return { synced: o.synced, ...(isStr(o.noSpec) ? { noSpec: o.noSpec } : {}) }
}

function lspDocClose(v: unknown): { closed: boolean } | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  return isBool(o.closed) ? { closed: o.closed } : null
}

function lspDispose(v: unknown): { disposed: boolean } | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  return isBool(o.disposed) ? { disposed: o.disposed } : null
}

/** 安装任务的五个阶段(shared/lsp.ts 的 `LspInstallPhase`)。 */
const INSTALL_PHASES = ['preparing', 'installing', 'linking', 'done', 'failed'] as const

/**
 * `lsp.install` / `lsp.installStatus` —— 同一个形状,所以同一份 coerce。
 *
 * ⚠️ `phase` 认**白名单**,不是"是个字符串就行"。这一条和 `lspProblem` 那边的取舍
 *    (认不出就丢掉那一条,留住主结果)**刚好相反**,因为这里没有主结果可留:
 *    `phase` 就是全部。一个认不出的 phase 放过去,渲染层的转圈/按钮状态会卡在一个
 *    它处理不了的值上 —— 表现是按钮永远灰着,而且没有任何一句话说为什么。
 */
function lspInstallState(v: unknown): LspInstallState | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!isStr(o.serverId)) return null
  const phase = INSTALL_PHASES.find((p) => p === o.phase)
  if (!phase) return null
  for (const k of ['note', 'resolvedPath', 'error'] as const) {
    if (o[k] !== undefined && !isStr(o[k])) return null
  }
  return {
    serverId: o.serverId,
    phase,
    ...(isStr(o.note) ? { note: o.note } : {}),
    ...(isStr(o.resolvedPath) ? { resolvedPath: o.resolvedPath } : {}),
    ...(isStr(o.error) ? { error: o.error } : {})
  }
}

/** 那份 `claude` 的三种来路(claude-auth.ts 的 `ClaudeBinSource`)。 */
const BIN_SOURCES = ['bundled', 'fallback', 'path'] as const

/**
 * `node.versions` —— 五格读数,没有一格允许"猜"。
 *
 * ⚠️ 四个版本格认的是 `string | null`,**不补默认值**。`null` 在这里是有意义的答案
 *    (「问不出来」),补个空串会在界面上变成一个看起来有效的空版本号。
 *
 * ⚠️ `binSource` 认白名单,认不出就把**整条丢掉** —— 和 `lspInstallState` 的 `phase`
 *    同一条理由。这一格尤其不能"退成 `'path'`":那会把「认不出」显示成「回落到 PATH 了」,
 *    而这一格存在的全部理由就是报告后面那件事(见 harness-fs.ts 的 `NodeVersions`)。
 *    报一句假的"它回落了"比什么都不报坏得多。
 */
function nodeVersionsOf(v: unknown): NodeVersions | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const binSource = BIN_SOURCES.find((s) => s === o.binSource)
  if (!binSource) return null
  for (const k of ['sdkOnDisk', 'sdkAtBoot', 'claudeBin', 'claudeVersion'] as const) {
    if (o[k] !== null && !isStr(o[k])) return null
  }
  return {
    sdkOnDisk: o.sdkOnDisk as string | null,
    sdkAtBoot: o.sdkAtBoot as string | null,
    claudeBin: o.claudeBin as string | null,
    claudeVersion: o.claudeVersion as string | null,
    binSource
  }
}

/**
 * `node.sdkLatest` 的回包。
 *
 * ⚠️ 和 `nodeVersionsOf` 同一条守则:三格里任何一格的类型不对就**整条丢掉**,不补默认值。
 *    这里尤其不能给 `registry` 兜一个 'https://registry.npmjs.org' —— 它存在的全部意义
 *    就是说出"这个 latest 是从哪问的",猜一个等于把判断依据伪造掉。
 */
function nodeSdkLatestOf(v: unknown): NodeSdkLatest | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  for (const k of ['latest', 'registry', 'error'] as const) {
    if (o[k] !== null && !isStr(o[k])) return null
  }
  return {
    latest: o.latest as string | null,
    registry: o.registry as string | null,
    error: o.error as string | null
  }
}

const SDK_INSTALL_PHASES = ['installing', 'done', 'failed'] as const

/**
 * `node.sdkInstall` / `node.sdkInstallStatus` 的回包。
 *
 * ⚠️ `phase` 认不出就**整条丢掉**,绝不兜一个默认值。兜 `'failed'` 会把一次正在跑的
 *    安装画成失败(用户会再点一次 ⇒ 两个 npm 并发写同一棵树);兜 `'done'` 更糟。
 */
function nodeSdkInstallOf(v: unknown): NodeSdkInstall | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const phase = SDK_INSTALL_PHASES.find((p) => p === o.phase)
  if (!phase || !isStr(o.version)) return null
  return {
    phase,
    version: o.version,
    ...(isStr(o.installed) ? { installed: o.installed } : {}),
    ...(isStr(o.error) ? { error: o.error } : {}),
    // 只认 `true`。这一格是"装完了但还没生效"的唯一出处,猜一个等于替用户决定要不要重启。
    ...(o.needsRestart === true ? { needsRestart: true as const } : {})
  }
}

/** 给「`null` 是合法答案」的 op 用:真 `null` 照回,形状不对回 `undefined`(op 还要列进 {@link NULLABLE})。 */
const orNull =
  <T>(of: (v: unknown) => T | null) =>
  (v: unknown): T | null | undefined =>
    v === null ? null : (of(v) ?? undefined)

/**
 * op → 它的 coerce。返回 `null` 一律表示「这个回包不认」;
 * 那几个 `null` 本身就是合法值的 op(fs.read / fs.image / raw.read / raw.readdir / raw.mkdtemp)
 * 用 `undefined` 表示「不认」,由 `remoteFs` 统一翻译。
 */
const COERCE: { [K in NodeRpcRequest['op']]: (v: unknown) => NodeRpcResults[K] | null | undefined } = {
  'fs.list': fsEntries,
  'fs.read': fsRead,
  'fs.write': fsWrite,
  'fs.create': fsOp,
  'fs.rename': fsOp,
  'fs.copy': fsCopy,
  'fs.trash': fsOp,
  'fs.search': search,
  'fs.image': fsImage,
  'fs.findFiles': strArray,
  'fs.findDirs': strArray,
  'fs.listAll': strArray,
  'fs.indexStatus': indexStatus,
  'fs.watch': tick,
  'fs.poll': tick,
  'fs.unwatch': okFlag,
  'git.run': gitRun,
  'git.sequencer': sequencer,
  'sessions.list': sessionRows,
  'sessions.info': (v) => (v === null ? null : sessionRow(v) ?? undefined),
  'sessions.count': (v) => (isNum(v) && v >= 0 ? v : null),
  'sessions.transcript': (v) => (v === null ? null : transcriptItems(v) ?? undefined),
  'sessions.delete': okFlag,
  'sessions.fork': forkResult,
  'sessions.rewind': rewindPreview,
  'sessions.mtimes': numRecord,
  'sessions.recent': recentRows,
  'usage.scan': usageFiles,
  'usage.scanCodex': usageFiles,
  'usage.scanCursor': usageFiles,
  'raw.read': (v) => (v === null ? null : isStr(v) ? v : undefined),
  'raw.write': okFlag,
  'raw.unlink': okFlag,
  'raw.readdir': (v) => (v === null ? null : strArray(v) ?? undefined),
  'raw.stat': rawStat,
  'raw.mkdtemp': (v) => (v === null ? null : isStr(v) ? v : undefined),
  // ext.* 的回包形状和 fs.list / fs.read / fs.image **逐字相同**(节点那侧调的就是同一个
  // fs-core 函数),所以共用同一份 coerce —— 为它们再抄三个一模一样的校验,正是这个文件
  // 反复在躲的那件事。
  'ext.list': fsEntries,
  'ext.read': fsRead,
  'ext.image': fsImage,
  // ⚠️ 空数组判成"不认":节点至少会报一个沙箱根,`[]` 只可能是回包坏了或 op 名撞上了别的
  //    东西。放过它的表现是「这台引擎什么路径都不归它」—— 一句看起来很正常的错答案。
  //    相对路径同理一律不认:下游拿它做前缀判定,混进一条相对路径等于判据失灵。
  'ext.roots': (v) => {
    const a = strArray(v)
    return a && a.length > 0 && a.every((p) => p.startsWith('/')) ? a : null
  },
  'notes.dir': notesState,
  'lsp.definition': lspDefinitionResult,
  'lsp.references': lspReferencesResult,
  'lsp.symbols': lspSymbolsResult,
  'lsp.hover': lspHoverResult,
  'lsp.prepareRename': lspPrepareRenameResult,
  'lsp.rename': lspRenameResult,
  'lsp.docSync': lspDocSync,
  'lsp.docClose': lspDocClose,
  'lsp.diagnostics': lspDiagnosticsOf,
  'lsp.status': lspStatus,
  'lsp.dispose': lspDispose,
  'lsp.install': lspInstallState,
  // ⚠️ 这条的 `null` 是**合法答案**(「没有这个任务的记录」),所以走 undefined 表示"不认",
  //    而且它在下面的 `NULLABLE` 里 —— 两处是同一件事的两半,漏一处就会把
  //    「不知道装没装」喊成「回包坏了」。
  'lsp.installStatus': (v) => (v === null ? null : lspInstallState(v) ?? undefined),
  // ⚠️ **不在** `NULLABLE` 里:顶层永远是个对象。五格读数各自可以是 `null`(「问不出来」),
  //    但整条回 `null` 只可能是"形状不对、读不到",和上面 `lsp.*` 那七条同理。
  'node.versions': nodeVersionsOf,
  // 同上,顶层永远是对象:`latest: null` 是合法读数(问不到,`error` 里有原话),
  // 整条 `null` 只可能是形状不对。
  'node.sdkLatest': nodeSdkLatestOf,
  'node.sdkInstall': nodeSdkInstallOf,
  // ⚠️ 在 `NULLABLE` 里:`null` 是它的**合法答案**(「这台机器上没有这个任务的记录」,
  //    多半是节点重启过)。不进那个集合的话,这个合法答案会被当成"回包形状不对"。
  'node.sdkInstallStatus': (v) => (v === null ? null : nodeSdkInstallOf(v) ?? undefined),
  'engine.status': orNull(engineStatusOf),
  'engine.install': orNull(engineInstallOf),
  'engine.usage': orNull(engineUsageOf),
  'engine.usageDays': orNull(engineUsageDaysOf),
  'engine.models': engineModelsOf
}

/**
 * 这几条的 `null` 是**合法值**(「这个文件不存在」),所以它们用 `undefined` 表示"不认"。
 * 其余所有 op 的 `null` 就是"不认" —— 两类必须分开,否则下面那句日志要么全不打、要么把
 * 「文件不存在」也喊成回包坏了。
 *
 * ⚠️ 这张表和 `COERCE` 里那几个 `(v) => v === null ? null : …` 是**同一件事的两半**,
 * 加新 op 时两边一起改。
 */
const NULLABLE: ReadonlySet<NodeRpcRequest['op']> = new Set<NodeRpcRequest['op']>([
  'fs.read',
  'fs.image',
  // 「这个 id 在那台机器上没有」是 `sessions.info` 的合法答案(标题轮询在会话刚建、jsonl
  // 还没落盘时就会撞到它)。⚠️ `sessions.list` **不在**这张表里:那条的 null 只能是"读不到",
  // 空历史在节点那侧是个正正经经的 `[]`。
  'sessions.info',
  // 「那台机器上没有这个 id」是 `sessions.transcript` 的合法答案(本机那侧对应的是 `[]`)。
  // 有了它,界面上「这段历史在 VM 上已经不在了」和「读不到那台引擎」才能是两句不同的话。
  // ⚠️ 空数组**不是** null:一段真的没有可读内容的会话回的是 `[]`,照旧走 ok。
  'sessions.transcript',
  'raw.read',
  'raw.readdir',
  'raw.mkdtemp',
  // 同 `fs.read` / `fs.image`:`null` = 「那个文件不在」,是合法答案。
  // ⚠️ `ext.list` **不在**这张表里 —— 它的 null 只能是"读不到",空目录在节点侧是 `[]`。
  'ext.read',
  'ext.image',
  // 「那台机器上没有这个任务的记录」是合法答案(节点重启过,npm 子进程也跟着没了)。
  // ⚠️ 它和「装失败了」是两句话:前者该说"再点一次",后者该把 npm 的错给人看。
  //    不放进这张表的话,前者会被读成回包坏了,屏幕上说的是第三句**都不对**的话。
  'lsp.installStatus',
  // 同上一条,一模一样的理由:「这台节点上没有升级任务的记录」是合法答案。
  // 这一条的后果比 lsp 那条更重 —— 读成"坏了"的话,用户面对的是一次**正在改他 node_modules**
  // 的操作显示为失败,而最自然的反应是再点一次。
  'node.sdkInstallStatus',
  // 「节点不认识这个引擎」/「引擎还没起过,不知道」/「服务端没给」。
  'engine.status',
  'engine.install',
  'engine.usage',
  'engine.usageDays'
  // ⚠️ `lsp.*` 另外七条**刻意不在**这张表里。核过 shared/lsp.ts 的四格真值表:「没找到定义」/
  // 「没有引用」/「没有符号」的合法表达是 `locations: [] / references: [] / symbols: []`,
  // 不是顶层 `null`——`null` 在这六条里从头到尾都只有一个意思:「这个回包形状不对,读不到」。
])

// ── 出口 ─────────────────────────────────────────────────────────────────────

/**
 * 旧节点唯一的自我介绍方式。
 *
 * ⚠️ 这里只能按**文本前缀**认,不能指望一个机器可读的错误码 —— 会撞上这一支的正是那些
 * *老*节点,而老节点里只有 `bad(\`不认识的 op:${op}\`)` 这一句(node/rpc.ts 的 default 分支)。
 * 换句话说:新加一个 code 字段治不了这个病,因为病人是过去的自己。改这个串要连着
 * node/rpc.ts 一起改,而且**旧节点会继续发老串**,所以那边只允许追加、不允许改前缀。
 */
const UNKNOWN_OP_PREFIX = '不认识的 op'

/**
 * 往一台远程 harness 上发一条 RPC,回**已验形状**的结果 —— 附带「为什么没成」。
 *
 * 绝大多数调用方只关心成没成,用下面的 {@link remoteFs}(它把四种失败合成一个 `null`)。
 * 只有那些要把失败**说给用户听**的调用方(如 session-repo 的 SessionsUnreachable)才用这条。
 *
 * ⚠️ `ok:true` 时 `value` 仍可能是 `null` —— `fs.read` / `fs.image` / `raw.*` 的 `null`
 *   是合法值(「这个文件不存在」),见 NULLABLE。
 */
export async function remoteFsTry<K extends NodeRpcRequest['op']>(
  harnessId: string,
  req: Extract<NodeRpcRequest, { op: K }>,
  opts: RemoteRpcOpts = {}
): Promise<{ ok: true; value: NodeRpcResults[K] | null } | { ok: false; failure: RemoteFsFailure }> {
  const res = await remoteRpc(harnessId, req, timeoutFor(req), opts)
  if (!res) return { ok: false, failure: { kind: 'unreachable' } }
  if (!res.ok) {
    const reason = res.reason ?? ''
    if (reason.startsWith(UNKNOWN_OP_PREFIX)) {
      // 单独喊一句:这一种查起来最费时间(隧道通的、health 也通的、就是这条 op 不认识),
      // 而它的修法和其它三种毫无关系 —— 推一份新 bundle 上去,不是重启隧道。
      console.error(
        `[remote-fs] 节点「${harnessId}」上的程序不认识 ${req.op} —— 它比控制面旧,断开重连一次会自动推新的`
      )
      return { ok: false, failure: { kind: 'stale-node', op: req.op } }
    }
    if (reason) console.error(`[remote-fs] ${req.op} 被节点拒绝:${reason}`)
    return { ok: false, failure: { kind: 'refused', reason } }
  }
  const coerced = (COERCE[req.op] as (v: unknown) => NodeRpcResults[K] | null | undefined)(res.value)
  // ⚠️ 两类"不认"都要喊:`undefined` 是 NULLABLE 那几条的信号,`null` 是其余所有 op 的。
  //    早先只判 `undefined`,于是**绝大多数 op 的坏回包一声不吭地变成了空** —— 而这个文件
  //    开头列的三种失效在屏幕上长得一模一样,日志是唯一能把它们分开的东西。
  if (coerced === undefined || (coerced === null && !NULLABLE.has(req.op))) {
    console.error(`[remote-fs] ${req.op} 回包形状不对,当作读不到`)
    return { ok: false, failure: { kind: 'malformed' } }
  }
  return { ok: true, value: coerced }
}

/**
 * 往一台远程 harness 上发一条 RPC,回**已验形状**的结果。
 *
 * 返回 `null` 的四种情形合成一种,因为绝大多数调用方对它们的反应完全一样(报「读不到」):
 * 见 {@link RemoteFsFailure}。要把缘由说给用户听的,用 {@link remoteFsTry}。
 *
 * ⚠️ 唯独 `fs.read` / `fs.image` / `raw.*` 那几条:`null` 同时也是它们的**合法值**
 *   (「这个文件不存在」)。这是刻意的 —— 上层对"读不到"和"没有"的反应本来就一样
 *   (都不显示内容),而硬要区分就得给每个 handler 造一个三态返回值,徒增一整层。
 */
export async function remoteFs<K extends NodeRpcRequest['op']>(
  harnessId: string,
  req: Extract<NodeRpcRequest, { op: K }>,
  opts: RemoteRpcOpts = {}
): Promise<NodeRpcResults[K] | null> {
  const r = await remoteFsTry(harnessId, req, opts)
  return r.ok ? r.value : null
}

/**
 * 问一次「那棵树变了没」。见 `NodeFsTick` —— 节点侧只维护两个单调计数器,
 * 事件合并在那一侧做完,隧道上每 ~1.2s 只走这一条小包。
 *
 * `watching:false` 的意思是「节点根本没在看着」(recursive watch 起不来 / 到了根数上限),
 * 控制面收到它就该**停掉轮询并把话说出口**,而不是继续每秒问一个恒定不变的数。
 */
export function remoteFsWatch(harnessId: string, root: string): Promise<NodeFsTick | null> {
  return remoteFs(harnessId, { op: 'fs.watch', root })
}

export function remoteFsPoll(harnessId: string, root: string): Promise<NodeFsTick | null> {
  return remoteFs(harnessId, { op: 'fs.poll', root })
}

/** 收摊。失败无所谓 —— 节点侧还有租约(30s 没人 poll 就自己关掉),这条只是让它早一点。 */
export function remoteFsUnwatch(harnessId: string, root: string): void {
  void remoteFs(harnessId, { op: 'fs.unwatch', root })
}
