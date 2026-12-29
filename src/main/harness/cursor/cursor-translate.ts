// ─────────────────────────────────────────────────────────────────────────────
// Cursor 的 InteractionUpdate → AgentEvent
// ─────────────────────────────────────────────────────────────────────────────
//
// 实时和历史共用:历史就是把记下来的 update 再喂一遍(cursor-store.ts)。所以这里不碰时钟之外的任何外部状态。
//
// ── 改文件那张卡为什么要等 ───────────────────────────────────────────────────
// `edit` 的 started 只有路径,改动内容要么在审批请求里(带 toolCallId、执行前到),要么在 completed 的 `diffString` 里。
// 而 Selena 的 diff 只认工具行的 `start` 事件,同一个 id 再发一次 start 会多出一行。所以 edit 的 start 压着,
// 等到其中一个再发。
//
// ── 子代理 ───────────────────────────────────────────────────────────────────
// 主代理那边是一条 `task` 工具;子代理里面的事走 `tool-call-delta.taskUpdate`(只有一层)。各用一个自己的翻译器,
// 改写成挂在 task 卡下面的嵌套记录。
//
// R7:零 electron、零 IO。

import type { AgentEvent, SubagentEntry } from '../../../shared/agent'
import { fileChangeFor, fileRefFor } from '../../agent-translate'
import { describeToolCall, STRICT_GATE, type CanonToolCall, type McpGate } from '../../permission-core'
import type { CursorToolCall, CursorTurnResult, CursorUpdate, CursorUsage } from './cursor-protocol'
import { asRecord, displayCallOf, hasHunks, outcomeOf, todosOf } from './cursor-tools'

const OUTPUT_CAP = 4_000
const SUBAGENT_TEXT_CAP = 2_000
const DESC_CAP = 80
const FINISHED_MEMORY = 2_000

/** 看过、刻意不画的。 */
const IGNORED = new Set([
  'partial-tool-call',
  'shell-tool-call-delta', // 命令输出等做完一起给
  'shell-output-delta',
  'token-delta',
  'summary', // 压缩出来的摘要原文
  'turn-ended', // 用量以 turn/ended 的合计为准
  'step-started',
  'step-completed',
  'tool-requests-listed',
  'user-message-appended'
])

export interface CursorTranslateOptions {
  runId: string
  gate?: McpGate
  now?: () => number
  onUnknown?: (what: string) => void
  /** 子代理里面那一份:edit 不用等 diff(嵌套记录只有标题)。 */
  nested?: boolean
}

export interface CursorTranslator {
  update(u: CursorUpdate): AgentEvent[]
  /** 引擎来问这次调用能不能做:改动内容在这里,压着的 edit 卡可以画了。 */
  noteApproval(toolCallId: string, call: CanonToolCall): AgentEvent[]
  /** 没批:这次调用收尾时用这句话当结果。 */
  noteDenied(toolCallId: string, message: string): void
  /** 把攒着的正文 / 思考先吐出来(历史里插进来一句话时,前面说的要排在它前面)。 */
  flush(): AgentEvent[]
  /** 一轮结束。`null` = 进程没了。 */
  finish(result: Pick<CursorTurnResult, 'status' | 'usage'> | null): AgentEvent[]
  /** 最近一次模型请求的输入量(≈ 上下文占用)。 */
  contextTokens(): number | undefined
}

interface ToolState {
  id: string
  call: CursorToolCall
  started: boolean
  name: string
  title: string
}

interface Sub {
  taskId: string
  toolUseId: string
  tr: CursorTranslator
  startedAt: number
  toolUses: number
  background: boolean
  lastText: string
}

export function createCursorTranslator(opts: CursorTranslateOptions): CursorTranslator {
  const { runId } = opts
  const gate = opts.gate ?? STRICT_GATE
  const now = opts.now ?? Date.now
  const tools = new Map<string, ToolState>()
  const finished = new Set<string>()
  const approved = new Map<string, CanonToolCall>()
  const denied = new Map<string, string>()
  const subs = new Map<string, Sub>()
  const unknownSeen = new Set<string>()
  let seq = 0
  let msg = ''
  let thought: string | null = null
  let bgKey = ''
  let sessionTokens = 0
  /** 这一轮到现在为止的用量(每次模型请求完成时累加)。 */
  let live = { total: 0, thinking: 0 }
  let context: number | undefined

  const nextId = (kind: string): string => `${runId}-${kind}-${++seq}`

  function flushMsg(): AgentEvent[] {
    const text = msg
    msg = ''
    return text ? [{ kind: 'assistant-text', runId, text, uuid: nextId('msg') }] : []
  }

  function flushThought(): AgentEvent[] {
    if (thought === null) return []
    const text = thought.trim()
    thought = null
    return [{ kind: 'thinking-stop', runId }, ...(text ? [{ kind: 'thinking' as const, runId, text, uuid: nextId('thought') }] : [])]
  }

  const flushText = (): AgentEvent[] => [...flushThought(), ...flushMsg()]

  // ── 工具行 ────────────────────────────────────────────────────────────────

  function start(st: ToolState): AgentEvent {
    const shown = displayCallOf(st.call)
    // edit:审批时给的改动比事件里的早,也更全。
    const canon = st.call.type === 'edit' ? (approved.get(st.id) ?? shown) : shown
    const desc = describeToolCall(canon.tool, canon.input, gate)
    st.started = true
    st.name = canon.tool
    st.title = shown.title ?? desc.title
    const change = fileChangeFor(canon.tool, canon.input)
    const fileRef = fileRefFor(canon.tool, canon.input)
    return {
      kind: 'tool',
      runId,
      toolUseId: st.id,
      tool: canon.tool,
      status: 'start',
      label: `${st.title}…`,
      detail: shown.detail ?? desc.technical,
      ...(desc.argSummary ? { argSummary: desc.argSummary } : {}),
      ...(change && hasHunks(change) ? { change } : {}),
      ...(fileRef ? { fileRef } : {})
    }
  }

  function done(st: ToolState, broken?: string): AgentEvent[] {
    const out: AgentEvent[] = st.started ? [] : [start(st)]
    tools.delete(st.id)
    approved.delete(st.id)
    finished.add(st.id)
    if (finished.size > FINISHED_MEMORY) finished.delete(finished.values().next().value as string)
    const why = denied.get(st.id)
    denied.delete(st.id)
    const r = outcomeOf(st.call)
    const isError = r.isError || why !== undefined || broken !== undefined
    const output = why ?? (r.output || broken || '')
    const show = isError || st.name === 'Bash' || st.name.startsWith('mcp__')
    out.push({
      kind: 'tool',
      runId,
      toolUseId: st.id,
      tool: st.name,
      status: 'done',
      label: `${st.title} ${isError ? '✗' : '✓'}`,
      ...(show && output ? { output: capText(output, OUTPUT_CAP) } : {}),
      ...(isError ? { isError: true } : {})
    })
    return out
  }

  function onStarted(id: string, call: CursorToolCall): AgentEvent[] {
    if (finished.has(id) || tools.has(id)) return []
    const st: ToolState = { id, call, started: false, name: '', title: '' }
    tools.set(id, st)
    // 清单和方案不是工具行:做完时换成各自的样子。
    if (call.type === 'updateTodos' || call.type === 'createPlan') return flushText()
    if (call.type === 'edit' && !opts.nested && !approved.has(id)) return flushText()
    return [...flushText(), start(st), ...(call.type === 'task' && !opts.nested ? openSub(st) : [])]
  }

  function onCompleted(id: string, call: CursorToolCall): AgentEvent[] {
    if (finished.has(id)) return []
    const out = flushText()
    let st = tools.get(id)
    if (!st) {
      st = { id, call, started: false, name: '', title: '' }
      tools.set(id, st)
    }
    // completed 带的参数可能是空的或者截断过的:以 started 那份为底。
    st.call = { ...call, args: { ...st.call.args, ...call.args } }
    if (call.type === 'updateTodos') {
      const todos = todosOf(st.call)
      if (todos && !outcomeOf(st.call).isError) {
        tools.delete(id)
        finished.add(id)
        return opts.nested ? out : [...out, { kind: 'todos', runId, todos }]
      }
    }
    if (call.type === 'createPlan') {
      const plan = asRecord(st.call.args)['plan']
      if (typeof plan === 'string' && plan.trim() && !outcomeOf(st.call).isError) {
        tools.delete(id)
        finished.add(id)
        return [...out, { kind: 'assistant-text', runId, text: plan, uuid: id }]
      }
    }
    return [...out, ...done(st), ...(call.type === 'task' && !opts.nested ? settleSub(st) : [])]
  }

  // ── 子代理 ────────────────────────────────────────────────────────────────

  function bgTasks(): AgentEvent[] {
    const list = [...subs.values()]
    const key = list.map((s) => s.taskId).join(',')
    if (key === bgKey) return []
    bgKey = key
    return [{ kind: 'bg-tasks', runId, tasks: list.map((s) => ({ taskId: s.taskId, taskType: 'cursor_agent', description: descOf(s.toolUseId) })) }]
  }

  const descs = new Map<string, string>()
  const descOf = (id: string): string => descs.get(id) ?? '子代理'

  function openSub(st: ToolState): AgentEvent[] {
    const a = asRecord(st.call.args)
    const line = String(a['description'] || a['prompt'] || '').split('\n')[0].trim()
    descs.set(st.id, line ? (line.length > DESC_CAP ? `${line.slice(0, DESC_CAP)}…` : line) : '子代理')
    const s: Sub = { taskId: st.id, toolUseId: st.id, tr: createCursorTranslator({ runId, gate, now, nested: true }), startedAt: now(), toolUses: 0, background: false, lastText: '' }
    subs.set(st.id, s)
    return [
      { kind: 'subtask', runId, taskId: s.taskId, phase: 'started', toolUseId: s.toolUseId, description: descOf(st.id), status: 'running', isBackgrounded: false },
      ...bgTasks()
    ]
  }

  function entries(s: Sub, events: AgentEvent[]): AgentEvent[] {
    const out: AgentEvent[] = []
    const push = (entry: SubagentEntry): void => void out.push({ kind: 'subagent', runId, parentToolUseId: s.toolUseId, entry })
    for (const e of events) {
      if (e.kind === 'assistant-text' || e.kind === 'thinking') {
        const text = e.text.trim()
        if (!text) continue
        if (e.kind === 'assistant-text') s.lastText = capText(text, SUBAGENT_TEXT_CAP)
        push({ kind: e.kind === 'thinking' ? 'thinking' : 'text', text: capText(text, SUBAGENT_TEXT_CAP) })
      } else if (e.kind === 'tool') {
        if (e.status === 'start') s.toolUses++
        push({ kind: 'tool', toolUseId: e.toolUseId, label: e.label, ...(e.status === 'done' ? { done: true, ...(e.isError ? { isError: true } : {}) } : {}) })
      }
    }
    return out
  }

  /** task 工具有结果了:前台的就此结束,转到后台的接着算在跑,到这一轮收尾为止。 */
  function settleSub(st: ToolState): AgentEvent[] {
    const s = subs.get(st.id)
    if (!s) return []
    const o = outcomeOf(st.call)
    const value = st.call.result?.status === 'success' ? asRecord(st.call.result.value) : {}
    if (!o.isError && value['isBackground'] === true) {
      s.background = true
      return [{ kind: 'subtask', runId, taskId: s.taskId, phase: 'updated', status: 'running', isBackgrounded: true }]
    }
    const suffix = typeof value['resultSuffix'] === 'string' ? value['resultSuffix'].trim() : ''
    return closeSub(s, o.isError ? 'failed' : 'completed', { ...(o.isError ? { error: o.output } : {}), summary: s.lastText || suffix, ms: value['durationMs'] })
  }

  function closeSub(s: Sub, status: 'completed' | 'failed' | 'stopped', x: { error?: string; summary?: string; ms?: unknown } = {}): AgentEvent[] {
    const out = entries(s, s.tr.finish({ status: status === 'completed' ? 'finished' : status === 'stopped' ? 'cancelled' : 'error' }))
    subs.delete(s.taskId)
    descs.delete(s.toolUseId)
    const summary = s.lastText || x.summary
    out.push(
      {
        kind: 'subtask',
        runId,
        taskId: s.taskId,
        phase: 'notification',
        toolUseId: s.toolUseId,
        status,
        ...(summary ? { summary } : {}),
        toolUses: s.toolUses,
        durationMs: typeof x.ms === 'number' ? x.ms : now() - s.startedAt,
        ...(x.error ? { error: x.error } : {})
      },
      ...bgTasks()
    )
    return out
  }

  function usage(total: number, thinking: number, settled: boolean): AgentEvent[] {
    if (total <= 0) return []
    if (settled) sessionTokens += total
    return [
      {
        kind: 'usage',
        runId,
        turnTokens: total,
        ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
        sessionTokens: settled ? sessionTokens : sessionTokens + total,
        // Cursor 不报价钱。
        turnCostUsd: 0,
        sessionCostUsd: 0,
        ...(context !== undefined ? { contextTokens: context } : {})
      }
    ]
  }

  function onModelCall(u: CursorUsage | undefined): AgentEvent[] {
    if (!u) return []
    if (typeof u.inputTokens === 'number' && u.inputTokens > 0) context = u.inputTokens + (u.outputTokens ?? 0)
    live = { total: live.total + totalOf(u), thinking: live.thinking + (u.reasoningTokens ?? 0) }
    return opts.nested ? [] : usage(live.total, live.thinking, false)
  }

  return {
    update(u) {
      switch (u.type) {
        case 'text-delta': {
          if (!u.text) return []
          const out = flushThought()
          msg += u.text
          out.push({ kind: 'assistant-delta', runId, text: u.text })
          return out
        }
        case 'thinking-delta': {
          if (!u.text) return []
          const out = flushMsg()
          if (thought === null) {
            thought = ''
            out.push({ kind: 'thinking-start', runId })
          }
          thought += u.text
          out.push({ kind: 'thinking-delta', runId, text: u.text })
          return out
        }
        case 'thinking-completed':
          return flushThought()
        case 'tool-call-started':
          return u.callId && u.toolCall ? onStarted(u.callId, u.toolCall) : []
        case 'tool-call-completed':
          return u.callId && u.toolCall ? onCompleted(u.callId, u.toolCall) : []
        case 'tool-call-delta': {
          const s = u.callId ? subs.get(u.callId) : undefined
          return s && u.taskUpdate ? entries(s, s.tr.update(u.taskUpdate)) : []
        }
        case 'model-call-completed':
          return onModelCall(u['usage'] as CursorUsage | undefined)
        case 'summary-started':
          return opts.nested ? [] : [...flushText(), { kind: 'compacting', runId, active: true }]
        case 'summary-completed':
          return opts.nested ? [] : [{ kind: 'compacting', runId, active: false, ok: u['failed'] !== true }]
        default:
          if (!IGNORED.has(u.type) && !unknownSeen.has(u.type)) {
            unknownSeen.add(u.type)
            opts.onUnknown?.(u.type)
          }
          return []
      }
    },
    noteApproval(id, call) {
      if (finished.has(id)) return []
      approved.set(id, call)
      const st = tools.get(id)
      return st && !st.started && st.call.type === 'edit' ? [start(st)] : []
    },
    noteDenied(id, message) {
      if (!finished.has(id)) denied.set(id, message)
    },
    flush: flushText,
    finish(result) {
      const out = flushText()
      const status = result?.status ?? 'error'
      for (const st of [...tools.values()]) {
        // 没画出来的(清单、方案、还没有内容的 edit)就不补一张失败的卡了。
        if (!st.started) tools.delete(st.id)
        else out.push(...done(st, status === 'finished' ? undefined : status === 'cancelled' ? '已停止。' : '这一轮出错中断了。'))
      }
      for (const s of [...subs.values()]) out.push(...closeSub(s, status === 'finished' ? 'completed' : status === 'cancelled' ? 'stopped' : 'failed'))
      approved.clear()
      denied.clear()
      const u = result?.usage
      out.push(...usage(u ? totalOf(u) : live.total, u?.reasoningTokens ?? live.thinking, true))
      live = { total: 0, thinking: 0 }
      if (status === 'cancelled') out.push({ kind: 'notice', runId, level: 'info', text: '已停止。' })
      return out
    },
    contextTokens: () => context
  }
}

/** `reasoningTokens` 是输出的一部分,不另加。 */
const totalOf = (u: CursorUsage): number => u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0)

const capText = (s: string, cap: number): string => (s.length > cap ? `${s.slice(0, cap)}\n…(过长已截断,共 ${s.length} 字符)` : s)
