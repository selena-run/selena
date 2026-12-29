// Bridge contract fragment: the `mcp` namespace of window.api. See ./index.ts.

import type { Capabilities, McpFlags, McpSecretsStatus, McpServerInput, McpServerView, McpSyncResult } from '../mcp'

/**
 * MCP servers (§4.1). The main process owns the config + encrypted secrets; the
 * renderer only sees McpServerView (which secret NAMES are set, never values).
 */
export interface McpApi {
  list: () => Promise<McpServerView[]>
  add: (input: McpServerInput) => Promise<McpServerView[]>
  update: (id: string, input: McpServerInput) => Promise<McpServerView[]>
  remove: (id: string) => Promise<McpServerView[]>
  toggle: (id: string, enabled: boolean) => Promise<McpServerView[]>
  /** Store/clear an encrypted secret value. Resolves false if secure storage is unavailable. */
  setSecret: (id: string, name: string, value: string) => Promise<boolean>
  secretsStatus: () => Promise<McpSecretsStatus>
  /** Global MCP flags (ops mode / skills). */
  getFlags: () => Promise<McpFlags>
  setFlags: (flags: Partial<McpFlags>) => Promise<McpFlags>
  /**
   * 会话里**可能**被加载的全部技能名 + 说明(main/mcp.ts `listAllSkillNames()` 原样透出)——
   * 项目工具条那颗药丸(project-engine.tsx)拿它当"这个项目默认启用哪些技能"的候选列表。
   * 和真正建会话时用的是同一个函数,不会出现"药丸列的和真正生效的不是一回事"这种分叉。
   */
  listSkillNames: () => Promise<Array<{ name: string; description: string }>>
  /**
   * §10 第 11 条:常态的「从 Claude Code 同步」按钮——把 `~/.claude.json` 里当下配的 MCP
   * 服务器同步进 mcp.json(已经同步过的按 id 跳过)。不是升级时的一次性迁移,用户可以随时
   * 点、点多少次都行。返回值里直接带最新的 `servers` 列表,不用再单独调一次 `list()`。
   */
  syncClaudeCode: () => Promise<McpSyncResult>
  /** Read-only snapshot of what Selena's agent can actually use (probed from the SDK).
   *  `force` re-probes instead of returning the cached snapshot. */
  capabilities: (force?: boolean) => Promise<Capabilities>
}
