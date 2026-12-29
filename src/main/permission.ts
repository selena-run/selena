// ─────────────────────────────────────────────────────────────────────────────
// Permission policy — the MAIN-PROCESS binder.  (M1 / A1)
// ─────────────────────────────────────────────────────────────────────────────
//
// The security LOGIC lives in ./permission-core (electron-free, reused verbatim by the
// headless colima VM node — see 设计文档 §H4). This file is the THIN mac
// binder: it wires the core's one injected dependency — the MCP trust-tier lookup — to
// Selena's real registry (./mcp, which loads electron), and re-exports everything so
// existing callers (agent.ts, agent-translate.ts, butler-permissions.ts, the tests) keep
// importing from './permission' unchanged.
//
// WHY split (2026-08-23, H4e): the VM node is PLAIN node, not electron; importing anything
// that reaches `electron` (as ./mcp does) breaks it. Rather than fork/duplicate the
// security-critical redline + describe code for the VM, the ONE registry lookup it couldn't
// share became a parameter (McpGate). The VM has no MCP tools, so it uses the core's
// fail-closed STRICT_GATE; mac binds the real registry here. One tested code path, two
// surfaces — the policy can never silently drift between them.

import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { getMcpServerMeta, opsModeEnabled } from './mcp'
import { integrationDescribeTool, integrationToolClass } from './integrations/registry'
import {
  describeToolCall as coreDescribeToolCall,
  gateToolCall as coreGateToolCall,
  permissionOptions as corePermissionOptions,
  type CanonToolCall,
  type GatePerms,
  type GateVerdict,
  type McpGate,
  type ToolDescription
} from './permission-core'

// Pure, MCP-independent helpers pass straight through to their callers.
export {
  parseMcpToolName,
  matchesToolRule,
  matchesAnyToolRule,
  isRedlineBash,
  shouldForceAsk,
  bashPersistRule,
  bashPersistRules,
  allowListCovers,
  denyListHits,
  mergeHooks
} from './permission-core'
export type { CanonToolCall, GatePerms, GateVerdict, McpGate, ToolDescription } from './permission-core'

/**
 * The real MCP trust-tier gate — Selena's registry (./mcp). This is the ONE dependency the
 * permission core takes as a parameter; everything else in the policy is pure. Exported so
 * the main chat's timeline translation (agent-translate, via `ctx.gate`) resolves MCP tool
 * cards through the SAME registry the permission cards use — one source of truth for "what
 * tier is this server". The VM node never imports this (no MCP tools → the core's STRICT_GATE).
 */
export const mcpGate: McpGate = {
  serverMeta: getMcpServerMeta,
  opsModeEnabled,
  toolClass: integrationToolClass,
  describeTool: integrationDescribeTool
}

/** {@link coreDescribeToolCall} bound to Selena's real MCP registry. */
export function describeToolCall(tool: string, input: Record<string, unknown>): ToolDescription {
  return coreDescribeToolCall(tool, input, mcpGate)
}

/** {@link coreGateToolCall} bound to Selena's real MCP registry —— 本机的非 Claude 引擎从审批回调里调它。 */
export function gateToolCall(call: CanonToolCall, cwd: string, perms: GatePerms): GateVerdict {
  return coreGateToolCall(call, cwd, perms, mcpGate)
}

/** {@link corePermissionOptions} bound to Selena's real MCP registry. */
export function permissionOptions(
  cwd: string,
  getPerms?: () => GatePerms
): Pick<Options, 'allowedTools' | 'hooks' | 'allowDangerouslySkipPermissions'> {
  return corePermissionOptions(cwd, getPerms, mcpGate)
}
