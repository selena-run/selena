// ─────────────────────────────────────────────────────────────────────────────
// 执行节点侧的审批绑定:每种引擎的会话共用一份。NODE ONLY(零 electron)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 判定顺序在 approval-broker.ts。这里只定「在 VM 上」和本机不同的那几样:
//   · 宿主执行通道的跑 / 查 / 停在节点快放,卡在控制面弹(卡上要有宿主那边的 cwd 全路径,节点不知道那条路径;
//     在这儿再弹一次就是同一件事问两遍)。查读的是用户正看着的面板输出,停是收权。
//   · 节点没有外部集成(integrations/ 是 mac 的插件宿主)。
//   · 「本次运行始终允许」记在控制面(cardCarriesAllowKey),节点不记:会话重建(断线、重开、换账号)会一起丢,
//     而按钮上写的是「本次运行」= 这次开着 Selena。
//   · 不注入 audit:审计落在 mac 的 userData,节点够不着。
//   · 不注入 persistRules:allow-persist 由控制面写进设置,再经 set-perms 把新名单推回来。
//
// 引擎之间的差别只有两位:Claude 的 PreToolUse hook 已经跑过 gateToolCall、模式由 SDK 执行 ⇒ 都关;
// Codex(以后的 Cursor)没有那两层 ⇒ 都开。

import { findMcpServer } from '../../../shared/mcp'
import { createApprovalBroker, type ApprovalBroker, type BrokerIntercept } from '../../approval-broker'
import { editLandsClear } from '../../fs-core'
import { isProtectedPath, type GatePerms, type McpGate } from '../../permission-core'
import type { SessionHandlers, WireMcpServer } from '../driver'
import { HOST_CHECK_TOOL, HOST_EXEC_SERVER, HOST_EXEC_TOOL, HOST_STOP_TOOL } from './host-exec-tool'

const NODE_FAST_ALLOW: ReadonlySet<string> = new Set([HOST_EXEC_TOOL, HOST_CHECK_TOOL, HOST_STOP_TOOL])

/**
 * 这段会话的 MCP 信任门。认两类:自家的宿主执行 server(恒 office 档),和 wire 过来的用户服务器(档位跟着 mac 那边
 * `mcp.json` 走)。都不认的 → null → STRICT_GATE 的 fail-closed(陌生 `mcp__*` 一律最严档)。
 *
 * `defs` 是 getter:会话里新打开的服务器要当场认得出,快照会把它的每次调用都判成 ops 档。
 * `opsModeEnabled` 恒 false:运维模式那个全局开关没过 wire,ops 档的用户 MCP 在 VM 上直接拒(保守方向)。
 */
export function nodeMcpGate(hostExec: boolean, defs: () => Record<string, WireMcpServer>): McpGate {
  return {
    serverMeta: (server, tool) =>
      hostExec && server === HOST_EXEC_SERVER
        ? { name: '宿主执行通道', trustTier: 'office' }
        : findMcpServer(
            Object.entries(defs()).map(([id, d]) => ({ id, name: d.name, trustTier: d.trustTier })),
            server,
            tool
          ),
    opsModeEnabled: () => false
  }
}

export interface NodeBrokerOptions {
  cwd: string
  runId: string
  /** 见文件头:Claude 两个都是 false,没有 PreToolUse 闸 / permissionMode 的引擎两个都是 true。 */
  runGate: boolean
  simulateModes: boolean
  /** 每次调用现读(`set-perms` 改完立即生效)。 */
  getPerms: () => GatePerms
  gate: McpGate
  requestPermission: SessionHandlers['requestPermission']
  /** 会话的挂起提示 id。 */
  permId: () => string
  intercept?: BrokerIntercept
}

export function createNodeBroker(o: NodeBrokerOptions): ApprovalBroker {
  return createApprovalBroker(
    {
      cwd: o.cwd,
      runGate: o.runGate,
      simulateModes: o.simulateModes,
      extraFastAllow: NODE_FAST_ALLOW,
      integrationRead: false,
      cardCarriesAllowKey: true
    },
    {
      getPerms: o.getPerms,
      gate: o.gate,
      requestCard: (card, signal) => o.requestPermission({ runId: o.runId, requestId: o.permId(), ...card }, signal),
      ...(o.intercept ? { intercept: o.intercept } : {}),
      editLands: (path) => editLandsClear(path, o.cwd, isProtectedPath)
    }
  )
}
