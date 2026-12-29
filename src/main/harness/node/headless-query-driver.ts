// ─────────────────────────────────────────────────────────────────────────────
// headless-query-driver —— colima 执行节点内那份**去 electron 化、收窄的** query() driver。
// 跑在执行节点(colima VM)内:纯 Node、零 electron、零 mac-store、零 selena MCP。
// ─────────────────────────────────────────────────────────────────────────────
//
// 它是 agent.ts `createSession` 的**收窄兄弟**:同一个 SDK `query()` 常驻流式会话骨架,但把所有
// 只在 mac 主进程成立的东西砍掉或降级。两边共用的**安全与翻译核心是同一份代码**,不是复刻:
//   · 权限策略  → permission-core(红线 hook + 沙箱边界 + tier-2 canUseTool);MCP 用 STRICT_GATE
//                 (VM 不挂任何 mcpServers,fail-closed 到最严档,恰好正确)。
//   · 消息翻译  → agent-translate(SDKMessage → AgentEvent);ctx.gate 省略 → 同样落到 STRICT。
//   · 驱动原语  → agent-input-queue(可推入、常开的用户消息队列)。
//   · 杂项映射  → agent-helpers(mapMode / parseQuestions / normalizeUsage / …)。
//
// ── §3 红线不变式(本文件最重要的一条)────────────────────────────────────────────
// **审批永远回控制面,节点绝不自作主张放行**。canUseTool 里除了三类零副作用的快放(TodoWrite /
// Task 家族)和 AskUserQuestion(转 requestAnswer),**每一个 tier-2 调用都 await
// handlers.requestPermission**(serve.ts 会把它打回控制面挂起)。控制面回 allow* → 映射成 SDK
// allow(allow-all 在本节点会话内缓存一份 —— 在 ApprovalBroker 实例里,只管接下来的 'normal' 危险度 ——
// 见 canUseTool 里的说明;allow-always/allow-persist 仍然不在这儿缓存,靠 `set-perms` 同步名单);
// 回 deny 或 abort → SDK deny(fail-closed)。Bash 红线在这里**二次**判否(纵深防御,PreToolUse
// hook 已先判一次)。
//
// ── 相对 agent.ts 主路径,首切**刻意不做**的(都不影响安全,只是 mac-only 便利)──────────
//   · 无记忆注入 / 无 MEMORY_TOOL_GUIDE:memoryBlockFor 是 mac-store 支撑的、不过 wire;VM 也不挂
//     selena MCP,讲了那几个工具就是撒谎。用 agent-system-prompt 的静态 append。
//   · ~~无检查点~~ **2026-08-26 两个都开了**(见下面 Options 里那两行的长注释)。当时开它们的理由
//     **不是**"要做回退"(那天 `rewind`/`rewindPreview` 还在直接拒),而是那两个 option 是
//     `rewindUuid` 的唯一来源,而 `rewindUuid` 是 `⑃ 分叉` 那颗按钮的门槛 —— 不开的下场是
//     "分叉在代码里通了、界面上压根没有入口"。`fork` 本身不需要检查点(`forkSession` 只抄 JSONL)。
//     **2026-08-27(P2)起回退也真接上了**:那两个方法打 `q.rewindFiles`,于是那两行现在**两件事
//     都撑着**(分叉的入口 + 回退本身)。⚠️ 谁要动它们,先看清动的是两条路而不是一条。
//   · 无自动打标签 / 无标题轮询 / 无能力快照:都是 mac「设置/历史」面板的东西,VM 没有那些界面。
//   · ~~无首响应看门狗~~ **2026-08-29 补上了**(判据与 mac 那条共用 agent-stall.ts)。当初砍它的
//     理由是「纯 UX 细节,控制面自己可以再补」—— 而代价被用户实测撞了个正着:VM 出不去外网时
//     CLI 活着静默重试,界面「思考中…」转了 **245 秒**,一个字的解释都没有。同一轮补的还有
//     stderr 尾巴(见下面 noteStderr)—— 那句真正说清问题的话此前是被整块丢掉的。
//   · 无 compact eta 学习:纯 UX 细节,砍掉少一堆 mac 依赖。
//   · model-config 只过来**一格**:`compactWindow`(auto-compact 窗口,2026-08-26 补)。它是用户在
//     设置页明确调过的、且**只影响花钱与返工节奏**的旋钮,不传的下场是"界面 150K、实际 167K"。
//     服务地址 / 令牌 / 模型槽位仍然不过来(那几样牵扯凭据,VM 有它自己的登录态)。
//   · 其余无 model-config:model 缺省就交给 SDK(账户默认模型,spike 已证明可跑);setModel 收到空值时
//     跳过(SDK 没有"改回不指定"的活口)。settingSources 恒为 []、strictMcpConfig 恒 true(Selena
//     owns policy,与 spike 一致)。
//   · 认证:靠进程 env `CLAUDE_CODE_OAUTH_TOKEN`(entry/main 启动时注入),不注入 ANTHROPIC_API_KEY。

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import {
  forkSession,
  getSessionMessages,
  query,
  type CanUseTool,
  type McpServerConfig,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import type { AgentEvent, ModelChoice, RawLogEntry } from '../../../shared/agent'
import type { AgentSession, SessionConfig, SessionHandlers, WireMcpServer, WireSkillPlugin } from '../driver'
import { coerceCompactWindow } from '../../../shared/model-config'
import { applySuggestGateEnv } from '../../../shared/prompt-suggest-gate'
import { coerceToolPolicy } from '../../../shared/tool-policy'
import { createInputQueue } from '../../agent-input-queue'
import { forkAtPoint } from '../../fork-point'
import { GENERAL_SYSTEM_APPEND, SELENA_SYSTEM_APPEND } from '../../agent-system-prompt'
import { coerceGatePerms, mergeHooks, permissionOptions } from '../../permission-core'
import { buildHooksFromList } from '../../hook-shell'
import { createHostExecMcpServer, HOST_EXEC_SERVER } from './host-exec-tool'
import { createNodeBroker, nodeMcpGate } from './node-broker'
import {
  askSideVia,
  CLI_EXITED_TEXT,
  CONNECT_FAILED_TEXT,
  gatewayAuthText,
  isAuthMessage,
  isResumeMissing,
  mapMode,
  modeFromSdk,
  normalizeUsage,
  parseQuestions,
  rewindWithFileList,
  toContextBreakdown,
  toFriendlyError
} from '../../agent-helpers'
import { createStallWatchdog } from '../../agent-stall'
import { createBgResyncWatchdog } from '../../agent-bg-resync'
import { hasSkillBlob, readSkillBlob } from './skill-blob-cache'
import { mkRuntimeTemp } from './runtime-tmp'
import { commandsFromQuery, contextCeilingFromQuery, newSlashState, translateSdkMessage, type TaskAccum } from '../../agent-translate'
import { resumedTasks } from '../../resume-tasks'
import { createWakeWatcher, localTranscriptPath } from '../../bg-note-live'
import { beginAskpassSession, nodeCredentialTarget } from '../../sudo-askpass'

/**
 * 那条「原始报错」通知的正文。它自己**不解释任何事** —— 解释的话由紧挨着它的那句人话说
 * (「连不上服务」/「出了点问题」),这一条只是把机器证据摆出来,折叠在「详情」里。
 */
const DIAG_NOTICE_TEXT = '引擎那边的原始报错(排错用)'

/** 同本机那句(agent-helpers 的 RESUME_MISSING_TEXT),只是出事的机器不同,多一种原因:项目是从别的机器搬过来的。 */
const NODE_RESUME_MISSING_TEXT =
  '这段对话的上下文没接上:Claude Code 在执行节点上找不到它的会话记录(可能被清理了,也可能这段是项目搬到这台机器之前聊的),所以刚才这一句它没收到。界面上的历史还在,但它已经不记得这些内容了,在这个标签里再发也接不上。要继续,请点标签栏的「＋」开一个新对话,把需要的背景再交代一遍。'

/**
 * askpass helper 脚本(`selena-askpass.sh`)落盘的目录(P2,N 注入器)。**这台执行节点进程级
 * 共享、懒建一次** —— 脚本内容是静态的(`sudo-askpass.ts` 的 `ensureAskpassHelper` 每次调用都
 * 先 `existsSync` 再决定要不要重写),没必要跟着每一次 sudo 调用新开一个临时目录。
 */
let askpassHelperDir: string | null = null
function ensureAskpassHelperDir(): string {
  if (!askpassHelperDir) askpassHelperDir = mkRuntimeTemp('askpass-')
  return askpassHelperDir
}

/** materializeSkillPlugins 的产物:挂上了什么、缺了什么、整份没挂的是哪几个。 */
interface SkillMount {
  /** 真的挂上的 plugin 根目录(喂给 `Options.plugins`)。 */
  dirs: string[]
  /** 整棵临时树的根,`end()` 时一次 `rmSync` 全清掉。 */
  root: string
  /** 缓存里缺的内容地址(去重)。回给控制面划掉记账,下一段会话自动补送。 */
  missing: string[]
  /** 整份没挂上的 plugin:名字 + 一句能读的原因(要报进对话)。 */
  dropped: Array<{ name: string; why: string }>
}

/**
 * 把 wire 过来的技能 plugin **装配**进这段会话生命期内的临时目录(P0′,设计文档
 * §3.P0′、§6 第 4 条拍板:不落 VM 的常驻盘)。
 *
 * A+B(2026-09-03)之后,`config.skills` 里只剩**清单** —— 每个文件是 `{sha, size, exec}`,
 * 真正的字节在进程级 blob 缓存里(skill-blob-cache.ts),由 `skills-blobs` 帧在 `create` 之前
 * 送到。所以这里做的是"按 sha 取内容 + 摆成目录树 + 补可执行位",不再是"把字符串写下去"。
 *
 * ── 全有或全无 ────────────────────────────────────────────────────────────────
 * 只要一份 plugin 里有**任何**一个文件装不上(路径越界 / 缓存缺块 / 写失败),这一份 plugin
 * **整个不挂**,并记进 `dropped`。这条是本轮要修的病的正面回答:archify 那种"SKILL.md 在、
 * bin/ 不在"的技能比没装还坏 —— 模型会照着 SKILL.md 去调一个不存在的脚本,失败得莫名其妙。
 * 少挂一个技能是明面上的缺失,挂个残的是暗地里的谎。
 *
 * **入站一律 UNTRUSTED**:每个相对路径落盘前都校验解析结果仍在这个 plugin 自己的子目录**内**,
 * `..`/绝对路径一律拒(拒法就是上面那条:整份不挂)。
 *
 * 返回 `null` = 没有技能要挂(`plugins` 缺席/为空,或临时目录本身建不出来 —— 建不出来就当没有
 * 技能,不阻塞会话本身)。
 */
function materializeSkillPlugins(plugins: WireSkillPlugin[] | undefined): SkillMount | null {
  if (!plugins || plugins.length === 0) return null
  let root: string
  try {
    // ⚠️ 落点在 `tmpdir()/selena-runtime/` 下,**不能**放 tmpdir 顶层:e2e/cleanup.mjs 的
    //    sweepStale 会把顶层带 `selena-` 的目录当测试残留删掉,而这棵树在会话开头写完就不再动
    //    ——十分钟后被判陈旧,等于把**正在跑**的会话的技能目录从 SDK 脚下抽走(见 runtime-tmp.ts)。
    root = mkRuntimeTemp('skills-')
  } catch (err) {
    console.warn('[harness-node] 技能临时目录建不出来,这段会话不带任何技能:', err)
    return null
  }
  const dirs: string[] = []
  const missing = new Set<string>()
  const dropped: Array<{ name: string; why: string }> = []

  for (const plugin of plugins) {
    const pluginRoot = join(root, plugin.name)
    const entries = Object.entries(plugin.files)

    // ── 第一趟:只看不写 ──────────────────────────────────────────────────────
    // 先把整份 plugin 判一遍再动手,这样"全有或全无"不需要回滚已经写下去的一半。
    let why: string | null = entries.length === 0 ? '这份 plugin 一个文件都没有' : null
    const lack: string[] = []
    for (const [rel, f] of entries) {
      const abs = join(pluginRoot, rel)
      if (isAbsolute(rel) || !(abs === pluginRoot || abs.startsWith(pluginRoot + '/'))) {
        why ??= `有一条越界路径:${rel}`
        break
      }
      if (!hasSkillBlob(f.sha)) lack.push(f.sha)
    }
    // 缺块**先记账再决定挂不挂** —— 就算这份 plugin 因为别的原因也挂不上,这些 sha 该补还是要补。
    for (const sha of lack) missing.add(sha)
    why ??= lack.length > 0 ? `内容缓存里缺 ${lack.length}/${entries.length} 个文件` : null

    // ── 第二趟:写 ───────────────────────────────────────────────────────────
    if (!why) {
      for (const [rel, f] of entries) {
        // 一趟和二趟之间理论上能被 LRU 淘汰掉(极小概率)。读不到就按缺块处理,不凑合。
        const data = readSkillBlob(f.sha)
        if (!data) {
          missing.add(f.sha)
          why = `「${rel}」的内容在装配途中从缓存里没了`
          break
        }
        const abs = join(pluginRoot, rel)
        try {
          mkdirSync(dirname(abs), { recursive: true })
          // 这里**刻意**用裸 writeFileSync,不走 store-file 的 writeFileAtomic —— P0-2 那条红线
          // (先截断、崩在中间、读路径把半截文件安静降级成默认值)在这个点上一条都不成立:
          //  · `root` 来自 mkdtempSync,是这段会话独有的新目录 —— `abs` 从不预先存在,**没有
          //    旧内容可截断**,原子替换在保护一份不存在的文件;
          //  · 整棵树在 `end()` 里一次 rmSync 清掉(见那儿的 P0′ 注释)—— 崩了也没有任何东西
          //    活到下一次被读,谈不上"半截的 sidecar"。
          // 而换成 writeFileAtomic 反倒**会**带一个真问题:它末尾 markSeen(path) 往 store-file
          // 的模块级 ownStamp Map 里插一条,而这个 Map 没有摘除路径的出口。执行节点是长命进程、
          // 会话来来去去,每段会话的技能文件都会往里加几条**指向已被删掉的临时路径**的条目 ——
          // 拿一个慢性泄漏换一个这里不需要的原子性。
          // eslint-disable-next-line no-restricted-syntax
          writeFileSync(abs, data)
          // 可执行位:archify 那种带 `bin/*.mjs` 的技能,丢了这一位就等于没装 —— SKILL.md 里
          // 写着让模型直接跑它,而它 chmod 之后才跑得起来。umask 管不了这个,只能显式补。
          chmodSync(abs, f.exec === true ? 0o755 : 0o644)
        } catch (err) {
          why = `「${rel}」写不出来:${err instanceof Error ? err.message : String(err)}`
          break
        }
      }
    }

    if (why) {
      console.warn(`[harness-node] 技能「${plugin.name}」整份没挂 —— ${why}`)
      dropped.push({ name: plugin.name, why })
      // 半棵树留着会被 `Options.plugins` 之外的东西看见吗?不会 —— 但留着也没用,清掉省磁盘。
      try {
        rmSync(pluginRoot, { recursive: true, force: true })
      } catch {
        // 清不掉不影响结论:整个 root 在 end() 时还会再删一次。
      }
      continue
    }
    dirs.push(pluginRoot)
  }
  return { dirs, root, missing: [...missing], dropped }
}

/**
 * 开一段**执行节点侧**的流式会话。签名与 agent.ts 的 createSession 逐字段一致(都实现 driver.ts
 * 的 `AgentSession`),所以 headless-driver 只需把 throw 换成本函数调用,serve.ts 零改动。
 */
export function createHeadlessSession(config: SessionConfig, handlers: SessionHandlers): AgentSession {
  const { cwd, runId, model, effort, ultracode, mode, resume, generalMode } = config
  // 工作目录**由这一侧保证存在** —— 控制面对远程项目刻意不 stat、不 mkdir(那是执行节点上的路径,
  // 宿主上没有它才是躲开宿主上的文件扫描 的全部意义,见 projects.ts 的 dirForProject)。所以第一次把一个远端
  // 项目派进来时,这个目录可能还不在:不建的话 query() 会以「cwd 不存在」这种晦涩形式失败。
  // 失败(权限/只读挂载)不在这儿抛 —— 让 query() 自己报,它的错误消息比这里编的更准。
  try {
    mkdirSync(cwd, { recursive: true })
  } catch (err) {
    console.error('[harness-node] 工作目录建不出来,交给 query() 报错:', cwd, err)
  }
  const input = createInputQueue()
  const abortController = new AbortController()
  // 三个旗子和 agent.ts 同名、同义。`endedByUs` 不能拿 `abortController.signal.aborted` 顶替:子进程死后
  // SDK 会自己 abort 这个 controller(agent-dead-session.test.ts 实测)。
  let loopEnded = false
  let endedByUs = false
  let resumeExplained = false
  const toolLabels = new Map<string, { title: string; name: string }>()
  const suppressed = new Set<string>()
  // resume 时拿历史垫底 —— 否则恢复后第一条 TaskUpdate 找不到人,清单变成「任务 1/2/3」(resume-tasks.ts)。
  const tasks: TaskAccum[] = resumedTasks(cwd, resume)
  const pendingCreates = new Map<string, { content: string; activeForm?: string }>()
  let sessionId: string | null = null
  // 被后台回报叫醒的那一轮(和 agent.ts 同一件事,见 bg-note-live.ts):jsonl 在这台节点上,就地读。
  const wakeWatch = createWakeWatcher(() => (sessionId ? localTranscriptPath(cwd, sessionId) : null))
  let currentModel = model
  let currentEffort = effort
  let currentUltra = ultracode ?? false
  let currentMode = mode
  // 用户在 mac「设置 → 模型 → 主对话的工具权限」里配的两份名单,由控制面在 create 时随
  // config 发进来(VM 读不到任何 mac 设置)。**wire 入站一律 UNTRUSTED** → coerce 一遍(形状不对
  // 就降级成空名单,绝不抛);`set-perms` 改的也是这一个变量,所以下面必须传 **getter** 而不是快照。
  // 用 coerceGatePerms 而不是 coercePermRules:mac 上设置文件读不出来时带过来的 `unreadable` 要留着,
  // 闸据此把本该放行的改成先问(和本机会话同一个 fail-closed,0-5)。
  let perms = coerceGatePerms(config.permissions)
  let permSeq = 0
  // 「允许所有操作」(allow-all)的会话内缓存在 Broker 实例里(见下面 createApprovalBroker)。
  /**
   * 这段会话眼下挂着哪些用户 MCP 服务器 + 各自的信任档(P4,§6.5.3/§6.5.5)。`create` 那一刻是
   * `config.mcpServers` 的快照;`setMcp` 之后跟着更新 —— 和 `perms` 同一个道理:必须是可变
   * 引用 + 下面 `mcpGate` 用 getter 读法,不能是常量快照(否则"刚打开的服务器"永远查不到
   * 信任档,权限门会把它的每一次调用都当成陌生 `mcp__*` 判 `ops` 档)。
   */
  let mcpDefs: Record<string, WireMcpServer> = config.mcpServers ?? {}
  /**
   * 「设置 → 模型 → 上下文压缩」那个滑杆,随 create 的 config 进来(同上:VM 读不到 mac 设置)。
   * `0` = 不表态 ⇒ 下面**根本不传 `env`**,行为逐字节等于这个字段存在之前。
   *
   * ⚠️ **刻意不直接用 `coerceCompactWindow(config.compactWindow)`。** 那个函数的第一条语义是
   *    「不是有限数 → 默认 150K」,那是给**mac 上的老存档**设计的(没有这个键的 model-config.json
   *    升级后该开着功能)。在 wire 这一侧同一条语义是反的:字段缺席意味着**控制面没表态**
   *    (老 mac 版本 / 被中间层吃掉),此时替用户拍一个 150K 等于凭空把压缩点提前 50K —— 那是
   *    会改变账单和返工次数的动作,不该由"没收到消息"触发。所以只认 `number`,其余一律 0。
   *    数字本身照旧交给 `coerceCompactWindow` 夹(步长/上下限/CLI 的静默 Math.max(100K) 那条),
   *    夹取口径**不在这里抄第二遍**。
   *
   * ⚠️ 判据是 `Number.isFinite` 而不是 `typeof === 'number'`:`NaN` 也是 number,而它会**穿过**
   *    上面那道意图直接掉进 coerceCompactWindow 的 150K 默认里(单测里被杀掉的正是这一条)。
   *    JSON 表示不出 NaN,所以这条今天走不到 —— 留着是因为 driver 边界不只有 wire 一个入口,
   *    而"走不到"是个会变的性质,"缺席就别替用户拍值"不是。
   */
  const compactWindow = Number.isFinite(config.compactWindow) ? coerceCompactWindow(config.compactWindow) : 0
  const suggestGate = config.suggestGate === 'on' || config.suggestGate === 'off' ? config.suggestGate : undefined
  // P0′(设计文档 §3.P0′):技能内容随 config 一次性过 wire,这里落地成临时
  // 目录。`create` 之后的技能变更不会热推(§0′遗留限制,见 driver.ts `SessionConfig.skills`
  // 文档),所以这份落地只做**一次**,不需要像 `mcpDefs`/`perms` 那样留可变引用。
  const skillPlugins = materializeSkillPlugins(config.skills)
  if (skillPlugins && (skillPlugins.missing.length > 0 || skillPlugins.dropped.length > 0)) {
    // ⚠️ **必须延到本函数返回之后**才能碰 handlers.onEvent:serve.ts 的 onEvent 里带一句
    //    pushState(entry),而 entry.session 要等 createSession 返回才被填上 —— 在这儿同步发
    //    会当场 TypeError,再被 openSession 的 try/catch 翻译成一条莫名其妙的 `fatal`。
    //    onSkillsMissing 没这个问题(它只 send),但两条一起延更好读,顺序也和用户看到的一致。
    const { missing, dropped } = skillPlugins
    setTimeout(() => {
      if (dropped.length > 0)
        handlers.onEvent({
          kind: 'notice',
          runId,
          level: 'warn',
          // ⚠️ 纯文本,不能写 markdown(notice 在渲染层是 `{item.text}` 直出)。
          text: `有 ${dropped.length} 个技能这次没能装到执行节点上,这段会话里用不了:${dropped.map((d) => d.name).join('、')}。宁可不挂也不挂个缺文件的 —— 缺文件的技能会让我照着说明去调一个不存在的脚本。`,
          detail: dropped.map((d) => `${d.name}:${d.why}`).join('\n')
        })
      // 记账划掉放在通知之后:它是给下一段会话用的自愈信号,不急在这一刻。
      if (missing.length > 0) handlers.onSkillsMissing?.(missing)
    }, 0)
  }
  // 挂起提示的 id：可读前缀便于排错,随机尾是纵深防御(真正的归属校验在 serve.ts 的 pending 侧)。
  const promptId = (kind: 'perm' | 'ask' | 'askpass'): string => `${runId}:${kind}:${++permSeq}:${randomBytes(9).toString('base64url')}`

  // C1: 跨回合累计的 token / 花费(喂给 translate 的 usage 事件)。与 agent.ts 同结构。
  const usageAcc = { session: 0, costUsd: 0, costCum: 0, tokCum: 0, liveOutputDone: 0, liveOutput: 0, thinkingDone: 0, thinkingLive: 0 }
  // 跨消息的流式状态:thinking 块是否开着、上次限流状态(每回合都报 rate_limit,只在变化时出提示)。
  const streamState = { thinkingOpen: false, lastRateStatus: '' }
  // 斜杠命令那一路的会话级状态(见 TranslateCtx.slash)。与 agent.ts 同结构。
  const slashState = newSlashState()

  // E17: 原始 SDK 消息环形缓冲(「技术信息」面板;控制面经 wire 拉 rawLog())。
  // stream_event 增量跳过(一回合几百条会把有信息量的挤掉);每条 JSON 截顶,单条巨型 tool_result
  // 不至于撑爆缓冲或 IPC 回包。
  const RAW_LOG_MAX = 300
  const RAW_JSON_CAP = 8_000
  const rawLog: RawLogEntry[] = []
  const recordRaw = (message: SDKMessage): void => {
    if ((message as { type?: string }).type === 'stream_event') return
    let json: string
    try {
      json = JSON.stringify(message)
    } catch {
      return
    }
    if (json.length > RAW_JSON_CAP) json = `${json.slice(0, RAW_JSON_CAP)}…(截断,共 ${json.length} 字符)`
    rawLog.push({ ts: Date.now(), json })
    if (rawLog.length > RAW_LOG_MAX) rawLog.splice(0, rawLog.length - RAW_LOG_MAX)
  }

  // ── CLI 的 stderr 尾巴 ───────────────────────────────────────────────────────
  // 2026-08-29 之前这个回调只有一行 `if (SELENA_DEBUG) console.error(...)` —— 于是 VM 里
  // 「Unable to connect to Anthropic services / Failed to connect to api.anthropic.com: ETIMEOUT」
  // 这句**唯一说清了问题的话**在非 debug 档被整块丢掉,即便开了 debug 也只写进节点进程的 stderr
  // (被 colima-node.ts:1027 转发到 mac 终端),控制面和界面都看不见。用户那次的表现就是:等了
  // 245 秒,最后只收到 CLI 自己吐的一句英文,而真正的原因一个字都没有。
  //
  // 现在留最后一段:它随「出事了」的那条 notice 一起过 wire,在界面上折叠成「详情」。
  // ⓘ 每轮开头清空(见 send):上一轮的报错挂在这一轮的失败下面,比没有更误导人。
  // ⓘ 只留尾部 4KB:CLI 的 stderr 偶尔会刷调试噪音,而有用的那几行永远在最后。
  const STDERR_TAIL_MAX = 4_000
  let stderrTail = ''
  const noteStderr = (data: string): void => {
    if (process.env['SELENA_DEBUG']) console.error('[sdk:stderr]', data)
    stderrTail = (stderrTail + data).slice(-STDERR_TAIL_MAX)
  }
  /**
   * 取走尾巴(**并清空**)。有东西可看才回字符串 —— 空的话调用方要**整条 detail 都不带**
   * (见 agent-events 的注释)。
   *
   * ⚠️ 清空是刻意的,而且是"取"这个名字的全部含义:同一轮里可能有两处想报同一段 stderr
   *    (看门狗到点、和随后那句「连不上服务」),不清空就会把同一段日志在对话里贴两遍。
   *    清空之后第二处只会拿到**这之后新写的**几行 —— 那正是它该说的。
   */
  const takeStderrTail = (): string | undefined => {
    const tail = stderrTail.trim()
    stderrTail = ''
    return tail || undefined
  }

  // 宿主执行通道(设计文档)。**只在 handlers 真的挂了 requestHostExec 时建** ——
  // 那等于控制面在 `create` 时说"这段会话开了通道"(serve.ts 按 `config.hostExec` 决定挂不挂)。
  // 关着时这个 MCP server 根本不存在,她看不到这个工具,也就不会一直试、一直失败(§5.1)。
  const hostExecServer = handlers.requestHostExec
    ? createHostExecMcpServer(handlers.requestHostExec, abortController.signal, handlers.requestHostRunCtl)
    : undefined

  const mcpGate = nodeMcpGate(hostExecServer !== undefined, () => mcpDefs)

  // canUseTool = tier-2 网关。只有过了红线 hook、且没被 tier-1 自动放行的调用才到这儿。
  // §3 红线:节点**绝不自作主张放行** —— 判定顺序在 approval-broker.ts,节点这边的差异在 node-broker.ts。
  const broker = createNodeBroker({
    cwd,
    runId,
    // PreToolUse hook 已经跑过 gateToolCall,SDK 的 permissionMode 自己执行模式。
    runGate: false,
    simulateModes: false,
    // `set-perms` 改的是 `perms` 这个变量 → 必须是 getter。
    getPerms: () => perms,
    gate: mcpGate,
    requestPermission: handlers.requestPermission,
    permId: () => promptId('perm'),
    // AskUserQuestion 不是 allow/deny,是 Claude 请用户选;把选择经 requestAnswer 回控制面,
    // 结果按 SDK 契约塞回 updatedInput.answers。
    intercept: async ({ tool, input }, signal) => {
      if (tool !== 'AskUserQuestion') return undefined
      const questions = parseQuestions(input['questions'])
      if (questions.length === 0) return { behavior: 'allow', updatedInput: input }
      const answer = await handlers.requestAnswer({ runId, requestId: promptId('ask'), questions }, signal)
      if (answer.kind === 'answer') return { behavior: 'allow', updatedInput: { ...input, answers: answer.answers } }
      return { behavior: 'deny', message: '用户跳过了这个问题,请根据已有信息继续,或采用最稳妥的默认方案。' }
    }
  })

  const canUseTool: CanUseTool = async (toolName, toolInput, opts) => {
    // mode 只给 Broker 的模式模拟读,Claude 不开那一步;缺省 = edit,同 mapMode。
    const r = await broker.decide({ tool: toolName, input: toolInput, mode: currentMode ?? 'edit', signal: opts.signal })
    // deny —— 把用户的白话改道带回给 Claude(有的话)。abort 边路也走这里 → fail-closed。
    if (r.behavior === 'deny') return { behavior: 'deny', message: r.message }
    // 下面两件在控制面回**任何一种** allow 档时都做(allow / allow-always / allow-persist / allow-all)。
    // ⚠️ 本机 agent.ts 只在 `allow` 时做,这是两边原有的漂移,P1a 刻意保持原样。
    if (r.via === 'card') {
      // 批准 ExitPlanMode 后 SDK 会离开 plan 模式(转 acceptEdits 开干);把本地 currentMode
      // 跟上,否则 setMode() 的早退会以后拒绝再进 plan。
      // ⚠️ 这里**不是**档位变化的权威来源(EnterPlanMode 不走权限卡,这个分支对它永远不执行),
      //    权威的那条在下面消息循环里的 `modeFromSdk`。同 agent.ts。
      if (toolName === 'ExitPlanMode') currentMode = 'edit'
      // 批这张卡只是「以后这条命令真要密码时可以用 Selena 弹框」——密码输入本身是惰性的,
      // 等 sudo 真的调 SUDO_ASKPASS helper 才发生(见 sudo-askpass.ts 文件头)。没有
      // `requestAskpassPassword` 就按原样放行,不是回归——serve.ts 今天总是挂它,缺席只会发生在
      // 更老的控制面版本。`r.forceAsk` = Broker 第 4 步判出的裸 sudo/doas。
      //
      // `beginAskpassSession` 自己的归属闸只认得出"这条 sudo 是不是落在**这台**机器上"
      // (它看不见"这台机器相对 Mac 控制面是 local 还是 remote"——那是控制面才有意义的
      // 概念,VM 里的代码不该、也不需要知道)。`nodeCredentialTarget()` 在这儿补上那一层:
      // 无论 VM 内部判定是 `local`/`direct`,填进凭据卡的都是"这台 VM 的身份、scope:remote"
      // (task #12,见 sudo-askpass.ts 里那段注释)。
      if (toolName === 'Bash' && r.forceAsk && handlers.requestAskpassPassword) {
        const requestAskpass = handlers.requestAskpassPassword
        const bashCommand = typeof toolInput['command'] === 'string' ? toolInput['command'] : ''
        const session = beginAskpassSession({
          runId,
          command: bashCommand,
          signal: opts.signal,
          helperDir: ensureAskpassHelperDir(),
          onPasswordNeeded: (attempt, maxAttempts) =>
            requestAskpass(
              {
                runId,
                requestId: promptId('askpass'),
                commandPreview: bashCommand,
                attempt,
                maxAttempts,
                kind: 'sudo',
                target: nodeCredentialTarget()
              },
              opts.signal
            )
          // ⚠️ 这里**没有** appendAudit 那一步(agent.ts:829 有):`main/audit.ts` 落盘在
          // `app.getPath('userData')`,这段代码跑在零 electron 的 VM 里够不着。remote-client.ts
          // 今天对远程会话的 permission-request 也是同一个口径(不落 audit.jsonl)——这不是
          // 这次改动新开的缺口,是远程 harness 既有的、尚未补齐的那一半(见该文件头注释②)。
        })
        return { behavior: 'allow', updatedInput: { ...toolInput, command: session.command } }
      }
    }
    return { behavior: 'allow', updatedInput: r.updatedInput }
  }

  // 拆出来是因为下面要**合并**它的 hooks —— 直接写 `hooks: {…}` 会把 PreToolUse 静默覆盖掉。
  //
  // 第二个参数传的是 **getter**(`() => perms`,不是 `perms`):hook 每次工具调用现读,于是
  // `set-perms` 一到、下一次调用就按新名单判 —— 和本机那条「改完立即生效,不用重开对话」同一个契约。
  // deny 名单必须落在这个 hook 里:hook 的 deny 在**任何** permissionMode 下都成立(含 bypass),
  // 也在"上游规则预批准、canUseTool 被跳过"时成立。只在 canUseTool 里判 = 在 acceptEdits 档下静默失效。
  //
  // gate 传 `mcpGate`(不再是 `hostExecServer ? HOST_EXEC_GATE : undefined`)——否则 tier-3 的
  // PreToolUse hook 会把 wire 过来的用户 MCP 工具也当成陌生 `mcp__*` 一律判 `ops` 档,没开运维
  // 模式就直接 deny,新连上的服务器等于摆设。`mcpGate` 在没有宿主执行、也没有用户 MCP 时
  // 逐字节等价于原先的 `undefined`(两者对任何 server 都回 null),这不是把门放松了。
  const perm = permissionOptions(cwd, () => perms, mcpGate)

  const options: Options = {
    cwd,
    abortController,
    resume,
    // ⚠️ 2026-08-31:这条注释曾经写着"model 缺省就交给 SDK 账户默认",而 SDK 的账户默认
    // 对网关账号是灾难——CLI 内置默认解析出的是 Claude 官方 id,网关的命名空间里没有这个
    // 名字,必 400(`Invalid model name passed in model=claude-opus-5`)。真相是:这一侧
    // (VM)确实读不到 mac 设置里的「对话」槽位,**所以修法从来不该在这儿**——`config.model`
    // 现在由 `ipc-context.ts` 的 `makeSession` 在 mac 侧现解出账号配置的具体模型名之后才
    // 发过来(同 agent.ts 本机那条 `model || modelFor(...)` 的回退,只是挪到了唯一读得到
    // 账号配置的地方)。这里缺省(空/undefined)只会在账号确实没配这个槽位时出现——网关账号
    // 走不到这一步(建 session 之前 `modelUnconfiguredWarning` 已经拦了),订阅账号缺省则是
    // 安全的,交给 SDK 账户默认没问题。
    ...(model ? { model } : {}),
    effort,
    // 保留 Claude Code 预设 agent 提示,叠上 Selena 的静态行为约定(在 cwd 里干活、用 TodoWrite 规划、
    // 不开系统浏览器、画图用 mermaid、给足技术细节)。settingSources:[] 跳过 CLAUDE.md,这是唯一的约定通道。
    systemPrompt: { type: 'preset', preset: 'claude_code', append: generalMode ? GENERAL_SYSTEM_APPEND : SELENA_SYSTEM_APPEND },
    permissionMode: mapMode(mode),
    // C1: 流式吐部分消息,文本/思考逐 token 到,能显示实时 token 计数。
    includePartialMessages: true,
    // 同 agent.ts:不传这一格就跟 CLI 默认走,而 Opus 5 那批的默认 `display:'omitted'` 会让思考
    // 块以**空文本**流过来、被 agent-translate 的真值判断丢掉,「思考中…」整段一个字都没有。
    thinking: { type: 'adaptive', display: 'summarized' },
    // 设计文档 §1.2 A 批:和本机引擎(agent.ts)同一个理由——没有它,子代理
    // 进度面板的 summary 字段是空的。
    agentProgressSummaries: true,
    // 输入框灰字「猜你下一句」:同 agent.ts。翻译走同一个 translateSdkMessage,这边只需开开关。
    promptSuggestions: true,
    // §7 A′:同 agent.ts —— 子代理正文转发,归属分流共用 agent-translate.ts 那一份。
    forwardSubagentText: true,
    // ── 检查点那两行(2026-08-26 补,设计文档 §3.2 收尾时发现是硬依赖)─────────────
    //
    // ⚠️ **加它们的时候不是为了"回退"** —— 那天 `rewind` / `rewindPreview` 还在直接拒。
    //    (2026-08-27 / P2 起它们真调 `q.rewindFiles` 了,于是这两行现在**同时**撑着回退本身;
    //    下面这段讲的是它们最初、也最容易被漏掉的那个作用。)
    //    加它们的唯一理由是:`⑃ 分叉` 那颗按钮的门槛是气泡上的 `rewindUuid`,
    //    而这个字段**只有这两条来路**,两条都锁在这两行后面:
    //      · 活标签:`replay-user-messages` 让 CLI 把每条提问**回放**成一条带 `uuid` 的 user
    //        消息 → `agent-translate.ts:660` 翻成 `rewindPoint` 事件 → `chat-log.ts:549` 挂到气泡上。
    //      · 历史标签:`enableFileCheckpointing` 让 CLI 往 jsonl 里写 `file-history-snapshot` 行,
    //        `transcript-parse.ts:150` 只给**出现在某条快照行 messageId 上**的 user 行发 `rewindUuid`。
    //    不开的下场极其难查:分叉这条链路(ws 那支 + `sessions.fork` RPC 那支)全都通、单测全绿、
    //    能力矩阵一枚绿勾,而 VM 项目的对话里**连那个「⋯」菜单都不出现**。
    //
    // ⚠️ 两个必须**同时**开。`enableFileCheckpointing` 单开什么都不发 —— 这是 mac 侧
    //    (`agent.ts:735/740`)用真日志验过的结论,那边有整段说明。`replay-user-messages` 没有
    //    对应的 Options 字段,只能当裸 CLI flag 从 extraArgs 走。**这两行和 agent.ts 那两行是
    //    同一条策略的第二个执行点,别让两边分叉。**
    //
    // 代价:CLI 会在改文件前往 VM 的盘上留备份。它落在 VM 里(`~/.claude`),不碰 mac 的盘,
    // 所以不动 「不落宿主盘」那条前提;占的是 colima 那块虚拟盘。
    enableFileCheckpointing: true,
    extraArgs: { 'replay-user-messages': null },
    // Ultracode = xhigh effort + 常驻工作流编排;非 ultracode 不带 flag。
    settings: currentUltra ? { ultracode: true, enableWorkflows: true } : {},
    // 隔离:Selena owns 权限策略,恒 settingSources:[](不吃磁盘 settings/MCP,项目无法注入绕过管道的
    // allow 规则)、strictMcpConfig:true。与 spike 一致。VM 不注入 ANTHROPIC_API_KEY —— 复用进程 env 里的
    // CLAUDE_CODE_OAUTH_TOKEN(entry/main 启动时已设)。
    settingSources: [],
    strictMcpConfig: true,
    // 下面 `mcpServers` 里 wire 过来的用户 server 带着解密后的密钥:走 stdin 的 initialize 请求,
    // 不上 `--mcp-config` 命令行(默认 'argv' 会让同机任何用户 `ps` 都读得到)。理由与实测同
    // main/model-config.ts 的 `sdkEnvOptions`(这里不能 import 那个文件,所以各写一份)。
    mcpServersDelivery: 'initialize',
    // 上面那行内联 `settings` 同样走 initialize,不上 `--settings` 命令行。理由同 model-config.ts
    // `sdkEnvOptions` 里 settingsDelivery 那段(0.3.345 起不设置即 deprecated,将来默认就是它)。
    settingsDelivery: 'initialize',
    // ── auto-compact 窗口:mac 那个滑杆在这一侧的**全部**落地 ─────────────────────────
    //
    // 这个 env 在 CLI 里优先级最高(env > settings > 实验 > 模型默认 > auto),所以它**不受上面
    // 那行 `settingSources: []` 影响** —— env 和 settingSources 是 Options 的两个独立字段。
    // 只能写纯整数:CLI 用 parseInt,'150k' 会变成 150 再被静默抬成 100K(判据同 main/model-config.ts
    // 的 buildSdkEnv,那边有整段说明;这里是同一条策略的第二个执行点,别让两边分叉)。
    //
    // ⚠️⚠️ **`...process.env` 这一句删不得。** SDK 的 `env` 是**替换**语义(不是叠加),而这个
    //      节点进程的 env 里装着 VM 里唯一的认证来源 `CLAUDE_CODE_OAUTH_TOKEN`(由
    //      colima-node.ts 的 buildRemoteNodeCommand export)和那段补出来的 `PATH`
    //      (非交互 ssh 不 source rc)。少了它,症状是**整台引擎认证全崩**、而且只在"用户把滑杆
    //      从 0 拖到某个值"之后才出现 —— 最难归因的那一类。
    //
    // 0(= 不表态)且没有网关账号时**整个 `env` 键都不出现**,而不是传一份「等价的
    // process.env」:后者看着一样,但等于把这条路从"SDK 默认继承"改成"我们自己组",凭空多
    // 一个可以出错的地方。
    //
    // ── P4:网关账号(§3/§8)────────────────────────────────────────────────────────
    // `config.gatewayAccount` 有值 = 解析出来的账号是网关档且填了地址,mac 侧已经把令牌解出来
    // 了(过的是已认证的私有通道,见 driver.ts 的 `SessionConfig.gatewayAccount` 文档)。这里
    // 照抄 `main/model-config.ts` 的 `buildSdkEnv` 那段网关分支——不能 import 那个文件
    // (electron-free 的硬规矩,build-harness-node.mjs 会拿"零 electron require"体检拦),独立
    // 写一份小的。⚠️ **不落盘**:下面这坨只是 `Options.env`(spawn 子进程时的一份内存拷贝),
    // 不写任何文件,会话一结束就跟着子进程一起没了。
    // 灰字的额度闸(`config.suggestGate`,mac 侧按用量 + 设置里的暂停线算好)也只是一行 env,
    // 同 compactWindow:缺席 = 不表态,不碰 env。只认 'on'/'off' 两个值,别的当缺席。
    ...(compactWindow > 0 || config.gatewayAccount || suggestGate
      ? {
          env: (() => {
            const env: NodeJS.ProcessEnv = { ...process.env }
            if (compactWindow > 0) env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'] = String(compactWindow)
            applySuggestGateEnv(env, suggestGate)
            const baseUrl = config.gatewayAccount?.baseUrl?.trim()
            if (baseUrl && config.gatewayAccount?.token) {
              env['ANTHROPIC_BASE_URL'] = baseUrl
              env['ANTHROPIC_AUTH_TOKEN'] = config.gatewayAccount.token
              delete env['ANTHROPIC_API_KEY']
            } else {
              // 没账号信息,或账号信息不全(比如令牌解不出来)—— 三个键都删,回落 VM 自己的
              // 订阅登录态(`CLAUDE_CODE_OAUTH_TOKEN`,不在这三个键里,不受这段影响)。
              // 同 buildSdkEnv 那条注释:不能只删 API_KEY,三个都要删。
              delete env['ANTHROPIC_BASE_URL']
              delete env['ANTHROPIC_AUTH_TOKEN']
              delete env['ANTHROPIC_API_KEY']
            }
            return env
          })()
        }
      : {}),
    // MCP servers:自家那个 in-process 宿主执行 server(**in-process `type:'sdk'`**——不起子进程、
    // 不开端口,工具体就是一次「请控制面动手」的 wire 往返;§10.1 已核实它被 SDK 空闲钟豁免,
    // 真正掐时间的是控制面 runner 里那两把钟)+ P4 wire 过来的用户 MCP 服务器(§6.5.3/§8,含
    // 解密后的密钥,同上不落盘)。`strictMcpConfig: true` 挡的是**磁盘上的** MCP 配置(项目/
    // 用户 settings),挡不掉也不该挡这里显式传进来的这些。
    ...(hostExecServer || (config.mcpServers && Object.keys(config.mcpServers).length > 0)
      ? {
          mcpServers: {
            ...Object.fromEntries(Object.entries(config.mcpServers ?? {}).map(([id, w]) => [id, w.config as McpServerConfig])),
            ...(hostExecServer ? { [HOST_EXEC_SERVER]: hostExecServer } : {})
          }
        }
      : {}),
    // 技能(P0′,设计文档 §3.P0′):`skillPlugins` 为 `null` 或没有一个 plugin
    // 真的落了地(全跳过/临时目录建不出来)时,两个键都不出现——逐字节等于 P0′ 之前的行为
    // (VM 上技能整个不加载),不伪造出一个"什么都没有的技能已开启"的状态。
    ...(skillPlugins && skillPlugins.dirs.length > 0
      ? {
          plugins: skillPlugins.dirs.map((path) => ({ type: 'local' as const, path, skipMcpDiscovery: true as const })),
          // 与 mac 侧 `sessionSkills()` 同一个拍板(§6 第 2 条):先无条件 'all',白名单留给 P1。
          skills: 'all' as const
        }
      : {}),
    // P3(设计文档 §3.P3 第 5 项):mac 侧过 wire 来的自定义子代理快照。
    // `WireAgent` 与 SDK `AgentDefinition` 的字段子集逐字段同名,结构兼容,直接传。
    ...(config.agents && Object.keys(config.agents).length > 0 ? { agents: config.agents } : {}),
    stderr: noteStderr,
    ...perm,
    // P3(第 8 项):工具集白名单。**wire 入站一律不可信**,再 coerce 一遍(不假设 mac 那侧
    // 已经清洗过)——形状不对的字段各自降级成「不设置」,不影响其余两个字段。
    ...coerceToolPolicy(config.toolPolicy),
    // ⚠️ 必须在 `...perm` **之后**、且用 `mergeHooks()` 按事件并集合并(不是整键覆盖)——
    //    否则 P3 第 7 项(用户自定义 hook)一旦命中 `PreToolUse`,会把 `perm.hooks` 的红线/
    //    deny 名单静默顶掉。`buildHooksFromList` 对 `config.userHooks`(wire 入站,一律不可信)
    //    做的事和 mac 侧 `userHooksForOptions()` 完全一样:认不出的 event 名跳过那一条。
    hooks: mergeHooks(perm.hooks, buildHooksFromList(config.userHooks ?? [])),
    canUseTool
  }

  const q: Query = query({ prompt: input.stream, options })

  // ── 首响应看门狗(2026-08-29 补)────────────────────────────────────────────────
  // 判据/节拍与 mac 本机那条 driver **同一份**(agent-stall.ts)。这里只写这条路独有的那句话:
  // 服务地址是 mac 设置里的东西,VM 读不到,所以不提它,改说「这段会话跑在远程执行节点上」——
  // 那正是用户此刻需要去查的那台机器。
  //
  // ⚠️ 刻意走 `handlers.onEvent` 而不是 `emit`:这条是看门狗自己发的,再喂回自己没有意义
  //    (同 agent.ts 里那条的写法)。
  const stall = createStallWatchdog((stallSec) => {
    const detail = takeStderrTail()
    handlers.onEvent({
      kind: 'notice',
      runId,
      level: 'warn',
      // ⚠️ 纯文本,不能写 markdown:notice 在渲染层是 `{item.text}` 直出(App.tsx 的 'notice' 分支),
      //    加粗号会原样露在脸上。要强调只能靠措辞。
      // ⚠️ 这句**不再断言「那台机器的网络出不去」**(2026-09-10):真连不上/被限流/欠费的形态
      //    现在由 `api_retry` 那条路当场说清(agent-translate,两条 driver 共用),而那条 notice
      //    会顺带摘掉这把钟。走到这里就意味着一条重试和报错都没有 —— 那更可能是 prefill/排队。
      //    但"要查的是节点那台、不是你这台"这条**这条路独有**的信息还是要留着。
      text: `等了 ${stallSec} 秒还没开始回。这段会话跑在远程执行节点上,而这段时间里没有任何重试或报错(有的话这里会直接说是什么)—— 多半是上下文较大正在排队或预处理,也可能是那台机器出不去外网。要查的是它,不是你这台。要中断就点停止。`,
      ...(detail ? { detail } : {})
    })
  })

  // ── 后台电平补拍看门狗 ──────────────────────────────────────────────────────
  // 和 mac 本机那条 driver **同一份**判据(agent-bg-resync.ts),理由全在那个文件的抬头。
  //
  // ⓘ 这把钟挂在**节点自己这侧**是它最省的地方:要补拍的那个 `Query` 就在这个进程里,拿回来的
  //   快照顺着现成的事件流回控制面。driver 契约、transport/serve/remote-client 那三层 wire
  //   因此一个字都不用动 —— 没有"远程会话补不了"这个已知限制。
  const bgResync = createBgResyncWatchdog(() => {
    void q.reinitialize().catch((err) => {
      console.debug(`[harness-node] bg-resync 的 reinitialize 抛了:${err instanceof Error ? err.message : String(err)}`)
    })
  })

  /**
   * 所有出站事件的唯一出口。VM 侧无 compact 学习,但**有**两把钟(见上),并且把引擎侧的
   * stderr 尾巴挂到"出事了"的那条事件上 —— 这是那句真话到达界面的唯一通道。
   */
  const emit = (event: AgentEvent): void => {
    stall.note(event)
    bgResync.note(event)
    handlers.onEvent(event)
    // 「连不上服务」那句人话(翻译层顶掉英文后发的,见 isConnectFailedText)后面补一条原始报错。
    // 分两条事件是刻意的:人话该独占一行,机器串折叠在「详情」里 —— 而 assistant-text 上没有、
    // 也不该有 detail 这一格(它是**对话内容**,会进历史存档)。
    if (event.kind === 'assistant-text' && event.text === CONNECT_FAILED_TEXT) {
      const detail = takeStderrTail()
      if (detail) handlers.onEvent({ kind: 'notice', runId, level: 'error', text: DIAG_NOTICE_TEXT, detail })
    }
  }

  // 消费循环 —— 会话生命期内一直跑,把消息翻成事件推给控制面。
  void (async () => {
    try {
      for await (const message of q) {
        if (message.type === 'system' && message.subtype === 'init') {
          sessionId = message.session_id
          // 一段会话只发一次:认证走的哪条路在排错里是第一个要问的事(应为 CLAUDE_CODE_OAUTH_TOKEN)。
          console.log(`[harness-node] 会话已建立,认证来源 = ${message.apiKeySource}`)
          // `/` 菜单第二行要的那份描述 —— 和 agent.ts 里那一句是**同一件事**,两条驱动
          // 缺一边的后果是"远程引擎的菜单只有名字没有说明",而菜单照弹、命令照发,看不出来。
          void commandsFromQuery(q, { runId, slash: slashState }).then((evs) => evs.forEach(emit))
          // 「记忆」条的分母,和 agent.ts 那一句同一件事 —— 缺这边,远程会话的条子永远是「—」。
          void contextCeilingFromQuery(q, runId).then((evs) => evs.forEach(emit))
        }
        // ★ 工作方式变化的**权威信号**(和 agent.ts 那条逐字同源,见那边的长注释)。
        // CLI 的 `onPermissionModeChanged` 推 `system/status`(status:null + permissionMode),
        // `system/init` 每轮开头也带一份兜底。模型自己调 EnterPlanMode/ExitPlanMode 时,
        // 这是**唯一**看得见的地方 —— 那两个工具不走权限卡,canUseTool 里认工具名认不到。
        // 这儿只负责把 `currentMode` 写对;往界面传那半靠 `currentMode()` 这个同步 getter
        // → serve.ts 的 pushState diff → `state.mode` → 控制面广播 tab-options。
        if (message.type === 'system') {
          const nextMode = modeFromSdk((message as { permissionMode?: unknown }).permissionMode)
          if (nextMode) currentMode = nextMode
        }
        recordRaw(message)
        // 铃铛落在她开口之前 —— 和 agent.ts 那一句同源,两条驱动缺一边就是"远程项目上没有铃铛"。
        // `swallow`:这条是一段回报的 replay,已经/将要画成 wake 铃铛 —— 再交给翻译层就是第二枚(mid)。
        const resumeErrors = message.type === 'result' && message.subtype !== 'success' ? (message.errors?.filter(isResumeMissing) ?? []) : []
        const woke = wakeWatch.before(message)
        if (woke.notes.length) emit({ kind: 'bg-note', runId, place: 'wake', notes: woke.notes })
        // P4:传 mcpGate,让工具调用气泡上的名字/信任档也认得 wire 过来的用户 MCP 服务器
        // (不传时落到 STRICT_GATE,陌生 mcp__* 只显示原始工具名,无害但不好认)。
        for (const event of woke.swallow ? [] : translateSdkMessage(message, {
          runId,
          toolLabels,
          usage: usageAcc,
          suppressed,
          tasks,
          pendingCreates,
          stream: streamState,
          slash: slashState,
          gate: mcpGate
        })) {
          if (resumeErrors.length > 0) {
            // 同 agent.ts:session id 里的 401/403 会骗过宽口径的 isAuthMessage,这里不弹登录框。
            if (event.kind === 'auth-required') continue
            if (event.kind === 'result' && !event.ok) {
              resumeExplained = true
              emit({ ...event, summary: `${NODE_RESUME_MISSING_TEXT}\n(${resumeErrors[0]})` })
              continue
            }
          }
          emit(event)
        }
        wakeWatch.after(message)
        if (message.type === 'result') {
          // 报错收场:翻译层只给得出一句人话(friendlyResultError),原始报错在 stderr 里 ——
          // 有就补一条。`success` 那支绝不补:正常收工时贴一段日志纯属吓人。
          if (message.subtype !== 'success' && !resumeExplained) {
            const detail = takeStderrTail()
            if (detail) handlers.onEvent({ kind: 'notice', runId, level: 'error', text: DIAG_NOTICE_TEXT, detail })
          }
          emit({ kind: 'busy', runId, busy: false, turnEnd: true })
        }
      }
      // 迭代器自己走完 = 子进程正常退出了,会话同样不在了。
      if (!endedByUs && !resumeExplained) emit({ kind: 'notice', runId, level: 'error', text: CLI_EXITED_TEXT })
    } catch (err) {
      if (!endedByUs) {
        // 整条流抛了:分三种说(和 agent.ts 同一套判法、同一个先后),真正的原因在 stderr 里,挂上去。
        //
        // ⚠️ 只有**这一条**驱动自己发的 error notice 配尾巴,不能在 emit 里对所有 error 级通知
        //    一刀切:翻译层对**用量超限**也发 error notice(agent-translate 的 rate_limit_event),
        //    那不是引擎故障 —— 给它贴一段无关日志是误导,而且会把尾巴消耗掉,真正的失败反倒
        //    什么都拿不到。
        const msg = err instanceof Error ? err.message : String(err)
        const detail = takeStderrTail() ?? msg
        const gatewayUrl = config.gatewayAccount?.baseUrl
        if (isResumeMissing(msg)) {
          if (!resumeExplained) emit({ kind: 'notice', runId, level: 'error', text: NODE_RESUME_MISSING_TEXT, detail })
        } else if (isAuthMessage(msg)) {
          // 判的是**异常消息**(机器串),宽口径 isAuthMessage 安全。网关账号被拒的是它自己的密钥,不弹登录框。
          emit({ kind: 'notice', runId, level: 'error', text: gatewayUrl ? gatewayAuthText(gatewayUrl) : toFriendlyError(err), detail })
          if (!gatewayUrl) emit({ kind: 'auth-required', runId })
        } else {
          emit({ kind: 'notice', runId, level: 'error', text: CLI_EXITED_TEXT, detail })
        }
      }
    } finally {
      // 先记死、再发 busy:false:serve.ts 在发事件之前问一次 isAlive,控制面收到 busy:false 时已经知道要重建。
      loopEnded = true
      stall.clear()
      bgResync.clear()
      input.close()
      emit({ kind: 'busy', runId, busy: false, turnEnd: true })
    }
  })()

  return {
    send(prompt, images) {
      const trimmed = prompt.trim()
      // 只有实时图带 base64;引用态(恢复的)图没有、也不重发(resume 会还原 SDK 自己的上下文)。
      const imgs = (Array.isArray(images) ? images : []).filter(
        (im): im is typeof im & { dataBase64: string } => typeof im.dataBase64 === 'string' && im.dataBase64.length > 0
      )
      if (!trimmed && imgs.length === 0) {
        handlers.onEvent({ kind: 'notice', runId, level: 'warn', text: '请先输入你想做的事情。' })
        return
      }
      // 死会话上不亮转圈、不上看门狗(同 agent.ts)。正常路径到不了:控制面先问 isAlive、死了就重建;
      // 这一道兜的是"死讯和这一句在路上擦肩而过"。补一拍 busy:false,控制面可能已经替这一句亮了转圈。
      if (loopEnded) {
        handlers.onEvent({ kind: 'notice', runId, level: 'error', text: 'Claude Code 进程已经退出了,这一句没有发出去。再发一次会重新启动它。' })
        handlers.onEvent({ kind: 'busy', runId, busy: false, turnEnd: true })
        return
      }
      handlers.onEvent({ kind: 'busy', runId, busy: true })
      // 上一轮的 stderr 不许挂到这一轮的失败下面(比没有更误导人),所以先扔掉。
      takeStderrTail()
      stall.arm()
      const content = imgs.length
        ? [
            ...(trimmed ? [{ type: 'text' as const, text: trimmed }] : []),
            ...imgs.map((im) => ({
              type: 'image' as const,
              source: { type: 'base64' as const, media_type: im.mediaType, data: im.dataBase64 }
            }))
          ]
        : trimmed
      wakeWatch.noteSent()
      input.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content } } as SDKUserMessage)
    },
    async interrupt() {
      stall.clear() // 用户自己按的停止,没有下一句要等了(同 agent.ts 那条)
      if (loopEnded) return
      try {
        await q.interrupt()
      } catch (err) {
        console.debug(`[harness-node] interrupt 抛了(会话空闲时是常态):${err instanceof Error ? err.message : String(err)}`)
      }
    },
    async setModel(next) {
      if (next === currentModel) return
      currentModel = next
      // SDK 没有"改回不指定模型"的活口:收到空值就只更新本地记录、跳过 wire 调用(留在当前模型)。
      if (!next) return
      try {
        await q.setModel(next)
      } catch (err) {
        console.warn(`[harness-node] 换模型失败 → ${next}:${err instanceof Error ? err.message : String(err)}`)
      }
    },
    async setEffort(nextEffort, nextUltra) {
      if (nextEffort === currentEffort && nextUltra === currentUltra) return
      currentEffort = nextEffort
      currentUltra = nextUltra
      try {
        // ⚠️ 键名是 `effortLevel`(不是 `effort`)—— 后者是建会话时 Options.effort 的名字,写错静默忽略。
        await q.applyFlagSettings(
          nextUltra ? { effortLevel: nextEffort, ultracode: true, enableWorkflows: true } : { effortLevel: nextEffort, ultracode: false }
        )
      } catch (err) {
        console.warn(`[harness-node] 换 effort 失败 → ${nextEffort}${nextUltra ? ' + ultracode' : ''}:${err instanceof Error ? err.message : String(err)}`)
      }
    },
    async setMode(next) {
      if (next === currentMode) return
      currentMode = next
      try {
        await q.setPermissionMode(mapMode(next))
      } catch (err) {
        console.warn(`[harness-node] 换权限档失败 → ${next}:${err instanceof Error ? err.message : String(err)}`)
      }
    },
    // 设置页改完名单 → 控制面推 `set-perms` 到这儿。**没有 SDK 调用**:名单只被我们自己的 hook
    // 和 canUseTool 读,换掉这个变量就是全部工作(下一次工具调用即生效,不用重开会话)。
    // 入站照旧 coerce(这条消息和 create 走同一条 wire,同样 UNTRUSTED)。
    setPermissions(rules) {
      perms = coerceGatePerms(rules)
    },
    /**
     * MCP 开关热切换(P4,§6.5.3/§6.5.5)。逐字段照抄 mac 侧 `agent.ts` 的 `setMcp` 那套两分支
     * 结论(同一个 SDK,同一条实测):**开**必须整份替换(`setMcpServers`)——`toggleMcpServer`
     * 对没见过的 id 会抛 `Server not found`;**关**必须用 `toggleMcpServer`——`setMcpServers`
     * 摘掉它对 stdio 类型没用(它会原样活下来)。
     *
     * `wireServers`(开时才有)是 `agent-ipc.ts` **现算好**、已经解密的完整定义——这条 wire
     * 本身就是 mac 侧新鲜拉来的密钥,VM 侧只是原样转给 SDK,不落盘、不缓存超过这段会话。
     * 拿到之后**更新 `mcpDefs`**:否则权限门认不出这个刚打开的服务器,每次调用都会被
     * `mcpGate.serverMeta` 判成陌生 `mcp__*`、落回最严档。
     */
    async setMcp(id, enabled, _allOverrides, wireServers) {
      try {
        if (enabled) {
          const defs = wireServers ?? {}
          mcpDefs = defs
          const merged: Record<string, McpServerConfig> = Object.fromEntries(Object.entries(defs).map(([sid, w]) => [sid, w.config]))
          if (hostExecServer) merged[HOST_EXEC_SERVER] = hostExecServer
          await q.setMcpServers(merged)
        } else {
          const { [id]: _drop, ...rest } = mcpDefs
          void _drop
          mcpDefs = rest
          await q.toggleMcpServer(id, false)
        }
      } catch (err) {
        // 同 setModel/setEffort/setMode 那条规矩:节点侧的 set* 永远不 reject。但这是一次**用户
        // 直接点出来的操作**(不是后台顺带切一下),纯 console 静默失败太不负责——照抄 mac 侧
        // agent.ts 的 setMcp,额外发一条 notice,composer 那颗 chip 拨了没反应时人至少能看见
        // 一句解释。
        console.warn(`[harness-node] 切 MCP「${id}」失败 → ${enabled ? '开' : '关'}:${err instanceof Error ? err.message : String(err)}`)
        handlers.onEvent({
          kind: 'notice',
          runId,
          level: 'warn',
          text: `「${id}」这个 MCP 没切成 ${enabled ? '开' : '关'} —— ${err instanceof Error ? err.message : String(err)}`
        })
      }
    },
    sessionId: () => sessionId,
    currentEffort: () => currentEffort,
    currentUltra: () => currentUltra,
    // 模型自己调 EnterPlanMode/ExitPlanMode 切档之后,这是控制面唯一能知道的途径
    // (serve.ts 的 pushState 会 diff 它,经 `state.mode` 推回去)。见 canUseTool 里那段 ⚠️。
    currentMode: () => currentMode,
    async supportedModels() {
      try {
        const models = await q.supportedModels()
        const out: ModelChoice[] = []
        for (const m of models) {
          if (!m || typeof m.value !== 'string') continue
          out.push({
            id: m.value,
            name: m.displayName || m.value,
            desc: m.description || '',
            // 同 main/agent.ts 那份——两处驱动必须一起改,别只改本机那份。
            ...(typeof m.resolvedModel === 'string' && m.resolvedModel ? { resolvedModel: m.resolvedModel } : {})
          })
        }
        return out.length > 0 ? out : null
      } catch {
        return null
      }
    },
    rawLog: () => rawLog.slice(),
    /**
     * 回退 —— **2026-08-27 由"直接拒"换成真调**(设计文档 §3.3 / P2)。
     *
     * 前一版在这儿返回一句「这台执行节点还没接回退文件」。那时拒的理由不是做不到(检查点
     * 2026-08-26 就在写了、`q` 一直在手边),而是**回退要成立得三件一起到**:① 这两个方法;
     * ② 历史标签那条 `sessions.rewind` RPC;③ `COLIMA_NODE_CAPS.rewind` 翻位。只做 ① 的下场是
     * "活标签能回退、历史标签弹一句拒绝、矩阵上还写着不支持"。P2 三件一起落,所以这里可以真调了。
     *
     * ⚠️ 逐字段照抄 mac 侧(`agent.ts` 的 `rewind`/`rewindPreview`),刻意**不**在这儿另编文案 ——
     *    同一个失败在两台机器上说两句不同的话,是这套双实现最容易长出来的病(同 `fork` 那条)。
     * ⚠️ 绝不抛:`serve.ts` 那边一个未捕获的 rejection 会变成"整条连接出问题"的样子,而这只是
     *    一次回退没成。所以两个方法都自己 try 住,把错翻成 `error` 字段。
     * ⓘ `q.rewindFiles` 是控制通道上的请求,不需要推消息、也不用消费消息流(mac 侧 2026-08-19
     *   实测,`agent.ts:rewindResumed` 顶注有整段)。这里的 `q` 是这段**活会话**自己的,所以连
     *   瘦 query 都不用起 —— 历史标签那条没有活会话,才要 `sessions.rewind` 那个 op。
     */
    async rewind(userMessageId) {
      try {
        // ⚠️ 和 mac 侧同一个 helper:非 dryRun 那一支不回文件清单(B7),直接
        //    `r.filesChanged?.length ?? 0` 会恒报「还原了 0 个文件」。
        const r = await rewindWithFileList((dryRun) => q.rewindFiles(userMessageId, dryRun ? { dryRun: true } : undefined))
        return {
          ok: r.canRewind,
          filesChanged: r.filesChanged.length,
          ...(r.error ? { error: r.error } : {})
        }
      } catch (err) {
        return { ok: false, filesChanged: 0, error: toFriendlyError(err) }
      }
    },
    async rewindPreview(userMessageId) {
      try {
        // dryRun:只算"会改哪些文件、几行",不碰盘 —— 界面靠它弹那张确认卡。
        // ⚠️ 这个布尔是这条路上最要命的一格:漏了它,"点预览"直接把 VM 上的文件改了。
        const r = await q.rewindFiles(userMessageId, { dryRun: true })
        return {
          canRewind: r.canRewind,
          filesChanged: r.filesChanged ?? [],
          insertions: r.insertions ?? 0,
          deletions: r.deletions ?? 0,
          ...(r.canRewind ? {} : { error: r.error ?? '无法回退到该版本。' })
        }
      } catch (err) {
        return { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: toFriendlyError(err) }
      }
    },
    /**
     * 分叉 —— **2026-08-26 由"直接拒"换成真调**(设计文档 §3.2)。
     *
     * 当初它和 rewind 写在一起、理由是"首切不接检查点",但那个理由**对分叉根本不成立**:
     * `forkSession` 是 SDK 的一个**模块级函数**,把项目目录下那份 JSONL 抄一份、重映射 uuid 就完事,
     * 既不碰检查点、也不起进程。而那份 JSONL 就在这台节点的 `~/.claude/projects/<slug>/` 里
     * (节点里的 CLI 自己写的)—— 所以这件事在节点侧做才是自然的,搬回 mac 反倒要先把历史拉过去。
     *
     * 逐字段照抄 mac 侧(`agent.ts` 的 `fork`),刻意不在这儿另编一套文案:
     * 同一个失败在两台机器上说两句不同的话,是这套双实现最容易长出来的病。
     * ⚠️ `dir` 必须是**这台节点上**的项目路径(`forkSession` 按 cwd 算项目 slug)——
     * 节点侧的 `cwd` 本来就是它,不需要转换,别顺手改成从参数里取。
     */
    async fork(upToMessageId, title, before) {
      const sid = sessionId
      if (!sid) return { ok: false, error: '这个对话还没有可分叉的进度点。' }
      try {
        return await forkAtPoint({ forkSession, getSessionMessages }, sid, { dir: cwd, upToMessageId, before, title })
      } catch (err) {
        // 绝不抛到 wire 上:serve.ts 那边一个未捕获的 rejection 会变成"整条连接出问题"的样子,
        // 而这只是一次分叉没成。
        return { ok: false, error: toFriendlyError(err) }
      }
    },
    async getUsage() {
      try {
        const raw = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()
        return normalizeUsage(raw)
      } catch {
        return null
      }
    },
    // 两个方法逐字段照抄 mac 侧 agent.ts(同一个 toContextBreakdown / 同一句错误文案),理由同 fork。
    // 绝不抛:serve.ts 那边一个未捕获的 rejection 会变成"整条连接出问题"的样子。
    async getContextUsage() {
      try {
        return toContextBreakdown(await q.getContextUsage({ detail: 'full' }))
      } catch (err) {
        console.warn('[harness-node] 上下文分项没测到:', err instanceof Error ? err.message : String(err))
        return null
      }
    },
    async stopTask(taskId) {
      try {
        await q.stopTask(taskId)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: toFriendlyError(err) }
      }
    },
    // 同一个 askSideVia(本机 agent.ts 那条也是它)—— 两台机器上收成两种形状的病,这里不给它长。
    askSide(question, history, signal) {
      return askSideVia(q, question, history, signal)
    },
    isAlive: () => !loopEnded && !endedByUs,
    resumeId: () => sessionId ?? resume,
    end() {
      endedByUs = true
      stall.clear() // 会话都拆了,那把钟不该还挂着(它 unref 过,但拖着一条死会话的引用没意义)
      bgResync.clear() // 同上;补拍一个已经死掉的进程只会拿到一个 reject
      abortController.abort()
      input.close()
      // P0′:技能内容不落 VM 常驻盘,会话一结束就清掉这段临时目录(§6 第 4 条拍板)。
      if (skillPlugins) {
        try {
          rmSync(skillPlugins.root, { recursive: true, force: true })
        } catch (err) {
          console.warn('[harness-node] 技能临时目录清理失败(不影响本次会话已经结束):', err)
        }
      }
    }
  }
}
