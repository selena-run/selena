// 一张「等你」的卡(权限卡 / 澄清卡 / 方案确认)落到 tabs 上。
//
// 两条路共用这一处:实时广播(App.tsx 的 onPermissionRequest / onQuestion)和新渲染层的补拉
// (hydrate 之后的 `window.api.agent.livePrompts()`)。
//
// ── 补的是哪个洞(S3,2026-11-07 交叉复核)─────────────────────────────────────
// Dock 角标 = 🔔 + 主进程 pending 表里在等你的对话数(main/dock-badge.ts)。可三种卡只在
// park() 那一下 broadcast 一次;卡不落盘(chat-log.ts 的 toPersistedTab 不存 perms/asks/plan),
// catchUp 只补 agent:event。于是关窗再开 / 重载之后,Dock 说「1 在等你」,新窗口里一张卡都没有
// —— agent 停在一个看不见的问题上。会被误读的计数比没有计数更坏。补法是新渲染层 hydrate 完
// 问一次主进程「现在还有哪些卡开着」(main/agent-ipc.ts 的 agent:live-prompts)。
//
// ── 为什么必须按 requestId 幂等 ────────────────────────────────────────────────
// 补拉一来,同一张卡就可能从两条路各来一次:补拉回包里有它,同时往返途中那次广播、或 park 在
// 「没人在听」时起的轮询补投(窗口一出现就 broadcast,见 ipc-context.ts 的 park ②)也到了。
// 以前 perms/asks 是无条件 append —— 2026-09-05 修过的「桌面每张卡收到两份」是同一类病。
//  · 权限卡 / 澄清卡:同 requestId 已在 → 原样返回(同一个对象,setTabs 据此跳过重渲染)。
//  · 方案确认(ExitPlanMode):同 requestId 已是 tab.plan → **原样放过**。不能把 plan 换成新
//    对象(人已经批过 / 要求调整过的话会把 `decided` 冲掉、提示条复活),也不能再改 rightTabs /
//    activeRightId(人可能已经切去别的右标签,重复到达一次就把他拽回「方案」是打架)。
//
// 纯函数:不碰 React / window.api / 造 id 的全局计数器(新「方案」右标签的 id 由调用方给,
// 只在真要新建时才去要)。App.tsx 只负责把它们塞进 setTabs 的 updater。

import type { AgentQuestion, PermissionRequest } from '../../shared/agent'
import type { PlanDoc, RightTab, Tab } from './chat-types'

/** 补拉回来的那一批(preload 的 coerceLivePrompts 已经按通道分好、按 guard 过过形状)。 */
export interface LivePrompts {
  perms: readonly PermissionRequest[]
  asks: readonly AgentQuestion[]
}

/**
 * 一张权限卡落到它那条对话上。`tool === 'ExitPlanMode'` 的是方案确认:正文写进 `tab.plan`、
 * 备好「方案」右标签并切过去(语义同改动前 App.tsx 里那段,见那儿 C6 的注释)。
 * `docId()` 只在这条对话还没有「方案」右标签时才会被调到。
 */
export function withPermCard(tab: Tab, req: PermissionRequest, docId: () => string): Tab {
  if (req.tool === 'ExitPlanMode') {
    if (tab.plan?.requestId === req.requestId) return tab
    const plan: PlanDoc = { requestId: req.requestId, markdown: req.technical || req.summary }
    const existingDoc = tab.rightTabs.find((rt) => rt.kind === 'doc')
    const id = existingDoc ? existingDoc.id : docId()
    const rightTabs: RightTab[] = existingDoc ? tab.rightTabs : [...tab.rightTabs, { id, kind: 'doc', title: '方案' }]
    return { ...tab, plan, rightTabs, activeRightId: id }
  }
  if (tab.perms.some((p) => p.requestId === req.requestId)) return tab
  return { ...tab, perms: [...tab.perms, req] }
}

/** 一张澄清卡落到它那条对话上。同 requestId 已在 → 原样返回。 */
export function withAskCard(tab: Tab, q: AgentQuestion): Tab {
  if (tab.asks.some((a) => a.requestId === q.requestId)) return tab
  return { ...tab, asks: [...tab.asks, q] }
}

/** 把 `land` 用在 `runId` 那一条上;一处都没变就返回 `tabs` 本身。 */
function landOn(tabs: Tab[], runId: string, land: (t: Tab) => Tab): Tab[] {
  let changed = false
  const next = tabs.map((t) => {
    if (t.id !== runId) return t
    const n = land(t)
    if (n !== t) changed = true
    return n
  })
  return changed ? next : tabs
}

/** 整份 tabs 上落一张权限卡。没有那条对话 / 已经落过 → 返回 `tabs` 本身。 */
export function landPerm(tabs: Tab[], req: PermissionRequest, docId: () => string): Tab[] {
  return landOn(tabs, req.runId, (t) => withPermCard(t, req, docId))
}

/** 整份 tabs 上落一张澄清卡。没有那条对话 / 已经落过 → 返回 `tabs` 本身。 */
export function landAsk(tabs: Tab[], q: AgentQuestion): Tab[] {
  return landOn(tabs, q.runId, (t) => withAskCard(t, q))
}

/**
 * 补拉回来的一批一次落地。`docIdFor(requestId)`:那张方案要新建「方案」右标签时的 id。
 *
 * `orphans` = 屏上没有那条对话的卡(标签已经关了、或者手机开的还没被认领)。它们照样不画 ——
 * 实时那条路也是静默 map 过去的 —— 但这里要**报出来**:Dock 还数着它们,屏上却没有,这正是
 * S3 那种对不上;调用方至少得在控制台留一句,别让下一个排查的人从零猜。
 */
export function landLivePrompts(
  tabs: Tab[],
  live: LivePrompts,
  docIdFor: (requestId: string) => string
): { tabs: Tab[]; orphans: Array<{ requestId: string; runId: string }> } {
  const ids = new Set(tabs.map((t) => t.id))
  const orphans: Array<{ requestId: string; runId: string }> = []
  let next = tabs
  for (const req of live.perms) {
    if (!ids.has(req.runId)) orphans.push({ requestId: req.requestId, runId: req.runId })
    else next = landPerm(next, req, () => docIdFor(req.requestId))
  }
  for (const q of live.asks) {
    if (!ids.has(q.runId)) orphans.push({ requestId: q.requestId, runId: q.runId })
    else next = landAsk(next, q)
  }
  return { tabs: next, orphans }
}

/** 排到队尾;同一条(同 requestId)再来一次返回原队列。 */
export function withRequest<T extends { requestId: string }>(queue: readonly T[], req: T): readonly T[] {
  return queue.some((r) => r.requestId === req.requestId) ? queue : [...queue, req]
}

/** 答完 / 作废的那条出队,不管它排在第几个。没有它就返回原队列。 */
export function withoutRequest<T extends { requestId: string }>(queue: readonly T[], requestId: string): readonly T[] {
  return queue.some((r) => r.requestId === requestId) ? queue.filter((r) => r.requestId !== requestId) : queue
}
