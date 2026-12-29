// ─────────────────────────────────────────────────────────────────────────────
// Selena ↔ cursor-host 的协议 + 用到的那部分 `@cursor/sdk` 类型
// ─────────────────────────────────────────────────────────────────────────────
//
// `@cursor/sdk` 跑在单独的子进程里(host/cursor-host.ts),这边和它走 stdio 上一行一个 JSON 的 JSON-RPC,
// 收发由 engine-connection 管。为什么隔一个进程:SDK 有 20 多 MB 的 bundle、会改 process.env、会起常驻子进程,
// 崩了不能带走 Selena 的主进程;上 VM 也只是换个地方起这个进程。
//
// SDK 不进 package.json:它是专有许可,由用户点一下装到自己的目录里(cursor-launch.ts)。所以类型不能
// `import type`,这里照 1.7.0 的 .d.ts 抄了用到的那几格。升 CURSOR_SDK_VERSION 时要对着新的 .d.ts 核一遍,
// 会话存储的文件格式也要核(cursor-fork.ts 直接抄那几个文件)。
//
// R7:不许 import electron。

/** 钉死的版本。SDK 更新很快、接口还在动,别写范围。 */
export const CURSOR_SDK_VERSION = '1.7.0'
export const CURSOR_SDK_PACKAGE = '@cursor/sdk'

// ── SDK 类型子集 ─────────────────────────────────────────────────────────────

export interface CursorModelRef {
  id: string
  params?: Array<{ id: string; value: string }>
}

export interface CursorModelItem {
  id: string
  displayName?: string
  description?: string
  aliases?: string[]
  parameters?: Array<{ id: string; displayName?: string; values?: Array<{ value: string; displayName?: string }> }>
  variants?: Array<{ params: Array<{ id: string; value: string }>; displayName?: string; isDefault?: boolean; isMaxMode?: boolean }>
}

export interface CursorUsage {
  /** 含缓存读写。 */
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  /** 不含 reasoningTokens。 */
  totalTokens?: number
}

export type CursorMcpServer = { type?: 'http' | 'sse'; url: string; headers?: Record<string, string> } | { type?: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }

/** SDK 的 ToolCall:`result` 只在做完之后有。字段按 `type` 分,见 cursor-tools.ts。 */
export interface CursorToolCall {
  type: string
  args?: Record<string, unknown>
  result?: { status: 'success'; value?: unknown } | { status: 'error'; error?: unknown }
  truncated?: { args?: boolean; result?: boolean }
}

/** `onDelta` 的 InteractionUpdate。只列认得的几格,多出来的原样留着。 */
export interface CursorUpdate {
  type: string
  text?: string
  callId?: string
  toolCall?: CursorToolCall
  taskUpdate?: CursorUpdate
  [k: string]: unknown
}

/** `onToolApproval` 问的那一件事。 */
export type CursorApprovalRequest = { toolCallId?: string; reason?: string } & (
  | { kind: 'shell'; command: string; workingDirectory?: string }
  | { kind: 'write'; path: string; isNewFile?: boolean; diff?: string }
  | { kind: 'delete'; path: string }
  | { kind: 'read'; path: string }
  | { kind: 'mcp'; serverName: string; toolName: string; args?: Record<string, unknown> }
)

export type CursorApprovalDecision = { kind: 'approved' } | { kind: 'rejected'; reason: string }

/** 批准一条 shell 命令时带给它的东西(密钥、sudo 密码通道)。含明文,不许记日志。 */
export interface CursorShellGrant {
  /** 批的是哪一条:真要跑的和它不一样就不跑。 */
  original: string
  /** 实际执行的(包了子 shell / askpass)。 */
  command: string
  /** 只给这一条的环境变量。 */
  env?: Record<string, string>
  /** 输出里的「值 → 标记」。 */
  mask?: Array<[string, string]>
  /** 原样保留的路径。 */
  keep?: string[]
}

/** Selena 对一次审批的答复。`shell` 只给宿主看,不传给 SDK。 */
export type CursorApprovalReply = { kind: 'approved'; shell?: CursorShellGrant } | { kind: 'rejected'; reason: string }

/** 给模型派子代理用的自定义代理。 */
export interface CursorAgentDef {
  description: string
  prompt: string
  model?: CursorModelRef | 'inherit'
}

export type CursorSettingSource = 'project' | 'user' | 'team' | 'mdm' | 'plugins' | 'all'

// ── 请求(Selena → 宿主)────────────────────────────────────────────────────

export interface CursorInitializeResult {
  sdkVersion: string
  nodeVersion: string
}

export interface CursorAgentOpen {
  agentId: string
  /** true = 接着聊(`Agent.resume`),false = 新开。 */
  resume: boolean
  /** 绝对路径。 */
  cwd: string
  /** 这段会话自己的存储目录(JsonlLocalAgentStore)。 */
  storeDir: string
  apiKey?: string
  model: CursorModelRef
  name?: string
  systemAppend?: string
  mcpServers?: Record<string, CursorMcpServer>
  agents?: Record<string, CursorAgentDef>
  disallowedTools?: string[]
  settingSources?: CursorSettingSource[]
}

export interface CursorTurnStart {
  agentId: string
  /** 这一轮的 id 由 Selena 给:回退点、历史都按它认。 */
  turnId: string
  text: string
  images?: Array<{ data: string; mimeType: string }>
  model?: CursorModelRef
  mode: 'agent' | 'plan'
}

/**
 * 插话的结果:
 *  - delivered:已经进了正在跑的这一轮;
 *  - queued:   引擎自己排在后面,跑起来仍算这一轮(宿主接着跟,跑完才发 turn/ended);
 *  - followup: 引擎不收,Selena 要当下一句发。
 */
export type CursorSteerOutcome = 'delivered' | 'queued' | 'followup'

export interface CursorOneShot {
  id: string
  prompt: string
  images?: Array<{ data: string; mimeType: string }>
  cwd: string
  apiKey?: string
  model: CursorModelRef
  /** JSON Schema。只有部分模型支持(别的报 InvalidArgument),调用方要有退路。 */
  schema?: Record<string, unknown>
}

export interface CursorOneShotResult {
  text: string
  structured?: unknown
  usage?: CursorUsage
}

export interface CursorErrorInfo {
  message: string
  code?: string
  /** SDK 错误类名(AuthenticationError、RateLimitError…)。 */
  name?: string
  status?: number
  retryable?: boolean
}

export interface CursorTurnResult {
  status: 'finished' | 'error' | 'cancelled'
  error?: CursorErrorInfo
  usage?: CursorUsage
  durationMs?: number
  /** 这一轮在 SDK 存储里的编号;插话另起了几个 run 的,是最后那个。 */
  runId?: string
}

export interface CursorRequests {
  initialize: { params: Record<string, never>; result: CursorInitializeResult }
  'agent/open': { params: CursorAgentOpen; result: Record<string, never> }
  'agent/close': { params: { agentId: string }; result: Record<string, never> }
  'turn/start': { params: CursorTurnStart; result: { runId: string } }
  'turn/steer': { params: { agentId: string; turnId: string; text: string }; result: { outcome: CursorSteerOutcome } }
  'turn/cancel': { params: { agentId: string; turnId: string }; result: Record<string, never> }
  /** 压缩上下文。像一轮那样有 turn/delta(summary-*)和 turn/ended。 */
  'agent/compact': { params: { agentId: string; turnId: string }; result: { runId: string } }
  'models/list': { params: { apiKey?: string }; result: { models: CursorModelItem[] } }
  oneshot: { params: CursorOneShot; result: CursorOneShotResult }
  'oneshot/cancel': { params: { id: string }; result: Record<string, never> }
}

export type CursorMethod = keyof CursorRequests

// ── 通知和反向请求(宿主 → Selena)──────────────────────────────────────────

export interface CursorNotifications {
  'turn/delta': { agentId: string; turnId: string; update: CursorUpdate }
  /** 连接断了在重连、在等后台任务之类。 */
  'turn/status': { agentId: string; turnId: string; status: string; message?: string }
  'turn/ended': { agentId: string; turnId: string; result: CursorTurnResult }
  /** 问到一半引擎不等了(这一轮被停掉)。 */
  'approval/cancelled': { agentId: string; approvalId: string }
  /** 带着 `CursorShellGrant` 的那条命令跑完了,或者不会跑了。 */
  'shell/ended': { agentId: string; toolCallId: string }
}

export interface CursorApprovalAsk {
  agentId: string
  turnId: string
  approvalId: string
  request: CursorApprovalRequest
}

export const APPROVAL_METHOD = 'approval/request'

/** 宿主回的错误码。 */
export const CURSOR_RPC = {
  /** SDK 抛的错,`data` 是 CursorErrorInfo。 */
  sdk: -32001,
  busy: -32002,
  noAgent: -32003,
  /** SDK 装不上 / 加载不了。 */
  noSdk: -32004
} as const
