// The AgentEvent stream contract — Selena's OWN friendly event union plus the payload
// types only it uses. Split out of shared/agent.ts (P-step 7) because this union is the
// lockstep-edit hotspot: adding a variant here also touches AGENT_EVENT_KINDS (now
// right below the union — it used to be hand-copied into preload/guards.ts) and
// translateSdkMessage (main/agent.ts). Keeping it in its own
// file localizes that churn so it stops colliding with unrelated wire-type edits.
//
// Re-exported from shared/agent.ts, so existing `import { AgentEvent } from
// '.../shared/agent'` sites keep working unchanged. Every field stays cloneable —
// contextBridge only proxies plain values.

import type { BgNote } from './bg-note'
import type { HarnessRuntime } from './engine-types'

/** 后台任务回报落在哪:`wake` = 它叫醒了她、起了新的一轮;`mid` = 她正忙时插进来的。 */
export type BgNotePlace = 'wake' | 'mid'

/** 见 `notice` 事件上 `noticeKind` 那段。缺席(= 普通系统状态话)是刻意没有名字的一档。 */
export type NoticeKind = 'progress' | 'guard'

/** `guard` 那档卡片下半的一行:`cwd /Users/…`。`k` 是极短的字段名,`v` 走等宽。 */
export interface NoticeMeta {
  k: string
  v: string
}

/**
 * main 在广播口(fanout.ts 的 `broadcast`)给**会长出时间线条目的那几类** agent 事件盖的时刻
 * (epoch ms)。只在 main 盖一次:渲染层补齐 backlog 时重放的是同一个对象,拿到的仍是原始时刻。
 *
 * 刻意**不**并进 `AgentEvent` 的每个分支:它不是事件内容,是信封上的邮戳;而且 `auto-resume`
 * 已经有一个意思完全不同的 `at`。读的地方写 `AgentEvent & AgentEventStamp`。
 * 缺席(老节点、测试里直接 reduce 的事件)= 不知道,渲染层不画时间。
 */
export interface AgentEventStamp {
  ts?: number
}

/** 盖 `ts` 的那几类 —— 只收会**新建**时间线条目的(提问、正文、思考、工具卡、清单、状态话、
 *  结局)。delta 只有每段第一条会建条目,但分不出哪条是第一条,所以整类都盖(十几个字节)。 */
export const STAMPED_AGENT_EVENT_KINDS: ReadonlySet<string> = new Set([
  'user',
  'assistant-text',
  'assistant-delta',
  'thinking-start',
  'thinking-delta',
  'thinking',
  'tool',
  'todos',
  'notice',
  'result',
  'checkpoint',
  'bg-note'
])

/** 盖戳:命中 `STAMPED_AGENT_EVENT_KINDS` 且还没有 `ts` 的,返回带 `ts` 的**新对象**(不改原对象 ——
 *  发事件的那一方可能还拿着它);别的原样返回。已有 `ts` 的不覆盖:那是更早一跳盖的,更接近真相。 */
export function stampAgentEvent<T>(payload: T, now: number): T {
  if (!payload || typeof payload !== 'object') return payload
  const p = payload as { kind?: unknown; ts?: unknown }
  if (typeof p.kind !== 'string' || !STAMPED_AGENT_EVENT_KINDS.has(p.kind) || typeof p.ts === 'number') return payload
  return { ...payload, ts: now }
}

/**
 * A single friendly, structured event emitted by the agent loop.
 *
 * Every variant carries `runId` so concurrent / interrupted / replayed runs can
 * be attributed correctly on the renderer side (M1-BACKLOG B5). `main` is the
 * sole trusted sender.
 */
export type AgentEvent =
  /**
   * First `system`/`init` message — records the resumable session id.
   * `meta` carries the init facts the「技术信息」panel surfaces (E17); absent on old logs.
   *
   * `accountId` = **建这段会话那一刻解析出的账号**(ipc-context 的 `makeSession` 盖章,和
   * `sdkEnvOptions()` 组进子进程 env 的是同一次解析)。账号没有热切换机制,所以渲染层要显示
   * "这段对话此刻在烧谁的额度"只能靠这个章 —— 它自己按项目配置现算的答案答的是"这个项目
   * **现在**配的是谁",改绑之后两者就分家了(2026-09-04 那次 chip 显示错账号的根因)。
   * 老日志/老节点没有这个字段 ⇒ 渲染层退回"按配置现算"的旧行为。
   *
   * ⚠️ 这条**每一轮**都来一次,不是一个 CLI 进程一次 —— `system/init` 是"at the start of each
   * turn"(`sdk.d.ts` 的 SDKSystemMessage)。`procStart` 才是"这个 CLI 进程刚起来":只有进程的
   * 第一条 init 为 true。后台电平(`bg-tasks`)按进程清零**只能**认它 —— 2026-10-30 之前五个
   * 消费方都拿每一条 `session` 清零,于是后台子代理跑着时用户追问一句(或者其中一个子代理
   * 收工、CLI 自己起一轮通知),标签上那圈慢转就灭了,而活还在跑、电平不变就不会再发。
   * 缺席(老节点)⇒ 消费方照旧清零:宁可偶尔不亮,也别引入一个灭不掉的灯。
   */
  | {
      kind: 'session'
      runId: string
      sessionId: string
      meta?: SessionMeta
      accountId?: string
      procStart?: boolean
      /**
       * 这段 CLI 进程起来时灰字开没开(额度闸,`shared/prompt-suggest-gate.ts`)。同 `accountId`
       * 一处盖章、spawn 时定死:`'off'` 的会话之后额度回落 / 设置调高也不会恢复,输入框要能说出这件事。
       * 缺席 = 没表态(用量判不了,走的是 CLI 自己那道闸)。
       */
      suggestGate?: 'on' | 'off'
      /**
       * 这段会话**是哪个引擎写的**(ipc-context 的 `makeSession` 盖章,和 `accountId` 同一处)。
       * 渲染层存进 `Tab.runtime` / `PersistedTab.runtime`,用来按会话的引擎读能力和模式
       * (设计文档 §4.6)。缺席(老节点/老日志)= Claude Code。
       */
      runtime?: HarnessRuntime
    }
  /**
   * The session's display title refreshed from the SDK's persisted metadata (E15):
   * the CLI auto-generates a summary for each conversation; when it appears (or
   * improves), main pushes it here so the tab retitles from "first words…" to a
   * real one-line summary. May fire multiple times as the summary refines.
   */
  | { kind: 'title'; runId: string; title: string }
  /**
   * 用户说的一句话。
   *
   * ⚠️ **这条以前不存在** —— 用户气泡一直是渲染层本地加的,于是"事件流"只描述了 AI 那一半。
   * 一块屏幕时看不出问题;两块屏幕时,你在手机上说的话桌面完全看不见,那边只剩她在自言自语。
   * 补上之后,**事件流本身就是这段对话的完整描述**。
   *
   * `echoId` 是发送方给的:发的那一端已经乐观地画了气泡,收到同 id 的回声就跳过 ——
   * 于是本地零延迟(main 卡住也不会让你刚打的字消失),别的端照常收到。
   * 目前只有秘书那条路在发(主对话是第 4 期)。
   */
  /**
   * `imageIds` 是这几张图的 **content-id**(边车图库的文件名)。
   *
   * ⚠️ 为什么不只给张数:手机端拿张数只能显示一行「🖼 N 张图」,真图要等这一轮**落盘**、
   * 下次打开那段对话才看得见 —— 用户报的"手机上看不到图"有一半就是这个。id 是内容寻址的
   * (sha256),所以 main 这边 `saveImages` 算出来的和渲染层自己存出来的**必然是同一个**,
   * 存两遍也只是同一个文件(saveImages 按内容哈希去重)。
   */
  | { kind: 'user'; runId: string; text: string; images?: number; imageIds?: string[]; echoId?: string }
  /**
   * A complete chunk of Claude's prose (authoritative — finalizes any streamed bubble).
   *
   * `uuid` = 产出它的那条 SDK `assistant` 消息自己的 uuid(设计文档 §2/C 批)——
   * 不是内容的一部分,只为将来可能到来的 `retract` 事件(见下方)把它认出来、撤掉。
   * 缺席就当"这条不可撤回"(旧会话历史 / SDK 没带这个字段)。
   */
  | { kind: 'assistant-text'; runId: string; text: string; uuid?: string }
  /** An incremental prose token for live streaming (C1). Renderer appends to the open bubble. */
  | { kind: 'assistant-delta'; runId: string; text: string }
  /** An incremental extended-thinking token for live streaming (C1/C2). */
  | { kind: 'thinking-delta'; runId: string; text: string }
  /** A `thinking` content block opened (content_block_start, type=thinking): the model
   *  started reasoning. Opens a live「思考中…」timeline node whose token count ticks via
   *  `usage.thinkingTokens`. The raw thinking text stays hidden by the CLI. */
  | { kind: 'thinking-start'; runId: string }
  /** The `thinking` content block closed (content_block_stop): reasoning ended. Seals the
   *  node into VS Code-style「思考了 Ns」(the elapsed duration). */
  | { kind: 'thinking-stop'; runId: string }
  /**
   * A tool call. `label` is present-tense human language (never the raw name);
   * `tool` is the raw SDK tool name and `detail` the raw command/args. The desktop
   * timeline renders from `tool` + `detail`; `label` is for surfaces that want plain language.
   * VS Code CC-style rendering data: `change` (on start, Edit/Write/MultiEdit)
   * feeds the red/green diff card; `output`/`isError` (on done, Bash/MCP) feed
   * the IN/OUT box. All texts are capped in main before crossing IPC.
   */
  | {
      kind: 'tool'
      runId: string
      toolUseId: string
      tool: string
      status: 'start' | 'done'
      label: string
      detail?: string
      /**
       * The model's own one-line description of the call (the Bash/Task tools carry a
       * `description` input), e.g. "Find keyboard shortcut interception in index.ts".
       * Shown as the header subtitle (VS Code CC style) — far more informative than
       * the generic category title. Start events only; capped in main.
       */
      brief?: string
      /**
       * A compact, VS Code-plugin-style digest of the call's key arguments, shown after
       * the tool name in the timeline instead of a raw JSON dump — e.g. Read →
       * "App.tsx (lines 12-40)", Grep → "pattern in src". Start events only; capped in
       * main. Empty/absent ⇒ the row falls back to the category title.
       */
      argSummary?: string
      /** Structured file change (start events of Edit/Write/MultiEdit only). */
      change?: ToolFileChange
      /** 结构化待办改动(start events of `mcp__selena__*` 待办工具 only)→ 领域卡。 */
      taskChange?: ToolTaskChange
      /**
       * The file (and optional line span) a Read/read-like tool touched, so the renderer can
       * make the timeline row a click-to-open link that jumps the editor to — and selects —
       * that exact range. `startLine`/`endLine` are 1-based, inclusive; absent ⇒ open at top.
       * Start events only. (Edit/Write already carry `change.filePath`; this is for Read.)
       */
      fileRef?: ToolFileRef
      /** Trimmed tool_result text (done events of Bash/MCP tools only). */
      output?: string
      /** True when the tool_result carried is_error. */
      isError?: boolean
      /** Start events only —— 同 `assistant-text` 上的 `uuid`,产出这次工具调用的那条 SDK
       *  assistant 消息自己的 uuid(设计文档 §2/C 批)。 */
      uuid?: string
    }
  /**
   * A friendly, non-transcript status line — onboarding guidance, stops, soft errors.
   *
   * `detail` = **机器原文**(CLI 的 stderr 尾巴之类),给排错用,默认折叠。`text` 那句永远是人话,
   * 两者的分工不许含糊:把机器串塞进 `text` 就是 2026-08-29 那次「VM 里连不上,界面只有一句
   * 英文 Request timed out」的成因 —— 用户看到的是一句没有上下文的机器话,而真正有用的
   * 「Failed to connect to api.anthropic.com: ETIMEOUT」在 stderr 里被丢掉了。
   *
   * ⚠️ 只在**真有东西可看**时带上它。空字符串/占位符会让界面上多一个点开来什么都没有的「详情」,
   *    那比没有更糟(训练用户不再点它)。
   * ⓘ 不进历史存档:落盘的会话行只存 `text`(见 chat-log.ts 的 fromLines)。刷新后详情消失是
   *   刻意的 —— 它是**当场排错**用的,不是对话内容。
   */
  | {
      kind: 'notice'
      runId: string
      level: 'info' | 'warn' | 'error'
      text: string
      detail?: string
      /**
       * 这句话是**哪一类**(2026-09-17 加)。`level` 只说轻重,而时间线上这 13 处来源的话
       * 性质差得很远 —— 「正在载入历史…」和「她在你机器上跑了一条没弹卡的命令」在此之前
       * 是同一档灰字淡框。
       *
       *  · `progress` —— 正在做,做完就过去了(载入历史 / 整理记忆中)。轨上是空心慢脉冲点。
       *  · `guard`    —— **发生在这台机器上的、有权限含义的事**(免确认放行 / 红线拦截 /
       *                  开始执行)。轨上是金色点,正文渲染成一张有结构的小卡(见 `meta`)。
       *  · 缺席       —— 系统插的一句普通状态话(已停止 / 换了模型 / 整理完了)。这是默认档,
       *                  **落盘的老历史全落在这儿**,所以它必须是"什么都不标也说得通"的那一档。
       *
       * ⚠️ 不复用外层那个 `kind`(它已经被事件类型占了),也不要把这三档塞进 `level` ——
       *    `guard` 不是"更严重的 info",两者是正交的:一次被拦下的红线是 guard + info,
       *    一次同步失败是 guard + error。
       */
      noticeKind?: NoticeKind
      /**
       * `guard` 那档的结构化字段,按顺序画在卡片下半:cwd / 命令 / 理由。
       * 纯展示,**不参与任何判定** —— 判定早在 main 侧做完了,这里只是把已经发生的事说清楚。
       */
      meta?: NoticeMeta[]
    }
  /**
   * 认证挂了(登录过期 / 没登录),这一轮跑不下去 —— 渲染层收到就**把登录窗口弹出来**。
   *
   * 为什么要单独一条事件、而不是靠 `notice` 的文字:CLI 把这件事当一句普通 assistant 正文吐
   * (见 main/agent-helpers 的 `isAuthExpiredText`),一句英文躺在对话里,用户除了干瞪眼没有下一步。
   * 这条是**信号**,配套的人话由同一轮的 `assistant-text`/`result` 负责说。
   *
   * ⚠️ 收的时候**别按 runId 过滤**:秘书那条路的 runId 是 BUTLER_RUN_ID,而登录框在 App 上;
   * 按 tab 过滤等于"秘书撞上登录过期时永远弹不出来"—— 用户报的就是秘书先撞上的那次。
   */
  | {
      kind: 'auth-required'
      runId: string
      /**
       * **哪台机器**的凭据挂了。缺席 = 这台 mac 自己那份(Selena 的 `claude-home`,
       * `main/claude-auth.ts`);有值 = 那台远程执行节点里的 `~/.claude`。
       *
       * ⚠️ 这一格决定「弹哪个窗口」,而弹错的代价是**人怎么做都修不好**:mac 上那个登录终端登的
       * 是 mac 那份凭据,对 VM 里的会话一点用没有 —— 2026-09-03 用户实测的正是这条(VM 项目在
       * 前台时那个登录框既登不上、登上了也不解决问题)。所以渲染层见到有值时**不许**弹 mac 的
       * 登录框,只指路到「设置 → 连接 → 节点 → 打开向导 → 第 ④ 步『VM 里登录 Claude』」。
       *
       * 谁填:**控制面**(`harness/remote-client.ts` 收到节点那条事件时补上)。节点自己填不了 ——
       * 它不知道自己在这台 mac 的引擎表里叫什么 id。本机那条压根不填(缺席即本机)。
       */
      harnessId?: string
      /**
       * 哪个引擎的登录挂了。缺席 = Claude Code。别的引擎有值:登录框登的是 Claude 账号,对它没用,
       * 渲染层只在用这台节点的项目里挂一条横幅,指去设置。
       */
      runtime?: HarnessRuntime
    }
  /**
   * The conversation was just compacted (a `compact_boundary`, manual or auto). Signals the
   * renderer to DROP the last `contextTokens` reading (③): the pre-compact turn's context
   * size is huge (compaction had to read the whole history) and now stale, so leaving it in
   * place shows a false "still ~full" gauge right after 整理. Cleared to undefined; the next
   * real turn's usage frame repopulates it with the true, smaller post-compact size.
   */
  | { kind: 'compacted'; runId: string }
  /**
   * 整理记忆**正在进行**(`active:true` 开始 / `false` 结束)。和上面那条 `compacted` 是两件事:
   * 那条是"压完了,把陈旧读数丢掉";这条是"这几十秒里她在干什么"。
   *
   * 为什么必须有它(两个都是实测过的坑):
   *  ① **界面上什么都没有。** 压缩期间 SDK 一条消息都不发 —— 手动 `/compact` 那一轮从头到尾
   *     只有开头一条 `system/status status:'compacting'`,直到几十秒后的 `compact_boundary`。
   *     状态栏只能显示"AI 正在思考…",而她其实在读整段历史写摘要。
   *  ② **首响应看门狗会误报。** 它判的正是"发出一轮后到点(见 agent-stall.ts 的 `stallMs`)
   *     一个实质事件都没有" —— 而压缩本来就要跑几十秒到几分钟(150K 窗口)。收到这条,
   *     agent.ts 让看门狗下岗、压完再上弦。
   *
   * 数据源:`system/status` 的 `status:'compacting'`(开始)与 `compact_result`(结束),
   * 两者都在同一条通道上,见 agent-translate 那两段。
   *
   * `etaMs`(只在 `active:true` 上)= 这次预计要多久,给进度条标定读数用。**它不是翻译层算的**
   * (翻译层是纯函数,不认磁盘):由 agent.ts 的 emit 出口贴上,值来自 main/compact-eta.ts
   * 学到的本机耗时。缺席时渲染层退回 DEFAULT_COMPACT_ETA_MS。
   *
   * `ok`(只在 `active:false` 上)= 这次压成功了没有。`false` 只在 `compact_result:'failed'`
   * 那一路出现,缺席按成功算(自动压缩这一路只有 compact_boundary,那本身就是成功的证据)。
   * 两个用处:① 失败那次的耗时不能记进"压一次要多久"的历史(它可能 3 秒就被 hook 挡回来);
   * ② 渲染层收工时把条子推满 100%,失败时不推 —— 那会是句假话。
   */
  | { kind: 'compacting'; runId: string; active: boolean; etaMs?: number; ok?: boolean }
  /** End of a round. `ok` reflects the SDK result subtype (success vs error_*). */
  | { kind: 'result'; runId: string; ok: boolean; summary: string }
  /**
   * Authoritative "is the agent working" signal (drives the Stop button / spinner).
   *
   * ⚠️ `busy:false` **不等于「这一轮结束了」**。自动压缩发生在一轮**中间**,而它的收尾
   * (agent-translate 里那条 compact_result 安全网)也要把 busy 清掉 —— 否则手动 `/compact`
   * 之后输入框一直转圈、「整理记忆」点不动。于是那一下会伪造出一个"轮结束"的边沿:渲染层
   * 落一张「本轮小结」卡、再弹一条「任务完成」通知,而她其实马上就接着干了(2026-08-17 用户
   * 实测截图:小结卡 + 完成通知,紧跟着"思考了 1 秒")。
   *
   * `reason` 就是给这种**不是真结束**的 busy:false 打的标 —— 收的人照常清 running(输入框
   * 得能用),但别把它当成一轮的终点。不带 `reason` 的才是真终点。
   *
   * `turnEnd`(只在 `busy:false` 上)= **权威的**收工:主进程收到 SDK 的 `result` 帧(成功、
   * 报错、中断都算)、或者整条流已经结束/断开时才打。和上面那句"不带 reason 的才是真终点"
   * 不是一回事 —— SDK 的 `session_state_changed: idle` 也不带 reason,而它会在一轮**中间**来。
   * 渲染层拿它清 `lastLiveAt`(关标签那道宽限闸,见 close-grace)。
   * ⚠️ 别指望 `result` 事件来干这件事:成功的那一轮翻译层**根本不发** `result`(它只给报错
   *    冒泡,见 agent-translate),2026-10-30 之前那枚时刻就因此在每一轮成功收工后都挂着,
   *    聊完 5 分钟内关任何一条对话都被报成「正在跑」。
   */
  | { kind: 'busy'; runId: string; busy: boolean; reason?: 'compact'; turnEnd?: boolean }
  /** Extended-thinking prose — rendered default-collapsed as "AI 的思考" (C2).
   *  `uuid` 同 `assistant-text` 上那个,同一条 SDK 消息共用同一个值。 */
  | { kind: 'thinking'; runId: string; text: string; uuid?: string }
  /**
   * Token usage at a turn boundary (C1): `turnTokens` = this turn's real
   * input+output+cache-read+cache-creation tokens (the true amount the API
   * processed), taken from `modelUsage` so that subagent work is included —
   * `result.usage` sees the main line only; `sessionTokens` = running total
   * across the session.
   * `turnCostUsd`/`sessionCostUsd` mirror this in USD, derived from the SDK's
   * authoritative `total_cost_usd` (cache read/write already priced correctly).
   * Careful: that SDK field is SESSION-CUMULATIVE while `usage` is per-turn, so
   * `turnCostUsd` is the delta between consecutive results and `sessionCostUsd`
   * tracks the cumulative value — never a sum of `total_cost_usd` readings.
   * Emitted on every result (success and error); feeds the status line / turn summary.
   */
  | {
      kind: 'usage'
      runId: string
      turnTokens: number
      /** Tokens spent on extended thinking this turn (output_tokens_details.thinking_tokens,
       *  summed across the turn's model requests). The raw thinking text is hidden by the
       *  CLI, but this COUNT is reported per request — drives the live「思考中… · Nk tokens」
       *  node. Optional: absent on events built before this field existed. */
      thinkingTokens?: number
      sessionTokens: number
      turnCostUsd: number
      sessionCostUsd: number
      /** Input-side context size of this turn (input + cache-read + cache-creation) — i.e.
       *  how much the model actually saw, a proxy for "how full" the conversation is (③,
       *  the memory meter). On the result frame it's the authoritative per-turn reading
       *  (last `usage.iterations` entry). On live/mid-stream frames it's the input side of the
       *  latest MAIN-LINE request's `message_start` (2026-12-04 起;此前轮中间不带,长轮次里
       *  条子整轮冻住,68% 时就被 CLI 压缩了)—— absent until this turn's first request
       *  starts; the renderer forward-fills the last known value. */
      contextTokens?: number
      /** 主线这个请求**实际**由哪个模型在答。只有每个请求开头那一帧带(main/run-model.ts 认它)。 */
      model?: string
    }
  /**
   * 这个 CLI 进程的上下文天花板 ——「记忆」条的分母(main/agent-translate.ts `contextCeilingFromQuery`)。
   * 每条 `system/init` 之后问一次 `getContextUsage({detail:'summary'})` 得来,CLI 自己算好的数:
   * `autoCompact` 时是自动压缩触发点(`autoCompactThreshold`),关着时是窗口上限(`maxTokens`)。
   * 老 CLI / 老节点不发 —— 渲染层那时显示「—」,不按名字猜。**不落盘**:重启后是新进程,会重新问。
   */
  | { kind: 'context-ceiling'; runId: string; ceiling: number; autoCompact: boolean }
  /**
   * The agent's current task list (from the SDK `TodoWrite` tool, Q1). Rendered as a
   * default-collapsed checklist panel rather than a tool line. Each write replaces the
   * whole snapshot for the tab.
   */
  | { kind: 'todos'; runId: string; todos: TodoItem[] }
  /**
   * A restore point (SDK file-checkpointing, S6): after a turn changed files, this
   * marks a version the user can roll back to. `uuid` is the user-message id passed to
   * rewind; `fileCount` is how many files that turn touched.
   *
   * `files` 是**这一轮真正落盘的那些文件的绝对路径**(D 组:「一轮改了什么」的地面真相)。
   * 它比渲染层从工具卡上数出来的那份**全** —— 卡只认 Edit/Write/MultiEdit,而 Bash 里的
   * `sed -i`、`git checkout`、脚本生成的文件一样会进检查点。所以横条上那枚 ⛁ 的**条数**
   * 以它为准,`+x −y` 只能来自有卡的那几个(没有卡就没有 old→new 文本可数)。
   * ⚠️ 可选:2026-08-18 之前落盘的会话历史里没有这个字段,渲染层必须容得下它缺席。
   */
  | { kind: 'checkpoint'; runId: string; uuid: string; fileCount: number; files?: string[] }
  /**
   * File-rewind point (S6, VSCode-style): the current user turn's prompt was replayed by
   * the CLI (`replay-user-messages`) carrying `uuid` — the target for `rewindFiles(uuid)`
   * ("undo the file changes made since I sent this message"). The renderer attaches it to
   * that user bubble and offers 「恢复到此处」. (Supersedes the `checkpoint` card, which
   * relied on the `files_persisted` event that this CLI never emits.)
   */
  | { kind: 'rewindPoint'; runId: string; uuid: string }
  /**
   * **后台任务回报**(`<task-notification>`)真的送到了她手里 —— 时间线上的那枚小铃铛。
   *
   * `place`:
   *  · `'wake'` —— 她本来闲着,是这条回报把她叫醒、起了新的一轮。实时流里没有对应消息,
   *    由 main/bg-note-live.ts 回读 jsonl 新增的行补发,**先于**这一轮的第一段正文。
   *  · `'mid'`  —— 她正忙时插进来的(CLI 的 replay,带 `origin.kind === 'task-notification'`),
   *    落在当时那次工具结果之后。
   *
   * ⚠️ 和 `subtask` 的 `phase:'notification'` 不是一回事:那条是 `system/task_notification`,
   *    前台长 Bash 也会发、而模型什么都没收到;这条只在模型**确实收到了**时才发。
   *
   * 字段形状和历史回放(transcript-parse 的 `bgnote`)一字不差 —— 两条路同一个 `parseTaskNotification`。
   */
  | { kind: 'bg-note'; runId: string; place: BgNotePlace; notes: BgNote[] }
  /**
   * **一段新的 SDK 会话开始了** —— 时间线上画一条分隔线,它上面那些话模型已经不记得了
   * (`mode: 'new'`),或者反过来:这一段是接着上面那些话继续的(`mode: 'resumed'`)。
   *
   * 只有秘书那条线发它,而且**只在会话真的建起来的那一刻发**(不是按下按钮的那一刻)——
   * 用户的原话是"注意下会话分隔线要始终表达真实会话分隔位置"。按下「新会话」却一句话
   * 都没说时不该有线:那时什么都还没换,SDK 子进程都还没起。
   *
   * 秘书的会话默认**不 resume**(她的需求很零碎,接上反而是负担),所以进程重启、改权限、
   * 重新登录都是真实的边界 —— 那几处也必须发这条,少一处线就在骗人。
   */
  | { kind: 'boundary'; runId: string; mode: 'new' | 'resumed' }
  /**
   * 子代理(`Task`/`Agent` 工具派出去的那个)的进度 —— 合并自 SDK 的四条消息
   * (`task_started`/`task_progress`/`task_updated`/`task_notification`,设计文档
   * §1.2 A 批)。同一个 `taskId` 上会连续收到好几条,渲染层按 `taskId` 合并成一张卡片,不是
   * 四种互不相干的通知——`phase` 只是标一下这次事件从哪条原始消息来,其余字段哪条消息带了就
   * 填哪些,缺席表示"这次没带这项",**不代表清空**(渲染层做合并,不是替换)。
   *
   * `skipTranscript` 命中时(SDK 原话:ambient/housekeeping task,应该从内联时间线里隐藏,但
   * 仍可以出现在一个任务面板里)——Selena 目前只有一个面板(不区分内联/面板两处),所以这条
   * 现在的处置是"照样收进面板,只是不在主气泡流里单独起一行"——面板本身就是那个"任务面板"。
   *
   * ⚠️ **没有连带打开 `forwardSubagentText`**:子代理自己的 assistant 正文依然不会流进来
   * (这条事件只是"进度摘要",不是"她说了什么")。打开那个开关、把子代理的原始对话正确嵌套
   * 显示是明显更大的一块 UI 工作,留作后续(见 设计文档 的相关记录)。
   */
  | {
      kind: 'subtask'
      runId: string
      taskId: string
      phase: 'started' | 'progress' | 'updated' | 'notification'
      toolUseId?: string
      description?: string
      subagentType?: string
      taskType?: string
      workflowName?: string
      status?: 'pending' | 'running' | 'completed' | 'failed' | 'killed' | 'paused' | 'stopped'
      totalTokens?: number
      toolUses?: number
      durationMs?: number
      lastToolName?: string
      summary?: string
      error?: string
      /**
       * 这件活是在**后台**登记的(派出去就不挡着主循环)。
       *
       * ⚠️ 两条来路,缺一条就等于没接:**首发在 `task_started`**(一起手就在后台 —— 子代理
       *    默认走这条),`task_updated` 的 patch 只负责"跑着跑着被挪到后台"那一种。
       *    2026-09-29 第一版只接了后者,于是最常见的那种从头到尾没人报过。
       *
       * ⚠️ 这是**这一件活**自己的属性,给卡片用。**别拿它去数"现在还有几件在后台跑"** ——
       *    那是电平,走 `bg-tasks`(下面那条),理由见那条的注释。
       */
      isBackgrounded?: boolean
      outputFile?: string
      skipTranscript?: boolean
      /**
       * 杂务任务(SDK 原话:每一条 `skip_transcript` 的,外加自动起的 live-update 监视器)。
       * SDK 明确要求 host **把它排除在活动指示器之外** —— 标签上那颗后台点就是活动指示器,
       * 不排掉的话秘书的后台巡检会把每一条对话都点亮,那颗点也就不再有信息量了。
       */
      ambient?: boolean
    }
  /**
   * **此刻还活着的全部后台任务**(SDK 的 `background_tasks_changed`)。成员变了就发一条
   * (起了、完了、被杀、前台活被挪到后台,或者某条的 `ambient` 翻转)。
   *
   * ── 为什么要单独有这条,而不是拿 subtask 的边沿自己数 ────────────────────────────
   * SDK 把这两者的区别写在类型注释里,原话:这是一条 **level**(电平),不像
   * `task_started`/`task_notification` 那对 **edge bookends**(边沿收发);只需要知道
   * "还有没有后台活在跑"的消费方应该**每次整盘替换**,而不是去配对边沿 ——
   * "so a **missed bookend cannot wedge a stale running indicator**"。
   *
   * 2026-09-29 真机踩的就是这句话:第一版按边沿数,某一轮子代理的收边没到,标签上那颗点
   * 就永远卡在亮着 —— 而这颗点一亮,⌘W 每次都要走一遍 8 秒宽限期,等于把两个功能一起废掉。
   *
   * ── 用它的三条纪律 ──────────────────────────────────────────────────────────
   * ① **替换,不合并**:收到就把整个集合换掉。
   * ② **别和边沿流对账**:载荷里只有 id,SDK 明说两条流的先后顺序不保证,拿 `max()` 之类
   *    去"兜底"只会把上面那个卡死的毛病原样请回来。
   * ③ **CLI 进程重启要归零**:这条电平是**按进程**的,启动时不发任何东西。归零挂在
   *    `session` 事件上,但**只认 `procStart !== false` 的那条** —— `system/init` 每轮都来,
   *    拿每一条都清零会把还在跑的后台活抹掉(2026-10-30,见 `session` 的注释)。
   *
   * `ambient` 的那些照收(卡片可能要用),**但不进活动指示器** —— SDK 的要求,见同名字段。
   *
   * ── 这条电平自己丢一帧怎么办(2026-10-09 补)──────────────────────────────────
   * 纪律②把"用边沿去纠正电平"这条路堵死了,而电平**也会丢**:最后那份空快照没到,指示器就
   * 一直亮着,没有任何东西能推翻它(用户 2026-10-09 报的)。出路不是自己发明判据 —— SDK 在
   * 同一段文档里给了补拍入口:**重发一次 `initialize` 控制请求**(`Query.reinitialize()`),
   * CLI 会在成功响应后面紧跟一份当前集合的快照,**哪怕是空集**。主进程那把看门狗(两条
   * driver 共用,见 `main/agent-bg-resync.ts`)在"这段会话彻底静默够久"时打一发,拿回来的
   * 快照原样走这条通道。消费方不用改,也**不许**因此去碰纪律②。
   */
  | {
      kind: 'bg-tasks'
      runId: string
      tasks: { taskId: string; taskType: string; description: string; ambient?: boolean }[]
    }
  /**
   * 一个长工具调用"还活着"的心跳,或者它内部的子代理正在重试(`tool_progress`,
   * 设计文档 §1.2 A 批)。**瞬时**,同 `assistant-delta`——不进持久化的对话
   * 记录(chat-log.ts 的 fromLines 不认这个 kind),只用来给时间线上那一行**已经存在**的
   * `tool` 卡片贴一个"12s 还在跑"/"重试中 (2/5)"的活体标记,刷新后这个标记自然消失
   * (下次重新执行才会有新的心跳)。按 `toolUseId` 找那张卡片,找不到就丢弃(卡片可能已经
   * seal 过、或者这是子代理内部工具的心跳而 Selena 没显示嵌套卡片——两种都不该报错)。
   * Codex 不发这种心跳,那边是 Selena 自己数的秒(codex-heartbeat.ts):只说明还没收到结束。
   */
  | {
      kind: 'tool-heartbeat'
      runId: string
      toolUseId: string
      elapsedSeconds: number
      heartbeat?: boolean
      retry?: { attempt: number; maxRetries: number; errorCategory: string }
    }
  /**
   * 撤回一批"已经发到界面上"的消息——设计文档 §1.2/§2 的 C 批,来自
   * `assistant.supersedes`(实时,新消息一到就撤旧的)和/或
   * `system/model_refusal_fallback.retracted_message_uuids`(收尾,完整审计记录;跟前者
   * 描述同一批 uuid,SDK 原话两者"幂等")。`uuids` 对上哪条聊天项**当时产出它**的那条
   * SDK 消息的 `uuid`(见 `assistant-text`/`thinking`/`tool` 上的同名字段),命中就整条从
   * 时间线里移除——不是留个"已撤回"的占位:这本来就是模型被拒答之后作废的半句话,不是
   * 用户需要知道"这里曾经有什么"的场景。
   *
   * 幂等:找不到匹配项(已经被移除过、或者这条聊天记录是撤回生效之前的旧存档)是空操作,
   * 不报错。
   */
  | { kind: 'retract'; runId: string; uuids: string[] }
  /**
   * 子代理**自己说的话**(设计文档 §7 A′ 批)——`forwardSubagentText` 打开
   * 之后,子代理内部的 text / thinking / 工具调用都会作为普通 `assistant`/`user` 消息流进来,
   * 靠 `parent_tool_use_id` 非空来区分。这条事件就是"那些消息"的归属化封装。
   *
   * `parentToolUseId` **就是**主线时间线上派出它的那次 `Task`/`Agent` 调用的 `toolUseId`
   * (SDK 原话:non-null when the message was produced inside a subagent started by that
   * tool_use)——两边天然同一个 id,渲染层直接拿它找那张卡,不需要额外的映射表。
   *
   * ⚠️ 为什么不复用 `assistant-text`/`thinking`/`tool` 再加个字段:那三条事件在渲染层各自有
   * "接到就往主时间线尾巴上追加/合并"的语义(还牵着流式气泡的收敛、思考节点的开合)。子代理的
   * 正文**绝不能**走那条路——它会把子代理说的话混进主线气泡里,正是这块当初被推后的原因。
   * 单独一条事件,渲染层单独一条分支,主线那几条一个字都不用改。
   *
   * 一条事件只带**一个** entry(一条消息里的多个 block 拆成多条事件),这样渲染层的合并逻辑
   * 不用处理"一批里有一半是新的一半是更新"。
   */
  | { kind: 'subagent'; runId: string; parentToolUseId: string; entry: SubagentEntry }
  /**
   * 这段会话此刻能用的**斜杠命令全集**(输入框 `/` 菜单的数据源)。
   *
   * 语义是**整体替换**,不是增量 —— SDK 那条 `system/commands_changed` 的原话就是
   * "Clients should REPLACE their cached command list with this payload"
   * (`sdk.d.ts:3381`)。技能是 AI 干到某个子目录才发现的,中途会变。
   *
   * ⚠️ 为什么挂在**事件**上、而不是像 `Capabilities` 那样做成一份全局快照:
   *    快照问的是"本机装的 Claude Code 有什么",而这里要答的是"**这个标签页**连的这条
   *    引擎有什么"。本机会话和远程/colima 会话可以同时开着,两者的命令集不一样
   *    (远程那边的 `.md` 命令文件长在 VM 里,本机根本看不见)。走事件就天然按 tab 分家,
   *    而且**两条驱动共用 `translateSdkMessage` 这一个出口**,远程平价是白捡的。
   *    详见 设计文档 §3.2/§3.3。
   */
  | { kind: 'commands'; runId: string; commands: SlashCommandInfo[] }
  /**
   * 「她猜你下一句会说什么」—— SDK 的 `prompt_suggestion`(`promptSuggestions: true` 才有)。
   * 输入框空着时把它画成灰字,Tab / → 采用,发送键**不会**把它发出去。
   *
   * 投递语义(sdk.d.ts 原话):每轮最多一条,**在 `result` 之后**到;首轮、API 报错之后、
   * plan 模式、额度将尽时 CLI 自己不发。所以"没收到"是常态,不是故障。
   *
   * ⚠️ **瞬态,不进任何持久层**:它只对"刚刚那一轮之后的这一刻"有意义。渲染层存在 Tab 的
   *    `suggestion` 上(`toPersistedTab` 是白名单,挑不到它),手机那条 Line 流不接 —— iOS 另存在
   *    `ChatModel.suggestion` 上,打底靠主进程 `run-suggestion.ts` 记的电平(`OpenedChat.suggestion`)。
   *    清掉它的时机在 chat-log 的 applyEvent:新一轮开跑(`busy:true` / 用户消息 / 任何
   *    正在产出的事件)一律清 —— 不清的话下一轮结束、新建议还没到的那一两秒里,旧的会冒出来。
   */
  | { kind: 'prompt-suggestion'; runId: string; text: string }
  /**
   * 一轮的首/尾各一张工作区快照(main/turn-snapshot.ts)—— 「逐块看这一轮的 diff」靠它。
   *
   * `edge:'start'` 在 runTurn 把话交给会话时拍,落在**这句话**的用户气泡上(`echoId` 认得出是
   * 哪一条就按它;认不出 —— 别的屏发来的 —— 就落在最后一条用户气泡上,前提是它还没有 start);
   * `edge:'end'` 在 `busy:false` 时拍,落在**最近一条**用户气泡上,后来的盖掉先来的(一轮中途
   * 也会有 busy:false,见 chat-log 的 applyEvent)。第 i 轮的 diff = 它自己的 start →
   * (它自己的 end ?? 下一句话的 start)。挂法和算法在 renderer/src/turn-snap.ts。
   *
   * `sha` 和 `error` 二选一。`skipped` = 没拍进来的未跟踪文件个数(超大 / 太多)。
   * 不是 git 仓库的项目**一条都不发**(界面上也就没有那个入口)。
   *
   * ⚠️ **随用户气泡落盘**(chat-log 存整条 item),手机那条 Line 流不接 —— 手机上没有这个视图。
   */
  | { kind: 'turn-snapshot'; runId: string; edge: 'start' | 'end'; sha?: string; skipped?: number; error?: string; echoId?: string }
  /**
   * 会话级「全放行」开关变了(main/session-allow-all.ts 的 `setAllowAll`)。桌面各窗口和手机都靠它同步
   * 开关状态和常驻摩托标记。状态只在主进程内存里(重启清零),**不进 chat-log 落盘** —— 时间线上
   * 留痕走同时发的那条 notice。
   * 名字带 `session-` 是为了和权限卡上那个 `behavior:'allow-all'`(只放行可逆操作)分开。
   */
  | { kind: 'session-allow-all'; runId: string; on: boolean }
  /**
   * 这一轮的请求被**用量额度**拒了(SDK `rate_limit_event` 的 `status:'rejected'`)。翻译层出、
   * **主进程内部消费**(ipc-context 的 onEvent 交给 main/limit-resume.ts 停车),不广播给任何屏幕
   * —— 给人看的那句话是同一帧上的 `notice`。
   *
   * ⚠️ 和那条 notice 的区别:notice 只在状态**变化**时说一次,这条每次被拒都发。见 agent-translate
   *    里它旁边那段注释。
   *
   * `window` = `rateLimitType` 原值(`five_hour` / `seven_day` / …);`resetsAt` = unix **秒**。
   *
   * `cutTurn` = 这条不是 rate_limit_event 来的,而是一轮被 `<synthetic>` 的 `error:'rate_limit'`
   * 掐断时补发的(窗口/resetsAt 取自这个进程最近一次 rejected)。它本身就证明有一轮在跑,
   * 停车不再查 busy 电平 —— 见 agent-translate 断流占位那段。
   */
  | { kind: 'rate-limited'; runId: string; window: string; resetsAt: number; cutTurn?: true }
  /**
   * 这段对话的「撞限后到点自动续跑」状态变了(main/limit-resume.ts)。`at` = 预计续跑的时刻
   * (unix **毫秒**);`null` = 不再等了(已续跑 / 被取消 / 用户自己接手了)。
   * 和 `session-allow-all` 一样只是镜像:真值在主进程(落盘,重启后接着等),渲染层 hydrate 时
   * 拉一次全量(`agent:auto-resume-list`),之后靠这条事件。**不进 chat-log 落盘。**
   */
  | { kind: 'auto-resume'; runId: string; at: number | null }

/**
 * 上面那个联合的**全部** `kind` —— preload 的类型守卫(`isAgentEvent`)拿它当判据。
 *
 * ⚠️ 为什么是 `Record<AgentEvent['kind'], true>` 这么绕的一张表,而不是一个 `as const` 数组:
 *    这份清单在 2026-08-18 之前是**手抄**在 preload/guards.ts 里的 19 个字符串字面量,和这个
 *    联合之间只有一句"Keep in sync"的注释拴着。而漏抄的代价是**静默丢事件** —— guards 认不
 *    出的 kind 在到达渲染层之前就被扔掉,没有报错、没有日志,现场表现是"这个新功能在界面上
 *    没反应",栈里一个字都不会提到 guards。
 *    写成 Record 之后,漏一个 tsc 报 "Property 'xxx' is missing"、多一个报 "Object literal
 *    may only specify known properties" —— **两个方向都由编译器守着**,注释退回成注释。
 *    (`as const` 数组做不到这一点:数组元素和联合成员之间没有任何强制关系。)
 *
 * 值一律是 `true`,只有键有意义;运行时的集合由 `Object.keys` 派生,见下。
 */
const AGENT_EVENT_KIND_TABLE: Record<AgentEvent['kind'], true> = {
  session: true,
  title: true,
  user: true,
  'assistant-text': true,
  'assistant-delta': true,
  tool: true,
  notice: true,
  'auth-required': true,
  compacted: true,
  compacting: true,
  result: true,
  busy: true,
  thinking: true,
  'thinking-delta': true,
  'thinking-start': true,
  'thinking-stop': true,
  usage: true,
  'context-ceiling': true,
  todos: true,
  checkpoint: true,
  rewindPoint: true,
  'bg-note': true,
  boundary: true,
  subtask: true,
  'bg-tasks': true,
  'tool-heartbeat': true,
  retract: true,
  subagent: true,
  commands: true,
  'prompt-suggestion': true,
  'turn-snapshot': true,
  'session-allow-all': true,
  'rate-limited': true,
  'auto-resume': true
}

/** AgentEvent 的 `kind` 集合(运行时用)。穷尽性由 {@link AGENT_EVENT_KIND_TABLE} 保证。 */
export const AGENT_EVENT_KINDS = Object.keys(AGENT_EVENT_KIND_TABLE) as readonly AgentEvent['kind'][]

/**
 * 嵌套在父工具卡下面的一条子代理消息(见 `subagent` 事件)。
 *
 * 有意做得比 `ChatItem` 窄:嵌套区是**摘要级**的呈现(它说了什么、调了什么工具、成没成),
 * 不是第二条完整时间线——不带 diff 卡、不带 fileRef、不带流式态。子代理动辄几十条消息,
 * 每条都按主线的规格渲染会把这块面板撑爆,也会和主线抢视觉重心。
 *
 * ⚠️ **必须放在 `AGENT_EVENT_KIND_TABLE` 之后**(和下面那些 payload interface 一起)。
 * `src/preload/guards.test.ts` 的 `kindsOf` 靠"从 `export type AgentEvent =` 扫到
 * `const AGENT_EVENT_KIND_TABLE` 之间的每一处 `kind: '…'`"来校验那张表的穷尽性,它明写的
 * 前提是"联合之后的 payload interface 里没有 `kind:` 字段"。这个接口自己带一个 `kind`,
 * 放在区间里会被当成 AgentEvent 的成员扫出来(2026-09-03 就这么红过一次)。
 */
export interface SubagentEntry {
  kind: 'text' | 'thinking' | 'tool'
  /** `text`/`thinking` 的正文;主进程侧已截断(见 agent-translate 的 SUBAGENT_TEXT_CAP)。 */
  text?: string
  /** `tool` 的一句话标签(「读取文件 App.tsx…」/「执行命令 ✓」)。 */
  label?: string
  /** `tool` 专用——同一次调用的 start / done 两条事件靠它合并成一行。 */
  toolUseId?: string
  /** `tool`:结果已经回来了。 */
  done?: boolean
  /** `tool`:结果是报错。 */
  isError?: boolean
}

/**
 * 一条斜杠命令(见 `commands` 事件)。字段名对齐 SDK 的 `SlashCommand`(`sdk.d.ts:8206`),
 * 多一个 `terminal`。
 *
 * ⚠️ 这个 interface **必须待在 `AGENT_EVENT_KIND_TABLE` 之后** —— 理由同 {@link SubagentEntry}
 * 头上那条:`guards.test.ts` 的 `kindsOf` 扫的是"联合声明到那张表之间的每一处 `kind: '…'`"。
 * 这里虽然没有 `kind:` 字段,但放在区间里就等着下一个人给它加一个。
 *
 * ⚠️ `description` / `argumentHint` 可能是**空串**,而且开场那一下多半就是空的:
 * `system/init` 的 `slash_commands` 只是一串**名字**(`sdk.d.ts:5100` 是 `string[]`),
 * 带描述的那份要单独问 `q.supportedCommands()`(`sdk.d.ts:2732`)。所以菜单必须画得出
 * "只有名字"的那一档 —— 见 agent-translate 的 `commandsFromQuery`。
 */
export interface SlashCommandInfo {
  /** 不带前导斜杠的命令名(`compact`、`code-review`)。 */
  name: string
  /** 一句话说明;没问到富信息时是空串。 */
  description: string
  /** 参数提示(`<file>`);没有参数时是空串。 */
  argumentHint: string
  /** 同义名。SDK 的例子:`/cost` 和 `/stats` 都指向 `/usage`。参与匹配,但显示归主名。 */
  aliases?: string[]
  /**
   * 这条命令的交互**绑死在本地终端上**(`exit`、`statusline` 之类)。
   *
   * SDK 原话(`sdk.d.ts:5102`):"Phone/remote UIs should hide these from command menus;
   * desktop surfaces may keep them"。Selena 的输入框菜单**滤掉**它们 —— 这里没有终端可退。
   *
   * ⚠️ 标记而不是丢弃:能力总览描述的是"这台引擎有什么",该完整列出;丢在翻译层会让
   * 两个面板对不上账,而且对不上的那一刻没有任何症状。
   */
  terminal?: true
  /**
   * 这条命令**哪儿来的** —— 菜单每行右边那枚淡标签(比稿页 §六③「来源标签 = 留」)。
   *
   * ⚠️ **认不出来源就不给这个字段,而不是猜一个**。SDK 的 `SlashCommand`
   * (`sdk.d.ts:8206`)只有名字/描述/参数提示/同义名,**没有来源**。能证出来的只有两样,
   * 都来自开场 `init`:
   *   - `skill` —— 名字在 `init.skills`(`sdk.d.ts:5110`)里;
   *   - `plugin` —— 名字形如 `<插件名>:<命令名>`,且前缀在 `init.plugins[].name` 里。
   *
   * CLI 内置的(`/compact`)和用户自己写在 `.claude/commands/*.md` 里的,在这份数据里
   * **长得一模一样** —— 想分开只能去扫盘(本机 + 远程两条 fs),那是另一笔活。在那之前
   * 宁可这两类都不带标签:一个把「我自己写的」标成「内置」的标签,比没有标签更坏。
   */
  source?: 'skill' | 'plugin'
}

/**
 * 按 `name` 保序去重(同名留第一条)。
 *
 * ⚠️ **SDK 实测会给重复项**,这不是防御式编程的客套话:2026-09-11 那份能力快照里
 * `selena-skills:archify` 出现两次,而盘上只有一份 SKILL.md(`agent-helpers.ts:305` 那段
 * 头注记着全部现场);2026-09-18 用户的 `/` 菜单截图里同一条出现了**四次**。
 *
 * 不去重的后果比"多画几行"重得多,而且**跟直觉不一样**(下面这条是量出来的,不是推出来的):
 * 菜单那边 `key={c.name}`,重名时 React 照样画得出全部节点、高亮也照样一格一格走 ——
 * 真正出事的是**列表变短的那一刻**。React 自己的警告原话是 "may cause children to be
 * duplicated and/or omitted";实测 6 条(前 4 条同名)缩到 2 条时,DOM 里**剩下 5 个**:
 * 三个旧节点原地不动。于是现场表现是「菜单里列着 6 行,⌃N/⌃P 却只在最后两行之间来回」——
 * 那 4 行是上一次渲染的**僵尸**,根本不在 `slashResults` 里(`optCount` 读的是它)。
 * 看上去像键盘导航坏了,而真正坏的是清单。
 *
 * 收口在三处**信任边界**上,而不是在渲染层用 `key={`${name}#${i}`}` 遮:
 * 翻译层(事件的源头)、缓存的 `coerce`(盘上可能已经躺着一份带重复的旧文件)、
 * `rankSlashCommands`(远程节点可能还跑着旧版 harness 二进制)。
 */
export function dedupeSlashCommands(commands: readonly SlashCommandInfo[]): SlashCommandInfo[] {
  const seen = new Set<string>()
  return commands.filter((c) => (seen.has(c.name) ? false : (seen.add(c.name), true)))
}

/** Init facts shown in the「技术信息」panel (E17). All plain strings. */
export interface SessionMeta {
  /** Where the SDK found credentials (e.g. 'none' = subscription login, 'ANTHROPIC_API_KEY', …). */
  apiKeySource: string
  /** The model the session actually initialized with. */
  model: string
  /** The session's working directory (the project sandbox). */
  cwd: string
  /** Claude Code CLI version backing the SDK subprocess. */
  claudeCodeVersion: string
  /** The SDK-level permission mode in force at init. */
  permissionMode: string
}

/**
 * A structured file change carried on a `tool` start event (Edit/Write/MultiEdit),
 * so the renderer can show a VS Code-style red/green diff card without re-reading
 * the file. `hunks` are old→new text pairs (MultiEdit yields several); texts are
 * capped in main so a huge write can't bloat IPC / the persisted log.
 */
export interface ToolFileChange {
  filePath: string
  /** True when the tool creates the file (Write). */
  created?: boolean
  hunks: Array<{ oldText: string; newText: string }>
}

/**
 * 结构化的「待办清单被动了什么」—— 随 `tool` 的 start 事件下发,机制与 {@link ToolFileChange}
 * 一样:主进程从工具入参提炼,渲染层据此把 `mcp__selena__*` 的通用工具卡渲染成领域卡
 * (「已记下 · 今天 15:00」/「已完成 · 下次 8/4」),而不是一行工具名 + JSON。
 *
 * 只带入参能确定的东西。`title` 只有新建时有(改动类工具的入参只有 id,标题由渲染层从待办
 * 快照里查——它本来就订阅着)。
 */
export interface ToolTaskChange {
  op: 'add' | 'complete' | 'reschedule' | 'state' | 'clock-in' | 'clock-out'
  /** 新建时的标题。 */
  title?: string
  /** 改动类工具的目标任务 id。 */
  taskId?: string
  /** ISO —— 新建/改期后的计划时间。 */
  scheduled?: string
  /** ISO —— 新建/改期后的截止时间。 */
  deadline?: string
  /** set_task_state 的目标状态。 */
  state?: string
  /** 新建时带了重复规则。 */
  repeat?: boolean
}

/** A file + optional 1-based inclusive line span a Read-like tool touched (see `tool.fileRef`). */
export interface ToolFileRef {
  filePath: string
  startLine?: number
  endLine?: number
}

/** One item in the agent's task list (SDK `TodoWrite`). */
export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  /** Present-tense form shown while in_progress, if the tool provided one. */
  activeForm?: string
}
