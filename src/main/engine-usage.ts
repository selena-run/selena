// 项目绑的引擎**自己的**额度(标题栏那颗用量条、用量面板里的按天)—— MAIN PROCESS ONLY.
//
// 不并进 Claude 那条(agent-ipc 的 readUsage):那条问遍所有会话挑最新的,混进别的引擎就成了「同一颗条上
// 两个账号的数轮流出现」。按项目问:项目在哪台机器上、用哪个账号,就问那一份。

import type { EngineUsageDay, EngineUsageReading } from '../shared/agent'
import type { Harness } from '../shared/harness'
import { nodeForProject, resolvedFor } from './model-config'
import { harnessForProject } from './projects'
import { swallow } from './swallow'

/** 问本机的引擎最多等多久(超时同 agent-ipc 问 Claude 那条)。远程的由节点那头掐。 */
const ASK_TIMEOUT_MS = 4_000

interface Ask<T> {
  local: (m: typeof import('./harness/codex-local'), h: Harness, signal: AbortSignal) => Promise<T | null>
  remote: (m: typeof import('./harness/remote-engine'), h: Harness, accountId: string) => Promise<T | null>
}

async function ask<T>(projectId: unknown, { local, remote }: Ask<T>): Promise<T | null> {
  if (typeof projectId !== 'string' || !projectId) return null
  const { getHarness } = await import('./harness/registry')
  const harness = getHarness(harnessForProject(projectId))
  if (!harness || harness.runtime === 'claude-code') return null
  const failed = swallow('usage:engine', null)
  if (harness.location === 'remote') {
    const { accountId } = resolvedFor({ harnessId: harness.id, projectId })
    return remote(await import('./harness/remote-engine'), harness, accountId).catch(failed)
  }
  if (harness.runtime !== 'codex') return null
  const mod = await import('./harness/codex-local')
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ASK_TIMEOUT_MS)
  try {
    return await local(mod, nodeForProject(harness, projectId), ac.signal).catch(failed)
  } finally {
    clearTimeout(timer)
  }
}

export const projectEngineUsage = (projectId: unknown): Promise<EngineUsageReading | null> =>
  ask(projectId, { local: (m, h, signal) => m.codexEngineUsage(h, signal), remote: (m, h, accountId) => m.remoteEngineUsage(h, accountId) })

export const projectEngineDailyUsage = (projectId: unknown): Promise<EngineUsageDay[] | null> =>
  ask(projectId, { local: (m, h, signal) => m.codexEngineDailyUsage(h, signal), remote: (m, h, accountId) => m.remoteEngineDailyUsage(h, accountId) })
