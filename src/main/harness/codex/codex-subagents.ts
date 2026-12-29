// ─────────────────────────────────────────────────────────────────────────────
// Codex 的子代理(spawn_agent)→ Selena 的子代理面板 + 卡片下的嵌套记录 + 单独停止(12-23 A2)
// ─────────────────────────────────────────────────────────────────────────────
//
// 实测 0.179.0(经 litellm,deepseek-v4-flash,12-23):
//   · 父线程里是一条 `collabAgentToolCall` 条目:`tool: 'spawnAgent'`,started 时 `receiverThreadIds: []`,
//     completed 时才有子线程 id(`agentsStates[child].status: 'pendingInit'`)。之后的 `wait` / `closeAgent`
//     也是同类条目,`agentsStates[child]` 带 `{status, message}`(message = 子代理最后那句话)。
//   · 子线程**没有** `thread/started` 通知;它的 turn/started(`rootTurnId` = 父那一轮)、条目、增量、
//     tokenUsage、turn/completed 都在同一条连接上、带子线程自己的 threadId 来。没人认领就进引擎的缓冲,
//     attach 时回放(spawn 完成之前那两条 status/warning 就是这么接上的)。
//   · **子线程的审批请求带的是子线程 id**。没人认领时引擎回错误 ⇒ Codex 当成拒绝(fail-closed)——
//     12-23 之前就是这样:子代理的每条命令都被静默拒掉(`wc -c` 回 declined)。现在挂上子 sink,
//     审批交给父会话同一个 Broker(同一套名单 / 红线 / 卡片)。
//   · `turn/interrupt {threadId: 子, turnId: 子那一轮}` 停得下(子那一轮以 interrupted 收尾)。
//   · **停父那一轮不会连带停子代理**:实测父 interrupt 之后子线程 8 秒里还吐了 512 条增量。所以父会话
//     interrupt / end 时这里把还在跑的子代理一并停掉(Selena 的「停止」= 这一摊都停)。
//   · **只停子线程,父那边的 `wait` 不返回**:子那一轮 interrupted 之后父 `wait` 180 秒都没动(`steps-a2c.mjs`),
//     父那一轮就挂死在那儿。`thread/unsubscribe` 子线程要再等 ~60s,`wait` 才回 `shutdown`。能立刻放行的是
//     **给子线程补一句极短的 turn**(「放行」轮):1.5s 内子线程以 completed 收尾(message = 它回的那句),
//     父 `wait` 当场返回、模型照常收尾(实测父那一轮 12.6s 结束,答「最终状态为已停止」)。代价是子线程多一次
//     很短的模型请求。所以面板上的「停止」= interrupt + 放行轮;放行轮的事件不进面板 / 嵌套记录,里面要审批的
//     一律拒。随父停(`interruptAll`)不补放行轮:父那一轮本来就要停,`wait` 不用等。
//   · **OpenAI 模型走的是另一套(multi-agent v2)**,12-23 经 litellm 用 gateway/gpt-6.3-astra 实测(`steps-a2mp*.mjs`;
//     deepseek 一次都没走过这条,所以第一版只认 spawnAgent,CX22 在 OpenAI 模型上整条落空):
//       - 派出去是 `subAgentActivity {kind:'started', agentThreadId, agentPath:'/root/<名>', model}`,started 一到就带子线程 id;
//         **不带任务原文**,子线程里也没有那句 userMessage ⇒ 面板说明只能用 agentPath 的最后一段。
//       - 子线程收尾时父线程多一条 `subAgentActivity {kind:'completed', id:'subagent-completed-<子那一轮>'}`(不带结果,
//         结果在子线程的 turn/completed 里)。`wait` 仍是 collabAgentToolCall,但 receiverThreadIds / agentsStates 都是空的。
//       - 子线程的事件照样带自己的 threadId、没有 thread/started,和 v1 一样挂 sink。
//       - **只停子线程,父的 `wait` 同样不返回**(90s)。放行轮行不通:往 v2 子线程 `turn/start` 回
//         -32600 "direct app-server input is not allowed for multi-agent v2 sub-agents";`thread/unsubscribe` /
//         `thread/archive` 子线程也都放不开(75s)。能放开的是**往父那一轮 `turn/steer` 一句**:wait 0.5s 内收尾,
//         模型照常答完(实测 2.5s 后父那一轮结束,答「你在界面上将其停止了…不会继续等待它」)。反过来 v1 上 steer 父
//         放不开 wait(75s),所以两条路各用各的。代价:这句话作为 userMessage 留在父线程的记录里(历史里不画,见
//         codex-store.ts),模型看得见。v2 的孙代理放不开:它的 wait 在子线程里,而子线程不收外部输入。
//   · v1 的 `subAgentActivity` 从没出现过。
//
// 映射到 Selena(和 Claude 那条同一套事件,渲染层不用分引擎):
//   · `subtask`(taskId = 子线程 id,toolUseId = spawn 条目 id):spawn 完成发 started/running;子那一轮
//     收尾发 notification(completed / failed / stopped + 最后那句话当 summary + token / 工具次数 / 耗时)。
//     子线程再被唤起(sendInput / followupTask)会有新的一轮 ⇒ 再发 running。
//   · `subagent`(parentToolUseId = spawn 条目 id):子线程的正文 / 思考 / 工具,挂在派出它的那张卡下面。
//     孙代理一律挂到**最外层**那张卡下(主时间线上只有它一张卡)。
//   · `bg-tasks`(电平):此刻还在跑的子代理。
//
// R7:零 electron。

import type { AgentEvent, SubagentEntry } from '../../../shared/agent'
import { EngineRpcError, type EngineExitInfo } from '../engine-connection'
import { stopCodexTurn } from './codex-background'
import type { CodexEngine, CodexThreadSink } from './codex-engine'
import type { ThreadItem, ThreadTokenUsage } from './codex-protocol.gen'
import { createCodexTranslator, subAgentNameOf } from './codex-translate'

/** 子代理正文 / 思考在嵌套记录里最多多少字(同 agent-translate 的 SUBAGENT_TEXT_CAP)。 */
const SUBAGENT_TEXT_CAP = 2_000
/** 面板上那一行的说明(任务原文的第一行)最多多少字。 */
const DESC_CAP = 80
/** 面板上「停止」之后补给子线程的那一句(放行父那边的 wait,见文件头)。 */
export const CODEX_SUBAGENT_RELEASE_PROMPT = '用户在界面上停止了你。不要再做任何事、不要调用任何工具,只回复「已被用户停止」。'
/** v2 子代理被面板停下后插进父那一轮的那句话的开头(历史里认它、不画成用户说的话)。 */
export const CODEX_SUBAGENT_STOP_NOTICE_PREFIX = '(Selena:用户在界面上停止了子代理'
export function codexSubagentStopNotice(name: string, threadId: string): string {
  return `${CODEX_SUBAGENT_STOP_NOTICE_PREFIX}${name ? `「${name}」` : ''}(${threadId}),它不会再回复,不要再等它。)`
}

export interface CodexSubagentHost {
  engine: CodexEngine
  runId: string
  emit: (e: AgentEvent) => void
  /** 子线程的服务端请求(审批 / 提问)交给父会话那一套处理;`items` 是子线程自己的条目缓存。 */
  serverRequest: (method: string, params: Record<string, unknown>, signal: AbortSignal, items: Map<string, ThreadItem>) => Promise<unknown>
  /** 往父会话正在跑的那一轮插一句(v2 子代理被停之后放行父的 wait)。父没在跑就什么也不做。 */
  steerParent: (text: string) => void
  /** 子线程的一轮结束了。 */
  onTurnEnd?: (turnId: string) => void
  /** 父线程留在后台的命令(codex-background.ts):`bg-tasks` 是整份替换的电平,两边得合成一份发。 */
  extraBg?: () => Array<{ taskId: string; taskType: string; description: string }>
  now?: () => number
}

export interface CodexSubagents {
  /** 父线程(或某个子线程)的 collabAgentToolCall 条目。spawn 完成就把子线程挂上。`rootSpawnId` = 最外层那张卡。 */
  onCollabItem(item: ThreadItem, rootSpawnId?: string): void
  /** 某个子线程那一轮里的事,从别处补一条(hook 里拒掉的命令 Codex 不发条目)。不是子线程的那一轮 → false。 */
  feed(turnId: string, method: string, params: Record<string, unknown>): boolean
  /** 面板上的「停止」:停这一个子代理正在跑的那一轮。 */
  stop(taskId: string): Promise<{ ok: boolean; error?: string }>
  /** 父那一轮被停:还在跑的子代理一并停。 */
  interruptAll(): void
  /** 会话结束:还在跑的停掉,连同它们起的命令;撤掉所有子 sink(之后不再发事件)。 */
  stopAndDetachAll(): void
  /** 引擎进程没了:还在跑的标成失败,撤 sink。 */
  onEngineExit(info: EngineExitInfo): void
  /** 后台命令变了:重发一次 `bg-tasks`。 */
  refreshBg(): void
  /** 测试 / 调试:挂着的子线程。 */
  readonly threads: string[]
}

type Status = 'pending' | 'running' | 'completed' | 'failed' | 'stopped'

interface Child {
  threadId: string
  spawnId: string
  description: string
  status: Status
  turnId: string | null
  turnActive: boolean
  stopPending: boolean
  /** 面板「停止」要的:这一轮 interrupted 收尾后补一句放行轮。 */
  release: boolean
  /** 正在跑放行轮:它的事件不进面板 / 嵌套记录,审批一律拒。 */
  releasing: boolean
  /** multi-agent v2 派出来的(subAgentActivity):停下后放行走「steer 父」,不走放行轮。 */
  v2: boolean
  /** 直接由父会话那条线程派出(不是孙代理)。只有这种 steer 父才放得开它的 wait。 */
  fromRoot: boolean
  startedAt: number
  totalTokens: number | undefined
  toolUses: number
  lastText: string
  items: Map<string, ThreadItem>
  tr: ReturnType<typeof createCodexTranslator>
  detach: () => void
}

export function createCodexSubagents(host: CodexSubagentHost): CodexSubagents {
  const { engine, runId, emit } = host
  const now = host.now ?? Date.now
  const children = new Map<string, Child>()
  let closed = false
  let lastBg = ''

  function emitBg(): void {
    const live = [...children.values()].filter((c) => c.status === 'running' || c.status === 'pending')
    const tasks = [...live.map((c) => ({ taskId: c.threadId, taskType: 'codex_agent', description: c.description })), ...(host.extraBg?.() ?? [])]
    const key = tasks.map((t) => t.taskId).join(',')
    if (key === lastBg) return
    lastBg = key
    emit({ kind: 'bg-tasks', runId, tasks })
  }

  function entry(c: Child, e: SubagentEntry): void {
    emit({ kind: 'subagent', runId, parentToolUseId: c.spawnId, entry: e })
  }

  function attach(threadId: string, spawnId: string, prompt: string, how: { v2: boolean; fromRoot: boolean }): void {
    if (closed || children.has(threadId)) return
    const c: Child = {
      threadId,
      spawnId,
      description: firstLine(prompt) || '子代理',
      v2: how.v2,
      fromRoot: how.fromRoot,
      status: 'pending',
      turnId: null,
      turnActive: false,
      stopPending: false,
      release: false,
      releasing: false,
      startedAt: now(),
      totalTokens: undefined,
      toolUses: 0,
      lastText: '',
      items: new Map(),
      // 子线程的事件用它自己的翻译器(工具标题要从 started 带到 completed),再改写成嵌套记录(只有标题,没有命令原文)。
      tr: createCodexTranslator({ runId }),
      detach: () => undefined
    }
    children.set(threadId, c)
    emit({ kind: 'subtask', runId, taskId: threadId, phase: 'started', toolUseId: spawnId, description: c.description, status: 'pending', isBackgrounded: true })
    emitBg()
    const sink: CodexThreadSink = {
      onNotification(method, params) {
        if (closed) return
        onChildNotification(c, method, params)
      },
      async onServerRequest(method, params, signal) {
        if (closed) throw new EngineRpcError(method, -32000, '会话已关闭')
        if (c.releasing) throw new EngineRpcError(method, -32000, '这个子代理已被用户停止')
        return host.serverRequest(method, params, signal, c.items)
      },
      onEngineExit() {
        // 引擎级的退出由父会话统一调 onEngineExit;这里不重复处理。
      }
    }
    // attach 会同步回放这个子线程在缓冲里的通知(spawn 完成之前那几条)。
    c.detach = engine.attach(threadId, sink)
  }

  function onChildNotification(c: Child, method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'turn/started': {
        const t = params['turn'] as { id?: unknown } | undefined
        if (!t || typeof t.id !== 'string') return
        c.turnId = t.id
        c.turnActive = true
        if (c.releasing) return
        if (c.stopPending) {
          c.stopPending = false
          void engine.request('turn/interrupt', { threadId: c.threadId, turnId: t.id }).catch(() => undefined)
        }
        if (c.status !== 'running') {
          c.status = 'running'
          emit({ kind: 'subtask', runId, taskId: c.threadId, phase: 'updated', status: 'running' })
          emitBg()
        }
        return
      }
      case 'thread/tokenUsage/updated': {
        const u = params['tokenUsage'] as ThreadTokenUsage | undefined
        if (!u || typeof u !== 'object' || !u.total || c.releasing) return
        c.totalTokens = u.total.totalTokens
        emit({ kind: 'subtask', runId, taskId: c.threadId, phase: 'progress', totalTokens: c.totalTokens, toolUses: c.toolUses, durationMs: now() - c.startedAt })
        return
      }
      case 'turn/completed': {
        const t = (params['turn'] ?? {}) as { status?: unknown; error?: { message?: unknown } | null }
        c.turnActive = false
        if (c.turnId) host.onTurnEnd?.(c.turnId)
        c.turnId = null
        if (c.releasing) {
          c.releasing = false
          return
        }
        const st = String(t.status ?? '')
        c.status = st === 'interrupted' ? 'stopped' : st === 'failed' ? 'failed' : 'completed'
        const err = t.error && typeof t.error.message === 'string' ? t.error.message : undefined
        emit({
          kind: 'subtask',
          runId,
          taskId: c.threadId,
          phase: 'notification',
          toolUseId: c.spawnId,
          status: c.status,
          ...(c.lastText ? { summary: c.lastText } : {}),
          ...(c.totalTokens !== undefined ? { totalTokens: c.totalTokens } : {}),
          toolUses: c.toolUses,
          durationMs: now() - c.startedAt,
          ...(err ? { error: err } : {})
        })
        emitBg()
        if (c.release && c.status === 'stopped' && !closed) {
          if (!c.v2) release(c)
          else if (c.fromRoot) host.steerParent(codexSubagentStopNotice(c.description === '子代理' ? '' : c.description, c.threadId))
        }
        c.release = false
        return
      }
    }
    if (c.releasing) return
    if (method === 'item/started' || method === 'item/completed') {
      const it = params['item'] as ThreadItem | undefined
      if (it && typeof it.id === 'string') {
        if (method === 'item/started') c.items.set(it.id, it)
        else c.items.delete(it.id)
        if (it.type === 'collabAgentToolCall' || it.type === 'subAgentActivity') onCollabItem(it, c.spawnId)
        if (method === 'item/completed' && it.type === 'agentMessage' && it.text) c.lastText = it.text
      }
    }
    for (const e of c.tr.translate(method, params)) {
      if (e.kind === 'assistant-text') {
        const text = e.text.trim()
        if (text) entry(c, { kind: 'text', text: capText(text) })
      } else if (e.kind === 'thinking') {
        const text = e.text.trim()
        if (text) entry(c, { kind: 'thinking', text: capText(text) })
      } else if (e.kind === 'tool') {
        if (e.status === 'start') {
          c.toolUses++
          entry(c, { kind: 'tool', toolUseId: e.toolUseId, label: e.label })
        } else {
          entry(c, { kind: 'tool', toolUseId: e.toolUseId, label: e.label, done: true, ...(e.isError ? { isError: true } : {}) })
        }
      }
      // 别的(增量、usage、notice、busy …)是子线程自己的流水,不进父对话。
    }
  }

  function onCollabItem(item: ThreadItem, rootSpawnId?: string): void {
    const fromRoot = rootSpawnId === undefined
    if (item.type === 'subAgentActivity') {
      if (item.kind !== 'started' || typeof item.agentThreadId !== 'string' || !item.agentThreadId) return
      attach(item.agentThreadId, rootSpawnId ?? item.id, subAgentNameOf(item.agentPath ?? ''), { v2: true, fromRoot })
      return
    }
    if (item.type !== 'collabAgentToolCall' || item.tool !== 'spawnAgent') return
    for (const tid of item.receiverThreadIds) if (typeof tid === 'string' && tid) attach(tid, rootSpawnId ?? item.id, item.prompt ?? '', { v2: false, fromRoot })
  }

  /** 补一句放行轮,让父那边的 wait 立刻返回(见文件头)。失败就算了:最坏是父那一轮照旧挂着,和不补一样。 */
  function release(c: Child): void {
    c.releasing = true
    void engine
      .request('turn/start', { threadId: c.threadId, input: [{ type: 'text', text: CODEX_SUBAGENT_RELEASE_PROMPT, text_elements: [] }] })
      .catch(() => {
        c.releasing = false
      })
  }

  async function interrupt(c: Child): Promise<{ ok: boolean; error?: string }> {
    if (c.turnActive && c.turnId) {
      try {
        await engine.request('turn/interrupt', { threadId: c.threadId, turnId: c.turnId })
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    if (c.status === 'pending') {
      // 还没开始跑(pendingInit):等它的 turn/started 到了就停。
      c.stopPending = true
      return { ok: true }
    }
    return { ok: false, error: '这个子代理现在没在跑。' }
  }

  return {
    onCollabItem,
    feed(turnId, method, params) {
      for (const c of children.values()) {
        if (c.turnId !== turnId) continue
        onChildNotification(c, method, params)
        return true
      }
      return false
    },
    async stop(taskId) {
      const c = children.get(taskId)
      if (!c) return { ok: false, error: '找不到这个子代理(可能是上一段会话派出的,或者已经结束)。' }
      // 先置位:turn/completed 可能比 interrupt 的回包先到。
      c.release = true
      const r = await interrupt(c)
      if (!r.ok) c.release = false
      return r
    },
    interruptAll() {
      for (const c of children.values()) {
        c.release = false
        if (c.status === 'running' || c.status === 'pending') void interrupt(c)
        else if (c.releasing && c.turnActive && c.turnId) void engine.request('turn/interrupt', { threadId: c.threadId, turnId: c.turnId }).catch(() => undefined)
      }
    },
    stopAndDetachAll() {
      closed = true
      for (const c of children.values()) {
        if (c.turnActive && c.turnId) void stopCodexTurn(engine, c.threadId, c.turnId)
        // 这一轮早完了、自己起的命令还留在后台:起过、没完的才去清。
        else if ([...c.items.values()].some((it) => it.type === 'commandExecution')) void engine.request('thread/backgroundTerminals/clean', { threadId: c.threadId }).catch(() => undefined)
        c.detach()
      }
    },
    refreshBg: emitBg,
    onEngineExit() {
      for (const c of children.values()) {
        if (c.status === 'running' || c.status === 'pending') {
          c.status = 'failed'
          emit({ kind: 'subtask', runId, taskId: c.threadId, phase: 'notification', toolUseId: c.spawnId, status: 'failed', error: 'Codex 进程退出了,子代理没跑完。' })
        }
        c.detach()
      }
      emitBg()
      children.clear()
    },
    get threads() {
      return [...children.keys()]
    }
  }
}

function firstLine(s: string): string {
  const line = s.split('\n').find((l) => l.trim()) ?? ''
  const t = line.trim()
  return t.length > DESC_CAP ? `${t.slice(0, DESC_CAP)}…` : t
}

function capText(s: string): string {
  return s.length > SUBAGENT_TEXT_CAP ? `${s.slice(0, SUBAGENT_TEXT_CAP)}\n…(过长已截断,共 ${s.length} 字符)` : s
}
