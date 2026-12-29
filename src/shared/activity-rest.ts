// 待对账段里「这是休息,不是干活」的确定性判断 —— 主进程(出卡 / 时间线 slots)和渲染层(时间栏
// 合块)共用的纯函数。
//
// 用户 2026-11-18:夜里的大块、中午一小时左右、下班后大段的离开 / 锁屏,秘书应该优先判成丢掉。
// 这三类**不送模型**,直接给「建议丢掉」:
//  · 判据只看「离开电脑」段 —— 有键鼠输入的段哪怕在夜里也可能真在干活,交给模型带着证据判
//    (prompt 里允许它回 DROP);离开段在休息时间里则没有第二种解释。
//  · 只是**建议**:落账照旧要他点(逐段「确认」或批量核对里勾着),不会自己丢。
//  · 「工作时间」用设置里的工作时间段(shared/task-capacity.ts 的 WorkSpan,默认 10:00–12:30、
//    14:00–19:00)—— 段与段之间那个落在中午的空当就是午饭;没有这种空当时退回 11:30–13:30。
//
// 时间一律按本地时间理解(和采样器的 minuteKey 同一口径)。

import type { ActivityContext } from './activity'
import type { WorkSpan } from './task-capacity'

export type RestKind = 'night' | 'lunch' | 'off'

export interface RestVerdict {
  kind: RestKind
  /** 给人看的一句理由。 */
  why: string
}

/** 夜里:22:00 – 次日 07:00(工作时间段要是更晚 / 更早,夜里跟着缩)。 */
export const NIGHT_FROM_MIN = 22 * 60
export const NIGHT_TO_MIN = 7 * 60
/** 工作时间段之间没有落在中午的空当时,当午饭的那一段。 */
export const LUNCH_FALLBACK: WorkSpan = { start: 11 * 60 + 30, end: 13 * 60 + 30 }
/** 午饭窗口两头各放宽这么多(早点去 / 晚点回)。 */
export const LUNCH_PAD_MIN = 30
/** 离开超过这么久就不像一顿午饭了(那多半是下午出去办事,交给模型看证据)。 */
export const LUNCH_MAX_MIN = 150
/** 工作时间段之间的空当,开始时刻落在这个范围、且不超过 3 小时,才算午饭。 */
const LUNCH_GAP_FROM = 11 * 60
const LUNCH_GAP_TO = 14 * 60
const LUNCH_GAP_MAX = 180

const DAY_MIN = 1440

/** 一段在当天的分钟区间 `[a, b)`。跨过午夜的截在 24:00(段本来就只在一天以内)。 */
function minuteRange(start: string, minutes: number): [number, number] | null {
  const ms = Date.parse(start)
  if (!Number.isFinite(ms) || !(minutes > 0)) return null
  const d = new Date(ms)
  const a = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60
  return [a, Math.min(DAY_MIN, a + minutes)]
}

const overlap = (a: number, b: number, s: number, e: number): number => Math.max(0, Math.min(b, e) - Math.max(a, s))

/** 午饭窗口:工作时间段之间落在中午的空当;一个都没有就用 11:30–13:30。 */
export function lunchWindows(spans: readonly WorkSpan[]): WorkSpan[] {
  const sorted = [...spans].sort((x, y) => x.start - y.start)
  const out: WorkSpan[] = []
  for (let i = 1; i < sorted.length; i++) {
    const g = { start: sorted[i - 1].end, end: sorted[i].start }
    if (g.end > g.start && g.start >= LUNCH_GAP_FROM && g.start <= LUNCH_GAP_TO && g.end - g.start <= LUNCH_GAP_MAX) out.push(g)
  }
  return out.length ? out : [{ ...LUNCH_FALLBACK }]
}

/** 一段有多少分钟落在工作时间段以外。 */
function outsideMinutes(a: number, b: number, spans: readonly WorkSpan[]): number {
  const inside = spans.reduce((n, s) => n + overlap(a, b, s.start, s.end), 0)
  return Math.max(0, b - a - inside)
}

/** 这一段是不是**大半**在工作时间以外(时间栏合块用;任何 kind 都算)。 */
export function isOffHours(seg: { start: string; minutes: number }, spans: readonly WorkSpan[]): boolean {
  const r = minuteRange(seg.start, seg.minutes)
  if (!r || spans.length === 0) return false
  return outsideMinutes(r[0], r[1], spans) * 2 >= r[1] - r[0]
}

/**
 * 「离开电脑」段落在休息时间里 ⇒ 建议丢掉,带理由;否则 null。
 * 先夜里、再午饭、最后下班后 / 上班前 —— 理由越具体越好认。
 */
export function restVerdict(
  seg: { start: string; minutes: number; context: ActivityContext },
  spans: readonly WorkSpan[]
): RestVerdict | null {
  if (seg.context.kind !== 'away') return null
  const r = minuteRange(seg.start, seg.minutes)
  if (!r) return null
  const [a, b] = r
  const len = b - a
  const first = spans.length ? Math.min(...spans.map((s) => s.start)) : 9 * 60
  const last = spans.length ? Math.max(...spans.map((s) => s.end)) : 18 * 60
  const nightFrom = Math.max(NIGHT_FROM_MIN, last)
  const nightTo = Math.min(NIGHT_TO_MIN, first)
  const night = overlap(a, b, 0, nightTo) + overlap(a, b, nightFrom, DAY_MIN)
  if (night * 2 >= len) return { kind: 'night', why: '夜里离开电脑' }
  if (len <= LUNCH_MAX_MIN) {
    for (const w of lunchWindows(spans)) {
      if (overlap(a, b, w.start - LUNCH_PAD_MIN, w.end + LUNCH_PAD_MIN) * 2 >= len) return { kind: 'lunch', why: '午饭时间离开电脑' }
    }
  }
  if (spans.length && outsideMinutes(a, b, spans) * 2 >= len) {
    return { kind: 'off', why: b <= first ? '上班前离开电脑' : a >= last ? '下班后离开电脑' : '工作时间以外离开电脑' }
  }
  return null
}

/**
 * 一天的待对账扣掉「本地建议丢掉」那部分(休息时间里的离开 / 习惯性丢掉的来源)之后还剩多少 ——
 * 提醒、琥珀点只按这个数说话(主进程的通知和渲染层的标题栏同一口径)。
 */
export function workPending(p: { segments: number; minutes: number; suggestDrop?: { segments: number; minutes: number } }): { segments: number; minutes: number } {
  return { segments: Math.max(0, p.segments - (p.suggestDrop?.segments ?? 0)), minutes: Math.max(0, p.minutes - (p.suggestDrop?.minutes ?? 0)) }
}
