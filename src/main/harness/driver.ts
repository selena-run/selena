// ─────────────────────────────────────────────────────────────────────────────
// HarnessDriver —— 控制面对每种引擎**只认的那一个接口**。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是 设计文档 §5.1 #2 那条**唯一硬前提**的落点:
//
//   控制面(runTurn / ipc-context / agent-ipc)只跟本文件里的两个接口打交道 ——
//   `HarnessDriver`(每种 harness 一个:工厂 + 能力声明)和它产出的 `AgentSession`
//   (每段会话一个:驱动句柄)。**这两个接口都不漏任何 `@anthropic-ai/claude-agent-sdk`
//   的类型**(Query / Options / SDKMessage / SDKUserMessage / CanUseTool / McpServerConfig…);
//   边界之下(claude-code-driver.ts → agent.ts)想怎么用 SDK 类型都行,边界之上一个都不许过。
//
// 只要守住这条,「第二个引擎能插进来」就只是**在边界之下再写一个 driver**,agent.ts 的主路径
// 一行都不用改。所以别在这个文件里 import 任何 SDK 东西,也别让 SessionConfig/Handlers/AgentSession
// 长出 SDK 形状的字段。
//
// ── 和 §3 那张接口草图的对账 ──────────────────────────────────────────────────
// 文档 §3 把 driver 画成「`run(req): AsyncIterable<AgentEvent>` + interrupt() + setModel()…」,
// 那是把 driver 当**每段会话**的对象来速写的。Selena 的真实架构不是「一回合一个 run()」,而是
// 一条**常驻的流式会话**(`createSession` 造一个带可推入队列的 `AgentSession`,一段会话里
// `send()` 很多回合、还能中途转向)。所以这里做**两层**,更贴合现状也更省改动:
//   · `HarnessDriver`  = 每种 harness 一个:`capabilities()`(静态、按引擎)+ `createSession()`(工厂)。
//   · `AgentSession`   = 每段会话一个:send / interrupt / setModel / … / end(会话级状态都在这)。
// 文档草图里挂在 driver 上的 run/interrupt/setModel/resume/fork/rewind,在这儿全落到 `AgentSession`;
// 「规范化 AgentEvent 流」不是返回一个 async-iterable,而是**推**给 `SessionHandlers.onEvent`
// (因为要支持中途转向的流式输入)。文档的 `RunTurnRequest` ≈ 这里的 `SessionConfig`(整段配置)
// + `AgentSession.send(prompt, images)`(单回合输入);`PermissionRequest` 就是 shared/agent.ts 那个。

import type {
  AccountUsage,
  AgentAnswer,
  AgentEffort,
  AgentEvent,
  AgentMode,
  AgentQuestion,
  ContextBreakdown,
  ForkResult,
  ImageInput,
  ModelChoice,
  PermissionDecision,
  PermissionRequest,
  RawLogEntry,
  RewindPreview,
  RewindResult,
  SideAnswer,
  SideQaTurn,
  SudoAskpassRequest
} from '../../shared/agent'
import type { Harness, HarnessCaps, HarnessRuntime } from '../../shared/harness'
import type { HostExecRequest, HostExecResult } from '../../shared/host-exec'
import type { PermissionRules } from '../../shared/perm-rules'
import type { GatePerms } from '../permission-core'
import type { McpTrustTier } from '../../shared/mcp'
import type { ToolPolicy } from '../../shared/tool-policy'

/**
 * 连不上一台引擎的执行节点,**而且这句话是给人看的**(承载层认它,原样送进对话里那条 notice)。
 *
 * ── 为什么要有这个标记 ──────────────────────────────────────────────────────────
 * 承载层(remote-connection.ts)拿到 `connect()` 抛的错时,面对的是两类完全不同的东西:
 *   · 我们自己写的那种 —— 「引擎「X」的 VM 没在跑,先启动它:…」。它是人话,而且**只有它**
 *     知道下一步该干什么,必须原样出现在对话里;
 *   · 一条 ssh/node 的机器串 —— `kex_exchange_identification: Connection closed…`。
 *     它归 `notice.detail`(折叠的「详情」),放进 `text` 就是 agent-events.ts 上那段骂的病。
 * 没有这个标记,承载层只能二选一:要么把机器串当人话贴出去,要么把两类一起换成一句
 * 「与执行节点的连接断开了。」—— 后者正是 2026-09-03 用户撞上的那次(VM 停着,而屏幕上
 * 那句话既没说原因也没说下一步,真因只留在 console.error 里)。
 *
 * `detail` = 机器原文(ssh 的 stderr 之类),可缺席;它只进「详情」,永不进正文。
 */
export class HarnessConnectError extends Error {
  constructor(
    message: string,
    readonly detail?: string
  ) {
    super(message)
    this.name = 'HarnessConnectError'
  }
}

/**
 * 一台 MCP 服务器,**过 wire 到执行节点的形状**(P4,设计文档 §6.5.3/§8)。
 *
 * 结构上和 SDK 的 `McpServerConfig`(stdio/http/sse 那三档)逐字段相同——但**不 import 那个
 * SDK 类型**,独立声明一份:这是 driver 边界自己的硬规矩(见文件头「别让 SessionConfig 长出
 * SDK 形状的字段」),节点侧用的时候按结构兼容直接塞进 `Options.mcpServers`。
 *
 * `name`/`trustTier` 是**额外带上的**(SDK 的 McpServerConfig 本身没有):节点侧的权限门
 * (`permission-core.ts` 的 `McpGate`)靠它判断一个 `mcp__<id>__*` 工具该不该弹卡——没有
 * 这两样,tier-3 的 PreToolUse hook 会把所有陌生 `mcp__*` 一律判 `ops` 档,没开运维模式就
 * 直接 deny(`STRICT_GATE` 的 fail-closed 语义),新连上的服务器等于摆设。
 */
export type WireMcpServer = {
  name: string
  trustTier: McpTrustTier
  config: { type: 'stdio'; command: string; args: string[]; env: Record<string, string> } | { type: 'sse' | 'http'; url: string; headers: Record<string, string> }
}

/**
 * 一个技能 plugin 里的一个文件,**清单里那一条**(不含内容——内容按 `sha` 走
 * {@link SessionConfig.skillBlobs} 与 `skills-blobs` 帧)。
 */
export type WireSkillFile = {
  /** 内容的 sha256(小写 hex)。节点按它去自己的进程级 blob 缓存里取内容。 */
  sha: string
  /** 原始字节数(**不是** base64 后的长度)。节点侧只用来做预算/日志,不参与校验。 */
  size: number
  /** 要不要可执行位。缺席 = 否。`bin/archify.mjs` 这类脚本丢了它技能就跑不起来。 */
  exec?: boolean
}

/**
 * 一个技能 plugin,**内容过 wire 到执行节点的形状**(P0′,设计文档 §3.P0′、
 * §6 第 4 条拍板)。
 *
 * 就地引擎(mac)直接把 `sessionPlugins()` 的**路径**指给 `Options.plugins`——那两个目录
 * (`userData/skills-plugin`、`userData/learned-skills`)本来就在同一台机器上。执行节点在
 * VM 里,没有这两个目录,只能把内容送过去。
 *
 * ⚠️ **2026-09-03 换过形状。** 第一版 `files` 是 `相对路径 → utf8 内容`,一帧 `create` 全带走,
 * 外加 2 MiB 总预算 + 跳二进制 + 不带 mode。带附件的技能在这条路上是**静默残废**的:拿
 * `tt-a1i/archify`(192 个文件 / 6.93 MiB)实测,到 VM 只剩 58 个文件,`schemas/` 7 个只活下来
 * 1 个——而 SKILL.md 第一条指令就是「读 schemas/ 里的 schema」。现在拆成两半:
 *
 *   · **清单**(这个类型):`相对路径(posix '/'分隔) → {sha, size, exec}`。小,永远随 `create` 走。
 *   · **内容**:`sha256 → base64`,走 {@link SessionConfig.skillBlobs} / `skills-blobs` 帧,
 *     **按内容寻址**,节点侧按进程生命期缓存。同一份技能在同一条连接上只过一次 wire。
 *
 * 拆开的**硬原因**不只是省流量:节点 ws 单帧上限 8 MiB(`node/entry.ts` 的 `MAX_PAYLOAD`,
 * 已随本次改到 16 MiB),而 archify base64 后 9.24 MiB —— 全塞进一帧 `create` 会被 ws 层
 * 直接拒掉,连错误都落在传输层。内容必须分帧先发。
 *
 * 帧是**有序**的,所以「blob 帧先发、`create` 后发」就是全部的时序保证:不需要任何握手往返,
 * 节点处理 `create` 时缓存里必然已经有它要的东西(见 `remote-client.ts` 的 `createSession`)。
 *
 * 节点侧按清单从缓存装配进**这段会话生命期内**的临时目录再指给 `plugins:`,不落 VM 的常驻盘
 * ——同 `gatewayAccount`/`mcpServers` 那条"已认证私有通道内不算新开信任边界"的判据。
 * (blob 缓存本身也是 `mkdtemp` 出来的进程级临时目录,进程退出即消失,§6 第 4 条那条拍板
 * 说的"不落常驻盘"仍然成立——变的只是它的生命期从"一段会话"放宽到"一个节点进程"。)
 *
 * ⚠️ `files` 的 key 是**wire 入站,一律 UNTRUSTED**(同文件头「driver 边界」那条纪律):
 * 节点侧写盘前必须校验每个 key 都解析在临时目录**内**(拒绝 `..`/绝对路径),不能假设
 * mac 侧生成的路径天然安全。`sha` 同理——节点收 blob 时**自己重算一遍**再入缓存。
 */
export type WireSkillPlugin = {
  /** plugin 名字(节点侧临时目录用它做子目录名,便于排错;不参与任何安全判断)。 */
  name: string
  files: Record<string, WireSkillFile>
}

/**
 * 一个自定义子代理定义,**过 wire 到执行节点的形状**(P3,设计文档 §3.P3
 * 第 5 项)。结构上和 SDK 的 `AgentDefinition`(部分字段)相同——不 import 那个 SDK 类型,
 * 理由同 {@link WireMcpServer}。只搬了 Selena 的 UI 目前能配的那几个字段,`AgentDefinition`
 * 还有 `mcpServers`/`skills`/`memory`/`observer` 等,UI 没做就不该在这条 wire 上假装能传。
 */
export type WireAgent = {
  description: string
  prompt: string
  model?: string
  tools?: string[]
  disallowedTools?: string[]
}

/**
 * 一条用户自定义 hook,**过 wire 到执行节点的形状**(P3,设计文档 §3.P3
 * 第 7 项)。`event` 是裸字符串而不是 SDK 的 `HookEvent` 联合体(同一条 driver 边界纪律)——
 * 节点侧按自己的 `HOOK_EVENTS` 常量表校验,认不出的事件名跳过那一条,不阻塞会话建立。
 *
 * `command` 是一段 shell 命令,**在实际执行这段会话的那台机器上跑**——本机 driver 在 mac 上跑,
 * 远程 driver 在 VM 里跑;和 {@link WireMcpServer} 的 stdio command 同一类"配置者要对目标
 * 机器负责"的语义,一条只在 mac 上有的脚本路径发到 VM 上跑不到是配置错误,不是本机制的坑。
 *
 * ⚠️ **用户 hook 结构性地不能拒绝任何工具调用**(设计文档 §6 第 3 条拍板)——
 * 这条不变式不靠这个类型本身(字符串命令没有类型层面的约束余地),而靠两条 driver 消费这个
 * 字段时都调用同一段"只把 stdout 包成 `{continue:true, systemMessage}`"的逻辑
 * (`user-hooks.ts` 的 `makeUserHookCallback`/`mergeHooks` 的用法)。
 */
export type WireUserHook = {
  id: string
  event: string
  matcher?: string
  command: string
}

/** 一条用户自定义的斜杠命令,过 wire 的形状。只有不吃 Claude plugin 的引擎读(见 {@link SessionConfig.commands})。 */
export type WireUserCommand = {
  slug: string
  description: string
  body: string
}

/**
 * 工具集白名单(P3,设计文档 §3.P3 第 8 项)。对应 SDK `Options` 的
 * `tools`/`disallowedTools`/`toolAliases` 三个独立字段,详细语义见 `shared/tool-policy.ts`
 * 的 `ToolPolicy`(这里直接复用那个类型——它本来就不含 SDK 形状,driver 边界的纪律不受影响)。
 */
export type WireToolPolicy = ToolPolicy

// ── 会话契约(引擎无关)────────────────────────────────────────────────────────
// 以下三个接口是 driver 边界的**词汇表**。它们本来长在 agent.ts 里,但那儿是 Claude 的
// **实现**;把契约放在实现里,下一个人(或第二个引擎的作者)会以为「要接引擎得读懂 agent.ts」。
// 挪到这个中立文件后,依赖方向就对了:agent.ts(实现)→ 依赖 driver.ts(契约)。这三个接口本来
// 就一个 SDK 类型都不带,搬家是纯类型重定位、运行时逐字节等价。

/** Config for a streaming session. */
export interface SessionConfig {
  /** Sandbox working directory the agent is confined to (设计文档 §7.2). */
  cwd: string
  /** Correlates every event/permission-request of this session. */
  runId: string
  /**
   * 由哪个引擎来跑。**只有远程那条读**:一台执行节点上能跑好几种引擎(node/headless-driver.ts 按它分发),
   * 本机在 registry 里就按记录选好 driver 了。缺席 = claude-code。
   *
   * ⚠️ 旧节点不认这个字段,会照旧拿 Claude 去跑 —— 控制面在 `create` 之前先核 `/health` 报的 `runtimes`。
   */
  runtime?: HarnessRuntime
  /** Model id; omit for the SDK/CLI default (Claude Code's recommended model). */
  model?: string
  /** Reasoning effort for the whole session (see EffortLevel). */
  effort?: AgentEffort
  /** Ultracode: xhigh effort + standing dynamic-workflow orchestration. */
  ultracode?: boolean
  /** Fast 档(见 `ModelChoice.fast`)。缺席 = 不表态,引擎 / 线程现在是什么就是什么。没有这一档的引擎不读。 */
  fast?: boolean
  /** Permission mode (maps to SDK permissionMode). */
  mode?: AgentMode
  /** Session id to resume — used when a config change restarts the session. */
  resume?: string
  /** Daily workspace (日常工作台): neutral system prompt + downstream auto-tagging. */
  generalMode?: boolean
  /**
   * Which project this session belongs to — drives the memory scope (`project:<id>`).
   *
   * Passed EXPLICITLY rather than derived from `cwd`: the multi-project work established
   * that "which project is this about" is a request parameter, not something to re-derive
   * (projects.ts §"Per-request project resolution"). Absent ⇒ only global memories inject.
   */
  projectId?: string
  /**
   * 这段会话可不可以请控制面那台机器跑命令(宿主执行通道)。**默认 false**。
   *
   * 由控制面在 `create` 时按 `caps.hostExec` 填 —— 执行节点自己**无从知道**这台引擎有没有开
   * 这个开关(那是 mac 上的用户设置)。节点据它决定要不要注册 `run_on_host` 工具:
   * 关着时工具**根本不注册**,她不知道有这条路,也就不会一直试、一直失败(方案 §5.1)。
   *
   * ⚠️ 这**不是**唯一的闸 —— 控制面收到请求时会再判一次 caps(纵深:节点被改造过也越不过去)。
   */
  hostExec?: boolean
  /**
   * 用户在「设置 → 模型 → 主对话的工具权限」里配的那两份名单(额外放行 / 永不允许)。
   *
   * **为什么要过这条边界**:那两份名单存在 mac 的 model-config 里,执行节点在 VM 里、读不到
   * 任何 mac 设置(和 `sdkEnvOptions` 的 ⚠️ 是同一类问题)。不传的话远程会话就是
   * 「deny 名单在这台引擎上根本不存在」—— 直接违反 设计文档 §5.1 那条不变式
   * (权限管道:PreToolUse 红线 + deny 名单 + 沙箱边界,在每个能支持它的 harness 上都必须在)。
   *
   * 缺席 = 空名单(fail-closed 方向:allow 名单不存在 ⇒ 该弹的照弹;deny 不存在是本次要修的洞)。
   * 它不是 SDK 形状的字段 —— `PermissionRules` 是 Selena 自己的两串字符串,driver 边界干净照旧。
   *
   * ⚠️ 只是**开会话那一刻**的快照。之后用户在设置里改名单,靠 {@link AgentSession.setPermissions}
   *    推给活会话(本机 driver 不需要:agent.ts 每次工具调用现读 getAgentPermissions())。
   */
  permissions?: GatePerms
  /**
   * 会话层的放行名单(§6.5.7)——`PersistedTab.layer?.perm`,只对**这一段对话**生效,
   * ⊕ 并进上面 {@link permissions} 那副已经合过全局/节点/项目三层的结果。
   *
   * 和 {@link permissions} 分开传是因为两条 driver 用它的方式不一样:远程那条只要**一次性的
   * 合并结果**(env 定死那一刻的快照,{@link permissions} 已经把它算进去了,这个字段对远程
   * 是多余的);本机那条(agent.ts)偏偏**不用**预先合好的快照 —— 它每次工具调用都现读
   * `getAgentPermissions()`(为了让全局/节点/项目三层的后续改动保持热生效),所以需要单独
   * 拿到这一层的原始值,自己在每次现读时再并一遍。传了会话层却没被合进「实际生效」的名单,
   * 后果和 §6.5.2 那个 `??` 真 bug 是同一类:一个安全边界看起来生效、其实没有。
   */
  sessPerm?: PermissionRules
  /**
   * 会话层的 MCP 开关覆盖(§6.5.7)——`PersistedTab.layer?.mcp`,只对**这一段对话**生效。
   * `serverId → true|false`,缺席 = 跟随全局那份 `enabled`。**只有本机 driver 使用**
   * (`buildMcpServers` 建 `mcpServers` 时按它覆盖);远程那条今天没有用户 MCP(§6.5.3 的
   * ⛔ 那条),这个字段对它是空转,不必读。
   */
  mcpOverrides?: Record<string, boolean>
  /**
   * 这段会话该用哪个网关账号(P4,§3/§8)。**只有远程 driver 读**——本机走
   * `sdkEnvOptions()`/`buildSdkEnv` 现查(`main/model-config.ts`),这个字段对它是空转,
   * 填了也没人看。
   *
   * 缺席 = 这台引擎跟 VM 自己的登录态走(P4 之前、也是今天唯一支持的那条路:VM 里
   * `claude auth login` 过的订阅账号,CLI 自己读登录文件,不受这个字段影响)。
   * 有值 = 解析出来的账号是网关档且填了服务地址——mac 侧已经把令牌解出来了。
   *
   * ⚠️ **这一位带着解密后的令牌明文。** 敢过这条 wire 是因为这条连接本来就是 mac↔VM 之间
   *    已认证、且走 SSH 隧道的私有通道(`harness-secrets.ts` 的握手令牌走的同一条通道),
   *    不是新开一个信任边界。VM 那侧**不落盘**——只活在这段会话的进程内存里(`process.env`
   *    的一份拷贝,不是磁盘文件),会话一结束就跟着子进程一起消失,见
   *    `headless-query-driver.ts` 里读这个字段的地方。
   */
  gatewayAccount?: {
    /** 空串 = 这种账号没有服务地址(Cursor 的 API key,只认它自己的官方服务)。 */
    baseUrl: string
    token: string | null
    /** 这个账号自己的模型目录(设置里刷新出来的)。目录在控制面,节点问不到;缺席 = 问引擎。今天只有 Codex 读。 */
    models?: ModelChoice[]
  }
  /**
   * 这段会话能挂的 MCP 服务器定义(P4,§6.5.3/§8)。**只有远程 driver 读**——本机走
   * `buildMcpServers()` 现查(`main/mcp.ts`),这个字段对它是空转。
   *
   * key 是服务器 id,已经按**会话层**覆盖 ?? 全局 `enabled` 筛过一遍(和本机 `createSession`
   * 那一刻的判据完全相同——⚠️ 刻意**不**多算项目层/节点层:那两层今天在本机自己也没真的接进
   * `buildMcpServers` 的 overrides(只用于设置页/项目药丸的显示),P4 只把"本机已经在做的事"
   * 原样搬到远程,不顺带把这个更早、独立于 P4 的缺口一起补上——留给后续单开一条任务)。
   *
   * 缺席/空 = 这段会话不挂任何用户 MCP —— 和 P4 之前逐字节相同的行为(VM 仍然只有 in-process
   * 那个宿主执行 server,如果开着的话)。
   *
   * ⚠️ 同 {@link gatewayAccount}:带着解密后的密钥(`env`/`headers` 里的值),敢发的理由
   *    一样(已认证的私有通道),VM 侧**不落盘**。
   */
  mcpServers?: Record<string, WireMcpServer>
  /**
   * auto-compact 的上下文窗口(token;`0`/缺席 = 不表态,交给引擎那侧的 CLI 自己兜)。
   * 语义与 `ModelConfig.compactWindow` **逐字相同**(含「这不是触发点」那一条,见
   * `shared/model-config.ts` 的 COMPACT_TRIGGER_RESERVE)。
   *
   * **为什么要过这条边界**:和 {@link permissions} 是同一类问题。它在 mac 上的全部实现就是往
   * SDK 子进程的 env 里写一行 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`(`model-config.ts` 的
   * `buildSdkEnv`),而那份 env 是**本机 spawn 用的** —— 远程引擎的执行节点在 VM 里跑,用它自己
   * 进程的 env,mac 这边组的到不了那边。不传的话远程会话恒等于「滑杆拖到最左」:压在 ~167K,
   * 而设置页却显示 150K —— 界面一个数、实际另一个数,还是在花钱那一侧。
   *
   * ⚠️ **只是开会话那一刻的快照,而且刻意没有热更新的那一条 wire。** CLI 在会话启动时就把窗口
   *    定下来了,`set-perms` 那种「改完立即生效」在这里做不到 —— 与本机同一个语义(设置页那句
   *    「改完只对新开的对话生效」对两边都成立),所以不给 `setCompactWindow()`。
   *
   * ⚠️ 它**不是** SDK 形状的字段(是个 token 数),driver 边界照旧干净:本机 driver 压根不看它
   *    (agent.ts 走 `sdkEnvOptions()` 自己组 env,天然最新),只有远程那条会把它翻成 env。
   */
  compactWindow?: number
  /**
   * 输入框灰字开不开(额度闸,`shared/prompt-suggest-gate.ts`)。mac 侧按此刻用量 + 设置里的暂停线
   * 算好,两条 driver 都翻成 `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION`。缺席 = 不表态,不注入 env,
   * 走 CLI 自己那道闸(老 mac 版本 / 用量判不了)。同 {@link compactWindow}:只是起进程那一刻的快照。
   */
  suggestGate?: 'on' | 'off'
  /**
   * 这段会话该加载哪些技能 plugin,**内容随这份 config 一起过 wire**(P0′,
   * 设计文档 §3.P0′、§6 第 4 条拍板)。**只有远程 driver 读**——本机走
   * `sessionPlugins()`/`sessionSkills()` 直接指真实目录(`main/mcp.ts`),这个字段对它是空转。
   *
   * 缺席/空 = 这段会话不带任何技能 plugin——P0′ 之前逐字节相同的行为(VM 上技能整个不加载)。
   *
   * ⚠️ 只是**开会话那一刻的快照**。中途在 mac 上新增/改技能不会热推给正在跑的远程会话——
   * {@link permissions} 有热推(ipc-context 的 armPermissionSync),这个字段目前**完全没有**,
   * 用户要看到新技能得重开一段远程会话。这是
   * P0′ 首切遗留的已知限制,不是本字段本身的语义。
   *
   * P3(设计文档 §3.P3 第 6 项)之后,这个数组里也可能混进一份
   * `selena-commands` plugin(用户自定义 slash 命令)——字段名没有跟着改,见 `mcp.ts` 的
   * `buildSkillsForWire` 文档。
   */
  skills?: WireSkillPlugin[]
  /**
   * {@link skills} 那份清单要用到的**内容**:`sha256(小写 hex) → base64`。
   *
   * 由 `mcp.ts` 的 `buildSkillsForWire()` 一次算齐(**全集**,不看连接状态);真正决定这一次
   * 要送哪几个的是 `remote-client.ts` —— 它按连接维护一份「这条连接上已经送过哪些 sha」,
   * 把没送过的拆成若干 `skills-blobs` 帧**先**发出去,然后才发 `create`。所以:
   *
   *   · 走远程 driver 时,`create` 里的这个字段**恒为空/缺席** —— 内容已经在前面那几帧里了。
   *     留着这个字段是为了让 `SessionConfig` 自身是自洽的(测试、就地 driver、以后别的承载
   *     方式都可以直接读它),不是为了让它真的塞满 9 MiB 过一帧 ws。
   *   · 节点侧读 `create` 时**只从缓存取**,不看这个字段 —— 唯一入口是 `skills-blobs`。
   *
   * 缺席 = 没有内容要送(清单里的东西节点应该已经有了,没有就按缺块降级,见 `skills-missing`)。
   */
  skillBlobs?: Record<string, string>
  /**
   * 用户在设置里定义的自定义子代理(P3,设计文档 §3.P3 第 5 项)。
   * **只有远程 driver 读**——本机走 `userAgentsForOptions()` 现查(`main/user-agents.ts`),
   * 这个字段对它是空转。缺席/空 = 不挂任何自定义子代理(P3 之前的行为)。
   *
   * ⚠️ 只是**开会话那一刻的快照**,和 {@link skills} 同一个已知限制——新增/改动的子代理不会
   * 热推给正在跑的远程会话。
   */
  agents?: Record<string, WireAgent>
  /**
   * 用户自定义的斜杠命令。**只有远程、且不是 Claude 的引擎读**:Claude 那条把它们打成
   * `selena-commands` plugin 混在 {@link skills} 里过 wire,别的引擎不认 plugin。也是开会话那一刻的快照。
   */
  commands?: WireUserCommand[]
  /**
   * 用户在设置里配的自定义 hook(P3,设计文档 §3.P3 第 7 项)。
   * **只有远程 driver 读**——本机走 `userHooksForOptions()` 现查(`main/user-hooks.ts`)。
   * 缺席/空 = 不挂任何用户 hook。同上,只是开会话那一刻的快照。
   */
  userHooks?: WireUserHook[]
  /**
   * 工具集白名单(P3,设计文档 §3.P3 第 8 项)。**只有远程 driver 读**——
   * 本机走 `toolPolicyForOptions()` 现查(`main/tool-policy.ts`)。缺席 = 三个字段都不设置,
   * SDK 按自己的默认值走(等价于 P3 之前)。
   */
  toolPolicy?: WireToolPolicy
}

/** Side-channel callbacks the caller (ipc.ts) supplies. */
export interface SessionHandlers {
  /** Push one structured event toward the renderer. */
  onEvent: (event: AgentEvent) => void
  /** Ask the user to approve a dangerous tool call. `signal` aborts the prompt. */
  requestPermission: (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionDecision>
  /** Ask the user to answer Claude's clarification. `signal` aborts the prompt. */
  requestAnswer: (question: AgentQuestion, signal: AbortSignal) => Promise<AgentAnswer>
  /**
   * 弹卡向用户要一份凭据(sudo 密码、MFA 码、有名字的密钥)。返回明文 → 喂给在等它的那一处;
   * 返回 `null` → 用户取消,那一处按失败处理。**不经过 requestAnswer/requestPermission 那条路**——
   * 密码绝不能进 Agent SDK 的 transcript。
   *
   * **可选**(助理会话就不给),缺席时命令原样放行、`request_secret` 不挂。用它的有:
   *  - 各引擎在本机和节点上的 driver:已批准的 Bash 里真有一个 `sudo` 来要密码,而且它落在 driver
   *    自己这台机器上(`main/sudo-askpass.ts` 的归属闸、`shared/sudo-target.ts`)。本机 Claude
   *    (agent.ts)另外接得住 ssh 对端的 sudo(`main/sudo-askpass-ssh.ts`)。别的归属原样放行。
   *  - `run_on_host`(host-exec.ts):命令跑在控制面自己的 pty 里,认出密码提示符才来要,拿到后直接
   *    写进 pty;ssh 对端的 sudo 同样走 `main/sudo-askpass-ssh.ts`。
   *  - 插件的输入步骤(`main/env-askpass.ts`,只有本机 Claude 接了)和 `request_secret`
   *    (`main/secret-request.ts`)。
   */
  requestAskpassPassword?: (info: SudoAskpassRequest, signal: AbortSignal) => Promise<string | null>
  /**
   * 请**控制面所在的那台机器**跑一条命令,并把结果回给这段会话(宿主执行通道,
   * 见 设计文档)。`signal` abort 时应尽快落定成一个失败结果。
   *
   * 为什么是第三个侧信道、而不是给 AgentSession 加方法:它和 requestPermission / requestAnswer
   * 是**同一种东西** —— 会话在执行面里跑到一半,需要控制面那侧做一件只有那边能做的事,然后等
   * 一个答复。三者共用同一套 pending/abort 语义(serve.ts 的三个 `pendingXxx`),照抄不设计。
   *
   * **可选**:只有远程 harness 才有意义(就地 harness 的"宿主"就是它自己,没有通道可言)。
   * 缺席 ⇒ 节点侧不注册 `run_on_host` 工具,agent 根本不知道有这条路(比"有个按钮但一点就错"好)。
   */
  requestHostExec?: (request: HostExecRequest, signal: AbortSignal) => Promise<HostExecResult>
  /**
   * 查 / 停一路**已经转到后台**的宿主执行(把手来自 `requestHostExec` 回的 `handle`)。
   *
   * 和 `requestHostExec` 分开而不是给它加个 `op` 字段:那个请求的载荷会**原样进权限卡**,
   * 而这两个动作根本不弹卡。合在一起就得在同一个类型里表达"这一半要人点头、那一半不用",
   * 那是把一条安全边界埋进一个可选字段里。
   *
   * 和上面同进退:`requestHostExec` 缺席时这个也缺席(两个工具一起有、一起没有)。
   */
  requestHostRunCtl?: (op: 'check' | 'stop', handle: string, signal: AbortSignal) => Promise<HostExecResult>
  /**
   * 「清单里点名的这几个 sha,我的 blob 缓存里没有」——节点侧装配技能时发现缺块时喊一声。
   *
   * 这是 B(跨会话内容寻址缓存)的**自愈闸**,不是可有可无的日志:控制面按连接记着"这些 sha
   * 已经送过了",而它的前提是节点的缓存活得比这条连接长。这个前提**通常**成立(缓存是节点
   * 进程级的 mkdtemp,进程死了 ws 就断、连接重建、记账清零),但不是铁的 —— /tmp 被系统清理、
   * 磁盘写满都能让缓存少几块。没有这一声,那份技能会**每一次**开会话都缺同样几个文件,
   * 而控制面永远以为自己送过了。收到之后控制面把这些 sha 从记账里划掉,下一段会话自动补送。
   *
   * **可选**:只有远程 driver 需要(本机 driver 直接指真实目录,没有缓存这回事)。
   * 调用方一律写成 `handlers.onSkillsMissing?.(shas)`,fire-and-forget。
   */
  onSkillsMissing?: (shas: string[]) => void
  /**
   * 同步的那几个 getter 变了,而会话没有话要说(空闲着的时候引擎进程退了,`isAlive()` 变 false)。
   *
   * **可选**:只有执行节点接它。节点靠推 `state` 帧告诉控制面这些值,平时跟着事件一起推;没有事件就得喊这一声。
   * 本机每次现问 getter,用不着。
   */
  onStateChange?: () => void
}

/** A live streaming session the caller drives. */
export interface AgentSession {
  /** Push one user turn (optionally with pasted images). Empty input is ignored. */
  send: (prompt: string, images?: ImageInput[]) => void
  /** Gracefully interrupt the current turn; the session stays alive. */
  interrupt: () => Promise<void>
  /** Switch the model live for subsequent turns. No-op if unchanged. */
  setModel: (model: string | undefined) => Promise<void>
  /** Switch reasoning effort (and ultracode) live for subsequent turns. No-op if unchanged. */
  setEffort: (effort: AgentEffort, ultracode: boolean) => Promise<void>
  /** 开 / 关 Fast 档,之后的回合生效。**可选**:没有这一档的引擎不实现。 */
  setFast?: (on: boolean) => Promise<void>
  /** Switch permission mode live for subsequent turns. No-op if unchanged. */
  setMode: (mode: AgentMode | undefined) => Promise<void>
  /**
   * 换掉这段会话正在用的工具名单(设置页改完 → 活会话立刻跟上)。
   *
   * **可选**,而且刻意只有"名单在别的进程里"的 harness 才实现:本机那条(agent.ts)把
   * `getAgentPermissions` 当 **getter** 传给 permissionOptions —— 每次工具调用现读,天然就是
   * 最新的,给它加个 setter 反而多一份会漂的状态。远程那条不行:名单在 create 时过了 wire,
   * 节点手里是快照,不推它就永远是开会话那一刻的名单(改完"不生效",而且是在安全方向上)。
   *
   * 给的是**这段会话自己的**那一份(全局 ⊕ 节点 ⊕ 项目 ⊕ 会话),节点拿它整份替换 —— 只给一层会把别的层
   * 冲掉。调用方一律写成 `session.setPermissions?.(rules)`:缺席就是"这条 harness 不需要"。
   */
  setPermissions?: (rules: GatePerms) => void | Promise<void>
  /**
   * 换掉这段会话的 MCP 会话层覆盖,**立即生效**(§6.5.5 的实测矩阵:MCP 有控制协议,不像
   * 权限名单那样"本机每次工具调用现读就够了" —— 服务器是不是在跑是连接状态,不是一个可以
   * "下次现读就是最新"的静态判断,必须主动推一次)。
   *
   * `id`/`enabled`:刚才拨的那一格。`allOverrides`:这一段对话**当前完整**的会话层覆盖表
   * (不是这一次的增量)——关走 `toggleMcpServer(id,false)`,开走
   * `setMcpServers(整个想要的全集)`,而后者需要知道"整个"是什么,单传一格不够。
   *
   * **本机/远程都实现**(P4 补了远程那半)。调用方一律写成 `session.setMcp?.(...)`。
   *
   * `wireServers`:**开**这一档时(`enabled:true`)才需要——本机走自己的 `buildMcpServers()`
   * 现查,不看这个参数(永远传但永远被忽略,同 `mcpOverrides`/`sessPerm` 那几个字段"本机
   * 用不上但传着无害"的既有写法);远程需要它来把"这个刚打开的服务器"的完整定义(含解密后
   * 的密钥)带过 wire——`create` 那一刻只送了当时启用的那几个,没在那份快照里的服务器,VM
   * 手里根本没有它的定义,`setMcpServers()` 换不出一个它没见过的服务器。调用方
   * (`agent-ipc.ts`)在 `enabled:true` 时现算这份定义(`buildMcpServersForWire`,含解密),
   * `enabled:false` 时不必算——`toggleMcpServer` 不需要服务器的定义。
   */
  setMcp?: (id: string, enabled: boolean, allOverrides: Record<string, boolean>, wireServers?: Record<string, WireMcpServer>) => Promise<void>
  /**
   * 这个会话对象**在它自己那一侧还算数吗**。
   *
   * **可选**:缺席 = 一直算活着(给不认识这件事的老 driver 留的退路)。
   *
   * 本机那条(agent.ts)**也实现**(B1,2026-11-07)。原来的理由是"本机会话和这个对象同生共死"
   * —— 不对:真身是 CLI 子进程,它能先走(崩溃 / OOM / 被杀 / resume 不到),对象还被
   * agent-ipc 攥着,下一句进的是死会话,标签页一直转圈。本机答的是"消费循环还在跑、也不是
   * 我们拆的"。秘书那条(butler-session.ts)同理,由 butler-ipc 的 `theSession()` 来问。
   *
   * 远程那条会在**控制面这边毫不知情的时候**单方面结束:隧道断了、节点重启、节点发来
   * `fatal`,`remote-client` 都会把它从自己那张表里删掉。而 `agent-ipc` 的会话表还攥着这个
   * 已经作废的对象,于是下一句话走的是"续轮"分支 —— `setModel` reject(2026-08-27 那次
   * unhandledRejection 崩溃),`send` 静默丢弃(屏幕上只多一个用户气泡,再无下文)。
   *
   * 调用方一律写成 `session.isAlive?.() === false` —— 只有**明确说自己死了**才当死的。
   */
  isAlive?: () => boolean
  /**
   * 这段会话**死了要重建时该接着哪一段** —— agent-ipc 的"死了就重建"那一支在调用方这一轮
   * 没带 `resume` 时拿它兜底(B1 复核,2026-11-07)。
   *
   * 为什么不直接用 {@link sessionId}:CLI 一句都没跑到 init 就死了(resume 不到就是这样)时
   * 它还是 null,而那段会话**是带着 resume 建的** —— 退回 null 等于重建时悄悄丢掉 resume、
   * 换成一段新会话。也不改 `sessionId()` 本身去兜底:节点侧 serve.ts 把它当"CLI 报过的 id"
   * 原样上报,语义不能变。
   *
   * **可选**:缺席 = 重建只认调用方这一轮给的 `resume`。
   */
  resumeId?: () => string | undefined
  /** The last known SDK session id (for resume), or null. */
  sessionId: () => string | null
  /**
   * 这个会话**此刻**的档位 / ultracode。
   *
   * 存在的理由是 `agent-ipc.ts` 那条纪律:一次 `send` 里字段**缺席 ≠ 重置为默认**。
   * effort 与 ultracode 共用一次 `setEffort`,所以只带其中一个时,另一个得从这里读回来 ——
   * 塞默认值进去就是"手机发一句、电脑上刚调好的会话被打回默认"的成因。
   */
  currentEffort: () => AgentEffort | undefined
  currentUltra: () => boolean
  /**
   * 这个会话**此刻**的工作方式(权限档)。
   *
   * 和上面两个的理由不同:这一个的存在是因为 `setMode` **不是改它的唯一途径** —— 模型自己调
   * `EnterPlanMode` / `ExitPlanMode` 时,SDK 那侧的档位会在**没人调过 setMode** 的情况下变,
   * 而界面上那个「工作方式」选择器只认用户的点击,于是显示的档和实际的档会岔开(用户 2026-10-04
   * 报的就是这个)。本机那条在 `canUseTool` 里直接广播补上了;远程那条够不着广播通道,靠节点
   * `pushState` 把这个 getter 的值 diff 推回控制面(transport.ts 的 `state.mode`)。
   *
   * **可选** —— 只有"档位会在自己这侧被模型改掉"的 harness 需要答。调用方一律写成
   * `session.currentMode?.()`,缺席 = 这条 harness 不报告(控制面保持它自己记的那份)。
   */
  currentMode?: () => AgentMode | undefined
  /** Fetch claude.ai plan usage (rate-limit windows), or null if unavailable. */
  getUsage: () => Promise<AccountUsage | null>
  /** Models the live session reports as selectable (E14), or null if unavailable. */
  supportedModels: () => Promise<ModelChoice[] | null>
  /** Recent raw SDK messages (the「技术信息」panel, E17). */
  rawLog: () => RawLogEntry[]
  /** Roll project files back to a checkpoint (S6). `userMessageId` from a checkpoint event. */
  rewind: (userMessageId: string) => Promise<RewindResult>
  /** Dry-run a rewind: what WOULD change (files + line stats), for a pre-confirm preview. */
  rewindPreview: (userMessageId: string) => Promise<RewindPreview>
  /** Fork the conversation into a new branch session ending at `upToMessageId` (a checkpoint
   *  user-message uuid). Returns the new session id to resume in a fresh tab; the original
   *  session/files are untouched (forks carry no undo history, so pair with rewind for code).
   *  `before: true` = 切到这条**之前**(✎ 改写重发,见 main/fork-point.ts),可能回 `fresh`。 */
  fork: (upToMessageId: string, title?: string, before?: boolean) => Promise<ForkResult>
  /** Tear the session down (abort + close the input stream). */
  end: () => void
  /**
   * 让这段活着的会话**重读技能目录**——用户在设置页新建/改写/删除/导入了一份自己的技能
   * (设计文档 §3.P1(c))之后调,不然要等下一次开新会话才看得见,是本仓
   * 最讨厌的那种静默失效(秘书那条已经这么做,见 butler-ipc.ts 的 `reloadButlerSkills`)。
   *
   * **可选,且目前只有本机(agent.ts)实现** —— 理由和 `setPermissions`/`setMcp` 不同:这次
   * 不是"远程需要而本机不需要",是反过来的已知缺口:远程会话的技能内容是 create 那一刻
   * 过 wire 打进 VM 的一份临时目录快照(见 `WireSkillPlugin`),控制协议的 `reloadSkills()`
   * 只会让 VM 里的 SDK 子进程重读**它本地那份**——不会重新从 mac 拉一次新内容,所以对远程
   * 会话调它不会出错但也不会生效。真要补上需要一条新的"重新推一份技能快照"控制消息,
   * 目前留作已知限制(见 设计文档 §3.P0′ 的"已知局限")。
   *
   * 调用方一律写成 `session.reloadSkills?.()`,且是 fire-and-forget(不阻塞 IPC 的返回)。
   */
  reloadSkills?: () => Promise<void>
  /**
   * 「记忆」表点开后的分项(SDK `getContextUsage({ detail: 'full' })`,零 token —— 走控制协议、不跑回合)。
   * null = 这次没测到(会话死了 / 老 CLI 不认 / 回包读不出总量),**绝不抛**。
   *
   * **可选** —— 老版本节点没有这条控制消息;调用方写 `session.getContextUsage?.()`,缺席按 null 处理。
   * ⚠️ `'full'` 实测要 3~11 秒(见 shared/agent.ts `ContextBreakdown` 头注为什么不用 summary),
   *    远程那条 wire 的超时要放得下它。
   */
  getContextUsage?: () => Promise<ContextBreakdown | null>
  /**
   * 单独停掉一个子代理 / 后台任务(SDK `stopTask`)。`taskId` 就是 subtask 事件里那个。
   * 停成功后 CLI 会发一条 status=`stopped` 的 task_notification,界面上那一行靠它翻状态 ——
   * 这里只回"请求发出去没有",不自己改界面状态(否则 CLI 没真停时界面会说谎)。
   * 绝不抛;**可选**,理由同上。
   */
  stopTask?: (taskId: string) => Promise<{ ok: boolean; error?: string }>
  /**
   * 「岔开问一句」(CLI `/btw`,SDK `askSideQuestion`):基于这段对话此刻的上下文答一句,
   * 不带工具、不写会话记录、不打断主回合(主回合在跑也能问)。`history` 是这个侧问窗口里
   * 之前几轮,续问用;`signal` abort = 人关掉了,落成 `cancelled`。
   * 绝不抛;**可选**,理由同上(老节点没有这条控制消息)。实现见 agent-helpers `askSideVia`。
   */
  askSide?: (question: string, history: SideQaTurn[], signal?: AbortSignal) => Promise<SideAnswer>
}

// ── 驱动契约 ──────────────────────────────────────────────────────────────────

/**
 * 控制面对每种引擎认的**唯一接口**:一个 harness → 一个 driver。
 *
 * driver 本身是**无状态**的(会话状态全在它产出的 `AgentSession` 里),所以 registry 里
 * 一种 harness 缓存一个 driver 实例就够。
 */
export interface HarnessDriver {
  /** 这个 driver 服务的 harness 记录(id/runtime/location/backend)。 */
  readonly harness: Harness
  /** 声明这种引擎支持哪些控制面能力,UI 据此降级(§5.1 #3)。静态、按引擎。 */
  capabilities(): HarnessCaps
  /** 开一段流式会话。`'local'`(Claude Code)这条要和抽象之前**逐字节等价**。 */
  createSession(config: SessionConfig, handlers: SessionHandlers): AgentSession
}
