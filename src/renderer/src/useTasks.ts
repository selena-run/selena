// Renderer state for the org/GTD task manager. Loads the main-owned snapshot once,
// then stays live via window.api.tasks.onChange (the agent.onEvent idiom). Called in App
// so the titlebar clock pill works even when the Tasks view isn't mounted; the snapshot is
// passed down to <TasksPane> as a prop.
//
// ⚠️ 这里**不再走钟**(2026-10-30,optimization-review §4 P3)。原先 1Hz 的 `nowTick` 住在这儿,
//    头注写的是"只让药丸和那一行每秒重渲" —— 但这个 hook 是 App 顶层调的,setState 落的是
//    App,计时期间整棵 App 每秒重渲。逐秒走字下沉到了 task-clock.tsx 的叶子组件里;这里只给
//    `running`(开钟/停钟时才变)。别把 `elapsedSec` 加回来。

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ClockEntry, OrgTask, TaskEvent, TasksSnapshot } from '../../shared/tasks'
import { applyTaskEvent, DEFAULT_WORKFLOW } from '../../shared/tasks'

const EMPTY: TasksSnapshot = {
  version: 1,
  tasks: [],
  clocks: [],
  workflow: { active: [...DEFAULT_WORKFLOW.active], done: [...DEFAULT_WORKFLOW.done] }
}

/** The globally-running clock + its task, or null. */
export type RunningClock = { entry: ClockEntry; task: OrgTask } | null

export interface TasksState {
  snapshot: TasksSnapshot
  running: RunningClock
}

export function runningIn(s: TasksSnapshot): RunningClock {
  const entry = s.clocks.find((c) => c.end === null)
  const task = entry && s.tasks.find((t) => t.id === entry.taskId)
  return entry && task ? { entry, task } : null
}

/** onSignal receives events this hook doesn't itself know how to fold into `snapshot`
 *  (dangling-clock recovery, due reminders) so App can surface them as notices. Every
 *  other kind(全量 `change`、以及 `task-changed`/`task-removed`/`clocks-changed`/
 *  `workflow-changed` 这几种增量)都交给共享的 `applyTaskEvent`(shared/tasks.ts)拼对
 *  snapshot——不在这儿再手写一遍合并逻辑,免得跟 settings.tsx 那份独立订阅悄悄漂开。 */
export function useTasks(onSignal?: (e: TaskEvent) => void): TasksState {
  const [snapshot, setSnapshot] = useState<TasksSnapshot>(EMPTY)
  const signalRef = useRef(onSignal)
  signalRef.current = onSignal

  useEffect(() => {
    let alive = true
    window.api.tasks
      .list()
      .then((s) => {
        if (alive) setSnapshot(s)
      })
      .catch(() => {})
    const off = window.api.tasks.onChange((e) => {
      if (e.kind === 'dangling-clock' || e.kind === 'due') {
        signalRef.current?.(e)
        return
      }
      setSnapshot((s) => applyTaskEvent(s, e))
    })
    return () => {
      alive = false
      off()
    }
  }, [])

  // 身份要稳:它是 memo 过的 <TasksPane> 的 prop,每次现造一个对象那层 memo 就白包了。
  const running = useMemo(() => runningIn(snapshot), [snapshot])
  return { snapshot, running }
}
