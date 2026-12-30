// Bridge contract fragment: the `agent` namespace of window.api. See ./index.ts.

import type { HarnessRuntime } from '../engine-types'
import type {
  AccountUsage,
  AgentAnswer,
  AgentEvent,
  AgentQuestion,
  AgentRunOptions,
  CatchUpResult,
  ContextBreakdown,
  DeleteSessionResult,
  EngineUsageDay,
  EngineUsageReading,
  ForkResult,
  ModelChoice,
  PermissionRequest,
  PermissionDecision,
  RawLogEntry,
  RenameSessionResult,
  RewindContext,
  RewindResult,
  RewindPreview,
  SessionListing,
  SetMcpResult,
  SideAnswer,
  SideQaTurn,
  SlashCommandInfo,
  SudoAskpassRequest,
  TranscriptLoad
} from '../agent'
import type { HostSyncPhase } from '../host-exec'
import type { TabOptionsPatch } from '../remote'
import type { UsageDetail, UsageSource } from '../usage-detail'
import type { ResetVouchers } from '../reset-vouchers'

/**
 * 一条标签页是从哪段历史会话接回来的(手机上点「历史会话」)。
 *
 * `items` = 接回来那一刻那段记录有几条。渲染层补旧记录时**只取前这么多条**:认领可能晚于手机上
 * 说的下一句(没窗口时能晚很久),那之后的内容记录文件里也有,而它们会经实时事件 / 补课另外送到 ——
 * 不截断就画两遍。`sessionId` 单独记一份,不用存根上那个:那个会跟着换会话变。
 */
export interface TabPast {
  sessionId: string
  items: number
}

/** 主进程开出来的一段对话,由渲染层落成一条标签。 */
export interface NewTabStub {
  id: string
  projectId: string
  createdAt?: string
  sessionId?: string
  title?: string
  model?: string
  past?: TabPast
  /** 落下之后切过去。 */
  activate?: true
}

/**
 * `agent:live-levels` 的回包:主进程此刻记着的两条**电平** —— 哪些对话这一轮在跑(`busy`,
 * 带开跑时刻)、哪些对话名下还有后台活(`bg`,带整份非 ambient 清单)。
 *
 * 两条都是"不重发就没人知道"的东西:`busy` 是边沿(一轮只发开跑那一条),`bg-tasks` 成员不变
 * 就不会再发;而 `Tab.running` / `Tab.bgTasks` 都不落盘。渲染层重载之后不问这一次,正在办事
 * 的对话在标签条、悬停提示、项目「活跃」上就全是熄的。
 */
export interface LiveLevels {
  busy: Array<{ runId: string; since: number }>
  bg: Array<{ runId: string; tasks: Array<{ taskId: string; taskType: string; description: string }> }>
}

/** 一段活着的会话和它正在用的引擎(`agent:live-sessions`)。 */
export interface LiveSession {
  runId: string
  runtime: HarnessRuntime
}

/**
 * 「宿主执行多起了一路 pty」这条广播的载荷(main 的 `HostTermTab` 过桥之后的样子)。
 *
 * `runId` + `command` 是**配对键**:渲染层拿它们把这一路接到时间线上那张 `run_on_host`
 * 工具卡里(`renderer/host-run-claim.ts`)。`label` 是 `command` 的 40 字截断版,只配画标题,
 * 别拿它当键 —— 前 38 字相同的两条命令截出来一模一样。
 */
export interface HostExecTabInfo {
  termId: string
  projectId: string
  runId: string
  command: string
  label: string
  kind: string
  longRunning: boolean
}

/**
 * 「同步那一步到哪儿了」这条广播的载荷。形状是 {@link HostSyncPhase}(main 和渲染层共用的
 * 那份词汇表)+ 同一对配对键。
 */
export type HostSyncInfo = HostSyncPhase & { runId: string; command: string }

export interface AgentApi {
  /**
   * Send one user turn into the tab's live streaming session (created on first
   * use of that `tabId`). Sending while the agent is working queues/steers it,
   * like native Claude Code. `options.model`/`effort`/`ultracode` switch live.
   * Fire-and-forget — progress arrives via `onEvent` (events carry `runId` === tabId).
   */
  send: (tabId: string, prompt: string, options?: AgentRunOptions) => void
  /**
   * composer 那颗 MCP chip 拨一下(§6.5.7 的会话层,热切换)。`allOverrides` 是这段对话
   * **当前完整**的会话层覆盖表(不是这一次的增量)——main 那边关走 `toggleMcpServer`、
   * 开走 `setMcpServers(全集)`,后者需要知道"全集"是什么。没有活会话(这段对话还没说过
   * 话)时是 no-op、回 `{ok:true}`——覆盖表已经写进 `tabs[].layer`,第一次发送时带过去。
   */
  setMcp: (
    tabId: string,
    serverId: string,
    enabled: boolean,
    allOverrides: Record<string, boolean>
  ) => Promise<SetMcpResult>
  /**
   * 会话级「全放行」开关(设计文档)。状态在主进程内存里,
   * 变了以后经 `onEvent` 的 `session-allow-all` 事件回来 —— 渲染层以事件为准,不以这个返回值为准。
   */
  setAllowAll: (tabId: string, on: boolean) => Promise<{ ok: boolean }>
  /** 此刻开着「全放行」的标签 id。渲染层 hydrate 时拉一次全量,之后靠事件跟。 */
  allowAllList: () => Promise<string[]>
  /**
   * 撞 5 小时额度后「到点自动续跑」(main/limit-resume.ts)。`list` 给 hydrate 拉全量,之后靠
   * `onEvent` 的 `auto-resume` 事件跟;`cancel` = 不等了;`now` = 别等了现在就发(可能再撞一次)。
   */
  autoResumeList: () => Promise<Array<{ tabId: string; at: number }>>
  autoResumeCancel: (tabId: string) => Promise<void>
  autoResumeNow: (tabId: string) => Promise<void>
  /** Gracefully interrupt the tab's current turn (Query.interrupt). */
  interrupt: (tabId: string) => void
  /** Discard the tab's session (when the tab is closed). */
  closeSession: (tabId: string) => void
  /**
   * Subscribe to the agent event stream; returns an unsubscribe fn.
   *
   * `seq` 是这条广播的**全局序号**(和手机那条线拿到的是同一个数,见 fanout.broadcast)。
   * 只有「先打底历史、再接实时」的地方用得上它:序号不比历史那头大的必须丢掉 ——
   * `pushEvent`/`applyEvent` 都不幂等,同一条 tool start 折两遍会多出一张卡。
   * 不做打底的订阅方忽略它即可(值恒为真序号,不会是 0 之外的假值)。
   */
  onEvent: (callback: (event: AgentEvent, seq: number) => void) => () => void
  /**
   * Subscribe to permission prompts the agent raises for dangerous tool calls.
   * Answer each one with `respondPermission(req.requestId, ...)`. Returns an
   * unsubscribe fn.
   */
  onPermissionRequest: (callback: (request: PermissionRequest) => void) => () => void
  /**
   * 某张卡已经被答掉了 —— 把它从这块屏上撤掉。
   *
   * `by`:`'answered'`(别的屏幕先答了)/ `'aborted'`(这一轮被中断)。少了这条,第二个人
   * 去点收到的是**静默无效**,卡永远挂在那儿 —— 那是修之前就有的毛病。
   *
   * `behavior`(可选,仅 `by==='answered'` 且原卡是 'perm' 时才有):方案确认(`tab.plan`)
   * 不是靠摘掉一张卡这么简单,它要知道批的是「允许」还是「调整」才能把 `plan.decided`
   * 置对 —— 只有 `by` 分不出这两者。
   */
  onPromptResolved: (fn: (info: { requestId: string; by: string; behavior?: string }) => void) => () => void
  /**
   * 宿主执行通道(`run_on_host`)在**底部终端面板**里多起了一路 —— 挂一个 tab 上去。
   *
   * 输出**不经过这条 IPC**:那一路就是一条真的 pty,和你自己在项目里跑命令是同一套东西
   * (同一张终端表、同一个停止按钮、退出之后输出照样留着)。第一版是个右下角浮窗 + 一条
   * 输出流,它有个治不好的毛病:那段输出没有身份,关掉之后**再也打不开** —— 命令跑完就
   * 不会再有下一个 chunk 把它重建了。
   */
  onHostExecTab: (fn: (tab: HostExecTabInfo) => void) => () => void
  /**
   * 宿主执行**同步那一步**的进展(rsync 把 VM 那份代码拉进 mac 上的镜像)。
   *
   * 为什么单独一条:那一步跑在 pty **之外**(权限卡答完之后、pty 起来之前),所以
   * `onHostExecTab` 那条根本发不出来 —— 而这段恰恰是整条链上唯一没有实时输出的一段,
   * 大仓库上它是秒级的。载荷里带同一对配对键(`runId` + `command`),落点和 tab 那条一样。
   */
  onHostExecSync: (fn: (info: HostSyncInfo) => void) => () => void
  /**
   * 这个窗口关着的时候发生的事 —— 会话不再随窗口结束,而手机可能在那段时间里一直在用。
   *
   * 范围是「上一次 `store:save` → 建这个窗口那一刻」:再往后的它已经实时收过了,
   * 补了就是重复画(`applyEvent` 不幂等)。`gap` 为真 = 中间有一段连环里都没有了。
   */
  catchUp: () => Promise<CatchUpResult>
  /**
   * 此刻还开着、在等人答的权限卡 / 澄清卡(方案确认在 `perms` 里,`tool === 'ExitPlanMode'`)。
   * 渲染层 hydrate 完问一次(S3,2026-11-07)。
   *
   * 为什么要拉:卡只在弹出那一下广播一次、不落盘,`catchUp` 也只补对话事件 —— 重开窗口 / 重载
   * 之后的新渲染层一张都拿不到,而 Dock 角标照着主进程 pending 表数「在等你」,两边对不上。
   * 和实时那两条订阅会**重复**(往返途中那次广播、park 没人听时的轮询补投),收的一侧必须按
   * `requestId` 幂等(renderer/live-prompts.ts)。sudo 密码卡不在这儿。
   */
  livePrompts: () => Promise<{ perms: PermissionRequest[]; asks: AgentQuestion[] }>
  /**
   * 此刻在跑的对话 + 名下还有后台活的对话(见 {@link LiveLevels})。渲染层 hydrate 完问一次,
   * 时机和 `livePrompts` 同一条理由(落在 `setTabs(restored)` 之后)。
   */
  liveLevels: () => Promise<LiveLevels>
  /**
   * 此刻活着的会话各跑在哪个引擎上。项目换了引擎,已经开着的对话还在原来那个上,而标签上的 `runtime` 只记得
   * **上回**是谁 —— 会话还在不在只有主进程知道(关项目、重新登录、进程退了都会让它没有)。
   */
  liveSessions: () => Promise<LiveSession[]>
  /**
   * 手机在**没有窗口**的时候新开的那些对话 —— 窗口起来时认领一次。
   *
   * 为什么要这么绕:`tabs[]` 只有渲染层能写(`store:save` 是整块覆写),main 直接往
   * `selena-state.json` 里塞会被下一次覆写抹掉。所以 main 只记存根,由渲染层落地。
   */
  adoptTabs: () => Promise<NewTabStub[]>
  /** 手机(或插件)新开了一段对话(这个窗口开着的时候)。和 adoptTabs 互斥,不会同时来。 */
  onTabCreated: (fn: (stub: NewTabStub) => void) => () => void
  /**
   * 手机在**没有窗口**的时候关掉的那些对话 —— 窗口起来时认领一次,理由同 `adoptTabs`
   * (那半边 `tabs[]` 只有渲染层写得动)。给的是 tabId。
   */
  adoptClosedTabs: () => Promise<string[]>
  /** 手机关掉了一段对话(这个窗口开着的时候)。和 adoptClosedTabs 互斥,不会同时来。 */
  onTabClosed: (fn: (id: string) => void) => () => void
  /**
   * 手机在**没有窗口**的时候改的那些档位(模型/用心程度/编辑模式)—— 窗口起来时认领一次。
   *
   * 为什么绕这一趟:和 `adoptTabs` 同一个理由(`tabs[]` 只有渲染层写得动),而**必须落到
   * `tabs[]` 里**是因为桌面每一轮都把 tab 上那三个值随消息发下去 —— 只改活会话的话,你回
   * 电脑上再发一句就把手机上刚调好的档位打回去了(见 main/phone-tab-options.ts 的文件头)。
   */
  adoptTabOptions: () => Promise<TabOptionsPatch[]>
  /**
   * `tabs[]` 里已有的对话在**没有窗口**时换上的会话 id / 智能标题 —— 窗口起来时认领一次(取走即清)。
   * 典型:桌面上建的空 tab,关了窗口从手机说了第一句。sessionId 不落进 `tabs[]` 的话,会话被回收之后
   * (或者回到桌面上再说一句)起的是一段空会话;标题不落的话永远停在第一句话上
   * (见 main/phone-tabs.ts 的 noteRemoteTabMeta)。每条至少带一个字段。
   */
  adoptTabMeta: () => Promise<Array<{ id: string; sessionId?: string; title?: string }>>
  /** 手机改了某段对话的档位(这个窗口开着的时候)。和 adoptTabOptions 互斥,不会同时来。 */
  onTabOptions: (fn: (patch: TabOptionsPatch) => void) => () => void
  /** Answer a permission prompt. Fire-and-forget; the main process is waiting. */
  respondPermission: (requestId: string, decision: PermissionDecision) => void
  /**
   * Subscribe to Claude's multiple-choice clarifications (AskUserQuestion).
   * Answer each with `respondQuestion(q.requestId, ...)`. Returns an unsubscribe fn.
   */
  onQuestion: (callback: (question: AgentQuestion) => void) => () => void
  /** Answer a clarification. Fire-and-forget; the main process is waiting. */
  respondQuestion: (requestId: string, answer: AgentAnswer) => void
  /**
   * 一条已批准的 Bash 命令里真的卡在 `sudo` 要密码了 —— 独立于 `onPermissionRequest`,
   * **绝不经过 Agent SDK 的 transcript**(设计文档 §6.5)。回答走 `respondSudoAskpass`。
   * 同一张卡也投给已配对的手机(REMOTE_CHANNELS),谁先答算谁的。
   */
  onSudoAskpassRequest: (callback: (request: SudoAskpassRequest) => void) => () => void
  /** 回答一次 sudo 密码输入。`password` 为 `null` = 用户取消。Fire-and-forget。 */
  /** `remember` 只对 `kind:'secret'` 的卡有意义:把这个密钥加密存下来,以后同名直接用。 */
  respondSudoAskpass: (requestId: string, password: string | null, remember?: boolean) => void
  /**
   * 用户从输入框主动交一个密钥给这条对话(粘贴时识别出来 / 「+」菜单「提供密钥…」)。
   * 成功回规范化后的名字,输入框据此插 `⟦secret:名字⟧`。值只进不出。
   */
  provideSecret: (tabId: string, name: string, value: string, remember: boolean) => Promise<{ ok: true; name: string } | { ok: false; error: string }>
  /** 「记住」过的密钥名(只有名字)。 */
  listRememberedSecrets: () => Promise<string[]>
  forgetRememberedSecret: (name: string) => Promise<string[]>
  /**
   * Fetch claude.ai plan usage (rate-limit windows) for the usage bar. Resolves
   * to null when no live session exists yet or plan limits don't apply.
   */
  getUsage: () => Promise<AccountUsage | null>
  /**
   * 项目绑的引擎**自己的**账号额度(目前只有 Codex:ChatGPT 订阅的 5 小时 / 7 天窗口)。
   * 和 `getUsage` 刻意分两条:那条是 Claude 账号的、遍历所有会话合并,混进别家的数字就分不清是谁的额度。
   * 不是这类引擎的项目 → null;「没有额度」和「此刻不知道」怎么分见 {@link EngineUsageReading}。
   */
  getEngineUsage: (projectId: string) => Promise<EngineUsageReading | null>
  /**
   * 上面那个账号按天的 token 数(Codex 的 `account/usage/read`,点开用量面板时才问)。
   * 只有用过的日子才有一条,今天的通常要到第二天才出。读不到(API key 登录 / 老版本 / 引擎没起)→ null。
   */
  getEngineDailyUsage: (projectId: string) => Promise<EngineUsageDay[] | null>
  /**
   * 某个引擎近 7 天的 token 明细 —— pill 下拉里的「详情」和设置页的用量分区都用它。
   *
   * **和 `getUsage` / `getEngineUsage` 不是一个数据源**:那边是引擎的额度接口(只有百分比),这边是扫会话
   * 日志自己算的(有 token 明细,但没有官方的配额口径)。两者不该互相解释,更不该互相校验。
   * 首次调用要扫全量日志(实测 743 个文件约 1.1 秒,异步分片、不阻塞主进程),之后走缓存约 17ms。
   */
  usageDetail: (source: UsageSource) => Promise<UsageDetail>
  /**
   * 重置券(claude.ai 的 Limit resets)。由 Claude Code 的 `/usage` 界面查,主进程读它记下的结果,
   * 半小时一次(见 main/reset-vouchers.ts)。
   * null = 还没拿到过(没登录 / 没网 / 没查成),渲染侧保留上一份;`vouchers: []` = 确实没有券。
   */
  resetVouchers: () => Promise<ResetVouchers | null>
  /** Roll the tab's project files back to a checkpoint (S6). */
  rewind: (tabId: string, userMessageId: string, ctx?: RewindContext) => Promise<RewindResult>
  /** Dry-run a rewind → the file/line-stats preview shown before the user confirms (S6). */
  rewindPreview: (tabId: string, userMessageId: string, ctx?: RewindContext) => Promise<RewindPreview>
  /** Fork the conversation at a checkpoint into a new branch session (S6); resolves the new
   *  session id to resume in a fresh tab. `title` seeds the fork's persisted title. */
  fork: (tabId: string, userMessageId: string, title?: string, ctx?: RewindContext, opts?: { before?: boolean }) => Promise<ForkResult>
  /**
   * Past sessions of the current project (history browser); newest first.
   *
   * ⚠️ 回的是 {@link SessionListing} 而不是裸数组:记录躺在**跑这个项目的那台机器**上,
   *    读不到时必须能和「这个项目还没聊过」分开(否则侧栏说「暂无历史对话」,而 231 段
   *    会话在 VM 里躺着)。见 §5.6 / B4.5。
   *
   * `limit` 缺省 30(同主进程 `listProjectSessions` 的默认值)。侧栏「加载更多」按的就是
   * 拿更大的 `limit` 重新要一遍整份列表,
   * 不是 offset 分页:协议只认「给我最近 N 条」。
   */
  sessions: (limit?: number) => Promise<SessionListing>
  /**
   * Flatten a past session's transcript to readable items (history「继续」replay).
   *
   * ⚠️ 同 `sessions` 那条理由,回的是三态的 {@link TranscriptLoad} 而不是裸数组:那份 jsonl 在
   *    跑这段会话的机器上,「引擎够不着」和「这段记录已经不在了」必须能分开说。
   */
  sessionTranscript: (sessionId: string, projectId?: string) => Promise<TranscriptLoad>
  /** Rename a past session (custom title override; '' clears it). Resolves the applied title. */
  renameSession: (sessionId: string, title: string) => Promise<RenameSessionResult>
  /** Replace a past session's tags (user override; '' entries dropped). Resolves the applied list. */
  retagSession: (sessionId: string, tags: string[]) => Promise<string[]>
  /** Permanently delete a past session's transcript log. `error` = 那台引擎够不着,**没删掉**。 */
  deleteSession: (sessionId: string) => Promise<DeleteSessionResult>
  /**
   * Selectable models as the live session reports them (E14). Resolves null only when
   * this account was **never** asked successfully — keep the static fallback then.
   *
   * ⚠️ 2026-08-30:`tabId` 传了就问那个 tab 自己的会话(不同项目可能挂不同账号,§P2);
   * 省略时退回"随便挑一个活会话答"的老行为。
   * ⚠️ 2026-10-23:没有活会话时**不再交白卷**,改读这个账号上一次问到的那份(models-cache.ts)
   * —— 这就是"新建会话四行、开始会话十二行"那个现象的修法。`accountId` 只用来挑缓存的桶:
   * 省略时主进程按"会话绑的账号 → 最近写的那一份"兜底,猜错顶多是显示一张别的账号的旧单子。
   * `runtime` = 这个标签的引擎:有的引擎(Codex)不用会话也答得出来,没账号记录(用它自己的登录)时靠这一格认。
   * `projectId` = 这个标签的项目:它在执行节点上、又用引擎自己的登录时,单子要问那台机器。
   */
  models: (tabId?: string, accountId?: string, runtime?: HarnessRuntime, projectId?: string) => Promise<ModelChoice[] | null>
  /** Recent raw SDK messages of the tab's session (「技术信息」面板, E17). */
  rawLog: (tabId: string) => Promise<RawLogEntry[]>
  /**
   * 「记忆」表点开后的分项 —— 这段对话此刻的上下文被谁占着(零 token,但要等 3~11 秒,见
   * `ContextBreakdown` 头注)。null = 没测到:这个标签没有活会话(还没说话 / 已经结束)、
   * 老 CLI / 老执行节点不认、或者回包读不出总量。界面必须把 null 说成"没测到",不是 0。
   */
  contextUsage: (tabId: string) => Promise<ContextBreakdown | null>
  /**
   * 单独停掉一个子代理 / 后台任务(`taskId` = subtask 事件里那个)。只回"请求发出去没有";
   * 那一行的状态由随后的 subtask 事件(status=`stopped`)翻,别在渲染层自己改。
   */
  stopTask: (tabId: string, taskId: string) => Promise<{ ok: boolean; error?: string }>
  /**
   * 「岔开问一句」(CLI `/btw`):基于这段对话此刻的上下文答一句 —— 不带工具、不进会话记录、
   * 主回合在跑也照样能问。`reqId` 是渲染层自己起的把手,`sideCancel` 拿它掐。
   * 绝不 reject:失败/取消都落成 `SideAnswer` 的 ok:false。要求这个标签**有活会话**
   * (本次启动后还没说过话的标签会被拒,理由见 agent-ipc 那条 handler)。
   */
  sideQuestion: (tabId: string, reqId: string, question: string, history: SideQaTurn[]) => Promise<SideAnswer>
  /** 掐掉一条在飞的侧问。它自己那个 promise 会以 `cancelled` 落定。 */
  sideCancel: (tabId: string, reqId: string) => Promise<void>
  /**
   * 这条引擎**上一次会话**报上来的斜杠命令清单 —— 输入框 `/` 菜单的冷启动兜底。
   *
   * 什么时候用:标签页刚开、一句话还没说,`commands` 事件自然还没来。会话一建起来,
   * 事件那一份立刻整体盖掉它(chat-log 的 `case 'commands'`)。
   *
   * `harnessId` 省略 = 本机引擎。从没连过的引擎回 `[]`(**不是报错** —— 冷启动是正常状态,
   * 而且 `/` 本来就能直接发出去,展开是 CLI 那边做的)。
   *
   * ⚠️ 它**可能是过时的**:引擎那边新增/删掉的技能,在下一次会话把事件送来之前这里不知道。
   */
  commandsCache: (harnessId?: string) => Promise<SlashCommandInfo[]>
}
