import { CH } from '../shared/api/channels'
// 「这段对话此刻**实际**在用哪个模型」—— 给插件核对结论是谁下的(plugins/agent-session.ts)。
//
// 标签上选的那个不能当答案:选「默认」时它是空的,引擎自己也会中途换(拒答之后换一个重问)。认两样:
//  · `session`(每轮开头的 init)⇒ 这一轮打算用的;
//  · `usage` 上的 `model`(主线每个请求的首字节)⇒ 真在答的那个。后到的盖先到的。
//
// 瞬态,不持久化(同 run-context.ts):主进程重启之后没有读数就是没有,由问的人按「不知道」处理。

const current = new Map<string, string>()

/** 挂在 `fanout.broadcast` 那唯一的咽喉上,旁听、不过滤。 */
export function noteBroadcastForModel(channel: string, payload: unknown): void {
  if (channel !== CH.agent.event) return
  const p = payload as Record<string, unknown> | null
  const runId = p?.['runId']
  if (!p || typeof runId !== 'string' || !runId) return
  const model = p['kind'] === 'session' ? (p['meta'] as { model?: unknown } | undefined)?.model : p['kind'] === 'usage' ? p['model'] : undefined
  if (typeof model === 'string' && model) current.set(runId, model)
}

export function runModel(runId: string): string | undefined {
  return current.get(runId)
}

/** 测试用 —— 生产里这是进程级单例。 */
export function __resetRunModelForTest(): void {
  current.clear()
}
