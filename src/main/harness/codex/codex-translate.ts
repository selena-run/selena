// ─────────────────────────────────────────────────────────────────────────────
// Codex app-server 通知 → Selena AgentEvent(多引擎 P1b-2)
// ─────────────────────────────────────────────────────────────────────────────
//
// 一段会话一个翻译器(有状态:工具标题要从 started 带到 completed、推理块要配对 stop、本轮 token 要减基线)。
// 只翻译,不发请求、不管 busy(busy 边沿由 driver 在 turn/start 和 turn/completed 上打,同 Claude 的 runTurn)。
//
// 对齐 Claude 那边(agent-translate.ts)的口径:
//   · 工具事件:start 带 `label: '<类目>…'` + `detail`(技术细节),done 带 `'<类目> ✓/✗'`;只有命令 / MCP 和出错的带 `output`。
//   · 成功的一轮不出 `result` 气泡,只出 `usage`;中断出「已停止。」;失败出 `result ok:false`。
//   · 工具名翻成 Claude 的规范名(Bash / Write / Edit / mcp__<server>__<tool> / WebSearch),这样卡片、闸、统计都认得。
//
// **未知类型降级**:协议是实验接口、版本会漂(R3)。认不得的条目类型画成一条通用工具行(类目「Codex:<type>」,
// detail 是条目 JSON 的前 500 字),不丢、不崩;认不得的通知方法交给 `onUnknown`(进 rawLog),不出事件。
//
// R7:不许 import electron(harness/engine-boundary.test.ts 守着)。

import type { AgentEvent, TodoItem, ToolFileChange } from '../../../shared/agent'
import { describeToolCall, STRICT_GATE, type CanonToolCall, type McpGate } from '../../permission-core'
import type {
  CodexErrorInfo,
  FileUpdateChange,
  RateLimitSnapshot,
  RateLimitWindow,
  ThreadItem,
  ThreadTokenUsage,
  TurnError,
  TurnPlanStep
} from './codex-protocol.gen'
import { codexWindowKey } from './codex-usage'

export interface CodexTranslateOptions {
  runId: string
  gate?: McpGate
  /** 认不得的通知方法(进 rawLog)。同一个方法只报一次。 */
  onUnknown?: (method: string) => void
  /** 引擎缓存的最近一份账号额度(`account/rateLimits/updated` 不带 threadId,在引擎上接)。撞额度时取窗口和 resetsAt。 */
  rateLimits?: () => RateLimitSnapshot | null
  /** 界面上显示的命令(密钥 / sudo 那条路会改写命令,换回模型写的原文;codex-secrets.ts)。 */
  displayCommand?: (itemId: string, command: string) => string
}

export interface CodexTranslator {
  /** `stale`:这条用量是别的回合的(谁算「别的」由 codex-session 判)。只对 thread/tokenUsage/updated 有意义。 */
  translate(method: string, params: unknown, stale?: boolean): AgentEvent[]
}

/** 命令 / MCP 输出最多带多少字(同 agent-translate 的 OUTPUT_TEXT_CAP)。 */
const OUTPUT_CAP = 4000
const UNKNOWN_DETAIL_CAP = 500

/** 子代理控制调用的标题(0.179.0 的 CollabAgentTool;spawnAgent 另画成 Agent 卡)。 */
const COLLAB_TITLES: Record<string, string> = {
  wait: '等子代理',
  closeAgent: '关闭子代理',
  sendInput: '给子代理发话',
  sendMessage: '给子代理发话',
  followupTask: '给子代理追加任务',
  resumeAgent: '唤回子代理',
  interruptAgent: '打断子代理',
  listAgents: '查看子代理'
}

/**
 * multi-agent v2(OpenAI 模型走这条,12-23 经 litellm 实测 gateway/gpt-6.3-astra)的子代理名:`agentPath` 的最后一段
 * (`/root/pong` → `pong`)。v2 的 spawn 条目不带任务原文,子线程里也没有那句 userMessage,能给面板的只有这个名字。
 */
export function subAgentNameOf(agentPath: string): string {
  const seg = agentPath.split('/').filter(Boolean).pop() ?? ''
  return seg.trim().slice(0, 80)
}

/** 明确不出事件的通知。和「认不得」分开:这些是看过、决定不要的。 */
const IGNORED = new Set([
  'thread/status/changed',
  'thread/readState/changed',
  'thread/settings/updated',
  'thread/name/updated',
  'serverRequest/resolved',
  'remoteControl/status/changed',
  'account/rateLimits/updated', // 额度由 driver 单独接(§4.7),不进会话事件流
  'account/updated',
  'turn/started',
  'turn/diff/updated', // 检查点另做;逐文件的 diff 已经在 fileChange 条目上
  'item/commandExecution/outputDelta', // AgentEvent 没有工具输出的流式事件;终态带 aggregatedOutput
  'item/commandExecution/terminalInteraction',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'item/mcpToolCall/progress',
  'item/reasoning/summaryPartAdded',
  'item/plan/delta', // plan 条目完成时整段出,不和正文的流式气泡混
  'rawResponseItem/completed',
  'rawResponse/completed',
  'mcpServer/startupStatus/updated',
  'skills/changed',
  'app/list/updated',
  'fs/changed',
  // 账号级的内容分类结果,一轮两三条(12-23 订阅实测),和人没关系。
  'turn/moderationMetadata',
  // 目标由会话那边接(codex-goal.ts),状态变化各说一句,不逐条画。
  'thread/goal/updated',
  'thread/goal/cleared',
  'thread/closed',
  'thread/deleted',
  // Selena 自己的那道 hook(codex-secrets.ts)每条命令都会报一对,界面上不画。
  'hook/started',
  'hook/completed',
  'thread/started' // 会话 id 由 driver 从 thread/start 的响应里拿(resume 不一定有这条通知)
])

export function createCodexTranslator(opts: CodexTranslateOptions): CodexTranslator {
  const { runId } = opts
  const gate = opts.gate ?? STRICT_GATE
  /** itemId(或 itemId#序号)→ 工具名和类目,done 时用。 */
  const tools = new Map<string, { name: string; title: string }>()
  const openReasoning = new Set<string>()
  const unknownSeen = new Set<string>()
  let lastUsage: ThreadTokenUsage | null = null
  /** 本轮开始时的累计 token(第一条 tokenUsage 到之前是 null)。 */
  let turnBase: { total: number; reasoning: number } | null = null
  let sessionBase: { total: number; reasoning: number } = { total: 0, reasoning: 0 }
  let ceiling: number | null = null
  let lastError: TurnError | null = null
  let retryNoticed = false

  function toolStart(id: string, name: string, input: Record<string, unknown>, extra: Partial<Extract<AgentEvent, { kind: 'tool' }>> = {}, title?: string): AgentEvent {
    const desc = describeToolCall(name, input, gate)
    const t = title ?? desc.title
    tools.set(id, { name, title: t })
    return {
      kind: 'tool',
      runId,
      toolUseId: id,
      tool: name,
      status: 'start',
      label: `${t}…`,
      detail: desc.technical,
      ...(desc.argSummary ? { argSummary: desc.argSummary } : {}),
      ...extra
    }
  }

  function toolDone(id: string, fallbackName: string, isError: boolean, output?: string): AgentEvent {
    const meta = tools.get(id)
    tools.delete(id)
    const title = meta?.title ?? '操作'
    const out = output ? capText(output) : ''
    return {
      kind: 'tool',
      runId,
      toolUseId: id,
      tool: meta?.name ?? fallbackName,
      status: 'done',
      label: `${title} ${isError ? '✗' : '✓'}`,
      ...(out ? { output: out } : {}),
      ...(isError ? { isError: true } : {})
    }
  }

  function commandOf(item: Extract<ThreadItem, { type: 'commandExecution' }>): string {
    const command = unwrapShellCommand(item.command) ?? item.command
    return opts.displayCommand?.(item.id, command) ?? command
  }

  function itemStarted(item: ThreadItem): AgentEvent[] {
    switch (item.type) {
      case 'userMessage':
      case 'agentMessage':
      case 'plan':
      case 'hookPrompt':
      case 'exitedReviewMode': // 评审结果紧跟着还会作为一条 agentMessage 再来一遍(12-23 实测同文),那条才画
        return []
      // 手动(/compact)和自动(到了窗口)是同一种条目;失败 / 被打断没有 completed,由会话补收尾。
      case 'contextCompaction':
        return [{ kind: 'compacting', runId, active: true }]
      case 'enteredReviewMode':
        return [{ kind: 'notice', runId, level: 'info', text: 'Codex 开始评审。这段时间它的命令在只读沙箱里直接跑,不逐条问你。' }]
      case 'imageView':
        return [toolStart(item.id, 'Read', { file_path: item.path }, { fileRef: { filePath: item.path } })]
      case 'imageGeneration':
        return [imageGenStart(item)]
      case 'sleep':
        return [toolStart(item.id, 'codex:sleep', { seconds: Math.round(item.durationMs / 1000) }, {}, '等待')]
      case 'reasoning':
        openReasoning.add(item.id)
        return [{ kind: 'thinking-start', runId }]
      case 'commandExecution':
        return [toolStart(item.id, 'Bash', { command: commandOf(item) })]
      case 'fileChange':
        return fileChangeIds(item.id, item.changes).map(([id, ch]) => {
          const { name, title } = fileToolOf(ch)
          return toolStart(id, name, { file_path: ch.path }, { change: fileChangeOf(ch) }, title)
        })
      case 'mcpToolCall':
        return [toolStart(item.id, `mcp__${item.server}__${item.tool}`, asRecord(item.arguments))]
      case 'dynamicToolCall':
        return [toolStart(item.id, item.tool, asRecord(item.arguments))]
      case 'webSearch':
        return [webSearchStart(item)]
      case 'collabAgentToolCall':
        return [collabStart(item)]
      case 'subAgentActivity':
        return item.kind === 'started' ? [v2SpawnStart(item)] : []
      default:
        return [unknownStart(item)]
    }
  }

  /**
   * 子代理条目(12-23 A2)。spawn 画成 Claude 那张「派一个子代理」卡(工具名 Agent,卡下挂子线程的嵌套记录、
   * 面板走 subtask —— 见 codex-subagents.ts);wait / closeAgent 这些控制调用各给一个人话标题。
   */
  function collabStart(item: Extract<ThreadItem, { type: 'collabAgentToolCall' }>): AgentEvent {
    if (item.tool === 'spawnAgent') {
      const prompt = item.prompt ?? ''
      const description = (prompt.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, 80)
      return toolStart(item.id, 'Agent', { description: description || '一件事', prompt })
    }
    const title = COLLAB_TITLES[item.tool] ?? `子代理操作(${item.tool})`
    return toolStart(item.id, `codex:${item.tool}`, { agents: item.receiverThreadIds, ...(item.prompt ? { prompt: item.prompt } : {}) }, {}, title)
  }

  /** 子代理条目收尾:失败 / 被打断算错;wait / closeAgent 把各子代理的状态和最后那句话带上。 */
  function collabDone(item: Extract<ThreadItem, { type: 'collabAgentToolCall' }>): AgentEvent[] {
    const start = tools.has(item.id) ? [] : [collabStart(item)]
    const isError = item.status === 'failed' || item.status === 'interrupted'
    const states = Object.values(item.agentsStates ?? {}).filter((x): x is NonNullable<typeof x> => !!x)
    const output = item.tool === 'spawnAgent' ? '' : states.map((x) => (x.message ? `${x.status}:${x.message}` : x.status)).join('\n')
    return [...start, toolDone(item.id, item.tool === 'spawnAgent' ? 'Agent' : `codex:${item.tool}`, isError, output || undefined)]
  }

  /**
   * v2 的子代理只有生命周期条目(`subAgentActivity`):`started` 一条 = 派出去了(started / completed 同一刻到、
   * 已经带子线程 id),画成同一张 Agent 卡;`completed` / `interrupted` / `interacted` 是回执,子代理的结局走面板,
   * 不另起卡。`wait` 照旧是 collabAgentToolCall,只是 receiverThreadIds / agentsStates 都是空的。
   */
  function v2SpawnStart(item: Extract<ThreadItem, { type: 'subAgentActivity' }>): AgentEvent {
    const name = subAgentNameOf(item.agentPath)
    return toolStart(item.id, 'Agent', { description: name ? `子代理「${name}」` : '一件事', prompt: '' })
  }

  /** 开始时 Codex 还没给查询词(`query: ''`,12-23 实测),空着的不画成「搜索:」;完成那条才有。 */
  function webSearchStart(item: WebSearch): AgentEvent {
    const q = webSearchQuery(item)
    return toolStart(item.id, 'WebSearch', q ? { query: q } : {})
  }

  /**
   * 生成图片。`result` 是整张图的 base64(实测一张约 780KB),绝不进卡片 / 记录 —— 图已经由 Codex 存在 `savedPath`。
   */
  function imageGenStart(item: ImageGeneration): AgentEvent {
    return toolStart(item.id, 'codex:imageGeneration', item.revisedPrompt ? { prompt: item.revisedPrompt } : {}, {}, '生成图片')
  }

  function imageGenDone(item: ImageGeneration): AgentEvent {
    const isError = item.failure !== null && item.failure !== undefined
    const output = isError ? (item.failure?.type === 'usageLimitExceeded' ? '图片生成的额度用完了。' : `没有生成出来(${item.failure?.type ?? '没说原因'})。`) : [item.savedPath, item.revisedPrompt ? `画的是:${item.revisedPrompt}` : ''].filter(Boolean).join('\n')
    return toolDone(item.id, 'codex:imageGeneration', isError, output)
  }

  function unknownStart(item: { type: string; id?: string }): AgentEvent {
    const id = typeof item.id === 'string' && item.id ? item.id : `codex-${item.type}-${tools.size}`
    const title = `Codex:${item.type}`
    tools.set(id, { name: `codex:${item.type}`, title })
    return {
      kind: 'tool',
      runId,
      toolUseId: id,
      tool: `codex:${item.type}`,
      status: 'start',
      label: `${title}…`,
      detail: preview(item, UNKNOWN_DETAIL_CAP)
    }
  }

  function itemCompleted(item: ThreadItem): AgentEvent[] {
    switch (item.type) {
      case 'userMessage':
      case 'hookPrompt':
      case 'enteredReviewMode':
      case 'exitedReviewMode':
        return []
      case 'imageView':
        return [...ensureStarted(item, () => toolStart(item.id, 'Read', { file_path: item.path }, { fileRef: { filePath: item.path } })), toolDone(item.id, 'Read', false)]
      case 'imageGeneration':
        return [...ensureStarted(item, () => imageGenStart(item)), imageGenDone(item)]
      case 'sleep':
        return [...ensureStarted(item, () => toolStart(item.id, 'codex:sleep', { seconds: Math.round(item.durationMs / 1000) }, {}, '等待')), toolDone(item.id, 'codex:sleep', false)]
      case 'agentMessage':
        return item.text ? [{ kind: 'assistant-text', runId, text: item.text, uuid: item.id }] : []
      case 'plan':
        return item.text ? [{ kind: 'assistant-text', runId, text: item.text, uuid: item.id }] : []
      case 'reasoning': {
        const out: AgentEvent[] = []
        if (openReasoning.delete(item.id)) out.push({ kind: 'thinking-stop', runId })
        const text = [...item.summary, ...item.content].filter((s) => s.trim()).join('\n\n')
        if (text) out.push({ kind: 'thinking', runId, text, uuid: item.id })
        return out
      }
      case 'contextCompaction':
        return [{ kind: 'compacting', runId, active: false, ok: true }, { kind: 'compacted', runId }]
      case 'commandExecution': {
        const declined = item.status === 'declined'
        const isError = declined || item.status === 'failed' || (item.exitCode !== null && item.exitCode !== 0)
        const output = declined ? '用户拒绝了这条命令。' : (item.aggregatedOutput || (isError && item.exitCode !== null ? `退出码 ${item.exitCode}` : ''))
        return [...ensureStarted(item, () => toolStart(item.id, 'Bash', { command: commandOf(item) })), toolDone(item.id, 'Bash', isError, output)]
      }
      case 'fileChange': {
        const isError = item.status !== 'completed'
        return fileChangeIds(item.id, item.changes).flatMap(([id, ch]) => {
          const { name, title } = fileToolOf(ch)
          const start = tools.has(id) ? [] : [toolStart(id, name, { file_path: ch.path }, { change: fileChangeOf(ch) }, title)]
          return [...start, toolDone(id, name, isError, isError ? (item.status === 'declined' ? '用户拒绝了这次改动。' : '改动没有应用成功。') : undefined)]
        })
      }
      case 'mcpToolCall': {
        const name = `mcp__${item.server}__${item.tool}`
        const isError = item.status === 'failed' || item.error !== null
        const output = item.error?.message ?? mcpResultText(item.result)
        return [...ensureStarted(item, () => toolStart(item.id, name, asRecord(item.arguments))), toolDone(item.id, name, isError, output)]
      }
      case 'dynamicToolCall': {
        const isError = item.status === 'failed' || item.success === false
        const output = (item.contentItems ?? []).map((c) => (c.type === 'inputText' ? c.text : '')).join('\n')
        return [...ensureStarted(item, () => toolStart(item.id, item.tool, asRecord(item.arguments))), toolDone(item.id, item.tool, isError, isError ? output : undefined)]
      }
      case 'webSearch':
        return [...ensureStarted(item, () => webSearchStart(item)), toolDone(item.id, 'WebSearch', false, webSearchOutput(item))]
      case 'collabAgentToolCall':
        return collabDone(item)
      case 'subAgentActivity':
        if (item.kind !== 'started') return []
        return [...ensureStarted(item, () => v2SpawnStart(item)), toolDone(item.id, 'Agent', false)]
      default: {
        const it = item as { type: string; id?: string }
        const id = typeof it.id === 'string' && it.id ? it.id : ''
        const start = id && tools.has(id) ? null : unknownStart(it)
        const doneId = start && start.kind === 'tool' ? start.toolUseId : id
        return [...(start ? [start] : []), toolDone(doneId, `codex:${it.type}`, false)]
      }
    }
  }

  /** 只收到 completed 没收到 started(重连、回放截断)时补一条 start,不让 done 孤零零的。 */
  function ensureStarted(item: { id: string }, mk: () => AgentEvent): AgentEvent[] {
    return tools.has(item.id) ? [] : [mk()]
  }

  function onTokenUsage(u: ThreadTokenUsage, stale: boolean): AgentEvent[] {
    if (stale) {
      // 别的回合的用量(接回对话时 Codex 会重报一次):只当成这一轮开始前的累计,别拿它定这一轮的基线。
      sessionBase = { total: u.total.totalTokens, reasoning: u.total.reasoningOutputTokens }
    } else if (!turnBase) {
      // 本轮第一条:基线 = 这条之前的累计 = 现在的累计减掉这一条请求自己的。
      turnBase = { total: u.total.totalTokens - u.last.totalTokens, reasoning: u.total.reasoningOutputTokens - u.last.reasoningOutputTokens }
    }
    lastUsage = u
    const out: AgentEvent[] = []
    const win = u.modelContextWindow
    if (typeof win === 'number' && win > 0 && win !== ceiling) {
      ceiling = win
      out.push({ kind: 'context-ceiling', runId, ceiling: win, autoCompact: true })
    }
    return out
  }

  function onTurnCompleted(turn: { status: string; error: TurnError | null }): AgentEvent[] {
    const out: AgentEvent[] = []
    // 中断 / 出错时还开着的推理块要配对 stop,不然「思考中…」一直转。
    for (let i = 0; i < openReasoning.size; i++) out.push({ kind: 'thinking-stop', runId })
    openReasoning.clear()
    if (lastUsage) {
      const base = turnBase ?? sessionBase
      out.push({
        kind: 'usage',
        runId,
        turnTokens: Math.max(0, lastUsage.total.totalTokens - base.total),
        thinkingTokens: Math.max(0, lastUsage.total.reasoningOutputTokens - base.reasoning),
        sessionTokens: lastUsage.total.totalTokens,
        // Codex 不报价钱(订阅和 API key 都没有),记 0;额度条走 token 用量(§4.7)。
        turnCostUsd: 0,
        sessionCostUsd: 0,
        contextTokens: lastUsage.last.inputTokens
      })
      sessionBase = { total: lastUsage.total.totalTokens, reasoning: lastUsage.total.reasoningOutputTokens }
    }
    turnBase = null
    const err = turn.error ?? lastError
    lastError = null
    retryNoticed = false
    if (turn.status === 'interrupted') {
      out.push({ kind: 'notice', runId, level: 'info', text: '已停止。' })
    } else if (turn.status === 'failed') {
      const f = friendlyCodexError(err)
      out.push({ kind: 'result', runId, ok: false, summary: f.summary })
      if (f.auth) out.push({ kind: 'auth-required', runId, runtime: 'codex' })
      // 撞额度:同 Claude 那条路发 `rate-limited`,ipc-context 交给 limit-resume 停车、到点续跑(0-8)。
      // 一轮刚被掐断就是「有活被打断」的证据,所以带 cutTurn(不再查 busy 电平)。
      const hit = USAGE_LIMIT_KEYS.has(codexErrorKey(err)) ? codexLimitHit(opts.rateLimits?.() ?? null) : null
      if (hit) out.push({ kind: 'rate-limited', runId, window: hit.window, resetsAt: hit.resetsAt, cutTurn: true })
    }
    return out
  }

  return {
    translate(method, params, stale = false) {
      const p = (params ?? {}) as Record<string, unknown>
      switch (method) {
        case 'item/started':
          return isItem(p['item']) ? itemStarted(p['item']) : []
        case 'item/completed':
          return isItem(p['item']) ? itemCompleted(p['item']) : []
        case 'item/agentMessage/delta':
          return typeof p['delta'] === 'string' && p['delta'] ? [{ kind: 'assistant-delta', runId, text: p['delta'] }] : []
        case 'item/reasoning/summaryTextDelta':
        case 'item/reasoning/textDelta':
          return typeof p['delta'] === 'string' && p['delta'] ? [{ kind: 'thinking-delta', runId, text: p['delta'] }] : []
        case 'turn/plan/updated':
          return Array.isArray(p['plan']) ? [{ kind: 'todos', runId, todos: (p['plan'] as TurnPlanStep[]).map(todoOf) }] : []
        case 'thread/tokenUsage/updated':
          return p['tokenUsage'] && typeof p['tokenUsage'] === 'object' ? onTokenUsage(p['tokenUsage'] as ThreadTokenUsage, stale) : []
        case 'thread/compacted':
          return [{ kind: 'compacted', runId }]
        case 'turn/completed': {
          const turn = (p['turn'] ?? {}) as { status?: unknown; error?: unknown }
          return onTurnCompleted({ status: String(turn.status ?? ''), error: (turn.error as TurnError | null) ?? null })
        }
        case 'error': {
          const err = (p['error'] ?? null) as TurnError | null
          if (!err) return []
          lastError = err
          // 不重试的错误由紧跟着的 turn/completed(failed)出 result,这里不重复出;重试的每轮只提示一次。
          if (p['willRetry'] !== true || retryNoticed) return []
          retryNoticed = true
          return [{ kind: 'notice', runId, level: 'warn', text: `${friendlyCodexError(err).summary} 正在自动重试。`, detail: err.message }]
        }
        case 'warning':
        case 'configWarning':
        case 'deprecationNotice': {
          const text = typeof p['message'] === 'string' ? p['message'] : typeof p['summary'] === 'string' ? p['summary'] : ''
          if (!text) return []
          const detail = typeof p['details'] === 'string' ? p['details'] : undefined
          return [{ kind: 'notice', runId, level: method === 'warning' ? 'warn' : 'info', text: `Codex:${text}`, ...(detail ? { detail } : {}) }]
        }
        default:
          if (!IGNORED.has(method) && !unknownSeen.has(method)) {
            unknownSeen.add(method)
            opts.onUnknown?.(method)
          }
          return []
      }
    }
  }
}

/**
 * Codex 把命令包成 `/bin/bash -lc <一个词>`(mac 上可能是 zsh)。解出里面那条给闸、卡片、红线看。
 *
 * 那个词是 shlex 风格的引号拼接(codex 的 `shlex::try_join`,codex-acp 里有一份 JS 移植 `shlexQuote`):
 * 安全字符裸写、能单引号就单引号、含单引号的段用双引号(只转义 `"` 和 `\`,段里不会出现 `$` `` ` `` `!`)。
 * 12-22 实测两种都见过:`/bin/bash -lc 'echo hello > a.txt'`、`/bin/bash -lc "printf 'hi' > hello.txt"`,
 * 以及拼起来的 `"… -g '"'!.git'"' …"`。另认 bash 惯用的 `'\''`。
 *
 * 只认这几种段,**别的一律 null**(段外的空白、双引号里的 `$` / 反引号 / 其它反斜杠转义 —— 这些在 bash
 * 里有展开语义,解出来的字面量就不等于真正执行的命令)。调用方拿 null 时要按原文判(fail-closed),
 * 不能当成「没有命令」。
 */
export function unwrapShellCommand(command: string): string | null {
  const m = /^(?:\/(?:usr\/)?bin\/|\/opt\/homebrew\/bin\/|\/usr\/local\/bin\/)?(?:bash|zsh|sh) -l?c (.+)$/s.exec(command)
  if (!m) return null
  const rest = m[1]
  let out = ''
  let i = 0
  while (i < rest.length) {
    const ch = rest[i]
    if (ch === "'") {
      const end = rest.indexOf("'", i + 1)
      if (end === -1) return null
      out += rest.slice(i + 1, end)
      i = end + 1
    } else if (ch === '"') {
      i++
      let closed = false
      while (i < rest.length) {
        const c = rest[i]
        if (c === '"') {
          closed = true
          i++
          break
        }
        if (c === '\\') {
          const nx = rest[i + 1]
          if (nx !== '"' && nx !== '\\') return null
          out += nx
          i += 2
          continue
        }
        if (c === '$' || c === '`') return null
        out += c
        i++
      }
      if (!closed) return null
    } else if (ch === '\\' && rest[i + 1] === "'") {
      out += "'"
      i += 2
    } else if (/[0-9A-Za-z+\-./:@\]_]/.test(ch)) {
      out += ch
      i++
    } else {
      return null
    }
  }
  return out
}

type WebSearch = Extract<ThreadItem, { type: 'webSearch' }>
type ImageGeneration = Extract<ThreadItem, { type: 'imageGeneration' }>

const SEARCH_RESULTS_SHOWN = 8

/** 搜的是什么:查询词;打开网页 / 页内查找的那两种动作没有查询词,用网址。 */
function webSearchQuery(item: WebSearch): string {
  if (item.query) return item.query
  const a = asRecord(item.action)
  const many = Array.isArray(a['queries']) ? a['queries'].filter((q): q is string => typeof q === 'string').join(' / ') : ''
  return [a['query'], many, a['url']].find((x): x is string => typeof x === 'string' && x !== '') ?? ''
}

/** 完成后卡片里那一段:搜了什么 + 前几条结果(标题 + 链接)。结果的形状没有文档,只取认得的字段。 */
export function webSearchOutput(item: WebSearch): string {
  const q = webSearchQuery(item)
  const rows: string[] = []
  const seen = new Set<string>()
  for (const raw of item.results ?? []) {
    const r = asRecord(raw)
    const url = typeof r['url'] === 'string' ? r['url'] : ''
    if (!url || seen.has(url)) continue
    seen.add(url)
    rows.push(typeof r['title'] === 'string' && r['title'] ? `${r['title']}\n  ${url}` : url)
  }
  const more = rows.length > SEARCH_RESULTS_SHOWN ? [`…另有 ${rows.length - SEARCH_RESULTS_SHOWN} 条`] : []
  return [...(q ? [`搜索:${q}`] : []), ...rows.slice(0, SEARCH_RESULTS_SHOWN), ...more].join('\n')
}

/** 一个 fileChange 条目可能改好几个文件:一个文件一条工具事件,id 用 `<itemId>#<序号>`(只有一个文件时就是 itemId)。 */
function fileChangeIds(itemId: string, changes: FileUpdateChange[]): Array<[string, FileUpdateChange]> {
  if (changes.length <= 1) return changes.map((c) => [itemId, c])
  return changes.map((c, i) => [`${itemId}#${i}`, c])
}

function fileToolOf(ch: FileUpdateChange): { name: string; title?: string } {
  if (ch.kind.type === 'add') return { name: 'Write' }
  if (ch.kind.type === 'delete') return { name: 'Edit', title: '删除文件' }
  return { name: 'Edit' }
}

/**
 * FileUpdateChange → diff 卡。12-22 实测(fixtures/codex-0.179.0-edit-delete.jsonl):
 * add 的 `diff` 是新文件全文,delete 的是旧文件全文,update 的是不带文件头的 unified diff(`@@ … @@` 开头)。
 */
export function fileChangeOf(ch: FileUpdateChange): ToolFileChange {
  const filePath = ch.kind.type === 'update' && ch.kind.move_path ? ch.kind.move_path : ch.path
  if (ch.kind.type === 'add') return { filePath, created: true, hunks: [{ oldText: '', newText: ch.diff }] }
  if (ch.kind.type === 'delete') return { filePath, hunks: [{ oldText: ch.diff, newText: '' }] }
  return { filePath, hunks: parseUnifiedHunks(ch.diff) }
}

/** 一个文件的改动 → 交给闸的调用。改名是两次:原路径上的改(会被删掉)+ 目标路径上的写,两头都得在项目里。 */
export function fileCallsOf(ch: FileUpdateChange): CanonToolCall[] {
  if (ch.kind.type === 'add') return [{ tool: 'Write', input: { file_path: ch.path, content: ch.diff } }]
  if (ch.kind.type === 'delete') return [{ tool: 'Edit', input: { file_path: ch.path, old_string: ch.diff, new_string: '' } }]
  const edit: CanonToolCall = { tool: 'Edit', input: { file_path: ch.path, old_string: '', new_string: ch.diff } }
  return ch.kind.move_path ? [edit, { tool: 'Write', input: { file_path: ch.kind.move_path, content: '' } }] : [edit]
}

/** 不带文件头的 unified diff → 每个 `@@` 一块 old/new。认不出 `@@` 就整段当新内容(不丢信息)。 */
export function parseUnifiedHunks(diff: string): Array<{ oldText: string; newText: string }> {
  const hunks: Array<{ oldText: string; newText: string }> = []
  let cur: { old: string[]; neu: string[] } | null = null
  const flush = (): void => {
    if (cur) hunks.push({ oldText: joinLines(cur.old), newText: joinLines(cur.neu) })
    cur = null
  }
  const lines = diff.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  for (const line of lines) {
    if (line.startsWith('@@')) {
      flush()
      cur = { old: [], neu: [] }
      continue
    }
    if (!cur) continue
    if (line.startsWith('\\')) continue // "\ No newline at end of file"
    const tag = line[0]
    const body = line.slice(1)
    if (tag === '-') cur.old.push(body)
    else if (tag === '+') cur.neu.push(body)
    else {
      cur.old.push(body)
      cur.neu.push(body)
    }
  }
  flush()
  return hunks.length > 0 ? hunks : [{ oldText: '', newText: diff }]
}

function joinLines(ls: string[]): string {
  return ls.length ? ls.join('\n') + '\n' : ''
}

function todoOf(s: TurnPlanStep): TodoItem {
  const status = s.status === 'inProgress' ? 'in_progress' : s.status === 'completed' ? 'completed' : 'pending'
  return { content: s.step, status }
}

/**
 * TurnError → 一句给人看的话。原文留给 detail / rawLog。
 * Codex 把上游 5xx 一律说成「We're currently experiencing high demand」并重试 5 次(§2.1a),照抄会误导:
 * 那几种按「上游返回 5xx」说。
 */
/** 算「额度用完」、可以停车等重置的错误。花费上限类(spend limit)不会按窗口自己恢复,不在里面。 */
const USAGE_LIMIT_KEYS = new Set(['usageLimitExceeded'])

function codexErrorKey(err: TurnError | null): string {
  const info = err?.codexErrorInfo ?? null
  return typeof info === 'string' ? info : info && typeof info === 'object' ? (Object.keys(info)[0] ?? '') : ''
}

/** Codex 的窗口 → limit-resume 认的窗口名(和 Claude 的 rateLimitType 同一套:五小时那档才自动续跑)。 */

/**
 * 撞额度时是哪一档、什么时候重置。挑**用满了的**那档里重置得最晚的(两档都满时,周额度才是真卡脖子的);
 * 一档都没报满(快照比错误晚一拍)就挑用得最多的。`resetsAt` 照 Codex 原样当 unix 秒。
 *
 * 12-23 订阅账号实测(0.180.0,team 计划):primary 是 300 分钟窗、secondary 是 10080 分钟窗,`resetsAt` 是 unix 秒,
 * 和这里的取法一致。⚠️ 没真撞过额度:用满那一刻 `usedPercent` 是不是恰好报到 100 仍是推断,所以留着「都没报满就挑
 * 最多的」这一支。经 API key(litellm)的会话里两档恒为 null(12-22 实测),那时回 null、不停车。
 */
export function codexLimitHit(snap: RateLimitSnapshot | null): { window: string; resetsAt: number } | null {
  const wins = [snap?.primary, snap?.secondary].filter((w): w is RateLimitWindow => !!w && typeof w.resetsAt === 'number' && w.resetsAt > 0)
  if (wins.length === 0) return null
  const full = wins.filter((w) => w.usedPercent >= 100)
  const pick = full.length ? full.reduce((a, b) => ((b.resetsAt ?? 0) > (a.resetsAt ?? 0) ? b : a)) : wins.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a))
  return { window: codexWindowKey(pick), resetsAt: pick.resetsAt as number }
}

export function friendlyCodexError(err: TurnError | null): { summary: string; auth: boolean } {
  if (!err) return { summary: 'Codex 这一轮失败了(没有给出原因)。', auth: false }
  // 协议注明这段解释「在提供续跑之前必须给人看」;续跑按钮(steer)以后再接,先保证解释不丢。
  const explain = err.misalignment?.detailedExplanation
  if (explain) return { summary: explain, auth: false }
  const info: CodexErrorInfo | null = err.codexErrorInfo
  const key = codexErrorKey(err)
  const http = info && typeof info === 'object' ? (Object.values(info)[0] as { httpStatusCode?: number | null } | undefined)?.httpStatusCode : undefined
  switch (key) {
    case 'unauthorized':
      return { summary: 'Codex 登录失效或 API key 无效,请重新登录 / 检查账号设置。', auth: true }
    case 'contextWindowExceeded':
      return { summary: '这段对话超出了模型的上下文窗口,请压缩或新开一段。', auth: false }
    case 'usageLimitExceeded':
    case 'sessionBudgetExceeded':
    case 'apiKeySpendLimitExceeded':
    case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded':
    case 'gatewaySpendLimitExceeded':
      return { summary: `额度用完了(${key})。`, auth: false }
    case 'rateLimitExceeded':
      return { summary: '请求太频繁被限流了,稍后再试。', auth: false }
    case 'modelNotFound':
      return { summary: '找不到这个模型,检查模型名或账号是否有权限。', auth: false }
    case 'serverOverloaded':
    case 'internalServerError':
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts':
      return { summary: `上游模型服务出错${http ? `(HTTP ${http})` : '(5xx 或连接中断)'},原因见原始日志。`, auth: false }
    case 'sandboxError':
      return { summary: `Codex 沙箱出错:${err.message}`, auth: false }
    default:
      return { summary: err.message || 'Codex 这一轮失败了。', auth: false }
  }
}

function mcpResultText(result: { content: unknown[] } | null): string {
  if (!result) return ''
  return result.content
    .map((c) => (c && typeof c === 'object' && (c as { type?: unknown }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : ''))
    .filter(Boolean)
    .join('\n')
}

function isItem(v: unknown): v is ThreadItem {
  return !!v && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string'
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function capText(s: string): string {
  return s.length > OUTPUT_CAP ? `${s.slice(0, OUTPUT_CAP)}\n…(过长已截断,共 ${s.length} 字符)` : s
}

function preview(v: unknown, cap: number): string {
  let s: string
  try {
    s = JSON.stringify(v)
  } catch {
    s = String(v)
  }
  return s.length > cap ? `${s.slice(0, cap)}…` : s
}
