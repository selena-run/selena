// ─────────────────────────────────────────────────────────────────────────────
// 「这个项目聊过哪些会话」在哪台机器上读 —— MAIN PROCESS ONLY.   (§5.6 / B4.5)
// ─────────────────────────────────────────────────────────────────────────────
//
// ── 它修的是什么 ──────────────────────────────────────────────────────────────
// 一段会话的 JSONL 落在**跑它的那台机器**的 `~/.claude/projects/<slug(cwd)>/` 下。控制面
// 原来一律拿 SDK 在这台 mac 上读,所以对绑在 colima 引擎上的项目:
//   · 历史侧栏空的(`listProjectSessions` 的 catch 如实回 `[]`);
//   · 手机端项目下拉写「0 段」(`countProjectSessions` 的 catch 也回 0);
//   · 标签标题永远不更新(`getSessionInfo` 读不到那份 jsonl)。
// 三处**全都没有报错**。而 slug 算法两边一模一样、cwd 也一模一样,所以连"路径长得不对"
// 这种线索都没有 —— 它就是安安静静地少了一整个项目的历史。
//
// ── 为什么判据是路径前缀,而不是给 HarnessDriver 加方法 ──────────────────────────
// 方案 §5.6 原来写的是「`HarnessDriver` 加一组引擎级方法」。落地时改成了这里这条,理由三个:
//   1. 节点 RPC 已有的 22 条(`fs.*` / `git.*` / `raw.*`)**没有一条**经过 driver —— 它们
//      全走 `remoteHarnessForPath(path)` 前缀匹配 + `remoteFs()`(见 git-fs.ts / git-run.ts)。
//      「这个目录下有哪些会话记录」和 `fs.list` 是同一类问题(**文件系统性质**的),而
//      `HarnessDriver` 的语义是「怎么跑一段对话」。塞进去等于把两件事混进一个接口。
//   2. 设计文档 §5.2 已经为同一个问题拍过板:「不给 `GitRunOpts` 加 harnessId
//      (加了就得改 91 处调用点)」。给 driver 加方法就要求每个调用点先拿到 harnessId,而
//      `session-title-poll.ts` 的标题轮询和 `phone-chat.ts` 的手机下拉手上**只有 cwd**。
//   3. 于是四个调用点里有三个一行都不用改 —— 分流全在本文件内部。
// §5.6 真正的硬约束是「**不许有静默降级路径**」,那一条这里逐字照办:见下面 SessionsUnreachable。
//
// ── 覆盖层留在控制面 ─────────────────────────────────────────────────────────
// 本文件只回**引擎上的原始形状**(`NodeSessionRow`)。用户改的名字(`session-titles`)和标签
// (`session-tags`)是 Selena 自己的 sidecar,存在这台 mac 上、和会话跑在哪没关系,由
// `agent.ts:listProjectSessions` 在上面叠。理由写在 main/harness-fs.ts 的 NodeSessionRow 顶注。

import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isRemoteProjectPath, listProjects, remoteHarnessForPath } from './projects'
import { countProjectSessions, sessionFileExists, transcriptDirFor } from './transcript-dir'
import {
  extraStoreOwning,
  mergedCount,
  mergedList,
  mergedMtimes,
  mergedRecentEverywhere,
  mergedRecentIn,
  undoRewindIn,
  type LocalSessionStore,
  type OnStoreSkip
} from './session-store'
import { engineLabel } from '../shared/engines'
import type { HarnessRuntime } from '../shared/harness'
import { isRewindUndo, type TranscriptItem } from '../shared/agent'
import type { NodeRecentSession, NodeSessionRow, RemoteFsFailure, RemoteRpcOpts } from './harness-fs'

/**
 * 「那台引擎上的会话记录读不到」——**不是**「这个项目没聊过」。
 *
 * 这个类存在的全部意义是让这两件事在代码里长得不一样。§5.6 拍板不给 `HarnessCaps` 加
 * `sessionHistory` 位,原话是:加一位只会催生降级路径,而**降级路径本身就是这个 bug 的形状**。
 * 所以远程读不到时这里**抛**,由调用方决定怎么跟人说 —— 谁都不许把它悄悄变成空列表。
 *
 * ⚠️ `stale-node` 那一支单独说一句话,是被真事教出来的:`npm run dev` 当时不跑
 * `build:harness-node`,于是 B4.5 的 `sessions.*` 三条源码改完了、宿主那份 bundle 却停在
 * 改动之前,`ensureDeployed` 的 sha 比对"正确地"认为不用推 —— VM 里的节点根本不认识
 * `sessions.list`。屏幕上只剩一句「读不到节点「colima」上的会话记录」,和"隧道断了"
 * 长得一模一样,定位它花了半小时(列 VM 目录、跑 SDK 探针、查隧道、curl /rpc、比字节数)。
 * 而这一种的修法和其它三种毫无关系:推一份新的上去,不是修网络。
 */
export class SessionsUnreachable extends Error {
  constructor(
    readonly harnessId: string,
    op: string,
    readonly failure?: RemoteFsFailure
  ) {
    super(
      failure?.kind === 'stale-node'
        ? // ⚠️ 「断开重连」这个动作**界面上不存在**(harness IPC 里没有 stop/reconnect)。
          //    真能把新节点推上去的只有向导里「装执行节点」那一步。同 html-preview.ts / harness-degrade.ts。
          `节点「${harnessId}」上的程序比 Selena 旧,还不认识「${op}」。` +
            `去「设置 → 连接 → 节点」点开这台节点,在向导里重跑「装执行节点」,新版会自动推上去。`
        : `读不到节点「${harnessId}」上的会话记录(${op})。` + causeOf(failure)
    )
    this.name = 'SessionsUnreachable'
  }
}

/**
 * 「读不到」后面那半句:**为什么**读不到。
 *
 * ⚠️ 2026-12-17 真事:`sessions.transcript` 的回包里多了一种 kind(`bgnote`),控制面的形状校验
 *    不认识、整段判废 —— 屏幕上是同一句「读不到节点「stable」上的会话记录」,人第一反应是去查隧道。
 *    而节点那边 140ms 就把正文回过来了。`malformed` 和 `unreachable` 的修法毫无关系(一个是改代码 /
 *    对齐版本,一个是查网络),所以必须说成两句话。同 `stale-node` 那支的理由。
 */
function causeOf(failure: RemoteFsFailure | undefined): string {
  switch (failure?.kind) {
    case 'unreachable':
      return '没连上节点:隧道断了、节点没起来,或者超时了。'
    case 'refused':
      return `节点拒绝了这次请求:${failure.reason || '它没说原因'}。`
    case 'malformed':
      return '节点回话了,但回包的形状 Selena 不认识 —— 不是网络问题,重试没用:是 Selena 和节点对这份数据的格式没对齐。'
    default:
      return ''
  }
}

/**
 * 惰性拿 remote-fs —— 同 git-fs.ts 那条理由:它背后是 registry → driver → Agent SDK 整条链。
 *
 * ⚠️ **把那个 promise 记下来**(而不是每次 `await import()`)。生产里两者等价(loader 自己有
 *    缓存),但这一层现在会**并发**调它(`recentSessionsEverywhere` 按项目 Promise.all 扇出),
 *    而 vitest 的 `vi.mock` 在同一批并发动态 import 里只让**第一支**拿到桩、其余几支拿到真模块
 *    —— 症状是并行版本的测试里第二、三个项目穿透桩去 import registry → harness-store →
 *    Electron 的 `app.getPath`,报 "Cannot read properties of undefined (reading 'getPath')"。
 *    记住 promise 之后大家 await 的是同一个,这个坑就不存在了。
 */
let rfsOnce: Promise<typeof import('./harness/remote-fs')> | null = null
async function rfs(): Promise<typeof import('./harness/remote-fs')> {
  return await (rfsOnce ??= import('./harness/remote-fs'))
}

/**
 * 惰性拿本机那侧的 jsonl 读写。
 *
 * ⚠️ 必须惰性:`./transcript` 一路 import 到 `./images` → Electron 的 `app.getPath`,静态
 *    import 会让每一份 `import './session-repo'` 的单测在加载期就去摸 Electron。
 *    (parse 那一半没有这个问题 —— 它在 `./transcript-parse`,零 Electron。)
 */
async function local(): Promise<typeof import('./transcript')> {
  return await import('./transcript')
}

/**
 * 惰性拿 SDK 的两个只读入口。
 *
 * 动态 import 的理由和节点侧那边一样:静态 import 会把 SDK 整棵模块图拉进每一份
 * `import './session-repo'` 的单测里(而它启动时要摸 `~/.claude`)。
 */
async function sdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  return await import('@anthropic-ai/claude-agent-sdk')
}

// ── 本机那一支:按**引擎**再分一次(session-store.ts)────────────────────────────
// 上面那条分流是「哪台机器」,这里是同一台机器上的「哪个引擎」。Claude Code 是兜底:别的引擎
// 登记的 store 认领了这个 id 就归它,没人认领就是 Claude 的 —— 今天没有别家登记,所以下面每个
// 入口的本机那一支都**原样**落在 CLAUDE_STORE 上,和抽这一层之前逐字节等价。

/** Claude Code 在这台机器上的会话记录:`~/.claude/projects/<slug(cwd)>/<id>.jsonl`。 */
const CLAUDE_STORE: LocalSessionStore = {
  runtime: 'claude-code',
  // 兜底那一家从来不被问「认不认」(见 storeFor),这里如实回答也无妨。
  owns: (cwd, sessionId) => sessionFileExists(cwd, sessionId),
  pathOf: (cwd, sessionId) => {
    let real = cwd
    try {
      real = realpathSync(cwd)
    } catch {
      /* 目录不在了 —— 用原样 cwd,判断留给读的人 */
    }
    return join(transcriptDirFor(real), `${sessionId}.jsonl`)
  },
  list: async (cwd, limit) => await (await sdk()).listSessions({ dir: cwd, limit }),
  info: async (cwd, sessionId) => (await (await sdk()).getSessionInfo(sessionId, { dir: cwd })) ?? null,
  count: (cwd) => countProjectSessions(cwd),
  transcript: async (_cwd, sessionId, opts) => {
    const t = await local()
    // 本机那侧「文件不存在」和「文件里一条可读内容都没有」都回 `[]`。前者才是 null 那一态,
    // 而判据是**那份 jsonl 在不在**,不是数组长不长 —— 一段刚建、只有 meta 行的会话是前者
    // 的反例(文件在、items 空),它该显示「还没有内容」而不是「记录已经不在了」。
    if (!t.findTranscriptPath(sessionId)) return null
    return t.readSessionTranscript(sessionId, opts)
  },
  remove: async (_cwd, sessionId) => (await local()).deleteSessionFile(sessionId),
  mtimes: async (cwd, ids) => (await local()).sessionMtimes(cwd, ids),
  recentIn: async (cwd, sinceMs) => await (await local()).recentSessionsIn(cwd, sinceMs),
  // 全树扫出来的目录名不可逆,反推不出 cwd —— 填空串,见 RecentSession.cwd 的文档。
  recentEverywhere: async (sinceMs) => (await (await local()).listRecentTranscripts(sinceMs)).map((r) => ({ ...r, cwd: '' })),
  // ⚠️ 惰性 import `./agent`,**必须**是动态的:`agent.ts` 静态 import 了本文件
  //    (`sessionsAt` / `sessionInfoAt`),静态写回去就是一个加载期的环。
  fork: async (cwd, sessionId, upToMessageId, title, before) =>
    (await import('./agent')).forkResumed(sessionId, cwd, upToMessageId, title, before),
  rewind: async (cwd, sessionId, userMessageId, dryRun) =>
    (await import('./agent')).rewindResumed(sessionId, cwd, userMessageId, dryRun)
}

/** 本机某个引擎的会话记录没读到、其余照给时说的话。 */
export function skippedText(runtime: HarnessRuntime, err: unknown): string {
  return `${engineLabel(runtime)} 的对话没读到:${err instanceof Error ? err.message : String(err)}`
}

/** 本机这段会话归哪家管。 */
function storeFor(cwd: string, sessionId: string): LocalSessionStore {
  return extraStoreOwning(cwd, sessionId) ?? CLAUDE_STORE
}

/**
 * 这段会话的记录**在跑它那台机器上**的绝对路径。远程项目回 `null`。
 *
 * 为什么要给出去:`@` 引用一段会话时,正文里原来只写标题 + id,而那个 id **没有任何工具
 * 吃得下**。主对话确实挂着 selena 那台进程内 MCP(mcp.ts 的 `out['selena']`,恒在),但
 * 那套工具里**没有一条是按 sessionId 寻址的**:`search_history` 只吃 `query`,
 * `list_recent_sessions` 只按小时数往回列。于是她只能拿标题去猜,猜错了还不报错。
 * 而她手里有 Read/Grep/Glob:**给路径就能自己读**。
 *
 * ⚠️ 远程项目一律 `null`,不是"尽力拼一条":`transcriptDirFor` 拼的是**控制面这台机器**的
 * claudeHome,而记录躺在那台节点上。给一条本机不存在的路径比不给更坏 —— 她会 Read 到一个
 * 「文件不存在」,然后把它读成"这段会话没有内容"。
 *
 * ⚠️ 不做 existsSync:这条是**拼**出来的,不是**找**出来的。落盘有延迟(一段刚开的会话
 * jsonl 还没写),用存在性去过滤会让"刚聊完的那段"恰好取不到路径 —— 而那正是最常被 `@` 的
 * 一段。让她自己去 Read,读不到是一句明确的错,比这里静默少给一个字段强。
 *
 * ⚠️ **先 realpath 再算 slug。** SDK 落盘之前自己做过一次(`e2e/mention-sources-probe.mjs:60`
 * 实测),而 `transcriptDirFor` 拿的是原样 cwd —— 项目路径上但凡有一节符号链接
 * (mac 的 `/tmp` → `/private/tmp` 就是),两边算出来的 slug 就**不是同一个目录**,
 * 而这种错给出的是一条"长得完全正常、就是不存在"的路径。realpath 失败(目录还没建)时
 * 退回原样:那时至少和 `sessionFileExists` 那几条老路口径一致。
 */
export function transcriptPathAt(cwd: string, sessionId: string): string | null {
  if (!cwd || !sessionId || remoteHarnessForPath(cwd)) return null
  return storeFor(cwd, sessionId).pathOf(cwd, sessionId)
}

/**
 * 一个项目最近的若干段会话,**新的在前**。原始形状 —— 覆盖层由调用方叠。
 *
 * @param onSkip 本机某个别家引擎的那份没读到(其余照给)。只有本机会叫;远程的在节点自己的日志里。
 * @throws SessionsUnreachable 远程引擎那侧读不到(隧道断 / 节点没起来 / 回包形状不对)。
 *   本机那支不抛:SDK 自己已经把「目录不存在」处理成空数组了。
 */
export async function sessionsAt(
  cwd: string,
  limit: number,
  opts: RemoteRpcOpts = {},
  onSkip?: OnStoreSkip
): Promise<NodeSessionRow[]> {
  const id = remoteHarnessForPath(cwd)
  if (!id) return await mergedList(CLAUDE_STORE, cwd, limit, onSkip)
  const r = await (await rfs()).remoteFsTry(id, { op: 'sessions.list', cwd, limit }, opts)
  if (!r.ok || r.value === null) {
    throw new SessionsUnreachable(id, 'sessions.list', r.ok ? undefined : r.failure)
  }
  return r.value
}

/**
 * 一段会话此刻的那一行(标题轮询要的就是它)。`null` = 那台机器上没有这个 id。
 *
 * ⚠️ 这条**刻意不抛**:调用它的是标题轮询,而轮询本来就要重试 —— 「读不到」和「还没落盘」
 *    对它是同一种反应(再等一档)。抛出来只会让每一档都多一个 try/catch。
 */
export async function sessionInfoAt(
  cwd: string,
  sessionId: string,
  opts: RemoteRpcOpts = {}
): Promise<NodeSessionRow | null> {
  const id = remoteHarnessForPath(cwd)
  if (!id) return await storeFor(cwd, sessionId).info(cwd, sessionId)
  return await (await rfs()).remoteFs(id, { op: 'sessions.info', cwd, sessionId }, opts)
}

/**
 * 这个项目一共聊过多少段(手机端项目下拉里那个数)。**全量**,不受 limit 影响。
 *
 * @throws SessionsUnreachable 同 {@link sessionsAt} —— 一个静默的 0 就是在替那台引擎说
 *   「这个项目还没人聊过」,而那句话没有任何人验证过。
 */
export async function countSessionsAt(cwd: string, opts: RemoteRpcOpts = {}): Promise<number> {
  const id = remoteHarnessForPath(cwd)
  if (!id) return await mergedCount(CLAUDE_STORE, cwd)
  const r = await (await rfs()).remoteFsTry(id, { op: 'sessions.count', cwd }, opts)
  if (!r.ok || r.value === null) {
    throw new SessionsUnreachable(id, 'sessions.count', r.ok ? undefined : r.failure)
  }
  return r.value
}

/**
 * 一段历史会话的**正文**。`null` = 那台机器上确实没有这个 id;`[]` = 有这份记录但没有可读内容。
 *
 * ⚠️ 三态是刻意的,因为界面上要说三句不同的话:有内容 / 「这段记录已经不在了」/
 *    「读不到那台引擎」(抛)。本机那侧 `readSessionTranscript` 只有两态(找不到就回 `[]`),
 *    所以这里替它把「找不到」翻译成 null —— 否则同一个空数组在两条路上意思不一样。
 *
 * ⚠️ 远程那侧的图退回「🖼 ×N」占位:边车图库在控制面的 userData 下,节点侧 parse 时拿不到它
 *    (理由写在 transcript-parse.ts 顶注)。`withImages` 对远程项目因此是空操作。
 *
 * @throws SessionsUnreachable 读不到那台引擎。
 */
export async function transcriptAt(
  cwd: string,
  sessionId: string,
  opts: { withImages?: boolean } = {}
): Promise<TranscriptItem[] | null> {
  const id = remoteHarnessForPath(cwd)
  if (!id) return await storeFor(cwd, sessionId).transcript(cwd, sessionId, opts)
  const r = await (await rfs()).remoteFsTry(id, { op: 'sessions.transcript', cwd, sessionId })
  if (!r.ok) throw new SessionsUnreachable(id, 'sessions.transcript', r.failure)
  return r.value
}

/** 永久删掉一段历史会话的记录。`false` = 那台机器上没有这个文件(或删不动)。
 *
 * @throws SessionsUnreachable 读不到那台引擎 —— **不能**静默回 false:那是在说"删过了"。 */
export async function deleteSessionAt(cwd: string, sessionId: string): Promise<boolean> {
  const id = remoteHarnessForPath(cwd)
  if (!id) return await storeFor(cwd, sessionId).remove(cwd, sessionId)
  const r = await (await rfs()).remoteFsTry(id, { op: 'sessions.delete', cwd, sessionId })
  if (!r.ok || r.value === null) {
    throw new SessionsUnreachable(id, 'sessions.delete', r.ok ? undefined : r.failure)
  }
  return r.value.ok
}

/**
 * 分叉一段**没在跑的**会话(历史标签上那个 ✎「改写重发」)。2026-08-26 新增,设计文档 §3.2。
 *
 * ⚠️ 为什么它属于本文件、而不是 `agent.ts`:判据和上面几条一模一样 ——「那份 jsonl 在哪台机器上」。
 *    `forkSession` 按 `dir` 算项目 slug 去读本机盘,所以在 mac 上对着一条 VM 路径调它,
 *    回的是"没有这段会话"。这**正是**本文件顶注里那种失效:一句如实的、但答错了问题的话。
 *
 * ⚠️ 和 `deleteSessionAt` 同一条纪律:远程读不到时**抛**,不许静默回 `{ok:false}` ——
 *    "隧道不通"和"这段会话分叉不了"在界面上是两句不同的话,后者会让人去改内容重试。
 *    唯一的例外是节点**答了**但说没成(`value.ok === false`),那是真的分叉失败,原样回。
 *
 * @throws SessionsUnreachable 读不到那台引擎(含 `stale-node`:节点比 Selena 旧、还不认识这条 op)。
 */
export async function forkSessionAt(
  cwd: string,
  sessionId: string,
  upToMessageId: string,
  title?: string,
  before?: boolean
): Promise<import('../shared/agent').ForkResult> {
  const id = remoteHarnessForPath(cwd)
  // 本机那一支惰性 import `./agent` 的理由见 CLAUDE_STORE.fork。
  if (!id) return await storeFor(cwd, sessionId).fork(cwd, sessionId, upToMessageId, title, before)
  const r = await (await rfs()).remoteFsTry(id, {
    op: 'sessions.fork',
    cwd,
    sessionId,
    upToMessageId,
    title,
    ...(before ? { before: true } : {})
  })
  if (!r.ok || r.value === null) {
    throw new SessionsUnreachable(id, 'sessions.fork', r.ok ? undefined : r.failure)
  }
  return r.value
}

/**
 * 回退一段**没在跑的**会话的项目文件(历史标签上那个 ↩)。2026-08-27 新增,设计文档 §3.3。
 *
 * 判据和 `forkSessionAt` 一字不差 ——「那份 jsonl 和那些要还原的文件在哪台机器上」。区别只在
 * 后果的量级:分叉写一份新 jsonl,这一条**改工作区里的文件**。
 *
 * ⚠️⚠️ `dryRun` 必须由调用方原样给,这一层**不许有默认值**:预览和真回退共用这一条路,那个布尔
 *      是两者之间的唯一区别,而界面上长得一模一样。漏一格 = 用户点了"预览一下",文件已经改了。
 *
 * ⚠️ 同 `deleteSessionAt` / `forkSessionAt` 那条纪律:远程读不到时**抛**,不许翻成
 *    `{canRewind:false}` —— "隧道不通"会被那个形状说成"这条消息没有进度点",而后者会让人
 *    去点别的消息重试,永远试不出来。节点**答了**但说回不去(`canRewind:false`)是真答案,原样回。
 *
 * @throws SessionsUnreachable 读不到那台引擎(含 `stale-node`:节点比 Selena 旧、还不认识这条 op)。
 */
export async function rewindSessionAt(
  cwd: string,
  sessionId: string,
  userMessageId: string,
  dryRun: boolean
): Promise<import('../shared/agent').RewindPreview> {
  const id = remoteHarnessForPath(cwd)
  if (!id) {
    if (isRewindUndo(userMessageId)) return undoRewindIn(cwd, sessionId, userMessageId, dryRun)
    return storeFor(cwd, sessionId).rewind(cwd, sessionId, userMessageId, dryRun)
  }
  const r = await (await rfs()).remoteFsTry(id, { op: 'sessions.rewind', cwd, sessionId, userMessageId, dryRun })
  if (!r.ok || r.value === null) {
    throw new SessionsUnreachable(id, 'sessions.rewind', r.ok ? undefined : r.failure)
  }
  return r.value
}

/** 比目录用:符号链接解开(mac 的 /tmp 就是),目录不在了就用原样。 */
function realDir(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

/**
 * 这段会话属于哪个项目(回它的 cwd)—— 手上**只有 sessionId** 时用。
 *
 * 手机端的 `chat.open-session` / `chat.earlier` 就是这种情形:入参只有一个 id。而"在哪台机器上
 * 读那份 jsonl"取决于它属于哪个项目,所以只能逐个项目问一遍。
 *
 * ── 为什么不改协议让手机把 projectId 带上 ────────────────────────────────────────
 * 手机那份列表(`listHistory`)确实带着 projectId,加个参数看着更直接。但那要动线协议 +
 * 手机客户端两处,而手机是 PWA、版本可能落后于控制面 —— 一个只带 id 的老请求过来时,这一层
 * 反正还是得能自己找。既然那条路必须存在,就只保留这一条,不做两份。
 *
 * ── 代价,如实记在这 ────────────────────────────────────────────────────────────
 * 本机项目一次 `existsSync`(几乎免费),**远程项目要一次 RPC**。所以先扫完所有本机项目再问
 * 远程的 —— 绝大多数情形在本机那一轮就命中了。远程那侧读不到就跳过(这一步只是在找归属,
 * 不是在读内容;真正读的时候 `transcriptAt` 会把 unreachable 抛出来)。
 */
export async function projectDirForSession(sessionId: string): Promise<string | null> {
  const projects = listProjects().projects
  const remote: string[] = []
  for (const p of projects) {
    // B9:这儿问的是「是不是远程」,不是「是哪一台」—— 用只回是非的那一位。
    // 用 `remoteHarnessForPath` 的话,两台引擎撞同名路径时它回 null,这个项目会被**漏掉**。
    if (isRemoteProjectPath(p.dir)) {
      remote.push(p.dir)
      continue
    }
    const st = extraStoreOwning(p.dir, sessionId)
    if (!st) {
      if (sessionFileExists(p.dir, sessionId)) return p.dir
      continue
    }
    // 别家按 id 认领,不看是哪个目录(Codex 的会话全在 ~/.codex 一处)—— 光凭「认不认」,排第一的
    // 本机项目永远命中。那段会话自己记着开在哪,拿它核对;说不出目录的那家只能按认领算。
    const own = st.cwdOf?.(sessionId)
    if (!own || realDir(own) === realDir(p.dir)) return p.dir
  }
  for (const dir of remote) {
    const id = remoteHarnessForPath(dir)
    if (!id) continue
    const row = await (await rfs()).remoteFs(id, { op: 'sessions.info', cwd: dir, sessionId })
    if (row) return dir
  }
  return null
}

/**
 * 若干段会话各自的最后改动时间(手机端列表那一行时间)。读不到的 id 不在 Map 里。
 *
 * @throws SessionsUnreachable 读不到那台引擎。整批都没有时间 ≠ 整批都还没落盘。
 */
export async function mtimesAt(
  cwd: string,
  ids: readonly string[],
  opts: RemoteRpcOpts = {}
): Promise<Map<string, number>> {
  const id = remoteHarnessForPath(cwd)
  if (!id) return await mergedMtimes(CLAUDE_STORE, cwd, ids)
  const r = await (await rfs()).remoteFsTry(id, { op: 'sessions.mtimes', cwd, ids: [...ids] }, opts)
  if (!r.ok || r.value === null) {
    throw new SessionsUnreachable(id, 'sessions.mtimes', r.ok ? undefined : r.failure)
  }
  return new Map(Object.entries(r.value))
}

/**
 * 一个项目下 `sinceMs` 之后动过的会话,**新的在前**。只有 id + mtime。
 *
 * @throws SessionsUnreachable 读不到那台引擎 —— 一个静默的 `[]` 就是在替它说「这个项目这段
 *   时间没人动过」,而 episodic 的水位按 session_id 记:那句话一旦被当真,那些会话在**以后
 *   每一轮**都不会再是候选(下一轮它们还是"漏的"),表现是永久性的「明明聊过却查不到」。
 */
export async function recentSessionsAt(
  cwd: string,
  sinceMs: number,
  opts: RemoteRpcOpts = {}
): Promise<NodeRecentSession[]> {
  const id = remoteHarnessForPath(cwd)
  if (!id) return await mergedRecentIn(CLAUDE_STORE, cwd, sinceMs)
  const r = await (await rfs()).remoteFsTry(id, { op: 'sessions.recent', cwd, sinceMs }, opts)
  if (!r.ok || r.value === null) {
    throw new SessionsUnreachable(id, 'sessions.recent', r.ok ? undefined : r.failure)
  }
  return r.value
}

/** {@link recentSessionsEverywhere} 里的一行。 */
export interface RecentSession extends NodeRecentSession {
  /**
   * 读这一段正文时要传给 {@link transcriptAt} 的第一个参数。
   *
   * 远程项目这里是它的 cwd(**必须**准确,否则会去错的机器上读)。本机那一批可能是**空串**:
   * 全树扫出来的目录名是 `cwd.replace(/[^a-zA-Z0-9]/g,'-')`,这个变换不可逆,所以那些没有
   * 登记成 Selena 项目的目录反推不出 cwd。空串照样读得到 —— `transcriptAt` 的本机那一支是
   * `findTranscriptPath(id)`,它按 id 扫遍 `~/.claude/projects/*`,压根不看 cwd。
   */
  cwd: string
}

/**
 * 「所有引擎上、这段时间里动过的会话」—— episodic 建索引和秘书日扫要的那份候选集。
 *
 * ── 为什么本机那一支仍然扫**整棵树**,而不是也按项目枚举 ──────────────────────────
 * 对称看着更好,但会**丢覆盖**:`~/.claude/projects/` 下有一批目录压根不是 Selena 项目
 * (他在终端里随手 `claude` 过的目录)。今天那些会话是进索引的,改成按 `listProjects()`
 * 枚举就全掉了 —— 而这个任务本来就是"少了一整批历史"的修复,不该顺手再制造一批。
 * 远程那一侧没有这个问题:VM 里的目录只能通过 Selena 建项目才够得着。
 *
 * ── unreachable 必须说出口 ────────────────────────────────────────────────────
 * 一台引擎读不到时,这里**不抛**(另外几台的结果是有用的),但把那句话原样放进
 * `unreachable`。调用方**必须**转述它:一份不完整的列表和一份完整的列表在屏幕上长得一模
 * 一样,而"她说我最近没聊过 X"是会让人真的改主意的那种错。
 */
export async function recentSessionsEverywhere(
  sinceMs: number,
  opts: RemoteRpcOpts = {}
): Promise<{ items: RecentSession[]; unreachable: string[] }> {
  // 本机每一家各扫自己的全集(Claude 那份是整棵 `~/.claude/projects`,见上面那段理由)。
  const unreachable: string[] = []
  const items: RecentSession[] = await mergedRecentEverywhere(CLAUDE_STORE, sinceMs, (runtime, err) => unreachable.push(skippedText(runtime, err)))
  // 按项目**并行**扇出。串行的代价不是"慢一点":每台够不着的引擎要付一次 12 秒
  // (colima-node 的 `downUntil` 那段),而这一趟的项目数没有上限 —— 串起来就是 N×12 秒。
  // 同上(B9):挑"哪些是远程",不需要知道是哪一台。
  const remotes = listProjects().projects.filter((p) => isRemoteProjectPath(p.dir))
  const got = await Promise.all(
    remotes.map(async (p) => {
      try {
        return { dir: p.dir, rows: await recentSessionsAt(p.dir, sinceMs, opts), err: '' }
      } catch (e) {
        return { dir: p.dir, rows: [] as NodeRecentSession[], err: e instanceof Error ? e.message : String(e) }
      }
    })
  )
  for (const g of got) {
    if (g.err) unreachable.push(g.err)
    else for (const r of g.rows) items.push({ ...r, cwd: g.dir })
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs)
  // 去重:B5a「把项目搬到 VM 里」之后,同一个 slug 在 mac 上和 VM 里都可能有一份 —— 老的那份
  // 还躺在 `~/.claude/projects/` 下,于是同一个 sessionId 会出现两次。排序在前所以留下的是**新的
  // 那一份**(而它带着正确的 cwd,读正文时才会去对的机器上找)。
  const seen = new Set<string>()
  const deduped: RecentSession[] = []
  for (const r of items) {
    if (seen.has(r.sessionId)) continue
    seen.add(r.sessionId)
    deduped.push(r)
  }
  return { items: deduped, unreachable }
}
