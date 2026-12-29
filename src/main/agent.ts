/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期(2026-10-04 补 EnterPlanMode 档位广播时从 799 推到 804) */
// ─────────────────────────────────────────────────────────────────────────────
// Claude Agent SDK integration — MAIN PROCESS ONLY.  (M1: real streaming session.)
// ─────────────────────────────────────────────────────────────────────────────
//
// The Agent SDK must run in the Electron main process: it spawns a bundled native
// Claude Code binary as a subprocess, needs Node.js, and touches the filesystem —
// none of which exist in the sandboxed renderer (设计文档 §4.6 / ADR #2).
//
// STREAMING INPUT MODE (ADR #3): a session opens ONE `query()` whose prompt is a
// long-lived async iterable of user messages. New messages pushed while a turn is
// running are queued/steered by Claude — native Claude Code behavior. The `Query`
// handle gives live controls: `interrupt()` (graceful stop) and `setModel()`.
//
// AUTH (设计文档 §2 / ADR #7): Selena does NOT set ANTHROPIC_API_KEY. The SDK
// subprocess reuses the user's already-logged-in Claude Code credentials
// (~/.claude + system keychain). We spread `process.env` so a user on an
// enterprise gateway (ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN) or a real API key
// keeps working — Selena never injects, stores, or forwards any token.
//
// SECURITY (A1): NON-bypass permission mode; every dangerous tool call routes
// through the pipeline (permission.ts + `canUseTool`). The user's prompt is passed
// as MESSAGE DATA only — never concatenated into a shell/exec string.

import { randomBytes } from 'node:crypto'
import {
  forkSession,
  getSessionMessages,
  query,
  type CanUseTool,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import type { AccountUsage, AgentEvent, AgentMode, ModelChoice, RawLogEntry, SessionListing } from '../shared/agent'
import { forkAtPoint } from './fork-point'
import { readFileSync } from 'fs'
import { writeJsonAtomic } from './store-file'
import { join } from 'path'
import { app } from 'electron'
import type { Capabilities, ContextCost } from '../shared/mcp'
// 会话契约(SessionConfig / SessionHandlers / AgentSession)现在住在 driver 边界那个中立文件里
// (src/main/harness/driver.ts):agent.ts 是 Claude 的**实现**,依赖契约而不再定义契约(§5.1 #2)。
// 这三个类型一个 SDK 字段都不带,搬家是纯类型重定位 —— 运行时逐字节等价。
import type { AgentSession, SessionConfig, SessionHandlers } from './harness/driver'
export type { AgentSession, SessionConfig, SessionHandlers } from './harness/driver'

// 系统提示的拼装(Selena 规矩 + 记忆块 + 记忆/密钥工具说明)在 ./session-prompt:本机 Claude 与
// Codex 会话共用一份。纯文本常量本身在 electron-free 的 ./agent-system-prompt(colima 节点也读)。
import { systemAppend } from './session-prompt'
import { createInputQueue } from './agent-input-queue'
export { createInputQueue } from './agent-input-queue'
// 模型自己调 EnterPlanMode/ExitPlanMode 切档位时,用和手机远程改档位同一条广播通知渲染层
// (见下面 canUseTool 里 currentMode 那段 ⚠️)—— 复用而非重开一条通道,行为(有窗口广播/
// 没窗口攒存根)不该分叉成两份。
import { noteRemoteTabOptions } from './phone-tab-options'

// 弹卡之前那条快放链(ApprovalBroker)和「本次运行始终允许」那张表(always-allowed.ts,本机远程一张)。
import { createApprovalBroker } from './approval-broker'
import { alwaysAllowedFor } from './always-allowed'
import { LOCAL_CLAUDE_HARNESS_ID } from '../shared/harness'

/** 本机额外快放的工具(Broker 第 2 步)。request_secret 自己会弹要值的卡,再问一次是重复确认。 */
const LOCAL_FAST_ALLOW: ReadonlySet<string> = new Set(['mcp__selena__request_secret'])

import { mcpGate, mergeHooks, permissionOptions } from './permission'
import { prepareIntegrationDescribe } from './integrations/registry'
import type { PermissionRules } from '../shared/perm-rules'
import { addAgentAllowRules, effectiveBaseUrl, getAgentPermissions, modelFor, modelUnconfiguredWarning, sdkEnvOptions } from './model-config'
import { applySuggestGateEnv, type SuggestGate } from '../shared/prompt-suggest-gate'
import { claudeCodeExecutable } from './sdk-binary'
import { makePreCompactHook } from './compact-hook'
import { compactEtaMs, noteCompactDuration } from './compact-eta'
import { buildMcpServers, sessionPlugins, sessionSkills } from './mcp'
import { userAgentsForOptions } from './user-agents'
import { userHooksForOptions } from './user-hooks'
import { toolPolicyForOptions } from './tool-policy'
import { appendAudit } from './audit'
import { sessionTitles } from './session-titles'
import { sessionTags } from './session-tags'
// 「会话记录在哪台机器上读」的分流(§5.6 / B4.5)。⚠️ 别把这两个换回 SDK 的
// `listSessions`/`getSessionInfo` —— 那两个只认这台 mac 上的 `~/.claude/projects/`。
import { SessionsUnreachable, sessionsAt, skippedText, transcriptPathAt } from './session-repo'
import { createWakeWatcher, localTranscriptPath } from './bg-note-live'
import type { RemoteRpcOpts } from './harness-fs'
import { createStallWatchdog } from './agent-stall'
import { createBgResyncWatchdog } from './agent-bg-resync'
import { askSideVia, CLI_EXITED_TEXT, dedupeCapabilityNames, gatewayAuthText, isAuthMessage, isResumeMissing, mapMode, modeFromSdk, normalizeUsage, OWNER_BLOCKED_TEXT, parseQuestions, RESUME_MISSING_TEXT, rewindWithFileList, throttleAsync, toContextBreakdown, toContextCost, toFriendlyError } from './agent-helpers'
import { noteAuthExpired } from './claude-auth'
import { commandsFromQuery, contextCeilingFromQuery, isWritesLostNotice, newSlashState, translateSdkMessage, type TaskAccum } from './agent-translate'
import { notifyWritesLostAfterEnd } from './writes-lost-notify'
import { resumedTasks } from './resume-tasks'
import { beginAskpassSession, localCredentialTarget } from './sudo-askpass'
import { beginSshAskpassSession } from './sudo-askpass-ssh'
import { sudoTargetOf, credentialKindLabel } from '../shared/sudo-target'
import { askpassStepsFor } from './bash-policy'
import { attachAskpassSteps } from './env-askpass'
import { secretEnvScriptPath, secretVault } from './secret-vault-store'
import { secretRequester } from './secret-request'
import { redactSdkMessage, secretHooks, wrapCanUseToolWithSecrets } from './secret-vault'
import type { SecretToolsCtx } from './butler-tools/secrets'

// Capability snapshot (§ settings "能力总览"). The SDK's `system/init` message reports
// exactly what THIS session can use — tools/skills/agents/mcp/commands/model/mode. We
// cache the last one seen (from any real session or an on-demand probe) so Settings can
// show the ground truth instead of a hand-maintained list. Config is session-invariant
// (cwd doesn't change the toolbox), so one global snapshot serves every project.
let lastCapabilities: Capabilities | null = null

/**
 * Refine MCP connection statuses. The `init` message reports servers mid-handshake
 * (they connect ASYNCHRONOUSLY after init — so they read 'pending' there, which is why
 * the overview first showed everything as not-connected). Poll the live status until no
 * server is still 'pending' (or a short budget elapses), returning the settled list with
 * error messages. Falls back to the init-reported list on any failure.
 */
async function settleMcpStatus(q: Query, fallback: Capabilities['mcpServers']): Promise<Capabilities['mcpServers']> {
  const BUDGET_MS = 6_000
  const STEP_MS = 600
  let servers = fallback
  for (let waited = 0; waited <= BUDGET_MS; waited += STEP_MS) {
    try {
      const st = await q.mcpServerStatus()
      if (Array.isArray(st) && st.length > 0) {
        // `tools` 只有 connected 时才有(SDK 类型标注 optional)——按工具数展示(类似 Claude Code
        // `/mcp` 面板那句"65 tools"),而不是把整份工具清单(含每个工具的说明)搬进渲染层。
        servers = st.map((s) => ({ name: s.name, status: s.status, error: s.error, toolCount: s.tools?.length }))
        if (!st.some((s) => s.status === 'pending')) break
      }
    } catch {
      break // API unavailable/older CLI — keep the init-reported statuses
    }
    await new Promise((r) => setTimeout(r, STEP_MS))
  }
  return servers
}

/**
 * 逐项上下文占用(能力总览里「各占多少」那一段)。**零 token** —— 同 settleMcpStatus,
 * 走控制协议,不跑回合(实测回包 `apiUsage` 恒 null)。
 *
 * ⚠️ **`detail:'summary'` 是量出来的选择,不是图省事** —— 四趟实测
 * (e2e/labs/_context-usage-probe.mjs):
 *   · 逐份技能的 token:summary 与 full **逐条一模一样**;
 *   · 逐个 MCP 工具:    summary 低约 4%(489/93 → 469/89),排序不变;
 *   · 耗时:             summary 14~273ms,full **3.2~10.9s**。
 * 而 `refreshCapabilities` 整趟的预算只有 20s,里头已经躺着 settleMcpStatus 的 6s。挂一个
 * 方差 3~11s 的调用进去,慢的那几趟会把整趟顶穿 —— 而顶穿的后果不是"少一段数",是
 * **整份快照退回上一次的**,面板照常画得好好的、只是内容是旧的。为了 4% 的精度换这个,不值。
 * 代价说清楚:**聚合**值在 summary 下差得离谱(System tools 11377 vs 7299,+56%),所以
 * `ContextCost` 压根不收聚合类别,面板也只画逐项 + 那个"没进窗口"的合计。
 *
 * 失败**返回 undefined 而不是抛**:这一段是锦上添花,不该把整份能力快照拖黄。但要记一条 ——
 * 界面上"没测到"会表现为留白,不留痕的话这个留白永远查不出原因。
 */
async function probeContextCost(q: Query): Promise<ContextCost | undefined> {
  try {
    return toContextCost(await q.getContextUsage({ detail: 'summary' })) ?? undefined
  } catch (err) {
    console.warn('[sdk:caps] 逐项上下文占用没测到,面板那一段留白:', err instanceof Error ? err.message : String(err))
    return undefined
  }
}

/**
 * Flag-settings 层 —— **主对话与能力探测必须用同一份**,否则面板报的不是真话。
 *
 * Ultracode = xhigh effort + standing workflow orchestration。
 */
function flagSettings(ultracode = false): { ultracode?: true; enableWorkflows?: true } {
  return ultracode ? { ultracode: true, enableWorkflows: true } : {}
}

/**
 * 会话「热切换」失败时留一条 —— **这一类失败此前是全静默的**。
 *
 * 为什么非记不可:这四处(interrupt / setModel / setEffort / setMode)都是**先改内部状态、
 * 再 await 那个控制协议调用**。await 抛了的话内部状态已经是新值了,于是:
 *   界面显示新档 → main 的 `currentEffort` 也是新档 → 而 SDK 那边还在旧档。
 * 三者里两个说谎,并且**没有任何地方记下发生过**。4a9e598 修的那个 bug(键名写成 `effort`
 * 而不是 `effortLevel`,`applyFlagSettings` 静默忽略)正是这个形状 —— 那次能查出来靠的是
 * 行为探针,不是日志,因为压根没有日志。
 *
 * ⚠️ 刻意**不回滚内部状态**:回滚会让 main 和界面朝相反方向不一致(界面已经画成新值了),
 * 那是把一种撒谎换成另一种。要修得对,得让调用方拿到失败并把界面也退回去 —— 那是另一个改动。
 * 这里先做到"发生了能查得到"。
 */
/**
 * 把密钥通道的两个 env(CLAUDE_ENV_FILE / SELENA_SECRET_SOCK)并进 `sdkEnvOptions()` 的 env。
 * ⚠️ `options.env` 是**整份替换**子进程环境的(不是叠加),所以只能在它算出来的那份上加,
 *    不能另起一份 `env:` —— 另起会把账号/网关那套全抹掉。
 */
function withSecretEnv<T extends { env?: Record<string, string | undefined> }>(opts: T, extra: Record<string, string> | null): T {
  if (!extra) return opts
  return { ...opts, env: { ...(opts.env ?? process.env), ...extra } }
}

/** 把灰字闸的那一行 env 并进 {@link withSecretEnv} 的 extra。不表态(`undefined`)就原样返回。 */
function suggestGateExtra(gate: SuggestGate | undefined, extra: Record<string, string> | null): Record<string, string> | null {
  if (!gate) return extra
  return applySuggestGateEnv({ ...(extra ?? {}) }, gate) as Record<string, string>
}

function noteLiveSwitchFailed(what: string, detail: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err)
  console.warn(`[sdk:switch] ${what} 没切成(${detail})—— 界面和内部状态已经是新值,SDK 那边还是旧的:${msg}`)
}

/** Extract a Capabilities snapshot from an `init` system message (fields read defensively). */
function toCapabilities(m: Record<string, unknown>): Capabilities {
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const servers = Array.isArray(m['mcp_servers'])
    ? (m['mcp_servers'] as unknown[])
        .map((s) => (s && typeof s === 'object' ? (s as Record<string, unknown>) : {}))
        .filter((s) => typeof s['name'] === 'string')
        .map((s) => ({ name: s['name'] as string, status: typeof s['status'] === 'string' ? (s['status'] as string) : 'unknown' }))
    : []
  const plugins = Array.isArray(m['plugins'])
    ? (m['plugins'] as unknown[])
        .map((p) => (p && typeof p === 'object' ? (p as Record<string, unknown>) : {}))
        .filter((p) => typeof p['name'] === 'string')
        .map((p) => ({ name: p['name'] as string }))
    : []
  return {
    tools: strs(m['tools']),
    skills: strs(m['skills']),
    agents: strs(m['agents']),
    mcpServers: servers,
    slashCommands: strs(m['slash_commands']),
    plugins,
    model: typeof m['model'] === 'string' ? (m['model'] as string) : '',
    permissionMode: typeof m['permissionMode'] === 'string' ? (m['permissionMode'] as string) : '',
    version: typeof m['claude_code_version'] === 'string' ? (m['claude_code_version'] as string) : '',
    ok: true,
    capturedAt: new Date().toISOString()
  }
}

/**
 * 能力快照(设置 → 「Selena 能力总览」)。**读最近一段真实对话的 `init`**,不另起探测会话。
 *
 * ⚠️ **这里原来是一次性探测,已实测坏掉并改掉**(2026-07-30):原实现开一个 `query()`,prompt 是
 * 一个「永不 yield 的流」,靠注释里那句"SDK 在连上时就发 init、不必消费 prompt"拿快照。**那句话
 * 现在不成立了** —— 实测同一份配置:
 *   - 永不 yield 的流式 prompt   → 20s 内**一条 init 都没有**(界面因此显示「可能未登录或启动
 *     超时」,而账号其实是好的 —— 一句假话比没有更糟);
 *   - 立刻 return 的空流         → 流直接结束,也没有 init;
 *   - 字符串 prompt(含空串 `''`)→ init 300ms 就到,但**真发了一次请求**:实测
 *     `cache_creation 22259 tokens / $0.22`。而这个面板是**挂载即加载**的,等于每次打开设置烧两毛。
 * 结论:拿不到"零成本的 init"。而**真会话本来就在填这个快照**(见 createSession 里的
 * `lastCapabilities = snap`),所以直接用它 —— 零成本、且报的就是真实会话的能力。
 *
 * 代价(诚实记下):没聊过天时没有快照,面板显示"开一段对话后自动填上";改完 MCP/技能开关也要
 * 等下一段对话才刷新。这比"每次打开设置花两毛钱"和"谎报未登录"都好。
 */
/** 快照的落盘位置。见 {@link capabilitiesSnapshot} 为什么必须落盘。 */
function capsPath(): string {
  return join(app.getPath('userData'), 'capabilities.json')
}

/**
 * 记一份快照(内存 + 磁盘)。真会话的 init 一到就调。永不抛。
 *
 * **所有写快照的路都必须经这一个口**(init、刷新按钮、MCP 状态落定、commands_changed 四处),
 * 因为去重就收在这儿(`dedupeCapabilityNames`,理由见它的头注)。
 *
 * ⚠️ 返回的是**存进去的那一个对象**,不是传进来的那个 —— 去重会新建一层。调用方要拿它跟
 * `lastCapabilities` 做恒等比较(下面 settleMcpStatus 那处的"我这份还是最新的吗")就必须用
 * 返回值,拿手上那个 `snap` 比会恒为 false,表现是 MCP 圆点永远停在握手中的 'pending'。
 */
function rememberCapabilities(snap: Capabilities): Capabilities {
  const clean = dedupeCapabilityNames(snap)
  lastCapabilities = clean
  // 写不下去顶多是重启后面板空着(writeJsonAtomic 自己吞异常)。
  writeJsonAtomic(capsPath(), clean, false)
  return clean
}

export function capabilitiesSnapshot(): Capabilities {
  // 内存里没有就读盘。**这一步是必需的,不是优化**:`lastCapabilities` 是进程内的,而它只由
  // 真会话填 —— 所以每次重启后面板都空着,直到你在主对话里说句话。用户实测就撞在这:一直用
  // 秘书面板(那条路不填这个快照),点「刷新」永远是空的。落盘 + 显示时间之后,重启也看得到
  // 上次的清单,而"它可能过时了"由界面上那个时间说清楚。
  if (!lastCapabilities?.ok) {
    try {
      const disk = JSON.parse(readFileSync(capsPath(), 'utf8')) as Capabilities
      // 也过一遍去重:盘上那份是**这次改动之前**写的,里面可能已经带着重复(实测
      // 2026-09-11 那份就带),不洗一遍等于旧文件把这个 bug 一直续到下一次真会话。
      if (disk && disk.ok === true && Array.isArray(disk.tools)) lastCapabilities = dedupeCapabilityNames(disk)
    } catch {
      /* 没有落盘过 / 坏文件 → 走下面的空态 */
    }
  }
  return (
    lastCapabilities ?? {
      tools: [],
      skills: [],
      agents: [],
      mcpServers: [],
      slashCommands: [],
      plugins: [],
      model: '',
      permissionMode: '',
      version: '',
      ok: false
    }
  )
}

/**
 * 现查一次能力(设置里点「刷新」走这条)。**零 token** —— 不消费 prompt、不产生任何回合。
 *
 * 为什么这样才行(三条都是实测出来的,别再走回头路):
 *   - `init` 消息**只在回合开始时**才进消息流。一个"永不 yield 的流式 prompt" 20s 等不到它
 *     (原来的 `probeCapabilities` 就是这么坏掉的,界面上表现为「可能未登录」)。
 *   - 想靠字符串 prompt 逼出 init 就**真发了一次请求**:实测 `cache_creation 22259 tokens / $0.22`。
 *     这个面板是挂载即加载的,那等于每次打开设置烧两毛。
 *   - 但**控制协议在 idle 会话上就能问**:`reloadSkills()` / `mcpServerStatus()` 300ms 就回,
 *     且不产生 assistant/result 消息(实测 cost 为 null)。
 *
 * 所以只现查这两样(它们也正是唯一没有别处可看的两样);其余字段沿用最近一段真实对话的快照。
 */
export async function refreshCapabilities(): Promise<Capabilities> {
  const base = capabilitiesSnapshot()
  const abortController = new AbortController()
  // 永不 yield 的 prompt:会话起得来、控制协议能用,但一个回合都不会跑。
  // 刻意不 yield:这个流只是让会话建起来好用控制协议(reloadSkills / mcpServerStatus),
  // 一个回合都不该跑 —— yield 了就要真花钱。
  // eslint-disable-next-line require-yield
  const idle: AsyncGenerator<SDKUserMessage> = (async function* () {
    await new Promise<void>((resolve) => {
      if (abortController.signal.aborted) return resolve()
      abortController.signal.addEventListener('abort', () => resolve(), { once: true })
    })
  })()
  const timer = setTimeout(() => abortController.abort(), 20_000)
  try {
    const q: Query = query({
      prompt: idle,
      options: {
        cwd: app.getPath('userData'),
        abortController,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        includePartialMessages: false,
        // 与真会话同源:同一份 env / settingSources / MCP / plugins / settings,否则报的不是真话。
        ...sdkEnvOptions(),
        // §2.2 砍掉了「跟随系统 ~/.claude/settings.json」那一档 —— 恒 `[]`,不用再问
        // "这台引擎的配置来源是不是 system"(那个问题从此没有意义)。
        settingSources: [],
        settings: flagSettings(),
        strictMcpConfig: true,
        mcpServers: buildMcpServers(),
        plugins: sessionPlugins(),
        skills: sessionSkills(),
        stderr: (data: string) => {
          if (process.env['SELENA_DEBUG']) console.error('[sdk:caps:stderr]', data)
        }
      }
    })
    // 技能:插件技能带 `<plugin>:<slug>` 前缀(实测 `selena-learned:book-room`)。
    // ⚠️ 这张单子**会有重复**(实测 `selena-skills:archify` ×2)—— 去重在 rememberCapabilities
    //    那一个口上做,这里不重复做一遍(两处各写一份迟早会漂开)。
    const reloaded = await q.reloadSkills()
    const skills = (reloaded?.skills ?? [])
      .map((s) => (typeof s === 'string' ? s : (s as { name?: string }).name ?? ''))
      .filter((n): n is string => Boolean(n))
    // MCP:init 报的是握手中的状态('pending'),所以要轮到落定 —— 否则圆点全是"没连上"。
    const mcpServers = await settleMcpStatus(q, base.mcpServers)
    // 逐项上下文占用 —— ⚠️ **必须排在 settleMcpStatus 之后**。实测:握手还没落定就问,
    // `mcpTools` 恒空(工具那时还没进提示),而且不报错、只是少一段 —— 面板会安静地把
    // "外部工具不占地方"画出来。同一条异步握手的坑,settleMcpStatus 的头注里写的是另一半。
    const contextCost = await probeContextCost(q)
    const snap: Capabilities = { ...base, ok: true, skills, mcpServers, contextCost, capturedAt: new Date().toISOString() }
    // 回**存进去的那一份**(去重之后的),不是手上这个 —— 否则点一次「刷新」,面板拿到的是
    // 带重复的那版,而盘上是干净的:同一件事两个答案。
    return rememberCapabilities(snap)
  } catch (err) {
    // ⚠️ **不再锁在 SELENA_DEBUG 后面**。这一条的后果是用户看得见的:探测失败就退回 `base`
    // (上一次的快照,或者空的)—— 于是「设置→诊断→能力总览」照常画出一份看着正常的表,
    // 只是内容是旧的。"读不到 ≠ 没有"这条纪律在这儿被日志的开关抹掉了:默认跑的时候,
    // 一次失败在任何地方都留不下痕迹。子进程的 stderr 仍然锁着(那才是量大的那部分)。
    console.warn('[sdk:caps] 能力探测失败,面板用的是上一次的快照:', err instanceof Error ? err.message : String(err))
    return base
  } finally {
    clearTimeout(timer)
    abortController.abort()
  }
}

// ── 用量兜底探测 ───────────────────────────────────────────────────────────────
// `agent:usage` 本来只问活跃会话(见 agent-ipc.ts)。问题是那条路有两个洞:
//   ① 冷启动还没说过话 → 一段会话都没有 → 永远 null;渲染侧的 localStorage 种子一旦
//      没写成过(新机器 / 清过缓存),顶部那颗 pill 就一直空着;
//   ② 会话在、但 `getUsage()` 抛了(实验性 API,签名随时会变)→ 同样静默变 null。
// 两个洞是同一个兜底:不依赖会话,自己开一段**永不 yield** 的 idle 会话去问 ——
// 和 refreshCapabilities 同一条路子,实测零 token(total_cost_usd 0、2.5s 回)。
//
// 节流是必须的,不是优化:渲染侧每 45s 轮询一次,而每次探测都要拉起一个 claude 子进程。
// 命中缓存就直接给旧值 —— 用量本来就是分钟级的东西,5 分钟的陈旧度看不出来。
const USAGE_PROBE_TTL_MS = 5 * 60_000

async function runUsageProbe(): Promise<AccountUsage | null> {
  const abortController = new AbortController()
  // 永不 yield:会话建得起来、控制协议问得到,但一个回合都不跑(所以不花钱)。
  // eslint-disable-next-line require-yield
  const idle: AsyncGenerator<SDKUserMessage> = (async function* () {
    await new Promise<void>((resolve) => {
      if (abortController.signal.aborted) return resolve()
      abortController.signal.addEventListener('abort', () => resolve(), { once: true })
    })
  })()
  const timer = setTimeout(() => abortController.abort(), 20_000)
  try {
    const q: Query = query({
      prompt: idle,
      options: {
        cwd: app.getPath('userData'),
        abortController,
        // 这一处**不走** `sdkEnvOptions()`(见下:用量是账号级的,不要那套 env),所以二进制
        // 路径得自己带 —— 不带的话 SDK 会现去 sniff glibc/musl,那一下在主进程里是 1.7~3.6 秒
        // 的同步阻塞(全文在 sdk-binary.ts 文件头)。而这个探测恰恰是"要它快"才存在的。
        pathToClaudeCodeExecutable: claudeCodeExecutable(),
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        includePartialMessages: false,
        // 用量是**账号级**的,跟 MCP / 技能 / 插件都无关 —— 刻意不带那一套(refreshCapabilities
        // 要带是因为它报的就是那些东西)。少加载一堆东西,这次探测才快。
        // ⚠️ 但 settingSources 不属于"那一套":省略 = 恒定加载 ~/.claude/settings.json
        // (matches CLI defaults),这个探测会话会偷读全局的 env / model 覆盖(CLAUDE.md /
        // hooks / permissions 因为 cwd 是 userData、且这段流永不 yield，大概率够不着，但
        // 不该靠"大概率"）。和另外 14 个 query() 调用点一样恒 []（设计文档 §3.P0″）。
        settingSources: [],
        stderr: (data: string) => {
          if (process.env['SELENA_DEBUG']) console.error('[sdk:usage:stderr]', data)
        }
      }
    })
    return normalizeUsage(await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET())
  } catch (err) {
    // 同上:失败 → null → 顶栏那颗 pill 一直空着,而"没查到用量"和"用量是 0"在界面上
    // 长得一模一样。默认就记一条,否则这颗 pill 为什么空着永远查不出来。
    console.warn('[sdk:usage] 用量探测失败,顶栏 pill 这一轮没有数:', err instanceof Error ? err.message : String(err))
    return null
  } finally {
    clearTimeout(timer)
    abortController.abort()
  }
}

const usageProbe = throttleAsync(USAGE_PROBE_TTL_MS, runUsageProbe)

/**
 * 不靠活跃会话拿一次账号用量。节流 {@link USAGE_PROBE_TTL_MS};并发调用共享同一次探测;
 * 失败也进缓存(理由见 throttleAsync)。
 */
export function probeUsage(): Promise<AccountUsage | null> {
  return usageProbe.get()
}

// SessionConfig / SessionHandlers / AgentSession 的定义已迁往 src/main/harness/driver.ts
// (driver 边界的中立词汇表,§5.1 #2)。本文件顶部已 import + re-export 它们,老的
// `import { ... } from './agent'` 仍然照常拿得到,调用方无需改动。

// createInputQueue 已抽到 electron-free 的 ./agent-input-queue(主对话、秘书、colima 收窄
// driver 三处共用同一驱动原语)。在本文件顶部 import,并原样 re-export —— 老调用方
// (butler-session.ts 的 `from './agent'`、其测试的 `vi.mock('./agent')`)一行不用改。



/**
 * Open a live streaming session. Emits friendly events as Claude works; `send()`
 * pushes turns (queued/steered mid-run by the SDK). No stub, no canned data.
 *
 * `harnessId`(方案 §3.2)—— 这一段会话跑在哪台引擎上,**只用来解析那台引擎的模型覆盖**
 * (env / settingSources / 模型槽位 / 出错提示里的服务地址)。刻意不进 `SessionConfig`:
 * 那是 driver 边界的中立词汇表,不该长出 SDK 侧的字段;而这里是本机 Claude Code driver
 * 独有的第三参,远程引擎那半根本收不到 mac 侧的 env(见 `sdkEnvOptions` 上那条 ⚠️)。
 */
export function createSession(config: SessionConfig, handlers: SessionHandlers, harnessId?: string): AgentSession {
  const { cwd, runId, model, effort, ultracode, mode, resume, generalMode, projectId, sessPerm, mcpOverrides } = config
  // 会话层的 MCP 覆盖是可变的(chip 拨一下就要立刻生效),放进一个可写的闭包变量,
  // 而不是原样用 `config.mcpOverrides` 那份快照 —— 后者只是「开会话那一刻」的值。
  let mcpOv: Record<string, boolean> = { ...mcpOverrides }
  const input = createInputQueue()
  const abortController = new AbortController()
  /**
   * 消费循环收场了(迭代器抛出或走完)⇒ CLI 子进程已经不在,这个对象从此是个空壳(B1,
   * 2026-11-07)。`isAlive()` 答的就是它:agent-ipc 见到"死了"会丢掉它、带着 resume 重建 ——
   * 不答的话那一支永远不走,下一句 `send` 只会亮一个再也灭不掉的转圈。
   */
  let loopEnded = false
  /**
   * 是**我们**拆的(`end()`)—— 只有这种收场才不出声。
   *
   * ⚠️ 不拿 `abortController.signal.aborted` 判(原来就是那么判的):子进程死后 SDK 只要再往
   *    stdin 写一次,就会**自己** abort 我们传进去的这个 controller(sdk.mjs 的
   *    `streamInput(t).catch((o)=>n.abort(o))`,实测 reason = "ProcessTransport is not ready for
   *    writing")。拿它判,"子进程在写入当口死掉"那一种就被当成"我们拆的"整段静默吞掉。
   */
  let endedByUs = false
  /** resume 不到这件事已经在 `result` 那条气泡里说清了 —— 收场时别再说第二遍。 */
  let resumeExplained = false
  /**
   * CLI 因为会话归属账号对不上没发请求(见 ModelConfig.crossAccountResume)。它自己不退出,但放行开关是
   * 建进程那一刻进 env 的:留着它,用户打开开关后再发一句还是进这个老进程、照样被拦。所以这一轮收场就
   * 作废这段会话,下一句由 agent-ipc 带着原来的 resume 重建。
   */
  let ownerBlocked = false
  const toolLabels = new Map<string, { title: string; name: string }>()
  const suppressed = new Set<string>()
  // Q1 (task family): persistent across turns like `suppressed`, since the checklist is
  // built up across many TaskCreate/TaskUpdate calls (and results) over the session.
  // resume 时拿历史垫底 —— 否则恢复后第一条 TaskUpdate 找不到人,清单变成「任务 1/2/3」(resume-tasks.ts)。
  const tasks: TaskAccum[] = resumedTasks(cwd, resume)
  const pendingCreates = new Map<string, { content: string; activeForm?: string }>()
  let sessionId: string | null = null
  // 她闲着时被后台回报叫醒的那一轮:消息流里没有那条回报,回头读 jsonl 补发(见 bg-note-live.ts)。
  const wakeWatch = createWakeWatcher(() => (sessionId ? localTranscriptPath(cwd, sessionId) : null))
  let currentModel = model
  let currentEffort = effort
  let currentUltra = ultracode ?? false
  let currentMode = mode
  /**
   * 工作方式**在我们之外**变了(模型自己调 EnterPlanMode/ExitPlanMode)—— 记账 + 告诉界面。
   *
   * 两件事必须一起做,所以只留这一个入口:
   *  ① `currentMode` 要跟上,否则 `setMode()` 的早退会以后拒绝再切同一档;
   *  ② composer 底部那个「工作方式」选择器只认用户的点击,不喊一声它就一直显示旧档
   *     (用户 2026-10-04 报的就是这个)。
   *
   * 走 `noteRemoteTabOptions` 而不是自己 broadcast:那是「档位在渲染层之外被改了」既有的
   * 唯一通道(手机远程改档位走的也是它),连「没有窗口时攒存根、下次开窗认领」这半边行为
   * 都一并复用。用户自己点出来的那条路不经过这里(走 `setMode`,界面本来就是发起方)。
   */
  const noteModeChanged = (next: AgentMode): void => {
    if (next === currentMode) return
    currentMode = next
    noteRemoteTabOptions({ id: runId, mode: next })
  }
  let permSeq = 0
  /**
   * Id for a parked prompt. The readable `${runId}:perm:${n}` prefix is kept for
   * debugging; the random tail is defence in depth — ./pending's owner check is the real
   * gate, but an unguessable id means a blind caller can't even NAME a live request.
   * Treated as opaque everywhere: nothing parses it, it's only ever a map key.
   */
  const promptId = (kind: 'perm' | 'ask' | 'askpass'): string =>
    `${runId}:${kind}:${++permSeq}:${randomBytes(9).toString('base64url')}`
  // 日常工作台的自动打标签挪到了 ipc-context 的事件包装层(session-autotag.ts,评审 2-1)。
  // 「允许所有操作」(allow-all)的会话级状态现在在 Broker 实例里(createApprovalBroker,一段会话一个)。
  // C1: running token + cost totals across this session's turns (fed into `usage` events).
  const usageAcc = { session: 0, costUsd: 0, costCum: 0, tokCum: 0, liveOutputDone: 0, liveOutput: 0, thinkingDone: 0, thinkingLive: 0 }
  // Persistent stream state (survives per-message ctx rebuilds): whether a `thinking`
  // content block is open (to pair content_block_start/stop), and the last rate-limit
  // status seen (rate_limit_event fires every turn — only surface a notice on change).
  const streamState = { thinkingOpen: false, lastRateStatus: '' }
  // 斜杠命令那一路的会话级状态(见 TranslateCtx.slash):开场记下哪些命令绑死在终端上,
  // 因为中途那条 commands_changed 不带这个标。
  const slashState = newSlashState()

  // E17: ring buffer of raw SDK messages for the「技术信息」panel. stream_event deltas are
  // skipped (hundreds per turn — they'd evict everything informative); each entry's
  // JSON is capped so one huge tool_result can't bloat the buffer or the IPC reply.
  const RAW_LOG_MAX = 300
  const RAW_JSON_CAP = 8_000
  const rawLog: RawLogEntry[] = []
  const recordRaw = (message: SDKMessage): void => {
    if ((message as { type?: string }).type === 'stream_event') return
    let json: string
    try {
      json = JSON.stringify(message)
    } catch {
      return
    }
    if (json.length > RAW_JSON_CAP) json = `${json.slice(0, RAW_JSON_CAP)}…(截断,共 ${json.length} 字符)`
    rawLog.push({ ts: Date.now(), json })
    if (rawLog.length > RAW_LOG_MAX) rawLog.splice(0, rawLog.length - RAW_LOG_MAX)
  }

  // canUseTool = tier-2 gate. Only calls that passed the redline hook and weren't
  // auto-approved reach here. 弹卡之前的快放链收进了 ApprovalBroker(approval-broker.ts,多引擎方案 §4.4),
  // 这里只剩 Claude 本机特有的三件事:AskUserQuestion(intercept)、ExitPlanMode 跟档位、sudo 密码通道。
  // `opts.signal` aborts this specific prompt (turn interrupt / session teardown).
  const broker = createApprovalBroker(
    {
      cwd,
      // PreToolUse hook 已经跑过 gateToolCall,SDK 的 permissionMode 自己执行模式 —— 两步都不在这儿重复。
      runGate: false,
      simulateModes: false,
      // request_secret 自己就弹一张卡(要值的那张);先过一张「AI 想执行操作」再过一张要值的卡
      // 是重复确认,而且它本身零副作用 —— 值只进本会话的保险箱。
      extraFastAllow: LOCAL_FAST_ALLOW,
      // 外部集成(integrations/)按工具分档:读 → 直接放(只读查外部系统,和 Read/Grep 同类)。
      integrationRead: true,
      cardCarriesAllowKey: false
    },
    {
      // 名单每次调用现读 → 改设置对开着的会话立即生效。
      getPerms: () => getAgentPermissions({ projectId, harnessId, sessPerm }),
      gate: mcpGate,
      requestCard: (card, signal) => handlers.requestPermission({ runId, requestId: promptId('perm'), ...card }, signal),
      // §4.2 audit: desensitized — title/danger, never raw args.
      audit: (e) => appendAudit({ runId, ...e }),
      // 插件形态的集成跑在插件宿主进程里,卡上的人话要先异步问一趟(describeToolCall 是同步的)。
      prepareDescribe: prepareIntegrationDescribe,
      // 没传 harnessId 的老调用方(测试)就是内建的本机 Claude 那一格。
      alwaysAllowed: alwaysAllowedFor(harnessId ?? LOCAL_CLAUDE_HARNESS_ID),
      // 「永久允许」:规则由 Broker 从 desc 算(main 自己从这次调用推出来的),绝不来自渲染层。
      persistRules: addAgentAllowRules,
      // AskUserQuestion isn't allow/deny — it's Claude asking the user to choose.
      // Feed the picks back via `updatedInput.answers` (SDK contract). DESIGN §7.2.
      intercept: async ({ tool, input }, signal) => {
        if (tool !== 'AskUserQuestion') return undefined
        const questions = parseQuestions(input['questions'])
        if (questions.length === 0) return { behavior: 'allow', updatedInput: input }
        const answer = await handlers.requestAnswer({ runId, requestId: promptId('ask'), questions }, signal)
        if (answer.kind === 'answer') return { behavior: 'allow', updatedInput: { ...input, answers: answer.answers } }
        return { behavior: 'deny', message: '用户跳过了这个问题,请根据已有信息继续,或采用最稳妥的默认方案。' }
      }
    }
  )

  const canUseToolInner: CanUseTool = async (toolName, toolInput, opts) => {
    // mode 只给 Broker 的模式模拟读,Claude 不开那一步(SDK 的 permissionMode 管);缺省 = edit,同 mapMode。
    const r = await broker.decide({ tool: toolName, input: toolInput, mode: currentMode ?? 'edit', signal: opts.signal })
    if (r.behavior === 'deny') return { behavior: 'deny', message: r.message }
    // 下面两件只在人**点了「允许」**(含全放行开关代答)时做 —— 不是 allow-always / allow-persist / allow-all。
    // ⚠️ 节点那份(headless-query-driver)四种 allow 档都做,这是两边原有的漂移,P1a 刻意保持原样。
    if (r.via === 'card' && r.card?.behavior === 'allow') {
      // Approving ExitPlanMode makes the SDK leave plan mode (it switches to acceptEdits
      // and starts coding). Record it here so `setMode()`'s early-return doesn't later
      // refuse to re-enter plan mode.
      //
      // ⚠️ 这里**不是**档位变化的权威来源,只是它来得早一点(批准的这一刻 vs SDK 随后推的
      //    那条 status)。权威的那条在下面的消息循环里(`modeFromSdk`)—— 而且**必须**在那儿:
      //    `EnterPlanMode` 根本不走权限卡,这个分支对它永远不执行。两条都收口到
      //    `noteModeChanged`,所以重复落到同一个值时是幂等的。
      if (toolName === 'ExitPlanMode') noteModeChanged('edit')
      // 批这张卡只是「以后这条命令真要密码时可以用 Selena 弹框」——密码输入本身是惰性的,
      // 等 sudo 真的调 SUDO_ASKPASS helper 才发生(见 sudo-askpass.ts 文件头)。没有
      // `requestAskpassPassword`(当前只有本机 harness 实现)就按今天的样子原样放行,
      // 不是回归。`r.forceAsk` = Broker 第 4 步判出的裸 sudo/doas。
      if (toolName === 'Bash' && r.forceAsk && handlers.requestAskpassPassword) {
        const requestAskpass = handlers.requestAskpassPassword
        const bashCommand = typeof toolInput['command'] === 'string' ? toolInput['command'] : ''
        // 归属判定先于选注入器:L 挂本机 socket,S(P4,§7.3)挂 `ssh -R` 反向转发的那头——
        // 挂错 = 把一个本机 socket 挂给一条远端命令,或反过来。`target` 同时也是凭据卡
        // 「发往哪里」要填的那个值,两处共用同一次判定,不会出现"判定一套、展示另一套"。
        const sudoTarget = sudoTargetOf(bashCommand)
        const onPasswordNeeded = async (attempt: number, maxAttempts: number): Promise<string | null> => {
          const password = await requestAskpass(
            {
              runId,
              requestId: promptId('askpass'),
              commandPreview: bashCommand,
              attempt,
              maxAttempts,
              kind: 'sudo',
              target: sudoTarget?.scope === 'local' ? localCredentialTarget() : (sudoTarget ?? undefined)
            },
            opts.signal
          )
          // §5.4/§6.5 审计:只记事实(给没给、取没取消),绝不记密码本身。
          appendAudit({
            runId,
            tool: 'Bash',
            danger: 'irreversible',
            decision: password === null ? 'askpass-cancelled' : 'askpass-success',
            title: '管理员密码输入'
          })
          return password
        }
        const session =
          sudoTarget?.scope === 'remote' && sudoTarget.via === 'ssh'
            ? beginSshAskpassSession({
                runId,
                command: bashCommand,
                signal: opts.signal,
                onPasswordNeeded,
                // §6.5:token 对不上是可疑事件,必须进审计,不能静默丢弃——但绝不把
                // token/密码本身写进这条记录。
                onSuspiciousConnection: (reason) =>
                  appendAudit({ runId, tool: 'Bash', danger: 'irreversible', decision: 'askpass-suspicious', title: reason })
              })
            : beginAskpassSession({
                runId,
                command: bashCommand,
                signal: opts.signal,
                helperDir: app.getPath('userData'),
                onPasswordNeeded
              })
        return { behavior: 'allow', updatedInput: { ...toolInput, command: session.command } }
      }
    }
    return { behavior: 'allow', updatedInput: r.updatedInput }
  }

  // 插件的输入步骤(askpass.provider,方案 §4.6)—— 包在 canUseToolInner **外面**,而不是改它内部那一串
  // `return { behavior: 'allow', ... }`(七八处,散在 deny-list 豁免/allow-list/allow-all/各个 decision.behavior
  // 分支里):「不管命令从哪条分支被放行,只要最终是 allow 且是条 Bash 命令」这个判断,包一层比在七八个地方各加
  // 一次更不容易漏。命令**已经被放行之后**才挂,只给命令加 env —— 它够不着判定,也就谈不上「跳过确认」。
  const canUseTool: CanUseTool = async (toolName, toolInput, opts) => {
    const result = await canUseToolInner(toolName, toolInput, opts)
    if (!result || result.behavior !== 'allow' || toolName !== 'Bash' || !handlers.requestAskpassPassword) return result
    const requestAskpass = handlers.requestAskpassPassword
    const originalCommand = typeof result.updatedInput?.['command'] === 'string' ? (result.updatedInput['command'] as string) : ''

    const steps = askpassStepsFor(originalCommand)
    const wrapped = attachAskpassSteps(steps, {
      command: originalCommand,
      signal: opts.signal,
      helperDir: app.getPath('userData'),
      onNeeded: async (step, attempt, maxAttempts) => {
        const value = await requestAskpass(
          { runId, requestId: promptId('askpass'), commandPreview: originalCommand, attempt, maxAttempts, kind: step.kind, target: step.target },
          opts.signal
        )
        appendAudit({
          runId,
          tool: 'Bash',
          danger: 'irreversible',
          decision: value === null ? 'askpass-cancelled' : 'askpass-success',
          title: `${credentialKindLabel(step.kind)}输入(插件「${step.ownerName}」)`
        })
        return value
      }
    })
    return wrapped === originalCommand ? result : { ...result, updatedInput: { ...result.updatedInput, command: wrapped } }
  }

  // 拆出来是因为下面要**合并**它的 hooks,不能让 `hooks:` 键把 PreToolUse 覆盖掉(见那行注释)。
  // ⚠️ 包一层箭头函数、不直接传 `getAgentPermissions`:后者现在吃一个可选的 `ResolveOpts`
  // (§2.3 的项目层/节点层 ⊕ 并集),裸传函数引用会让调用方按自己的参数调它,项目/节点层
  // 就悄悄穿透没了 —— 每次工具调用都要带上这段会话的 projectId/harnessId 才是"现读"的完整意思。
  const getEffectivePermissions = (): PermissionRules => getAgentPermissions({ projectId, harnessId, sessPerm })
  const perm = permissionOptions(cwd, getEffectivePermissions)

  // 密钥句柄(设计文档):值按 runId 分桶,只活在主进程内存里。
  // 模型拿到的永远是名字 —— Bash 经 CLAUDE_ENV_FILE 每条命令现取,其它工具 PreToolUse 换值,
  // 输出两层脱敏(shell 内过滤 + PostToolUse)。env 脚本写不进 userData 时整条通道不挂,
  // request_secret 也不给(给了值也送不到 Bash 里,不如让模型直接知道没有这条路)。
  const vault = secretVault()
  const secretEnvScript = secretEnvScriptPath()
  const secretEnv = secretEnvScript ? vault.envFor(runId, secretEnvScript) : null
  const secretsCtx: SecretToolsCtx | undefined =
    secretEnv && handlers.requestAskpassPassword
      ? {
          has: (n) => vault.has(runId, n),
          activateRemembered: (n) => vault.activateRemembered(runId, n),
          request: secretRequester({ runId, vault, ask: handlers.requestAskpassPassword, promptId, signal: abortController.signal })
        }
      : undefined

  const options: Options = {
    cwd,
    abortController,
    resume,
    // 会话内的模型选择器优先;没选(空/undefined)才落到设置里的「对话」槽位
    // (项目/节点覆盖过就是覆盖后的那个 —— §2.3「项目 → 节点 → 全局」那条链)。
    model: model || modelFor('main', { projectId, harnessId }),
    effort,
    // Keep Claude Code's default agent prompt, append Selena's project/behavior rules
    // (build in cwd, plan with TodoWrite, don't open the system browser). This is the
    // only guidance channel since settingSources:[] skips CLAUDE.md.
    systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppend(generalMode ?? false, projectId, secretsCtx !== undefined) },
    // Permission mode (Manual/Edit/Plan/Auto). Redline hook still applies under all.
    permissionMode: mapMode(mode),
    // C1: stream partial messages so text/thinking arrive token-by-token and we can
    // show a live token counter. The full assistant/result messages still arrive.
    includePartialMessages: true,
    // 思考内容要**看得见**(2026-09-10 补)。此前这一格不传 = 跟 CLI 默认走,而 Opus 5 / 4.8 /
    // 4.7 / Sonnet 5 的默认是 `display:'omitted'`:思考块照样流过来,但**文本是空的**。空 delta
    // 会被 agent-translate 那个真值判断(`&& ev.delta.thinking`)原地丢掉 —— 于是「思考中…」那
    // 个节点整段只有一个 token 计数在跳,一个字都没有。官方文档对这个默认值的原话就是
    // "the default looks like a long pause before output"。
    // ⓘ `adaptive` 是 Opus 4.6+ 的默认档,这里写出来只为了能挂上 `display`,不改变思考行为。
    thinking: { type: 'adaptive', display: 'summarized' },
    // 设计文档 §1.2 A 批:没有它,`task_progress` 照样发,只是 `summary`
    // 字段是 undefined —— 子代理进度面板就只能显示"用了几个 token、调了第几个工具"这类数字,
    // 看不到"她在分析登录模块"这种一句话人话。SDK 原话:每 ~30s fork 一次子代理的对话去问一句
    // 摘要,复用同一个 prompt cache,"cost is typically minimal"——不是零成本,但值这个价钱。
    agentProgressSummaries: true,
    // 输入框里那行灰字(「猜你下一句」)。SDK 原话:搭主对话的 prompt cache,"nearly free";
    // 每轮最多一条、result 之后到,首轮 / 报错后 / plan 模式时 CLI 自己不发。
    // 「额度将尽」那道闸由 Selena 接管(设置里的暂停线,env 见下面 suggestGateExtra)。
    // ⚠️ 远程驱动(headless-query-driver.ts)必须有同样一句,否则节点会话永远没有灰字。
    promptSuggestions: true,
    // 设计文档 §7 A′ 批:子代理的 text/thinking 也转发进来,好在派出它的那张
    // 工具卡下面画出嵌套记录。**没有它,子代理十分钟里说了什么一个字都拿不到**(SDK 默认只转发
    // 子代理的 tool_use/tool_result——够喂一个心跳计数器,不够看内容)。
    // 归属靠 `parent_tool_use_id`,分流在 agent-translate.ts 顶部那段;开这个开关之前必须先有
    // 那段分流,否则子代理的正文会直接混进主线气泡。
    forwardSubagentText: true,
    // S6: back up files before edits so a turn can be rolled back via rewindFiles().
    enableFileCheckpointing: true,
    // REQUIRED for file-rewind checkpoints. Confirmed by ground-truth logging:
    // enableFileCheckpointing alone emits NOTHING; only with user-message replay ON does
    // the CLI replay each user prompt as a `user` message carrying a `uuid` — that uuid IS
    // the rewindFiles() target. There's no SDK Options field for it, so it's passed raw as
    // a CLI flag via extraArgs. (files_persisted still never fires — the replay uuid, not
    // that event, is the checkpoint. The renderer will hang「恢复到此处」off it.)
    extraArgs: { 'replay-user-messages': null },
    // Flag-settings 层(与能力探测共用同一份 —— 见 flagSettings 的注释)。
    settings: flagSettings(ultracode),
    // Auth: do NOT inject ANTHROPIC_API_KEY — reuse the user's Claude Code login (or the
    // gateway the user configured in 设置→模型; token decrypted in main only).
    // 灰字的额度闸也是一行 env(ipc-context 按用量算好放在 config.suggestGate,理由见
    // shared/prompt-suggest-gate.ts)—— 并进同一份 extra,不另起一层展开。
    ...withSecretEnv(sdkEnvOptions({ projectId, harnessId }), suggestGateExtra(config.suggestGate, secretEnv)),
    // Isolation: Selena owns the permission policy; on-disk settings/MCP are always
    // ignored (§2.2 砍掉了「跟随系统 ~/.claude/settings.json」那一档) so a project can't
    // inject allow-rules that bypass our pipeline.
    settingSources: [],
    // Only the servers we inject explicitly load (strict) — secrets decrypted in main.
    // Their tools still route through the §4.2 permission classification (fail-closed).
    strictMcpConfig: true,
    mcpServers: buildMcpServers({ projectId, session: runId, secrets: secretsCtx, integrationWrites: true }, mcpOv),
    // Skills (optional): Selena's local skills plugin (userData/skills-plugin). Loaded
    // as a plugin (skills only — skipMcpDiscovery keeps MCP ownership with Selena);
    // settingSources stays [] so no on-disk allow rules ride along.
    plugins: sessionPlugins(),
    // 与秘书 / 能力探测同源(见 mcp.ts sessionSkills 的注释)—— 之前这里没传，主对话跟着
    // CLI 默认值走，和另外两处显式 'all' 不一致（设计文档 §3.P0）。
    // 带上 projectId 才能吃到项目工具条那颗"这个项目默认启用哪些技能"药丸的白名单
    // (project-engine.tsx)——秘书 / 能力探测没有项目概念,不传就是原来的无条件 'all'。
    skills: sessionSkills({ projectId }),
    // P3(设计文档 §3.P3 第 5 项):用户在设置里定义的自定义子代理。undefined
    // = 一个都没配,SDK 按内置的那批走(P3 之前逐字节相同的行为)。
    agents: userAgentsForOptions(),
    stderr: (data: string) => {
      if (process.env['SELENA_DEBUG']) console.error('[sdk:stderr]', data)
    },
    ...perm,
    ...toolPolicyForOptions(),
    // ⚠️ 必须放在 `...perm` **之后**:`hooks` 是一个键,后写的整个覆盖先写的 —— 不用
    // `mergeHooks()` 按事件并集合并的话,直接写 `hooks: { PreCompact: … }` 会把
    // permissionOptions 的 PreToolUse 静默删掉,权限管道(红线 + 用户 deny 名单 + 沙箱边界)
    // 当场失效且不报错。红线组在前、用户自定义 hook 在后(见 `mergeHooks` 的顺序即优先级注释)——
    // 且用户 hook 结构性地不能 deny(user-hooks.ts 的 `makeUserHookCallback`),所以顺序本身
    // 只影响"谁的 systemMessage 先出现",不影响安全边界。
    // 密钥那组排在**最后**:红线/用户 deny 名单看到的是 `{{secret:X}}` 原文,换值是放行之后的事。
    hooks: mergeHooks(perm.hooks, userHooksForOptions(), { PreCompact: [{ hooks: [makePreCompactHook()] }] }, secretEnv ? secretHooks(runId, vault, cwd) : undefined),
    // 权限卡/审计/diff 看见的是模型写的原文(占位符),放行之后再换回明文(见 wrapCanUseToolWithSecrets)。
    canUseTool: wrapCanUseToolWithSecrets(runId, vault, canUseTool)
  }

  const q: Query = query({ prompt: input.stream, options })

  // ── 首响应看门狗 ────────────────────────────────────────────────────────────
  // 判据与节拍都在 agent-stall.ts(2026-08-29 从这里抽出去的,原因见那个文件的抬头:VM 那条
  // driver 缺这把钟,断网时用户 245 秒里一个字都收不到)。这里只剩**这条 driver 独有的那句话**
  // —— 服务地址是 mac 设置里的东西,VM 那侧读不到、也不该编一个。
  const stall = createStallWatchdog((stallSec) => {
    const gw = effectiveBaseUrl({ projectId, harnessId })
    handlers.onEvent({
      kind: 'notice',
      runId,
      level: 'warn',
      // 秒数由看门狗派生后传进来 —— 写死过一次就会和常数漂开(fast 档下更是当场对不上)。
      text: gw
        ? // 两支开头都是「还没开始回」:测试和 e2e 靠这一句认领这条 notice(见
          // headless-diag.test.ts 里 `stalled` 那个 helper 上的 ⚠️)。改词要一起改。
          `等了 ${stallSec} 秒还没开始回。你在「设置 → 模型」里把服务地址设成了 ${gw} —— 先确认这个地址能访问(设置里有「测试连接」),或者清空它改回你已登录的 Claude Code。要中断就点停止。`
        : // ⚠️ 这句**不再猜「可能是网络不通」**(2026-09-10):真连不上/被限流/欠费的形态现在
          // 由 `api_retry` 那条路当场说清(agent-translate),而那条 notice 会顺带摘掉这把钟。
          // 走到这里就意味着**一条重试和报错都没有**,剩下最可能的就是 prefill/排队 —— 说这个。
          `等了 ${stallSec} 秒还没开始回。这段时间里没有任何重试或报错(有的话这里会直接说是什么),所以多半是这次上下文比较大、正在服务端排队或预处理。要中断就点停止。`
    })
  })
  const clearStall = (): void => stall.clear()
  const armStallWatchdog = (): void => stall.arm()
  // ── 后台电平补拍看门狗 ──────────────────────────────────────────────────────
  // 判据与节拍在 agent-bg-resync.ts(两条 driver 共用),整段理由在那个文件的抬头。这里只剩
  // 开火那一下:**再问一次权威**,CLI 会在成功响应后面紧跟一份当前集合的快照(哪怕是空集),
  // 它顺着现成的那条路(translateSdkMessage → `bg-tasks` → chat-log 的 reducer)把 `Tab.bgTasks` 冲正。
  const bgResync = createBgResyncWatchdog(() => {
    // 老 CLI 没有"重发 initialize 就回一份快照"这条路(文档原话:CLIs that predate this send
    // nothing there)—— 那就是灯继续亮着,和补拍之前逐字节相同,不是新故障,所以不弹 notice。
    void q.reinitialize().catch((err) => {
      // 压到 debug 而不是 warn,同 interrupt 那条:这是一次**没人在等**的自愈尝试,失败不该
      // 进日志的警告档。但也不能一个字不留 —— 「那颗点还是灭不掉」的排查里,这一行是唯一能
      // 区分"打了但被拒"和"根本没打到"的东西。
      console.debug(`[bg-resync] reinitialize 抛了:${err instanceof Error ? err.message : String(err)}`)
    })
  })
  // 这段会话真在用的服务地址,喂给 translateSdkMessage 的 ctx——请求根本没送到服务器时
  // (agent-translate.ts 的 api_retry 分支)要报的正是这一个,不是全局配置(同上面看门狗那句
  // 的 ⚠️:报全局会把人指去改一格不相干的设置)。订阅账号下是空字符串,ctx 里存 undefined。
  const gatewayBaseUrl = effectiveBaseUrl({ projectId, harnessId }) || undefined
  /**
   * 这次整理记忆是什么时候开跑的(ms;`null` = 没在整理)。**只为了量真实耗时**去喂
   * compact-eta.ts 的历史 —— 进度条自己那个起点在渲染层(chat-log 的 compactingSince),
   * 两边各记一次是刻意的:主进程重启/窗口重开都不该让这个学习样本作废或翻倍。
   */
  let compactStartedAt: number | null = null
  /** 所有出站事件的唯一出口:顺带喂看门狗(判据在 agent-stall.ts 的 stallAction)。 */
  function emit(event: AgentEvent): void {
    // 整理记忆期间让路、压完重新上弦、其余实质事件摘弦 —— 三条的**理由**都写在 stallAction 上。
    stall.note(event)
    // 第二把钟:后台电平卡住了没人纠正(Tab.bgTasks 没有自愈)。判据在 agent-bg-resync.ts。
    bgResync.note(event)
    if (event.kind === 'compacting') {
      // ── 进度条的标定 + 学习 ──────────────────────────────────────────────────
      // 这两件事只能在这里做:翻译层是纯函数(不认磁盘、不认时钟),而进度条的读数完全取决于
      // "预计要多久"(见 shared/compact-progress 的文件头 —— 压缩期间一个进度都拿不到)。
      // 开跑时把本机学到的 eta 贴上;成功收工时把这次真实耗时记进历史,下一次估得更准。
      //
      // ⚠️ `active:true` 会**重复到**(status:'compacting' 与兜底两条路),所以起点只记第一次 ——
      //    否则条子会往回跳一截,渲染层那边同一个理由(chat-log 的 compacting 分支)。
      if (event.active) {
        if (compactStartedAt === null) compactStartedAt = Date.now()
        event = { ...event, etaMs: compactEtaMs() }
      } else {
        // 失败那次不记:它可能 3 秒就被 PreCompact hook 挡回来,也可能卡到超时 —— 两头都不
        // 代表"压一次要多久"。收工同样会重复到(compact_result 与 compact_boundary 各一条),
        // 起点置空正好让第二条自然落空。
        if (compactStartedAt !== null && event.ok !== false) noteCompactDuration(Date.now() - compactStartedAt)
        compactStartedAt = null
      }
    }
    // 认证挂了要记一格:用户登回来之后才知道**该不该**把会话拆掉重建(见 claude-auth.ts)。
    // 记在这个唯一出口上,翻译层就还是纯函数。
    if (event.kind === 'auth-required') noteAuthExpired()
    handlers.onEvent(event)
  }

  // Consume loop — runs for the session's life, translating messages to events.
  void (async () => {
    try {
      for await (const rawMessage of q) {
        // 纵深脱敏:PostToolUse 已经换过一遍工具输出,这里兜住 hook 管不到的那几条路
        // (PostToolUseFailure 的报错正文、技术信息面板的原始 JSON、翻译层的一切)。
        // 只碰用过密钥的那几次调用的 tool_result(见 redactSdkMessage)。
        const message = redactSdkMessage(runId, vault, rawMessage)
        // 回合结束:被打断 / 被拒的 Bash 收不到 PostToolUse,它们的 arm 在这里清,
        // 不然下一条无关的 Bash 会白拿到值和过滤器。
        if (rawMessage.type === 'result') vault.settle(runId)
        if (message.type === 'system' && message.subtype === 'init') {
          sessionId = message.session_id
          // Refresh the capability snapshot from this real session (Settings "能力总览").
          // init reports MCP servers mid-handshake ('pending'); settle their real status in
          // the background so the cached snapshot's dots become truthful (fire-and-forget).
          // ⚠️ 用**返回值**接住:rememberCapabilities 存的是去重之后新建的那一层,下面那句
          //    `lastCapabilities === snap` 是"我这份还是最新的吗"的判据,拿传进去的那个比会恒为
          //    false —— 表现是 MCP 圆点永远停在握手中的 'pending',而且没有任何报错。
          const snap = rememberCapabilities(toCapabilities(message as unknown as Record<string, unknown>))
          if (snap.mcpServers.length > 0) {
            void settleMcpStatus(q, snap.mcpServers)
              .then((servers) => {
                if (lastCapabilities === snap) rememberCapabilities({ ...snap, mcpServers: servers })
              })
              .catch(() => {})
          }
          // 一段会话只发一次,所以默认就记 —— 认证走的是哪条路(复用已登录的 Claude Code
          // 还是别的)在排错里是第一个要问的事,而它此前只在 SELENA_DEBUG 下才说。
          // ⚠️ 记的是**来源的名字**,不是钥匙:`apiKeySource` 是 'none'/'user'/… 这类枚举。
          console.log(`[sdk] 会话已建立,认证来源 = ${message.apiKeySource}`)
          // `/` 菜单第二行要的那份描述。init 只报名字(sdk.d.ts:5100),带描述的得单独问 ——
          // fire-and-forget:开场那份只有名字的清单这一刻已经发出去了,菜单已经可用,
          // 这一趟只是把它升级。⚠️ 远程驱动必须有同样一句(headless-query-driver.ts)。
          void commandsFromQuery(q, { runId, slash: slashState }).then((evs) => evs.forEach(emit))
          // 「记忆」条的分母 —— 问 CLI 自己算好的天花板,不在渲染层仿写(见 contextCeilingFromQuery)。
          // 每条 init 都问:天花板跟着模型走。⚠️ 远程驱动必须有同样一句。
          void contextCeilingFromQuery(q, runId).then((evs) => evs.forEach(emit))
        }
        // 中途技能变化(设计文档 §… / P1(c)):`init` 只报**这一刻**能看见的
        // slash 命令,而技能是"AI 干活干到某个子目录才发现"的 —— SDK 用这条消息补发全量替换,
        // 不补上的话面板上的「能力总览」在这段会话剩下的时间里都是开场那一份陈旧快照。
        // 只更 slashCommands 这一个字段(消息本身只带这个),`base` 用当前内存快照(不用等
        // 下一次 init)—— 没有快照时(理论上不会发生,commands_changed 只跟在 init 后面)就
        // 原样跳过,不伪造一份假快照。
        // ⚠️ 仅本机引擎:capabilitiesSnapshot() 这一整套一直是"问本机装的 Claude Code
        // 有什么",跟当前会话挂的是哪条引擎无关(refreshCapabilities 自己另起一段 idle 会话,
        // 见那段注释)——远程/colima 引擎的会话不产生、也不该产生这张快照的任何字段。
        // ★ 工作方式变化的**权威信号**。CLI 的 `sessionState.onPermissionModeChanged` 会推一条
        // `system/status`(status:null + permissionMode),每轮开头的 `system/init` 也带一份当
        // 兜底重同步 —— 两者都只是「某条 system 消息上挂了 permissionMode」,所以一句话收口。
        // 这是模型自己调 EnterPlanMode/ExitPlanMode 时**唯一**能被我们看见的地方(那两个工具
        // 不走权限卡,`canUseTool` 里认工具名认不到)。用户自己点的那条路也会推一条,但
        // `setMode` 早就把 `currentMode` 写成新值了,`noteModeChanged` 的早退会把它吃掉,
        // 不会回声成一次多余的广播。
        if (message.type === 'system') {
          const next = modeFromSdk((message as { permissionMode?: unknown }).permissionMode)
          if (next) noteModeChanged(next)
        }
        if (message.type === 'system' && message.subtype === 'commands_changed' && lastCapabilities) {
          const names = message.commands.map((c) => c.name).filter((n): n is string => typeof n === 'string')
          rememberCapabilities({ ...lastCapabilities, slashCommands: names })
        }
        recordRaw(message)
        // SELENA_DEBUG: surface the checkpoint-relevant signals only — replayed user
        // messages (isReplay + uuid = the file-rewind target) and files_persisted.
        if (process.env['SELENA_DEBUG']) {
          const mm = message as { type?: string; subtype?: string; isReplay?: boolean; uuid?: string }
          if (mm.isReplay || mm.subtype === 'files_persisted') {
            console.error('[sdk:ckpt]', mm.type, mm.subtype ? `/${mm.subtype}` : '', mm.isReplay ? '[replay]' : '', `uuid=${String(mm.uuid).slice(0, 8)}`)
          }
        }
        // resume 不到(会话记录被清理/移走):CLI 先吐一条 error result 再 exit 1(实测)。翻译层
        // 给的那句「换个说法再试一次」在这儿是错的指路 —— 换什么说法都接不上。只在**本机这条
        // driver** 换掉:翻译层远程也在用,那边的措辞不在这次改动的范围里(远程行为不变)。
        const resumeErrors = message.type === 'result' && message.subtype !== 'success' ? (message.errors?.filter(isResumeMissing) ?? []) : []
        // 铃铛要落在她开口**之前**:先发回报,再翻这条消息。⚠️ 远程驱动有同样一句(headless-query-driver.ts)。
        // `swallow`:这条是一段回报的 replay,已经/将要画成 wake 铃铛 —— 再交给翻译层就是第二枚(mid)。
        const woke = wakeWatch.before(message)
        if (woke.notes.length) emit({ kind: 'bg-note', runId, place: 'wake', notes: woke.notes })
        for (const event of woke.swallow ? [] : translateSdkMessage(message, { runId, toolLabels, usage: usageAcc, suppressed, tasks, pendingCreates, stream: streamState, slash: slashState, gate: mcpGate, gatewayBaseUrl })) {
          if (resumeErrors.length > 0) {
            // 宽口径的 isAuthMessage 会把 session id 里的 401/403 认成"登录过期" —— 弹一个跟这件事
            // 无关的登录框,人登完照样接不上。
            if (event.kind === 'auth-required') continue
            if (event.kind === 'result' && !event.ok) {
              resumeExplained = true
              emit({ ...event, summary: `${RESUME_MISSING_TEXT}\n(${resumeErrors[0]})` })
              continue
            }
          }
          emit(event)
          if (event.kind === 'notice' && event.text === OWNER_BLOCKED_TEXT) ownerBlocked = true
          // 会话已经被我们拆了(多半是标签关了)才到的"会话记录没存下来"—— CLI 只在退出时说这件事,
          // 而 end() 的 abort 先给 2 秒让它自己退,所以收得到;但对话里已经没地方显示了,改发通知。
          if (endedByUs && isWritesLostNotice(event)) notifyWritesLostAfterEnd(event)
        }
        wakeWatch.after(message)
        if (message.type === 'result') {
          clearStall() // 一轮结束(成功或报错),看门狗下岗
          // busy:false 由 finally 发(它先记死再发)。break 会走迭代器的 return(),SDK 顺手关掉 CLI。
          if (ownerBlocked) break
          emit({ kind: 'busy', runId, busy: false, turnEnd: true })
        }
      }
      // 迭代器**自己走完**(没抛)而不是我们拆的:子进程正常退出了,会话同样不在了 —— 照样说一声。
      // resume 不到那件事已经在 result 气泡里说过了(「再发也接不上」)就别再补这句「再发一句会接着
      // 继续」—— 两句自相矛盾(复核指出:CLI 以 0 退出时会走到这里而不是 catch)。
      if (!endedByUs && !resumeExplained && !ownerBlocked) emit({ kind: 'notice', runId, level: 'error', text: CLI_EXITED_TEXT })
    } catch (err) {
      // 走到这里几乎总是子进程已经退出(SDK 的迭代器只在进程收场时抛:崩溃 / OOM / 被杀 / resume
      // 失败 / 认证挂了)。⚠️ 但**不是只有它**:循环体里我们自己的代码(emit / 翻译)抛了也落到这里,
      // 那时 CLI 其实还活着 —— 消费循环照样收场、会话照样作废(isAlive=false,下一句重建;CLI 在
      // finally 关掉输入流之后、当前这一轮收完就自己退出,实测见 agent-dead-session.test.ts 的 E,
      // 所以没再加一下 abort),"再发一句会重新启动"仍是对的下一步,只是"进程退出了"那半句不准;
      // detail 里的原话能分辨是谁抛的。没去区分两种来源:要么按 SDK 的英文串猜(换个版本就把真崩溃
      // 认成我们的错),要么给整个循环体再包一层 try(大挪动),都不值。
      // ⚠️ 原来这里一律说「请稍后再试一次」—— 那句话正好把人送进卡死态(再发一句进的是死会话)。
      //    现在每一支都说**发生了什么、下一步怎么做**,机器串原样放进 detail(技术细节不藏)。
      if (!endedByUs) {
        const msg = err instanceof Error ? err.message : String(err)
        // resume 不到要排在认证**之前**判:session id 里的 401/403 会骗过宽口径的 isAuthMessage。
        if (isResumeMissing(msg)) {
          if (!resumeExplained) emit({ kind: 'notice', runId, level: 'error', text: RESUME_MISSING_TEXT, detail: msg })
        } else if (isAuthMessage(msg)) {
          // 认证挂了的第三种形态:整条流直接抛。同样要把登录框弹出来 —— 这里判的是**异常消息**
          // (SDK/CLI 的机器串),不是模型写的话,所以宽口径的 isAuthMessage 是安全的。
          // 网关账号被拒的是它自己的密钥,和 Claude 登录无关:只说话,不弹登录框。
          emit({ kind: 'notice', runId, level: 'error', text: gatewayBaseUrl ? gatewayAuthText(gatewayBaseUrl) : toFriendlyError(err) })
          if (!gatewayBaseUrl) emit({ kind: 'auth-required', runId })
        } else {
          emit({ kind: 'notice', runId, level: 'error', text: CLI_EXITED_TEXT, detail: msg })
        }
      }
    } finally {
      // 先记死、再发 busy:false —— 收到 busy:false 的人(agent-ipc / 测试)立刻问 isAlive 得是真话。
      loopEnded = true
      clearStall()
      // 补拍那把钟也摘掉:进程都没了,它到点只会去 reinitialize 一个死掉的 Query。
      bgResync.clear()
      // 关掉输入流:SDK 那条 streamInput 还挂在它上面等下一句,不关的话这段已经作废的 Query 连同
      // 它攥着的闭包会一直被引用着(agent-ipc 丢弃死会话时不调 end(),那一支是远程/本机共用的)。
      input.close()
      emit({ kind: 'busy', runId, busy: false, turnEnd: true })
    }
  })()

  return {
    send(prompt, images) {
      const trimmed = prompt.trim()
      // Only live images carry base64; ref-only (restored) images have none and are
      // never re-sent (resume restores the SDK's own context), so filter them out.
      const imgs = (Array.isArray(images) ? images : []).filter(
        (im): im is typeof im & { dataBase64: string } => typeof im.dataBase64 === 'string' && im.dataBase64.length > 0
      )
      if (!trimmed && imgs.length === 0) {
        handlers.onEvent({ kind: 'notice', runId, level: 'warn', text: '请先输入你想做的事情。' })
        return
      }
      // 死会话上不亮转圈、不上看门狗的弦:busy:true 之后再也不会有 busy:false,而看门狗到点会说一句
      // 「多半是上下文比较大、在排队」—— 两样都是假话。正常路径到不了这儿(agent-ipc 先问 isAlive、
      // 死了就重建),这一道兜的是绕过它直接拿着会话对象发话的调用方。
      if (loopEnded) {
        handlers.onEvent({ kind: 'notice', runId, level: 'error', text: 'Claude Code 进程已经退出了,这一句没有发出去。再发一次会重新启动它。' })
        return
      }
      handlers.onEvent({ kind: 'busy', runId, busy: true })
      armStallWatchdog()
      // With images, send an array of content blocks (text + base64 images); otherwise a
      // plain string. Anthropic content-block format — the SDK user message accepts both.
      const content = imgs.length
        ? [
            ...(trimmed ? [{ type: 'text' as const, text: trimmed }] : []),
            ...imgs.map((im) => ({
              type: 'image' as const,
              source: { type: 'base64' as const, media_type: im.mediaType, data: im.dataBase64 }
            }))
          ]
        : trimmed
      wakeWatch.noteSent()
      input.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content } } as SDKUserMessage)
    },
    async interrupt() {
      clearStall()
      // 死会话上点停止:没有东西可停。不去碰 q.interrupt() —— 它会以 "Query closed before response
      // received" reject(下面那条 catch 兜得住,但那行 debug 日志会让排查以为"打到了")。
      if (loopEnded) return
      try {
        await q.interrupt()
      } catch (err) {
        // 这一条压到 debug 而不是 warn:打断一个空闲会话本来就会抛,是常态而不是故障
        // (上面那三处不是 —— 它们抛就等于状态对不上)。但**也不能一个字不留**:
        // 「点了停止没反应」的排查里,这一行是唯一能区分"抛了"和"根本没走到这儿"的东西。
        console.debug(`[sdk:switch] interrupt 抛了(会话空闲时是常态):${err instanceof Error ? err.message : String(err)}`)
      }
    },
    async setModel(next) {
      if (next === currentModel) return
      currentModel = next
      // ⚠️ 2026-08-31:切回「不指定」(空串)时,如果落到的账号是网关且「对话」槽位没配
      // 模型,`q.setModel(undefined)` 大概率被网关 400——同 agent-ipc.ts 里 `runTurn` 建会话
      // 前的那道检查,这里是**切模型**这条路自己的一份(两处调用点不共享同一段代码,得各自
      // 检查)。这是用户直接点出来的操作,不该只进 console——提前拦、说清楚原因。
      if (!next) {
        const warn = modelUnconfiguredWarning('main', { projectId, harnessId })
        if (warn) {
          handlers.onEvent({ kind: 'notice', runId, level: 'warn', text: warn })
          return
        }
      }
      try {
        // ⚠️ 空串 = 界面上那一行「不指定模型」,**和建会话时同一个含义**(上面
        //   `model: model || modelFor('main')`)—— 所以这儿也要落到设置里的「对话」槽位,
        //   不能把空串原样交给 SDK。少了这一句,从别的模型切回「不指定」时 SDK 收到的是 ''
        //   (一个不存在的模型 id):那一下的表现是"改了没生效",而失败只进日志。
        await q.setModel(next || modelFor('main', { projectId, harnessId }))
      } catch (err) {
        noteLiveSwitchFailed('换模型', `→ ${next}`, err)
      }
    },
    async setEffort(nextEffort, nextUltra) {
      if (nextEffort === currentEffort && nextUltra === currentUltra) return
      currentEffort = nextEffort
      currentUltra = nextUltra
      try {
        // Live effort/ultracode switch via the flag-settings layer (no restart/replay).
        //
        // ⚠️ 键名是 **`effortLevel`**(sdk.d.ts:6317),不是 `effort` —— 后者是建会话时
        //   `Options.effort`(sdk.d.ts:1664)的名字。两者不通用,而 `Settings` 尾部有
        //   `[k: string]: unknown`(sdk.d.ts:6620),写错**typecheck 照样过、运行时静默忽略**。
        //   这里原本就写错成 `effort:`,于是"中途改 effort"整整一段时间都是空操作,没有
        //   任何报错能发现(`applyFlagSettings` 返回 void 也不抛)。唯一能证伪它的是行为,
        //   见 e2e/effort-live-switch-probe.mjs —— 改这一行前请先跑那个探针。
        await q.applyFlagSettings(
          nextUltra
            ? { effortLevel: nextEffort, ultracode: true, enableWorkflows: true }
            : { effortLevel: nextEffort, ultracode: false }
        )
      } catch (err) {
        noteLiveSwitchFailed('换 effort', `→ ${nextEffort}${nextUltra ? ' + ultracode' : ''}`, err)
      }
    },
    async setMode(next) {
      if (next === currentMode) return
      currentMode = next
      try {
        await q.setPermissionMode(mapMode(next))
      } catch (err) {
        noteLiveSwitchFailed('换权限档', `→ ${next}`, err)
      }
    },
    async setMcp(id, enabled, allOverrides) {
      mcpOv = { ...allOverrides }
      try {
        if (enabled) {
          // 开:必须用「全集替换」——刚打开的这个 id 可能从没被注入过这段会话
          // (session.mcpServers 建会话那一刻就定死了),toggleMcpServer 对没见过的 id 会
          // 抛 `Server not found`(§6.5.5 实测的第 5 行)。
          await q.setMcpServers(buildMcpServers({ projectId, session: runId, secrets: secretsCtx, integrationWrites: true }, mcpOv))
        } else {
          // 关:必须用 toggleMcpServer——setMcpServers(不含它) 对 stdio 摘不掉
          // (§6.5.5 实测的第 3 行:它会原样活下来,`removed` 里没有它),在安全方向上没生效。
          await q.toggleMcpServer(id, false)
        }
      } catch (err) {
        // 同 setModel/setEffort/setMode 那条规矩:本机 driver 的 set* 永远不 reject
        // (agent-ipc.ts 的 applyLiveOptions 靠这条活着,见那边的注释)。但这是一次**用户直接点
        // 出来的操作**(不是后台顺带切一下),纯 console 静默失败太不负责 —— 这里额外发一条
        // notice,composer 那颗 chip 拨了没反应时,人至少能看见一句解释。
        noteLiveSwitchFailed('切 MCP', `${id} → ${enabled ? '开' : '关'}`, err)
        handlers.onEvent({
          kind: 'notice',
          runId,
          level: 'warn',
          text: `「${id}」这个 MCP 没切成 ${enabled ? '开' : '关'} —— ${err instanceof Error ? err.message : String(err)}`
        })
      }
    },
    sessionId: () => sessionId,
    // B1(2026-11-07):原来本机这条**不实现** —— 理由是"真身和这个对象同生共死"。不对:真身是
    // CLI 子进程,它能先走(崩溃 / OOM / 被杀 / resume 不到),对象还被 agent-ipc 攥着。
    // 只答"消费循环还在跑、也不是我们拆的",不去探进程(pid 不在 SDK 的公开面上,而循环收场
    // 本来就是 SDK 告诉我们"进程没了"的那一下)。
    isAlive: () => !loopEnded && !endedByUs,
    // CLI 报过 session id 就接那一段;一句都没跑到 init 就死了(resume 不到就是这种)退回建它时
    // 给的 resume。agent-ipc 重建死会话时,调用方没带 resume(手机那条路从来不带)就用它 ——
    // 不然从手机发的下一句会悄悄起一段全新的会话(B1 复核,2026-11-07 实测)。
    resumeId: () => sessionId ?? config.resume,
    currentEffort: () => currentEffort,
    currentUltra: () => currentUltra,
    currentMode: () => currentMode,
    async supportedModels() {
      try {
        // E14: the live session's own model list (respects the account's entitlements),
        // instead of a hardcoded preset. Null on failure → the renderer keeps its fallback.
        const models = await q.supportedModels()
        const out: ModelChoice[] = []
        for (const m of models) {
          if (!m || typeof m.value !== 'string') continue
          out.push({
            id: m.value,
            name: m.displayName || m.value,
            desc: m.description || '',
            // 2026-08-30:转发 SDK 的 resolvedModel——别再吞掉,agent-choices.ts 的
            // resolveDefaultRow 靠它算"默认具体是谁"。
            // ⚠️ 2026-09-01 更正:这条原本写的是"只有'默认'那一行有"——被第二天(08-31)用
            // dev-02(真账号)做的实测推翻了,`opus[1m]` 这种具体模型行**也**带这个字段
            // (agent-choices.ts resolveDefaultRow 文档里的真实抓取记录)。findModelChoice
            // 后来就是靠这一点做"canonical id ↔ SDK alias"的身份匹配,不是只有默认行能用。
            ...(typeof m.resolvedModel === 'string' && m.resolvedModel ? { resolvedModel: m.resolvedModel } : {})
          })
        }
        return out.length > 0 ? out : null
      } catch {
        return null
      }
    },
    rawLog: () => rawLog.slice(),
    async rewind(userMessageId) {
      try {
        // ⚠️ 经 `rewindWithFileList`,不是直接 `q.rewindFiles(uuid)` —— 非 dryRun 那一支不回
        //    文件清单(B7,helper 顶注有整段)。少了它这里恒报「还原了 0 个文件」。
        const r = await rewindWithFileList((dryRun) => q.rewindFiles(userMessageId, dryRun ? { dryRun: true } : undefined))
        return { ok: r.canRewind, filesChanged: r.filesChanged.length, error: r.error }
      } catch (err) {
        return { ok: false, filesChanged: 0, error: toFriendlyError(err) }
      }
    },
    async rewindPreview(userMessageId) {
      try {
        // dryRun: compute what WOULD change (file list + line stats) without touching disk,
        // so the UI can show a VS Code-style confirmation before the real rewind.
        const r = await q.rewindFiles(userMessageId, { dryRun: true })
        return {
          canRewind: r.canRewind,
          filesChanged: r.filesChanged ?? [],
          insertions: r.insertions ?? 0,
          deletions: r.deletions ?? 0,
          error: r.canRewind ? undefined : (r.error ?? '无法回退到该版本。')
        }
      } catch (err) {
        return { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: toFriendlyError(err) }
      }
    },
    async fork(upToMessageId, title, before) {
      const sid = sessionId
      if (!sid) return { ok: false, error: '这个对话还没有可分叉的进度点。' }
      try {
        // forkSession copies the transcript up to (and including) upToMessageId into a NEW
        // session file under the same project dir, remapping uuids — the source session is
        // left intact. The new id is resumable via query({ resume }). `dir` scopes the file
        // lookup to this project (same semantics as listSessions({ dir })).
        // `before` 把切点挪到这条之前(✎ 改写重发),见 fork-point.ts。
        return await forkAtPoint({ forkSession, getSessionMessages }, sid, { dir: cwd, upToMessageId, before, title })
      } catch (err) {
        return { ok: false, error: toFriendlyError(err) }
      }
    },
    async getUsage() {
      try {
        // Experimental SDK API (the data behind `/usage`). Wrapped defensively —
        // the method name/shape is explicitly unstable and may throw or vanish.
        const raw = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()
        return normalizeUsage(raw)
      } catch {
        return null
      }
    },
    async getContextUsage() {
      if (loopEnded) return null
      try {
        return toContextBreakdown(await q.getContextUsage({ detail: 'full' }))
      } catch (err) {
        console.warn('[sdk:ctx] 上下文分项没测到:', err instanceof Error ? err.message : String(err))
        return null
      }
    },
    async stopTask(taskId) {
      if (loopEnded) return { ok: false, error: '这段会话已经结束,没有在跑的任务。' }
      try {
        await q.stopTask(taskId)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: toFriendlyError(err) }
      }
    },
    askSide(question, history, signal) {
      if (loopEnded) return Promise.resolve({ ok: false, error: '这段会话已经结束了 —— 在主对话里发一句,接上之后再岔开问。' })
      return askSideVia(q, question, history, signal)
    },
    async reloadSkills() {
      try {
        await q.reloadSkills()
      } catch {
        /* 老 CLI 可能没有这个控制通道 —— 重载失败只是下次重开才生效,不该弹错(同 butler-session.ts 那条)。 */
      }
    },
    end() {
      // 先记"是我们拆的",再 abort —— abort 让迭代器抛出时,catch 读到的必须已经是 true。
      endedByUs = true
      abortController.abort()
      input.close()
      // 两把钟都摘弦:会话都拆了,补拍一个已经死掉的进程只会拿到一个 reject。
      clearStall()
      bgResync.clear()
    }
  }
}

/**
 * Past sessions of a project for the history browser (E15). The raw rows come from
 * {@link sessionsAt} — **whichever machine actually runs this project** (§5.6 / B4.5);
 * their `summary` is the CLI's auto-generated one-line title (falling back to the first
 * prompt), so history entries read like real titles instead of truncated first messages.
 * Newest first.
 *
 * ⚠️ 「读不到」和「没聊过」在这里**必须分开**:前者带 `error` 回去(侧栏原样说出口),后者是
 *    一个干净的空列表。原来两者都是 `catch → []`,于是远程项目的历史整个消失且一声不响 ——
 *    那正是 B4.5 要修的东西,别把它 catch 回去。
 */
export async function listProjectSessions(
  cwd: string,
  limit = 30,
  opts: RemoteRpcOpts = {}
): Promise<SessionListing> {
  try {
    // A user rename (sidecar override) wins over the SDK's auto-generated summary.
    // 这两层覆盖是 Selena 自己的 sidecar,存在**控制面**这台机器上 —— 远程项目也在这儿叠。
    const overrides = sessionTitles()
    const tags = sessionTags()
    const skipped: string[] = []
    const sessions = await sessionsAt(cwd, limit, opts, (runtime, err) => skipped.push(skippedText(runtime, err)))
    const rows = sessions.map((s) => {
      const override = overrides[s.sessionId]
      const first = (s.firstPrompt || '').trim()
      const auto = (s.summary || '').trim()
      // The SDK's `summary` falls back to the first prompt until an ai-title exists; a real
      // AI title is one that DIFFERS from that fallback (same test as the tab title poll).
      const hasAiTitle = Boolean(auto) && auto !== first
      // `@` 引用那条路要的:给路径她才读得回来(给 id 只能猜)。远程项目是 null ——
      // 那条路径在这台机器上不存在,给出去比不给更坏。见 `transcriptPathAt` 的头注。
      const transcriptPath = transcriptPathAt(cwd, s.sessionId)
      return {
        id: s.sessionId,
        mtime: s.lastModified,
        title: (override ?? (auto || first)).slice(0, 80),
        realTitle: Boolean(override) || hasAiTitle,
        tags: tags[s.sessionId] ?? [],
        ...(transcriptPath ? { transcriptPath } : {})
      }
    })
    return { sessions: rows, ...(skipped.length ? { partial: skipped.join('\n') } : {}) }
  } catch (err) {
    // 读不到 ⇒ 空列表 **+ 一句人话**。`SessionsUnreachable` 的 message 已经点名了是哪台引擎;
    // 其它异常(sidecar 坏了之类)走 toFriendlyError,总之不许静默变成"暂无历史对话"。
    return { sessions: [], error: err instanceof SessionsUnreachable ? err.message : toFriendlyError(err) }
  }
}

/**
 * 回退**一段没在跑的会话** —— 历史标签(从历史侧栏点「继续」开出来、还没发过话)上的 ↩。
 *
 * ── 为什么需要它 ─────────────────────────────────────────────────────────────
 * `AgentSession.rewind` 打的是 `q.rewindFiles`,而 `q` 只在 `createSession` 里有 ——
 * 一个标签的 session 是**第一句话**才建的(agent-ipc 的 `runTurn`)。所以历史标签上的 ↩
 * 原来一路走到 `sessions.get(...)` 就是 undefined,回一句「这个对话还没有可回退的进度点」。
 * 那句话是**假的**:进度点全在 JSONL 里躺着(`file-history-snapshot` 行),缺的只是一个
 * 能跟 CLI 说话的进程。
 *
 * ── 为什么另起一个瘦 query,而不是提前把 session 建出来 ──────────────────────
 * 提前建的那个会被 `sessions.set` 记成"这个标签的会话",而它的 cwd/模型/档位是这一刻
 * 拍的 —— `runTurn` 里那条「**第一句话决定这段对话余生的工作目录**」的规矩当场被一次
 * 「我就想撤个文件」给定死了。这里的 query 用完就 abort,不进 `sessions`,也不带 MCP /
 * 插件 / 权限钩子(要的只是一次文件还原,不跑工具)。
 *
 * ── 实测(2026-08-19,探针见提交说明)────────────────────────────────────────
 *   · **不用推任何消息**:`rewindFiles` 是控制通道上的请求,`init` 都还没来就能应答
 *     (⚠️ 和能力探测那条相反 —— 那个是等 `init`,所以必须推消息)。
 *   · **也不用消费消息流**:不 `for await` 它照样返回。
 *   · **cwd 必须是这条会话所属项目的目录**,否则 CLI 直接
 *     `No conversation found with session ID: …` —— 它是按 cwd 算项目 slug 去找那份 JSONL 的。
 *   · 耗时实测 7.7–8.4s(大头在算 diff:App.tsx 这种大文件),所以 UI 那边该有转圈。
 */
export async function rewindResumed(
  sessionId: string,
  cwd: string,
  userMessageId: string,
  dryRun: boolean
): Promise<{ canRewind: boolean; filesChanged: string[]; insertions: number; deletions: number; error?: string }> {
  const abortController = new AbortController()
  // 永不 yield 的输入流:这段会话只用来打一次控制请求,不发消息。
  // eslint-disable-next-line require-yield
  const idle = (async function* (): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>((resolve) => {
      if (abortController.signal.aborted) return resolve()
      abortController.signal.addEventListener('abort', () => resolve(), { once: true })
    })
  })()
  // 兜底:CLI 起不来 / 控制请求没人应 ⇒ 别把 UI 挂死在转圈上。60s 是照实测 8s 留的余量
  // (真正慢的是 diff,文件越大越久)。
  const timer = setTimeout(() => abortController.abort(), 60_000)
  try {
    const q: Query = query({
      prompt: idle,
      options: {
        cwd,
        abortController,
        resume: sessionId,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        includePartialMessages: false,
        // 这两条是检查点机制的开关,必须和 `createSession` 里一致 —— 少了 CLI 不认那些 uuid。
        enableFileCheckpointing: true,
        extraArgs: { 'replay-user-messages': null },
        // 登录态/网关走用户那份配置(和主对话同一条);盘上的 settings 一律不读
        // (§2.2:「跟随系统 ~/.claude/settings.json」那一档已经砍掉,恒 `[]`)。
        ...sdkEnvOptions(),
        settingSources: []
      }
    })
    // 真回退那一支经 `rewindWithFileList`(先干跑拿清单、再真回退):非 dryRun 的返回里
    // 没有 `filesChanged`(B7,helper 顶注有整段)。干跑那一支照旧,一次请求。
    if (!dryRun) {
      return await rewindWithFileList((dry) => q.rewindFiles(userMessageId, dry ? { dryRun: true } : undefined))
    }
    const r = await q.rewindFiles(userMessageId, { dryRun: true })
    return {
      canRewind: r.canRewind,
      filesChanged: r.filesChanged ?? [],
      insertions: r.insertions ?? 0,
      deletions: r.deletions ?? 0,
      ...(r.canRewind ? {} : { error: r.error ?? '无法回退到该版本。' })
    }
  } catch (err) {
    return { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: toFriendlyError(err) }
  } finally {
    clearTimeout(timer)
    // 用完就收 —— 这个子进程不该活过这一次调用。
    abortController.abort()
  }
}

/**
 * 分叉**一段没在跑的会话** —— 同 `rewindResumed` 的处境,但这条根本不需要 CLI:
 * `forkSession` 是 SDK 的模块级函数,拿 sessionId + 项目目录就能把 JSONL 抄一份出来。
 * 所以历史标签上的 ✎「改写重发」不必先起进程。
 */
export async function forkResumed(
  sessionId: string,
  cwd: string,
  upToMessageId: string,
  title?: string,
  before?: boolean
): Promise<import('../shared/agent').ForkResult> {
  try {
    return await forkAtPoint({ forkSession, getSessionMessages }, sessionId, { dir: cwd, upToMessageId, before, title })
  } catch (err) {
    return { ok: false, error: toFriendlyError(err) }
  }
}
