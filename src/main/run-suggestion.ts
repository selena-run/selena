import { CH } from '../shared/api/channels'
// 「猜你下一句」此刻挂在哪段对话上 —— 给**中途入场**的手机灌初值(`OpenedChat.suggestion`)。
//
// 为什么要它:`prompt-suggestion` 一轮最多一条、在 `result` 之后到。手机上最常见的用法恰恰是
// "一轮跑完了,过一会儿拿起手机看" —— 那时候这条事件早就广播过了,打底(`chat.open`)回包里
// 只有时间线,没有它;环里补的也只是接缝之后那几条。不记的话手机上这行字**只有在一轮结束那一刻
// 正好开着这段对话**时才看得到。
//
// 语义和渲染层 `Tab.suggestion` 一致(chat-log.ts 的 applyEvent / clearsSuggestion):
//  · 收到 `prompt-suggestion` ⇒ 整条替换;
//  · 新一轮一有动静(用户消息 / `busy:true` / 正在产出的事件)⇒ 作废。
//
// ⚠️ 瞬态,不持久化:主进程一重启,所有会话的 CLI 进程都没了,"上一轮之后的这一刻"也就过去了。
//    空 Map ⇒ 处处没有灰字,和桌面重载后 `suggestion` 不落盘是同一个口径。

const current = new Map<string, string>()

/** 挂在 `fanout.broadcast` 那唯一的咽喉上(同 run-busy.ts),旁听、不过滤。 */
export function noteBroadcastForSuggestion(channel: string, payload: unknown): void {
  if (channel !== CH.agent.event) return
  const p = payload as Record<string, unknown> | null
  if (!p) return
  const runId = p['runId']
  if (typeof runId !== 'string' || !runId) return
  if (p['kind'] === 'prompt-suggestion') {
    const text = p['text']
    if (typeof text === 'string' && text) current.set(runId, text)
    return
  }
  if (current.has(runId) && clearsSuggestion(p)) current.delete(runId)
}

/** 与渲染层 chat-log.ts 的 `clearsSuggestion` 同一套判据。 */
function clearsSuggestion(p: Record<string, unknown>): boolean {
  const kind = p['kind']
  if (kind === 'user') return true
  if (kind === 'busy') return p['busy'] === true
  if (kind === 'assistant-delta' || kind === 'thinking-delta' || kind === 'thinking-start') return true
  return kind === 'tool' && p['status'] === 'start'
}

/** 这段对话此刻的灰字。没有 = `undefined`。 */
export function runSuggestion(runId: string): string | undefined {
  return current.get(runId)
}

/** 会话被控制面判死(见 run-busy.ts 的 `clearRunBusy`,由它顺手调)。 */
export function clearRunSuggestion(runId: string): void {
  current.delete(runId)
}

/** 测试用 —— 生产里这是进程级单例。 */
export function __resetRunSuggestionForTest(): void {
  current.clear()
}
