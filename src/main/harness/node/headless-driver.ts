// ─────────────────────────────────────────────────────────────────────────────
// headless-driver —— colima 执行节点内的 driver:一个节点进程能跑几种引擎,这里按会话分发。
// 跑在执行节点(colima VM)内,纯 Node、零 electron。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是节点侧的 `HarnessDriver`:`createSession` 按 `config.runtime` 转给
//   · ./headless-query-driver —— Claude Code(agent.ts createSession 的去 electron 化兄弟);
//   · ./node-codex            —— Codex(codex/ 里那套会话 + 节点自己的注入);
//   · ./node-cursor           —— Cursor(同上,cursor/ 那套)。
// 接下一种引擎要登记的地方,漏了会话库以外的哪张 engine-tables.test.ts 都会红:
//   · 这里的 SESSIONS 加一行(会话怎么开);
//   · colima-manifest.ts 的 nodeCaps(界面显隐按它);
//   · engine-cli.ts 的 ENGINES 或 OWN(怎么找、怎么装、怎么登录)和 engine-account.ts(额度、模型单子);
//   · node-sessions.ts 挂上它的会话库(历史、续接、改名删除);
//   · 最后把 `shared/engines.ts` 里它的 `remote` 翻开,界面才会让人选。
//
// ⚠️ 为什么不能直接转调 agent.ts 的 createSession:agent.ts 顶上 `import { app } from 'electron'`
//    —— 在纯 Node 里 `require('electron')` 返回的是一个**路径字符串**,不是 app API。所以 VM 侧
//    必须用去 electron 化的 ./headless-query-driver。serve.ts 只认 driver.ts 的中立接口,零改动。

import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from '../driver'
import { engineLabel, isHarnessRuntime } from '../../../shared/engines'
import type { Harness, HarnessCaps, HarnessRuntime } from '../../../shared/harness'
import { COLIMA_HARNESS, COLIMA_NODE_CAPS } from './colima-manifest'
import { createHeadlessSession } from './headless-query-driver'
import { createNodeCodexSession } from './node-codex'
import { createNodeCursorSession, nodeCursorStore } from './node-cursor'
import { refreshClaudeLoginEnv } from './claude-login-env'
import { engineEnv } from './engine-env'
import { settleResume } from '../../resume-owner'

// harness 记录 + 能力矩阵已抽到纯数据叶子 ./colima-manifest(控制面 registry 也引用它,不必拉进本文件
// 的执行面 driver 链)。这里 re-export 保持既有 import 路径不变(entry / serve / 单测都从这里拿)。
export { COLIMA_HARNESS, COLIMA_NODE_CAPS }

type OpenSession = (config: SessionConfig, handlers: SessionHandlers) => AgentSession

const SESSIONS: Partial<Record<HarnessRuntime, OpenSession>> = {
  'claude-code': (config, handlers) => {
    refreshClaudeLoginEnv() // 人可能在节点起来之后才登录,见那边的文件头
    return createHeadlessSession(config, handlers)
  },
  codex: createNodeCodexSession,
  cursor: createNodeCursorSession
}

/** 这个节点跑得了哪些引擎。`/health` 报给控制面:版本旧的节点不报,控制面当它只会 Claude Code。 */
export const NODE_RUNTIMES: readonly HarnessRuntime[] = Object.keys(SESSIONS) as HarnessRuntime[]

/**
 * 造节点侧的无头 driver。建会话若抛(不认识的引擎、codex 没装),serve.ts 会 catch 成 `fatal` 发回控制面。
 */
export function createHeadlessDriver(harness: Harness = COLIMA_HARNESS): HarnessDriver {
  return {
    harness,
    capabilities: (): HarnessCaps => COLIMA_NODE_CAPS,
    createSession: (config: SessionConfig, handlers: SessionHandlers): AgentSession => {
      // 缺席 = 旧控制面,那时远程只有 Claude Code。
      const runtime = config.runtime ?? 'claude-code'
      const open = Object.hasOwn(SESSIONS, runtime) ? SESSIONS[runtime] : undefined
      if (!open) {
        throw new Error(`这台执行节点跑不了 ${isHarnessRuntime(runtime) ? engineLabel(runtime) : String(runtime)}。把 Selena 更新到最新版,再到「设置 → 连接 → 节点」点开这台节点重装一次节点程序。`)
      }
      nodeCursorStore() // 登记好,settleResume 才认得出哪些对话是 Cursor 聊的
      return open({ ...config, resume: settleResume(config, runtime, engineEnv(), handlers.onEvent) }, handlers)
    }
  }
}
