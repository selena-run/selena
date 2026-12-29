// 时间线查看(只读)—— MAIN PROCESS ONLY。
//
// 采样器一分钟落一行,这里把一天的行折成「连续同一个状态的一段」给渲染层画。
// 和 activity-timeline.ts 的 `segmentDay` 刻意不同:那条为对账服务,会桥接漏采、平滑短段、丢掉
// 离开和已有钟的分钟;这条是给他**核对采样器**的,所以什么都不改写 —— 离开就是离开,漏采就是
// 一段 `gap`,一分钟的段也照样留着。

import type { ActivityTimelineView, TimelineKind, TimelineRun } from '../shared/activity'
import type { ClockEntry } from '../shared/tasks'
import { listProjects } from './projects'
import { getSnapshot } from './tasks'
import { minuteMs, readDay } from './activity-timeline'
import type { MinuteLine } from './activity-sampler'

const MINUTE_MS = 60_000
const MAX_TITLES = 3

export interface Namer {
  project(id: string): string
  task(id: string): string
}

interface Cell {
  kind: TimelineKind
  label: string
  origin?: 'manual' | 'meeting' | 'inferred'
}

const TAB_NOTE = {
  denied: '没授权读标签页',
  unsupported: '读不了标签页',
  error: '读标签页出错'
} as const

function cellOf(line: MinuteLine, n: Namer): Cell {
  switch (line.k) {
    case 'away':
      return { kind: 'away', label: '离开' }
    case 'phone':
      return { kind: 'phone', label: line.p ? `手机 · ${n.project(line.p)}` : '手机' }
    case 'unknown':
      return { kind: 'unknown', label: '没采到' }
    case 'im':
      return { kind: 'im', label: line.label ?? 'IM' }
    case 'vc':
      return { kind: 'vc', label: line.topic ? `临时会议 · ${line.topic}` : '临时会议' }
    case 'app':
      return { kind: 'app', label: line.app }
    case 'selena':
      return { kind: 'selena', label: n.project(line.p) }
    case 'clock':
      return { kind: 'clock', label: n.task(line.task), origin: line.origin }
    case 'browser':
      return { kind: 'browser', label: line.host || (line.tab ? `${line.app} · ${TAB_NOTE[line.tab]}` : `${line.app} · 没拿到标签页`) }
  }
}

/**
 * 一天的分钟行(已按 m 排序去重,见 `readDay`)→ 连续的段。相邻两行相差超过一分钟,中间补一段 `gap`;
 * 第一行之前、最后一行之后不补(那是"还没开始 / 还没到",不是漏采)。
 */
export function buildTimelineView(day: string, lines: readonly MinuteLine[], n: Namer): ActivityTimelineView {
  const runs: TimelineRun[] = []
  const totals: Partial<Record<TimelineKind, number>> = {}
  const add = (kind: TimelineKind, minutes: number): void => {
    totals[kind] = (totals[kind] ?? 0) + minutes
  }
  let cur: { run: TimelineRun; key: string; endMs: number } | null = null

  for (const line of lines) {
    const ms = minuteMs(line.m)
    if (ms === null) continue
    if (cur && ms > cur.endMs) {
      const gap = (ms - cur.endMs) / MINUTE_MS
      runs.push({ start: new Date(cur.endMs).toISOString(), end: new Date(ms).toISOString(), minutes: gap, kind: 'gap', label: '没有采样', titles: [] })
      add('gap', gap)
      cur = null
    }
    const c = cellOf(line, n)
    const key = `${c.kind}\0${c.label}\0${c.origin ?? ''}`
    if (!cur || cur.key !== key) {
      const run: TimelineRun = { start: new Date(ms).toISOString(), end: new Date(ms + MINUTE_MS).toISOString(), minutes: 0, kind: c.kind, label: c.label, titles: [], ...(c.origin ? { origin: c.origin } : {}) }
      runs.push(run)
      cur = { run, key, endMs: ms }
    }
    cur.run.minutes += 1
    cur.endMs = ms + MINUTE_MS
    cur.run.end = new Date(cur.endMs).toISOString()
    add(c.kind, 1)
    if ((line.k === 'browser' || line.k === 'app') && line.title && cur.run.titles.length < MAX_TITLES && !cur.run.titles.includes(line.title)) cur.run.titles.push(line.title)
  }
  return { day, runs, totals }
}

/** 能进对账的那几种 —— 和 activity-timeline.ts 的 `contextOf` 返回非 null 的那几种一致。 */
const LEDGER_KINDS: ReadonlySet<TimelineKind> = new Set(['phone', 'selena', 'browser', 'im', 'vc', 'app'])

type Span = { start: string; end: string }

/** `[a, b)` 和 `[c, d)` 交叠多少毫秒。 */
function overlap(a: number, b: number, c: number, d: number): number {
  return Math.max(0, Math.min(b, d) - Math.max(a, c))
}

/**
 * 给能对账的段标上「去哪儿了」(见 `TimelineLedger`),并附上这一天卡上的段数 / 分钟数。
 * 纯函数:`segs` 就是 `segmentDay` 的结果,钟 / ignored 是它用过的同一份输入 —— 口径不另立。
 * 开着的钟 end 视为 now,和 `segmentDay` 一致。
 */
export function annotateLedger(
  view: ActivityTimelineView,
  segs: readonly Span[],
  clocks: readonly ClockEntry[],
  ignored: readonly Span[],
  taskName: (id: string) => string,
  now: number = Date.now()
): ActivityTimelineView {
  const segMs = segs.map((s) => [Date.parse(s.start), Date.parse(s.end)] as const)
  const ignMs = ignored.map((s) => [Date.parse(s.start), Date.parse(s.end)] as const)
  const clockMs = clocks.map((c) => ({ taskId: c.taskId, a: Date.parse(c.start), b: c.end === null ? now : Date.parse(c.end) }))
  const runs = view.runs.map((r): TimelineRun => {
    if (r.kind === 'away' || r.kind === 'gap') {
      // 离开 / 没有采样:≥15 分钟的长段会上卡(segmentDay 第 7 步),丢过的记 ignored。
      // 其余的**不标** —— 短暂走开本来就不是"没算上",标个「太短」会被读成"漏掉了"。
      const a = Date.parse(r.start)
      const b = Date.parse(r.end)
      if (segMs.some(([c, d]) => overlap(a, b, c, d) > 0)) return { ...r, ledger: { k: 'card' } }
      if (ignMs.some(([c, d]) => overlap(a, b, c, d) > 0)) return { ...r, ledger: { k: 'ignored' } }
      return r
    }
    if (!LEDGER_KINDS.has(r.kind)) return r
    const a = Date.parse(r.start)
    const b = Date.parse(r.end)
    if (segMs.some(([c, d]) => overlap(a, b, c, d) > 0)) return { ...r, ledger: { k: 'card' } }
    // 跨了几个钟时算给盖得最多的那个。
    let best: { taskId: string; ms: number } | null = null
    for (const c of clockMs) {
      const ms = Number.isFinite(c.a) && Number.isFinite(c.b) ? overlap(a, b, c.a, c.b) : 0
      if (ms > 0 && (!best || ms > best.ms)) best = { taskId: c.taskId, ms }
    }
    if (best) return { ...r, ledger: { k: 'clocked', task: taskName(best.taskId) } }
    if (ignMs.some(([c, d]) => overlap(a, b, c, d) > 0)) return { ...r, ledger: { k: 'ignored' } }
    return { ...r, ledger: { k: 'short' } }
  })
  const minutes = segs.reduce((n, s) => n + Math.round((Date.parse(s.end) - Date.parse(s.start)) / MINUTE_MS), 0)
  return { ...view, runs, pending: { segments: segs.length, minutes } }
}

/** IPC 出口:读盘 + 解出项目名 / 待办标题。 */
export function timelineViewForDay(day: string): ActivityTimelineView {
  let projects = new Map<string, string>()
  try {
    projects = new Map(listProjects().projects.map((p) => [p.id, p.name]))
  } catch {
    // 项目表读不到就退回 id
  }
  let tasks = new Map<string, string>()
  try {
    tasks = new Map(getSnapshot().tasks.map((t) => [t.id, t.title]))
  } catch {
    // 同上
  }
  return buildTimelineView(day, readDay(day), {
    project: (id) => projects.get(id) ?? id,
    task: (id) => tasks.get(id) ?? '(已删除的待办)'
  })
}
