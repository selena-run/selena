// P3(设计文档 §3.P3)——四个独立的小配置面:自定义子代理、自定义 slash
// 命令、用户 hooks、工具集白名单。四个业务上互不相干,揉在一个文件里只是因为它们都够小、
// 都没有单独开一整个领域文件夹的分量(参照 system.ts 里 Skills/Audit/Auth 挤一个文件的先例)。
//
// 共同点:改了都不会热推给正在跑的会话——`main/agent.ts` 只在 `query()` 建会话那一刻读一次
// (`userAgentsForOptions()`/`userHooksForOptions()`/`toolPolicyForOptions()`),跟 mcpServers
// 的既有语义一致,要下一次开新会话才生效。这里不假装有一个"立刻生效"的按钮。

import type { ToolPolicy } from '../tool-policy'
import type { AgentShellProbe, AgentShellState } from '../agent-shell'

/**
 * 自定义子代理(userData/agents.json)——对应 SDK `Options.agents`
 * (`Record<string, AgentDefinition>`)。`name` 走跟技能同一套 slug 校验(main/user-agents.ts)。
 */
export interface AgentsApi {
  list: () => Promise<UserAgentView[]>
  /** 新建或改写(同名覆盖)。`description`/`prompt` 缺一个整条拒。 */
  write: (name: string, def: UserAgentDef) => Promise<{ ok: boolean; reason?: string }>
  remove: (name: string) => Promise<{ ok: boolean }>
  /** 读 `~/.claude/agents/*.md`,把本机还没有同名记录的子代理拉进来。同名跳过,幂等,可多点。 */
  syncClaudeCode: () => Promise<{ added: string[]; alreadyPresent: string[] }>
}

export interface UserAgentDef {
  description: string
  prompt: string
  model?: string
  tools?: string[]
  disallowedTools?: string[]
}
export interface UserAgentView extends UserAgentDef {
  name: string
}

/**
 * 自定义 slash 命令(userData/commands-plugin/commands/*.md)。跟 `SkillsApi` 同一套
 * slug/frontmatter 规则(main/user-commands.ts 复用了 learned-skills.ts 的文件格式)。
 */
export interface CommandsApi {
  list: () => Promise<UserCommandView[]>
  write: (slug: string, description: string, body: string) => Promise<{ ok: boolean; reason?: string }>
  remove: (slug: string) => Promise<{ ok: boolean }>
  /** 读 `~/.claude/commands/*.md`,把本机还没有同名 slug 的命令拉进来。同名跳过,幂等。 */
  syncClaudeCode: () => Promise<{ added: string[]; alreadyPresent: string[] }>
}
export interface UserCommandView {
  slug: string
  description: string
  body: string
}

/**
 * 用户 hooks(userData/hooks.json)。⚠️ 结构性地不能拒绝任何工具调用——不管这里配的 shell
 * 命令 stdout 打印了什么,main/hook-shell.ts 的 `makeUserHookCallback` 恒返回
 * `{ continue: true, systemMessage? }`,真正的拒绝权只在 Selena 自己的权限管道
 * (设计文档 §6 决定 3)。UI 上该把这条边界说清楚,别让用户以为能拿它当拦截器用。
 */
export interface HooksApi {
  list: () => Promise<UserHookView[]>
  /** `id` 为空串/undefined = 新建;非空且命中已有条目 = 改写那一条。 */
  write: (id: string | undefined, event: string, matcher: string | undefined, command: string) => Promise<{ ok: boolean; reason?: string }>
  remove: (id: string) => Promise<{ ok: boolean }>
  /** 读 `~/.claude/settings.json` 的 `hooks`,拍平后按 event+matcher+command 去重加进来。 */
  syncClaudeCode: () => Promise<{ added: number; alreadyPresent: number }>
}
export interface UserHookView {
  id: string
  event: string
  matcher?: string
  command: string
}

/**
 * 工具集白名单——对应 SDK `Options.tools`/`disallowedTools`/`toolAliases` 三个独立字段
 * (shared/tool-policy.ts 的 `coerceToolPolicy` 兜底坏形状)。全部缺席 = SDK 默认行为
 * (`claude_code` 预设全量工具),跟这个功能上线前逐字节一致。
 */
export interface ToolPolicyApi {
  get: () => Promise<ToolPolicy>
  set: (policy: ToolPolicy) => Promise<ToolPolicy>
}

/**
 * agent 命令用的 shell(设置→扩展,userData/agent-shell.json)。留空 = 不注入、不改 argv。
 * `set` 回的是解析后的状态(配错了 `problem` 非空);`probe` 对**未保存**的值跑 `--version`。
 */
export interface AgentShellApi {
  get: () => Promise<AgentShellState>
  set: (path: string) => Promise<AgentShellState>
  probe: (path: string) => Promise<AgentShellProbe>
}
