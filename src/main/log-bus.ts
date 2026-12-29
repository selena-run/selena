// ─────────────────────────────────────────────────────────────────────────────
// 运行日志总线 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 主进程写进终端的每一行,同时收进一条**有结构、可筛选、能留痕**的流:内存里一个环
// (界面增量拉取用)+ 盘上一份 JSONL(重启后还查得到、打包版里也有)。
// 形状与筛选判据在 [shared/logs.ts],那边是纯函数。
//
// ## 三条刻意的选择
//
// ① **接管 `console.*`,而不是让 59 处调用点改用新 API。**
//    改写调用点是一次全仓改动,而它买到的东西(结构化)在这里靠解析 `[类别]` 前缀就已经
//    拿到了 —— 那套前缀约定本来就在,是自发长出来的。接管的另一半收益更实在:**以后新写的
//    每一行 console 自动进来**,不需要谁记得用哪个 logger。
//
// ② **永远先把原样那一行打回终端。** 这里不是"改道",是"分流"。`npm run dev` 的终端一个
//    字都不会少 —— 那是他最熟的那块屏,把它换掉才是净损失。
//
// ③ **落盘走 `appendBounded`,不自己写 fs。** 日志器必须没有能力搞垮磁盘(2026-07-27 崩溃
//    日志写出 25 GB 那次的教训,见 logfile.ts 文件头)。这里的量比 crash.log 大得多但每条更短,
//    所以上限取 4 MB(≈ 数万行,滚一代后总占用 8 MB)。
//
// ## ⚠️ 一条硬性质:这个文件里的任何一行都不许调 console
//
// 它接管了 console —— 在记录路径上再调一次 console 就是自喂,而自喂正是 P0-1 那 25 GB 的形状。
// 落盘失败、格式化失败一律静默吞掉(`appendBounded` 本来就永不抛)。`recording` 那道闸是纵深:
// 万一将来有人在下游(比如 fanout)不小心加了一行 console,它保证不会转成无穷递归。

import { rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'node:os'
import { app } from 'electron'
import { appendBounded, tailLines } from './logfile'
import { UNCAT, coerceEntry, formatArgs, parsePrefix, type LogEntry, type LogLevel } from '../shared/logs'

/** 落盘上限。超了滚一代(只留 .1)。 */
const LOG_MAX_BYTES = 4 * 1024 * 1024

/**
 * 内存环的容量。**只服务"增量拉取"**(设置页开着时每秒问一次「比 seq N 新的有哪些」),
 * 历史一律回盘上读 —— 所以这个数只要覆盖得住"界面轮询间隔内可能产生多少行"就够。
 */
const RING_CAP = 3000

/** 一次最多回多少条。界面再多也读不过来,而 IPC 一次搬几万条会让主进程卡一下。 */
const MAX_LIMIT = 5000
const DEFAULT_LIMIT = 1000

type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug'

/** console 方法名 → 级别。`log` 与 `info` 同档 —— 仓里两者混用,分开筛没有意义。 */
const METHOD_LEVEL: Record<ConsoleMethod, LogLevel> = {
  error: 'error',
  warn: 'warn',
  log: 'info',
  info: 'info',
  debug: 'debug'
}

let ring: LogEntry[] = []
let seq = 0
let installed = false
/**
 * 本次运行开始时的序号与时刻 —— 「只看这次启动」那一档的判据。
 *
 * ⚠️ 用**序号**而不是时刻来切。时刻看着更直观,但它是可以往回跳的(改系统时区、NTP 校时、
 * 睡眠唤醒),而序号是这条流自己的单调计数器 —— 切一刀下去，「这次启动之后」永远是精确的。
 * `bootAt` 只用来在界面上写一句「本次启动 10:04」,不参与筛选。
 */
let bootSeq = 0
let bootAt = 0
/** 接管前的原方法 —— 生产里只用来"先打回终端",单测里用来还原(否则装第二次会套娃)。 */
const originals = new Map<ConsoleMethod, (...args: unknown[]) => void>()
/** 重入闸 —— 见文件头那条 ⚠️。 */
let recording = false

export function logsFilePath(): string {
  try {
    return join(app.getPath('userData'), 'logs.jsonl')
  } catch {
    // app ready 之前(或 userData 不可用)—— 退到系统临时目录,同 crash-log 的做法。
    return join(tmpdir(), 'selena-logs.jsonl')
  }
}

/**
 * 序号从盘上最后一条**接着数**,不从 0 重来。
 *
 * 为什么要紧:界面拿 `seq` 做增量拉取。重启后如果从 1 重新数,而界面手上那个游标是上一次
 * 运行留下的 8000,那么新进程产生的每一行都 `seq <= 8000` —— 界面会把它们全部当成"已经见过"
 * 而丢掉,表现是「日志页停在重启那一刻,之后一个字都不出来」。这正是 butler-log 里
 * `Persisted.seq` 那条 ⚠️ 记的同一个坑,只是方向相反(那边是必须清 0,因为那个数是环的
 * 进程内计数器;这边是必须续上,因为这个数就存在盘上)。
 */
function seedSeq(): void {
  const last = tailLines(logsFilePath(), 1)[0]
  if (!last) return
  try {
    const e = coerceEntry(JSON.parse(last))
    if (e) seq = e.seq
  } catch {
    /* 坏行就当没有 —— 从 0 数最坏是这次运行的旧游标不匹配,不是错误 */
  }
}

/** 记一条。**永不抛**,且不调 console。 */
function record(level: LogLevel, raw: string): void {
  if (recording) return
  recording = true
  try {
    const { cat, sub, text } = parsePrefix(raw)
    const entry: LogEntry = { seq: ++seq, ts: Date.now(), level, cat, ...(sub ? { sub } : {}), text }
    ring.push(entry)
    if (ring.length > RING_CAP) ring.splice(0, ring.length - RING_CAP)
    appendBounded(logsFilePath(), `${JSON.stringify(entry)}\n`, { maxBytes: LOG_MAX_BYTES })
  } catch {
    /* 记日志失败绝不能变成一次新的异常 */
  } finally {
    recording = false
  }
}

/**
 * 主进程之外的来源往这条流里塞一条 —— 渲染层的 console、崩溃兜底。
 *
 * `fallbackCat` 只在正文**自己没带** `[类别]` 前缀时生效:渲染层里那些 `console.log('[remote] …')`
 * 该照样归到「手机远程」,而不是因为"它来自渲染进程"就被一律打成「界面」。
 */
export function noteExternalLog(level: LogLevel, raw: string, fallbackCat: string): void {
  const p = parsePrefix(raw)
  record(level, p.cat === UNCAT ? `[${fallbackCat}] ${p.text}` : raw)
}

/**
 * 接管 console。**在任何可能打日志的东西之前调一次**(index.ts 里紧跟 installCrashHandlers)。
 *
 * 原方法被保留并**先**调用 —— 终端输出一个字不少。
 */
export function installLogBus(): void {
  if (installed) return
  installed = true
  seedSeq()
  // 切一刀:之后产生的每一条 `seq > bootSeq`,就是「本次启动」。
  bootSeq = seq
  bootAt = Date.now()
  const c = console as unknown as Record<ConsoleMethod, (...args: unknown[]) => void>
  for (const m of Object.keys(METHOD_LEVEL) as ConsoleMethod[]) {
    const original = c[m].bind(console)
    originals.set(m, original)
    c[m] = (...args: unknown[]): void => {
      original(...args)
      record(METHOD_LEVEL[m], formatArgs(args))
    }
  }
}

export interface LogPage {
  entries: LogEntry[]
  /** 当前最新序号 —— 界面拿它当下一次的游标(即便这次一条都没有)。 */
  latest: number
  /**
   * 这一页是不是被 `limit` 截掉了头。界面要把这句话说出来:「只显示最近 N 条」和
   * 「一共就这么多」长得一模一样,而把后者读成前者是这里唯一会骗人的地方。
   */
  truncated: boolean
  /** 本次运行的起点序号:`seq > bootSeq` 就是这次启动之后的。 */
  bootSeq: number
  /** 本次运行的起点时刻(epoch ms)。只用来在界面上写一句「本次启动 10:04」。 */
  bootAt: number
}

/** 盘上那份的尾巴 → 条目(认不出的行整行扔掉)。 */
function readFromDisk(limit: number): LogEntry[] {
  const lines = tailLines(logsFilePath(), limit + 1)
  const out: LogEntry[] = []
  for (const l of lines) {
    try {
      const e = coerceEntry(JSON.parse(l))
      if (e) out.push(e)
    } catch {
      /* 坏行跳过 */
    }
  }
  return out
}

/**
 * 取一页。
 *  · `scope: 'boot'`(**界面默认**)= 只要本次启动之后的 —— 等价于 `since: bootSeq`;
 *  · 给了 `since` = 增量跟随 → 走内存环;环里够不到那个游标(被挤掉了)就退回盘上读;
 *  · 都不给(或 `scope: 'all'`)= **回盘上读**,含上一次运行留下的。
 *
 * `scope` 与 `since` 同时给时以 `since` 为准 —— 跟随轮询走的就是 `since`,它不该被
 * 界面上那个范围选择器影响(范围是**首屏拉哪一段**的事,不是"之后还要不要收新的")。
 */
export function listLogs(opts: { since?: number; limit?: number; scope?: 'boot' | 'all' } = {}): LogPage {
  const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIMIT, MAX_LIMIT))
  const latest = seq
  const base = { latest, bootSeq, bootAt }
  const since = typeof opts.since === 'number' && Number.isFinite(opts.since) ? opts.since : opts.scope === 'boot' ? bootSeq : undefined
  if (since !== undefined) {
    const oldest = ring[0]?.seq
    if (ring.length > 0 && oldest !== undefined && oldest <= since + 1) {
      const fresh = ring.filter((e) => e.seq > since)
      return { ...base, entries: fresh.slice(-limit), truncated: fresh.length > limit }
    }
    if (ring.length === 0 && since >= latest) return { ...base, entries: [], truncated: false }
    // 够不到游标 ⇒ 中间那段已经被挤出环了,回盘上把它捞回来(而不是假装没发生过)。
    const disk = readFromDisk(limit + 1).filter((e) => e.seq > since)
    return { ...base, entries: disk.slice(-limit), truncated: disk.length > limit }
  }
  const disk = readFromDisk(limit + 1)
  return { ...base, entries: disk.slice(-limit), truncated: disk.length > limit }
}

/**
 * 清空。盘上那份连同滚存的 `.1` 一起删,内存环清掉。
 *
 * ⚠️ **序号不重置** —— 界面手上可能还攥着一个旧游标,而重置会让它把之后的新行当成旧行丢掉
 * (同 `seedSeq` 上那条注释里的坑)。清掉的是内容,不是计数器。
 */
export function clearLogs(): { ok: boolean } {
  ring = []
  try {
    // 用删除而不是 truncate:滚存的 .1 也得跟着走,否则"清空"之后一刷新又冒出一半来。
    const p = logsFilePath()
    rmSync(p, { force: true })
    rmSync(`${p}.1`, { force: true })
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

/**
 * 单测用 —— 生产里这是进程级单例。
 *
 * **必须把 console 还原**:接管是"包一层",不还原就装第二次,那一层会套在上一层外面,
 * 于是同一句话记两遍。这不只是测试卫生 —— 它同时是 `installed` 那道闸的实际语义说明。
 */
export function __resetLogBusForTest(): void {
  const c = console as unknown as Record<ConsoleMethod, (...args: unknown[]) => void>
  for (const [m, fn] of originals) c[m] = fn
  originals.clear()
  ring = []
  seq = 0
  bootSeq = 0
  bootAt = 0
  installed = false
  recording = false
}
