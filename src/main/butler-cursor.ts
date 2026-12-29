// ─────────────────────────────────────────────────────────────────────────────
// 秘书的 Cursor 会话装配 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 同 butler-codex.ts 里 Codex 那一段,差别在:
//   · 读文件、搜索、联网这几样 Cursor 从来不问,没法当场判:开会话时按那一刻的权限从模型手里拿走
//     (cursorButlerDisallowed)。之后再调「只看不动」这类档位,要新开一段秘书对话才管得到它们;
//     跑命令、改文件、MCP 工具照旧每次现判。
//   · 不读用户 / 项目的 Cursor 配置(同 Claude 那条的 settingSources: [])。
//   · 没有 reconnect_tools 的把手:引擎不告诉我们每台 MCP 连上没有。工具会说「去点新会话」。

import { app } from 'electron'
import { getPermissions } from './butler'
import { butlerBroker } from './butler-engine'
import { registerButlerMcpControl } from './butler-live'
import { decideButlerTool } from './butler-permissions'
import { buildButlerSystemAppend, butlerTurnText } from './butler-session'
import type { Harness } from '../shared/harness'
import { cursorEngine, cursorKeyOf, cursorRecord, cursorSlotModel } from './harness/cursor-local'
import { createCursorSession } from './harness/cursor/cursor-session'
import { cursorButlerDisallowed } from './harness/cursor/cursor-user-setup'
import type { AgentSession, SessionConfig, SessionHandlers } from './harness/driver'
import { butlerSessionMcp } from './harness/local-session-mcp'

export function createButlerCursorSession(harness: Harness, config: SessionConfig, handlers: SessionHandlers): AgentSession {
  const model = cursorSlotModel(harness, 'butler')
  const apiKey = cursorKeyOf(harness)
  const inner = createCursorSession({ ...config, ...(model ? { model } : {}) }, handlers, {
    ...(apiKey ? { apiKey } : {}),
    engine: cursorEngine(),
    broker: butlerBroker((tool, input) => decideButlerTool(tool, input, getPermissions())),
    record: cursorRecord,
    systemAppend: buildButlerSystemAppend({ work: config.cwd, home: app.getPath('home') }),
    mcp: butlerSessionMcp(config.cwd),
    disallowedTools: cursorButlerDisallowed((tool) => decideButlerTool(tool, {}, getPermissions()).allow),
    settings: { sources: [] }
  })
  // 上一段(可能是别的引擎)的把手不能留着给这一段用。
  registerButlerMcpControl(null)
  return {
    ...inner,
    send(prompt, images) {
      inner.send(butlerTurnText((prompt ?? '').trim()), images)
    }
  }
}
