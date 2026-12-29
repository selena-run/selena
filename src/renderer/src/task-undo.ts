// 待办的撤销(⌃/,org-agenda 的 `org-agenda-undo`):这块面板自己的一条栈,最近 20 步。
//
// 为什么不走输入框那条撤销历史:焦点在清单上时 ⌃/ 说的是「刚才对待办做的那一下」,不是聊天框里的字。
// 为什么不是整条快照回滚:待办同时被秘书、手机、日历同步改着,整条盖回去会把别人刚写的一起抹掉。
// 所以每一步只记**这次动过的那几个字段**,撤的时候先看它们还是不是当时改成的样子 —— 是就还原,
// 不是就说明后来又有人改过,不硬盖、说出来。
//
// 提示条上的「撤销」和 ⌃/ 是同一步的两个入口:哪边先撤,这一步就用掉了。
// 不进栈的:标题 / 备注(打字有它自己的撤销)、计时的开始和结束(那是工时记录,要改去时间栏改)。

import type { OrgTask, TaskWorkflow } from '../../shared/tasks'
import type { TaskPatchItem } from '../../shared/api/tasks'
import { message } from './echo'

/** 撤一步。没撤成、或者只撤了一部分,就回一句为什么;撤成了什么都不用回。 */
export type UndoRun = () => void | string | Promise<string | void>

type Fields = Record<string, unknown>
interface Step {
  what: string
  run: UndoRun
  used: boolean
  /** 动的是哪一条(只动一条时才有)。撤完光标跟过去。 */
  id?: string
}

const MAX_STEPS = 20
let steps: Step[] = []
/** 正在撤的那一步。⌃/ 按住会连发,后一步得等前一步写完再去比 —— 不等的话看到的还是撤之前的值,
 *  会错报「后来又改过」,而那一步已经出栈,再也撤不回来。 */
let running: Promise<unknown> = Promise.resolve()

const LABEL: Record<string, string> = {
  state: '状态',
  closedAt: '状态',
  scheduled: '日期',
  deadline: '截止',
  recurrence: '重复',
  priority: '优先级',
  effortMin: '预估',
  spanDays: '跨天',
  pinned: '钉住',
  rank: '先后',
  waiting: '「等别人」',
  planNote: 'AI 理由',
  tags: '标签',
  userTags: '标签',
  autoTags: '标签',
  autoTagsRejected: '标签'
}
const labelOf = (fields: readonly string[]): string => [...new Set(fields.map((k) => LABEL[k] ?? '内容'))].join('、')
const quote = (t: OrgTask): string => `「${t.title.length > 18 ? `${t.title.slice(0, 18)}…` : t.title || '(无标题)'}」`

/** 缺省、null、false、空数组在待办上是同一个意思(没填),比的时候别当成「改过了」。 */
const same = (a: unknown, b: unknown): boolean => {
  const norm = (v: unknown): string =>
    v === undefined || v === null || v === false || (Array.isArray(v) && v.length === 0) ? '' : JSON.stringify(v)
  return norm(a) === norm(b)
}
/** 挑出这几个字段。没填的给 null —— 写回去时 null 才是「抹掉」,undefined 过不了 IPC。 */
const pick = (t: OrgTask, fields: readonly string[]): Fields =>
  Object.fromEntries(fields.map((k) => [k, (t as unknown as Fields)[k] ?? null]))

function add(what: string, run: UndoRun, id?: string): Step {
  const step: Step = { what, run, used: false, ...(id ? { id } : {}) }
  steps = [...steps, step].slice(-MAX_STEPS)
  return step
}
function drop(step: Step): void {
  step.used = true
  steps = steps.filter((s) => s !== step)
}
function undo(step: Step): void {
  if (step.used) return message('这一步已经撤过了')
  drop(step)
  running = running.then(step.run).then(
    (why) => message(why || `撤销了:${step.what}`),
    (e: unknown) => message(`没撤成:${e instanceof Error ? e.message : String(e)}`)
  )
}

/** 记一步。回的函数给提示条上那颗「撤销」用。 */
export function pushTaskUndo(what: string, run: UndoRun): () => void {
  const step = add(what, run)
  return () => undo(step)
}

/** ⌃/ —— 撤最近一步。回这一步动的是哪一条(动了好几条、或者没得撤就没有)。 */
export function undoLastTask(): string | undefined {
  const last = steps.at(-1)
  if (last) undo(last)
  else message('没有可以撤销的待办改动')
  return last?.id
}

/** 面板收起就清空:隔天再打开,第一记 ⌃/ 不该撤掉一件早就不记得的事。 */
export function clearTaskUndo(): void {
  steps = []
}

// ── 还原 ─────────────────────────────────────────────────────────────────────

interface Back {
  id: string
  before: Fields
  after: Fields
}

async function putBack(items: readonly Back[]): Promise<string | undefined> {
  const { tasks } = await window.api.tasks.list()
  const kept: string[] = []
  const patches: TaskPatchItem[] = []
  for (const { id, before, after } of items) {
    const t = tasks.find((x) => x.id === id)
    if (!t) {
      kept.push('那条待办已经不在了')
      continue
    }
    const moved = Object.keys(before).filter((k) => !same((t as unknown as Fields)[k], after[k]))
    if (t.deletedAt) kept.push(`${quote(t)}在回收站里`)
    else if (moved.length > 0) kept.push(`${quote(t)}的${labelOf(moved)}后来又改过`)
    else patches.push({ id, patch: before })
  }
  // 改标签的一条条走 update:「同名的会归哪个项目」那条记忆只在那个入口上跟着改。其余整批一次写盘。
  const refused: string[] = []
  if (patches.length === 1 || patches.some((p) => 'userTags' in p.patch)) {
    for (const { id, patch } of patches) if (!(await window.api.tasks.update(id, patch as Partial<OrgTask>))) refused.push(id)
  } else if (patches.length > 1) refused.push(...(await window.api.tasks.updateMany(patches)).refused)
  for (const id of refused) {
    const t = tasks.find((x) => x.id === id)
    kept.push(`${t ? quote(t) : '有一条'}现在不能改(日历同步来的)`)
  }
  if (kept.length === 0) return undefined
  const n = items.length - kept.length
  const why = kept.length > 2 ? `${kept[0]}等 ${kept.length} 条` : kept.join(';')
  return n > 0 ? `撤销了 ${n} 条;${why},没动` : `没撤:${why},没动`
}

/** 一次批量写(看板拖动、应用排期)的撤销。主进程回的 `undo` 是改之前,`tasks` 是改完的样子。 */
export function undoOfMany(r: { tasks: OrgTask[]; undo: TaskPatchItem[] }): UndoRun {
  const items = r.undo.map(({ id, patch }) => {
    const t = r.tasks.find((x) => x.id === id)
    return { id, before: patch, after: t ? pick(t, Object.keys(patch)) : patch }
  })
  return () => putBack(items)
}

/** 主进程自己写的(归项目:同名的会一起归),补丁不在手上 —— 写完立刻读一次,当作「刚改成的样子」。 */
export async function undoSince(before: readonly OrgTask[], fields: readonly string[]): Promise<UndoRun> {
  const { tasks } = await window.api.tasks.list()
  const items = before.map((b) => ({ id: b.id, before: pick(b, fields), after: pick(tasks.find((t) => t.id === b.id) ?? b, fields) }))
  return () => putBack(items)
}

// ── 改一条,顺手记一步 ─────────────────────────────────────────────────────────

/**
 * 写盘 + 记一步。先记后等:写盘那几毫秒里就按 ⌃/ 的话,撤的也得是这一步,不是再往前那一步。
 * 主进程不收(回 null:在回收站里、归日历管)就把这一步拿掉,说一声。
 */
function track(task: OrgTask, what: string, fields: readonly string[], write: Promise<OrgTask | null>): void {
  const wrote = Promise.resolve(write)
  const step = add(what, async () => {
    const after = await wrote
    if (!after) return `没撤:${what}本来就没改成`
    const touched = fields.filter((k) => !same((task as unknown as Fields)[k], (after as unknown as Fields)[k]))
    return putBack([{ id: task.id, before: pick(task, touched), after: pick(after, touched) }])
  }, task.id)
  void wrote.then((after) => {
    if (after !== null || step.used) return
    drop(step)
    message(`没改成:${what}(在回收站里,或者归日历管)`)
  })
}

/** 改几个字段。`label` 不给就按字段名说(「X」的日期)。 */
export function editTask(task: OrgTask, patch: Fields, label = labelOf(Object.keys(patch).slice(0, 1))): void {
  const fields = Object.keys(patch)
  // 重复待办改日期时,规则里钉的那一天(「每月 31 号」)会跟着重算,一起记着才还得回去。
  if ('scheduled' in patch && task.recurrence) fields.push('recurrence')
  track(task, `${quote(task)}的${label}`, fields, window.api.tasks.update(task.id, patch as Partial<OrgTask>))
}

/**
 * 换状态。**第一个完成态走 `complete` 而不是 `setState`**:重复只由它推进(往后排一格、重新打开),
 * 直接设成 DONE 会把一条重复待办的循环断掉。它动的不止状态,所以日期、截止、重复规则一起记着。
 */
export function changeState(task: OrgTask, state: string, workflow: TaskWorkflow): void {
  if (state === task.state) return
  const done = state === workflow.done[0]
  track(
    task,
    done ? `把${quote(task)}标成完成` : `${quote(task)}的状态`,
    ['state', 'closedAt', 'scheduled', 'scheduledEnd', 'deadline', 'recurrence'],
    done ? window.api.tasks.complete(task.id) : window.api.tasks.setState(task.id, state)
  )
}

/** 移入回收站。撤销 = 从回收站恢复。 */
export function trashTask(task: OrgTask): void {
  const gone = window.api.tasks.remove(task.id)
  add(`把${quote(task)}移入回收站`, async () => {
    await gone
    return (await window.api.tasks.restore(task.id)) ? undefined : `没撤:${quote(task)}已经不在回收站里了`
  }, task.id)
}

/** 从回收站恢复。撤销 = 放回回收站。 */
export function restoreTask(task: OrgTask): void {
  const back = window.api.tasks.restore(task.id)
  add(`恢复${quote(task)}`, async () => {
    await back
    return (await window.api.tasks.remove(task.id)).ok ? undefined : `没撤:${quote(task)}已经不在清单里了`
  })
}
