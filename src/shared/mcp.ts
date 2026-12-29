// MCP (Model Context Protocol) server config — wire types shared across the bridge.
//
// The MAIN process owns the authoritative config + secrets; the renderer only ever
// sees an McpServerView (NO secret values — just which secret env names are set).
// v1 supports stdio servers (covers local servers like Trilium; SSE/HTTP later).

/**
 * Trust tier — drives how the permission pipeline treats this server's tools:
 *  - readonly: safe lookups (search/get) → plain confirm card, no "always allow"
 *  - office:   external side effects (send message, create doc) → irreversible, always confirm
 *  - ops:      production/ops actions → irreversible, always confirm (never auto-approved)
 *  - builtin:  Selena's OWN in-process tools (the 秘书 tool layer) → reversible local actions
 *              on Selena's own data; normal danger + an allowKey so "always allow" is offered.
 *              Reserved for the internal `selena` server — NOT selectable for user-added servers.
 * Unknown/unclassified servers are treated as the strictest (ops) — fail closed.
 */
export type McpTrustTier = 'readonly' | 'office' | 'ops' | 'builtin'

/**
 * 工具名里能出现的写法:别的字符全换成 `_`。Claude Code 报来的就是换过的 —— id 是 `cc:grafana` 的那台,
 * 工具叫 `mcp__cc_grafana__…`;Codex / Cursor 走我们自己的转接,是原样的 `mcp__cc:grafana__…`。
 */
export const mcpToolToken = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, '_')

/** 严 → 松。 */
const TIERS_STRICT_FIRST: readonly McpTrustTier[] = ['ops', 'office', 'readonly', 'builtin']

/**
 * `mcp__<server>__<tool>` 是哪一台、按哪一档管。两种写法都认(见 {@link mcpToolToken});一台都对不上回 undefined,
 * 调用方按最严的档处理。`tool` 不给 = `server` 就是完整的 id。
 *
 * 名字里自己带 `__` 的(`cc:db__prod`)会被从中间切开,所以拼回去按前缀比。能对上好几台时:名字取最长的那台,一样长
 * 就都写上(`cc:a` 和 `cc_a` 换过字符后同名,卡上不能只写一台);档位取最严的。
 */
export function findMcpServer(
  servers: ReadonlyArray<{ id: string; name: string; trustTier: McpTrustTier }>,
  server: string,
  tool?: string
): { name: string; trustTier: McpTrustTier } | undefined {
  const called = tool === undefined ? server : `${server}__${tool}`
  const spell = mcpToolToken(called) === called ? mcpToolToken : (id: string) => id
  const hits = servers.filter((s) => (tool === undefined ? called === spell(s.id) : called.startsWith(`${spell(s.id)}__`)))
  const trustTier = TIERS_STRICT_FIRST.find((t) => hits.some((s) => s.trustTier === t))
  if (!trustTier) return undefined
  const longest = Math.max(...hits.map((s) => s.id.length))
  return { name: [...new Set(hits.filter((s) => s.id.length === longest).map((s) => s.name))].join(' 或 '), trustTier }
}

/** Transport for an MCP server. v2 adds remote (sse/http) alongside local stdio. */
export type McpTransport = 'stdio' | 'sse' | 'http'

/** How the renderer submits a new/edited server (no secret values here). */
export interface McpServerInput {
  name: string
  transport: McpTransport
  /** stdio: launch command + args. */
  command: string
  args: string[]
  /** sse/http: server URL. */
  url: string
  /** stdio: non-secret env vars. */
  env: Record<string, string>
  /** sse/http: non-secret headers. */
  headers: Record<string, string>
  /** Secret NAMES (stored encrypted). Injected as env (stdio) or headers (sse/http). */
  secretEnvNames: string[]
  trustTier: McpTrustTier
  enabled: boolean
}

/** Global MCP flags (persisted in main). */
export interface McpFlags {
  /** Ops mode: when off, ops-tier tools are DENIED (not just confirmed) — §4.2. */
  opsMode: boolean
  /** Load skills from Selena's local skills plugin dir (userData/skills-plugin). */
  skillsEnabled: boolean
  // `inheritCc`(继承 ~/.claude.json 的 MCP)已经砍掉了(设计文档 §10 第 4 条,
  // 拍板 (a))——配置真相现在只有 mcp.json 一处,`~/.claude.json` 平时改什么都不会自动影响
  // Selena。想同步就手动点设置页的按钮(`main/mcp.ts` 的 `syncClaudeCodeServers()`,§10 第 11
  // 条),不是升级时才跑一次的自动迁移。
}

/**
 * 点一次「从 Claude Code 同步」按钮的结果(§10 第 11 条)。三个数组按名字分类,renderer 直接
 * 拼一句话给用户看,不用再落一个「提示文件」下次开设置页才读到。`servers` 是同步之后最新的
 * 完整列表——和 `add`/`toggle`/`remove` 那几个 IPC 一样,把"变更后的真相"和"这次做了什么"
 * 一起带回去,省一次额外的 `list()` 往返。
 */
export interface McpSyncResult {
  /** 新加进 mcp.json 的服务器名字(不含 `cc:` 前缀,给用户看的原名),默认已开启。 */
  added: string[]
  /** `~/.claude.json` 里有,但 mcp.json 里已经有同 id 的了(上次同步过 / 用户自己手动加过)——跳过。 */
  alreadyPresent: string[]
  /**
   * 被别的东西取代而跳过的服务器:`by` 是取代方(插件 `tools.supersede` 登记的插件名),`reason` 是它给的一句话。
   * 比如某个 IM 的 MCP 服务一直报授权错误码,同步进来只是徒增一条打不通的。
   */
  skipped: Array<{ name: string; by: string; reason: string }>
  /** 同步之后 mcp.json 的完整列表(含本次新加的)。 */
  servers: McpServerView[]
}

/** What the renderer sees back — the input plus an id and which secrets are stored. */
export interface McpServerView extends McpServerInput {
  id: string
  /** Subset of secretEnvNames that currently have an encrypted value on disk. */
  secretsSet: string[]
}

/**
 * 一个 MCP 服务器在**项目层**(设计文档 §6.5.3/§6.6③)是开是关。
 * ∩ 交集语义里"项目 → 全局"这一段:项目层写了就听项目层的,没写就跟随全局那份 `enabled`。
 *
 * ⚠️ 只做这一段,不是完整的 §6.5.3 交集链 —— 全局/节点层还没并进这条链(节点层的编辑器
 * 没做,全局层还是 `mcp.json` 里那个更早的 per-server `enabled`),链的其余部分等那两层
 * 真正搬进来的那天再补。今天调用方(工具条项目药丸)手里只有这两层,写成通用签名是为了
 * 那天补链时这个函数不用换个名字。
 */
export function resolveProjectMcp(server: { id: string; enabled: boolean }, projectLayer: { mcp?: Record<string, boolean> } | undefined): boolean {
  return projectLayer?.mcp?.[server.id] ?? server.enabled
}

/**
 * 同上,补一层:**会话 → 项目 → 全局**(§6.5.3 交集链里已经真正落地的那两级 + 会话层)。
 * 哪层写了就听哪层的,越靠前越优先——会话层的显式覆盖压项目层,项目层压全局 `enabled`。
 *
 * ⚠️ 2026-09-01 真 bug 的回归:之前会话 MCP 列表 UI(`App.tsx` 的 `McpChip`)和真正建会话的
 * `main/mcp.ts` `buildMcpServersForWire` 都是各自写的 `sessionLayer?.mcp?.[id] ?? server.enabled`
 * ——直接跳过了项目层,导致项目层关掉的 MCP 在新会话里"又跟随全局开了"。两处现在都改成调
 * 这一个函数,不再各写一份判据。
 */
export function resolveSessionMcp(
  server: { id: string; enabled: boolean },
  projectLayer: { mcp?: Record<string, boolean> } | undefined,
  sessionLayer: { mcp?: Record<string, boolean> } | undefined
): boolean {
  const sess = sessionLayer?.mcp?.[server.id]
  if (sess !== undefined) return sess
  return resolveProjectMcp(server, projectLayer)
}

/** Whether the OS-backed secret store is usable (safeStorage). If false, the UI must
 *  warn that secrets can't be saved securely and offer session-only / refuse. */
export interface McpSecretsStatus {
  available: boolean
}

/**
 * 逐项的**上下文占用**归因 —— `q.getContextUsage()` 的产物,回答"技能/外部工具各自吃掉多少
 * 提示词额度"。技能和 MCP 工具攒起来是会膨胀的,而在此之前这件事**在任何地方都看不见**:
 * 面板只报"加载了 22 份技能",不报那 22 份合起来是 2859 tokens。
 *
 * ⚠️ 口径是 `detail:'summary'`(本地估算),**不是**逐类真数的 `'full'`。实测三趟
 * (e2e/labs/_context-usage-probe.mjs):
 *   · 逐份技能的 token —— summary 与 full **逐条完全相同**;
 *   · 逐个 MCP 工具    —— summary 低约 4%(489/93 → 469/89),相对大小不变;
 *   · 而**聚合**类别差得离谱(System tools 11377 vs 7299,+56%)——所以聚合值**不进这个类型**,
 *     免得哪天有人拿它去跟 `/context` 对数、对不上还查不出为什么;
 *   · 耗时 14~273ms vs 3.2~10.9s。后者的方差会把 refreshCapabilities 的 20s 预算推到超时边缘
 *     (那一趟里已经有 settleMcpStatus 的 6s),超时的后果是面板退回旧快照 —— 即面板说假话。
 * 所以这里的数是**量级与排序**可信,不是精确值。界面必须把"约"字说出来。
 */
export interface ContextCost {
  /** 真正进了上下文窗口的估算总量(**不含** deferred 的那部分)。 */
  totalTokens: number
  /** 这次测量对着的窗口大小。 */
  maxTokens: number
  /**
   * 被 tool search 挡在窗口外的工具 schema 合计 —— **不计入 `totalTokens`**。
   * 实测对得上:2973+7299+662+2859+8 = 13801 = total,而 deferred 的 13074+582 在这之外。
   * 这个数就是"分层加载省下了多少",是这一整块最值得看的一个数。
   */
  deferredTokens: number
  /** 每份技能的 frontmatter 占多少(`name` 带 `<plugin>:<slug>` 前缀,同 `Capabilities.skills`)。 */
  skills: { name: string; tokens: number }[]
  /**
   * 每个 MCP 工具的 schema 占多少。`loaded:false` = 当前被 deferred(只有工具名进了提示,
   * schema 要模型调 ToolSearch 才拉)—— 所以这个数是"**要是**加载进来会花多少",
   * 不是"现在正在花"。两者在界面上必须分得开。
   */
  mcpTools: { name: string; server: string; tokens: number; loaded: boolean }[]
}

/**
 * A read-only snapshot of what Selena's embedded agent can ACTUALLY use — sourced
 * from the SDK's `system/init` message (the ground truth for a session), NOT a
 * hand-maintained list. Surfaced in Settings so the user can see the real toolbox:
 * built-in tools, loaded skills, subagents, wired MCP servers (with live status),
 * slash commands, plus the active model + permission mode. Fields mirror the init
 * message; `ok` is false when no snapshot could be gathered (probe failed/timed out).
 */
export interface Capabilities {
  /** Built-in tool names (Read/Write/Edit/Bash/WebSearch/Task/…). */
  tools: string[]
  /** Skill names loaded into the session (Selena's local skills plugin + preset). */
  skills: string[]
  /** Subagent names invokable via the Agent tool. */
  agents: string[]
  /** MCP servers wired into the session, each with its live connection status.
   *  status ∈ connected | failed | needs-auth | pending | disabled (SDK union);
   *  `error` is present when status is 'failed'.
   *
   *  ⚠️ `name` here is the **registration key** (`Options.mcpServers` 那个 Record 的 key,
   *  也就是 `McpSpec.id`),不是用户在设置里填的显示名(`McpSpec.name`)——SDK 的
   *  `system/init`/`mcpServerStatus()` 从不知道显示名这回事。按 id 关联,别按 name 关联。
   *
   *  `toolCount` 只有 `mcpServerStatus()`(控制协议,q.mcpServerStatus())答得出来,`init`
   *  消息里没有——所以跟 `status` 一样,是"最近一次真会话/『刷新』现查"的产物,不是随时都有。 */
  mcpServers: { name: string; status: string; error?: string; toolCount?: number }[]
  /** Slash commands the agent recognizes. */
  slashCommands: string[]
  /** Plugins loaded for the session. */
  plugins: { name: string }[]
  /** Model id this session runs on. */
  model: string
  /** Permission mode (default/plan/acceptEdits/…). */
  permissionMode: string
  /** Bundled claude-code binary version. */
  version: string
  /** true when the snapshot is real; false = nothing could be gathered. */
  ok: boolean
  /**
   * ISO —— 这份快照取自哪一刻的那段对话。
   *
   * 为什么要它:快照不再是"点一下就现探"(那条路要真发一次请求,见 main/agent.ts
   * capabilitiesSnapshot 的注释),而是**最近一段主对话**留下的。既然可能是几天前的,
   * 界面就必须把时间说出来 —— 否则用户没法判断这份清单还算不算数。
   */
  capturedAt?: string
  /**
   * 逐项上下文占用({@link ContextCost})。**可缺**:只有走过「刷新」(refreshCapabilities)
   * 才拿得到 —— `system/init` 消息里没有这一段,所以从真对话捡来的快照上它是空的。
   *
   * 缺的时候界面**留白**,不要显示 0 —— "没测过"和"不占地方"长得一模一样,而后者是假话。
   */
  contextCost?: ContextCost
}
