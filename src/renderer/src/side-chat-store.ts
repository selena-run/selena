// 「岔开问一句」面板的状态 —— 按 tabId 各存一份,**活得比 <Composer> 的挂载久**。
//
// ── 为什么不放在组件 state 里(2026-11-23 改) ──────────────────────────────────────
// 输入区是跟着会话挂载的,而会话在两种再正常不过的操作里会被卸载:① 切项目(App 的
// visibleTabs 按 pid 过滤,旧项目的会话整批从 DOM 摘掉);② 常驻名额淘汰(RESIDENT_TAB_CAP)。
// 原来面板开没开(Composer 的 `side`)、问答几轮(SideChat 的 `turns`)都是 useState,
// 卸载时还顺手 sideCancel 掉在路上的那一问 —— 用户实测:问了一句、切去别的项目、回来,
// 面板没了,那一问也被取消了。草稿早就因为同一个原因挪进了 App 的 draftsRef,这块漏了。
//
// 「关掉就清空」的语义不变,只是把「关掉」收窄成**人真的关了它**:
//   · 点 × / Esc(closeSide);
//   · 这条会话真的被掐掉(App 的 killNow → closeSide)—— 关标签宽限期里撤销回来的不算。
// 卸载不再是关掉。
//
// 不落盘:这是"顺口一问",跨重启留着就变成第二条对话了(side-chat.tsx 头注)。
//
// 答案是**写进这里**的,不是写进组件:卸载期间回来的答案照样落地,切回来就看得见。

import { useSyncExternalStore } from 'react'
import { SIDE_QUESTION_MAX, type SideAnswer } from '../../shared/agent'
import { newSideReqId, settleSideTurn, sideHistoryOf, type SideTurn } from './side-chat-model'

export interface SideState {
  /** 打开时带进来的那句(`/btw xxx`);`n` 每开一次 / 每 `/btw` 一句就 +1。 */
  seed: { n: number; q: string }
  /** 已经处理过的 seed.n —— 重挂时不会把同一句再问一遍。 */
  seedDone: number | null
  turns: SideTurn[]
  /** 面板里那个输入框的正文(没发出去的那句),卸载重挂也留着。 */
  draft: string
  /** 「有一问在路上」—— 同步记账,同一拍里连问两次只放行一次(见 askSide)。 */
  pendingId: string | null
}

let map: Record<string, SideState> = {}
const subs = new Set<() => void>()

function notify(): void {
  for (const fn of subs) fn()
}

function subscribe(fn: () => void): () => void {
  subs.add(fn)
  return () => {
    subs.delete(fn)
  }
}

function patch(tabId: string, fn: (s: SideState) => SideState): void {
  const cur = map[tabId]
  if (!cur) return
  const next = fn(cur)
  if (next === cur) return
  map = { ...map, [tabId]: next }
  notify()
}

/** 这条会话的侧问面板;`null` = 关着。 */
export function useSide(tabId: string): SideState | null {
  const get = (): SideState | null => map[tabId] ?? null
  return useSyncExternalStore(subscribe, get, get)
}

export function getSide(tabId: string): SideState | null {
  return map[tabId] ?? null
}

/** 打开(或者开着时再 `/btw` 一句)。已经开着的话问答几轮原样保留,只换 seed。 */
export function openSide(tabId: string, q: string): void {
  const cur = map[tabId]
  map = {
    ...map,
    [tabId]: cur
      ? { ...cur, seed: { n: cur.seed.n + 1, q } }
      : { seed: { n: 1, q }, seedDone: null, turns: [], draft: '', pendingId: null }
  }
  notify()
}

/**
 * 关掉 = 清空,还在答的那一问一并取消(主进程那边的 AbortController → 远程节点 → SDK)。
 * 人点 ×/Esc,或者这条会话被真掐掉时调。卸载**不**调 —— 见头注。
 */
export function closeSide(tabId: string): void {
  const cur = map[tabId]
  if (!cur) return
  const rest = { ...map }
  delete rest[tabId]
  map = rest
  notify()
  if (cur.pendingId) void window.api.agent.sideCancel(tabId, cur.pendingId)
}

export function setSideDraft(tabId: string, draft: string): void {
  patch(tabId, (s) => (s.draft === draft ? s : { ...s, draft }))
}

/** 记下这次 seed 处理过了;返回 false = 早处理过(重挂 / StrictMode 第二遍),别再问。 */
export function claimSeed(tabId: string, n: number): boolean {
  const cur = map[tabId]
  if (!cur || cur.seedDone === n) return false
  map = { ...map, [tabId]: { ...cur, seedDone: n } }
  // 不 notify:seedDone 不进渲染,只是个闸。
  return true
}

/**
 * 问一句。返回 `null` = 发出去了;字符串 = 没发,给人看的原因(空串 = 安静地不发:空的 / 上一问还在路上)。
 *
 * pendingId 在 store 里**同步**记账 —— turns 要等下一次渲染才看得到刚 push 的那一轮,
 * 同一拍里连问两次(StrictMode 双跑 effect、seed 和回车撞在一起)会双双放行。
 */
export function askSide(tabId: string, raw: string): string | null {
  const cur = map[tabId]
  const q = raw.trim()
  if (!cur || !q || cur.pendingId) return ''
  if (q.length > SIDE_QUESTION_MAX) return `这一问太长了(${q.length} 字,上限 ${SIDE_QUESTION_MAX})—— 长的需求请发进主对话。`
  const id = newSideReqId()
  const history = sideHistoryOf(cur.turns)
  map = { ...map, [tabId]: { ...cur, pendingId: id, turns: [...cur.turns, { id, question: q, state: 'pending' }] } }
  notify()
  const land = (r: SideAnswer): void => {
    // 面板已经关了(map 里没有这一格,或者关了又开了一个新的)—— patch 找不到这一轮,自然什么都不做。
    patch(tabId, (s) => {
      if (!s.turns.some((t) => t.id === id)) return s
      return {
        ...s,
        pendingId: s.pendingId === id ? null : s.pendingId,
        turns: s.turns.map((t) => (t.id === id ? settleSideTurn(t, r) : t))
      }
    })
  }
  // 主进程那侧承诺不抛;走到 reject 多半是 IPC 本身断了。照实落成一条错误,别让它永远转圈。
  void window.api.agent
    .sideQuestion(tabId, id, q, history)
    .then(land, (err: unknown) => land({ ok: false, error: err instanceof Error ? err.message : String(err) }))
  return null
}

/** 单测用。 */
export function resetSideStore(): void {
  map = {}
  subs.clear()
}
