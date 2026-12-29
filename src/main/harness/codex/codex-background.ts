// ─────────────────────────────────────────────────────────────────────────────
// Codex 的后台命令(回合结束了还在跑的那些)→ Selena 的后台任务(12-23)
// ─────────────────────────────────────────────────────────────────────────────
//
// 12-23 订阅账号实测(0.180.0):模型起一个不退出的命令(dev server 之类)再收尾,这条 commandExecution 就只有
// started、没有 completed,回合照常 turn/completed。`thread/backgroundTerminals/list` 列得出它
// (`{itemId, processId, command, osPid}`),`terminate {processId}` 停得掉(随后来 item/completed failed / -1);
// 自己退出时也会来 item/completed(exitCode 0)。
//
// 在这之前 Selena 什么都不知道:标签上没有「后台还有活」的标记,停不掉,关了会话命令还在引擎里跑着。
//
// 映射和 Claude 的后台命令同一套:`subtask`(taskId = 条目 id,taskType local_bash)+ `bg-tasks` 电平。电平是整份
// 替换的,所以由 codex-subagents 那边合并着发,这里只给清单(`tasks()`)和「变了」的信号。
//
// R7:不许 import electron。

import type { AgentEvent } from '../../../shared/agent'
import { EngineRpcError } from '../engine-connection'
import type { CodexEngine } from './codex-engine'
import type { ThreadBackgroundTerminalsListResponse, ThreadBackgroundTerminalsTerminateResponse, ThreadItem } from './codex-protocol.gen'
import { unwrapShellCommand } from './codex-translate'

export interface CodexBgTask {
  taskId: string
  taskType: string
  description: string
}

export interface CodexBackground {
  /** 每条 item/started | item/completed 都喂进来。 */
  onItem(method: 'item/started' | 'item/completed', item: ThreadItem): void
  /** 一轮结束:还开着的命令去问一遍是不是真留在后台了。 */
  onTurnEnd(): void
  tasks(): CodexBgTask[]
  has(taskId: string): boolean
  stop(taskId: string): Promise<{ ok: boolean; error?: string }>
  /** 会话关了:留在后台的一并停掉。 */
  close(): void
  onEngineExit(): void
}

/**
 * 关会话时停掉一轮,连同它起的命令。回 `false` = 进程没了,后面的也别发(一发会重新起一个 codex)。
 *
 * 命令一定要**停完再清**:12-24 实测(0.180.0),刚批准、还没进 Codex 那张表的命令,`clean` 看不见它,随后的
 * `interrupt` 又把它留成后台命令 —— 先清后停,会话关了它还一直跑。
 */
export async function stopCodexTurn(engine: CodexEngine, threadId: string, turnId: string): Promise<boolean> {
  for (const [method, params] of [
    ['turn/interrupt', { threadId, turnId }],
    ['thread/backgroundTerminals/clean', { threadId }]
  ] as const) {
    try {
      await engine.request(method, params)
    } catch (err) {
      // 回合刚好自己结束了 / 老版本没有这个方法:接着往下。
      if (!(err instanceof EngineRpcError)) return false
    }
  }
  return true
}

export function createCodexBackground(host: {
  engine: CodexEngine
  runId: string
  threadId: () => string | null
  emit: (e: AgentEvent) => void
  /** 清单变了(重发 bg-tasks 电平)。 */
  changed: () => void
  /** 界面上显示的命令(密钥那条路会改写,换回原文)。 */
  displayCommand: (itemId: string, command: string) => string
}): CodexBackground {
  const { engine, runId, emit } = host
  /** 起了还没完的命令:条目 id → 显示用的命令。 */
  const open = new Map<string, string>()
  /** 确认留在后台的:条目 id → 进程。 */
  const live = new Map<string, { processId: string; command: string; stopping: boolean }>()
  let closed = false

  async function confirm(): Promise<void> {
    const threadId = host.threadId()
    if (!threadId || closed) return
    let r: ThreadBackgroundTerminalsListResponse
    try {
      r = await engine.request<ThreadBackgroundTerminalsListResponse>('thread/backgroundTerminals/list', { threadId })
    } catch {
      return // 老版本没有这个方法 / 进程没了:和以前一样不显示,不为它打扰人。
    }
    if (closed) return
    let changed = false
    for (const t of r.data) {
      // 问的这一下里它自己退了(completed 已经到):`open` 里没有了,别再挂一条收不掉的。
      const command = open.get(t.itemId)
      if (command === undefined || live.has(t.itemId)) continue
      live.set(t.itemId, { processId: t.processId, command, stopping: false })
      changed = true
      emit({ kind: 'subtask', runId, taskId: t.itemId, phase: 'started', toolUseId: t.itemId, description: command, taskType: 'local_bash', status: 'running', isBackgrounded: true })
    }
    if (changed) host.changed()
  }

  return {
    onItem(method, item) {
      if (item.type !== 'commandExecution') return
      if (method === 'item/started') {
        open.set(item.id, host.displayCommand(item.id, unwrapShellCommand(item.command) ?? item.command))
        return
      }
      open.delete(item.id)
      const t = live.get(item.id)
      if (!t) return
      live.delete(item.id)
      const ok = item.status === 'completed' && (item.exitCode === null || item.exitCode === 0)
      emit({ kind: 'subtask', runId, taskId: item.id, phase: 'notification', toolUseId: item.id, status: t.stopping ? 'stopped' : ok ? 'completed' : 'failed', ...(!ok && !t.stopping && item.exitCode !== null ? { error: `退出码 ${item.exitCode}` } : {}) })
      host.changed()
    },
    onTurnEnd() {
      if (open.size > live.size) void confirm()
    },
    tasks: () => [...live].map(([taskId, t]) => ({ taskId, taskType: 'local_bash', description: t.command })),
    has: (taskId) => live.has(taskId),
    async stop(taskId) {
      const t = live.get(taskId)
      const threadId = host.threadId()
      if (!t || !threadId) return { ok: false, error: '这条后台命令已经不在跑了。' }
      // 先置位:item/completed 可能比回包先到。
      t.stopping = true
      try {
        const r = await engine.request<ThreadBackgroundTerminalsTerminateResponse>('thread/backgroundTerminals/terminate', { threadId, processId: t.processId })
        if (r.terminated) return { ok: true }
        t.stopping = false
        return { ok: false, error: 'Codex 说这条命令没停掉(可能刚好自己结束了)。' }
      } catch (err) {
        t.stopping = false
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
    close() {
      if (closed) return
      closed = true
      const threadId = host.threadId()
      // 开着的都算(这一轮还没结束、没来得及问的也在里面)。没起过命令就不发。
      if (threadId && open.size > 0) void engine.request('thread/backgroundTerminals/clean', { threadId }).catch(() => undefined)
      open.clear()
      live.clear()
    },
    onEngineExit() {
      const gone = [...live.keys()]
      open.clear()
      live.clear()
      for (const id of gone) emit({ kind: 'subtask', runId, taskId: id, phase: 'notification', toolUseId: id, status: 'failed', error: 'Codex 进程退出了,后台命令也跟着没了。' })
      if (gone.length) host.changed()
    }
  }
}
