// Shared main-process IPC state + session lifecycle. This is the coupling core the
// per-domain handler groups (agent-ipc / preview-ipc / project-ipc) all reach through
// a single `ctx` object, so adding a handler to one domain never edits another.
//
// The maps are process-global singletons (one main process), bundled into `ipcContext`
// and injected into each register*Handlers(ctx). setPreview/clearPreview are called
// per-window from index.ts and operate on the SAME `previews` singleton the handlers see.

import { BrowserWindow, type BaseWindow, type WebContents } from 'electron'
import { broadcast, peerCount } from './fanout'
import { clearRunBusy, isRunBusy } from './run-busy'
import { clearBgWork } from './bg-work'
import { tickMs } from './test-clock'
import type { AgentSession } from './harness/driver'
import { driverForHarness, engineAccountModels, engineAccountProblem, engineDefaultModel } from './harness/registry'
import { harnessRecord, isRemoteHarness } from './harness-store'
import { needsBaseUrl } from '../shared/account'
import { LOCAL_CLAUDE_HARNESS_ID, type HarnessRuntime } from '../shared/harness'
import { modeForEngine } from '../shared/engines'
import { settleResume, startedByOtherLogin } from './resume-owner'
import { OWNER_BLOCKED_TEXT } from './agent-helpers'
import { cachedShellEnv } from './shell-env'
import { dropPending, registerPending, type PromptKind } from './pending'
import { allowViaSwitch, isAllowAll } from './session-allow-all'
import { __resetAlwaysAllowedForTest, alwaysAllowedFor } from './always-allowed'
import { isIntegrationWriteTool } from './integrations/registry'
import { noteRateLimited } from './limit-resume'
import { isTitlePinned } from './tab-title-pin'
import { createTitlePoller } from './session-title-poll'
import { createSessionAutoTagger } from './session-autotag'
import { classifySession } from './classify'
import { getPresetTags } from './store'
import { sessionTags, setSessionTags } from './session-tags'
import { noteEngineCommands } from './commands-cache'
// ⚠️ 静态 import,别改成 `require('./model-config')` —— 主进程是 CJS bundle 而 rollup **不解析
// require()**,那句话会原样留在产物里指向一个不存在的文件(2026-08-26 的主对话闪退就是它,
// 见 设计文档)。electron.vite.config.ts 的 noDanglingRequires 现在会拦,但别再试。
import { addAgentAllowRules, agentAllowOverflow, getAgentPermissions, getModelConfig, nodeForProject, resolveModel, resolvedFor } from './model-config'
import { onAgentPermissionsChanged } from './agent-perm-events'
import { latestUsage } from './usage-latest'
import { spawnSuggestGate } from '../shared/prompt-suggest-gate'
import { matchesAnyToolRule, type GatePerms } from './permission-core'
import { watchStuck } from './push-stuck'
import { dismissBanner } from './notify'
import { promptBannerKey } from '../shared/prompt-banner'
import type { PreviewRegistry } from './preview'
import type { ButlerViewManager } from './butler-view'
import { MAX_PERM_RULES, type PermissionRules } from '../shared/perm-rules'
import { accountRecord, getAccountToken } from './account-store'
import { maybeRefreshGatewayUsageOnTurnEnd } from './account-ipc'
import { buildMcpServersForWire, buildSkillsForWire } from './mcp'
import { userAgentsForOptions } from './user-agents'
import { listUserHooks } from './user-hooks'
import { listUserCommands } from './user-commands'
import { toolPolicyForOptions } from './tool-policy'
import type {
  AgentAnswer,
  AgentEffort,
  AgentEvent,
  AgentMode,
  AgentQuestion,
  PermissionDecision,
  PermissionRequest,
  SudoAskpassRequest
} from '../shared/agent'
import type { LiveSession } from '../shared/api/agent'
import { CH } from '../shared/api/channels'
import { secretVault } from './secret-vault-store'

// The parked-prompt registry lives in ./pending — it owns WHO may answer each prompt,
// and it's kept electron-free so that check is unit-testable without mocks.

// Live streaming sessions, keyed by `${webContentsId}:${tabId}` — many tabs
// (conversations) per window, each its own session. Events carry `runId` === tabId
// so the renderer routes them to the right tab.
const sessions = new Map<string, AgentSession>()
// sessionKey → the project the session's (frozen) cwd came from. A sideband map because
// the session key carries no project — so without this main cannot answer "which sessions
// belong to the project being removed?".
const sessionProjects = new Map<string, string>()
/**
 * sessionKey → **建这段会话那一刻**解析出的账号 id(§2.3 项目 → 节点 → 全局那条链的结果)。
 *
 * 又一张旁路表,理由和 `sessionProjects` 一样:账号跟着 env 在 `createSession` 那一刻烧进子进程,
 * 之后**没有热切换机制**(model-config.ts 头注),所以"这段会话在烧谁的额度"这件事在会话对象上
 * 是查不到的。`runTurn` 要靠它判断「用户选的这个模型是不是另一个账号的」(2026-09-10),
 * 渲染层要靠 `session` 事件上那枚同源的章画 chip。
 */
const sessionAccounts = new Map<string, string>()
const teardownRegistered = new Set<number>()

/** 测试用。表本身在 always-allowed.ts(本机远程一张,§4.4 第 7 步),这里留个旧名字给现有测试。 */
export function __resetRemoteAlwaysAllowedForTest(): void {
  __resetAlwaysAllowedForTest()
}

/**
 * 卡上「永久允许」要写进设置的规则。显示的那一行(`persistRule`)和要写的那几条
 * (`persistRules`)对不上就**一条也不写** —— 用户批的是他看见的那一行。Bash 的规则必须带参数
 * 限定:不带参数的 `Bash` 等于放行以后所有命令,任何一张卡都不该一键写出它。
 */
export function persistRulesToWrite(request: Pick<PermissionRequest, 'tool' | 'persistRule' | 'persistRules'>): string[] {
  const shown = request.persistRule
  if (!shown) return []
  const rules = request.persistRules ?? [shown]
  if (!Array.isArray(rules) || rules.length === 0) return []
  if (request.persistRules && rules.join('、') !== shown) return []
  if (request.tool === 'Bash' && !rules.every((r) => typeof r === 'string' && /^Bash\(.+\)$/.test(r))) return []
  return rules
}

/**
 * 「额外放行」放不下这张卡要写的规则时,把「永久允许」从卡上摘掉,换成一句说明。
 *
 * 为什么在控制面判、不在 describeToolCall 里:名单在 mac 的设置里,节点那侧根本读不到;而本机 /
 * 节点 / 宿主执行三条路的卡都汇到 requestPermission,只放这一处就全覆盖(手机拿到的也是摘过的卡)。
 * 名单上限见 MAX_PERM_RULES —— 满了还照给按钮的话,点了会被 coerce 静默截掉(2026-12-18 实测)。
 */
export function withPersistRoom(request: PermissionRequest): PermissionRequest {
  const rules = persistRulesToWrite(request)
  if (rules.length === 0 || agentAllowOverflow(rules) === 0) return request
  const { persistRule: _r, persistRules: _rs, ...rest } = request
  return {
    ...rest,
    persistBlocked: `没有「此类永久免问」:设置 → 模型 → 额外放行的工具 已经存满 ${MAX_PERM_RULES} 条,记不进新的。删掉几条不用的,下次就会有。`
  }
}

// One preview registry per window (holds N native views), keyed by the host
// webContents id (set from index.ts via setPreview).
const previews = new Map<number, PreviewRegistry>()

/**
 * 一个窗口最多一个秘书 view,懒创建(见 butler-view.ts 文件头)。这里额外存一份 `win`
 * 引用——`ButlerViewManager.attach()` 要拿到 `BaseWindow` 才能建 view,而第一次收到
 * `butler-view:sync` 之前 manager 自己还没有 host 可用(那正是 `attach()` 的入参)。
 */
const butlerViews = new Map<number, { manager: ButlerViewManager; win: BaseWindow }>()

// ⚠️ 这里原先有 `devServers` / `devTargets`(每窗口 × 每项目一个 DevServerManager)以及
//    `devKey` / `devKeysForSender`。**2026-08-18(I4)全删了** —— 主进程不再自己 spawn
//    dev server:那条路和「项目工具条」上的 dev 命令抢同一个端口。现在服务跑在 pty 里
//    (terminal.ts),地址由 main/dev-url.ts 嗅出来走 `run:url`。

export function setPreview(webContentsId: number, registry: PreviewRegistry): void {
  previews.set(webContentsId, registry)
}
export function clearPreview(webContentsId: number): void {
  previews.delete(webContentsId)
}

export function setButlerView(webContentsId: number, manager: ButlerViewManager, win: BaseWindow): void {
  butlerViews.set(webContentsId, { manager, win })
}
export function clearButlerView(webContentsId: number): void {
  butlerViews.get(webContentsId)?.manager.destroy()
  butlerViews.delete(webContentsId)
}

/**
 * 让**所有活着的主对话会话**重读技能目录(P1(c),设计文档 §3.P1)——用户在
 * 设置页新建/改写/删除/导入了自己的一份技能之后调,和 butler-ipc.ts 的 `reloadButlerSkills`
 * 是同一个诉求的另一半:那条只管秘书,这条管全部主对话标签页(不分项目——技能是全局资源)。
 *
 * `reloadSkills` 是 `AgentSession` 上的**可选**方法(见 harness/driver.ts 那段注释:目前只有
 * 本机引擎实现,远程/colima 会话调了也不出错但不会真的生效),`?.()` 天然跳过没实现的那些。
 * fire-and-forget:调用方(mcp-ipc.ts)不该因为某个标签页的重载卡住/失败就拖慢那一次
 * IPC 返回——重载失败的后果只是"这个标签页要等下一次开新会话才看得见",不是数据错误。
 */
export function reloadAllSessionsSkills(): void {
  for (const session of sessions.values()) void session.reloadSkills?.()
}

/**
 * 一段对话的键。
 *
 * ⚠️ 以前是 `${webContentsId}:${tabId}` —— **会话属于某个窗口**。那有三个后果,前两个在只有
 * 一块屏时就已经不对:①窗口一关(macOS 上很常见)所有 SDK 子进程被杀,而这台机器上本来
 * 只有一份 `tabs[]`、会话本来就是全局的;②开第二个窗口会给同一个 tab 起**第二段**会话,
 * 两个子进程 resume 同一个 sessionId、往同一个 JSONL 里写 —— 那不是"两个窗口看同一段对话",
 * 是共用文件名的分叉;③手机接进来时无窗口可挂。
 *
 * 现在是 `local:<tabId>`:**这台机器**只有一份对话,谁在看是另一回事(见 fanout)。
 * 前缀留着不是装饰 —— 它标出"归属者"这个维度还在,将来真要分租户时改这一处即可。
 */
function sessionKey(tabId: string): string {
  return `local:${tabId}`
}

/**
 * 渲染层不在时替它记下 sessionId / 智能标题(见 phone-tabs 的 `noteRemoteTabMeta`)。
 * 惰性 import:phone-tabs 牵着 projects 那一串,不该压到这一层的加载期上。
 */
function noteMeta(tabId: string, patch: { sessionId?: string; title?: string }): void {
  void import('./phone-tabs').then((m) => m.noteRemoteTabMeta(tabId, patch)).catch(() => undefined)
}

/**
 * 把一张卡投给**每一块屏**(所有窗口 + 所有已连的手机),停在那儿等人答。
 *
 * 四条设计,都不是随手定的:
 *
 * ① **投给所有人、谁先答谁算。** 以前只投给发起那一轮的窗口 —— 手机上看不到卡,而 agent
 *    就卡在那儿;两个窗口时也只有一个能答。现在 audience 是 `'everyone'`,门槛没降
 *    (本地只有我们的渲染层能发 IPC,远程要有效令牌),变的是投给了几个人。
 *
 * ② **一张卡会一直等,不会自己超时。** 设计文档 记着的那条:后台项目的 agent 一弹权限卡
 *    就永久停摆且界面零信号。现在没人在听就每隔一会儿看一眼,谁上线了就补投给他。
 *
 *    ⚠️ 这里原本有个十分钟的期限,到点自动按拒绝处理 —— **2026-08-10 按用户要求去掉了**。
 *    理由是那个期限只会在一种情形下真的触发:关窗那会儿手机还连着(所以 `shouldReapSessions`
 *    没回收会话)、手机之后掉线、然后 agent 弹了卡 —— 也就是「我出门在外,手机进了地铁」。
 *    而那恰恰是最不该丢掉这一轮的时候:等你出了地铁点开就能答,自动拒掉却要重跑一整轮。
 *    (另外两种情形本来就与这个期限无关:有屏在听 ⇒ 压根不起这个定时器;窗口全关且没手机
 *     ⇒ 会话被 `reapSessionsIfNobodyWatching` 当场拆掉,走的是 abort 那条路。)
 *
 *    所以现在**唯一**能让一张卡不等人答就结束的,是 `signal` 中断(点「停一下」、或那段会话
 *    被拆掉)。代价说清楚:一段对话可以无限期停在一张卡上 —— 而④就是为了让你知道它停着。
 *
 * ③ **答掉之后广播一条「已解决」。** 别的屏幕上那张卡要自己撤掉 —— 不撤的话第二个人去点,
 *    收到的是静默无效,卡永远挂在那儿(这是修之前就有的毛病)。
 *
 * ④ **他不在电脑前的话,让手机响一下**(见 {@link watchStuck})。②给的是"卡不会丢",但那
 *    只在他终于走回来时才兑现;卡住的这段时间他**什么信号都没有**。所以这里是整个仓库里
 *    唯一会自己发起推送的地方 —— 打扰与否的全部判据在 push-stuck.ts,不在这儿。
 */
/** 没人在听时,多久看一眼有没有屏幕上线。**它只管补投,不再是任何期限。** */
const PARK_POLL_MS = 2000

/** 测试用 —— park 是私有的,但「一张卡只经 broadcast 投一次」这条只能从这儿证明。 */
export function __parkForTest<T>(
  channel: string,
  kind: PromptKind,
  requestId: string,
  payload: unknown,
  signal: AbortSignal,
  failClosed: T
): Promise<T> {
  return park(channel, kind, requestId, payload, signal, failClosed)
}

/** 测试用:建一段会话,让测试从 driver 桩里拿到真正的 requestPermission(远程缓存 / 永久允许落盘)。 */
export function __makeSessionForTest(
  tabId: string,
  harnessId: string,
  opts?: { register?: boolean; mode?: AgentMode; resume?: string; general?: boolean; fast?: boolean; projectId?: string; perm?: PermissionRules }
): AgentSession {
  const layer = opts?.perm && { perm: opts.perm }
  const s = makeSession(tabId, '/tmp', undefined, 'high', false, opts?.mode, opts?.resume, opts?.general === true, opts?.projectId ?? 'p', harnessId, layer, opts?.fast)
  // `register`:像 runTurn 那样放进 `sessions` 表(标题轮询只认表里那一个对象)。
  if (opts?.register) sessions.set(sessionKey(tabId), s)
  return s
}

function park<T>(
  channel: string,
  kind: PromptKind,
  requestId: string,
  payload: unknown,
  signal: AbortSignal,
  /** 中断时给的答案(点「停一下」/会话被拆)。**这是唯一不经人手就结束一张卡的路。** */
  failClosed: T
): Promise<T> {
  if (signal.aborted) return Promise.resolve(failClosed)

  return new Promise<T>((resolve) => {
    let poll: NodeJS.Timeout | null = null

    // ④ **他不在电脑前的话,手机响一下。** 起哨的位置刻意在 `deliver()` 之前、而且不看它的
    //    结果:"一块屏都没有"恰恰是最该推的一种(设计文档 那条「后台项目弹卡永久停摆」),
    //    而手机连上来时 livePrompts() 会把这张卡补投过去 —— 点开通知就能看到它。
    //    要不要真推、什么时候推,全部判据在 push-stuck.ts。
    const unwatch = watchStuck(kind, payload)

    // Single-settle is enforced by ./pending: every path that settles first removes the
    // entry, and dropPending() reports whether it won the race.
    const finish = (value: T): void => {
      signal.removeEventListener('abort', onAbort)
      if (poll) clearInterval(poll)
      // ★ 撤哨挂在这儿是**故意的**:finish 是所有结局(答了 / 中断了)的唯一汇合处。
      //   挂到某一条具体的路上,漏掉的那条就会留一个"卡早就没了还在往手机推"的哨。
      unwatch()
      // UX-1:失焦时渲染层为这张卡叫过一张系统横幅(App.tsx 的 announcePrompt)。撤它的主路在
      // 渲染层收到 promptResolved 时;这里是**兜底**,同一个理由挂在 finish:窗口全关了
      // (macOS 上应用还活着)、卡在手机上答掉 —— 广播没有渲染层接,只有这里还在。幂等,
      // 没叫过 / 渲染层已经撤过都是空转。
      dismissBanner(promptBannerKey(requestId))
      resolve(value)
    }
    const onAbort = (): void => {
      // 中断一轮时若有卡开着:main 侧作废,**并且告诉每块屏把它撤掉** —— 不广播的话
      // 渲染层会留一张点了没反应的僵尸卡(这是修之前就有的毛病)。
      if (dropPending(requestId)) {
        broadcast(CH.agent.promptResolved, { requestId, by: 'aborted' })
        finish(failClosed)
      }
    }

    registerPending(
      requestId,
      kind,
      'everyone',
      (value) => {
        // `behavior`(仅 kind==='perm' 时有):桌面的方案确认(`tab.plan`)不是靠这条广播摘掉
        // 一张卡那么简单——它要知道「批准了」还是「要求调整」才能把 `plan.decided` 置对、把
        // 档位带去 `edit`(App.tsx 的 offResolved)。只报 `by:'answered'` 分不出这两者,
        // 2026-10-15 复现:iOS 批准的方案,电脑那边因为读不到 behavior 一直停在「等你确认」。
        const behavior = kind === 'perm' ? (value as PermissionDecision | undefined)?.behavior : undefined
        broadcast(CH.agent.promptResolved, { requestId, by: 'answered', ...(behavior ? { behavior } : {}) })
        finish(value as T)
      },
      // 记下这张卡长什么样 —— 后来上线的屏幕(比如刚连上的手机)要补投给它。
      { channel, payload }
    )
    signal.addEventListener('abort', onAbort, { once: true })

    const deliver = (): boolean => {
      // 有没有人在听:窗口 + 手机。谁都没有就先不投,靠下面的轮询等人上线再补。
      const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
      if (wins.length + peerCount() === 0) return false
      // ⚠️ **只走 broadcast 这一条扇出**(它自己会发给所有窗口 + 所有 peer,见 fanout.ts)。
      //    此前这里先手动给每个窗口 send 一遍、手机连着时又调 broadcast 再发一遍 ——
      //    桌面每张卡收到两份,而渲染层对 perms/asks 是无条件 append,屏幕上就出两张
      //    一样的卡(手机端 prompt-sheet 有 requestId 去重,桌面没有)。2026-09-05 修。
      broadcast(channel, payload)
      return true
    }

    if (!deliver()) {
      // ② 没人在听 —— 停在这儿等人来,**没有期限**(见文件上方那条 ⚠️)。等到谁上线就补投,
      //    然后这个轮询自己收工;在那之前它会一直跳,而两次 sync 调用的开销可以忽略。
      poll = setInterval(() => {
        if (deliver() && poll) {
          clearInterval(poll)
          poll = null
        }
      }, tickMs(PARK_POLL_MS, 500))
    }
  })
}

// ── 名单改了 → 推给活着的会话 ─────────────────────────────────────────────────

let permSyncArmed = false

/**
 * 每段会话**此刻**该用的名单:全局 ⊕ 节点 ⊕ 项目 ⊕ 会话,现算。开会话、名单变了往 VM 推、弹卡前复判
 * 三处都问它 —— 各算各的就会漏层:推的那处以前只推全局一层,把另外几层的「永不允许」冲掉了。
 */
const sessionPerms = new WeakMap<AgentSession, () => GatePerms>()

/** 每段会话开在哪个引擎上。建的时候定死:项目之后换引擎,开着的这段不跟着换。 */
const sessionEngines = new WeakMap<AgentSession, HarnessRuntime>()

/** 此刻活着的会话各跑在哪个引擎上(`agent:live-sessions`)。 */
function liveSessions(): LiveSession[] {
  return [...sessions].flatMap(([key, session]) => {
    const runtime = session.isAlive?.() !== false && sessionEngines.get(session)
    return runtime ? [{ runId: key.replace(/^local:/, ''), runtime }] : []
  })
}

/**
 * 挂上「工具名单变了」的订阅,给每一段活会话重算它自己的名单再推过去。**第一次建会话时才挂**:会话表
 * 在本模块里,在这儿挂就没有「忘了接线」的失效点,而第一段会话建起来之前也没有会话可推。
 *
 * `setPermissions` 是**可选**方法:本机会话没有它(每次工具调用现读名单),这一圈对本机是空转。
 */
function armPermissionSync(): void {
  if (permSyncArmed) return
  permSyncArmed = true
  onAgentPermissionsChanged(() => {
    for (const session of sessions.values()) {
      const perms = session.setPermissions && sessionPerms.get(session)
      if (!perms) continue
      try {
        // 一次 wire 往返(会话已死会 reject)。推失败只记一行:名单在 mac 上已经落盘了,下一段会话照
        // 新名单开;拿它去中断用户正在跑的活是更坏的选择。
        void Promise.resolve(session.setPermissions?.(perms())).catch((err) =>
          console.warn('[ipc-context] 名单推给会话失败:', err)
        )
      } catch (err) {
        console.warn('[ipc-context] 名单推给会话抛了:', err)
      }
    }
  })
}

/**
 * Build a fresh streaming session; `tabId` is the routing runId.
 *
 * ⚠️ **不收 `sender`。** 事件走扇出,权限卡也投给每一块屏(见 park)—— 会话是这台机器的,
 * 不挂在任何一个窗口上。这也就是为什么手机能开一段**新**对话:卡它也收得到。
 *
 * ⚠️ **不再直接 `createSession`,改成「取 harness 的 driver 再建会话」**(§5.1 #2:控制面只认
 * `HarnessDriver`,Claude-SDK 类型一律不许漏过 driver 边界)。`harnessId` 缺省 = `'local'` ——
 * 落到 ClaudeCodeDriver → 原样转调今天的 `createSession`,行为**逐字节等价**。真正把 harnessId
 * 从项目/runTurn 一路传下来是 H3 的事;这里先把接缝备好、且已经在主路径上(不是死代码)。
 */
function makeSession(
  tabId: string,
  cwd: string,
  model: string | undefined,
  effort: AgentEffort,
  ultracode: boolean,
  mode: AgentMode | undefined,
  resume: string | undefined,
  generalMode: boolean,
  projectId: string,
  harnessId: string = LOCAL_CLAUDE_HARNESS_ID,
  /**
   * 会话层覆盖(§6.5.7)——`PersistedTab.layer`,渲染层随「建这段会话的第一句话」一起带过来
   * (只在这里读一次:后续的 MCP 热切换走专门的 `agent:set-mcp`,不会再重建会话)。
   */
  sessLayer?: { mcp?: Record<string, boolean>; perm?: PermissionRules },
  /** Fast 档(见 `SessionConfig.fast`)。 */
  fast?: boolean
): AgentSession {
  armPermissionSync()
  // 账号和压缩窗口(§2.3)在起进程那一刻就定死,**只算一次**;名单会中途变,每次现算。
  const resolved = resolvedFor({ projectId, harnessId })
  const currentPerms = (): GatePerms => getAgentPermissions({ projectId, harnessId, sessPerm: sessLayer?.perm })
  const isRemote = isRemoteHarness(harnessId)
  // 这台引擎的运行时。记录缺席(被删了 / 内建 local 还没落盘)按 Claude Code 算,和 `isRemoteHarness`
  // 对未知 id 答「本机」是同一条安全网。
  const runtime: HarnessRuntime = harnessRecord(harnessId)?.runtime ?? 'claude-code'
  // 本机的引擎自己会报账号缺什么;远程的节点看不出「该有账号却没带过来」,所以在这儿拦。
  // 抛出去的这句由 runTurn 说给人听,会话不建。
  const accountProblem = isRemote ? engineAccountProblem(runtime, resolved.accountId) : null
  if (accountProblem) throw new Error(accountProblem)
  // 这段会话从此刻起就绑在这个账号上了(下面的 env / 事件盖章 / runTurn 的改绑判断共用同一次
  // 解析结果 —— 各算一遍就会有"env 用了 A、界面说是 B"这种谁也发现不了的分家)。
  sessionAccounts.set(sessionKey(tabId), resolved.accountId)
  // P4(§3/§8):账号令牌 + MCP 定义这两样**只有远程 driver 读**(本机走 sdkEnvOptions()/
  // buildMcpServers() 现查,见下面两个字段各自的文档)。本机会话不需要它们,所以只在
  // 目标不是内建本机引擎时才算——两样都要解密,给每一次**本机**开会话都白算一遍纯粹是浪费
  // (本机 tab 远比远程 tab 常见),不是安全考量(算出来的东西反正也没人读)。
  //
  // 判据是这台引擎的 **location**,不是「id 是不是内建那台」:本机也可能跑别的运行时(Codex /
  // Cursor 走本机 CLI,设计文档 §3.2 A)。拿 id 判,
  // 本机的 Codex 会被当成远程 —— 白解一遍令牌、把 MCP / 技能打包成过 wire 的形状,还会让下面
  // 那张远程「本次运行始终允许」表替一台本机引擎记账。未知 id(记录被删了)按本机算,和
  // `harnessForProject` / `engineRecord` 那条「缺席一律当本机」的安全网同向。
  // 模式按引擎收窄(R2,§4.4):Claude 四个全有,原样;别的引擎没有 `auto`,降到 `edit`。
  // 降了要说出来 —— 输入框上显示的是会话事件回来之后的模式,不能悄悄换。
  const sessMode = mode && modeForEngine(runtime, mode)
  // 续接的会话**不是这个引擎写的**(项目改绑过引擎,标签页里存的还是旧引擎的会话 id):别把它交给
  // 这个引擎去续 —— Claude 拿到一个 Codex 的 thread id 只会报「找不到会话」,反过来更糟。开新会话并说明。
  // 远程的记录在 VM 上,由节点用同一个函数判(node/headless-driver.ts)。
  const sessResume = isRemote
    ? resume
    : settleResume({ cwd, runId: tabId, resume }, runtime, cachedShellEnv() ?? process.env, (ev) => broadcast(CH.agent.event, ev))
  // 旧对话是别的账号开的、设置里又没放行:不续、也不悄悄换成新对话,把原因说给人听(同上,runTurn 接住)。
  // 只管本机的订阅账号:换到网关不拦(历史发去的是他自己配的服务),VM 上的登录由那边管。
  if (!isRemote && runtime === 'claude-code' && sessResume && !accountRecord(resolved.accountId)?.baseUrl && !getModelConfig().crossAccountResume && startedByOtherLogin(cwd, sessResume))
    throw new Error(OWNER_BLOCKED_TEXT)
  const account = isRemote ? accountRecord(resolved.accountId) : undefined
  const accountModels = account ? engineAccountModels(runtime, account) : null
  const gatewayAccount =
    account?.kind === 'gateway' && (account.baseUrl || !needsBaseUrl(account.protocol))
      ? { baseUrl: account.baseUrl ?? '', token: getAccountToken(account.id), ...(accountModels ? { models: accountModels } : {}) }
      : undefined
  const mcpServers = isRemote ? buildMcpServersForWire({ projectId }, sessLayer?.mcp ?? {}) : undefined
  // P0′(设计文档 §3.P0′):技能内容只有远程会话需要——本机 driver 直接指
  // 真实目录(`sessionPlugins()`)。和上面 mcpServers 同一个理由不在本机分支算:每建一次
  // **本机**会话都白读一遍 skills-plugin/learned-skills 的文件纯属浪费,本机 tab 远比远程 tab 常见。
  // 带 projectId:项目层关掉的技能整个目录都不读,不上 wire(见 buildSkillsForWire 文档——
  // 远程没有 Options.skills 那条热过滤路径,省 token 只能靠"内容压根没传上去")。
  const skills = isRemote ? buildSkillsForWire({ projectId }) : undefined
  // P3(设计文档 §3.P3):子代理/hook/工具白名单三样都只有远程会话需要 ——
  // 本机走各自的 `xxxForOptions()`/`listUserHooks()` 现查(agent.ts)。同上面 skills 的理由,
  // 只在远程分支才算,不给每次**本机**开会话都白读一遍这几个 userData 文件。
  const agents = isRemote ? userAgentsForOptions() : undefined
  const userHooks = isRemote ? listUserHooks() : undefined
  const toolPolicy = isRemote ? toolPolicyForOptions() : undefined
  // Claude 那条把斜杠命令打成 plugin 混在 skills 里过 wire,别的引擎不认 plugin,单独带一份。
  const commands =
    isRemote && runtime !== 'claude-code' ? listUserCommands().map(({ slug, description, body }) => ({ slug, description, body })) : undefined
  // ⚠️ 2026-08-31 用户实测抓到的真 400(P4 遗留缺口):VM 读不到 mac 这边「对话」槽位配的
  // 模型名——headless-query-driver.ts 那句"model 缺省就交给 SDK 账户默认"在网关账号下是
  // 灾难:CLI 自己的默认解析出来的是 Claude 官方 id(比如 claude-opus-5),原样发给网关,
  // 网关的命名空间里压根没有这个名字,`API Error: 400 … Invalid model name passed in
  // model=claude-opus-5` 百分百复现。本机会话不撞这个问题是因为 agent.ts 自己在**本机**
  // 做了 `model || modelFor(...)` 这个回退(建 session 时现读);远程会话必须在这儿
  // ——唯一读得到 mac 侧账号配置的地方——补上同一个回退,解出来的具体模型名才跟着过 wire。
  // 只在**没有显式覆盖**时才补(和 agent.ts 那句 `model || modelFor(...)` 同一个优先级),
  // `account` 已经是上面算过的同一次 `resolved`,不再重新解析一遍账号链。
  // 非 Claude 引擎同一个坑(网关账号不传模型 → 引擎自己的默认名 → 网关 400),本机远程都由引擎描述表答
  // (按这个项目在那台节点上实际用的账号;协议对不上的账号解析时已经跳过)。
  const record = !model && runtime !== 'claude-code' ? harnessRecord(harnessId) : undefined
  const engineDefault = record ? engineDefaultModel(nodeForProject(record, projectId)) : undefined
  const effectiveModel = isRemote && !model && account && runtime === 'claude-code' ? resolveModel(account, 'main') : (engineDefault ?? model)
  // 输入框灰字的额度闸(shared/prompt-suggest-gate.ts):按**此刻**的用量和设置里那条线定下这段
  // 进程开不开灰字。env 只在起进程时读一次、运行时暂停在当前 CLI 上不生效,所以只能在这儿定;
  // 同一个值盖到 `session` 事件上,渲染层据此说「这段对话起来时就关了」。
  const suggestGate = spawnSuggestGate(latestUsage(), getModelConfig().suggestPauseAt)
  // 智能标题轮询 —— **挂在这儿而不是哪个 driver 里**,本机和远程同一份(理由见 session-title-poll.ts 头注:
  // 原来只有 agent.ts 跑它,远程项目的对话在桌面停在别的项目时永远拿不到标题)。
  // `isCurrent`:只认 runTurn 放进 `sessions` 表的**这一个**对象 —— 被拆掉 / 同一个 tab 换了新会话之后,
  // 旧那串问到的标题不许落到新对话头上。`session-repo` 惰性 import:它和这一层之间有加载期的环。
  // `self` 在下面才赋值:`isCurrent` 只在轮询的定时器回调里调,那时 createSession 早已返回。
  const key = sessionKey(tabId)
  const titles = createTitlePoller({
    read: async (sid) => (await import('./session-repo')).sessionInfoAt(cwd, sid, { ifLive: true }),
    emit: (title) => {
      if (isTitlePinned(tabId)) return
      broadcast(CH.agent.event, { kind: 'title', runId: tabId, title } satisfies AgentEvent)
      // 没窗口时这一帧没人接 —— 不记的话手机列表 / 开窗后的标签条永远停在第一句话上。
      noteMeta(tabId, { title })
    },
    isCurrent: () => sessions.get(key) === self
  })
  // 日常工作台自动打标签 —— 同上,挂在这层而不是 agent.ts 里,Codex / 远程的对话也有(评审 2-1,
  // 理由见 session-autotag.ts 头注)。用户那句在下面包 send 时喂。
  const autotag = generalMode
    ? createSessionAutoTagger({
        classify: classifySession,
        presetTags: getPresetTags,
        existingTags: (sid) => sessionTags()[sid],
        setTags: setSessionTags
      })
    : null
  const self: AgentSession = driverForHarness(harnessId).createSession(
    {
      cwd,
      runId: tabId,
      ...(isRemote ? { runtime } : {}),
      model: effectiveModel,
      effort,
      ultracode,
      fast,
      mode: sessMode,
      resume: sessResume,
      generalMode,
      projectId,
      gatewayAccount,
      mcpServers,
      // A+B(2026-09-03):清单和内容分开走 —— `skills` 是「哪个文件是哪个 sha」,`skillBlobs`
      // 是 sha→base64 的内容。remote-client 只把这条连接上**还没送过**的那几块切成
      // `skills-blobs` 帧发出去,`create` 里那份清单里剩的就只有几十 KB。
      skills: skills?.plugins,
      skillBlobs: skills?.blobs,
      agents,
      commands,
      userHooks,
      toolPolicy,
      // 「设置 → 模型 → 主对话的工具权限」那两份名单,**每种 harness 都要拿到**。本机那条
      // 其实不看这个字段(agent.ts 自己现读 getAgentPermissions,天然最新);远程那条只能靠它 ——
      // VM 里读不到任何 mac 设置,不填就等于「这台引擎上没有 deny 名单」(违反
      // 设计文档 §5.1 那条「权限管道在每个能支持它的 harness 上都必须在」)。
      // 之后的改动靠 armPermissionSync 推。设置文件读不出来时那句说明(`unreadable`)也在里头跟着
      // 过 wire,远程节点同样 fail-closed(0-5)。
      permissions: currentPerms(),
      // 本机 driver 单独要**原始**的会话层放行名单(不是上面合过的快照):它每次工具调用都
      // 现读 getAgentPermissions() 以保持全局/节点/项目三层热生效,只有这一层是从这儿传一次
      // 静态值(§6.5.7:会话层本来就没有再热改的入口)。远程 driver 不用这个字段。
      sessPerm: sessLayer?.perm,
      // 会话层的 MCP 覆盖(§6.5.7)。只有本机 driver 使用,建 mcpServers 时按它覆盖全局 enabled。
      mcpOverrides: sessLayer?.mcp,
      // 「设置 → 模型 → 上下文压缩」那个滑杆。和上面那份名单同一个理由过 wire:它在
      // mac 上的实现是一行 env,而 env 到不了 VM(见 SessionConfig.compactWindow 上的 ⚠️)。
      //
      // 本机那条**不看**这个字段(agent.ts 自己走 sdkEnvOptions,每次开会话现读)—— 填了也是空转,
      // 但填着比"按 harness 分叉"好:少一个"这台引擎为什么没跟上"的失效点。
      compactWindow: resolved.compactWindow,
      // 两条 driver 都读(本机 agent.ts、远程 headless-query-driver.ts 各自翻成 env)。
      suggestGate
    },
    {
      onEvent: (event: AgentEvent): void => {
        // 撞额度的结构化信号:主进程内部消费(停车 → 到点续跑),不上任何屏幕 —— 给人看的那句话
        // 是同一帧上的 notice。`busy` 取**这一刻**:还在跑一轮才算"有活被打断"。
        //
        // ⚠️ 电平必须扛得住一轮中间的 `busy:false`:自动压缩收尾就发一条(reason:'compact'),
        // 而上下文快满正是撞额度的高发时刻 —— 压缩完几秒就撞墙是常态。run-busy 不认 compact 那下
        // false,还会被正在产出的事件自愈(见 run-busy.ts);照单全收 busy 事件的电平在这儿必漏。
        //
        // `cutTurn` 的那条不查电平:它是"一轮被额度掐断"那条占位消息补发的,本身就是在跑的证据;
        // 而后台任务把她叫醒的那一轮不走 runTurn,电平上可能根本没有 `busy:true`(2026-12-11 实测)。
        if (event.kind === 'rate-limited') {
          noteRateLimited(tabId, event.window, event.resetsAt, event.cutTurn === true || isRunBusy(tabId))
          return
        }
        // `session` 事件顺手盖上账号章 —— 渲染层的 chip / 模型单子要按"这段会话绑的账号"钉住,
        // 而它自己只算得出"这个项目现在配的是谁"(见 AgentEvent 的 `accountId` 文档)。盖在这里
        // 而不是 agent.ts 里:那边是纯翻译层,不认识账号解析链;这儿的 `resolved` 又正好是同一次。
        broadcast(
          CH.agent.event,
          event.kind === 'session' ? { ...event, accountId: resolved.accountId, suggestGate, runtime } : event
        )
        titles.onEvent(event)
        autotag?.onEvent(event)
        // 斜杠命令的冷启动兜底(commands-cache 头注)。以前本机 Claude 在 agent.ts、远程在 remote-client
        // 各记一份,Codex 谁都不记;挪到这一层按引擎 id 记 —— 读的那头(agent-ipc 的 commandsCache)本来
        // 就按 harnessId 取,本机 Claude 的 id 就是 'local'(= 原来的 LOCAL_ENGINE_KEY,冷启动那份不丢)。
        if (event.kind === 'commands') noteEngineCommands(harnessId, event.commands)
        // 没窗口时这个事件没人接,不记的话会话一被回收,这段对话就接不回上文了(见 phone-tabs 的 noteRemoteTabMeta)。
        if (event.kind === 'session' && event.sessionId) noteMeta(tabId, { sessionId: event.sessionId })
        // §10 第 1 条(2026-08-31 拍板):一段会话真正结束,顺手(节流地)刷一次这个账号的
        // 网关用量——`resolved.accountId` 是建会话那一刻就算好的,不用在这儿重新解析一遍。
        // `void`:失败/跳过都不该影响这句话本身的事件流转,那条函数自己兜了一切。
        if (event.kind === 'busy' && event.busy === false) void maybeRefreshGatewayUsageOnTurnEnd(resolved.accountId)
        // 这一轮的「结束」快照(main/turn-snapshot.ts;「开始」那张在 agent-ipc 的 runTurn 里)。
        // ⚠️ 每次 `busy:false` 都拍,渲染层让**后到的覆盖先到的**:后台任务跑完把她叫醒、她又
        //    改了几个文件,那也是在回应同一句话,得算进这一轮。惰性 import 同 git-run 那条理由。
        if (event.kind === 'busy' && event.busy === false) {
          void import('./turn-snapshot').then((m) =>
            m.snapTurnEdge({ tabId, cwd, edge: 'end' }, (ev) => broadcast(CH.agent.event, ev))
          )
        }
      },
      requestPermission: async (request: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision> => {
        // ⚠️ 控制面自己**再判一次 deny 名单**,而且是在弹卡之前。本机那条走到这儿时 agent.ts 已经
        //    判过(所以这里恒不命中),远程那条节点侧也判过 —— 它兜的是"VM 里跑的是旧 bundle"
        //    这一种:名单是这次才过 wire 的,老节点根本不认识这个字段,而那时唯一还站着的闸就是
        //    这一句。fail 向"拒"不需要理由,fail 向"放"要。
        //    名单要**此刻**的:中途加的要拦住,中途删的不能还拿开会话时那份去拒。
        //    只判**纯工具名**规则:参数限定规则(`Bash(curl*)`)在这一层拿不到命令,匹配器会
        //    直接判不中 → 照旧弹卡让人看着决定(fail-closed 到"问",不是到"放")。
        if (matchesAnyToolRule(request.tool, currentPerms().deny)) {
          return { behavior: 'deny', message: `「${request.tool}」在设置里被你列入了「永不允许」,所以我没有执行。` }
        }
        // 远程会话的「本次运行始终允许」(always-allowed.ts,本机远程同一张表)。本机会话不在这儿查:
        // agent.ts 的 ApprovalBroker 已经在弹卡之前查过同一张表了,而且本机请求压根不带 allowKey。
        // 只认 `allowAlways` 为真的卡 —— 那是节点用和本机同一份 describeToolCall 判出来「这一类
        // 可以记住」的;不可逆的 Bash、宿主执行、sudo 这些卡都没有 allowAlways,也就永远查不中。
        const grantKey =
          isRemote && request.allowAlways && typeof request.allowKey === 'string' && request.allowKey !== ''
            ? request.allowKey
            : undefined
        const granted = alwaysAllowedFor(harnessId)
        if (grantKey && granted.has(grantKey)) return { behavior: 'allow' }
        // 会话级「全放行」(session-allow-all.ts)。排在「永不允许」复判之后,名单在这一层也压得住它;
        // 审方案照问(D2)。本机 / 节点 / 宿主执行三条路的卡都汇到这儿,所以只放这一处。
        // 外部集成的写工具除外:以用户的身份改外部系统,狂飙模式也照问(permission-core 的 mustAsk)。
        if (isAllowAll(tabId) && request.tool !== 'ExitPlanMode' && !isIntegrationWriteTool(request.tool)) return allowViaSwitch()
        // 只剩一个兜底答案:被中断时的那个。**没有超时那一档了** —— 卡一直等到有人答(park 的 ②)。
        // 刻意不带 message:中断时 agent.ts 的 canUseTool 已经先回过一句「已停止。」了。
        // 名单满了就把「永久允许」从卡上摘掉(见 withPersistRoom)。后面落盘读的也是**摘过的**这张:
        // 卡上没给那颗按钮,就不该有任何一条路替人写进去。
        const shown = withPersistRoom(request)
        const decision = await park<PermissionDecision>(
          CH.agent.permissionRequest,
          'perm',
          request.requestId,
          shown,
          signal,
          { behavior: 'deny' }
        )
        if (decision.behavior === 'allow-always' && grantKey) granted.add(grantKey)
        // 「永久允许」的**落盘**属于控制面(节点刻意无状态,见 headless-query-driver 的说明)。
        // 本机那条由 agent.ts 自己写(这里先写一遍,那边 includes 去重后是空操作,幂等);远程那条
        // 在加这一行之前**谁都没写** —— 点了「永久允许」什么也没发生,下一个同类操作照旧弹卡。
        // 写完 setModelConfig 会发名单变更通知 → 每段远程会话重算自己的名单、set-perms 推回 VM,闭环。
        // 多段 Bash 命令一次写多条(persistRulesToWrite 核对「显示的 = 要写的」)。
        if (decision.behavior === 'allow-persist') {
          const rules = persistRulesToWrite(shown)
          if (rules.length > 0) addAgentAllowRules(rules)
          // 卡挂着的时候名单被别处写满了(另一张卡、设置页):addAgentAllowRules 全有或全无,这次
          // 一条没写。这一次照样放行(人点的就是允许),但得说出来 —— 否则又回到"点了没用"。
          if (rules.length > 0 && agentAllowOverflow(rules) > 0) {
            broadcast(CH.agent.event, {
              kind: 'notice',
              runId: request.runId,
              level: 'warn',
              text: `「此类永久免问」没记上:额外放行已经存满 ${MAX_PERM_RULES} 条。这次照常放行了,下次还会问 —— 去 设置 → 模型 → 额外放行的工具 删掉几条不用的。`
            } satisfies AgentEvent)
          }
        }
        return decision
      },
      requestAnswer: (question: AgentQuestion, signal: AbortSignal): Promise<AgentAnswer> =>
        park<AgentAnswer>(CH.agent.question, 'ask', question.requestId, question, signal, { kind: 'cancel' }),
      // 密码从不进 `agent:question`/`agent:permission-request` 这两条路 —— 它们最终会被写进
      // Agent SDK 的永久 transcript。`sudoAskpass` 通道不在 REMOTE_CHANNELS 里,天然只投给
      // 本机窗口(设计文档 §5.4)。
      requestAskpassPassword: (info: SudoAskpassRequest, signal: AbortSignal): Promise<string | null> =>
        park<string | null>(CH.sudoAskpass.request, 'askpass', info.requestId, info, signal, null)
    }
  )
  sessionPerms.set(self, currentPerms)
  sessionEngines.set(self, runtime)
  // 开着之后再切的也过同一道收窄:每一轮都会带一次模式,而那可能是项目默认的、这个引擎没有的 `auto`。
  const setMode = self.setMode.bind(self)
  self.setMode = (m) => setMode(m && modeForEngine(runtime, m))
  if (autotag) {
    const send = self.send.bind(self)
    self.send = (prompt, images) => {
      autotag.noteUser(prompt)
      send(prompt, images)
    }
  }
  return self
}

/**
 * 窗口没了之后的清理(只登记一次)。
 *
 * ⚠️ **会话不再随窗口一起结束。** 会话的键是 `local:<tabId>` —— 它属于这台机器,不属于
 * 某个窗口;macOS 上关窗很常见,而关窗把 245MB 的 SDK 子进程连同正在跑的活一起杀掉,
 * 在"手机还连着"的场景下就是把远程那一半直接废掉。
 *
 * 那什么时候结束?**最后一个窗口关掉、且没有任何远程连接**时 —— 那才是"这台机器上没人
 * 在看了"。不写这条就是泄漏子进程,而且没有窗口能让人发现。
 * 预览视图仍是**每窗口**的(它是这个窗口持有的原生 view),照旧清。
 */
function ensureTeardown(sender: WebContents): void {
  // ⚠️ `id` 先取出来:回调烧到时对象已销毁,再读属性是抛(见 terminal.ts 同名函数的注释)。
  const id = sender.id
  if (teardownRegistered.has(id)) return
  teardownRegistered.add(id)
  sender.once('destroyed', () => {
    teardownRegistered.delete(id)
    reapSessionsIfNobodyWatching()
  })
}

/**
 * 该不该结束所有对话 —— **"没人在看了"的判据**。
 *
 * 单独抽出来是因为这条规则错了两个方向都很贵、而且都看不见:
 *  · 该收没收 = 泄漏 245MB 的 SDK 子进程,**没有窗口能让人发现**(只能去活动监视器里找,
 *    某插件起的安卓模拟器踩过同类的坑);
 *  · 不该收收了 = 手机还连着,你在路上派的活被电脑那边关个窗就掐了。
 *
 * 会话的键是 `local:<tabId>` —— 它属于这台机器,所以"窗口关了"本身**不是**判据。
 */
export function shouldReapSessions(openWindows: number, peers: number): boolean {
  return openWindows === 0 && peers === 0
}

/**
 * ⚠️ 用 `setImmediate` 让出一拍:`destroyed` 触发时窗口还在 `getAllWindows()` 里,当场数
 * 会永远数到 ≥1,这条就成了永不生效的死代码。
 */
function reapSessionsIfNobodyWatching(): void {
  setImmediate(() => {
    const { BrowserWindow } = require('electron') as typeof import('electron')
    const open = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length
    if (!shouldReapSessions(open, peerCount())) return
    for (const [key, session] of sessions) {
      session.end()
      sessions.delete(key)
      sessionProjects.delete(key)
      sessionAccounts.delete(key)
      // runId 是 tabId,而 key 是 `local:<tabId>`(见 sessionKey)——这段会话从此没有任何
      // 活着的 Query 能再发 `busy:false`/空的 `bg-tasks` 收尾了,这是唯一还能清掉这两张表的地方。
      const runId = key.replace(/^local:/, '')
      clearRunBusy(runId)
      clearBgWork(runId)
      secretVault().clear(runId)
    }
  })
}

/** The shared state + lifecycle helpers each per-domain handler group receives. */
export interface IpcContext {
  readonly sessions: Map<string, AgentSession>
  readonly sessionProjects: Map<string, string>
  /** sessionKey → 这段会话绑着的账号 id(见上面那张表的注释)。`makeSession` 写,`runTurn` 读。 */
  readonly sessionAccounts: Map<string, string>
  readonly previews: Map<number, PreviewRegistry>
  readonly butlerViews: Map<number, { manager: ButlerViewManager; win: BaseWindow }>
  sessionKey(tabId: string): string
  liveSessions(): LiveSession[]
  makeSession(
    tabId: string,
    cwd: string,
    model: string | undefined,
    effort: AgentEffort,
    ultracode: boolean,
    mode: AgentMode | undefined,
    resume: string | undefined,
    generalMode: boolean,
    projectId: string,
    harnessId?: string,
    sessLayer?: { mcp?: Record<string, boolean>; perm?: PermissionRules },
    fast?: boolean
  ): AgentSession
  ensureTeardown(sender: WebContents): void
}

/** Process-global singleton bundle — same maps setPreview/clearPreview mutate. */
export const ipcContext: IpcContext = {
  sessions,
  sessionProjects,
  sessionAccounts,
  previews,
  butlerViews,
  sessionKey,
  liveSessions,
  makeSession,
  ensureTeardown
}
