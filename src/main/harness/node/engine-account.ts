// ─────────────────────────────────────────────────────────────────────────────
// 外部引擎**在这台机器上自己登录的那个账号**:额度、按天用量、能选的模型。NODE ONLY(零 electron)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 一种引擎一格。Claude Code 不在这儿:它的额度和模型由会话答。
// 网关 / API key 账号的事也不来问这里:目录和「没有套餐额度」控制面自己就知道。

import type { EngineUsageDay, ModelChoice } from '../../../shared/agent'
import type { EngineLogin, NodeEngineStatus } from '../../../shared/engine-detect'
import type { HarnessRuntime } from '../../../shared/harness'
import type { NodeEngineUsage } from '../../harness-fs'
import { codexModelChoices, codexModels } from '../codex/codex-models'
import { codexAccountUsage, codexUsageDays } from '../codex/codex-usage'
import { engineStatus } from './engine-cli'
import { nodeCodexOwnEngine, nodeCodexRunningOwnEngine, noteCodexLogin } from './node-codex'
import { nodeCursorModels, noteCursorLogin } from './node-cursor'

interface EngineAccount {
  /** 每次问到登录状态时喂进来(刚登上时要换掉没登录时起的进程)。 */
  noteLogin(state: EngineLogin['state']): void
  /** 引擎还没起过 → null,不为一颗用量条去起进程。 */
  usage(signal: AbortSignal): Promise<NodeEngineUsage | null>
  usageDays(signal: AbortSignal): Promise<EngineUsageDay[] | null>
  /** 会为此把引擎起起来。没装 / 问不到就抛,原因给人看。 */
  models(): Promise<ModelChoice[]>
}

const ACCOUNTS: Partial<Record<HarnessRuntime, EngineAccount>> = {
  codex: {
    noteLogin: noteCodexLogin,
    usage: async (signal) => {
      const engine = nodeCodexRunningOwnEngine()
      if (!engine) return null
      await engine.refreshRateLimits(signal)
      const at = engine.rateLimitsAt()
      return { usage: at ? codexAccountUsage(engine.rateLimits(), at) : null, at, vouchers: engine.resetVouchers() }
    },
    usageDays: async (signal) => {
      const engine = nodeCodexRunningOwnEngine()
      return engine ? codexUsageDays(await engine.request('account/usage/read', {}, signal)) : null
    },
    models: async () => {
      const engine = nodeCodexOwnEngine()
      if (!engine) throw new Error('这台 VM 上还没有装 codex。')
      return codexModelChoices(await codexModels(engine))
    }
  },
  // SDK 不给套餐额度,也没有按天用量。
  cursor: { noteLogin: noteCursorLogin, usage: async () => null, usageDays: async () => null, models: nodeCursorModels }
}

/** 没有自己账号这回事的引擎(Claude Code、不认识的)→ null。 */
export function engineAccount(runtime: string): EngineAccount | null {
  return Object.hasOwn(ACCOUNTS, runtime) ? (ACCOUNTS[runtime as HarnessRuntime] ?? null) : null
}

/** 装没装、登没登录;顺手把登录状态告诉引擎那边。不认识的引擎 → null。 */
export async function nodeEngineStatus(runtime: string): Promise<NodeEngineStatus | null> {
  const s = await engineStatus(runtime)
  if (s) engineAccount(runtime)?.noteLogin(s.login.state)
  return s
}
