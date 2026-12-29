// 设全局默认的「引擎 + 账号」(设置页「引擎和账号」的写入口)—— MAIN PROCESS ONLY.
//
// 默认引擎就是默认节点的引擎(shared/engine-binding 的 defaultEngine),没有另存一份:两处各存一个
// 「默认」迟早对不上。所以这里写的是两样:默认节点(引擎变了才动)+ 那个引擎的全局默认账号。
// `accountOnly` = 只写后一样:每个引擎都有自己的默认账号,不是默认引擎的也得能改。

import { coerceEnginePick, type EnginePick } from '../shared/engine-binding'
import { ENGINES } from '../shared/engines'
import type { ModelConfig } from '../shared/model-config'
import { accountRecord } from './account-store'
import { defaultHarnessId, ensureLocalHarness, harnessRecord, listHarnessRecords, updateHarness } from './harness-store'
import { forgetHarnessRuntime } from './harness/registry'
import { getModelConfig, setModelConfig } from './model-config'

/** 渲染层给的一次选择,验过能用才放行;`error` 是能直接显示的话。项目那一层(project-engine.ts)共用。 */
export function checkedPick(raw: unknown): EnginePick | { error: string } {
  const pick = coerceEnginePick(raw)
  if (!pick) return { error: '没说选哪个引擎。' }
  const engine = ENGINES[pick.runtime]
  if (!engine.implemented) return { error: `${engine.label} 引擎还没接上,先选不了。` }
  if (pick.accountId) {
    const account = accountRecord(pick.accountId)
    if (!account) return { error: '这个账号不存在了(可能刚被删掉)。' }
    if (!engine.accountProtocols.includes(account.protocol)) return { error: `账号「${account.name}」${engine.label} 用不了。` }
  } else if (!engine.ownLogin) return { error: `${engine.label} 要选一个账号。` }
  return pick
}

export function setDefaultEngine(raw: unknown, accountOnly = false): { error?: string; config: ModelConfig } {
  const fail = (error: string): { error: string; config: ModelConfig } => ({ error, config: getModelConfig() })
  const pick = checkedPick(raw)
  if ('error' in pick) return fail(pick.error)
  const { runtime, accountId } = pick

  // 先存账号再切节点:账号写不进去(设置文件读不出来)时,默认引擎也别动。
  const cur = getModelConfig()
  const patch =
    runtime === 'claude-code' ? { accountId } : { engineAccounts: { ...cur.engineAccounts, [runtime]: accountId } }
  const config = setModelConfig(patch)
  const saved = runtime === 'claude-code' ? config.accountId : config.engineAccounts?.[runtime]
  if (saved !== accountId) return fail('设置文件读不出来,没存上。')

  if (!accountOnly) {
    // 本机总要有这个引擎的一台:秘书和后台小会话恒在本机跑,没有它的话默认引擎选了也不算数(见 defaultEngine)。
    const node = ensureLocalHarness(runtime)
    if (!node.ok) return fail(node.error)
    // 默认节点已经是这个引擎就不动它 —— 可能是 VM 上的一台,换个账号不该把新项目的落点搬回本机。
    if (harnessRecord(defaultHarnessId())?.runtime !== runtime) {
      const r = updateHarness(node.harness.id, { isDefault: true })
      if (!r.ok) return fail(r.error)
    }
  }
  // 常驻引擎进程钉着旧账号;启动方式没变的不会被杀(disposeCodexEngine 按指纹判)。
  // 只收本机的:远程那条的账号是每次开会话现算、跟着会话配置过去的,断它的连接只会白白中断正在跑的会话。
  if (runtime !== 'claude-code') {
    for (const h of listHarnessRecords()) {
      if (h.runtime === runtime && h.location !== 'remote') forgetHarnessRuntime(h.id)
    }
  }
  return { config: getModelConfig() }
}
