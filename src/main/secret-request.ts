// request_secret 弹卡要值的那一段(值进保险箱、「记住」、审计)—— MAIN PROCESS ONLY。
// 本机的 Claude(agent.ts)、Codex(harness/codex-local.ts)、Cursor(harness/cursor-local.ts)共用:
// 几边只有「值怎么送进命令」不同。

import type { SecretRequester } from './butler-tools/secrets'
import type { SessionHandlers } from './harness/driver'
import { appendAudit } from './audit'
import { validSecretValue, type SecretVault } from './secret-vault'
import { takeRememberFlag } from './secret-vault-store'

export interface SecretRequestDeps {
  runId: string
  vault: SecretVault
  ask: NonNullable<SessionHandlers['requestAskpassPassword']>
  promptId: (kind: 'askpass') => string
  /** 会话结束就撤卡。 */
  signal: AbortSignal
}

export function secretRequester({ runId, vault, ask, promptId, signal }: SecretRequestDeps): SecretRequester {
  return async (name, purpose) => {
    const requestId = promptId('askpass')
    const raw = await ask({ runId, requestId, commandPreview: purpose, attempt: 1, maxAttempts: 1, kind: 'secret', secretName: name }, signal)
    const remember = takeRememberFlag(requestId)
    const value = raw === null ? null : validSecretValue(raw)
    const kept = value !== null && vault.put(runId, name, value, { remember })
    // §4.2 审计:只记名字和给没给,绝不记值。
    const note = value !== null && remember ? (kept ? '(已记住)' : '(记住失败:加密不可用)') : ''
    appendAudit({ runId, tool: 'mcp__selena__request_secret', danger: 'normal', decision: value === null ? 'askpass-cancelled' : 'askpass-success', title: `密钥 ${name}${note}` })
    return value === null ? 'cancelled' : 'provided'
  }
}
