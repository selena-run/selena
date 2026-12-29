// 直接问引擎「这个账号有哪些模型」,不需要先有一段会话 —— MAIN PROCESS ONLY.
//
// 设置页的模型格和还没说过话的标签都从这里拿。Claude 没有这种问法(单子要活会话才答得出来,见 models-cache.ts)。
// 问到的不写进 models-cache:老手机包不带对话 id,读的是「最近写的那一份」,设置页点开看一眼不该把它换成另一个引擎的单子。

import type { ModelChoice } from '../shared/agent'
import { engineAccountId, localNodeOf, nodeWithAccount } from '../shared/engine-binding'
import { ENGINES } from '../shared/engines'
import type { Harness } from '../shared/harness'
import { listAccounts } from './account-store'
import { checkedPick } from './default-engine'
import { harnessRecord, listHarnessRecords } from './harness-store'
import { BACKGROUND_ENGINES } from './harness/background-engines'
import { getModelConfig } from './model-config'
import { harnessForProject } from './projects'

/** 引擎进程要现起(还可能要联网取目录),给足一点;再久就当问不到。 */
const ASK_TIMEOUT_MS = 20_000

/** `projectId` 给了而且那个项目在执行节点上 ⇒ 问那台机器上的引擎(它自己的登录和这台 mac 上的是两份)。 */
export async function engineModels(raw: unknown, projectId?: string): Promise<{ models: ModelChoice[] } | { error: string } | null> {
  const pick = checkedPick(raw)
  if ('error' in pick) return pick
  const { runtime } = pick
  const engine = BACKGROUND_ENGINES[runtime]
  if (!engine) return null
  const cfg = getModelConfig()
  const accounts = listAccounts()
  const accountId = engineAccountId(runtime, [pick.accountId ?? ''], cfg, accounts)
  const here = projectId ? harnessRecord(harnessForProject(projectId)) : undefined
  if (here?.location === 'remote' && here.runtime === runtime) return answer(async () => (await import('./harness/remote-engine')).remoteEngineModels(here, accountId))
  // 本机还没有这个引擎的节点也能问(只看一眼模型,不该顺手登记一台);id 和真登记时会用的一样,进程能接着用。
  const node: Harness = localNodeOf(runtime, listHarnessRecords()) ?? { id: `${runtime}-local`, name: ENGINES[runtime].label, runtime, location: 'local' }
  const harness = nodeWithAccount(node, accountId, cfg, accounts)
  return answer(() => engine.models(harness))
}

async function answer(ask: () => Promise<ModelChoice[]>): Promise<{ models: ModelChoice[] } | { error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`等了 ${ASK_TIMEOUT_MS / 1000} 秒没有回应`)), ASK_TIMEOUT_MS)
    })
    return { models: await Promise.race([ask(), late]) }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}
