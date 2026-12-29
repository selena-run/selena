// ─────────────────────────────────────────────────────────────────────────────
// Codex 的分叉 / 回退(多引擎方案 §4.8)—— 活会话(codex-session)和历史标签(codex-store)共用
// ─────────────────────────────────────────────────────────────────────────────
//
// 锚点:气泡上的 `rewindUuid` = 那句话开出来的 **turnId**(活会话在 turn/start 回包时发 rewindPoint,
// 历史由 codexTranscriptOf 填)。一轮里插进去的话(turn/steer)不开新回合,不带锚点。
//
// 分叉 = `thread/fork { lastTurnId }`。实测 0.179.0(12-23,litellm):
//   · lastTurnId **含**那一轮(问 + 答都在);和 Claude 的「含那一条提问、不含回答」差半轮 ——
//     Codex 的切点只能落在回合边界上;
//   · 分叉出来的线程**沿用原来的 turnId**(所以回退点表按 turnId 记,分叉自动继承);
//   · 没 load 过的线程(只在盘上)也能直接 fork / turns/list;
//   · 不存在的 turnId → -32600「turn not found」;thread/name/set 对分叉出来的线程生效。
// `before`(✎ 改写重发)= 切到那一轮的**前一轮**;它就是第一轮 ⇒ `{ fresh: true }`(同 fork-point.ts)。
//
// 回退 = 只还原项目文件(和 Claude 的 ↩「回退代码到这里」同一个承诺),靠每轮开头拍的工作区快照
// (`CodexCheckpoints`,实现在 main 侧 codex-checkpoints.ts,这里只认接口)。对话本身不回退:
// 要「当我没问过」走 ✎,那条是分叉。
//
// R7:不许 import electron。

import type { ForkResult, RewindPreview } from '../../../shared/agent'
import { EngineRpcError } from '../engine-connection'
import type { CodexEngine } from './codex-engine'
import { codexProviderSwitch } from './codex-provider'
import type { ThreadForkResponse, ThreadTurnsListResponse } from './codex-protocol.gen'

export type CodexSnap = { sha: string } | { error: string }

/** 每轮开头的工作区快照,按 turnId 记(持久化,重启后历史标签也找得到)。 */
export interface CodexCheckpoints {
  /** 拍一张此刻的快照。拍不了(不是 git 仓库 / 出错)回 `{ error }`,原因留给回退时照实说。永不抛。 */
  snap(cwd: string): Promise<CodexSnap>
  /** 这一轮(turnId)开始前的快照,项目目录 `cwd`。 */
  note(turnId: string, snap: CodexSnap, cwd: string): void
  /** 还原到这一轮开始前。`turnId` 也可以是上一次真回退给的撤销凭据(`undo`)。`dryRun` 只算清单。永不抛。 */
  rewind(turnId: string, dryRun: boolean): Promise<RewindPreview>
}

export const NO_REWIND_CHECKPOINTS = 'Codex 会话的回退没有接上快照(这是装配的问题,不是你的对话)。'

const TURN_PAGE = 100
/** 翻 turns/list 的上限(防一段几万轮的线程把这一下拖死)。 */
const TURN_SCAN_MAX = 20_000

export interface CodexForkOpts {
  threadId: string
  /** 气泡上的 rewindUuid(turnId)。 */
  turnId: string
  before?: boolean
  cwd: string
  title?: string
  /** 分叉出来的线程:记进会话索引(历史侧栏 / 按 id 寻址才认得它)。 */
  onThread?: (id: string, cwd: string, path: string | null) => void
}

/** 按时间顺序找 `turnId` 的前一轮。找不到 → undefined;它是第一轮 → null。 */
async function turnBefore(engine: CodexEngine, threadId: string, turnId: string): Promise<string | null | undefined> {
  let prev: string | null = null
  let cursor: string | null = null
  let seen = 0
  do {
    const r: ThreadTurnsListResponse = await engine.request<ThreadTurnsListResponse>('thread/turns/list', {
      threadId,
      limit: TURN_PAGE,
      sortDirection: 'asc',
      itemsView: 'notLoaded',
      ...(cursor ? { cursor } : {})
    })
    for (const t of r.data) {
      if (t.id === turnId) return prev
      prev = t.id
    }
    seen += r.data.length
    cursor = typeof r.nextCursor === 'string' && r.data.length > 0 ? r.nextCursor : null
  } while (cursor && seen < TURN_SCAN_MAX)
  return undefined
}

/** 分叉。**永不抛**:失败回 `{ ok: false, error }`,原话带上 Codex 说的。 */
export async function codexFork(engine: CodexEngine, o: CodexForkOpts): Promise<ForkResult> {
  try {
    let lastTurnId = o.turnId
    if (o.before) {
      const prev = await turnBefore(engine, o.threadId, o.turnId)
      // 找不到就别退回「含这一轮」—— 那正是 ✎ 要避免的(同 fork-point.ts)。
      if (prev === undefined) return { ok: false, error: '在这段对话里没找到要改写的那条提问,没有分叉。' }
      if (prev === null) return { ok: true, fresh: true }
      lastTurnId = prev
    }
    // 源线程是另一个账号开的:直接分叉到现在的账号上,免得新标签一开口又要再复制一份(codex-provider.ts)。
    const modelProvider = await codexProviderSwitch(engine, o.threadId, o.cwd)
    const r = await engine.request<ThreadForkResponse>('thread/fork', { threadId: o.threadId, lastTurnId, cwd: o.cwd, excludeTurns: true, ...(modelProvider ? { modelProvider } : {}) })
    const id = r.thread.id
    if (o.title) await engine.request('thread/name/set', { threadId: id, name: o.title }).catch(() => undefined)
    // fork 会让这个进程订阅新线程;新标签 resume 时会重新订阅。现在没人收它的通知,先退掉。
    await engine.request('thread/unsubscribe', { threadId: id }).catch(() => undefined)
    o.onThread?.(id, r.thread.cwd || o.cwd, r.thread.path ?? null)
    return { ok: true, sessionId: id }
  } catch (err) {
    const msg = err instanceof EngineRpcError || err instanceof Error ? err.message : String(err)
    return { ok: false, error: `Codex 没能分叉这段对话:${msg}` }
  }
}
