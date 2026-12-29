// 「冷底稿之后发生的主对话事件」—— 跨重启留着的那一份。MAIN PROCESS ONLY.
//
// 桌面上一条对话显示什么,来自两段:冷底稿(`tab-cold/` 里每 tab 一份,只有渲染层
// `store:save` 写得进去)+ 落盘之后的实时事件。窗口关着的时候后一段没有人接,开窗时靠
// `catchUpFor` 补。原来补的来源是事件环(`event-ring`),它只活在内存里 ——
//
//  · **重启之后整段没了。** 没窗口时在手机上聊的那几轮,手机上看得见(`tab-log.ts` 的权威日志
//    在盘上),桌面开窗只剩关窗前的旧内容;手机新开的那段对话在桌面上是一片空白
//    (2026-12-10)。上下文是接得上的(会话 id 落了地),缺的只是**显示**。
//  · **重启之后、开窗之前**这个进程里发生的也补不上:`catchUpFor` 要求「这个进程落过盘」
//    (`savedOnce`),否则它分不清水位线 0 是「什么都没错过」还是「错过了全部」,只好一条不补。
//
// 这份日志就是事件环里「水位线之后、主对话」那一段的**落盘版**:
//  · 只收 `agent:event` 且 `runId` 是真 tab 的(秘书那半边有 `butler-log.ts`,不归这儿)。
//  · `store:save`(`noteStateSaved`)一到就**清空** —— 那一刻冷底稿已经追上来了。所以它天然
//    只装「冷底稿还没有的那一段」,窗口开着时它一直是空的或几条。
//  · 上一个进程留下的那批(`carried`)读回来**没有序号**(序号跨进程没有意义),一律当作比这个
//    进程的任何事件都早;这个进程的(`fresh`)带序号,`upTo` 截得住 —— 和环那一版的接缝规矩
//    一样:窗口从建好那一刻起实时收得到,补了就是重复画(`applyEvent` 不幂等)。
//
// 为什么不从 tab-log 的行(`Line[]`)反推:那是手机的格式,折过、封过顶,还原不回 `ChatItem`;
// 也不从 CLI 的 jsonl 重建:没有通知/小结这些桌面自己的条目,远程 harness 的 jsonl 还在别的机器上。
// 原始事件喂同一个 `applyEvent`,桌面实时看见的和补回来的是同一个 reducer 算出来的。

import { app } from 'electron'
import { join } from 'path'
import { BUTLER_RUN_ID } from '../shared/butler'
import { CH } from '../shared/api/channels'
import { createWriter, readJson, type StoreWriter } from './store-file'

const JOURNAL_VERSION = 1

/**
 * 内存里最多留这么多条(含 delta)。超了丢最早的,并且记一笔 `truncated` —— 渲染层会把那条
 * 「有一小段没能补上」的提示挂出来:**少补要说出来**,以为看到了全部最坏。
 *
 * 2 万条 ≈ 一路流式几十轮的量;delta 是几个字一条,内存是几 MB 量级。
 */
export const JOURNAL_MAX = 20000

/**
 * 落盘那份最多这么多条。盘上**不存 delta**(见 `persistable`),剩下的是 user / tool /
 * assistant-text 这类一条一个结论的事件,5000 条够一整天没开窗。
 */
export const JOURNAL_DISK_MAX = 5000

interface Entry {
  /** 这个进程里的广播序号;**0 = 上一个进程留下的**(比这个进程的任何一条都早)。 */
  seq: number
  ev: Record<string, unknown>
}

interface Persisted {
  version: number
  /** 落盘时已经丢过东西(超了上限)—— 读回来照样要报 gap。 */
  truncated: boolean
  events: Array<Record<string, unknown>>
}

/**
 * delta 只是「同一句话的半截」。盘上那份是给**下一个进程**用的,而进程一死,流式那一路就不会
 * 再有下文 —— 定稿事件(`assistant-text` / `thinking`)本身带全文,`finalizeStream` 没有
 * 流式气泡可封时会直接另起一条(见 chat-log.ts),所以丢掉 delta 不丢字。留着它们的代价是
 * 每次写盘把几百条半句话全写一遍。
 *
 * 内存里**要留**:同一个进程里窗口在一轮流式的半路打开,补齐要把已经吐出来的那半句先画上,
 * 后面的 delta 才接得上(没有它,屏幕上那句话开头是缺的,要等定稿才整句跳出来)。
 */
function persistable(ev: Record<string, unknown>): boolean {
  return ev['kind'] !== 'assistant-delta' && ev['kind'] !== 'thinking-delta'
}

function journalPath(): string {
  return join(app.getPath('userData'), 'tab-journal.json')
}

/**
 * 上一个进程死的时候还在跑的那几路:它们的 `busy:true` 之后再也不会有 `busy:false` 了。
 * 原样重放的话,那条 tab 的转圈会一直转、工具卡一直「运行中」、思考节点一直亮着 —— 而后台
 * 早就什么都不做了。所以读回来的时候在末尾**替它补一条收工**(busy:false 会封掉流式气泡、
 * 把没收到 done 的工具卡标成结束,见 chat-log.ts 的 busy 分支)。
 *
 * 判据是「这一路最后一条 busy 是 true」—— 不是「出现过 busy:true」:正常收工的那几轮
 * 后面跟着 busy:false,再补一条也不会出错,但会白跑一遍 reducer,而且不是这里要表达的意思。
 */
function closeDeadRuns(events: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const lastBusy = new Map<string, boolean>()
  for (const ev of events) {
    if (ev['kind'] === 'busy' && typeof ev['runId'] === 'string') lastBusy.set(ev['runId'], ev['busy'] === true)
  }
  const tail: Array<Record<string, unknown>> = []
  for (const [runId, busy] of lastBusy) if (busy) tail.push({ kind: 'busy', runId, busy: false })
  return tail.length ? [...events, ...tail] : events
}

/** 盘上的东西一律 UNTRUSTED —— 形状不对的条目丢掉,不试图修复。 */
function isMainTabEvent(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const o = raw as Record<string, unknown>
  return typeof o['kind'] === 'string' && typeof o['runId'] === 'string' && o['runId'] !== '' && o['runId'] !== BUTLER_RUN_ID
}

function coerce(raw: unknown): { entries: Entry[]; truncated: boolean } {
  if (!raw || typeof raw !== 'object') return { entries: [], truncated: false }
  const o = raw as Record<string, unknown>
  const list = Array.isArray(o['events']) ? o['events'].filter(isMainTabEvent) : []
  const events = closeDeadRuns(list.slice(-JOURNAL_DISK_MAX))
  return { entries: events.map((ev) => ({ seq: 0, ev })), truncated: o['truncated'] === true || list.length > JOURNAL_DISK_MAX }
}

let entries: Entry[] | null = null
let truncated = false
let writer: StoreWriter | null = null
/**
 * 拿得到 userData 路径吗。拿不到(单测里桩掉的 electron 没有 `app`)就只在内存里记 ——
 * **不能抛**:这份是挂在 `broadcast` 里的,一抛就是所有窗口和手机都收不到这条广播。
 */
let diskOk = false

function load(): Entry[] {
  if (entries) return entries
  let path: string
  try {
    path = journalPath()
    diskOk = true
  } catch {
    diskOk = false
    entries = []
    return entries
  }
  const s = readJson(path, coerce)
  entries = s.entries
  truncated = s.truncated
  return entries
}

function snapshot(): Persisted {
  const keep = load().filter((e) => persistable(e.ev))
  return {
    version: JOURNAL_VERSION,
    truncated: truncated || keep.length > JOURNAL_DISK_MAX,
    events: keep.slice(-JOURNAL_DISK_MAX).map((e) => e.ev)
  }
}

function writerOf(): StoreWriter {
  // 不 pretty:这份没人手看,而一天没开窗能攒几千条。
  if (!writer) writer = createWriter(journalPath, snapshot, { pretty: false })
  return writer
}

/**
 * 吃一条广播 —— **由 `fanout.broadcast` 在 `ring.push` 之后调**(要的是这条的真序号)。
 * 只认主对话;秘书那半边、别的通道一律放过。
 */
export function noteJournalBroadcast(channel: string, payload: unknown, seq: number): void {
  if (channel !== CH.agent.event || !isMainTabEvent(payload)) return
  const list = load()
  list.push({ seq, ev: payload })
  if (list.length > JOURNAL_MAX) {
    list.splice(0, list.length - JOURNAL_MAX)
    truncated = true
  }
  // delta 不安排落盘(同 tab-log.ts 的理由:下一条非 delta 事件一定会跟上,而盘上本来也不存它)。
  if (diskOk && persistable(payload)) writerOf().schedule()
}

/**
 * 渲染层落盘了 —— 冷底稿追上了此刻为止的每一条,这份日志清空。
 * 由 `fanout.noteStateSaved` 调(同一个时机记水位线,两边的接缝是同一刻)。
 */
export function clearJournal(): void {
  const wasEmpty = load().length === 0 && !truncated
  entries = []
  truncated = false
  // 窗口开着的时候每次 store:save 都会走到这儿,而那时它几乎总是空的 —— 空的就别再写一遍盘。
  if (diskOk && !wasEmpty) writerOf().schedule()
}

/**
 * 一个窗口要补的那一段:上一个进程留下的全部 + 这个进程里 `seq <= upTo` 的(再往后的它实时
 * 收过了)。`gap` = 超过上限丢过东西。
 */
export function journalUpTo(upTo: number): { events: Array<Record<string, unknown>>; gap: boolean } {
  const list = load()
  return { events: list.filter((e) => e.seq <= upTo).map((e) => e.ev), gap: truncated }
}

/** 单测用 —— 生产里这是进程级单例。`flush` 先把待写的刷掉(模拟退出前的 flushAllStores)。 */
export function __resetTabJournalForTest(opts: { flush?: boolean } = {}): void {
  if (opts.flush) writer?.flush()
  entries = null
  truncated = false
  writer = null
  diskOk = false
}
