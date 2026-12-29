// 待办页右侧的**时间栏**(2026-11-11 改版,比稿的方案 A,
// 关联交互取方案 D)。把原来散在三处的东西收成一列:
//  · 对账横幅 + 就地展开的对账卡 → 轴上琥珀色斜纹的「待对账」块:点一下出浮层(确认/改/新建/丢掉),
//    或者直接拖到左边清单里任一条待办上;
//  · 「活动时间线」那条入口 + 横向彩条 → 轴上左边那一道「实际」,行明细收在「明细」开关后面;
//  · 底部「时间统计」抽屉 → 列底「按待办合计」(还是那张 Clocktable,范围跟清单的日/周/全部走)。
//
// 数据,和成本:
//  · `activity.timeline(day)` —— 只读本地,带着卡上那几段的位置(`slots`),画块不调模型;
//  · `activity.reconcile(day)` —— 会调模型(主进程按段缓存),只在他**点开一块**或者点「让秘书猜」时调。
//    猜回来之前块上只写「待对账 N 分钟 · 在哪儿」,不写猜测;
//  · 落账走 `activity.apply`,主进程落完会广播 pendingChanged,这一列和标题栏那颗点都跟着重读。
//
// ⚠️ 桥可能不存在(其他面板的单测只给 window.api 搭了 tasks 那半边)—— 一律经 `bridge()` 取,
//    取不到就只画钟(snapshot 里本来就有)。

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ActivityTimelineView,
  ClockEdit,
  LedgerUndo,
  ReconcileApplyResult,
  ReconcileDecision,
  ReconcileSegment,
  ReconcileSlot,
  TimelineRun
} from '../../shared/activity'
import { isOffHours } from '../../shared/activity-rest'
import type { ActivityApi } from '../../shared/api/activity'
import type { ClockEntry, OrgTask, TasksSnapshot } from '../../shared/tasks'
import { clockOrigin, isTrashedTask } from '../../shared/tasks'
import type { TaskProject } from '../../shared/task-sched'
import { isCalendarTask } from '../../shared/butler'
import { isBlockTask, type WorkSpan } from '../../shared/task-capacity'
import { fmtTime } from './task-types'
import { AnchoredPopover } from './ui-shared'
import { returnFocusTo } from './focus-return'
import { Clocktable } from './task-clocktable'
import { dayDate, dayLabel, fmtMinutes, refreshPending, usePendingReconcile } from './activity-pending'
import { TaskPicker, contextLabel, defaultTitle, evidenceLines, lastClocked, openTasksOf, pickableTasksOf } from './activity-reconcile'
import type { UndoRun } from './task-undo'
import { KIND_LABEL, TIMELINE_KEEP_DAYS, TIMELINE_REFRESH_MS, TimelineRows, localDayOf, shiftDay } from './activity-timeline'

/** 拖「待对账」块时 dataTransfer 里的类型。清单那边只认它(见 tasks.tsx 的 onDragOver)。 */
export const SEG_MIME = 'application/x-selena-seg'
/**
 * 一分钟画多高(px)—— 只是量不到列高时(单测 / 首帧)的退路。真正的比例是量出来的:
 * 让工作时间段正好铺满第一屏(见 `fitPpm`,用户 2026-11-11:「高度太高,要上下滑动」)。
 */
export const PPM = 0.9
/** 量出来的比例夹在这两个之间:太矮的窗口宁可滚,也不把一小时压成一条缝;太高的窗口不把一小时拉成一屏。 */
const MIN_PPM = 0.6
const MAX_PPM = 2.4
/** 轴底留给最后一个钟点标签的空。 */
const FIT_BOTTOM_PX = 16
/** 工作时间以外多出来不到这么久,就不折,直接按正常比例并进来(折一小时只省几十像素,还难看)。 */
const FOLD_MIN_MS = 2 * 3_600_000
/** 块高过这么多像素才写第二行(秘书猜的 / 时间)。 */
const TWO_LINE_PX = 34
/** 块高过这么多像素才写字。 */
const LABEL_PX = 14
/** 时刻列里一枚签(整点刻度 / 「此刻」)的高度,同 styles.css `.tc-hr > span` / `.tc-now > span` 的 line-height。 */
const TICK_LABEL_PX = 16
/**
 * 工作时间以外的待对账段,相邻两段隔不超过这么久(且中间没有钟)就在轴上并成一块
 * (用户 2026-11-18:下班后一堆零散的小块,折起来的那一截里挤成一条条细线,点都点不中)。
 */
export const CLUSTER_GAP_MS = 60 * 60_000
/** 待办数据变了(补了钟 / 建了条)之后多久重读时间线 —— 秘书连着改几条时只读一次。 */
const RELOAD_DEBOUNCE_MS = 1500

const MIN = 60_000
const HOUR = 3_600_000

function bridge(): ActivityApi | undefined {
  return (window.api as { activity?: ActivityApi } | undefined)?.activity
}

// ── 纯函数(导出给单测)──────────────────────────────────────────────────────

/** `YYYY-MM-DD` 那天本地 0 点。 */
export function dayStartMs(day: string): number {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d).getTime()
}

/** 轴上的一块(记到那一道)。 */
export interface LedgerBlock {
  kind: 'clock' | 'meet' | 'run' | 'pend' | 'plan'
  start: number
  end: number
  /** clock/meet/run/plan:哪件待办。 */
  taskId?: string
  title?: string
  /** clock:谁开的。 */
  origin?: 'manual' | 'meeting' | 'inferred'
  /** pend:卡上那一段(并成一块时是第一段)。 */
  slot?: ReconcileSlot
  /** pend:工作时间以外并成一块的那几段(≥ 2 段才有,见 `clusterSlots`)。 */
  group?: ReconcileSlot[]
  /** clock/meet:这条钟的 id —— 只在能改(已结束、不是会议同步物化出来的)时带,时间栏据此给「改」。 */
  clockId?: string
  /** 和别的块撞了时排在第几列、一共几列(见 `packColumns`)。 */
  col: number
  cols: number
}

/**
 * 这一天「记到了哪件」那一道:钟(跨天的截到这天以内,开着的按 now 收)、待对账的段、
 * 还没到的会和带钟点的时间盒(只画 now 之后的那部分 —— 已经过去的要么有钟,要么在待对账里)。
 */
export function ledgerBlocks(
  day: string,
  clocks: readonly ClockEntry[],
  tasks: readonly OrgTask[],
  slots: readonly ReconcileSlot[],
  doneStates: ReadonlySet<string>,
  now: number,
  /** 给了就把工作时间以外的零散待对账段并块(`clusterSlots`);不给一段一块。 */
  workSpans?: readonly WorkSpan[]
): LedgerBlock[] {
  const d0 = dayStartMs(day)
  const d1 = dayStartMs(shiftDay(day, 1))
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const out: LedgerBlock[] = []
  for (const c of clocks) {
    const a = Math.max(d0, Date.parse(c.start))
    const b = Math.min(d1, c.end === null ? now : Date.parse(c.end))
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue
    const t = byId.get(c.taskId)
    const kind = c.end === null ? 'run' : t && isCalendarTask(t) ? 'meet' : 'clock'
    const editable = c.end !== null && !c.id.startsWith(`${c.taskId}#`)
    out.push({ kind, start: a, end: b, taskId: c.taskId, title: t?.title || '(已删除的待办)', origin: clockOrigin(c), ...(editable ? { clockId: c.id } : {}), col: 0, cols: 1 })
  }
  const valid = slots.filter((s) => {
    const a = Date.parse(s.start)
    const b = Date.parse(s.end)
    return Number.isFinite(a) && Number.isFinite(b) && b > a
  })
  const groups = workSpans ? clusterSlots(valid, workSpans, out) : valid.map((s) => [s])
  for (const g of groups) {
    const a = Date.parse(g[0].start)
    const b = Math.max(...g.map((s) => Date.parse(s.end)))
    out.push({ kind: 'pend', start: a, end: b, slot: g[0], ...(g.length > 1 ? { group: g } : {}), col: 0, cols: 1 })
  }
  for (const t of tasks) {
    if (isTrashedTask(t) || doneStates.has(t.state) || !isBlockTask(t)) continue
    const a = Math.max(now, d0, Date.parse(t.scheduled as string))
    const b = Math.min(d1, Date.parse(t.scheduledEnd as string))
    if (b - a < 5 * MIN) continue
    out.push({ kind: 'plan', start: a, end: b, taskId: t.id, title: t.title, col: 0, cols: 1 })
  }
  return packColumns(out.sort((x, y) => x.start - y.start || y.end - x.end))
}

/**
 * 工作时间以外的待对账段并块:按开始排,相邻两段**都**大半在工作时间以外、中间隔 ≤ 1 小时、
 * 隔着的那截里没有任何钟(`busy`)⇒ 同一块。工作时间里的段一段一块 —— 那些是要一段段认的。
 * 每段恰好落在一组里;一段一组的照旧画成单块。
 */
export function clusterSlots(
  slots: readonly ReconcileSlot[],
  workSpans: readonly WorkSpan[],
  busy: ReadonlyArray<{ start: number; end: number }>
): ReconcileSlot[][] {
  const sorted = [...slots].sort((x, y) => Date.parse(x.start) - Date.parse(y.start))
  const out: ReconcileSlot[][] = []
  let cur: ReconcileSlot[] = []
  let curOff = false
  for (const s of sorted) {
    const off = isOffHours(s, workSpans)
    const prev = cur[cur.length - 1]
    if (prev && curOff && off) {
      const a = Date.parse(prev.end)
      const b = Date.parse(s.start)
      if (b - a <= CLUSTER_GAP_MS && !busy.some((x) => x.start < b && x.end > a)) {
        cur.push(s)
        continue
      }
    }
    if (cur.length) out.push(cur)
    cur = [s]
    curOff = off
  }
  if (cur.length) out.push(cur)
  return out
}

/** 并成一块的那几段叫什么:按块的起止落在工作时间段的哪一头。 */
export function offLabel(group: readonly ReconcileSlot[], workSpans: readonly WorkSpan[]): string {
  const mod = (iso: string): number => {
    const d = new Date(iso)
    return d.getHours() * 60 + d.getMinutes()
  }
  const a = mod(group[0].start)
  const b = Math.max(...group.map((s) => mod(s.end) || 1440))
  if (a >= 22 * 60) return '夜里'
  if (!workSpans.length) return '工作时间外'
  if (a >= Math.max(...workSpans.map((w) => w.end))) return '下班后'
  if (b <= Math.min(...workSpans.map((w) => w.start))) return '上班前'
  return '工作时间外'
}

/**
 * 撞在一起的块并排放:一串互相有交叠的块算一簇,簇里贪心排列,每块拿到第几列 + 这簇一共几列。
 * (一个会议钟和一个手动钟同时在走就是这样 —— 不排的话后一个整个盖住前一个。)
 */
export function packColumns(sorted: LedgerBlock[]): LedgerBlock[] {
  let cluster: LedgerBlock[] = []
  let colEnds: number[] = []
  let clusterEnd = -Infinity
  const flush = (): void => {
    for (const b of cluster) b.cols = colEnds.length
    cluster = []
    colEnds = []
  }
  for (const b of sorted) {
    if (b.start >= clusterEnd) {
      flush()
      clusterEnd = -Infinity
    }
    let col = colEnds.findIndex((e) => e <= b.start)
    if (col < 0) {
      col = colEnds.length
      colEnds.push(b.end)
    } else colEnds[col] = b.end
    b.col = col
    cluster.push(b)
    clusterEnd = Math.max(clusterEnd, b.end)
  }
  flush()
  return sorted
}

/**
 * 轴的范围:至少 `base`(默认 09:00–18:00;时间栏传工作时间段,见 `workRange`),有更早/更晚的东西
 * 就按整点往外顶;今天的话至少顶到此刻。截在这一天以内。
 */
export function axisRange(
  day: string,
  spans: ReadonlyArray<{ start: number; end: number }>,
  now: number,
  base?: { from: number; to: number }
): { from: number; to: number } {
  const d0 = dayStartMs(day)
  const d1 = dayStartMs(shiftDay(day, 1))
  let from = base?.from ?? d0 + 9 * HOUR
  let to = base?.to ?? d0 + 18 * HOUR
  for (const s of spans) {
    from = Math.min(from, s.start)
    to = Math.max(to, s.end)
  }
  if (now >= d0 && now < d1) to = Math.max(to, now)
  const floorH = (ms: number): number => d0 + Math.floor((ms - d0) / HOUR) * HOUR
  const ceilH = (ms: number): number => d0 + Math.ceil((ms - d0) / HOUR) * HOUR
  return { from: Math.max(d0, floorH(from)), to: Math.min(d1, ceilH(to)) }
}

/** 工作时间段(设置里的,分钟数)→ 这一天轴上默认铺满一屏的那段,按整点往外取。没有段 → 09–18。 */
export function workRange(day: string, spans: readonly WorkSpan[]): { from: number; to: number } {
  const d0 = dayStartMs(day)
  if (spans.length === 0) return { from: d0 + 9 * HOUR, to: d0 + 18 * HOUR }
  const a = Math.min(...spans.map((s) => s.start))
  const b = Math.max(...spans.map((s) => s.end))
  return { from: d0 + Math.floor(a / 60) * HOUR, to: d0 + Math.min(24, Math.ceil(b / 60)) * HOUR }
}

/** 折起来的那段画多高:每小时 5px,夹在 20–48(20 = 两头的钟点标签刚好不叠)。 */
export function foldPx(ms: number): number {
  return Math.min(48, Math.max(20, Math.round((ms / HOUR) * 5)))
}

/** 轴上折起来的一段(工作时间以外)。 */
export interface AxisFold {
  from: number
  to: number
  top: number
  h: number
}

export interface AxisScale {
  /** 时刻 → 轴上的 y(px)。分段线性:折起来的那段压扁。 */
  px: (ms: number) => number
  height: number
  /** 画横线 + 标签的钟点:正常比例的段每个整点一条;折起来的段只标两头。 */
  ticks: number[]
  /** 折起来的段(`expanded` 时为空)。 */
  folds: AxisFold[]
  /** 不展开的话有没有东西要折 —— 「全天」开关只在有的时候出。 */
  foldable: boolean
}

/**
 * 轴的比例尺。`full` 是 axisRange 的整段,`work` 是工作时间那段:工作时间按 `ppm` 画,
 * 两头多出来的(≥ FOLD_MIN_MS)不展开时折成一条(foldPx),块照样画在里面 —— 压扁了,但看得见、点得着
 * (放不下就让人看得出来,别默默截掉)。
 */
export function axisScale(full: { from: number; to: number }, work: { from: number; to: number }, ppm: number, expanded: boolean): AxisScale {
  let wFrom = Math.min(Math.max(full.from, work.from), full.to)
  let wTo = Math.max(Math.min(full.to, work.to), wFrom)
  if (wFrom - full.from < FOLD_MIN_MS) wFrom = full.from
  if (full.to - wTo < FOLD_MIN_MS) wTo = full.to
  const foldable = wFrom > full.from || wTo < full.to
  const pieces: Array<{ a: number; b: number; h: number; fold: boolean; top: number }> = []
  let y = 0
  const add = (a: number, b: number, fold: boolean): void => {
    if (b <= a) return
    const folded = fold && !expanded
    const h = folded ? foldPx(b - a) : ((b - a) / MIN) * ppm
    pieces.push({ a, b, h, fold: folded, top: y })
    y += h
  }
  add(full.from, wFrom, true)
  add(wFrom, wTo, false)
  add(wTo, full.to, true)
  const px = (ms: number): number => {
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]
      if (ms <= p.b || i === pieces.length - 1) return p.top + ((Math.min(Math.max(ms, p.a), p.b) - p.a) / (p.b - p.a)) * p.h
    }
    return 0
  }
  const ticks = new Set<number>()
  for (const p of pieces) {
    if (p.fold) {
      ticks.add(p.a)
      ticks.add(p.b)
    } else for (let t = p.a; t <= p.b; t += HOUR) ticks.add(t)
  }
  return {
    px,
    height: y,
    ticks: [...ticks].sort((a, b) => a - b),
    folds: pieces.filter((p) => p.fold).map((p) => ({ from: p.a, to: p.b, top: p.top, h: p.h })),
    foldable
  }
}

/** 量到的可用高度 → 每分钟多少 px:工作时间正好铺满,折起来的那几条先扣掉。量不到回 PPM。 */
export function fitPpm(availPx: number, workMs: number, foldsPx: number): number {
  if (!(availPx > 0) || !(workMs > 0)) return PPM
  return Math.min(MAX_PPM, Math.max(MIN_PPM, (availPx - foldsPx) / (workMs / MIN)))
}

/** 这一天钟上记了多少分钟(开着的按 now 收,截在这一天以内)。 */
export function clockedMinutes(day: string, clocks: readonly ClockEntry[], now: number): number {
  const d0 = dayStartMs(day)
  const d1 = dayStartMs(shiftDay(day, 1))
  let ms = 0
  for (const c of clocks) {
    const a = Math.max(d0, Date.parse(c.start))
    const b = Math.min(d1, c.end === null ? now : Date.parse(c.end))
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) ms += b - a
  }
  return Math.round(ms / MIN)
}

/** 建议是谁给的:绑定 / 秘书看了证据 / 本地启发式(模型没给出时补的,见 main 的 localGuess)。 */
export function viaLabel(sug: NonNullable<ReconcileSegment['suggestion']>): string {
  if (sug.by === 'binding') return '已绑定'
  if (sug.via === 'neighbor') return '紧挨着的钟'
  if (sug.via === 'project') return '提到了项目'
  return '助理猜的'
}

/** 这一段的丢弃建议:秘书猜过就用卡上的(含规则那条),没猜过用时间线 slots 上自带的规则那条。 */
export function dropOf(s: ReconcileSlot, guesses: ReadonlyMap<string, ReconcileSegment>): ReconcileSlot['drop'] {
  const g = guesses.get(s.id)
  return g ? g.drop : s.drop
}

/**
 * 「核对秘书猜的」那一批:猜了、而且猜的那件还没办完的段 ⇒ 算给它;
 * 建议丢掉的段(休息时间里的离开 / 秘书说不像工作)⇒ 丢掉。
 */
export function guessDecisions(
  slots: readonly ReconcileSlot[],
  guesses: ReadonlyMap<string, ReconcileSegment>,
  openIds: ReadonlySet<string>
): ReconcileDecision[] {
  const out: ReconcileDecision[] = []
  for (const s of slots) {
    const sug = guesses.get(s.id)?.suggestion
    if (sug && openIds.has(sug.taskId)) out.push({ segmentId: s.id, action: 'assign', taskId: sug.taskId })
    else if (dropOf(s, guesses)) out.push({ segmentId: s.id, action: 'drop' })
  }
  return out
}

/** 落一条,把结果翻成一句给人看的话。失败回 `{ ok: false, reason }`;成功带撤回用的 `undo`。 */
export async function applyOne(day: string, d: ReconcileDecision): Promise<{ ok: true; undo?: LedgerUndo } | { ok: false; reason: string }> {
  const api = bridge()
  if (!api) return { ok: false, reason: '这个窗口里没有对账接口。' }
  try {
    const r = await api.apply(day, [d])
    const f = r.failed.find((x) => x.segmentId === d.segmentId)
    if (f) return { ok: false, reason: f.reason }
    if (r.applied === 0) return { ok: false, reason: '没落上,原因不明。刷新一下再试。' }
    return r.undo ? { ok: true, undo: r.undo } : { ok: true }
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) }
  } finally {
    void refreshPending()
  }
}

/** 一次落好几条(整块丢掉 / 整块算给 / 拖一整块到清单上)。接口不在或抛错 ⇒ `{ error }`。 */
export async function applyMany(day: string, ds: readonly ReconcileDecision[]): Promise<ReconcileApplyResult | { error: string }> {
  const api = bridge()
  if (!api) return { error: '这个窗口里没有对账接口。' }
  try {
    return await api.apply(day, [...ds])
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  } finally {
    void refreshPending()
  }
}

/** 一次 applyMany 的结果 → toast 那句话。 */
export function manyText(r: ReconcileApplyResult | { error: string }, okText: string): string {
  if ('error' in r) return `没落上:${r.error}`
  return r.failed.length ? `记上 ${r.applied} 段,${r.failed.length} 段没落上:${r.failed[0].reason}` : okText
}

/**
 * 「照办」那颗主按钮上的字(核对秘书猜的 / 并起来的一块 共用)。
 * `nAll` 是这一批**总共**多少段 —— 并块里没去向的段勾不上,勾满了也不能写「全部」,不然读着像整块都落了。
 */
export function followLabel(nOn: number, nAll: number, onMin: number, onDrop: number): string {
  const all = nOn === nAll
  if (onDrop && onDrop === nOn) return all ? `全部丢掉 · ${onDrop} 段` : `丢掉勾着的 ${onDrop} 段`
  if (onDrop) return `${all ? '全部照办' : `照办勾着的 ${nOn} 段`} · 记 ${fmtMinutes(onMin)} · 丢 ${onDrop} 段`
  return all ? `全部记上 · ${fmtMinutes(onMin)}` : `记上勾着的 ${nOn} 段 · ${fmtMinutes(onMin)}`
}

/** 照办落完的那句 toast(`n` 段落上了,其中 `drops` 段是丢掉,一共挑了 `total` 段)。 */
export function followDoneText(n: number, drops: number, total: number): string {
  return drops === total ? `丢掉了 ${n} 段` : drops ? `按助理猜的处理了 ${n} 段(丢掉 ${drops} 段)` : `按助理猜的记上了 ${n} 段`
}

const UNDONE = '撤回了'
/** `runUndo` 回的那句话里,没撤成的才算「出了问题」—— 撤销栈(task-undo.ts)靠它决定回显什么。 */
export const undoTrouble = (said: string): string | undefined => (said === UNDONE ? undefined : said)

/** 撤回(toast 上的「撤销」)。回一句给人看的话。 */
export async function runUndo(u: LedgerUndo): Promise<string> {
  const api = bridge()
  if (!api) return '这个窗口里没有对账接口,撤不了。'
  try {
    const r = await api.undo(u)
    return r.ok ? UNDONE : `没撤干净:${r.failed[0] ?? '原因不明'}`
  } catch (e) {
    return `没撤成:${e instanceof Error ? e.message : String(e)}`
  } finally {
    void refreshPending()
  }
}

// ── 组件 ─────────────────────────────────────────────────────────────────────

export interface TimeColumnProps {
  active: boolean
  snapshot: TasksSnapshot
  day: string
  onDay: (day: string) => void
  /** 工作时间段(设置里的)—— 轴默认铺满的就是这段。 */
  workSpans: readonly WorkSpan[]
  /** 列底合计的范围(清单当前的日/周/全部)和它的叫法。 */
  totals: { from: string; to: string; label: string }
  projects: readonly TaskProject[]
  /** 清单那边悬停着的那一条 —— 轴上它的钟跟着亮。 */
  linkedTask: string | null
  onLinkTask: (taskId: string | null) => void
  /** 点一块钟 = 把清单光标挪到那一条上;清单里没有就贴着 `anchor`(那块钟)弹精简浮卡。 */
  onFocusTask: (taskId: string, anchor: HTMLElement) => void
  /**
   * 拖起 / 放下「待对账」块。清单靠它知道"现在拖的是几分钟"(dragover 里读不到 dataTransfer 的内容)。
   * 拖的是并起来的一整块时带 `group`(那几段一起算给松手的那条)。
   */
  onDragSlot: (slot: { day: string; slot: ReconcileSlot; group?: ReconcileSlot[] } | null) => void
  /** `undo` 给了就在 toast 上出「撤销」。 */
  onToast: (text: string, undo?: UndoRun) => void
  /** 换了一批块:读到了、没读成、翻天清空了。清单那边靠它把光标送进来 / 接住(见 tasks.tsx 的 onTimePaint)。 */
  onPaint?: () => void
}

export function TimeColumn(p: TimeColumnProps): React.JSX.Element {
  const { snapshot, day, active } = p
  const now = Date.now()
  const today = localDayOf(now)
  const [view, setView] = useState<ActivityTimelineView | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  const [rows, setRows] = useState(false)
  // 工作时间以外那两头展不展开。跨天保留(是看法偏好,不是这一天的状态)。
  const [allDay, setAllDay] = useState(false)
  // 列里轴下面还剩多高(量的)—— 比例按它算,让工作时间铺满第一屏。
  const rootRef = useRef<HTMLDivElement | null>(null)
  const axisRef = useRef<HTMLDivElement | null>(null)
  const [avail, setAvail] = useState(0)
  const measure = useCallback(() => {
    const r = rootRef.current
    const a = axisRef.current
    if (!r || !a) return
    const top = a.getBoundingClientRect().top - r.getBoundingClientRect().top + r.scrollTop
    const v = Math.floor(r.clientHeight - top - FIT_BOTTOM_PX)
    setAvail((old) => (Math.abs(old - v) > 1 ? v : old))
  }, [])
  // 秘书的猜测(reconcile 的结果),按段 id。翻天就清;同一天里段变长了 id 不变,猜测照用。
  const [guesses, setGuesses] = useState<Map<string, ReconcileSegment>>(() => new Map())
  const [guessPhase, setGuessPhase] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [guessErr, setGuessErr] = useState('')
  // 轴的 top 跟着轴上面那几行变。⚠️ **不许改回"每次渲染都量"**(原来是无依赖的 useLayoutEffect):
  // 这个组件跟着 App 一起重渲,layout effect 里读 getBoundingClientRect 就是一次整页强制重排 ——
  // 2026-12-21 切项目的 trace 里这一读单次 1.0s(4.4 万元素的页面)。现在分两路:
  //   · 轴上面**常驻**的三块(头 / 合计 / 泳道头)折行、多出按钮、换皮改字号 → 它们的高度变了,
  //     ResizeObserver 收得到(它在浏览器自己排完版之后回调,读几何不额外触发重排);列本身变高变宽同理。
  //   · **条件渲染**的两条错误条出现/消失 → 常驻块的尺寸不变,RO 收不到,只能靠 `errRows` 这个依赖。
  //   在轴上面再加一行条件渲染的东西,要么并进常驻块里,要么把它的出现条件加进 errRows。
  // 不露着(!active)的时候不量:量了也是白量,而且是那次重排最常发生的场合(切项目时它在后台)。
  const errRows = `${guessPhase === 'error' && guessErr ? 1 : 0}${err ? 1 : 0}`
  useLayoutEffect(() => {
    if (active) measure()
  }, [active, errRows, measure])
  useEffect(() => {
    const r = rootRef.current
    if (!r || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(r)
    for (const el of r.querySelectorAll(':scope > .tc-head, :scope > .tc-sum, :scope > .tc-lanes-h')) ro.observe(el)
    return () => ro.disconnect()
  }, [measure])
  const [openSlot, setOpenSlot] = useState<{ id: string; anchor: HTMLElement } | null>(null)
  const [bulkBusy, setBulkBusy] = useState(false)
  // 「核对秘书猜的」那个浮层锚在哪(null = 没开)/ 浮层里悬停着哪一段(轴上那块跟着亮)/
  // 哪几段被取消勾选了。2026-11-17 用户选的:原来那颗按钮一点就落账,看不到猜的是哪几段、各算给谁。
  const [bulkAt, setBulkAt] = useState<HTMLElement | null>(null)
  const [hotSlot, setHotSlot] = useState<string | null>(null)
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(() => new Set())
  // 并起来的那一块点开了(组浮层)/ 一块已记的钟点了「改」(钟浮层)。
  const [openGroup, setOpenGroup] = useState<{ ids: string[]; anchor: HTMLElement } | null>(null)
  const [openClock, setOpenClock] = useState<{ clockId: string; anchor: HTMLElement } | null>(null)
  // 「已丢掉」那个浮层锚在哪(null = 没开)。
  const [ignoredAt, setIgnoredAt] = useState<HTMLElement | null>(null)
  const pending = usePendingReconcile()
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    const api = bridge()
    if (!api) return
    let live = true
    api
      .timeline(day)
      .then((v) => {
        if (!live) return
        setView(v)
        setErr(null)
      })
      .catch((e: unknown) => {
        if (live) setErr(e instanceof Error ? e.message : String(e))
      })
    return () => {
      live = false
    }
  }, [day, nonce])

  // 翻天:上一天的视图和猜测都作废。
  useEffect(() => {
    setView(null)
    setGuesses(new Map())
    setGuessPhase('idle')
    setOpenSlot(null)
    setBulkAt(null)
    setHotSlot(null)
    setSkipped(new Set())
    setOpenGroup(null)
    setOpenClock(null)
    setIgnoredAt(null)
  }, [day])

  useEffect(() => {
    p.onPaint?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, err])

  const reload = useCallback(() => setNonce((n) => n + 1), [])
  /** toast;带了 undo 就挂「撤销」—— 点了把 undo 原样送回主进程,结果再 toast 一句。 */
  const say = (text: string, undo?: LedgerUndo): void => {
    if (!undo) return p.onToast(text)
    p.onToast(text, () =>
      runUndo(undo).then((t) => {
        p.onToast(t)
        reload()
        return undoTrouble(t)
      })
    )
  }
  // 今天那一页露着的时候每分钟重读(采样器一分钟落一行);别的日子是死的。
  useEffect(() => {
    if (!active || day !== today) return
    const t = setInterval(reload, TIMELINE_REFRESH_MS)
    return () => clearInterval(t)
  }, [active, day, today, reload])
  useEffect(() => {
    if (active) reload()
  }, [active, reload])
  // 主进程落了账 / 出了卡。
  useEffect(() => {
    const off = bridge()?.onPendingChanged(reload)
    return () => off?.()
  }, [reload])
  // 待办数据变了(钟变了,块的去向就变了)—— 防抖,第一次不算。
  const firstSnap = useRef(true)
  useEffect(() => {
    if (firstSnap.current) {
      firstSnap.current = false
      return
    }
    const t = setTimeout(reload, RELOAD_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [snapshot.clocks, reload])

  const loadGuesses = useCallback(() => {
    const api = bridge()
    if (!api) return
    setGuessPhase('loading')
    setGuessErr('')
    api
      .reconcile(day)
      .then((card) => {
        if (!alive.current) return
        setGuesses(new Map(card.segments.map((s) => [s.id, s])))
        setGuessPhase('ready')
      })
      .catch((e: unknown) => {
        if (!alive.current) return
        setGuessErr(e instanceof Error ? e.message : String(e))
        setGuessPhase('error')
      })
  }, [day])

  const doneStates = useMemo(() => new Set(snapshot.workflow.done), [snapshot.workflow.done])
  const open = useMemo(() => openTasksOf(snapshot), [snapshot])
  const openIds = useMemo(() => new Set(open.map((t) => t.id)), [open])
  const slots = view?.slots ?? []
  const blocks = useMemo(
    () => ledgerBlocks(day, snapshot.clocks, snapshot.tasks, slots, doneStates, now, p.workSpans),
    // now 每次渲染都变;块的形状只在数据变了或者分钟跳了时才该重算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [day, snapshot.clocks, snapshot.tasks, slots, doneStates, Math.floor(now / MIN), p.workSpans]
  )
  const runs = view?.runs ?? []
  const work = workRange(day, p.workSpans)
  const range = axisRange(
    day,
    [...blocks, ...runs.map((r) => ({ start: Date.parse(r.start), end: Date.parse(r.end) }))].filter(
      (s) => Number.isFinite(s.start) && Number.isFinite(s.end)
    ),
    now,
    work
  )
  // 比例按「折起来」的样子定,展开全天时工作时间那段不跟着缩 —— 只是两头插回来,往上 / 往下滚着看。
  // (ppm = 1 时正常比例那段的高度就是它的分钟数。)
  const unit = axisScale(range, work, 1, false)
  const foldsH = unit.folds.reduce((n, f) => n + f.h, 0)
  const ppm = fitPpm(avail, (unit.height - foldsH) * MIN, foldsH)
  const scale = axisScale(range, work, ppm, allDay)
  const { px, height } = scale
  const nowShown = now >= range.from && now <= range.to

  const pendMin = slots.reduce((n, s) => n + s.minutes, 0)
  const doneMin = clockedMinutes(day, snapshot.clocks, now)
  const bulk = guessDecisions(slots, guesses, openIds)
  const otherDays = pending.filter((d) => d.day !== day).sort((a, b) => b.day.localeCompare(a.day))
  const oldest = shiftDay(today, -TIMELINE_KEEP_DAYS)
  const label = dayLabel(day, now)

  const ignored = view?.ignored ?? []
  const ignoredMin = ignored.reduce((n, r) => n + Math.round((Date.parse(r.end) - Date.parse(r.start)) / MIN), 0)
  useEffect(() => {
    if (ignoredAt && view && ignored.length === 0) setIgnoredAt(null)
  }, [ignoredAt, view, ignored.length])
  const picked = bulk.filter((d) => !skipped.has(d.segmentId))
  const runBulk = async (): Promise<void> => {
    const api = bridge()
    if (!api || bulkBusy || picked.length === 0) return
    setBulkBusy(true)
    try {
      const r = await api.apply(day, picked)
      setBulkAt(null)
      setHotSlot(null)
      const n = r.applied
      const drops = picked.filter((d) => d.action === 'drop').length
      say(r.failed.length ? `记上 ${n} 段,${r.failed.length} 段没落上:${r.failed[0].reason}` : followDoneText(n, drops, picked.length), r.undo)
    } catch (e) {
      p.onToast(`没落上:${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBulkBusy(false)
      void refreshPending()
      reload()
    }
  }

  /** 浮层里点一行的时间 → 轴上那块滚进视野;落在折起来的那两头里的话先展开全天(压扁的几 px 看不清)。 */
  const revealSlot = (id: string): void => {
    const s = slots.find((x) => x.id === id)
    if (!s) return
    const outside = Date.parse(s.start) < work.from || Date.parse(s.end) > work.to
    if (outside && scale.foldable && !allDay) setAllDay(true)
    setHotSlot(id)
    requestAnimationFrame(() => {
      const el = [...(rootRef.current?.querySelectorAll<HTMLElement>('.tc-b[data-slot]') ?? [])].find((x) => x.dataset.slot === id)
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    })
  }

  const opened = openSlot ? slots.find((s) => s.id === openSlot.id) ?? null : null
  // 浮层开着的那一段被落掉了(落完重读,它就不在了)—— 浮层跟着收。
  useEffect(() => {
    if (openSlot && view && !opened) setOpenSlot(null)
  }, [openSlot, view, opened])
  const groupSlots = openGroup ? slots.filter((s) => openGroup.ids.includes(s.id)) : []
  useEffect(() => {
    if (openGroup && view && groupSlots.length === 0) setOpenGroup(null)
  }, [openGroup, view, groupSlots.length])
  // 键盘(⏎)点开的一段:光标送进浮层,落在第一颗能按的上。鼠标点开的不搬(键盘那一下点击 detail 是 0)。
  // 浮层收起时焦点跟着它一起没了,还给开它的那一块 —— 这里只有自己重画,清单那边的焦点守门人看不见。
  const byKey = useRef(false)
  const openPop = openSlot ?? openGroup ?? openClock
  useEffect(() => {
    if (!openPop) return
    if (byKey.current) document.querySelector<HTMLElement>('.tc-pop .tc-act:not([disabled])')?.focus()
    return () => void returnFocusTo(openPop.anchor, null)
  }, [openPop])
  const clockEntry = openClock ? snapshot.clocks.find((c) => c.id === openClock.clockId && c.end !== null) ?? null : null
  useEffect(() => {
    if (openClock && !clockEntry) setOpenClock(null)
  }, [openClock, clockEntry])

  return (
    <div
      className="tc"
      ref={rootRef}
      role="region"
      aria-label={`${label}的时间`}
      onClickCapture={(e) => {
        byKey.current = e.detail === 0
      }}
    >
      <div className="tc-head">
        <button type="button" className="tc-nav" aria-label="前一天" disabled={day <= oldest} onClick={() => p.onDay(shiftDay(day, -1))}>
          ‹
        </button>
        <span className="tc-day">
          {label}
          {!/^\d/.test(label) && <em>{dayDate(day)}</em>}
        </span>
        <button type="button" className="tc-nav" aria-label="后一天" onClick={() => p.onDay(shiftDay(day, 1))}>
          ›
        </button>
        {day !== today && (
          <button type="button" className="tc-link" onClick={() => p.onDay(today)}>
            回今天
          </button>
        )}
      </div>

      <div className="tc-sum">
        <span className="tc-kv">
          <i className="tc-sw is-done" aria-hidden="true" />
          已记 <b>{fmtMinutes(doneMin)}</b>
        </span>
        {slots.length > 0 && (
          <span className="tc-kv">
            <i className="tc-sw is-pend" aria-hidden="true" />
            待对账 <b>{slots.length} 段 · {fmtMinutes(pendMin)}</b>
          </span>
        )}
        {slots.length > 0 &&
          (guessPhase === 'ready' ? (
            bulk.length > 0 && (
              <button
                type="button"
                className={`tc-btn is-primary${bulkAt ? ' is-on' : ''}`}
                aria-expanded={!!bulkAt}
                onClick={() => {
                  setOpenSlot(null)
                  setOpenGroup(null)
                  setOpenClock(null)
                  setBulkAt((cur) => (cur ? null : rootRef.current))
                }}
              >
                核对助理猜的 {bulk.length} 段
              </button>
            )
          ) : (
            <>
              {/* 休息时间里的离开 / 习惯性丢掉的来源:本地就判了,不用等秘书 —— 先把这些清掉。 */}
              {bulk.length > 0 && (
                <button
                  type="button"
                  className={`tc-btn${bulkAt ? ' is-on' : ''}`}
                  aria-expanded={!!bulkAt}
                  title="休息时间里的离开、你常丢的来源 —— 不用等助理,核对一下就能丢"
                  onClick={() => {
                    setOpenSlot(null)
                    setOpenGroup(null)
                    setOpenClock(null)
                    setIgnoredAt(null)
                    setBulkAt((cur) => (cur ? null : rootRef.current))
                  }}
                >
                  核对建议丢掉的 {bulk.length} 段
                </button>
              )}
              {bulk.length < slots.length && (
                <button
                  type="button"
                  className="tc-btn"
                  disabled={guessPhase === 'loading'}
                  title="让助理看看这几段各该算给哪件(会调一次模型,几秒)"
                  onClick={() => {
                    setBulkAt(null)
                    loadGuesses()
                  }}
                >
                  {guessPhase === 'loading' ? '助理在看…' : guessPhase === 'error' ? '没猜成,再试一次' : '让助理猜'}
                </button>
              )}
            </>
          ))}
        {ignored.length > 0 && (
          <button
            type="button"
            className={`tc-link tc-ign${ignoredAt ? ' is-on' : ''}`}
            aria-expanded={!!ignoredAt}
            title="这一天点过「丢掉」的时间;丢错了可以在这儿找回"
            onClick={(e) => {
              const el = e.currentTarget
              setBulkAt(null)
              setOpenSlot(null)
              setOpenGroup(null)
              setOpenClock(null)
              setIgnoredAt((cur) => (cur ? null : el))
            }}
          >
            已丢掉 {ignored.length} 段 · {fmtMinutes(ignoredMin)}
          </button>
        )}
        {otherDays.length > 0 && (
          <span className="tc-other">
            {otherDays.map((d) => (
              <button key={d.day} type="button" className="tc-link" onClick={() => p.onDay(d.day)}>
                {dayLabel(d.day, now)}还有 {d.segments} 段
              </button>
            ))}
          </span>
        )}
      </div>
      {guessPhase === 'error' && guessErr && <div className="tc-err" role="alert">助理没猜成:{guessErr}</div>}
      {err && <div className="tc-err" role="alert">时间线没读到:{err}</div>}

      <div className="tc-lanes-h" aria-hidden="true">
        <span />
        <span>
          实际
          <button type="button" className={`tc-mini${rows ? ' is-on' : ''}`} aria-pressed={rows} onClick={() => setRows((v) => !v)}>
            明细
          </button>
        </span>
        <span>
          记到了哪件待办
          {scale.foldable && (
            <button
              type="button"
              className={`tc-mini${allDay ? ' is-on' : ''}`}
              aria-pressed={allDay}
              title={allDay ? '把工作时间以外的折起来' : '工作时间以外的折起来了(还画着,压扁了);点开按原比例看'}
              onClick={() => setAllDay((v) => !v)}
            >
              全天
            </button>
          )}
        </span>
      </div>
      <div className="tc-axis" ref={axisRef} style={{ height }}>
        {scale.folds.map((f) => (
          <div key={f.from} className="tc-fold" style={{ top: f.top, height: f.h }} aria-hidden="true" />
        ))}
        {/* 「此刻」那枚红签和整点刻度都是 16px 高、摆在同一列 —— 两条线隔不到一个签高时,
            整点的字让给红签(线还画着)。不让的话 10:50 正好压在 11:00 上,两串数字叠成一团,
            读出来哪个都不像。 */}
        {scale.ticks.map((t) => (
          <div key={t} className="tc-hr" style={{ top: px(t) }}>
            {!(nowShown && Math.abs(px(t) - px(now)) < TICK_LABEL_PX) && <span>{fmtTime(new Date(t).toISOString())}</span>}
          </div>
        ))}
        <div className="tc-lane is-act">
          {runs.map((r, i) => (
            <RunBlock key={i} r={r} top={px(Date.parse(r.start))} h={px(Date.parse(r.end)) - px(Date.parse(r.start))} />
          ))}
        </div>
        <div className="tc-lane is-led">
          {blocks.map((b) => {
            const top = px(b.start)
            const h = Math.max(3, px(b.end) - px(b.start))
            const style = {
              top,
              height: h,
              left: `calc(${(b.col / b.cols) * 100}% + ${b.col ? 2 : 0}px)`,
              width: `calc(${100 / b.cols}% - ${b.col ? 2 : 0}px)`
            }
            if (b.kind === 'pend' && b.group) {
              const g = b.group
              const gMin = g.reduce((n, x) => n + x.minutes, 0)
              const nDrop = g.filter((x) => dropOf(x, guesses)).length
              const word = offLabel(g, p.workSpans)
              const ids = g.map((x) => x.id)
              const isOpen = !!openGroup && openGroup.ids[0] === ids[0]
              const hint = nDrop === g.length ? '建议整块丢掉' : nDrop ? `其中 ${nDrop} 段建议丢掉` : ''
              return (
                <button
                  key={`g-${ids[0]}`}
                  type="button"
                  className={`tc-b is-pend is-group${isOpen ? ' is-open' : ''}${hotSlot && ids.includes(hotSlot) ? ' is-hot' : ''}`}
                  style={style}
                  draggable
                  data-slot={ids[0]}
                  data-group={ids.join(' ')}
                  aria-label={`待对账 ${word} ${g.length} 段,${fmtTime(new Date(b.start).toISOString())}–${fmtTime(new Date(b.end).toISOString())},共 ${fmtMinutes(gMin)}${hint ? `,${hint}` : ''}`}
                  title={`${word}零散的 ${g.length} 段并成了一块 —— 点开整块处理或逐段看,也可以整块拖到左边清单里的一条待办上`}
                  onClick={(e) => {
                    const el = e.currentTarget
                    setBulkAt(null)
                    setOpenSlot(null)
                    setOpenClock(null)
                    setOpenGroup((cur) => (cur?.ids[0] === ids[0] ? null : { ids, anchor: el }))
                    if (guessPhase === 'idle' || guessPhase === 'error') loadGuesses()
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(SEG_MIME, JSON.stringify({ day, ids }))
                    e.dataTransfer.effectAllowed = 'link'
                    setOpenGroup(null)
                    p.onDragSlot({ day, slot: g[0], group: g })
                  }}
                  onDragEnd={() => p.onDragSlot(null)}
                >
                  {h >= LABEL_PX && (
                    <span className="tc-l1">
                      <b>待对账</b> {word} {g.length} 段 · {fmtMinutes(gMin)}
                      {h < TWO_LINE_PX && hint ? ` · ${hint}` : ''}
                    </span>
                  )}
                  {h >= TWO_LINE_PX && hint && <span className="tc-l2">{hint}</span>}
                </button>
              )
            }
            if (b.kind === 'pend' && b.slot) {
              const s = b.slot
              const g = guesses.get(s.id)?.suggestion
              const gTitle = g ? snapshot.tasks.find((t) => t.id === g.taskId)?.title : undefined
              const gDrop = gTitle ? undefined : dropOf(s, guesses)
              const isOpen = openSlot?.id === s.id
              return (
                <button
                  key={`p-${s.id}`}
                  type="button"
                  className={`tc-b is-pend${isOpen ? ' is-open' : ''}${hotSlot === s.id ? ' is-hot' : ''}`}
                  style={style}
                  draggable
                  data-slot={s.id}
                  aria-label={`待对账 ${fmtTime(s.start)}–${fmtTime(s.end)},${fmtMinutes(s.minutes)},${contextLabel(s.context)}${gDrop ? `,建议丢掉(${gDrop.why})` : ''}`}
                  title={`${gDrop ? `建议丢掉:${gDrop.why}\n` : ''}点开对账,或者拖到左边清单里的一条待办上`}
                  onClick={(e) => {
                    const el = e.currentTarget
                    setBulkAt(null)
                    setOpenGroup(null)
                    setOpenClock(null)
                    setOpenSlot((cur) => (cur?.id === s.id ? null : { id: s.id, anchor: el }))
                    if (guessPhase === 'idle' || guessPhase === 'error') loadGuesses()
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(SEG_MIME, JSON.stringify({ day, id: s.id }))
                    e.dataTransfer.effectAllowed = 'link'
                    setOpenSlot(null)
                    p.onDragSlot({ day, slot: s })
                  }}
                  onDragEnd={() => p.onDragSlot(null)}
                >
                  {h >= LABEL_PX && (
                    <span className="tc-l1">
                      <b>待对账</b> {fmtMinutes(s.minutes)} · {contextLabel(s.context)}
                      {h < TWO_LINE_PX && gTitle ? ` → ${gTitle}?` : h < TWO_LINE_PX && gDrop ? ' · 建议丢掉' : ''}
                    </span>
                  )}
                  {h >= TWO_LINE_PX && gTitle && <span className="tc-l2">助理猜:{gTitle}</span>}
                  {h >= TWO_LINE_PX && gDrop && <span className="tc-l2">建议丢掉 · {gDrop.why}</span>}
                </button>
              )
            }
            const linked = !!b.taskId && b.taskId === p.linkedTask
            const cls = `tc-b is-${b.kind}${linked ? ' is-linked' : ''}`
            const tag = b.kind === 'run' ? '在走' : b.kind === 'meet' ? '会议' : b.origin === 'inferred' ? '自动开' : ''
            const when = `${fmtTime(new Date(b.start).toISOString())}–${fmtTime(new Date(b.end).toISOString())}`
            const editId = b.clockId
            const openEdit = (el: HTMLElement): void => {
              if (!editId) return
              setBulkAt(null)
              setOpenSlot(null)
              setOpenGroup(null)
              setOpenClock((cur) => (cur?.clockId === editId ? null : { clockId: editId, anchor: el }))
            }
            const blockEl = (
              <button
                key={`${b.kind}-${b.taskId}-${b.start}`}
                type="button"
                className={`${cls}${editId && openClock?.clockId === editId ? ' is-open' : ''}`}
                style={style}
                title={`${when} · ${b.title}${b.kind === 'plan' ? '(还没到)' : ''}${editId ? '\n右键:改算给另一件 / 退回待对账' : ''}`}
                aria-label={`${when} · ${b.title}${b.kind === 'plan' ? '(还没到)' : ''}`}
                onMouseEnter={() => b.taskId && p.onLinkTask(b.taskId)}
                onMouseLeave={() => p.onLinkTask(null)}
                onClick={(e) => b.taskId && p.onFocusTask(b.taskId, e.currentTarget)}
                onContextMenu={
                  editId
                    ? (e) => {
                        e.preventDefault()
                        openEdit(e.currentTarget)
                      }
                    : undefined
                }
              >
                {h >= LABEL_PX && (
                  <span className="tc-l1">
                    {b.kind === 'plan' ? `${fmtTime(new Date(b.start).toISOString())} ` : ''}
                    {b.title}
                    {tag && <em> {tag}</em>}
                  </span>
                )}
                {h >= TWO_LINE_PX && b.kind !== 'plan' && <span className="tc-l2">{when}</span>}
              </button>
            )
            if (!editId || h < LABEL_PX) return blockEl
            // 「改」是块旁边的兄弟按钮(按钮里不能套按钮),贴在块的右上角,悬停块 / 键盘聚焦时才显出来。
            return [
              blockEl,
              <button
                key={`e-${editId}`}
                type="button"
                className="tc-b-edit"
                style={{ top: top + 2, right: `calc(${100 - ((b.col + 1) / b.cols) * 100}% + 4px)` }}
                aria-label={`改这段工时(${when} · ${b.title})`}
                title="改算给另一件 / 退回待对账"
                onClick={(e) => openEdit(e.currentTarget)}
              >
                改
              </button>
            ]
          })}
        </div>
        {nowShown && (
          <div className="tc-now" style={{ top: px(now) }} aria-hidden="true">
            <span>{fmtTime(new Date(now).toISOString())}</span>
          </div>
        )}
        {!view && !err && bridge() && <div className="tc-state" role="status">读取中…</div>}
      </div>
      {view && view.runs.length === 0 && day <= today && (
        <div className="tc-note">这一天采样器没有记录(它只在 macOS 上跑,最多往回留 {TIMELINE_KEEP_DAYS} 天)。</div>
      )}

      {rows && view && view.runs.length > 0 && (
        <div className="tc-rows">
          <TimelineRows view={view} />
        </div>
      )}

      <div className="tc-tot">
        <div className="tc-tot-h">按待办合计 · {p.totals.label}</div>
        <Clocktable snapshot={snapshot} from={p.totals.from} to={p.totals.to} now={now} projects={p.projects} />
      </div>

      {bulkAt && bulk.length > 0 && (
        <BulkPopover
          anchor={bulkAt}
          bulk={bulk}
          slots={slots}
          guesses={guesses}
          snapshot={snapshot}
          skipped={skipped}
          rest={slots.length - bulk.length}
          phase={guessPhase}
          busy={bulkBusy}
          onToggle={(id) =>
            setSkipped((cur) => {
              const n = new Set(cur)
              if (n.has(id)) n.delete(id)
              else n.add(id)
              return n
            })
          }
          onHot={setHotSlot}
          onReveal={revealSlot}
          onApply={() => void runBulk()}
          onClose={() => {
            setBulkAt(null)
            setHotSlot(null)
          }}
        />
      )}
      {openSlot && opened && (
        <SlotPopover
          key={opened.id}
          day={day}
          slot={opened}
          anchor={openSlot.anchor}
          seg={guesses.get(opened.id)}
          phase={guessPhase}
          snapshot={snapshot}
          openIds={openIds}
          onClose={() => setOpenSlot(null)}
          onDone={(text, undo) => {
            setOpenSlot(null)
            say(text, undo)
            reload()
          }}
        />
      )}
      {openGroup && groupSlots.length > 0 && (
        <GroupPopover
          key={openGroup.ids[0]}
          day={day}
          group={groupSlots}
          word={offLabel(groupSlots, p.workSpans)}
          anchor={openGroup.anchor}
          guesses={guesses}
          phase={guessPhase}
          snapshot={snapshot}
          openIds={openIds}
          onHot={setHotSlot}
          onOne={(id) => {
            const anchor = openGroup.anchor
            setOpenGroup(null)
            setHotSlot(null)
            setOpenSlot({ id, anchor })
          }}
          onClose={() => {
            setOpenGroup(null)
            setHotSlot(null)
          }}
          onDone={(text, undo) => {
            setOpenGroup(null)
            setHotSlot(null)
            say(text, undo)
            reload()
          }}
        />
      )}
      {ignoredAt && ignored.length > 0 && (
        <IgnoredPopover
          day={day}
          anchor={ignoredAt}
          ranges={ignored}
          runs={runs}
          onClose={() => setIgnoredAt(null)}
          onDone={(text) => {
            p.onToast(text)
            void refreshPending()
            reload()
          }}
        />
      )}
      {openClock && clockEntry && (
        <ClockPopover
          key={clockEntry.id}
          day={day}
          clock={clockEntry}
          anchor={openClock.anchor}
          snapshot={snapshot}
          onFocusTask={(el) => {
            setOpenClock(null)
            p.onFocusTask(clockEntry.taskId, el)
          }}
          onClose={() => setOpenClock(null)}
          onDone={(text, undo) => {
            setOpenClock(null)
            say(text, undo)
            reload()
          }}
        />
      )}
    </div>
  )
}

function RunBlock({ r, top, h }: { r: TimelineRun; top: number; h: number }): React.JSX.Element {
  const text = r.kind === 'clock' ? KIND_LABEL.clock : r.label || KIND_LABEL[r.kind]
  return (
    <div
      className={`tc-a k-${r.kind}`}
      style={{ top, height: Math.max(1, h) }}
      title={`${fmtTime(r.start)}–${fmtTime(r.end)} · ${KIND_LABEL[r.kind]}${r.label && r.label !== KIND_LABEL[r.kind] ? ` · ${r.label}` : ''}`}
    >
      {h >= 18 && r.kind !== 'gap' && <span>{text}</span>}
    </div>
  )
}

// ── 「核对秘书猜的」:先看清猜了哪几段、各算给谁,再落 ─────────────────────────

function BulkPopover({
  anchor,
  bulk,
  slots,
  guesses,
  snapshot,
  skipped,
  rest,
  phase,
  busy,
  onToggle,
  onHot,
  onReveal,
  onApply,
  onClose
}: {
  anchor: HTMLElement
  bulk: readonly ReconcileDecision[]
  slots: readonly ReconcileSlot[]
  guesses: ReadonlyMap<string, ReconcileSegment>
  snapshot: TasksSnapshot
  skipped: ReadonlySet<string>
  /** 待对账里**不在**这一批的段数(秘书猜不出 / 猜的那件已办完)—— 说出来,不然 11 段只列 3 段读着像漏了。 */
  rest: number
  /** 秘书猜过没有 —— 没猜过时这一批只有本地判的丢弃建议,标题和那句「另外 N 段」跟着换。 */
  phase: 'idle' | 'loading' | 'ready' | 'error'
  busy: boolean
  onToggle: (segmentId: string) => void
  onHot: (segmentId: string | null) => void
  onReveal: (segmentId: string) => void
  onApply: () => void
  onClose: () => void
}): React.JSX.Element {
  const rows = bulk
    .map((d) => ({ d, s: slots.find((x) => x.id === d.segmentId) }))
    .filter((r): r is { d: ReconcileDecision; s: ReconcileSlot } => !!r.s)
    .sort((a, b) => a.s.start.localeCompare(b.s.start))
  const on = rows.filter((r) => !skipped.has(r.d.segmentId))
  const onMin = on.filter((r) => r.d.action !== 'drop').reduce((n, r) => n + r.s.minutes, 0)
  const onDrop = on.length - on.filter((r) => r.d.action !== 'drop').length
  const titleOf = (id: string | undefined): string => snapshot.tasks.find((t) => t.id === id)?.title || '(无标题)'
  return (
    // 锚在整条时间栏上、往左外侧开:往下开会正好盖住轴上要亮给你看的那几块。
    <AnchoredPopover anchor={anchor} align="beside-left" className="tv-pop tc-pop tc-bulk" onClose={onClose}>
      <div className="tc-pop-h">
        {phase === 'ready' ? '助理猜的' : '建议丢掉的'} <b>{rows.length}</b> 段
      </div>
      <ul className="tc-bulk-list" onMouseLeave={() => onHot(null)}>
        {rows.map(({ d, s }) => {
          const id = d.segmentId
          const checked = !skipped.has(id)
          // guessDecisions 出 assign / drop;别的形状(将来要是有)老实写出来,不编一个标题。
          const to = d.action === 'assign' ? titleOf(d.taskId) : d.action === 'drop' ? `丢掉 · ${dropOf(s, guesses)?.why ?? '不算工时'}` : '(新建)'
          const why = d.action === 'assign' ? guesses.get(id)?.suggestion?.why : undefined
          return (
            <li key={id} className={checked ? '' : 'is-off'} data-slot={id} onMouseEnter={() => onHot(id)}>
              <input type="checkbox" checked={checked} aria-label={`算上 ${fmtTime(s.start)}–${fmtTime(s.end)} 这段`} onChange={() => onToggle(id)} />
              <button type="button" className="tc-bulk-when" title="在轴上找到这一段" onClick={() => onReveal(id)}>
                <b>
                  {fmtTime(s.start)}–{fmtTime(s.end)}
                </b>
                <span>
                  {fmtMinutes(s.minutes)} · {contextLabel(s.context)}
                </span>
              </button>
              <span className={`tc-bulk-to${d.action === 'drop' ? ' is-drop' : ''}`} title={why ? `${to}\n${why}` : to}>
                → {to}
                {why && <em className="tc-bulk-why">{why}</em>}
              </span>
            </li>
          )
        })}
      </ul>
      {rest > 0 && (
        <div className="tc-pop-tip">
          {phase === 'ready' ? `另外 ${rest} 段助理没给出能确认的去向,在轴上点开逐段挑。` : `另外 ${rest} 段还没让助理看 —— 点「让助理猜」,或者在轴上点开逐段挑。`}
        </div>
      )}
      <div className="tc-pop-acts">
        <button type="button" className="tc-btn is-primary" disabled={busy || on.length === 0} onClick={onApply}>
          {busy ? '在落账…' : followLabel(on.length, rows.length, onMin, onDrop)}
        </button>
        <button type="button" className="tc-btn" onClick={onClose}>
          先不
        </button>
      </div>
    </AnchoredPopover>
  )
}

// ── 点开一块:就这一段的对账 ─────────────────────────────────────────────────

function SlotPopover({
  day,
  slot,
  anchor,
  seg,
  phase,
  snapshot,
  openIds,
  onClose,
  onDone
}: {
  day: string
  slot: ReconcileSlot
  anchor: HTMLElement
  seg: ReconcileSegment | undefined
  phase: 'idle' | 'loading' | 'ready' | 'error'
  snapshot: TasksSnapshot
  openIds: ReadonlySet<string>
  onClose: () => void
  onDone: (toast: string, undo?: LedgerUndo) => void
}): React.JSX.Element {
  const [mode, setMode] = useState<'main' | 'pick' | 'new'>('main')
  const [title, setTitle] = useState(() => defaultTitle({ ...slot, lark: [], suggestion: null }))
  const [bind, setBind] = useState(false)
  const [busy, setBusy] = useState(false)
  const [fail, setFail] = useState('')
  const titleIn = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (mode === 'new') {
      titleIn.current?.focus()
      titleIn.current?.select()
    }
  }, [mode])
  // 猜测晚到:新建框还没动过的话,把默认标题换成带 IM 证据的那一版。
  const touched = useRef(false)
  useEffect(() => {
    if (seg && !touched.current) setTitle(defaultTitle(seg))
  }, [seg])

  const sug = seg?.suggestion && openIds.has(seg.suggestion.taskId) ? seg.suggestion : null
  // 没有能确认的去向时,丢弃建议顶上来(休息时间里的离开 / 秘书说不像工作):「确认」= 丢掉。
  const drop = sug ? undefined : seg ? seg.drop : slot.drop
  const sugTitle = sug ? snapshot.tasks.find((t) => t.id === sug.taskId)?.title || '(无标题)' : ''
  const ev = seg ? evidenceLines(seg) : slot.titles
  const time = `${fmtTime(slot.start)}–${fmtTime(slot.end)}`
  // 「以后这个项目都算这件」只对能认出项目的段有意义:电脑上的 Selena,或手机上开着某个项目的对话
  // (主进程 applyOne 用 projectOf 取项目,两种一视同仁)。
  const isSelena = slot.context.kind === 'selena' || (slot.context.kind === 'phone' && !!slot.context.projectId)
  const recency = useMemo(() => lastClocked(snapshot.clocks), [snapshot.clocks])
  // 「改」的候选比「确认」宽:这天开完的会(到点自动 DONE)也得能挑,见 pickableTasksOf。
  const pickable = useMemo(() => pickableTasksOf(snapshot, day), [snapshot, day])
  const titleOf = (id: string): string => snapshot.tasks.find((t) => t.id === id)?.title || '(无标题)'

  const go = async (d: ReconcileDecision, okText: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setFail('')
    const r = await applyOne(day, d)
    setBusy(false)
    if (r.ok) onDone(okText, r.undo)
    else setFail(r.reason)
  }
  const assign = (taskId: string, via: 'binding' | 'model' | 'picked'): void => {
    const withBind = isSelena && bind && via !== 'binding'
    void go(
      { segmentId: slot.id, action: 'assign', taskId, ...(withBind ? { bind: true } : {}) },
      `${fmtMinutes(slot.minutes)}算给了「${titleOf(taskId)}」`
    )
  }

  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tc-pop" onClose={onClose}>
      <div className="tc-pop-h">
        <b>{time}</b> · {fmtMinutes(slot.minutes)} · {contextLabel(slot.context)}
      </div>
      {ev.length > 0 && (
        <ul className="tc-pop-ev">
          {ev.slice(0, 4).map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
      <div className="tc-pop-out">
        {drop && (!seg || phase !== 'loading') ? (
          <>
            建议<b>丢掉</b>
            <span className="tc-via is-drop">{drop.why}</span>
          </>
        ) : phase === 'loading' && !seg ? (
          <span className="tc-mut">助理在看…(可以先自己挑)</span>
        ) : sug ? (
          <>
            算给 <b>{sugTitle}</b>
            <span className={`tc-via${sug.by === 'binding' ? ' is-binding' : ''}`}>{viaLabel(sug)}</span>
            {sug.why && <span className="tc-why">{sug.why}</span>}
          </>
        ) : phase === 'error' ? (
          <span className="tc-mut">助理没猜成 —— 挑一件或者新建</span>
        ) : (
          <span className="tc-mut">助理猜不出来 —— 挑一件或者新建</span>
        )}
      </div>
      {mode === 'main' && (
        <div className="tc-pop-acts" role="group" aria-label={`${time} 这一段怎么算`}>
          <button
            type="button"
            className="tc-act is-primary"
            disabled={(!sug && !drop) || busy}
            aria-label={sug ? `确认:算给「${sugTitle}」` : drop ? `确认:丢掉(${drop.why})` : '确认(没有建议,先用「改」挑一件)'}
            onClick={() => {
              if (sug) assign(sug.taskId, sug.by)
              else if (drop) void go({ segmentId: slot.id, action: 'drop' }, `${time} 这段不算了`)
            }}
          >
            {drop ? '确认丢掉' : '确认'}
          </button>
          <button type="button" className="tc-act" disabled={busy} aria-label="改:另挑一件待办" onClick={() => setMode('pick')}>
            {drop ? '算给…' : '改'}
          </button>
          <button type="button" className="tc-act" disabled={busy} aria-label="新建一件待办来算这一段" onClick={() => setMode('new')}>
            新建
          </button>
          {!drop && (
            <button
              type="button"
              className="tc-act"
              disabled={busy}
              aria-label="丢掉这一段,不算工时"
              onClick={() => void go({ segmentId: slot.id, action: 'drop' }, `${time} 这段不算了`)}
            >
              丢掉
            </button>
          )}
        </div>
      )}
      {mode === 'pick' && <TaskPicker tasks={pickable} recency={recency} onPick={(id) => assign(id, 'picked')} />}
      {mode === 'new' && (
        <form
          className="tc-pop-new"
          onSubmit={(e) => {
            e.preventDefault()
            const t = title.trim()
            if (t) void go({ segmentId: slot.id, action: 'new', title: t }, `新建了「${t}」,记上 ${fmtMinutes(slot.minutes)}`)
          }}
        >
          <input
            ref={titleIn}
            value={title}
            aria-label="新待办的标题"
            placeholder="写个标题"
            onChange={(e) => {
              touched.current = true
              setTitle(e.target.value)
            }}
          />
          <button type="submit" className="tc-act is-primary" disabled={busy || !title.trim()}>
            建并记上
          </button>
        </form>
      )}
      {isSelena && mode !== 'new' && !(sug?.by === 'binding' && mode === 'main') && (
        <label className="tc-pop-bind">
          <input type="checkbox" checked={bind} onChange={(e) => setBind(e.target.checked)} />
          以后这个项目都算这件
        </label>
      )}
      {fail && (
        <div className="tc-err" role="alert">
          没落上:{fail}
        </div>
      )}
      {mode === 'main' && <div className="tc-pop-tip">也可以直接把这一块拖到左边清单里的任一条待办上</div>}
    </AnchoredPopover>
  )
}

// ── 并起来的一整块:整块丢掉 / 整块算给 / 逐段看 ──────────────────────────────────

function GroupPopover({
  day,
  group,
  word,
  anchor,
  guesses,
  phase,
  snapshot,
  openIds,
  onHot,
  onOne,
  onClose,
  onDone
}: {
  day: string
  group: readonly ReconcileSlot[]
  word: string
  anchor: HTMLElement
  guesses: ReadonlyMap<string, ReconcileSegment>
  phase: 'idle' | 'loading' | 'ready' | 'error'
  snapshot: TasksSnapshot
  openIds: ReadonlySet<string>
  onHot: (segmentId: string | null) => void
  onOne: (segmentId: string) => void
  onClose: () => void
  onDone: (toast: string, undo?: LedgerUndo) => void
}): React.JSX.Element {
  const [mode, setMode] = useState<'main' | 'pick'>('main')
  const [busy, setBusy] = useState(false)
  const [fail, setFail] = useState('')
  const recency = useMemo(() => lastClocked(snapshot.clocks), [snapshot.clocks])
  const pickable = useMemo(() => pickableTasksOf(snapshot, day), [snapshot, day])
  const titleOf = (id: string): string => snapshot.tasks.find((t) => t.id === id)?.title || '(无标题)'
  const total = group.reduce((n, s) => n + s.minutes, 0)
  const from = fmtTime(group[0].start)
  const to = fmtTime(group.reduce((m, s) => (s.end > m ? s.end : m), group[0].end))
  // 照办:和「核对秘书猜的」同一套规则(猜了且那件没办完 ⇒ 算给它;有丢弃建议 ⇒ 丢),只是范围限在这一块里。
  // 没去向的段勾不上 —— 点时间单独处理,或者整块算给/整块丢。
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(() => new Set())
  const decisions = useMemo(() => guessDecisions(group, guesses, openIds), [group, guesses, openIds])
  const decOf = useMemo(() => new Map(decisions.map((d) => [d.segmentId, d])), [decisions])
  const picked = decisions.filter((d) => !skipped.has(d.segmentId))
  const pickedDrop = picked.filter((d) => d.action === 'drop').length
  const pickedMin = picked.filter((d) => d.action !== 'drop').reduce((n, d) => n + (group.find((s) => s.id === d.segmentId)?.minutes ?? 0), 0)
  const toggle = (id: string): void =>
    setSkipped((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })

  const run = async (ds: ReconcileDecision[], okText: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setFail('')
    const r = await applyMany(day, ds)
    setBusy(false)
    if ('error' in r) return setFail(r.error)
    if (r.applied === 0) return setFail(r.failed[0]?.reason ?? '一段都没落上,刷新一下再试。')
    onDone(manyText(r, okText), r.undo)
  }

  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tc-pop tc-bulk" onClose={onClose}>
      <div className="tc-pop-h">
        <b>
          {from}–{to}
        </b>{' '}
        · {word} {group.length} 段 · {fmtMinutes(total)}
      </div>
      <ul className="tc-bulk-list" onMouseLeave={() => onHot(null)}>
        {group.map((s) => {
          const g = guesses.get(s.id)
          const sug = g?.suggestion && openIds.has(g.suggestion.taskId) ? g.suggestion : null
          const dr = sug ? undefined : dropOf(s, guesses)
          const out = sug ? `助理猜:${titleOf(sug.taskId)}` : dr ? `建议丢掉 · ${dr.why}` : phase === 'loading' && !g ? '助理在看…' : '—'
          const has = decOf.has(s.id)
          const checked = has && !skipped.has(s.id)
          const when = `${fmtTime(s.start)}–${fmtTime(s.end)}`
          return (
            <li key={s.id} className={checked ? '' : 'is-off'} data-slot={s.id} onMouseEnter={() => onHot(s.id)}>
              <input
                type="checkbox"
                checked={checked}
                disabled={!has || busy}
                aria-label={has ? `照办 ${when} 这段` : `${when} 这段没有去向,点时间单独处理`}
                onChange={() => toggle(s.id)}
              />
              <button type="button" className="tc-bulk-when" title="单独处理这一段" onClick={() => onOne(s.id)}>
                <b>
                  {fmtTime(s.start)}–{fmtTime(s.end)}
                </b>
                <span>
                  {fmtMinutes(s.minutes)} · {contextLabel(s.context)}
                </span>
              </button>
              <span className={`tc-bulk-to${dr ? ' is-drop' : ''}`} title={out}>
                {out}
              </span>
            </li>
          )
        })}
      </ul>
      {mode === 'main' ? (
        // 两行写死:「照办 / 先不」一行(同「核对秘书猜的」),两颗「整块」一行 —— 交给 flex-wrap 的话
        // 主按钮字一长就把「整块丢掉」和「整块算给…」拆到两行。
        <>
          <div className="tc-pop-acts" role="group" aria-label="照助理猜的办">
            <button
              type="button"
              className="tc-act is-primary"
              disabled={busy || picked.length === 0}
              onClick={() => void run(picked, followDoneText(picked.length, pickedDrop, picked.length))}
            >
              {busy
                ? '在落账…'
                : decisions.length === 0
                  ? phase === 'loading'
                    ? '助理在看…'
                    : '没有能照办的'
                  : followLabel(picked.length, group.length, pickedMin, pickedDrop)}
            </button>
            <button type="button" className="tc-act" disabled={busy} onClick={onClose}>
              先不
            </button>
          </div>
          <div className="tc-pop-acts" role="group" aria-label="这一整块一起算">
            <button
              type="button"
              className="tc-act"
              disabled={busy}
              onClick={() => void run(group.map((s) => ({ segmentId: s.id, action: 'drop' })), `${from}–${to} 这 ${group.length} 段不算了`)}
            >
              整块丢掉
            </button>
            <button type="button" className="tc-act" disabled={busy} onClick={() => setMode('pick')}>
              整块算给…
            </button>
          </div>
        </>
      ) : (
        <TaskPicker
          tasks={pickable}
          recency={recency}
          onPick={(id) =>
            void run(
              group.map((s) => ({ segmentId: s.id, action: 'assign', taskId: id })),
              `${fmtMinutes(total)}算给了「${titleOf(id)}」`
            )
          }
        />
      )}
      {fail && (
        <div className="tc-err" role="alert">
          没落上:{fail}
        </div>
      )}
      <div className="tc-pop-tip">点一行的时间单独处理那一段;也可以把整块拖到左边清单里的一条待办上</div>
    </AnchoredPopover>
  )
}

// ── 已丢掉的:看一眼、丢错了找回 ─────────────────────────────────────────────────

/** 一段被丢掉的时间那会儿在干什么:时间线里和它重叠的那几段的名字(去重,最多 3 个)。 */
export function ignoredLabel(range: { start: string; end: string }, runs: readonly TimelineRun[]): string {
  const s = Date.parse(range.start)
  const e = Date.parse(range.end)
  const names: string[] = []
  for (const r of runs) {
    if (r.kind === 'gap' || r.kind === 'clock') continue
    if (Date.parse(r.start) >= e || Date.parse(r.end) <= s) continue
    const n = r.label || KIND_LABEL[r.kind]
    if (n && !names.includes(n)) names.push(n)
  }
  return names.slice(0, 3).join('、') || '采样器没记到'
}

function IgnoredPopover({
  day,
  anchor,
  ranges,
  runs,
  onClose,
  onDone
}: {
  day: string
  anchor: HTMLElement
  ranges: ReadonlyArray<{ start: string; end: string }>
  runs: readonly TimelineRun[]
  onClose: () => void
  onDone: (toast: string) => void
}): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [fail, setFail] = useState('')
  const restore = async (rs: ReadonlyArray<{ start: string; end: string }>, okText: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setFail('')
    const t = await runUndo({ unignore: rs.map((r) => ({ day, start: r.start, end: r.end })) })
    setBusy(false)
    if (t === '撤回了') onDone(okText)
    else setFail(t)
  }
  const mins = (r: { start: string; end: string }): number => Math.round((Date.parse(r.end) - Date.parse(r.start)) / MIN)
  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tc-pop tc-bulk" onClose={onClose}>
      <div className="tc-pop-h">
        这天丢掉的 <b>{ranges.length}</b> 段
      </div>
      <ul className="tc-bulk-list is-group">
        {ranges.map((r) => {
          const time = `${fmtTime(r.start)}–${fmtTime(r.end)}`
          return (
            <li key={r.start + r.end}>
              <span className="tc-bulk-when">
                <b>{time}</b>
                <span>
                  {fmtMinutes(mins(r))} · {ignoredLabel(r, runs)}
                </span>
              </span>
              <button type="button" className="tc-act" disabled={busy} aria-label={`找回 ${time} 这段`} onClick={() => void restore([r], `${time} 找回来了,重新进了待对账`)}>
                找回
              </button>
            </li>
          )
        })}
      </ul>
      {fail && (
        <div className="tc-err" role="alert">
          {fail}
        </div>
      )}
      <div className="tc-pop-acts">
        {ranges.length > 1 && (
          <button type="button" className="tc-btn" disabled={busy} onClick={() => void restore(ranges, `${ranges.length} 段都找回来了`)}>
            全部找回
          </button>
        )}
        <button type="button" className="tc-btn" onClick={onClose}>
          关上
        </button>
      </div>
      <div className="tc-pop-tip">找回的段重新出现在待对账里;已经被别的钟盖住的那几分钟不会再出来。</div>
    </AnchoredPopover>
  )
}

// ── 已记的一块钟:改算给另一件 / 退回待对账 ─────────────────────────────────────

function ClockPopover({
  day,
  clock,
  anchor,
  snapshot,
  onFocusTask,
  onClose,
  onDone
}: {
  day: string
  clock: ClockEntry
  anchor: HTMLElement
  snapshot: TasksSnapshot
  onFocusTask: (anchor: HTMLElement) => void
  onClose: () => void
  onDone: (toast: string, undo?: LedgerUndo) => void
}): React.JSX.Element {
  const [mode, setMode] = useState<'main' | 'pick'>('main')
  const [busy, setBusy] = useState(false)
  const [fail, setFail] = useState('')
  const recency = useMemo(() => lastClocked(snapshot.clocks), [snapshot.clocks])
  const pickable = useMemo(() => pickableTasksOf(snapshot, day).filter((t) => t.id !== clock.taskId), [snapshot, day, clock.taskId])
  const titleOf = (id: string): string => snapshot.tasks.find((t) => t.id === id)?.title || '(无标题)'
  const time = `${fmtTime(clock.start)}–${fmtTime(clock.end as string)}`
  const minutes = Math.round((Date.parse(clock.end as string) - Date.parse(clock.start)) / MIN)

  const edit = async (e: ClockEdit, okText: string): Promise<void> => {
    const api = bridge()
    if (busy || !api) return
    setBusy(true)
    setFail('')
    try {
      const r = await api.editClock(e)
      if (r.ok) onDone(r.returned !== undefined ? `${okText}(回来 ${r.returned} 分钟,其余采样器没记到)` : okText, r.undo)
      else setFail(r.reason ?? '没改成,原因不明。')
    } catch (err) {
      setFail(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
      void refreshPending()
    }
  }

  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tc-pop" onClose={onClose}>
      <div className="tc-pop-h">
        <b>{time}</b> · {fmtMinutes(minutes)} · 记在「{titleOf(clock.taskId)}」
      </div>
      {mode === 'main' ? (
        <div className="tc-pop-acts" role="group" aria-label={`${time} 这段工时怎么改`}>
          <button type="button" className="tc-act is-primary" disabled={busy} onClick={() => setMode('pick')}>
            改算给…
          </button>
          <button
            type="button"
            className="tc-act"
            disabled={busy}
            title="删掉这段工时,采样器记着的那几分钟重新出现成待对账块;一分钟都没记到的不让退(那等于直接删掉)"
            onClick={() => void edit({ clockId: clock.id, op: 'unclock' }, `${time} 退回待对账了`)}
          >
            退回待对账
          </button>
          <button type="button" className="tc-act" disabled={busy} onClick={(e) => onFocusTask(e.currentTarget)}>
            在清单里看
          </button>
        </div>
      ) : (
        <TaskPicker
          tasks={pickable}
          recency={recency}
          onPick={(id) => void edit({ clockId: clock.id, op: 'reassign', taskId: id }, `${time} 改算给了「${titleOf(id)}」`)}
        />
      )}
      {fail && (
        <div className="tc-err" role="alert">
          没改成:{fail}
        </div>
      )}
    </AnchoredPopover>
  )
}
