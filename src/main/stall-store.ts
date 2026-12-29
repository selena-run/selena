// ─────────────────────────────────────────────────────────────────────────────
// 卡顿诊断的落盘面 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// `stall-watchdog.ts` 探测到的每一次"主进程被同步堵住"都落在这儿:开关状态 + 一张历史
// 事件索引。独立 sidecar(userData/diagnostics/index.json),不往 selena-state.json 里混——
// 这是主进程自己要用的旁路数据,不是渲染层状态的一部分,理由同 harness-store.ts。
//
// 开关默认关:常驻 CPU 采样有恒定的小额开销,而这台类机器常见只有 7GB 内存
//,不该替用户决定"一直开着"。

import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { createWriter, readJson } from './store-file'

export interface StallEvent {
  id: string
  /** ISO 时刻。 */
  at: string
  /** 探测到的卡顿时长,毫秒(近似值,来自 event loop delay histogram 的 max)。 */
  stallMs: number
  /** 这次事件落的 .cpuprofile 文件名(相对 diagDir())。 */
  files: string[]
  /** 这一下到底是谁的锅 —— 判据见 {@link StallCause}。 */
  cause: StallCause
  /** 这段时间里主线程连续忙的最长一段(毫秒)。定性的证据,UI 直接展示它而不是只给结论。 */
  busyMs: number
  /** 探测那一刻的 1 分钟系统负载;`cpus` 是核数(负载要除以核数才有意义)。 */
  load1: number
  cpus: number
}

/**
 * 一次卡顿的归因。
 *
 * ⚠️ 2026-10-13 之前只有「卡了 N 毫秒」这一个数,而那个数来自 `monitorEventLoopDelay` ——
 * 它测的是**事件循环多久没转**,这件事有两个完全不同的成因:
 *   · `app`     —— 主线程自己在同步地干活,把循环占住了。**这才是我们能修的那种。**
 *   · `machine` —— 主线程当时是 idle 的,只是操作系统没把 CPU 分给这个进程(别的程序在抢,
 *                  编译、跑测试、Spotlight 建索引都算)。应用一行代码都没错。
 * 当时 45 条历史里只有 2 条是前者,其余全是后者,可列表把它们混在一起显示 —— 等于在反复
 * 诬告自己,而且会把真正那 2 条埋掉。
 *
 * `unknown` 是老记录(没有这一列)和 profile 读不出来的情况:说不好就说说不好,不猜。
 */
export type StallCause = 'app' | 'machine' | 'unknown'

interface StallStoreFile {
  enabled: boolean
  events: StallEvent[]
}

/** 历史事件最多留这么多条,多的从头丢(连带删它的 .cpuprofile)。 */
const MAX_EVENTS = 50

export function diagDir(): string {
  return join(app.getPath('userData'), 'diagnostics')
}

function file(): string {
  return join(diagDir(), 'index.json')
}

function coerce(raw: unknown): StallStoreFile {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const enabled = o['enabled'] === true
  const rows = Array.isArray(o['events']) ? (o['events'] as unknown[]) : []
  const events: StallEvent[] = []
  for (const r of rows) {
    const e = r && typeof r === 'object' ? (r as Record<string, unknown>) : null
    if (!e) continue
    const id = typeof e['id'] === 'string' ? e['id'] : null
    const at = typeof e['at'] === 'string' ? e['at'] : null
    const stallMs = typeof e['stallMs'] === 'number' && Number.isFinite(e['stallMs']) ? e['stallMs'] : null
    if (!id || !at || stallMs == null) continue
    const files = Array.isArray(e['files']) ? e['files'].filter((f): f is string => typeof f === 'string') : []
    // 老记录没有归因那几列 —— 一律 unknown。别拿 busyMs 的缺省 0 去推 'machine':
    // "没记"和"记了是 0"是两回事,后者才是证据。
    const c = e['cause']
    const cause: StallCause = c === 'app' || c === 'machine' ? c : 'unknown'
    const num = (k: string): number => (typeof e[k] === 'number' && Number.isFinite(e[k]) ? (e[k] as number) : 0)
    events.push({ id, at, stallMs, files, cause, busyMs: num('busyMs'), load1: num('load1'), cpus: num('cpus') })
  }
  return { enabled, events: events.slice(-MAX_EVENTS) }
}

let cache: StallStoreFile | null = null
const writer = createWriter(file, () => cache ?? { enabled: false, events: [] })

function load(): StallStoreFile {
  if (!cache) cache = existsSync(file()) ? readJson(file(), coerce) : coerce(null)
  return cache
}

export function isStallEnabled(): boolean {
  return load().enabled
}

export function setStallEnabled(v: boolean): void {
  const s = load()
  if (s.enabled === v) return
  s.enabled = v
  writer.schedule()
}

/** 最新的在前。 */
export function listStallEvents(): StallEvent[] {
  return [...load().events].reverse()
}

function deleteEventFiles(ev: StallEvent): void {
  for (const f of ev.files) {
    try {
      rmSync(join(diagDir(), f), { force: true })
    } catch {
      /* 删不掉就算了,不该挡住记新的一条 */
    }
  }
}

export function addStallEvent(ev: StallEvent): void {
  const s = load()
  s.events.push(ev)
  while (s.events.length > MAX_EVENTS) {
    const old = s.events.shift()
    if (old) deleteEventFiles(old)
  }
  writer.schedule()
}

export function clearStallEvents(): void {
  const s = load()
  for (const ev of s.events) deleteEventFiles(ev)
  s.events = []
  writer.schedule()
}
