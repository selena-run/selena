// 会话已经拆掉之后才到的"会话记录没存下来"(MAIN PROCESS ONLY,节点那边不引)。
//
// 这条告知天生到得晚:CLI 只在退出时发(见 agent-translate 的 session_writes_lost 那支),而退出
// 往往就是因为你关了这个标签 —— 那时对话里已经没有地方能显示它。改走 🔔 + 系统横幅,别让它落进空处。
// 两个入口:本机 driver 的消费循环(agent.ts)、远程会话收到"已不在册的 runId"的事件
// (remote-client.ts)。

import type { AgentEvent } from '../shared/agent'

export function notifyWritesLostAfterEnd(ev: Extract<AgentEvent, { kind: 'notice' }>): void {
  // ⚠️ 惰性 import:notify-event → butler 那一串顶层引进 agent.ts / remote-client.ts 有成环的
  //    前科(push-stuck.ts 记过:症状是 app 起不来、一行错都不打)。
  void import('./notify-event')
    .then(({ notifyEvent }) =>
      notifyEvent({
        key: `writes-lost:${ev.runId}`,
        title: '会话记录没存全',
        body: ev.text,
        // 标签已经关了,没有更精确的去处。
        target: { kind: 'app' }
      })
    )
    .catch((e) => console.warn('[writes-lost] 通知没发出去:', (e as Error).message, '|', ev.text))
}
