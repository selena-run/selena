// ─────────────────────────────────────────────────────────────────────────────
// ACP session/update → Selena AgentEvent(多引擎 P2-1c)
// ─────────────────────────────────────────────────────────────────────────────
//
// 一段会话一个翻译器(有状态:tool_call_update 只带增量,要和缓存的 tool_call 合并;正文 / 思考块按
// messageId 切段;本会话 token 要累计)。只翻译,不发请求、不管 busy(busy 边沿由 acp-session 在
// session/prompt 发出和返回时打)。
//
// 口径对齐 codex-translate(进而对齐 Claude 的 agent-translate):
//   · 工具事件:start 带 `label: '<类目>…'` + `detail`,done 带 `'<类目> ✓/✗'`;只有命令 / MCP 和出错的带 `output`。
//   · 成功的一轮不出 `result` 气泡,只出 `usage`;取消出「已停止。」;refusal 出 `result ok:false`。
//   · 工具名翻成 Claude 规范名(Bash / Write / Edit / Read / Grep / WebFetch / ExitPlanMode),卡片、闸、统计都认得。
//     **归一只在 {@link canonCallsOf} 一处**:审批(acp-session 交给 Broker 判的)和显示用同一份,§4.3。
//
// **未知类型降级**:认不得的 tool kind 画成通用工具行(工具名 `acp:<kind>`,类目用 agent 给的 title);
// 认不得的 sessionUpdate 交给 `onUnknown`(进 rawLog),不出事件。
//
// R7:不许 import electron(harness/engine-boundary.test.ts 守着)。

import type { AgentEvent, TodoItem, ToolFileChange } from '../../../shared/agent'
import { fileChangeFor } from '../../agent-translate'
import { describeToolCall, STRICT_GATE, type CanonToolCall, type McpGate } from '../../permission-core'
import { unwrapShellCommand } from '../codex/codex-translate'
import type { AcpContentBlock, AcpPlanEntry, AcpStopReason, AcpToolCall, AcpToolKind, AcpUsage } from './acp-protocol'

export interface AcpTranslateOptions {
  runId: string
  gate?: McpGate
  /** profile 的非标准 kind → 标准 kind。 */
  toolKindMap?: Partial<Record<string, AcpToolKind>>
  /** 认不得的 sessionUpdate 类型(进 rawLog)。同一种只报一次。 */
  onUnknown?: (what: string) => void
}

export interface AcpTranslator {
  update(u: { sessionUpdate: string; [k: string]: unknown }): AgentEvent[]
  /**
   * 一轮结束(session/prompt 返回)。`stopReason` 为 null = 请求本身失败了(错误气泡由 session 出,
   * 这里只负责把开着的思考块 / 工具行收口)。
   */
  finish(stopReason: AcpStopReason | string | null, usage?: AcpUsage | null): AgentEvent[]
  /** 合并过增量的 tool_call(审批请求只带一部分字段,要和这里的合并后再归一)。 */
  toolCall(id: string): AcpToolCall | undefined
  /** acp-session 拒了这个工具的审批:done 时 output 用这句,不用「失败」。 */
  noteDenied(id: string, message: string): void
  /**
   * 审批请求里带的 tool call 先并进缓存(不出事件)。codex-acp 的 plan-review 只出现在
   * request_permission 里、之后只来一条 `{status:'completed'}` 的 update —— 不先记下,那条 update
   * 就只能画成一行什么都没有的「一个操作」。
   */
  seed(tc: AcpToolCall): void
}

/** 命令 / MCP 输出最多带多少字(同 codex-translate)。 */
const OUTPUT_CAP = 4000
const UNKNOWN_DETAIL_CAP = 500

/** 看过、决定不出事件的 sessionUpdate。 */
const IGNORED = new Set([
  'user_message_chunk', // 用户气泡由渲染层本地加;load 回放的历史另走 store
  'available_commands_update',
  'current_mode_update', // acp-session 自己跟踪
  'config_option_update' // 同上
])

/** 记住多少个已收口的 toolCallId(之后再来的 update 一律不认,不让它复活成新行)。 */
const FINISHED_MEMORY = 2000

const STD_KINDS = new Set<string>(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])

// ── 归一:ACP tool call → Claude 规范名 ──────────────────────────────────────

/**
 * 一个 ACP tool call 归一成一个或多个 {@link CanonToolCall}(一个 edit 可能改好几个文件)。
 *
 * **返回 null = 有副作用、但信息不够判**(execute 没有命令、edit 既没 diff 也没路径)。审批时 null
 * 一律拒(fail-closed),显示时画成通用行。
 *
 * 规则(fail-closed 的方向):
 *  - **带 `rawInput.command` 的一律当 Bash**,不看 kind —— codex-acp 把 `ls`、`cat` 也标成 `read`,
 *    要是信了 kind,一条标成 read 的 `rm -rf` 就会被当零副作用 Read 直接放掉。
 *  - delete → `Bash rm -- <路径>`(Claude 没有删除工具,删文件本来就走 rm;闸对 rm 会要求确认)。
 *  - move → `Bash mv -- <从> <到>`。
 *  - 认不得的 kind(think / other / 引擎自创)→ `acp:<kind>`,和 Claude 认不得的工具名同一档待遇。
 */
export function canonCallsOf(tc: AcpToolCall, kindMap?: Partial<Record<string, AcpToolKind>>): CanonToolCall[] | null {
  const rawKind = typeof tc.kind === 'string' ? tc.kind : 'other'
  const kind = STD_KINDS.has(rawKind) ? rawKind : (kindMap?.[rawKind] ?? rawKind)
  const raw = asRecord(tc.rawInput)
  const cmd = commandOf(raw['command'])
  if (cmd !== null) return [{ tool: 'Bash', input: { command: unwrapShellCommand(cmd) ?? cmd } }]
  const diffs = (tc.content ?? []).filter((c): c is Extract<typeof c, { type: 'diff' }> => !!c && c.type === 'diff' && typeof (c as { path?: unknown }).path === 'string')
  // MCP 工具调用(codex-acp 0.x 实测:kind execute、rawInput {server, tool, arguments}、_meta.is_mcp_tool_call)。
  // 按形状认、不认 _meta(别家未必带);带 diff 的不算 —— 那是真要改文件,按改文件判。
  if (typeof raw['server'] === 'string' && raw['server'] && typeof raw['tool'] === 'string' && raw['tool'] && diffs.length === 0) {
    return [{ tool: `mcp__${raw['server']}__${raw['tool']}`, input: asRecord(raw['arguments']) }]
  }
  const paths = (tc.locations ?? []).map((l) => l?.path).filter((p): p is string => typeof p === 'string' && p !== '')
  const title = typeof tc.title === 'string' ? tc.title : ''
  switch (kind) {
    case 'execute':
      return null
    case 'edit':
      if (diffs.length) {
        return diffs.map((d) =>
          d.oldText ? { tool: 'Edit', input: { file_path: d.path, old_string: d.oldText, new_string: d.newText ?? '' } } : { tool: 'Write', input: { file_path: d.path, content: d.newText ?? '' } }
        )
      }
      return paths.length ? paths.map((p) => ({ tool: 'Edit', input: { file_path: p, old_string: '', new_string: '' } })) : null
    case 'delete': {
      const targets = diffs.length ? diffs.map((d) => d.path) : paths
      return targets.length ? targets.map((p) => ({ tool: 'Bash', input: { command: `rm -- ${shQuote(p)}` } })) : null
    }
    case 'move':
      return paths.length >= 2 ? [{ tool: 'Bash', input: { command: `mv -- ${shQuote(paths[0])} ${shQuote(paths[1])}` } }] : null
    case 'read':
      return paths.length ? paths.map((p) => ({ tool: 'Read', input: { file_path: p } })) : [{ tool: 'Read', input: {} }]
    case 'search':
      return [{ tool: 'Grep', input: { pattern: typeof raw['pattern'] === 'string' ? raw['pattern'] : title, ...(paths[0] ? { path: paths[0] } : {}) } }]
    case 'fetch': {
      const url = typeof raw['url'] === 'string' ? raw['url'] : /^https?:\/\//.test(title) ? title : ''
      return url ? [{ tool: 'WebFetch', input: { url } }] : [{ tool: 'acp:fetch', input: { title, rawInput: tc.rawInput ?? null } }]
    }
    case 'switch_mode':
      if (typeof raw['plan'] === 'string') return [{ tool: 'ExitPlanMode', input: { plan: raw['plan'] } }]
      return [{ tool: 'acp:switch_mode', input: { title, rawInput: tc.rawInput ?? null } }]
    default:
      return [{ tool: `acp:${kind}`, input: { title, rawInput: tc.rawInput ?? null } }]
  }
}

/** `rawInput.command`:字符串原样;数组 `[sh, -lc, x]` 取 x,其它数组按空格拼(只给闸看,不执行)。 */
function commandOf(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) {
    const a = v as string[]
    if (a.length === 3 && /(^|\/)(ba|z)?sh$/.test(a[0]) && /^-l?c$/.test(a[1])) return a[2]
    return a.map((x) => (/^[\w@%+=:,./-]+$/.test(x) ? x : shQuote(x))).join(' ')
  }
  return null
}

function shQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

// ── 翻译器 ──────────────────────────────────────────────────────────────────

interface ToolState {
  call: AcpToolCall
  started: boolean
  /** start 时定下的工具名和类目,done 沿用。 */
  name: string
  title: string
  output: string
  denied?: string
}

export function createAcpTranslator(opts: AcpTranslateOptions): AcpTranslator {
  const { runId } = opts
  const gate = opts.gate ?? STRICT_GATE
  const tools = new Map<string, ToolState>()
  /**
   * 已收口的 id。session/load 回放时 codex-acp 先发一条 status 已是终态的 tool_call、再补一条只带
   * `_meta.terminal_exit` 的 update;不记下来,第二条会被当成新工具。
   */
  const finished = new Set<string>()
  const unknownSeen = new Set<string>()
  /** 正在流的正文段 / 思考段。messageId 变了(或中间插了别的)就封口。 */
  let msg: { id: string | null; text: string } | null = null
  let thought: { id: string | null; text: string } | null = null
  let ceiling: number | null = null
  let contextUsed: number | undefined
  let sessionTokens = 0
  let title: string | null = null

  function flushMsg(): AgentEvent[] {
    if (!msg) return []
    const m = msg
    msg = null
    return m.text ? [{ kind: 'assistant-text', runId, text: m.text, ...(m.id ? { uuid: m.id } : {}) }] : []
  }

  function flushThought(): AgentEvent[] {
    if (!thought) return []
    const t = thought
    thought = null
    const out: AgentEvent[] = [{ kind: 'thinking-stop', runId }]
    if (t.text.trim()) out.push({ kind: 'thinking', runId, text: t.text.trim(), uuid: t.id ?? `${runId}-thought` })
    return out
  }

  function flushText(): AgentEvent[] {
    return [...flushThought(), ...flushMsg()]
  }

  function onMessageChunk(content: AcpContentBlock, messageId: string | null): AgentEvent[] {
    const text = blockText(content)
    if (!text) return []
    const out = flushThought()
    if (msg && msg.id !== messageId) out.push(...flushMsg())
    if (!msg) msg = { id: messageId, text: '' }
    msg.text += text
    out.push({ kind: 'assistant-delta', runId, text })
    return out
  }

  function onThoughtChunk(content: AcpContentBlock, messageId: string | null): AgentEvent[] {
    const text = blockText(content)
    if (!text) return []
    const out = flushMsg()
    if (thought && thought.id !== messageId) out.push(...flushThought())
    if (!thought) {
      thought = { id: messageId, text: '' }
      out.push({ kind: 'thinking-start', runId })
    }
    thought.text += text
    out.push({ kind: 'thinking-delta', runId, text })
    return out
  }

  /** 显示用的规范调用:归一不了就画成 `acp:<kind>` 通用行。 */
  function displayOf(tc: AcpToolCall): { name: string; input: Record<string, unknown>; extra: Partial<Extract<AgentEvent, { kind: 'tool' }>>; title?: string } {
    const canon = canonCallsOf(tc, opts.toolKindMap)
    const acpTitle = typeof tc.title === 'string' && tc.title ? tc.title : undefined
    if (!canon || canon.length === 0) {
      const kind = typeof tc.kind === 'string' ? tc.kind : 'other'
      return { name: `acp:${kind}`, input: {}, extra: { detail: preview({ title: tc.title, rawInput: tc.rawInput, locations: tc.locations }, UNKNOWN_DETAIL_CAP) }, title: acpTitle ?? `${kind}` }
    }
    const first = canon[0]
    const extra: Partial<Extract<AgentEvent, { kind: 'tool' }>> = {}
    // diff 卡:edit 的每个 diff 合成一张(多文件时按第一个文件名,块都带上);delete 画成「旧内容 → 空」。
    const diffs = (tc.content ?? []).filter((c): c is Extract<typeof c, { type: 'diff' }> => !!c && c.type === 'diff')
    if (diffs.length) {
      const change: ToolFileChange = {
        filePath: diffs[0].path,
        ...(diffs.length === 1 && !diffs[0].oldText ? { created: true } : {}),
        hunks: diffs.map((d) => ({ oldText: capChange(d.oldText ?? ''), newText: capChange(tc.kind === 'delete' ? '' : (d.newText ?? '')) }))
      }
      extra.change = change
    } else {
      const ch = fileChangeFor(first.tool, first.input)
      if (ch && (first.tool !== 'Edit' || ch.hunks.some((h) => h.oldText || h.newText))) extra.change = ch
    }
    // 没有路径的 Read(codex-acp 把 `ls` 之类标成 read 又不给 rawInput):类目照旧,细节用 agent 的 title。
    if (first.tool === 'Read' && !first.input['file_path']) return { name: 'Read', input: {}, extra: { ...extra, detail: acpTitle ?? '' }, title: undefined }
    if (canon.length > 1) extra.detail = canon.map((c) => describeToolCall(c.tool, c.input, gate).technical).join('\n')
    // 认不得的 kind:类目用 agent 自己的 title(「一个操作」什么也没说)。
    const generic = first.tool.startsWith('acp:')
    if (generic) extra.detail = preview(first.input, UNKNOWN_DETAIL_CAP)
    return { name: first.tool, input: first.input, extra, ...(generic && acpTitle ? { title: acpTitle } : {}) }
  }

  function start(st: ToolState): AgentEvent {
    const d = displayOf(st.call)
    const desc = describeToolCall(d.name, d.input, gate)
    const t = d.title ?? desc.title
    st.started = true
    st.name = d.name
    st.title = t
    return {
      kind: 'tool',
      runId,
      toolUseId: st.call.toolCallId,
      tool: d.name,
      status: 'start',
      label: `${t}…`,
      detail: desc.technical,
      // 没路径的 Read 摘要会是「(未命名)」,不如不带。
      ...(desc.argSummary && !(d.name === 'Read' && !d.input['file_path']) ? { argSummary: desc.argSummary } : {}),
      ...d.extra
    }
  }

  function done(st: ToolState, failed: boolean, fallbackOutput?: string): AgentEvent {
    tools.delete(st.call.toolCallId)
    finished.add(st.call.toolCallId)
    if (finished.size > FINISHED_MEMORY) finished.delete(finished.values().next().value as string)
    const exit = exitCodeOf(st.call)
    const isError = failed || (typeof exit === 'number' && exit !== 0) || mcpFailed(st.call.rawOutput)
    let output = st.denied ?? st.output
    if (!output && isError) output = fallbackOutput ?? (typeof exit === 'number' ? `退出码 ${exit}` : '没有执行成功。')
    const showOutput = isError || st.name === 'Bash' || st.name.startsWith('mcp__')
    const out = showOutput && output ? capText(output) : ''
    return {
      kind: 'tool',
      runId,
      toolUseId: st.call.toolCallId,
      tool: st.name,
      status: 'done',
      label: `${st.title} ${isError ? '✗' : '✓'}`,
      ...(out ? { output: out } : {}),
      ...(isError ? { isError: true } : {})
    }
  }

  function onToolCall(u: AcpToolCall, full: boolean): AgentEvent[] {
    if (typeof u.toolCallId !== 'string' || !u.toolCallId || finished.has(u.toolCallId)) return []
    const out = flushText()
    const st = stateOf(u.toolCallId)
    mergeCall(st, u, full)
    if (!st.started) out.push(start(st))
    if (st.call.status === 'completed' || st.call.status === 'failed') out.push(done(st, st.call.status === 'failed'))
    return out
  }

  /** 一轮结束时还开着的工具行收口。 */
  function closeTools(how: 'cancelled' | 'failed' | 'ended'): AgentEvent[] {
    const out: AgentEvent[] = []
    for (const st of [...tools.values()]) {
      if (!st.started) continue
      if (how === 'ended') out.push(done(st, false))
      else out.push(done(st, true, how === 'cancelled' ? '已停止。' : '这一轮出错中断了。'))
    }
    tools.clear()
    return out
  }

  function stateOf(id: string): ToolState {
    let st = tools.get(id)
    if (!st) {
      st = { call: { toolCallId: id }, started: false, name: '', title: '', output: '' }
      tools.set(id, st)
    }
    return st
  }

  return {
    toolCall: (id) => tools.get(id)?.call,
    noteDenied(id, message) {
      const st = tools.get(id)
      if (st) st.denied = message
    },
    seed(tc) {
      if (typeof tc.toolCallId !== 'string' || !tc.toolCallId || finished.has(tc.toolCallId)) return
      // 审批请求里的 status 是 `pending`,不是工具自己的进度,不并。
      const { status: _s, ...rest } = tc
      mergeCall(stateOf(tc.toolCallId), rest as AcpToolCall, false)
    },
    update(u) {
      switch (u.sessionUpdate) {
        case 'agent_message_chunk':
          return onMessageChunk(u['content'] as AcpContentBlock, idOf(u['messageId']))
        case 'agent_thought_chunk':
          return onThoughtChunk(u['content'] as AcpContentBlock, idOf(u['messageId']))
        case 'tool_call':
          return onToolCall(u as unknown as AcpToolCall, true)
        case 'tool_call_update':
          return onToolCall(u as unknown as AcpToolCall, false)
        case 'plan': {
          const entries = Array.isArray(u['entries']) ? (u['entries'] as AcpPlanEntry[]) : []
          return [...flushText(), { kind: 'todos', runId, todos: entries.filter((e) => e && typeof e.content === 'string').map(todoOf) }]
        }
        case 'usage_update': {
          const out: AgentEvent[] = []
          const size = u['size']
          if (typeof size === 'number' && size > 0 && size !== ceiling) {
            ceiling = size
            // ACP 的 size 是窗口上限,不是自动压缩触发点(协议里没有压缩的概念)。
            out.push({ kind: 'context-ceiling', runId, ceiling: size, autoCompact: false })
          }
          if (typeof u['used'] === 'number') contextUsed = u['used']
          return out
        }
        case 'session_info_update': {
          const t = u['title']
          if (typeof t === 'string' && t.trim() && t !== title) {
            title = t
            return [{ kind: 'title', runId, title: t.trim() }]
          }
          return []
        }
        default:
          if (!IGNORED.has(u.sessionUpdate) && !unknownSeen.has(u.sessionUpdate)) {
            unknownSeen.add(u.sessionUpdate)
            opts.onUnknown?.(u.sessionUpdate)
          }
          return []
      }
    },
    finish(stopReason, usage) {
      const out = flushText()
      out.push(...closeTools(stopReason === null ? 'failed' : stopReason === 'cancelled' ? 'cancelled' : 'ended'))
      if (usage && typeof usage.totalTokens === 'number') {
        sessionTokens += usage.totalTokens
        out.push({
          kind: 'usage',
          runId,
          turnTokens: usage.totalTokens,
          ...(typeof usage.thoughtTokens === 'number' ? { thinkingTokens: usage.thoughtTokens } : {}),
          sessionTokens,
          // ACP 的 usage 不带价钱(usage_update.cost 是可选的,codex-acp 不给);同 Codex 记 0。
          turnCostUsd: 0,
          sessionCostUsd: 0,
          ...(contextUsed !== undefined ? { contextTokens: contextUsed } : {})
        })
      }
      switch (stopReason) {
        case 'cancelled':
          out.push({ kind: 'notice', runId, level: 'info', text: '已停止。' })
          break
        case 'refusal':
          out.push({ kind: 'result', runId, ok: false, summary: '模型拒绝继续这个请求。' })
          break
        case 'max_tokens':
          out.push({ kind: 'notice', runId, level: 'warn', text: '回复达到了长度上限,被截断了。' })
          break
        case 'max_turn_requests':
          out.push({ kind: 'notice', runId, level: 'warn', text: '这一轮的模型请求次数到上限了,停在这里。' })
          break
      }
      return out
    }
  }
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

/** 增量合并:update 只带变了的字段;terminal 输出按块追加(codex-acp 放在 `_meta.terminal_output_delta`)。 */
function mergeCall(st: ToolState, u: AcpToolCall, full: boolean): void {
  const c = st.call
  for (const k of ['title', 'name', 'kind', 'status', 'content', 'locations', 'rawInput', 'rawOutput'] as const) {
    const v = u[k]
    if (v !== undefined && (v !== null || full)) (c as unknown as Record<string, unknown>)[k] = v
  }
  const meta = asRecord(u._meta)
  if (Object.keys(meta).length) c._meta = { ...asRecord(c._meta), ...meta }
  const delta = asRecord(meta['terminal_output_delta'])['data']
  if (typeof delta === 'string') st.output += delta
  // 没有终端流的引擎:content 里的文字 / rawOutput 的字符串当输出(只在还没攒到流式输出时)。
  if (!st.output) {
    const text = (u.content ?? [])
      .map((x) => (x && x.type === 'content' ? blockText((x as { content: AcpContentBlock }).content) : ''))
      .filter(Boolean)
      .join('\n')
    const ro = u.rawOutput
    const roText = typeof ro === 'string' ? ro : firstString(asRecord(ro), ['formatted_output', 'aggregated_output', 'output', 'stdout']) || mcpOutputText(ro)
    if (text) st.output = text
    else if (roText) st.output = roText
  }
}

function exitCodeOf(c: AcpToolCall): number | null {
  const term = asRecord(asRecord(c._meta)['terminal_exit'])['exit_code']
  if (typeof term === 'number') return term
  const ro = asRecord(c.rawOutput)['exit_code']
  return typeof ro === 'number' ? ro : null
}

/**
 * MCP 工具调用的 rawOutput(codex-acp 实测):`{result: {content: [块…], isError?}, error}`。
 * 工具自己回的 isError(比如 bridge 不批时那句原话)也在 result.content 里。
 */
function mcpOutputText(ro: unknown): string {
  const r = asRecord(ro)
  const blocks = asRecord(r['result'])['content']
  const text = Array.isArray(blocks) ? blocks.map((b) => blockText(b as AcpContentBlock)).filter(Boolean).join('\n') : ''
  if (text) return text
  const err = r['error']
  return typeof err === 'string' ? err : firstString(asRecord(err), ['message'])
}

function mcpFailed(ro: unknown): boolean {
  const r = asRecord(ro)
  return asRecord(r['result'])['isError'] === true || (r['error'] !== undefined && r['error'] !== null)
}

function blockText(b: AcpContentBlock | undefined): string {
  if (!b || typeof b !== 'object') return ''
  if (b.type === 'text' && typeof (b as { text?: unknown }).text === 'string') return (b as { text: string }).text
  if (b.type === 'resource_link') return `[${String((b as { name?: unknown }).name ?? (b as { uri?: unknown }).uri ?? '')}]`
  return ''
}

function todoOf(e: AcpPlanEntry): TodoItem {
  const status = e.status === 'completed' || e.status === 'in_progress' ? e.status : 'pending'
  return { content: e.content, status }
}

function idOf(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

function firstString(r: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) if (typeof r[k] === 'string' && r[k]) return r[k] as string
  return ''
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function capText(s: string): string {
  return s.length > OUTPUT_CAP ? `${s.slice(0, OUTPUT_CAP)}\n…(过长已截断,共 ${s.length} 字符)` : s
}

/** diff 卡里的单块上限(同 agent-translate 的 CHANGE_TEXT_CAP)。 */
const CHANGE_CAP = 12_000
function capChange(s: string): string {
  return s.length > CHANGE_CAP ? `${s.slice(0, CHANGE_CAP)}\n…(过长已截断)` : s
}

function preview(v: unknown, cap: number): string {
  let s: string
  try {
    s = JSON.stringify(v) ?? ''
  } catch {
    s = String(v)
  }
  return s.length > cap ? `${s.slice(0, cap)}…` : s
}
