// Renderer-side helpers for the task manager. Pure functions over the shared shapes
// (source registry, durations, clocktable aggregation, period windows, agenda bucketing,
// date↔input conversion). No heavy deps — safe to import from App (titlebar clock pill)
// and the lazy Tasks view alike.
//
// ⚠️ 来源登记表(名字/色档/画哪枚图标)住在 `@shared/task-sources` —— **手机端画的是同一枚
// 图标**,而它不许 import 渲染层(boundary 单测),所以两端只能共用 shared 那一份。这里这一层
// 只干一件事:把 shared 的 glyph **名字**换成 glyph **组件**(那张表在 ./task-source-glyphs,
// 刻意不是 ./glyphs:后者 import ui-shared,而 ui-shared 在模块顶层读 `window.api.platform`,
// 拉进来就等于"导入这个 helper 必须先有 Electron 环境")。
// 新增一个来源只改 shared 那个文件 —— `GLYPH_COMPONENTS` 是 `Record<GlyphName, …>`,漏配当场
// 类型报错,不会像当年 butler 那样静默掉进兜底。

import type { ComponentType } from 'react'
import type { ClockEntry, ClockReport, OrgTask, TasksSnapshot, TaskWorkflow } from '../../shared/tasks'
import { taskTags } from '../../shared/tasks'
import { SOURCE_KINDS, sourceInfo, type SourceLike, type SourceTone } from '../../shared/task-sources'
import { projectOf, type TaskProject } from '../../shared/task-sched'
import { isPlacedTask, spanEndDay, spanOf } from '../../shared/task-capacity'
import { GLYPH_COMPONENTS } from './task-source-glyphs'

// ── data-source registry (req 4: manual / external calendar / daily AI summary / …) ──

export type { SourceTone }

/** 色档 → CSS 颜色。为什么只存档名、以及哪些地方改挂 class,见 shared 里 `SourceTone` 的注释。 */
export function sourceTint(tone: SourceTone): string {
  return `var(--${tone})`
}

export interface SourceMeta {
  label: string
  tone: SourceTone
  /** 16 网格的 glyph 组件(见 task-source-glyphs.tsx)。曾经是一个 emoji/字符,2026-08-01 换成真图标。 */
  icon: ComponentType<{ size?: number }>
}

/** 核心自己的来源(外部来源不在这儿,见 shared/task-sources.ts 的 `SOURCE_KINDS` 注释)。 */
export const SOURCES: Record<string, SourceMeta> = Object.fromEntries(
  Object.entries(SOURCE_KINDS).map(([kind, s]) => [kind, { label: s.label, tone: s.tone, icon: GLYPH_COMPONENTS[s.glyph] }])
)

/** 传整条 `task.source`(外部来源的名字 / 字形 / 色档盖在它上面);只有 kind 时外部来源只能显示 kind 原文。 */
export function sourceMeta(src: SourceLike | string): SourceMeta {
  const s = sourceInfo(src)
  return { label: s.label, tone: s.tone, icon: GLYPH_COMPONENTS[s.glyph] }
}

/**
 * 「来源词」标签 —— 系统在建这条待办时顺手打上的、只是把来源再说一遍的标签。
 *
 * 2026-08-01 实测用户机器上 47 条待办共 33 个标签,其中 **31 个是这类词**
 * (`会议`×25 / 外部来源名×5 / `秘书`×1),真内容标签只有 `SRE` 和 `笔记`。
 * 来源现在由行首那枚图标表达,所以清单行里不再重复渲染它们。
 *
 * ⚠️ 只是**不渲染**,数据一个字不动(同插件图章标签的做法,见 shared/task-stamps.ts):
 *  * 待办详情里照旧看得见、删得掉 —— 悄悄藏起一条删不掉的标签比多显示一条更糟;
 *  * 时间统计按标签分组(`computeReport` 的 `perTag`),`#会议` 在那儿是「这周开会几小时」,
 *    真删掉数据就把这个分桶毁了。
 *
 * ⚠️ `manual` 一律不折叠 —— 那些标签是**用户自己敲的**,哪怕字面撞上"会议"也不许替他藏。
 * 系统来源(外部同步/秘书/…)才适用:那些词是我们自己写进去的。
 *
 * 核心只认语义词;外部来源的名字(插件化 1b:核心不写厂商名)按那条待办自己的 `source.label`
 * 认 —— 标签就是来源名,或是来源名的开头(「X 会议」的 `X`)。
 */
const PROVENANCE_TAGS = new Set(['会议', '秘书', '管家', '日历'])

export function isProvenanceTag(tag: string, source: SourceLike | string): boolean {
  const s = typeof source === 'string' ? { kind: source } : (source ?? {})
  if (s.kind === 'manual') return false
  if (PROVENANCE_TAGS.has(tag)) return true
  const label = s.label ?? ''
  return !!label && !!tag && label.startsWith(tag)
}

// ── workflow state ────────────────────────────────────────────────────────────

/**
 * 状态 → 色档 class(`.tv-kw` 的徽章 / 详情面板的状态 chips 共用)。
 *
 * 住在这里而不是各自的组件里:清单行的徽章和详情里那排 chips 说的是**同一件事**,
 * 两处各写一份映射早晚漂移(一处加了新色档另一处没跟上,同一个 WAITING 两种颜色)。
 * 自定义工作流可以有任意多个活跃态,超出配色表的一律回落到 todo 那档 —— 宁可同色,
 * 不要给两个不相干的状态发同一个"语义色"。
 */
export function stateClass(state: string, workflow: TaskWorkflow): string {
  if (workflow.done.includes(state)) return state === workflow.done[0] ? 'is-done' : 'is-cancelled'
  const i = workflow.active.indexOf(state)
  return (['is-todo', 'is-next', 'is-waiting', 'is-someday'][i] ?? 'is-todo') as string
}

/**
 * 「等别人」在筛选里和状态并排,但它**不是** workflow 里的关键词(见 shared/tasks.ts 的
 * `OrgTask.waiting`)—— 所以配色单独给一档,别指望 `stateClass` 认得它。
 */
export const WAITING_CLASS = 'is-waiting'

// ── durations ─────────────────────────────────────────────────────────────────

/** "1h 18m" / "45m" / "0m". */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m'
  const totalMin = Math.floor(ms / 60000)
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

/** "00:12:37" for a live clock. */
export function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`
}

function entryMs(c: ClockEntry, now: number): number {
  const a = Date.parse(c.start)
  const b = c.end === null ? now : Date.parse(c.end)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  return Math.max(0, b - a)
}

/** Accumulated clocked time for one task (running clock counts up to `now`). */
export function taskTotalMs(clocks: ClockEntry[], taskId: string, now: number): number {
  let ms = 0
  for (const c of clocks) if (c.taskId === taskId) ms += entryMs(c, now)
  return ms
}

// ── clocktable + sparkline ──────────────────────────────────────────────────

/** org clocktable: per-task + per-tag totals over [from,to] (a task's time counts into
 *  each of its tags). Running clock counts up to `now`. */
export function computeReport(snap: TasksSnapshot, fromIso: string, toIso: string, now: number): ClockReport {
  const F = Date.parse(fromIso)
  const T = Date.parse(toIso)
  const byTask = new Map<string, number>()
  for (const c of snap.clocks) {
    const a = Date.parse(c.start)
    const b = c.end === null ? now : Date.parse(c.end)
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue
    const ms = Math.min(b, T) - Math.max(a, F)
    if (ms > 0) byTask.set(c.taskId, (byTask.get(c.taskId) ?? 0) + ms)
  }
  const taskById = new Map(snap.tasks.map((t) => [t.id, t]))
  const byTag = new Map<string, number>()
  for (const [taskId, ms] of byTask) {
    const t = taskById.get(taskId)
    const all = t ? taskTags(t) : []
    const tags = all.length ? all : ['(未打标签)']
    for (const tag of tags) byTag.set(tag, (byTag.get(tag) ?? 0) + ms)
  }
  const running = snap.clocks.find((c) => c.end === null) ?? null
  return {
    from: fromIso,
    to: toIso,
    grandTotalMs: [...byTask.values()].reduce((a, b) => a + b, 0),
    perTask: [...byTask]
      .map(([taskId, ms]) => ({ taskId, title: taskById.get(taskId)?.title ?? '', ms }))
      .sort((x, y) => y.ms - x.ms),
    perTag: [...byTag].map(([tag, ms]) => ({ tag, ms })).sort((x, y) => y.ms - x.ms),
    running: running ? { taskId: running.taskId, sinceMs: now - Date.parse(running.start) } : null
  }
}

export const NO_PROJECT_LABEL = '(未归项目)'

export interface ProjectSlice {
  /** 项目标签;未归项目那一份是 null。 */
  tag: string | null
  label: string
  /** 项目色;未归项目那一份是 null(由样式给中性色)。 */
  color: string | null
  ms: number
}

/**
 * 时间统计饼图:`computeReport` 的按事项那一份,再按**项目**(`projectOf`,排期设置里认定的项目
 * 标签)归堆。
 *
 * 能画成饼图的前提是**互斥**:一条待办只归一个项目(两个项目标签取靠前那个,同清单行首胶囊),
 * 所以各份加起来恰好等于 `grandTotalMs`。按标签那一份做不到 —— 一条待办的时间会记进它的每个
 * 标签,画成饼就超过 100%,这正是左侧原先用条形图的原因。
 *
 * 排序:按时长降序,「未归项目」恒在最后(它不是一个项目,排进中间会被读成"第三大的项目")。
 */
export function projectSlices(
  report: ClockReport,
  snap: Pick<TasksSnapshot, 'tasks'>,
  projects: readonly TaskProject[]
): ProjectSlice[] {
  const taskById = new Map(snap.tasks.map((t) => [t.id, t]))
  const by = new Map<string, ProjectSlice>()
  let none = 0
  for (const r of report.perTask) {
    const t = taskById.get(r.taskId)
    const p = t ? projectOf(t, projects) : null
    if (!p) {
      none += r.ms
      continue
    }
    const cur = by.get(p.tag)
    if (cur) cur.ms += r.ms
    else by.set(p.tag, { tag: p.tag, label: p.tag, color: p.color, ms: r.ms })
  }
  const out = [...by.values()].sort((a, b) => b.ms - a.ms)
  if (none > 0) out.push({ tag: null, label: NO_PROJECT_LABEL, color: null, ms: none })
  return out
}

/** n bucket heights (0–100) of clocked time across [fromMs,toMs] — the sheet sparkline. */
export function sparkBuckets(clocks: ClockEntry[], fromMs: number, toMs: number, now: number, n = 8): number[] {
  const span = Math.max(1, toMs - fromMs)
  const buckets = new Array(n).fill(0)
  for (const c of clocks) {
    const a = Date.parse(c.start)
    const b = c.end === null ? now : Date.parse(c.end)
    if (!Number.isFinite(a) || !Number.isFinite(b) || !(a < toMs && b > fromMs)) continue
    for (let i = 0; i < n; i++) {
      const bs = fromMs + (span * i) / n
      const be = fromMs + (span * (i + 1)) / n
      const ov = Math.min(b, be) - Math.max(a, bs)
      if (ov > 0) buckets[i] += ov
    }
  }
  const max = Math.max(1, ...buckets)
  return buckets.map((v) => Math.round((v / max) * 100))
}

// ── period windows (drive both list scope and stats window) ───────────────────

export type Period = 'today' | 'week' | 'all'

/** [from,to] ISO for a period; 'all' = from epoch to now. Week starts Monday. */
export function periodWindow(period: Period, now: number): { from: string; to: string } {
  const d = new Date(now)
  if (period === 'today') {
    const s = new Date(d)
    s.setHours(0, 0, 0, 0)
    const e = new Date(d)
    e.setHours(23, 59, 59, 999)
    return { from: s.toISOString(), to: e.toISOString() }
  }
  if (period === 'week') {
    const day = (d.getDay() + 6) % 7 // Monday = 0
    const s = new Date(d)
    s.setHours(0, 0, 0, 0)
    s.setDate(d.getDate() - day)
    const e = new Date(s)
    e.setDate(s.getDate() + 6)
    e.setHours(23, 59, 59, 999)
    return { from: s.toISOString(), to: e.toISOString() }
  }
  return { from: new Date(0).toISOString(), to: new Date(now).toISOString() }
}

// ── date ↔ <input type="datetime-local"> (local wall-clock) ───────────────────

export function isoToLocalInput(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

export function localInputToIso(v: string): string | undefined {
  if (!v) return undefined
  const d = new Date(v)
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined
}

/** Compact date/time for a card: "07-24" or "07-24 14:00", year only when not this year. */
export function fmtDate(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  const md = `${p(d.getMonth() + 1)}-${p(d.getDate())}`
  const base = d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}-${md}`
  const hasTime = d.getHours() !== 0 || d.getMinutes() !== 0
  return hasTime ? `${base} ${p(d.getHours())}:${p(d.getMinutes())}` : base
}

/** "14:00" — time-of-day only (for the timeline sections). */
export function fmtTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

// ── agenda bucketing ──────────────────────────────────────────────────────────

export type Bucket = 'overdue' | 'today' | 'upcoming' | 'someday'
export const BUCKET_LABELS: Record<Bucket, string> = {
  overdue: '逾期',
  today: '今天',
  upcoming: '已排期',
  someday: '随时'
}

/** Which agenda bucket an OPEN task falls in, by its scheduled (or deadline) vs today. */
export function bucketOf(task: OrgTask, now: number): Bucket {
  const ref = task.scheduled ?? task.deadline
  if (!ref) return 'someday'
  const t = Date.parse(ref)
  if (!Number.isFinite(t)) return 'someday'
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  const end = new Date(now)
  end.setHours(23, 59, 59, 999)
  if (t < start.getTime()) {
    // 跨天的事(只排到日期、spanDays>1)还在它那几个工作日里 = 今天在做,不是逾期:
    // 周二起跨两天的那件,周三照样是「今天」的事。按**最后一天**判逾期。
    if (isPlacedTask(task) && spanOf(task) > 1 && spanEndDay(t, spanOf(task)) >= start.getTime()) return 'today'
    return 'overdue'
  }
  if (t <= end.getTime()) return 'today'
  return 'upcoming'
}

export type Daypart = 'morning' | 'afternoon' | 'evening'

/** Time-of-day slot of an instant: morning/afternoon/evening, or null when it's date-only.
 *  ms 版是给**重复预告**用的(那几次没有落盘的 ISO,只有推算出来的毫秒),口径必须和下面
 *  那条完全一致 —— 同一个 10:00 在真行里进「上午」、在预告行里进「随时」是最难查的那种错。 */
export function daypartAt(ms: number): Daypart | null {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return null
  const h = d.getHours()
  if (h === 0 && d.getMinutes() === 0) return null // date-only, no time-of-day
  if (h < 12) return 'morning'
  if (h < 18) return 'afternoon'
  return 'evening'
}

/** Time-of-day slot of a task's scheduled time: morning/afternoon/evening, or null. */
export function daypartOf(task: OrgTask): Daypart | null {
  if (!task.scheduled) return null
  return daypartAt(Date.parse(task.scheduled))
}

/** True when an open task's scheduled/deadline is before now (for overdue coloring). */
export function isOverdue(iso: string | undefined, now: number): boolean {
  if (!iso) return false
  const t = Date.parse(iso)
  return Number.isFinite(t) && t < now
}

/**
 * 行尾「计划」那枚怎么上色(2026-11-14)。原来拿 `isOverdue(scheduled, now)` 判:只排了日期的记成当天
 * 00:00,一早就 < 此刻,于是「今天的」和「真逾期的」整天同一个红,周视图里分不开。现在:
 *  - `'over'`(红):日期早于今天 —— 和「逾期」分段同一个判据(bucketOf,跨天的按最后一天);
 *  - `'late'`(警示色):今天、带钟点、钟点已经过了还没做完。有结束钟点按结束算,没有就按开始 + 预估
 *    (没估的按 1h,同看板 DEFAULT_SLOT_EFFORT_MIN)—— 同看板卡上的「原定 10:00」,不是错误,是该重排了;
 *  - `null`:其余。今天只排了日期的整天都不算过;跨天的、起点在前几天的(今天是它的第 2… 段)也不算 ——
 *    钟点是第一天的,拿它加预估去比今天的此刻,第二天一早就会误报"过了"。
 * 截止(⚑)不走这条,照旧 isOverdue:截止就是死线,过了就是过了。
 */
export function schedTone(task: OrgTask, now: number): 'over' | 'late' | null {
  if (!task.scheduled) return null
  const t = Date.parse(task.scheduled)
  if (!Number.isFinite(t)) return null
  const b = bucketOf(task, now)
  if (b === 'overdue') return 'over'
  if (b !== 'today' || daypartAt(t) === null) return null
  if (new Date(t).toDateString() !== new Date(now).toDateString()) return null
  const endIso = task.scheduledEnd ? Date.parse(task.scheduledEnd) : NaN
  const end = Number.isFinite(endIso) ? endIso : t + (task.effortMin && task.effortMin > 0 ? task.effortMin : 60) * 60_000
  return end <= now ? 'late' : null
}

/**
 * 行尾时刻的文字(2026-11-14):落在 `day`(日视图那天的本地 0 点)上的只写钟点、只有日期的不写 ——
 * 日视图里每行都带「11-16 」等于没信息。没给 `day`、或不在那天(逾期段里的、跨天的前几天起的)→ 照 fmtDate。
 */
export function fmtWhenOn(iso: string | undefined, day: number | undefined): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (day === undefined || !Number.isFinite(t)) return fmtDate(iso)
  const d = new Date(t)
  const s = new Date(t)
  s.setHours(0, 0, 0, 0)
  if (s.getTime() !== day) return fmtDate(iso)
  return d.getHours() === 0 && d.getMinutes() === 0 ? '' : fmtTime(iso)
}

// `previewNext`(一份手抄的"下一次"日期算法)2026-08-04 删掉:**全仓无人调用**,而它是引擎的
// 第三份拷贝且已经错了 —— 它不看 `weekdays`,所以「每周一三五」在它眼里就是 +7 天。谁哪天顺手
// 用上它,详情里预览的下一次就和真实推进差好几天。要算下一次请用 shared/recurrence.ts
// (`nextScheduled` 带追赶,`occurrencesIn` 往后投影),那是落盘推进用的同一套步进。
