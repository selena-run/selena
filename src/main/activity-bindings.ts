// 上下文 → 待办的绑定(§3.2 第 2 步)—— MAIN PROCESS ONLY。
//
// 绑定只有一种:**Selena 项目 → 待办**,复用现成的 `OrgTask.projectId`。他在对账卡上确认过一次
// "这个项目里的时间算给这件",就落一条;之后进这个项目,实时开钟(activity-autoclock.ts)和对账卡
// 的建议都直接用它。
//
// 刻意**不做**域名 / App 的绑定:github.com、docs.google.com、notion.so 这类域名,一个对应的是
// 几十件事 —— 今天在 github 上看的是 A 的 PR,明天是 B 的 issue。绑上一件,之后每一次都会理直气壮地
// 算错,而且实时开钟会据此**自动开钟**,错得比空着更贵(空着至少会进对账卡让他补)。Selena 项目不一样:
// 一个项目目录就是一摊具体的工作,项目 → 待办基本是一对一的。浏览器 / IM 那几路要判归属,
// 只能逐段让秘书看标题猜(§3.2 第二档),那是对账卡的事,不在这里。

import type { ActivityContext } from '../shared/activity'
import type { TasksSnapshot } from '../shared/tasks'
import { updateTask } from './tasks'

/**
 * 这个上下文有没有他确认过的绑定;有就回待办 id(多条时取最近计过时的那条)。
 *
 * 候选 = `projectId` 对得上、不在回收站、状态还在工作流的「未完成」那一列(`workflow.active`)。
 * shared/tasks.ts 里没有现成的"是否已完成"helper;全仓一致的判法就是看在不在 `workflow.active`
 * (clock-autopilot 的 planStep、meeting-clock、tasks-scheduler 都这么判),这里照抄。
 *
 * 多条时取最近计过时的:一个项目挂着好几件在办的事,他最近在给哪件计时,进这个项目多半就是接着
 * 做那件。**正在走的钟算"最近"**(当成无穷大)—— 不然 inferred 钟挂在 A 上时,只要 B 早先的某段
 * 结束得比 A 这段开始得晚,这里就会改口说 B,实时开钟会在同一个项目里来回切。
 * 都没计过时就取快照里的第一条(最早建的那条)。
 */
export function boundTaskFor(ctx: ActivityContext, snap: TasksSnapshot): string | null {
  if (ctx.kind !== 'selena' || !ctx.projectId) return null
  const active = new Set(snap.workflow.active)
  const candidates = snap.tasks.filter((t) => t.projectId === ctx.projectId && !t.deletedAt && active.has(t.state))
  if (!candidates.length) return null
  const ids = new Set(candidates.map((t) => t.id))
  const lastClocked = new Map<string, number>()
  for (const c of snap.clocks) {
    if (!ids.has(c.taskId)) continue
    const at = c.end === null ? Infinity : Math.max(Date.parse(c.start) || -Infinity, Date.parse(c.end) || -Infinity)
    if (at > (lastClocked.get(c.taskId) ?? -Infinity)) lastClocked.set(c.taskId, at)
  }
  let best = candidates[0]
  let bestAt = lastClocked.get(best.id) ?? -Infinity
  for (const t of candidates) {
    const at = lastClocked.get(t.id) ?? -Infinity
    if (at > bestAt) {
      best = t
      bestAt = at
    }
  }
  return best.id
}

/**
 * 把 Selena 项目绑到这件待办上(写 `OrgTask.projectId`)。成功回 true。
 *
 * "成功"按**写进去了没有**判,不是按 `updateTask` 回没回 null:`updateTask` 只认它认识的字段,
 * 不认识的静默忽略、照样回这条待办。只看非 null 的话,引擎哪天不认 `projectId` 了(或者现在
 * 就不认),这里会一直说"绑好了",对账卡上的「以后都算给它」就成了一句空话、没有任何报错。
 */
export function bindProject(projectId: string, taskId: string): boolean {
  if (typeof projectId !== 'string' || !projectId || typeof taskId !== 'string' || !taskId) return false
  try {
    const t = updateTask(taskId, { projectId })
    return t !== null && t.projectId === projectId
  } catch {
    return false
  }
}
