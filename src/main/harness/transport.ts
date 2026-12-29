// ─────────────────────────────────────────────────────────────────────────────
// Harness 传输协议 —— 控制面 ⇄ 远程执行节点之间那套 `harness.*` 线消息。MAIN/NODE ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是 设计文档 §4「面向执行器的薄传输协议」的落点。**刻意和面向手机的
// `REMOTE_OPS`(shared/remote.ts)分开**:那套是「手机连 mac、看东西 / 让她少做点」,门槛是
// 白名单 + 默认拒;这套是「mac 控制面把一整段 agent 会话派进 VM 里跑」,要传的是**会话驱动**
// 本身(send / interrupt / setModel …)和它的**双向侧信道**(事件流回来、权限确认回来)。
//
// ── 为什么是「消息」而不是「一回合一个 run()」──────────────────────────────────
// 设计文档 §3 把 driver 草图成 `run(req): AsyncIterable<AgentEvent>`;driver.ts 的注释已经解释过
// Selena 的真实架构不是那样,而是**一条常驻流式会话**(`AgentSession`:一段会话里 send 很多回合、
// 还能中途转向,侧信道回调 onEvent/requestPermission/requestAnswer)。所以这套协议是把
// `AgentSession` 的**方法调用**和 `SessionHandlers` 的**回调**各自投影成一条 wire 消息 ——
//   · 控制面 → 节点(ControlMsg):= AgentSession 的方法(create/send/interrupt/set-*/rewind/fork/…)
//     + 对节点侧信道请求的答复(permission-reply / answer-reply)。
//   · 节点 → 控制面(NodeMsg):  = SessionHandlers 的回调(event / permission-request / answer-request)
//     + 异步方法的返回值(result)+ 让同步 getter 能工作的状态推送(state / raw-log)。
// H4c 的 `RemoteHarnessClient` 就是「把 HarnessDriver/AgentSession 的调用编码成 ControlMsg 发出去、
// 把收到的 NodeMsg 解码回调用方」;H4b 的执行节点反过来做。两边都只认这一个文件。
//
// ── 同步 getter 怎么跨进程(这套协议存在 `state`/`raw-log` 的唯一理由)──────────────
// 本地 `AgentSession` 有四个**同步** getter:sessionId() / currentEffort() / currentUltra() / rawLog()。
// 跨进程没有同步请求-响应这种东西。faithful 的唯一办法是**节点主动把这些状态推过来**、H4c 缓存、
// 同步 getter 读缓存。所以:
//   · `state`   —— sessionId / effort / ultra 变化时推(它们本就低频:一段会话开头定一次、之后
//                  只在 set-model/set-effort 或 SDK 报出新 sessionId 时动)。
//   · `raw-log` —— rawLog 的当前(已在节点侧截断的)快照。「技术信息」面板才订阅,
//                  cadence 由 H4c 决定(比如只在面板打开时请求一次 + 之后随事件节流推)。
// 缺了这两条,远程会话的这四个 getter 只能返回空 —— 那就不是「等价于本地」了。
//
// ── 不变式(和 §3/§4 对齐,别破)────────────────────────────────────────────────
//  1. **权限确认永远回控制面。** 节点在 VM 里,弹不了窗也不该自己拿主意:每个危险工具调用都必须
//     编码成 `permission-request` 发回控制面,由桌面/手机上的人答(`permission-reply`)。节点**绝不能
//     因为「它在 VM 里」就默默放行** —— 这条不变式的**执行**在 H4b(节点的 canUseTool 接线),
//     这套协议只负责**提供**让它成立的那对消息。
//  2. **一个节点多路复用多段会话。** 一台远程 harness 上可以有多个标签页/项目在跑,所以除 `create`
//     (会话身份在 `config.runId` 里)外,每条 ControlMsg 都带 `runId` 指名目标会话;NodeMsg 靠载荷
//     自己的 `runId`(AgentEvent/PermissionRequest/AgentQuestion 都带)归属。
//  3. **入站一律 UNTRUSTED,失败即拒。** 和 remote.ts 同一条纪律:两个方向都过 coerce,信封校验不过
//     就丢整条(不猜、不补默认值)。嵌套载荷(AgentEvent/PermissionRequest/SessionConfig)只做**浅**
//     校验(是不是对象 + 关键判别字段在),深校验交给已有的下游守卫(preload 的 isAgentEvent、
//     main 的 clampRemoteDecision) —— 别在这里把那几百个字段再抄一遍,那是重复且会漂的。
//
// ⚠️ 连接握手 / 心跳 / 断线补齐 / 令牌鉴权 / Origin 校验**不在这个文件里**:那套复用 phone-server.ts
//    的 ws 底座(hello/ping/welcome/pong/EventRing),是 H4b 的活。本文件只管**应用层的 harness 消息**。

import { isCorrelationId } from '../../shared/remote'
import {
  coerceArtifactGlobs,
  isHostExecCommand,
  MAX_HOST_EXEC_WHY_LEN,
  type HostExecResult,
  type HostExecSync
} from '../../shared/host-exec'
import type {
  AgentAnswer,
  AgentEffort,
  AgentEvent,
  AgentMode,
  AgentQuestion,
  ImageInput,
  PermissionDecision,
  PermissionRequest,
  RawLogEntry,
  SideQaTurn,
  SudoAskpassRequest
} from '../../shared/agent'
import { coerceSideHistory, SIDE_QUESTION_MAX } from '../../shared/agent'
import type { PermissionRules } from '../../shared/perm-rules'
import type { SessionConfig, WireMcpServer } from './driver'

/** 协议版本;wire 形状不兼容变更时 +1(和 REMOTE_PROTO 各记各的:两套协议独立演进)。 */
export const HARNESS_PROTO = 1

// ── 控制面 → 节点 ─────────────────────────────────────────────────────────────
//
// 每条(除 create/send/end)都带 `cid` = 调用相关性 id,节点把对应 `result` 用同一个 cid 回来。
// cid 由控制面(H4c)生成,节点只校验和回显 —— 同 remote.ts「id 客户端给、服务端不发明」那条。
// permission-reply / answer-reply 不带 cid:它们的相关性靠 `requestId`(原样来自节点的请求)。

export type ControlMsg =
  /** 开一段流式会话。会话身份 = `config.runId`,节点据此建 runId→AgentSession 的映射。 */
  | { t: 'create'; config: SessionConfig }
  /** 推一个用户回合(可带图)。空输入节点侧忽略,同本地 `AgentSession.send`。 */
  | { t: 'send'; runId: string; prompt: string; images?: ImageInput[] }
  /** 打断当前回合(会话仍活)。→ `AgentSession.interrupt()`,result 无值。 */
  | { t: 'interrupt'; runId: string; cid: string }
  /** 实时换模型。→ `setModel()`,result 无值。model 省略 = 回落 SDK 默认。 */
  | { t: 'set-model'; runId: string; cid: string; model?: string }
  /** 实时换 effort / ultracode。→ `setEffort()`,result 无值。二者同一次调用(见 driver.ts 注释)。 */
  | { t: 'set-effort'; runId: string; cid: string; effort: AgentEffort; ultracode: boolean }
  /** 实时换权限模式。→ `setMode()`,result 无值。mode 省略 = 回落 SDK 默认。 */
  | { t: 'set-mode'; runId: string; cid: string; mode?: AgentMode }
  /** 实时换快档。→ `setFast()`,result 无值。引擎没有这一档时节点当空操作。 */
  | { t: 'set-fast'; runId: string; cid: string; fast: boolean }
  /**
   * 换掉这段会话正在用的工具名单(额外放行 / 永不允许)。→ `setPermissions()`,result 无值。
   *
   * 为什么要有这一条:名单存在 mac 的设置里,节点手里只是 `create` 那一刻的**快照**。没有它,
   * 用户在设置里加一条「永不允许」对**正在跑的**远程会话就是不生效 —— 而且是在安全方向上不生效
   * (本机那条不需要:agent.ts 每次工具调用现读那份名单)。
   */
  | { t: 'set-perms'; runId: string; cid: string; permissions: PermissionRules }
  /**
   * 换掉这段会话正在用的 MCP 服务器开关(P4,§6.5.3/§6.5.5/§8)。→ `setMcp()`,result 无值。
   *
   * **开**(`enabled:true`)必须带 `servers`——那是这一刻「想要的全集」(不是这一次的增量),
   * 且必须含**这个刚打开的服务器自己的完整定义**(含解密后的密钥):`create` 那一刻的快照
   * 里只有当时启用的那几个,VM 手里根本没有这个服务器的定义,`setMcpServers()` 变不出一个
   * 它没见过的服务器(和本机 `agent.ts` 的 `setMcp` 同一条实测结论,§6.5.5)。
   * **关**(`enabled:false`)不必带 `servers`——`toggleMcpServer(id,false)` 不需要定义。
   */
  | { t: 'set-mcp'; runId: string; cid: string; id: string; enabled: boolean; servers?: Record<string, WireMcpServer> }
  /** 回退项目文件到检查点。→ `rewind()`,result.value = RewindResult。 */
  | { t: 'rewind'; runId: string; cid: string; userMessageId: string }
  /** 回退干跑预览。→ `rewindPreview()`,result.value = RewindPreview。 */
  | { t: 'rewind-preview'; runId: string; cid: string; userMessageId: string }
  /** 分叉会话。→ `fork()`,result.value = ForkResult。 */
  | { t: 'fork'; runId: string; cid: string; upToMessageId: string; title?: string; before?: true }
  /** 拉套餐用量。→ `getUsage()`,result.value = AccountUsage | null。 */
  | { t: 'get-usage'; runId: string; cid: string }
  /** 拉可选模型清单。→ `supportedModels()`,result.value = ModelChoice[] | null。 */
  | { t: 'supported-models'; runId: string; cid: string }
  /**
   * 拉上下文分项(「记忆」表点开)。→ `getContextUsage()`,result.value = ContextBreakdown | null。
   * 老节点不认这条 → 丢弃 → 控制面那侧超时,按 null 处理(界面说"没测到",不是报错)。
   */
  | { t: 'context-usage'; runId: string; cid: string }
  /** 单独停掉一个子代理 / 后台任务。→ `stopTask()`,result.value = { ok, error? }。 */
  | { t: 'stop-task'; runId: string; cid: string; taskId: string }
  /**
   * 「岔开问一句」(CLI `/btw`)。→ `askSide()`,result.value = SideAnswer。
   * ⚠️ **两段式超时**:节点收到先回一条 `ack{cid}`,控制面见到 ack 才把超时放到答题那一档
   *    (CLI 自己 660s 死线)。老节点不认这条 → 整条丢 → 30s 内没有 ack → 当场说"节点没认这条",
   *    而不是让人对着一个转圈干等 11 分钟。
   */
  | { t: 'side-question'; runId: string; cid: string; question: string; history?: SideQaTurn[] }
  /** 人关掉了侧问窗口:abort 那个 cid 的侧问。**不回 result**(那个 cid 自己会回一条 cancelled)。 */
  | { t: 'side-cancel'; runId: string; cid: string }
  /** 答一张权限卡。相关性靠 `requestId`(原样来自节点的 permission-request)。 */
  | { t: 'permission-reply'; runId: string; requestId: string; decision: PermissionDecision }
  /** 答她问的那一句。相关性靠 `requestId`(原样来自节点的 answer-request)。 */
  | { t: 'answer-reply'; runId: string; requestId: string; answer: AgentAnswer }
  /**
   * 答一次 sudo 密码请求(P2,N 注入器)。相关性靠 `requestId`(原样来自节点的 askpass-request)。
   * `password: null` = 用户取消,节点那侧按失败处理那次 sudo 调用。**绝不进 `AgentEvent`/transcript**
   * ——和 permission-reply/answer-reply 走的是同一条 ws,但这条消息本身不落任何持久化记录。
   */
  | { t: 'askpass-reply'; runId: string; requestId: string; password: string | null }
  /**
   * 一次宿主执行跑完了(成功/失败/被拒/超时都走这条)。相关性靠 `requestId`(原样来自节点的
   * host-exec-request)。**这是第三个 `pendingXxx`**,和 permission-reply / answer-reply 同构。
   */
  | { t: 'host-exec-reply'; runId: string; requestId: string; result: HostExecResult }
  /**
   * 技能文件的**内容**,按内容寻址送进节点的进程级 blob 缓存(A+B,2026-09-03)。
   *
   * **连接级,不带 runId、不带 cid**——它不属于任何一段会话,也不需要回执:
   *
   *  · 不带 runId:同一份 archify 会被这台节点上的**每一段**远程会话用到,缓存本来就是跨会话的。
   *  · 不带 cid:时序保证来自**帧有序**,不是来自握手。控制面在发 `create` 之前把缺的 blob 帧
   *    发完,节点处理到 `create` 时缓存里必然已经齐了。加一次往返只会让 `createSession`
   *    从同步变异步(它今天是同步的,serve.ts 的 openSession 也是),代价远大于收益。
   *  · 送不到的后果**不是**静默残废:节点装配时发现缺块会回 `skills-missing`,并且那一份
   *    plugin 整个不挂(见 `driver.ts` 的 `onSkillsMissing`)。
   *
   * 一帧装多少由控制面按 base64 长度切(见 remote-client 的 `SKILLS_FRAME_B64_BYTES`)——
   * 节点 ws 单帧上限见 `node/entry.ts` 的 `MAX_PAYLOAD`。
   *
   * ⚠️ `sha` 是**入站不可信**的:节点收下时自己重算一遍 sha256,对不上就丢那一块。
   */
  | { t: 'skills-blobs'; blobs: Array<{ sha: string; b64: string }> }
  /** 拆掉会话(abort + 关输入流)。→ `AgentSession.end()`。 */
  | { t: 'end'; runId: string }

// ── 节点 → 控制面 ─────────────────────────────────────────────────────────────

export type NodeMsg =
  /** 规范化事件流的一条。→ 控制面直接喂进现有 `fanout.broadcast`(于是桌面+手机自动都收到)。 */
  | { t: 'event'; event: AgentEvent }
  /** 需要人答的权限卡。→ 控制面 `requestPermission`;人答完回 `permission-reply`(相关性 requestId)。 */
  | { t: 'permission-request'; request: PermissionRequest }
  /** 她的多选澄清(AskUserQuestion)。→ 控制面 `requestAnswer`;答完回 `answer-reply`(相关性 requestId)。 */
  | { t: 'answer-request'; question: AgentQuestion }
  /**
   * 节点里一条已批准的 Bash 命令真调了 SUDO_ASKPASS helper 要密码(P2,N 注入器 —— 场景 3:
   * agent 宿主和提权目标是**同一台 VM**,socket 开在 VM 本地,但密码只能从 Mac 上的人那里要)。
   * → 控制面 `handlers.requestAskpassPassword`;答完回 `askpass-reply`(相关性 requestId)。
   * 这是 `permission-request`/`permission-reply` 的同构扩展(见 driver.ts 的
   * `SessionHandlers.requestAskpassPassword`),**不经过** `onEvent`——密码绝不能进事件流/transcript。
   */
  | { t: 'askpass-request'; info: SudoAskpassRequest }
  /**
   * 请这台 mac 跑一条命令(宿主执行通道,见 设计文档)。→ 控制面四道闸 + 五步执行,
   * 跑完回 `host-exec-reply`(相关性 requestId)。
   *
   * ⚠️ **没有 cwd 字段,这是刻意的**(方案 §6.6):cwd 由宿主从项目路径派生,agent 一个字都不能
   * 指定。她传的必然是 VM 里的路径,mac 上万一有同名目录就正好踩进「起在了别的地方」那个坑 ——
   * 那是这套东西最坏的失效形态,比"起不来"坏得多(起不来会报错,起错地方悄无声息)。
   */
  | {
      t: 'host-exec-request'
      runId: string
      requestId: string
      command: string
      why?: string
      background?: boolean
      /** 要不要先重新同步代码。缺席 = refresh(同改动之前)。语义在 `shared/host-exec.ts`。 */
      sync?: HostExecSync
      /** 跑完要带回来的产出文件(glob)。缺席 = 一个都不带。语义在 `shared/host-exec.ts` 的 `HostArtifact`。 */
      artifacts?: string[]
    }
  /**
   * 查 / 停一路**已经转到后台**的宿主执行。→ 控制面读那一路 pty 的输出(或停掉它),
   * 回的是 `host-exec-reply`(**刻意复用**:结果形状一模一样,pending 表也是同一张)。
   *
   * `handle` 是控制面自己发出去的把手,回来时要**照模子验一遍**(见 isHostRunHandle):
   * 不验的话,一个 `run-<项目>-<命令>` 就能停掉用户自己在面板里跑的东西。
   */
  | { t: 'host-run-ctl'; runId: string; requestId: string; op: 'check' | 'stop'; handle: string }
  /**
   * 「这个 cid 我收到了,在跑」—— 只给慢调用用(今天只有 side-question),让控制面把超时从
   * "节点认不认这条"那一档放到"答题要多久"那一档。**不是回包**,回包仍是后面那条 result。
   */
  | { t: 'ack'; cid: string }
  /** 某次异步调用的返回值,按 `cid` 配对。value 的具体类型见对应 ControlMsg 的注释(H4c 据 cid 转型)。 */
  | { t: 'result'; cid: string; ok: true; value?: unknown }
  | { t: 'result'; cid: string; ok: false; error: string }
  /**
   * 会话级状态推送 —— 让 H4c 的同步 getter(sessionId/currentEffort/currentUltra/currentMode)
   * 有东西可读。**只带变了的那几个字段**(缺席 = 别动缓存,同 runTurn「缺席 ≠ 重置」那条规矩)。
   * sessionId 用 `null` 显式表示「还没有」;effort/ultra/mode 不用 null,靠缺席表达「没变」。
   *
   * ⚠️ `mode` 不只是喂 getter —— 它是**远程会话里模型自己切了工作方式**(EnterPlanMode /
   *    ExitPlanMode)唯一能传回控制面的那条路。没有它,composer 底部那个「工作方式」选择器
   *    在远程会话下会一直停在用户上次手动选的档上,而模型其实早就进/出 plan 了(本机那条走的
   *    是 agent.ts 里直接 `noteRemoteTabOptions`,远程这侧的落点在 remote-client 的 `state` 分支)。
   *
   * `alive: false` = 节点上那段会话的进程已经没了(`AgentSession.isAlive`)。连接还通着,所以光看
   * 「这个 runId 还在不在表里」看不出来;控制面据此在下一句重建会话。只发 false,不发 true。
   */
  | { t: 'state'; runId: string; sessionId?: string | null; effort?: AgentEffort; ultra?: boolean; mode?: AgentMode; alive?: false }
  /** rawLog 的当前快照(已在节点侧截断)。→「技术信息」面板;整份替换,不增量。 */
  | { t: 'raw-log'; runId: string; entries: RawLogEntry[] }
  /** 会话/节点这一路死了(SDK 崩、进程退、传输断)。→ 控制面清理该 runId 并给对话报一句人话。 */
  | { t: 'fatal'; runId: string; error: string }
  /**
   * 「这几个 sha 我没有」——节点装配技能时发现 blob 缓存缺块(B 的自愈闸,见 driver.ts 的
   * `onSkillsMissing`)。控制面收到后把这些 sha 从「这条连接已送过」的记账里划掉,下一段会话
   * 自动补送。**单向、无相关性 id**:它不回答任何请求,也不需要被回答。
   */
  | { t: 'skills-missing'; shas: string[] }

// ── coerce(两个方向的入站都 UNTRUSTED,失败即拒)──────────────────────────────
//
// 只做**信封**校验:判别字 `t`、runId/cid/requestId 的形状、以及本条独有的原子字段(prompt、
// userMessageId、model、effort 枚举…)。嵌套的结构化载荷(SessionConfig/AgentEvent/
// PermissionRequest/AgentQuestion/PermissionDecision/AgentAnswer)只确认「是个对象」就放行 ——
// 它们的深校验各有下游守卫(见文件头不变式 3),在这儿再抄一遍既重复又会和源头漂。

/** wire 上的会话/请求 id:非空、有界、无控制字符。比 isCorrelationId 松 —— runId 是 tabId 等业务 id,
 *  requestId/userMessageId 是 main 生成的 uuid(含连字符),都未必落在 [A-Za-z0-9_-]{1,32};但仍要
 *  挡住空串 / 超长 / 换行注入。**用 charCode 逐字符判**(不用控制字符正则:字面控制字节会让整个文件
 *  被 git/grep 当二进制,2026-08-03 踩过),拒 < 0x20 的 C0 与 0x7f 的 DEL,连字符/冒号照过。 */
function isWireId(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 200) return false
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) return false
  }
  return true
}

/** 是不是个非 null 的普通对象(嵌套载荷的浅校验)。数组不算(载荷都是对象形状)。 */
function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** 技能 blob 的内容地址:小写 hex 的 sha256。**形状**校验;内容对不对由节点收下时重算一遍。 */
function isSha256Hex(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
}

/** 一帧 `skills-blobs` 最多几块。控制面按 base64 长度切帧,这条只是防一帧塞进十万个空块。 */
const MAX_BLOBS_PER_FRAME = 512
/** 单块 base64 的最长长度。8 MiB 原始 → 约 11.2 MiB base64,给到 12 MiB(仍在 ws 单帧上限内)。 */
const MAX_BLOB_B64_LEN = 12 * 1024 * 1024
/** 一条 `skills-missing` 最多报几个 sha(= 一份 plugin 的文件数量级)。 */
const MAX_MISSING_SHAS = 2000

const EFFORTS: ReadonlySet<AgentEffort> = new Set<AgentEffort>(['low', 'medium', 'high', 'xhigh', 'max'])
const MODES: ReadonlySet<AgentMode> = new Set<AgentMode>(['manual', 'edit', 'plan', 'auto'])

/** 图片入参:只确认是对象数组;逐张深校验(mediaType/base64/id)交给发送路径。非数组 = 当没带图。 */
function coerceImages(v: unknown): ImageInput[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out = v.filter(isObj) as unknown as ImageInput[]
  return out.length > 0 ? out : undefined
}

/**
 * 控制面 → 节点:节点侧入站校验。认不出返回 `null`,调用方据此丢掉整条。
 */
export function coerceControlMsg(raw: unknown): ControlMsg | null {
  if (!isObj(raw)) return null
  const t = raw['t']
  switch (t) {
    case 'create':
      return isObj(raw['config']) && isWireId((raw['config'] as Record<string, unknown>)['runId'])
        ? { t, config: raw['config'] as unknown as SessionConfig }
        : null
    case 'send': {
      if (!isWireId(raw['runId']) || typeof raw['prompt'] !== 'string') return null
      const images = coerceImages(raw['images'])
      return { t, runId: raw['runId'], prompt: raw['prompt'], ...(images ? { images } : {}) }
    }
    case 'interrupt':
    case 'get-usage':
    case 'supported-models':
    case 'context-usage':
      return isWireId(raw['runId']) && isCorrelationId(raw['cid']) ? { t, runId: raw['runId'], cid: raw['cid'] } : null
    case 'stop-task':
      return isWireId(raw['runId']) && isCorrelationId(raw['cid']) && isWireId(raw['taskId'])
        ? { t, runId: raw['runId'], cid: raw['cid'], taskId: raw['taskId'] }
        : null
    case 'side-question': {
      if (!isWireId(raw['runId']) || !isCorrelationId(raw['cid'])) return null
      const question = raw['question']
      if (typeof question !== 'string' || !question.trim() || question.length > SIDE_QUESTION_MAX) return null
      // history 一条坏 ⇒ 整条拒(文件头那条"认不出就整条丢,不猜"),不悄悄删掉坏的那几轮 ——
      // 删了的话模型看到的是一段断了头的追问,答出来的东西会对不上人刚才看见的那几句。
      const history = coerceSideHistory(raw['history'])
      if (!history) return null
      return { t, runId: raw['runId'], cid: raw['cid'], question, ...(history.length ? { history } : {}) }
    }
    case 'side-cancel':
      return isWireId(raw['runId']) && isCorrelationId(raw['cid']) ? { t, runId: raw['runId'], cid: raw['cid'] } : null
    case 'set-model': {
      if (!isWireId(raw['runId']) || !isCorrelationId(raw['cid'])) return null
      const model = raw['model']
      if (model !== undefined && (typeof model !== 'string' || model.length > 200)) return null
      return { t, runId: raw['runId'], cid: raw['cid'], ...(model !== undefined ? { model } : {}) }
    }
    case 'set-effort': {
      if (!isWireId(raw['runId']) || !isCorrelationId(raw['cid'])) return null
      if (!EFFORTS.has(raw['effort'] as AgentEffort) || typeof raw['ultracode'] !== 'boolean') return null
      return { t, runId: raw['runId'], cid: raw['cid'], effort: raw['effort'] as AgentEffort, ultracode: raw['ultracode'] }
    }
    case 'set-mode': {
      if (!isWireId(raw['runId']) || !isCorrelationId(raw['cid'])) return null
      const mode = raw['mode']
      if (mode !== undefined && !MODES.has(mode as AgentMode)) return null
      return { t, runId: raw['runId'], cid: raw['cid'], ...(mode !== undefined ? { mode: mode as AgentMode } : {}) }
    }
    case 'set-fast':
      return isWireId(raw['runId']) && isCorrelationId(raw['cid']) && typeof raw['fast'] === 'boolean'
        ? { t, runId: raw['runId'], cid: raw['cid'], fast: raw['fast'] }
        : null
    case 'set-perms': {
      if (!isWireId(raw['runId']) || !isCorrelationId(raw['cid']) || !isObj(raw['permissions'])) return null
      // 名单本身只做**信封**校验(是个对象)—— 逐条的 trim / 限长 / 形状丢弃 / 去重 / 限 40 条
      // 归节点侧的 `coercePermRules`(headless-query-driver 的 setPermissions),那是它的唯一真相。
      return { t, runId: raw['runId'], cid: raw['cid'], permissions: raw['permissions'] as unknown as PermissionRules }
    }
    case 'set-mcp': {
      if (!isWireId(raw['runId']) || !isCorrelationId(raw['cid']) || !isWireId(raw['id']) || typeof raw['enabled'] !== 'boolean') return null
      // servers 同上一条的名单:只做信封校验,逐条形状(command/args/env 是不是字符串…)交给
      // 节点侧真正读它的地方(headless-query-driver 的 setMcp)。
      const servers = raw['servers']
      if (servers !== undefined && !isObj(servers)) return null
      return {
        t,
        runId: raw['runId'],
        cid: raw['cid'],
        id: raw['id'],
        enabled: raw['enabled'],
        ...(servers !== undefined ? { servers: servers as unknown as Record<string, WireMcpServer> } : {})
      }
    }
    case 'rewind':
    case 'rewind-preview': {
      if (!isWireId(raw['runId']) || !isCorrelationId(raw['cid']) || !isWireId(raw['userMessageId'])) return null
      return { t, runId: raw['runId'], cid: raw['cid'], userMessageId: raw['userMessageId'] }
    }
    case 'fork': {
      if (!isWireId(raw['runId']) || !isCorrelationId(raw['cid']) || !isWireId(raw['upToMessageId'])) return null
      const title = raw['title']
      if (title !== undefined && (typeof title !== 'string' || title.length > 200)) return null
      // `before` 只认 `true` 或缺省 —— 给了别的值判废,不许猜成"含原提问"(见 main/fork-point.ts)。
      const before = raw['before']
      if (before !== undefined && before !== true) return null
      return {
        t,
        runId: raw['runId'],
        cid: raw['cid'],
        upToMessageId: raw['upToMessageId'],
        ...(title !== undefined ? { title } : {}),
        ...(before ? { before: true as const } : {})
      }
    }
    case 'permission-reply':
      return isWireId(raw['runId']) && isWireId(raw['requestId']) && isObj(raw['decision'])
        ? { t, runId: raw['runId'], requestId: raw['requestId'], decision: raw['decision'] as unknown as PermissionDecision }
        : null
    case 'answer-reply':
      return isWireId(raw['runId']) && isWireId(raw['requestId']) && isObj(raw['answer'])
        ? { t, runId: raw['runId'], requestId: raw['requestId'], answer: raw['answer'] as unknown as AgentAnswer }
        : null
    case 'askpass-reply': {
      if (!isWireId(raw['runId']) || !isWireId(raw['requestId'])) return null
      const password = raw['password']
      // 密码本身只做「是字符串还是 null」的信封校验——内容(长度、字符集)不是这一层该管的事,
      // 它要原样交给 sudo 的 stdin,不是拿去匹配什么规则。
      if (password !== null && typeof password !== 'string') return null
      return { t, runId: raw['runId'], requestId: raw['requestId'], password }
    }
    case 'host-exec-reply':
      // result 只做浅校验(是个对象):它是**控制面自己造的**,深校验在节点侧 coerceHostExecResult
      // (那一层要挡的是「传输被人插了一条 ok:true」,不是形状漂移)。
      return isWireId(raw['runId']) && isWireId(raw['requestId']) && isObj(raw['result'])
        ? { t, runId: raw['runId'], requestId: raw['requestId'], result: raw['result'] as unknown as HostExecResult }
        : null
    case 'skills-blobs': {
      const blobs = raw['blobs']
      if (!Array.isArray(blobs) || blobs.length === 0 || blobs.length > MAX_BLOBS_PER_FRAME) return null
      const out: Array<{ sha: string; b64: string }> = []
      for (const b of blobs) {
        // 一块形状不对 ⇒ **整帧丢掉**(文件头那条"认不出就整条丢,不猜")。丢了不会静默残废:
        // 节点装配时按缺块报 `skills-missing`,控制面下一段会话自动补送。
        if (!isObj(b) || !isSha256Hex(b['sha'])) return null
        const b64 = b['b64']
        if (typeof b64 !== 'string' || b64.length === 0 || b64.length > MAX_BLOB_B64_LEN) return null
        out.push({ sha: b['sha'], b64 })
      }
      return { t, blobs: out }
    }
    case 'end':
      return isWireId(raw['runId']) ? { t, runId: raw['runId'] } : null
    default:
      return null
  }
}

/**
 * 节点 → 控制面:控制面侧入站校验。认不出返回 `null`,调用方据此丢掉整条。
 */
export function coerceNodeMsg(raw: unknown): NodeMsg | null {
  if (!isObj(raw)) return null
  const t = raw['t']
  switch (t) {
    case 'event':
      return isObj(raw['event']) && typeof (raw['event'] as Record<string, unknown>)['kind'] === 'string'
        ? { t, event: raw['event'] as unknown as AgentEvent }
        : null
    case 'permission-request':
      return isObj(raw['request']) && isWireId((raw['request'] as Record<string, unknown>)['requestId'])
        ? { t, request: raw['request'] as unknown as PermissionRequest }
        : null
    case 'answer-request':
      return isObj(raw['question']) && isWireId((raw['question'] as Record<string, unknown>)['requestId'])
        ? { t, question: raw['question'] as unknown as AgentQuestion }
        : null
    case 'askpass-request':
      // 同 permission-request/answer-request:只判「是个对象 + requestId 形状对」。里面的内容
      // **不可信**(节点和 agent 是同一个用户在跑),由 wire-askpass.ts 的 askpassFromNode 重建。
      return isObj(raw['info']) && isWireId((raw['info'] as Record<string, unknown>)['requestId'])
        ? { t, info: raw['info'] as unknown as SudoAskpassRequest }
        : null
    case 'host-exec-request': {
      // 信封校验**到此为止**:`command` 只判「非空字符串 + 不超过 4KB」,**不在这一层看内容** ——
      // 内容判定归控制面的四道闸(红线 + 那张卡片)。coerce 只保证形状,这是文件头那条规矩。
      if (!isWireId(raw['runId']) || !isWireId(raw['requestId'])) return null
      if (!isHostExecCommand(raw['command'])) return null
      const why = raw['why']
      if (why !== undefined && (typeof why !== 'string' || why.length > MAX_HOST_EXEC_WHY_LEN)) return null
      const bg = raw['background']
      if (bg !== undefined && typeof bg !== 'boolean') return null
      // `sync` 和 `background` 同规矩:**认不出就整条拒**,不悄悄丢掉这个字段。这一层的
      // 契约是"形状不对的信封不放进来",而节点侧的 zod 已经挡过一遍合法值 —— 能带着一个
      // 野值走到这儿的只有伪造的消息,那时"拒"比"当成 refresh 跑一趟"更该发生。
      const sync = raw['sync']
      if (sync !== undefined && sync !== 'refresh' && sync !== 'reuse') return null
      // artifacts 走和 `command`/`why` 不一样的规矩:它不是枚举,形状对不对交给
      // `coerceArtifactGlobs`(非数组 → undefined,坏条目/超长/超量各自过滤,不整条拒)——
      // 这个函数本来就是为"控制面收到的那串 glob"写的,这里和控制面调用的是同一份实现。
      const artifacts = coerceArtifactGlobs(raw['artifacts'])
      return {
        t,
        runId: raw['runId'],
        requestId: raw['requestId'],
        command: raw['command'],
        ...(why !== undefined ? { why } : {}),
        ...(bg === true ? { background: true } : {}),
        ...(sync !== undefined ? { sync } : {}),
        ...(artifacts ? { artifacts } : {})
      }
    }
    case 'host-run-ctl': {
      if (!isWireId(raw['runId']) || !isWireId(raw['requestId'])) return null
      const op = raw['op']
      if (op !== 'check' && op !== 'stop') return null
      // 把手在这一层只判**形状**(信封校验的规矩),"是不是我发出去的那一个"归控制面的
      // isHostRunHandle + 把手表 —— 那才是闸,这里只是不让明显不是字符串的东西进去。
      if (typeof raw['handle'] !== 'string' || !raw['handle'] || raw['handle'].length > 200) return null
      return { t, runId: raw['runId'], requestId: raw['requestId'], op, handle: raw['handle'] }
    }
    case 'ack':
      return isCorrelationId(raw['cid']) ? { t, cid: raw['cid'] } : null
    case 'result': {
      if (!isCorrelationId(raw['cid'])) return null
      if (raw['ok'] === true) return { t, cid: raw['cid'], ok: true, ...(raw['value'] !== undefined ? { value: raw['value'] } : {}) }
      if (raw['ok'] === false) return typeof raw['error'] === 'string' ? { t, cid: raw['cid'], ok: false, error: raw['error'] } : null
      return null
    }
    case 'state': {
      if (!isWireId(raw['runId'])) return null
      const out: Extract<NodeMsg, { t: 'state' }> = { t, runId: raw['runId'] }
      const sid = raw['sessionId']
      if (sid !== undefined) {
        if (sid !== null && !isWireId(sid)) return null
        out.sessionId = sid as string | null
      }
      if (raw['effort'] !== undefined) {
        if (!EFFORTS.has(raw['effort'] as AgentEffort)) return null
        out.effort = raw['effort'] as AgentEffort
      }
      if (raw['ultra'] !== undefined) {
        if (typeof raw['ultra'] !== 'boolean') return null
        out.ultra = raw['ultra']
      }
      if (raw['mode'] !== undefined) {
        if (!MODES.has(raw['mode'] as AgentMode)) return null
        out.mode = raw['mode'] as AgentMode
      }
      if (raw['alive'] === false) out.alive = false
      return out
    }
    case 'raw-log':
      return isWireId(raw['runId']) && Array.isArray(raw['entries'])
        ? { t, runId: raw['runId'], entries: (raw['entries'] as unknown[]).filter(isObj) as unknown as RawLogEntry[] }
        : null
    case 'fatal':
      return isWireId(raw['runId']) && typeof raw['error'] === 'string' ? { t, runId: raw['runId'], error: raw['error'] } : null
    case 'skills-missing': {
      const shas = raw['shas']
      if (!Array.isArray(shas) || shas.length === 0 || shas.length > MAX_MISSING_SHAS) return null
      if (!shas.every(isSha256Hex)) return null
      return { t, shas: shas as string[] }
    }
    default:
      return null
  }
}
