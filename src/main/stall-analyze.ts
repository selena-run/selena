// 离线分析一份 .cpuprofile:找出「连续忙」的段 + 每段里自身耗时最高的函数。
//
// 算法和 `e2e/cpuprof-top.mjs` 完全一致——那份是给人在终端里查的 CLI 脚本(只能
// console.log),这份是设置→诊断 页要展示的结构化版本,回 JSON 给 IPC。故意不合并成一份:
// 两头的输出形状天生不同,硬并只会把两边都写得别扭。**改算法时记得两边一起改**。

import { readFileSync } from 'node:fs'
import type { StallHotEntry, StallRun } from '../shared/api/stall'

interface CpuProfileNode {
  id: number
  callFrame: { functionName: string; url: string; lineNumber: number }
  children?: number[]
}
export interface CpuProfile {
  nodes: CpuProfileNode[]
  samples: number[]
  timeDeltas: number[]
  startTime: number
  endTime: number
}

/** 段至少要这么长才值得展示,否则一次正常的宏任务也会被列进来。 */
const MIN_RUN_MS = 300
/** 每段列几个热点函数。 */
const TOP = 8
/** 最多列几段(最长的几段),别把界面刷爆。 */
const MAX_RUNS = 6

/** 采样点的绝对时间轴(μs)。 */
function timeline(prof: CpuProfile): number[] {
  const times: number[] = []
  let t = prof.startTime
  for (const d of prof.timeDeltas) {
    t += d
    times.push(t)
  }
  return times
}

/**
 * 「连续非 idle」的段 —— 主线程**确实在执行 JS**(或 JS 调下去的同步原生代码)的那些区间。
 *
 * 这是区分"卡顿是不是我们自己造成的"的关键量:V8 的采样器在独立线程上跑,主线程同步阻塞
 * 期间照样采得到;真正在干活时栈顶是具体函数,主线程停在事件循环里等事情做时才是 `(idle)`。
 * 所以一次 500ms 的事件循环延迟,如果这 500ms 里主线程**是 idle 的**,那就不是我们被堵住,
 * 是这台机器当时没把 CPU 分给我们,或者系统晚叫醒了我们。
 */
export function busyRuns(prof: CpuProfile): Array<{ from: number; to: number; ms: number; startMs: number }> {
  // 先把 id → 函数名摊成一张表。别在 samples 的循环里 `nodes.find` —— 一份 30 秒的 profile
  // 是几万个采样点 × 几千个节点,那是上亿次比较,而这段代码跑在**刚卡完**的主进程上。
  const idle = new Set<number>()
  for (const n of prof.nodes) {
    const name = n.callFrame?.functionName ?? ''
    if (name === '(idle)' || name === '(root)') idle.add(n.id)
  }
  const times = timeline(prof)
  const runs: Array<{ from: number; to: number }> = []
  let cur: { from: number; to: number } | null = null
  for (let i = 0; i < prof.samples.length; i++) {
    if (idle.has(prof.samples[i])) {
      if (cur) runs.push(cur)
      cur = null
      continue
    }
    if (!cur) cur = { from: i, to: i }
    cur.to = i
  }
  if (cur) runs.push(cur)
  return runs.map((r) => ({ ...r, ms: (times[r.to] - times[r.from]) / 1000, startMs: (times[r.from] - prof.startTime) / 1000 }))
}

/**
 * profile 最后 `tailMs` 毫秒里,主线程连续忙的最长一段有多长。
 *
 * 给 {@link import('./stall-watchdog')} 在落盘那一刻定性用:入参直接来自 inspector,形状不可信。
 *
 * ⚠️ **`null` 和 `0` 是两回事,别合并**:`null` = profile 认不出来、什么都不知道;
 * `0` = 认出来了,主线程在那段时间里一下都没忙过 —— 后者恰恰是"卡的是机器不是我们"最硬的
 * 证据,也是实际最常见的那一类。把它们混成一个值,等于把绝大多数判得清的事情记成"说不好"。
 *
 * 这条路**绝不能抛**:它跑在刚卡完的主进程上,再炸一次就是雪上加霜。
 */
export function peakBusyMs(raw: unknown, tailMs: number): number | null {
  const p = raw as Partial<CpuProfile> | null
  if (!p || !Array.isArray(p.nodes) || !Array.isArray(p.samples) || !Array.isArray(p.timeDeltas)) return null
  if (typeof p.startTime !== 'number' || typeof p.endTime !== 'number') return null
  try {
    const prof = p as CpuProfile
    const from = (prof.endTime - prof.startTime) / 1000 - tailMs
    let peak = 0
    for (const r of busyRuns(prof)) {
      if (r.startMs + r.ms < from) continue // 整段都在窗口之前,和这次卡顿无关
      if (r.ms > peak) peak = r.ms
    }
    return Math.round(peak)
  } catch {
    return null
  }
}

export function analyzeCpuProfile(path: string): StallRun[] {
  const prof = JSON.parse(readFileSync(path, 'utf8')) as CpuProfile
  const byId = new Map(prof.nodes.map((n) => [n.id, n]))
  const parent = new Map<number, number>()
  for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id)

  const label = (n: CpuProfileNode): string => {
    const f = n.callFrame
    const name = f.functionName || '(匿名)'
    const url = (f.url || '').replace(/^file:\/\//, '')
    return url ? `${name} @ ${url}:${f.lineNumber + 1}` : name
  }
  const stackOf = (id: number): string[] => {
    const out: string[] = []
    for (let cur: number | undefined = id; cur != null; cur = parent.get(cur)) {
      const n = byId.get(cur)
      if (!n) break
      out.push(label(n))
    }
    return out
  }
  const times = timeline(prof)

  const scored = busyRuns(prof)
    .filter((r) => r.ms >= MIN_RUN_MS)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, MAX_RUNS)

  return scored.map((r) => {
    const self = new Map<number, number>()
    const leafStack = new Map<number, string[]>()
    for (let i = r.from; i <= r.to; i++) {
      const id = prof.samples[i]
      const dt = (times[i] - (times[i - 1] ?? times[i])) / 1000
      self.set(id, (self.get(id) ?? 0) + dt)
      if (!leafStack.has(id)) leafStack.set(id, stackOf(id))
    }
    const ranked = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP)
    const hot: StallHotEntry[] = ranked.map(([id, ms]) => {
      const st = leafStack.get(id) ?? []
      return { label: st[0] ?? '?', ms: Math.round(ms), stack: st.slice(1, 7) }
    })
    return { runMs: Math.round(r.ms), startMs: Math.round(r.startMs), hot }
  })
}
