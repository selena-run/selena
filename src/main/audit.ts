// ─────────────────────────────────────────────────────────────────────────────
// Audit log — MAIN PROCESS ONLY.  (§4.2)
// ─────────────────────────────────────────────────────────────────────────────
//
// Append-only JSONL of every permission decision (canUseTool + PreToolUse redline).
// Records the plain-language consequence sentence + classification — NEVER raw
// secrets, command text, or tool args. Especially important once MCP / ops actions
// are in play. Read-only playback via readAudit().

import { join } from 'path'
import { app } from 'electron'
import { appendBounded, tailLines } from './logfile'
import type { AuditEntry } from '../shared/agent'

// 审计是只增不减的,所以两头都得有界(设计文档 P0-3):
//  · 写:超过 4 MB 滚一代(≈ 数万条决定,足够回溯;总占用上限 8 MB)。刻意比 crash.log 的
//    8 MB 小 —— 这是常态流量而不是异常流量,而且旧的权限决定比旧的崩溃栈更没有回看价值。
//  · 读:原实现为了拿最后 200 行会 `readFileSync(整个文件).split('\n')`,是主进程同步 IO;
//    改走 tailLines 从尾巴按块反向读。
const AUDIT_MAX_BYTES = 4 * 1024 * 1024

function auditPath(): string {
  return join(app.getPath('userData'), 'audit.jsonl')
}

export function appendAudit(entry: Omit<AuditEntry, 'ts'>): void {
  // 刻意**不折叠**:同一条命令被批准两次就是两个事实,审计记录不能替用户合并。
  appendBounded(auditPath(), `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, {
    maxBytes: AUDIT_MAX_BYTES
  })
}

/** Most recent `limit` entries, newest first. */
export function readAudit(limit = 200): AuditEntry[] {
  const out: AuditEntry[] = []
  for (const l of tailLines(auditPath(), limit)) {
    try {
      out.push(JSON.parse(l) as AuditEntry)
    } catch {
      /* skip malformed line */
    }
  }
  return out.reverse()
}
