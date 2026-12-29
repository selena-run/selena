// ─────────────────────────────────────────────────────────────────────────────
// serveHarnessNode —— 执行节点侧的「薄服务」:把一个 HarnessDriver 变成一个 wire 端点。
// 跑在**执行节点(colima VM)内**,是**纯 Node,零 electron**(这正是收窄无头骨架的意义)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是 设计文档 §4 里那条「面向执行器的薄传输」的节点半边。它和控制面侧的
// `RemoteHarnessClient`(H4c)严格对称:
//   · H4c 把「调用方对 HarnessDriver/AgentSession 的调用」编码成 ControlMsg 发出去、把回来的
//     NodeMsg 解码回调用方;
//   · 本文件反过来 —— 把收到的 ControlMsg **翻译成对本地 driver/session 的真实调用**,把
//     session 的事件/侧信道请求/返回值**编码成 NodeMsg** 送回控制面。
//
// 关键:本文件**不认识任何具体引擎**,只认 driver.ts 的两个中立接口。传给它的 driver 在真实
// 部署里是 colima 节点内那个收窄的 headless ClaudeCodeDriver(H4e 现场接线),在单测里是一个
// 假 driver。这层解耦既让本文件能脱离 colima 完整单测,也让「节点里跑的是哪种引擎」变成一个
// 注入参数,而不是焊死。
//
// ── 兑现 transport.ts 头里的三条不变式 ──────────────────────────────────────────
//  1. **权限确认永远回控制面 —— 节点绝不自作主张放行。** `requestPermission` 只做一件事:把
//     请求打成 `permission-request` 发回控制面,然后**挂起等** `permission-reply`。没有任何代码
//     路径能在没等到 wire 回复的情况下 resolve 成放行;连「等待被 abort」这条边路也是 resolve
//     成 **deny**(fail-closed),不是 allow。`requestAnswer` 同理,abort 边路 resolve 成 cancel。
//  2. **一个节点多路复用多段会话。** `sessions: Map<runId, …>`;除 create 外每条 ControlMsg 都带
//     runId 指名目标会话,找不到就按「有 cid 回 result(ok:false),无 cid 静默丢」处理(见下)。
//  3. **入站一律 UNTRUSTED,失败即拒。** `handle()` 先过 `coerceControlMsg`,认不出整条丢掉。
//
// ── 同步 getter 的跨进程投影 ────────────────────────────────────────────────────
// H4c 的 sessionId()/currentEffort()/currentUltra()/currentMode()/rawLog() 是**同步**的,跨进程
// 只能靠节点**主动推**、H4c 缓存。所以:
//   · `state`   —— 每次事件之后、以及每次 set-model/set-effort 成功之后,读那几个 getter 与上次
//                  快照 diff,**只推变了的字段**(初次推全量)。它们低频,这么做够省。
//                  ⚠️ `mode` 在这里不只是喂 getter:它是远程会话里「模型自己调 EnterPlanMode /
//                     ExitPlanMode 换了工作方式」唯一能传回控制面的那条路(控制面收到后广播
//                     tab-options,composer 的选择器才跟得上)。
//   · `raw-log` —— rawLog 是大对象(至多 300 条、每条至多 8KB),不能每事件推。用**尾部去抖**
//                  (RAW_LOG_THROTTLE_MS 内合并成一次)整份替换推。cadence 先按节点这侧定;将来
//                  要「只在「技术信息」面板打开时才推」得给 transport 加个拉取请求,那是后话(H4c/H5)。

import { coerceControlMsg, type NodeMsg } from '../transport'
import { putSkillBlob } from './skill-blob-cache'
import { coerceHostExecResult, type HostExecResult } from '../../../shared/host-exec'
import type { AgentAnswer, AgentEffort, AgentMode, PermissionDecision, SudoAskpassRequest } from '../../../shared/agent'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from '../driver'

/** 节点把一条(已 JSON-可序列化的)NodeMsg 送回控制面。底层是 ws.send(JSON.stringify(msg))。 */
export interface NodeTransport {
  send: (msg: NodeMsg) => void
}

/** serveHarnessNode 的产物:喂入站消息 + 整体拆除。一条 ws 连接配一个。 */
export interface HarnessNode {
  /** 喂一条**已 JSON.parse** 的入站消息(来自控制面)。内部 coerce,认不出即丢。 */
  handle: (raw: unknown) => void
  /** 拆掉所有会话(socket 断开时调):解挂所有挂起请求(fail-closed)、end 所有 session。 */
  dispose: () => void
}

/** rawLog 推送的尾部去抖窗口(ms):一段事件风暴里最多推一次整份快照。 */
const RAW_LOG_THROTTLE_MS = 750

interface StateSnapshot {
  sessionId: string | null
  effort: AgentEffort | undefined
  ultra: boolean
  /** 工作方式(权限档)。`undefined` = 这条 driver 不报告(getter 可选,见 driver.ts)。 */
  mode: AgentMode | undefined
  /** 这段会话明确说自己死了(进程没了)。 */
  dead: boolean
}

interface SessionEntry {
  runId: string
  session: AgentSession
  /** 挂起的权限请求:requestId → resolve。等到 permission-reply 或被 abort(deny)才落定。 */
  pendingPerms: Map<string, (d: PermissionDecision) => void>
  /** 挂起的澄清提问:requestId → resolve。等到 answer-reply 或被 abort(cancel)才落定。 */
  pendingAnswers: Map<string, (a: AgentAnswer) => void>
  /**
   * 挂起的 sudo 密码请求(P2):requestId → resolve。等到 askpass-reply 或被 abort(resolve `null`,
   * 即"当作用户取消")才落定——和 pendingAnswers 的 fail-closed 语义一致,只是这里没有
   * `{kind:'cancel'}` 这种包装值,`null` 本身就是 `beginAskpassSession` 认的取消信号。
   */
  pendingAskpass: Map<string, (password: string | null) => void>
  /**
   * 挂起的宿主执行:requestId → resolve。等到 host-exec-reply 或被 abort 才落定。
   *
   * ⚠️ 这一条**必须**在 end / fatal / 传输断三条路径上都被解挂,否则 agent 的那次工具调用会
   * **永远挂着** —— 而 §10.1 已核实:in-process(`sdk` type)MCP 工具调用的空闲钟被豁免、
   * 硬墙钟默认 ≈27.8 小时。也就是说**没人会替我们兜底**,漏解挂 = 她在那儿干等到天荒地老。
   */
  pendingHostExec: Map<string, (r: HostExecResult) => void>
  /**
   * 在飞的侧问:cid → 它的 abort 把手。`side-cancel` 按 cid 找到它掐掉;会话拆掉时全掐
   * (不掐的话 CLI 还在替一个已经没人听的问题烧 token,直到它自己 660s 死线)。
   */
  sideAborts: Map<string, AbortController>
  /** 上一次推给控制面的同步-getter 快照,用于 diff 出「变了的字段」。 */
  lastState: StateSnapshot | null
  /** rawLog 去抖定时器句柄(null = 当前没有待发的快照)。 */
  rawTimer: ReturnType<typeof setTimeout> | null
}

export function serveHarnessNode(driver: HarnessDriver, transport: NodeTransport): HarnessNode {
  const sessions = new Map<string, SessionEntry>()
  /** 宿主执行 requestId 的连接级序号(键还带 runId 前缀,所以跨会话也不会撞)。 */
  let hostExecSeq = 0

  const send = (msg: NodeMsg): void => transport.send(msg)

  /** 读同步 getter,和上次快照 diff,只推变了的字段(首推=全量)。 */
  const pushState = (entry: SessionEntry): void => {
    // 只替在表里的那一份报。两头都有不在表里的时候:
    //  · createSession 还没返回就发事件(「没接上上下文」那类提示):会话还没落位,落位后那次首推会补全;
    //  · 已经拆掉:引擎收摊是异步的,end 之后还会补一条收尾事件。state 只带 runId,这时报「死了」会
    //    落到同名重建的新会话头上,控制面从此每一句都以为它死了、都重建一次。
    if (sessions.get(entry.runId) !== entry) return
    const cur: StateSnapshot = {
      sessionId: entry.session.sessionId(),
      effort: entry.session.currentEffort(),
      ultra: entry.session.currentUltra(),
      // 可选 getter:缺席 = 这条 driver 不报告工作方式,下面照 effort 的办法"没值就不推"。
      mode: entry.session.currentMode?.(),
      dead: entry.session.isAlive?.() === false
    }
    const prev = entry.lastState
    const msg: Extract<NodeMsg, { t: 'state' }> = { t: 'state', runId: entry.runId }
    let changed = false
    if (!prev || cur.sessionId !== prev.sessionId) {
      msg.sessionId = cur.sessionId
      changed = true
    }
    // effort 只在**有值**时推:setEffort 永远给定值,undefined 只在会话刚开还没定档时出现,
    // 那种「没值」用「不带字段」表达(控制面缺席=别动缓存),不推 undefined。
    if (cur.effort !== undefined && (!prev || cur.effort !== prev.effort)) {
      msg.effort = cur.effort
      changed = true
    }
    if (!prev || cur.ultra !== prev.ultra) {
      msg.ultra = cur.ultra
      changed = true
    }
    // mode 同 effort:只在**有值**时推(没值 = driver 不报告,"不带字段"才是诚实的表达)。
    // 这条是远程会话里「模型自己调 EnterPlanMode/ExitPlanMode」传回界面的唯一通路,
    // 落点在 remote-client 的 `state` 分支(见 transport.ts 的 `state.mode` 注释)。
    if (cur.mode !== undefined && (!prev || cur.mode !== prev.mode)) {
      msg.mode = cur.mode
      changed = true
    }
    if (cur.dead && !prev?.dead) {
      msg.alive = false
      changed = true
    }
    entry.lastState = cur
    if (changed) send(msg)
  }

  /** rawLog 尾部去抖:窗口内多次调用合并成一次整份快照推送。 */
  const scheduleRawLog = (entry: SessionEntry): void => {
    if (entry.rawTimer) return
    entry.rawTimer = setTimeout(() => {
      entry.rawTimer = null
      // 会话可能在定时器等待期间被 end 掉;end 会清掉它在 sessions 里的登记,这里再确认一次。
      if (sessions.get(entry.runId) !== entry) return
      send({ t: 'raw-log', runId: entry.runId, entries: entry.session.rawLog() })
    }, RAW_LOG_THROTTLE_MS)
  }

  /** 解挂一段会话所有挂起的侧信道请求,fail-closed(权限→deny,提问→cancel,宿主执行→失败)。 */
  const settlePending = (entry: SessionEntry): void => {
    for (const resolve of entry.pendingPerms.values()) resolve({ behavior: 'deny', message: '会话已结束。' })
    entry.pendingPerms.clear()
    for (const resolve of entry.pendingAnswers.values()) resolve({ kind: 'cancel' })
    entry.pendingAnswers.clear()
    // sudo 密码同样 fail-closed:resolve(null) = 当作用户取消,那次 sudo 调用按失败处理,
    // 绝不能让 helper 那头的 socket 连接永远挂着等。
    for (const resolve of entry.pendingAskpass.values()) resolve(null)
    entry.pendingAskpass.clear()
    // 宿主执行落成**失败**而不是"取消":那条命令可能已经在 mac 上跑起来了 —— 我们只是不再
    // 听结果。报成功是撒谎,报取消会让她以为什么都没发生;`spawn-failed` + 这句话最接近真相。
    for (const resolve of entry.pendingHostExec.values())
      resolve({ ok: false, code: null, error: 'spawn-failed', tail: '会话已结束,这次宿主执行的结果拿不到了(命令可能仍在那台机器上跑)。' })
    entry.pendingHostExec.clear()
  }

  /** 拆一段会话:清定时器、解挂请求、end session、从表里摘除。幂等。 */
  const teardown = (runId: string): void => {
    const entry = sessions.get(runId)
    if (!entry) return
    sessions.delete(runId)
    if (entry.rawTimer) {
      clearTimeout(entry.rawTimer)
      entry.rawTimer = null
    }
    settlePending(entry)
    for (const ac of entry.sideAborts.values()) ac.abort()
    entry.sideAborts.clear()
    try {
      entry.session.end()
    } catch {
      // end 抛错不该拦住拆除;会话本就在被丢弃。
    }
  }

  const openSession = (config: SessionConfig): void => {
    const runId = config.runId
    // create 撞到同名 runId = 重启(控制面按 resume 重开会话时会这样)。先拆旧的。
    if (sessions.has(runId)) teardown(runId)

    const entry: SessionEntry = {
      runId,
      session: undefined as unknown as AgentSession, // 下面 createSession 后立即补上
      pendingPerms: new Map(),
      pendingAnswers: new Map(),
      pendingAskpass: new Map(),
      pendingHostExec: new Map(),
      sideAborts: new Map(),
      lastState: null,
      rawTimer: null
    }

    const handlers: SessionHandlers = {
      onEvent: (event) => {
        // 会话死了要赶在事件前面说:控制面收到 busy:false 就可能立刻发下一句,那一刻它得已经知道要重建。
        if ((entry.session as AgentSession | undefined)?.isAlive?.() === false) pushState(entry)
        send({ t: 'event', event })
        pushState(entry)
        scheduleRawLog(entry)
      },
      requestPermission: (request, signal) =>
        new Promise<PermissionDecision>((resolve) => {
          // 已经 abort 就直接 deny,连请求都不发(fail-closed)。
          if (signal.aborted) {
            resolve({ behavior: 'deny', message: '已停止。' })
            return
          }
          const requestId = request.requestId
          const settle = (d: PermissionDecision): void => {
            if (!entry.pendingPerms.delete(requestId)) return // 已被别的路径落定
            signal.removeEventListener('abort', onAbort)
            resolve(d)
          }
          const onAbort = (): void => settle({ behavior: 'deny', message: '已停止。' })
          entry.pendingPerms.set(requestId, settle)
          signal.addEventListener('abort', onAbort, { once: true })
          send({ t: 'permission-request', request })
        }),
      requestAnswer: (question, signal) =>
        new Promise<AgentAnswer>((resolve) => {
          if (signal.aborted) {
            resolve({ kind: 'cancel' })
            return
          }
          const requestId = question.requestId
          const settle = (a: AgentAnswer): void => {
            if (!entry.pendingAnswers.delete(requestId)) return
            signal.removeEventListener('abort', onAbort)
            resolve(a)
          }
          const onAbort = (): void => settle({ kind: 'cancel' })
          entry.pendingAnswers.set(requestId, settle)
          signal.addEventListener('abort', onAbort, { once: true })
          send({ t: 'answer-request', question })
        }),
      // P2(N 注入器):socket 开在这台 VM 本地,但密码只能从 Mac 上的人那里要 —— 和
      // requestPermission/requestAnswer 同一套 pending/abort 语义,照抄不设计。
      // ⚠️ fail-closed 落的是 `null`(= 用户取消),不是抛错:`beginAskpassSession` 的
      // `onPasswordNeeded` 契约就是"resolve(null) = 这次 sudo 调用按失败处理"。
      requestAskpassPassword: (info: SudoAskpassRequest, signal: AbortSignal) =>
        new Promise<string | null>((resolve) => {
          if (signal.aborted) {
            resolve(null)
            return
          }
          const requestId = info.requestId
          const settle = (password: string | null): void => {
            if (!entry.pendingAskpass.delete(requestId)) return // 已被别的路径落定
            signal.removeEventListener('abort', onAbort)
            resolve(password)
          }
          const onAbort = (): void => settle(null)
          entry.pendingAskpass.set(requestId, settle)
          signal.addEventListener('abort', onAbort, { once: true })
          send({ t: 'askpass-request', info })
        }),
      // 装配技能时发现 blob 缓存缺块 —— 往回喊一声,控制面把这些 sha 从「本连接已送过」的记账里
      // 划掉,下一段会话自动补送。**连接级、不带 runId**:缓存是跨会话的,缺的也是跨会话地缺。
      onSkillsMissing: (shas) => send({ t: 'skills-missing', shas }),
      onStateChange: () => pushState(entry)
    }

    // 宿主执行:**只在控制面明说开着时才提供**。缺席 ⇒ 节点侧的 driver 不注册 run_on_host 工具,
    // agent 根本看不见这条路(方案 §5.1:比"她一直看见那个命令、一直试、一直失败"好)。
    if (config.hostExec === true) {
      /**
       * 发一条要控制面动手的消息,挂起等回复。两个 handler 共用 —— 它们的 pending 语义、
       * abort 语义、requestId 发号规则完全一样,差别只有发出去的那一帧长什么样。
       */
      const askHost = (
        signal: AbortSignal,
        frame: (requestId: string) => NodeMsg,
        abortTail: string
      ): Promise<HostExecResult> =>
        new Promise<HostExecResult>((resolve) => {
          if (signal.aborted) {
            resolve({ ok: false, code: null, error: 'timeout', tail: '这一回合已经停了,没有发起执行。' })
            return
          }
          // requestId 由**本文件**生成:它是 pendingHostExec 的键,谁拥有那张表谁发号。
          // (permission/answer 的 id 长在请求载荷里是历史形状,新的这条不必跟着走。)
          const requestId = `${entry.runId}:hx:${++hostExecSeq}`
          const settle = (r: HostExecResult): void => {
            if (!entry.pendingHostExec.delete(requestId)) return // 已被别的路径落定
            signal.removeEventListener('abort', onAbort)
            resolve(r)
          }
          const onAbort = (): void => settle({ ok: false, code: null, error: 'timeout', tail: abortTail })
          entry.pendingHostExec.set(requestId, settle)
          signal.addEventListener('abort', onAbort, { once: true })
          send(frame(requestId))
        })

      handlers.requestHostExec = (request, signal) =>
        askHost(
          signal,
          (requestId) => ({
            t: 'host-exec-request',
            runId: entry.runId,
            requestId,
            command: request.command,
            ...(request.why ? { why: request.why } : {}),
            ...(request.background === true ? { background: true } : {}),
            // 同 background:只在她明确要了 reuse 时才占一个字段(缺席就是 refresh)。
            ...(request.sync === 'reuse' ? { sync: 'reuse' as const } : {}),
            ...(request.artifacts?.length ? { artifacts: request.artifacts } : {})
          }),
          '这一回合被停了(那条命令可能仍在那台机器上跑)。'
        )

      handlers.requestHostRunCtl = (op, handle, signal) =>
        askHost(
          signal,
          (requestId) => ({ t: 'host-run-ctl', runId: entry.runId, requestId, op, handle }),
          '这一回合被停了,没拿到那一路的状态。'
        )
    }

    let session: AgentSession
    try {
      session = driver.createSession(config, handlers)
    } catch (e) {
      send({ t: 'fatal', runId, error: errText(e) })
      return
    }
    entry.session = session
    sessions.set(runId, entry)
    // 首次状态推送:让控制面的同步 getter 一开始就有东西可读(sessionId 此刻通常还是 null)。
    pushState(entry)
  }

  /** 跑一个「异步方法 → result{cid}」:找会话、await、按 cid 回值或回错。会话不存在也回 result(ok:false)。 */
  const runAsync = (runId: string, cid: string, fn: (s: AgentSession) => Promise<unknown>, withValue: boolean): void => {
    const entry = sessions.get(runId)
    if (!entry) {
      send({ t: 'result', cid, ok: false, error: `no such session: ${runId}` })
      return
    }
    fn(entry.session)
      .then((value) => {
        send(withValue ? { t: 'result', cid, ok: true, value } : { t: 'result', cid, ok: true })
        // set-model / set-effort 会改同步-getter 状态,成功后补一次 diff 推送。
        pushState(entry)
      })
      .catch((e) => send({ t: 'result', cid, ok: false, error: errText(e) }))
  }

  const handle = (raw: unknown): void => {
    const msg = coerceControlMsg(raw)
    if (!msg) return // 认不出:整条丢掉,不猜。

    switch (msg.t) {
      case 'create':
        openSession(msg.config)
        return
      case 'send': {
        const entry = sessions.get(msg.runId)
        if (!entry) return // 无 cid、无法回错;发给死会话是竞态,丢弃即可。
        try {
          entry.session.send(msg.prompt, msg.images)
        } catch (e) {
          send({ t: 'fatal', runId: msg.runId, error: errText(e) })
        }
        return
      }
      case 'interrupt':
        runAsync(msg.runId, msg.cid, (s) => s.interrupt(), false)
        return
      case 'set-model':
        runAsync(msg.runId, msg.cid, (s) => s.setModel(msg.model), false)
        return
      case 'set-effort':
        runAsync(msg.runId, msg.cid, (s) => s.setEffort(msg.effort, msg.ultracode), false)
        return
      case 'set-mode':
        runAsync(msg.runId, msg.cid, (s) => s.setMode(msg.mode), false)
        return
      case 'set-fast':
        runAsync(msg.runId, msg.cid, (s) => Promise.resolve(s.setFast?.(msg.fast)), false)
        return
      case 'set-perms':
        // `setPermissions` 在 driver 契约里是**可选**的(本机那条不需要它)。这一侧跑的必然是
        // headless driver、它实现了 —— 但仍按可选调:缺席时回 ok(而不是 `no such method` 那种
        // 让控制面以为"名单推失败了"的错),因为"这条 harness 不需要推"本就不是失败。
        runAsync(msg.runId, msg.cid, (s) => Promise.resolve(s.setPermissions?.(msg.permissions)), false)
        return
      case 'set-mcp':
        // 同上一条的可选写法。`servers` 只在**开**(`enabled:true`)时才有——`allOverrides`
        // 这个参数节点侧的 driver 用不上(它照抄本机 agent.ts 的算法:开走 setMcpServers 全集
        // 替换、关走 toggleMcpServer,不需要"当前完整覆盖表"这个中间态,那是本机侧多会话
        // 场景才要的簿记),传个空对象占位就够。
        runAsync(msg.runId, msg.cid, (s) => Promise.resolve(s.setMcp?.(msg.id, msg.enabled, {}, msg.servers)), false)
        return
      case 'rewind':
        runAsync(msg.runId, msg.cid, (s) => s.rewind(msg.userMessageId), true)
        return
      case 'rewind-preview':
        runAsync(msg.runId, msg.cid, (s) => s.rewindPreview(msg.userMessageId), true)
        return
      case 'fork':
        runAsync(msg.runId, msg.cid, (s) => s.fork(msg.upToMessageId, msg.title, msg.before), true)
        return
      case 'get-usage':
        runAsync(msg.runId, msg.cid, (s) => s.getUsage(), true)
        return
      case 'supported-models':
        runAsync(msg.runId, msg.cid, (s) => s.supportedModels(), true)
        return
      // 两条都按可选调(driver 契约里是可选的):缺席回 null / 一句说得出口的拒绝,不回 `no such method`。
      case 'context-usage':
        runAsync(msg.runId, msg.cid, (s) => s.getContextUsage?.() ?? Promise.resolve(null), true)
        return
      case 'stop-task':
        runAsync(
          msg.runId,
          msg.cid,
          (s) => s.stopTask?.(msg.taskId) ?? Promise.resolve({ ok: false, error: '这台执行节点不支持单独停止任务。' }),
          true
        )
        return
      case 'side-question': {
        const entry = sessions.get(msg.runId)
        // 先 ack 再跑:控制面见到 ack 才把超时放到答题那一档(见 transport.ts 这条的注释)。
        // 会话不在就不 ack —— runAsync 会当场回一条 no such session,那条比 ack 更早说清楚。
        if (entry) send({ t: 'ack', cid: msg.cid })
        const ac = new AbortController()
        entry?.sideAborts.set(msg.cid, ac)
        runAsync(
          msg.runId,
          msg.cid,
          (s) =>
            (s.askSide?.(msg.question, msg.history ?? [], ac.signal) ?? Promise.resolve({ ok: false, error: '这台执行节点不支持侧问。' })).finally(
              () => entry?.sideAborts.delete(msg.cid)
            ),
          true
        )
        return
      }
      case 'side-cancel':
        // 不回 result:被掐的那个 cid 自己会回一条 cancelled(askSideVia 在 catch 里认 signal.aborted)。
        sessions.get(msg.runId)?.sideAborts.get(msg.cid)?.abort()
        return
      case 'permission-reply': {
        const entry = sessions.get(msg.runId)
        entry?.pendingPerms.get(msg.requestId)?.(msg.decision)
        return
      }
      case 'answer-reply': {
        const entry = sessions.get(msg.runId)
        entry?.pendingAnswers.get(msg.requestId)?.(msg.answer)
        return
      }
      case 'askpass-reply': {
        const entry = sessions.get(msg.runId)
        entry?.pendingAskpass.get(msg.requestId)?.(msg.password)
        return
      }
      case 'host-exec-reply': {
        const entry = sessions.get(msg.runId)
        // 深校验在这一层(coerce 只过了信封):读不懂就落成失败,**绝不编一个 ok:true** ——
        // 那会让她拿着一个不存在的绿灯继续走。
        entry?.pendingHostExec.get(msg.requestId)?.(coerceHostExecResult(msg.result))
        return
      }
      case 'skills-blobs': {
        // 连接级、无会话:只是往进程级缓存里塞内容。收下时 `putSkillBlob` 会自己重算 sha256,
        // 对不上的那一块丢掉 —— 不在这儿回错,因为这条帧本来就没有 cid 可回;真缺了块,
        // 后面装配技能时会按 `skills-missing` 报出去(那才是有人听的位置)。
        let bad = 0
        for (const b of msg.blobs) if (!putSkillBlob(b.sha, b.b64)) bad++
        if (bad > 0) console.warn(`[harness-node] 这一帧 ${msg.blobs.length} 块技能内容里有 ${bad} 块没收下。`)
        return
      }
      case 'end':
        teardown(msg.runId)
        return
      default: {
        // 穷尽 union:漏一种 case 编译期就红(和 registry 的 never 兜底同一招)。
        const _exhaustive: never = msg
        void _exhaustive
        return
      }
    }
  }

  const dispose = (): void => {
    for (const runId of [...sessions.keys()]) teardown(runId)
  }

  return { handle, dispose }
}

/** 把任意抛出物压成一行给 wire 的错误字符串(不外泄栈,控制面拿它给对话报一句人话)。 */
function errText(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === 'string') return e
  try {
    return JSON.stringify(e)
  } catch {
    return String(e)
  }
}
