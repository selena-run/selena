// park() 的投递路径 —— 「一张卡只投一次」。
//
// 为什么单独钉这条:2026-09-05 修过一个真缺陷 —— deliver() 先手动给每个窗口
// webContents.send 一遍,手机连着时(peerCount>0)又调 broadcast 再发一遍,而
// broadcast 自己也遍历所有窗口 → 桌面每张权限卡/提问卡收到两份。渲染层对
// perms/asks 是无条件 append(App.tsx),屏幕上就是两张一样的卡;手机端
// prompt-sheet 有 requestId 去重反而没事。这条断言"窗口只经 broadcast 收一次、
// 绝不直发",回归即红。
//
// 变异验证(已实跑核对):把 deliver() 改回「手动窗口循环 + peers>0 时再 broadcast」
// → 「不直发窗口」两条变红。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { CH } from '../shared/api/channels'

// ── 桩:electron ──────────────────────────────────────────────────────────────
/** 窗口收到的直发(不经 broadcast 的 webContents.send)—— 断言它必须为 0。 */
const directSends: Array<{ channel: string; payload: unknown }> = []
const fakeWin = {
  isDestroyed: () => false,
  webContents: { send: (channel: string, payload: unknown) => directSends.push({ channel, payload }) }
}
let windows: Array<typeof fakeWin> = []
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => windows },
  ipcMain: { on: () => undefined, handle: () => undefined }
}))

// ── 桩:扇出 ─────────────────────────────────────────────────────────────────
const broadcasts: Array<{ channel: string; payload: unknown }> = []
let peers = 0
/** 真 broadcast() 会顺手喂 run-busy(fanout.ts 那唯一的咽喉);要这条的用例自己挂上。 */
let onBroadcast: ((channel: string, payload: unknown) => void) | undefined
vi.mock('./fanout', () => ({
  broadcast: (channel: string, payload: unknown) => {
    broadcasts.push({ channel, payload })
    onBroadcast?.(channel, payload)
  },
  peerCount: () => peers
}))

// ── 桩:撞额度停车(只看 ipc-context 交过去的 busy 对不对)──────────────────────
const rateLimitedCalls: Array<{ tabId: string; window: string; resetsAt: number; busy: boolean }> = []
vi.mock('./limit-resume', () => ({
  noteRateLimited: (tabId: string, window: string, resetsAt: number, busy: boolean) => void rateLimitedCalls.push({ tabId, window, resetsAt, busy })
}))

// ── 桩:停泊登记(答卡的回调从这儿捞)────────────────────────────────────────
const registered = new Map<string, (value: unknown) => void>()
vi.mock('./pending', () => ({
  registerPending: (requestId: string, _kind: string, _aud: string, resolve: (v: unknown) => void) => {
    registered.set(requestId, resolve)
  },
  dropPending: (requestId: string) => registered.delete(requestId),
  // 全放行开关打开时会去结停着的卡(session-allow-all.ts);这里的卡都在 registered 里,不在真表里
  settlePendingWhere: () => 0
}))

// ── 桩:其余 ipc-context 顶层依赖(park 用不到,但模块加载会碰)──────────────
vi.mock('./push-stuck', () => ({ watchStuck: () => () => undefined }))
vi.mock('./test-clock', () => ({ tickMs: (ms: number) => Math.min(ms, 5) }))
/** driver.createSession 收到的那组回调 —— requestPermission 从这儿拿(远程缓存 / 永久允许落盘)。 */
let lastHandlers:
  | { requestPermission: (r: PermissionRequest, s: AbortSignal) => Promise<PermissionDecision>; onEvent: (e: AgentEvent) => void }
  | undefined
/** 会话对象上 send 收到的话(看包装层有没有原样转过去)。 */
const sentPrompts: string[] = []
/** 会话对象上 setMode 真正收到的模式。 */
const switchedModes: Array<string | undefined> = []
/** 自动打标签 / 命令缓存的桩(评审 2-1:这两件挪到了 ipc-context 的事件包装层)。 */
const classified: string[] = []
const taggedNow: Record<string, string[]> = {}
const notedCommands: Array<{ key: string; n: number }> = []
vi.mock('./classify', () => ({
  classifySession: async (text: string) => (classified.push(text), ['工作'])
}))
vi.mock('./store', () => ({ getPresetTags: () => [] }))
vi.mock('./session-tags', () => ({
  sessionTags: () => taggedNow,
  setSessionTags: (sid: string, tags: string[]) => (taggedNow[sid] = tags)
}))
vi.mock('./commands-cache', () => ({
  noteEngineCommands: (key: string, commands: unknown[]) => notedCommands.push({ key, n: commands.length })
}))
/** driver.createSession 收到的那份 SessionConfig —— 判「这段会话按本机还是远程组的」。 */
let lastConfig: Record<string, unknown> | undefined
/** 推到节点去的名单(set-perms)。 */
const pushedPerms: Array<{ runId: string; rules: unknown }> = []
vi.mock('./harness/registry', () => ({
  // 引擎描述表的 defaultModel:codex-here 那台答一个网关模型名(真规则在 codex-one-shot 的 codexSlotModel)。
  engineDefaultModel: (h: { id: string }) => (h.id.startsWith('codex') ? 'gw-model' : undefined),
  engineAccountProblem: (runtime: string, accountId: string) => (accountId === 'broken' ? `${runtime}:还没存令牌` : null),
  engineAccountModels: (runtime: string) => (runtime === 'codex' ? [{ id: 'gw-model', name: 'gw-model' }] : null),
  driverForHarness: (id: string) => ({
    createSession: (cfg: Record<string, unknown>, handlers: typeof lastHandlers) => {
      lastConfig = cfg
      lastHandlers = handlers
      return {
        send: (p: string) => sentPrompts.push(p),
        setMode: (m?: string) => switchedModes.push(m),
        // 只有远程那条实现了它(本机每次工具调用现读)。
        ...(REMOTE_IDS.has(id)
          ? {
              setPermissions: (rules: unknown) => {
                pushedPerms.push({ runId: String(cfg['runId']), rules })
                return cfg['runId'] === 'dead' ? Promise.reject(new Error('连接已断')) : undefined
              }
            }
          : {})
      }
    }
  })
}))
/**
 * 哪些引擎 id 是远程的。判据是 harness 记录的 `location`(不是「id 是不是 'local'」)——
 * `codex-here` 是一台**本机**的非 Claude 引擎,它必须按本机组会话。
 */
const REMOTE_IDS = new Set(['vm1', 'vm2', 'codex-vm'])
/** 哪些引擎 id 的运行时不是 Claude(缺席 = Claude Code)。 */
const RUNTIMES: Record<string, string> = { 'codex-here': 'codex', 'codex-vm': 'codex' }
vi.mock('./harness-store', () => ({
  isRemoteHarness: (id: string | undefined) => REMOTE_IDS.has(id ?? ''),
  harnessRecord: (id: string) => (RUNTIMES[id] ? { id, name: id, runtime: RUNTIMES[id], location: 'local' } : undefined)
}))
/** session-store 的认领:哪些会话 id 归哪个非 Claude 引擎。 */
const OWNED: Record<string, string> = { 'thr-codex': 'codex' }
vi.mock('./session-store', () => ({
  extraStoreOwning: (_cwd: string, id: string) => (OWNED[id] ? { runtime: OWNED[id] } : undefined)
}))
/** 盘上有哪些 Claude 会话日志。 */
vi.mock('./transcript-dir', async (orig) => ({
  ...(await orig<typeof import('./transcript-dir')>()),
  sessionFileExists: (_cwd: string, id: string) => id === 'sess-claude'
}))
/** addAgentAllowRules 每次被调用时收到的那一批规则。 */
const persisted: string[][] = []
/** 「额外放行」还差几条放得下(0 = 放得下)—— withPersistRoom 弹卡前问它,落盘后再问一次。 */
let overflow = 0
let unreadableNow: string | null = null
/** 这个项目解析出来的账号 id(''/别的 = 没有记录 = 引擎自己的登录)。 */
let boundAccount = ''
/** 设置里的「换账号后接着聊」。 */
let crossAccountResume = false
/** 哪些会话是别的账号开的(真判据在 resume-owner.test.ts)。 */
const OTHER_LOGIN = new Set<string>()
vi.mock('./resume-owner', async (orig) => ({
  ...(await orig<typeof import('./resume-owner')>()),
  startedByOtherLogin: (_cwd: string, id: string) => OTHER_LOGIN.has(id)
}))
/** 各层名单,键是 `global` / 项目 id / 节点 id(真的合并在 model-config,这里照它的规则并)。 */
let permLayers: Record<string, { allow: string[]; deny: string[] }> = {}
vi.mock('./model-config', () => ({
  addAgentAllowRules: (rules: string[]) => persisted.push([...rules]),
  agentAllowOverflow: () => overflow,
  resolveModel: () => undefined,
  nodeForProject: (h: unknown) => h,
  resolvedFor: () => ({ accountId: boundAccount }),
  getAgentPermissions: (o: { projectId?: string; harnessId?: string; sessPerm?: { allow: string[]; deny: string[] } }) => {
    const layers = [permLayers['global'], permLayers[o.harnessId ?? ''], permLayers[o.projectId ?? ''], o.sessPerm]
    const all = (k: 'allow' | 'deny'): string[] => layers.flatMap((l) => l?.[k] ?? [])
    return { allow: all('allow'), deny: all('deny'), ...(unreadableNow ? { unreadable: unreadableNow } : {}) }
  },
  // makeSession 开会话时读灰字暂停线(shared/prompt-suggest-gate.ts);这组用例不关心它。
  getModelConfig: () => ({ suggestPauseAt: 75, crossAccountResume })
}))
vi.mock('./account-store', () => ({
  accountRecord: (id: string) => (id === 'gw' ? { id: 'gw', name: '网关', kind: 'gateway', baseUrl: 'https://gw/v1', models: {} } : undefined),
  getAccountToken: (id: string) => (id === 'gw' ? 'tok' : null)
}))
vi.mock('./account-ipc', () => ({ maybeRefreshGatewayUsageOnTurnEnd: async () => undefined }))
vi.mock('./mcp', () => ({ buildMcpServersForWire: () => ({}), buildSkillsForWire: () => ({ plugins: [], blobs: {} }) }))
vi.mock('./user-agents', () => ({ userAgentsForOptions: () => undefined }))
vi.mock('./user-hooks', () => ({ listUserHooks: () => [] }))
vi.mock('./tool-policy', () => ({ toolPolicyForOptions: () => undefined }))
vi.mock('./user-commands', () => ({
  listUserCommands: () => [{ slug: 'ship', description: '发版', body: '发 $ARGUMENTS', updatedAt: 1 }]
}))
/** 标题轮询读会话元数据走的那一个口(session-title-poll 经 ipc-context 惰性 import)。 */
const infoReads: Array<{ cwd: string; sid: string; opts: unknown }> = []
let infoSummary: string | undefined
vi.mock('./session-repo', () => ({
  sessionInfoAt: async (cwd: string, sid: string, opts: unknown) => {
    infoReads.push({ cwd, sid, opts })
    return infoSummary ? { sessionId: sid, lastModified: 0, summary: infoSummary, firstPrompt: '第一句' } : null
  }
}))

/** 没窗口时替渲染层记 sessionId / 标题的那一个口(ipc-context 惰性 import)。 */
const notedMeta: Array<{ id: string; patch: { sessionId?: string; title?: string } }> = []
vi.mock('./phone-tabs', () => ({
  noteRemoteTabMeta: (id: string, patch: { sessionId?: string; title?: string }) => void notedMeta.push({ id, patch })
}))

// ── 桩:系统横幅(UX-1 的兜底撤销从这儿看)────────────────────────────────────
const dismissed: string[] = []
vi.mock('./notify', () => ({ dismissBanner: (key: string) => dismissed.push(key) }))

import { __makeSessionForTest, __parkForTest, __resetRemoteAlwaysAllowedForTest, ipcContext, persistRulesToWrite } from './ipc-context'
import { notifyIfPermsChanged } from './agent-perm-events'
import { __resetAllowAllForTest, setAllowAll } from './session-allow-all'
import { noteBroadcastForBusy, __resetRunBusyForTest } from './run-busy'
import type { AgentEvent, PermissionDecision, PermissionRequest } from '../shared/agent'

beforeEach(() => {
  directSends.length = 0
  broadcasts.length = 0
  dismissed.length = 0
  registered.clear()
  persisted.length = 0
  overflow = 0
  permLayers = {}
  pushedPerms.length = 0
  lastHandlers = undefined
  __resetRemoteAlwaysAllowedForTest()
  __resetAllowAllForTest()
  windows = [fakeWin]
  peers = 0
  onBroadcast = undefined
  rateLimitedCalls.length = 0
  vi.useRealTimers()
})

// 2026-12-10 凌晨 Orbit 两段会话撞 5 小时额度后都没停车:两段都是**自动压缩刚收尾**就撞墙
// (03:00:34 压缩 → 03:00:46 撞;03:02:43 压缩 → 03:02:44 撞)。压缩收尾那下 `busy:false,
// reason:'compact'` 若被当成一轮的终点,交给停车的就是 busy=false,noteRateLimited 第一行就
// return。事件顺序照抄那两段的真实时间线。
describe('撞额度时交给停车的 busy', () => {
  const T = 'tab-rl'
  const hit = { kind: 'rate-limited', runId: T, window: 'five_hour', resetsAt: 1797000000 } as AgentEvent
  beforeEach(() => {
    __resetRunBusyForTest()
    onBroadcast = noteBroadcastForBusy
  })

  it('★★ 一轮中间自动压缩收尾之后撞墙 ⇒ 仍算在跑', () => {
    __makeSessionForTest(T, 'local')
    const on = lastHandlers!.onEvent
    on({ kind: 'busy', runId: T, busy: true } as AgentEvent)
    on({ kind: 'compacting', runId: T, active: true } as AgentEvent)
    on({ kind: 'compacting', runId: T, active: false } as AgentEvent)
    on({ kind: 'busy', runId: T, busy: false, reason: 'compact' } as AgentEvent)
    on({ kind: 'tool', runId: T, status: 'start', id: 'x', name: 'Grep' } as unknown as AgentEvent)
    on(hit)
    expect(rateLimitedCalls).toEqual([{ tabId: T, window: 'five_hour', resetsAt: 1797000000, busy: true }])
  })

  it('★ 压缩收尾后紧接着就撞(中间一条产出都没有)⇒ 一样算在跑', () => {
    __makeSessionForTest(T, 'local')
    const on = lastHandlers!.onEvent
    on({ kind: 'busy', runId: T, busy: true } as AgentEvent)
    on({ kind: 'busy', runId: T, busy: false, reason: 'compact' } as AgentEvent)
    on(hit)
    expect(rateLimitedCalls.map((c) => c.busy)).toEqual([true])
  })

  it('对照组:一轮真的结束了(turnEnd)之后才撞 ⇒ 不算在跑', () => {
    __makeSessionForTest(T, 'local')
    const on = lastHandlers!.onEvent
    on({ kind: 'busy', runId: T, busy: true } as AgentEvent)
    on({ kind: 'busy', runId: T, busy: false, turnEnd: true } as AgentEvent)
    on(hit)
    expect(rateLimitedCalls.map((c) => c.busy)).toEqual([false])
  })

  // 2026-12-11 03:42 Orbit:主线收尾 26 秒后后台子代理撞墙(空闲,按设计不停车);子代理失败的
  // 通知把她叫醒 —— 这一轮不走 runTurn,没有 `busy:true`,也没有任何产出事件 —— 0.3 秒就被
  // synthetic rate_limit 掐断,翻译层补发一条带 cutTurn 的信号。
  it('★★ 后台任务叫醒的那一轮被额度掐断(cutTurn)⇒ 不看电平,算在跑', () => {
    __makeSessionForTest(T, 'local')
    const on = lastHandlers!.onEvent
    on({ kind: 'busy', runId: T, busy: true } as AgentEvent)
    on({ kind: 'busy', runId: T, busy: false, turnEnd: true } as AgentEvent)
    on(hit) // 子代理撞墙,主线空闲
    on({ ...hit, cutTurn: true } as AgentEvent) // 叫醒那一轮被掐
    expect(rateLimitedCalls.map((c) => c.busy)).toEqual([false, true])
  })

  it('rate-limited 本身不上屏(不广播)', () => {
    __makeSessionForTest(T, 'local')
    lastHandlers!.onEvent(hit)
    expect(broadcasts.filter((b) => (b.payload as { kind?: string }).kind === 'rate-limited')).toEqual([])
  })
})

describe('park 投递', () => {
  it('手机连着时:只经 broadcast 投一次,窗口不收直发', async () => {
    peers = 1
    const done = __parkForTest('agent:permission-request', 'perm', 'r1', { requestId: 'r1' }, new AbortController().signal, {
      behavior: 'deny'
    })
    // 投出去的就一条,而且是经扇出的那条 —— broadcast 自己会发给所有窗口+peer。
    expect(broadcasts.filter((b) => b.channel === 'agent:permission-request')).toHaveLength(1)
    expect(directSends).toHaveLength(0)

    registered.get('r1')!({ behavior: 'allow' })
    await expect(done).resolves.toEqual({ behavior: 'allow' })
    // 答掉之后广播一条「已解决」,也只一条。
    expect(broadcasts.filter((b) => b.channel === 'agent:prompt-resolved')).toHaveLength(1)
  })

  it('只有窗口没有手机:同样只经 broadcast 投一次', () => {
    peers = 0
    void __parkForTest('agent:question', 'ask', 'r2', { requestId: 'r2' }, new AbortController().signal, { kind: 'cancel' })
    expect(broadcasts.filter((b) => b.channel === 'agent:question')).toHaveLength(1)
    expect(directSends).toHaveLength(0)
  })

  it('没人在听:先不投,等谁上线了轮询补投一次', async () => {
    vi.useFakeTimers()
    windows = []
    peers = 0
    void __parkForTest('agent:permission-request', 'perm', 'r3', { requestId: 'r3' }, new AbortController().signal, {
      behavior: 'deny'
    })
    expect(broadcasts).toHaveLength(0)

    // 有屏幕上线 → 下一跳轮询补投,且只补一次(轮询命中后自己收工)。
    windows = [fakeWin]
    await vi.advanceTimersByTimeAsync(20)
    expect(broadcasts.filter((b) => b.channel === 'agent:permission-request')).toHaveLength(1)
    expect(directSends).toHaveLength(0)
  })

  it('中断:作废这张卡并广播「已解决」,结果落到兜底答案', async () => {
    const ac = new AbortController()
    const done = __parkForTest('agent:permission-request', 'perm', 'r4', { requestId: 'r4' }, ac.signal, {
      behavior: 'deny' as const
    })
    ac.abort()
    await expect(done).resolves.toEqual({ behavior: 'deny' })
    const resolved = broadcasts.filter((b) => b.channel === 'agent:prompt-resolved')
    expect(resolved).toHaveLength(1)
    expect(resolved[0].payload).toMatchObject({ requestId: 'r4', by: 'aborted' })
  })
})

// UX-1:失焦时渲染层为卡叫的系统横幅,主进程 finish 里兜底撤一次 —— 窗口全关、卡在手机上答掉时,
// promptResolved 广播没有渲染层接,只剩这一处。key 写字面量 `perm:<requestId>`:它必须和渲染层
// 叫横幅时拼的是同一个(shared/prompt-banner.ts),写死在这儿,哪边改了前缀这里先红。
describe('park 结束时撤横幅(UX-1 兜底)', () => {
  it('答掉:撤 perm:<requestId>;答之前不撤', () => {
    windows = [] // 窗口全关、只有手机在 —— 正是这道兜底存在的那种情形
    peers = 1
    void __parkForTest('agent:permission-request', 'perm', 'r5', { requestId: 'r5' }, new AbortController().signal, {
      behavior: 'deny'
    })
    expect(dismissed).toEqual([]) // 卡还在等:横幅该挂着
    const answer = registered.get('r5')
    expect(answer, 'park 没登记这张卡').toBeDefined()
    answer?.({ behavior: 'allow' })
    expect(dismissed).toEqual(['perm:r5'])
  })

  it('中断(停一下 / 会话被拆):一样撤', async () => {
    const ac = new AbortController()
    const done = __parkForTest('agent:question', 'ask', 'r6', { requestId: 'r6' }, ac.signal, { kind: 'cancel' })
    expect(dismissed).toEqual([])
    ac.abort()
    await done
    expect(dismissed).toEqual(['perm:r6'])
  })
})

// 修 1(2026-11-15):远程会话的「本次运行始终允许」。节点无状态,于是这一档以前谁都没记 ——
// 点了之后下一个同类操作照样弹卡。现在控制面在弹卡之前查、点了之后记,按引擎分开。
// 变异验证(已实跑核对):删掉 `remoteAlwaysAllowed.add(grantKey)` → 「同一引擎同一类」红;
// grantKey 去掉 harnessId 前缀 → 「换一台引擎」红;去掉 `isRemote &&` → 「本机」红;
// 去掉 `request.allowAlways &&` → 「没有 allowAlways 的卡」红;allow-persist 不调 addAgentAllowRules → 「多段 Bash」红。
/** 测试里拿 handler / 待决卡的回调;没有就是用例本身写错了,直接抛。 */
function handlers(): NonNullable<typeof lastHandlers> {
  if (!lastHandlers) throw new Error('requestPermission 还没注册')
  return lastHandlers
}
function resolverOf(requestId: string): (value: unknown) => void {
  const f = registered.get(requestId)
  if (!f) throw new Error(`没有 ${requestId} 的待决卡`)
  return f
}

describe('远程会话的「本次运行始终允许」', () => {
  const card = (requestId: string, extra: Partial<PermissionRequest> = {}): PermissionRequest =>
    ({ requestId, tool: 'Bash', title: '安装依赖', summary: 'npm install', allowAlways: true, allowKey: 'bash:install', ...extra }) as PermissionRequest
  const ask = (requestId: string, extra: Partial<PermissionRequest> = {}): Promise<PermissionDecision> =>
    handlers().requestPermission(card(requestId, extra), new AbortController().signal)
  /** 等卡真的停泊下来,再按指定答案答掉。 */
  const answer = async (requestId: string, decision: PermissionDecision): Promise<void> => {
    await vi.waitFor(() => expect(registered.has(requestId), `卡 ${requestId} 没弹出来`).toBe(true))
    resolverOf(requestId)(decision)
  }

  it('同一引擎同一类:点过一次,下一张直接放行、不弹卡', async () => {
    __makeSessionForTest('t1', 'vm1')
    const first = ask('a1')
    await answer('a1', { behavior: 'allow-always' })
    await expect(first).resolves.toEqual({ behavior: 'allow-always' })

    await expect(ask('a2')).resolves.toEqual({ behavior: 'allow' })
    expect(registered.has('a2')).toBe(false)
    expect(broadcasts.filter((b) => (b.payload as { requestId?: string }).requestId === 'a2')).toHaveLength(0)
  })

  it('同一引擎上另开的会话也认(会话重建不清)', async () => {
    __makeSessionForTest('t1', 'vm1')
    const first = ask('b1')
    await answer('b1', { behavior: 'allow-always' })
    await first
    __makeSessionForTest('t2', 'vm1')
    await expect(ask('b2')).resolves.toEqual({ behavior: 'allow' })
  })

  it('换一台引擎、或者换一类操作:照样弹卡', async () => {
    __makeSessionForTest('t1', 'vm1')
    const first = ask('c1')
    await answer('c1', { behavior: 'allow-always' })
    await first

    __makeSessionForTest('t2', 'vm2')
    const other = ask('c2')
    await answer('c2', { behavior: 'allow' })
    await expect(other).resolves.toEqual({ behavior: 'allow' })

    __makeSessionForTest('t3', 'vm1')
    const otherKind = ask('c3', { allowKey: 'bash:build' })
    await answer('c3', { behavior: 'deny' })
    await expect(otherKind).resolves.toEqual({ behavior: 'deny' })
  })

  it('只点了「允许这一次」:不记', async () => {
    __makeSessionForTest('t1', 'vm1')
    const first = ask('d1')
    await answer('d1', { behavior: 'allow' })
    await first
    const second = ask('d2')
    await answer('d2', { behavior: 'allow' })
    await expect(second).resolves.toEqual({ behavior: 'allow' })
  })

  it('没有 allowAlways 的卡(不可逆、宿主执行):带了 allowKey 也不记、不查', async () => {
    __makeSessionForTest('t1', 'vm1')
    const first = ask('e1', { allowAlways: false })
    await answer('e1', { behavior: 'allow-always' })
    await first
    const second = ask('e2', { allowAlways: false })
    await answer('e2', { behavior: 'deny' })
    await expect(second).resolves.toEqual({ behavior: 'deny' })
  })

  it('本机会话:控制面不查这张表(agent.ts 自己的 alwaysAllowedKeys 管)', async () => {
    __makeSessionForTest('t1', 'local')
    const first = ask('f1')
    await answer('f1', { behavior: 'allow-always' })
    await first
    const second = ask('f2')
    await answer('f2', { behavior: 'deny' })
    await expect(second).resolves.toEqual({ behavior: 'deny' })
  })

  // 多引擎 P0-A(设计文档 §3.2 A):以前拿
  // `harnessId !== 'local'` 判远程,本机的 Codex / Cursor 会被当成远程引擎。
  // 变异验证:把 ipc-context 的判据改回 `harnessId !== LOCAL_CLAUDE_HARNESS_ID` → 这两条红。
  it('本机的非 Claude 引擎:也不查这张表', async () => {
    __makeSessionForTest('t1', 'codex-here')
    const first = ask('h1')
    await answer('h1', { behavior: 'allow-always' })
    await first
    const second = ask('h2')
    await answer('h2', { behavior: 'deny' })
    await expect(second).resolves.toEqual({ behavior: 'deny' })
  })

  it('本机的非 Claude 引擎:会话配置按本机组(不打包过 wire 的 MCP / 技能 / 子代理 / hook)', () => {
    __makeSessionForTest('t1', 'codex-here')
    expect(lastConfig).toBeDefined()
    for (const k of ['mcpServers', 'skills', 'skillBlobs', 'agents', 'userHooks', 'toolPolicy', 'gatewayAccount']) {
      expect(lastConfig?.[k], k).toBeUndefined()
    }
    // 对照组:同一套断言在远程引擎上必须不成立,不然上面那条量不出任何东西。
    __makeSessionForTest('t2', 'vm1')
    expect(lastConfig?.['mcpServers']).toBeDefined()
    expect(lastConfig?.['userHooks']).toBeDefined()
  })
})

// 多引擎 P0(§4.4 R2 / §4.6):会话按引擎收窄模式、续接不串引擎、session 事件盖运行时章。
describe('makeSession 按引擎组会话', () => {
  it('Claude 引擎:四个模式原样(auto 不降),续接 Claude 的会话原样', () => {
    __makeSessionForTest('t1', 'local', { mode: 'auto', resume: 'sess-claude' })
    expect(lastConfig?.['mode']).toBe('auto')
    expect(lastConfig?.['resume']).toBe('sess-claude')
  })

  it('Fast 原样交给 driver;没带就缺着(引擎不动线程上的)', () => {
    __makeSessionForTest('t1', 'codex-here', { fast: false })
    expect(lastConfig?.['fast']).toBe(false)
    __makeSessionForTest('t2', 'codex-here')
    expect(lastConfig?.['fast']).toBeUndefined()
  })

  it('Codex 引擎:没有 auto,降到 edit;别的模式原样', () => {
    __makeSessionForTest('t1', 'codex-here', { mode: 'auto' })
    expect(lastConfig?.['mode']).toBe('edit')
    __makeSessionForTest('t2', 'codex-here', { mode: 'plan' })
    expect(lastConfig?.['mode']).toBe('plan')
  })

  // 每一轮都会带一次模式(agent-ipc 的 applyLiveOptions、手机的 options),而那可能是项目默认的 `auto`。
  it('★ 开着之后再切模式,过同一道收窄:Codex 拿不到 auto;Claude 原样', () => {
    switchedModes.length = 0
    const codex = __makeSessionForTest('t1', 'codex-here', { mode: 'edit' })
    void codex.setMode('auto')
    void codex.setMode('plan')
    const claude = __makeSessionForTest('t2', 'local', { mode: 'edit' })
    void claude.setMode('auto')
    expect(switchedModes).toEqual(['edit', 'plan', 'auto'])
  })

  it('本机非 Claude 引擎没点模型 ⇒ 用引擎描述表的默认(网关账号不传模型会 400);Claude / 远程不走这条', () => {
    __makeSessionForTest('t1', 'codex-here')
    expect(lastConfig?.['model']).toBe('gw-model')
    __makeSessionForTest('t2', 'local')
    expect(lastConfig?.['model']).toBeUndefined()
    __makeSessionForTest('t3', 'vm1')
    expect(lastConfig?.['model']).toBeUndefined()
  })

  it('续接的会话不是这个引擎写的 ⇒ 不交给它续(两个方向都拦),并说明接不上', () => {
    const said = (): string[] =>
      broadcasts.map((x) => x.payload as AgentEvent).flatMap((e) => (e.kind === 'notice' ? [e.text] : []))
    broadcasts.length = 0
    __makeSessionForTest('t1', 'codex-here', { resume: 'sess-claude' })
    expect(lastConfig?.['resume']).toBeUndefined()
    expect(said()).toEqual([expect.stringMatching(/用 Claude Code 聊的,Codex 读不到/)])
    broadcasts.length = 0
    __makeSessionForTest('t2', 'local', { resume: 'thr-codex' })
    expect(lastConfig?.['resume']).toBeUndefined()
    expect(said()).toEqual([expect.stringMatching(/用 Codex 聊的,Claude Code 读不到/)])
    // 对照:同引擎的照常续、不多话 —— 不然上面两条量不出「拦的是串引擎」。
    broadcasts.length = 0
    __makeSessionForTest('t3', 'codex-here', { resume: 'thr-codex' })
    expect(lastConfig?.['resume']).toBe('thr-codex')
    expect(said()).toEqual([])
  })

  it('旧对话是别的账号开的:默认不建会话并说明;打开开关、换到网关、在 VM 上都照常续', () => {
    OTHER_LOGIN.add('sess-claude')
    const open = (id: string): unknown => {
      lastConfig = undefined
      __makeSessionForTest('t1', id, { resume: 'sess-claude' })
      return lastConfig?.['resume']
    }
    try {
      expect(() => open('local')).toThrow(/没有发出去[\s\S]*换账号后接着聊/)
      expect(lastConfig).toBeUndefined()
      expect(open('vm1')).toBe('sess-claude')
      boundAccount = 'gw'
      expect(open('local')).toBe('sess-claude')
      boundAccount = ''
      crossAccountResume = true
      expect(open('local')).toBe('sess-claude')
    } finally {
      OTHER_LOGIN.clear()
      boundAccount = ''
      crossAccountResume = false
    }
  })

  it('谁都认不出的会话 id:照样交给引擎去续(由它报接不上),不悄悄换成新对话', () => {
    __makeSessionForTest('t1', 'codex-here', { resume: 'nobody-knows' })
    expect(lastConfig?.['resume']).toBe('nobody-knows')
  })

  it('远程的 Codex:引擎、自定义命令、账号连同模型目录、默认模型都送过去', () => {
    boundAccount = 'gw'
    try {
      __makeSessionForTest('t1', 'codex-vm')
    } finally {
      boundAccount = ''
    }
    expect(lastConfig?.['runtime']).toBe('codex')
    expect(lastConfig?.['commands']).toEqual([{ slug: 'ship', description: '发版', body: '发 $ARGUMENTS' }])
    expect(lastConfig?.['gatewayAccount']).toEqual({ baseUrl: 'https://gw/v1', token: 'tok', models: [{ id: 'gw-model', name: 'gw-model' }] })
    expect(lastConfig?.['model']).toBe('gw-model')
    // 远程的 Claude 不带 commands(它走 skills 里的 plugin),账号里也没有模型目录这一格。
    boundAccount = 'gw'
    try {
      __makeSessionForTest('t2', 'vm1')
    } finally {
      boundAccount = ''
    }
    expect(lastConfig?.['runtime']).toBe('claude-code')
    expect(lastConfig?.['commands']).toBeUndefined()
    expect(lastConfig?.['gatewayAccount']).toEqual({ baseUrl: 'https://gw/v1', token: 'tok' })
  })

  it('远程:账号用不了就不开会话(节点看不出来,会改用那台机器上的登录);本机交给引擎自己报', () => {
    boundAccount = 'broken'
    try {
      lastConfig = undefined
      expect(() => __makeSessionForTest('t1', 'codex-vm')).toThrow('codex:还没存令牌')
      expect(lastConfig).toBeUndefined()
      expect(() => __makeSessionForTest('t2', 'codex-here')).not.toThrow()
    } finally {
      boundAccount = ''
    }
  })

  it('设置文件读不出来:那句说明随 permissions 交给会话(远程节点据此 fail-closed,0-5)', () => {
    unreadableNow = '设置文件读不出来'
    try {
      __makeSessionForTest('t1', 'vm1')
      expect(lastConfig?.['permissions']).toEqual({ allow: [], deny: [], unreadable: '设置文件读不出来' })
    } finally {
      unreadableNow = null
    }
    __makeSessionForTest('t2', 'vm1')
    expect(lastConfig?.['permissions']).toEqual({ allow: [], deny: [] })
  })

  it('日常工作台自动打标签 + 命令缓存挂在这层:任何引擎(这里是 Codex)都有,键是引擎 id(评审 2-1)', async () => {
    classified.length = 0
    notedCommands.length = 0
    const s = __makeSessionForTest('t1', 'codex-here', { general: true })
    s.send('帮我整理一下这周的会议纪要和待办', undefined)
    expect(sentPrompts.at(-1)).toBe('帮我整理一下这周的会议纪要和待办')
    lastHandlers!.onEvent({ kind: 'session', runId: 't1', sessionId: 'thr-9' } as AgentEvent)
    lastHandlers!.onEvent({ kind: 'commands', runId: 't1', commands: [{ name: 'compact', description: '', argumentHint: '' }] } as AgentEvent)
    lastHandlers!.onEvent({ kind: 'assistant-text', runId: 't1', text: '好的,我先看会议记录。' } as AgentEvent)
    lastHandlers!.onEvent({ kind: 'busy', runId: 't1', busy: false, turnEnd: true } as AgentEvent)
    await Promise.resolve()
    await Promise.resolve()
    expect(classified).toHaveLength(1)
    expect(classified[0]).toContain('用户: 帮我整理一下这周的会议纪要和待办')
    expect(classified[0]).toContain('助手: 好的,我先看会议记录。')
    expect(taggedNow['thr-9']).toEqual(['工作'])
    expect(notedCommands).toEqual([{ key: 'codex-here', n: 1 }])
    // 对照:不是日常工作台不打标签
    classified.length = 0
    __makeSessionForTest('t2', 'codex-here')
    lastHandlers!.onEvent({ kind: 'session', runId: 't2', sessionId: 'thr-10' } as AgentEvent)
    lastHandlers!.onEvent({ kind: 'busy', runId: 't2', busy: false, turnEnd: true } as AgentEvent)
    await Promise.resolve()
    expect(classified).toEqual([])
  })

  it('远程引擎不查认领(会话在 VM 上,由节点判;本机的索引对它没意义)', () => {
    __makeSessionForTest('t1', 'vm1', { resume: 'thr-codex' })
    expect(lastConfig?.['resume']).toBe('thr-codex')
  })

  it('session 事件盖上运行时章', () => {
    __makeSessionForTest('t1', 'codex-here')
    broadcasts.length = 0
    lastHandlers?.onEvent({ kind: 'session', runId: 't1', sessionId: 's' })
    const ev = broadcasts.find((x) => x.channel === CH.agent.event)?.payload as { runtime?: string } | undefined
    expect(ev?.runtime).toBe('codex')
    __makeSessionForTest('t2', 'local')
    broadcasts.length = 0
    lastHandlers?.onEvent({ kind: 'session', runId: 't2', sessionId: 's' })
    expect((broadcasts.find((x) => x.channel === CH.agent.event)?.payload as { runtime?: string }).runtime).toBe('claude-code')
  })
})

describe('名单变了 → 每段活会话重算自己的那一份', () => {
  const deny = (...d: string[]): { allow: string[]; deny: string[] } => ({ allow: [], deny: d })
  /** 改一层并发通知(真的通知由那一层的写入口发,见 model-config.test.ts)。 */
  const setLayer = (key: string, next: { allow: string[]; deny: string[] }): void => {
    const before = permLayers[key]
    permLayers[key] = next
    notifyIfPermsChanged(before, next)
  }
  const ask = (tool: string): Promise<PermissionDecision> =>
    lastHandlers!.requestPermission({ requestId: `q-${tool}`, tool, title: '', summary: '' } as PermissionRequest, new AbortController().signal)

  it('★★ 只改全局,推过去的仍然带着这段会话自己的节点 / 项目 / 会话层', () => {
    permLayers = { global: deny('G'), vm1: deny('N1'), vm2: deny('N2'), pa: deny('PA'), pb: deny('PB') }
    __makeSessionForTest('a', 'vm1', { register: true, projectId: 'pa', perm: deny('S') })
    __makeSessionForTest('b', 'vm2', { register: true, projectId: 'pb' })
    setLayer('global', deny('G', 'G2'))
    expect(pushedPerms.filter((p) => p.runId === 'a' || p.runId === 'b')).toEqual([
      { runId: 'a', rules: deny('G', 'G2', 'N1', 'PA', 'S') },
      { runId: 'b', rules: deny('G', 'G2', 'N2', 'PB') }
    ])
  })

  it('★ 改项目层 / 节点层也当场推;设置文件读不出来那句跟着走', () => {
    permLayers = { global: deny('G') }
    __makeSessionForTest('c', 'vm1', { register: true, projectId: 'pc' })
    const mine = (): unknown => pushedPerms.filter((p) => p.runId === 'c').at(-1)?.rules
    setLayer('pc', deny('PC'))
    expect(mine()).toEqual(deny('G', 'PC'))
    unreadableNow = '设置文件坏了'
    try {
      setLayer('vm1', deny('N'))
      expect(mine()).toEqual({ ...deny('G', 'N', 'PC'), unreadable: '设置文件坏了' })
    } finally {
      unreadableNow = null
    }
  })

  it('本机会话没有推这回事;一段推失败不耽误别的', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      __makeSessionForTest('here', 'local', { register: true })
      __makeSessionForTest('dead', 'vm1', { register: true })
      __makeSessionForTest('alive', 'vm1', { register: true })
      setLayer('global', deny('G'))
      const got = pushedPerms.map((p) => p.runId)
      expect(got).toContain('dead')
      expect(got).toContain('alive')
      expect(got).not.toContain('here')
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1)) // reject 被接住,只记一行
    } finally {
      warn.mockRestore()
    }
  })

  it('★ 弹卡前的复判也用此刻的名单:中途加的拦得住,中途删掉的不再拒', async () => {
    permLayers = { global: deny('WebFetch') }
    __makeSessionForTest('d', 'vm1', { projectId: 'pd' })
    await expect(ask('WebFetch')).resolves.toMatchObject({ behavior: 'deny' })
    permLayers = { pd: deny('Write') }
    await expect(ask('Write')).resolves.toMatchObject({ behavior: 'deny' })
    const card = ask('WebFetch')
    await vi.waitFor(() => expect(registered.has('q-WebFetch')).toBe(true))
    registered.get('q-WebFetch')!({ behavior: 'allow' })
    await expect(card).resolves.toEqual({ behavior: 'allow' })
  })
})

describe('「永久允许」落盘', () => {
  it('多段 Bash:一次写下显示的那几条', async () => {
    __makeSessionForTest('t1', 'vm1')
    const rules = ['Bash(git add*)', 'Bash(git commit*)']
    const p = handlers().requestPermission(
      { requestId: 'g1', tool: 'Bash', title: 't', summary: 's', persistRule: rules.join('、'), persistRules: rules } as PermissionRequest,
      new AbortController().signal
    )
    await vi.waitFor(() => expect(registered.has('g1')).toBe(true))
    resolverOf('g1')({ behavior: 'allow-persist' })
    await p
    expect(persisted).toEqual([rules])
  })

  // 2026-12-18:名单存满 40 条以后,「永久允许」点了被 coerce 静默截掉。现在控制面弹卡前就判。
  // 变异验证(已实跑核对):把 park 的 payload 换回 `request` → 「满了:卡上不给」红;
  // 落盘读回 `request` → 「满了还点」红;删掉落盘后那次复查 → 「卡挂着时被写满」红。
  const persistCard = (requestId: string): PermissionRequest =>
    ({ requestId, runId: 't1', tool: 'mcp__selena__prom_query', title: 't', summary: 's', persistRule: 'mcp__selena__prom_query' }) as PermissionRequest
  const shownCard = (requestId: string): PermissionRequest | undefined =>
    broadcasts.find((b) => (b.payload as { requestId?: string }).requestId === requestId)?.payload as PermissionRequest | undefined

  it('对照组:放得下 → 卡上照给「永久允许」,点了就写', async () => {
    __makeSessionForTest('t1', 'vm1')
    const p = handlers().requestPermission(persistCard('h0'), new AbortController().signal)
    await vi.waitFor(() => expect(registered.has('h0')).toBe(true))
    expect(shownCard('h0')?.persistRule).toBe('mcp__selena__prom_query')
    expect(shownCard('h0')?.persistBlocked).toBeUndefined()
    resolverOf('h0')({ behavior: 'allow-persist' })
    await p
    expect(persisted).toEqual([['mcp__selena__prom_query']])
  })

  it('满了:卡上不给「永久允许」,换成一句说明', async () => {
    overflow = 1
    __makeSessionForTest('t1', 'vm1')
    const p = handlers().requestPermission(persistCard('h1'), new AbortController().signal)
    await vi.waitFor(() => expect(registered.has('h1')).toBe(true))
    const shown = shownCard('h1')
    expect(shown?.persistRule).toBeUndefined()
    expect(shown?.persistRules).toBeUndefined()
    expect(shown?.persistBlocked).toContain('额外放行')
    expect(shown?.persistBlocked).toContain('40')
    resolverOf('h1')({ behavior: 'allow' })
    await expect(p).resolves.toEqual({ behavior: 'allow' })
  })

  it('满了还点(手机上旧卡之类):不写,也不说"没记上"—— 卡上本来就没给', async () => {
    overflow = 1
    __makeSessionForTest('t1', 'vm1')
    const p = handlers().requestPermission(persistCard('h2'), new AbortController().signal)
    await vi.waitFor(() => expect(registered.has('h2')).toBe(true))
    resolverOf('h2')({ behavior: 'allow-persist' })
    await p
    expect(persisted).toEqual([])
  })

  it('卡挂着的时候名单被别处写满:这次照放,但发一条「没记上」', async () => {
    __makeSessionForTest('t1', 'vm1')
    const p = handlers().requestPermission(persistCard('h3'), new AbortController().signal)
    await vi.waitFor(() => expect(registered.has('h3')).toBe(true))
    expect(shownCard('h3')?.persistRule).toBe('mcp__selena__prom_query')
    overflow = 1
    resolverOf('h3')({ behavior: 'allow-persist' })
    await expect(p).resolves.toEqual({ behavior: 'allow-persist' })
    const notice = broadcasts.map((b) => b.payload as AgentEvent).find((e) => e.kind === 'notice')
    expect(notice).toMatchObject({ kind: 'notice', runId: 't1', level: 'warn' })
    expect((notice as { text: string }).text).toContain('没记上')
  })

  it('persistRulesToWrite:显示的和要写的对不上、或者写出不带参数的 Bash → 一条不写', () => {
    expect(persistRulesToWrite({ tool: 'Bash', persistRule: 'Bash(curl*)' })).toEqual(['Bash(curl*)'])
    expect(persistRulesToWrite({ tool: 'mcp__x__y', persistRule: 'mcp__x__y' })).toEqual(['mcp__x__y'])
    expect(persistRulesToWrite({ tool: 'Bash', persistRule: 'Bash(a*)、Bash(b*)', persistRules: ['Bash(a*)', 'Bash(b*)'] })).toEqual([
      'Bash(a*)',
      'Bash(b*)'
    ])
    // 显示的只有一条,要写的却多一条 —— 用户没看见的那条不能写
    expect(persistRulesToWrite({ tool: 'Bash', persistRule: 'Bash(a*)', persistRules: ['Bash(a*)', 'Bash'] })).toEqual([])
    // 不带参数的 Bash = 以后所有命令
    expect(persistRulesToWrite({ tool: 'Bash', persistRule: 'Bash' })).toEqual([])
    expect(persistRulesToWrite({ tool: 'Bash', persistRule: 'Bash()' })).toEqual([])
    expect(persistRulesToWrite({ tool: 'Bash' })).toEqual([])
    expect(persistRulesToWrite({ tool: 'Bash', persistRule: 'Bash(a*)', persistRules: [] })).toEqual([])
  })
})

// 会话级「全放行」的放行点(设计文档)。本机 / VM 节点 / 宿主执行
// 三条路的权限卡都汇到这个 requestPermission,所以只在这一处放。
// 变异验证(已实跑核对):删掉放行点那一行 → 「开着:不弹卡」红;去掉 `request.tool !== 'ExitPlanMode'`
// → 「审方案照问」红;放行判断换成恒 true → 「别的标签」连同上面「本次运行始终允许」那组一起红。
describe('全放行开关的放行点', () => {
  const card = (requestId: string, extra: Partial<PermissionRequest> = {}): PermissionRequest =>
    ({ requestId, tool: 'Bash', title: '删目录', summary: 'rm -rf build', allowAlways: false, ...extra }) as PermissionRequest
  const ask = (requestId: string, extra: Partial<PermissionRequest> = {}): Promise<PermissionDecision> =>
    handlers().requestPermission(card(requestId, extra), new AbortController().signal)

  it('对照组:关着照弹卡', async () => {
    __makeSessionForTest('t1', 'vm1')
    const p = ask('aa0')
    await vi.waitFor(() => expect(registered.has('aa0'), '关着时卡该弹出来').toBe(true))
    resolverOf('aa0')({ behavior: 'deny' })
    await expect(p).resolves.toEqual({ behavior: 'deny' })
  })

  it('开着:不弹卡,直接给带 via 的 allow(审计靠 via 分档)', async () => {
    __makeSessionForTest('t1', 'vm1')
    setAllowAll('t1', true)
    broadcasts.length = 0
    await expect(ask('aa1')).resolves.toEqual({ behavior: 'allow', via: 'session-allow-all' })
    expect(registered.has('aa1')).toBe(false)
    expect(broadcasts.filter((b) => (b.payload as { requestId?: string }).requestId === 'aa1')).toHaveLength(0)
  })

  it('开着:审方案(ExitPlanMode)照问(D2)', async () => {
    __makeSessionForTest('t1', 'vm1')
    setAllowAll('t1', true)
    const p = ask('aa2', { tool: 'ExitPlanMode' })
    await vi.waitFor(() => expect(registered.has('aa2'), '审方案的卡该弹出来').toBe(true))
    resolverOf('aa2')({ behavior: 'deny' })
    await expect(p).resolves.toEqual({ behavior: 'deny' })
  })

  it('只认自己这个标签:t1 开着,t2 的卡照弹', async () => {
    setAllowAll('t1', true)
    __makeSessionForTest('t2', 'vm1')
    const p = ask('aa3')
    await vi.waitFor(() => expect(registered.has('aa3'), 't2 的卡该弹出来').toBe(true))
    resolverOf('aa3')({ behavior: 'allow' })
    await expect(p).resolves.toEqual({ behavior: 'allow' })
  })
})

// ── 智能标题:挂在 onEvent 包装层上,本机 / 远程同一份 ─────────────────────────────
//
// 2026-12-09 用户实测:远程项目(会话跑在节点上)的对话,桌面停在别的项目时永远拿不到标题 ——
// 轮询原来只写在本机 driver(agent.ts)里,远程 driver 一句 `title` 都不发。现在由 makeSession
// 包一层,认 driver 都会发的 `session` / `busy:false`。这组钉的是**接线**:远程 harness 建的会话
// 也会去问、问的是这段会话的 cwd、问到了经 broadcast 发 `title`;被换掉的会话不许再发。
// 轮询本身的档位/判据在 session-title-poll.test.ts。
// 2026-12-10:没窗口时手机新开的那段,`session` 事件没人往 `tabs[]` 写 —— main 自己得记下来。
describe('session 事件 ⇒ 交给 phone-tabs 记 sessionId', () => {
  beforeEach(() => {
    notedMeta.length = 0
  })

  it('★★ 带着 tabId 和 sessionId 交过去', async () => {
    __makeSessionForTest('tab-r-note', 'local')
    lastHandlers!.onEvent({ kind: 'session', runId: 'tab-r-note', sessionId: 's-note' } as AgentEvent)
    await vi.waitFor(() => expect(notedMeta).toEqual([{ id: 'tab-r-note', patch: { sessionId: 's-note' } }]))
  })

  it('别的事件不交;sessionId 空的不交', async () => {
    __makeSessionForTest('tab-r-note2', 'local')
    lastHandlers!.onEvent({ kind: 'busy', runId: 'tab-r-note2', busy: false } as AgentEvent)
    lastHandlers!.onEvent({ kind: 'session', runId: 'tab-r-note2', sessionId: '' } as AgentEvent)
    await new Promise((r) => setTimeout(r, 20))
    expect(notedMeta).toEqual([])
  })
})

describe('智能标题(远程 harness 也有)', () => {
  const titlesSent = (): unknown[] =>
    broadcasts.filter((b) => (b.payload as { kind?: string }).kind === 'title').map((b) => b.payload)

  beforeEach(() => {
    infoReads.length = 0
    infoSummary = '上下文丢失问题原因'
  })

  it('★★ 远程 harness 的会话:session 事件到了就去问,问到了发 title(runId = tabId)', async () => {
    vi.useFakeTimers()
    __makeSessionForTest('t-title-remote', 'vm1', { register: true })
    lastHandlers!.onEvent({ kind: 'session', runId: 't-title-remote', sessionId: 's-remote' } as AgentEvent)
    await vi.advanceTimersByTimeAsync(700)
    expect(infoReads).toEqual([{ cwd: '/tmp', sid: 's-remote', opts: { ifLive: true } }])
    expect(titlesSent()).toEqual([{ kind: 'title', runId: 't-title-remote', title: '上下文丢失问题原因' }])
  })

  it('本机 harness 走的是同一份(agent.ts 里不再有第二份)', async () => {
    vi.useFakeTimers()
    __makeSessionForTest('t-title-local', 'local', { register: true })
    lastHandlers!.onEvent({ kind: 'session', runId: 't-title-local', sessionId: 's-local' } as AgentEvent)
    await vi.advanceTimersByTimeAsync(700)
    expect(titlesSent()).toEqual([{ kind: 'title', runId: 't-title-local', title: '上下文丢失问题原因' }])
  })

  // 没窗口时这一帧没人接 —— 不交给 phone-tabs 记下来,手机列表 / 开窗后的标签条永远是第一句话。
  it('★★ 发 title 的同时交给 phone-tabs 记下来(没窗口时只有它记得住)', async () => {
    vi.useFakeTimers()
    notedMeta.length = 0
    __makeSessionForTest('t-title-note', 'local', { register: true })
    lastHandlers!.onEvent({ kind: 'session', runId: 't-title-note', sessionId: 's-n' } as AgentEvent)
    await vi.advanceTimersByTimeAsync(700)
    await vi.waitFor(() => expect(notedMeta).toContainEqual({ id: 't-title-note', patch: { title: '上下文丢失问题原因' } }))
  })

  it('★ 这段会话已经不在 sessions 表里(被拆掉 / tab 换了新会话)⇒ 不问也不发', async () => {
    vi.useFakeTimers()
    __makeSessionForTest('t-title-stale', 'vm1') // 没放进表 = 不是这个 tab 现在那一段
    lastHandlers!.onEvent({ kind: 'session', runId: 't-title-stale', sessionId: 's-stale' } as AgentEvent)
    await vi.advanceTimersByTimeAsync(200_000)
    expect(infoReads).toEqual([])
    expect(titlesSent()).toEqual([])
  })
})

describe('liveSessions —— 开着的对话各跑在哪个引擎上', () => {
  it('★ 按建的那一刻的引擎答;进程没了的、不在表里的不算', () => {
    ipcContext.sessions.clear()
    __makeSessionForTest('t-claude', 'local', { register: true })
    __makeSessionForTest('t-codex', 'codex-here', { register: true })
    __makeSessionForTest('t-dead', 'codex-here', { register: true }).isAlive = () => false
    __makeSessionForTest('t-gone', 'local')
    expect(ipcContext.liveSessions()).toEqual([
      { runId: 't-claude', runtime: 'claude-code' },
      { runId: 't-codex', runtime: 'codex' }
    ])
  })
})
