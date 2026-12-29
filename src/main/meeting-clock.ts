// 会议自动计时 —— MAIN PROCESS ONLY。会议开始自动开钟、结束收钟并标记完成(两个开关见 shared/butler.ts
// 的 CalendarOptions)。
//
// 认会议只看 `task.mirror.event`(isCalendarTask),**不认来源名**:日历镜像是谁同步进来的(哪个插件经
// `tasks.mirror` 交进来)这里不关心 —— 会议计时单独放在核心、不跟着同步走就是为了这个。

import type { CalendarOptions } from '../shared/butler'
import { isCalendarTask } from '../shared/butler'
import type { ClockEntry, OrgTask } from '../shared/tasks'
import { isTrashedTask } from '../shared/tasks'
import { getCalendarOptions } from './butler'
import { clockIn, clockOut, completeTask, getSnapshot as getTasks } from './tasks'
import { noteMeetingPreempt, tickClockAutopilot } from './clock-autopilot'

/** 自动计时的 tick 间隔:会议开始后最多这么久就会开始计时。 */
const CLOCK_TICK_MS = 20_000
/**
 * 自动完成只补最近这段时间内结束的会议。
 *
 * WHY 要有上限:app 关了几天再打开时,tick 会看到一堆"早就结束了"的老会议 —— 把上周的会议
 * 一次性划掉是对的(它们确实过去了),但把它们当成"刚刚结束"去补计时/发状态变更就很怪。
 * 12 小时 ≈ 一个工作日,够覆盖"开会时电脑合盖、晚上再打开"。更老的留着,由用户自己处置。
 */
const AUTO_COMPLETE_WINDOW_MS = 12 * 3600_000

/** 这一跳该做什么(纯函数,便于单测:不碰 tasks 引擎、不看时钟)。 */
export interface ClockPlan {
  /** 要开始计时的待办 id(null = 不动)。 */
  clockIn: string | null
  /** 要停止计时并标记完成的待办 id。 */
  complete: string[]
}

/**
 * 依据"现在几点"决定自动计时动作。
 *
 * 几个刻意的取舍:
 *  * **同一时刻只有一个时钟**(tasks 引擎的既有语义),所以会议开始会把当时在计时的别的事项停掉。
 *    这就是"会议自动计时"该有的样子 —— 你人已经在会里了。会议结束后接回之前那件事**不在这里**
 *    决定:被抢的那件由 `noteMeetingPreempt` 记下,接不接回归 clock-autopilot 统一判(它还要看
 *    人在不在电脑前、中途有没有手动换过钟)。2026-10-27 之前这里是"不恢复",用户反馈"经常是会议之后忘记开"。
 *  * **多个会议重叠**时只认最晚开始的那个,并且**已经在计其中一个的时候什么都不做** ——
 *    否则两个重叠会议会在每一跳之间来回抢时钟,时间线上留下一串一分钟的碎片。
 *  * 结束优先于开始:先把结束了的收尾,再决定要不要开新的。
 *  * **会议只抢一次班**:开始那一刻抢占当前计时是预期行为(用户通常不会特意先手动开钟),但如果
 *    用户在会议进行中又手动切到了别的事(不管切去了哪),之后的每一跳不该再把它切回这场会 ——
 *    判据是"当前计时段是不是在这场会议开始之后才开的":是,说明这段就是会议期间用户自己切出去的,
 *    不动;不是(计时段更早,会议还没来得及抢过班),或者冒出一场开始得更晚的新会议,才允许抢占。
 */
export function planClockActions(
  tasks: OrgTask[],
  clocks: ClockEntry[],
  activeStates: Set<string>,
  now: number,
  opts: CalendarOptions
): ClockPlan {
  const plan: ClockPlan = { clockIn: null, complete: [] }
  // 回收站里的会整个不看(回收站 = 不存在,B4):不给它开钟、不在重叠时挤掉别的会,结束时也不排
  // 收尾 —— 它的钟在删的那一刻已经按 clockOut 收了(tasks.ts removeTask),completeTask 也会拒它;
  // 还排进 complete 的话,结束后 12 小时里每一跳都白拒一次、白判一次接回。
  const meetings = tasks.filter(
    (t) =>
      isCalendarTask(t) && t.scheduled && t.scheduledEnd && activeStates.has(t.state) && !isTrashedTask(t)
  )
  const ongoing: OrgTask[] = []
  for (const t of meetings) {
    const start = Date.parse(t.scheduled as string)
    const end = Date.parse(t.scheduledEnd as string)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    if (now >= end) {
      if (opts.autoComplete && now - end <= AUTO_COMPLETE_WINDOW_MS) plan.complete.push(t.id)
      continue
    }
    if (now >= start) ongoing.push(t)
  }
  if (!opts.autoClockIn || ongoing.length === 0) return plan
  const running = clocks.find((c) => c.end === null)
  // 已经在计某个正在进行的会议 → 不动(防重叠会议之间来回抢)。
  if (running && ongoing.some((t) => t.id === running.taskId)) return plan
  // 结束的那些马上要被完成掉,别再给它们开钟。
  const candidates = ongoing.filter((t) => !plan.complete.includes(t.id))
  if (candidates.length === 0) return plan
  candidates.sort((a, b) => Date.parse(b.scheduled as string) - Date.parse(a.scheduled as string))
  const target = candidates[0]
  if (running) {
    const runningStart = Date.parse(running.start)
    const targetStart = Date.parse(target.scheduled as string)
    // running 是在这场会议开始**之后**才开的钟 → 那是会议进行中用户自己切走的(不管切去了哪),
    // 不是"会议还没来得及抢一次班"—— 别把它抢回来。只有 target 比它晚开始(真的是场新会议)
    // 才会走到下面 clockIn:此时 runningStart < targetStart,不落进这条分支。
    if (Number.isFinite(runningStart) && Number.isFinite(targetStart) && runningStart >= targetStart) return plan
  }
  plan.clockIn = target.id
  return plan
}

/** 跑一跳自动计时(调度器 + 每次同步之后各调一次)。永不抛。 */
export function tickMeetingClock(): void {
  try {
    const opts = getCalendarOptions()
    if (!opts.autoClockIn && !opts.autoComplete) return
    const s = getTasks()
    const plan = planClockActions(s.tasks, s.clocks, new Set(s.workflow.active), Date.now(), opts)
    for (const id of plan.complete) {
      clockOut(id) // completeTask 也会收钟,但显式收一次让"停止计时"这件事读起来是有意为之
      completeTask(id)
      console.log(`[meeting-clock] meeting ended → completed ${id}`)
    }
    if (plan.clockIn) {
      noteMeetingPreempt() // 必须在 clockIn 之前:它要看的是"被抢的是谁"
      // 记成 meeting:会议的钟在走时活动采样器不做外部探测(D6),这段算谁的日程已经说了。
      clockIn(plan.clockIn, { origin: 'meeting' })
      console.log(`[meeting-clock] meeting started → clocked in ${plan.clockIn}`)
    } else if (plan.complete.length) {
      // 会刚结束、没有紧接着的下一场 ⇒ 当场判一次接回,不等 45s 那一跳。
      tickClockAutopilot()
    }
  } catch {
    /* 自动计时失败绝不影响 app;下一跳再来 */
  }
}

let clockTimer: ReturnType<typeof setInterval> | null = null

/** 启动自动计时的 tick(index.ts 在窗口就绪后调)。 */
export function startMeetingClock(): void {
  if (clockTimer) return
  clockTimer = setInterval(tickMeetingClock, CLOCK_TICK_MS)
  setTimeout(tickMeetingClock, 5_000)
}

export function stopMeetingClock(): void {
  if (clockTimer) {
    clearInterval(clockTimer)
    clockTimer = null
  }
}
