// ─────────────────────────────────────────────────────────────────────────────
// 工具集白名单的落盘(userData/tool-policy.json)——设计文档 §3.P3(第 8 项)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 类型 + 坏形状兜底都在 `shared/tool-policy.ts`(driver 边界两侧共用);这个文件只管"落盘在
// mac 上的哪个文件"这一件事,和 mcp.ts 的 `getFlags()`/`setFlags()` 同一个结构。

import { readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { createWriter } from './store-file'
import { coerceToolPolicy, type ToolPolicy } from '../shared/tool-policy'

function policyPath(): string {
  return join(app.getPath('userData'), 'tool-policy.json')
}

// P4-2:接 createWriter 需要一层持久内存缓存(同 slot-bindings.ts)——原来 getToolPolicy()
// 每次现读盘,若不补缓存,`setToolPolicy` 之后去抖窗口内的 `getToolPolicy()` 会读到旧文件
// (agent.ts 起会话时正好现读现用,是真会碰到的时序,不是只在测试里存在的假设)。
let cache: ToolPolicy | null = null
const writer = createWriter(policyPath, () => cache ?? {}, { pretty: false })

export function getToolPolicy(): ToolPolicy {
  if (cache) return cache
  try {
    cache = coerceToolPolicy(JSON.parse(readFileSync(policyPath(), 'utf8')))
  } catch {
    cache = {}
  }
  return cache
}

export function setToolPolicy(raw: unknown): ToolPolicy {
  const next = coerceToolPolicy(raw)
  cache = next
  writer.schedule()
  return next
}

/** 测试用:丢掉内存缓存,下次 `getToolPolicy()` 重新读盘。 */
export function __resetToolPolicyForTest(): void {
  cache = null
}

/** 会话该传的那三个 `Options` 字段——`coerceToolPolicy` 已经把空值都归一成 `undefined`。 */
export function toolPolicyForOptions(): ToolPolicy {
  return getToolPolicy()
}
