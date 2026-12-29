// ─────────────────────────────────────────────────────────────────────────────
// ACP(Agent Client Protocol)里 Selena 用到的那部分类型(多引擎 P2-1)
// ─────────────────────────────────────────────────────────────────────────────
//
// 照抄自 `@agentclientprotocol/sdk` 2.15.0 的 `dist/v1/schema/types.gen.d.ts`(protocolVersion 1),
// 只收 initialize / session/new|load|prompt|cancel|set_mode|set_config_option / session/update /
// session/request_permission 这几条路上的字段。**刻意不把 SDK 加进依赖**:它的 ClientSideConnection
// 自带一套进程 / 收发 / 错误处理,和 EngineConnection(崩溃重启、空闲回收、acquire 票)重复;
// 只为类型拉一个包又会让 package.json / lockfile 跟着漂。升级时对着新版 types.gen.d.ts 改这里。
//
// 字段一律按「对面可能不给」写成可选 —— 不同 agent(codex-acp、Cursor、Gemini…)实现的子集不同,
// 翻译层见到缺的就按缺省处理(R3)。
//
// 纯类型文件(R7 边界测试也守着它)。

export const ACP_PROTOCOL_VERSION = 1

export type AcpMeta = Record<string, unknown> | null

export interface AcpAuthMethod {
  id: string
  name?: string
  description?: string | null
  _meta?: AcpMeta
}

export interface AcpInitializeResponse {
  protocolVersion?: number
  agentInfo?: { name?: string; title?: string | null; version?: string } | null
  agentCapabilities?: {
    loadSession?: boolean
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean }
    mcpCapabilities?: { http?: boolean; sse?: boolean }
    sessionCapabilities?: Record<string, unknown>
    _meta?: AcpMeta
  }
  authMethods?: AcpAuthMethod[]
  _meta?: AcpMeta
}

export interface AcpSessionMode {
  id: string
  name?: string
  description?: string | null
}

export interface AcpSessionModeState {
  currentModeId: string
  availableModes: AcpSessionMode[]
}

export interface AcpConfigSelectOption {
  value: string
  name?: string
  description?: string | null
}

/** `session/new` 回包里的 configOptions。`select` 是目前唯一的类型;选项也可能分组(groups)。 */
export interface AcpConfigOption {
  id: string
  name?: string
  description?: string | null
  /** 'model' | 'mode' | 'thought_level' | 其它(codex-acp 有 'collaboration_mode')。 */
  category?: string | null
  type?: string
  currentValue?: string
  options?: Array<AcpConfigSelectOption | { group?: string; name?: string; options?: AcpConfigSelectOption[] }>
}

/** 不稳定接口(unstable_setSessionModel 那一族);codex-acp 仍在给。 */
export interface AcpModelInfo {
  modelId: string
  name?: string
  description?: string | null
}

export interface AcpSessionModelState {
  currentModelId?: string
  availableModels?: AcpModelInfo[]
}

export interface AcpNewSessionResponse {
  sessionId: string
  modes?: AcpSessionModeState | null
  configOptions?: AcpConfigOption[] | null
  models?: AcpSessionModelState | null
}

/** `session/load` 的回包没有 sessionId(就是请求里那个)。 */
export type AcpLoadSessionResponse = Omit<AcpNewSessionResponse, 'sessionId'>

export type AcpContentBlock =
  | { type: 'text'; text: string; _meta?: AcpMeta }
  | { type: 'image'; data: string; mimeType: string; uri?: string | null }
  | { type: 'resource_link'; uri: string; name?: string }
  | { type: 'resource'; resource: { uri: string; text?: string; blob?: string; mimeType?: string | null } }
  | { type: string; [k: string]: unknown }

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'

export interface AcpUsage {
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  thoughtTokens?: number | null
  cachedReadTokens?: number | null
  cachedWriteTokens?: number | null
}

export interface AcpPromptResponse {
  stopReason: AcpStopReason | string
  usage?: AcpUsage | null
  _meta?: AcpMeta
}

export type AcpToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other'
export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

export type AcpToolCallContent =
  | { type: 'content'; content: AcpContentBlock }
  | { type: 'diff'; path: string; oldText?: string | null; newText: string; _meta?: AcpMeta }
  | { type: 'terminal'; terminalId: string }

export interface AcpToolCallLocation {
  path: string
  line?: number | null
}

/** tool_call(全量)和 tool_call_update(增量)共用:除 toolCallId 外都可选,update 只带变了的。 */
export interface AcpToolCall {
  toolCallId: string
  title?: string | null
  /** 不在 v1 schema 里,codex-acp 给(`exec_command` 之类),留着进 rawLog。 */
  name?: string
  kind?: AcpToolKind | string | null
  status?: AcpToolCallStatus | string | null
  content?: AcpToolCallContent[] | null
  locations?: AcpToolCallLocation[] | null
  rawInput?: unknown
  rawOutput?: unknown
  _meta?: AcpMeta
}

export interface AcpPlanEntry {
  content: string
  priority?: 'high' | 'medium' | 'low' | string
  status?: 'pending' | 'in_progress' | 'completed' | string
}

export type AcpSessionUpdate =
  | ({ sessionUpdate: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk'; content: AcpContentBlock; messageId?: string | null })
  | ({ sessionUpdate: 'tool_call' } & AcpToolCall)
  | ({ sessionUpdate: 'tool_call_update' } & AcpToolCall)
  | { sessionUpdate: 'plan'; entries: AcpPlanEntry[] }
  | { sessionUpdate: 'available_commands_update'; availableCommands?: unknown[] }
  | { sessionUpdate: 'current_mode_update'; currentModeId: string }
  | { sessionUpdate: 'config_option_update'; configOptions: AcpConfigOption[] }
  | { sessionUpdate: 'session_info_update'; title?: string | null; updatedAt?: string | null; _meta?: AcpMeta }
  | { sessionUpdate: 'usage_update'; used: number; size: number; cost?: { amount: number; currency: string } | null }

export interface AcpSessionNotification {
  sessionId: string
  update: AcpSessionUpdate | { sessionUpdate: string; [k: string]: unknown }
}

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'

export interface AcpPermissionOption {
  optionId: string
  name?: string
  kind: AcpPermissionOptionKind | string
}

export interface AcpRequestPermissionParams {
  sessionId: string
  toolCall: AcpToolCall
  options: AcpPermissionOption[]
  /** codex-acp:MCP 工具调用的审批带 `is_mcp_tool_approval: true`。 */
  _meta?: AcpMeta
}

/** session/new|load 的 `mcpServers` 里 http 那一档(`mcpCapabilities.http` 为真才收)。 */
export interface AcpHttpMcpServer {
  type: 'http'
  name: string
  url: string
  headers: Array<{ name: string; value: string }>
}

export interface AcpRequestPermissionResponse {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
}
