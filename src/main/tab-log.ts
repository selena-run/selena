// 主对话的**权威日志**,按 tabId 一文件 —— MAIN PROCESS ONLY.
//
// 和 `butler-log.ts` 同一个模式(方案见
// 设计文档 §5.2):main 同时是广播的作者,
// 日志和广播是同一次调用里发生的,接缝精确到序号,结构上不存在 `gap`。
//
// 秘书是单例、这里是「一个 tabId 一个桶」,多出两个秘书那边不存在的坑:
//
//  ① **tabId 不是安全的文件名。** 它来自 `selena-state.json`,而盘上的东西一律 UNTRUSTED
//     (旧版本、手工改过、写坏了)。一个 `../../..` 的 tabId 会让写盘写到 userData 外面去 ——
//     `safeId()` 替换 + 截断。截断/替换会让两个不同的 tabId 撞成同一个文件名,所以
//     `Persisted.tabId` 存**原文**,读回来 `!==` 请求的 tabId 就当这份日志不存在,不试图修复。
//
//  ② **tabId 会被重复发放。** 桌面新 tab 的 id 是 `tab-${tabSeq}`,而 `tabSeq` 从「还活着的」
//     tab 里推出来 —— 关掉 `tab-7`、重启、再新建,又是 `tab-7`,它会继承上一段对话的日志
//     文件。两道防御:`syncTabLogs()` 跟着 `store:save` 把「目录里有、`tabs[]` 里没有」的文件
//     删掉(GC);`openChat` 那边拿 `coldLen` 核对冷底稿长度,对不上就当这份日志作废
//     (见 phone-chat.ts)。(手机那种 `tab-r-<hex>` 是随机的,不受影响。)
//
//  ③ **盘上的行是写盘那一刻的算法切出来的。** `pushEvent` 按 `MAX_LINE` 给每行封顶,而封顶
//     发生在**写进这个文件之前** —— 多出来的字当场就没了,不在文件里。所以 `MAX_LINE` 哪天
//     调大,光改常量救不回已经落盘的那些行(2026-10-22 实测:一条 4000 字的回复在手机上被
//     齐刷刷切掉半张表,抬高上限之后那条仍然是断的)。`Persisted.maxLine` 记下写它时用的值,
//     读回来比当前小就把这份日志**整个作废、从冷底稿现折一份**(`reseed`)。
//
//     和 `line-log.ts` 里 `coerceTool` 那条"原文在就从原文现算 `diff`,不信盘上那两个字符串"
//     是同一个道理:**盘上的派生物只在生成它的算法没变过时才可信。**
//     秘书那半边(`butler-log.ts`)没有冷底稿 —— 它自己就是唯一真相源,折不出第二份,
//     所以那边的存量截断是真丢了,没在那儿加这道。

import { app } from 'electron'
import { join } from 'path'
import { readdirSync, unlinkSync } from 'fs'
import { linesFromLog, MAX_LINE, pushEvent, type Line } from '../shared/chat-lines'
import { BUTLER_RUN_ID } from '../shared/butler'
import { coerceLines } from './line-log'
import { loadState } from './store'
import { coldLog } from './tab-cold'
import { createWriter, readJson, type StoreWriter } from './store-file'
import { CH } from '../shared/api/channels'

/** 落盘格式的版本。形状真变了才 +1(纯追加字段不用)。 */
const LOG_VERSION = 1

/**
 * 一段对话最多留这么多行。
 *
 * §9 实测(2026-10-12):2000 行 ≈ 521KB ⇒ 写盘 4.7ms/次,250ms 去抖下约 2% 占空比。
 * 比秘书的 `MAX_LINES`(800)大,因为这份日志还要兜住往前翻那几页(§7),不只是首屏。
 */
export const LOG_MAX_LINES = 2000

interface Persisted {
  version: number
  /** ⚠️ 原文 tabId,不是文件名 —— 读回来要核对,见文件头坑①。 */
  tabId: string
  lines: Line[]
  /** 折进 `lines` 的最后一条广播序号。⚠️ 读回来清 0,理由同 butler-log.ts 的 `Persisted.seq`。 */
  seq: number
  /** 上一次 `store:save` 时这条 tab 的 `log.length`(冷底稿条数)。身份核对(坑②)+ 分页接缝
   *  (§7)都要它。 */
  coldLen: number
  /**
   * 写这份日志时 `chat-lines.ts` 的 `MAX_LINE` 是多少 —— 坑③的凭据,见文件头。
   *
   * ⚠️ 盘上**没有**这个字段(2026-10-23 之前写的全是)⇒ 读成 0 ⇒ 必定小于当前值 ⇒ 重建一次。
   *    这是故意的:那批日志里真的躺着被 4000 切掉的行。
   */
  maxLine: number
}

function logsDir(): string {
  return join(app.getPath('userData'), 'chat-logs')
}

/** 不安全字符一律替换,并截断长度 —— 理由见文件头坑①。 */
function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
}

function logPath(tabId: string): string {
  return join(logsDir(), `${safeId(tabId)}.json`)
}

/** `true` ⇒ 盘上这份是「这个 tabId 真实的日志」(坑①的核对通过)。 */
function tabIdMatches(raw: unknown, tabId: string): boolean {
  return !!raw && typeof raw === 'object' && (raw as Record<string, unknown>)['tabId'] === tabId
}

function coerce(tabId: string, raw: unknown): Persisted {
  if (!tabIdMatches(raw, tabId)) return { version: LOG_VERSION, tabId, lines: [], seq: 0, coldLen: 0, maxLine: MAX_LINE }
  const o = raw as Record<string, unknown>
  return {
    version: LOG_VERSION,
    tabId,
    lines: coerceLines(o['lines'], LOG_MAX_LINES),
    // seq 清 0 —— 跨进程没有意义(理由同 butler-log.ts)。
    seq: 0,
    coldLen: typeof o['coldLen'] === 'number' && Number.isFinite(o['coldLen']) ? Math.max(0, Math.floor(o['coldLen'])) : 0,
    // ⚠️ 读不到就是 0,不是 `MAX_LINE` —— 字段不存在恰恰说明它是老版本写的,必须触发重建(坑③)。
    maxLine: typeof o['maxLine'] === 'number' && Number.isFinite(o['maxLine']) ? Math.max(0, Math.floor(o['maxLine'])) : 0
  }
}

/**
 * 从冷底稿(tab-cold.ts 里这个 tab 的日志)现折一份全新的日志 —— 坑③的那条出路。
 *
 * 冷底稿留的是**原文**(渲染层的 `ChatItem[]`,没有任何按长度的封顶),所以这一折用的是
 * 当下的 `MAX_LINE`,被旧上限切掉的字回来了。
 *
 * 折不出来(这条 tab 已经不在 `tabs[]` 里)⇒ `null`,调用方原样留着盘上那份:
 * **残缺的历史也好过空的**。
 *
 * ⚠️ 代价:`coldLog` 在渲染层 store:load 之前是一次这个 tab 文件的同步读(最大的几 MB),
 *    之后命中内存。每个 tabId 最多摊到一次(之后 `cache` 接管)。
 */
function reseed(tabId: string): Persisted | null {
  let log: unknown[]
  try {
    if (!loadState().tabs.some((t) => t.id === tabId)) return null
    log = coldLog(tabId)
  } catch {
    return null // 读 state 失败就别连累日志 —— 下次 `load` 还会再试
  }
  return {
    version: LOG_VERSION,
    tabId,
    // ⚠️ 切的是**折完之后的行**,不是先切日志条目:`coldLen` 要记冷底稿的**全长**(下面那行),
    //    它和 `openChat` 的核对是按条数算的,按「只折了后 2000 行」去记就会把自己判作废。
    lines: linesFromLog(log).slice(-LOG_MAX_LINES),
    seq: 0,
    coldLen: log.length,
    maxLine: MAX_LINE
  }
}

const cache = new Map<string, Persisted>()
const writers = new Map<string, StoreWriter>()
/**
 * 这个进程里「确认手上这份是真日志」的 tabId —— 盘上有且 tabId 对得上,或者这个进程里已经
 * 写过至少一条广播。**纯内存记事本,不是正确性来源**,只是给 `tabLog()` 回答
 * "这条 tab 有没有日志可言",别和 `Persisted` 的字段混为一谈。
 *
 * 为什么不能只看 `lines.length > 0`:一个刚打开、只收到过 `busy` 事件的新对话,日志是
 * 「真实存在但恰好一行都还没折出来」—— 和"这个 tabId 压根没被这份机制碰过"必须分得开,
 * 否则前者会被误判成"没有日志",手机打开它时走 fallback 反而更贵。
 */
const confirmed = new Set<string>()

function load(tabId: string): Persisted {
  const hit = cache.get(tabId)
  if (hit) return hit
  let s = readJson(logPath(tabId), (raw) => {
    if (tabIdMatches(raw, tabId)) confirmed.add(tabId)
    return coerce(tabId, raw)
  })
  // 坑③:盘上这份是被更小的 `MAX_LINE` 切过的 ⇒ 从冷底稿现折一份。
  // 判据里的 `confirmed` 不能省 —— 没通过 tabId 核对的那份本来就是空壳(`coerce` 给的
  // `maxLine` 是当前值),它不该、也没什么可重建的。
  const fresh = confirmed.has(tabId) && s.maxLine < MAX_LINE ? reseed(tabId) : null
  if (fresh) s = fresh
  cache.set(tabId, s)
  // ⚠️ **必须排在 `cache.set` 之后**:writer 的 `getValue` 是惰性的(`() => load(tabId)`,
  //    250ms 后写盘那一刻才求值)。cache 先填好,它取到的才是重建后这份;而且期间进来的广播
  //    已经 `pushEvent` 到同一个对象上,会一并写出去 —— 不会丢。
  if (fresh) writerFor(tabId).schedule()
  return s
}

function writerFor(tabId: string): StoreWriter {
  let w = writers.get(tabId)
  if (!w) {
    // 紧凑 + 异步,理由同 tab-cold.ts 的 writerFor:单份能到 2MB 多,正在聊的那个每个去抖窗口写一次,
    // 同步写 + fsync 会堵主进程(输入事件都要经过它)。退出时 flushAllStores 仍是同步的。
    w = createWriter(() => logPath(tabId), () => load(tabId), { pretty: false, async: true })
    writers.set(tabId, w)
  }
  return w
}

/**
 * 吃一条广播 —— **由 `fanout.broadcast` 在 `noteButlerBroadcast` 紧后面调**(同一个挂点规矩:
 * `ring.push` 之后,`seq` 才是这条广播的真序号)。
 *
 * 只认主对话(`agent:event` + 真实的 tabId);秘书那半边已经有 `butler-log.ts` 管,放过。
 */
export function noteTabBroadcast(channel: string, payload: unknown, seq: number): void {
  if (channel !== CH.agent.event) return
  const ev = payload as Record<string, unknown> | null
  if (!ev || typeof ev !== 'object') return
  const tabId = ev['runId']
  if (typeof tabId !== 'string' || !tabId) return
  // ⚠️ 秘书那半边已经有人管(butler-log),放过 —— 它走的是同一个 `agent:event` 通道。
  if (tabId === BUTLER_RUN_ID) return

  const bucket = load(tabId)
  bucket.lines = pushEvent(bucket.lines, ev, LOG_MAX_LINES)
  bucket.seq = seq
  confirmed.add(tabId)

  // ⚠️ **delta 不安排落盘。** 一轮几百条 delta,每条都 schedule 等于把这个文件在一轮里
  //    写上百遍(去抖只合并同一个 250ms 窗口内的)。而 delta 折出来的东西**下一条非 delta
  //    事件一定会带上**(它改的是同一个 `live` 气泡,而 `assistant-text`/`result`/`busy` 紧跟
  //    在后面),所以跳过它们不会少存任何内容 —— 最坏情况是"最后半句话晚 250ms 上盘"。
  //    `busy` 这条**要留**:它是一轮收尾唯一可靠的信号。
  if (ev['kind'] === 'assistant-delta' || ev['kind'] === 'thinking-delta') return
  writerFor(tabId).schedule()
}

/**
 * 给一条**刚开出来**的 tab 垫上旧内容(手机上接回一段历史会话,见 phone-chat 的 `resumeSession`)。
 *
 * 垫在这里而不是等渲染层:没窗口时冷底稿要到下次开窗才有,而手机点开历史就要看见内容、往前翻得动。
 * `coldLen` 是 0 —— 这条 tab 还没有冷底稿,核对必过;渲染层认领、落盘之后 `syncTabLogs` 会补上真数。
 */
export function seedTabLog(tabId: string, lines: Line[]): void {
  const bucket = load(tabId)
  bucket.lines = lines.slice(-LOG_MAX_LINES)
  confirmed.add(tabId)
  writerFor(tabId).schedule()
}

export interface TabLog {
  lines: Line[]
  /** 这份 `lines` 折进了广播到哪个序号为止。 */
  seq: number
  /** 落盘那一刻冷底稿(tab-cold 里这个 tab 的日志)有几条 —— `openChat` 拿它核对这份日志是不是作废了。 */
  coldLen: number
}

/**
 * 手机要的那份。**不存在 / tabId 撞号 ⇒ `null`**,调用方(`phone-chat.ts`)走现有的 fallback
 * 那条路,不是在这儿补一个空壳 —— 空壳会被读成"这段对话确实没有历史",那是假话。
 */
export function tabLog(tabId: string): TabLog | null {
  // 这个进程里还没确认过 ⇒ **先去盘上看一眼**(`load` 读到 tabId 对得上的那份就记进
  // `confirmed`)。原来这里直接回 null:重启之后没有任何广播碰过它,于是盘上那份日志永远
  // 用不上 —— 没窗口时聊过的那几轮不在冷底稿里(冷底稿是关窗前落的盘),手机上
  // 打开只看得到旧的;手机新开、还没认领的那段冷底稿是空的,打开就是一片空白(2026-12-10)。
  // `seq` 读回来是 0 —— 正确:没有广播碰过它,环里就没有属于它的事件,0 之后的全是新的。
  // 盘上没有的那次 `load` 会留一个空桶在 `cache` 里(未确认,下次直接命中不再读盘)。
  if (!confirmed.has(tabId)) load(tabId)
  if (!confirmed.has(tabId)) return null
  const s = load(tabId)
  return { lines: s.lines, seq: s.seq, coldLen: s.coldLen }
}

/**
 * 跟着 `store-ipc.ts` 的 `noteStateSaved()` 跑一次 —— 这一刻 main 手上有完整的 tab 列表,
 * 冷底稿也刚收进内存。`coldLen(id)` 回那个 tab 冷底稿的条数(tab-cold.ts 的 `coldLog`),
 * 只对这个进程里加载过的桶问。
 * 两件事,都是坑②的防线:
 *
 *  ① **coldLen 快照**:只碰这个进程里已经真的加载过的桶 —— 冷底稿和这份日志由同一串广播
 *     驱动,一个 tabId 从没被 `noteTabBroadcast` 碰过,就说明它此刻没有真实日志可言,
 *     不必为了记一个数字现造一个空文件。
 *  ② **GC**:日志目录里有、但 `tabs[]` 里已经没有的文件删掉(现成先例:`pruneClosingTabs`,
 *     同一个形状),连带清掉内存里对应的 `cache`/`writers`/`confirmed` 条目(不清的话这几张
 *     表会无限涨)。
 *
 * ⚠️ **`pendingIds` 必须排除手机刚开出来、渲染层还没落盘的那批**(`phone-tabs.ts` 的
 *    `recentRemoteTab`/`pendingTabIds`)—— 它们是真的,只是还没写进 `tabs[]`,删了就是
 *    当场丢数据。调用方(`store-ipc.ts`)负责把这张表传进来。
 */
export function syncTabLogs(
  tabIds: readonly string[],
  coldLen: (tabId: string) => number,
  pendingIds: ReadonlySet<string>
): void {
  const keep = new Set<string>([...tabIds, ...pendingIds])

  for (const id of tabIds) {
    if (!confirmed.has(id)) continue
    const bucket = load(id)
    const n = coldLen(id)
    if (bucket.coldLen !== n) {
      bucket.coldLen = n
      writerFor(id).schedule()
    }
  }

  for (const id of [...cache.keys()]) {
    if (keep.has(id)) continue
    // 必须先作废写手再删文件:还没跑的 setTimeout、在途的异步写都会在文件删掉之后把它重新写出来
    // (`schedule()` 的 timer 不随 Map.delete 被取消)。
    writers.get(id)?.dispose()
    writers.delete(id)
    cache.delete(id)
    confirmed.delete(id)
  }

  let names: string[]
  try {
    names = readdirSync(logsDir())
  } catch {
    return // 目录还没建(这个 tab 从没写过日志),没什么可清的
  }
  const keepNames = new Set([...keep].map(safeId))
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    if (keepNames.has(name.slice(0, -'.json'.length))) continue
    try {
      unlinkSync(join(logsDir(), name))
    } catch {
      /* 删不掉就算了,下次 GC 再试 —— 不能让一次失败挡住别的 tab 被清理 */
    }
  }
}

/** 单测用 —— 生产里这是进程级单例。 */
export function __resetTabLogForTest(): void {
  for (const w of writers.values()) w.dispose()
  cache.clear()
  writers.clear()
  confirmed.clear()
}
