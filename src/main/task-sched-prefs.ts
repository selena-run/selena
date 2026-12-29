// 待办排期偏好的落盘那一半 —— MAIN PROCESS ONLY。形状和"为什么不放设置 store"见
// shared/task-sched.ts 顶注。cache + createWriter 防抖原子写,同 background-spend.ts。
//
// 两个写方:设置页 / 待办面板(`setSchedPrefs`,整份替换)和同名继承(`noteProjectForTitle`,
// 只改 `byTitle` 一格)。都在主进程里串行发生,不存在"整块往返冲掉"的问题 —— 这正是把它从
// 设置 store 里挪出来的原因。

import { readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { createWriter } from './store-file'
import { broadcast as fanout } from './fanout'
import { CH } from '../shared/api/channels'
import { coerceTaskSchedPrefs, projectOf, type TaskSchedPrefs } from '../shared/task-sched'
import type { OrgTask } from '../shared/tasks'
import { isCalendarTask } from '../shared/butler'
import { inheritProjectByTitle, setFreshImportHook } from './tasks'

function file(): string {
  return join(app.getPath('userData'), 'task-sched.json')
}

let cache: TaskSchedPrefs | null = null
const writer = createWriter(file, () => cache ?? coerceTaskSchedPrefs({}))

export function getSchedPrefs(): TaskSchedPrefs {
  if (cache) return cache
  try {
    cache = coerceTaskSchedPrefs(JSON.parse(readFileSync(file(), 'utf8')))
  } catch {
    cache = coerceTaskSchedPrefs({})
  }
  return cache
}

function commit(next: TaskSchedPrefs): TaskSchedPrefs {
  cache = next
  writer.schedule()
  fanout(CH.tasks.schedPrefsChanged, next)
  return next
}

/** 整份替换(设置页 / 面板里新建项目)。`byTitle` 不在入参里就沿用旧的 —— 渲染层没理由碰它。 */
export function setSchedPrefs(input: unknown): TaskSchedPrefs {
  const cur = getSchedPrefs()
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  // `planRules` 不在入参里就沿用;传 '' / 等于默认的 = 恢复默认(coerce 把它丢掉,不落盘)。
  return commit(
    coerceTaskSchedPrefs({ byTitle: cur.byTitle, workSpans: cur.workSpans, pcolEm: cur.pcolEm, projects: cur.projects, planRules: cur.planRules, ...o })
  )
}

/**
 * 一条待办的标签刚被人改过 —— 是日历来源的话,记下/抹掉「这个标题 → 哪个项目」,
 * 并给清单里同标题、还没挂项目的那几场补上(新同步进来的走 fresh-import 钩子)。
 *
 * 只认**人**改的那一下(tasks-ipc 的 update 入口调它),秘书 / 同步的写入不触发:
 * 继承表记的是"人的判断",自动的那些本来就是从这张表派生的,再记回来就成了自己喂自己。
 */
export function noteProjectForTitle(task: OrgTask | null): void {
  if (!task || !isCalendarTask(task)) return
  const prefs = getSchedPrefs()
  const p = projectOf({ tags: [], userTags: task.userTags }, prefs.projects)
  const had = prefs.byTitle[task.title]
  if (p && had === p.tag) return
  if (!p && had === undefined) return
  const byTitle = { ...prefs.byTitle }
  if (p) byTitle[task.title] = p.tag
  else delete byTitle[task.title]
  commit({ ...prefs, byTitle })
  if (p) {
    const isProj = new Set(prefs.projects.map((x) => x.tag))
    inheritProjectByTitle(task.title, p.tag, (g) => isProj.has(g))
  }
}

/** 挂上同步那一侧的钩子 —— main 启动时调一次。 */
export function initTaskSchedPrefs(): void {
  setFreshImportHook((t) => {
    const prefs = getSchedPrefs()
    const tag = prefs.byTitle[t.title]
    if (!tag || !prefs.projects.some((p) => p.tag === tag)) return
    const ut = t.userTags ?? []
    if (!ut.includes(tag)) t.userTags = [tag, ...ut]
  })
}
