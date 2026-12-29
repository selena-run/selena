// ─────────────────────────────────────────────────────────────────────────────
// Task manager store + engine — MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// The org-mode/GTD task manager's authoritative state: a JSON sidecar at
// userData/tasks.json (modeled on projects.ts / store.ts). It is MAIN-owned and never
// round-tripped through the renderer's selena-state.json blob — because clock in/out,
// recurrence advancing, and external imports are main-authoritative writes, and the
// renderer rewrites that blob wholesale, which would clobber them.
//
// Everything on disk / from the renderer is UNTRUSTED, so reads run through coerce()
// (fail-safe, never throws). Mutations persist (debounced) and broadcast a 'change'
// event to every window so open Tasks views stay live.

import { createWriter, readJson, watchExternal } from './store-file'
import { join } from 'path'
import { app } from 'electron'
import { broadcast as fanout } from './fanout'
import type {
  ClockEntry,
  ClockOrigin,
  OrgTask,
  RecurrenceRule,
  RecurrenceUnit,
  TaskEvent,
  TaskImport,
  TaskMirror,
  TaskSource,
  TasksSnapshot,
  TaskWorkflow
} from '../shared/tasks'
import {
  DEFAULT_WORKFLOW,
  LEGACY_GTD_WORKFLOW,
  MAX_STATE_LEN,
  MAX_WORKFLOW_STATES,
  RECURRENCE_UNITS,
  TASKS_VERSION,
  clockOrigin,
  coercePriority,
  coerceEffortMin,
  coerceSpanDays,
  coerceRank,
  coercePlanNote,
  hasUserNotes,
  isTrashedTask
} from '../shared/tasks'
// 只取共享层那个判定(`shared/butler.ts` 自己只 import 类型,不会把 butler 那一摊拉进来)。
import { isCalendarTask, isMirrorTask } from '../shared/butler'
import { advanceOnComplete, pinAnchor } from '../shared/recurrence'
import { noteFeedback } from './memory'
import { CH } from '../shared/api/channels'

/**
 * 哪些待办的完成/顺延算得上"对她的判断的裁决"(反馈信号,见 shared/memory.ts)。
 *
 * **只有 `'butler'`** —— 那是她挑出来、你点头接受的(acceptProposal)或你让她记的(add_task)。
 * ⚠️ 外部镜像来的(日历同步等)刻意**不算**:那是同步进来的事实,不是她的判断;而且会议结束会
 * 自动 `completeTask`(日历同步的 autoComplete),把它算进去等于每天往学习信号里灌一堆
 * 会议标题 —— 判断提示会学到"挑会议是对的",纯噪音。`'manual'` 同理(你自己打的)。
 */
const HER_TASK_SOURCES = new Set(['butler'])

const UNITS = new Set<RecurrenceUnit>(RECURRENCE_UNITS)
const MAX_TAGS = 24
const MAX_TAG_LEN = 24

let snapshot: TasksSnapshot | null = null
let seq = 0

function tasksPath(): string {
  return join(app.getPath('userData'), 'tasks.json')
}

function nowIso(): string {
  return new Date().toISOString()
}

/** Unique id (Date.now is fine in main; only workflow scripts forbid it). */
function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(seq += 1)}`
}

function isIso(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && Number.isFinite(Date.parse(v))
}

function coerceTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const t of raw) {
    if (typeof t !== 'string') continue
    const s = t.trim().slice(0, MAX_TAG_LEN)
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

function coerceRecurrence(raw: unknown): RecurrenceRule | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (!UNITS.has(o['unit'] as RecurrenceUnit)) return null
  const every = typeof o['every'] === 'number' && Number.isFinite(o['every']) ? Math.max(1, Math.floor(o['every'])) : 1
  const from = o['from'] === 'completion' ? 'completion' : 'scheduled'
  const rule: RecurrenceRule = { every, unit: o['unit'] as RecurrenceUnit, from }
  if (o['catchUp'] === false) rule.catchUp = false
  if (Array.isArray(o['weekdays'])) {
    const wd = o['weekdays'].filter((w): w is number => typeof w === 'number' && Number.isInteger(w) && w >= 0 && w <= 6)
    if (wd.length > 0) rule.weekdays = Array.from(new Set(wd)).sort((a, b) => a - b)
  }
  // 锚定日(B5/B12)。⚠️ 这里是**白名单**:漏了这一行,推进时写盘一切正常,重启读回来锚点就没了,
  // 2/28 之后照旧永远 28 号 —— 和 `room` / B17 的 tab `createdAt` 同一种洞。是否还解释得通
  // scheduled 不在这儿判(这里看不到 scheduled),交给 shared/recurrence 的 `recurrenceAnchor`。
  const anchor = o['anchorDay']
  if ((rule.unit === 'month' || rule.unit === 'year') && typeof anchor === 'number' && Number.isInteger(anchor) && anchor >= 1 && anchor <= 31) {
    rule.anchorDay = anchor
  }
  return rule
}

function coerceSource(raw: unknown): TaskSource {
  if (!raw || typeof raw !== 'object') return { kind: 'manual' }
  const o = raw as Record<string, unknown>
  const kind = typeof o['kind'] === 'string' && o['kind'].trim() ? o['kind'].trim().slice(0, 40) : 'manual'
  const src: TaskSource = { kind }
  if (typeof o['externalId'] === 'string') src.externalId = o['externalId'].slice(0, 200)
  // 外部来源的自描述(shared/tasks.ts 的 TaskSource)。字形 / 色档名在这里只截长度,认不认得由
  // 画的那一端查固定表(shared/task-sources.ts 的 sourceInfo)—— 不认识的回落,不在这里丢。
  const str = (k: 'label' | 'glyph' | 'tone', max: number): void => {
    const v = o[k]
    if (typeof v === 'string' && v.trim()) src[k] = v.trim().slice(0, max)
  }
  str('label', 40)
  str('glyph', 24)
  str('tone', 24)
  return src
}

/** `task.mirror` 的收口(读盘与 importTasks 共用)。不是对象 = 不是镜像。 */
function coerceMirror(raw: unknown): TaskMirror | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const m: TaskMirror = {}
  if (o['event'] === true) m.event = true
  if (typeof o['noun'] === 'string' && o['noun'].trim()) m.noun = o['noun'].trim().slice(0, 20)
  if (typeof o['ownerName'] === 'string' && o['ownerName'].trim()) m.ownerName = o['ownerName'].trim().slice(0, 20)
  return m
}

function coerceTask(raw: unknown): OrgTask | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const id = typeof o['id'] === 'string' ? o['id'] : ''
  const title = typeof o['title'] === 'string' ? o['title'].trim() : ''
  if (!id || !title) return null
  const task: OrgTask = {
    id,
    title: title.slice(0, 500),
    state: typeof o['state'] === 'string' && o['state'].trim() ? o['state'].trim().slice(0, MAX_STATE_LEN) : 'TODO',
    tags: coerceTags(o['tags']),
    recurrence: coerceRecurrence(o['recurrence']),
    createdAt: isIso(o['createdAt']) ? (o['createdAt'] as string) : nowIso(),
    source: coerceSource(o['source'])
  }
  const mirror = coerceMirror(o['mirror'])
  if (mirror) task.mirror = mirror
  if (typeof o['notes'] === 'string') task.notes = o['notes']
  if (typeof o['sourceInfo'] === 'string') task.sourceInfo = o['sourceInfo']
  // ⚠️ 这个 coerce 是**白名单** —— 新字段忘了加在这儿,落盘写得进去、下次启动读出来就没了
  // (`room` 第一版就漏了:同步时看得见,重启后会议室凭空消失。e2e 的 CAL6 现在守着这条)。
  if (typeof o['room'] === 'string') task.room = o['room']
  // 标签的三个旁路数组:`tags` 是源头镜像,这三个是人 / 秘书那一侧的(为什么要分,见
  // shared/tasks.ts 上的注释)。**空数组不落盘** —— 存 `userTags: []` 白占字节,
  // 而且会把"这条从没被人动过"和"人把标签删光了"混成一种形状。
  for (const k of ['userTags', 'autoTags', 'autoTagsRejected'] as const) {
    const v = coerceTags(o[k])
    if (v.length) task[k] = v
  }
  if (isIso(o['scheduled'])) task.scheduled = o['scheduled'] as string
  if (isIso(o['scheduledEnd'])) task.scheduledEnd = o['scheduledEnd'] as string
  if (isIso(o['deadline'])) task.deadline = o['deadline'] as string
  if (isIso(o['closedAt'])) task.closedAt = o['closedAt'] as string
  if (Array.isArray(o['completions'])) task.completions = o['completions'].filter(isIso) as string[]
  if (typeof o['projectId'] === 'string') task.projectId = o['projectId']
  if (o['waiting'] === true) task.waiting = true
  // 优先级。⚠️ 上面那条白名单警告说的就是这一行:漏了它的话"标了 [#A]、重启之后没了",
  //    而写盘那一刻一切正常 —— 同 `room` 当年那个洞。
  const prio = coercePriority(o['priority'])
  if (prio) task.priority = prio
  // 排期三件套(设计文档 §1.1)—— 同上那条白名单警告。
  applySchedFields(task, o, false)
  if (isIso(o['deletedAt'])) task.deletedAt = o['deletedAt'] as string
  return task
}

/**
 * 排期三件套(effortMin / spanDays / rank)+ AI 理由(planNote)+ 钉住(pinned)的收口 —— 三个解析点(coerceTask / addTask /
 * updateTask)共用这一个,免得像 `room` 当年那样漏掉一处、重启后字段凭空消失。
 *
 * `patch=true` 是 updateTask 的语义:键**在**就覆写(越界值 = 抹掉),不在就不动;
 * `patch=false` 是新建/读盘:只认合法值。
 */
function applySchedFields(task: OrgTask, o: Record<string, unknown>, patch: boolean): void {
  if (!patch || 'effortMin' in o) task.effortMin = coerceEffortMin(o['effortMin'])
  if (!patch || 'spanDays' in o) task.spanDays = coerceSpanDays(o['spanDays'])
  if (!patch || 'rank' in o) task.rank = coerceRank(o['rank'])
  // AI 排期的理由(OrgTask.planNote)—— 「应用排期」走 updateMany 写进来;同一道收口,理由同上。
  if (!patch || 'planNote' in o) task.planNote = coercePlanNote(o['planNote'])
  // 钉住(§7.1 第 4/5 条)。只认真布尔 true 落盘;false / null / 其它 = 抹掉字段(缺省就是未钉住,
  // 存 `pinned:false` 是白占字节,还会把"没动过"和"取消过"混成两种形状)。⚠️ 刻意**不**进
  // `MIRRORED_FIELDS`:钉不钉是人的判断,日历同步不该碰它。
  if (!patch || 'pinned' in o) task.pinned = o['pinned'] === true ? true : undefined
  // 不留 `key: undefined` —— JSON.stringify 会丢掉它,但内存里的对象形状和读回来的不一致,
  // 三方合并按整条记录比较时会把"同一条"判成"改过了"。
  for (const k of ['effortMin', 'spanDays', 'rank', 'planNote', 'pinned'] as const) if (task[k] === undefined) delete task[k]
}

function coerceWorkflow(raw: unknown): TaskWorkflow {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_WORKFLOW, active: [...DEFAULT_WORKFLOW.active], done: [...DEFAULT_WORKFLOW.done] }
  const o = raw as Record<string, unknown>
  const clean = (v: unknown): string[] => {
    if (!Array.isArray(v)) return []
    const out: string[] = []
    for (const s of v) {
      if (typeof s !== 'string') continue
      const t = s.trim().slice(0, MAX_STATE_LEN)
      if (t && !out.includes(t)) out.push(t)
      if (out.length >= MAX_WORKFLOW_STATES) break
    }
    return out
  }
  const active = clean(o['active'])
  const done = clean(o['done'])
  // A workflow must have at least one open and one done keyword, or completing is impossible.
  return {
    active: active.length ? active : [...DEFAULT_WORKFLOW.active],
    done: done.length ? done : [...DEFAULT_WORKFLOW.done]
  }
}

/**
 * Enforce the single-open-clock invariant: keep the newest open clock, close the rest.
 *
 * ⚠️ 这里是**白名单重建**(读盘的 coerce 和三方合并的 rebaseOnDisk 都过它),ClockEntry 加了字段
 * 不在这儿登记,重启/合并一次就静默丢掉。`origin` 只收非缺省的合法值:manual 本来就不落字段,
 * 坏值归一成缺省 —— 判不清是谁开的,按人开的算(D6 下的后果是"少探测",不是"乱切钟")。
 * 导出只为单测:tasks.test.ts 把读盘桩成了 ENOENT,走不到 coerce 这条路。
 */
export function repairClocks(clocks: ClockEntry[], taskIds: Set<string>): ClockEntry[] {
  const valid: ClockEntry[] = []
  for (const c of clocks) {
    if (!c || typeof c !== 'object') continue
    const cc = c as unknown as Record<string, unknown>
    const id = typeof cc['id'] === 'string' ? cc['id'] : ''
    const taskId = typeof cc['taskId'] === 'string' ? cc['taskId'] : ''
    if (!id || !taskId || !taskIds.has(taskId) || !isIso(cc['start'])) continue
    const end = isIso(cc['end']) ? (cc['end'] as string) : cc['end'] === null ? null : null
    const entry: ClockEntry = { id, taskId, start: cc['start'] as string, end }
    const origin = clockOrigin(c)
    if (origin !== 'manual') entry.origin = origin
    valid.push(entry)
  }
  const open = valid.filter((c) => c.end === null)
  if (open.length > 1) {
    // Keep the latest-started open clock running; cap the others at their own start.
    open.sort((a, b) => Date.parse(b.start) - Date.parse(a.start))
    for (const c of open.slice(1)) c.end = c.start
  }
  return valid
}

/**
 * 老数据迁移(v1 → v2):GTD 六档 → 两档 + 「等别人」旗标。返回是否真的改过(调用方据此落盘一次)。
 *
 * 三条规矩,每条都是为了别把用户的东西弄丢:
 *  ① **工作流只在它逐字等于旧默认时才改写** —— 自己在设置里配过状态的人,升级不该动他的配置
 *     (他的 `WAITING` 仍然是合法状态,那就继续当状态用,旗标对他只是多一个维度);
 *  ② `WAITING` 的那些待办**不是简单地变成 TODO** —— 先把 `waiting` 旗标点上再改状态,否则
 *     "我在等谁回话"这条信息就凭空消失了(界面上看不出来,用户也无从知道为什么);
 *  ③ 状态在新工作流里不存在的(`NEXT`/`SOMEDAY`,以及任何手改过 tasks.json 留下的孤儿态)
 *     一律回到 `active[0]`。不迁的话它们会渲染成一枚永远点不掉的陌生徽章。
 *
 * 已完成态(`DONE`/`CANCELLED`)一个都不碰 —— 历史就是历史。
 */
export function migrateLegacyGtd(s: TasksSnapshot, storedVersion: number): boolean {
  if (storedVersion >= 2) return false
  let changed = false
  const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])
  if (same(s.workflow.active, LEGACY_GTD_WORKFLOW.active) && same(s.workflow.done, LEGACY_GTD_WORKFLOW.done)) {
    s.workflow = { active: [...DEFAULT_WORKFLOW.active], done: [...DEFAULT_WORKFLOW.done] }
    changed = true
  }
  const known = new Set([...s.workflow.active, ...s.workflow.done])
  const fallback = s.workflow.active[0] ?? 'TODO'
  for (const t of s.tasks) {
    if (known.has(t.state)) continue
    // 「等别人」在改状态**之前**记下来,不然这条信息就没了。认 WAITING 也认自定义的近义词。
    if (/wait|等/i.test(t.state)) t.waiting = true
    t.state = fallback
    changed = true
  }
  return changed
}

function coerce(raw: unknown): TasksSnapshot {
  if (!raw || typeof raw !== 'object') {
    return { version: TASKS_VERSION, tasks: [], clocks: [], workflow: coerceWorkflow(null) }
  }
  const o = raw as Record<string, unknown>
  const tasks: OrgTask[] = []
  if (Array.isArray(o['tasks'])) for (const t of o['tasks']) {
    const ct = coerceTask(t)
    if (ct) tasks.push(ct)
  }
  const taskIds = new Set(tasks.map((t) => t.id))
  const clocks = repairClocks(Array.isArray(o['clocks']) ? (o['clocks'] as ClockEntry[]) : [], taskIds)
  const snap: TasksSnapshot = {
    version: TASKS_VERSION,
    tasks,
    clocks,
    workflow: coerceWorkflow(o['workflow']),
    heartbeatAt: isIso(o['heartbeatAt']) ? (o['heartbeatAt'] as string) : undefined
  }
  // 迁移在 coerce 里做(这儿同时拿得到存盘的 version、清洗过的工作流和任务),改动过就让
  // load() 立刻落盘一次 —— 否则每次启动都重算一遍,而"点过的旗标"还得等下一次写盘才留住。
  migratedOnLoad = migrateLegacyGtd(snap, typeof o['version'] === 'number' ? o['version'] : 0)
  return snap
}
let migratedOnLoad = false

/**
 * On load, close any clock left open when the app last quit — capped at the last
 * heartbeat (or its own start), so time the app was CLOSED isn't counted. Emits a
 * best-effort 'dangling-clock' event (dropped if no window exists yet).
 */
function reconcileDanglingClock(s: TasksSnapshot): void {
  const open = s.clocks.find((c) => c.end === null)
  if (!open) return
  const capIso = s.heartbeatAt && Date.parse(s.heartbeatAt) > Date.parse(open.start) ? s.heartbeatAt : open.start
  open.end = new Date(Math.min(Date.now(), Date.parse(capIso))).toISOString()
  const recovered = { ...open }
  persist()
  broadcast({ kind: 'dangling-clock', entry: recovered })
}

function load(): TasksSnapshot {
  if (snapshot) return snapshot
  snapshot = readJson(tasksPath(), coerce)
  base = cloneSnapshot(snapshot)
  if (migratedOnLoad) {
    migratedOnLoad = false
    persist()
  }
  reconcileDanglingClock(snapshot)
  watchDisk()
  return snapshot
}

// ── 跨实例共存:重读 + 三方合并 ────────────────────────────────────────────────
//
// 调试版和打包版共用同一个 userData(见 store-file.ts 顶部那段),同一份 tasks.json 会被两个
// 进程各拿一份内存快照。这里做两件事,缺一不可:
//  ① 盘上被对方改了 → `reloadFromDisk()` 重读并广播,所以**双向可见**;
//  ② 自己写盘前若盘比手里新 → `rebaseOnDisk()` 三方合并,所以**谁也盖不掉谁**。
//
// `base` 是「上一次与盘一致时的那份内容」—— 三方合并的共同祖先。没有它就分不清"这条是我新增
// 的"和"这条是对方删掉的",只能退化成后写的赢。
//
// ⚠️ 残留窗口:两个进程在同一个 250ms 去抖窗口里各改各的,谁的 watch 都还没醒,合并的 base 就
//    还是旧的 —— 这时仍按「各自改过的字段各留各的、同一条冲突取本进程」收场。单人两开的桌面
//    场景下这已经足够;要做到严格一致得给每条待办上版本号,不值当。
let base: TasksSnapshot | null = null

function cloneSnapshot(s: TasksSnapshot): TasksSnapshot {
  return JSON.parse(JSON.stringify(s)) as TasksSnapshot
}

/**
 * 按 id 做三方合并。语义:
 *  - 我改过的(≠ base)→ 留我的;我没碰过的 → 留盘上的(对方的改动就是这么进来的)
 *  - base 里没有、只我有 → 我新增的,留下
 *  - base 里没有、只盘上有 → 对方新增的,留下
 *  - base 里有、我这儿没有 → **我删的**,删掉(哪怕对方还留着)
 *  - base 里有、盘上没有 → **对方删的**,删掉(哪怕我改过 —— 删除优先于修改,不然一条被两边
 *    都处理过的会议会以"删不掉"的形式反复复活,那比丢一次编辑更烦人)
 * 顺序以盘上的为骨架,我新增的追加在后面。
 */
export function threeWayById<T extends { id: string }>(baseArr: T[], mine: T[], theirs: T[]): T[] {
  const bMap = new Map(baseArr.map((x) => [x.id, x]))
  const mMap = new Map(mine.map((x) => [x.id, x]))
  const out: T[] = []
  const seen = new Set<string>()
  for (const t of theirs) {
    seen.add(t.id)
    const m = mMap.get(t.id)
    if (!m) {
      if (bMap.has(t.id)) continue // 我删了它
      out.push(t) // 对方新增
      continue
    }
    const b = bMap.get(t.id)
    out.push(b && JSON.stringify(m) === JSON.stringify(b) ? t : m)
  }
  for (const m of mine) {
    if (seen.has(m.id)) continue
    if (bMap.has(m.id)) continue // 对方删了它
    out.push(m) // 我新增
  }
  return out
}

/** 拿盘上那份当基准,把本进程的改动合并上去。写盘前调(store-file 的 `rebase` 钩子)。 */
function rebaseOnDisk(): void {
  if (!snapshot) return
  const theirs = readJson(tasksPath(), coerce)
  migratedOnLoad = false // 合并路径不走"迁移完立刻落盘",这次写盘本来就在发生
  const b = base ?? theirs
  const tasks = threeWayById(b.tasks, snapshot.tasks, theirs.tasks)
  const ids = new Set(tasks.map((t) => t.id))
  // 合并后可能出现两个开着的钟(两边各按了一个计时)。repairClocks 会按单开钟不变式把较早的
  // 那个就地封掉 —— 引擎处处依赖这条,不能为了保住一次计时把不变式放掉。
  const clocks = repairClocks(threeWayById(b.clocks, snapshot.clocks, theirs.clocks), ids)
  const iChangedWorkflow = JSON.stringify(snapshot.workflow) !== JSON.stringify(b.workflow)
  snapshot.tasks = tasks
  snapshot.clocks = clocks
  snapshot.workflow = iChangedWorkflow ? snapshot.workflow : theirs.workflow
  // 心跳取两边较晚的那个(它是"最后一次活着"的证据,双实例下当然以最晚的为准)。⚠️ 不能按
  // 字符串排:ISO 允许带 +08:00 偏移,字典序和时间序对不上。
  snapshot.heartbeatAt = [snapshot.heartbeatAt, theirs.heartbeatAt]
    .filter(isIso)
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .pop()
  // ⚠️ **这里不推进 `base`**。合并出来的这份还没落盘,紧接着那次写是会失败的;把它当成共同祖先
  // 就等于宣称"盘上有这些内容",而下一次合并会据此把它们判成「对方删的」删掉。祖先只在
  // `afterWrite`(写确实成功了)那一刻推进。
}

/**
 * 盘上被别的实例改了 → 重读、替换内存快照、广播。**在这儿丢掉本进程未落盘的改动是不可能的**:
 * 走到这里说明我们没有待写内容(有的话先合并再写,见 `rebaseOnDisk`)——除非正好卡在去抖窗口里,
 * 所以有 dirty 就先把自己的刷下去(那一刷会自己走合并),再重读。
 */
function reloadFromDisk(): void {
  if (writer.dirty) writer.flush()
  const next = readJson(tasksPath(), coerce)
  migratedOnLoad = false
  snapshot = next
  base = cloneSnapshot(next)
  emitChange()
}

let unwatch: (() => void) | null = null
function watchDisk(): void {
  if (unwatch) return
  unwatch = watchExternal(tasksPath(), reloadFromDisk)
}

/** 测试用:停掉 watcher(否则用例之间会互相唤醒)。 */
export function stopWatchingTasksFile(): void {
  unwatch?.()
  unwatch = null
}

// 去抖 + 原子写(store-file.ts:tmp→fsync→rename,截断这个失效模式从此不存在)。
// heartbeatAt 在**真正写盘那一刻**盖,而不是每次 mutate 时 —— 它记的就是"最后一次落盘时
// 时钟还开着",挪进 beforeWrite 语义反而更准。
const writer = createWriter(tasksPath, () => snapshot, {
  rebase: rebaseOnDisk,
  beforeWrite: () => {
    if (snapshot && snapshot.clocks.some((c) => c.end === null)) snapshot.heartbeatAt = nowIso()
  },
  // 写**成功**之后才推进合并祖先。放在 beforeWrite 里推进过一版,后果见 WriterOptions.afterWrite
  // 上那段:一次失败的写会让盘上没有的内容变成祖先,下一轮合并把它当"对方删的"抹掉。
  afterWrite: () => {
    if (snapshot) base = cloneSnapshot(snapshot)
  }
})
function persist(): void {
  if (!snapshot) return
  writer.schedule()
}

function broadcast(event: TaskEvent): void {
  fanout(CH.tasks.event, event)
}

/**
 * 清单变了要**当场**跟一下的旁观者(目前只有「需要你关注」的重算,见 butler-attention.ts)。
 *
 * ⚠️ 为什么是"低层发布、上层订阅"而不是让这里直接去调那边:butler-attention 已经 import 了
 * 本文件的 `getSnapshot`,反向再 import 回来就成环。这条方向是单向的,今后再加旁观者也照这个来。
 *
 * 修的是一个真症状:点「明天」「完成」之后,抽屉里那条提醒要等注意力那 30 秒的 tick 才消失 ——
 * 用户看到的就是"点了没反应"(2026-08-07 报的)。计时那颗当初是靠在渲染层补一句
 * `dismissAttention` 绕过去的,那只治了一颗按钮;这里治的是"清单一变就该重算"本身。
 */
type TasksListener = () => void
const tasksListeners = new Set<TasksListener>()

export function onTasksChanged(fn: TasksListener): () => void {
  tasksListeners.add(fn)
  return () => {
    tasksListeners.delete(fn)
  }
}

/** 旁观者抛异常一律吞掉:一个旁观者坏掉不该让「勾掉一件事」这种写操作跟着失败。
 *  每一种 emit* 都要跟(不只是全量的 emitChange)——"清单变了"这件事不看广播走的是
 *  全量还是增量。 */
function notifyListeners(): void {
  for (const fn of tasksListeners) {
    try {
      fn()
    } catch {
      /* best-effort */
    }
  }
}

/** 全量广播——只留给"调用点自己也不知道改了哪条"的路径(见 TaskEvent 的类型注释)。 */
function emitChange(): void {
  broadcast({ kind: 'change', snapshot: load() })
  notifyListeners()
}

/** 增量广播:一条待办被加 / 改 / 完成 / 改状态 / 盖章——调用点手里本来就有这条 `OrgTask`。 */
function emitTaskChanged(task: OrgTask): void {
  broadcast({ kind: 'task-changed', task })
  notifyListeners()
}

/** 增量广播:一条待办被删(连它的 clock 行一起)。 */
function emitTaskRemoved(taskId: string, removedClockIds?: string[]): void {
  broadcast({ kind: 'task-removed', taskId, removedClockIds })
  notifyListeners()
}

/** 增量广播:一次 clockIn/clockOut——`removed` 只在 clockIn 切任务时清掉零时长的上一条才有。 */
function emitClocksChanged(upserts: ClockEntry[], removed?: string[]): void {
  broadcast({ kind: 'clocks-changed', upserts, removed })
  notifyListeners()
}

/** 增量广播:工作流(状态机)配置被改。 */
function emitWorkflowChanged(workflow: TaskWorkflow): void {
  broadcast({ kind: 'workflow-changed', workflow })
  notifyListeners()
}

// ── 回收站 = 不存在 ──────────────────────────────────────────────────────────
//
// 2026-11-07 用户拍板:软删除(`removeTask`)之后那条待办还在 `s.tasks` 里(state 也还是 TODO),
// 但对**改动类操作**它就当不存在 —— 完成、改状态、改时间、计时、补记/改挂工时、再删一次一律拒。
// 门只有这一道,开在引擎里:桌面 IPC、秘书工具、手机、小组件、会议同步……谁调都过它,今后新加的
// 入口自动被覆盖。唯一的出口是 `restoreTask`(以及回收站自己的彻底删除/清空),它们不过这道门。
//
// 被拒时引擎回"没改"(null / reason),**说清原因的责任在调用方**(同 `updateTask` 那道镜像字段闸):
// 要对人或对她解释的入口拿 `trashedTask(id)` 分辨"在回收站里"和"压根没有",两句话让人做的事不同。

/** 找一条**活的**待办给改动类操作用。在回收站里 ⇒ 记一行、回 undefined(和找不到同一个形状)。 */
function liveTask(s: TasksSnapshot, id: unknown, op: string): OrgTask | undefined {
  const task = s.tasks.find((t) => t.id === id)
  if (!task || !isTrashedTask(task)) return task
  console.log(`[tasks] refused ${op} on ${task.id}: it is in the trash`)
  return undefined
}

/**
 * 这个 id 是不是一条回收站里的待办(是就把它给出来,调用方拿标题说话)。
 * 只给"改动被拒之后要说清原因"的入口用 —— 判据本身是 `shared/tasks.ts` 的 `isTrashedTask`。
 */
export function trashedTask(id: unknown): OrgTask | undefined {
  const task = load().tasks.find((t) => t.id === id)
  return task && isTrashedTask(task) ? task : undefined
}

/**
 * 回收站里的待办上**仍放行**的 patch 字段 —— 都不是"人在处理这件事",而是得跟着它进出回收站的数据:
 *  - `notes`:详情面板里删除按钮是先 `remove`、面板卸载时才冲刷防抖中的备注(task-detail.tsx 的
 *    unmount flush),这一笔落在删除之后。拒掉它 = 删之前刚敲的那几个字没了,恢复回来也找不回 ——
 *    备注是这份数据里唯一不可再生的东西。
 *  - `autoTags`:自动打标签按指纹整组写,组里回收站那条**刻意**跟着写(task-autotag.ts 的
 *    `pendingGroups`),否则恢复回来时指纹已算"判过",它就永远光着。
 * patch 里只要夹了别的字段,整条照拒(同镜像字段闸:不做"跳过那几个字段")。
 */
const TRASH_WRITABLE_FIELDS: ReadonlySet<string> = new Set(['notes', 'autoTags'])

// ── public API (called by tasks-ipc.ts) ───────────────────────────────────────

export function getSnapshot(): TasksSnapshot {
  return load()
}

/**
 * Add a task. `input` is untrusted (from the renderer, or from the butler's own tool
 * layer). Returns the created task.
 *
 * `source` is honored (default `{kind:'manual'}`) so a caller that is NOT an external
 * importer can still stamp provenance — the butler creates tasks this way rather than
 * through `importTasks`, whose `imp:<kind>:<externalId>` dedupe + field-overwrite
 * semantics only make sense for re-runnable syncs (BUTLER-BACKLOG G1, option b).
 */
export function addTask(input: unknown): OrgTask {
  const s = load()
  const task = buildTask(s, input)
  s.tasks.push(task)
  persist()
  emitTaskChanged(task)
  return task
}

/**
 * 批量新建 —— FAB 录入框的「加入」(设计文档 P2-2)。
 * **一次写盘、一次全量广播**:渲染层循环调 `addTask` 的话 N 条就是 N 次写盘 + N 次快照推送。
 * 空标题的行直接跳过(不兜底成「未命名任务」:录入框里的空行不是"想建一条没名字的")。
 * 上限 200 条 —— 粘贴进来一整份文档的那种手滑,不该一口气写进 200 条以上。
 */
export function addTasks(inputs: unknown): OrgTask[] {
  const list = Array.isArray(inputs) ? inputs.slice(0, 200) : []
  const s = load()
  const out: OrgTask[] = []
  for (const raw of list) {
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    if (typeof o['title'] !== 'string' || !o['title'].trim()) continue
    const t = buildTask(s, raw)
    s.tasks.push(t)
    out.push(t)
  }
  if (out.length) {
    persist()
    emitChange()
  }
  return out
}

/**
 * 撤销一次批量新建:硬删这几条 —— **只删还没被动过的**(没备注、没计时)。刚建出来又被人
 * 写了备注 / 计过时的,撤销时留下(那已经是人的数据了,同 removeTask auto 那两条拒绝理由)。
 * 不进回收站:撤销的语义是"那一下没发生过",留一堆在回收站里反而像删了东西。
 */
export function discardTasks(ids: unknown): { removed: number; kept: number } {
  const want = new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [])
  const s = load()
  let removed = 0
  let kept = 0
  for (const t of s.tasks.slice()) {
    if (!want.has(t.id)) continue
    if (hasUserNotes(t) || s.clocks.some((c) => c.taskId === t.id)) {
      kept++
      continue
    }
    hardRemoveTask(s, t)
    removed++
  }
  if (removed) persist()
  return { removed, kept }
}

/** `addTask` / `addTasks` 共用的那份逐字段解析(不落盘、不进数组)。 */
function buildTask(s: TasksSnapshot, input: unknown): OrgTask {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const title = typeof o['title'] === 'string' ? o['title'].trim() : ''
  const task: OrgTask = {
    id: newId('t'),
    title: (title || '未命名任务').slice(0, 500),
    state: typeof o['state'] === 'string' && o['state'].trim() ? o['state'].trim().slice(0, MAX_STATE_LEN) : s.workflow.active[0] ?? 'TODO',
    tags: coerceTags(o['tags']),
    recurrence: coerceRecurrence(o['recurrence']),
    createdAt: nowIso(),
    source: coerceSource(o['source'])
  }
  const mirror = coerceMirror(o['mirror'])
  if (mirror) task.mirror = mirror
  if (typeof o['notes'] === 'string') task.notes = o['notes']
  for (const k of ['userTags', 'autoTags', 'autoTagsRejected'] as const) {
    const v = coerceTags(o[k])
    if (v.length) task[k] = v
  }
  if (isIso(o['scheduled'])) task.scheduled = o['scheduled'] as string
  if (isIso(o['scheduledEnd'])) task.scheduledEnd = o['scheduledEnd'] as string
  if (isIso(o['deadline'])) task.deadline = o['deadline'] as string
  if (typeof o['projectId'] === 'string') task.projectId = o['projectId']
  // 新建时**不填默认档**:缺省的语义就是 B(见 shared/tasks 的 priorityRank),写一个
  // `priority:'B'` 进去只会让每条待办都多背一个字段、行上多一枚说了等于没说的 cookie。
  const prio = coercePriority(o['priority'])
  if (prio) task.priority = prio
  applySchedFields(task, o, false)
  return task
}

/**
 * 外部数据源说了算的字段 —— 每次 `importTasks` 都会覆写它们(见下面 importTasks 的赋值)。
 *
 * `notes` **刻意不在名单里,而且永远不会在**:它是人的地盘,同步一个字都不碰(会议带来的
 * 地点/链接/说明走 `sourceInfo`)。所以会议的备注是可写的、写了也留得住。
 */
export const MIRRORED_FIELDS = ['title', 'tags', 'scheduled', 'scheduledEnd', 'deadline', 'sourceInfo', 'room'] as const

/** 这个 patch 里有哪几个字段归外部数据源管(空数组 = 都能写)。 */
export function mirroredPatchFields(task: OrgTask, patch: unknown): string[] {
  if (!isMirrorTask(task)) return []
  const o = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  return MIRRORED_FIELDS.filter((f) => f in o)
}

/**
 * Patch a task's editable fields (title/notes/state/tags/scheduled/deadline/recurrence).
 *
 * **护栏在引擎里而不是只在各个入口**:日历同步来的待办,改被镜像的字段会在下一次同步被覆写
 * (`isCalendarTask` 的注释里有为什么),所以这里**整个 patch 拒掉**(不是"跳过那几个字段"——
 * 静默丢掉一半改动比什么都不做更难解释)。同步自己走的是 `importTasks`,不经过这里,所以这
 * 道闸挡不到它;今后新加的调用点也自动被覆盖,不靠"记得检查"这种纪律。
 *
 * 返回 `null` 就是"没改"。**要给用户/她一句解释的责任在调用方**(它才知道该用什么口气说):
 * 界面上的做法是压根不提供那个控件(见 task-detail.tsx / ButlerTaskRow),她的工具里的做法是
 * `reschedule_task` 事先自己判一次、把真实原因说出来。
 *
 * 回收站里的待办同样整条拒(见上面「回收站 = 不存在」那段),只有 `TRASH_WRITABLE_FIELDS` 放行。
 */
export function updateTask(id: unknown, patch: unknown): OrgTask | null {
  const task = patchOne(load(), id, patch)
  if (!task) return null
  persist()
  emitTaskChanged(task)
  return task
}

/**
 * 批量改 —— 排期板「应用排期」、以及它的撤销(设计文档 P4-5)。
 *
 * 每一条走的是和 `updateTask` **同一份**正文(`patchOne`),所以镜像字段闸、回收站闸一样都在;
 * 被闸拒掉的那条记进 `refused`,其余照改 —— 一批里有一场会被拒,不该连累别的。
 *
 * 返回的 `undo` 是**反向补丁**:对每条真改了的,记下这次碰到的那几个键改之前的值(原来没有的
 * 记成 `null` = 抹掉)。撤销 = 拿它再调一次 `updateTasks`,同一条路,不需要另一套"快照回滚"。
 */
export function updateTasks(items: unknown): {
  tasks: OrgTask[]
  refused: string[]
  undo: Array<{ id: string; patch: Record<string, unknown> }>
} {
  const list = Array.isArray(items) ? items.slice(0, 500) : []
  const s = load()
  const tasks: OrgTask[] = []
  const refused: string[] = []
  const undo: Array<{ id: string; patch: Record<string, unknown> }> = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const { id, patch } = raw as { id?: unknown; patch?: unknown }
    if (typeof id !== 'string' || !patch || typeof patch !== 'object') continue
    const before = s.tasks.find((t) => t.id === id)
    const prev: Record<string, unknown> = {}
    if (before) for (const k of Object.keys(patch)) prev[k] = (before as unknown as Record<string, unknown>)[k] ?? null
    const t = patchOne(s, id, patch)
    if (!t) {
      refused.push(id)
      continue
    }
    tasks.push(t)
    undo.push({ id, patch: JSON.parse(JSON.stringify(prev)) as Record<string, unknown> })
  }
  if (tasks.length) {
    persist()
    emitChange()
  }
  return { tasks, refused, undo }
}

/** `updateTask` 的正文,不落盘不广播 —— `updateTasks` 批量时共用(一次写盘)。 */
function patchOne(s: TasksSnapshot, id: unknown, patch: unknown): OrgTask | null {
  const keys = patch && typeof patch === 'object' ? Object.keys(patch) : []
  const onlyTrashWritable = keys.length > 0 && keys.every((k) => TRASH_WRITABLE_FIELDS.has(k))
  // 回收站这道门排在镜像字段闸**前面**:回收站里的会议,该说的是"在回收站里",不是"去日历那边改"。
  const task = onlyTrashWritable ? s.tasks.find((t) => t.id === id) : liveTask(s, id, 'update')
  if (!task) return null
  const blocked = mirroredPatchFields(task, patch)
  if (blocked.length > 0) {
    console.log(`[tasks] refused to patch mirrored fields on ${task.id}: ${blocked.join(',')}`)
    return null
  }
  const o = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  // 顺延信号:只在**真的往后推**时记(这个入口也承担普通编辑,把每次改标题都记成"顺延"是错的)。
  // 判据取旧 scheduled 与新 scheduled 的先后,而不是"点了→明天那颗按钮"—— 按钮在渲染层,主进程
  // 看不见;时间戳变大是同一件事的确定性证据。
  const prevScheduled = task.scheduled
  if (HER_TASK_SOURCES.has(task.source.kind) && 'scheduled' in o && isIso(o['scheduled']) && prevScheduled) {
    const from = Date.parse(prevScheduled)
    const to = Date.parse(o['scheduled'] as string)
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) noteFeedback('task', 'defer', task.title, task.source.kind)
  }
  if (typeof o['title'] === 'string' && o['title'].trim()) task.title = o['title'].trim().slice(0, 500)
  if ('notes' in o) task.notes = typeof o['notes'] === 'string' ? o['notes'] : undefined
  if (typeof o['state'] === 'string' && o['state'].trim()) task.state = o['state'].trim().slice(0, MAX_STATE_LEN)
  // 完成时刻。平时跟着 `setTaskState` / `completeTask` 走,谁都不该单独送;只有撤销(渲染层的 task-undo.ts)
  // 送:「重开一条上周做完的」撤回去,完成时刻得还是上周那一刻,不然它会冒到今天的「已完成」里。
  if ('closedAt' in o) task.closedAt = isIso(o['closedAt']) ? (o['closedAt'] as string) : undefined
  if ('tags' in o) task.tags = coerceTags(o['tags'])
  // 三个旁路数组都**不在** `MIRRORED_FIELDS` 里,所以上面那道闸放行 —— 日历待办也写得进去,
  // 这正是它们存在的理由(`tags` 那条路对 92/93 条待办是死的)。空数组 ⇒ 抹掉字段,不留 `[]`。
  for (const k of ['userTags', 'autoTags', 'autoTagsRejected'] as const) {
    if (!(k in o)) continue
    const v = coerceTags(o[k])
    task[k] = v.length ? v : undefined
  }
  if ('scheduled' in o) task.scheduled = isIso(o['scheduled']) ? (o['scheduled'] as string) : undefined
  if ('scheduledEnd' in o) task.scheduledEnd = isIso(o['scheduledEnd']) ? (o['scheduledEnd'] as string) : undefined
  if ('deadline' in o) task.deadline = isIso(o['deadline']) ? (o['deadline'] as string) : undefined
  if ('recurrence' in o) {
    const next = coerceRecurrence(o['recurrence'])
    // 手机发来的规则是**拍平**的(`TasksSetRecurrenceArg` 里没有锚点,iOS 也不该懂它),而这里是
    // 整条替换 —— 不接住的话,停在 2/28 上改个间隔,锚点就被冲掉,从此永远 28 号。来的没带就
    // 沿用旧的;旧的还解释不解释得通当前 scheduled,交给下面的 pinAnchor 判。
    if (next && next.anchorDay === undefined && task.recurrence?.anchorDay !== undefined) next.anchorDay = task.recurrence.anchorDay
    task.recurrence = next
  }
  // 设重复 / 改计划时间之后重新钉一次锚点:只改时刻(还在钳过的 2/28 上)锚点照旧;挪到 3/15 就
  // 改成 15。天 / 周 / 从完成日算的规则上不留锚点。
  if (task.recurrence && ('recurrence' in o || 'scheduled' in o)) task.recurrence = pinAnchor(task.recurrence, task.scheduled)
  // 「等别人」旗标 —— 只认真布尔,`false`/缺省都当"没在等"(存 `waiting:false` 是白占字节)。
  if ('waiting' in o) task.waiting = o['waiting'] === true ? true : undefined
  // 优先级。不在 `MIRRORED_FIELDS` 里,所以上面那道闸放行 —— 会议也标得上,而这正是要的:
  // 外部日历那边没有这个概念,标了也不会被下一跳同步覆写回去(同 `waiting` / `userTags`)。
  // 越界值(`'D'` / 数字 / 空串)一律归 `undefined` = 抹掉这枚 cookie,和显式清除同一条路。
  if ('priority' in o) task.priority = coercePriority(o['priority'])
  // 项目绑定(activity-bindings 写,设计文档 §3.5)。`TaskDraft` 早就
  // 列着它,但这里一直没收 —— 渲染层/对账卡送过来的会被静默吞掉、照样回这条待办,绑定像成功了却没写。
  // 空串 / 非字符串 = 解绑。
  if ('projectId' in o) task.projectId = typeof o['projectId'] === 'string' && o['projectId'] ? o['projectId'] : undefined
  // 估时 / 跨天 / 同日先后。都不在 `MIRRORED_FIELDS` 里 —— 会议也能估时、也能参与排序。
  applySchedFields(task, o, true)
  return task
}

/**
 * 硬删除的落地实现——从数组里摘掉这条待办和它的 clock 行,真落盘、真广播 `task-removed`。
 * **不可逆**,调用方自己保证"这一步该发生"(auto 路径的 has-notes/has-clock 拒绝逻辑、或者
 * 回收站的彻底删除/清空——两条路径的"能不能删"判断不一样,所以判断留在调用方,这儿只管
 * "删的时候要做全"这一件事:渲染层缓存的 clocks 数组要跟着摘掉,不然被删任务如果正巧开着
 * 钟,「计时中」药丸会在下一次全量同步之前一直指着一条不存在的任务)。
 *
 * 调用方自己 `persist()`——`emptyTrash` 要批量删好几条,合并成一次落盘。
 */
function hardRemoveTask(s: TasksSnapshot, task: OrgTask): void {
  const removedClockIds = s.clocks.filter((c) => c.taskId === task.id).map((c) => c.id)
  s.tasks = s.tasks.filter((t) => t.id !== task.id)
  s.clocks = s.clocks.filter((c) => c.taskId !== task.id)
  emitTaskRemoved(task.id, removedClockIds.length > 0 ? removedClockIds : undefined)
}

/**
 * Delete a task.
 *
 * **`auto:true` 的调用者删不掉带用户数据的待办** —— 这份数据里有两样东西是不可再生的:
 *   * `notes`(`reason:'has-notes'`)—— 标题/时间同步能重建,备注只在他脑子里和这儿;
 *   * 计时记录(`reason:'has-clock'`)—— 删任务会连它的 clock 行一起删,那是工时。
 * 两种都原样留着,由调用方给出提示、让人自己决定(见 task-mirror.ts 的 pruneMirror)。
 * 判据放在引擎里而不是各个自动清理点:今后新加的自动路径自动被覆盖,不靠"记得检查"。
 * 这条路径**仍是硬删除**——日历同步是系统自动清理,不该往回收站里堆一堆消失的会议镜像。
 *
 * **手动删除(`auto` 不传,待办页面 `d` 键 / 详情面板删除按钮走这条)改成了软删除**
 * (2026-09-29,起因是一次误删——"按两次 d 才真删"被按键自动重复绕过,一次物理按键就
 * 把待办删没了,而硬删除又没有任何恢复手段)。只打 `deletedAt`,不碰数组、不删 clock 行 ——
 * 界面上从"消失"变成"进回收站",真正不可逆的一步挪到 `removeTaskPermanently`/`emptyTrash`。
 * 唯一碰钟的一下:它的钟正在走就当场按 `clockOut` 收掉(2026-11-07,见函数体里那段)。
 * 已经在回收站里的再删一次回 `reason:'trashed'`,什么都不改。
 */
export function removeTask(
  id: unknown,
  opts: { auto?: boolean } = {}
): { ok: boolean; reason?: 'not-found' | 'has-notes' | 'has-clock' | 'trashed' } {
  const s = load()
  const task = s.tasks.find((t) => t.id === id)
  if (!task) return { ok: false, reason: 'not-found' }
  if (opts.auto) {
    if (hasUserNotes(task)) {
      console.log(`[tasks] kept ${task.id}: auto-remove refused, it has user notes`)
      return { ok: false, reason: 'has-notes' }
    }
    if (s.clocks.some((c) => c.taskId === task.id && !c.id.startsWith(`${task.id}#`))) {
      console.log(`[tasks] kept ${task.id}: auto-remove refused, it has clock records`)
      return { ok: false, reason: 'has-clock' }
    }
    hardRemoveTask(s, task)
    persist()
    return { ok: true }
  }
  // 已经在回收站里:不再盖一次 deletedAt(回收站按它排序,重盖等于把旧的顶到最前面,还让调用方
  // 以为"刚删了一件事")。秘书反复删同一条就是这么来的。
  if (isTrashedTask(task)) return { ok: false, reason: 'trashed' }
  // 钟在走 ⇒ **删的这一刻按正常停钟那条路收掉**(同一个 `clockOut`:end 落在现在、工时行留着、
  // 广播 clocks-changed)。不收的话这只钟挂在一条"不存在"的待办上一直走 —— 手机上那条消失了、
  // 计时还挂着,小组件第一行还是它。恢复时**不**重开:人删它时就是不做了。
  clockOut(task.id)
  task.deletedAt = nowIso()
  persist()
  emitTaskChanged(task)
  return { ok: true }
}

/** 回收站的"恢复"——清掉 `deletedAt`,这条待办回到正常清单里。 */
export function restoreTask(id: unknown): OrgTask | null {
  const s = load()
  const task = s.tasks.find((t) => t.id === id)
  if (!task || !task.deletedAt) return null
  delete task.deletedAt
  persist()
  emitTaskChanged(task)
  return task
}

/**
 * 回收站的"彻底删除"(单条)——**只对已经在回收站里的待办生效**,防止绕开软删除那一步、
 * 直接对一条还在正常清单里的待办发起硬删除(那条路是 `removeTask`,语义已经不一样了)。
 */
export function removeTaskPermanently(id: unknown): { ok: boolean } {
  const s = load()
  const task = s.tasks.find((t) => t.id === id)
  if (!task || !task.deletedAt) return { ok: false }
  hardRemoveTask(s, task)
  persist()
  return { ok: true }
}

/** 回收站的"清空"——把所有软删除的待办一起硬删,一次性落盘。 */
export function emptyTrash(): { removed: number } {
  const s = load()
  const trashed = s.tasks.filter((t) => t.deletedAt)
  for (const task of trashed) hardRemoveTask(s, task)
  if (trashed.length > 0) persist()
  return { removed: trashed.length }
}

/** Mark "done" (the ✓ action): closes a one-time task, or advances+reopens a recurring
 *  one (the org repeater). Also clocks out if this task was running. */
export function completeTask(id: unknown): OrgTask | null {
  const s = load()
  const target = liveTask(s, id, 'complete')
  const idx = target ? s.tasks.indexOf(target) : -1
  if (idx < 0) return null
  const open = s.clocks.find((c) => c.end === null && c.taskId === id)
  if (open) open.end = nowIso()
  const doneState = s.workflow.done[0] ?? 'DONE'
  const reopenState = s.workflow.active[0] ?? 'TODO'
  const updated = advanceOnComplete(s.tasks[idx], nowIso(), doneState, reopenState)
  s.tasks[idx] = updated
  // 事后印证:她挑的事你真做完了 —— 最强的正例(见 HER_TASK_SOURCES 为何只认 'butler')。
  if (HER_TASK_SOURCES.has(updated.source.kind)) noteFeedback('task', 'complete', updated.title, updated.source.kind)
  persist()
  emitTaskChanged(updated)
  // 顺手停了的那段计时也得让渲染层知道——不然「计时中」药丸会一直指着一件已经完成的事,
  // 直到下一次全量同步才纠偏。
  if (open) emitClocksChanged([open])
  return updated
}

/** Set a task's state directly (active↔active, or a manual close). A move to a done
 *  state just closes (no repeat) — the repeater fires only via completeTask. */
export function setTaskState(id: unknown, state: unknown): OrgTask | null {
  const s = load()
  const task = liveTask(s, id, 'set-state')
  if (!task || typeof state !== 'string' || !state.trim()) return null
  const st = state.trim().slice(0, MAX_STATE_LEN)
  task.state = st
  if (s.workflow.done.includes(st)) task.closedAt = nowIso()
  else task.closedAt = undefined
  persist()
  emitTaskChanged(task)
  return task
}

/**
 * 回填的上限:12 小时。再往前就不是"刚才忘了打卡"而是记错了,与其信它不如夹住 ——
 * 一次手滑的 `minutesAgo: 1200` 会凭空造出半天工时,而工时是要拿去看的。
 */
export const MAX_BACKDATE_MINUTES = 720

export interface ClockInOptions {
  /** 往前回填多少分钟开始计时("我其实 20 分钟前就开始做了")。夹在 [1, 720]。 */
  minutesAgo?: number
  /**
   * 这段钟是谁开的(见 `ClockEntry.origin`)。缺省 = manual —— 人的动作(面板、秘书、手机、小组件)
   * 都不用传;只有会议同步传 `'meeting'`、采样器传 `'inferred'`、自动挡接回时沿用原来那段的。
   */
  origin?: ClockOrigin
}

/**
 * 回填后的 start(毫秒)。上界是 `now`(不接受"从未来开始"),下界是既有记录允许的最早时刻 ——
 * 新的这段占的是 `[start, now]`,谁都不许和它交叠:一旦交叠,`ClockReport.grandTotalMs` 那句
 * "Honest total" 就成了假话(同一段真实时间被算两次),而报表上看不出来。
 *
 * 逐段定下界:
 * - **开着的那段,如果就是这件事**:完全跳过 —— 我们要动的正是它的 `start`,它不构成
 *   自己的障碍。⚠️ 这条不能省:漏了它,"先打卡、被提醒后才想起来往前推"这条主路径会
 *   静默失效(每次都被夹回 now,按钮像按了却没动)。
 * - **开着的那段,别人的**:贡献它的 `start`。它不是障碍物而是要被截断的那个(见 clockIn:
 *   你 20 分钟前就切过来了,它就该停在 20 分钟前),但回填不能早于它开始,否则它
 *   `end < start`,成了负时长。
 * - **闭合段**:贡献它的 `end`。
 * - **整段都在未来的**(导入物化出来的会议区间会有):跳过 —— 它和 `[wanted, now]` 压根
 *   不相交,不该把回填顶死在 now。
 *
 * 夹取是静默的:调用方拿 `entry.start` 自己算实际回填了多少(butler-tools 会如实复述)。
 */
function backdatedStartMs(s: TasksSnapshot, taskId: string, now: number, minutesAgo: unknown): number {
  if (typeof minutesAgo !== 'number' || !Number.isFinite(minutesAgo) || minutesAgo <= 0) return now
  const wanted = now - Math.min(minutesAgo, MAX_BACKDATE_MINUTES) * 60_000
  let floor = -Infinity
  for (const c of s.clocks) {
    const startAt = Date.parse(c.start)
    if (!Number.isFinite(startAt)) continue
    if (c.end === null) {
      if (c.taskId === taskId) continue
      floor = Math.max(floor, Math.min(startAt, now))
      continue
    }
    if (startAt > now) continue
    const endAt = Date.parse(c.end)
    floor = Math.max(floor, Math.min(Number.isFinite(endAt) ? endAt : startAt, now))
  }
  return Math.max(wanted, floor)
}

/** Clock in (single global active clock: auto-clocks-out any other running task). */
export function clockIn(taskId: unknown, opts?: ClockInOptions): ClockEntry | null {
  const s = load()
  if (typeof taskId !== 'string' || !liveTask(s, taskId, 'clock-in')) return null
  const startMs = backdatedStartMs(s, taskId, Date.now(), opts?.minutesAgo)
  const startIso = new Date(startMs).toISOString()
  const open = s.clocks.find((c) => c.end === null)
  let removedOpenId: string | undefined
  if (open) {
    if (open.taskId === taskId) {
      // 已经在给这件事计时:带了回填就是"把开始时间往前挪"(先 clock_in、后想起来的那条路径),
      // 只前移不后退 —— 后退会凭空吞掉已经计到的时间。没带回填仍是老的幂等行为。
      // ⚠️ `origin` 也不改:这段是谁开的在开的那一刻就定了。比如他手动开着 X,会议同步或采样器
      // 恰好也想开 X —— 那仍是他开的,不能因此被改成 meeting/inferred(D6 会据此重新开始探测)。
      if (startMs < Date.parse(open.start)) {
        open.start = startIso
        persist()
        emitClocksChanged([open])
      }
      return open
    }
    // 切任务:上一件事是在**回填的那一刻**停的,不是现在(你 20 分钟前就已经切过来了)。
    open.end = startIso
    // 夹到了它自己的 start ⇒ 这段零时长,留着只是垃圾行。开着的段一定不是导入物化出来的
    // (那些都带 end),删掉安全。
    if (open.end === open.start) {
      s.clocks = s.clocks.filter((c) => c !== open)
      removedOpenId = open.id
    }
  }
  const entry: ClockEntry = { id: newId('c'), taskId, start: startIso, end: null }
  // manual 不落字段:和老数据同一个形状,读的人一律过 clockOrigin。
  const origin = clockOrigin({ origin: opts?.origin })
  if (origin !== 'manual') entry.origin = origin
  s.clocks.push(entry)
  persist()
  // 切了任务且上一段没被当零时长删掉 ⇒ 这一下同时改了两条(上一条关掉 + 这一条新开),
  // 两条都得带出去,不然渲染层缓存的 clocks 数组里那条上一条会一直显示"还开着"。
  emitClocksChanged(open && !removedOpenId ? [open, entry] : [entry], removedOpenId ? [removedOpenId] : undefined)
  return entry
}

export interface ClockOutOptions {
  /** 往前回填多少分钟停止计时("我 8 点就收工了,忘了停")。夹在 [1, 720],且不早于这段的 start。 */
  minutesAgo?: number
}

/**
 * 回填后的 end(毫秒)。和 `backdatedStartMs` 是同一件事的另一头,但约束简单得多:开着的那段
 * 一定是**最后**一段(单开钟不变式,见 `repairClocks`),它后面没有别的记录可撞,所以只需夹在
 * `[open.start, now]` —— 上界 now 是"不接受从未来停",下界 start 是"不接受负时长"。
 *
 * 夹取同样静默,调用方拿 `entry.end` 自己算实际回填了多少并如实复述。
 */
function backdatedEndMs(open: ClockEntry, now: number, minutesAgo: unknown): number {
  if (typeof minutesAgo !== 'number' || !Number.isFinite(minutesAgo) || minutesAgo <= 0) return now
  const wanted = now - Math.min(minutesAgo, MAX_BACKDATE_MINUTES) * 60_000
  const startAt = Date.parse(open.start)
  return Math.max(wanted, Number.isFinite(startAt) ? startAt : now)
}

/** Clock out the running clock (optionally only if it's `taskId`). */
export function clockOut(taskId?: unknown, opts?: ClockOutOptions): ClockEntry | null {
  const s = load()
  const open = s.clocks.find((c) => c.end === null && (typeof taskId !== 'string' || c.taskId === taskId))
  if (!open) return null
  open.end = new Date(backdatedEndMs(open, Date.now(), opts?.minutesAgo)).toISOString()
  persist()
  emitClocksChanged([open])
  return open
}

/** 已结束段的时长(分钟),向下取整误差不计;开着的那段没有意义,算 0。 */
function clockMinutes(c: ClockEntry): number {
  if (c.end === null) return 0
  const ms = Date.parse(c.end) - Date.parse(c.start)
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 60_000) : 0
}

export interface ReassignClockResult {
  ok: boolean
  reason?: 'from-not-found' | 'to-not-found' | 'from-trashed' | 'to-trashed' | 'same-task' | 'active-clock' | 'no-match'
  /** 仅 `reason:'active-clock'` 时有值:被显式点名、但还在跑的那几条 id。 */
  activeClockIds?: string[]
  moved?: ClockEntry[]
  totalMinutes?: number
}

/**
 * 把一段或多段"已结束"的历史工时,从一条待办改挂到另一条待办上(合并重复待办、或者纠正
 * 记错了任务的工时时用)。不传 `clockIds` 就挪 `fromTaskId` 名下的**全部**历史工时。
 *
 * 正在进行中的那段(`end===null`)不能被这样挪走 —— 它还没定型,该走 `clockOut` 先收掉。
 * 两种触发方式区别对待:显式在 `clockIds` 里点了它 ⇒ 直接拒绝并报出是哪条(调用方明确要动
 * 这一条,不能悄悄跳过);批量模式(不传 `clockIds`)⇒ 静默跳过它,只挪已经结束的那些,免得
 * "挪全部工时"这种粗粒度操作因为恰好有一条在跑就整体失败。
 */
export function reassignClockEntries(fromTaskId: unknown, toTaskId: unknown, clockIds?: unknown): ReassignClockResult {
  const s = load()
  if (typeof fromTaskId !== 'string' || !s.tasks.some((t) => t.id === fromTaskId)) return { ok: false, reason: 'from-not-found' }
  if (typeof toTaskId !== 'string' || !s.tasks.some((t) => t.id === toTaskId)) return { ok: false, reason: 'to-not-found' }
  // 回收站 = 不存在:工时既不往那儿挂(挂上去就跟着它从报表里消失),也不从那儿挪(她看不见那条)。
  if (!liveTask(s, fromTaskId, 'reassign-from')) return { ok: false, reason: 'from-trashed' }
  if (!liveTask(s, toTaskId, 'reassign-to')) return { ok: false, reason: 'to-trashed' }
  if (fromTaskId === toTaskId) return { ok: false, reason: 'same-task' }
  const idFilter = Array.isArray(clockIds) ? new Set(clockIds.filter((x): x is string => typeof x === 'string')) : null
  const candidates = s.clocks.filter((c) => c.taskId === fromTaskId && (!idFilter || idFilter.has(c.id)))
  if (idFilter) {
    const activeIds = candidates.filter((c) => c.end === null).map((c) => c.id)
    if (activeIds.length) return { ok: false, reason: 'active-clock', activeClockIds: activeIds }
  }
  const movable = candidates.filter((c) => c.end !== null)
  if (movable.length === 0) return { ok: false, reason: 'no-match' }
  for (const c of movable) c.taskId = toTaskId
  persist()
  emitClocksChanged(movable)
  return { ok: true, moved: movable.map((c) => ({ ...c })), totalMinutes: movable.reduce((sum, c) => sum + clockMinutes(c), 0) }
}

export interface AddTimeEntryResult {
  ok: boolean
  reason?: 'not-found' | 'trashed' | 'invalid-range' | 'too-long' | 'overlap'
  entry?: ClockEntry
  /** 仅 `reason:'overlap'` 时有值:撞上了哪一段。 */
  overlapWith?: { taskId: string; start: string; end: string | null }
}

/**
 * 补记一段"已经结束、当前没有任何计时在进行"的历史工时(闭区间)——替代"先 clock_in 再立刻
 * clock_out 去凑一个近似分钟数"这种 hack,不影响"当前活跃计时"的状态(压根不碰它)。
 *
 * 上限同 {@link MAX_BACKDATE_MINUTES}(12 小时,超过多半是时间戳打错了)。重叠检查只看两类:
 * **这件待办自己的其他历史工时**,和**全局当前正在跑的那段计时**(不管挂在哪件待办上)——
 * 后者是因为人同一时刻只能干一件事,补记不能把"正在做的事"那段时间也算给别的待办。
 * 别的待办已经收掉的历史工时不在检查范围内:两件事凑巧撞了时间段不代表这次补记有错。
 */
export function addTimeEntry(taskId: unknown, start: unknown, end: unknown): AddTimeEntryResult {
  const s = load()
  if (typeof taskId !== 'string' || !s.tasks.some((t) => t.id === taskId)) return { ok: false, reason: 'not-found' }
  if (!liveTask(s, taskId, 'add-time-entry')) return { ok: false, reason: 'trashed' }
  if (!isIso(start) || !isIso(end)) return { ok: false, reason: 'invalid-range' }
  const startMs = Date.parse(start)
  const endMs = Date.parse(end)
  if (!(endMs > startMs)) return { ok: false, reason: 'invalid-range' }
  if (endMs - startMs > MAX_BACKDATE_MINUTES * 60_000) return { ok: false, reason: 'too-long' }
  for (const c of s.clocks) {
    if (c.taskId !== taskId && c.end !== null) continue // 别的待办已收掉的段:不在检查范围内
    const cStart = Date.parse(c.start)
    const cEnd = c.end === null ? Date.now() : Date.parse(c.end)
    if (!Number.isFinite(cStart) || !Number.isFinite(cEnd)) continue
    if (startMs < cEnd && cStart < endMs) return { ok: false, reason: 'overlap', overlapWith: { taskId: c.taskId, start: c.start, end: c.end } }
  }
  const entry: ClockEntry = { id: newId('c'), taskId, start, end }
  s.clocks.push(entry)
  persist()
  emitClocksChanged([entry])
  return { ok: true, entry }
}

/**
 * 删掉几条**已结束**的工时(时间栏「退回待对账」、撤销一次对账落账)。逐条成败:
 *  · 找不到 / 还在走(`end===null`,该走 clockOut)/ 日历同步物化出来的(id 是 `<taskId>#…`,
 *    下次同步会原样长回来,删了也白删)⇒ 进 `refused`,其余照删;
 *  · 挂在回收站待办上的照删 —— 撤销「新建并记上」要先删钟再把那条挪进回收站,反过来也得能删。
 * 一次写盘、一次广播。
 */
export function removeTimeEntries(ids: unknown): { removed: ClockEntry[]; refused: Array<{ id: string; reason: 'not-found' | 'active' | 'synced' }> } {
  const s = load()
  const want = Array.isArray(ids) ? [...new Set(ids.filter((x): x is string => typeof x === 'string'))].slice(0, 500) : []
  const removed: ClockEntry[] = []
  const refused: Array<{ id: string; reason: 'not-found' | 'active' | 'synced' }> = []
  for (const id of want) {
    const i = s.clocks.findIndex((c) => c.id === id)
    if (i < 0) refused.push({ id, reason: 'not-found' })
    else if (s.clocks[i].end === null) refused.push({ id, reason: 'active' })
    else if (s.clocks[i].id.startsWith(`${s.clocks[i].taskId}#`)) refused.push({ id, reason: 'synced' })
    else removed.push(...s.clocks.splice(i, 1))
  }
  if (removed.length) {
    persist()
    emitClocksChanged([], removed.map((c) => c.id))
  }
  return { removed, refused }
}

/** Replace the status workflow (settings). Returns the whole snapshot. */
export function setWorkflow(input: unknown): TasksSnapshot {
  const s = load()
  s.workflow = coerceWorkflow(input)
  persist()
  emitWorkflowChanged(s.workflow)
  return s
}

/**
 * Upsert imported tasks (Phase 2 data sources call this). Dedupe by
 * `${source.kind}:${source.externalId}`; re-import updates in place and RECONCILES
 * (replaces) the item's materialized clock rows, so re-running never double-counts.
 * Manual clocks added by the user on an imported task (normal ids) are preserved.
 *
 * **`notes` 只在创建那一次写,之后再也不碰** —— 重跑是这个函数的常态(日历每 30 分钟一次),而
 * `notes` 是人的地盘。源头想让每次同步都更新的说明请放 `sourceInfo`(会被覆写,界面只读)。
 */
/**
 * 新导入的一条待办落地前的装饰 —— task-sched-prefs.ts 注册(同名会议继承项目标签)。
 * 低层发布、上层挂钩,理由同 `onTasksChanged`:那边要 import 这里,这里反过来 import 那边就成环。
 */
let freshImportHook: ((t: OrgTask) => void) | null = null
export function setFreshImportHook(fn: ((t: OrgTask) => void) | null): void {
  freshImportHook = fn
}

/**
 * 给**已经在清单里**的同标题、日历来源、还没挂任何项目的待办补上项目标签 —— 人刚给其中一场
 * 打了项目,同一个周会的其余几场跟着带上(新同步进来的走 `freshImportHook`)。
 * `isProject` 判"已经挂了某个项目"用;一次写盘、一次全量广播。返回补了几条。
 */
export function inheritProjectByTitle(title: string, tag: string, isProject: (g: string) => boolean): number {
  const s = load()
  let n = 0
  for (const t of s.tasks) {
    if (t.title !== title || !isCalendarTask(t) || isTrashedTask(t)) continue
    const ut = t.userTags ?? []
    if (ut.some(isProject) || t.tags.some(isProject)) continue
    t.userTags = [tag, ...ut]
    n++
  }
  if (n) {
    persist()
    emitChange()
  }
  return n
}

/**
 * 给**旧数据**补上镜像标记与来源自描述(插件化 1b 之前落盘的那些没有 `mirror` / `source.label`)。
 *
 * 由 task-mirror 的 `syncMirror` 在每次同步时先调一遍:批次里带着 kind / mirror / 外观,正好拿来补
 * 这个 kind 下**不在这批里**的旧条目(过去的会议不会再被同步到,只能这样补)。核心不知道哪个 kind
 * 是谁的,所以 kind 由调用方给。只碰 `imp:<kind>:` 这一片(同 kind 但手动建的不是镜像,见
 * task-mirror 的 pruneMirror);只补缺的,不覆写已有的;返回补了几条。
 * 补了就广播一次:界面判锁 / 画来源靠的正是这两样,窗口可能已经拿着旧形状画过一遍了。
 */
export function backfillMirror(kind: string, mirror: TaskMirror, look: Pick<TaskSource, 'label' | 'glyph' | 'tone'>): number {
  const s = load()
  let n = 0
  const prefix = `imp:${kind}:`
  for (const t of s.tasks) {
    if (t.source.kind !== kind || !t.id.startsWith(prefix)) continue
    let touched = false
    if (!t.mirror) {
      t.mirror = { ...mirror }
      touched = true
    }
    for (const k of ['label', 'glyph', 'tone'] as const) {
      if (look[k] && !t.source[k]) {
        t.source[k] = look[k]
        touched = true
      }
    }
    if (touched) n++
  }
  if (n) {
    persist()
    emitChange()
  }
  return n
}

/**
 * 给**镜像待办**当场补上派生标签 —— 派生器(task-mirror 的 `registerMirrorTagDeriver`)下一次同步才会算出来的
 * 那几枚,现在就让它可见(插件盖章(如会议室到场)后等最多半小时日历同步才出图章,正是用户报过的问题)。
 *
 * 为什么它可以绕过 `updateTask` 的 `MIRRORED_FIELDS` 闸:那道闸挡的是**会被下一次同步覆写回去的编辑**,
 * 而这里写的正是下一次同步会重新派生出来的同一个值 —— 不是编辑,是同一份派生提前到达。所以:
 *  - 只认镜像待办(有 `mirror`、id 是 `imp:<kind>:` 那一片):别的待办没有同步来重算,补上就成了绕闸编辑;
 *  - 只增不减:撤一枚等下一次同步(派生器那时不再给它),这里做撤就是在替同步做主;
 *  - `want` 由 task-mirror 用派生器同一份表给出,调用方塞不进别的值。
 * 回改了的那几条(没改 = 空数组)。改了就落盘一次、逐条广播。
 */
export function addDerivedMirrorTags(want: (t: OrgTask) => readonly string[]): OrgTask[] {
  const s = load()
  const changed: OrgTask[] = []
  for (const t of s.tasks) {
    if (!t.mirror || isTrashedTask(t) || !t.id.startsWith(`imp:${t.source.kind}:`)) continue
    let extra: readonly string[]
    try {
      extra = want(t)
    } catch {
      continue
    }
    const add = extra.filter((x) => !t.tags.includes(x))
    if (!add.length) continue
    const next = coerceTags([...t.tags, ...add])
    if (next.length === t.tags.length) continue
    t.tags = next
    changed.push(t)
  }
  if (changed.length) {
    persist()
    for (const t of changed) emitTaskChanged(t)
  }
  return changed
}

/**
 * 已经完成的会改期到了还没过去的时间 = 新的一场,得重新打开(改字段**之前**调,要比新旧时间)。
 *
 * 不打开的话:会议到点自动完成(meeting-clock),而同步半小时一次,会快结束时才改期就会先按旧时间被划掉;
 * 之后同步只换时间,这一场在看板、会前提醒、自动计时里全都不存在。
 *
 * 只认**开始时刻变了**的那一次同步:时间没动的,是人提前勾掉的,不能每半小时替他打开。「已取消」不算完成,不碰。
 */
function movedToNewOccurrence(task: OrgTask, imp: TaskImport, doneState: string): boolean {
  if (!task.mirror?.event || task.state !== doneState || isTrashedTask(task)) return false
  if (!isIso(imp.scheduled) || !task.scheduled) return false
  if (Date.parse(imp.scheduled) === Date.parse(task.scheduled)) return false
  return Date.parse(isIso(imp.scheduledEnd) ? imp.scheduledEnd : imp.scheduled) > Date.now()
}

export function importTasks(batch: unknown): { added: number; updated: number; skipped: number } {
  const s = load()
  let added = 0
  let updated = 0
  let skipped = 0
  const list = Array.isArray(batch) ? (batch as TaskImport[]) : []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') {
      skipped++
      continue
    }
    const imp = raw as TaskImport
    const src = coerceSource(imp.source)
    const title = typeof imp.title === 'string' ? imp.title.trim() : ''
    if (!src.externalId || !title) {
      skipped++
      continue
    }
    const taskId = `imp:${src.kind}:${src.externalId}`
    let task = s.tasks.find((t) => t.id === taskId)
    const fresh = !task
    if (!task) {
      task = { id: taskId, title, state: s.workflow.active[0] ?? 'TODO', tags: [], recurrence: null, createdAt: nowIso(), source: src }
      s.tasks.push(task)
      added++
    } else {
      updated++
      if (movedToNewOccurrence(task, imp, s.workflow.done[0] ?? 'DONE')) {
        console.log(`[tasks] rescheduled → reopened ${taskId} ${task.scheduled} → ${imp.scheduled}`)
        task.state = s.workflow.active[0] ?? 'TODO'
        task.closedAt = undefined
      }
    }
    task.title = title.slice(0, 500)
    task.tags = coerceTags(imp.tags)
    task.source = src
    // 镜像与否每次按这一批说的来(同 source):带 mirror 的是外部真相源,不带的(秘书接受候选)归人管。
    const mirror = coerceMirror(imp.mirror)
    if (mirror) task.mirror = mirror
    else delete task.mirror
    task.scheduled = isIso(imp.scheduled) ? imp.scheduled : undefined
    task.scheduledEnd = isIso(imp.scheduledEnd) ? imp.scheduledEnd : undefined
    task.deadline = isIso(imp.deadline) ? imp.deadline : undefined
    const info = typeof imp.sourceInfo === 'string' && imp.sourceInfo ? imp.sourceInfo : undefined
    // 迁移(自愈,只此一处):`sourceInfo` 之前不存在,会议的这段说明就写在 `notes` 里。既然这
    // 一次同步算出来的说明与存着的备注**逐字相同**,那条备注必然是旧字段的残留 → 清掉,不然它
    // 会永远冒充"人写的备注"、还挡住自动清理。不同(用户接着写过)就一个字都不动。
    if (!fresh && info && task.notes?.trim() === info.trim()) task.notes = undefined
    task.sourceInfo = info
    // 会议室名同 sourceInfo:源头说了算,每次重跑覆写(换了房、撤了房都能收敛)。
    task.room = typeof imp.room === 'string' && imp.room.trim() ? imp.room.trim().slice(0, 200) : undefined
    // 只在创建那一次落 notes(见函数注释)。
    if (fresh && typeof imp.notes === 'string') task.notes = imp.notes
    // 同名会议继承项目(设计文档 §1.3)—— 只在**新建**那一次,
    // 已经在清单里的那条人可能刻意摘掉过,同步不该每半小时给它贴回去。
    if (fresh && freshImportHook) {
      try {
        freshImportHook(task)
      } catch {
        /* 继承是锦上添花,挂了也不该让一次同步失败 */
      }
    }
    // Reconcile materialized clocks (ids prefixed `${taskId}#`); keep manual ones.
    s.clocks = s.clocks.filter((c) => !(c.taskId === taskId && c.id.startsWith(`${taskId}#`)))
    if (Array.isArray(imp.clockIntervals)) {
      imp.clockIntervals.forEach((iv, i) => {
        if (isIso(iv?.start) && isIso(iv?.end)) s.clocks.push({ id: `${taskId}#${i}`, taskId, start: iv.start, end: iv.end })
      })
    }
  }
  if (added || updated) {
    persist()
    emitChange()
  }
  return { added, updated, skipped }
}

// ── scheduler hooks (tasks-scheduler.ts) ──────────────────────────────────────

/** Advance the heartbeat while a clock runs (so a dangling clock caps correctly on a
 *  later restart even if no mutation happened for hours). No-op if nothing is running. */
export function heartbeat(): void {
  if (!snapshot) return
  if (snapshot.clocks.some((c) => c.end === null)) persist()
}

/** Emit a scheduler 'due' reminder to open windows. */
export function emitDue(taskId: string, which: 'scheduled' | 'deadline'): void {
  broadcast({ kind: 'due', taskId, which })
}
