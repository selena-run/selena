// 「还有多少时间没对上」—— 全应用一份(标题栏待办按钮上的琥珀点 + 待办页时间栏的摘要)。
//
// 只调 `activity.pending()`:主进程保证它只读本地(时间线文件 + 待办快照 + ignored),不调模型、
// 不调外部 CLI,所以可以随手调。什么时候重拉:
//  · 第一个订阅者挂上时;
//  · 主进程喊 `onPendingChanged`(离开一小时以上回来 / 有人落了账);
//  · 窗口重新拿到焦点;
//  · 每 `PENDING_POLL_MS` 一次 —— 今天这一段是边干边长的,不轮询的话点会一直停在"没有";
//  · 别处主动 `refreshPending()`(待办页里补了钟 / 建了条,见 activity-timecol.tsx)。
//
// 单独成一个文件而不是放在 activity-reconcile.tsx:标题栏在 App 的主 chunk 里,待办那一大块是
// 懒加载的,别为了一颗点把它拖进首屏。

import { useSyncExternalStore } from 'react'
import type { ReconcilePending } from '../../shared/activity'
import { workPending } from '../../shared/activity-rest'
import type { ActivityApi } from '../../shared/api/activity'

export const PENDING_POLL_MS = 5 * 60_000

function bridge(): ActivityApi | undefined {
  return (window.api as { activity?: ActivityApi } | undefined)?.activity
}

/** 45 → 「45 分钟」;80 → 「1 小时 20 分」;120 → 「2 小时」。 */
export function fmtMinutes(min: number): string {
  const m = Math.max(0, Math.round(min))
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  const r = m % 60
  return r ? `${h} 小时 ${r} 分` : `${h} 小时`
}

/** `YYYY-MM-DD` → 「10月24日」。 */
export function dayDate(day: string): string {
  const [, mo, d] = day.split('-').map(Number)
  return `${mo}月${d}日`
}

/** `YYYY-MM-DD`(本地)→ 今天 / 昨天 / 前天 / 10月24日。 */
export function dayLabel(day: string, now: number): string {
  const [y, mo, d] = day.split('-').map(Number)
  const t = new Date(now)
  const today = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()
  const diff = Math.round((today - new Date(y, mo - 1, d).getTime()) / 86400000)
  if (diff === 0) return '今天'
  if (diff === 1) return '昨天'
  if (diff === 2) return '前天'
  return dayDate(day)
}

/**
 * 有没有**真要他认的**待对账(扣掉休息时间里的离开 / 习惯性丢掉的来源之后)。琥珀点按这个亮:
 * 夜里锁屏 8 小时、午饭那一个钟头不该让人觉得「还有账没对」。
 */
export function hasWorkPending(pending: readonly ReconcilePending[]): boolean {
  return pending.some((d) => workPending(d).segments > 0)
}

/**
 * 标题栏按钮的提示:「待办 · 今天 4 段、昨天 2 段没对上(共 3 小时 34 分)」。只按要认的那部分数;
 * 建议丢掉的另起一句「另有 N 段休息时间建议丢掉」。都没有就只是「待办」。
 */
export function pendingTitle(pending: readonly ReconcilePending[], now: number): string {
  const all = pending.filter((d) => d.segments > 0)
  const days = all.map((d) => ({ day: d.day, ...workPending(d) })).filter((d) => d.segments > 0).sort((a, b) => b.day.localeCompare(a.day))
  const drops = all.reduce((n, d) => n + (d.suggestDrop?.segments ?? 0), 0)
  const tail = drops ? `另有 ${drops} 段建议丢掉(休息时间 / 你常丢的)` : ''
  if (days.length === 0) return tail ? `待办 · ${tail}` : '待办'
  const parts = days.map((d) => `${dayLabel(d.day, now)} ${d.segments} 段`).join('、')
  return `待办 · ${parts}没对上(共 ${fmtMinutes(days.reduce((n, d) => n + d.minutes, 0))})${tail ? `;${tail}` : ''}`
}

// ── 全局一份 ─────────────────────────────────────────────────────────────────

const EMPTY: ReconcilePending[] = []
let current: ReconcilePending[] = EMPTY
const subs = new Set<() => void>()
let seq = 0
let teardown: (() => void) | null = null

function emit(next: ReconcilePending[]): void {
  current = next
  for (const f of subs) f()
}

/** 重拉一次。并发的几次只认最后发出的那次的结果(先发的晚回来不许盖掉新的)。 */
export function refreshPending(): Promise<void> {
  const api = bridge()
  if (!api) return Promise.resolve()
  const my = ++seq
  return api
    .pending()
    .then((p) => {
      if (my === seq) emit(p.filter((d) => d.segments > 0))
    })
    .catch(() => {})
}

function start(): () => void {
  void refreshPending()
  const off = bridge()?.onPendingChanged(() => void refreshPending())
  const onFocus = (): void => void refreshPending()
  window.addEventListener('focus', onFocus)
  const t = setInterval(() => void refreshPending(), PENDING_POLL_MS)
  return () => {
    off?.()
    window.removeEventListener('focus', onFocus)
    clearInterval(t)
  }
}

function subscribe(f: () => void): () => void {
  subs.add(f)
  if (subs.size === 1) teardown = start()
  return () => {
    subs.delete(f)
    if (subs.size === 0) {
      teardown?.()
      teardown = null
    }
  }
}

/** 最近几天(今天 + 往前 2 天)还有没对上的段的那些天。没有就是空数组。 */
export function usePendingReconcile(): ReconcilePending[] {
  return useSyncExternalStore(subscribe, () => current)
}

/** 只给单测:清掉全局那一份。 */
export function _resetPendingForTest(): void {
  teardown?.()
  teardown = null
  subs.clear()
  current = EMPTY
  seq = 0
}
