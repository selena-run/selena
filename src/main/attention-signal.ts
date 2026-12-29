// Selena **里面**的注意力信号 —— 「这一分钟他最后在哪个项目上交互过」。MAIN PROCESS ONLY.
//
// 给活动采样器(activity-sampler.ts)用:前台是 Selena 时,不再看外面(方案稿 D4),而是按这里
// 记下的最后一次交互把这一分钟归给某个项目(D1「按注意力」)。
//
// 只记"人"的动作:发 prompt、答卡片、编辑器/终端里打字(渲染层节流上报)、切项目。
// **agent 自己在跑不算** —— 后台 agent 跑的时间不是他的工时(D1)。
//
// 纯内存、只留最近一小段:采样器每 20s 来取一次,这里不需要历史。

export type InteractionKind = 'prompt' | 'answer' | 'typing' | 'switch'

export interface Interaction {
  projectId: string
  kind: InteractionKind
  at: number
}

/** 留多久。采样器 20s 一跳,留 10 分钟足够它漏几跳也还对得上。 */
const KEEP_MS = 10 * 60_000
/** 防刷爆:打字心跳本来就节流过,这里再兜一层上限。 */
const MAX_ENTRIES = 500

let log: Interaction[] = []

/** 记一次交互。`projectId` 为空就不记(没有归属的交互对采样器没有意义)。永不抛。 */
export function noteInteraction(projectId: unknown, kind: InteractionKind, at = Date.now()): void {
  if (typeof projectId !== 'string' || !projectId) return
  log.push({ projectId, kind, at })
  const floor = at - KEEP_MS
  if (log.length > MAX_ENTRIES || (log[0] && log[0].at < floor)) {
    log = log.filter((e) => e.at >= floor).slice(-MAX_ENTRIES)
  }
}

/** `[since, until]` 区间里的交互,按时间先后。 */
export function interactionsBetween(since: number, until = Date.now()): Interaction[] {
  return log.filter((e) => e.at >= since && e.at <= until)
}

/** 最后一次交互(不限项目);没有就 null。 */
export function lastInteraction(): Interaction | null {
  return log.length ? log[log.length - 1] : null
}

/** 测试用。 */
export function _resetInteractionsForTest(): void {
  log = []
}
