// 用户自定义配置的 IPC(设计文档 §3.P3 定的范围,文件原名 p3-ipc.ts,P4-9
// 按域改名):自定义子代理 / 自定义 slash 命令 / 用户 hooks / 工具集白名单。四个业务逻辑
// 各自独立(user-agents.ts / user-commands.ts / user-hooks.ts / shared+main/tool-policy.ts),
// 这里只是把它们摆到 IPC 上,风格照抄 mcp-ipc.ts 里「用户自己的技能」那一段——slug/name/id
// 全部在业务层过白名单校验,这层不额外加工,写入类调用成功后原样返回业务层的结果。
//
// **没有 reloadAllSessionConsumers 那一步**:跟 mcpServers 的既有先例一样,这四类配置只在
// `query()` 建会话那一刻被读一次(agent.ts:791/796/803、ipc-context.ts 的 isRemote 分支),
// 没有热推给正在跑的会话的机制——改了要下一次开新会话才生效,driver.ts 里 `SessionConfig`
// 那几个新字段的文档已经写清楚这条,这里不重复造一个「重读」的假动作。

import { ipcMain } from 'electron'
import { listUserAgents, removeUserAgent, writeUserAgent, syncAgentsFromClaudeCode } from './user-agents'
import { listUserCommands, removeUserCommand, writeUserCommand, syncCommandsFromClaudeCode } from './user-commands'
import { listUserHooks, removeUserHook, writeUserHook, syncHooksFromClaudeCode } from './user-hooks'
import { getToolPolicy, setToolPolicy } from './tool-policy'
import { getAgentShell, probeAgentShell, setAgentShell } from './agent-shell'
import { CH } from '../shared/api/channels'

export function registerUserConfigHandlers(): void {
  // ── 自定义子代理(userData/agents.json)────────────────────────────────────
  ipcMain.handle(CH.agents.list, () => listUserAgents())
  ipcMain.handle(CH.agents.write, (_e, name: unknown, def: unknown) => writeUserAgent(name, def))
  ipcMain.handle(CH.agents.remove, (_e, name: unknown) => removeUserAgent(name))
  // 「从 Claude Code 同步」——同 mcp-ipc.ts 的 `mcp:sync-claude-code`,常态手动同步,不落一个
  // 需要判断"是不是升级第一次"的旗标,想什么时候点都行、可以点很多次(幂等,见各自的实现)。
  ipcMain.handle(CH.agents.syncClaudeCode, () => syncAgentsFromClaudeCode())

  // ── 自定义 slash 命令(userData/commands-plugin/commands/*.md)────────────────
  ipcMain.handle(CH.commands.list, () => listUserCommands())
  ipcMain.handle(CH.commands.write, (_e, slug: unknown, description: unknown, body: unknown) => writeUserCommand(slug, description, body))
  ipcMain.handle(CH.commands.remove, (_e, slug: unknown) => removeUserCommand(slug))
  ipcMain.handle(CH.commands.syncClaudeCode, () => syncCommandsFromClaudeCode())

  // ── 用户 hooks(userData/hooks.json)——结构性不能 deny,见 hook-shell.ts 文件头 ─────
  ipcMain.handle(CH.hooks.list, () => listUserHooks())
  ipcMain.handle(CH.hooks.write, (_e, id: unknown, event: unknown, matcher: unknown, command: unknown) =>
    writeUserHook(id, event, matcher, command)
  )
  ipcMain.handle(CH.hooks.remove, (_e, id: unknown) => removeUserHook(id))
  ipcMain.handle(CH.hooks.syncClaudeCode, () => syncHooksFromClaudeCode())

  // ── 工具集白名单(userData/tool-policy.json)────────────────────────────────
  // 没有同步按钮:真实 Claude Code 不持久这三个字段(`tools`/`disallowedTools`/`toolAliases`
  // 只是 `query()` 的 Options,不落在 `~/.claude/settings.json` 里)——没有东西可同步,加一颗
  // 按钮只会点了没反应,比不加更糟。
  ipcMain.handle(CH.toolPolicy.get, () => getToolPolicy())
  ipcMain.handle(CH.toolPolicy.set, (_e, raw: unknown) => setToolPolicy(raw))
  // ── agent 命令用的 shell(userData/agent-shell.json)─────────────────────────
  ipcMain.handle(CH.agentShell.get, () => getAgentShell())
  ipcMain.handle(CH.agentShell.set, (_e, raw: unknown) => setAgentShell(raw))
  ipcMain.handle(CH.agentShell.probe, (_e, raw: unknown) => probeAgentShell(raw))
}
