// ─────────────────────────────────────────────────────────────────────────────
// Codex 的 HarnessDriver(多引擎 P1b-3)
// ─────────────────────────────────────────────────────────────────────────────
//
// 无状态:会话状态在 createCodexSession 产出的 AgentSession 里,进程在 CodexEngine 里。
// 碰设置 / 审计 / 子进程的东西(Broker 的 deps、spawn)全由调用方注入 —— main 侧的绑定在
// `harness/codex-local.ts`,这里保持零 electron(R7),以后 P4 上 VM 只是换一份绑定。

import { randomBytes } from 'node:crypto'
import type { ApprovalBroker } from '../../approval-broker'
import type { SecretToolsCtx } from '../../butler-tools/secrets'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from '../driver'
import type { ModelChoice } from '../../../shared/agent'
import type { Harness, HarnessCaps } from '../../../shared/harness'
import type { SessionMcpOpener } from '../session-mcp'
import type { CodexEngine } from './codex-engine'
import { createCodexSession, type CodexSessionDeps } from './codex-session'
import type { CodexSessionSecrets } from './codex-secrets'
import type { CodexCheckpoints } from './codex-fork'
import type { CodexUserSetup } from './codex-user-setup'

/**
 * Codex 的能力矩阵(§4.8 的第一期目标值里,**已经接上的**那部分)。没接上的先写 false,
 * 接上一样翻一样 —— 界面按这张表降级,写成 true 却点了报错比不给按钮更坏。
 */
export const CODEX_CAPS: HarnessCaps = {
  resume: true,
  fork: true, // thread/fork(codex-fork.ts;切点落在回合边界上)
  rewind: true, // 只还原文件:每轮开头的工作区快照(codex-checkpoints.ts),对话不回退(要「当我没问过」走 ✎ 分叉)
  setModel: true,
  setEffort: true,
  setMode: true,
  thinking: true,
  perToolApproval: true,
  images: true, // 12-22 经 litellm 实测:data URL 的 image 输入视觉模型分得清红 / 蓝,纯文本模型答「无法确定」
  // usage 说的是 Claude 账号的套餐窗口,Codex 没有;它自己的额度走 engineUsage(agent:engine-usage)。
  usage: false,
  engineUsage: true,
  supportedModels: true,
  sideQuestion: true,
  stopTask: true,
  // 本机跑:项目目录就在这台机器上,五个面板照常。
  fileRead: true,
  fileWrite: true,
  vcs: true,
  terminal: true,
  run: true,
  preview: true,
  skills: false, // Codex 有自己的 skills 格式,第一期不接(§4.8)
  hostExec: false,
  // 数的是用户在 mcp.json 里自配的(见 HarnessCaps.mcpUsable)。12-23 B6 起自配的也经 bridge 挂
  // (Selena 当 client 连上游,mcp-upstream.ts),实际数由 deps.mcpUsable 现算;这里是没注入时的底。
  mcpUsable: 0
}

export type CodexPromptId = (kind: 'perm' | 'ask' | 'askpass') => string

/** request_secret 的入口;`signal` = 会话的工具收掉了(卡还挂着就撤)。 */
export type SecretToolsOf = (signal: AbortSignal) => SecretToolsCtx

export interface CodexDriverDeps {
  /** 这段会话用的引擎(进程级共享,§4.2:一种账号一个进程;项目可以另钉账号,所以按会话取)。 */
  engine: (config: SessionConfig) => CodexEngine
  /**
   * 一段会话一个 Broker(全放行开关是会话级状态)。`promptId` 和会话共用一份,卡片 / 提问的
   * requestId 在同一段会话里不重号。
   */
  brokerFor: (config: SessionConfig, handlers: SessionHandlers, promptId: CodexPromptId) => ApprovalBroker
  /** Selena 的系统提示(§4.8,thread/start 的 developerInstructions)。`secrets` = 这段会话接了密钥。缺席 = 不带。 */
  developerInstructions?: (config: SessionConfig, secrets: boolean) => string | undefined
  /** Selena 的 MCP 工具(P3,McpHttpBridge)。`secretTools` 给了就挂 request_secret。缺席 = 不挂。 */
  mcp?: (config: SessionConfig, secretTools?: SecretToolsOf) => SessionMcpOpener
  /** 密钥注入 / 遮挡 + 本机 sudo(B7,codex-secrets.ts)。缺席或回 undefined = 不接,工具和说明也都不给。 */
  secrets?: (config: SessionConfig, handlers: SessionHandlers, promptId: CodexPromptId) => { session: CodexSessionSecrets; tools?: SecretToolsOf } | undefined
  /** 用户自配的 MCP 有几台挂得上(同 Claude 驱动的 `listServers().length`)。缺席 = 0。 */
  mcpUsable?: () => number
  /** 会话开出 thread 时(CodexStore.noteThread)。 */
  onThread?: (id: string, cwd: string, path: string | null) => void
  /** 账号说了算的模型单子(网关账号)。每次问都现算:设置页刷新目录后不用重开会话。 */
  models?: (config: SessionConfig) => ModelChoice[] | null
  /** 回退点表(每轮开头的工作区快照)。缺席 = 不拍。 */
  checkpoints?: CodexCheckpoints
  /** 账号的服务地址(网关账号才有)。 */
  baseUrl?: (config: SessionConfig) => string | undefined
  compactTiming?: CodexSessionDeps['compactTiming']
  /** 用户在设置里配的子代理 / 工具开关 / 整理窗口 / shell。开会话时取一次(改了下一段新对话才生效,同 Claude)。 */
  userSetup?: (config: SessionConfig) => CodexUserSetup
  /** 用户自定义的斜杠命令 / hook,同上。 */
  commands?: (config: SessionConfig) => CodexSessionDeps['commands']
  userHooks?: (config: SessionConfig) => CodexSessionDeps['userHooks']
  plans?: CodexSessionDeps['plans']
}

export class CodexDriver implements HarnessDriver {
  constructor(
    readonly harness: Harness,
    private readonly deps: CodexDriverDeps
  ) {}

  capabilities(): HarnessCaps {
    return { ...CODEX_CAPS, mcpUsable: this.deps.mcpUsable?.() ?? CODEX_CAPS.mcpUsable }
  }

  createSession(config: SessionConfig, handlers: SessionHandlers): AgentSession {
    const { models, baseUrl } = this.deps
    // 同 agent.ts 的 promptId:可读前缀方便排查,随机尾巴是纵深(pending 的 owner 校验才是真闸)。
    let seq = 0
    const promptId: CodexPromptId = (kind) => `${config.runId}:${kind}:${++seq}:${randomBytes(9).toString('base64url')}`
    const secrets = this.deps.secrets?.(config, handlers, promptId)
    const setup = this.deps.userSetup?.(config)
    const developerInstructions = [this.deps.developerInstructions?.(config, secrets !== undefined), setup?.instructions].filter(Boolean).join('\n\n')
    const commands = this.deps.commands?.(config)
    const userHooks = this.deps.userHooks?.(config)
    return createCodexSession(config, handlers, {
      engine: this.deps.engine(config),
      broker: this.deps.brokerFor(config, handlers, promptId),
      promptId,
      ...(developerInstructions ? { developerInstructions } : {}),
      ...(this.deps.mcp ? { mcp: this.deps.mcp(config, secrets?.tools) } : {}),
      ...(secrets ? { secrets: secrets.session } : {}),
      ...(this.deps.onThread ? { onThread: this.deps.onThread } : {}),
      ...(models ? { models: () => models(config) } : {}),
      ...(this.deps.checkpoints ? { checkpoints: this.deps.checkpoints } : {}),
      ...(baseUrl ? { baseUrl: () => baseUrl(config) } : {}),
      ...(setup ? { threadConfig: setup.config, ...(setup.noAsk ? { noAsk: true } : {}) } : {}),
      ...(commands?.length ? { commands } : {}),
      ...(userHooks ? { userHooks } : {}),
      ...(this.deps.plans ? { plans: this.deps.plans } : {}),
      ...(this.deps.compactTiming ? { compactTiming: this.deps.compactTiming } : {})
    })
  }
}
