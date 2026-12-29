// ─────────────────────────────────────────────────────────────────────────────
// Codex 的目标(thread/goal/*):一轮接一轮自己做,直到它说做完(12-23)
// ─────────────────────────────────────────────────────────────────────────────
//
// 12-23 订阅账号实测(0.180.0):
//   · `thread/goal/set {status:'active'}` 之后 Codex **自己**开回合(没有 turn/start),一轮 turn/completed 后约 16ms
//     又自己开下一轮,直到 `thread/goal/updated` 报 complete。回合里它还会反复报 updated(只是 token / 用时变了)。
//   · 停这一轮(turn/interrupt)**不会**停目标:状态仍是 active,之后再 set active 又会接着跑。所以「停止」要连
//     目标一起设成 paused。
//   · 回合进行中设 paused:这一轮跑完,不再续。
//
// 于是会话那边有两件事要改口径(codex-session.ts):引擎自己开的回合也要亮 busy;目标还在进行时,一轮正常结束
// 先别报「空闲」—— 等 {@link GOAL_GAP_MS},续上了就当一整段,不然每一轮都弹一次「完成了」。
//
// 目标也可能是模型自己定的(它有目标工具),所以状态以通知为准,不以「他发没发过 /goal」为准。
//
// R7:不许 import electron。

import type { AgentEvent } from '../../../shared/agent'
import type { CodexEngine } from './codex-engine'
import type { ThreadGoal, ThreadGoalGetResponse, ThreadGoalSetResponse } from './codex-protocol.gen'
import { goalStatusText, goalStoppedText } from './codex-commands'

/** 一轮结束后等多久没有下一轮,就当目标不续了(实测续轮 16ms;模型服务慢不影响 —— turn/started 在请求模型之前)。 */
export const GOAL_GAP_MS = 1_500
/** 定了目标之后等第一轮开始的上限。 */
export const GOAL_START_MS = 15_000

export interface CodexGoal {
  /** 目标进行中(一轮结束后 Codex 会自己接着开)。 */
  active(): boolean
  /** `thread/goal/updated` / `thread/goal/cleared`。 */
  onNotification(method: string, params: Record<string, unknown>): void
  /** 定目标 / 接着做。回 false = 没成(已经说过原因)。 */
  start(objective: string | null): Promise<boolean>
  pause(): Promise<void>
  clear(): Promise<void>
  show(): Promise<void>
  /** 停止 / 关会话:进行中的先暂停(同步发出去,不等)。回「有没有暂停」。 */
  halt(): boolean
}

export function createCodexGoal(host: { engine: CodexEngine; runId: string; threadId: () => string | null; emit: (e: AgentEvent) => void; describe: (err: unknown) => string }): CodexGoal {
  const { engine, runId } = host
  let goal: ThreadGoal | null = null
  const say = (level: 'info' | 'warn', text: string): void => host.emit({ kind: 'notice', runId, level, text })

  function take(next: ThreadGoal | null): void {
    const before = goal
    goal = next
    if (!next || (before && before.status === next.status && before.createdAt === next.createdAt)) return
    // 刚接上会话时读到的旧状态(before 为空、又不是进行中)不用说。
    const stopped = before ? goalStoppedText(next) : null
    if (stopped) say(stopped.level, stopped.text)
  }

  async function set(params: Record<string, unknown>): Promise<ThreadGoal> {
    const r = await engine.request<ThreadGoalSetResponse>('thread/goal/set', { threadId: host.threadId(), origin: 'user', ...params })
    take(r.goal)
    return r.goal
  }

  async function read(): Promise<ThreadGoal | null> {
    const threadId = host.threadId()
    if (!threadId) return null
    const r = await engine.request<ThreadGoalGetResponse>('thread/goal/get', { threadId })
    take(r.goal)
    return r.goal
  }

  /** 出错说一声,不抛:这些命令没有回合可以挂错误。 */
  async function guarded(what: string, fn: () => Promise<void>): Promise<boolean> {
    try {
      await fn()
      return true
    } catch (err) {
      say('warn', `${what}:${host.describe(err)}`)
      return false
    }
  }

  return {
    active: () => goal?.status === 'active',
    onNotification(method, params) {
      if (method === 'thread/goal/cleared') take(null)
      else if (method === 'thread/goal/updated' && params['goal'] && typeof params['goal'] === 'object') take(params['goal'] as ThreadGoal)
    },
    async start(objective) {
      let had = true
      const ok = await guarded(objective ? '目标没定成' : '目标没能接着做', async () => {
        if (objective === null && !(await read())) {
          had = false
          say('info', goalStatusText(null))
          return
        }
        await set({ ...(objective !== null ? { objective } : {}), status: 'active' })
      })
      return ok && had
    },
    async pause() {
      await guarded('目标没能暂停', async () => {
        const g = await read()
        if (g?.status !== 'active') return say('info', goalStatusText(g))
        await set({ status: 'paused' })
        say('info', '目标已暂停:手上这一轮跑完就不再接着做。发 /goal resume 继续。')
      })
    },
    async clear() {
      await guarded('目标没能清除', async () => {
        const g = await read()
        if (!g) return say('info', goalStatusText(null))
        await engine.request('thread/goal/clear', { threadId: host.threadId(), origin: 'user' })
        take(null)
        say('info', '目标已清除。')
      })
    },
    async show() {
      await guarded('看不了目标', async () => say('info', goalStatusText(await read())))
    },
    halt() {
      const threadId = host.threadId()
      if (goal?.status !== 'active' || !threadId) return false
      goal = { ...goal, status: 'paused' }
      void engine.request('thread/goal/set', { threadId, origin: 'user', status: 'paused' }).catch(() => undefined)
      return true
    }
  }
}
