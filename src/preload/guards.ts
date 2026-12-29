// Light sanity guards for payloads pushed FROM the main process. The main process is
// the sole trusted sender on these channels, so these discriminate the payload by its
// `kind`/shape before handing it to the page — not a security boundary (M1-BACKLOG B6).

import type { AgentEvent, AgentQuestion, PermissionRequest, SudoAskpassRequest } from '../shared/agent'
import { AGENT_EVENT_KINDS } from '../shared/agent'
import type { TaskEvent } from '../shared/tasks'
import { TASK_EVENT_KINDS } from '../shared/tasks'
import type { ButlerEvent } from '../shared/butler'
import { BUTLER_EVENT_KINDS } from '../shared/butler'

// 这份清单**曾经手抄在这里** —— 19 个字符串字面量,和 AgentEvent 联合之间只有一句
// "Keep in sync" 的注释拴着。2026-08-18 搬回了 shared/agent-events.ts,那边用
// `Record<AgentEvent['kind'], true>` 让 tsc 双向卡死穷尽性(理由全文见那儿)。
// 漏一个 kind 的代价是**静默丢事件**:认不出的事件在到达渲染层之前就被扔掉,没有报错、
// 没有日志,现场表现只是"这个新功能在界面上没反应"。同 TASK_/BUTLER_EVENT_KINDS 的做法。
const AGENT_EVENT_KIND_SET = new Set<string>(AGENT_EVENT_KINDS)

export function isAgentEvent(value: unknown): value is AgentEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { runId?: unknown }).runId === 'string' &&
    AGENT_EVENT_KIND_SET.has((value as { kind?: unknown }).kind as string)
  )
}

export function isPermissionRequest(value: unknown): value is PermissionRequest {
  const v = value as Partial<PermissionRequest> | null
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof v.requestId === 'string' &&
    typeof v.title === 'string' &&
    typeof v.summary === 'string'
  )
}

export function isAgentQuestion(value: unknown): value is AgentQuestion {
  const v = value as Partial<AgentQuestion> | null
  return typeof v === 'object' && v !== null && typeof v.requestId === 'string' && Array.isArray(v.questions)
}

export function isSudoAskpassRequest(value: unknown): value is SudoAskpassRequest {
  const v = value as Partial<SudoAskpassRequest> | null
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof v.requestId === 'string' &&
    typeof v.commandPreview === 'string' &&
    typeof v.attempt === 'number' &&
    typeof v.maxAttempts === 'number'
  )
}

const TASK_EVENT_KIND_SET = new Set<string>(TASK_EVENT_KINDS)

/** Discriminate a TaskEvent pushed on 'tasks:event' (main is the sole trusted sender). */
export function isTaskEvent(value: unknown): value is TaskEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    TASK_EVENT_KIND_SET.has((value as { kind?: unknown }).kind as string)
  )
}

const BUTLER_EVENT_KIND_SET = new Set<string>(BUTLER_EVENT_KINDS)

/** Discriminate a ButlerEvent pushed on 'butler:event' (main is the sole trusted sender). */
export function isButlerEvent(value: unknown): value is ButlerEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    BUTLER_EVENT_KIND_SET.has((value as { kind?: unknown }).kind as string)
  )
}
