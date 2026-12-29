// 插件声明的图章名单(`window.api.plugins.stamps()`),整个渲染进程一份。
//
// 第一次有组件要用才去取,之后跟 `onStampsChanged` 重取。取不到(测试里没有 window.api、主进程还没起插件)
// 就是空名单 —— 失效方向是「图章显示成一枚普通 #标签」,不是画错。

import { useSyncExternalStore } from 'react'
import type { TagStamp } from '../../shared/task-stamps'

const EMPTY: readonly TagStamp[] = []
let current: readonly TagStamp[] = EMPTY
let started = false
const subs = new Set<() => void>()

function set(next: readonly TagStamp[]): void {
  const v = next.length ? next.map(({ tag, label, hint }) => ({ tag, label, ...(hint ? { hint } : {}) })) : EMPTY
  if (JSON.stringify(v) === JSON.stringify(current)) return
  current = v
  for (const fn of subs) fn()
}

function load(): void {
  const api = typeof window !== 'undefined' ? window.api?.plugins : undefined
  if (!api?.stamps) return
  api
    .stamps()
    .then((l) => set(Array.isArray(l) ? l : EMPTY))
    .catch(() => {})
}

function start(): void {
  if (started) return
  started = true
  load()
  const api = typeof window !== 'undefined' ? window.api?.plugins : undefined
  api?.onStampsChanged?.(load)
}

function subscribe(fn: () => void): () => void {
  start()
  subs.add(fn)
  return () => {
    subs.delete(fn)
  }
}

const get = (): readonly TagStamp[] => current

/** 此刻在跑的插件声明的图章。配 shared/task-stamps.ts 的 `taskStamps(task, stamps)` 用。 */
export function useTagStamps(): readonly TagStamp[] {
  return useSyncExternalStore(subscribe, get, get)
}

/** 测试用:直接塞一份名单(不经 window.api)。 */
export function setTagStampsForTest(list: readonly TagStamp[]): void {
  started = true
  set(list)
}
