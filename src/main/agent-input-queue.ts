// ─────────────────────────────────────────────────────────────────────────────
// createInputQueue —— 流式会话的**驱动原语**:一条可推入、常开到 close() 的用户消息队列。
// ─────────────────────────────────────────────────────────────────────────────
//
// 从 agent.ts 抽出来的**唯一理由**是共享面:主对话(agent.ts)、秘书的受限会话
// (butler-session.ts)、以及 colima 执行节点里那份去 electron 化的收窄 driver
// (harness/node/headless-query-driver.ts)三处都要用**同一个**队列语义 —— 而后者跑在纯
// Node 里,不能 import 任何会牵出 electron 的东西(agent.ts 顶上就 `import { app } from
// 'electron'`)。所以把这段**零依赖、纯类型**的原语单独放一处,三边共用、永不漂移。
//
// agent.ts 仍 `export { createInputQueue } from './agent-input-queue'`,老调用方
// (butler-session.ts 的 `from './agent'`、以及它的测试 `vi.mock('./agent')`)一行都不用改。

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

/** A pushable async-iterable of user messages that stays open until `close()`. */
export function createInputQueue(): {
  stream: AsyncGenerator<SDKUserMessage>
  push: (message: SDKUserMessage) => void
  close: () => void
} {
  const queue: SDKUserMessage[] = []
  let wake: (() => void) | null = null
  let closed = false

  async function* stream(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (queue.length > 0) yield queue.shift() as SDKUserMessage
      if (closed) return
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
  }

  return {
    stream: stream(),
    push(message) {
      queue.push(message)
      const w = wake
      wake = null
      w?.()
    },
    close() {
      closed = true
      const w = wake
      wake = null
      w?.()
    }
  }
}
