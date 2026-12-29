// 整理记忆要多久 —— 本机学到的那个数。MAIN PROCESS ONLY(要落盘)。
//
// 干什么用:喂 shared/compact-progress 那根进度条。它是纯时间估计(压缩期间 SDK 一个进度都不
// 上报,见那个文件的头),所以"估得准不准"完全取决于喂给它的期望耗时。默认值
// (DEFAULT_COMPACT_ETA_MS = 150s)是我在自己机器上量 203 次真实压缩得到的 p50 —— 对别的机器
// (网络、模型、compactWindow 都不同)只能算个起点,所以这里**记下每次真实耗时**,用最近 10 次的
// 中位数取代默认值。
//
// 为什么能这么学(依据在 compact-progress 文件头那组数):压缩耗时和上下文大小基本无关
// (r=0.135),分布很窄(IQR 123–175s)。**一个和输入无关、方差又小的量,用历史中位数预测下一次
// 就是对的**;要是它随上下文大小三个数量级地变,这个模块就不该存在。
//
// 落盘:`userData/compact-eta.json`,就一个数组。丢了/坏了退回默认值,没有任何后果 ——
// 这是个装饰性读数,不是账。所以整份代码里没有一处 throw。

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { writeJsonAtomic } from './store-file'
import {
  DEFAULT_COMPACT_ETA_MS,
  ETA_MAX_MS,
  ETA_MIN_MS,
  ETA_SAMPLE_KEEP,
  etaFromSamples
} from '../shared/compact-progress'

/**
 * 收下来的样本要过的门。**比 etaFromSamples 的夹钳更宽**,而且是"扔掉"而不是"夹住":
 * 这里挡的是**根本不是一次压缩**的样本 —— 机器睡过去、压缩失败卡住、时钟被调。夹住它们等于
 * 把一个假样本当真样本记进历史,10 次里占一格、影响后面 10 次。
 */
const SANE_MIN_MS = 5_000
const SANE_MAX_MS = 20 * 60_000

/** 只留最近这几次(取中位数时还会再截一次,这里是落盘的上限)。 */
const KEEP = ETA_SAMPLE_KEEP

/** 谁在压。两边耗时差着一个量级(Codex 的小上下文几秒就完),各记各的,别互相带跑。 */
export type CompactEngine = 'claude' | 'codex' | 'cursor'
const FILES: Record<CompactEngine, string> = { claude: 'compact-eta.json', codex: 'compact-eta-codex.json', cursor: 'compact-eta-cursor.json' }
/** 还没学到东西时的起点。150s 是 Claude 量出来的;另外两家没有那么多样本,从下限起。 */
const FALLBACK: Record<CompactEngine, number> = { claude: DEFAULT_COMPACT_ETA_MS, codex: ETA_MIN_MS, cursor: ETA_MIN_MS }

const caches: Partial<Record<CompactEngine, number[]>> = {}

function file(engine: CompactEngine): string {
  return path.join(app.getPath('userData'), FILES[engine])
}

function load(engine: CompactEngine): number[] {
  const hit = caches[engine]
  if (hit) return hit
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file(engine), 'utf8'))
  } catch {
    raw = null
  }
  // 磁盘上的东西是用户可改的 —— 一律当不可信输入过一遍。
  const arr = Array.isArray(raw) ? raw : Array.isArray((raw as { samples?: unknown })?.samples) ? (raw as { samples: unknown[] }).samples : []
  const kept = arr.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0).slice(-KEEP)
  caches[engine] = kept
  return kept
}

/**
 * 这次压缩预计要多久(ms)。给 `compacting active:true` 事件带上,渲染层照它标定曲线。
 *
 * 学不到东西时就是默认值,所以调用方永远拿得到一个能用的数,不必判空。
 */
export function compactEtaMs(engine: CompactEngine = 'claude'): number {
  return etaFromSamples(load(engine), FALLBACK[engine])
}

/**
 * 记下一次**真实**耗时。只在压缩成功收工时调(失败那次的耗时不代表"压一次要多久" ——
 * 它可能 3 秒就被 hook 挡回来,也可能卡到超时)。
 *
 * 返回是否收下,方便调用方打日志/写测试。
 */
export function noteCompactDuration(ms: number, engine: CompactEngine = 'claude'): boolean {
  if (!Number.isFinite(ms) || ms < SANE_MIN_MS || ms > SANE_MAX_MS) return false
  const next = [...load(engine), Math.round(ms)].slice(-KEEP)
  caches[engine] = next
  writeJsonAtomic(file(engine), next, false)
  return true
}

/** 测试用:把内存缓存丢掉,下一次读重新走磁盘。 */
export function resetCompactEtaCache(): void {
  delete caches.claude
  delete caches.codex
  delete caches.cursor
}

export { DEFAULT_COMPACT_ETA_MS, ETA_MAX_MS, ETA_MIN_MS }
