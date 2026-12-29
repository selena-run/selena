// ─────────────────────────────────────────────────────────────────────────────
// Codex 的本机会话记录(多引擎 P1b-3,§4.6)—— LocalSessionStore 的 Codex 那一份
// ─────────────────────────────────────────────────────────────────────────────
//
// 不读盘:Codex 的 rollout jsonl 格式是它的内部细节(版本间会变),一律走 app-server 的
// thread/list、thread/read、thread/items/list、thread/delete。实测 0.179.0(12-22,litellm):
//   · thread/list { cwd } 按目录过滤生效;createdAt / updatedAt 是**秒**;每条带 `path`(rollout 文件)。
//   · thread/list { includedThreadIds } 只回这几条;sortKey 'updated_at' + desc 生效;ephemeral 线程不出现。
//   · thread/items/list 跨回合按时间顺序回条目,每条带 turnId、startedAtMs(毫秒)。
//   · thread/read 一个不存在的 id → -32600「thread not loaded」;格式不对 → -32600「invalid thread id」。
//
// owns() 必须同步:靠内存里的 id 索引(list / info / transcript 时顺手记下,会话开 thread 时 noteThread)。
// 启动时由绑定方调一次 warm() 把最近的拉进来 —— 没 warm 过的 id 会落到 Claude 那份(读不到 = 「记录不在了」)。
//
// 登记进 session-store 在 codex-local 的 syncCodexStore:有本机 codex 记录才登记,没记录就不为历史侧栏起 codex 进程。
// ⚠️ thread/list 默认**只列当前 model provider 的线程**(12-23 实测 0.180.0,includedThreadIds 也被滤)。订阅和 API key
//    账号共用 ~/.codex,不带 `modelProviders: []`(= 全部)的话,换一次账号历史就少一半,owns 不认得的 id 还会被
//    当成 Claude 的。
//
// R7:不许 import electron。

import type { ForkResult, RewindPreview, TodoItem, TranscriptItem } from '../../../shared/agent'
import type { NodeRecentSession, NodeSessionRow } from '../../harness-fs'
import type { LocalSessionStore } from '../../session-store'
import { EngineRpcError } from '../engine-connection'
import type { CodexEngine } from './codex-engine'
import type { Thread, ThreadItemsListResponse, ThreadListEntry, ThreadListParams, ThreadListResponse, ThreadReadResponse } from './codex-protocol.gen'
import { createCodexTranslator, unwrapShellCommand } from './codex-translate'
import { codexFork, NO_REWIND_CHECKPOINTS, type CodexCheckpoints } from './codex-fork'
import { codexUserTextOf, collapseUserCommand } from './codex-commands'
import { stripCodexWrappers } from './codex-secrets'
import { CODEX_SUBAGENT_STOP_NOTICE_PREFIX } from './codex-subagents'

/** 待办清单的留底(Codex 的历史条目里没有,main/harness/codex-plans.ts)。 */
export interface CodexPlans {
  note(turnId: string, todos: TodoItem[]): void
  of(turnId: string): TodoItem[] | null
}

export interface CodexStoreDeps {
  engine: () => CodexEngine
  /** 一次列表 / 计数最多翻多少条线程(防一个十万条历史的目录把 count 拖死)。 */
  maxScan?: number
  /** 一段 transcript 最多读多少个条目。 */
  maxItems?: number
  /** 回退点表(和活会话同一份)。缺席 = 历史标签上的回退照实说接不上。 */
  checkpoints?: CodexCheckpoints
  /** 待办清单的留底(活会话写、历史读)。缺席 = 历史里没有清单。 */
  plans?: CodexPlans
}

export interface CodexStore extends LocalSessionStore {
  /** 启动时拉一次最近的线程进索引(owns 才认得它们)。失败不抛(codex 没装 / 没登录)。 */
  warm(limit?: number): Promise<void>
  /** 会话刚开出一个 thread:记进索引(不等下次 list)。 */
  noteThread(id: string, cwd: string, path?: string | null): void
}

/** 删不掉:线程被另一个 codex 进程占着。 */
export const CODEX_THREAD_BUSY = '另一个 Codex 进程正开着这段对话,现在删不了。刚换过账号的话,过十来分钟再删;在 Codex 自己的应用里开着的话先关掉它。'

const PAGE = 100
/** thread/list 的「不分 provider,全列」。 */
const ALL_PROVIDERS: Pick<ThreadListParams, 'modelProviders'> = { modelProviders: [] }
const ITEM_PAGE = 200

export function createCodexStore(deps: CodexStoreDeps): CodexStore {
  const maxScan = deps.maxScan ?? 2000
  const maxItems = deps.maxItems ?? 5000
  const index = new Map<string, { cwd: string; path: string | null }>()

  const note = (t: Thread): void => {
    index.set(t.id, { cwd: t.cwd, path: t.path })
  }

  /** 按页翻 thread/list;`keep` 返回 false 就停(列表已按 updated_at 倒序)。 */
  async function scan(params: ThreadListParams, keep: (t: Thread) => boolean, cap = maxScan): Promise<Thread[]> {
    const out: Thread[] = []
    if (cap <= 0) return out // limit:0 的请求对面照样可能回 nextCursor,会空转翻页
    let cursor: string | null = null
    do {
      const r: ThreadListResponse = await deps.engine().request<ThreadListResponse>('thread/list', {
        sortKey: 'updated_at',
        sortDirection: 'desc',
        ...ALL_PROVIDERS,
        ...params,
        limit: Math.min(PAGE, cap - out.length),
        ...(cursor ? { cursor } : {})
      })
      for (const t of r.data) {
        note(t)
        if (!keep(t)) return out
        out.push(t)
        if (out.length >= cap) return out
      }
      cursor = r.nextCursor
    } while (cursor)
    return out
  }

  return {
    runtime: 'codex',
    owns: (_cwd, id) => index.has(id),
    pathOf: (_cwd, id) => index.get(id)?.path ?? null,
    cwdOf: (id) => index.get(id)?.cwd ?? null,

    async warm(limit = 200) {
      try {
        await scan({}, () => true, limit)
      } catch {
        // codex 没装 / 起不来:索引空着,所有 id 照旧落到 Claude。
      }
    },
    noteThread(id, cwd, path = null) {
      index.set(id, { cwd, path })
    },

    async list(cwd, limit) {
      return (await scan({ cwd }, () => true, Math.max(0, limit))).map(rowOf)
    },
    async info(_cwd, id) {
      try {
        const r = await deps.engine().request<ThreadReadResponse>('thread/read', { threadId: id })
        note(r.thread)
        return rowOf(r.thread)
      } catch (err) {
        if (err instanceof EngineRpcError) return null
        throw err
      }
    },
    async count(cwd) {
      return (await scan({ cwd }, () => true)).length
    },
    async transcript(_cwd, id) {
      const entries: ThreadListEntry[] = []
      let cursor: string | null = null
      try {
        do {
          const r: ThreadItemsListResponse = await deps.engine().request<ThreadItemsListResponse>('thread/items/list', {
            threadId: id,
            // 历史里图片只显示张数,不要原图:一张 800×600 就是近 2MB 的 base64。带上之后图片那段仍是
            // `type: 'image'`,只是 url 换成了引用(实测 0.179.0 / 0.180.0),数得出来。
            deferImages: true,
            limit: Math.min(ITEM_PAGE, maxItems - entries.length),
            ...(cursor ? { cursor } : {})
          })
          entries.push(...r.data)
          cursor = typeof r.nextCursor === 'string' ? r.nextCursor : null
        } while (cursor && entries.length < maxItems)
      } catch (err) {
        // 第一页就被拒 = 没有这段记录;读到一半出错 = 有多少给多少(总比整段空白强)。
        if (err instanceof EngineRpcError && entries.length === 0) return null
        if (!(err instanceof EngineRpcError)) throw err
      }
      return codexTranscriptOf(entries, deps.plans)
    },
    async remove(_cwd, id) {
      const ask = async (method: 'thread/delete' | 'thread/archive'): Promise<boolean> => {
        try {
          await deps.engine().request(method, { threadId: id })
          index.delete(id)
          return true
        } catch (err) {
          if (!(err instanceof EngineRpcError)) throw err
          // 另一个 codex 进程开着它(刚换过账号时旧账号那个进程还没闲置退出;或者他在 Codex 自己的应用里开着):
          // 删和归档都会被拒,把原因说出来(调用方原样显示)。
          if (err.message.includes('active writer')) throw new Error(CODEX_THREAD_BUSY, { cause: err })
          return false
        }
      }
      // 被分叉引用着的线程 Codex 不让删(0.180.0:「cannot delete thread …: forked history still references it」,
      // 分叉读前文要用它)。归档能让它从列表里消失,分叉照常能聊。
      return (await ask('thread/delete')) || (await ask('thread/archive'))
    },
    async mtimes(_cwd, ids) {
      const out = new Map<string, number>()
      for (let i = 0; i < ids.length; i += PAGE) {
        const chunk = ids.slice(i, i + PAGE)
        const r = await deps.engine().request<ThreadListResponse>('thread/list', { ...ALL_PROVIDERS, includedThreadIds: chunk, limit: chunk.length })
        for (const t of r.data) {
          note(t)
          out.set(t.id, t.updatedAt * 1000)
        }
      }
      return out
    },
    async recentIn(cwd, sinceMs) {
      return (await scan({ cwd }, (t) => t.updatedAt * 1000 >= sinceMs)).map(recentOf)
    },
    async recentEverywhere(sinceMs) {
      return (await scan({}, (t) => t.updatedAt * 1000 >= sinceMs)).map((t) => ({ ...recentOf(t), cwd: t.cwd }))
    },
    // 历史标签(这个标签还没有活会话):线程不用先 load,fork / turns/list 直接认盘上的(12-23 实测)。
    fork: (cwd, id, turnId, title, before): Promise<ForkResult> =>
      codexFork(deps.engine(), {
        threadId: id,
        turnId,
        cwd,
        ...(title ? { title } : {}),
        ...(before ? { before: true } : {}),
        onThread: (fid, fcwd, path) => index.set(fid, { cwd: fcwd, path })
      }),
    rewind: async (_cwd, _id, turnId, dryRun): Promise<RewindPreview> =>
      deps.checkpoints
        ? deps.checkpoints.rewind(turnId, dryRun)
        : { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: NO_REWIND_CHECKPOINTS }
  }
}

function rowOf(t: Thread): NodeSessionRow {
  const first = collapseUserCommand(t.preview.trim())
  const summary = (t.name ?? '').trim() || first.split('\n')[0]?.slice(0, 200) || ''
  return { sessionId: t.id, lastModified: t.updatedAt * 1000, ...(summary ? { summary } : {}), ...(first ? { firstPrompt: first } : {}) }
}

function recentOf(t: Thread): NodeRecentSession {
  return { sessionId: t.id, mtimeMs: t.updatedAt * 1000 }
}

/**
 * 持久化的条目 → 历史里的 TranscriptItem。除了用户那句,其余都当成 `item/completed` 喂给实时用的
 * 翻译器、再把它吐出来的事件折起来 —— 历史和实时的工具名 / argSummary / diff 卡同源,不会一边一个样。
 */
export function codexTranscriptOf(entries: readonly ThreadListEntry[], plans?: Pick<CodexPlans, 'of'>): TranscriptItem[] {
  const tr = createCodexTranslator({ runId: 'history' })
  const out: TranscriptItem[] = []
  const tools = new Map<string, Extract<TranscriptItem, { kind: 'tool' }>>()
  /** 已经挂过锚点的回合:一轮里插进去的话(turn/steer)和开这一轮的那句同一个 turnId,只给第一句。 */
  const anchored = new Set<string>()
  /** 在评审里(entered → exited 之间;被停掉的评审没有 exited,换了一轮也算出来了)。 */
  let reviewing = false
  let reviewTurn: string | null | undefined
  let turn: string | null = null
  /** 一轮的条目出完了:这一轮最后那版清单跟在后面。 */
  const flushPlan = (): void => {
    const todos = turn ? plans?.of(turn) : null
    if (todos?.length) out.push({ kind: 'todos', todos })
  }
  for (const e of entries) {
    if (e.turnId !== turn) {
      flushPlan()
      turn = e.turnId ?? null
    }
    const at = e.startedAtMs ?? undefined
    const stamp = at !== undefined ? { at } : {}
    const item = e.item as { type: string; content?: unknown; command?: unknown }
    if (item.type === 'enteredReviewMode') reviewing = true
    else if (item.type === 'exitedReviewMode' || (reviewTurn !== undefined && e.turnId !== reviewTurn)) reviewing = false
    if (item.type === 'enteredReviewMode') reviewTurn = e.turnId
    if (item.type === 'userMessage') {
      // 评审里的 userMessage 是 Codex 自己写的评审提示(12-23 实测),不是他说的话。
      if (reviewing) continue
      const parts = Array.isArray(item.content) ? (item.content as Array<{ type: string; text?: string; name?: string }>) : []
      const text = codexUserTextOf(parts)
      const images = parts.filter((p) => p.type === 'image' || p.type === 'localImage' || p.type === 'deferredImage').length
      if (!text && !images) continue
      // v2 子代理被面板停下时 Selena 插进父那一轮的那句(codex-subagents.ts):不是他说的话,历史里不画。
      if (!images && text.startsWith(CODEX_SUBAGENT_STOP_NOTICE_PREFIX)) continue
      // ↩ / ✎ 的锚点 = turnId(codex-fork.ts),和活会话的 rewindPoint 同一个值。
      const anchor = e.turnId && !anchored.has(e.turnId) ? e.turnId : undefined
      if (anchor) anchored.add(anchor)
      out.push({ kind: 'user', text, ...(images ? { images } : {}), ...(anchor ? { rewindUuid: anchor } : {}), ...stamp })
      continue
    }
    // 实时那条 Bash 不带 argSummary(命令在 detail 里),历史卡只有这一行可显示 —— 和 Claude 历史
    // (transcript-parse 的 summarizeArgs)同一个口径:压空白、截 80 字。
    const cmd = item.type === 'commandExecution' && typeof item.command === 'string' ? stripCodexWrappers(unwrapShellCommand(item.command) ?? item.command) : ''
    const cmdSummary = cmd.replace(/\s+/g, ' ').trim().slice(0, 80)
    for (const ev of tr.translate('item/completed', { item: e.item })) {
      if (ev.kind === 'assistant-text') out.push({ kind: 'assistant', text: ev.text, ...stamp })
      else if (ev.kind === 'thinking') out.push({ kind: 'thinking', text: ev.text, ...stamp })
      else if (ev.kind === 'tool' && ev.status === 'start') {
        const t: Extract<TranscriptItem, { kind: 'tool' }> = {
          kind: 'tool',
          toolUseId: ev.toolUseId,
          tool: ev.tool,
          ...(ev.argSummary || cmdSummary ? { argSummary: ev.argSummary || cmdSummary } : {}),
          ...(ev.change ? { change: ev.change } : {}),
          ...stamp
        }
        tools.set(ev.toolUseId, t)
        out.push(t)
      } else if (ev.kind === 'tool' && ev.status === 'done') {
        const t = tools.get(ev.toolUseId)
        if (!t) continue
        if (ev.output) t.output = ev.output
        if (ev.isError) t.isError = true
      }
    }
  }
  flushPlan()
  return out
}
