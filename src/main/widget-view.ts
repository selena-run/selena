// ─────────────────────────────────────────────────────────────────────────────
// 小组件的「取景器」—— 纯函数,MAIN PROCESS(不碰 electron / node:http,可单测)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 和 butler-task-view.ts 是同一个分工:那个把清单变成给模型看的文本行,这个把清单变成
// 给通知中心那块 300×160 看的 JSON。筛选口径**刻意复用** `selectButlerTasks(scope:'today')`,
// 不另写一套 —— 「今天该干什么」在这个仓里只能有一个答案,秘书嘴里说的和小组件上显示的
// 不一致是最难查的那种 bug(两边都"对",只是口径差一点)。
//
// ⚠️ 这块屏**只说今天排了时间的那批**。2026-09-16 用户指定,推翻了原来的两条加法:
//   ① 曾经拿未排期的("随时")把剩下的位置补满,理由是"只按时间筛的话大多数日子会是空的,
//      一个空的待办小组件等于没有"。真机上用下来是反的:补位那批把今天真正要做的事挤到
//      看不见,一屏全是不知哪天的存货。空卡不是问题 —— 它本身就是一条信息(今天没排事),
//      而且它有自己的文案。
//   ② 曾经在底部带一行"另有 N 件逾期"。同理去掉,连 payload 里那个 `overdue` 字段一起删
//      (留着没人用的线上字段,迟早被下一个人当成还在用)。
// 唯一还留着的例外是**正在计时那条**:它可能今天没排期,但"停"那个按钮必须有落点。

import type { OrgTask, ClockEntry, TasksSnapshot } from '../shared/tasks'
import { isWaitingTask } from '../shared/tasks'
import { MAX_TASK_LIMIT, selectButlerTasks, taskTime, runningTaskId } from './butler-task-view'
import { WIDGET_ITEM_LIMIT, WIDGET_PROTO, type WidgetAction, type WidgetItem, type WidgetPayload } from '../shared/widget'

const DAY_MS = 86_400_000

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 行内那个时刻串。今天的只给 `HH:mm`(小组件整块说的就是今天,再写一遍"今天"是噪声)。 */
function atLabel(t: OrgTask, now: Date): string | undefined {
  const ms = taskTime(t)
  if (ms === undefined) return undefined
  const d = new Date(ms)
  return startOfDay(d) === startOfDay(now) ? hhmm(d) : `${d.getMonth() + 1}/${d.getDate()} ${hhmm(d)}`
}

/**
 * 今天给这条待办计了多少秒 —— **只数已经收掉的段**,正在跑的那段不算(理由见
 * shared/widget.ts 的 `WidgetItem.todaySec`)。
 *
 * 跨零点的段要按天裁:昨晚 23:40 干到今早 00:20 的那 40 分钟里,只有 20 分钟属于今天。
 * 不裁的话第二天早上打开小组件会看到"今天已经干了 6 小时"。
 */
export function clockedTodaySec(clocks: ClockEntry[], taskId: string, now: Date): number {
  const lo0 = startOfDay(now)
  const hi0 = lo0 + DAY_MS
  let ms = 0
  for (const c of clocks) {
    if (c.taskId !== taskId || c.end === null) continue
    const s = Date.parse(c.start)
    const e = Date.parse(c.end)
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue
    const lo = Math.max(s, lo0)
    const hi = Math.min(e, hi0)
    if (hi > lo) ms += hi - lo
  }
  return Math.round(ms / 1000)
}

/**
 * 快照 → 小组件那一屏。
 *
 * 顺序是刻意的:**正在计时那条永远第一行**,哪怕它今天根本没排期(半夜临时开一件事计时,
 * 小组件上得看得见它,否则"停"那个按钮找不到落点)。其后是今天排了时间的(按时间升序)。
 * 没有第三档 —— 「随时」和逾期都不进这块屏,见文件头。
 */
export function buildWidgetPayload(s: TasksSnapshot, now: Date, limit: number = WIDGET_ITEM_LIMIT): WidgetPayload {
  const activeStates = s.workflow.active
  const runId = runningTaskId(s.clocks)
  const openClock = s.clocks.find((c) => c.end === null)

  // 口径与 `list_tasks` / 秘书一致。这里要全量再自己截,所以给它上限而不是 `limit`。
  const today = selectButlerTasks(s.tasks, { scope: 'today', activeStates, now, limit: MAX_TASK_LIMIT })

  const picked: OrgTask[] = []
  const seen = new Set<string>()
  const push = (t: OrgTask | undefined): void => {
    if (!t || seen.has(t.id)) return
    seen.add(t.id)
    picked.push(t)
  }

  // ① 正在计时那条。刻意不看它是不是 open —— 给一条已完成的事继续计时是可能的(先点了 ✓
  //    又忘了停),那种时候更得让人看见并停掉。
  push(runId ? s.tasks.find((t) => t.id === runId) : undefined)
  // ② 今天排了时间的。到此为止 —— 没有"补满"这一步了(见文件头 ①)。
  for (const t of today.items) push(t)

  const items: WidgetItem[] = picked.slice(0, Math.max(1, limit)).map((t) => {
    const at = atLabel(t, now)
    const item: WidgetItem = {
      id: t.id,
      title: t.title,
      state: t.state,
      todaySec: clockedTodaySec(s.clocks, t.id, now),
      waiting: isWaitingTask(t),
      running: t.id === runId
    }
    // exactOptionalPropertyTypes 下不能写 `at: undefined`。
    if (at !== undefined) item.at = at
    return item
  })

  const runningTask = runId ? s.tasks.find((t) => t.id === runId) : undefined
  return {
    proto: WIDGET_PROTO,
    generatedAt: now.toISOString(),
    running:
      runningTask && openClock
        ? { taskId: runningTask.id, title: runningTask.title, startedAt: openClock.start }
        : null,
    items
  }
}

/**
 * 校验小组件提交上来的动作。**不信任任何字段** —— 这个 body 是从一个回环端口进来的,
 * 门外是谁写的我们不知道(见 shared/widget.ts 文件头「没有令牌」那一段)。
 */
export function parseWidgetAction(raw: unknown): WidgetAction | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const id = typeof o['taskId'] === 'string' && o['taskId'].length > 0 ? o['taskId'] : null
  switch (o['kind']) {
    case 'clock-in':
      return id ? { kind: 'clock-in', taskId: id } : null
    case 'clock-out':
      return { kind: 'clock-out' }
    case 'complete':
      return id ? { kind: 'complete', taskId: id } : null
    default:
      return null
  }
}
