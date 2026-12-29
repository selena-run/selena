// ─────────────────────────────────────────────────────────────────────────────
// Codex 待办清单的留底:turnId → 那一轮最后一版清单 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// Codex 的 `turn/plan/updated` 只在当时发一次,thread/items/list 里没有(0.180.0 实测),重开历史就看不到清单了。
// 这里自己记。按 turnId 记、不带 threadId:分叉出来的线程沿用原来的 turnId,自动继承(同 codex-checkpoints.ts)。

import { readFileSync } from 'node:fs'
import type { TodoItem } from '../../shared/agent'
import { createWriter, type StoreWriter } from '../store-file'
import type { CodexPlans } from './codex/codex-store'

/** 最多留多少轮(按写入先后,留最新的)。 */
export const MAX_PLANS = 5000

const isTodo = (t: unknown): t is TodoItem =>
  !!t && typeof t === 'object' && typeof (t as TodoItem).content === 'string' && ['pending', 'in_progress', 'completed'].includes((t as TodoItem).status)

export function createCodexPlans(file: string): CodexPlans & { writer: StoreWriter } {
  let table: Map<string, TodoItem[]> | null = null
  const load = (): Map<string, TodoItem[]> => {
    if (table) return table
    table = new Map()
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { v?: number; turns?: Record<string, unknown> }
      if (raw?.v === 1 && raw.turns && typeof raw.turns === 'object') {
        for (const [k, v] of Object.entries(raw.turns)) if (Array.isArray(v) && v.every(isTodo)) table.set(k, v)
      }
    } catch {
      // 没有 / 坏了:从空表起。
    }
    return table
  }
  const writer = createWriter(
    () => file,
    () => ({ v: 1, turns: Object.fromEntries(load()) }),
    { pretty: false }
  )
  return {
    writer,
    note(turnId, todos) {
      const t = load()
      t.delete(turnId) // 重新插到末尾:裁的是最久没动过的
      t.set(turnId, todos)
      while (t.size > MAX_PLANS) t.delete(t.keys().next().value as string)
      writer.schedule()
    },
    of: (turnId) => load().get(turnId) ?? null
  }
}
