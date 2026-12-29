// 秘书抽屉读待办快照的两处判据:「今天」那一节列哪些、待办领域卡算不算「已撤销」。
//
// 从 butler-hub.tsx 拆出来只为能单测(2026-11-07,B4):那个文件顶层 import 了 marked/DOMPurify,
// vitest 的 node 环境进不去,而这两处恰好都是"回收站里的被当成活的"那一类 bug 的落点 ——
// 软删除只盖一个 deletedAt、state 还是 TODO,只看 workflow.active 的判据全都会漏。
// 界面那一层(真抽屉、真撤销按钮)由 e2e/offline.mjs 的 [37] 走真路径。

import type { ToolTaskChange } from '../../shared/agent-events'
import type { OrgTask, TasksSnapshot } from '../../shared/tasks'
import { isTrashedTask } from '../../shared/tasks'
import { bucketOf } from './task-types'

/**
 * 抽屉的「今天」切片:未完成、不在回收站、逾期或今天的,逾期在前、今天在后(按时间升序)。
 * 分桶用待办面板同一个 bucketOf,免得同一件事在两处归类不同。
 *
 * 已经出现在「需要你关注」里的那几件(`alertedTaskIds`)**不在这里再列一遍** —— 同一件事上下两行,
 * 下面那行还没有上面那行的按钮,读着像两件事。
 */
export function butlerTodayTasks(tasks: TasksSnapshot | null | undefined, alertedTaskIds: ReadonlySet<string>, now: number): OrgTask[] {
  const active = tasks?.workflow.active ?? []
  return (tasks?.tasks ?? [])
    .filter((t) => {
      if (!active.includes(t.state) || isTrashedTask(t)) return false
      if (alertedTaskIds.has(t.id)) return false
      const b = bucketOf(t, now)
      return b === 'overdue' || b === 'today'
    })
    .sort((a, b) => {
      const x = Date.parse(a.scheduled ?? a.deadline ?? '') || Infinity
      const y = Date.parse(b.scheduled ?? b.deadline ?? '') || Infinity
      return x - y
    })
}

/**
 * 待办领域卡(ButlerTaskCard)此刻算不算「已撤销」、还给不给 ↩撤销。
 *
 * `undoneHere` 是卡片自己那格 state(这张卡上刚点过撤销)。⚠️ 只靠它不够(B4 ④):撤销新建 =
 * 软删除,卡片一重挂那格 state 就回到 false,卡上又是「已记下 ↩撤销」,再点一次就是把回收站里那条
 * 再删一次。所以"新建的那条已经在回收站"也算已撤销 —— 不管是这张卡点的、重挂之前点的,还是他在待办页
 * 按 d 删的,对这张卡来说结果都一样:它记下的那件事已经不在清单上了。
 *
 * 目标在回收站时**一律不给按钮**:完成卡的"退回未完成"会在回收站里改状态,新建卡的"删掉它"已经删过了。
 *
 * 「在回收站 = 已撤销」只在 `done` 之后成立:卡片在工具开跑时就画出来(DECISIONS #34),认领规则是
 * 「同名、秘书来源、最新那条」。撤销后秘书又记一条同名的,新的那条进快照之前认领落在旧的、
 * 已在回收站的那条上 —— 不看 done,正在跑的新卡会先闪一下「已撤销」。
 */
export function taskCardUndo(
  op: ToolTaskChange['op'],
  target: Pick<OrgTask, 'deletedAt'> | undefined,
  done: boolean,
  undoneHere: boolean
): { undone: boolean; canUndo: boolean } {
  const trashed = !!target && isTrashedTask(target)
  const undone = undoneHere || (done && op === 'add' && trashed)
  const canUndo = done && !undone && !!target && !trashed && (op === 'add' || op === 'complete')
  return { undone, canUndo }
}
