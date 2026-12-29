// Bridge contract fragment: the `tasks` namespace of window.api. See ./index.ts.
// The org-mode/GTD task manager. Main owns the sidecar + recurrence/clock engines; the
// renderer holds only the plain shapes in ../tasks.ts and subscribes to change events.

import type { ClockEntry, OrgTask, TaskEvent, TaskImport, TasksSnapshot, TaskWorkflow } from '../tasks'
import type { TaskSchedPrefs } from '../task-sched'
import type { PlanDraft, PlanRequest } from '../task-plan'
import type { ProjectGuess } from '../task-project-guess'
import type { DayOverride, WorkcalSnapshot } from '../workcal'

/**
 * Editable fields the renderer may send when creating/patching a task.
 *
 * `sourceInfo` 刻意不在里面:那是源头(外部日历)说了算的镜像字段,只有 importTasks 写。
 */
export type TaskDraft = Partial<
  Pick<
    OrgTask,
    | 'title'
    | 'notes'
    | 'state'
    | 'tags'
    | 'scheduled'
    | 'deadline'
    | 'recurrence'
    | 'projectId'
    // 优先级(org 的 `[#A]`)—— 人的判断,和 `sourceInfo` 那类镜像字段正相反,所以在名单里。
    // ⚠️ **清除**要送 `null` 而不是 undefined(主进程用 `'priority' in o` 判断这次补丁碰没碰
    //    这个字段,undefined 会被 JSON 序列化整个丢掉)—— 而 `string | undefined` 装不下 null,
    //    所以清除那条路要 cast 一次,同 `scheduled`。两个字段同一个形状、同一句解释。
    | 'priority'
    // 人加的标签(项目标签也在这儿,见 shared/task-sched.ts)。`tags` 是日历镜像,人改不动。
    | 'userTags'
    // 排期三件套(设计文档 §1.1)。清除同样送 null。
    | 'effortMin'
    | 'spanDays'
    | 'rank'
    // AI 排期的理由 —— 只有「应用排期」写(task-board.tsx 的 draftPatches),清除送 null。
    | 'planNote'
    // 钉住(§7.1 第 4/5 条)—— 人的判断,不进 MIRRORED_FIELDS。取消钉住送 null(同上那条 cast)。
    | 'pinned'
  >
>

/** 批量补丁的一项 —— `updateMany` 的入参,也是它回的 `undo` 的形状。 */
export interface TaskPatchItem {
  id: string
  patch: Record<string, unknown>
}

/** 他对一条「秘书猜的项目」的裁决。`accept:false` = 不是(这组以后不再猜这个项目)。 */
export interface ProjectGuessDecision {
  taskId: string
  accept: boolean
  /**
   * 他在核对浮层里把猜的项目改成了别的:`accept:true` 时写这个标签而不是猜的那个,
   * 猜的那个顺手记进 rejected(猜错了)。不给 / 和猜的一样 = 照猜的写。
   */
  tag?: string
}

export interface ProjectGuessDecideResult {
  /** 生效的条数(同组的第二条算生效、不重复写)。 */
  applied: number
  failed: Array<{ taskId: string; reason: string }>
}

export interface TasksApi {
  /** The whole snapshot (tasks + clocks + workflow). */
  list: () => Promise<TasksSnapshot>
  add: (input: TaskDraft & { title: string }) => Promise<OrgTask>
  update: (id: string, patch: TaskDraft) => Promise<OrgTask | null>
  /**
   * 删除(用户自己按的那种)——**软删除**,只打 `deletedAt`,进回收站,可以 `restore` 恢复。
   * 真正不可逆的一步是 `removePermanent` / `emptyTrash`。它的钟在走就当场停掉;已经在回收站里的
   * 回 `reason:'trashed'`、什么都不改。回收站里的待办对其余改动类调用一律当不存在(回 null)。
   */
  remove: (id: string) => Promise<{ ok: boolean; reason?: 'not-found' | 'has-notes' | 'trashed' }>
  /** 回收站的"恢复"——清掉 `deletedAt`。目标不在回收站里(没删过/已经恢复过)时给 `null`。 */
  restore: (id: string) => Promise<OrgTask | null>
  /** 回收站的"彻底删除"(单条)——只对已经在回收站里的待办生效,真删,不可逆。 */
  removePermanent: (id: string) => Promise<{ ok: boolean }>
  /** 回收站的"清空"——硬删所有软删除的待办,返回删掉的条数。 */
  emptyTrash: () => Promise<{ removed: number }>
  /** Mark done (✓): closes a one-time task, advances+reopens a recurring one. */
  complete: (id: string) => Promise<OrgTask | null>
  /** Set state directly; a move to a done state just closes (no repeat). */
  setState: (id: string, state: string) => Promise<OrgTask | null>
  /** Clock in (single global active clock: auto-clocks-out any other running task). */
  clockIn: (taskId: string) => Promise<ClockEntry | null>
  clockOut: (taskId?: string) => Promise<ClockEntry | null>
  /** Replace the configurable status workflow (settings). */
  setWorkflow: (workflow: TaskWorkflow) => Promise<TasksSnapshot>
  /** Upsert imported tasks (pluggable data sources; Phase 2+). Idempotent by source. */
  import: (batch: TaskImport[]) => Promise<{ added: number; updated: number; skipped: number }>
  /** 批量新建(FAB 录入框)—— 一次写盘一次广播,空标题跳过。回建出来的那几条。 */
  addMany: (inputs: Array<TaskDraft & { title: string }>) => Promise<OrgTask[]>
  /**
   * 批量改(应用排期 / 撤销)。被镜像闸、回收站闸拒掉的进 `refused`,其余照改;
   * `undo` 是反向补丁,原样再送回来就是撤销。
   */
  updateMany: (items: TaskPatchItem[]) => Promise<{ tasks: OrgTask[]; refused: string[]; undo: TaskPatchItem[] }>
  /** 撤销一次批量新建 —— 硬删,只删没备注没计时的那些。 */
  discardMany: (ids: string[]) => Promise<{ removed: number; kept: number }>
  /** 排期偏好(项目表 / 同名继承 / 工作时间段),见 shared/task-sched.ts。 */
  schedPrefs: () => Promise<TaskSchedPrefs>
  setSchedPrefs: (prefs: Partial<Pick<TaskSchedPrefs, 'projects' | 'workSpans' | 'pcolEm' | 'planRules'>>) => Promise<TaskSchedPrefs>
  onSchedPrefs: (cb: (prefs: TaskSchedPrefs) => void) => () => void
  /**
   * 秘书猜的项目标签(见 shared/task-project-guess.ts):待办 id → 猜测。只含在办、还没挂项目的;
   * 只是建议,不写待办。`onProjectGuesses` 在每趟判完 / 裁决后推一份全量。
   */
  projectGuesses: () => Promise<Record<string, ProjectGuess>>
  decideProjectGuesses: (items: ProjectGuessDecision[]) => Promise<ProjectGuessDecideResult>
  onProjectGuesses: (cb: (guesses: Record<string, ProjectGuess>) => void) => () => void
  /** AI 排期草案 —— 不写盘,只回草案(见 shared/task-plan.ts)。 */
  planDraft: (req: PlanRequest) => Promise<PlanDraft>
  /**
   * 法定节假日 / 调休表(见 shared/workcal.ts、main/holidays.ts)。`onWorkcal` 在表变了(联网刷新出新年份 /
   * 人手覆盖改了 / 检查状态变了)时推一份全量。
   */
  workcal: () => Promise<WorkcalSnapshot>
  onWorkcal: (cb: (snap: WorkcalSnapshot) => void) => () => void
  /** 看板翻到了没收录的年份 —— 主进程按需补拉(同一年一天最多一次)。 */
  workcalEnsureYear: (year: number) => Promise<WorkcalSnapshot>
  /** 设置页「立即检查」:不管到没到期,拉今年 + 明年。 */
  workcalRefresh: () => Promise<WorkcalSnapshot>
  /** 人手标一天(`YYYY-MM-DD`):休息 / 上班;`null` = 去掉覆盖。 */
  workcalSetOverride: (date: string, value: DayOverride | null) => Promise<WorkcalSnapshot>
  /** Subscribe to change/dangling-clock/due events pushed from main. Returns unsubscribe. */
  onChange: (cb: (event: TaskEvent) => void) => () => void
}
