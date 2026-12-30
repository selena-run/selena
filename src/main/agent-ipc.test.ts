// `agent:permission-response` / `agent:question-response` —— 停泊的权限卡是从哪儿被答掉的。
//
// 为什么单独测这两条:pending.test.ts 钉的是**纯层**(resolvePending 会不会拒绝外人),
// 但纯层再对,只要 handler 忘了把 `event.sender` 传进去,整条检查就等于不存在 —— 而那正是
// 修复之前的原状(`(_event, requestId, decision) => pending.get(requestId)?.(...)`)。
// 只测一半会假绿:这条教训本仓已经吃过一次(R3 桩掉 handler → main 那半盖不住)。
//
// 变异验证(要真跑一遍确认变红):
//   ① 把两个 handler 改回 `(_event, …)` 并写死一个 principal → 「别的窗口答不掉」变红。
//   ② 删掉 pending.ts 里 resolvePending 的 samePrincipal 检查 → 同上。
// 「历史标签分叉走节点」那一节(2026-08-26,设计文档 §3.2)另有三条,**已实跑核对**:
//   M1 `agent:fork` 的 `forkSessionAt` 换回 `forkResumed`(退回改之前) → 5 红
//   M2 `session-repo.forkSessionAt` 发帧时丢掉 `title` → 1 红(那条整帧断言)
//   M3 `forkSessionAt` 远程读不到时不抛、改成静默回「没有可分叉的进度点」 → 2 红(两条失败路径)
// 「历史标签回退走节点」(2026-08-27,设计文档 §3.3 / P2)再加三条,**已实跑核对**:
//   M4 `session-repo.rewindSessionAt` 去掉远程那一支(远程也在 mac 上跑) → 7 红
//   M5 发帧时把 `dryRun` 写死成 false(= 点预览直接改文件) → 2 红
//   M6 `rewindDetachedAt` 的 catch 改成回「没有可回退的进度点」 → 1 红

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Account } from '../shared/account'
import type { TabRunOptions } from './agent-ipc'
import { noteBroadcastForBusy, __resetRunBusyForTest } from './run-busy'

/** ipcMain.on 注册的 handler,按通道名索引。 */
const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
/** ipcMain.handle 注册的(有返回值那一类)—— 回退/分叉走的是这一族。 */
const invokes = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    on: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn),
    handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => invokes.set(ch, fn)
  },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null }
}))

// 只对某个引擎说的那句要查项目用的是谁;表里没有 = Claude。真的那份要 electron 的 app 目录。
vi.mock('./harness-store', async (orig) => ({ ...(await orig<typeof import('./harness-store')>()), harnessRecord: () => nodeRecord }))
/** 项目绑的那台节点。`undefined` = 记录查不到,按本机 Claude 算(本文件多数用例停在这儿)。 */
let nodeRecord: { id: string; runtime: string } | undefined

const audits: Array<Record<string, unknown>> = []
vi.mock('./audit', () => ({ appendAudit: (e: Record<string, unknown>) => audits.push(e) }))

/** 扇出出去的东西 —— 「用户说的这句到底广播了什么」全靠它。 */
const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
vi.mock('./fanout', () => ({
  broadcast: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload })
}))

// `probeUsage` 是 readUsage 的兜底(自己开一段 idle 会话去问)。用一个可换的桩,
// 好让「一圈会话都答不出新鲜的」那条路真的走到它。
let probed: (() => Promise<unknown>) | null = null
const probeCalls: number[] = []
/** 停泊标签的回退/分叉真的走下去了没有 —— §5.6 那道闸测的就是"有没有走下去"。 */
const resumedCalls: Array<{ fn: string; cwd: string; dryRun?: boolean }> = []
vi.mock('./agent', () => ({
  listProjectSessions: () => [],
  probeUsage: async () => {
    probeCalls.push(1)
    return probed ? probed() : null
  },
  // 这两个真跑起来会在**这台 mac** 上开一个瘦 SDK 会话去读 JSONL。桩掉:要验的是
  // 「远程项目上它们一次都不许被调到」,而不是它们自己干得对不对。
  // ⚠️ 第四个参数 `dryRun` 也扣下来:本机那一支同样是"预览和真回退共用一条路",
  //    漏传的后果和远程那侧一字不差(点预览就把文件改了)。
  rewindResumed: async (_sid: string, cwd: string, _uid: string, dryRun: boolean) => {
    resumedCalls.push({ fn: 'rewindResumed', cwd, dryRun })
    return { canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 0 }
  },
  forkResumed: async (_sid: string, cwd: string) => {
    resumedCalls.push({ fn: 'forkResumed', cwd })
    return { ok: true, sessionId: 's-new' }
  }
}))
/** 真删到磁盘那一下被调了几次 —— 「目录读不到时一次都不许删」只能从这儿证明。 */
const deleteCalls: string[] = []
vi.mock('./transcript', () => ({
  // 真模块回的是 boolean(不是 `{ok}`)—— 桩得跟着,否则 handler 那句 `return { ok }` 会
  // 变成 `{ok: {ok: true}}`,而断言 `toMatchObject({ok: true})` 照样绿。
  deleteSessionFile: (sid: string) => {
    deleteCalls.push(sid)
    return true
  },
  readSessionTranscript: () => []
}))
vi.mock('./session-titles', () => ({ clearSessionTitle: () => undefined, setSessionTitle: () => undefined }))
vi.mock('./session-tags', () => ({ clearSessionTags: () => undefined, setSessionTags: () => undefined }))
// ⚠️ dirForProject **按 id 分**,不是恒返回同一个目录 —— 「cwd 落错项目」那个 bug 正是从
//    「不管给什么 id 都是同一个目录」的假模块里漏过去的(设计文档)。
//    p-A / p-B 是两个真项目,p-gone 是"注册着但目录读不到"(被移走 / 盘没挂)。
vi.mock('./projects', () => {
  const dirs: Record<string, string> = { 'p-A': '/tmp/A', 'p-B': '/tmp/B', general: '/tmp/G' }
  return {
    currentProjectDir: () => currentDir, // 当前项目 = p-B(可换成 null:目录读不到)
    currentProjectId: () => 'p-B',
    dirForProject: (id: string) => dirs[id] ?? null,
    isGeneralProject: (id: string) => id === 'general',
    // H3b:runTurn 现在从落地项目取 harness。这些 fixture 项目都没绑 → 'local'(= 今天,
    // ClaudeCodeDriver);这几个用例只验 cwd/generalMode,不断言引擎,常量即忠实。
    harnessForProject: () => 'local',
    // 这些 fixture 全是本机项目。⚠️ 这一格不是可有可无:任何走到 git-run 的 `runOnce` /
    // terminal 的 `startTerm` 的代码路径都会问一句「这个 cwd 属于哪个远程 harness」,
    // 少了它 vitest 抛的是 "No export is defined on the mock" ——**全量跑才炸,单跑不一定
    // 复现**(那些调用往往在异步的 watch 里)。fs-ipc.test.ts 就是这么红的一次。
    // 默认 null(本机);「历史标签的回退在远程项目上要说人话」那一节把它调成有主。
    remoteHarnessForPath: (p: string) => pathOwner(p)
  }
})
// ⚠️ 桩的是 **remote-fs,不是 `./session-repo`**(2026-08-26,设计文档 §3.2)。
//    分叉现在的链路是 `agent-ipc → session-repo.forkSessionAt → remote-fs.remoteFsTry`。
//    桩掉 `./session-repo` 会**省事但把本节最值钱的东西掏空**:「本机走 forkResumed / 远程走
//    RPC」这个分流判断整个长在 session-repo 里,桩掉它之后 `resumedCalls === []` 恒真
//    —— 变成一条永远绿的假断言。桩在 remote-fs 这一层,`session-repo` 真跑,它问的
//    `remoteHarnessForPath` 又是上面那个可换的桩,于是分流是真被验的。
//    顺带一个必要的副作用:这一刀同时切断了 `remote-fs → registry → driver → node-pty` 那条
//    原生链(node-pty 在 linux-arm64 上没有预编译产物,会 collect error)。同 files-remote.test.ts。
/** 发出去的每一帧 RPC。「cwd 传错一格」只能从这儿看出来。 */
const rpcCalls: Array<{ harnessId: string; req: Record<string, unknown> }> = []
/** 节点默认怎么答:两条 op 各自的成功形状。想验失败路径的用例自己换掉 `rpcReply`。 */
const OK_BY_OP: Record<string, unknown> = {
  'sessions.fork': { ok: true, value: { ok: true, sessionId: 's-forked-on-node' } },
  'sessions.rewind': { ok: true, value: { canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 0 } }
}
/** 节点怎么答。默认按 op 分(分叉和回退的回包形状不一样);换掉它的用例通常无视入参。 */
let rpcReply: (req: Record<string, unknown>) => unknown = (req) => OK_BY_OP[String(req.op)]
vi.mock('./harness/remote-fs', () => ({
  remoteFsTry: async (harnessId: string, req: Record<string, unknown>) => {
    rpcCalls.push({ harnessId, req })
    return rpcReply(req)
  },
  remoteFs: async () => null
}))

/** P4(§6.5.3/§6.5.5)`agent:set-mcp` 现算的那份 wire 定义——真实现(main/mcp.ts)要真 electron
 *  (app.getPath/safeStorage),桩掉,只记"叫没叫、拿的是哪个 projectId/overrides"。真正的
 *  加密/去重/dedupe 逻辑在 mcp.test.ts 里钉,这儿只管 agent-ipc.ts 转调的那一段接线。 */
const buildWireCalls: Array<{ ctx: Record<string, unknown>; overrides: Record<string, boolean> }> = []
let wireResult: Record<string, unknown> = { pg: { name: 'Postgres', trustTier: 'readonly', config: {} } }
vi.mock('./mcp', () => ({
  buildMcpServersForWire: (ctx: Record<string, unknown>, overrides: Record<string, boolean>) => {
    buildWireCalls.push({ ctx, overrides })
    return wireResult
  }
}))

/** `runTurn` 建会话前会先问一句「网关账号 + 没配模型会不会 400」——这个文件测的是 cwd/
 *  projectId 路由,不测那道闸本身(那份专门的用例在 model-config.test.ts),桩掉免得拉进
 *  model-config.ts 整条真实依赖链(account-store/projects/harness-store 都会被真调一遍)。
 *  真要测"闸拦下来了"这件事,见下面 `describe('runTurn 建会话前的网关防呆闸')`。 */
let gatewayWarn: string | null = null
/** 「这个项目**现在**绑的账号」。`undefined` = 解析不出来 ⇒ 改绑那一支整个不走(本文件其余
 *  用例都停在这儿,行为与加这一支之前逐字节相同)。 */
let liveAccount: Account | undefined = undefined
/** 按 id 查一条账号 —— 改绑判断要拿"会话绑的那个账号"的目录去问 accountHasModel。 */
const accountsById: Record<string, Account> = {}
vi.mock('./model-config', () => ({ modelUnconfiguredWarning: () => gatewayWarn, effectiveAccount: () => liveAccount, resolvedFor: () => ({ accountId: projectAccountId }) }))
/** 项目现在解析出的账号 id(`''` = 引擎自己的登录)。 */
let projectAccountId = ''
vi.mock('./account-store', () => ({ accountRecord: (id: string) => accountsById[id] }))
// 模型单子的落盘缓存(2026-10-23)—— 真模块要 `app.getPath`,这里只要能看见"问了谁、记了什么"。
let cachedModels: Record<string, unknown[]> = {}
const modelNotes: Array<{ accountId: string; models: unknown[] }> = []
let engineModelsOut: unknown = null
const engineModelsAsked: unknown[][] = []
vi.mock('./engine-models', () => ({
  engineModels: async (...a: unknown[]) => {
    engineModelsAsked.push(a)
    return engineModelsOut
  }
}))
vi.mock('./models-cache', () => ({
  noteAccountModels: (accountId: string, models: unknown[]) => modelNotes.push({ accountId, models }),
  cachedAccountModels: (accountId?: string) => (accountId ? (cachedModels[accountId] ?? null) : (Object.values(cachedModels)[0] ?? null))
}))

// readUsage 先读 CLI 自己记下的那份用量。真模块会读这台机器的登录、真起一个 CLI —— 单测里一律桩掉。
// 默认 null = 那份不可用,于是下面那些会话路径的老用例照旧走原路。
let cliUsage: unknown = null
let cliCalls = 0
/** 真 ⇒ 桩会照真模块那样请一段会话去刷新。 */
let cliAsks = false
vi.mock('./reset-vouchers', () => ({
  readCliUsage: async (ask: () => Promise<unknown>) => {
    cliCalls++
    if (cliAsks) await ask()
    return cliUsage
  },
  readResetVouchers: async () => null
}))

/** 这个 cwd 归哪台引擎。默认全本机 —— 只有 §5.6 那一节会换掉它。 */
let pathOwner: (p: string) => string | null = () => null
/** 当前项目的目录。`null` = **它此刻解析不出来**(自己选的文件夹被移走 / 盘没挂上)——
 *  `currentProjectDir()` 现在会回这个,而它曾经悄悄回退到 `projects[0]`(日常工作台)。 */
let currentDir: string | null = '/tmp/B'

const { registerAgentHandlers, sendToTab, accountUsage, selectableModels, tabEngine } = await import('./agent-ipc')
const { __resetPendingForTest, registerPending } = await import('./pending')

/** 每次新建会话的入参 —— 「这段对话开在哪个目录」只能从这儿看出来。 */
const made: Array<{
  tabId: string
  cwd: string
  generalMode: boolean
  projectId: string
  resume: string | undefined
  /** 档位 —— 「手机发的第一句 / 重建出来的会话用的是不是标签那一档」只能从这几格看出来。 */
  model?: string
  effort?: unknown
  ultra?: unknown
  mode?: unknown
  layer?: unknown
  fast?: unknown
  got: string[]
  /** 每一句发出去的那一刻,已经调出去了几次切换。 */
  switchedBefore: number[]
}> = []
/** 活会话上的实时切换(setModel/setEffort/setMode)按顺序记下来。 */
const liveSwitches: Array<[string, ...unknown[]]> = []

// ── 会话对象的两处**可换行为**(2026-08-27,B1)────────────────────────────────
// 默认值:档位切换永远成功(本机引擎的样子)、不带 `isAlive`(不认识这件事的 driver —— 本机引擎
// 原来也是这样,2026-11-07 起它实现了,见「续轮:对面那段会话已经死了」最后两格)。远程会话
// 两样都不同,而"不同"正是那次崩溃的成因,所以这两格必须能在用例里单独扳。
/** 非 null ⇒ 三个 `set*` 都以这句话 reject(远程:会话已结束 / 调用超时)。 */
let liveSwitchFails: string | null = null
/** 真 ⇒ 每个 `set*` 都要过一拍才回(远程、Codex 都是这样);和 `send` 的先后就在这里分得出来。 */
let liveSwitchSlow = false
/** `undefined` ⇒ 这个会话对象**没有** `isAlive`。布尔 ⇒ 有,并且现读现答。 */
let sessionAlive: boolean | undefined = undefined
/** `undefined` ⇒ 这个会话对象**没有** `resumeId`(远程那条今天就是这样)。字符串 ⇒ 有,答它。 */
let sessionResumeId: string | undefined = undefined
/** 非 null ⇒ 建会话那一下抛它(引擎还没接上、账号缺令牌)。不一定是 Error。 */
let makeFails: unknown = null

/** 一个够用的假 ctx —— 本文件只走那两条回复通道 + 新建会话那一下。 */
const ctx = {
  sessions: new Map(),
  sessionProjects: new Map(),
  sessionAccounts: new Map(),
  previews: new Map(),
  devServers: new Map(),
  devTargets: new Map(),
  sessionKey: (tab: string) => `local:${tab}`,
  devKey: (id: number, p: string) => `${id}:${p}`,
  devKeysForSender: () => [],
  makeSession: (
    tabId: string,
    cwd: string,
    model: string | undefined,
    effort: unknown,
    ultra: unknown,
    mode: unknown,
    resume: string | undefined,
    generalMode: boolean,
    projectId: string,
    _harnessId: unknown,
    layer: unknown,
    fast: unknown
  ) => {
    // 真的那份先记下绑了哪个账号,再去开会话 —— 开不起来时这一条已经在表里了。
    ;(ctx.sessionAccounts as Map<string, string>).set(`local:${tabId}`, 'acc-of-this-tab')
    if (makeFails !== null) throw makeFails
    const rec = { tabId, cwd, generalMode, projectId, resume, model, effort, ultra, mode, layer, fast, got: [] as string[], switchedBefore: [] as number[] }
    made.push(rec)
    const fail =
      (name: string) =>
      async (...args: unknown[]): Promise<void> => {
        liveSwitches.push([name, ...args])
        if (liveSwitchSlow) await new Promise((r) => setImmediate(r))
        if (liveSwitchFails) throw new Error(liveSwitchFails)
      }
    const session: Record<string, unknown> = {
      send: (p: string) => {
        rec.got.push(p)
        rec.switchedBefore.push(liveSwitches.length)
      },
      setModel: fail('setModel'),
      setEffort: fail('setEffort'),
      setMode: fail('setMode'),
      setFast: fail('setFast'),
      currentEffort: () => undefined,
      currentUltra: () => false,
      end: () => undefined
    }
    // 建会话**那一刻**决定有没有这个方法(和真实现一样:有就是有,没有就是没有);
    // 答什么则是现读 —— 好让用例先建一段活的、再把它扳死。
    if (sessionAlive !== undefined) session.isAlive = () => sessionAlive
    if (sessionResumeId !== undefined) {
      const id = sessionResumeId
      session.resumeId = () => id
    }
    return session
  },
  ensureTeardown: () => undefined
} as unknown as Parameters<typeof registerAgentHandlers>[0]

registerAgentHandlers(ctx)

/** 模拟一条从某个窗口发来的回复。 */
function reply(channel: string, senderId: number, requestId: unknown, payload: unknown): void {
  handlers.get(channel)?.({ sender: { id: senderId } }, requestId, payload)
}

/** 登记一张投递给 `webContentsId` 窗口的卡,返回它收到的答案。 */
function card(id: string, kind: 'perm' | 'ask', webContentsId: number): () => unknown {
  let got: unknown
  registerPending(id, kind, { kind: 'local', webContentsId }, (v) => {
    got = v
  })
  return () => got
}

beforeEach(() => {
  __resetPendingForTest()
  audits.length = 0
  sent.length = 0
  made.length = 0
  liveSwitches.length = 0
  pathOwner = () => null
  currentDir = '/tmp/B'
  deleteCalls.length = 0
  resumedCalls.length = 0
  rpcCalls.length = 0
  rpcReply = (req) => OK_BY_OP[String(req.op)]
  liveSwitchFails = null
  liveSwitchSlow = false
  sessionAlive = undefined
  sessionResumeId = undefined
  makeFails = null
  buildWireCalls.length = 0
  wireResult = { pg: { name: 'Postgres', trustTier: 'readonly', config: {} } }
  gatewayWarn = null
  ;(ctx.sessions as Map<string, unknown>).clear()
  ;(ctx.sessionProjects as Map<string, unknown>).clear()
  ;(ctx.sessionAccounts as Map<string, unknown>).clear()
  __resetRunBusyForTest()
  liveAccount = undefined
  for (const k of Object.keys(accountsById)) delete accountsById[k]
})

// ─────────────────────────────────────────────────────────────────────────────
// 历史标签的 ↩ / ⑃ 在远程项目上(§5.6 / B4.5 → 设计文档 §3.2 / §3.3)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一节守的一直是同一件事:`rewindResumed` / `forkResumed` 干的活是「在**这台 mac** 上开一个
// 瘦 SDK 会话去读那份 JSONL」。远程项目的 JSONL 在 VM 里,所以在这儿跑的结果是
// 「没有可回退的进度点」——**一句假话**,而它和真的没有进度点长得一模一样。
//
// ⚠️ **契约翻过两次,现在两条都是"交给节点"**:
//   · 2026-08-26 / §3.2:**分叉**从"拒"变成路由到节点的 `sessions.fork` RPC。
//   · 2026-08-27 / §3.3:**回退**也从"拒"变成路由到节点的 `sessions.rewind` RPC
//     (节点侧 `enableFileCheckpointing` 那两行在 §3.2 里已经开了,P2 把 `q.rewindFiles` 接上)。
//   所以这一节里**再没有"远程 ⇒ 拒"那一类用例了**。下一个人若看到界面上弹「历史对话的回退还
//   只能在打开的对话里做」,那是有人把 `rewindSessionAt` 换回了 `rewindResumed`,不是设计。
//
// ★ 两次翻面之后**最值钱的那条断言原样留着**:`resumedCalls` 恒 `[]`。它守的不是"拒绝",是
//   "mac 上那个瘦会话一次都没被调到" —— 两件事现在都会成功,但**必须是节点干的**。
//   如果哪天有人把 `forkSessionAt` / `rewindSessionAt` 换回 `forkResumed` / `rewindResumed`,
//   回包照样长得像成功(mac 上对着一个不存在的项目 slug 跑了一趟),只有这条断言拦得住。
//
// ★ 回退这条比分叉多一格必须钉的东西:**`dryRun`**。预览和真回退共用一条 op,那个布尔是两者
//   之间的唯一区别 —— 漏一格就是"用户点了预览、VM 上的文件已经被改了",界面上没有任何区别。
describe('远程项目上的历史回退/分叉:两件事都交给节点', () => {
  /** 走 `ipcMain.handle` 那一族。第一个参数是 event,这里给个空的就够。 */
  const invoke = async (ch: string, ...args: unknown[]): Promise<Record<string, unknown>> =>
    (await invokes.get(ch)?.({}, ...args)) as Record<string, unknown>

  /** p-A(/tmp/A)归 colima;p-B 还是本机。 */
  const remoteA = (): void => {
    pathOwner = (p) => (p === '/tmp/A' ? 'colima' : null)
  }
  /** 一个已停泊的历史标签 —— 没有活会话,只有 `{resume, projectId}`。 */
  const detached = { resume: 's-old', projectId: 'p-A' }

  it('三个通道都注册在 handle 上(注册没上,下面几条全是假绿)', () => {
    for (const ch of ['agent:rewind', 'agent:rewind-preview', 'agent:fork']) {
      expect(invokes.has(ch), ch).toBe(true)
    }
  })

  it('★ agent:rewind:远程项目 ⇒ **走节点 RPC**,而且 `dryRun: false`(这一趟真改文件)', async () => {
    remoteA()
    const r = await invoke('agent:rewind', 't1', 'm1', detached)
    // 回给渲染层的是收窄过的 `{ok, filesChanged: 数量}`(不是文件清单)。
    expect(r).toEqual({ ok: true, filesChanged: 1 })
    expect(rpcCalls).toEqual([
      {
        harnessId: 'colima',
        // cwd 是**节点上那个路径**(由 projectId 解析);传错这一格 = 在别人的项目里还原文件。
        req: { op: 'sessions.rewind', cwd: '/tmp/A', sessionId: 's-old', userMessageId: 'm1', dryRun: false }
      }
    ])
  })

  it('★ agent:rewind-preview:同一条 op,但 `dryRun: true` —— 整帧字段齐(渲染层照着画确认框)', async () => {
    remoteA()
    const r = await invoke('agent:rewind-preview', 't1', 'm1', detached)
    expect(r).toEqual({ canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 0 })
    expect(rpcCalls).toEqual([
      {
        harnessId: 'colima',
        req: { op: 'sessions.rewind', cwd: '/tmp/A', sessionId: 's-old', userMessageId: 'm1', dryRun: true }
      }
    ])
  })

  it('★★ 预览和真回退**只差那个布尔** —— 恒 true 是功能没了,恒 false 是"点预览就改了文件"', async () => {
    remoteA()
    await invoke('agent:rewind-preview', 't1', 'm1', detached)
    await invoke('agent:rewind', 't1', 'm1', detached)
    expect(rpcCalls.map((c) => c.req.dryRun)).toEqual([true, false])
  })

  it('★ 回退成功那一趟里,mac 上那个瘦会话**一次都没被调到**', async () => {
    // 同分叉那条的理由:mac 上跑 `rewindResumed` 回的是"找不到那段会话",而**真跑对了**的
    // 回包和它长得不一样 —— 但如果哪天有人把桩换成"成功",只有这条断言拦得住。
    remoteA()
    await invoke('agent:rewind', 't1', 'm1', detached)
    await invoke('agent:rewind-preview', 't1', 'm1', detached)
    expect(resumedCalls).toEqual([])
  })

  it('★ 回退:节点比 Selena 旧 / 隧道不通 ⇒ 人话,而**不是**"没有可回退的进度点"', async () => {
    remoteA()
    rpcReply = () => ({ ok: false, failure: { kind: 'stale-node', op: 'sessions.rewind' } })
    const stale = await invoke('agent:rewind', 't1', 'm1', detached)
    expect(stale.ok).toBe(false)
    expect(String(stale.error)).toContain('比 Selena 旧')
    // ★ 反面:说成"你没有进度点"会让人去点别的消息重试,永远试不出来。
    expect(String(stale.error)).not.toContain('可回退的进度点')

    rpcReply = () => ({ ok: false, failure: { kind: 'unreachable' } })
    const down = await invoke('agent:rewind-preview', 't1', 'm1', detached)
    // 预览那一支的整帧也得齐 —— 渲染层拿它画确认框。
    expect(down).toMatchObject({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0 })
    expect(String(down.error)).toContain('colima')
    expect(String(down.error)).not.toContain('可回退的进度点')
  })

  it('★ 回退:节点答了但说回不去 ⇒ 原样传它的话(这一种和"读不到那台引擎"是两句话)', async () => {
    remoteA()
    rpcReply = () => ({
      ok: true,
      value: { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '这条消息之前没有文件快照。' }
    })
    const r = await invoke('agent:rewind', 't1', 'm1', detached)
    expect(r).toEqual({ ok: false, filesChanged: 0, error: '这条消息之前没有文件快照。' })
  })

  it('★ 撤销凭据递得到渲染层,拿它再来一趟就是一次普通的真回退', async () => {
    remoteA()
    rpcReply = () => ({ ok: true, value: { canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 0, wholeTree: true, undo: 'undo:abc' } })
    expect(await invoke('agent:rewind', 't1', 'm1', detached)).toEqual({ ok: true, filesChanged: 1, undo: 'undo:abc' })
    await invoke('agent:rewind', 't1', 'undo:abc', detached)
    expect(rpcCalls.at(-1)?.req).toMatchObject({ op: 'sessions.rewind', userMessageId: 'undo:abc', dryRun: false })
  })

  describe('有活会话时走活会话,这几种例外', () => {
    const live = (over: Record<string, unknown> = {}): { calls: unknown[][] } => {
      const calls: unknown[][] = []
      const rec =
        (fn: string, out: unknown) =>
        async (...a: unknown[]): Promise<unknown> => (calls.push([fn, ...a]), out)
      ;(ctx.sessions as Map<string, unknown>).set('local:t1', {
        rewind: rec('rewind', { ok: true, filesChanged: 9 }),
        rewindPreview: rec('preview', { canRewind: true, filesChanged: ['live.ts'], insertions: 0, deletions: 0 }),
        fork: rec('fork', { ok: true, sessionId: 's-live' }),
        ...over
      })
      return { calls }
    }

    it('活着的(不认识 isAlive 的也算):回退 / 预览 / 分叉都交给它,一次 RPC 都不发', async () => {
      remoteA()
      for (const over of [{}, { isAlive: () => true }]) {
        const { calls } = live(over)
        expect(await invoke('agent:rewind', 't1', 'm1', detached)).toEqual({ ok: true, filesChanged: 9 })
        expect(await invoke('agent:rewind-preview', 't1', 'm1', detached)).toMatchObject({ filesChanged: ['live.ts'] })
        expect(await invoke('agent:fork', 't1', 'm1', '分支', detached)).toEqual({ ok: true, sessionId: 's-live' })
        expect(calls.map((c) => c[0])).toEqual(['rewind', 'preview', 'fork'])
      }
      expect(rpcCalls).toEqual([])
    })

    it('★ 已经死了的不算:三样都走盘上那条路', async () => {
      remoteA()
      const { calls } = live({ isAlive: () => false })
      await invoke('agent:rewind', 't1', 'm1', detached)
      await invoke('agent:rewind-preview', 't1', 'm1', detached)
      await invoke('agent:fork', 't1', 'm1', '分支', detached)
      expect(calls).toEqual([])
      expect(rpcCalls.map((c) => c.req.op)).toEqual(['sessions.rewind', 'sessions.rewind', 'sessions.fork'])
    })

    it('★ 撤销凭据不经活会话:这个标签现在跑着的可能已经是另一家引擎', async () => {
      remoteA()
      const { calls } = live()
      await invoke('agent:rewind', 't1', 'undo:abc', detached)
      await invoke('agent:rewind-preview', 't1', 'undo:abc', detached)
      expect(calls).toEqual([])
      expect(rpcCalls.map((c) => [c.req.userMessageId, c.req.dryRun])).toEqual([['undo:abc', false], ['undo:abc', true]])
    })

    it('★ 活会话 reject(断线、超时)⇒ 原话到界面上,不是一句「稍后再试」', async () => {
      live({ rewind: async () => Promise.reject(new Error('VM 没回话,文件可能已经改了。')) })
      expect(await invoke('agent:rewind', 't1', 'm1', detached)).toEqual({ ok: false, filesChanged: 0, error: 'VM 没回话,文件可能已经改了。' })
    })

    it('★ 预览、分叉 reject 也一样:原话,不是没反应', async () => {
      const down = async (): Promise<never> => Promise.reject(new Error('没等到节点的回话。'))
      live({ rewindPreview: down, fork: down })
      expect(await invoke('agent:rewind-preview', 't1', 'm1', detached)).toEqual({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '没等到节点的回话。' })
      expect(await invoke('agent:fork', 't1', 'm1', '分支', detached)).toEqual({ ok: false, error: '没等到节点的回话。' })
    })
  })

  it('★ 凭据作废的标记递得到渲染层(靠它收走按钮)', async () => {
    remoteA()
    rpcReply = () => ({ ok: true, value: { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '用过了', undoGone: true } })
    expect(await invoke('agent:rewind', 't1', 'undo:abc', detached)).toEqual({ ok: false, filesChanged: 0, error: '用过了', undoGone: true })
  })

  it('★ agent:fork:远程项目 ⇒ **走节点 RPC**,回一个新 sessionId', async () => {
    remoteA()
    const r = await invoke('agent:fork', 't1', 'm1', '新分支', detached)
    expect(r).toEqual({ ok: true, sessionId: 's-forked-on-node' })
    // 发出去的那一帧:op 对、引擎对,而且 **cwd 是节点上那个路径**(`/tmp/A`,由 projectId
    // 解析出来的)。`forkSession` 按 cwd 算项目 slug,传错这一格的表现是"节点说没有这段会话"。
    expect(rpcCalls).toEqual([
      {
        harnessId: 'colima',
        req: { op: 'sessions.fork', cwd: '/tmp/A', sessionId: 's-old', upToMessageId: 'm1', title: '新分支' }
      }
    ])
  })

  it('★ ✎ 改写重发(opts.before)⇒ 帧里带 `before: true`,切点在原提问之前', async () => {
    // 少了这一格,节点照 SDK 原语义"含原提问"去抄 —— 分叉出来的会话里原话还在。
    remoteA()
    await invoke('agent:fork', 't1', 'm1', '改写', detached, { before: true })
    expect(rpcCalls).toEqual([
      {
        harnessId: 'colima',
        req: { op: 'sessions.fork', cwd: '/tmp/A', sessionId: 's-old', upToMessageId: 'm1', title: '改写', before: true }
      }
    ])
  })

  it('★ 分叉成功那一趟里,mac 上那个瘦会话**一次都没被调到**', async () => {
    // 这条比上面那条值钱:回包 `{ok:true}` 在"节点干的"和"mac 对着一个不存在的 slug 抄了一份"
    // 两种情形下长得一模一样。
    remoteA()
    await invoke('agent:fork', 't1', 'm1', '新分支', detached)
    expect(resumedCalls).toEqual([])
  })

  it('★ 节点比 Selena 旧(不认识这条 op)⇒ 说"去重连一次",而不是"没有进度点"', async () => {
    remoteA()
    rpcReply = () => ({ ok: false, failure: { kind: 'stale-node', op: 'sessions.fork' } })
    const r = await invoke('agent:fork', 't1', 'm1', '新分支', detached)
    expect(r.ok).toBe(false)
    const err = String(r.error)
    expect(err).toContain('colima')
    expect(err).toContain('比 Selena 旧')
    // ★ 反面两条:既不许说成"你没有进度点",也不许静默 `{ok:true}`(那会开出一个空标签)。
    expect(err).not.toContain('可分叉的进度点')
    expect(resumedCalls).toEqual([])
  })

  it('★ 隧道不通 ⇒ 也是一句人话,而不是把它说成"这段对话不能分叉"', async () => {
    remoteA()
    rpcReply = () => ({ ok: false, failure: { kind: 'unreachable' } })
    const r = await invoke('agent:fork', 't1', 'm1', '新分支', detached)
    expect(r.ok).toBe(false)
    expect(String(r.error)).toContain('colima')
    expect(String(r.error)).not.toContain('可分叉的进度点')
  })

  it('★ 节点答了但说没成 ⇒ 原样传它的话(这一种和"读不到那台引擎"是两句话)', async () => {
    remoteA()
    rpcReply = () => ({ ok: true, value: { ok: false, error: 'VM 里没有这段会话。' } })
    const r = await invoke('agent:fork', 't1', 'm1', '新分支', detached)
    expect(r).toEqual({ ok: false, error: 'VM 里没有这段会话。' })
  })

  it('★ 本机项目的回退仍旧走 mac 那条(`rewindResumed`),一次 RPC 都不发', async () => {
    const r = await invoke('agent:rewind', 't1', 'm1', { resume: 's-old', projectId: 'p-B' })
    expect(r).toEqual({ ok: true, filesChanged: 1 })
    await invoke('agent:rewind-preview', 't1', 'm1', { resume: 's-old', projectId: 'p-B' })
    // 两趟的 dryRun 也得分开 —— 本机这一支和远程那一支同一条纪律。
    expect(resumedCalls).toEqual([
      { fn: 'rewindResumed', cwd: '/tmp/B', dryRun: false },
      { fn: 'rewindResumed', cwd: '/tmp/B', dryRun: true }
    ])
    expect(rpcCalls).toEqual([]) // 本机项目不该碰隧道
  })

  it('★ 本机项目的分叉仍旧走 mac 那条(`forkResumed`),一次 RPC 都不发', async () => {
    const r = await invoke('agent:fork', 't1', 'm1', '新分支', { resume: 's-old', projectId: 'p-B' })
    expect(r).toEqual({ ok: true, sessionId: 's-new' })
    expect(resumedCalls).toEqual([{ fn: 'forkResumed', cwd: '/tmp/B' }])
    expect(rpcCalls).toEqual([]) // 本机项目不该碰隧道
  })

  it('同一个项目绑到远程之后才走 RPC(判据是 cwd 归谁,不是"停泊标签一律走远端")', async () => {
    pathOwner = (p) => (p === '/tmp/B' ? 'colima' : null)
    await invoke('agent:rewind', 't1', 'm1', { resume: 's-old', projectId: 'p-B' })
    expect(rpcCalls.map((c) => c.req.cwd)).toEqual(['/tmp/B'])
    expect(resumedCalls).toEqual([])
  })

  it('连 `{resume, projectId}` 都没带 ⇒ 还是那句"没有进度点"(和上面那些话分得开)', async () => {
    remoteA()
    const r = await invoke('agent:rewind', 't1', 'm1', {})
    expect(String(r.error)).toContain('可回退的进度点')
    expect(String(r.error)).not.toContain('colima')
    // 分叉那条同理:它现在会路由,但**没有目标**时仍然先答这一句,一次 RPC 都不发。
    const f = await invoke('agent:fork', 't1', 'm1', '新分支', {})
    expect(String(f.error)).toContain('可分叉的进度点')
    expect(rpcCalls).toEqual([])
  })
})

describe('agent:send 广播的那条「用户说的话」', () => {
  /** 一段假会话 —— 只要够让 handler 走完。 */
  function seed(tabId: string): {
    got: string[]
    models: Array<string | undefined>
    efforts: Array<[string, boolean]>
    modes: Array<string | undefined>
  } {
    const got: string[] = []
    const models: Array<string | undefined> = []
    const efforts: Array<[string, boolean]> = []
    const modes: Array<string | undefined> = []
    ;(ctx.sessions as Map<string, unknown>).set(`local:${tabId}`, {
      setModel: (m: string | undefined) => void models.push(m),
      setEffort: (e: string, u: boolean) => void efforts.push([e, u]),
      setMode: (m: string | undefined) => void modes.push(m),
      currentEffort: () => undefined,
      currentUltra: () => false,
      send: (p: string) => got.push(p)
    })
    return { got, models, efforts, modes }
  }

  const send = (tabId: string, prompt: string, opts: Record<string, unknown> = {}): void => {
    handlers.get('agent:send')?.({ sender: { id: 1 } }, tabId, prompt, opts)
  }

  it('发出去的是一条 user 事件,runId 就是那个 tab', () => {
    seed('t1')
    send('t1', '帮我改一下首页')
    const ev = sent.find((s) => s.payload['kind'] === 'user')
    expect(ev?.channel).toBe('agent:event')
    expect(ev?.payload).toMatchObject({ kind: 'user', runId: 't1', text: '帮我改一下首页' })
  })

  // ★ 广播的必须是**你打的字**,不是 wire 文本 —— 后者把附件织成了「参考文件(请查看):…」
  //   那一大段,它是给模型看的。别的屏幕上把那段渲染进用户气泡就是一眼假。
  it('有附件时,广播的是显示文本而不是塞了附件的 wire 文本', () => {
    const s = seed('t2')
    const wire = '看看这个\n\n参考文件(请查看):/tmp/p/a.ts\n<很长的一段>'
    send('t2', wire, { displayText: '看看这个' })
    expect(sent.find((x) => x.payload['kind'] === 'user')?.payload['text']).toBe('看看这个')
    // 模型收到的仍是完整的 wire 文本 —— 广播那条只影响别的屏幕怎么显示
    expect(s.got[0]).toBe(wire)
  })

  // 带了就切:effort 与 ultracode 共用一次 setEffort,所以两个都要落到那一次调用里。
  it('带了 effort 就切,ultracode 跟着一起进同一次 setEffort', () => {
    const s = seed('t2m')
    send('t2m', '随便问问', { effort: 'medium', ultracode: false })
    expect(s.efforts).toEqual([['medium', false]])
  })

  // ★ 缺席 ≠ 重置为默认。手机那条路(remote-chat → runTurn)只带文本和图 ——
  //   按默认值处理就是"手机发一句、电脑上刚调好的会话被打回 high + 默认模型"。
  it('没带 model/effort/mode 时,一个都不切', () => {
    const s = seed('t2r')
    send('t2r', '手机上发的一句')
    expect(s.models).toEqual([])
    expect(s.efforts).toEqual([])
    expect(s.modes).toEqual([])
    expect(s.got[0]).toBe('手机上发的一句')
  })

  // ★ 走**手机真正用的那条入口**(remote-chat 调的是 sendToTab → remoteBridge.send → runTurn),
  //   而不是只测 runTurn 的参数默认值 —— 前一版之所以会把桌面的会话打回默认,正是因为
  //   这条路上一个字段都没带,而 runTurn 把"没带"当成了"重置"。
  it('手机那条路发一句,不动电脑上已经设好的 model/effort/mode', () => {
    const s = seed('t2p')
    // 先在桌面上设好
    send('t2p', '桌面这句', { model: 'claude-opus-5', effort: 'max', mode: 'plan' })
    s.models.length = 0
    s.efforts.length = 0
    s.modes.length = 0
    // 手机发一句(只有文本)
    sendToTab('t2p', '手机这句')
    expect(s.models).toEqual([])
    expect(s.efforts).toEqual([])
    expect(s.modes).toEqual([])
    expect(s.got).toEqual(['桌面这句', '手机这句'])
  })

  // 发送路径是同步的(setter 都是 fire-and-forget),顺序天然就对 —— 这条是廉价回归网:
  // 哪天再往里插 await,它会先红。
  it('连发三条,进会话的顺序和发出的顺序一致', () => {
    const s = seed('t2q')
    send('t2q', 'A')
    send('t2q', 'B')
    send('t2q', 'C')
    expect(s.got).toEqual(['A', 'B', 'C'])
  })

  it('没给显示文本就退回 prompt(少一段总比一句都看不见强)', () => {
    seed('t3')
    send('t3', '就一句话')
    expect(sent.find((x) => x.payload['kind'] === 'user')?.payload['text']).toBe('就一句话')
  })

  it('echoId 原样带上 —— 发的那一端靠它跳过自己那条乐观气泡', () => {
    seed('t4')
    send('t4', 'hi', { echoId: 'e42' })
    expect(sent.find((x) => x.payload['kind'] === 'user')?.payload['echoId']).toBe('e42')
  })
})

// ★★ cwd 只在会话**第一次发送**时钉一次,之后永远改不了 —— 所以「第一句话」决定这段对话
//    余生的工作目录。上一版这里漏的是:手机那条路(sendToTab)一个 projectId 都没往下传,
//    于是全落到全局「当前项目」= 电脑此刻停在哪儿。界面上那条 tab 挂在正确的项目底下,
//    底下的 SDK 会话却跑在别的项目的目录里,所以特别难被发现(设计文档)。
describe('新会话开在哪个目录', () => {
  const send = (tabId: string, prompt: string, opts: Record<string, unknown> = {}): void => {
    handlers.get('agent:send')?.({ sender: { id: 1 } }, tabId, prompt, opts)
  }

  it('桌面带了 projectId,就开在那个项目的目录里(不是当前项目)', () => {
    send('t-desk', '第一句', { projectId: 'p-A' })
    expect(made).toHaveLength(1)
    expect(made[0]).toMatchObject({ cwd: '/tmp/A', projectId: 'p-A' })
  })

  // ★ 这条就是那个 bug 的回归网:走**手机真正用的那条入口**,断言的是 cwd 而不只是档位。
  //   把 sendToTab 的第 4 个参数去掉(或 bridge 那句不往下传),它立刻变成 /tmp/B。
  it('手机那条路带了 projectId,会话就开在那个项目里,而不是电脑此刻停着的那个', () => {
    sendToTab('t-phone', '手机第一句', [], 'p-A')
    expect(made).toHaveLength(1)
    expect(made[0]).toMatchObject({ cwd: '/tmp/A', projectId: 'p-A' })
    expect(made[0]?.cwd).not.toBe('/tmp/B')
    expect(made[0]?.got).toEqual(['手机第一句'])
    // 会话归属也要记对 —— 「移出项目」靠它才找得到该关掉哪些会话
    expect((ctx.sessionProjects as Map<string, unknown>).get('local:t-phone')).toBe('p-A')
  })

  it('一个 projectId 都没带,才兜底到当前项目', () => {
    sendToTab('t-none', '没带项目')
    expect(made[0]).toMatchObject({ cwd: '/tmp/B', projectId: 'p-B' })
  })

  // generalMode 跟着**真正落进去的那个项目**走 —— 上一版落错项目时,系统提示词会跟着一起
  // 变成日常工作台那套(agent 会自称"在日常工作台里")。
  it('落进日常工作台才算 generalMode', () => {
    sendToTab('t-g', '喂', [], 'general')
    expect(made[0]).toMatchObject({ cwd: '/tmp/G', generalMode: true })
    sendToTab('t-a', '喂', [], 'p-A')
    expect(made[1]).toMatchObject({ cwd: '/tmp/A', generalMode: false })
  })

  // ★ FAIL CLOSED(同 projects.ts 的 dirForRequest):给了 id 却解析不出来(目录被移走 /
  //   盘没挂)时,**不许**悄悄换成当前项目照跑 —— 那是在另一个项目的目录里跑一整段会话。
  it('项目给了却读不到目录:不建会话、不发出去,只报一条 error notice', () => {
    sendToTab('t-gone', '这句不该发出去', [], 'p-gone')
    expect(made).toEqual([])
    expect((ctx.sessions as Map<string, unknown>).size).toBe(0)
    expect(sent.find((x) => x.payload['kind'] === 'user')).toBeUndefined()
    expect(sent.find((x) => x.payload['kind'] === 'notice')?.payload).toMatchObject({
      runId: 't-gone',
      level: 'error'
    })
  })

  // ★ FAIL CLOSED 的**另一半**:一个 projectId 都没带、而「当前项目」的目录也读不到。
  //   `currentProjectDir()` 曾经在这里悄悄回退到 `projects[0]`(= 日常工作台),于是这一句
  //   话会开在日常工作台的目录里,却带着当前项目的 id ——`harnessId` 是按 id 取的,所以还
  //   能组合出「远程引擎 + 宿主路径」这种沙箱越界的绑定(2026-08-25 的 colima_proj)。
  //   变异验证:把 handler 里 `if (!cwd)` 那一段删掉 → 这条红(会建出一段会话)。
  it('没带 projectId 且当前项目目录读不到:也不建会话,只报 notice', () => {
    currentDir = null
    send('t-nodir', '这句也不该发出去')
    expect(made).toEqual([])
    expect((ctx.sessions as Map<string, unknown>).size).toBe(0)
    expect(sent.find((x) => x.payload['kind'] === 'user')).toBeUndefined()
    expect(sent.find((x) => x.payload['kind'] === 'notice')?.payload).toMatchObject({ runId: 't-nodir', level: 'error' })
  })

  it('cwd 只钉一次:第二句换个 projectId 也不会搬家', () => {
    sendToTab('t-fix', '第一句', [], 'p-A')
    send('t-fix', '第二句', { projectId: 'p-B' }) // 会话已经在了 ⇒ 走续轮那条分支
    expect(made).toHaveLength(1)
    expect(made[0]?.cwd).toBe('/tmp/A')
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
  })
})

// 2026-08-31(#13):网关账号 + 「对话」槽位没配模型 ⇒ 这句话八成会被网关 400。`runTurn`
// 建会话前先问 `modelUnconfiguredWarning`——这里桩死它的返回值(见文件头 vi.mock('./model-config'))
// 只验"闸拦下来了没有",闸本身的判断逻辑(kind:'gateway'/槽位是否配置)在 model-config.test.ts。
describe('runTurn 建会话前的网关防呆闸(#13)', () => {
  it('闸说危险 ⇒ 不建会话、这句话不发出去,只报一条 error notice', () => {
    gatewayWarn = '账号「自建网关」的「对话」还没配置模型——网关不认"不指定"这个默认值。'
    sendToTab('t-blocked', '这句不该发出去', [], 'p-A')
    expect(made).toEqual([])
    expect((ctx.sessions as Map<string, unknown>).size).toBe(0)
    expect(sent.find((x) => x.payload['kind'] === 'user')).toBeUndefined()
    expect(sent.find((x) => x.payload['kind'] === 'notice')?.payload).toMatchObject({
      runId: 't-blocked',
      level: 'error',
      text: gatewayWarn
    })
  })

  it('闸说没事 ⇒ 照常建会话(默认行为,回归网)', () => {
    gatewayWarn = null
    sendToTab('t-ok', '正常发一句', [], 'p-A')
    expect(made).toHaveLength(1)
    expect(sent.find((x) => x.payload['kind'] === 'notice')).toBeUndefined()
  })

  // ★ 这一轮显式带了 model(composer 的档位选择器选了具体名字,不是"默认")⇒ 不该去问闸,
  //   哪怕账号真的没配默认模型也该照发——用户已经自己指定了,不需要账号兜底。
  it('这一轮带了显式 model ⇒ 不查闸,直接发', () => {
    gatewayWarn = '这句本不该被读到——不该走进闸的判断'
    handlers.get('agent:send')?.({ sender: { id: 1 } }, 't-explicit', '带着模型发', { projectId: 'p-A', model: 'claude-opus-5' })
    expect(made).toHaveLength(1)
    expect(sent.find((x) => x.payload['kind'] === 'notice')).toBeUndefined()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 建会话那一下就开不起来(引擎还没接上、账号缺令牌、节点跑不了这种引擎)
// ─────────────────────────────────────────────────────────────────────────────
describe('建会话抛了', () => {
  const send = (tabId: string, prompt: string, opts: Record<string, unknown> = {}): void => {
    handlers.get('agent:send')?.({ sender: { id: 1 } }, tabId, prompt, { projectId: 'p-A', ...opts })
  }
  const eventsOf = (tabId: string): Array<Record<string, unknown>> => sent.filter((x) => x.channel === 'agent:event' && x.payload['runId'] === tabId).map((x) => x.payload)
  const WHY = '这台 VM 上还没有装 codex。去「设置 → 连接 → 节点」点开这台节点,点「在那台机器上安装」。'

  it('★ 不往外抛(那是主进程的未捕获异常),原话说给人听,再把标签放回空闲', () => {
    makeFails = new Error(WHY)
    expect(() => send('t-boom', '第一句')).not.toThrow()
    // 就这两条:渲染层按下发送时已经先亮了「在跑」,没有后一条它会一直转圈。
    expect(eventsOf('t-boom')).toEqual([
      { kind: 'notice', runId: 't-boom', level: 'error', text: WHY },
      { kind: 'busy', runId: 't-boom', busy: false, turnEnd: true }
    ])
  })

  it('抛的不是 Error 也说得出话', () => {
    makeFails = '网关账号没有令牌'
    send('t-str', '第一句')
    expect(eventsOf('t-str')[0]).toMatchObject({ kind: 'notice', text: '网关账号没有令牌' })
  })

  it('★ 三张表里都不留它:装好之后再发一句,照常建会话、照常送到', () => {
    makeFails = new Error(WHY)
    send('t-retry', '第一句')
    for (const table of [ctx.sessions, ctx.sessionProjects, ctx.sessionAccounts]) expect((table as Map<string, unknown>).size).toBe(0)

    makeFails = null
    send('t-retry', '第二句', { resume: 's-old' })
    expect(made).toHaveLength(1)
    expect(made[0]).toMatchObject({ tabId: 't-retry', resume: 's-old', got: ['第二句'] })
    expect((ctx.sessionProjects as Map<string, unknown>).get('local:t-retry')).toBe('p-A')
  })

  it('★ 死会话重建时抛:旧的那份也不留,下一句不会又落进死会话', () => {
    sessionAlive = true
    send('t-dead-then-boom', '第一句')
    sessionAlive = false
    makeFails = new Error(WHY)
    send('t-dead-then-boom', '第二句', { resume: 's-old' })
    expect(made[0]?.got).toEqual(['第一句'])
    expect(eventsOf('t-dead-then-boom').at(-1)).toEqual({ kind: 'busy', runId: 't-dead-then-boom', busy: false, turnEnd: true })

    sessionAlive = true
    makeFails = null
    send('t-dead-then-boom', '第三句', { resume: 's-old' })
    expect(made[1]).toMatchObject({ resume: 's-old', got: ['第三句'] })
  })

  it('★ 另外两种没发出去的(目录读不到、网关没配模型)同样放回空闲', () => {
    sendToTab('t-nodir2', '这句不该发出去', [], 'p-gone')
    expect(eventsOf('t-nodir2').map((e) => e['kind'])).toEqual(['notice', 'busy'])
    gatewayWarn = '没配模型'
    sendToTab('t-nomodel', '这句不该发出去', [], 'p-A')
    expect(eventsOf('t-nomodel')).toEqual([
      { kind: 'notice', runId: 't-nomodel', level: 'error', text: '没配模型' },
      { kind: 'busy', runId: 't-nomodel', busy: false, turnEnd: true }
    ])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 续轮时,对面那段会话可能**已经死了**(2026-08-27,B1)
// ─────────────────────────────────────────────────────────────────────────────
//
// 现场:VM 引擎的隧道断了一下,用户在同一格标签页里接着说话 —— 整个应用当场退出。
//   unhandledRejection  Error: 会话已结束。
//     at call (remote-client.ts) → Object.setModel → applyLiveOptions → runTurn
//
// 两件事凑起来才崩,所以两件都要钉住:
//  ① **本机会话永远不 reject,远程会话会**。agent.ts 的每个 `set*` 自己 try/catch 过;远程那条
//    是 `ipc-context.makeSession` 把 driver 的会话对象原样交出来的,没有那层兜。
//  ② `runTurn` 在 `ipcMain.on` 的函数体里 `void applyLiveOptions(...)` —— 悬空的 promise 一旦
//    reject 就是 unhandledRejection,而这个进程里它是**无条件 `app.exit(1)`**(见 logfile.ts)。
//
// 还有一半在崩溃后面:会话死在对面之后,`send` 是**静默丢弃**的(remote-client 那句
// `if (!sessions.has(runId)) return`)。所以就算不崩,这一格标签页也从此发不出话 ——
// 屏幕上只多一个用户气泡,再无下文,重启应用之前一直如此。修法是认出它、丢掉它、
// 拿渲染层一直在传的 `resume` 重建一段。
//
// 变异验证(实跑核对):
//   A 把 `applyLiveOptions` 的 try/catch 去掉                → 「不许把 rejection 漏出去」红
//   B 把 runTurn 里那段 `isAlive?.() === false` 的回收删掉   → 「死会话要重建」红(仍复用旧的)
//   C 回收时不传 `resume`(重建但丢上下文)                   → 「重建时带着 resume」红
//   D 把 `isAlive` 的判据写成 `!session.isAlive?.()`         → 「不认识 isAlive 的 driver 当活着」红(每句话都重建)
//   E 把 runTurn 里 `resumeFromDead` 那两段整段撤掉          → 「死会话从手机重建」红(真 CLI 那格 D 同红)
//   F 两者顺序反过来(`resumeFromDead ?? runOpts.resume`)    → 「桌面这一轮自己带了 resume」红
describe('续轮:对面那段会话已经死了', () => {
  const send = (tabId: string, prompt: string, opts: Record<string, unknown> = {}): void => {
    handlers.get('agent:send')?.({ sender: { id: 1 } }, tabId, prompt, opts)
  }
  /** 让 node 有机会把"没人接的 rejection"抛出来(它是在微任务检查点之后才报的)。 */
  const settle = (): Promise<void> => new Promise((r) => setImmediate(r))

  it('★★ 档位切不过去,不许把 rejection 漏出去(漏出去 = 整个应用退出)', async () => {
    const caught: unknown[] = []
    const onUnhandled = (e: unknown): void => {
      caught.push(e)
    }
    // ⚠️ 必须**自己**盯住 unhandledRejection:vitest 自己也装了兜底,靠"进程有没有死"判不出来
    //    (同 git-run.test.ts 那条)。
    process.on('unhandledRejection', onUnhandled)
    try {
      sendToTab('t-dead', '第一句', [], 'p-A')
      liveSwitchFails = '会话已结束。'
      send('t-dead', '第二句', { projectId: 'p-A', model: 'opus' })
      await settle()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(caught).toEqual([])
    // 而且**这句话照发** —— 档位没切成 ≠ 这句话发不出去。
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
    // 人得知道自己看到的档位和引擎手里的不一样:一条 warn,原话带上。
    const notice = sent.filter((x) => x.payload['kind'] === 'notice').pop()?.payload
    expect(notice).toMatchObject({ runId: 't-dead', level: 'warn' })
    expect(String(notice?.['text'])).toContain('会话已结束。')
  })

  it('★ 会话说自己死了 ⇒ 丢掉重建,而且带着 resume(上下文不丢)', () => {
    sessionAlive = true
    sendToTab('t-gone2', '第一句', [], 'p-A')
    expect(made).toHaveLength(1)

    sessionAlive = false // 隧道断了 / 节点重启:remote-client 已经把它从自己表里删了
    send('t-gone2', '第二句', { projectId: 'p-A', resume: 's-old' })

    expect(made).toHaveLength(2)
    expect(made[1]).toMatchObject({ tabId: 't-gone2', cwd: '/tmp/A', resume: 's-old' })
    expect(made[1]?.got).toEqual(['第二句']) // 新会话真的收到了这句
    expect(made[0]?.got).toEqual(['第一句']) // 旧的那个再也没被喂过
    expect((ctx.sessionProjects as Map<string, unknown>).get('local:t-gone2')).toBe('p-A')
  })

  // 2026-11-07(B1):这里原来钉的是「本机引擎不实现 isAlive ⇒ 一直算活着」—— 那正是 bug 的
  // 一半:CLI 子进程崩溃 / OOM / 被杀 / resume 不到之后,本机会话照样被复用,下一句进死会话,
  // 标签页一直转圈。本机引擎现在**实现** isAlive(消费循环收场即报死;真 SDK + 真 CLI 的那几格
  // 在 agent-dead-session.test.ts)。这里钉 runTurn 这一侧对本机标签的两件事。
  it('本机引擎:活着就复用;CLI 子进程死了(isAlive=false)⇒ 丢掉重建,带着 resume', () => {
    sessionAlive = true
    sendToTab('t-local', '第一句', [], 'p-A')
    send('t-local', '第二句', { projectId: 'p-A', resume: 's-old' })
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toEqual(['第一句', '第二句'])

    sessionAlive = false // 消费循环收场了
    send('t-local', '第三句', { projectId: 'p-A', resume: 's-old' })
    expect(made).toHaveLength(2)
    // resume 原样带过去 —— resume 不到的话由新的那段如实说"没接上",不在这里悄悄去掉它换成新会话。
    expect(made[1]).toMatchObject({ tabId: 't-local', resume: 's-old' })
    expect(made[1]?.got).toEqual(['第三句'])
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
  })

  it('不认识 isAlive 的 driver(没有这个方法)⇒ 一直算活着,续轮照旧复用', () => {
    sessionAlive = undefined
    sendToTab('t-old-driver', '第一句', [], 'p-A')
    send('t-old-driver', '第二句', { projectId: 'p-A', resume: 's-old' })
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
  })

  // B1 复核(2026-11-07):手机那条路(sendToTab)从来不带 resume。只认调用方给的 ⇒ 本机 CLI 死后
  // 从手机发的下一句悄悄起一段全新的会话。这三格钉 runTurn 的取舍:调用方给的优先、没给用死对象
  // 自己记着的、死对象答不上(远程那条不实现 resumeId)就和从前逐字节相同。
  // 真 SDK + 真 CLI 的那一格在 agent-dead-session.test.ts 的 D —— 这里的假会话只钉接线。
  it('死会话从手机重建(不带 resume)⇒ 用死掉的那段自己记着的 resumeId', () => {
    sessionAlive = true
    sessionResumeId = 's-dead'
    sendToTab('t-phone', '第一句', [], 'p-A')
    sessionAlive = false
    sendToTab('t-phone', '接着说', [], 'p-A')
    expect(made).toHaveLength(2)
    expect(made[1]).toMatchObject({ tabId: 't-phone', resume: 's-dead' })
    expect(made[1]?.got).toEqual(['接着说'])
  })

  it('桌面这一轮自己带了 resume ⇒ 以它为准,不拿死对象的去盖', () => {
    sessionAlive = true
    sessionResumeId = 's-dead'
    sendToTab('t-desk', '第一句', [], 'p-A')
    sessionAlive = false
    send('t-desk', '第二句', { projectId: 'p-A', resume: 's-tab' })
    expect(made[1]).toMatchObject({ tabId: 't-desk', resume: 's-tab' })
  })

  it('死对象没有 resumeId(远程那条)⇒ 手机重建照旧不带 resume —— 远程行为不变', () => {
    sessionAlive = true
    sessionResumeId = undefined
    sendToTab('t-remote', '第一句', [], 'p-A')
    sessionAlive = false
    sendToTab('t-remote', '接着说', [], 'p-A')
    expect(made).toHaveLength(2)
    expect(made[1]?.resume).toBeUndefined()
  })

  // 2026-11-07 跨组复核:手机发消息原来只带文本/图/projectId —— 会话不在的三种情况(本机重启后的第一句、
  // 被 reapSessionsIfNobodyWatching 收掉之后的第一句、CLI 死了由手机触发重建)都按**默认档位**建会话,
  // 而标签上显示的还是原来那一档。phone-chat 现在从 tab 上取了经 sendToTab 第 5 个参数带下来
  // (那一半在 phone-chat.test.ts);这里钉 makeSession 真拿到的值。opts 的形状就是 phone-chat 组出来的那样。
  const TAB_OPTS: TabRunOptions = {
    model: 'opus',
    effort: 'xhigh',
    ultracode: true,
    fast: true,
    mode: 'plan',
    layer: { mcp: { pg: false }, perm: { allow: ['Bash(ls:*)'], deny: [] } }
  }
  const TAB_SEEN = { model: 'opus', effort: 'xhigh', ultra: true, fast: true, mode: 'plan', layer: TAB_OPTS.layer }

  it('★ 手机发的第一句(会话不在:重启后 / 被回收后)⇒ makeSession 用的是标签的 model/effort/mode/layer', () => {
    sendToTab('t-phone-first', '第一句', [], 'p-A', TAB_OPTS)
    expect(made).toHaveLength(1)
    expect(made[0]).toMatchObject({ tabId: 't-phone-first', cwd: '/tmp/A', ...TAB_SEEN })
    // 没给 resumeIfGone(tab 上还没有 sessionId = 真·第一句)⇒ 不带 resume。给了的情形见上面「会话对象压根不在」。
    expect(made[0]?.resume).toBeUndefined()
    expect(made[0]?.got).toEqual(['第一句'])
  })

  // ★★ 2026-12-09 用户实测:Mac 上 Selena 重启过 / 会话被 reapSessionsIfNobodyWatching 收掉之后,
  //    `sessions` 里**压根没有**那个对象 —— 没有死对象可读 resumeFromDead,手机那条路又不带 resume,
  //    于是那一句起了一段空会话,模型回 "this conversation has no earlier context"。
  //    phone-chat 现在把 tab.sessionId 当第 6 个参数(resumeIfGone)带下来;这里钉它真进了 makeSession。
  it('★★ 会话对象压根不在(重启后)⇒ 手机这一句接 tab 记着的那段', () => {
    sendToTab('t-restart', '备份删除吧', [], 'p-A', TAB_OPTS, 's-tab')
    expect(made).toHaveLength(1)
    expect(made[0]).toMatchObject({ tabId: 't-restart', cwd: '/tmp/A', resume: 's-tab', ...TAB_SEEN })
    expect(made[0]?.got).toEqual(['备份删除吧'])
  })

  it('★★ 会话对象被回收掉之后(同 reap 的拆法)⇒ 手机这一句接 tab 记着的那段', () => {
    sessionAlive = true
    sendToTab('t-reaped', '第一句', [], 'p-A')
    ;(ctx.sessions as Map<string, unknown>).delete('local:t-reaped') // reapSessionsIfNobodyWatching 就是这么拆的
    sendToTab('t-reaped', '接着说', [], 'p-A', undefined, 's-tab')
    expect(made).toHaveLength(2)
    expect(made[1]).toMatchObject({ tabId: 't-reaped', resume: 's-tab' })
    expect(made[1]?.got).toEqual(['接着说'])
  })

  it('死对象自己记着的 id 优先于 tab 上那份(tabs[] 没窗口时不更新,可能是旧的)', () => {
    sessionAlive = true
    sessionResumeId = 's-dead'
    sendToTab('t-both-ids', '第一句', [], 'p-A')
    sessionAlive = false
    sendToTab('t-both-ids', '接着说', [], 'p-A', undefined, 's-tab')
    expect(made[1]).toMatchObject({ tabId: 't-both-ids', resume: 's-dead' })
  })

  it('死对象答不上 resumeId(远程那条)⇒ 退到 tab 记着的那段', () => {
    sessionAlive = true
    sessionResumeId = undefined
    sendToTab('t-remote-tab', '第一句', [], 'p-A')
    sessionAlive = false
    sendToTab('t-remote-tab', '接着说', [], 'p-A', undefined, 's-tab')
    expect(made[1]).toMatchObject({ tabId: 't-remote-tab', resume: 's-tab' })
  })

  it('会话活着 ⇒ resumeIfGone 什么都不做,续轮照旧复用', () => {
    sessionAlive = true
    sendToTab('t-alive-tab', '第一句', [], 'p-A', undefined, 's-tab')
    sendToTab('t-alive-tab', '第二句', [], 'p-A', undefined, 's-tab')
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
  })

  it('★ CLI 死了由手机触发重建 ⇒ 重建出来的会话用标签那一档,resume 仍取死对象自己记着的', () => {
    sessionAlive = true
    sessionResumeId = 's-dead'
    sendToTab('t-phone-rebuild', '第一句', [], 'p-A', { model: 'sonnet', effort: 'low', ultracode: false, mode: 'edit' })
    sessionAlive = false
    sendToTab('t-phone-rebuild', '接着说', [], 'p-A', TAB_OPTS)
    expect(made).toHaveLength(2)
    expect(made[1]).toMatchObject({ tabId: 't-phone-rebuild', resume: 's-dead', ...TAB_SEEN })
    expect(made[1]?.got).toEqual(['接着说'])
  })

  it('会话活着 ⇒ 不重建,标签那一档走实时切换(同桌面每一轮)', async () => {
    sessionAlive = true
    sendToTab('t-phone-live', '第一句', [], 'p-A')
    sendToTab('t-phone-live', '第二句', [], 'p-A', TAB_OPTS)
    await new Promise((r) => setImmediate(r))
    expect(made).toHaveLength(1)
    expect(liveSwitches).toEqual([
      ['setModel', 'opus'],
      ['setEffort', 'xhigh', true],
      ['setFast', true],
      ['setMode', 'plan']
    ])
  })

  // 模式排在最后一个。逐个等的话它落在那句话之后:从编辑切到计划的那一句照样能写文件。
  it('★ 四样档位都在这句话**之前**调出去,哪怕每一样都要等回包', async () => {
    sessionAlive = true
    liveSwitchSlow = true
    sendToTab('t-order', '第一句', [], 'p-A')
    sendToTab('t-order', '第二句', [], 'p-A', TAB_OPTS)
    expect(liveSwitches.map((s) => s[0])).toEqual(['setModel', 'setEffort', 'setFast', 'setMode'])
    expect(made[0]?.switchedBefore).toEqual([0, 4])
    await new Promise((r) => setImmediate(r))
  })

  it('★ 四样都没切成:只说一次,这句话照发,没有漏接的 rejection', async () => {
    const leaked: unknown[] = []
    const onLeak = (e: unknown): void => void leaked.push(e)
    process.on('unhandledRejection', onLeak)
    try {
      sessionAlive = true
      sendToTab('t-fail', '第一句', [], 'p-A')
      liveSwitchFails = '那头没回话'
      sendToTab('t-fail', '第二句', [], 'p-A', TAB_OPTS)
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
      expect(liveSwitches).toHaveLength(4)
      expect(made[0]?.got).toEqual(['第一句', '第二句'])
      expect(sent.filter((s) => s.payload.kind === 'notice').map((s) => s.payload.text)).toEqual([expect.stringContaining('那头没回话')])
      expect(leaked).toEqual([])
    } finally {
      process.off('unhandledRejection', onLeak)
    }
  })

  it('Fast 关掉要真传到会话上(false ≠ 没带)', async () => {
    sessionAlive = true
    sendToTab('t-fast', '一', [], 'p-A', { fast: true })
    sendToTab('t-fast', '二', [], 'p-A', { fast: false })
    sendToTab('t-fast', '三', [], 'p-A')
    await new Promise((r) => setImmediate(r))
    expect(made[0]?.fast).toBe(true)
    expect(liveSwitches).toEqual([['setFast', false]])
  })

  it('活会话上的 resumeId 不影响什么:续轮照旧复用,不重建', () => {
    sessionAlive = true
    sessionResumeId = 's-live'
    sendToTab('t-alive', '第一句', [], 'p-A')
    sendToTab('t-alive', '第二句', [], 'p-A')
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
  })
})


// ─────────────────────────────────────────────────────────────────────────────
// 当前项目的目录读不到时,三条历史通道**不许落到别的项目**
// ─────────────────────────────────────────────────────────────────────────────
//
// 2026-08-25 的现场:`currentProjectDir()` 在当前项目目录不存在时回退到 `projects[0]`
// (**恒是日常工作台**),于是 colima_proj 的历史侧栏里列的全是日常工作台那 49 段会话 ——
// 而侧栏上那颗删除键点下去,删的也是那边的记录。三条通道共用同一个 cwd,所以一条都不能漏。
//
// 变异验证:把三个 handler 里的 `if (!cwd)` 各删一次(或把 mock 的 currentProjectDir 改回
// 恒返回 '/tmp/B')→ 对应那条红。
describe('当前项目目录读不到:历史通道 fail closed', () => {
  const invoke = async (ch: string, ...args: unknown[]): Promise<Record<string, unknown>> =>
    (await invokes.get(ch)?.({}, ...args)) as Record<string, unknown>

  it('agent:sessions → 空列表 + 一句人话,而不是数别的项目的会话', async () => {
    currentDir = null
    const r = await invoke('agent:sessions')
    expect(r['sessions']).toEqual([])
    expect(r['error']).toMatch(/读不到/)
    // 对照组:目录在的时候走的是真的那条(桩回空数组、**不带** error)。少了这一半,
    // 上面那条在「handler 恒返回 error」的实现下也是绿的。
    currentDir = '/tmp/B'
    expect(await invoke('agent:sessions')).toEqual([])
  })

  it('agent:session-transcript → items:null + error(不是一片空白)', async () => {
    currentDir = null
    const r = await invoke('agent:session-transcript', 's-old')
    expect(r['items']).toBeNull()
    expect(r['error']).toMatch(/读不到/)
  })

  it('★ agent:session-delete → 什么都不删,而且不许对界面说"删了"', async () => {
    currentDir = null
    const r = await invoke('agent:session-delete', 's-old')
    expect(r).toMatchObject({ ok: false })
    expect(r['error']).toMatch(/读不到/)
    expect(deleteCalls).toEqual([]) // ← 这一条是这一节的全部意义:一个字节都没删
    // 对照组:目录在的时候它真删。
    currentDir = '/tmp/B'
    expect(await invoke('agent:session-delete', 's-old')).toEqual({ ok: true })
    expect(deleteCalls).toEqual(['s-old'])
  })
})

describe('agent:permission-response', () => {
  it('卡的正主回答 → 生效,而且经过了 coerce', () => {
    const got = card('r1', 'perm', 7)
    reply('agent:permission-response', 7, 'r1', { behavior: 'allow' })
    expect(got()).toEqual({ behavior: 'allow' })
  })

  // ★ 这条就是那个漏洞:改回 `_event` 它立刻变绿(即"答掉了"),所以它变红才对。
  it('别的窗口拿着同一个 requestId 答不掉,卡仍在等正主', () => {
    const got = card('r1', 'perm', 7)

    reply('agent:permission-response', 99, 'r1', { behavior: 'allow-all' })
    expect(got()).toBeUndefined()

    reply('agent:permission-response', 7, 'r1', { behavior: 'deny' })
    expect(got()).toEqual({ behavior: 'deny' })
  })

  it('看不懂的 decision 一律降级成拒绝(fail closed)', () => {
    const got = card('r1', 'perm', 7)
    reply('agent:permission-response', 7, 'r1', { behavior: 'allow-everything-lol' })
    expect(got()).toEqual({ behavior: 'deny' })
  })

  it('deny 带的话会被裁到 2000 字', () => {
    const got = card('r1', 'perm', 7)
    reply('agent:permission-response', 7, 'r1', { behavior: 'deny', message: 'x'.repeat(5000) })
    expect((got() as { message: string }).message).toHaveLength(2000)
  })
})

describe('agent:question-response', () => {
  it('正主回答 → 生效', () => {
    const got = card('q1', 'ask', 7)
    reply('agent:question-response', 7, 'q1', { kind: 'answer', answers: { a: 'b' } })
    expect(got()).toEqual({ kind: 'answer', answers: { a: 'b' } })
  })

  it('别的窗口答不掉', () => {
    const got = card('q1', 'ask', 7)
    reply('agent:question-response', 99, 'q1', { kind: 'answer', answers: { a: 'b' } })
    expect(got()).toBeUndefined()
  })

  it('拿 perm 的通道答 ask 的卡不生效(家族不匹配)', () => {
    const got = card('q1', 'ask', 7)
    reply('agent:permission-response', 7, 'q1', { behavior: 'allow' })
    expect(got()).toBeUndefined()
  })
})

// S3(2026-11-07):Dock 角标数着 pending 表里在等你的对话(dock-badge.ts),可卡只在 park 那一下
// 广播一次 —— 重开窗口 / 重载之后的新渲染层一张都拿不到,Dock 说「1 在等你」屏上却空着。
// 渲染层 hydrate 完靠这条补拉。三种 pending 里**只给**权限卡和澄清卡:sudo 密码卡另有一套
// UI(App 的 `sudoAsks` 队列),也不进 Dock 计数(waitingRunCount 跳过 askpass),这条不管它。
describe('agent:live-prompts', () => {
  const live = (): unknown => invokes.get('agent:live-prompts')?.({ sender: { id: 7 } })
  const permPayload = { runId: 't1', requestId: 'r1', tool: 'Bash', title: '删除文件夹', summary: 's', danger: 'irreversible', technical: 'rm -rf x', allowAlways: false }
  const askPayload = { runId: 't2', requestId: 'q1', questions: [] }

  it('开着的权限卡 + 澄清卡按通道原样给回;sudo 密码卡不给', () => {
    registerPending('r1', 'perm', 'everyone', () => undefined, { channel: 'agent:permission-request', payload: permPayload })
    registerPending('q1', 'ask', 'everyone', () => undefined, { channel: 'agent:question', payload: askPayload })
    registerPending('s1', 'askpass', 'everyone', () => undefined, { channel: 'sudo-askpass:request', payload: { requestId: 's1' } })
    expect(live()).toEqual([
      { channel: 'agent:permission-request', payload: permPayload },
      { channel: 'agent:question', payload: askPayload }
    ])
  })

  it('答掉的卡不再给(pending 表就是真相,不另记一份)', () => {
    registerPending('r1', 'perm', 'everyone', () => undefined, { channel: 'agent:permission-request', payload: permPayload })
    reply('agent:permission-response', 7, 'r1', { behavior: 'deny' })
    expect(live()).toEqual([])
  })

  it('没有 delivery 的登记(只能经回调答、没有可补投的样子)不给', () => {
    card('r2', 'perm', 7)
    expect(live()).toEqual([])
  })
})

describe('伪造计数', () => {
  it('连续 5 次被拒 → 写一条审计,而不是静默吞掉', () => {
    card('r1', 'perm', 7)
    for (let i = 0; i < 5; i++) reply('agent:permission-response', 99, 'r1', { behavior: 'allow' })
    expect(audits.filter((a) => a['decision'] === 'reply-forgery')).toHaveLength(1)
  })

  it('正常的重复点击(stale)不算伪造', () => {
    card('r1', 'perm', 7)
    for (let i = 0; i < 10; i++) reply('agent:permission-response', 7, 'r1', { behavior: 'allow' })
    expect(audits.filter((a) => a['decision'] === 'reply-forgery')).toHaveLength(0)
  })
})

// ★ 2026-08-19:顶栏 7 天那格在 69% 和 62% 之间严格 1:1 交替。根因在这个 readUsage:
//   原来是「谁先答上算谁」(`for (…) if (usage) return usage`),而会话是长驻的 —— 实测同时挂着
//   六七段、最老的跑了 15 小时 46 分,其中一段自己取数失败后回退到**启动时**读进内存的那份缓存,
//   从此答什么都是几小时前的数字。而遍历顺序是插入顺序,最老、最可能冻住的那段恰好排在最前面。
//
// ★ 2026-08-21:同一个症状复发,这次是 90% 和 92%。上面那道闸没拦住 —— 冻住那份和当前那份
//   属于**同一个 5 小时块**(`resetsAt` 只差 0.2 秒),`isUsageStale` 的分辨率只有一个块。
//   于是「第一个不自证过期的就返回」又让它抢答了。现在一律问全,再挑取样最晚的那份。
//
// 变异验证(要真跑一遍确认变红):
//   ① 把循环改回 `if (usage) return usage` → 「冻住的那段不算数」和「available:false 不抢答」变红。
//   ② 把 shared/usage.ts 的 isUsageStale 改成恒 false → 「冻住的那段不算数」变红。
//   ③ 在 readUsage 里恢复早返回(`for (…) if (u.available && !isUsageStale(u)) return u`)
//      → 「同一个块里冻住的那段」和「问全之后取更晚的那份」变红。
describe('readUsage —— 不信第一个举手的,验新鲜度', () => {
  const FIVE_H = 5 * 3600_000
  /**
   * 一份快照。`fiveResetsAt` 是 5 小时那格声称的重置时刻,也就是它的取样水位线。
   * 7 天那格的重置时刻**也得给**:2026-08-21 起「谁更旧」还要看同代内的利用率单调性,
   * 而没有 `resetsAt` 的窗口是不参与比较的(判不出代次就不知道中间有没有重置过)。
   * 真实数据里这两个时刻正好差 25 小时,照抄。
   */
  const snap = (fiveResetsAt: number, week: number): unknown => ({
    available: true,
    subscriptionType: 'team',
    windows: [
      { key: 'five_hour', label: 'Session · 5 小时', utilization: 20, resetsAt: new Date(fiveResetsAt).toISOString() },
      {
        key: 'seven_day',
        label: 'Weekly · 7 天',
        utilization: week,
        resetsAt: new Date(fiveResetsAt + 25 * 3600_000).toISOString()
      }
    ]
  })
  /** 现场那两份:新鲜的(本块还没到点)和冻在上一个 5 小时块里的。 */
  const fresh = (week = 70): unknown => snap(Date.now() + 30 * 60_000, week)
  const frozen = (week = 62): unknown => snap(Date.now() - FIVE_H, week)
  const unavailable = { available: false, subscriptionType: null, windows: [] }

  /** 按顺序塞几段会话进去,每段答什么由 answers 决定(插入顺序 = readUsage 的遍历顺序)。 */
  const seedUsage = (...answers: unknown[]): void => {
    answers.forEach((a, i) => {
      ;(ctx.sessions as Map<string, unknown>).set(`local:t${i}`, { getUsage: async () => a })
    })
  }
  const week = (u: unknown): unknown =>
    (u as { windows?: Array<{ key: string; utilization: number }> })?.windows?.find((w) => w.key === 'seven_day')
      ?.utilization

  beforeEach(() => {
    probed = null
    probeCalls.length = 0
    cliUsage = null
    cliCalls = 0
    cliAsks = false
  })

  // ★ 2026-12-02:重置券那天,一段闲置会话答的是券前冻住的 91%(而且不带 five_hour)。
  //   CLI 记下的那份是服务端此刻的值 —— 新鲜就直接用,**一段会话都不问**(问了就是一轮请求撞限流)。
  it('★ CLI 记下的那份新鲜 —— 用它,不问会话、不探测', async () => {
    let asked = 0
    ;(ctx.sessions as Map<string, unknown>).set('local:t0', {
      getUsage: async () => {
        asked++
        return fresh(91)
      }
    })
    cliUsage = { ...(fresh(19) as object), fetchedAt: Date.now() }
    expect(week(await accountUsage())).toBe(19)
    expect(asked).toBe(0)
    expect(probeCalls).toHaveLength(0)
  })

  it('★ 要刷新时只请一段本机会话,答出来就停;不是本机 Claude 的不问', async () => {
    const asked: string[] = []
    const add = (tab: string, project: string | null, answer: unknown): void => {
      ;(ctx.sessions as Map<string, unknown>).set(`local:${tab}`, {
        getUsage: async () => {
          asked.push(tab)
          return answer
        }
      })
      if (project) (ctx.sessionProjects as Map<string, string>).set(`local:${tab}`, project)
    }
    add('orphan', null, fresh())
    add('gateway', 'p', unavailable)
    add('sub', 'p', fresh())
    add('sub2', 'p', fresh())
    cliAsks = true
    cliUsage = { ...(fresh(19) as object), fetchedAt: Date.now() }
    expect(week(await accountUsage())).toBe(19)
    expect(asked).toEqual(['gateway', 'sub'])
  })

  it('那份不可用 / 自证过期 —— 退回会话那条路', async () => {
    seedUsage(fresh(70))
    cliUsage = null
    expect(week(await accountUsage())).toBe(70)
    cliUsage = { ...(frozen(5) as object), fetchedAt: Date.now() }
    expect(week(await accountUsage())).toBe(70)
    expect(cliCalls).toBe(2)
  })

  it('★ 排在最前面那段冻住时不算数 —— 往后问,拿新鲜的那份', async () => {
    seedUsage(frozen(), fresh())
    expect(week(await accountUsage())).toBe(70)
    expect(probeCalls).toHaveLength(0) // 有新鲜的就不用兜底探测,开销和以前一样
  })

  // ★ 2026-08-21 改的契约:**每段都问**,再挑取样最晚的那份。
  //   以前是「第一段新鲜就返回」,靠的是"新鲜 = 当前"这个假设 —— 而那个假设错了(见上面那段
  //   注释:闲置会话答的数可以是半小时前的,却完全通得过自证过期那道闸)。问全的代价是每段一次
  //   控制请求,而它是纯内存读、不走网络(实测一小时里那份冻住的答案连微秒位都不变)。
  it('★ 每段都问,取利用率更高(= 取样更晚)的那份', async () => {
    let asked = 0
    ;(ctx.sessions as Map<string, unknown>).set('local:t0', {
      getUsage: async () => {
        asked++
        return fresh(70)
      }
    })
    ;(ctx.sessions as Map<string, unknown>).set('local:t1', {
      getUsage: async () => {
        asked++
        return fresh(99)
      }
    })
    expect(week(await accountUsage())).toBe(99)
    expect(asked).toBe(2)
  })

  // ★ 现场那两份(落盘的 60 条 selena:usage,leveldb 000775.log):冻住那份的 5 小时那格
  //   停在 9%、7 天 90%,`resetsAt` 是整秒 `07:00:00.000Z`(从响应头推出来的,被抹到上界、
  //   还缺 `model:Fable`);当前那份 5h=24%、7d=92%,`resetsAt` 带微秒 `06:59:59.98`。
  //   两份只差 0.02 秒 —— 同一个块,自证过期那道闸看不见。
  it('★ 同一个块里冻住的那段不抢答 —— 靠"同代内利用率只增不减"分辨', async () => {
    // 那个 5 小时块还没到点(+30 分钟),所以两份都**不**自证过期。
    const fiveAt = Date.now() + 30 * 60_000
    const weekAt = Date.now() + 25 * 3600_000
    const pair = (five: number, wk: number, skewMs: number, fable: boolean): unknown => ({
      available: true,
      subscriptionType: 'team',
      windows: [
        { key: 'five_hour', label: 'Session · 5 小时', utilization: five, resetsAt: new Date(fiveAt + skewMs).toISOString() },
        { key: 'seven_day', label: 'Weekly · 7 天', utilization: wk, resetsAt: new Date(weekAt + skewMs).toISOString() },
        ...(fable ? [{ key: 'model:Fable', label: 'Weekly · Fable', utilization: 0, resetsAt: null }] : [])
      ]
    })
    // 冻住那份的时间戳还**比当前那份晚 170ms** —— 它是从响应头推出来的,只有整秒精度、被抹到
    // 了上界(现场:07:00:00.000Z vs 06:59:59.83),所以"比水位线"那套判据反而站在它那边。
    // 它也缺 `model:Fable`,但那不能当证据(换套餐也会少窗口),所以判据只能是利用率。
    const FROZEN = pair(9, 90, 170, false)
    const NOW_SNAP = pair(24, 92, 0, true)

    seedUsage(FROZEN, NOW_SNAP) // 冻住那段排在前面 —— 正是现场的样子
    expect(week(await accountUsage())).toBe(92)
    // 反过来插入也一样:结论不能取决于标签页的开启顺序
    ;(ctx.sessions as Map<string, unknown>).clear()
    seedUsage(NOW_SNAP, FROZEN)
    expect(week(await accountUsage())).toBe(92)
    expect(probeCalls).toHaveLength(0)
  })

  it('一圈问下来全是旧的 → 走 probeUsage(新起的进程必然是实时拉的)', async () => {
    seedUsage(frozen(), frozen())
    probed = async () => fresh(70)
    expect(week(await accountUsage())).toBe(70)
    expect(probeCalls).toHaveLength(1)
  })

  // ★ 另一个洞:`{available:false, windows:[]}` 是 truthy,旧代码里它会**短路掉整个循环**,
  //   连 probeUsage 都走不到 —— 那是顶栏 pill 无故消失的一条路。
  it('★ 说"用不了"的那段不抢答,后面真有数的那段照样问得到', async () => {
    seedUsage(unavailable, fresh())
    expect(week(await accountUsage())).toBe(70)
  })

  it('只有说"用不了"的会话时,兜底探测照样要跑', async () => {
    seedUsage(unavailable)
    probed = async () => fresh(70)
    expect(week(await accountUsage())).toBe(70)
    expect(probeCalls).toHaveLength(1)
  })

  // API key / Bedrock 账号:每一段都如实说"没有套餐窗口",那就该把这句交出去(pill 消失)。
  it('会话和探测都说用不了 —— 如实交出 available:false', async () => {
    seedUsage(unavailable, unavailable)
    probed = async () => unavailable
    expect(await accountUsage()).toEqual(unavailable)
  })

  it('全军覆没时交出最不旧的那份,而不是随便第一个 / null', async () => {
    const older = snap(Date.now() - 2 * FIVE_H, 55)
    const lessOld = snap(Date.now() - FIVE_H, 62)
    seedUsage(older, lessOld)
    probed = async () => null
    expect(week(await accountUsage())).toBe(62)
  })

  it('一段会话都没有:只走探测', async () => {
    probed = async () => fresh(70)
    expect(week(await accountUsage())).toBe(70)
    expect(probeCalls).toHaveLength(1)
  })
})

// 2026-08-30(账号重设计后的 E14):以前"任意一个活会话答一次就够,账号级、不分 tab"这条
// 假设不成立了——不同项目现在能挂不同账号(P2 四层解析),必须问**这个 tab 自己**的会话。
// ⚠️ 不传 tabId(老手机包的 `chat.models`)时必须退回老行为,不能悄悄变成"手机端每次都问不到"。
describe('agent:models —— 活会话 → 这个账号的落盘缓存 → null', () => {
  const callModels = (tabId?: string, accountId?: string): unknown => invokes.get('agent:models')?.({}, tabId, accountId)

  beforeEach(() => {
    cachedModels = {}
    modelNotes.length = 0
  })

  it('两个 tab 各自有活会话、答案不同 ⇒ 传哪个 tabId 就该拿到哪个的答案', async () => {
    ;(ctx.sessions as Map<string, unknown>).set('local:tabA', { supportedModels: async () => [{ id: 'a', name: 'A', desc: '' }] })
    ;(ctx.sessions as Map<string, unknown>).set('local:tabB', { supportedModels: async () => [{ id: 'b', name: 'B', desc: '' }] })
    expect(await callModels('tabA')).toEqual([{ id: 'a', name: 'A', desc: '' }])
    expect(await callModels('tabB')).toEqual([{ id: 'b', name: 'B', desc: '' }])
  })

  // ★ 2026-10-23:活会话答出来的同时**记进缓存**,键是这段会话绑着的那个账号 —— 没有这一步,
  //   下次新建 tab 又退回那四行手写兜底,用户报的「新建四行、开始十二行」就没修掉。
  it('★ 活会话答出来 ⇒ 按会话绑的账号记一份缓存', async () => {
    ;(ctx.sessions as Map<string, unknown>).set('local:tabA', { supportedModels: async () => [{ id: 'a', name: 'A', desc: '' }] })
    ;(ctx.sessionAccounts as Map<string, string>).set('local:tabA', 'acct-1')
    await callModels('tabA')
    expect(modelNotes).toEqual([{ accountId: 'acct-1', models: [{ id: 'a', name: 'A', desc: '' }] }])
  })

  // ★ 这条就是用户报的那个现象的修法本身:新建 tab 还没有会话,以前交白卷 ⇒ 菜单四行。
  it('★ 传的 tabId 没有活会话 ⇒ 读这个账号的缓存,不是 null', async () => {
    cachedModels = { 'acct-1': [{ id: 'opus', name: 'Opus 5.5', desc: 'x' }] }
    expect(await callModels('tab-not-alive', 'acct-1')).toEqual([{ id: 'opus', name: 'Opus 5.5', desc: 'x' }])
  })

  // ⚠️ 会话绑的账号**优先于**渲染层带下来的那个:这个 tab 可能还烧着改绑之前的账号,
  //    而菜单要画的是"这段会话真实能选什么"。两个答案不同时取错会画出另一个账号的单子。
  it('★ 会话存在但答不出来(控制调用失败)⇒ 用会话绑的账号查缓存,不用入参那个', async () => {
    ;(ctx.sessions as Map<string, unknown>).set('local:tabA', { supportedModels: async () => null })
    ;(ctx.sessionAccounts as Map<string, string>).set('local:tabA', 'acct-bound')
    cachedModels = { 'acct-bound': [{ id: 'bound', name: 'Bound', desc: '' }], 'acct-live': [{ id: 'live', name: 'Live', desc: '' }] }
    expect(await callModels('tabA', 'acct-live')).toEqual([{ id: 'bound', name: 'Bound', desc: '' }])
  })

  it('不传 tabId(手机那条路的既定契约)⇒ 退回老行为,随便挑一个活会话回答', async () => {
    ;(ctx.sessions as Map<string, unknown>).set('local:tabA', { supportedModels: async () => [{ id: 'a', name: 'A', desc: '' }] })
    expect(await callModels(undefined)).toEqual([{ id: 'a', name: 'A', desc: '' }])
  })

  // ★ 2026-10-26:设置页(模型)没有 tabId 可传,只能按账号问——不传 accountId 时
  //   (手机那条路)"随便挑一个活会话回答"是故意的既定行为,但一旦传了 accountId,就不该再被
  //   另一个账号的活会话抢答:两个账号的模型命名空间不相交(§3.2b),把 A 账号的单子当成
  //   B 账号的真实列表交出去,选中就是 400。应该跳过不匹配的会话,落到这个账号自己的缓存。
  it('★ 不传 tabId 但传了 accountId ⇒ 跳过别的账号的活会话,查这个账号自己的缓存', async () => {
    ;(ctx.sessions as Map<string, unknown>).set('local:tabA', { supportedModels: async () => [{ id: 'a', name: 'A', desc: '' }] })
    ;(ctx.sessionAccounts as Map<string, string>).set('local:tabA', 'acct-other')
    cachedModels = { 'acct-mine': [{ id: 'mine', name: 'Mine', desc: '' }] }
    expect(await callModels(undefined, 'acct-mine')).toEqual([{ id: 'mine', name: 'Mine', desc: '' }])
  })

  // ★ 同一支路径里,这个账号自己真有一段活会话时,应该用那段会话的真答案(不是退回缓存)。
  it('★ 不传 tabId 但传了 accountId ⇒ 这个账号自己有活会话时用它的真答案', async () => {
    ;(ctx.sessions as Map<string, unknown>).set('local:tabA', { supportedModels: async () => [{ id: 'a', name: 'A', desc: '' }] })
    ;(ctx.sessionAccounts as Map<string, string>).set('local:tabA', 'acct-other')
    ;(ctx.sessions as Map<string, unknown>).set('local:tabB', { supportedModels: async () => [{ id: 'b', name: 'B', desc: '' }] })
    ;(ctx.sessionAccounts as Map<string, string>).set('local:tabB', 'acct-mine')
    expect(await callModels(undefined, 'acct-mine')).toEqual([{ id: 'b', name: 'B', desc: '' }])
  })

  // 能直接问的引擎(Codex)不用等会话;问不到时不能拿别的账号(Claude)最近那份顶上。
  it('标签的引擎能直接问 ⇒ 问它;问不到 ⇒ null,不串到别的账号的缓存', async () => {
    cachedModels = { claude: [{ id: 'opus', name: 'Opus', desc: '' }] }
    engineModelsOut = { models: [{ id: 'gpt', name: 'GPT', desc: '' }] }
    const call = (runtime: string, projectId?: string): unknown => invokes.get('agent:models')?.({}, 'fresh', undefined, runtime, projectId)
    // 带着项目问:项目在 VM 上时要问的是那台机器里的那份。
    expect(await call('codex', 'p-vm')).toEqual([{ id: 'gpt', name: 'GPT', desc: '' }])
    expect(engineModelsAsked.at(-1)).toEqual([{ runtime: 'codex' }, 'p-vm'])
    engineModelsOut = { error: 'x' }
    expect(await call('codex')).toBeNull()
    expect(await call('claude-code')).toEqual(cachedModels['claude'])
  })

  it('一段活会话都没有、缓存也没有 ⇒ null(三端据此退回手写兜底)', async () => {
    expect(await callModels('anything')).toBeNull()
    expect(await callModels(undefined)).toBeNull()
  })
})

// 2026-12-24:手机上 Codex 对话列出过 Claude 的模型 —— `chat.models` 那时不说是哪一段对话,随便挑一个活会话答。
describe('手机的模型单子:按对话问(tabEngine / selectableModels)', () => {
  const OPUS = { id: 'opus', name: 'Opus', desc: '' }
  const GPT = { id: 'gpt-x', name: 'GPT', desc: '' }
  const acct = (id: string, protocol: string, more: object = {}): void => {
    accountsById[id] = { id, name: id, protocol, kind: 'subscription', models: {}, ...more } as unknown as Account
  }
  const live = (tab: string, account: string, models: unknown, alive = true): void => {
    ;(ctx.sessions as Map<string, unknown>).set(`local:${tab}`, { supportedModels: async () => models, isAlive: () => alive })
    ;(ctx.sessionAccounts as Map<string, string>).set(`local:${tab}`, account)
  }

  beforeEach(() => {
    cachedModels = {}
    engineModelsOut = null
    engineModelsAsked.length = 0
    nodeRecord = undefined
    projectAccountId = 'claude'
    acct('claude', 'anthropic')
    acct('oai', 'openai')
  })
  afterEach(() => {
    nodeRecord = undefined
    projectAccountId = ''
    delete accountsById['claude']
    delete accountsById['oai']
    delete accountsById['gw']
  })

  it('★ 别的标签开着 Claude,这段 Codex 对话还没起会话 ⇒ 问 Codex,不拿 Claude 的顶', async () => {
    live('claude-tab', 'claude', [OPUS])
    cachedModels = { claude: [OPUS] }
    nodeRecord = { id: 'codex-local', runtime: 'codex' }
    projectAccountId = ''
    engineModelsOut = { models: [GPT] }
    expect(await selectableModels('codex-tab', { projectId: 'p-A' })).toEqual([GPT])
    expect(engineModelsAsked.at(-1)).toEqual([{ runtime: 'codex' }, 'p-A'])
    // 问不到:只剩「默认」一行,不是 null —— null 会让手机退回写死的 Claude 那几行。
    engineModelsOut = { error: 'x' }
    expect((await selectableModels('codex-tab', { projectId: 'p-A' }))?.map((m) => m.id)).toEqual([''])
  })

  it('反过来:别的标签开着 Codex,Claude 对话用的是自己账号的缓存;没有缓存 ⇒ null', async () => {
    live('codex-tab', 'oai', [GPT])
    expect(await selectableModels('claude-tab', { projectId: 'p-A' })).toBeNull()
    cachedModels = { oai: [GPT], claude: [OPUS] }
    expect(await selectableModels('claude-tab', { projectId: 'p-A' })).toEqual([OPUS])
  })

  it('★ 会话活着 ⇒ 认它自己的引擎,哪怕项目已经改绑;死了 ⇒ 认项目现在的', () => {
    live('t', 'oai', [GPT])
    expect(tabEngine('t', { projectId: 'p-A' })).toEqual({ runtime: 'codex', accountId: 'oai', projectId: 'p-A' })
    live('t', 'oai', [GPT], false)
    expect(tabEngine('t', { projectId: 'p-A' })).toEqual({ runtime: 'claude-code', accountId: 'claude', projectId: 'p-A' })
  })

  it('★ 会话死了、表里还留着它 ⇒ 不拿它的单子答(桌面、手机同一个函数体)', async () => {
    live('t', 'oai', [GPT], false)
    cachedModels = { oai: [GPT], claude: [OPUS] }
    expect(await selectableModels('t', { projectId: 'p-A' })).toEqual([OPUS])
    expect(await invokes.get('agent:models')?.({}, 't', 'claude', 'claude-code', 'p-A')).toEqual([OPUS])
  })

  it('活会话用的是引擎自己的登录(没有账号记录)⇒ 看标签上的引擎章;会话不在时那枚章不算数', () => {
    expect(tabEngine('t', { projectId: 'p-A', runtime: 'codex' }).runtime).toBe('claude-code')
    live('t', '', [GPT])
    expect(tabEngine('t', { projectId: 'p-A', runtime: 'codex' })).toEqual({ runtime: 'codex', projectId: 'p-A' })
  })

  it('网关账号以它自己的目录为准(和桌面同一个 modelListFor)', async () => {
    acct('gw', 'anthropic', { kind: 'gateway', modelCatalog: { items: [{ id: 'relay-1' }] } })
    live('t', 'gw', [OPUS])
    expect((await selectableModels('t', { projectId: 'p-A' }))?.map((m) => m.id)).toEqual(['', 'relay-1'])
  })

  it('没带对话 id(老手机包)⇒ 老行为', async () => {
    live('claude-tab', 'claude', [OPUS])
    expect(await selectableModels()).toEqual([OPUS])
  })
})

// P4(§6.5.3/§6.5.5):`agent:set-mcp` 现算一份 wire-ready 的定义(**只在开这一档时**),
// 交给 session.setMcp 的第 4 个参数——本机 driver 忽略它,远程 driver 靠它才知道"这个
// 刚打开的服务器长什么样"。这里只验**转调对不对**:真加密/去重逻辑在 mcp.test.ts。
describe('agent:set-mcp(P4)', () => {
  const invoke = async (...args: unknown[]): Promise<Record<string, unknown>> =>
    (await invokes.get('agent:set-mcp')?.({}, ...args)) as Record<string, unknown>

  it('★ 开(enabled:true)→ 现算 wireServers,带着 projectId + overrides 传给 session.setMcp', async () => {
    const got: unknown[] = []
    ;(ctx.sessions as Map<string, unknown>).set('local:t1', { setMcp: async (...a: unknown[]) => got.push(a) })
    ;(ctx.sessionProjects as Map<string, unknown>).set('local:t1', 'p-A')

    const r = await invoke('t1', 'pg', true, { pg: true })
    expect(r).toEqual({ ok: true })
    expect(buildWireCalls).toEqual([{ ctx: { projectId: 'p-A' }, overrides: { pg: true } }])
    expect(got).toEqual([['pg', true, { pg: true }, wireResult]])
  })

  it('关(enabled:false)→ 不现算 wireServers,session.setMcp 的第 4 参是 undefined', async () => {
    const got: unknown[] = []
    ;(ctx.sessions as Map<string, unknown>).set('local:t1', { setMcp: async (...a: unknown[]) => got.push(a) })
    ;(ctx.sessionProjects as Map<string, unknown>).set('local:t1', 'p-A')

    const r = await invoke('t1', 'pg', false, {})
    expect(r).toEqual({ ok: true })
    expect(buildWireCalls).toHaveLength(0) // 白读一遍磁盘 + 白解一遍密钥,关不需要
    expect(got).toEqual([['pg', false, {}, undefined]])
  })

  it('没有活会话 → 直接回 ok:true,不现算 wireServers(没人接得住,算了也是白算)', async () => {
    const r = await invoke('t-none', 'pg', true, {})
    expect(r).toEqual({ ok: true })
    expect(buildWireCalls).toHaveLength(0)
  })

  it('会话没实现 setMcp(本机 driver 某些形状)→ 同样直接回 ok:true', async () => {
    ;(ctx.sessions as Map<string, unknown>).set('local:t1', {})
    const r = await invoke('t1', 'pg', true, {})
    expect(r).toEqual({ ok: true })
    expect(buildWireCalls).toHaveLength(0)
  })

  it('tabId/serverId 不是字符串,或 enabled 不是布尔 → ok:false', async () => {
    expect(await invoke(42, 'pg', true, {})).toEqual({ ok: false })
    expect(await invoke('t1', 42, true, {})).toEqual({ ok: false })
    expect(await invoke('t1', 'pg', 'yes', {})).toEqual({ ok: false })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 选了另一个账号的模型 ⇒ 把这段对话改绑过去(2026-09-10,用户提的 b 方案)
// ─────────────────────────────────────────────────────────────────────────────
//
// 现场:项目先绑网关,开一段会话聊起来;然后把项目改绑到订阅。chip 上那颗蓝点是
// 对的(这段对话仍烧网关),但**模型菜单画的是订阅那张单子** —— 在里面选 Opus 发出去,走的
// 还是网关的地址,`400 Invalid model name passed in model=claude-opus-5` 必现(§3.2b)。
// b 方案:这时把整段对话改绑到项目现在那个账号 —— 拆掉子进程,拿渲染层一直在传的 resume
// 重建,上下文不丢。
//
// 变异验证(实跑核对):
//   A 去掉 `accountHasModel(bound, …)` 那半(只看两个账号不同)→「两边都认得就别动」红
//   B 去掉 `runOpts.resume` 那个前提                          →「没带 resume 就别拆」红
//   ⚠️ `runOpts.model` 那个前提**杀不出变异**,不是漏测:`accountHasModel('')` 恒真,空模型
//      在下一句就被挡住了。它留着是为了给 TS 收窄类型(`string | undefined` → `string`),
//      以及少算一次账号解析,不是这条规则的唯一防线。
describe('只对某个引擎说的话(回退 / 撤销之后自动补的那句)', () => {
  const say = (tabId: string, engine?: string): void => {
    handlers.get('agent:send')?.({ sender: { id: 1 } }, tabId, '(系统提示)回退过了', { projectId: 'p-A', resume: 's-codex', ...(engine ? { engine } : {}) })
  }

  it('★ 没有活会话、项目已经换成别的引擎 ⇒ 不发:不建会话,也不冒一个气泡', () => {
    say('t-eng', 'codex')
    expect(made).toEqual([])
    expect(sent).toEqual([])
  })

  it('还是这个引擎(或者没说是哪个)⇒ 照常拿 resume 建会话', () => {
    say('t-eng', 'claude-code')
    say('t-eng2')
    expect(made.map((m) => [m.tabId, m.resume, m.got.length])).toEqual([['t-eng', 's-codex', 1], ['t-eng2', 's-codex', 1]])
  })

  it('★ 原来那段还活着 ⇒ 照发给它,不管项目现在用谁', () => {
    say('t-eng', 'claude-code')
    say('t-eng', 'codex')
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toHaveLength(2)
  })
})

describe('账号改绑:选了本会话账号没有的模型', () => {
  const gateway: Account = {
    id: 'gw',
    name: 'gateway',
    short: 'gw',
    protocol: 'anthropic',
    kind: 'gateway',
    baseUrl: 'https://gateway.example.com',
    models: { main: 'tencent/glm-5' },
    modelCatalog: { fetchedAt: 0, items: [{ id: 'tencent/glm-5' }] }
  }
  const subscription: Account = { id: 'sub', name: '订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} }

  /** 一段活着的、绑在网关上的会话;项目现在已经改绑到订阅。 */
  const openBoundToGateway = (tabId: string): void => {
    accountsById['gw'] = gateway
    accountsById['sub'] = subscription
    sendToTab(tabId, '第一句', [], 'p-A')
    ;(ctx.sessionAccounts as Map<string, unknown>).set(`local:${tabId}`, 'gw')
    liveAccount = subscription
  }
  const send = (tabId: string, prompt: string, opts: Record<string, unknown> = {}): void => {
    handlers.get('agent:send')?.({ sender: { id: 1 } }, tabId, prompt, opts)
  }

  it('★★ 选订阅才有的模型 ⇒ 旧会话拆掉、带 resume 重建,并且说一句', () => {
    openBoundToGateway('t-rebind')
    send('t-rebind', '第二句', { projectId: 'p-A', resume: 's-old', model: 'claude-opus-5' })

    expect(made).toHaveLength(2)
    expect(made[1]).toMatchObject({ tabId: 't-rebind', cwd: '/tmp/A', resume: 's-old', model: 'claude-opus-5' })
    expect(made[1]?.got).toEqual(['第二句']) // 新会话真的收到了这句
    expect(made[0]?.got).toEqual(['第一句']) // 旧的那个再也没被喂过
    const notice = sent.filter((x) => x.payload['kind'] === 'notice').pop()?.payload
    expect(notice).toMatchObject({ runId: 't-rebind', level: 'info' })
    expect(String(notice?.['text'])).toContain('gateway')
    expect(String(notice?.['text'])).toContain('订阅')
  })

  // ★ 手机那条路带的 resumeIfGone(tab.sessionId)**不是** resume:不满足条件④,活会话不许被拆。
  //   对照上一条:同样的账号布局 + 同样的模型,带的是 resume 就拆、带的是 resumeIfGone 就不拆。
  //   谁把 resumeIfGone 合进 runOpts.resume,这一条就红。
  it('★ 手机发一句(带 tab.sessionId 当 resumeIfGone + 订阅才有的模型)⇒ 不拆活会话', () => {
    openBoundToGateway('t-phone-norebind')
    sendToTab('t-phone-norebind', '第二句', [], 'p-A', { model: 'claude-opus-5' }, 's-tab')
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
  })

  it('★ 选的模型网关自己也有 ⇒ 什么都不做(用户没有在表达"要换账号")', () => {
    openBoundToGateway('t-keep')
    send('t-keep', '第二句', { projectId: 'p-A', resume: 's-old', model: 'tencent/glm-5' })
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
  })

  // ★ A 的靶子:两个账号**都**认得这个名字(网关完全可以代理一个叫 claude-opus-5 的模型)。
  //   只看"两个账号不同"就改绑的话,这一条会红 —— 用户没有在表达"要换账号"。
  it('★ 两边都认得这个模型 ⇒ 不改绑', () => {
    accountsById['gw'] = { ...gateway, modelCatalog: { fetchedAt: 0, items: [{ id: 'tencent/glm-5' }, { id: 'claude-opus-5' }] } }
    accountsById['sub'] = subscription
    sendToTab('t-both', '第一句', [], 'p-A')
    ;(ctx.sessionAccounts as Map<string, unknown>).set('local:t-both', 'gw')
    liveAccount = subscription
    send('t-both', '第二句', { projectId: 'p-A', resume: 's-old', model: 'claude-opus-5' })
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
  })

  // ⑤ 正在跑一轮时改绑 = abort 掉子进程 = 把正在流的答案当场掐断。宁可这一句按老路发出去
  //   (网关自己会回 400),也不能把人家跑了一半的回答掐了 —— 但要说一句,不然那个 400 没头没尾。
  it('★ 对面正在跑一轮 ⇒ 不拆会话,照老路发,并且说清楚为什么没换', () => {
    openBoundToGateway('t-busy')
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 't-busy', busy: true })
    send('t-busy', '第二句', { projectId: 'p-A', resume: 's-old', model: 'claude-opus-5' })
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
    const notice = sent.filter((x) => x.payload['kind'] === 'notice').pop()?.payload
    expect(notice).toMatchObject({ runId: 't-busy', level: 'warn' })
    expect(String(notice?.['text'])).toContain('正在跑')
  })

  // 自动压缩收尾在一轮**中间**发 `busy:false, reason:'compact'`,她紧接着还在干活。把那下当成
  // 一轮结束的话,这时发来的一句就会触发改绑、把压缩完正接着跑的那一轮掐掉。
  it('★ 一轮中间刚自动压缩完 ⇒ 仍算在跑,不拆会话', () => {
    openBoundToGateway('t-compact')
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 't-compact', busy: true })
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 't-compact', busy: false, reason: 'compact' })
    send('t-compact', '第二句', { projectId: 'p-A', resume: 's-old', model: 'claude-opus-5' })
    expect(made).toHaveLength(1)
    expect(made[0]?.got).toEqual(['第一句', '第二句'])
  })

  it('对照组:一轮真的结束了(turnEnd)⇒ 照常改绑', () => {
    openBoundToGateway('t-ended')
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 't-ended', busy: true })
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 't-ended', busy: false, turnEnd: true })
    send('t-ended', '第二句', { projectId: 'p-A', resume: 's-old', model: 'claude-opus-5' })
    expect(made).toHaveLength(2)
  })

  it('★ 这一轮没给显式模型(「默认」那一行)⇒ 不改绑', () => {
    openBoundToGateway('t-default')
    send('t-default', '第二句', { projectId: 'p-A', resume: 's-old' })
    expect(made).toHaveLength(1)
  })

  it('★ 没带 resume ⇒ 不拆(拆了就是真的丢上下文)', () => {
    openBoundToGateway('t-noresume')
    send('t-noresume', '第二句', { projectId: 'p-A', model: 'claude-opus-5' })
    expect(made).toHaveLength(1)
  })

  it('会话绑的就是项目现在这个账号 ⇒ 不改绑(绝大多数情况)', () => {
    accountsById['sub'] = subscription
    sendToTab('t-same', '第一句', [], 'p-A')
    ;(ctx.sessionAccounts as Map<string, unknown>).set('local:t-same', 'sub')
    liveAccount = subscription
    send('t-same', '第二句', { projectId: 'p-A', resume: 's-old', model: 'claude-opus-5' })
    expect(made).toHaveLength(1)
  })

  it('账号解析不出来(没配过账号 / 表读不到)⇒ 不改绑', () => {
    accountsById['gw'] = gateway
    sendToTab('t-noacct', '第一句', [], 'p-A')
    ;(ctx.sessionAccounts as Map<string, unknown>).set('local:t-noacct', 'gw')
    liveAccount = undefined
    send('t-noacct', '第二句', { projectId: 'p-A', resume: 's-old', model: 'claude-opus-5' })
    expect(made).toHaveLength(1)
  })
})
