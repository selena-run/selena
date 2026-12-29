// 法定节假日表的渲染层同步 —— 主进程独占文件(main/holidays.ts),这里只拿快照 + 订阅推送,
// 设进 shared/workcal.ts 的模块状态。用到「哪天上班」的组件挂 `useWorkcal()`,拿返回的版本号当 memo 依赖。
//
// ⚠️ 模块级只起一次同步(第一个 useWorkcal 起):表是全局的一份,不该每个组件各拉一遍。
// ⚠️ 桥上缺这几个方法时安静地不同步(同 use-sched-prefs.ts):jsdom 单测只桩了它们关心的方法,
//    那时 workcal 是空表 = 退回周末规则,和原来的行为一样。

import { useSyncExternalStore } from 'react'
import { setWorkcal, subscribeWorkcal, workcalVersion } from '../../shared/workcal'

let started = false

function startSync(): void {
  if (started) return
  started = true
  const api = window.api?.tasks as Partial<typeof window.api.tasks> | undefined
  api?.workcal?.()
    .then((s) => setWorkcal(s))
    .catch(() => {})
  api?.onWorkcal?.((s) => setWorkcal(s))
}

/** 节假日表的版本号(每换一次表 +1)。 */
export function useWorkcal(): number {
  startSync()
  return useSyncExternalStore(subscribeWorkcal, workcalVersion)
}

/** 看板翻到没收录的年份时让主进程补拉(主进程那边自己限频)。 */
export function ensureWorkcalYears(years: readonly number[]): void {
  const api = window.api?.tasks as Partial<typeof window.api.tasks> | undefined
  for (const y of years) void api?.workcalEnsureYear?.(y).catch(() => {})
}
