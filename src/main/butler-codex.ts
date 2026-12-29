// ─────────────────────────────────────────────────────────────────────────────
// 秘书的 Codex 会话装配(多引擎 §4.9)—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 选哪台引擎的规则在 butler-engine.ts;这里把它接到真东西上,并给 Codex 那条装出一段 AgentSession:
//   · 会话本体就是项目里用的 createCodexSession(同一台 app-server 进程,codexEngineFor 缓存)。
//   · 判定:butlerBroker(decideButlerTool)—— 没有弹卡(SessionHandlers.requestPermission 永远不会被调到)。
//     实测(0.179,12-23):approvalPolicy untrusted 下 cat 也来要批(CX13),沙箱外的命令批过之后会再来要一次
//     提权批,apply_patch 不论写在哪都走 fileChange 审批 —— 所以每一笔写都经过 decideButlerTool,
//     沿用项目会话那档 workspace-write(cwd = userData)不会把「全权」档的她锁在 userData 里。
//   · 系统提示:buildButlerSystemAppend(人设、名字、工具说明、权限说明、记忆、规矩)→ developerInstructions。
//   · 工具:butlerSessionMcp(进程内的 `selena` + 作者标了 butler 的集成 + 用户自配的,经 McpHttpBridge)。
//   · reconnect_tools 的控制通道(12-23 B10):codexButlerMcpControl —— 状态来自 Codex 的启动通知,
//     重连走 `config/mcpServer/reload`;开对话时没挂上的那台补不进来(Codex 的工具表开 thread 时就定了),
//     如实报「要新开一段秘书对话」。
//   · 模型:账号的「秘书」槽位(codexSlotModel);没配就交给 Codex 自己的默认。
//   · 每一句前面盖 butlerTurnText 的前缀(此刻 / 计时 / 面板),同 Claude 那条。
//
// Codex 这条**没有**的(Claude 那条有):PreCompact 钩子(压缩时保住「没做完的事」那份清单)、技能、
// 对话中途新加的 MCP(见上)。

import { app } from 'electron'
import type { Harness, HarnessRuntime } from '../shared/harness'
import { getPermissions } from './butler'
import { decideButlerTool } from './butler-permissions'
import { buildButlerSystemAppend, butlerTurnText } from './butler-session'
import { butlerBroker, pickButlerEngine, type ButlerEngine } from './butler-engine'
import { createButlerCursorSession } from './butler-cursor'
import { registerButlerMcpControl, type ButlerMcpControl } from './butler-live'
import { backgroundTargetFor } from './model-config'
import { BACKGROUND_ENGINES, threadOwner } from './harness/background-engines'
import { codexEngineFor, codexOneShotModel, noteCodexThread } from './harness/codex-local'
import { createCodexSession, type CodexMcpControl } from './harness/codex/codex-session'
import { butlerSessionMcp, butlerWantedUserMcp } from './harness/local-session-mcp'
import type { AgentSession, SessionConfig, SessionHandlers } from './harness/driver'

/** 现在该用哪台(resume 给了 = 接那一段)。 */
export function butlerEngineNow(resume?: string): ButlerEngine {
  return pickButlerEngine(resume, {
    target: () => backgroundTargetFor('butler'),
    owner: threadOwner,
    threadHarness: (runtime) => BACKGROUND_ENGINES[runtime]?.threadHarness()
  })
}

/**
 * 秘书会话在各引擎上怎么建。`null` = Claude(createButlerSession 自己的默认)或还没接通的引擎;
 * 和 BACKGROUND_ENGINES 一样由测试钉住「接通了就不许是 null」。
 */
export const BUTLER_SESSIONS: Readonly<Record<HarnessRuntime, ((harness: Harness, config: SessionConfig, handlers: SessionHandlers) => AgentSession) | null>> = {
  'claude-code': null,
  deepseek: null,
  codex: (harness, config, handlers) => createButlerCodexSession(harness, config, handlers),
  cursor: (harness, config, handlers) => createButlerCursorSession(harness, config, handlers)
}

/** createButlerSession 的 `build`:Claude 那条回 undefined(用它自己的默认)。 */
export function butlerSessionBuilder({ runtime, harness }: ButlerEngine): ((config: SessionConfig, handlers: SessionHandlers) => AgentSession) | undefined {
  const build = BUTLER_SESSIONS[runtime]
  return build && harness ? (config, handlers) => build(harness, config, handlers) : undefined
}

function createButlerCodexSession(harness: Harness, config: SessionConfig, handlers: SessionHandlers): AgentSession {
  const model = codexOneShotModel(harness, 'butler')
  const inner = createCodexSession({ ...config, ...(model ? { model } : {}) }, handlers, {
    engine: codexEngineFor(harness),
    broker: butlerBroker((tool, input) => decideButlerTool(tool, input, getPermissions())),
    developerInstructions: buildButlerSystemAppend({ work: config.cwd, home: app.getPath('home') }),
    mcp: butlerSessionMcp(config.cwd),
    onThread: noteCodexThread
  })
  const control = codexButlerMcpControl(inner.mcpControl, butlerWantedUserMcp)
  registerButlerMcpControl(control)
  return {
    ...inner,
    send(prompt, images) {
      inner.send(butlerTurnText((prompt ?? '').trim()), images)
    },
    end() {
      // 带上自己那份:旧会话的 end() 晚到不许清掉新会话的把手(butler-live.ts)。
      registerButlerMcpControl(null, control)
      inner.end()
    }
  }
}

/** Codex 报的启动状态 → reconnect_tools 认的那套词(它只认 `connected` 是好的)。 */
function liveStatus(s: string): string {
  if (s === 'ready') return 'connected'
  if (s === 'starting' || s === 'unknown') return 'pending'
  return s
}

/** reconnect_tools 的把手(Codex 版)。`wanted`:秘书此刻该有的用户自配 server。导出给测试。 */
export function codexButlerMcpControl(ctrl: CodexMcpControl, wanted: () => string[]): ButlerMcpControl {
  return {
    // toolCount 不报:Codex 不把每台的工具数告诉客户端(undefined ≠ 0,工具那边显示「?」)。
    status: async () => ctrl.status().map((s) => ({ id: s.key, label: s.label, status: liveStatus(s.status), ...(s.error ? { error: s.error } : {}) })),
    reconnect: (id) => ctrl.reload([id]),
    async addMissing() {
      const mounted = new Set(ctrl.status().map((s) => s.key))
      const errors: Record<string, string> = {}
      for (const id of wanted()) {
        if (!mounted.has(id)) errors[id] = '这段助理对话开始时它还没打开 —— Codex 的工具表在对话开始时就定了,要新开一段助理对话才挂得上。'
      }
      return { added: [], removed: [], errors }
    }
  }
}
