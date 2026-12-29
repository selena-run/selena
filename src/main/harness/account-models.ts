// ─────────────────────────────────────────────────────────────────────────────
// 账号记录上写着的模型名 → 引擎用哪个、能选哪些(Codex 和 Cursor 共用)
// ─────────────────────────────────────────────────────────────────────────────
//
// R7:不许 import electron。

import type { ModelChoice } from '../../shared/agent'
import type { Account } from '../../shared/account'
import { ENGINES } from '../../shared/engines'
import type { HarnessRuntime } from '../../shared/harness'
import type { ModelSlot } from '../../shared/model-config'

/**
 * 这一格在这个账号上写明的模型。只认协议对得上的账号;没写 → undefined,由引擎自己的默认决定。
 * 待办排期没配就跟秘书(和 Claude 那边同一条规矩)。
 */
export function accountSlotModel(runtime: HarnessRuntime, account: Pick<Account, 'protocol' | 'models'> | undefined, slot: ModelSlot): string | undefined {
  if (!account || !ENGINES[runtime].accountProtocols.includes(account.protocol)) return undefined
  const m = account.models[slot]?.trim()
  if (m) return m
  if (slot === 'schedule') return account.models.butler?.trim() || undefined
  return undefined
}

/** 一份 key / 网关账号自己的模型单子:拉过目录就用目录,没拉过只有各格明写的那几个名字。官方登录 → null,问引擎。 */
export function accountModelChoices(runtime: HarnessRuntime, account: Pick<Account, 'protocol' | 'kind' | 'models' | 'modelCatalog'> | undefined): ModelChoice[] | null {
  if (!account || account.kind !== 'gateway' || !ENGINES[runtime].accountProtocols.includes(account.protocol)) return null
  const main = account.models.main?.trim()
  const head: ModelChoice = { id: '', name: '默认', desc: main ? `账号「对话」格钉的模型(${main})` : '这个账号没钉「对话」模型' }
  const catalog = account.modelCatalog?.items ?? []
  const ids = catalog.length > 0 ? catalog.map((m) => m.id) : Object.values(account.models).map((m) => m?.trim() ?? '')
  const desc = catalog.length > 0 ? (account.protocol === 'cursor' ? '这个账号能用的模型' : '网关模型目录') : '账号里钉的模型(设置页拉一次模型目录可以看到全部)'
  return [head, ...[...new Set(ids.filter(Boolean))].map((id) => ({ id, name: id, desc }))]
}
