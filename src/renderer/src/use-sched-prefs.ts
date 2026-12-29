// 排期偏好(项目表 / 同名继承 / 工作时间段)的渲染层订阅 —— 主进程独占一份 sidecar
// (main/task-sched-prefs.ts),这里只读 + 订阅变更。待办面板、详情、设置页各挂一份,互不经 props。
//
// ⚠️ 桥上缺这两个方法时**安静地退回空表**,不抛:jsdom 单测(tasks-search.test.tsx 那一批)
//    只桩了它们关心的那几个 tasks.* 方法,一个排期偏好的订阅不该把整块面板的测试带崩;
//    真实环境里两者恒在(preload/api/tasks.ts)。

import { useEffect, useState } from 'react'
import { EMPTY_SCHED_PREFS, type TaskSchedPrefs } from '../../shared/task-sched'

export function useSchedPrefs(): TaskSchedPrefs {
  const [prefs, setPrefs] = useState<TaskSchedPrefs>(EMPTY_SCHED_PREFS)
  useEffect(() => {
    let alive = true
    const api = window.api?.tasks as Partial<typeof window.api.tasks> | undefined
    api?.schedPrefs?.()
      .then((p) => {
        if (alive) setPrefs(p)
      })
      .catch(() => {})
    const off = api?.onSchedPrefs?.((p) => {
      if (alive) setPrefs(p)
    })
    return () => {
      alive = false
      off?.()
    }
  }, [])
  return prefs
}
