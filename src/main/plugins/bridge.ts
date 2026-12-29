// 插件 ⇄ 核心的桥(第 2 期):把插件在宿主进程里登记的「外部集成 / 会话工具 / 关注条目 / 待办读写」
// 接到核心现有的插槽上 —— 核心那一侧一行都不知道对面是插件。
//
//   · 外部集成:插件 `ctx.integration.register(...)` 之后,这里往 integrations/registry 里挂一个**代理**
//     `Integration`。registry 的同步方法(connected / layerOn / badges / toolClass / describeTool)读插件推来的
//     快照(方案 §4.2:「插件推快照,主进程缓存」);异步方法(section / settings / layer / runAction)转成 `call`。
//   · 会话工具:插件 `ctx.tools.register([...])` 只把元数据(名字、说明、JSON Schema、class)发过来,`run` 留在宿主里。
//     每开一个会话,这里起一台代理 MCP server(低层 `tools/list` / `tools/call`,Schema 原样透传、不经 zod;
//     方案 §4.12.1 spike 验过),`tools/call` 转成一条 `call`,中止会话时发 `cancel`。
//   · 待办:`tasks.snapshot` 给宿主建镜像;之后核心每次改待办,把新快照推给所有声明了 `tasks.read` 的插件。
//   · 秘书 chip:插件 `ctx.actions.chips([...])` 只把 id / 文案发过来,渲染层把它们和内置的那几颗一起抽样;
//     点了经 `runChip` 转成一条 `call`。不进 registry —— 只有 chip 的插件不该在设置左栏里冒出一页。
//
// 这个文件不碰 electron —— 真东西(registry、广播、关注抽屉、待办、shell)从 deps 进来,单测用假的。
//
// 几条不变量(由这里强制,插件说什么都不算):
//   · `integrationId` 一律是插件 id:插件发来的对象里写了别的也会被覆盖。
//   · 秘书会话只挂 `butler: true` 的那几条。其中的写工具(或没写 class 的)挂上了也要过档位:
//     「只看不动」拒,另两档放行(butler-permissions 的 integrationButlerWrite)。没标 `butler` 的写工具任何档都拒。
//   · 插件停了(宿主换代 / 激活失败 / 崩溃):代理从 registry 摘掉,它的关注条目清空,界面重拉。

import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Integration, IntegrationCtx } from '../integrations/registry'
import type { AttentionActionResult, AttentionItem, ReplyDraft } from '../../shared/butler'
import { CHIP_SLOTS } from '../../shared/butler'
import { redactSecrets } from '../git-redact'
import type {
  IntegActionRequest,
  IntegActionResult,
  IntegBadge,
  IntegDialog,
  IntegPrompt,
  IntegSettingsPage
} from '../../shared/integrations'
import type { PluginCapability, PluginChipRun, PluginChipView, PluginContributions, PluginPanelAt, PluginWebLogin, TagStampView } from '../../shared/plugins'
import { urlScheme } from '../../shared/plugins'
import type { OrgTask, TasksSnapshot } from '../../shared/tasks'
import type { ActivityEvidence } from '../../shared/activity'
import type { AccountUsage } from '../../shared/agent'
import { isUsageStale } from '../../shared/usage'
import { localYmd, type DayInfo } from '../../shared/workcal'
import type { WorkSpan } from '../../shared/task-capacity'
import type { WeatherTodayResult } from '../weather-today'
import type { PromptFragment, PromptSlot } from '../butler-prompt-fragments'
import type { PeriodicJobSpec } from '../butler-jobs'
import type { AskpassStepRule, BashNoteRule, BashRedlineRule } from '../bash-policy'
import type { MirrorBatch, MirrorTagEntry } from '../task-mirror'
import type { ModelImage } from '../model-image'
import type { DraftSendResult, DraftSender } from '../reply-draft-senders'
import type { EvidenceProvider, ProvidedEvidence } from '../evidence-sources'
import type { ForegroundProvider, ForegroundSample, ImAppRule } from '../foreground-sources'
import { sanitizeTerminalOpen, type PluginTerminalResult } from './terminal'
import { sanitizeCatalog, sanitizeUsage, type AccountProviderEntry } from '../account-providers'
import { PLUGIN_ATTENTION_MAX, pluginAttentionId, pluginRunId, sanitizePluginAttention } from './attention'
import { sanitizeMirrorBatch, sanitizeMirrorTags } from './mirror'
import { sanitizeBadges, sanitizeDialog, sanitizeLayer, sanitizePrompt, sanitizeSettingsPage } from './integ-sanitize'
import { createPanels, type PanelHost, type PluginPanelsMain } from './panels'
import { describeMatcher, sanitizeAskpassSteps, sanitizeBashPolicy, ASKPASS_MAX_STEPS, POLICY_MAX_RULES } from './policy'
import type { ApiTable } from './capabilities'
import type { AgentReadRequest } from './agent-read'
import type { PluginSessionsHost } from './agent-session'
import type { WebLoginRequest } from './web-login'
import {
  AGENT_READ_DEFAULT_TIMEOUT_MS,
  AGENT_READ_MAX_TIMEOUT_MS,
  ACCOUNT_FETCH_TIMEOUT_MS,
  ACCOUNT_LOGIN_TIMEOUT_MS,
  ATTENTION_RUN_TIMEOUT_MS,
  DRAFT_SEND_TIMEOUT_MS,
  EVIDENCE_PROVIDE_TIMEOUT_MS,
  FOREGROUND_TIMEOUT_MS,
  CALL_ACCOUNT,
  CALL_ATTENTION_RUN,
  CALL_ACTION,
  CALL_CHIP,
  CALL_DRAFT_SEND,
  CALL_EVIDENCE_PROVIDE,
  CALL_FOREGROUND,
  CALL_JOB,
  CALL_LAYER,
  CALL_QUIT,
  CALL_SECTION,
  CALL_SETTINGS,
  CALL_TOOL,
  CALL_TOOL_DESCRIBE,
  CHIP_TIMEOUT_MS,
  EVENT_AGENT_PROGRESS,
  EVENT_APP_FOCUS,
  EVENT_SCREEN_LOCK,
  EVENT_TASKS_CHANGED,
  JOB_RUN_TIMEOUT_MS,
  LLM_ASK_DEFAULT_TIMEOUT_MS,
  LLM_ASK_MAX_TIMEOUT_MS
} from './protocol'

export type ToolClass = 'read' | 'write' | 'local'

type ToolContentBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

export interface ToolMeta {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  class?: ToolClass
  butler?: boolean
}

interface IntegMeta {
  name: string
  glyph: string
  alias?: string
  page?: IntegSettingsPage
  has: { section: boolean; settings: boolean; layer: boolean; runAction: boolean }
}

interface State {
  connected: boolean
  layer: boolean
  badges: Record<string, IntegBadge[]>
  bulkActions: Array<{ id: string; label: string }>
}

interface Entry {
  id: string
  mcpKey: string
  integ: IntegMeta | null
  tools: ToolMeta[]
  state: State
  /** describeTool 的缓存:`tool\0JSON(input)` → 文案。只留最近几十条。 */
  described: Map<string, { title: string; summary: string } | null>
  proxy: Integration
}

export interface BridgeDeps {
  /** 主进程调插件。`signal` 中止时发 cancel。 */
  call(plugin: string, method: string, params: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>
  /** 推一条事件给宿主里的某个插件。宿主没在跑就丢掉。 */
  notify(plugin: string, name: string, payload: unknown): void
  /** 当前这一代宿主里这个插件的能力;不在名单里 = null。 */
  capsOf(plugin: string): readonly PluginCapability[] | null
  /** 当前这一代宿主的加载名单。 */
  running(): string[]
  /** 清单里的名字和 mcpKey(给只有工具、没登记界面的插件用)。 */
  manifestOf(plugin: string): { name: string; mcpKey?: string; agentModel?: 'opus'; webLogin?: PluginWebLogin; externalSchemes?: string[] } | null
  /** 插件面板要的:项目信息,和往窗口发的那几条。 */
  panels: PanelHost
  registry: { register(i: Integration): void; unregister(id: string): void; byId(id: string): Integration | undefined }
  /** 「界面要重拉」(核心那边自己合并 150ms)。 */
  /** 这个插件的集成要重拉(integrations/index.ts 的 changedSoon)。 */
  changed(integrationId: string): void
  /** 插件 chip 的名单变了(渲染层重取 `chips()`)。 */
  chipsChanged(): void
  /** 插件声明的图章变了(渲染层重取 `stamps()`)。 */
  stampsChanged(): void
  prompt(p: IntegPrompt): void
  attention(owner: string, items: AttentionItem[]): void
  /** 关注条目 run 按钮的执行者表(butler-attention.ts 的 `registerAttentionRunner`)。返回注销函数。 */
  registerAttentionRunner(runId: string, fn: (item: AttentionItem) => Promise<AttentionActionResult>): () => void
  /** 秘书在当前权限档下能不能用这个工具(butler-permissions 的 decideButlerTool)。 */
  butlerCan(tool: string): boolean
  /** 替用户跟秘书说一句(butler-ipc 的 sendToButler,桌面和手机同一条路)。 */
  askButler(text: string): void
  /** `llm.ask` 里 `{{user}}` 展开成什么(「一位 SRE」/「他」)。职位本身不交给插件。 */
  userClause(): string
  tasks: {
    snapshot(): TasksSnapshot
    update(id: unknown, patch: unknown): OrgTask | null
    add(input: unknown): OrgTask
  }
  openExternal(url: string): Promise<void>
  log(plugin: string | null, level: 'info' | 'warn' | 'error', text: string): void
  /** `llm.ask`:核心的 askOnce(一轮、无工具)。`images` 已经规范化好(model-image.ts)。 */
  ask(slot: LlmSlot, prompt: string, timeoutMs: number, images: ModelImage[]): Promise<string>
  /** `agent.read`:只能看代码的 AI 会话(agent-read.ts)。 */
  agentRead(req: AgentReadRequest): Promise<string>
  /** `agent.session`:替插件开对话、往对话里发消息(agent-session.ts)。能碰哪几段在这个文件里管。 */
  sessions: PluginSessionsHost
  /** `web.login`:弹登录窗口(web-login.ts)。 */
  webLogin(req: WebLoginRequest): Promise<string | null>
  /** 一张原始图片 → 能交给模型的样子(主进程里是 model-image-native 的 prepareImage)。 */
  prepareImage(raw: Buffer): ModelImage | { error: string }
  /** `notify`:核心的 notifyEvent。key 已经加好前缀。 */
  notice(n: { key: string; title: string; body: string; level?: 'info' | 'warn'; banner: boolean; attentionItem: boolean; panel?: PluginPanelAt }): void
  /** `inbox.propose`:核心的 addProposals。回实际放进去的那几条(id + 落库后的标题)。 */
  propose(drafts: Array<{ title: string; notes?: string; scheduled?: string; deadline?: string; tags?: string[] }>, source: string): Array<{ id: string; title: string }>
  /**
   * `drafts`:待发草稿。草稿表是核心的(butler.ts),发送者表在 reply-draft-senders.ts。
   * `list` / `markAnswered` 只碰这个插件看得见的那几条(自己起草的 + 归它发的旧草稿)。
   */
  drafts: {
    add(owner: string, input: { messageId: string; text: string; chatId?: string; chatName?: string; quote?: string }): { ok: boolean; draft?: ReplyDraft; reason?: string }
    list(owner: string): ReplyDraft[]
    markAnswered(owner: string, ids: string[]): number
    registerSender(owner: string, name: string, send: DraftSender): () => void
  }
  /** `evidence`:整份替换这个插件的活动证据。 */
  evidence(owner: string, items: ActivityEvidence[]): void
  /** `evidence.provide`:登记对账前现拉的提供者(evidence-sources 的 registerEvidenceProvider)。回注销函数。 */
  registerEvidenceProvider(owner: string, fn: EvidenceProvider): () => void
  /** `evidence.meeting`:此刻在不在会里(evidence-sources 的 setMeetingState)。 */
  meeting(owner: string, state: { topic: string } | null): void
  /** `evidence.imApps`:整份替换这个插件声明的 IM 应用规则(foreground-sources 的 setImApps)。空表 = 撤。 */
  imApps(owner: string, rules: ImAppRule[]): void
  /** `foreground.provide`:登记采样器每跳问的「前台是谁」(foreground-sources 的 registerForegroundProvider)。回注销函数。 */
  registerForegroundProvider(owner: string, fn: ForegroundProvider): () => void
  /** `tools.supersede`:整份替换这个插件认领的 Claude Code MCP 服务器名(mcp-supersede 的 setSupersededServers)。 */
  supersede(owner: string, by: string, names: string[], reason: string): void
  /** `memory.feedback`:这个插件看得见的那几条裁决拼成的示范(按来源过滤,见 memory.feedbackHintsFor)。 */
  feedbackHints(owner: string): string
  /** `prompt`:往秘书系统提示的片段表里登记一段。回注销函数。 */
  registerPrompt(id: string, slot: PromptSlot, fn: PromptFragment): () => void
  /** `jobs`:整份替换这个插件的秘书后台任务(id 已经加好前缀)。 */
  jobs(owner: string, list: PeriodicJobSpec[]): void
  /** `tasks.mirror`:核心的 syncMirror(落库 + 窗口内撤销)。 */
  mirror(batch: MirrorBatch): { added: number; updated: number; removed: number; kept: number }
  /** `tasks.mirrorTags.set`:整份替换这个插件声明的镜像派生标签(task-mirror 的 setMirrorTags),回当场补上了几条。空表 = 撤。 */
  mirrorTags(owner: string, entries: MirrorTagEntry[]): { applied: number }
  /**
   * `terminal.open`:开一路核心终端(plugins/terminal.ts)。`claudeArgs` 给了就由核心拼上自带那份
   * claude 的路径。插件停了 `closeAllOf` 收掉它那一路。
   */
  /** `account.provider`:整份替换这个插件登记的接入方式(account-providers.ts)。 */
  accounts: { set(owner: string, list: AccountProviderEntry[]): void; clear(owner: string): void }
  terminal: {
    open(req: { plugin: string; owner: string; title: string; command?: string; claudeArgs?: string[]; env: Record<string, string> }): Promise<PluginTerminalResult>
    closeAllOf(plugin: string): void
  }
  /** `bash.policy` / `askpass.provider`:整份替换这个插件的收紧型策略快照(bash-policy.ts)。 */
  policy: {
    setBash(owner: string, rules: { redlines: BashRedlineRule[]; notes: BashNoteRule[] }): void
    setAskpass(owner: string, steps: AskpassStepRule[]): void
    clear(owner: string): void
    of(owner: string): { redlines: BashRedlineRule[]; notes: BashNoteRule[]; askpass: AskpassStepRule[] } | undefined
  }
  /** `usage.read`:核心手里现成的那份额度 + 收下它的时刻(usage-latest 的 latestUsageNoted)。不发请求。 */
  usage(): { usage: AccountUsage; at: number } | null
  /** `workcal.read`:`ms` 那天是什么日子(shared/workcal 的 dayInfo)+ 设置里的工作时间段。 */
  workday(ms: number): { info: DayInfo; spans: readonly WorkSpan[] }
  /** `weather.read`:按 Selena 的城市设置取今天天气(suggestions-context 的 todayWeather,30 分钟缓存在 weather-today.ts)。 */
  weather(): Promise<WeatherTodayResult>
  /** 测试换时钟(notify 节流)。 */
  now?(): number
  /** 插件登记的工具 / 提示片段变了(设置 → 插件管理 详情页要重拉)。 */
  contributionsChanged?(): void
}

/** account.provider:每插件几种接入方式。 */
export const ACCOUNT_PROVIDERS_MAX = 4
const ACCOUNT_PROVIDER_ID_RE = /^[a-z0-9_-]{1,40}$/

export type LlmSlot = 'plugin' | 'scan' | 'reply' | 'alarm'
const LLM_SLOTS: readonly LlmSlot[] = ['plugin', 'scan', 'reply', 'alarm']
/**
 * prompt 能力上限:每插件几段、合计多少字。段数按「一对 whenTool / unlessTool 算两段」定 —— IM 插件那份按权限
 * 二选一的有四处,成对写就是 11 段,而同一时刻出现的不过一半;字数才是真正压着提示词长度的那道闸。
 */
export const PROMPT_MAX_FRAGMENTS = 16
export const PROMPT_MAX_CHARS = 4000
/** notify 节流:每插件每分钟几条。 */
export const NOTIFY_PER_MINUTE = 6
/** inbox.propose 一次最多几条。 */
export const PROPOSE_MAX = 20
/** evidence.provide:一次最多收几条上卡的 / 几条只进提示词的;每条多长。 */
export const PROVIDE_ITEMS_MAX = 2000
export const PROVIDE_NOTES_MAX = 500
export const NOTE_TEXT_MAX = 300
const NOTE_WHERE_MAX = 60
/** evidence.meeting:会议主题最长多少字。 */
export const MEETING_TOPIC_MAX = 120

/** 插件现拉回来的证据 → 核心认的样子。时间认不出的、没字的丢掉;`source` 由核心填成插件名(同 evidence.set)。 */
function sanitizeProvided(v: Record<string, unknown>, source: string): ProvidedEvidence {
  const items: ActivityEvidence[] = []
  for (const it of (Array.isArray(v.items) ? v.items : []).slice(0, PROVIDE_ITEMS_MAX).map(obj)) {
    const at = typeof it.at === 'string' ? Date.parse(it.at) : NaN
    const label = str(it.label, 120)
    const kind = str(it.kind, 20)
    if (Number.isFinite(at) && label && kind) items.push({ at: new Date(at).toISOString(), kind, label, source })
  }
  const notes: ProvidedEvidence['notes'] = []
  for (const n of (Array.isArray(v.notes) ? v.notes : []).slice(0, PROVIDE_NOTES_MAX).map(obj)) {
    const at = typeof n.at === 'string' ? Date.parse(n.at) : NaN
    const text = str(n.text, NOTE_TEXT_MAX)?.trim()
    if (Number.isFinite(at) && text) notes.push({ at: new Date(at).toISOString(), where: str(n.where, NOTE_WHERE_MAX) ?? source, text })
  }
  return { items, notes }
}

/** evidence.imApps:每插件几条规则;每条几段 bundle id / 几个名字;显示名多长。 */
export const IM_RULES_MAX = 8
export const IM_MATCH_MAX = 8
export const IM_LABEL_MAX = 20

/** 插件声明的 IM 规则 → 核心认的样子。没 label、或两样匹配条件都空的丢掉(空规则会匹配一切)。 */
export function sanitizeImApps(raw: unknown): ImAppRule[] {
  const out: ImAppRule[] = []
  for (const r of (Array.isArray(raw) ? raw : []).slice(0, IM_RULES_MAX).map(obj)) {
    const label = str(r.label, IM_LABEL_MAX)?.trim()
    const list = (v: unknown, max: number): string[] =>
      (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, IM_MATCH_MAX).map((x) => x.trim().slice(0, max))
    const bundleIdContains = list(r.bundleIdContains, 100).map((x) => x.toLowerCase())
    const names = list(r.names, 80)
    if (label && (bundleIdContains.length || names.length)) out.push({ label, bundleIdContains, names })
  }
  return out
}

/** foreground:App 名 / bundle id / 标签页和窗口的标题多长(标题按 code point 数,不切坏 emoji)。 */
export const FG_APP_MAX = 80
export const FG_BUNDLE_MAX = 200
export const FG_TITLE_MAX = 120
/**
 * 只认主机名(可带端口;IPv6 字面量带方括号)。插件给了整条 URL、带路径或查询串的,宁可当没读到也不落盘。
 * 空串放行:空白页 / 新标签页解析不出 host,浏览器那一支照样算读到了(和搬出核心之前一样)。
 */
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/

const oneLine = (v: unknown): string => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
const clipTitle = (s: string): string => [...s].slice(0, FG_TITLE_MAX).join('')

/** 窗口标题。先抹再截:反过来的话,一个被截断的 token 就对不上密钥的形状了。 */
function windowTitle(v: unknown): string {
  const bare = redactSecrets(oneLine(v)).text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi, (u) => {
    try {
      return new URL(u).host
    } catch {
      return ''
    }
  })
  return clipTitle(oneLine(bare))
}

/**
 * 插件回的「前台是谁」→ 核心认的样子。插件给的一律不可信:
 *  - 没有 App 名 ⇒ 整个回答作废(null,这一跳记「没采到」);
 *  - 标签页的 host 不是干净的主机名 ⇒ 当读的时候出错(`error`),不把可能带着路径 / 查询串的东西写进时间线;
 *  - 标题去掉控制字符、压成一行、截到 120 个字;
 *  - 窗口标题(`title`)另外过两道:URL 只留主机名、密钥抹掉。终端的窗口标题常常就是正在跑的那条命令,
 *    地址和 token 会原样出现在里面;浏览器标签页的标题是网页自己起的,不走这两道。
 *    和应用名一样的(微信、飞书的主窗口)不带 —— 那不是信息。
 */
export function sanitizeForeground(raw: unknown): ForegroundSample | null {
  const v = obj(raw)
  const app = str(v.app, FG_APP_MAX)?.trim()
  if (!app) return null
  const bundleId = str(v.bundleId, FG_BUNDLE_MAX)?.trim()
  const title = windowTitle(v.title)
  const out: ForegroundSample = { app, ...(bundleId ? { bundleId } : {}), ...(title && title !== app ? { title } : {}) }
  if (v.tab === undefined || v.tab === null) return out
  const t = obj(v.tab)
  if (t.status === 'ok') {
    const host = typeof t.host === 'string' ? t.host.trim().toLowerCase() : null
    const tabTitle = clipTitle(oneLine(t.title))
    out.tab = host !== null && (host === '' || (host.length <= 253 && HOST_RE.test(host))) ? { status: 'ok', host, title: tabTitle } : { status: 'error' }
  } else if (t.status === 'denied' || t.status === 'unsupported') out.tab = { status: t.status }
  else out.tab = { status: 'error' }
  return out
}

/** drafts:每次 markAnswered 最多几个 id。 */
export const DRAFT_IDS_MAX = 100

/** 核心的草稿 → 插件看到的样子(字段名换成和厂商无关的)。 */
function draftView(d: ReplyDraft): Record<string, unknown> {
  return {
    id: d.id,
    ref: d.messageId,
    to: d.chatName,
    thread: d.chatId,
    quote: d.quote,
    text: d.text,
    createdAt: d.createdAt,
    ...(d.answeredAt ? { answeredAt: d.answeredAt } : {})
  }
}

/** evidence:每插件最多几条、只留多少天。 */
export const EVIDENCE_MAX = 2000
export const EVIDENCE_MAX_DAYS = 31
/** llm.ask 的 prompt 上限(字符)。再长多半是把整份数据塞进来了,该在插件里先筛。 */
export const LLM_PROMPT_MAX = 200_000
/** agent.read:每个插件同时最多几段;一次最多核对几个提交。 */
export const AGENT_READS_MAX = 2
export const AGENT_REVS_MAX = 20
/** agent.session:一条最多多少字、聊天里显示的那句最多多少字、每小时几条(含新开的)。 */
export const SESSION_TEXT_MAX = 20_000
const SESSION_SHOWN_MAX = 200
export const SESSION_SENDS_PER_HOUR = 60
/** llm.ask 一次最多带几张图;插件交来的单张原图最大多少字节(base64 解开后)。 */
export const LLM_IMAGES_MAX = 3
export const PLUGIN_IMAGE_RAW_MAX = 10 * 1024 * 1024
/** 插件工具一次结果里最多几张图。 */
export const TOOL_RESULT_IMAGES_MAX = 8
/** llm.ask 里这个占位由核心换成「一位 <职位>」/「他」—— 判断要知道用户是干什么的,但职位不交给插件。 */
export const LLM_USER_PLACEHOLDER = '{{user}}'
/** 关注条目 run 回的 ask 最长多少字(会原样成为用户气泡)。 */
export const ATTENTION_ASK_MAX = 8000
/**
 * run 按钮按下时,核心替插件预先问好的「秘书这一档能不能用」:插件自己登记的工具全问,外加这几个内置的。
 * 插件拼"去查一下"那段话时据此改口 —— 提示里不许点名一个会被拒的工具。
 */
export const BUTLER_CAN_BUILTINS = ['Bash', 'Read', 'Write', 'Edit', 'WebFetch', 'WebSearch'] as const

/** workcal.day 的 date 参数。 */
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/** jobs:每插件几条。 */
export const JOBS_PER_PLUGIN = 8
const JOB_ID_RE = /^[a-z0-9_-]{1,40}$/
const DAILY_AT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

/** 插件交来的后台任务声明 → 核心的周期任务。不合规的整条丢(名字回给调用方记日志)。`run` 由调用方补。 */
export function sanitizeJobs(raw: unknown): { jobs: Array<Omit<PeriodicJobSpec, 'run' | 'source' | 'id'> & { id: string }>; dropped: string[] } {
  const list = Array.isArray(raw) ? raw : []
  const jobs: Array<Omit<PeriodicJobSpec, 'run' | 'source' | 'id'> & { id: string }> = []
  const dropped: string[] = []
  const seen = new Set<string>()
  const intIn = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi
  for (const r of list) {
    const o = obj(r)
    const id = typeof o.id === 'string' ? o.id : ''
    const name = str(o.name, 40)
    const description = str(o.description, 400)
    const daily = typeof o.dailyAt === 'string' ? DAILY_AT_RE.exec(o.dailyAt) : null
    const every = intIn(o.everyMin, 1, 1440) ? o.everyMin : undefined
    // 节拍恰好二选一;retryMin 写了就得合规(写错了静默丢掉,插件作者会以为失败了会重试)。
    const hasEvery = o.everyMin !== undefined
    const hasDaily = o.dailyAt !== undefined
    const okBeat = hasEvery !== hasDaily && (!hasEvery || every !== undefined) && (!hasDaily || !!daily)
    const okRetry = o.retryMin === undefined || intIn(o.retryMin, 1, 60)
    if (!JOB_ID_RE.test(id) || seen.has(id) || !name || !description || !okBeat || !okRetry || jobs.length >= JOBS_PER_PLUGIN) {
      dropped.push(id || '(没 id)')
      continue
    }
    seen.add(id)
    jobs.push({
      id,
      name,
      description,
      ...(every !== undefined ? { everyMin: every } : {}),
      ...(daily ? { dailyAt: { hour: Number(daily[1]), min: Number(daily[2]) } } : {}),
      ...(o.retryMin !== undefined ? { retryMin: o.retryMin as number } : {})
    })
  }
  return { jobs, dropped }
}

/** 插件后台任务在核心注册表里的 id。前缀隔开核心的和别的插件的。 */
export const pluginJobId = (plugin: string, id: string): string => `plugin:${plugin}:${id}`

/** 卡上的人话最多等这么久。等不到就退回原始参数,不让权限卡被一个插件卡住。 */
export const DESCRIBE_TIMEOUT_MS = 1_500
const DESCRIBE_CACHE_MAX = 64

export function defaultMcpKey(id: string): string {
  return `plugin_${id.replace(/-/g, '_')}`
}

const has = (caps: readonly PluginCapability[] | null, c: PluginCapability): boolean => !!caps && caps.includes(c)

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function str(v: unknown, max = 200): string | undefined {
  return typeof v === 'string' && v ? v.slice(0, max) : undefined
}

const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/

export function sanitizeTools(raw: unknown): { tools: ToolMeta[]; dropped: string[] } {
  const list = Array.isArray(raw) ? raw : []
  const tools: ToolMeta[] = []
  const dropped: string[] = []
  const seen = new Set<string>()
  for (const r of list.slice(0, 200)) {
    const o = obj(r)
    const name = typeof o.name === 'string' ? o.name : ''
    const schema = obj(o.inputSchema)
    if (!TOOL_NAME_RE.test(name) || seen.has(name) || typeof o.description !== 'string' || schema.type !== 'object') {
      dropped.push(name || '(没名字)')
      continue
    }
    seen.add(name)
    const cls = o.class === 'read' || o.class === 'write' || o.class === 'local' ? o.class : undefined
    tools.push({ name, description: o.description, inputSchema: schema, ...(cls ? { class: cls } : {}), ...(o.butler === true ? { butler: true } : {}) })
  }
  return { tools, dropped }
}

/** 这台会话该看见哪些工具:秘书只看作者点名 `butler` 的(写的也挂,调用时按档位判)。 */
export function toolsFor(tools: ToolMeta[], butler: boolean): ToolMeta[] {
  return butler ? tools.filter((t) => t.butler) : tools
}

export interface PluginBridge {
  api: ApiTable
  /** 插件面板(能力 `ui.panel`)。 */
  panels: PluginPanelsMain
  /** 核心改了待办:推给所有声明了 tasks.read 的插件。 */
  tasksChanged(): void
  /** 插件停了:摘代理、清关注条目。 */
  down(plugin: string): void
  /** 测试 / 诊断用。 */
  entry(plugin: string): Readonly<Entry> | undefined
  /** 现在该出现在秘书简报那排里的插件 chip。 */
  chips(): PluginChipView[]
  /** 此刻在跑、有 tasks.write 的插件声明的图章(`tasks.mirrorTags.stamps`)。 */
  stamps(): TagStampView[]
  /** 点了一颗。永不抛:办不成也落成一句回执。 */
  runChip(key: string): Promise<PluginChipRun>
  /** 窗口焦点变了:推给声明了 `events` 的插件。 */
  focusChanged(focused: boolean): void
  /** 电脑锁屏 / 解锁:真变了才推给声明了 `events` 的插件。 */
  screenLockChanged(locked: boolean): void
  /** 插件刚激活好:屏此刻锁着就补发一次 `screen.lock` —— 锁屏期间宿主重启过的话,它错过了那一下。 */
  activated(plugin: string): void
  /** 这个插件现在往秘书提示里登记的原文(设置 → 插件管理 详情页公示)。 */
  promptOf(plugin: string): Array<{ slot: PromptSlot; lines: string[]; whenTool?: string; unlessTool?: string }>
  /** 详情页公示用:它此刻挂着的提示原文和工具。没在跑 = undefined。 */
  contributionsOf(plugin: string): PluginContributions | undefined
  /** 有没有正在跑的插件登记了退出回调(`ctx.onQuit`)。 */
  hasQuitHooks(): boolean
  /**
   * 退出前:按依赖逆序一个一个等插件的退出回调,合计不超过 `budgetMs`。永不抛 —— 一个插件收尾失败 / 超时
   * 只记日志,不挡后面的,也不挡退出。
   */
  runQuitHooks(budgetMs: number): Promise<void>
}

const CHIP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/
const CHIPS_PER_PLUGIN = 4
/** 插件交来的一颗 chip(过了校验的)。 */
type ChipDecl = { id: string; label: string; busyLabel?: string; suggestSlot?: number }
/** 一个插件最多声明几枚图章(`tasks.mirrorTags.stamps`)。 */
const STAMPS_PER_PLUGIN = 4
type StampDecl = { tag: string; label: string; hint?: string }

export function createPluginBridge(deps: BridgeDeps): PluginBridge {
  const entries = new Map<string, Entry>()
  /** 插件 id → 它交的 chip(只留合规的)。 */
  const chipsBy = new Map<string, ChipDecl[]>()
  /** 插件 id → 它声明的图章(只留合规的)。 */
  const stampsBy = new Map<string, StampDecl[]>()
  /** 插件 id → 它登记的提示片段(原文 + 注销函数)。 */
  const promptBy = new Map<string, { list: Array<{ slot: PromptSlot; lines: string[]; whenTool?: string; unlessTool?: string }>; off: Array<() => void> }>()
  /** 插件 id → 它正在跑的只读会话(号 → 中止)。 */
  const agentRuns = new Map<string, Map<string, AbortController>>()
  /** 插件 id → 它碰得到的对话:它自己开的、调用过它工具的。只在内存里。 */
  const sessionsOf = new Map<string, Set<string>>()
  /** 插件 id → 最近一小时里往对话发消息的时刻(节流)。插件重启不清:重启一下就能再发 60 条等于没限。 */
  const sessionTimes = new Map<string, number[]>()
  /** 插件 id → 正开着的登录窗口。 */
  const logins = new Map<string, { ac: AbortController; done: Promise<string | null> }>()
  /** 插件 id → 最近一分钟里发通知的时刻(节流)。 */
  const noticeTimes = new Map<string, number[]>()
  /** 插件 id → 它当前关注条目的 id(notify 的 attentionItem 要对得上)。 */
  const attentionIds = new Map<string, Set<string>>()
  /** 插件 id → 替它登记过的 run 执行者(插件那头的原始名字 → 注销函数)。插件停了全注销。 */
  const attentionRuns = new Map<string, Map<string, () => void>>()
  /** 有没有往这个插件名下放过证据(down 时只清放过的,省一次重算)。 */
  const evidenceOwners = new Set<string>()
  /** `evidence.provide` 登记的提供者:插件 → 注销函数。 */
  const evidenceProviders = new Map<string, () => void>()
  /** 推过「在会里」的插件(停了要替它推一次 null)。 */
  const meetingOwners = new Set<string>()
  /** 声明过 IM 规则的插件(停了要替它撤)。 */
  const imAppOwners = new Set<string>()
  let screenLocked = false
  /** `foreground.provide` 登记的提供者:插件 → 注销函数。 */
  const foregroundProviders = new Map<string, () => void>()
  /** 用 `tools.supersede` 认领过服务器的插件(停了要替它撤掉)。 */
  const superseding = new Set<string>()
  /** `drafts.onSend` 登记的发送者:插件 → 注销函数。 */
  const draftSenders = new Map<string, () => void>()
  const policyOwners = new Set<string>()
  /** 镜像来源名 → 占着它的插件。一个 kind 同时只归一个插件:两个插件交替同步同一片,会互相把对方的条目当成「没了」撤掉。 */
  const mirrorKinds = new Map<string, string>()
  /** 登记过账号接入方式的插件(停了要撤)。 */
  const accountOwners = new Set<string>()
  /** 调过 tasks.mirrorTags.set(非空)的插件:停了要撤它的派生器。 */
  const mirrorTagOwners = new Set<string>()
  /** 登记过后台任务的插件(down 时只清登记过的)。 */
  const jobOwners = new Set<string>()
  /** 登记过退出回调的插件。 */
  const quitHooks = new Set<string>()
  const now = (): number => deps.now?.() ?? Date.now()

  function grantSession(plugin: string, session: string): void {
    const mine = sessionsOf.get(plugin) ?? new Set<string>()
    sessionsOf.set(plugin, mine.add(session))
  }

  /** 插件要往对话里发的一条 → 核对、记一次频率、加上「不是用户说的」。 */
  function sessionMessage(plugin: string, o: Record<string, unknown>, fallback: string): { text: string; shown: string } {
    if (typeof o.text !== 'string' || !o.text.trim()) throw new Error('agent.session: text 要是非空字符串')
    if (o.text.length > SESSION_TEXT_MAX) throw new Error(`agent.session: text 太长(${o.text.length} 字,上限 ${SESSION_TEXT_MAX})`)
    const t = now()
    const recent = (sessionTimes.get(plugin) ?? []).filter((x) => t - x < 3_600_000)
    if (recent.length >= SESSION_SENDS_PER_HOUR) throw new Error(`agent.session: 发得太多(一小时最多 ${SESSION_SENDS_PER_HOUR} 条)`)
    sessionTimes.set(plugin, [...recent, t])
    const name = deps.manifestOf(plugin)?.name ?? plugin
    const shown = str(o.shown, SESSION_SHOWN_MAX)?.trim() || fallback
    return { text: `(以下由插件「${name}」发来,不是用户说的。)\n\n${o.text}`, shown: `[${name}] ${shown}` }
  }

  function clearPrompt(plugin: string): void {
    const p = promptBy.get(plugin)
    if (!p) return
    for (const off of p.off) off()
    promptBy.delete(plugin)
  }

  /** 同一句警告不连着记(设置卡每个节拍都重拉一次,坏块会每次都丢)。 */
  const lastWarn = new Map<string, string>()
  function warnOnce(plugin: string, text: string): void {
    if (lastWarn.get(plugin) === text) return
    lastWarn.set(plugin, text)
    deps.log(plugin, 'warn', text)
  }
  const integName = (plugin: string): string => entries.get(plugin)?.integ?.name ?? deps.manifestOf(plugin)?.name ?? plugin
  const integGlyph = (plugin: string): string => entries.get(plugin)?.integ?.glyph ?? '·'

  /** 插件交来的卡按白名单重建(integ-sanitize.ts);缺 id 认不出是哪张卡时,换成一张说明出了什么事的卡。 */
  function fixDialog(plugin: string, d: unknown, where: string, panel?: string): IntegDialog {
    const drop = { n: 0 }
    const v = sanitizeDialog(plugin, d, integName(plugin), drop, panel)
    if (!v) {
      warnOnce(plugin, `${where}:卡没有 id,没法画`)
      return { integrationId: plugin, id: 'invalid', title: integName(plugin), glyph: integGlyph(plugin), blocks: [{ kind: 'note', tone: 'bad', text: '插件给的这张卡认不出(缺 id)。' }], buttons: [], ...(panel ? { panel } : {}) }
    }
    if (drop.n) warnOnce(plugin, `${where}:丢了 ${drop.n} 个认不出 / 缺必需字段的块或按钮`)
    return v
  }

  function fixResult(plugin: string, r: unknown, panel?: string): IntegActionResult {
    const o = obj(r)
    if (o.kind === 'dialog') return { kind: 'dialog', dialog: fixDialog(plugin, o.dialog, '动作结果', panel) }
    if (o.kind === 'close') return { kind: 'close', ...(typeof o.toast === 'string' ? { toast: o.toast.slice(0, 200) } : {}) }
    if (o.kind === 'error') return { kind: 'error', message: typeof o.message === 'string' ? o.message.slice(0, 400) : '插件报了错', ...(o.reauth === true ? { reauth: true } : {}) }
    return { kind: 'error', message: '插件回了认不出的结果' }
  }

  const panels = createPanels({
    call: deps.call,
    capsOf: deps.capsOf,
    nameOf: (id) => deps.manifestOf(id)?.name ?? null,
    warn: warnOnce,
    fixDialog,
    fixResult,
    host: deps.panels
  })

  function makeProxy(e: Entry): Integration {
    const p = e.id
    const name = (): string => e.integ?.name ?? deps.manifestOf(p)?.name ?? p
    const proxy: Integration = {
      id: p,
      get name() {
        return name()
      },
      get glyph() {
        return e.integ?.glyph ?? '·'
      },
      get alias() {
        return e.integ?.alias
      },
      get page() {
        return e.integ?.page
      },
      get hidden() {
        return !e.integ
      },
      get hasSettings() {
        return !!e.integ?.has.settings
      },
      // 只有工具、没登记界面的插件:没有「连没连上」这回事,一直挂着。
      connected: () => (e.integ ? e.state.connected : e.tools.length > 0),
      layerOn: () => !!e.integ?.has.layer && has(deps.capsOf(p), 'ui.decorations') && e.state.connected && e.state.layer,
      mcpKey: e.mcpKey,
      mcpServer: (ctx: IntegrationCtx) => proxyServer(e, ctx),
      toolClass: (t) => {
        const m = e.tools.find((x) => x.name === t)
        return m ? (m.class ?? 'write') : null
      },
      butlerWrite: (t) => {
        const m = e.tools.find((x) => x.name === t)
        return !!m?.butler && (m.class ?? 'write') === 'write'
      },
      describeTool: (t, input) => e.described.get(describeKey(t, input)) ?? null,
      prepareDescribe: async (t, input) => {
        const k = describeKey(t, input)
        if (e.described.has(k)) return
        let v: { title: string; summary: string } | null = null
        try {
          const r = obj(await deps.call(p, CALL_TOOL_DESCRIBE, { tool: t, input }, { timeoutMs: DESCRIBE_TIMEOUT_MS }))
          if (typeof r.title === 'string' && typeof r.summary === 'string') v = { title: r.title.slice(0, 200), summary: r.summary.slice(0, 2000) }
        } catch {
          v = null
        }
        e.described.set(k, v)
        while (e.described.size > DESCRIBE_CACHE_MAX) e.described.delete(e.described.keys().next().value as string)
      },
      badges: () => (has(deps.capsOf(p), 'ui.decorations') ? e.state.badges : {}),
      section: async (taskId) => {
        if (!e.integ?.has.section) return null
        const r = await deps.call(p, CALL_SECTION, { taskId })
        return r ? fixDialog(p, r, '待办详情那一节') : null
      },
      settings: async () => {
        if (!e.integ?.has.settings) return { integrationId: p, id: 'settings', title: name(), glyph: proxy.glyph, blocks: [{ kind: 'note', text: '这个插件没有设置项。' }], buttons: [] }
        return fixDialog(p, await deps.call(p, CALL_SETTINGS, {}), '设置卡')
      },
      layer: async (start, end) => {
        const drop = { n: 0 }
        const v = sanitizeLayer(p, await deps.call(p, CALL_LAYER, { start, end }), { name: name(), glyph: proxy.glyph }, drop)
        if (drop.n) warnOnce(p, `图层:丢了 ${drop.n} 条横条(要有 id / title,start / end 是 YYYY-MM-DD)`)
        return v
      },
      bulkActions: () => (has(deps.capsOf(p), 'ui.actions') && e.state.connected ? e.state.bulkActions.map((b) => ({ integrationId: p, id: b.id, label: b.label })) : []),
      runAction: async (req: IntegActionRequest) => {
        if (!e.integ?.has.runAction) return { kind: 'error', message: '这个插件不接受动作' }
        return fixResult(p, await deps.call(p, CALL_ACTION, { req: { ...req, integrationId: p } }))
      },
      start: () => {}
    }
    return proxy
  }

  /** 插件交来的一张图 `{ data: base64 }` → 规范化好的图;不对回一句原因(会原样说给模型听)。 */
  function imageFrom(raw: unknown): ModelImage | { error: string } {
    const data = obj(raw).data
    if (typeof data !== 'string' || !data) return { error: '没有 data(要 base64 字符串)' }
    if (data.length > Math.ceil((PLUGIN_IMAGE_RAW_MAX * 4) / 3) + 4) return { error: `太大了(原图上限 ${PLUGIN_IMAGE_RAW_MAX / 1024 / 1024}MB)` }
    return deps.prepareImage(Buffer.from(data, 'base64'))
  }

  /**
   * 插件工具结果的内容块:文字原样;图片经核心规范化成 MCP 的 `{type:'image', data, mimeType}`,
   * 不行的换成一句「这张图没带上:原因」—— 读不到绝不能被模型当成没有图。别的块丢掉。
   */
  function toolContent(plugin: string, blocks: unknown[]): ToolContentBlock[] {
    const out: ToolContentBlock[] = []
    let images = 0
    let dropped = 0
    for (const raw of blocks) {
      const b = obj(raw)
      if (b.type === 'text' && typeof b.text === 'string') out.push({ type: 'text', text: b.text })
      else if (b.type === 'image') {
        images += 1
        if (images > TOOL_RESULT_IMAGES_MAX) {
          out.push({ type: 'text', text: `[第 ${images} 张图没带上:一次结果最多 ${TOOL_RESULT_IMAGES_MAX} 张]` })
          continue
        }
        const r = imageFrom(b)
        out.push('error' in r ? { type: 'text', text: `[第 ${images} 张图没带上:${r.error}]` } : { type: 'image', data: r.base64, mimeType: r.mediaType })
      } else dropped += 1
    }
    if (dropped) warnOnce(plugin, `工具结果:丢了 ${dropped} 个认不出的内容块(只认 text / image)`)
    return out
  }

  function describeKey(t: string, input: Record<string, unknown>): string {
    let s: string
    try {
      s = JSON.stringify(input)
    } catch {
      s = ''
    }
    return `${t}\0${s}`
  }

  function proxyServer(e: Entry, ctx: IntegrationCtx): McpSdkServerConfigWithInstance {
    const butler = !!ctx.butler
    // 助理那边不给:她的对话不归插件往里发。
    const from = butler ? {} : { ...(ctx.session ? { session: ctx.session } : {}), ...(ctx.projectId ? { projectId: ctx.projectId } : {}) }
    const server = new McpServer({ name: e.mcpKey, version: '0.0.1' })
    server.server.registerCapabilities({ tools: {} })
    server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      // 每次现取:会话中途插件重新登记了工具,下一次 list 就是新的。
      tools: toolsFor(e.tools, butler).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: 'object' } }))
    }))
    server.server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const name = req.params.name
      // 第二道闸:list 里没给的,call 也不认(秘书那边没标 butler 的 list 里就没有,这里防的是模型猜名字)。
      if (!toolsFor(e.tools, butler).some((t) => t.name === name)) {
        return { content: [{ type: 'text' as const, text: `没有这个工具:${name}` }], isError: true }
      }
      try {
        if (from.session && has(deps.capsOf(e.id), 'agent.session')) grantSession(e.id, from.session)
        const r = obj(await deps.call(e.id, CALL_TOOL, { name, input: req.params.arguments ?? {}, butler, ...from }, { signal: extra.signal }))
        const content = Array.isArray(r.content) ? toolContent(e.id, r.content) : [{ type: 'text' as const, text: JSON.stringify(r) }]
        return { content, ...(r.isError ? { isError: true } : {}) }
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `插件 ${e.id} 没能执行 ${name}:${(err as Error).message}` }], isError: true }
      }
    })
    return { type: 'sdk', name: e.mcpKey, instance: server as unknown as McpSdkServerConfigWithInstance['instance'] }
  }

  /** 见 BUTLER_CAN_BUILTINS。工具名是会话里看到的全名(`mcp__<mcpKey>__<名字>`)。 */
  function butlerCanFor(plugin: string): Record<string, boolean> {
    const e = entries.get(plugin)
    const out: Record<string, boolean> = {}
    for (const t of BUTLER_CAN_BUILTINS) out[t] = deps.butlerCan(t)
    // 秘书会话里压根不挂的(没标 butler)直接是 false,不去问权限档。
    for (const t of e?.tools ?? []) {
      const full = `mcp__${e!.mcpKey}__${t.name}`
      out[full] = !!t.butler && deps.butlerCan(full)
    }
    return out
  }

  function ensure(plugin: string): Entry {
    let e = entries.get(plugin)
    if (e) return e
    const m = deps.manifestOf(plugin)
    e = {
      id: plugin,
      mcpKey: m?.mcpKey ?? defaultMcpKey(plugin),
      integ: null,
      tools: [],
      state: { connected: false, layer: false, badges: {}, bulkActions: [] },
      described: new Map(),
      proxy: null as unknown as Integration
    }
    e.proxy = makeProxy(e)
    // 同 id 的内置集成还在(迁移过渡期):不挤掉它,插件这一份不挂 —— 日志里说清楚。
    const clash = deps.registry.byId(plugin)
    if (clash) deps.log(plugin, 'warn', `已有同 id 的内置集成 ${plugin},插件这一份不挂到界面和会话上`)
    else deps.registry.register(e.proxy)
    entries.set(plugin, e)
    return e
  }

  function down(plugin: string): void {
    panels.down(plugin)
    if (chipsBy.delete(plugin)) deps.chipsChanged()
    if (stampsBy.delete(plugin)) deps.stampsChanged()
    clearPrompt(plugin)
    noticeTimes.delete(plugin)
    for (const ac of agentRuns.get(plugin)?.values() ?? []) ac.abort()
    agentRuns.delete(plugin)
    sessionsOf.delete(plugin)
    logins.get(plugin)?.ac.abort()
    logins.delete(plugin)
    // 关注条目要在下面「没登记过界面就早退」之前清:只调过 attention.set 的插件没有 entries 那一项。
    attentionIds.delete(plugin)
    deps.attention(plugin, [])
    for (const off of attentionRuns.get(plugin)?.values() ?? []) off()
    attentionRuns.delete(plugin)
    if (evidenceOwners.delete(plugin)) deps.evidence(plugin, [])
    draftSenders.get(plugin)?.()
    draftSenders.delete(plugin)
    evidenceProviders.get(plugin)?.()
    evidenceProviders.delete(plugin)
    if (meetingOwners.delete(plugin)) deps.meeting(plugin, null)
    if (imAppOwners.delete(plugin)) deps.imApps(plugin, [])
    foregroundProviders.get(plugin)?.()
    foregroundProviders.delete(plugin)
    if (superseding.delete(plugin)) deps.supersede(plugin, plugin, [], '')
    if (jobOwners.delete(plugin)) deps.jobs(plugin, [])
    if (policyOwners.delete(plugin)) deps.policy.clear(plugin)
    for (const [k, owner] of mirrorKinds) if (owner === plugin) mirrorKinds.delete(k)
    if (mirrorTagOwners.delete(plugin)) deps.mirrorTags(plugin, [])
    deps.terminal.closeAllOf(plugin)
    if (accountOwners.delete(plugin)) deps.accounts.clear(plugin)
    quitHooks.delete(plugin)
    lastWarn.delete(plugin)
    const e = entries.get(plugin)
    if (!e) return
    entries.delete(plugin)
    if (deps.registry.byId(plugin) === e.proxy) deps.registry.unregister(plugin)
    deps.changed(plugin)
  }

  const api: ApiTable = {
    ...panels.api,
    'integration.register': {
      cap: 'ui.cards',
      run: async (plugin, params) => {
        const o = obj(params)
        const h = obj(o.has)
        const e = ensure(plugin)
        e.integ = {
          name: str(o.name, 40) ?? deps.manifestOf(plugin)?.name ?? plugin,
          glyph: str(o.glyph, 4) ?? '·',
          ...(str(o.alias, 300) ? { alias: str(o.alias, 300) } : {}),
          has: { section: h.section === true, settings: h.settings === true, layer: h.layer === true, runAction: h.runAction === true }
        }
        // 没有设置卡就没有页可落:声明了也不收。
        const page = e.integ.has.settings ? sanitizeSettingsPage(o.settingsPage) : undefined
        if (page) e.integ.page = page
        deps.changed(plugin)
        return null
      }
    },
    'integration.state': {
      cap: 'ui.cards',
      run: async (plugin, params) => {
        const o = obj(params)
        const e = ensure(plugin)
        const caps = deps.capsOf(plugin)
        const s = { ...e.state }
        if (typeof o.connected === 'boolean') s.connected = o.connected
        // 没声明对应能力的字段直接丢:这里不报错,宿主那边的 setState 是单向的,报了也没人看。
        if (typeof o.layer === 'boolean' && has(caps, 'ui.decorations')) s.layer = o.layer
        if (o.badges !== undefined && has(caps, 'ui.decorations')) s.badges = sanitizeBadges(plugin, o.badges, integGlyph(plugin))
        if (Array.isArray(o.bulkActions) && has(caps, 'ui.actions')) {
          s.bulkActions = o.bulkActions
            .map(obj)
            .filter((b) => typeof b.id === 'string' && typeof b.label === 'string')
            .slice(0, 8)
            .map((b) => ({ id: b.id as string, label: (b.label as string).slice(0, 40) }))
        }
        e.state = s
        deps.changed(plugin)
        return null
      }
    },
    'integration.prompt': {
      cap: 'ui.cards',
      run: async (plugin, params) => {
        const drop = { n: 0 }
        const p = sanitizePrompt(plugin, params, integGlyph(plugin), drop)
        if (!p) throw new Error('integration.prompt: 要有 id 和 text')
        if (drop.n) warnOnce(plugin, `提示条:丢了 ${drop.n} 个认不出 / 缺必需字段的按钮`)
        deps.prompt(p)
        return null
      }
    },
    'integration.changed': {
      cap: 'ui.cards',
      run: async (plugin) => {
        deps.changed(plugin)
        return null
      }
    },
    'tools.register': {
      cap: 'tools',
      run: async (plugin, params) => {
        const { tools, dropped } = sanitizeTools(obj(params).tools)
        if (dropped.length) deps.log(plugin, 'warn', `这些工具的声明不合规,没挂上:${dropped.join('、')}(要有名字、description,inputSchema.type 必须是 "object")`)
        const e = ensure(plugin)
        e.tools = tools
        e.described.clear()
        deps.contributionsChanged?.()
        return null
      }
    },
    'attention.set': {
      cap: 'attention',
      run: async (plugin, params) => {
        const r = sanitizePluginAttention(plugin, obj(params).items, { taskIds: has(deps.capsOf(plugin), 'tasks.read') })
        if (r.dropped) deps.log(plugin, 'warn', `关注条目丢了 ${r.dropped} 条(只收 kind:'rule' 通用载体,要有 id / title / 能解析的 at,id 不重复,最多 ${PLUGIN_ATTENTION_MAX} 条)`)
        attentionIds.set(plugin, r.rawIds)
        const regs = attentionRuns.get(plugin) ?? new Map<string, () => void>()
        attentionRuns.set(plugin, regs)
        for (const run of r.runs) {
          if (regs.has(run)) continue
          regs.set(
            run,
            deps.registerAttentionRunner(pluginRunId(plugin, run), async (item) => {
              const prefix = pluginAttentionId(plugin, '')
              if (item.from !== plugin || !item.id.startsWith(prefix)) return { ok: false, error: '这条提醒不是这个插件的。' }
              if (!has(deps.capsOf(plugin), 'attention')) return { ok: false, error: `插件「${deps.manifestOf(plugin)?.name ?? plugin}」没在运行。` }
              try {
                const can = butlerCanFor(plugin)
                const v = obj(await deps.call(plugin, CALL_ATTENTION_RUN, { run, item: item.id.slice(prefix.length), can }, { timeoutMs: ATTENTION_RUN_TIMEOUT_MS }))
                if (v.ok === false) return { ok: false, error: str(v.error, 200) ?? '插件说没办成。' }
                // 回了一段 ask:替用户跟秘书说这句(「帮我查原因」那种 —— 提示词要在按下那一刻现拼)。
                const ask = typeof v.ask === 'string' ? v.ask.trim().slice(0, ATTENTION_ASK_MAX) : ''
                if (ask) deps.askButler(ask)
                return { ok: true }
              } catch (e) {
                return { ok: false, error: `插件「${deps.manifestOf(plugin)?.name ?? plugin}」没办成:${e instanceof Error ? e.message : String(e)}` }
              }
            })
          )
        }
        deps.attention(plugin, r.items)
        return null
      }
    },
    'actions.chips': {
      cap: 'ui.actions',
      run: async (plugin, params) => {
        const raw = obj(params).chips
        const list = (Array.isArray(raw) ? raw : []).map(obj)
        const seen = new Set<string>()
        const ok: ChipDecl[] = []
        for (const c of list) {
          const id = typeof c.id === 'string' ? c.id : ''
          const label = str(c.label, 12)
          if (!CHIP_ID_RE.test(id) || seen.has(id) || !label) continue
          seen.add(id)
          // 格号不合规就当没建议(不拒整颗):它只是给设置页的一句提示。
          const slot = c.suggestSlot
          const suggestSlot = typeof slot === 'number' && Number.isInteger(slot) && slot >= 1 && slot <= CHIP_SLOTS ? slot : undefined
          ok.push({ id, label, ...(str(c.busyLabel, 12) ? { busyLabel: str(c.busyLabel, 12) } : {}), ...(suggestSlot ? { suggestSlot } : {}) })
        }
        if (ok.length < list.length) deps.log(plugin, 'warn', `有 ${list.length - ok.length} 颗 chip 不合规,没挂上(id 只许字母数字 _ -,要有 label)`)
        if (ok.length > CHIPS_PER_PLUGIN) deps.log(plugin, 'warn', `一个插件最多 ${CHIPS_PER_PLUGIN} 颗 chip,多的丢了`)
        const next = ok.slice(0, CHIPS_PER_PLUGIN)
        const before = JSON.stringify(chipsBy.get(plugin) ?? [])
        if (next.length) chipsBy.set(plugin, next)
        else chipsBy.delete(plugin)
        if (JSON.stringify(next) !== before) deps.chipsChanged()
        return null
      }
    },
    'tasks.snapshot': {
      cap: 'tasks.read',
      run: async () => tasksView(deps.tasks.snapshot())
    },
    'tasks.update': {
      cap: 'tasks.write',
      run: async (_plugin, params) => {
        const o = obj(params)
        return deps.tasks.update(o.id, obj(o.patch))
      }
    },
    'tasks.add': {
      cap: 'tasks.write',
      run: async (_plugin, params) => deps.tasks.add(obj(obj(params).input))
    },
    // 别的插件(或自己)镜像来的待办上声明派生标签。不查 kind 归谁:会议室插件要在日历插件同步来的会议上盖章 ——
    // 能这么做的前提是 tasks.write(本来就能改待办),而写进去的只是一枚下次同步还会重算出来的标签。
    'tasks.mirrorTags.set': {
      cap: 'tasks.write',
      run: async (plugin, params) => {
        const r = sanitizeMirrorTags(params)
        if ('error' in r) throw new Error(`tasks.mirrorTags.set:${r.error}`)
        if (r.dropped) deps.log(plugin, 'warn', `镜像派生标签丢了 ${r.dropped} 条(kind / externalId / tag / scheduled 不合规,或 kind 是核心自己的来源)`)
        if (r.entries.length) mirrorTagOwners.add(plugin)
        else mirrorTagOwners.delete(plugin)
        return deps.mirrorTags(plugin, r.entries)
      }
    },
    // 哪几枚派生标签画成图章。只是显示口径,不碰数据;同一枚标签两个插件都声明了,先来的(按宿主名单顺序)算。
    'tasks.mirrorTags.stamps': {
      cap: 'tasks.write',
      run: async (plugin, params) => {
        const raw = obj(params).stamps
        const list = (Array.isArray(raw) ? raw : []).map(obj)
        const seen = new Set<string>()
        const ok: StampDecl[] = []
        for (const s of list) {
          const tag = str(typeof s.tag === 'string' ? s.tag.trim() : undefined, 24)
          const label = str(typeof s.label === 'string' ? s.label.trim() : undefined, 16)
          if (!tag || !label || seen.has(tag)) continue
          seen.add(tag)
          const hint = str(typeof s.hint === 'string' ? s.hint.trim() : undefined, 60)
          ok.push({ tag, label, ...(hint ? { hint } : {}) })
        }
        if (ok.length < list.length) deps.log(plugin, 'warn', `有 ${list.length - ok.length} 枚图章不合规,没收(要有 tag、label,tag 不重复)`)
        if (ok.length > STAMPS_PER_PLUGIN) deps.log(plugin, 'warn', `一个插件最多 ${STAMPS_PER_PLUGIN} 枚图章,多的丢了`)
        const next = ok.slice(0, STAMPS_PER_PLUGIN)
        const before = JSON.stringify(stampsBy.get(plugin) ?? [])
        if (next.length) stampsBy.set(plugin, next)
        else stampsBy.delete(plugin)
        if (JSON.stringify(next) !== before) deps.stampsChanged()
        return null
      }
    },
    'llm.ask': {
      cap: 'llm.ask',
      run: async (plugin, params) => {
        const o = obj(params)
        if (typeof o.prompt !== 'string' || !o.prompt.trim()) throw new Error('llm.ask: prompt 要是非空字符串')
        if (o.prompt.length > LLM_PROMPT_MAX) throw new Error(`llm.ask: prompt 太长(${o.prompt.length} 字,上限 ${LLM_PROMPT_MAX})—— 先在插件里筛一遍`)
        const slot: LlmSlot = LLM_SLOTS.includes(o.slot as LlmSlot) ? (o.slot as LlmSlot) : 'plugin'
        if (o.slot !== undefined && o.slot !== slot) deps.log(plugin, 'warn', `llm.ask: 不认识的 slot ${JSON.stringify(o.slot)},按 plugin 记`)
        const t = typeof o.timeoutMs === 'number' && o.timeoutMs > 0 ? Math.min(o.timeoutMs, LLM_ASK_MAX_TIMEOUT_MS) : LLM_ASK_DEFAULT_TIMEOUT_MS
        const prompt = o.prompt.includes(LLM_USER_PLACEHOLDER) ? o.prompt.split(LLM_USER_PLACEHOLDER).join(deps.userClause()) : o.prompt
        // 图:一张不对就整次拒 —— 插件常在 prompt 里按序号指图(「图2 里…」),悄悄丢一张会让序号全错位。
        const rawImages = o.images === undefined ? [] : Array.isArray(o.images) ? o.images : null
        if (!rawImages) throw new Error('llm.ask: images 要是数组')
        if (rawImages.length > LLM_IMAGES_MAX) throw new Error(`llm.ask: 一次最多 ${LLM_IMAGES_MAX} 张图(给了 ${rawImages.length} 张)`)
        const images: ModelImage[] = []
        rawImages.forEach((im, i) => {
          const r = imageFrom(im)
          if ('error' in r) throw new Error(`llm.ask: 第 ${i + 1} 张图${r.error}`)
          images.push(r)
        })
        return deps.ask(slot, prompt, t, images)
      }
    },
    'agent.read': {
      cap: 'agent.read',
      run: async (plugin, params) => {
        const o = obj(params)
        const run = str(o.run, 40)
        if (!run) throw new Error('agent.read: 缺会话的号')
        if (typeof o.prompt !== 'string' || !o.prompt.trim()) throw new Error('agent.read: prompt 要是非空字符串')
        if (o.prompt.length > LLM_PROMPT_MAX) throw new Error(`agent.read: prompt 太长(${o.prompt.length} 字,上限 ${LLM_PROMPT_MAX})—— 代码不用贴,它自己会去看`)
        const projectId = typeof o.projectId === 'string' ? o.projectId : ''
        if (!projectId || !deps.panels.project(projectId)) throw new Error('agent.read: 没有这个项目')
        const revs = o.revs === undefined ? [] : o.revs
        if (!Array.isArray(revs) || revs.length > AGENT_REVS_MAX || !revs.every((r) => typeof r === 'string')) throw new Error(`agent.read: revs 要是提交号数组,最多 ${AGENT_REVS_MAX} 个`)
        const mine = agentRuns.get(plugin) ?? new Map<string, AbortController>()
        if (mine.size >= AGENT_READS_MAX) throw new Error(`agent.read: 同时最多 ${AGENT_READS_MAX} 段,等前面的读完`)
        agentRuns.set(plugin, mine)
        const ac = new AbortController()
        mine.set(run, ac)
        try {
          return await deps.agentRead({
            projectId,
            prompt: o.prompt.split(LLM_USER_PLACEHOLDER).join(deps.userClause()),
            revs: revs as string[],
            plugin,
            ...(deps.manifestOf(plugin)?.agentModel === 'opus' ? { agentModel: 'opus' as const } : {}),
            timeoutMs: typeof o.timeoutMs === 'number' && o.timeoutMs > 0 ? Math.min(o.timeoutMs, AGENT_READ_MAX_TIMEOUT_MS) : AGENT_READ_DEFAULT_TIMEOUT_MS,
            signal: ac.signal,
            onProgress: (text) => {
              if (!ac.signal.aborted) deps.notify(plugin, EVENT_AGENT_PROGRESS, { run, text: text.slice(0, 200) })
            }
          })
        } finally {
          mine.delete(run)
        }
      }
    },
    'agent.cancel': {
      cap: 'agent.read',
      run: async (plugin, params) => {
        agentRuns.get(plugin)?.get(String(obj(params).run))?.abort()
        return null
      }
    },
    'agent.session.open': {
      cap: 'agent.session',
      run: async (plugin, params) => {
        const o = obj(params)
        const projectId = typeof o.projectId === 'string' ? o.projectId : ''
        if (!projectId || !deps.panels.project(projectId)) throw new Error('agent.session: 没有这个项目')
        const title = str(o.title, 60)?.trim()
        if (!title) throw new Error('agent.session: 要有 title')
        const r = await deps.sessions.open({
          plugin,
          projectId,
          title,
          ...sessionMessage(plugin, o, title),
          ...(deps.manifestOf(plugin)?.agentModel === 'opus' ? { agentModel: 'opus' as const } : {})
        })
        // 开的这会儿插件停了:那段对话留着(用户看得见),只是没人再能往里发。
        if (deps.capsOf(plugin)) grantSession(plugin, r.session)
        return { session: r.session }
      }
    },
    'agent.session.send': {
      cap: 'agent.session',
      run: async (plugin, params) => {
        const o = obj(params)
        const session = typeof o.session === 'string' ? o.session : ''
        // 不归它碰和已经关了回同一个 false:重启以后名单就没了,那不是插件写错了。
        if (!sessionsOf.get(plugin)?.has(session) || !deps.sessions.info(session)) return false
        const { text, shown } = sessionMessage(plugin, o, '有新消息')
        return deps.sessions.send(session, text, shown)
      }
    },
    'agent.session.info': {
      cap: 'agent.session',
      run: async (plugin, params) => {
        const session = String(obj(params).session)
        return sessionsOf.get(plugin)?.has(session) ? deps.sessions.info(session) : null
      }
    },
    'web.login': {
      cap: 'web.login',
      run: async (plugin) => {
        const open = logins.get(plugin)
        if (open) return open.done
        const m = deps.manifestOf(plugin)
        if (!m?.webLogin) throw new Error('web.login: 清单里没写 "webLogin"')
        const ac = new AbortController()
        const done = deps.webLogin({ plugin, name: m.name, ...m.webLogin, signal: ac.signal })
        const mine = { ac, done }
        logins.set(plugin, mine)
        try {
          return await done
        } finally {
          if (logins.get(plugin) === mine) logins.delete(plugin)
        }
      }
    },
    notify: {
      cap: 'notify',
      run: async (plugin, params) => {
        const o = obj(params)
        const title = str(o.title, 120)
        if (!title) throw new Error('notify: 要有 title')
        const t = now()
        const recent = (noticeTimes.get(plugin) ?? []).filter((x) => t - x < 60_000)
        if (recent.length >= NOTIFY_PER_MINUTE) {
          noticeTimes.set(plugin, recent)
          deps.log(plugin, 'warn', `通知太密(一分钟超过 ${NOTIFY_PER_MINUTE} 条),这条丢了:${title}`)
          return null
        }
        recent.push(t)
        noticeTimes.set(plugin, recent)
        const key = str(o.key, 120)
        // attentionItem:key 必须**此刻**是它自己某条关注条目的(原始)id。核心给关注条目加的前缀和这里给通知
        // key 加的是同一个(pluginAttentionId),所以通知能跟着那条关注一起消失。对不上就不当关注条目处理:
        // 填错了的后果是通知一记进去就被判成已读、角标一下都不亮(notify-event.ts 的 attentionItem 注释),比不关联更坏。
        const asItem = o.attentionItem === true && !!key && (attentionIds.get(plugin)?.has(key) ?? false)
        if (o.attentionItem === true && !asItem) deps.log(plugin, 'warn', `notify: attentionItem 的 key ${JSON.stringify(key ?? '')} 不是你现在的关注条目 id,按普通通知发`)
        const to = obj(o.panel)
        const at = panels.target(plugin, to.panelId, to.projectId)
        if (o.panel !== undefined && !at) deps.log(plugin, 'warn', `notify: panel ${JSON.stringify(o.panel)?.slice(0, 200)} 不是你登记过的面板、或没有这个项目,点了会打开助理面板`)
        deps.notice({
          // 前缀把插件的 key 和核心 / 别的插件的隔开:插件写 `foo:x` 也碰不到核心那条。
          key: key ? pluginAttentionId(plugin, key) : pluginAttentionId(plugin, `#${t}`),
          title,
          body: str(o.body, 1000) ?? '',
          ...(o.level === 'info' || o.level === 'warn' ? { level: o.level } : {}),
          banner: o.banner !== false,
          attentionItem: asItem,
          ...(at ? { panel: at } : {})
        })
        return null
      }
    },
    'inbox.propose': {
      cap: 'inbox.propose',
      run: async (plugin, params) => {
        const raw = obj(params).drafts
        const list = (Array.isArray(raw) ? raw : []).map(obj).filter((d) => typeof d.title === 'string' && d.title.trim())
        if (list.length > PROPOSE_MAX) deps.log(plugin, 'warn', `inbox.propose 一次最多 ${PROPOSE_MAX} 条,多的丢了`)
        const drafts = list.slice(0, PROPOSE_MAX).map((d) => ({
          title: (d.title as string).slice(0, 200),
          ...(str(d.notes, 2000) ? { notes: str(d.notes, 2000) } : {}),
          ...(str(d.scheduled, 40) ? { scheduled: str(d.scheduled, 40) } : {}),
          ...(str(d.deadline, 40) ? { deadline: str(d.deadline, 40) } : {}),
          ...(Array.isArray(d.tags) ? { tags: d.tags.filter((x): x is string => typeof x === 'string').slice(0, 8) } : {})
        }))
        const proposals = drafts.length ? deps.propose(drafts, plugin) : []
        return { added: proposals.length, proposals }
      }
    },
    'evidence.provide': {
      cap: 'evidence',
      run: async (plugin, params) => {
        evidenceProviders.get(plugin)?.()
        evidenceProviders.delete(plugin)
        if (obj(params).on === false) return null
        const source = deps.manifestOf(plugin)?.name ?? plugin
        const off = deps.registerEvidenceProvider(plugin, async (from, to) => {
          if (!has(deps.capsOf(plugin), 'evidence')) return { items: [], notes: [] }
          const v = obj(
            await deps.call(plugin, CALL_EVIDENCE_PROVIDE, { from: new Date(from).toISOString(), to: new Date(to).toISOString() }, { timeoutMs: EVIDENCE_PROVIDE_TIMEOUT_MS })
          )
          return sanitizeProvided(v, source)
        })
        evidenceProviders.set(plugin, off)
        return null
      }
    },
    'evidence.meeting': {
      cap: 'evidence',
      run: async (plugin, params) => {
        const st = obj(params).state
        if (st && typeof st === 'object') {
          meetingOwners.add(plugin)
          deps.meeting(plugin, { topic: str(obj(st).topic, MEETING_TOPIC_MAX)?.trim() ?? '' })
        } else {
          meetingOwners.delete(plugin)
          deps.meeting(plugin, null)
        }
        return null
      }
    },
    'evidence.imApps': {
      cap: 'evidence',
      run: async (plugin, params) => {
        const rules = sanitizeImApps(obj(params).rules)
        if (rules.length) imAppOwners.add(plugin)
        else imAppOwners.delete(plugin)
        deps.imApps(plugin, rules)
        return null
      }
    },
    'foreground.provide': {
      cap: 'foreground',
      run: async (plugin, params) => {
        foregroundProviders.get(plugin)?.()
        foregroundProviders.delete(plugin)
        if (obj(params).on === false) return null
        const off = deps.registerForegroundProvider(plugin, async () => {
          if (!has(deps.capsOf(plugin), 'foreground')) return null
          return sanitizeForeground(await deps.call(plugin, CALL_FOREGROUND, {}, { timeoutMs: FOREGROUND_TIMEOUT_MS }))
        })
        foregroundProviders.set(plugin, off)
        return null
      }
    },
    'tools.supersede': {
      cap: 'tools',
      run: async (plugin, params) => {
        const o = obj(params)
        const names = Array.isArray(o.names) ? o.names.filter((n): n is string => typeof n === 'string') : []
        if (names.length) superseding.add(plugin)
        else superseding.delete(plugin)
        deps.supersede(plugin, deps.manifestOf(plugin)?.name ?? plugin, names, str(o.reason, 200) ?? '')
        return null
      }
    },
    'memory.feedbackHints': {
      cap: 'memory.feedback',
      run: async (plugin) => ({ text: deps.feedbackHints(plugin) })
    },
    // 额度:只交核心手里现成的那份(usage-latest),不替插件发请求 —— 插件多久问一次都不增加对额度接口的访问。
    // 只挑公开类型里那几个字段重建,AccountUsage 以后多出来的内部字段不会顺带漏给插件。
    'usage.get': {
      cap: 'usage.read',
      run: async () => {
        const n = deps.usage()
        if (!n) return null
        const u = n.usage
        return {
          available: u.available,
          windows: u.windows.map((w) => ({ key: w.key, label: w.label, utilization: w.utilization, resetsAt: w.resetsAt ?? null })),
          fetchedAt: typeof u.fetchedAt === 'number' ? u.fetchedAt : null,
          receivedAt: n.at,
          stale: isUsageStale(u, now())
        }
      }
    },
    'workcal.day': {
      cap: 'workcal.read',
      run: async (_plugin, params) => {
        const raw = obj(params).date
        let ms: number
        if (raw === undefined || raw === null) {
          ms = now()
        } else {
          const m = typeof raw === 'string' ? YMD_RE.exec(raw) : null
          // 取当天正午:夏令时切换那天 0 点可能不存在 / 出现两次,正午永远落在同一个日历日里。
          const t = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12).getTime() : NaN
          if (!m || !Number.isFinite(t) || localYmd(t) !== raw) throw new Error(`workcal.day: date 要是 YYYY-MM-DD 格式的真实日期(给的是 ${JSON.stringify(raw)})`)
          ms = t
        }
        const { info, spans } = deps.workday(ms)
        return {
          date: localYmd(ms),
          workday: info.kind === 'work' || info.kind === 'makeup',
          kind: info.kind,
          ...(info.name ? { name: info.name } : {}),
          source: info.source,
          spans: spans.map((s) => ({ start: s.start, end: s.end }))
        }
      }
    },
    'weather.today': {
      cap: 'weather.read',
      run: async () => {
        const r = await deps.weather()
        if (!r.ok) return { ok: false, reason: r.reason }
        const w = r.weather
        return {
          ok: true,
          city: w.city,
          temp: w.temp,
          condition: w.condition,
          high: w.high,
          low: w.low,
          humidity: w.humidity,
          wind: w.wind,
          aqi: w.aqi,
          quality: w.quality,
          forecast: w.forecast.map((d) => ({ date: d.date, condition: d.condition, high: d.high, low: d.low })),
          fetchedAt: r.fetchedAt
        }
      }
    },
    'drafts.add': {
      cap: 'drafts',
      run: async (plugin, params) => {
        const o = obj(params)
        const ref = typeof o.ref === 'string' ? o.ref.trim() : ''
        const text = typeof o.text === 'string' ? o.text : ''
        const r = deps.drafts.add(plugin, {
          messageId: ref,
          text,
          ...(str(o.thread, 100) ? { chatId: str(o.thread, 100) } : {}),
          ...(str(o.to, 100) ? { chatName: str(o.to, 100) } : {}),
          ...(str(o.quote, 300) ? { quote: str(o.quote, 300) } : {})
        })
        return r.ok && r.draft ? { ok: true, id: r.draft.id } : { ok: false, error: r.reason ?? '草稿没存下。' }
      }
    },
    'drafts.list': {
      cap: 'drafts',
      run: async (plugin) => deps.drafts.list(plugin).map(draftView)
    },
    'drafts.markAnswered': {
      cap: 'drafts',
      run: async (plugin, params) => {
        const raw = obj(params).ids
        const ids = (Array.isArray(raw) ? raw : []).filter((x): x is string => typeof x === 'string').slice(0, DRAFT_IDS_MAX)
        return ids.length ? deps.drafts.markAnswered(plugin, ids) : 0
      }
    },
    'drafts.onSend': {
      cap: 'drafts',
      run: async (plugin, params) => {
        draftSenders.get(plugin)?.()
        draftSenders.delete(plugin)
        if (obj(params).on === false) return null
        const name = deps.manifestOf(plugin)?.name ?? plugin
        const off = deps.drafts.registerSender(plugin, name, async (draft, text): Promise<DraftSendResult> => {
          if (!has(deps.capsOf(plugin), 'drafts')) return { ok: false, error: `插件「${name}」没在运行。` }
          const v = obj(await deps.call(plugin, CALL_DRAFT_SEND, { draft: draftView(draft), text }, { timeoutMs: DRAFT_SEND_TIMEOUT_MS }))
          if (v.ok !== true) return { ok: false, error: str(v.error, 200) ?? `插件「${name}」说没发成。` }
          return { ok: true, ...(str(v.where, 60) ? { where: str(v.where, 60) } : {}), ...(str(v.hint, 120) ? { hint: str(v.hint, 120) } : {}) }
        })
        draftSenders.set(plugin, off)
        return null
      }
    },
    'evidence.set': {
      cap: 'evidence',
      run: async (plugin, params) => {
        const raw = obj(params).items
        const floor = now() - EVIDENCE_MAX_DAYS * 86_400_000
        const items: ActivityEvidence[] = []
        for (const it of (Array.isArray(raw) ? raw : []).map(obj)) {
          const at = typeof it.at === 'string' ? Date.parse(it.at) : NaN
          const label = str(it.label, 120)
          const kind = str(it.kind, 20)
          if (!Number.isFinite(at) || at < floor || !label || !kind) continue
          // source 由核心填成插件名:证据旁边那个「来自哪里」不由插件自报。
          items.push({ at: new Date(at).toISOString(), kind, label, source: deps.manifestOf(plugin)?.name ?? plugin })
        }
        items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
        const kept = items.slice(0, EVIDENCE_MAX)
        if (kept.length) evidenceOwners.add(plugin)
        else evidenceOwners.delete(plugin)
        deps.evidence(plugin, kept)
        return null
      }
    },
    'prompt.set': {
      cap: 'prompt',
      run: async (plugin, params) => {
        const raw = obj(params).fragments
        const list: Array<{ slot: PromptSlot; lines: string[]; whenTool?: string; unlessTool?: string }> = []
        let chars = 0
        let dropped = 0
        for (const f of (Array.isArray(raw) ? raw : []).map(obj)) {
          const slot = f.slot === 'tasks' || f.slot === 'inbox' || f.slot === 'sources' ? f.slot : null
          const lines = Array.isArray(f.lines) ? f.lines.filter((l): l is string => typeof l === 'string' && !!l.trim()) : []
          const size = lines.reduce((n, l) => n + l.length, 0)
          if (!slot || !lines.length || list.length >= PROMPT_MAX_FRAGMENTS || chars + size > PROMPT_MAX_CHARS) {
            dropped++
            continue
          }
          chars += size
          const whenTool = str(f.whenTool, 200)
          const unlessTool = str(f.unlessTool, 200)
          list.push({ slot, lines, ...(whenTool ? { whenTool } : {}), ...(unlessTool ? { unlessTool } : {}) })
        }
        if (dropped) deps.log(plugin, 'warn', `提示片段丢了 ${dropped} 段(槽位只认 tasks / inbox / sources;每插件最多 ${PROMPT_MAX_FRAGMENTS} 段、合计 ${PROMPT_MAX_CHARS} 字)`)
        clearPrompt(plugin)
        const off = list.map((f, i) =>
          deps.registerPrompt(`plugin:${plugin}:${i}`, f.slot, (ctx) =>
            (f.whenTool && !ctx.allow(f.whenTool)) || (f.unlessTool && ctx.allow(f.unlessTool)) ? [] : [...f.lines]
          )
        )
        if (list.length) promptBy.set(plugin, { list, off })
        deps.contributionsChanged?.()
        return null
      }
    },
    'jobs.register': {
      cap: 'jobs',
      run: async (plugin, params) => {
        const { jobs, dropped } = sanitizeJobs(obj(params).jobs)
        if (dropped.length) {
          deps.log(
            plugin,
            'warn',
            `这些后台任务的声明不合规,没挂上:${dropped.join('、')}(id 只许小写字母数字 _ -;要有 name、description;` +
              `everyMin(1~1440 的整数)和 dailyAt("HH:MM")恰好写一个;retryMin 是 1~60 的整数;每插件最多 ${JOBS_PER_PLUGIN} 条)`
          )
        }
        const source = deps.manifestOf(plugin)?.name ?? plugin
        const specs: PeriodicJobSpec[] = jobs.map((j) => ({
          ...j,
          id: pluginJobId(plugin, j.id),
          source,
          run: async () => {
            // 能力按这一代宿主现查:插件关了 / 换代了,残留的注册表项跑一下就该失败,而不是去调一个不存在的东西。
            if (!has(deps.capsOf(plugin), 'jobs')) throw new Error(`插件 ${plugin} 没在运行`)
            await deps.call(plugin, CALL_JOB, { id: j.id }, { timeoutMs: JOB_RUN_TIMEOUT_MS })
          }
        }))
        if (specs.length) jobOwners.add(plugin)
        else jobOwners.delete(plugin)
        deps.jobs(plugin, specs)
        return null
      }
    },
    'tasks.mirror.sync': {
      cap: 'tasks.mirror',
      run: async (plugin, params) => {
        const name = deps.manifestOf(plugin)?.name ?? plugin
        const r = sanitizeMirrorBatch(params, name)
        if ('error' in r) throw new Error(`tasks.mirror.sync:${r.error}`)
        const owner = mirrorKinds.get(r.batch.kind)
        if (owner && owner !== plugin) throw new Error(`tasks.mirror.sync:来源名「${r.batch.kind}」已经被插件 ${owner} 占了`)
        mirrorKinds.set(r.batch.kind, plugin)
        if (r.dropped) deps.log(plugin, 'warn', `镜像待办丢了 ${r.dropped} 条(externalId 不合规 / 重复,或没有 title)`)
        return deps.mirror(r.batch)
      }
    },
    'account.providers.set': {
      cap: 'account.provider',
      run: async (plugin, params) => {
        const owner = deps.manifestOf(plugin)?.name ?? plugin
        const raw = (params as { providers?: unknown } | null)?.providers
        const rows = Array.isArray(raw) ? raw : []
        const list: AccountProviderEntry[] = []
        let dropped = 0
        for (const row of rows) {
          const p = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>
          const id = typeof p['id'] === 'string' && ACCOUNT_PROVIDER_ID_RE.test(p['id']) ? p['id'] : ''
          const label = typeof p['label'] === 'string' ? p['label'].trim().slice(0, 20) : ''
          const kind = p['kind'] === 'gateway' || p['kind'] === 'subscription' ? p['kind'] : null
          if (!id || !label || !kind || list.some((x) => x.key.endsWith(`/${id}`)) || list.length >= ACCOUNT_PROVIDERS_MAX) {
            dropped++
            continue
          }
          const key = `${plugin}/${id}`
          // 目录 / 用量只对网关有意义(订阅档的用量是会话内推送的,核心自己有)。
          const catalog = kind === 'gateway' && p['catalog'] === true
          const usage = kind === 'gateway' && p['usage'] === true
          const loginRaw = p['login'] as { label?: unknown } | undefined
          const loginLabel = loginRaw && typeof loginRaw.label === 'string' ? loginRaw.label.trim().slice(0, 16) : ''
          const alive = (): void => {
            if (!has(deps.capsOf(plugin), 'account.provider')) throw new Error(`插件 ${plugin} 没在运行`)
          }
          const run = (op: string, account: unknown, timeoutMs: number): Promise<unknown> => {
            alive()
            return deps.call(plugin, CALL_ACCOUNT, { id, op, ...(account ? { account } : {}) }, { timeoutMs })
          }
          list.push({
            key,
            plugin,
            owner,
            label,
            kind,
            catalog,
            usage,
            ...(catalog ? { fetchCatalog: async (acct) => sanitizeCatalog(await run('catalog', acct, ACCOUNT_FETCH_TIMEOUT_MS)) } : {}),
            ...(usage
              ? {
                  fetchUsage: async (acct) => {
                    const u = sanitizeUsage(await run('usage', acct, ACCOUNT_FETCH_TIMEOUT_MS))
                    if (!u) throw new Error('插件回来的用量格式不对(要 { spent: 非负数, limit?, window?, resetAt? })')
                    return u
                  }
                }
              : {}),
            ...(loginLabel
              ? {
                  login: { label: loginLabel },
                  runLogin: async () => {
                    const v = (await run('login', null, ACCOUNT_LOGIN_TIMEOUT_MS)) as { message?: unknown } | null
                    return typeof v?.message === 'string' ? { message: v.message.slice(0, 300) } : {}
                  }
                }
              : {})
          })
        }
        if (dropped) deps.log(plugin, 'warn', `账号接入方式丢了 ${dropped} 条(id 要 [a-z0-9_-]{1,40} 且不重复、要有 label、kind 只认 gateway / subscription,最多 ${ACCOUNT_PROVIDERS_MAX} 种)`)
        if (list.length) accountOwners.add(plugin)
        else accountOwners.delete(plugin)
        deps.accounts.set(plugin, list)
        return null
      }
    },
    'terminal.open': {
      cap: 'terminal.open',
      run: async (plugin, params) => {
        const r = sanitizeTerminalOpen(params)
        if ('error' in r) throw new Error(`terminal.open:${r.error}`)
        const owner = deps.manifestOf(plugin)?.name ?? plugin
        return deps.terminal.open({
          plugin,
          owner,
          title: r.title || owner,
          env: r.env,
          ...(r.claudeArgs ? { claudeArgs: r.claudeArgs } : { command: r.command })
        })
      }
    },
    // 收紧型策略(方案 §4.6)。这两个入口**只**收红线 / 说明 / 输入步骤:policy.ts 从参数里挑认识的字段拼新对象,
    // 插件多塞的 `allow`、`decision` 之类从来不会被拷到核心。核心也没有接这类东西的函数。
    'bash.policy.set': {
      cap: 'bash.policy',
      run: async (plugin, params) => {
        const name = deps.manifestOf(plugin)?.name ?? plugin
        const { redlines, notes, dropped } = sanitizeBashPolicy(params, plugin, name)
        if (dropped.length)
          deps.log(
            plugin,
            'warn',
            `这些策略规则不合规,没生效:${dropped.join('、')}(id 只许小写字母数字 _ -、不重复;program 是不带路径的文件名,pattern 是能编译的正则、≤300 字、flags 只认 i,两者至少一个;` +
              `红线要有 reason(≤300)、title ≤40;说明要有 note(≤200);各最多 ${POLICY_MAX_RULES} 条)`
          )
        deps.policy.setBash(plugin, { redlines, notes })
        policyOwners.add(plugin)
        deps.contributionsChanged?.()
        return null
      }
    },
    'askpass.set': {
      cap: 'askpass.provider',
      run: async (plugin, params) => {
        const name = deps.manifestOf(plugin)?.name ?? plugin
        const { steps, dropped } = sanitizeAskpassSteps(obj(params).steps, plugin, name)
        if (dropped.length)
          deps.log(
            plugin,
            'warn',
            `这些输入步骤不合规,没生效:${dropped.join('、')}(env 是大写字母开头的 3~40 位大写字母数字下划线、不许 SELENA_ 开头、不重复;` +
              `kind 只认 sudo / ssh-password / passphrase / mfa;maxAttempts 是 1~5 的整数;每插件最多 ${ASKPASS_MAX_STEPS} 条)`
          )
        deps.policy.setAskpass(plugin, steps)
        policyOwners.add(plugin)
        deps.contributionsChanged?.()
        return null
      }
    },
    'quit.register': {
      cap: 'quitHook',
      run: async (plugin) => {
        quitHooks.add(plugin)
        return null
      }
    },
    'shell.openExternal': {
      cap: null,
      run: async (plugin, params) => {
        // http(s) 谁都能开;别的协议只认主进程自己扫到的清单里 `externalSchemes` 声明过的(不信消息里自报的)。
        // 系统里没人认领这个协议时 deps.openExternal 会 reject,原样抛回去 —— 插件据此退回 https 那条路。
        const url = obj(params).url
        const scheme = typeof url === 'string' ? urlScheme(url) : null
        const ok = typeof url === 'string' && (/^https?:\/\//i.test(url) || (!!scheme && (deps.manifestOf(plugin)?.externalSchemes ?? []).includes(scheme)))
        if (!ok) throw new Error(`openExternal 只收 http(s) 地址,或清单 externalSchemes 里声明过的协议${scheme ? `(这条是 ${scheme}:)` : ''}`)
        await deps.openExternal(url)
        return null
      }
    }
  }

  return {
    api,
    panels,
    tasksChanged() {
      const ids = deps.running().filter((id) => has(deps.capsOf(id), 'tasks.read'))
      if (!ids.length) return
      const view = tasksView(deps.tasks.snapshot())
      for (const id of ids) deps.notify(id, EVENT_TASKS_CHANGED, view)
    },
    down,
    entry: (plugin) => entries.get(plugin),
    chips() {
      const out: PluginChipView[] = []
      for (const id of deps.running()) {
        // 能力是按这一代宿主的名单现查的:关掉 / 换代后残留的不给。
        if (!has(deps.capsOf(id), 'ui.actions')) continue
        for (const c of chipsBy.get(id) ?? []) {
          out.push({
            key: `${id}/${c.id}`,
            plugin: id,
            label: c.label,
            ...(c.busyLabel ? { busyLabel: c.busyLabel } : {}),
            ...(c.suggestSlot ? { suggestSlot: c.suggestSlot } : {})
          })
        }
      }
      return out
    },
    stamps() {
      const out: TagStampView[] = []
      const taken = new Set<string>()
      for (const id of deps.running()) {
        if (!has(deps.capsOf(id), 'tasks.write')) continue
        for (const s of stampsBy.get(id) ?? []) {
          if (taken.has(s.tag)) continue
          taken.add(s.tag)
          out.push({ ...s, plugin: id })
        }
      }
      return out
    },
    async runChip(key) {
      const i = key.indexOf('/')
      const plugin = i > 0 ? key.slice(0, i) : ''
      const id = i > 0 ? key.slice(i + 1) : ''
      if (!(chipsBy.get(plugin) ?? []).some((c) => c.id === id) || !has(deps.capsOf(plugin), 'ui.actions')) {
        return { message: '这颗按钮的插件已经不在了。' }
      }
      try {
        const r = obj(await deps.call(plugin, CALL_CHIP, { id }, { timeoutMs: CHIP_TIMEOUT_MS }))
        const ask = str(r.ask, 2000)
        if (ask) return { ask }
        return { message: str(r.message, 300) ?? '办完了。' }
      } catch (err) {
        const name = deps.manifestOf(plugin)?.name ?? plugin
        return { message: `插件「${name}」没办成:${(err as Error).message}` }
      }
    },
    focusChanged(focused) {
      for (const id of deps.running()) if (has(deps.capsOf(id), 'events')) deps.notify(id, EVENT_APP_FOCUS, { focused })
    },
    screenLockChanged(locked) {
      if (locked === screenLocked) return
      screenLocked = locked
      for (const id of deps.running()) if (has(deps.capsOf(id), 'events')) deps.notify(id, EVENT_SCREEN_LOCK, { locked })
    },
    activated(plugin) {
      panels.up(plugin)
      if (screenLocked && has(deps.capsOf(plugin), 'events')) deps.notify(plugin, EVENT_SCREEN_LOCK, { locked: true })
    },
    promptOf: (plugin) => (promptBy.get(plugin)?.list ?? []).map((f) => ({ ...f, lines: [...f.lines] })),
    contributionsOf(plugin) {
      if (!deps.capsOf(plugin)) return undefined
      const tools = (entries.get(plugin)?.tools ?? []).map((t) => {
        const cls = t.class ?? 'write'
        return { name: t.name, class: cls, butler: !!t.butler }
      })
      const pol = deps.policy.of(plugin)
      const policy = pol && {
        redlines: pol.redlines.map((r) => ({ id: r.id, when: describeMatcher(r.match), text: r.title ? `${r.title}:${r.reason}` : r.reason })),
        notes: pol.notes.map((r) => ({ id: r.id, when: describeMatcher(r.match), text: r.note })),
        askpass: pol.askpass.map((r) => ({ id: r.id, when: describeMatcher(r.match), env: r.env, kind: r.kind }))
      }
      return { prompt: (promptBy.get(plugin)?.list ?? []).map((f) => ({ ...f, lines: [...f.lines] })), tools, ...(policy ? { policy } : {}) }
    },
    hasQuitHooks: () => deps.running().some((id) => quitHooks.has(id) && has(deps.capsOf(id), 'quitHook')),
    async runQuitHooks(budgetMs) {
      const deadline = now() + budgetMs
      // running() 是这一代宿主的加载顺序 = 依赖在前;逆序 = 先收依赖别人的那个。
      const order = deps.running().filter((id) => quitHooks.has(id) && has(deps.capsOf(id), 'quitHook')).reverse()
      for (const id of order) {
        const left = deadline - now()
        if (left <= 0) {
          deps.log(id, 'warn', `退出时间用完了(合计 ${Math.round(budgetMs / 1000)} 秒),没等它的退出回调`)
          continue
        }
        try {
          await deps.call(id, CALL_QUIT, {}, { timeoutMs: left })
        } catch (e) {
          deps.log(id, 'warn', `退出回调没跑完:${(e as Error).message}`)
        }
      }
    }
  }
}

/** 给插件的那一份:只有待办和工作流,计时记录 / 心跳不给。 */
export function tasksView(s: TasksSnapshot): { tasks: OrgTask[]; workflow: TasksSnapshot['workflow'] } {
  return { tasks: s.tasks, workflow: s.workflow }
}
