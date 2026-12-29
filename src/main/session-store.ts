// ─────────────────────────────────────────────────────────────────────────────
// 本机会话记录**归哪个引擎**管 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// session-repo.ts 回答的是「在哪台**机器**上读」(按 cwd 前缀分本机 / 远程)。这个文件回答同一台
// 机器上的另一半:「是哪个**引擎**写的」。原来不需要问 —— 本机只跑 Claude Code,本机的会话
// 一律是 `~/.claude/projects/<slug>/<id>.jsonl`。接 Codex / Cursor 之后(设计文档 §3.2 C / §4.4),同一个项目目录下可以同时有三种
// 引擎的会话,各存各的格式、各在各的地方。不分的话,历史侧栏、续接、分叉、记忆、手机端读到的
// 全是 Claude 那一份,Codex 的会话**静默消失** —— 和 B4.5 修过的「远程项目历史是空的」是同一种
// 病,只是换了一根轴。
//
// ── 为什么是「谁认领归谁,没人认领归 Claude」 ─────────────────────────────────────
// 每段会话归谁,最直接的办法是让调用方把 runtime 传进来。但 session-repo 顶注已经说过:四个
// 调用点里有三个(标题轮询、手机下拉、episodic)手上**只有 cwd + sessionId**。所以由各家
// store 自己回答「这个 id 是不是我的」(`owns`,查它自己的索引,同步、便宜),都不认就落到
// Claude。好处:
//   · 只有 Claude 一家时(今天),一行判断都不多做 —— 行为和抽出这一层之前**逐字节等价**;
//   · Claude 的「认不认」本来就是去盘上找文件,让它当兜底而不是第一个问,不用为了别家的会话
//     先去 `~/.claude` 里白扫一遍。
//
// ⚠️ **这里只放契约和登记表,不 import 任何具体引擎。** Claude 那一份实现留在 session-repo.ts
//    (它的惰性 import —— SDK、./transcript、./agent —— 都在那儿,搬过来就是一个加载期的环),
//    别的引擎的 store 由它们自己的 driver 模块在启动时 `registerLocalSessionStore` 进来。

import type { ForkResult, RewindPreview, TranscriptItem } from '../shared/agent'
import type { HarnessRuntime } from '../shared/harness'
import type { NodeRecentSession, NodeSessionRow } from './harness-fs'

/** 同步或异步都行 —— Claude 那份有好几条是同步的 readdir/stat,别逼它们包一层 Promise。 */
type MaybeAsync<T> = T | Promise<T>

/**
 * 一种引擎在**这台机器上**的会话记录。每个方法的语义和 session-repo.ts 里同名入口的本机那一支
 * 逐条相同(三态、「不存在」和「空」的区别,都照那边的文档)—— 这里只是把它们收成一个对象。
 */
export interface LocalSessionStore {
  readonly runtime: HarnessRuntime
  /**
   * 这段会话归不归我。**必须同步、必须便宜**:每一次按 id 寻址的读写都要先把所有非 Claude 的
   * store 问一遍。查自己的内存索引,别去摸盘,更别去摸别家的存储。
   */
  owns(cwd: string, sessionId: string): boolean
  /** 记录文件在这台机器上的绝对路径(`@` 引用会话时给模型自己去读)。给不出就回 null。 */
  pathOf(cwd: string, sessionId: string): string | null
  /** 这段会话开在哪个目录(不收 cwd 的那几家自己记着)。不知道 → null;缺席 = 这家的 `owns` 本来就看 cwd。 */
  cwdOf?(sessionId: string): string | null
  /** 这个项目的会话,新的在前,最多 `limit` 条。 */
  list(cwd: string, limit: number): Promise<NodeSessionRow[]>
  info(cwd: string, sessionId: string): Promise<NodeSessionRow | null>
  count(cwd: string): MaybeAsync<number>
  /** `null` = 没有这段记录;`[]` = 有记录但没有可读内容。 */
  transcript(cwd: string, sessionId: string, opts: { withImages?: boolean }): Promise<TranscriptItem[] | null>
  remove(cwd: string, sessionId: string): MaybeAsync<boolean>
  mtimes(cwd: string, ids: readonly string[]): MaybeAsync<Map<string, number>>
  /** 这个项目下 `sinceMs` 之后动过的。 */
  recentIn(cwd: string, sinceMs: number): MaybeAsync<NodeRecentSession[]>
  /**
   * 这台机器上**所有目录**里 `sinceMs` 之后动过的(episodic、秘书日扫的候选集)。
   * `cwd` 给不出时填空串 —— 那时 `transcript` 必须能只凭 id 找到它(Claude 那份就是这样)。
   */
  recentEverywhere(sinceMs: number): MaybeAsync<Array<NodeRecentSession & { cwd: string }>>
  /** 分叉一段没在跑的会话。引擎不支持就回 `{ ok:false, error }`,别抛。 */
  fork(cwd: string, sessionId: string, upToMessageId: string, title?: string, before?: boolean): Promise<ForkResult>
  /** 回退一段没在跑的会话的项目文件。`dryRun` 照 session-repo 那条纪律:调用方必须明给。 */
  rewind(cwd: string, sessionId: string, userMessageId: string, dryRun: boolean): Promise<RewindPreview>
}

/** 除 Claude 之外登记进来的那几家。Claude 不在这张表里 —— 它是兜底,由 session-repo 自己持有。 */
const extras: LocalSessionStore[] = []

/**
 * 登记一家本机会话存储。同一个 runtime 再登记一次 = 换掉旧的(driver 模块热重载 / 测试重置)。
 * 返回撤销函数。
 */
export function registerLocalSessionStore(store: LocalSessionStore): () => void {
  if (store.runtime === 'claude-code') throw new Error('Claude Code 的会话存储是兜底,不走登记表')
  const i = extras.findIndex((s) => s.runtime === store.runtime)
  if (i >= 0) extras.splice(i, 1, store)
  else extras.push(store)
  return () => {
    const j = extras.indexOf(store)
    if (j >= 0) extras.splice(j, 1)
  }
}

/** 认领这段会话的那一家(非 Claude)。没人认领 ⇒ undefined,调用方落到 Claude。 */
export function extraStoreOwning(cwd: string, sessionId: string): LocalSessionStore | undefined {
  for (const s of extras) if (s.owns(cwd, sessionId)) return s
  return undefined
}

/** 登记过的非 Claude 存储(按登记顺序)。今天恒为空。 */
export function extraStores(): readonly LocalSessionStore[] {
  return extras
}

/**
 * 撤销一次回退。逐家拿凭据去问,不看会话归谁:回退之后标签可能换过引擎,会话早是别家的了。
 * Claude 不问 —— 它不发这种凭据。
 */
export async function undoRewindIn(cwd: string, sessionId: string, token: string, dryRun: boolean): Promise<RewindPreview> {
  let gone: RewindPreview | null = null
  for (const s of extras) {
    const r = await s.rewind(cwd, sessionId, token, dryRun)
    if (!r.undoGone) return r
    gone ??= r
  }
  // 一家都没登记(刚启动还没轮到、引擎在设置里删了):凭据没作废,别收走按钮。
  return gone ?? { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '记着回退前样子的那个引擎现在没在用(刚启动,或者在设置里删掉了),撤销不了。等它回来再点一次。' }
}

/** 仅测试:清空登记表。 */
export function __resetLocalSessionStoresForTest(): void {
  extras.length = 0
}

// ── 几家合起来 ───────────────────────────────────────────────────────────────
// 本机(session-repo.ts)和执行节点(harness/node/claude-store.ts)都是「Claude 打头 + 登记过的别家」,合法一样。
//
// Claude 那份读不到照抛。别家读不到(codex 没装好、版本太旧)只跳过它、交给 `onSkip` 说一声 —— 不能因为 Codex
// 起不来,连 Claude 的历史也读不到。段数除外:少一截的数看着和真的一样,宁可整个不给。

/** 跳过了哪一家、为什么。 */
export type OnStoreSkip = (runtime: HarnessRuntime, err: unknown) => void

const warnSkip: OnStoreSkip = (runtime, err) =>
  console.warn(`[session-store] ${runtime} 的会话记录没读到:${err instanceof Error ? err.message : String(err)}`)

/** 别家最多等多久。它们要起一个进程来问,卡住的话 Claude 的历史也跟着一起不出来。 */
const EXTRA_WAIT_MS = 8_000

function soon<T>(work: MaybeAsync<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`等了 ${EXTRA_WAIT_MS / 1000} 秒还没有回应`)), EXTRA_WAIT_MS)
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

async function fromEach<T>(claude: LocalSessionStore, ask: (s: LocalSessionStore) => MaybeAsync<T[]>, onSkip: OnStoreSkip): Promise<T[]> {
  const parts = await Promise.all(
    [claude, ...extras].map(async (s) => {
      try {
        return s === claude ? await ask(s) : await soon(ask(s))
      } catch (err) {
        if (s === claude) throw err
        onSkip(s.runtime, err)
        return []
      }
    })
  )
  return parts.flat()
}

/** 各取 `limit` 条再合:每家自己是新的在前,合完按时间重排、截到 `limit`。 */
export async function mergedList(claude: LocalSessionStore, cwd: string, limit: number, onSkip = warnSkip): Promise<NodeSessionRow[]> {
  const rows = await fromEach(claude, (s) => s.list(cwd, limit), onSkip)
  return extras.length === 0 ? rows : rows.sort((a, b) => b.lastModified - a.lastModified).slice(0, limit)
}

export async function mergedCount(claude: LocalSessionStore, cwd: string): Promise<number> {
  const counts = await Promise.all([claude, ...extras].map((s) => s.count(cwd)))
  return counts.reduce((a, b) => a + b, 0)
}

/** 按归属分批:每家只问它自己的那几个 id。 */
export async function mergedMtimes(claude: LocalSessionStore, cwd: string, ids: readonly string[], onSkip = warnSkip): Promise<Map<string, number>> {
  const groups = new Map<LocalSessionStore, string[]>()
  for (const id of ids) {
    const s = extraStoreOwning(cwd, id) ?? claude
    groups.set(s, [...(groups.get(s) ?? []), id])
  }
  return new Map(await fromEach(claude, async (s) => (groups.has(s) ? [...(await s.mtimes(cwd, groups.get(s) ?? []))] : []), onSkip))
}

/** 新的在前。 */
export async function mergedRecentIn(claude: LocalSessionStore, cwd: string, sinceMs: number, onSkip = warnSkip): Promise<NodeRecentSession[]> {
  const rows = await fromEach(claude, (s) => s.recentIn(cwd, sinceMs), onSkip)
  return extras.length === 0 ? rows : rows.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** 不排序(调用方还要和远程那批合)。 */
export function mergedRecentEverywhere(claude: LocalSessionStore, sinceMs: number, onSkip = warnSkip): Promise<Array<NodeRecentSession & { cwd: string }>> {
  return fromEach(claude, (s) => s.recentEverywhere(sinceMs), onSkip)
}
