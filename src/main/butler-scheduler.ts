// 秘书调度器 —— MAIN PROCESS ONLY. 仿 tasks-scheduler.ts:一个粗粒度 setInterval tick,
// 只在 app 开着时跑(绝不落系统 cron)。每 60s 遍历 job 注册表,对"开启 && 该跑 && 没在跑"
// 的 job 触发一次。补跑靠 job.due() 读持久化的 lastRunKey 判断(见 butler-jobs.ts)——所以
// 启动后第一个 tick 就会补上今天错过的任务,不需要单独的 startup 补扫逻辑。

import { BUTLER_TICK_MIN } from '../shared/butler'
import { getJobState } from './butler'
import { listJobs, type ButlerJob } from './butler-jobs'

/** 节拍的真值住在共享层 —— 「按你立的规矩盯着」那条 job 要在自己的描述里报这个数。 */
const TICK_MS = BUTLER_TICK_MIN * 60_000
let timer: ReturnType<typeof setInterval> | null = null
const running = new Set<string>() // 防止一个慢 job 被下一个 tick 重复触发

function maybeRun(job: ButlerJob, now: Date): void {
  const state = getJobState(job.id)
  if (!state.enabled || running.has(job.id)) return
  let due: boolean
  try {
    due = job.due(now, state)
  } catch {
    due = false
  }
  if (!due) return
  running.add(job.id)
  job
    .run(now)
    .catch(() => {
      /* 后台任务失败不影响其它 job / app;下次 tick 按 due 逻辑决定是否重试 */
    })
    .finally(() => running.delete(job.id))
}

function tick(): void {
  const now = new Date()
  for (const job of listJobs()) maybeRun(job, now)
}

let soon: ReturnType<typeof setTimeout> | null = null

export function startButlerScheduler(): void {
  if (timer) return
  timer = setInterval(tick, TICK_MS)
  // 启动后尽快跑一次,让"开机补扫"不必等满一个 tick。走 tickSoon:启动后 3 秒内就停掉的话这一跳也跟着撤。
  tickSoon()
}

/**
 * 注册表里多了 job:3 秒后补一跳。插件的 job 是插件宿主起来之后才登记的,赶不上启动那一跳 ——
 * 不补的话,"开机补扫"对插件就要等满一个 tick(60 秒)。连着登记几次合成一跳;调度器没在跑就不动。
 */
export function tickSoon(): void {
  if (!timer || soon) return
  soon = setTimeout(() => {
    soon = null
    tick()
  }, 3_000)
}

export function stopButlerScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  if (soon) {
    clearTimeout(soon)
    soon = null
  }
}
