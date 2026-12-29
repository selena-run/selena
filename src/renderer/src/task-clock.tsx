// 待办计时的「逐秒走字」—— 只住在**真正把秒数画出来**的叶子上(optimization-review-2026-10-30 §4 P3)。
//
// 原先那个 1Hz 的 `nowTick` 住在 useTasks 里,而 useTasks 是 App 顶层调的 hook ⇒ 计时期间整棵
// App 每秒重渲一次(连带所有没 memo 的面板)。useTasks 头注里写的"只让药丸和那一行重渲"是
// 当初的意图,但 hook 放在 App 里,setState 落的就是 App。
//
// 现在:useTasks 只给"谁在计时 + 从什么时候开始"(这俩只在开钟/停钟时变),走字下沉到这里 ——
// 标题栏药丸和待办行里那串秒数都是 <TaskClockText>,取消计时那句确认在 tasks.tsx 里自己走。
// 同 chat-views.tsx 的 `useElapsedSec` 那条纪律:**走钟的 state 别提回上层**。提到 TasksPane 也
// 不行:它底下是整块看板,重渲一次连量带画 70–140ms(2026-12-29 在真机上录的),开着钟就每秒卡一下。
// 面板里按分钟显示的数(预估徽标的已计时、「此刻」)走 useMinuteTick,一分钟一次。

import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { fmtClock } from './task-types'

/** 从 `startIso` 到 `now` 过了几整秒。负数(时钟回拨 / 开始时刻在未来)夹到 0;读不出来的时间串给 0。 */
export function elapsedSecSince(startIso: string, now: number): number {
  const t = Date.parse(startIso)
  if (Number.isNaN(t)) return 0
  return Math.max(0, Math.floor((now - t) / 1000))
}

/**
 * 1Hz 走一格的秒数。`start` 为 null 或 `enabled` 为假时**不装 interval**(停钟 / 面板藏着时
 * 这一块一点都不该走)。
 *
 * 重新 enabled / 换了一只钟的那一下,`now` 还是上次停走时的值 —— 补一次 `Date.now()` 放在
 * **layout** effect 里:它的 setState 在浏览器画之前同步重渲,旧读数不会被画出来一帧
 * (放普通 effect 的话,藏着的待办面板再露面时会先闪一下停走那刻的秒数)。
 */
export function useTaskElapsedSec(start: string | null, enabled = true): number {
  const [now, setNow] = useState(() => Date.now())
  const ticking = start !== null && enabled
  useLayoutEffect(() => {
    if (ticking) setNow(Date.now())
  }, [ticking, start])
  useEffect(() => {
    if (!ticking) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [ticking, start])
  return start === null ? 0 : elapsedSecSince(start, now)
}

/**
 * 那串 `h:mm:ss`。整个组件就是一段文字 —— 每秒重渲的只有它。
 * `enabled=false`(待办面板藏着)时不走,再露面那一下当场取一次现在。
 */
export function TaskClockText({ start, enabled = true }: { start: string; enabled?: boolean }): ReactNode {
  return fmtClock(useTaskElapsedSec(start, enabled))
}

/** 每到整分钟让调用方重渲一次(它自己取 Date.now())。`enabled=false` 时不装定时器。 */
export function useMinuteTick(enabled: boolean): void {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let t: ReturnType<typeof setTimeout>
    const arm = (): void => {
      t = setTimeout(() => {
        tick((n) => n + 1)
        arm()
      }, 60_000 - (Date.now() % 60_000))
    }
    arm()
    return () => clearTimeout(t)
  }, [enabled])
}
