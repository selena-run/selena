import { CH } from '../shared/api/channels'
import type { RunContext } from '../shared/remote-proto'
// 「记忆」读数此刻是多少 —— 给**中途入场**的手机灌初值(`OpenedChat.context`)。
//
// 为什么要它:分子(`usage.contextTokens`)和分母(`context-ceiling`)都只在跑的时候发。
// 一轮跑完了才拿起手机、点开这段对话的人,打底回包里没有它们,环里补的也只是接缝之后那几条 ——
// 不记的话手机上「记忆 N%」只有在**正好开着这段对话时跑了一轮**才看得到。
//
// 语义照抄渲染层(chat-log.ts),两边必须一套,否则手机和电脑报两个数:
//  · `usage` 带 `contextTokens` ⇒ 换分子;不带(轮中第一条主线请求还没开始)⇒ 留着上一个(前向填充);
//  · `context-ceiling` ⇒ 换分母;
//  · `session` 且 `procStart !== false`(换了 CLI 进程)⇒ 分母作废,等新进程自己报;
//    每轮都来的那条 init(`procStart: false`)不清;
//  · `compacted` ⇒ 分子作废 —— 最后那个读数是整理**之前**的大小,留着会显示"还是快满了"。
//
// ⚠️ 瞬态,不持久化(同 run-suggestion.ts):主进程一重启,手上没有就是没有 ——
//    手机那一格不画,和桌面重载后分母显示「—」是同一个口径。不猜。

const current = new Map<string, RunContext>()

/** 挂在 `fanout.broadcast` 那唯一的咽喉上(同 run-busy.ts),旁听、不过滤。 */
export function noteBroadcastForContext(channel: string, payload: unknown): void {
  if (channel !== CH.agent.event) return
  const p = payload as Record<string, unknown> | null
  if (!p) return
  const runId = p['runId']
  if (typeof runId !== 'string' || !runId) return
  const was = current.get(runId)
  switch (p['kind']) {
    case 'usage': {
      const t = p['contextTokens']
      if (typeof t === 'number' && t > 0) current.set(runId, { ...was, tokens: t })
      return
    }
    case 'context-ceiling': {
      const c = p['ceiling']
      if (typeof c === 'number' && c > 0) current.set(runId, { ...was, ceiling: c, autoCompact: p['autoCompact'] === true })
      return
    }
    case 'session':
      if (was?.ceiling !== undefined && p['procStart'] !== false) current.set(runId, { tokens: was.tokens })
      return
    case 'compacted':
      if (was?.tokens !== undefined) current.set(runId, { ceiling: was.ceiling, autoCompact: was.autoCompact })
      return
  }
}

/** 这段对话此刻的读数。一样都没有 = `undefined`(回包里就不带这个键)。 */
export function runContext(runId: string): RunContext | undefined {
  const c = current.get(runId)
  if (!c || (c.tokens === undefined && c.ceiling === undefined)) return undefined
  // 拷一份出去:调用方拿去序列化,别让它和这张表共享同一个对象。
  return { ...c }
}

/** 测试用 —— 生产里这是进程级单例。 */
export function __resetRunContextForTest(): void {
  current.clear()
}
