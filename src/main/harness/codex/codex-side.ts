// ─────────────────────────────────────────────────────────────────────────────
// Codex 会话的侧问(thread/sample):岔开问一句,不进主对话(12-23 从 codex-session.ts 拆出)
// ─────────────────────────────────────────────────────────────────────────────
//
// 提示词 / 锚点过期的判断在 codex-extras.ts(带实测记录);这里是发请求、停、换锚点重试。
//
// R7:不许 import electron。

import type { SideAnswer, SideQaTurn } from '../../../shared/agent'
import { EngineRpcError, type JsonRpcId } from '../engine-connection'
import type { CodexEngine } from './codex-engine'
import { codexSidePrompt, isStaleSampleAnchor } from './codex-extras'
import type { ThreadTurnsListResponse } from './codex-protocol.gen'

/** `thread/sample` 的回包(实验接口,不在 generate-ts 的稳定那份里;实测形状见 codex-extras.ts)。 */
interface ThreadSampleResponse {
  text: string | null
}

export function createCodexSideAsk(host: {
  engine: CodexEngine
  /** 会话还在(没关、进程没掉)。 */
  live: () => boolean
  /** 线程 id;要接上旧线程的先接上。没有对话 → null。 */
  thread: () => Promise<string | null>
  /** 正在跑的一轮 / 最近结束的一轮。 */
  turn: () => { turnId: string; running: boolean } | null
  describe: (err: unknown) => string
}): (question: string, history: SideQaTurn[], signal?: AbortSignal) => Promise<SideAnswer> {
  const { engine } = host

  /** 锚点:回合在跑 ⇒ 这一轮(要带 allowInProgressTurn);否则最近结束的一轮;都没有(刚续上)⇒ 问线程。 */
  async function sampleAnchor(tid: string, signal?: AbortSignal): Promise<{ turnId: string; running: boolean } | null> {
    const known = host.turn()
    if (known) return known
    const r = await engine.request<ThreadTurnsListResponse>('thread/turns/list', { threadId: tid, limit: 1, sortDirection: 'desc' }, signal)
    const t = r.data[0]
    return t ? { turnId: t.id, running: t.status === 'inProgress' } : null
  }

  return async function askSide(question: string, history: SideQaTurn[], signal?: AbortSignal): Promise<SideAnswer> {
    if (!host.live()) return { ok: false, error: '这段会话已经结束了 —— 在主对话里发一句,接上之后再岔开问。' }
    if (signal?.aborted) return { ok: false, error: '已取消。', cancelled: true }
    // 进行中的 thread/sample 的 JSON-RPC id:停的时候按它发 cancel(id 不对 Codex 会静默照跑到底)。
    let reqId: JsonRpcId | null = null
    const onAbort = (): void => {
      if (reqId !== null) void engine.request('thread/sample/cancel', { requestId: reqId }).catch(() => undefined)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const tid = await host.thread()
      if (!tid) return { ok: false, error: '还没有对话可以岔开问 —— 先在主对话里说一句。' }
      const prompt = codexSidePrompt(question, history)
      for (let attempt = 0; ; attempt++) {
        const anchor = await sampleAnchor(tid, signal)
        if (!anchor) return { ok: false, error: '还没有对话可以岔开问 —— 先在主对话里说一句。' }
        try {
          const r = await engine.request<ThreadSampleResponse>(
            'thread/sample',
            { threadId: tid, expectedTurnId: anchor.turnId, prompt, ...(anchor.running ? { allowInProgressTurn: true } : {}) },
            signal,
            (id) => {
              reqId = id
            }
          )
          reqId = null
          return { ok: true, text: typeof r?.text === 'string' ? r.text : null, synthetic: false }
        } catch (err) {
          reqId = null
          // 发出去的那一瞬恰好有一轮开始 / 结束:锚点过期,换一个再试一次。
          if (attempt === 0 && !signal?.aborted && err instanceof EngineRpcError && isStaleSampleAnchor(err.message)) continue
          throw err
        }
      }
    } catch (err) {
      if (signal?.aborted) return { ok: false, error: '已取消。', cancelled: true }
      return { ok: false, error: host.describe(err) }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
}
