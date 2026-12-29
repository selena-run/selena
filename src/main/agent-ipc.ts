// Agent session IPC handlers: send/interrupt/rewind/close, usage/models/raw-log,
// past-session listing + transcript, and replies to parked permission/question
// prompts. All shared session state comes through `ctx` (see ipc-context.ts); the
// untrusted-input coercers are agent-domain and live here.

import { broadcast, catchUpFor } from './fanout'
import { busySnapshot, clearRunBusy, isRunBusy } from './run-busy'
import { swallow } from './swallow'
import { bgWorkSnapshot, clearBgWork } from './bg-work'
import type { LiveLevels } from '../shared/api/agent'
import { saveImages } from './images'
import { ipcMain } from 'electron'
import { listProjectSessions, probeUsage } from './agent'
import { deleteSessionAt, forkSessionAt, rewindSessionAt, transcriptAt } from './session-repo'
import { clearSessionTitle, setSessionTitle } from './session-titles'
import { clearSessionTags, setSessionTags } from './session-tags'
import {
  currentProjectDir,
  currentProjectId,
  dirForProject,
  harnessForProject,
  isGeneralProject
} from './projects'
import { livePrompts, noteRejectedReply, normalizePassword, resolvePending, type Principal, type ResolveOutcome } from './pending'
import { noteInteraction } from './attention-signal'
import { takeAuthExpired } from './claude-auth'
import { appendAudit } from './audit'
import { buildMcpServersForWire } from './mcp'
import { projectEngineDailyUsage, projectEngineUsage } from './engine-usage'
import { effectiveAccount, modelFor, modelUnconfiguredWarning, resolvedFor } from './model-config'
import { accountRecord } from './account-store'
import { accountHasModel, FALLBACK_MODELS, modelListFor } from '../shared/agent-choices'
import { fresherUsage, isUsageStale } from '../shared/usage'
import type { PermissionRules } from '../shared/perm-rules'
import type { HarnessRuntime } from '../shared/harness'
import { runtimeOfAccount } from '../shared/engine-binding'
import { ENGINES, isHarnessRuntime } from '../shared/engines'
import { coercePermRules } from '../shared/perm-rules'
import { harnessRecord } from './harness-store'
import type { IpcContext } from './ipc-context'
import { allowAllTabs, clearAllowAll, setAllowAll } from './session-allow-all'
import { autoResumeList, cancelAutoResume, resumeNow, setResumer } from './limit-resume'
import type {
  AccountUsage,
  AgentAnswer,
  AgentEffort,
  AgentEvent,
  AgentMode,
  CatchUpResult,
  DeleteSessionResult,
  ImageInput,
  ModelChoice,
  PermissionDecision,
  RawLogEntry,
  RenameSessionResult,
  SessionListing,
  SetMcpResult,
  SideAnswer,
  SlashCommandInfo,
  TranscriptLoad
} from '../shared/agent'
import { coerceSideHistory, isRewindUndo, rewindResultOf, SIDE_HISTORY_MAX, SIDE_QUESTION_MAX } from '../shared/agent'
import { isCorrelationId } from '../shared/remote'
import { isUsageSource } from '../shared/usage-detail'
import { CH } from '../shared/api/channels'
import { LOCAL_ENGINE_KEY, cachedEngineCommands } from './commands-cache'
import { cachedAccountModels, noteAccountModels } from './models-cache'
import { noteRememberRequested, secretVault, takeRememberFlag } from './secret-vault-store'
import { validSecretName, validSecretValue } from './secret-vault'
import { noteUsage } from './usage-latest'

const EFFORTS = new Set<AgentEffort>(['low', 'medium', 'high', 'xhigh', 'max'])
const DEFAULT_EFFORT: AgentEffort = 'high'

const MODES = new Set<AgentMode>(['manual', 'edit', 'plan', 'auto'])
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_IMAGES = 8
const MAX_IMAGE_B64 = 14_000_000 // ~10 MB per image

/** Fail-safe coercion of untrusted image attachments from the renderer. */
function normalizeImages(raw: unknown): ImageInput[] {
  if (!Array.isArray(raw)) return []
  const out: ImageInput[] = []
  for (const im of raw) {
    if (out.length >= MAX_IMAGES) break
    if (!im || typeof im !== 'object') continue
    const o = im as Record<string, unknown>
    const mediaType = typeof o['mediaType'] === 'string' ? o['mediaType'] : ''
    const dataBase64 = typeof o['dataBase64'] === 'string' ? o['dataBase64'] : ''
    if (IMAGE_TYPES.has(mediaType) && dataBase64 && dataBase64.length <= MAX_IMAGE_B64) {
      out.push({ mediaType, dataBase64 })
    }
  }
  return out
}

/**
 * Fail-safe coercion of untrusted per-run options from the renderer.
 *
 * ⚠️ **`undefined` 有含义:「别动这个字段」。** 见 runTurn —— 会话已经存在时,缺席的字段
 * 一律沿用会话现在的值,而不是回落到默认。手机那条路(phone-chat → runTurn)带的是那条
 * tab 上记着的档位(见 `TabRunOptions`),字段缺的老存档就缺着 —— 按默认值处理就等于
 * "手机发一句、电脑上刚调好的会话被打回默认"。
 * 所以这里对每个字段都只在**确实带了合法值**时才写进结果。
 */
export interface RunOptions {
  model?: string
  effort?: AgentEffort
  ultracode?: boolean
  fast?: boolean
  mode?: AgentMode
  resume?: string
  projectId?: string
  engine?: HarnessRuntime
  /**
   * 会话层覆盖(§6.5.7,`PersistedTab.layer`)。**只在建会话那一刻读一次**(见 runTurn 的
   * create 分支)——已经活着的会话走 `agent:set-mcp` 单独热切换,不会再重建。
   */
  layer?: { mcp?: Record<string, boolean>; perm?: PermissionRules }
}

/** 会话层的 mcp 覆盖表:`{[serverId]: boolean}`,非法项直接丢(不是让一条脏数据拖垮整段会话)。 */
function coerceMcpOverrides(raw: unknown): Record<string, boolean> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === 'boolean') out[k] = v
  return out
}

function normalizeRunOptions(raw: unknown): RunOptions {
  if (!raw || typeof raw !== 'object') return {}
  const o = raw as Record<string, unknown>
  const out: RunOptions = {}
  if (typeof o['model'] === 'string' && o['model']) out.model = o['model']
  if (typeof o['effort'] === 'string' && EFFORTS.has(o['effort'] as AgentEffort)) out.effort = o['effort'] as AgentEffort
  // ⚠️ 收 boolean,不是 `=== true`。原来那种写法让「关掉 ultracode」和「没带这个字段」
  //    长得一模一样 —— 在"缺席 = 保持"的规则下就再也关不掉了。
  if (typeof o['ultracode'] === 'boolean') out.ultracode = o['ultracode']
  if (typeof o['fast'] === 'boolean') out.fast = o['fast']
  if (typeof o['mode'] === 'string' && MODES.has(o['mode'] as AgentMode)) out.mode = o['mode'] as AgentMode
  if (typeof o['resume'] === 'string' && o['resume']) out.resume = o['resume']
  if (typeof o['projectId'] === 'string' && o['projectId']) out.projectId = o['projectId']
  if (isHarnessRuntime(o['engine'])) out.engine = o['engine']
  if (o['layer'] && typeof o['layer'] === 'object') {
    const l = o['layer'] as Record<string, unknown>
    const mcp = coerceMcpOverrides(l['mcp'])
    const perm = l['perm'] !== undefined ? coercePermRules(l['perm']) : undefined
    if (mcp || perm) out.layer = { ...(mcp ? { mcp } : {}), ...(perm ? { perm } : {}) }
  }
  return out
}

/** Fail-closed coercion of an untrusted permission decision from the renderer. */
function normalizeDecision(decision: unknown): PermissionDecision {
  const o = decision && typeof decision === 'object' ? (decision as { behavior?: unknown; message?: unknown }) : {}
  const b = o.behavior
  if (b === 'allow') return { behavior: 'allow' }
  if (b === 'allow-always') return { behavior: 'allow-always' }
  if (b === 'allow-all') return { behavior: 'allow-all' }
  if (b === 'allow-persist') return { behavior: 'allow-persist' }
  // deny may carry a plain-language redirect; clamp length, drop empty/non-string.
  const message = typeof o.message === 'string' && o.message.trim() ? o.message.trim().slice(0, 2000) : undefined
  return message ? { behavior: 'deny', message } : { behavior: 'deny' }
}

/** Fail-closed coercion of an untrusted question answer from the renderer. */
function normalizeAnswer(answer: unknown): AgentAnswer {
  if (answer && typeof answer === 'object' && (answer as { kind?: unknown }).kind === 'answer') {
    const raw = (answer as { answers?: unknown }).answers
    if (raw && typeof raw === 'object') {
      const answers: Record<string, string> = {}
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === 'string') answers[k] = v
      }
      return { kind: 'answer', answers }
    }
  }
  return { kind: 'cancel' }
}

/**
 * A refused reply is either a bug or someone guessing requestIds. Escalate a burst rather
 * than logging it and forgetting — a legitimate client produces zero refusals. 'stale' is
 * benign (double-tap / lost race) and deliberately not counted.
 */
function reportOutcome(outcome: ResolveOutcome): void {
  if (outcome === 'ok' || outcome === 'stale') return
  if (noteRejectedReply()) {
    appendAudit({
      runId: '-',
      tool: '-',
      danger: 'irreversible',
      decision: 'reply-forgery',
      title: '有人在尝试替你回答权限卡'
    })
  }
}

/**
 * 远程那条路要用的两个动作。
 *
 * 为什么是"注册时挂上去"而不是导出两个独立函数:它们要用 `ctx`(sessions / makeSession /…),
 * 而那个 ctx 是 `registerAgentHandlers` 的参数。挂在这儿等于**远程和桌面调的是同一个函数体** ——
 * 本仓已为反例付过学费(butler-ipc 文件头:「别再加第二条会话路径…至少发生过三次」)。
 */
let remoteBridge: {
  send(tabId: string, text: string, images: ImageInput[], projectId?: string, opts?: TabRunOptions, resumeIfGone?: string, shown?: string): void
  interrupt(tabId: string): Promise<void>
  close(tabId: string): void
  usage(): Promise<AccountUsage | null>
  options(tabId: string, opts: RunOptions): Promise<void>
  models(tabId?: string, accountId?: string, runtime?: HarnessRuntime, projectId?: string): Promise<ModelChoice[] | null>
  /** 活着的那段会话绑的账号(`''` = 引擎自己的登录)。没有活会话 = `undefined`。 */
  boundAccount(tabId: string): string | undefined
} | null = null

/**
 * `images` 已经是主进程从边车里读回来的(见 phone-chat 的 `imagesFromIds`),不是网络原文。
 *
 * ⚠️ `projectId` **必须由调用方带下来**(phone-chat 从那条 tab 上取)。少了它,`runTurn` 里
 * 定 cwd 那一步就落到全局「当前项目」—— 而那是**电脑此刻停在哪个项目**,和手机上这段对话
 * 归谁毫无关系。cwd 只在会话第一次发送时钉一次,所以那一下就决定了这段对话余生的工作目录:
 * 界面上它挂在正确的项目底下,底下的 SDK 会话却跑在别的项目的目录里(设计文档)。
 *
 * `resumeIfGone` = 这条 tab 记着的 `sessionId`(phone-chat 从 `tabs[]` 上取)。**只在这一句要新建
 * 会话时才用**(见 runTurn 的 create 分支),活会话上它什么都不做 —— 所以它不是 `resume`,
 * 不会满足改绑账号的条件④。不带它的后果见 `TabRunOptions` 的注释。
 */
export function sendToTab(
  tabId: string,
  text: string,
  images: ImageInput[] = [],
  projectId?: string,
  opts?: TabRunOptions,
  resumeIfGone?: string,
  /** 聊天里显示的那句(缺省就是 `text`)。 */
  shown?: string
): void {
  if (!remoteBridge) throw new Error('还没准备好。')
  remoteBridge.send(tabId, text, images, projectId, opts, resumeIfGone, shown)
}

/**
 * 手机发一句时随话带下去的**这条标签的档位**(phone-chat 从 `tabs[]` 那条上取,组法同桌面
 * sendTurn)。**刻意不含 `resume`**:带上它会让手机发的这句满足 runTurn 里"改绑账号"的条件④
 * (拆掉活会话重建),那是另一件要拍板的事。要新建会话时该接哪一段,走 `sendToTab` 单独那个
 * `resumeIfGone` 参数:死会话重建先认死对象自己记着的(`resumeFromDead`),会话对象**压根不在**
 * (本机重启后 / 被回收后)就认 tab 记着的 `sessionId`。
 * 2026-12-09 之前没有后者 ⇒ 重启 / 回收之后从手机发的第一句悄悄起一段全新的会话,模型回一句
 * "this conversation has no earlier context",渲染层还拿新 id 盖掉 tab.sessionId(用户实测)。
 *
 * 为什么要带:会话不存在(本机重启后 / 被 `reapSessionsIfNobodyWatching` 收掉之后 / CLI 死了
 * 由手机触发重建)时,`makeSession` 只认这一轮 rawOptions 里的值 —— 不带就是默认模型 + 默认
 * effort + 默认编辑模式 + 没有会话层 MCP/权限覆盖,而标签上显示的还是原来那一档。
 */
export type TabRunOptions = Pick<RunOptions, 'model' | 'effort' | 'ultracode' | 'fast' | 'mode' | 'layer'>

export async function interruptTab(tabId: string): Promise<void> {
  await remoteBridge?.interrupt(tabId)
}

/**
 * 关掉一段对话的 SDK 会话 —— **和桌面那颗 `×` 走的是同一个函数体**(`agent:close-session`)。
 *
 * 手机上关一段对话时,`tabs[]` 那一半由渲染层去掉(只有它能写),而**子进程这一半只有 main
 * 关得掉**:窗口全关着的时候手机关掉一段,没人替它 `end()`,那个 SDK 子进程会一直挂着 ——
 * 界面上什么都看不出来,只有活儿在后台跑。
 */
export function closeTabSession(tabId: string): void {
  remoteBridge?.close(tabId)
}

/**
 * 手机上改了档位 —— 把它落到**活着的那段会话**上(模型 / effort / 编辑模式)。
 *
 * 走的是 `runTurn` 里那三句同样的实时切换(`setModel` / `setEffort` / `setMode`),
 * 所以"电脑上改档位"和"手机上改档位"对 SDK 是同一件事。⚠️ 这只是两半里的**一半** ——
 * 另一半(`tabs[]` 里那条)由 phone-tab-options.ts 交给渲染层,少了它这次修改会在
 * 你回电脑上发下一句时被打回去(那儿的文件头写清了为什么)。
 *
 * 会话还不存在(这段对话还没说过话 / 重启后 / 被回收了)时**什么都不做,也不报错**:档位已经
 * 交给 `tabs[]` 那一半,下一次发送建会话时用的是那里的值 —— 桌面发由 sendTurn 随话带上;
 * 手机发由 phone-chat 的 `sendToChat` 从那条 tab 上取了、经 `sendToTab` 的 `opts` 带上
 * (没窗口、还没落进 `tabs[]` 的存根也叠在上面)。`makeSession` 自己**不**读 `tabs[]`。
 */
export async function applyTabOptions(tabId: string, opts: { model?: string; effort?: AgentEffort; ultracode?: boolean; mode?: AgentMode }): Promise<void> {
  await remoteBridge?.options(tabId, opts)
}

/**
 * 这条标签的**下一句**由哪个引擎、哪个账号跑。
 *
 * · 会话活着 ⇒ 就是它:账号在建会话那一刻烧进了子进程,项目之后改绑也不影响它。
 * · 会话不在 ⇒ 项目现在绑的那台节点(`runTurn` 建会话时取的就是它,老会话 id 不是它写的就开新会话)。
 *
 * `hint.runtime` = 标签上存的引擎章,只在活会话用的是引擎自己的登录(没有账号记录可查)时才看。
 */
export function tabEngine(tabId: string, hint: { projectId?: string; runtime?: HarnessRuntime } = {}): { runtime: HarnessRuntime; accountId?: string; projectId: string } {
  const projectId = hint.projectId || currentProjectId()
  const harnessId = harnessForProject(projectId)
  const current = harnessRecord(harnessId)?.runtime ?? 'claude-code'
  const bound = remoteBridge?.boundAccount(tabId)
  if (bound === undefined) {
    const accountId = resolvedFor({ projectId, harnessId }).accountId
    return { runtime: current, projectId, ...(accountId ? { accountId } : {}) }
  }
  const account = bound ? accountRecord(bound) : undefined
  const runtime = !account ? hint.runtime : ENGINES[current].accountProtocols.includes(account.protocol) ? current : runtimeOfAccount(account)
  return { runtime: runtime ?? current, projectId, ...(bound ? { accountId: bound } : {}) }
}

/**
 * 能选哪些模型 —— **手机那张单子和桌面那颗下拉读的是同一个函数体**(`agent:models`)。
 *
 * 给了 `tabId` ⇒ 这段对话自己的单子,最后过一遍桌面也在用的 `modelListFor`(网关账号以它自己的目录为准;
 * 别的引擎问不到时只有「默认」一行)。没给 = 老手机包,随便挑一个活会话答。
 *
 * `null` = 问不出来。手机端见 null 要退回 `FALLBACK_MODELS`,
 * **别画一张空单子**(那读作"这个账号没有模型可选",而真相只是"现在没法问")。
 */
export async function selectableModels(tabId?: string, hint?: { projectId?: string; runtime?: HarnessRuntime }): Promise<ModelChoice[] | null> {
  if (!tabId) return (await remoteBridge?.models()) ?? null
  const { runtime, accountId, projectId } = tabEngine(tabId, hint)
  const live = await remoteBridge?.models(tabId, accountId, runtime, projectId)
  const list = modelListFor(accountId ? accountRecord(accountId) : undefined, live, runtime)
  // 手写的那份兜底手机自己就有;回 null 它才知道这次没问到,下次打开面板会再问。
  return list === FALLBACK_MODELS ? null : list
}

/**
 * 「对话」槽位账号配置里**实际配的模型 id**——给手机端 `chat.default-model` 用(那条 op 的
 * 头注写了它跟 `chat.models`/`resolveDefaultRow` 答的是两个不同的问题)。
 *
 * `modelFor('main', …)` 和 `agent.ts` 建会话那句 `model: model || modelFor('main', …)`
 * 读的是同一个函数——这不是猜账号配的是什么,是这个账号**真的会被传给 SDK** 的那个值。
 * `''` = 没配(`resolveModel` 对空字符串/订阅账号留空都答 `undefined`),这种情况下 SDK
 * 自己的兜底就是唯一答案,调用方(`applyConfiguredDefault`)见到 `''` 会原样放行,不覆盖。
 *
 * ⚠️ 按当前项目解析(`currentProjectId()`)——P2 账号可以按项目覆盖,不传的话网关账号
 * 项目层配的模型会被落回全局层,答案对不上"电脑此刻停在哪个项目"这一说法。
 */
export function configuredDefaultModel(): string {
  const projectId = currentProjectId()
  return modelFor('main', { projectId, harnessId: harnessForProject(projectId) }) ?? ''
}

/**
 * 账号用量 —— **手机顶栏那颗 pill 和桌面那颗读的是同一个函数体**(`agent:usage` 也走它)。
 *
 * 还没注册过 handler(窗口没起来过)时不抛错、返回 null:手机可以在桌面窗口全关着的时候
 * 连上来,那时"这个数暂时没有"是实话,而抛错会让手机那边画成红字报错。
 */
export async function accountUsage(): Promise<AccountUsage | null> {
  return (await remoteBridge?.usage()) ?? null
}

/**
 * 「当前项目的目录此刻解析不出来」的那句人话。
 *
 * `currentProjectDir()` 会回 null(为什么见 projects.ts 里它的注释)。下面三条 handler
 * 和 `runTurn` 都吃这个 cwd,而 cwd 决定**读写哪台机器的哪个目录** —— 悄悄换一个能用的
 * 目录,就是把 A 项目的侧栏填上 B 项目的历史、把「删除这段历史」落到 B 项目的记录上。
 * 所以这里一律停手 + 原样把这句话交给界面,由每个 handler 用自己的返回形状说出去。
 */
const NO_CURRENT_DIR = '当前项目的目录现在读不到(被移走了,或者盘没挂上)—— 先把目录找回来,或者切到别的项目。'

export function registerAgentHandlers(ctx: IpcContext): void {
  const { sessions, sessionProjects, sessionAccounts, sessionKey, makeSession, ensureTeardown } = ctx

  // ── agent:sessions ────────────────────────────────────────────────────────────
  // Past sessions for the CURRENT project, via the SDK's listSessions (E15): its
  // `summary` is the CLI's auto-generated title (fallback: first prompt). Renderer
  // offers "继续" → opens a tab with resume=<id>.
  ipcMain.handle(CH.agent.sessions, (_e, limit: unknown) => {
    const cwd = currentProjectDir()
    // 目录没了 ⇒ 空列表 + 一句人话,**不是**换个目录去数(那就是 2026-08-25 那次:
    // colima_proj 的侧栏里列的全是日常工作台的会话)。
    if (!cwd) return { sessions: [], error: NO_CURRENT_DIR } satisfies SessionListing
    // `limit` 是渲染进程传来的,UNTRUSTED —— 侧栏「加载更多」每按一次加大它重新要一遍整份
    // 列表(不是 offset 分页)。钳到 500:和 remote-fs 那侧 `sessions.list` 的上限同一条
    // 理由,免得一次把整棵 projects 树都 parse 一遍。
    const n = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : undefined
    return listProjectSessions(cwd, n)
  })

  // ── agent:session-transcript ───────────────────────────────────────────────────
  // Flatten a past session's JSONL into readable items so「继续」SHOWS the prior
  // conversation (not just silently resumes the model's context). Id is validated
  // against path-traversal inside readSessionTranscript.
  // `withImages` 只在这条路上开 —— 它是唯一给人眼看的调用方(另外两个是 episodic 建索引和
  // 秘书扫会话,只吃文本)。不开的话历史提问里的图只剩「🖼 ×N」占位。
  //
  // ⚠️ 走 `transcriptAt(currentProjectDir(), …)` 而不是直接读本机盘:那份 jsonl 在**跑这段
  //    会话的那台机器**上。原来这里直调 `readSessionTranscript`,于是远程项目点开任何一条
  //    历史都是一片空白 + 一句「没找到这次对话的历史记录」—— 而记录就在 VM 里躺着。
  ipcMain.handle(CH.agent.sessionTranscript, async (_e, sessionId: unknown): Promise<TranscriptLoad> => {
    if (typeof sessionId !== 'string') return { items: null }
    const cwd = currentProjectDir()
    if (!cwd) return { items: null, error: NO_CURRENT_DIR }
    try {
      return { items: await transcriptAt(cwd, sessionId, { withImages: true }) }
    } catch (e) {
      // 读不到那台引擎。**不能**回空数组 —— 那就又变回"这段历史不存在"了。
      return { items: null, error: e instanceof Error ? e.message : '读不到这段历史。' }
    }
  })

  // ── agent:session-rename ────────────────────────────────────────────────────────
  // Give a past session a custom title (empty ⇒ revert to the SDK's auto title). Kept
  // as a sidecar override merged into agent:sessions (session-titles.ts).
  ipcMain.handle(CH.agent.sessionRename, (_e, sessionId: unknown, title: unknown): RenameSessionResult => {
    if (typeof sessionId !== 'string' || typeof title !== 'string') return { ok: false, title: null }
    return { ok: true, title: setSessionTitle(sessionId, title) }
  })

  // ── agent:session-retag ───────────────────────────────────────────────────────
  // Replace a past session's tags (user override in the history sidebar). Non-string
  // entries are dropped in the sidecar; returns the applied (cleaned) list.
  ipcMain.handle(CH.agent.sessionRetag, (_e, sessionId: unknown, tags: unknown): string[] => {
    if (typeof sessionId !== 'string' || !Array.isArray(tags)) return []
    return setSessionTags(sessionId, tags.filter((t): t is string => typeof t === 'string'))
  })

  // ── agent:session-delete ────────────────────────────────────────────────────────
  // Permanently delete a past session's transcript log (and drop any custom title/tags).
  //
  // ⚠️ 同 transcript 那条:文件在跑这段会话的机器上。原来直调 `deleteSessionFile` ⇒ 远程项目
  //    的历史**删不掉**(侧栏那条消失、下次刷新又回来)。`error` 要带出去,否则界面在替一次
  //    没发生的删除说"删了"。
  ipcMain.handle(CH.agent.sessionDelete, async (_e, sessionId: unknown): Promise<DeleteSessionResult> => {
    if (typeof sessionId !== 'string') return { ok: false }
    // ⚠️ 这一条是三条里**最危险**的:回退到别的项目意味着这次删除落在**另一个项目的记录**
    //    上,而界面照样画一个"删掉了"。宁可什么都不删。
    const cwd = currentProjectDir()
    if (!cwd) return { ok: false, error: NO_CURRENT_DIR }
    let ok: boolean
    try {
      ok = await deleteSessionAt(cwd, sessionId)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : '删不掉这段历史。' }
    }
    if (ok) {
      clearSessionTitle(sessionId)
      clearSessionTags(sessionId)
    }
    return { ok }
  })

  // ── replies to parked prompts (untrusted → normalized → authorized) ─────────
  // `event.sender` is load-bearing, not decoration: resolvePending refuses a reply from
  // anyone the card wasn't delivered to. Without it, knowing (or guessing) a requestId is
  // enough to answer someone else's permission prompt — see pending.ts's header.
  //
  // 答卡也是「人在这个项目上」的信号(attention-signal.ts,活动采样器按它分工时)。项目要在
  // resolvePending **之前**查:答掉之后那张卡就从活表里摘了,再也查不到它属于哪段会话。
  // 只在 'ok' 时记 —— 'stale'(别的屏先答了 / 双击)和伪造都不是这块屏上的人干的活。
  // 手机答卡走 phone-chat 那条路,不经过这里,天然不记(人不在电脑前,不是桌面注意力)。
  ipcMain.on(CH.agent.permissionResponse, (event, requestId: unknown, decision: unknown): void => {
    const who: Principal = { kind: 'local', webContentsId: event.sender.id }
    const projectId = projectOfPrompt(requestId)
    const outcome = resolvePending(requestId, 'perm', who, normalizeDecision(decision))
    if (outcome === 'ok') noteInteraction(projectId, 'answer')
    reportOutcome(outcome)
  })
  ipcMain.on(CH.agent.questionResponse, (event, requestId: unknown, answer: unknown): void => {
    const who: Principal = { kind: 'local', webContentsId: event.sender.id }
    const projectId = projectOfPrompt(requestId)
    const outcome = resolvePending(requestId, 'ask', who, normalizeAnswer(answer))
    if (outcome === 'ok') noteInteraction(projectId, 'answer')
    reportOutcome(outcome)
  })
  /**
   * 一张还开着的卡属于哪个项目:卡的投递体里有 `runId`(= tabId),再经 `sessionProjects`
   * 找到这段会话建在哪个项目上。任何一环对不上就回 `undefined` —— **不猜**(不拿「当前项目」
   * 兜底:他可能正停在 B 项目上答 A 项目后台弹出来的卡,兜底就把这一下记错了地方)。
   */
  function projectOfPrompt(requestId: unknown): string | undefined {
    if (typeof requestId !== 'string' || !requestId) return undefined
    for (const { payload } of livePrompts()) {
      const p = payload as { requestId?: unknown; runId?: unknown } | null
      if (p?.requestId !== requestId) continue
      return typeof p.runId === 'string' ? sessionProjects.get(sessionKey(p.runId)) : undefined
    }
    return undefined
  }
  // `null` = 用户点了取消。密码本身**只路过这一个函数,不落到任何变量名之外**,交给
  // resolvePending 后立刻脱手给 sudo-askpass.ts 的 onPasswordNeeded —— 不打印、不进审计。
  // 第三参 `remember` 只对 `kind:'secret'` 的卡有意义(勾了「记住」):先登记再 resolve ——
  // request_secret 那头在 resolve 之后的微任务里来取;没答上(stale/越权)就撤回登记。
  ipcMain.on(CH.sudoAskpass.response, (event, requestId: unknown, password: unknown, remember: unknown): void => {
    const who: Principal = { kind: 'local', webContentsId: event.sender.id }
    const value = normalizePassword(password)
    const flag = remember === true && value !== null && typeof requestId === 'string'
    if (flag) noteRememberRequested(requestId)
    const outcome = resolvePending(requestId, 'askpass', who, value)
    if (flag && outcome !== 'ok') takeRememberFlag(requestId)
    reportOutcome(outcome)
  })

  // ── secrets:* ───────────────────────────────────────────────────────────────
  // 用户从输入框主动交密钥。按 tabId 进桶 —— 会话还没建也没关系,建会话时 envFor(runId) 拿的是
  // 同一个桶(runId 就是 tabId)。⚠️ 只对本机会话有用:远程引擎(VM / SSH)第二期才接。
  ipcMain.handle(CH.secrets.provide, (_e, tabId: unknown, name: unknown, value: unknown, remember: unknown) => {
    if (typeof tabId !== 'string' || !tabId) return { ok: false, error: '不知道是哪条对话。' }
    const n = validSecretName(name)
    if (!n) return { ok: false, error: '名字要以字母开头,只含字母、数字、下划线。' }
    const v = validSecretValue(value)
    if (v === null) return { ok: false, error: '值是空的、太长(上限 64 KiB)或含控制字符。' }
    const kept = secretVault().put(tabId, n, v, { remember: remember === true })
    // §4.2 审计:只记名字,绝不记值。
    appendAudit({ runId: tabId, tool: 'secrets.provide', danger: 'normal', decision: 'askpass-success', title: `密钥 ${n}${remember === true ? (kept ? '(已记住)' : '(记住失败)') : ''}` })
    return { ok: true, name: n }
  })
  ipcMain.handle(CH.secrets.listRemembered, () => secretVault().listRemembered())
  ipcMain.handle(CH.secrets.forgetRemembered, (_e, name: unknown) => {
    const n = validSecretName(name)
    if (n) secretVault().forgetRemembered(n)
    return secretVault().listRemembered()
  })

  // ── agent:send ──────────────────────────────────────────────────────────────
  // Push a user turn into the live session (created on first send). Sending while
  // busy queues/steers, like native Claude Code.
  ipcMain.on(CH.agent.send, (event, tabId: unknown, prompt: unknown, rawOptions: unknown): void => {
    if (typeof tabId !== 'string' || typeof prompt !== 'string') return
    // ⚠️ 清理是跟着**窗口**登记的(dev server 要停、没人看了要收会话),不跟着会话 ——
    //   `runTurn` 已经不认识窗口了,所以这一句必须留在 handler 这一层。
    ensureTeardown(event.sender)
    runTurn(tabId, prompt, rawOptions)
    // 记「人在这个项目上发了一句」(attention-signal.ts)。**只在桌面这个入口记**:手机发的
    // 也走 runTurn(经 sendToTab),但那时人不在电脑前,不是桌面注意力(方案稿 D1)。
    // 项目取 runTurn **之后**的 `sessionProjects`:那是这句话实际落到的项目(活会话就是它建时
    // 的项目,新会话就是刚解析出来的那个);目录读不到 / 模型没配而没发出去 ⇒ 表里没有 ⇒ 不记。
    noteInteraction(sessionProjects.get(sessionKey(tabId)), 'prompt')
  })

  /**
   * 这句话没发出去:说清为什么,再把标签放回空闲。渲染层按下发送那一刻就先亮了「在跑」,而这几条路上
   * 没有会话会来替它灭掉 —— 少了后一条,标签一直转圈,点「停止」也没有东西可停。
   */
  function refuseTurn(tabId: string, text: string): void {
    broadcast(CH.agent.event, { kind: 'notice', runId: tabId, level: 'error', text } satisfies AgentEvent)
    broadcast(CH.agent.event, { kind: 'busy', runId: tabId, busy: false, turnEnd: true } satisfies AgentEvent)
  }

  /** `agent:send` 的函数体。远程也调它(经 sendToTab)—— **别再开第二条发送路径**。 */
  function runTurn(tabId: string, prompt: string, rawOptions: unknown): void {
    const opts = (rawOptions ?? {}) as { echoId?: unknown; displayText?: unknown; resumeIfGone?: unknown }
    const echoId = typeof opts.echoId === 'string' ? opts.echoId.slice(0, 64) : undefined
    // 手机那条路给的「要新建会话的话接这一段」(= tab.sessionId,见 sendToTab)。**不进 runOpts**:
    // 放进 `resume` 会让活会话满足改绑账号的条件④;它只在下面的 create 分支里兜底。
    const resumeIfGone = typeof opts.resumeIfGone === 'string' && opts.resumeIfGone ? opts.resumeIfGone : undefined
    // 显示文本缺省时退回 wire 文本 —— 别的屏幕上多一段「参考文件」总比一句都看不见强。
    const shown = typeof opts.displayText === 'string' ? opts.displayText : prompt
    const runOpts = normalizeRunOptions(rawOptions)
    const images = normalizeImages((rawOptions as { images?: unknown } | null)?.images)
    const key = sessionKey(tabId)
    // 人自己说话了(桌面或手机)⇒ 撞限后的到点续跑作废,别等会儿再替他补一句「继续」。
    // 自动续跑自己也走这里,但它在调 runTurn 之前已经把停车记录摘掉了,这一句对它是空操作。
    cancelAutoResume(tabId, 'user')

    let session = sessions.get(key)
    // ★ 会话可能**已经死在对面**了。远程引擎重启 / 隧道断 / 节点发来 fatal 之后,
    //   `remote-client` 会把它从自己那张表里删掉,而这张表还攥着那个作废的对象。不认这一步的
    //   后果不是"少切一次档位",是**这一格标签页从此发不出话**:`setModel` reject(那就是
    //   2026-08-27 那次崩溃),`send` 是静默丢弃 —— 屏幕上只多一个用户气泡,再无下文,而且
    //   重启应用之前一直如此。
    //   丢掉它、当"还没建过"走下面那条 create 分支:渲染层每次都在传 `resume=<sessionId>`,
    //   上下文接得回来(同 auth:relogin 那条路)。
    //   本机引擎**也**走这里(B1,2026-11-07):CLI 子进程崩溃 / OOM / 被杀 / resume 不到之后,
    //   agent.ts 的消费循环收场、`isAlive()` 报 false。原来本机不实现它 ⇒ 下一句照样进死会话,
    //   标签页从此一直转圈。resume 不到的那种重建出来还是接不上 —— 那就再说一遍"没接上、请开
    //   新对话",**不**替他悄悄去掉 resume 换成一段新会话(那等于假装上下文还在)。
    // ⚠️ "渲染层每次都在传 resume"只对**桌面**成立。手机那条路(phone-chat → sendToTab →
    //    remoteBridge.send)从来不带 —— 只认 `runOpts.resume` 的话,本机 CLI 死后从手机发的下一句
    //    会**悄悄**起一段全新的会话:上下文全丢,渲染层随后还拿新 id 盖掉 tab.sessionId,之后桌面
    //    resume 的也是那段空的(B1 复核,2026-11-07 真 CLI 实测)。所以丢掉之前先从死对象上读出
    //    "该接哪一段",下面建会话时兜底。本机、远程都实现 `resumeId`。
    // ⚠️ 这只补了「对象还在、但死了」那一种。对象**压根不在**(本机重启后 / 被
    //    `reapSessionsIfNobodyWatching` 收掉后)时没有死对象可读 —— 那一种靠手机那条路带下来的
    //    `resumeIfGone`(tab.sessionId)兜,排在最后。
    let resumeFromDead: string | undefined
    if (session && session.isAlive?.() === false) {
      resumeFromDead = session.resumeId?.()
      sessions.delete(key)
      sessionProjects.delete(key)
      sessionAccounts.delete(key)
      // 对面已经死在那头了,不会再有任何广播来纠正「跑没跑」「有没有后台活」这两张表——
      // 这是它们唯一还能被清掉的地方(同 ipc-context.ts 的 reapSessionsIfNobodyWatching)。
      clearRunBusy(tabId)
      clearBgWork(tabId)
      session = undefined
    }
    // ★ 「这一轮选的模型不是这段会话那个账号的」⇒ 把这段对话改绑到项目**现在**绑的账号
    //   (2026-09-10 用户实测提的 b 方案)。
    //
    //   背景:账号连同 baseUrl/令牌是 `sdkEnvOptions()` 在**建会话那一刻**一次性组进子进程 env 的,
    //   **没有热切换机制**(model-config.ts 头注)。所以项目改绑账号之后,已经活着的这段对话
    //   照旧烧旧账号 —— 这是刻意的(chip 上那颗蓝点就是在说这件事)。但模型菜单画的是**项目
    //   现在**那个账号的单子,于是出现了一个说不通的组合:选中一个新账号才有的模型,发出去却
    //   走旧账号的地址 —— 网关不认这个名字,`400 Invalid model name` 百分百复现(§3.2b 那个坑)。
    //
    //   改绑的实现就是**把会话拆掉**:下面那条 create 分支会拿渲染层一直在传的
    //   `resume=<sessionId>` 重建,新子进程读的是现在的账号 env,**上下文不丢**(同 auth:relogin
    //   那条路,那边是"凭据换了",这边是"账号换了",同一个理由同一种做法)。
    //
    //   四个条件缺一不可 —— 少一个就会变成"莫名其妙自己换了账号":
    //    ① 这一轮有**显式模型**(`runOpts.model`)。「默认」那一行(空串)不算:它的含义是
    //       "跟随这段会话绑的那个账号的默认",本来就不该触发改绑。
    //    ② 会话绑的账号 ≠ 项目现在解析出的账号(相等时什么都不用做,这是绝大多数情况)。
    //    ③ 这个模型**属于新账号、不属于旧账号**。两边都认得(比如两个网关账号目录重叠)就
    //       别动 —— 用户没有表达"要换账号"。判据是 `accountHasModel`,拿不准一律"算它的"
    //       (拆一段活会话比"没切成"贵)。
    //    ④ 带了 `resume`。没有它,拆掉会话 = **上下文真的丢了**(桌面每轮都传;这一条挡的是
    //       手机/远程那些老调用方)。
    //    ⑤ 对面没在跑(见下面 `busy` 那段)。
    if (session && runOpts.model && runOpts.resume) {
      const boundId = sessionAccounts.get(key)
      // 项目没记下来(老会话 / 表被清过)⇒ 解析不出"项目现在绑的是谁",别猜:退回全局那一层
      // 算出来的账号很可能根本不是这个项目的答案,拿它去拆会话是纯粹的误伤。
      const projectId = sessionProjects.get(key)
      const live = projectId ? effectiveAccount({ projectId, harnessId: harnessForProject(projectId) }) : undefined
      if (boundId && live && live.id !== boundId) {
        const bound = accountRecord(boundId)
        if (accountHasModel(live, runOpts.model) && !accountHasModel(bound, runOpts.model)) {
          // ⑤ 对面**正在跑一轮**时不动手:改绑的做法是 abort 掉子进程,那会把正在流的答案当场
          //    掐断(而"忙的时候再发一句"是受支持的路 —— 排队/掉头,见 agent:send 那句注释)。
          //    这一句照常按老路发出去(和这次改动之前逐字节相同的行为:模型不对的话网关自己会
          //    回 400),改绑推迟到下一句 —— 但得说出来,不然人只会看到一句莫名其妙的 400。
          //    电平用 run-busy 的:自动压缩收尾会在一轮中间发 `busy:false`,照单全收的电平那之后
          //    整轮都是"闲着",这里就会把刚压缩完、正接着干活的那一轮掐掉。
          const busy = isRunBusy(tabId)
          if (!busy) {
            session.end()
            sessions.delete(key)
            sessionProjects.delete(key)
            sessionAccounts.delete(key)
            clearRunBusy(tabId)
            clearBgWork(tabId)
            session = undefined
          }
          broadcast(CH.agent.event, {
            kind: 'notice',
            runId: tabId,
            level: busy ? 'warn' : 'info',
            text: busy
              ? `这段对话正在跑,先没给你换账号 —— 它现在绑的是「${bound?.name ?? boundId}」,而「${runOpts.model}」是「${live.name}」的模型。等这一轮跑完再发一句就会切过去。`
              : `「${runOpts.model}」不是账号「${bound?.name ?? boundId}」的模型,这段对话已经改用项目现在绑的账号「${live.name}」——之前聊的都还在,从这一句起烧的是它的额度。`
          } satisfies AgentEvent)
        }
      }
    }
    if (!session) {
      // Session cwd = the named project's dir (S3); main maps id→dir authoritatively.
      // `resume` and `cwd` are consumed only here, when the session is first created ——
      // 也就是说**第一句话决定这段对话余生的工作目录**,之后再也改不了。
      //
      // ⚠️ 项目**没给** ⇒ 兜底到当前项目(桌面 composer 之外的老调用方);但无论 id 是给的
      //    还是兜底来的,**目录解析不出来就到此为止,别换个目录照跑**(目录被移走 / 外置盘没
      //    挂 / 权限框点了不允许)。同 `projects.ts` 里 `dirForRequest` 白纸黑字立的 FAIL
      //    CLOSED:悄悄落到别人的目录,后果是在**另一个项目的目录里跑一整段会话**(还可能带
      //    写操作),而界面上完全看不出来。
      // ⚠️ id 和 cwd 必须出自**同一个项目**,这也是为什么两者不能各自兜底:`harnessId` 是按
      //    `resolvedId` 取的,一旦 id 来自 A 而 cwd 兜底成 B,就组合出「A 的远程引擎 + B 的
      //    宿主路径」这种沙箱越界的绑定 —— 2026-08-25 那次 colima_proj 就是这么来的。
      // 为什么发 notice 而不是抛:`runTurn` 同时是桌面 `agent:send` 的函数体,而 `ipcMain.on`
      //    里抛出去没人接;notice 走事件流,电脑和手机两块屏都看得见。
      const namedId = runOpts.projectId
      const resolvedId = namedId ?? currentProjectId()
      const cwd = namedId ? dirForProject(namedId) : currentProjectDir()
      if (!cwd) {
        refuseTurn(tabId, '这个项目的目录现在读不到(被移走了,或者盘没挂上)—— 这句话没有发出去。')
        return
      }
      // generalMode drives the neutral (non-website) system-prompt append + downstream
      // auto-tagging. Keyed off the ACTUAL project this session lands in (S3).
      const generalMode = isGeneralProject(resolvedId)
      // Which harness runs this turn — resolved from the SAME project as cwd, so engine and
      // directory can never come from different projects. 'local' (default) → ClaudeCodeDriver,
      // byte-equivalent to before. This is the one line that makes runTurn harness-aware (§3/§8).
      const harnessId = harnessForProject(resolvedId)
      if (runOpts.engine && runOpts.engine !== (harnessRecord(harnessId)?.runtime ?? 'claude-code')) return
      // ⚠️ 2026-08-31:网关账号 + 「对话」槽位没配模型 ⇒ 不传 model 会被网关 400(见
      //    model-config.ts 的 modelFor 注释)。`runOpts.model` 是这一轮的显式覆盖,给了就不用
      //    猜账号的默认——只在"这一轮没指定,准备落到账号默认"时才检查那个默认是否真的可用。
      //    检查放在**建会话之前**,不然请求已经发出去了才报错,用户看到的是网关那句技术性
      //    的 400,不知道是"没配模型"。
      if (!runOpts.model) {
        const warn = modelUnconfiguredWarning('main', { projectId: resolvedId, harnessId })
        if (warn) {
          refuseTurn(tabId, warn)
          return
        }
      }
      try {
        session = makeSession(
          tabId,
          cwd,
          runOpts.model,
          runOpts.effort ?? DEFAULT_EFFORT,
          runOpts.ultracode ?? false,
          runOpts.mode,
          // 调用方这一轮给的优先(桌面:就是 tab.sessionId);没给才用死掉的那段自己记着的(见上面
          // `resumeFromDead`)—— 它是 CLI 实际报过的 id,比 tabs[] 里那份(渲染层写的,没窗口时
          // 不更新)新;都没有再用手机带下来的 tab.sessionId(`resumeIfGone`)。
          // 三样都没有 = 这个标签还没有任何上下文可接。
          runOpts.resume ?? resumeFromDead ?? resumeIfGone,
          generalMode,
          resolvedId,
          harnessId,
          runOpts.layer,
          runOpts.fast
        )
      } catch (e) {
        // 开不起来(引擎还没接上、账号缺令牌)。这个函数跑在 `ipcMain.on` 的函数体里,抛出去是整个主进程的未捕获异常。
        sessionAccounts.delete(key)
        refuseTurn(tabId, e instanceof Error ? e.message : String(e))
        return
      }
      sessions.set(key, session)
      // Record which project this session belongs to: the key carries only the tab id, so
      // 移出项目 would otherwise have no way to find (and end) the sessions it owns.
      sessionProjects.set(key, resolvedId)
    } else {
      // Live switches for subsequent turns (Claude Code parity; no-ops if unchanged).
      // 敢 `void` 是因为 `applyLiveOptions` **保证不 reject**(它自己兜住了)—— 这条路是
      // `ipcMain.on` 的函数体,一次 reject 就是 unhandledRejection → `app.exit(1)`。
      void applyLiveOptions(session, runOpts, tabId)
    }

    // ★ 把"用户说了这句"也发进事件流。看这段对话的可能有好几块屏幕(窗口 + 手机)——
    //   不发这条,别的屏幕上就只剩 AI 在自言自语(见 AgentEvent 的 'user')。
    //   **发的是原话**:附件/文件引用是在 `send` 里织进 wire 文本的,那些不是用户打的字。
    //   `echoId` 让发的那一端跳过自己那条乐观气泡。
    // ★ 图也要给出 **content-id**,不只是张数 —— 别的屏幕拿张数只能显示「🖼 N 张图」。
    //   `saveImages` 是内容寻址 + 按哈希去重的,所以这一次存和渲染层自己那次存**得出同一个
    //   id、同一个文件**(不是存两份)。存不下来的那几张只反映在张数里,不假装有 id。
    const imageIds = images.length
      ? saveImages(images)
          .filter((r): r is NonNullable<typeof r> => !!r)
          .map((r) => r.id)
      : []
    broadcast(CH.agent.event, {
      kind: 'user',
      runId: tabId,
      text: shown,
      ...(images.length ? { images: images.length } : {}),
      ...(imageIds.length ? { imageIds } : {}),
      ...(echoId ? { echoId } : {})
    } satisfies AgentEvent)
    // 这一轮的「开始」快照(main/turn-snapshot.ts)。**不 await**:runTurn 是同步的、而且有两条
    // 调用路,在这里等 git 会让"连发两句"的顺序依赖于快照快慢。不等也赶得上:模型至少要先回一次
    // 流(百毫秒到秒级)才轮得到第一个改文件的工具,而热快照实测 ~10ms(冷启动、每个仓库只有
    // 第一次 ~200ms)。同一个仓库上的快照在模块里排队,所以这一张一定排在下一张之前。
    const snapDir = dirForProject(sessionProjects.get(key) ?? '')
    if (snapDir) {
      void import('./turn-snapshot').then((m) =>
        m.snapTurnEdge({ tabId, cwd: snapDir, edge: 'start', ...(echoId ? { echoId } : {}) }, (ev) => broadcast(CH.agent.event, ev))
      )
    }
    session.send(prompt, images)
  }

  /**
   * 把档位切到活着的会话上 —— Model → setModel;effort/ultracode → applyFlagSettings;
   * mode → setPermissionMode。
   *
   * ⚠️ **字段缺席 = 别动它**,不是"重置为默认"。手机发一句时(phone-chat → sendToTab →
   *    runTurn)带的是那条 tab 上记着的档位,但老调用方 / 字段缺的老存档仍可能什么都不带 ——
   *    按默认值处理就是「发一句、电脑上刚调好的会话被打回 high + 默认模型」。`normalizeRunOptions` 已经保证:只有真带了合法值才不是 `undefined`。
   *    effort 与 ultracode 共用一次 `setEffort`,所以只带其中一个时,另一个要从会话现在的值
   *    读回来,不能塞默认值。
   *
   * ⚠️ **只此一份**:发一句(runTurn 的续轮)和手机上单独改档位(remoteBridge.options)走的
   *    是这同一个函数体。两条路各写一遍的话,"在电脑上改"和"在手机上改"迟早对 SDK 说出不同的话。
   *
   * ⚠️ 几个 `set*` 必须**同一拍里全调出去**再等:runTurn 不等这个函数,紧接着就 `send`。逐个 await 的话后面几个
   *    都落在那句话之后 —— Codex 上从计划切回编辑的那一句还是只读的,从编辑切到计划的那一句照样能写文件。
   */
  async function applyLiveOptions(
    session: ReturnType<typeof makeSession>,
    runOpts: RunOptions,
    runId: string
  ): Promise<void> {
    try {
      const { model, fast, mode } = runOpts
      const switches: Array<() => Promise<unknown> | undefined> = []
      if (model !== undefined) switches.push(() => session.setModel(model))
      if (runOpts.effort !== undefined || runOpts.ultracode !== undefined) {
        const effort = runOpts.effort ?? session.currentEffort() ?? DEFAULT_EFFORT
        const ultra = runOpts.ultracode ?? session.currentUltra()
        switches.push(() => session.setEffort(effort, ultra))
      }
      if (fast !== undefined) switches.push(() => session.setFast?.(fast))
      if (mode !== undefined) switches.push(() => session.setMode(mode))
      // `async` 包一层:同步抛的也变成 reject,不会半路跳出去、留下前面那几个没人接的 promise。
      await Promise.all(switches.map(async (go) => await go()))
    } catch (err) {
      // ⚠️ **这个函数不许往外抛**,两条调用路都接不住:`runTurn` 在 `ipcMain.on` 的函数体里
      //    `void` 掉它(一次 reject = unhandledRejection → `app.exit(1)`,整个应用当场退,
      //    2026-08-27 实测就是换模型那一下);`remoteBridge.options` 那条在手机的请求处理器里。
      //
      // 为什么以前没事:本机那条(agent.ts)每个 `set*` 自己 try/catch 过,**永远不 reject**。
      // 远程那条是 `ipc-context.makeSession` 把 driver 产出的会话对象**原样**交出来的,没有
      // 那层兜 —— 会话已结束、调用超时(§CALL_TIMEOUT_MS)都会 reject。别指望在 remote-client
      // 里"也 catch 一下"就完事:那会让 `remoteBridge.options` 的调用方以为切成了。
      //
      // 兜住之后**这句话照发**:档位切不过去 ≠ 这句话发不出去,后者对人的代价大得多。
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[agent:switch] 档位没切过去(${runId}):${msg}`)
      broadcast(CH.agent.event, {
        kind: 'notice',
        runId,
        level: 'warn',
        text: `新档位没切过去,这句话按原来的档位发的 —— ${msg}`
      } satisfies AgentEvent)
    }
  }

  remoteBridge = {
    // 图走 `images` 这个字段是刻意的:`runTurn` 会对它做 `normalizeImages`(白名单 +
    // 尺寸夹取)再落一次 `saveImages` —— 而后者是内容寻址的,手机传上来那次和这次
    // **算出同一个 id、写同一个文件**,不会存两份。于是手机发的图在电脑那块屏上
    // 照样显示得出来(`user` 事件里的 `imageIds`)。
    // ⚠️ `projectId` 一定要往下传:runTurn 定 cwd 只认 `rawOptions.projectId`,缺席就落到
    //    全局「当前项目」(= 电脑此刻停在哪儿)。
    // `opts` 是这条标签的档位(model/effort/ultracode/mode/layer,见 `TabRunOptions`)—— 会话不在时
    //    `makeSession` 只认这里的值;会话活着时和桌面每轮一样走 `applyLiveOptions`。⚠️ 不含 resume ——
    //    要新建会话时接哪一段走单独的 `resumeIfGone`(见 sendToTab),活会话上它不起作用。
    send: (tabId, text, images, projectId, opts, resumeIfGone, shown) =>
      runTurn(tabId, text, { ...opts, displayText: shown ?? text, images, projectId, ...(resumeIfGone ? { resumeIfGone } : {}) }),
    interrupt: async (tabId) => interruptTab(tabId),
    close: endSession,
    usage: readUsage,
    // 手机上改档位。**会话还不存在时什么都不做** —— 档位已经交给 `tabs[]` 那一半,下一次建会话
    // 时由发送方从那里取了随话带下来(桌面 sendTurn;手机 sendToChat → `send` 的 `opts`)。
    options: async (tabId, opts) => {
      const session = sessions.get(sessionKey(tabId))
      if (session) await applyLiveOptions(session, opts, tabId)
    },
    models: readModels,
    boundAccount: (tabId) => {
      const session = sessions.get(sessionKey(tabId))
      return session && session.isAlive?.() !== false ? (sessionAccounts.get(sessionKey(tabId)) ?? '') : undefined
    }
  }

  /**
   * 撞限后到点续跑(main/limit-resume.ts)替人说的那一句。**和桌面/手机走同一个 runTurn**,
   * 只多做一件事:会话已经不在时显式带上 `resume=tab.sessionId`。
   *
   * ⚠️ 为什么不能直接用 `sendToTab`(手机那条):它刻意不带 resume,靠 runTurn 从**死会话对象**上读
   *    `resumeFromDead`。而停车动辄几小时 —— 期间 Selena 重启过、会话被 reap 掉过,`sessions` 里
   *    压根没有那个对象,于是那一句会**悄悄起一段全新的会话**:上下文全丢,"继续"两个字对着一张白纸。
   * ⚠️ 会话还活着时**不带 resume**:带上它 + 带模型会满足 runTurn 里改绑账号的条件④,把活会话拆了重建。
   * 档位(model/effort/mode/layer)和手机那条同一个取法 —— 会话不在时 makeSession 只认这一轮带下去的值。
   */
  setResumer(async (tabId, text) => {
    const { loadState } = await import('./store')
    const tab = loadState().tabs.find((t) => t.id === tabId)
    if (!tab) return false
    const live = sessions.get(sessionKey(tabId))
    const alive = !!live && live.isAlive?.() !== false
    // 没有活会话、也没有可接的 sessionId ⇒ 没有上下文可续,发一句「继续」进一段新会话是假装还记得。
    if (!alive && !tab.sessionId) return false
    const { runOptionsOfTab } = await import('./phone-chat')
    const { pendingTabOptionsFor } = await import('./phone-tab-options')
    runTurn(tabId, text, {
      ...runOptionsOfTab(tab, pendingTabOptionsFor(tabId)),
      ...(!alive && tab.sessionId ? { resume: tab.sessionId } : {}),
      ...(tab.projectId ? { projectId: tab.projectId } : {}),
      displayText: text
    })
    return true
  })

  /**
   * 「停一下」。**同 `applyLiveOptions`:不许把 rejection 漏出去** —— 远程会话的 `interrupt`
   * 是一次过 wire 的调用,会话已结束/超时都会拒,而两条调用路(桌面的 `ipcMain.on`、手机的
   * `remoteBridge.interrupt`)都接不住,漏出去就是 `app.exit(1)`。
   *
   * 停不掉时**不弹话术**:人已经点了「停」,再告诉他"停的那一下没送到"既没有下一步动作可做,
   * 又会盖在正在收尾的输出上。留一条 console 就够(会话真死了的话,下一句话会重建它)。
   */
  async function interruptTab(tabId: string): Promise<void> {
    try {
      await sessions.get(sessionKey(tabId))?.interrupt()
    } catch (err) {
      console.warn(`[agent:interrupt] 没停成(${tabId}):${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // ── agent:interrupt ─────────────────────────────────────────────────────────
  ipcMain.on(CH.agent.interrupt, (_event, tabId: unknown): void => {
    if (typeof tabId === 'string') void interruptTab(tabId)
  })

  /**
   * 没有活会话时,从渲染层带过来的那对 `{resume, projectId}` 里解析出「哪段会话、在哪个
   * 目录」—— 历史标签(点「继续」开出来、还没发过话)的 ↩ / ✎ 全靠它。
   *
   * ⚠️ **目录只认 projectId 解析出来的那个**,不兜底到「当前项目」:这条路要把文件写回
   *    磁盘,落错目录就是在别人的项目里还原一批文件,而界面上看不出来 —— 同 `runTurn`
   *    里那条 FAIL CLOSED。给了 id 却解析不出来(盘没挂/被移走)⇒ 返回 null,别猜。
   */
  function detachedTarget(raw: unknown): { sessionId: string; cwd: string } | null {
    const o = normalizeRunOptions(raw)
    if (!o.resume) return null
    const cwd = o.projectId ? dirForProject(o.projectId) : currentProjectDir()
    return cwd ? { sessionId: o.resume, cwd } : null
  }

  /**
   * 回退 / 分叉能交给它办的那个会话。已经死了的不算(VM 断线重连后,旧的那个还留在表里,要等下一句话才换掉):
   * 那时走历史标签那条路,进度点都在盘上。
   */
  function sessionToRewind(tabId: string): ReturnType<typeof sessions.get> {
    const s = sessions.get(sessionKey(tabId))
    return s?.isAlive?.() === false ? undefined : s
  }

  /** 活会话也没有、`{resume, projectId}` 也没带 ⇒ 这才是真的"无处可退"。 */
  const NO_CHECKPOINT = '这个对话还没有可回退的进度点 —— 发一句话之后才会有。'

  /**
   * 历史标签的 ↩ 落到哪台机器上 —— 下面两个 handler 共用的那一句。
   *
   * ⚠️ **不走 `rewindResumed`,走 `rewindSessionAt`**(2026-08-27,设计文档 §3.3 / P2)。
   *    `rewindResumed` 无条件在**这台 mac** 上开一个瘦 SDK 会话去读那份 jsonl、还原文件,而
   *    远程项目的 jsonl 和工作区都在 VM 里 —— 于是它如实地回一句"找不到那段会话",界面显示成
   *    「没有可回退的进度点」。那句话是**假的**(进度点在 VM 里躺着),且和真的没有进度点长得
   *    一模一样。`rewindSessionAt` 把"在哪台机器上"收在 `session-repo.ts` 里(和 `sessions.list` /
   *    `sessions.delete` / `sessions.fork` 同一处),本机仍旧调 `rewindResumed`,远程走节点的
   *    `sessions.rewind` RPC。
   *    **别在这儿自己 `remoteHarnessForPath` 再分一次流** —— 那就是第二份判据,而两份判据漂了的
   *    表现是"某台引擎上回退静默地什么都没发生"。
   * ⚠️ `dryRun` 原样透传,这一层**不许有默认值**:预览和真回退共用这一条路,漏一格就是"点了预览、
   *    VM 上的文件已经改了",界面上没有任何区别。
   */
  async function rewindDetachedAt(
    t: { sessionId: string; cwd: string },
    userMessageId: string,
    dryRun: boolean
  ): Promise<import('../shared/agent').RewindPreview> {
    try {
      return await rewindSessionAt(t.cwd, t.sessionId, userMessageId, dryRun)
    } catch (err) {
      // `SessionsUnreachable`(含 `stale-node`)。原样把它的话说出来 —— 绝不退回一句「没有可回退
      // 的进度点」,那是这套东西里最坏的一类假话:把"隧道/版本的事"说成"你的对话没进度点",
      // 于是用户去点别的消息重试,永远试不出来。
      return {
        canRewind: false,
        filesChanged: [],
        insertions: 0,
        deletions: 0,
        error: err instanceof Error ? err.message : '回退没成。'
      }
    }
  }

  // ── agent:rewind ─────────────────────────────────────────────────────────────
  // Roll the tab's project files back to a checkpoint (S6).
  ipcMain.handle(CH.agent.rewind, async (_event, tabId: unknown, userMessageId: unknown, ctx: unknown) => {
    if (typeof tabId !== 'string' || typeof userMessageId !== 'string') {
      return { ok: false, filesChanged: 0, error: '无效的回退请求。' }
    }
    // 撤销不经活会话:凭据归发它的那家引擎管,这个标签现在跑着的可能已经是另一家。
    const session = isRewindUndo(userMessageId) ? undefined : sessionToRewind(tabId)
    // 远程会话会 reject(节点超时、断线)。那句话说的是「VM 上的文件可能已经改了」,必须原样到界面上。
    if (session) return session.rewind(userMessageId).catch((err: unknown) => ({ ok: false, filesChanged: 0, error: err instanceof Error ? err.message : '回退没成。' }))
    // 历史标签:进度点在 JSONL 里躺着,只是这个标签还没有自己的进程 —— 起一个瘦的去还原。
    const t = detachedTarget(ctx)
    if (!t) return { ok: false, filesChanged: 0, error: NO_CHECKPOINT }
    return rewindResultOf(await rewindDetachedAt(t, userMessageId, false))
  })

  // ── agent:rewind-preview ─────────────────────────────────────────────────────
  // Dry-run a rewind so the UI can confirm with a file/line-stats preview (S6).
  ipcMain.handle(CH.agent.rewindPreview, async (_event, tabId: unknown, userMessageId: unknown, ctx: unknown) => {
    const fail = { canRewind: false, filesChanged: [] as string[], insertions: 0, deletions: 0, error: '无效的回退请求。' }
    if (typeof tabId !== 'string' || typeof userMessageId !== 'string') return fail
    const session = isRewindUndo(userMessageId) ? undefined : sessionToRewind(tabId)
    if (session) return session.rewindPreview(userMessageId).catch((err: unknown) => ({ ...fail, error: err instanceof Error ? err.message : '没能算出改动。' }))
    const t = detachedTarget(ctx)
    if (!t) return { ...fail, error: NO_CHECKPOINT }
    return rewindDetachedAt(t, userMessageId, true)
  })

  // ── agent:fork ───────────────────────────────────────────────────────────────
  // Fork the conversation at a checkpoint into a NEW branch session (S6). Returns the new
  // session id; the renderer resumes it in a fresh tab (reusing the history「继续」path).
  ipcMain.handle(CH.agent.fork, async (_event, tabId: unknown, userMessageId: unknown, title: unknown, ctx: unknown, opts: unknown) => {
    if (typeof tabId !== 'string' || typeof userMessageId !== 'string') {
      return { ok: false, error: '无效的分叉请求。' }
    }
    const clamped = typeof title === 'string' && title ? title.slice(0, 120) : undefined
    // `before`:✎ 改写重发要切到原提问**之前**(SDK 的切点是含那一条的),见 fork-point.ts。
    const before = typeof opts === 'object' && opts !== null && (opts as { before?: unknown }).before === true
    const session = sessionToRewind(tabId)
    if (session) return session.fork(userMessageId, clamped, before).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : '分叉没成。' }))
    // 分叉只是抄一份 JSONL(`forkSession` 是模块级函数),连进程都不用起。
    const t = detachedTarget(ctx)
    if (!t) return { ok: false, error: '这个对话还没有可分叉的进度点 —— 发一句话之后才会有。' }
    // ⚠️ **不走 `forkResumed`,走 `forkSessionAt`**(2026-08-26,设计文档 §3.2)。
    //    差别只有一件事:`forkResumed` 无条件在**这台 mac** 上 `forkSession`,而那份 JSONL 对
    //    远程项目在 VM 里 —— 于是它如实地回一句"没有这段会话"。`forkSessionAt` 把"在哪台机器上"
    //    这个判断收在 `session-repo.ts` 里(和 `sessions.list` / `sessions.delete` 同一处),
    //    本机仍旧调 `forkResumed`,远程走节点的 `sessions.fork` RPC。
    //    **别在这儿自己 `remoteHarnessForPath` 再分一次流** —— 那就是第二份判据,而两份判据漂了
    //    的表现是"某台引擎上分叉静默地什么都没发生"。
    try {
      return await forkSessionAt(t.cwd, t.sessionId, userMessageId, clamped, before)
    } catch (err) {
      // `SessionsUnreachable`(含 `stale-node`:VM 里那份节点程序比 Selena 旧、还不认识这条 op)。
      // 原样把它的话说出来 —— 绝不退回一句「没有可分叉的进度点」,那正是这套东西里最坏的一类
      // 假话:它把"隧道/版本的事"说成"你的对话没进度点"。
      return { ok: false, error: err instanceof Error ? err.message : '分叉没成。' }
    }
  })

  // ── agent:close-session ─────────────────────────────────────────────────────
  // ⚠️ 函数体单独拎出来是因为**手机那条路也要它**(remoteBridge.close):关一段对话时
  //    `tabs[]` 那一半只有渲染层写得动,而子进程这一半只有 main 关得掉 —— 窗口全关着时
  //    手机关掉一段,没有这一句就是一个没人管的 SDK 子进程(见 closeTabSession)。
  function endSession(tabId: string): void {
    const key = sessionKey(tabId)
    const session = sessions.get(key)
    if (session) {
      session.end()
      sessions.delete(key)
      sessionAccounts.delete(key)
      // 这段对话的 Query 从此没了,不会再有广播来纠正「跑没跑」「有没有后台活」——
      // 这是它们唯一还能被清掉的地方(同 ipc-context.ts 的 reapSessionsIfNobodyWatching)。
      clearRunBusy(tabId)
      clearBgWork(tabId)
    }
    // 密钥只活到这段对话关掉为止(「记住」的那份在磁盘上,不受影响)。放在 if 外面:
    // 会话已经因为别的原因没了(崩了、被收割了一半),桶和 socket 也照样要清。
    // ⚠️ 只在这儿和收割那儿清 —— 重登/换账号/换引擎那几条「拆了重建」的路复用同一个 tabId,
    //    清了用户就得把刚给的密钥再给一遍。
    secretVault().clear(tabId)
    // 「全放行」开关属于标签,标签关了它就没了(和密钥同一个理由放在 if 外面、只在这儿清)。
    clearAllowAll(tabId)
    // 停着等额度的也一起收掉 —— 标签都没了,到点续跑只会对着一段看不见的对话说话。
    cancelAutoResume(tabId, 'closed')
  }

  ipcMain.on(CH.agent.closeSession, (_event, tabId: unknown): void => {
    if (typeof tabId !== 'string') return
    endSession(tabId)
  })

  // ── auth:relogin ─────────────────────────────────────────────────────────────
  // 用户刚在应用内重新登录完(登录框里点了「我已登录,继续」)。
  //
  // 登录写的是磁盘上的凭据,而**活着的 CLI 子进程是拿旧的那份起来的** —— 不换一个的话,
  // 发下一句照样是同一句「OAuth session expired」,用户会以为"登了也没用"。所以这里把会话
  // 全拆掉:下一轮 `runTurn` 会拿渲染层一直在传的 `resume=<sessionId>` 重建,**上下文不丢**
  // (见 runTurn 里 resume 的注释)。
  //
  // ⚠️ 只在**真撞上过**认证失败时才动手(takeAuthExpired):只是路过点开登录框看一眼的人,
  //    不该被顺手清掉秘书那段对话的记忆(她那段是真会丢上下文的,见 restartButlerAfterRelogin)。
  ipcMain.handle(CH.auth.relogin, async (): Promise<{ restarted: number; butlerRestarted: boolean }> => {
    if (!takeAuthExpired()) return { restarted: 0, butlerRestarted: false }
    let restarted = 0
    for (const [key, session] of [...sessions]) {
      session.end()
      sessions.delete(key)
      sessionProjects.delete(key)
      sessionAccounts.delete(key)
      restarted++
      // runId 是 tabId,而 key 是 `local:<tabId>`(见 ipc-context 的 sessionKey)。
      const runId = key.replace(/^local:/, '')
      // 这段会话被当场拆掉重建,旧 Query 不会再发任何广播——顺手清掉「跑没跑」「有没有
      // 后台活」这两张表,免得旧进程留下的电平在新会话建起来之前的空窗里一直显示成忙。
      clearRunBusy(runId)
      clearBgWork(runId)
      // 说一句 —— 对话里停在那句"登好之后再发一次"上,这条是它的回执。
      broadcast(CH.agent.event, {
        kind: 'notice',
        runId,
        level: 'info',
        text: '已经重新登录好了,刚才那句可以再发一次。'
      } satisfies AgentEvent)
    }
    const butlerRestarted = (await import('./butler-ipc')).restartButlerAfterRelogin()
    return { restarted, butlerRestarted }
  })

  // ── agent:set-mcp ────────────────────────────────────────────────────────────
  // composer 那颗 MCP chip 拨一下(§6.5.7 的会话层)。**只在有活会话时才真的推**——没有
  // 活会话(这段对话还没说过话)什么都不用做,覆盖表已经进了 `tabs[].layer`,第一次
  // 发送时 `makeSession` 就是拿它建的(同「手机上改档位」那条注释的道理)。
  ipcMain.handle(
    CH.agent.setMcp,
    async (_e, tabId: unknown, serverId: unknown, enabled: unknown, allOverrides: unknown): Promise<SetMcpResult> => {
      if (typeof tabId !== 'string' || typeof serverId !== 'string' || typeof enabled !== 'boolean') return { ok: false }
      const overrides = coerceMcpOverrides(allOverrides) ?? {}
      const session = sessions.get(sessionKey(tabId))
      if (!session?.setMcp) return { ok: true }
      // P4(§6.5.3/§6.5.5):**开**这一档时现算一份 wire-ready 的完整定义(含解密后的密钥)——
      // 本机 driver 忽略这个参数(它自己现读 buildMcpServers()),远程 driver 需要它:`create`
      // 那一刻只送了当时启用的那几个,VM 手里没有这个刚打开的服务器的定义,`setMcpServers()`
      // 变不出一个它没见过的服务器。**关**不必算——`toggleMcpServer` 不需要定义,现算一遍纯属
      // 白读一次磁盘 + 白解一遍密钥。
      const wireServers = enabled ? buildMcpServersForWire({ projectId: sessionProjects.get(sessionKey(tabId)) ?? '' }, overrides) : undefined
      await session.setMcp(serverId, enabled, overrides, wireServers) // 永远不 reject,见 agent.ts 那边的注释。
      return { ok: true }
    }
  )

  // ── agent:set-allow-all / agent:allow-all-list ──────────────────────────────
  // 会话级「全放行」(设计文档)。状态只在
  // session-allow-all.ts 里,渲染层不存 —— 所以重载 / 重开窗口后要靠 list 拉一次全量,之后靠
  // `session-allow-all` 事件跟。手机那条入口在 phone-chat 的 set-options,不经这儿。
  ipcMain.handle(CH.agent.setAllowAll, (_e, tabId: unknown, on: unknown): { ok: boolean } => {
    if (typeof tabId !== 'string' || !tabId || typeof on !== 'boolean') return { ok: false }
    setAllowAll(tabId, on)
    return { ok: true }
  })
  ipcMain.handle(CH.agent.allowAllList, (): string[] => allowAllTabs())

  // 撞限后的到点续跑(main/limit-resume.ts)。状态变化经 `auto-resume` 事件回去,返回值不带状态。
  ipcMain.handle(CH.agent.autoResumeList, () => autoResumeList())
  ipcMain.handle(CH.agent.autoResumeCancel, (_e, tabId: unknown): void => {
    if (typeof tabId === 'string' && tabId) cancelAutoResume(tabId, 'cancel')
  })
  ipcMain.handle(CH.agent.autoResumeNow, (_e, tabId: unknown): void => {
    if (typeof tabId === 'string' && tabId) resumeNow(tabId)
  })

  // ── agent:catch-up ───────────────────────────────────────────────────────────
  // 这个窗口关着的时候(手机在用)发生的事。
  //
  // 没有它的话那段内容**永久看不到**:渲染层的日志只在窗口活着时写盘,所以它不在
  // 冷底稿(tab-cold/)里;而渲染层从不问事件环。回到电脑上就是一段凭空消失的对话 ——
  // 而且是最难解释的那种,因为手机上明明还在。
  ipcMain.handle(CH.agent.catchUp, (event): CatchUpResult => {
    const { events, gap } = catchUpFor(event.sender.id)
    return { events: events as unknown as AgentEvent[], gap }
  })

  // ── agent:live-prompts ───────────────────────────────────────────────────────
  // 此刻还开着的权限卡 / 澄清卡(方案确认是 tool==='ExitPlanMode' 的权限卡,同一条通道)。
  // 渲染层 hydrate 完问一次(S3,2026-11-07)。
  //
  // 补的是什么:Dock 角标数着 pending 表里在等你的对话(dock-badge.ts),可 park() 只在弹卡那一下
  // broadcast 一次;卡不落盘(渲染层 toPersistedTab 不存 perms/asks/plan),上面 catchUp 只补
  // agent:event。于是重开窗口 / 重载之后 Dock 说「1 在等你」,新窗口里一张卡都没有 —— agent 停在
  // 一个看不见的问题上,会被误读的计数比没有计数更坏。手机那边早有同一件事(phone-server 重连时
  // 把 livePrompts() 逐张补投),桌面一直缺着。
  //
  // 给的是 pending 表里那份 `{ channel, payload }` 原样(和 park 广播出去的是同一个对象),形状
  // 校验和分拣在 preload(coerceLivePrompts,跟 onPermissionRequest / onQuestion 同一套 guard)。
  // **只给权限卡和澄清卡**:sudo 密码卡另有一套单例 UI(App 的 setSudoAskpass),也不进 Dock 计数
  // (waitingRunCount 跳过 askpass)—— 它的「重载后丢卡」是同一类缺口,但不在这次的范围里。
  //
  // 否掉的另一种:main 在 did-finish-load 时把卡**推**给这个窗口。推的那一刻渲染层的订阅不保证
  // 挂好了(onPermissionRequest 挂在 App 的 effect 里,和 load 事件谁先谁后没有约定),就算挂好了,
  // 落到的那份 tabs 也可能还是 hydrate 之前那份临时的 —— 随后 setTabs(restored) 整块覆盖,卡又没了。
  // 拉的时机由渲染层自己挑(setTabs(restored) 之后),这两个问题都不存在。
  // ── agent:live-levels ────────────────────────────────────────────────────────
  // 「在跑」和「后台还有活」这两条电平的现值(run-busy.ts / bg-work.ts 一直在广播口旁听着记)。
  // 渲染层 hydrate 完问一次 —— 和上面 live-prompts 同一个缺口:两条电平都不落盘,`catchUp` 对
  // 同一个 webContents 的重载什么都不补,而 SDK 不会因为界面重载就重发。2026-12-01 实测:更新后
  // 懒加载扑空 → 根错误边界 →「重新载入」,三件还在跑的后台活从标签/悬停/项目条上同时消失。
  //
  // 为什么不在 did-finish-load 时让每条 Query 去 reinitialize 补拍:那只救得了 bg 这一条(busy
  // 没有补拍入口),还要把"渲染层重载了"这件事传进每个 driver;这两张表本来就在主进程里、一直
  // 是对的,直接给就行。顺序上它也安全:handler 是同步的,回包在这一拍里就发出去,之后的广播
  // 一定排在它后面到渲染层(同一个 webContents 的 IPC 保序),落地时新值盖旧值。
  ipcMain.handle(CH.agent.liveLevels, (): LiveLevels => ({ busy: busySnapshot(), bg: bgWorkSnapshot() }))
  ipcMain.handle(CH.agent.liveSessions, () => ctx.liveSessions())

  ipcMain.handle(CH.agent.livePrompts, (): Array<{ channel: string; payload: unknown }> =>
    livePrompts().filter((p) => p.channel === CH.agent.permissionRequest || p.channel === CH.agent.question)
  )

  // ── agent:adopt-tabs ─────────────────────────────────────────────────────────
  // 手机在**没有窗口**的时候新开的那些对话。窗口起来时认领一次(取走即清)。
  // 有窗口时走的是 `agent:tab-created` 广播,两条路互斥 —— 都走的话同一段对话会出现两条。
  ipcMain.handle(CH.agent.adoptTabs, async () => (await import('./phone-tabs')).takePendingTabs())

  // ── agent:adopt-closed-tabs ──────────────────────────────────────────────────
  // 手机在**没有窗口**的时候关掉的那些。同上,两条路互斥(有窗口时走 `agent:tab-closed`)。
  ipcMain.handle(CH.agent.adoptClosedTabs, async () => (await import('./phone-tabs')).takeClosedTabs())

  // ── agent:adopt-tab-options ──────────────────────────────────────────────────
  // 手机在**没有窗口**的时候改的那些档位(模型/用心程度/编辑模式)。同上,两条路互斥
  // (有窗口时走 `agent:tab-options` 广播)。理由在 phone-tab-options.ts 的文件头。
  ipcMain.handle(CH.agent.adoptTabOptions, async () => (await import('./phone-tab-options')).takePendingTabOptions())

  // ── agent:adopt-tab-meta ─────────────────────────────────────────────────────
  // `tabs[]` 里已有的对话在**没有窗口**时换上的会话 id / 智能标题(手机上说了话、`session` /
  // `title` 事件没人接)。有窗口时渲染层自己收事件,不留这份。理由在 phone-tabs.ts 的 `noteRemoteTabMeta`。
  ipcMain.handle(CH.agent.adoptTabMeta, async () => (await import('./phone-tabs')).takePendingTabMeta())

  // ── agent:usage ──────────────────────────────────────────────────────────────
  // Account plan usage (rate-limit windows). Any of the sender's live sessions can
  // answer — the data is account-level.
  //
  // ⚠️ 手机那条路(远程 op `account.usage`)调的是**同一个 readUsage**,经 remoteBridge ——
  //    别在 phone-ops 里另写一份"遍历会话再兜底探测":两条路一分叉,同一时刻电脑和手机就会
  //    显示不一样的余量,而没人说得清哪个对(纪律②,见 phone-ops.ts 文件头)。
  //
  // ⚠️ 别改回「谁先答上算谁」(`for (…) if (usage) return usage`)。那是 2026-08-19 那个
  //    「7 天在 69% 和 62% 之间来回跳」的根因:会话是长驻的(实测同时挂着六七段,最老的跑了
  //    15 小时 46 分),其中一段自己取数失败后回退到**启动时**读进内存的那份缓存,从此答什么都
  //    是几小时前的数字、且永远不变。而遍历顺序是插入顺序 —— 最老、最可能冻住的那段排在最前面。
  //    所以这里必须验一遍新鲜度,别信第一个举手的。
  //    顺带修掉同一行的另一个洞:`if (usage)` 里 `{available:false, windows:[]}` 是 truthy,
  //    一段报"用不了"的会话会**短路掉整个循环**,连 probeUsage 兜底都走不到 —— 那是 pill 无故
  //    消失的一条路。现在 available:false 只当抢答的兜底,不抢答。
  //
  // ⚠️ 也别改回「第一个不自证过期的就返回」—— 那是 2026-08-21 同一个症状**第二次**复发的根因
  //    (7 天在 90% 和 92% 之间跳)。这回那份冻住的快照和当前那份属于**同一个 5 小时块**,
  //    `isUsageStale` 的分辨率只有一个块,根本判不出来:它旧了半小时,5 小时那格冻在 9%,
  //    同期真值从 13% 爬到 24%。来源是一段**闲置会话** —— 会话的用量视图只在它自己发请求时
  //    才更新,人不跟那个标签页说话,它就一直答同一个数(实测一小时里 60 条记录里的那份一模一样,
  //    连 `resetsAt` 的微秒位都不变,所以 get_usage 是纯内存读、不走网络)。
  //    (⚠️ 2026-12 的 CLI 已经**不是**纯内存读了 —— 见 readUsage 开头,现在先走主进程直取。)
  //    正因为不走网络,**问遍所有会话几乎零成本** —— 所以现在一律问全,再挑取样最晚的那份
  //    (判据见 shared/usage.ts 的 compareUsageRecency:同一代窗口里利用率只增不减)。
  /**
   * 问一段会话要用量的上限。控制请求正常是毫秒级(纯内存读),这道超时只为一件事:
   * 一段卡死的 CLI 不能拖住整颗 pill —— 以前有早返回时它可能压根轮不到,现在一律问全,
   * 就得自己兜住。取 4 秒是因为渲染侧的轮询间隔是 45 秒,慢一轮也比空一格好。
   */
  const USAGE_ASK_TIMEOUT_MS = 4_000
  async function askUsage(session: { getUsage: () => Promise<AccountUsage | null> }): Promise<AccountUsage | null> {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        // 本机会话的 getUsage 自己就不抛;会抛的是远程那条(节点 RPC)。吞成 null 让别的会话
        // 补位,但要留痕 —— 否则 pill 空着,谁也说不出是哪台节点在坏。限流在 swallow 里(45s 一轮)。
        session.getUsage().catch(swallow('usage:ask', null)),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), USAGE_ASK_TIMEOUT_MS)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  async function readUsage(): Promise<AccountUsage | null> {
    // ⚠️ 先用主进程自己直取的那份(2026-12-02 起,见 reset-vouchers.ts 头注)。它新鲜就**不再问会话**:
    //    新版 CLI 的 get_usage 不是纯内存读了,会去打 `/api/oauth/usage`;下面那样并行问遍所有会话,
    //    就是一轮 N 个请求一起撞按令牌的限流,输掉的会话退回内存里冻住的响应头快照(重置券那天是
    //    券前的 91%)。直取取不到 / 老过信任期,才走下面原来那条路。
    const direct = await import('./reset-vouchers')
      .then((m) => m.readDirectUsage())
      .catch(swallow('usage:direct', null))
    if (direct?.available && !isUsageStale(direct)) return direct
    // 会话是这台机器的(键 `local:<tabId>`),不再属于某个窗口 —— 所以随便哪一段都能答,
    // 不用再按 sender 前缀筛。并行问:一次控制请求的往返本来就短,串行只是白等。
    const answers = await Promise.all([...sessions.values()].map((s) => askUsage(s)))
    let best: AccountUsage | null = null
    for (const usage of answers) best = fresherUsage(best, usage)
    // 又能用、又不是自证过期的 —— 交出去。
    if (best?.available && !isUsageStale(best)) return best
    // 一段会话都问不出来 / 问出来的全是旧的,就**自己开一段** idle 会话去问(零 token,见 probeUsage)。
    // 原来这里只在"一段会话都没有"时兜底,于是两种情况下顶部那颗 pill 永远空着:冷启动还没说过话、
    // 以及 getUsage() 因为实验性 API 变形而静默抛异常。两个都撞到过。
    // 新起的进程必然是实时去拉的(实测:新建会话和长驻会话在正常情况下逐次一致)。
    const probed = await probeUsage()
    if (probed?.available && !isUsageStale(probed)) return probed
    // 全军覆没:把最不旧的那份交出去(可能是 available:false —— API key 用户的常态,
    // pill 本来就该消失)。渲染侧的 reconcileUsage 会再挡一次陈旧和抖动。
    return fresherUsage(best, probed)
  }
  // 交出去的同时记一份同步可读的 —— 开会话那一刻灰字闸要用(见 usage-latest.ts)。
  ipcMain.handle(CH.agent.usage, async () => {
    const u = await readUsage()
    noteUsage(u)
    return u
  })

  // ── agent:usage-detail ───────────────────────────────────────────────────────
  // 某个引擎近 7 天的 token 明细。**和上面那条不是一个数据源**:上面是 SDK 的 `/usage`(只给百分比),
  // 这条是扫本机会话日志自己算的。懒加载 usage-ledger —— 它会读几百 MB 文件,没人点开详情
  // 就不该把这个模块拉进启动路径。
  ipcMain.handle(CH.agent.usageDetail, async (_e, source: unknown) => {
    if (!isUsageSource(source)) throw new Error(`不认识的用量来源:${String(source)}`)
    return (await import('./usage-ledger')).usageDetail(source)
  })

  // ── agent:engine-usage ───────────────────────────────────────────────────────
  // 项目绑的引擎自己的额度(Codex)。为什么不并进上面 readUsage、本机和远程怎么分,见 engine-usage.ts。
  ipcMain.handle(CH.agent.engineUsage, (_e, projectId: unknown) => projectEngineUsage(projectId))
  ipcMain.handle(CH.agent.engineDailyUsage, (_e, projectId: unknown) => projectEngineDailyUsage(projectId))

  // ── agent:reset-vouchers ─────────────────────────────────────────────────────
  // 重置券(礼盒)。**又是第三个数据源**:不走会话,主进程拿 CLI 那份 OAuth 凭据只读地直接问
  // `/api/oauth/usage?cedar_ember=1` —— 为什么不能走会话、凭据纪律,见 reset-vouchers.ts 文件头。
  // 节流在那个模块里(5 分钟一次),渲染侧怎么频繁问都只是读缓存。
  ipcMain.handle(CH.agent.resetVouchers, async () => (await import('./reset-vouchers')).readResetVouchers())

  // ── agent:models ─────────────────────────────────────────────────────────────
  // Selectable models (E14). Null when no session exists yet → the renderer keeps
  // its static fallback list.
  //
  // ⚠️ 2026-08-30:桌面这条路加了 `tabId` —— 账号重设计之后不同项目能挂不同账号(P2 的
  //    四层解析),"任意一个活会话答一次就够,账号级、不分 tab"这条 E14 原始假设不再成立,
  //    问的必须是**这个 tab 自己**的会话。`tabId` 缺席只剩两种:设置页按账号问,和
  //    2026-12-24 之前的老手机包(不说是哪一段对话)—— 后者退回老行为,随便挑一个活会话。
  //
  // ⚠️ 手机那条路(远程 op `chat.models`)调的是**同一个 readModels**,经 remoteBridge
  //    (上面的 `selectableModels`)—— 同 readUsage 那条:两条路一分叉,电脑和手机的模型
  //    单子就会不一样(纪律②)。
  // ⚠️ 2026-10-23 加的第三支:**没有活会话时读落盘缓存**(models-cache.ts)。用户报的现象是
  //    "新建会话的模型列表和会话开始之后不是同一张" —— 前者是四行写死的兜底、后者是 SDK 报的
  //    十二行真单子。根子就在这个函数以前的 `?? null`:问不到就交白卷,三端各自退回自己那份
  //    手写兜底。缓存那一份是**上一次真的问到过**的,比手写的近得多。
  //    活会话一答出来立刻盖掉缓存(下面 note 那两处),所以缓存只在"这个账号还一次都没问过"
  //    和"此刻没有活会话"这两种时候露面。
  //
  // ⚠️ 2026-10-26:`tabId` 缺席那支加了一道 `accountId` 过滤。设置页(模型)要按**账号**
  //    (不是按 tab)问某个具体账号的真实单子,没有 tabId 可传——但在那之前这个分支一旦传了
  //    `accountId`,仍然会被循环里"随便哪个活会话先答就用它"的老逻辑抢答:桌面上同时开着
  //    A 账号的会话时,设置页问 B 账号,会把 A 账号的单子当成 B 账号的真实列表返回(两个
  //    账号的模型命名空间不相交,§3.2b),选中就是 400。老手机包从不传 `accountId`,这道
  //    过滤器对它是空判断,行为不变。
  async function readModels(tabId?: string, accountId?: string, runtime?: HarnessRuntime, projectId?: string): Promise<ModelChoice[] | null> {
    if (tabId) {
      const key = sessionKey(tabId)
      // 已经死掉的会话不算:下一句会重建(runTurn),项目换过引擎的话重建在新引擎上,单子不是它那份了。
      const session = sessions.get(key)
      const alive = session?.isAlive?.() === false ? undefined : session
      const live = await alive?.supportedModels()
      if (live && live.length > 0) {
        noteAccountModels(sessionAccounts.get(key) ?? accountId ?? '', live)
        return live
      }
      // 会话绑的账号(有过会话)优先于渲染层带下来的那个:这个 tab 可能还烧着改绑之前的账号。
      const bound = (session && !alive ? '' : sessionAccounts.get(key)) || accountId
      const own = await askEngineModels(bound, runtime, projectId)
      return own ? own.models : cachedAccountModels(bound)
    }
    for (const [key, session] of sessions) {
      if (accountId && sessionAccounts.get(key) !== accountId) continue
      const models = await session.supportedModels()
      if (models && models.length > 0) {
        noteAccountModels(sessionAccounts.get(key) ?? accountId ?? '', models)
        return models
      }
    }
    return cachedAccountModels(accountId)
  }
  /** 能直接问引擎要单子的(Codex)就问它,不等会话。`null` = 没有这种问法(Claude),照旧看缓存;问不到时先看这个账号的缓存。 */
  async function askEngineModels(accountId?: string, runtime?: HarnessRuntime, projectId?: string): Promise<{ models: ModelChoice[] | null } | null> {
    const account = accountId ? accountRecord(accountId) : undefined
    // 会话绑的账号可能还是改绑之前那个引擎的:以账号为准。
    const r = account && !(runtime && ENGINES[runtime].accountProtocols.includes(account.protocol)) ? runtimeOfAccount(account) : runtime
    if (!r || r === 'claude-code') return null
    const { engineModels } = await import('./engine-models')
    const got = await engineModels({ runtime: r, accountId }, projectId)
    if (!got) return null
    return { models: 'models' in got ? got.models : accountId ? cachedAccountModels(accountId) : null }
  }
  const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
  ipcMain.handle(CH.agent.models, (_event, tabId: unknown, accountId: unknown, runtime: unknown, projectId: unknown) =>
    readModels(optStr(tabId), optStr(accountId), isHarnessRuntime(runtime) ? runtime : undefined, optStr(projectId))
  )

  // ── agent:commands-cache ─────────────────────────────────────────────────────
  // 输入框 `/` 菜单的**冷启动兜底**:这条引擎上一次会话报的命令清单(commands-cache.ts)。
  //
  // 什么时候用:标签页刚开、一句话还没说,`commands` 事件自然还没来 —— 而按 `/` 是很多人
  // 说第一句话的方式。会话一建起来,事件那一份立刻整体盖掉这一份(chat-log 的 case 'commands')。
  //
  // 从来没连过的引擎回 `[]` —— 界面的规矩是**不弹菜单、也不解释**:冷启动是正常状态,
  // 而 `/` 本来就能直接发出去(展开是 CLI 那边做的,客户端没有展开逻辑,见方案稿 §5.1)。
  ipcMain.handle(CH.agent.commandsCache, (_event, harnessId: unknown): SlashCommandInfo[] => {
    const key = typeof harnessId === 'string' && harnessId ? harnessId : LOCAL_ENGINE_KEY
    return cachedEngineCommands(key) ?? []
  })

  // ── agent:raw-log ────────────────────────────────────────────────────────────
  // Recent raw SDK messages of one tab's session (「技术信息」panel, E17).
  ipcMain.handle(CH.agent.rawLog, (_event, tabId: unknown): RawLogEntry[] => {
    if (typeof tabId !== 'string') return []
    return sessions.get(sessionKey(tabId))?.rawLog() ?? []
  })

  // ── agent:context-usage ──────────────────────────────────────────────────────
  // 「记忆」表点开后的分项。没有活会话 → null(界面说"没测到"),不去为了量一下拉起一个 CLI ——
  // 那样量到的是一段空会话,和这个标签的对话没关系。
  ipcMain.handle(CH.agent.contextUsage, async (_event, tabId: unknown) => {
    if (typeof tabId !== 'string') return null
    const session = sessions.get(sessionKey(tabId))
    if (!session || session.isAlive?.() === false) return null
    return (await session.getContextUsage?.()) ?? null
  })

  // ── agent:stop-task ──────────────────────────────────────────────────────────
  // 单独停掉一个子代理 / 后台任务。只回"请求发出去没有";那一行的状态由随后的 stopped 事件翻。
  ipcMain.handle(CH.agent.stopTask, async (_event, tabId: unknown, taskId: unknown) => {
    if (typeof tabId !== 'string' || typeof taskId !== 'string' || !taskId || taskId.length > 200) {
      return { ok: false, error: '无效的停止请求。' }
    }
    const session = sessions.get(sessionKey(tabId))
    if (!session || session.isAlive?.() === false) return { ok: false, error: '这个对话的会话已经结束,没有在跑的任务。' }
    if (!session.stopTask) return { ok: false, error: '这个引擎不支持单独停止任务。' }
    return session.stopTask(taskId)
  })

  // ── agent:side-question / agent:side-cancel ─────────────────────────────────
  // 「岔开问一句」。**只接活会话**,不为了问一句去拉起一段:建会话那条路(runTurn)带着账号改绑、
  // 目录兜底、"没配模型"拦截一整套判断,绕开它单独建出来的会话下一句还会被 runTurn 拿去复用 ——
  // 那就是一段档位/账号可能不对的会话在替人干活。所以本次启动后还没说过话的标签,这里照实拒。
  const sideAborts = new Map<string, AbortController>()
  ipcMain.handle(CH.agent.sideQuestion, async (_event, tabId: unknown, reqId: unknown, question: unknown, history: unknown): Promise<SideAnswer> => {
    if (typeof tabId !== 'string' || !isCorrelationId(reqId)) return { ok: false, error: '无效的侧问请求。' }
    if (typeof question !== 'string' || !question.trim() || question.length > SIDE_QUESTION_MAX) {
      return { ok: false, error: `问题为空或太长(上限 ${SIDE_QUESTION_MAX} 字)。` }
    }
    const turns = coerceSideHistory(history)
    if (!turns) return { ok: false, error: `前面几轮的记录形状不对或太多(上限 ${SIDE_HISTORY_MAX} 轮)。` }
    const session = sessions.get(sessionKey(tabId))
    if (!session || session.isAlive?.() === false) {
      return { ok: false, error: '这个对话现在没有连着的会话(本次启动后还没说过话,或者已经结束)—— 先在主对话里发一句,接上之后就能岔开问了。' }
    }
    if (!session.askSide) return { ok: false, error: '这个引擎不支持侧问。' }
    const key = `${tabId}\u0000${reqId}`
    sideAborts.get(key)?.abort() // 同一个把手重发:旧的那条作废
    const ac = new AbortController()
    sideAborts.set(key, ac)
    try {
      return await session.askSide(question, turns, ac.signal)
    } finally {
      if (sideAborts.get(key) === ac) sideAborts.delete(key)
    }
  })
  ipcMain.handle(CH.agent.sideCancel, (_event, tabId: unknown, reqId: unknown): void => {
    if (typeof tabId !== 'string' || !isCorrelationId(reqId)) return
    sideAborts.get(`${tabId}\u0000${reqId}`)?.abort()
  })
}
