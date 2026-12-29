// P3:日结对账卡 —— MAIN PROCESS ONLY。
//
// 方案稿:设计文档 §3.2、§3.4。
//
// 采样器记下了「每一分钟在干什么」,时间线(activity-timeline)把**没被任何钟盖住**的分钟切成段。
// 这里做的是最后一步:把这些段摆到他面前,每段带证据和一条建议,他逐段 ✓ / 改 / 丢。
//
//   * `pendingDays()` —— 横幅用,"最近三天还有多少没对上"。**不调模型、不问插件**,
//     随手调都行(渲染层每次收到 pendingChanged 就会调一遍)。
//   * `buildCard(day)` —— 真出卡。先问一遍插件的证据提供者,再给每段一条建议:他确认过的绑定优先,
//     没有才问模型;**一张卡只问一次模型**,所有要猜的段一起给它。
//   * `applyDecisions(day, …)` —— 落账。每条独立成败,失败的带一句"下一步怎么办"回去。
//   * `startReconcileTrigger()` —— 出卡时机:离开一小时以上回来 / 早上开机。
//
// 刻意的取舍:
//  * **猜错比不猜坏**(fail-closed,同 task-autotag.ts 文件头):模型给的 id 不在候选里、
//    回包解析不了、调用抛错,一律当"没建议"。对账卡上一条错的建议,他要先看出它错、再改;
//    空着的那条他只需要选一下。
//  * **消息正文只进 prompt**:证据提供者回的 notes(他发的消息正文)用来让模型判归属,不进卡、
//    不落盘、不打日志、不进缓存(§5「隐私边界」)。卡上能看到的只有 items 那份会话名 / 文档标题。
//  * **建议只缓存在内存里**,key = 天 + 段 id + 段 end:重复打开同一张卡不重复烧模型;段变长了
//    (end 变了 —— 今天还在长的最后一段)才重猜。重启就丢,代价是重启后第一次出卡多一次调用。
//  * 绑定不由这里判(`boundTaskFor` 只认 selena 项目绑定,规则在 activity-bindings)。这里只在
//    他点 ✓ 且勾了"以后都算这件"时调 `bindProject` 落一条。

import { join } from 'path'
import { app, powerMonitor } from 'electron'
import type {
  ActivityContext,
  ClockEditResult,
  ActivityEvidence,
  LarkEvidence,
  LedgerUndo,
  LedgerUndoResult,
  ReconcileApplyResult,
  ReconcileCard,
  ReconcileDecision,
  ReconcilePending,
  ReconcileSegment,
  ActivityTimelineView
} from '../shared/activity'
import { restVerdict, workPending } from '../shared/activity-rest'
import { CH } from '../shared/api/channels'
import { isCalendarTask } from '../shared/butler'
import { DEFAULT_WORK_SPANS, type WorkSpan } from '../shared/task-capacity'
import type { ClockEntry, OrgTask, TasksSnapshot } from '../shared/tasks'
import { bindProject, boundTaskFor } from './activity-bindings'
import { habitLookup, noteDecisions } from './activity-habits'
import { readDay, segmentDay, type TimelineSegment } from './activity-timeline'
import { annotateLedger, timelineViewForDay } from './activity-view'
import { askOnce } from './ask-once'
import { hasJsonObject } from '../shared/json-reply'
import { AWAY_LOCKED_S, presenceOf, type Presence } from './clock-autopilot'
import { broadcast } from './fanout'
import { externalEvidenceBetween, provideEvidence, type ActivityEvidenceWindow } from './evidence-sources'
import { modelUnconfiguredWarning } from './model-config'
import { notifyEvent } from './notify-event'
import { listProjects } from './projects'
import { readJson, writeJsonAtomic } from './store-file'
import { stripUrls } from './task-autotag'
import { getSchedPrefs } from './task-sched-prefs'
import { addTask, addTimeEntry, getSnapshot, reassignClockEntries, removeTask, removeTimeEntries } from './tasks'

// ── 常量 ────────────────────────────────────────────────────────────────────

/** 横幅看几天:今天 + 往前这么多天。再早的他多半记不清了,出卡也只是让他对着一堆证据发呆。 */
export const PENDING_LOOKBACK_DAYS = 2
/** 卡最多能开到多早 —— 和时间线的保留期(采样器 KEEP_DAYS)对齐,再早的时间线已经删了。 */
export const CARD_MAX_AGE_DAYS = 30
/** 段前后各放宽这么多去找证据:消息常常是切到聊天软件之前/之后那一下发的。 */
export const EVIDENCE_PAD_MS = 5 * 60_000
/** 每段最多带几条证据(契约:`ReconcileSegment.evidence` 最多 8 条)。 */
export const MAX_EVIDENCE_PER_SEGMENT = 8
/** 出卡前问插件证据提供者(`evidence.provide`)合计最多等多久。超了就不等 —— 卡用已经攒下的证据先出,别让他对着转圈。 */
export const EVIDENCE_PROVIDE_TIMEOUT_MS = 8_000
/** 一次调用判一整张卡,段多时比 classify 的 12s 要宽一些。超时 ⇒ 全部没建议,卡照出。 */
export const SUGGEST_TIMEOUT_MS = 25_000
/** 候选待办上限。再多 prompt 就长到模型开始乱指了,而且最近没碰过的那些本来就不太可能。 */
export const MAX_CANDIDATES = 40
/** 一次最多让模型判几段;多出来的段没建议(一天三十段以上的话,卡本身就该先合一合了)。 */
export const MAX_SEGMENTS_TO_GUESS = 30
/** 每段给模型看几条他发的消息、每条截多长。只是"在聊什么"的线索,不需要全文。 */
const MAX_MSGS_PER_SEGMENT = 6
const MAX_MSG_CHARS = 80
const MAX_TITLE_CHARS = 80
const MAX_NOTES_CHARS = 120
/** 新建待办的标题上限。 */
export const MAX_NEW_TITLE = 200
/** 一次提交最多处理几条决定(UNTRUSTED,防一个巨大的数组把主进程拖住)。 */
export const MAX_DECISIONS = 200
/** ignored 存储里每天最多留几条(UNTRUSTED 文件,防被撑爆)。 */
const MAX_IGNORED_PER_DAY = 500

/** 触发器:离开这么久回来才出卡(方案 §3.4「第一次离开超过 1 小时」)。 */
export const LONG_AWAY_MS = 60 * 60_000
/** 没对上的总分钟数到这个数才值得打断他一次 —— 零零碎碎十来分钟不值一张横幅。 */
export const MIN_NOTIFY_MINUTES = 15
/** 触发器多久看一次人在不在。离开一小时的判定,一分钟的粒度足够。 */
export const TRIGGER_TICK_MS = 60_000
/** 启动后多久检查一次(覆盖「第二天早上开机」—— 那种情况下触发器从来没见过他离开)。 */
export const BOOT_CHECK_DELAY_MS = 2 * 60_000

// ── 日期 ────────────────────────────────────────────────────────────────────

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 本地日期 `YYYY-MM-DD`。和采样器的 `minuteKey` 前 10 位同一个口径(本地时间)。 */
export function localDay(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** `YYYY-MM-DD` → 那天本地零点(ms)。格式不对或者日期不存在(2 月 30 日)⇒ null。 */
function dayStartMs(day: string): number | null {
  const m = DAY_RE.exec(day)
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  // 往返一次:`new Date(2026, 1, 30)` 会被悄悄挪到 3 月 2 日,不往返就会把一个不存在的日子当真。
  return localDay(d.getTime()) === day ? d.getTime() : null
}

/** 往前数 n 个**日历日**的那天(用 setDate 而不是减 n×24h:夏令时那天不是 24 小时)。 */
function dayMinus(now: number, n: number): string {
  const d = new Date(now)
  d.setDate(d.getDate() - n)
  return localDay(d.getTime())
}

/** 这一天能不能出卡:格式对、日子存在、不在未来、不早于 30 天前。 */
export function isCardDay(day: string, now: number): boolean {
  if (dayStartMs(day) === null) return false
  // 同格式的日期串按字典序比就是按时间比。
  return day <= localDay(now) && day >= dayMinus(now, CARD_MAX_AGE_DAYS)
}

/** 当天分钟数 → `HH:MM`。 */
function fmtMin(min: number): string {
  return `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`
}

function hhmm(iso: string): string {
  const d = new Date(iso)
  return Number.isFinite(d.getTime()) ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}` : '??:??'
}

// ── ignored 存储 ─────────────────────────────────────────────────────────────
//
// 他点了「丢」的段:`userData/activity/ignored.json`,`{ [day]: [{start, end}] }`。
// segmentDay 会把这些区间盖掉,于是丢过的段不再出现在卡上、也不再算进横幅的分钟数。
// 文件是 UNTRUSTED(手改、写坏、旧版本),读的时候逐条校验,坏的条目扔掉、不连坐整个文件。

type Ignored = Record<string, Array<{ start: string; end: string }>>

function ignoredPath(): string {
  return join(app.getPath('userData'), 'activity', 'ignored.json')
}

function isIsoInstant(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v))
}

/** 校验 + 归一。导出给测试。 */
export function coerceIgnored(raw: unknown): Ignored {
  const out: Ignored = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [day, list] of Object.entries(raw as Record<string, unknown>)) {
    if (dayStartMs(day) === null || !Array.isArray(list)) continue
    const keep: Array<{ start: string; end: string }> = []
    for (const r of list) {
      if (!r || typeof r !== 'object') continue
      const { start, end } = r as Record<string, unknown>
      if (!isIsoInstant(start) || !isIsoInstant(end) || !(Date.parse(end) > Date.parse(start))) continue
      keep.push({ start, end })
      if (keep.length >= MAX_IGNORED_PER_DAY) break
    }
    if (keep.length) out[day] = keep
  }
  return out
}

function readIgnored(): Ignored {
  // readJson 永不抛:文件不在 ⇒ coerce(null);坏了 ⇒ 另存一份 .corrupt 再降级成空。
  return readJson(ignoredPath(), coerceIgnored)
}

/** 某天被丢掉的区间(给 segmentDay 用)。读不到 ⇒ []。 */
export function ignoredFor(day: string): Array<{ start: string; end: string }> {
  return (readIgnored()[day] ?? []).map((r) => ({ ...r }))
}

/** 写回时顺手删掉 30 天前的日期 —— 那些天的时间线已经删了,留着这几行没有任何东西会读。 */
export function pruneIgnored(all: Ignored, now: number): Ignored {
  const cutoff = dayMinus(now, CARD_MAX_AGE_DAYS)
  const out: Ignored = {}
  for (const [day, list] of Object.entries(all)) if (day >= cutoff) out[day] = list
  return out
}

function addIgnored(day: string, range: { start: string; end: string }, now: number): boolean {
  const all = readIgnored()
  const list = all[day] ?? []
  if (!list.some((r) => r.start === range.start && r.end === range.end)) list.push(range)
  all[day] = list.slice(-MAX_IGNORED_PER_DAY)
  return writeJsonAtomic(ignoredPath(), pruneIgnored(all, now))
}

/** 撤销「丢掉」:把这些区间从那天的 ignored 里拿掉(按起止精确匹配,和 addIgnored 存的同一份)。 */
function removeIgnored(ranges: ReadonlyArray<{ day: string; start: string; end: string }>, now: number): boolean {
  const all = readIgnored()
  for (const r of ranges) {
    const list = all[r.day]
    if (!list) continue
    const kept = list.filter((x) => !(x.start === r.start && x.end === r.end))
    if (kept.length) all[r.day] = kept
    else delete all[r.day]
  }
  return writeJsonAtomic(ignoredPath(), pruneIgnored(all, now))
}

// ── 休息时间 ─────────────────────────────────────────────────────────────────

/** 设置里的工作时间段。读不到就用默认(10:00–12:30、14:00–19:00)。 */
function workSpansNow(): readonly WorkSpan[] {
  try {
    return getSchedPrefs().workSpans
  } catch {
    return DEFAULT_WORK_SPANS
  }
}

/** 休息时间里的离开段 ⇒ 规则给的「建议丢掉」(见 shared/activity-rest.ts)。 */
function ruleDrop(seg: Pick<TimelineSegment, 'start' | 'minutes' | 'context'>, spans: readonly WorkSpan[]): ReconcileSegment['drop'] {
  const v = restVerdict(seg, spans)
  return v ? { by: 'rule', why: v.why } : undefined
}

/**
 * 本地就能判的「建议丢掉」:休息时间里的离开(规则)优先,其次是他习惯性丢掉的来源。
 * `habit` 由调用方一次读好传进来(见 activity-habits.ts 的 habitLookup)。
 */
function localDrop(
  seg: Pick<TimelineSegment, 'start' | 'minutes' | 'context'>,
  spans: readonly WorkSpan[],
  habit: ReturnType<typeof habitLookup>
): ReconcileSegment['drop'] {
  return ruleDrop(seg, spans) ?? habit(seg)
}

// ── 段 ──────────────────────────────────────────────────────────────────────

function segmentsOf(day: string, snap: TasksSnapshot, now: number): TimelineSegment[] {
  return segmentDay(readDay(day), snap.clocks, ignoredFor(day), now)
}

/**
 * 最近几天还有没对上的段的那些天(今天 + 往前 2 天)。
 *
 * ⚠️ 这里**只许**读本地:时间线文件 + 待办快照 + ignored。渲染层把它当"随手调"的接口
 * (每次 pendingChanged 都会调),一旦在这里调了模型或插件,横幅每刷一次就烧一次。
 */
export async function pendingDays(): Promise<ReconcilePending[]> {
  const now = Date.now()
  let snap: TasksSnapshot
  try {
    snap = getSnapshot()
  } catch {
    return []
  }
  const out: ReconcilePending[] = []
  const spans = workSpansNow()
  const habit = habitLookup(spans, now)
  for (let i = PENDING_LOOKBACK_DAYS; i >= 0; i--) {
    const day = dayMinus(now, i)
    try {
      const segs = segmentsOf(day, snap, now)
      if (!segs.length) continue
      const dropSegs = segs.filter((s) => localDrop(s, spans, habit))
      out.push({
        day,
        segments: segs.length,
        minutes: segs.reduce((n, s) => n + s.minutes, 0),
        ...(dropSegs.length ? { suggestDrop: { segments: dropSegs.length, minutes: dropSegs.reduce((n, s) => n + s.minutes, 0) } } : {})
      })
    } catch {
      /* 一天读坏了不连坐另外两天 */
    }
  }
  return out
}

/**
 * 时间线查看的 IPC 出口:原样的时间线 + 每段在对账口径下的去向 + 这一天卡上有几段。
 * 和 `pendingDays` 一样**只读本地**(时间线面板每分钟刷一次)。标注算挂了就退回不带标注的时间线。
 */
export function timelineForDay(day: string): ActivityTimelineView {
  const view = timelineViewForDay(day)
  const now = Date.now()
  if (!isCardDay(day, now)) return view
  try {
    const snap = getSnapshot()
    const titles = new Map(snap.tasks.map((t) => [t.id, t.title]))
    const segs = segmentsOf(day, snap, now)
    const ignored = ignoredFor(day)
    const out = annotateLedger(view, segs, snap.clocks, ignored, (id) => titles.get(id) ?? '(已删除的待办)', now)
    const names = segs.some((s) => projectOf(s.context)) ? projectNames() : new Map<string, string>()
    const spans = workSpansNow()
    const habit = habitLookup(spans, now)
    out.ignored = ignored.sort((a, b) => a.start.localeCompare(b.start))
    out.slots = segs.map((s) => {
      const drop = localDrop(s, spans, habit)
      return { id: s.id, start: s.start, end: s.end, minutes: s.minutes, context: withProjectName(s.context, names), titles: s.titles, ...(drop ? { drop } : {}) }
    })
    return out
  } catch (e) {
    console.warn(`[reconcile] 时间线标注失败 ${day}:${(e as Error).message}`)
    return view
  }
}

// ── 候选待办 ─────────────────────────────────────────────────────────────────

/**
 * 能被算工时的待办:没完成、没在回收站。按"最近计过时"排,最近没计过的按新建时间排,取前 40 条。
 *
 * "没完成"用的是 `workflow.active`(和 clock-autopilot / task-autotag 同一个判法):
 * shared/tasks.ts 里没有现成的"是否完成" helper,工作流是可配的,只有 active 列表说了算。
 *
 * **日历会议排在最后,而且只留 `day` 当天的**:他的待办池里 93 条有 92 条是外部日历同步的会议,
 * 同步来的会多半一直挂在 TODO —— 不压下去,40 个名额几乎全是会,真正的非会议待办反而挤不进来。
 * 不整个排除,是因为「会后跟进」那段算给当天那场会是说得通的;别的日子的会没有这个理由。
 */
export function candidateTasks(snap: Pick<TasksSnapshot, 'tasks' | 'clocks' | 'workflow'>, cap = MAX_CANDIDATES, day?: string): OrgTask[] {
  const active = new Set(snap.workflow.active)
  const lastClock = new Map<string, number>()
  for (const c of snap.clocks) {
    const at = Date.parse(c.end ?? c.start)
    if (Number.isFinite(at) && at > (lastClock.get(c.taskId) ?? -Infinity)) lastClock.set(c.taskId, at)
  }
  const created = (t: OrgTask): number => {
    const v = Date.parse(t.createdAt)
    return Number.isFinite(v) ? v : 0
  }
  const onDay = (t: OrgTask): boolean => {
    if (!day) return true
    const at = t.scheduled ? Date.parse(t.scheduled) : NaN
    return Number.isFinite(at) && localDay(at) === day
  }
  return snap.tasks
    .filter((t) => !t.deletedAt && active.has(t.state) && (!isCalendarTask(t) || onDay(t)))
    .sort(
      (a, b) =>
        Number(isCalendarTask(a)) - Number(isCalendarTask(b)) ||
        (lastClock.get(b.id) ?? -Infinity) - (lastClock.get(a.id) ?? -Infinity) ||
        created(b) - created(a)
    )
    .slice(0, cap)
}

// ── 启发式(2026-11-18)────────────────────────────────────────────────────────
//
// 用户:「1. 小时间段(10 分钟内)可能是忘记开启任务的时间,没有更好的结果时可以猜后面一个任务;
// 2. 根据浏览器内容、IM 聊天者 / 群名称猜是否和项目有关联,可以归属到项目上」。
// 两条都**先喂给模型**当线索(prompt 里的「前后」「线索」两行),模型给不出结果时再由本地兜底
// (`localGuess`)。兜底的建议 `by` 仍是 `model`,`via` 写清是哪条启发式、`why` 写一句理由 ——
// 卡上看得出这条不是模型看了证据给的。

/** 多短算「短段」。 */
export const SHORT_SEG_MIN = 10
/** 钟和段之间隔多久以内算「紧挨着」(段是没被钟盖住的分钟,正常就是首尾相接;留一点采样误差)。 */
export const NEIGHBOR_GAP_MS = 2 * 60_000

export interface Neighbors {
  prev?: { taskId: string; end: string }
  next?: { taskId: string; start: string }
}

/**
 * 紧挨着这一段的前一段钟 / 后一段钟。只认还在、不是日历会议的待办 —— 会议的钟是到点自动开的,
 * 不存在「忘了开」;会前那几分钟算给会也说不通。纯函数,导出给测试。
 */
export function neighborsOf(seg: Pick<TimelineSegment, 'start' | 'end'>, clocks: readonly ClockEntry[], tasks: readonly OrgTask[]): Neighbors {
  const s = Date.parse(seg.start)
  const e = Date.parse(seg.end)
  const ok = new Set(tasks.filter((t) => !t.deletedAt && !isCalendarTask(t)).map((t) => t.id))
  const out: Neighbors = {}
  let prevAt = -Infinity
  let nextAt = Infinity
  for (const c of clocks) {
    if (!ok.has(c.taskId)) continue
    const cs = Date.parse(c.start)
    const ce = c.end === null ? Infinity : Date.parse(c.end)
    if (Number.isFinite(ce) && Math.abs(ce - s) <= NEIGHBOR_GAP_MS && ce > prevAt) {
      prevAt = ce
      out.prev = { taskId: c.taskId, end: c.end as string }
    }
    if (Number.isFinite(cs) && Math.abs(cs - e) <= NEIGHBOR_GAP_MS && cs < nextAt) {
      nextAt = cs
      out.next = { taskId: c.taskId, start: c.start }
    }
  }
  return out
}

/** 能被「提到」的项目:名字 + (非托管项目的)目录名。 */
export interface ProjectRef {
  id: string
  name: string
  terms: string[]
}
export interface ProjectHit {
  projectId: string
  name: string
  /** 在哪儿提到的:「窗口标题」「网站」「会话「xx」」…… */
  where: string
  /** 项目名下在办的那件(boundTaskFor 的判法)。 */
  taskId: string
}

const ASCII_WORD = /[a-z0-9]/
/** 名字太泛的不认:默认名「项目 3」、两个字母以内的英文、一个字的中文。 */
function usableTerm(t: string): boolean {
  if (/^项目\s*\d+$/.test(t)) return false
  return /[^\x00-\x7f]/.test(t) ? t.length >= 2 : t.length >= 3
}
/** `text` 里有没有 `term`(都已小写)。英文按词边界:selena 认 selena-node / Selena · PR,不认 selenaria。 */
export function mentions(text: string, term: string): boolean {
  let i = text.indexOf(term)
  while (i !== -1) {
    const before = text[i - 1]
    const after = text[i + term.length]
    const ascii = !/[^\x00-\x7f]/.test(term)
    if (!ascii || ((!before || !ASCII_WORD.test(before)) && (!after || !ASCII_WORD.test(after)))) return true
    i = text.indexOf(term, i + 1)
  }
  return false
}

/** 一段的「能提到项目」的文字,带出处。 */
function evidenceTexts(g: Pick<GuessInput, 'seg' | 'context' | 'evidence' | 'messages'>): Array<{ text: string; where: string }> {
  const out: Array<{ text: string; where: string }> = []
  for (const t of g.seg.titles) out.push({ text: t, where: `窗口标题「${clip(stripUrls(t), 40)}」` })
  if (g.context.kind === 'browser' && g.context.host) out.push({ text: g.context.host, where: `网站 ${g.context.host}` })
  if (g.context.kind === 'vc' && g.context.topic) out.push({ text: g.context.topic, where: `视频会「${clip(g.context.topic, 40)}」` })
  if (g.context.kind === 'app') out.push({ text: g.context.app, where: `应用 ${g.context.app}` })
  for (const e of g.evidence) {
    const src = e.source ?? ''
    out.push({ text: e.label, where: e.kind === 'doc' ? `${src}文档「${clip(e.label, 40)}」` : e.kind === 'msg' ? `${src}会话「${clip(e.label, 30)}」` : `${src}「${clip(e.label, 30)}」` })
  }
  for (const m of g.messages) out.push({ text: m.chat, where: `会话「${clip(m.chat, 30)}」` })
  return out
}

/**
 * 证据里提到了哪些项目(只留名下有在办待办的)。纯函数,导出给测试。
 * `taskOf(projectId)` = 那个项目名下该算给的待办;null = 名下没有在办的,提到了也没处可算。
 */
export function projectMentions(
  g: Pick<GuessInput, 'seg' | 'context' | 'evidence' | 'messages'>,
  projects: readonly ProjectRef[],
  taskOf: (projectId: string) => string | null
): ProjectHit[] {
  const texts = evidenceTexts(g).map((x) => ({ ...x, text: x.text.toLowerCase() }))
  const out: ProjectHit[] = []
  for (const p of projects) {
    const hit = texts.find((x) => p.terms.some((t) => mentions(x.text, t)))
    if (!hit) continue
    const taskId = taskOf(p.id)
    if (taskId) out.push({ projectId: p.id, name: p.name, where: hit.where, taskId })
  }
  return out
}

function projectRefs(): ProjectRef[] {
  try {
    return listProjects().projects.map((p) => {
      const terms = new Set<string>()
      const name = p.name.trim().toLowerCase()
      if (usableTerm(name)) terms.add(name)
      // 托管项目的目录名是自动生成的 id,不是给人认的
      const base = p.kind === 'managed' ? '' : (p.dir.split(/[\\/]/).filter(Boolean).pop() ?? '').toLowerCase()
      if (base && usableTerm(base)) terms.add(base)
      return { id: p.id, name: p.name, terms: [...terms] }
    }).filter((p) => p.terms.length)
  } catch {
    return []
  }
}

/**
 * 本地兜底:模型没给出去向(说了 null / 没问成 / 没轮上)时,按两条启发式补一条。
 * 先看项目(有证据),再看前后(只凭位置)。`active` = 还能算工时的待办。纯函数,导出给测试。
 */
export function localGuess(
  g: Pick<GuessInput, 'seg' | 'context' | 'neighbors' | 'projects'>,
  active: ReadonlySet<string>,
  titleOf: (taskId: string) => string
): NonNullable<ReconcileSegment['suggestion']> | null {
  const ps = (g.projects ?? []).filter((p) => active.has(p.taskId))
  const tasks = new Set(ps.map((p) => p.taskId))
  if (ps.length && tasks.size === 1) {
    const p = ps[0]
    return { taskId: p.taskId, by: 'model', via: 'project', why: `${p.where}提到了项目「${p.name}」` }
  }
  if (g.seg.minutes > SHORT_SEG_MIN || g.context.kind === 'away') return null
  const { prev, next } = g.neighbors ?? {}
  if (prev && next && prev.taskId === next.taskId && active.has(next.taskId)) {
    return { taskId: next.taskId, by: 'model', via: 'neighbor', why: `只有 ${g.seg.minutes} 分钟,夹在「${titleOf(next.taskId)}」的两段钟中间 —— 多半是中途停了钟` }
  }
  if (next && active.has(next.taskId)) {
    return { taskId: next.taskId, by: 'model', via: 'neighbor', why: `只有 ${g.seg.minutes} 分钟,紧挨着后面的「${titleOf(next.taskId)}」—— 多半是忘了开钟` }
  }
  return null
}

// ── prompt ───────────────────────────────────────────────────────────────────

/** 一段喂给模型的料。`messages` 是正文 —— 只在拼 prompt 的这一刻存在。 */
export interface GuessInput {
  seg: TimelineSegment
  context: ActivityContext
  evidence: ActivityEvidence[]
  messages: Array<{ at: string; chat: string; text: string }>
  /** 紧挨着这一段的钟(见 neighborsOf)。 */
  neighbors?: Neighbors
  /** 证据里提到的 Selena 项目,和它名下在办的那件(见 projectMentions)。 */
  projects?: ProjectHit[]
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n)}…` : one
}

function describeContext(ctx: ActivityContext): string {
  switch (ctx.kind) {
    case 'selena':
      return `在 Selena 里做项目「${ctx.projectName ?? ctx.projectId}」`
    case 'browser':
      return ctx.host ? `浏览器 ${ctx.app},网站 ${ctx.host}` : `浏览器 ${ctx.app}`
    case 'im':
      return ctx.label ? `IM「${ctx.label}」在前台` : 'IM 在前台'
    case 'vc':
      return ctx.topic ? `视频会「${ctx.topic}」` : '视频会'
    case 'app':
      return `应用 ${ctx.app}`
    case 'away':
      return ctx.unsampled
        ? `离开电脑(其中 ${ctx.unsampled} 分钟电脑上没有记录:睡着了或 Selena 没开)`
        : '离开电脑(锁屏或长时间没操作)'
    case 'phone':
      return ctx.projectId ? `离开电脑,在手机上用 Selena 做项目「${ctx.projectName ?? ctx.projectId}」` : '离开电脑,在手机上用 Selena(没打开具体对话)'
  }
}

/**
 * 拼 prompt。候选和段都用短别名(T1… / S1…)而不是真 id:
 *  · 模型抄长 id 会抄错一两个字符,抄错的 id 只能当 null —— 白白浪费一条本来对的判断;
 *  · 回包只认别名,别名表在我们手里,"给出不在候选里的 id"就成了一次查表失败,判据只有一处。
 */
export function buildSuggestPrompt(
  inputs: readonly GuessInput[],
  candidates: readonly OrgTask[],
  spans: readonly WorkSpan[] = DEFAULT_WORK_SPANS
): { prompt: string; segAlias: Map<string, string>; taskAlias: Map<string, string> } {
  const segAlias = new Map<string, string>() // S1 → 段 id
  const taskAlias = new Map<string, string>() // T1 → 待办 id
  const aliasOf = new Map<string, string>() // 待办 id → T1
  const taskLines: string[] = []
  const titleOf = (id: string): string => clip(stripUrls(candidates.find((t) => t.id === id)?.title ?? ''), 40) || '(无标题)'
  candidates.forEach((t, i) => {
    const a = `T${i + 1}`
    taskAlias.set(a, t.id)
    aliasOf.set(t.id, a)
    // ⚠️ 标题/备注都要剥 URL:会议链接里带登录票据 `disposable_login_token`(见 task-autotag.ts 的 stripUrls)。
    const title = clip(stripUrls(t.title), MAX_TITLE_CHARS) || '(无标题)'
    const notes = t.notes ? clip(stripUrls(t.notes), MAX_NOTES_CHARS) : ''
    taskLines.push(`- ${a}:${title}${notes ? `(备注:${notes})` : ''}`)
  })
  const segBlocks: string[] = []
  inputs.forEach((g, i) => {
    const a = `S${i + 1}`
    segAlias.set(a, g.seg.id)
    const lines = [`[${a}] ${hhmm(g.seg.start)}–${hhmm(g.seg.end)},${g.seg.minutes} 分钟`, `  在干什么:${describeContext(g.context)}`]
    if (g.seg.titles.length) lines.push(`  窗口标题:${g.seg.titles.map((t) => clip(stripUrls(t), MAX_TITLE_CHARS)).join(' / ')}`)
    // 按来源分行(来源名是生产方给的显示名,原样说给模型听)。
    const bySource = new Map<string, ActivityEvidence[]>()
    for (const e of g.evidence) {
      const k = e.source || '其他来源'
      bySource.set(k, [...(bySource.get(k) ?? []), e])
    }
    for (const [src, es] of bySource) {
      lines.push(`  ${src}:${es.map((e) => `${hhmm(e.at)} ${e.kind === 'doc' ? '打开文档' : e.kind === 'msg' ? '和' : ''}「${clip(e.label, 40)}」${e.kind === 'msg' ? '聊天' : ''}`).join(';')}`)
    }
    const ref = (id: string): string => {
      const a = aliasOf.get(id)
      return a ? `${a}「${titleOf(id)}」` : `「${titleOf(id)}」`
    }
    const nb = g.neighbors
    if (nb?.prev || nb?.next) {
      const parts: string[] = []
      if (nb.prev) parts.push(`前面接着 ${ref(nb.prev.taskId)}的钟(${hhmm(nb.prev.end)} 停)`)
      if (nb.next) parts.push(`后面紧跟 ${ref(nb.next.taskId)}的钟(${hhmm(nb.next.start)} 开)`)
      lines.push(`  前后:${parts.join(',')}`)
    }
    for (const p of g.projects ?? []) lines.push(`  线索:${p.where}提到了项目「${clip(p.name, 30)}」,它名下在办的是 ${ref(p.taskId)}`)
    if (g.messages.length) {
      lines.push('  他发的消息:')
      for (const m of g.messages.slice(0, MAX_MSGS_PER_SEGMENT)) {
        lines.push(`    ${hhmm(m.at)} 发给「${clip(m.chat, 30)}」:${clip(stripUrls(m.text), MAX_MSG_CHARS)}`)
      }
    }
    segBlocks.push(lines.join('\n'))
  })
  const prompt = [
    '你是一个工时归属助手。下面是一个人某一天电脑上的几段活动,这些时间没有记到任何待办上。',
    '请判断每一段最可能是在做「候选待办」里的哪一件。',
    '规则:',
    '- 只能从候选待办里选,写它的编号(T1、T2…)。',
    '- 证据(项目名、网站、窗口标题、IM 会话/文档、他发的消息)和某件待办明确对得上才选;对不上、拿不准就写 null。',
    '- 宁可不选也不要猜错:猜错的工时他得自己去改,比空着更麻烦。',
    '- 「离开电脑」的段:人不在电脑前,只能靠 IM 证据(和谁聊、看了哪篇文档、他发的消息)判断;没有这类证据就写 null。',
    '- 「在手机上用 Selena」的段:他锁着电脑、拿手机驱动 Selena 干活。这是工作,哪怕在工作时间以外也**不要**写 DROP;说了项目就按项目选,没说项目就看其他证据,对不上写 null。',
    '- 「线索」说窗口标题 / 网站 / IM 会话或群名里提到了某个项目:这段多半在做那个项目,优先考虑它名下的那件。',
    `- 「前后」是紧挨着这一段的钟。${SHORT_SEG_MIN} 分钟以内的短段多半是忘了开钟或中途停了钟:证据对不上别的待办时,算给紧跟在后面的那件(前后是同一件就算给它)。`,
    `- 他的工作时间是 ${spans.map((w) => `${fmtMin(w.start)}–${fmtMin(w.end)}`).join('、') || '(没设)'}。`,
    '- 明显是休息、不是工作的段写 "DROP":工作时间以外(下班后、夜里、午饭)的娱乐 / 购物 / 视频 / 私人聊天,或者整段对不上任何工作的零碎操作。工作时间以内的段,除非证据明确是私事,不要写 DROP。',
    '- 严格输出 JSON,每段一个键,形如 {"S1": "T3", "S2": null, "S3": "DROP"},不要任何其他文字。',
    '',
    '候选待办:',
    ...taskLines,
    '',
    '活动段:',
    ...segBlocks
  ].join('\n')
  return { prompt, segAlias, taskAlias }
}

/**
 * 解析回包 → 段 id → 待办 id | null。
 *
 * fail-closed:不是 JSON / 不是对象 ⇒ 全 null;值不是字符串、不在别名表里 ⇒ 这一段 null。
 * 模型偶尔会直接抄真 id 而不是别名(它看不到真 id,但万一),也一律不认 —— 判据只有别名表一处。
 */
export function parseSuggestions(raw: string, segAlias: ReadonlyMap<string, string>, taskAlias: ReadonlyMap<string, string>): Map<string, string | null> {
  // 值可能是 DROP_GUESS(模型回了 "DROP")—— 它不是任何待办 id(真 id 里不会有 NUL)。
  const out = new Map<string, string | null>()
  for (const segId of segAlias.values()) out.set(segId, null)
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first === -1 || last <= first) return out
  let obj: unknown
  try {
    obj = JSON.parse(raw.slice(first, last + 1))
  } catch {
    return out
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out
  for (const [alias, segId] of segAlias) {
    const v = (obj as Record<string, unknown>)[alias]
    if (typeof v === 'string' && v.trim().toUpperCase() === 'DROP') {
      out.set(segId, DROP_GUESS)
      continue
    }
    const taskId = typeof v === 'string' ? taskAlias.get(v.trim()) : undefined
    out.set(segId, taskId ?? null)
  }
  return out
}

/** 「模型说这段该丢」在缓存 / parseSuggestions 里的记号。NUL 开头,不可能和真待办 id 撞。 */
export const DROP_GUESS = '\u0000drop'

/** 模型丢弃建议的理由(它只回 DROP,不说为什么 —— 写一句老实话)。 */
const MODEL_DROP_WHY = '助理看着不像工作'

// ── 出卡 ────────────────────────────────────────────────────────────────────

/**
 * 模型建议的缓存:天 → (段 id + '|' + 段 end → 待办 id | null)。
 *
 * 只缓存"模型真回了话"的结果(含它说 null 的)。没配模型、超时、抛错**不缓存**:那是这一次没问成,
 * 不是模型判了"对不上",下次打开卡应该再问。
 */
const suggestionCache = new Map<string, Map<string, string | null>>()
/** 同一天的卡正在出 ⇒ 后来的那次等它出完再走(那时缓存已经热了),免得连点两下烧两次模型。 */
const inflight = new Map<string, Promise<ReconcileCard>>()

const cacheKey = (seg: TimelineSegment): string => `${seg.id}|${seg.end}`

/** 测试用。 */
export function _resetReconcileForTest(): void {
  suggestionCache.clear()
  inflight.clear()
  trigger.lastHereAt = null
  trigger.lastSig = null
  trigger.checking = false
}

function projectNames(): Map<string, string> {
  try {
    return new Map(listProjects().projects.map((p) => [p.id, p.name]))
  } catch {
    return new Map()
  }
}

/**
 * 这一段归哪个 Selena 项目:桌面上的 selena 段,或者手机上打开着某段对话的 phone 段(2026-11-22)。
 * 两种段的项目是同一个意思 —— 名字、绑定建议、「以后这个项目都算这件」都按它走。
 */
function projectOf(ctx: ActivityContext): string | null {
  if (ctx.kind === 'selena') return ctx.projectId || null
  if (ctx.kind === 'phone') return ctx.projectId || null
  return null
}

/**
 * 模型回 DROP 时听不听。手机段不听(2026-11-22):那是他锁着电脑在手机上干活,提示词里已经说了别丢,
 * 这里是兜底 —— 模型偶尔不照办,而建议丢掉一段真实工时的代价是他得自己发现再找回来。
 * 他自己反复丢某个来源形成的习惯(`localDrop` 的 habit)不受这条管:那是他的意思,不是模型的。
 */
function modelMayDrop(seg: TimelineSegment): boolean {
  return seg.context.kind !== 'phone'
}

function withProjectName(ctx: ActivityContext, names: ReadonlyMap<string, string>): ActivityContext {
  if (ctx.kind !== 'selena' && ctx.kind !== 'phone') return ctx
  const id = projectOf(ctx)
  const name = id ? names.get(id) : undefined
  return name ? { ...ctx, projectName: name } : { ...ctx }
}

function evidenceFor(seg: TimelineSegment, provided: readonly ActivityEvidence[]): ActivityEvidence[] {
  try {
    const s = Date.parse(seg.start)
    const e = Date.parse(seg.end)
    const from = s - EVIDENCE_PAD_MS
    const to = e + EVIDENCE_PAD_MS
    // 两路:插件平时推来的、出卡前现拉的。
    const pulled = provided.filter((x) => {
      const t = Date.parse(x.at)
      return t >= from && t <= to
    })
    return [...externalEvidenceBetween(from, to), ...pulled].slice(0, MAX_EVIDENCE_PER_SEGMENT)
  } catch {
    return []
  }
}

/** 旧字段 `ReconcileSegment.lark`:只留旧 iOS 包认得的 msg / doc 两种,去掉它不认的 `source`。 */
export function legacyLarkEvidence(es: readonly ActivityEvidence[]): LarkEvidence[] {
  const out: LarkEvidence[] = []
  for (const e of es) if (e.kind === 'msg' || e.kind === 'doc') out.push({ at: e.at, kind: e.kind, label: e.label })
  return out
}

/** 问一次模型。返回 null = 这一次没问成(没配 / 抛错 / 超时)—— 和"问了,它说 null"区分开。 */
async function askModel(inputs: readonly GuessInput[], candidates: readonly OrgTask[], spans: readonly WorkSpan[]): Promise<Map<string, string | null> | null> {
  const slot = 'tasktag' as const
  // 和 classify.ts 同一套:网关账号这一格没配模型 ⇒ 提前退出并留一句可查的话,别让网关的 400
  // 被下面那个 catch 吞得一个字不剩。⚠️ 这里和 askOnce 必须是**同一个** slot 变量。
  const warn = modelUnconfiguredWarning(slot, { slot })
  if (warn) {
    console.warn(`[reconcile:${slot}] ${warn}`)
    return null
  }
  const { prompt, segAlias, taskAlias } = buildSuggestPrompt(inputs, candidates, spans)
  try {
    const answer = await askOnce(slot, prompt, { timeoutMs: SUGGEST_TIMEOUT_MS, maxTurns: 1, allowedTools: [], accept: hasJsonObject })
    return parseSuggestions(answer, segAlias, taskAlias)
  } catch (e) {
    // ⚠️ 只打错误本身,prompt 里有他的消息正文,一个字都不许进日志。
    console.warn(`[reconcile] 建议没拿到(${inputs.length} 段):${(e as Error).message}`)
    return null
  }
}

async function buildCardNow(day: string): Promise<ReconcileCard> {
  const empty: ReconcileCard = { day, segments: [] }
  const now = Date.now()
  if (!isCardDay(day, now)) return empty
  // 先问一遍插件的证据提供者(§3.3「日结前一次」,整天的窗口,前后放宽),最多等 8s:证据少一点的卡
  // 也比转圈的卡强。提供者回的 notes(他发的消息正文之类)只活到这个函数返回。
  const t0 = dayStartMs(day)
  const window: ActivityEvidenceWindow | null = t0 === null ? null : { from: t0 - EVIDENCE_PAD_MS, to: t0 + 24 * 3600_000 + EVIDENCE_PAD_MS }
  const provided = window ? await provideEvidence(window.from, window.to, EVIDENCE_PROVIDE_TIMEOUT_MS) : { items: [], notes: [] }

  const snap = getSnapshot()
  const segs = segmentsOf(day, snap, now)
  if (!segs.length) return empty
  // 段 / 待办变化之后缓存里的旧日子没人读了;只留卡能开的那 30 天,防它跟着 app 运行时长涨。
  for (const d of suggestionCache.keys()) if (!isCardDay(d, now)) suggestionCache.delete(d)

  const names = projectNames()
  const liveIds = new Set(snap.tasks.filter((t) => !t.deletedAt).map((t) => t.id))
  const activeStates = new Set(snap.workflow.active)
  const activeIds = new Set(snap.tasks.filter((t) => !t.deletedAt && activeStates.has(t.state)).map((t) => t.id))
  const cache = suggestionCache.get(day) ?? new Map<string, string | null>()
  const spans = workSpansNow()
  const habit = habitLookup(spans, now)
  const refs = projectRefs()
  const boundOf = new Map<string, string | null>()
  const taskOfProject = (projectId: string): string | null => {
    if (!boundOf.has(projectId)) {
      let id: string | null = null
      try {
        id = boundTaskFor({ kind: 'selena', projectId }, snap)
      } catch {
        /* 绑定那层坏了就当没有 */
      }
      boundOf.set(projectId, id)
    }
    return boundOf.get(projectId) ?? null
  }

  // 启发式要用的料先备好:前后的钟、证据里提到的项目。它们指向的待办要保证在候选里 ——
  // 候选只取最近计过时的 40 条,紧挨着的那件 / 项目名下那件不在里面的话,模型想选也选不了。
  const info = segs.map((seg) => {
    const context = withProjectName(seg.context, names)
    const evidence = evidenceFor(seg, provided.items)
    const neighbors = neighborsOf(seg, snap.clocks, snap.tasks)
    const projects = projectOf(context) ? [] : projectMentions({ seg, context, evidence, messages: [] }, refs, taskOfProject)
    return { seg, context, evidence, neighbors, projects }
  })
  const candidates = candidateTasks(snap, MAX_CANDIDATES, day)
  const extra = new Set<string>()
  for (const x of info) {
    for (const id of [x.neighbors.prev?.taskId, x.neighbors.next?.taskId, ...x.projects.map((p) => p.taskId)]) if (id && activeIds.has(id)) extra.add(id)
  }
  for (const t of snap.tasks) if (extra.has(t.id) && !candidates.some((c) => c.id === t.id)) candidates.push(t)
  const candidateIds = new Set(candidates.map((t) => t.id))
  const titleOf = (id: string): string => snap.tasks.find((t) => t.id === id)?.title || '(无标题)'

  const out: ReconcileSegment[] = []
  const toGuess: GuessInput[] = []
  for (const { seg, context, evidence, neighbors, projects } of info) {
    let suggestion: ReconcileSegment['suggestion'] = null
    let drop: ReconcileSegment['drop'] = undefined
    let bound: string | null
    try {
      // 手机段的项目和桌面 selena 段同一个意思,绑定按项目查(`boundTaskFor` 本身只认 selena:
      // 实时开钟也在用它,而手机那一分钟不该替他开钟,见 activity-autoclock 规则 1)。
      const pid = context.kind === 'phone' ? projectOf(context) : null
      bound = context.kind === 'phone' ? (pid ? taskOfProject(pid) : null) : boundTaskFor(context, snap)
    } catch {
      bound = null // 绑定那层坏了就当没绑,往下走模型 —— 不能因此出不了卡
    }
    if (bound && liveIds.has(bound)) {
      suggestion = { taskId: bound, by: 'binding' }
    } else if ((drop = localDrop(seg, spans, habit))) {
      // 休息时间里的离开段 / 他习惯性丢掉的来源:本地直接建议丢掉,不占模型的名额。
    } else if (cache.has(cacheKey(seg))) {
      // 缓存命中也要再核一遍:猜的那件可能在这期间被办完 / 删掉了,那就不该再推荐它。
      const hit = cache.get(cacheKey(seg))
      if (hit === DROP_GUESS) drop = modelMayDrop(seg) ? { by: 'model', why: MODEL_DROP_WHY } : undefined
      else suggestion = hit && candidateIds.has(hit) ? { taskId: hit, by: 'model' } : null
    } else if (candidates.length && toGuess.length < MAX_SEGMENTS_TO_GUESS) {
      toGuess.push({ seg, context, evidence, messages: [], neighbors, projects })
    }
    out.push({ id: seg.id, start: seg.start, end: seg.end, minutes: seg.minutes, context, titles: [...seg.titles], evidence, lark: legacyLarkEvidence(evidence), suggestion, ...(drop ? { drop } : {}) })
  }

  if (toGuess.length) {
    // 他发的消息:一次查整段时间范围,再按时间落进各段(含前后 5 分钟)。正文只活在 toGuess 里,
    // 这个函数一返回就没了 —— 卡里、缓存里、日志里都没有它。
    const msgs: Array<{ at: string; chat: string; text: string }> = provided.notes.map((n) => ({ at: n.at, chat: n.where, text: n.text }))
    for (const g of toGuess) {
      const s = Date.parse(g.seg.start) - EVIDENCE_PAD_MS
      const e = Date.parse(g.seg.end) + EVIDENCE_PAD_MS
      g.messages = msgs.filter((m) => {
        const at = Date.parse(m.at)
        return at >= s && at < e && typeof m.text === 'string'
      })
      // 他发消息的会话名也可能提到项目(「selena 开发群」);补一遍。
      if (g.messages.length && !projectOf(g.context)) g.projects = projectMentions(g, refs, taskOfProject)
    }
    const guessed = await askModel(toGuess, candidates, spans)
    if (guessed) {
      for (const g of toGuess) {
        const taskId = guessed.get(g.seg.id) ?? null
        cache.set(cacheKey(g.seg), taskId)
        const row = out.find((r) => r.id === g.seg.id)
        if (row && taskId === DROP_GUESS) {
          if (modelMayDrop(g.seg)) row.drop = { by: 'model', why: MODEL_DROP_WHY }
        } else if (row && taskId && candidateIds.has(taskId)) row.suggestion = { taskId, by: 'model' }
      }
      suggestionCache.set(day, cache)
    }
  }
  // 模型没给出去向的(说了 null / 没问成 / 没轮上 / 缓存里是 null):启发式兜底。
  const byId = new Map(info.map((x) => [x.seg.id, x]))
  const toGuessById = new Map(toGuess.map((g) => [g.seg.id, g]))
  for (const row of out) {
    if (row.suggestion || row.drop) continue
    const x = toGuessById.get(row.id) ?? byId.get(row.id)
    if (!x) continue
    const guess = localGuess(x, activeIds, titleOf)
    if (guess && candidateIds.has(guess.taskId)) row.suggestion = guess
  }
  return { day, segments: out }
}

/**
 * 建某一天的对账卡。day 必须是最近 30 天内的 `YYYY-MM-DD`,否则空卡。**永不抛**。
 */
export async function buildCard(day: string): Promise<ReconcileCard> {
  if (typeof day !== 'string') return { day: '', segments: [] }
  const prev = inflight.get(day)
  if (prev) await prev.catch(() => undefined)
  const p = buildCardNow(day).catch((e: unknown) => {
    console.warn(`[reconcile] 出卡失败 ${day}:${(e as Error).message}`)
    return { day, segments: [] } as ReconcileCard
  })
  inflight.set(day, p)
  try {
    return await p
  } finally {
    if (inflight.get(day) === p) inflight.delete(day)
  }
}

// ── 落账 ────────────────────────────────────────────────────────────────────

const GONE = '这段已经不在了(可能已经被记过),刷新一下对账卡看看。'

/** 校验一条决定的形状。不认识的 ⇒ null。 */
export function coerceDecision(raw: unknown): ReconcileDecision | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const segmentId = o['segmentId']
  if (typeof segmentId !== 'string' || !segmentId || segmentId.length > 64) return null
  switch (o['action']) {
    case 'assign': {
      const taskId = o['taskId']
      if (typeof taskId !== 'string' || !taskId || taskId.length > 128) return null
      return { segmentId, action: 'assign', taskId, bind: o['bind'] === true }
    }
    case 'new': {
      const title = typeof o['title'] === 'string' ? o['title'].trim().slice(0, MAX_NEW_TITLE) : ''
      return title ? { segmentId, action: 'new', title } : null
    }
    case 'drop':
      return { segmentId, action: 'drop' }
    default:
      return null
  }
}

/** addTimeEntry 的 reason → 一句人话,带下一步。 */
export function timeEntryReason(
  r: ReturnType<typeof addTimeEntry>,
  taskId: string,
  tasks: readonly Pick<OrgTask, 'id' | 'title'>[]
): string {
  switch (r.reason) {
    case 'not-found':
      return '这件待办找不到了(可能刚被删掉),换一件再记。'
    case 'trashed':
      return '这件待办在回收站里,先恢复它或者换一件。'
    case 'invalid-range':
      return '这段的起止时间不对,没法记。刷新一下对账卡再试。'
    case 'too-long':
      return '这段超过 12 小时,一次记不进去。拆成几段到待办里手动补。'
    case 'overlap': {
      const w = r.overlapWith
      if (!w) return '和已经记过的工时撞了。先到待办里看看那段,再回来记。'
      const title = tasks.find((t) => t.id === w.taskId)?.title ?? '另一件待办'
      if (w.end === null) return `「${title}」从 ${hhmm(w.start)} 起正在计时,和这段撞了。先停掉那个钟,再回来记这段。`
      const who = w.taskId === taskId ? '这件待办自己' : `「${title}」`
      return `${who}在 ${hhmm(w.start)}–${hhmm(w.end)} 已经记过一段,和这段撞了。先到待办里改掉那段,再回来记。`
    }
    default:
      return '没记上,原因不明。到待办里手动补一下。'
  }
}

/**
 * 按他的选择落账。`decisions` 是 UNTRUSTED。每条独立成败。**永不抛**。
 *
 * 段是**现算**的(不信渲染层传来的起止时间):卡开着的这段时间里,他可能已经手动补过、别的窗口
 * 已经提交过,现算一遍才知道这段还在不在。代价是今天还在长的最后一段会按"此刻"的 end 记,
 * 比卡上显示的多几分钟 —— 那几分钟本来也是同一件事。
 */
export async function applyDecisions(day: string, decisions: unknown): Promise<ReconcileApplyResult> {
  const result: ReconcileApplyResult = { applied: 0, failed: [] }
  if (!Array.isArray(decisions)) return result
  const now = Date.now()
  const idOf = (raw: unknown): string => {
    const v = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['segmentId'] : undefined
    return typeof v === 'string' ? v.slice(0, 64) : ''
  }
  if (typeof day !== 'string' || !isCardDay(day, now)) {
    for (const d of decisions.slice(0, MAX_DECISIONS)) result.failed.push({ segmentId: idOf(d), reason: '日期不对或者太久以前了,只能对最近 30 天的账。' })
    return result
  }

  let snap: TasksSnapshot
  let segs: TimelineSegment[]
  try {
    snap = getSnapshot()
    segs = segmentsOf(day, snap, now)
  } catch {
    for (const d of decisions.slice(0, MAX_DECISIONS)) result.failed.push({ segmentId: idOf(d), reason: '读不到这天的记录,稍后再试。' })
    return result
  }
  const byId = new Map(segs.map((s) => [s.id, s]))
  const seen = new Set<string>()
  const habitNotes: Array<{ seg: TimelineSegment; dropped: boolean }> = []
  const undo: Required<Pick<LedgerUndo, 'removeClocks' | 'unignore' | 'trashTasks'>> = { removeClocks: [], unignore: [], trashTasks: [] }

  decisions.forEach((raw, i) => {
    if (i >= MAX_DECISIONS) {
      result.failed.push({ segmentId: idOf(raw), reason: '一次提交的太多了,剩下的刷新后再提交一次。' })
      return
    }
    const d = coerceDecision(raw)
    if (!d) {
      result.failed.push({ segmentId: idOf(raw), reason: '这条选择不完整(没选待办,或者新待办没写标题)。' })
      return
    }
    // 同一段在一次提交里出现两次:段表是提交前现算的,第一条落账之后它就不在了,第二条照旧表
    // 走会把同一段时间记两次(drop + assign 的组合更会两边都生效)。
    if (seen.has(d.segmentId)) {
      result.failed.push({ segmentId: d.segmentId, reason: '同一段在这次提交里选了两次,只按第一次算。' })
      return
    }
    seen.add(d.segmentId)
    const seg = byId.get(d.segmentId)
    if (!seg) {
      result.failed.push({ segmentId: d.segmentId, reason: GONE })
      return
    }
    try {
      const r = applyOne(day, d, seg, snap, now)
      if (typeof r === 'string') {
        result.failed.push({ segmentId: d.segmentId, reason: r })
      } else {
        result.applied++
        habitNotes.push({ seg, dropped: d.action === 'drop' })
        if (r.clockId) undo.removeClocks.push(r.clockId)
        if (r.ignored) undo.unignore.push(r.ignored)
        if (r.createdTaskId) undo.trashTasks.push(r.createdTaskId)
      }
    } catch {
      result.failed.push({ segmentId: d.segmentId, reason: '没记上,出了点意外。稍后再试一次。' })
    }
  })

  if (result.applied) result.undo = undo
  if (habitNotes.length) noteDecisions(habitNotes, workSpansNow(), now)
  try {
    broadcast(CH.activity.pendingChanged, null)
  } catch {
    /* 横幅晚一点刷新而已 */
  }
  return result
}

/** 落上一条之后,撤回它要用的那几样。 */
interface Applied {
  clockId?: string
  ignored?: { day: string; start: string; end: string }
  createdTaskId?: string
}

/** 落一条。成功回撤回要用的东西,失败回原因(字符串)。 */
function applyOne(day: string, d: ReconcileDecision, seg: TimelineSegment, snap: TasksSnapshot, now: number): string | Applied {
  const selenaProject = projectOf(seg.context)
  switch (d.action) {
    case 'drop':
      return addIgnored(day, { start: seg.start, end: seg.end }, now) ? { ignored: { day, start: seg.start, end: seg.end } } : '没存下来(写文件失败),稍后再试。'
    case 'assign': {
      const task = snap.tasks.find((t) => t.id === d.taskId)
      if (task?.deletedAt) return '这件待办在回收站里,先恢复它或者换一件。'
      const r = addTimeEntry(d.taskId, seg.start, seg.end)
      if (!r.ok) return timeEntryReason(r, d.taskId, snap.tasks)
      // 绑定只对 selena 段有意义(浏览器 / IM / 其他 App 没有"项目"可绑)。绑不上不算这条失败:
      // 工时已经记上了,那才是他要的;绑定只是"下次省一步"。
      if (d.bind && selenaProject && !bindProject(selenaProject, d.taskId)) {
        console.warn(`[reconcile] 绑定没落上 ${selenaProject} → ${d.taskId}`)
      }
      return r.entry ? { clockId: r.entry.id } : {}
    }
    case 'new': {
      // selena 段新建时带上 projectId —— 那个字段就是绑定本身(§3.2:复用 OrgTask.projectId)。
      const task = addTask(selenaProject ? { title: d.title, projectId: selenaProject } : { title: d.title })
      const r = addTimeEntry(task.id, seg.start, seg.end)
      if (!r.ok) return `待办「${task.title}」已经建好了,但时间没记上:${timeEntryReason(r, task.id, [...snap.tasks, task])}`
      return { ...(r.entry ? { clockId: r.entry.id } : {}), createdTaskId: task.id }
    }
  }
}

// ── 撤回 / 改钟(2026-11-18)──────────────────────────────────────────────────
//
// 用户:「分配一项后,目前没有改的入口,有可能误选需要重新分配」。两条路:
//  · 落完马上后悔 —— toast 上的「撤销」把 applyDecisions 回的 `undo` 原样送回来;
//  · 过一阵才发现 —— 时间栏上点那块钟的「改」:改算给另一件(reassignClockEntries),
//    或者退回待对账(删掉这条钟;采样器记着的那几分钟会重新出现成待对账块)。

const MAX_UNDO_ITEMS = 200

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128
function list<T>(v: unknown, ok: (x: unknown) => x is T): T[] {
  return Array.isArray(v) ? v.filter(ok).slice(0, MAX_UNDO_ITEMS) : []
}
const isRange = (x: unknown): x is { day: string; start: string; end: string } => {
  const o = x as Record<string, unknown> | null
  return !!o && typeof o === 'object' && typeof o['day'] === 'string' && dayStartMs(o['day']) !== null && isIsoInstant(o['start']) && isIsoInstant(o['end'])
}
const isClockAdd = (x: unknown): x is { taskId: string; start: string; end: string } => {
  const o = x as Record<string, unknown> | null
  return !!o && typeof o === 'object' && isStr(o['taskId']) && isIsoInstant(o['start']) && isIsoInstant(o['end'])
}
const isReassign = (x: unknown): x is { clockId: string; taskId: string } => {
  const o = x as Record<string, unknown> | null
  return !!o && typeof o === 'object' && isStr(o['clockId']) && isStr(o['taskId'])
}

/**
 * 照单撤回。`raw` 是 UNTRUSTED。顺序固定:改挂 → 删钟 → 删新建的待办 → 拿回丢掉的 → 补回钟
 * (删新建待办之前钟得先删掉;补回钟放最后,免得和还没删的那条撞)。**永不抛**。
 */
export function undoLedger(raw: unknown): LedgerUndoResult {
  const failed: string[] = []
  const u = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const now = Date.now()
  try {
    for (const r of list(u['reassign'], isReassign)) {
      const snap = getSnapshot()
      const c = snap.clocks.find((x) => x.id === r.clockId)
      if (!c) {
        failed.push('有一段工时已经不在了。')
        continue
      }
      if (c.taskId === r.taskId) continue
      const res = reassignClockEntries(c.taskId, r.taskId, [r.clockId])
      if (!res.ok) failed.push(reassignReason(res.reason))
    }
    const rm = list(u['removeClocks'], isStr)
    if (rm.length) {
      const res = removeTimeEntries(rm)
      for (const x of res.refused) failed.push(x.reason === 'active' ? '有一段钟还在走,先停掉再撤。' : x.reason === 'synced' ? '会议同步来的工时撤不掉。' : '有一段工时已经不在了。')
    }
    for (const id of list(u['trashTasks'], isStr)) {
      const res = removeTask(id)
      if (!res.ok && res.reason !== 'trashed') failed.push('新建的那条待办没删掉,到清单里手动删一下。')
    }
    const un = list(u['unignore'], isRange)
    if (un.length && !removeIgnored(un, now)) failed.push('「丢掉」没撤回来(写文件失败)。')
    for (const a of list(u['addClocks'], isClockAdd)) {
      const res = addTimeEntry(a.taskId, a.start, a.end)
      if (!res.ok) failed.push(timeEntryReason(res, a.taskId, getSnapshot().tasks))
    }
  } catch (e) {
    failed.push(`撤回中途出错:${(e as Error).message}`)
  }
  try {
    broadcast(CH.activity.pendingChanged, null)
  } catch {
    /* 同上 */
  }
  return { ok: failed.length === 0, failed }
}

function reassignReason(r: string | undefined): string {
  switch (r) {
    case 'to-not-found':
      return '要改去的那件待办找不到了。'
    case 'to-trashed':
      return '要改去的那件待办在回收站里,先恢复它或者换一件。'
    case 'from-trashed':
      return '这段工时挂在回收站里的待办上,先恢复那条再改。'
    case 'active-clock':
      return '这只钟还在走,先停掉再改。'
    case 'same-task':
      return '已经算在这件上了。'
    default:
      return '没改成,这段工时可能已经不在了。'
  }
}

/** 去掉这条钟之后,`was` 这段时间里有多少分钟会回到待对账(跨午夜的两天都算)。 */
function returnedMinutes(was: { start: string; end: string }, clockId: string, snap: TasksSnapshot, now: number): number {
  const s = Date.parse(was.start)
  const e = Date.parse(was.end)
  const days = new Set([localDay(s), localDay(e - 1)])
  const clocks = snap.clocks.filter((c) => c.id !== clockId)
  let n = 0
  for (const day of days) {
    if (!isCardDay(day, now)) continue
    for (const seg of segmentDay(readDay(day), clocks, ignoredFor(day), now)) {
      const a = Math.max(s, Date.parse(seg.start))
      const b = Math.min(e, Date.parse(seg.end))
      if (b > a) n += Math.round((b - a) / 60_000)
    }
  }
  return n
}

/** 时间栏上对一块钟动手。`raw` 是 UNTRUSTED。**永不抛**。 */
export function editClock(raw: unknown): ClockEditResult {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const clockId = o['clockId']
  if (!isStr(clockId)) return { ok: false, reason: '不知道要改哪一段。' }
  let result: ClockEditResult
  try {
    const snap = getSnapshot()
    const c = snap.clocks.find((x) => x.id === clockId)
    if (!c) return { ok: false, reason: '这段工时已经不在了,刷新一下。' }
    if (c.end === null) return { ok: false, reason: '这只钟还在走,先停掉再改。' }
    if (c.id.startsWith(`${c.taskId}#`)) return { ok: false, reason: '这是会议同步来的工时,改了下次同步还会长回来。' }
    // ⚠️ getSnapshot 给的是引擎里的活对象,reassign 会就地改 c.taskId —— 撤回要的「原来那件」必须先抄下来。
    const was = { taskId: c.taskId, start: c.start, end: c.end }
    if (o['op'] === 'reassign') {
      const to = o['taskId']
      if (!isStr(to)) return { ok: false, reason: '没选要改去哪件。' }
      const res = reassignClockEntries(was.taskId, to, [clockId])
      result = res.ok ? { ok: true, undo: { reassign: [{ clockId, taskId: was.taskId }] } } : { ok: false, reason: reassignReason(res.reason) }
    } else if (o['op'] === 'unclock') {
      // 先模拟一遍:去掉这条钟之后,这段时间会不会重新出现成待对账块。采样器没记到的(手动补的钟、
      // 那天 Selena 没开、超过 30 天时间线已删)退回去就凭空没了 —— 那不是「退回」,是删除,不在这儿做。
      const back = returnedMinutes(was, clockId, snap, Date.now())
      if (back === 0) return { ok: false, reason: '这段时间采样器没记到东西,退回后不会出现在待对账里,等于直接删掉。真要删,到清单里那件待办上删这段工时。' }
      const res = removeTimeEntries([clockId])
      const total = Math.round((Date.parse(was.end) - Date.parse(was.start)) / 60_000)
      result = res.removed.length
        ? { ok: true, undo: { addClocks: [{ taskId: was.taskId, start: was.start, end: was.end }] }, ...(back < total ? { returned: back } : {}) }
        : { ok: false, reason: '没删掉,这段工时可能已经不在了。' }
    } else {
      return { ok: false, reason: '不认识的操作。' }
    }
  } catch (e) {
    return { ok: false, reason: `出错了:${(e as Error).message}` }
  }
  try {
    broadcast(CH.activity.pendingChanged, null)
  } catch {
    /* 同上 */
  }
  return result
}

// ── 触发器 ───────────────────────────────────────────────────────────────────
//
// 方案 §3.4:「每天第一次离开超过 1 小时、或者第二天早上第一次回来时出一张卡」。
// 实现上两件事是一件:记住最后一次「在」的时刻,下次「在」时距离它 ≥ 60 分钟 ⇒ 刚从长离开回来。
// 过夜(合盖睡眠,定时器整晚没跑)天然落在这条里:醒来第一跳看到的间隔就是一整夜。
// 「早上开机」(app 是新起的,从没见过他)由启动后 2 分钟那一次检查兜住。

interface TriggerState {
  /** 最后一次判定为「在」的时刻(ms)。null = 这次启动以来还没见过他。 */
  lastHereAt: number | null
  /** 上一次通知的 pending 签名。同一份 pending 不说第二遍。 */
  lastSig: string | null
  checking: boolean
}

const trigger: TriggerState = { lastHereAt: null, lastSig: null, checking: false }

/** 纯函数:这一跳是不是"刚从长离开回来"。 */
export function returnedFromLongAway(lastHereAt: number | null, now: number, presence: Presence): boolean {
  return presence === 'here' && lastHereAt !== null && now - lastHereAt >= LONG_AWAY_MS
}

/** pending 的身份:天 + 段数 + 分钟数(扣掉建议丢掉的)。三样都一样 = 同一份账,说过就不再说。 */
export function pendingSignature(pending: readonly ReconcilePending[]): string {
  return pending
    .map((p) => ({ day: p.day, ...workPending(p) }))
    .filter((p) => p.segments > 0)
    .map((p) => `${p.day}:${p.segments}:${p.minutes}`)
    .join('|')
}

/** 纯函数:这份 pending 要不要通知。夜里锁屏、午饭这类建议丢掉的分钟不算数。 */
export function planNotice(pending: readonly ReconcilePending[], lastSig: string | null): { notify: boolean; sig: string } {
  const sig = pendingSignature(pending)
  const minutes = pending.reduce((n, p) => n + workPending(p).minutes, 0)
  return { notify: minutes >= MIN_NOTIFY_MINUTES && sig !== lastSig, sig }
}

function fmtMinutes(m: number): string {
  return m < 60 ? `${m} 分钟` : m % 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分钟` : `${m / 60} 小时`
}

function dayLabel(day: string, now: number): string {
  if (day === localDay(now)) return '今天'
  if (day === dayMinus(now, 1)) return '昨天'
  if (day === dayMinus(now, 2)) return '前天'
  const m = DAY_RE.exec(day)
  return m ? `${Number(m[2])} 月 ${Number(m[3])} 日` : day
}

/** 通知的文案。纯函数,导出给测试。pending 至少一条。 */
export function noticeText(pending: readonly ReconcilePending[], now: number): { key: string; title: string; body: string } {
  const sorted = pending
    .map((p) => ({ day: p.day, ...workPending(p) }))
    .filter((p) => p.segments > 0)
    .sort((a, b) => (a.day < b.day ? -1 : 1))
  const minutes = sorted.reduce((n, p) => n + p.minutes, 0)
  const segments = sorted.reduce((n, p) => n + p.segments, 0)
  const days = sorted.map((p) => dayLabel(p.day, now)).join('、')
  return {
    key: `reconcile:${sorted[0]?.day ?? localDay(now)}`,
    title: `有 ${fmtMinutes(minutes)}还没记到待办上`,
    body: `${days}共 ${segments} 段、${fmtMinutes(minutes)}没有计时。到「待办」里打开对账卡,逐段确认算给哪件就行。`
  }
}

/** 查一次,该通知就通知。**永不抛**。 */
export async function checkPendingAndNotify(now = Date.now()): Promise<void> {
  if (trigger.checking) return
  trigger.checking = true
  try {
    const pending = await pendingDays()
    const plan = planNotice(pending, trigger.lastSig)
    if (!plan.notify) return
    trigger.lastSig = plan.sig
    const text = noticeText(pending, now)
    // ⚠️ 不填 `attentionItem`:`reconcile:<day>` 不是任何一条 attention 条目的 id,填了会让
    //    这条通知一记进 🔔 就被 resolveHandled 判成已读(见 notify-event.ts 那段警告)。
    notifyEvent({ key: text.key, level: 'warn', title: text.title, body: text.body, target: { kind: 'tasks' } })
    broadcast(CH.activity.pendingChanged, null)
    console.log(`[reconcile] 出卡提醒:${plan.sig}`)
  } catch {
    /* 提醒丢一次,下次回来再说 */
  } finally {
    trigger.checking = false
  }
}

function readPresence(): Presence {
  try {
    return presenceOf(powerMonitor.getSystemIdleTime(), powerMonitor.getSystemIdleState(AWAY_LOCKED_S))
  } catch {
    return 'unclear' // 读不到 ⇒ 不知道 ⇒ 既不更新"最后在"也不触发
  }
}

/** 一跳。presence 可注入(测试)。**永不抛**。 */
export async function tickReconcileTrigger(now = Date.now(), presence: Presence = readPresence()): Promise<void> {
  const back = returnedFromLongAway(trigger.lastHereAt, now, presence)
  if (presence === 'here') trigger.lastHereAt = now
  if (back) await checkPendingAndNotify(now)
}

let started = false

/** 出卡时机(离开 ≥1h 回来)的检测;到点发通知 + 推 pendingChanged。幂等。只在 macOS 上起。 */
export function startReconcileTrigger(): void {
  if (started) return
  started = true
  // 时间线只有 mac 上的采样器在写,别的平台永远是空的 —— 起了定时器也只是空转。
  if (process.platform !== 'darwin') return
  setInterval(() => void tickReconcileTrigger(), TRIGGER_TICK_MS)
  setTimeout(() => void checkPendingAndNotify(), BOOT_CHECK_DELAY_MS)
}
