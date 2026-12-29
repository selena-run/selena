// 每个 tab 的聊天记录(冷底稿),按 tabId 一文件 —— MAIN PROCESS ONLY.
//
// 由来(2026-12-15):`tabs[].log` 原来住在 selena-state.json 里,他机器上那份文件 20.7MB,其中
// 15.4MB 是 71 个 tab 的日志。持久化签名里有 activeId,于是每切一次 tab / 项目都整份
// store:save —— 结构化克隆过 IPC、主进程 stringify + 写盘 + fsync,主线程堵 90–163ms。
// 拆出来之后 selena-state.json 只放设置和 tab 元数据,每次保存只写**变了的那几个** tab 文件。
//
// 旧格式(内联 log)由一次性脚本 `scripts/migrate-state-split.mjs` 迁移,**这里不认旧格式**:
// 主进程发现盘上还有内联 log 就拒绝启动(store.ts 的 stateHasInlineLogs + index.ts),不会去读
// 它、更不会拿一份没有日志的 state 把它盖掉。
//
// ── 和 tab-log.ts 的关系 ──────────────────────────────────────────────────────
// tab-log.ts(`chat-logs/`)存的是**派生物**:主进程按广播折出来的 `Line[]`,给手机用,
// 可以随时从这里的原文重折(它的 reseed)。这里存的是**原文**:渲染层自己的 ChatItem[],
// 唯一的写入者是渲染层的 store:save。两份目录、两种格式,刻意不合并。
//
// ── 和 tab-log.ts 同样的两个坑 ─────────────────────────────────────────────────
//  ① **tabId 不是安全的文件名**(它来自盘上/渲染层,UNTRUSTED)。文件名 = `safeId` 截 40 +
//     原文 sha1 的前 10 位:替换/截断会让两个 id 撞成同一个前缀,哈希把它们分开。文件里存
//     **原文** tabId,读回来对不上就当不存在。⚠️ 命名规则和迁移脚本里那份必须逐字一致
//     (闸在 tab-cold.test.ts:同一批怪 id 两边算出来的文件名全等)。
//  ② **tabId 会被重复发放**(`tab-${tabSeq}`,关掉再开又是同一个号)。关掉的 tab 必须把文件
//     删掉,否则新开的同号 tab 会继承上一段对话。GC 跑在 selena-state.json **写成功之后**
//     (store.ts 的 onStateWritten):盘上的 state 已经不再列这个 tab,才删它的日志 —— 反过来
//     先删日志、state 还没落盘就崩了的话,重启会看见一个日志是空的旧 tab。

import { app } from 'electron'
import { createHash } from 'crypto'
import { readdirSync, unlinkSync } from 'fs'
import { promises as fsp } from 'fs'
import { join } from 'path'
import { createWriter, readJson, type StoreWriter } from './store-file'
import type { ColdLog, TabLogDelta } from '../shared/store'

/** 盘上格式的版本。形状真变了才 +1。 */
export const COLD_VERSION = 1

/** userData 下的目录名。⚠️ 迁移脚本里有一份同名常量。 */
export const COLD_DIR = 'tab-cold'

interface ColdFile {
  v: number
  /** ⚠️ 原文 tabId,不是文件名 —— 读回来要核对(坑①)。 */
  tabId: string
  log: ColdLog
}

function coldDir(): string {
  return join(app.getPath('userData'), COLD_DIR)
}

/**
 * tabId → 文件名(坑①)。纯函数,导出给测试和迁移脚本对拍。
 *
 * 为什么 40 + 10 而不是 tab-log 那样的 64:那边撞号的后果是"日志作废、重折一份",这边是原文,
 * 两个活着的 tab 撞到同一个文件就是一个盖掉另一个。哈希段让撞号只剩 sha1 前 40bit 碰撞这一种。
 */
export function coldFileName(tabId: string): string {
  const safe = tabId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)
  const h = createHash('sha1').update(tabId, 'utf8').digest('hex').slice(0, 10)
  return `${safe}.${h}.json`
}

function coldPath(tabId: string): string {
  return join(coldDir(), coldFileName(tabId))
}

/** 盘上的一份解析结果 → 这个 tab 的日志;tabId 对不上 / 形状不对 ⇒ `null`(当不存在)。 */
function parseCold(raw: unknown, tabId: string): ColdLog | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o['tabId'] !== tabId) return null
  return Array.isArray(o['log']) ? (o['log'] as ColdLog) : null
}

/**
 * 内存里的当前值。**一旦这个进程里有过,它就是真相** —— 唯一的写入者是 store:save,读盘只在
 * 第一次碰到某个 id 时发生一次。
 */
const cache = new Map<string, ColdLog>()
const writers = new Map<string, StoreWriter>()

function writerFor(tabId: string): StoreWriter {
  let w = writers.get(tabId)
  if (!w) {
    // 紧凑 JSON:单个 tab 可以上 MB,没人手翻,缩进白占 15%。
    // 异步写(2026-12-15 在他 mac 上实测,e2e/labs/_cold-write-bench.mjs):最大那个 tab 5.9MB,
    // 同步 stringify+写+fsync p95 28ms,其中写+fsync 21ms —— 正在聊的就是它的话,每个 250ms 去抖
    // 窗口主线程都要堵这么久。异步档把写+fsync 挪进线程池,主线程只剩 stringify(p95 11ms)。
    // 第 10 大的(400KB)同步也要 6ms,所以不按大小分档,一律异步。退出时 flushAllStores 仍是同步的。
    w = createWriter(
      () => coldPath(tabId),
      (): ColdFile => ({ v: COLD_VERSION, tabId, log: cache.get(tabId) ?? [] }),
      { pretty: false, async: true }
    )
    writers.set(tabId, w)
  }
  return w
}

/**
 * 某个 tab 的日志。缓存里没有就**同步**读一次盘(之后缓存接管);盘上没有 / 对不上 ⇒ `[]`。
 *
 * 同步读的代价:最大的 tab 在他机器上是几 MB,一次几十毫秒。会走到这一支的只有"渲染层还没
 * store:load 过"的窗口期(手机抢在窗口之前来要),之后 `loadAllColdLogs` 已经全量填好缓存。
 */
export function coldLog(tabId: string): ColdLog {
  const hit = cache.get(tabId)
  if (hit) return hit
  const log = readJson(coldPath(tabId), (raw) => parseCold(raw, tabId)) ?? []
  cache.set(tabId, log)
  return log
}

/**
 * 启动时一次性把这些 tab 的日志全读进来(store:load 用)。读盘走线程池、并行;`JSON.parse` 仍在
 * 主线程,但总量和原来解析那份 20MB 的 selena-state.json 是同一笔,不是新增。
 *
 * 已经在缓存里的不再读(手机可能抢先 `coldLog` 过,或者这是窗口重建后的第二次 load)——
 * 缓存里那份只会更新,不会更旧。
 */
export async function loadAllColdLogs(tabIds: readonly string[]): Promise<Map<string, ColdLog>> {
  const out = new Map<string, ColdLog>()
  await Promise.all(
    tabIds.map(async (id) => {
      if (cache.has(id)) return
      let log: ColdLog = []
      try {
        log = parseCold(JSON.parse(await fsp.readFile(coldPath(id), 'utf8')), id) ?? []
      } catch {
        /* 没有这个文件(新 tab / 空 tab)或坏了 —— 当空日志。坏文件的留痕交给同步那条路(readJson) */
      }
      // await 期间别人(store:save)可能已经写进了更新的一版 —— 不能拿盘上的旧的盖回去。
      if (!cache.has(id)) cache.set(id, log)
    })
  )
  for (const id of tabIds) out.set(id, cache.get(id) ?? [])
  return out
}

/**
 * store:save 带来的那几条变了的日志。**只认 `liveIds` 里有的 id**:渲染层是 UNTRUSTED 的,
 * 一条不在 tabs[] 里的日志写下去,下一次 GC 才会把它删掉,中间这段它就是一个孤儿文件。
 * 非数组的 log 当作没带(不覆盖手里那份)。
 */
export function putColdLogs(deltas: unknown, liveIds: ReadonlySet<string>): void {
  if (!Array.isArray(deltas)) return
  for (const d of deltas) {
    if (!d || typeof d !== 'object') continue
    const { id, log } = d as Partial<TabLogDelta>
    if (typeof id !== 'string' || !liveIds.has(id) || !Array.isArray(log)) continue
    cache.set(id, log)
    writerFor(id).schedule()
  }
}

/**
 * 坑②的 GC。`keep` 以外的:内存里的缓存/写手作废(**不写**:tab 已经关了),盘上的文件删掉。
 *
 * 调用方负责 `keep` 的完整性 —— 至少要包括「刚写下去的 state 里的 id」「内存里当前 state 的 id」
 * (两者之间可能隔着一次在途的异步写)和「手机刚开、渲染层还没落盘的那批」(phone-tabs 的
 * pendingTabIds)。漏一个就是当场删掉一个活 tab 的日志。
 */
export function gcColdLogs(keep: ReadonlySet<string>): void {
  for (const id of [...cache.keys()]) {
    if (keep.has(id)) continue
    writers.get(id)?.dispose()
    writers.delete(id)
    cache.delete(id)
  }
  let names: string[]
  try {
    names = readdirSync(coldDir())
  } catch {
    return // 目录还没有 —— 没什么可清的
  }
  const keepNames = new Set([...keep].map(coldFileName))
  for (const name of names) {
    // 只碰我们自己的形状(`*.json`);中转文件(`.tmp`)交给原子写自己清。
    if (!name.endsWith('.json') || keepNames.has(name)) continue
    try {
      unlinkSync(join(coldDir(), name))
    } catch {
      /* 删不掉就下次再试 —— 一次失败不该挡住别的 */
    }
  }
}

/** 单测用 —— 生产里这是进程级单例。 */
export function __resetTabColdForTest(): void {
  for (const w of writers.values()) w.dispose()
  writers.clear()
  cache.clear()
}
