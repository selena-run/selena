// Codex 的长工具心跳(12-23):Selena 自己计时。
//
// Claude 的 CLI 在工具跑着时会定时发 `tool_progress`;Codex 没有对应的通知 —— 实测 0.180.0,`sleep 25` 从
// item/started 到结束一条都不发(outputDelta 要有输出才来)。所以从工具卡开出来那一刻起自己数秒。
//
// 只说明「还没收到结束」,不是引擎报的平安:Codex 卡死了秒数照走。因此这些事件不能当「有动静」喂给看门狗。
//
// 看的是翻译完的 AgentEvent,不是 Codex 的条目:心跳和界面上那张卡同生共死(一条 fileChange 会拆成几张卡)。
// 等人批的时间不算:条目在审批之前就 started 了,工具还没真的开始跑。

import type { AgentEvent } from '../../../shared/agent'

/** 跑满这么久才开始显示,之后也按这个间隔更新。短命令不闪一下秒数。 */
export const HEARTBEAT_MS = 5_000

interface Beat {
  tool: string
  startedAt: number
  /** 已经扣掉的等待时间。 */
  waited: number
  /** 正在等几张卡;大于 0 就停表。 */
  waits: number
  waitFrom: number
  timer: ReturnType<typeof setInterval> | null
}

export interface CodexHeartbeat {
  /** 每条出站事件都喂进来。 */
  note(e: AgentEvent): void
  /** 开始等人批;返回的函数在批完时调(多调无害)。按条目 id,或者(MCP 审批不带 id)按工具名。 */
  hold(by: { itemId: string } | { tool: string }): () => void
  close(): void
}

export function createCodexHeartbeat(host: { runId: string; now: () => number; emit: (e: AgentEvent) => void; everyMs?: number }): CodexHeartbeat {
  const every = host.everyMs ?? HEARTBEAT_MS
  const beats = new Map<string, Beat>()

  function run(id: string, b: Beat): void {
    b.timer = setInterval(() => {
      const elapsedSeconds = Math.round((host.now() - b.startedAt - b.waited) / 1000)
      host.emit({ kind: 'tool-heartbeat', runId: host.runId, toolUseId: id, elapsedSeconds, heartbeat: true })
    }, every)
    b.timer.unref?.()
  }

  function pause(b: Beat): void {
    if (b.timer) clearInterval(b.timer)
    b.timer = null
  }

  function drop(id: string): void {
    const b = beats.get(id)
    if (!b) return
    pause(b)
    beats.delete(id)
  }

  function close(): void {
    for (const id of [...beats.keys()]) drop(id)
  }

  return {
    note(e) {
      if (e.kind === 'busy' && !e.busy) return close() // 界面在这时把没收尾的卡全封了
      if (e.kind !== 'tool' || !e.toolUseId) return
      if (e.status === 'done') return drop(e.toolUseId)
      if (beats.has(e.toolUseId)) return
      const b: Beat = { tool: e.tool, startedAt: host.now(), waited: 0, waits: 0, waitFrom: 0, timer: null }
      beats.set(e.toolUseId, b)
      run(e.toolUseId, b)
    },
    hold(by) {
      const held = [...beats].filter(([id, b]) => ('itemId' in by ? id === by.itemId || id.startsWith(`${by.itemId}#`) : b.tool === by.tool))
      for (const [, b] of held) {
        if (b.waits++ > 0) continue
        b.waitFrom = host.now()
        pause(b)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        for (const [id, b] of held) {
          if (--b.waits > 0) continue
          b.waited += host.now() - b.waitFrom
          if (beats.get(id) === b) run(id, b)
        }
      }
    },
    close
  }
}
