// 把一天的活摆到钟点上 —— 设计稿 设计文档 §7.2。
//
// 纯函数、确定性,**不交给模型**:模型只给「哪天、先后、跨天」,钟点由这里按工作时间段、会议、钉住的
// 那几条算出来。看板显示、拖动后重写、「按现在重排今天」、应用 AI 草案,走的都是这一份。
//
// 两种用法:
//  - **显示**(`jump: false`):已经带钟点的一律当锚(照它写的钟点画),只有日期的按先后往剩下的空里填,
//    画成「≈ 估计」。不写盘。
//  - **重写**(`jump: true`):未钉住的全部按给定的先后重新填(写回 scheduled),钉住的当锚不动;
//    列表里经过一个锚时游标跳到它结束之后 —— 「落在 15:00 那条后面」的就从它结束以后排(§7.4-1)。
//
// 规则(§7.2):今天从此刻(取整到 5 分钟)往后;当前这块空放不下就拆到下一块(跨午休 / 跨会议,
// §7.1-9、§7.4-3);到最后一段工作时间结束还没放下的 = 超出,**不写钟点**、只留日期,后面的也一律超出
// (保住先后,不让一条小的越过前面放不下的那条插进去)。

import type { OrgTask } from './tasks'
import type { TaskPatchItem } from './api/tasks'
import {
  RANK_STEP,
  SLOT_ROUND_MIN,
  type Iv,
  type WorkSpan,
  isDateOnlyTask,
  splitEven,
  subtractIvs,
  workIntervals
} from './task-capacity'

/** 没估时的按多少分钟摆(同 AI 排期提示词里的「effort 没写的按 1h 估」)。 */
export const DEFAULT_SLOT_EFFORT_MIN = 60

export interface SlotEntry {
  id: string
  /** 当天要占多少分钟(跨天的事是当天那一份)。 */
  need: number
  /** 锚:从这一刻开始、不动。 */
  at?: number
}

export interface Slot {
  /** 占的几段(跨午休 / 会议时拆开);超出时为空。 */
  segs: Iv[]
  /** 排到最后一段工作时间结束都没放下。 */
  over: boolean
  /** 是锚(照写着的钟点画),不是排出来的。 */
  anchor: boolean
}

/** 一件事在第 k 段(0 = 起始日)要占多少分钟;没估时按 DEFAULT_SLOT_EFFORT_MIN。 */
export function needOn(effortMin: number | undefined, span: number, k: number): number {
  return splitEven(effortMin && effortMin > 0 ? effortMin : DEFAULT_SLOT_EFFORT_MIN, span)[k] ?? 0
}

/**
 * 从 `cursor` 起在 `free`(已排序、不重叠)里取 `needMin` 分钟,不够就拆到后面几块。放不下回 null。
 */
export function takeFrom(free: readonly Iv[], cursor: number, needMin: number): Iv[] | null {
  let left = Math.max(needMin, 1) * 60_000
  const out: Iv[] = []
  for (const [a, b] of free) {
    if (b <= cursor) continue
    const s = Math.max(a, cursor)
    const take = Math.min(b - s, left)
    if (take <= 0) continue
    out.push([s, s + take])
    left -= take
    if (left <= 0) return out
  }
  return null
}

/**
 * 摆一天。`entries` 按目标先后给;返回 id → Slot。
 *
 * 锚占的时间:从它的钟点起,**在工作时间里**往后取(跨午休同样拆段);钟点落在工作时间外(19:30 的事),
 * 或者往后放不下,就按字面 `[at, at+need)` 占 —— 锚是人定的,不替它挪。
 */
export function layDay(opts: {
  day: number
  spans: readonly WorkSpan[]
  nowMs?: number
  /** 会议占掉的区间(合并过,见 blockIvsOn)。 */
  blocks: readonly Iv[]
  entries: readonly SlotEntry[]
  jump?: boolean
}): Map<string, Slot> {
  const { day, spans, nowMs, blocks, entries } = opts
  const out = new Map<string, Slot>()
  const workAll = subtractIvs(workIntervals(day, spans), blocks)
  const anchorBusy: Iv[] = []
  for (const e of entries) {
    if (e.at === undefined) continue
    const need = Math.max(e.need, 1)
    const inside = workAll.some(([a, b]) => e.at as number >= a && (e.at as number) < b)
    const segs = (inside ? takeFrom(workAll, e.at, need) : null) ?? [[e.at, e.at + need * 60_000] as Iv]
    out.set(e.id, { segs, over: false, anchor: true })
    anchorBusy.push(...segs)
  }
  let free = subtractIvs(workIntervals(day, spans, nowMs), [...blocks, ...anchorBusy])
  let cursor = -Infinity
  let overflowed = false
  for (const e of entries) {
    const a = out.get(e.id)
    if (a?.anchor) {
      if (opts.jump) cursor = Math.max(cursor, (a.segs.at(-1) as Iv)[1])
      continue
    }
    if (overflowed) {
      out.set(e.id, { segs: [], over: true, anchor: false })
      continue
    }
    const segs = takeFrom(free, cursor, Math.max(e.need, SLOT_ROUND_MIN))
    if (!segs) {
      overflowed = true
      out.set(e.id, { segs: [], over: true, anchor: false })
      continue
    }
    out.set(e.id, { segs, over: false, anchor: false })
    free = subtractIvs(free, segs)
    cursor = (segs.at(-1) as Iv)[1]
  }
  return out
}

/** ms → 本地 `HH:MM`。 */
export function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** `10:00–11:30` / 拆段的 `11:30–12:30 · 14:00–15:00`。 */
export function fmtSegs(segs: readonly Iv[]): string {
  return segs.map(([a, b]) => `${hhmm(a)}–${hhmm(b)}`).join(' · ')
}

/** 重写一天时的一条。 */
export interface StampEntry {
  t: Pick<OrgTask, 'id' | 'scheduled' | 'scheduledEnd' | 'rank'>
  need: number
  /** 锚(钉住的 / 锁死的,没被拖):照它的钟点,不写。 */
  at?: number
  /** 排出来的钟点写回 `scheduled`(未钉住的 / 被拖的那条钉住的)。 */
  write: boolean
  /**
   * 不参与这天的 rank 重编:跨天事的续段(起始日在前面,rank 归起始日)、不归这次排的那几条
   * (等别人的 / 钉住的只有日期的 …… 占时间、不写)。
   */
  keepRank?: boolean
}

/**
 * 重写一天(§7.1-6:只在人动手时 —— 应用草案 / 拖动 / 「按现在重排今天」)。
 *
 * - 要写的:`scheduled` = 排出来的开始时刻;超出的落回「只有日期」(那天 0 点);顺带清掉 `scheduledEnd`
 *   (待办写了 end 会变成会议形状,见 isBlockTask)。
 * - 这天所有不是锚、不是续段的按给定先后重编 rank —— 超出的那几条(只有日期)的先后靠它。
 * 只出真变了的字段;`extra` 让调用方给某条顺带补字段(被拖那条的 spanDays)。
 */
export function stampDay(opts: {
  day: number
  spans: readonly WorkSpan[]
  nowMs?: number
  blocks: readonly Iv[]
  entries: readonly StampEntry[]
  extra?: ReadonlyMap<string, Record<string, unknown>>
  /**
   * 列表里经过一个锚时游标跳到它之后(默认开)。拖动 / 重排时列表是「人看见的先后」,落在 15:00 那条后面
   * 就该从它之后排(§7.4-1);应用 AI 草案时列表是模型给的先后,锚只是挡路的,关掉 —— 和看板上
   * 草案的画法(显示模式)一致,应用出来就是你看见的那样。
   */
  jump?: boolean
}): { patches: TaskPatchItem[]; slots: Map<string, Slot> } {
  const { day, entries } = opts
  const slots = layDay({
    day,
    spans: opts.spans,
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    blocks: opts.blocks,
    jump: opts.jump ?? true,
    entries: entries.map((e) => ({ id: e.t.id, need: e.need, ...(e.at !== undefined && !e.write ? { at: e.at } : {}) }))
  })
  const patches: TaskPatchItem[] = []
  let r = 0
  for (const e of entries) {
    const anchor = e.at !== undefined && !e.write
    const patch: Record<string, unknown> = { ...(opts.extra?.get(e.t.id) ?? {}) }
    if (!anchor && !e.keepRank) {
      const rank = ++r * RANK_STEP
      if (e.t.rank !== rank) patch['rank'] = rank
    }
    if (e.write) {
      const s = slots.get(e.t.id)
      const next = s && !s.over && s.segs[0] ? s.segs[0][0] : new Date(day).getTime()
      const cur = e.t.scheduled ? Date.parse(e.t.scheduled) : NaN
      if (cur !== next) patch['scheduled'] = new Date(next).toISOString()
      if (e.t.scheduledEnd) patch['scheduledEnd'] = null
    }
    if (Object.keys(patch).length) patches.push({ id: e.t.id, patch })
  }
  return { patches, slots }
}

/** 带钟点(不是只有日期)的那一刻;没有回 undefined。 */
export function clockAt(t: Pick<OrgTask, 'scheduled'>): number | undefined {
  if (!t.scheduled || isDateOnlyTask(t)) return undefined
  const ms = Date.parse(t.scheduled)
  return Number.isFinite(ms) ? ms : undefined
}
