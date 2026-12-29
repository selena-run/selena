// AI 排期草案 —— MAIN PROCESS ONLY。纯函数部分(输入组装 / 输出校验)在 shared/task-plan.ts。
//
// 流程(设计文档 P4 那张时序图):
//   挑候选 + 📌 → 算每天可排(task-capacity,同看板那一份)→ 组装白名单输入(剥 URL)
//   → 模型(`schedule` 槽位)→ validatePlan → 草案回渲染层。**不写盘**,应用走 tasks.updateMany。
//
// 从不抛:失败回 `{ ok:false, error }`,渲染层把那句话摆在草案条上。

import { dayInfo } from '../shared/workcal'
import { getSnapshot } from './tasks'
import { getSchedPrefs } from './task-sched-prefs'
import { askOnce } from './ask-once'
import { hasJsonObject } from '../shared/json-reply'
import { modelUnconfiguredWarning } from './model-config'
import { isMirrorTask } from '../shared/butler'
import { engineLabel } from '../shared/engines'
import type { OrgTask } from '../shared/tasks'
import { isTrashedTask } from '../shared/tasks'
import { blockCounts, blocksOn, blockedMinutes, dayIndexOf, dayLoads, dayStart, fmtEffort, isBlockTask, isDateOnlyTask, isPinnedTask, spanOf } from '../shared/task-capacity'
import {
  WD,
  extractJson,
  parseYmd,
  planPrompt,
  planTaskIn,
  stripUrls,
  validatePlan,
  ymd,
  type PlanDayIn,
  type PlanDraft,
  type PlanItem,
  type PlanRequest
} from '../shared/task-plan'
import { projectOf } from '../shared/task-sched'

const PLAN_TIMEOUT_MS = 90_000
const MAX_CANDIDATES = 80

function coerceRequest(raw: unknown): PlanRequest {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const days = Array.isArray(o['days'])
    ? o['days'].filter((d): d is string => typeof d === 'string' && Number.isFinite(parseYmd(d))).slice(0, 15)
    : []
  return {
    days,
    includePool: o['includePool'] !== false,
    includeOverdue: o['includeOverdue'] !== false,
    moveScheduled: o['moveScheduled'] === true,
    note: typeof o['note'] === 'string' ? o['note'].slice(0, 1000) : ''
  }
}

/**
 * 候选 / 📌 的划分。导出给测试用。
 *
 * 不参与排期的:完成了的、回收站里的、会议(占用时段的条目和日历来源的)、重复的(它的日期归
 * 重复规则管)、「等别人」的(排了也做不了)、**钉住的**(§7:钉住 = AI 不挪;它占的时间在「已经排着的」
 * 那行里列给模型)。
 *
 * 2026-11-11 之前这里排除的是「带钟点的」;现在带钟点但没钉住的照样能排(排完由 task-slots 重写钟点)。
 */
export function partition(
  tasks: readonly OrgTask[],
  doneStates: ReadonlySet<string>,
  days: readonly number[],
  req: Pick<PlanRequest, 'includePool' | 'includeOverdue' | 'moveScheduled'>,
  todayMs: number
): { cand: OrgTask[]; fixed: OrgTask[] } {
  const cand: OrgTask[] = []
  const fixed: OrgTask[] = []
  for (const t of tasks) {
    if (doneStates.has(t.state) || isTrashedTask(t) || isPinnedTask(t) || isMirrorTask(t) || t.recurrence || t.waiting) continue
    if (!t.scheduled) {
      if (req.includePool) cand.push(t)
      continue
    }
    const i = dayIndexOf(t, days)
    if (i >= 0) (req.moveScheduled ? cand : fixed).push(t)
    else if (req.includeOverdue && dayStart(Date.parse(t.scheduled)) < todayMs) cand.push(t)
  }
  return { cand: cand.slice(0, MAX_CANDIDATES), fixed }
}

/**
 * 算「可排」时要扣掉的那一批:未完成、不是会议形状的,**除了这次要排的候选**(它们的位置正是
 * 要模型给的)。和看板列头的口径一致 —— 看板把所有上了板的(含 📌)都算进当天的「活」。
 * 不在期间里的 dayLoads 自己会丢掉,这里不用按日期筛。导出给测试用。
 */
export function occupying(live: readonly OrgTask[], doneStates: ReadonlySet<string>, cand: readonly OrgTask[]): OrgTask[] {
  const skip = new Set(cand.map((t) => t.id))
  return live.filter((t) => !doneStates.has(t.state) && !isTrashedTask(t) && !isBlockTask(t) && !skip.has(t.id))
}

/** 带钟点的在前面写上 `10:30 `(给模型看「这天几点已经有事」);只有日期的空。 */
function clockPrefix(t: OrgTask): string {
  return t.scheduled && !isDateOnlyTask(t) ? `${new Date(t.scheduled).toTimeString().slice(0, 5)} ` : ''
}

export async function planDraft(raw: unknown, nowMs = Date.now()): Promise<PlanDraft> {
  const req = coerceRequest(raw)
  const empty: PlanDraft = { ok: false, days: req.days, items: [], reserve: {} }
  if (req.days.length === 0) return { ...empty, error: '期间是空的' }
  const snap = getSnapshot()
  const prefs = getSchedPrefs()
  const dayMs = req.days.map(parseYmd)
  const today = dayStart(nowMs)
  const { cand, fixed } = partition(snap.tasks, new Set(snap.workflow.done), dayMs, req, today)
  if (cand.length === 0) return { ...empty, error: '按你选的范围,没有要排的待办' }

  const live = snap.tasks.filter((t) => !isTrashedTask(t))
  const busy = occupying(live, new Set(snap.workflow.done), cand)
  const { loads } = dayLoads({ days: dayMs, tasks: busy, blocks: live, spans: prefs.workSpans, nowMs, blockInclude: blockCounts })
  const free = loads.map((l) => l.freeMin)
  // 不归模型排、但占着当天的空的(钉住的 / 重复的 / 等别人的 …)—— 只在「已经排着的」那行里
  // 列给模型看,不进 fixedItems(那是草案里要画成 📌 的,这些本来就钉在看板上)。
  const fixedIds = new Set(fixed.map((t) => t.id))
  const pinnedOn = (i: number): OrgTask[] =>
    busy.filter((t) => !fixedIds.has(t.id) && t.effortMin && t.scheduled && dayStart(Date.parse(t.scheduled)) === dayMs[i])

  const dayIn: PlanDayIn[] = dayMs.map((d, i) => {
    const ms = blocksOn(live, d, blockCounts)
    return {
      date: req.days[i] as string,
      // 调休补班的周末要说出来:不然模型看到「周六」会当成不该排的那天。
      weekday: `周${WD[new Date(d).getDay()]}${dayInfo(d).kind === 'makeup' ? '(调休补班)' : ''}`,
      meetings: ms.length ? `${ms.length} 场,共 ${fmtEffort(blockedMinutes(live, d, blockCounts))}` : '无',
      freeMin: Math.max(0, free[i] as number),
      fixed: [
        ...fixed
          .filter((t) => dayIndexOf(t, dayMs) === i)
          .map((t) => `${clockPrefix(t)}${stripUrls(t.title).slice(0, 60)}${t.effortMin ? `(${fmtEffort(t.effortMin)})` : ''}`),
        ...pinnedOn(i).map((t) => {
          return `${clockPrefix(t)}${stripUrls(t.title).slice(0, 60)}(${fmtEffort(t.effortMin as number)})`
        })
      ]
    }
  })
  const keys = new Map<string, string>()
  const tasksIn = cand.map((t, i) => {
    const key = `t${i + 1}`
    keys.set(key, t.id)
    return planTaskIn(t, key, projectOf(t, prefs.projects)?.tag)
  })
  const fixedItems: PlanItem[] = fixed.map((t) => ({ id: t.id, day: dayIndexOf(t, dayMs), span: spanOf(t), rank: t.rank ?? 0 }))

  let model: string | undefined
  const warn = modelUnconfiguredWarning('schedule', { slot: 'schedule' })
  if (warn) return { ...empty, error: warn }

  let answer: string
  try {
    answer = await askOnce('schedule', planPrompt({ days: dayIn, tasks: tasksIn, note: req.note, today: ymd(nowMs), rules: prefs.planRules }), {
      timeoutMs: PLAN_TIMEOUT_MS,
      maxTurns: 1,
      allowedTools: [],
      accept: hasJsonObject,
      onEngine: (via) => {
        model = via.model ?? (via.runtime === 'claude-code' ? undefined : `${engineLabel(via.runtime)} 默认模型`)
      }
    })
  } catch (e) {
    console.warn('[task-plan] model call failed:', e instanceof Error ? e.message : e)
    return { ...empty, error: '模型调用失败(超时或网络),再试一次' }
  }
  const json = extractJson(answer)
  if (!json) {
    console.warn(`[task-plan] unreadable answer (${answer.length} chars)`)
    return { ...empty, error: '模型的回答读不懂(不是 JSON),再试一次' }
  }
  const draft = validatePlan(json, { days: req.days, keys, fixed: fixedItems, free })
  return { ok: true, ...draft, ...(model ? { model } : {}) }
}
