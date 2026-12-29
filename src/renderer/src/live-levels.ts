// 渲染层重载之后,把主进程记着的两条**电平**灌回 tabs:「这一轮在跑」(`Tab.running`)和
// 「名下还有后台活」(`Tab.bgTasks`)。
//
// ── 补的是哪个洞(2026-12-01 用户实测)───────────────────────────────────────────
// 两条都不落盘(chat-log.ts 的 toPersistedTab),而两条在事件流里都是"不变就不再说"的:
//  · `busy` 是边沿 —— 一轮只发开跑那一条 `busy:true`;
//  · `bg-tasks` 是电平 —— 成员不变就不会再发,SDK 也不会因为界面重载就重发。
// `catchUp` 对同一个 webContents 的重载什么都不补(fanout 的 windowStart 还是最早建窗那一刻)。
// 于是一次重载 —— ⌘R、根错误边界的「重新载入」、更新后懒加载扑空把整窗打进根边界 —— 之后,
// 正在办事的对话在标签条(第三档慢转)、悬停提示(bgTabHint)、项目条「活跃」上同时熄掉,
// 直到某件后台活结束、SDK 重发一份全集为止。当天那次是三件后台活整整十几分钟看不见。
// 补法同 live-prompts.ts:hydrate 完问一次主进程(`agent:live-levels`,run-busy.ts / bg-work.ts
// 一直在广播口旁听着记)。
//
// ── 规则 ─────────────────────────────────────────────────────────────────────
//  · 后台清单:快照里有这段 ⇒ **整份覆盖**;快照里没有 ⇒ **不动**。
//    不反向清零,因为快照没有资格说"没活":归零只认 `bg-tasks` 空集 / `session` procStart
//    (chat-log.ts 那一格的纪律)。何况刚 hydrate 的标签本来就是 undefined,没东西可清;唯一
//    带着值进来的是 ⌘⇧T 撤销关标签(restoreClosedAt)那条,它自己知道子进程还活不活。
//  · 在跑:快照里有、标签上没在跑 ⇒ 点亮,`startedAt` 取主进程记的开跑时刻(计时器接着真实
//    起点走,不从重载那一刻重新算)。快照里没有 ⇒ 不动,理由同上。
//
// ── 为什么"快照覆盖"不怕顺序 ────────────────────────────────────────────────────
// 主进程的 handler 是同步的,回包在那一拍里发出,之后的广播一定排在它后面到达(同一个
// webContents 的 IPC 保序),所以**比快照新的事件一定在快照之后落地**。比快照旧、却因为
// `intake` 攒着 / FLUSH_MS 节流而晚于快照落地的那些,按原顺序 reduce 完,停在的正是快照那一刻
// 的状态(两边认 `bg-tasks`/`session` 的规则是同一套)—— 收敛,不会停在旧值上。
//
// 纯函数,不碰 React / window.api。没有任何变化时返回**同一个数组**,setTabs 据此跳过重渲染。

import type { LiveLevels } from '../../shared/api/agent'
import type { BgTask, Tab } from './chat-types'

function sameTasks(a: readonly BgTask[] | undefined, b: readonly BgTask[]): boolean {
  if (!a || a.length !== b.length) return false
  return a.every((t, i) => t.taskId === b[i].taskId && t.taskType === b[i].taskType && t.description === b[i].description)
}

export function landLiveLevels(tabs: Tab[], levels: LiveLevels): Tab[] {
  if (levels.busy.length === 0 && levels.bg.length === 0) return tabs
  const since = new Map(levels.busy.map((b) => [b.runId, b.since]))
  const bg = new Map(levels.bg.map((b) => [b.runId, b.tasks]))
  let changed = false
  const next = tabs.map((t) => {
    let out = t
    const tasks = bg.get(t.id)
    if (tasks && tasks.length && !sameTasks(t.bgTasks, tasks)) {
      out = { ...out, bgTasks: tasks.map((x) => ({ taskId: x.taskId, taskType: x.taskType, description: x.description })) }
    }
    const s = since.get(t.id)
    if (s !== undefined && !out.running) {
      out = { ...out, running: true, startedAt: out.startedAt ?? s }
    }
    if (out !== t) changed = true
    return out
  })
  return changed ? next : tabs
}
