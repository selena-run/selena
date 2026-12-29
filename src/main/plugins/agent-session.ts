// 能力 `agent.session` 接到真会话的那一层:替插件开一段对话、往一段对话里发消息、问它此刻的情况。
// 谁能碰哪一段、长度、频率、正文前那句「不是用户说的」都在 bridge.ts,这里只管办事。
import { autoResumeList } from '../limit-resume'
import { effectiveAccount } from '../model-config'
import { harnessForProject } from '../projects'
import { harnessRecord, isRemoteHarness } from '../harness-store'
import { createRemoteTab, isTabClosing } from '../phone-tabs'
import { projectIdForTab, sendToChat } from '../phone-chat'
import { isRunBusy } from '../run-busy'
import { runModel } from '../run-model'
import { pluginModelDefault } from '../../shared/agent-choices'

export interface SessionOpenRequest {
  plugin: string
  projectId: string
  title: string
  text: string
  /** 聊天里显示的那句。 */
  shown: string
  agentModel?: 'opus'
}

export interface SessionInfo {
  projectId: string
  /** 此刻实际在用的模型。还没答过话 = 缺席。 */
  model?: string
  busy: boolean
}

export interface PluginSessionsHost {
  open(req: SessionOpenRequest): Promise<{ session: string }>
  /** 发不进去(对话关了、正等额度恢复)回 false。 */
  send(session: string, text: string, shown: string): Promise<boolean>
  info(session: string): SessionInfo | null
}

/** 新开的那段用哪个模型。别的引擎不认 Opus 这个名字,用它自己的默认。 */
function modelFor(req: SessionOpenRequest): string | undefined {
  const harnessId = harnessForProject(req.projectId)
  if ((harnessRecord(harnessId)?.runtime ?? 'claude-code') !== 'claude-code') return undefined
  const account = effectiveAccount({ projectId: req.projectId, harnessId })
  const picked = account?.pluginModels?.[req.plugin]
  if (picked) return picked
  if (req.agentModel !== 'opus') return undefined
  const model = account ? pluginModelDefault(account, 'opus') : 'opus'
  if (!model) throw new Error(`用不了 Opus:账号「${account?.name ?? ''}」的模型里没有 Opus`)
  return model
}

const alive = (session: string): string | null => (isTabClosing(session) ? null : (projectIdForTab(session) ?? null))

export const pluginSessions: PluginSessionsHost = {
  open: async (req) => {
    if (isRemoteHarness(harnessForProject(req.projectId))) throw new Error('这个项目的会话跑在远程机器上,用不了插件的工具')
    const model = modelFor(req)
    const tab = createRemoteTab(req.projectId, { title: req.title, pinTitle: true, activate: true, ...(model ? { model } : {}) })
    await sendToChat(tab.id, req.text, [], { shown: req.shown, ...(model ? { model } : {}) })
    return { session: tab.id }
  },
  send: async (session, text, shown) => {
    if (!alive(session)) return false
    // 正停着等额度恢复:这时插一句会把到点续跑作废,而且这一句自己也答不了。
    if (autoResumeList().some((r) => r.tabId === session)) return false
    await sendToChat(session, text, [], { shown })
    return true
  },
  info: (session) => {
    const projectId = alive(session)
    if (!projectId) return null
    const model = runModel(session)
    return { projectId, busy: isRunBusy(session), ...(model ? { model } : {}) }
  }
}
