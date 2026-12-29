/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期。2026-09-24 补 org-agenda 那批键时越过 800(897 行代码):真要拆的话第一刀切在「head 那排控件 + 时间窗」和「清单 + 详情」之间,而不是把键位实现挪走——那些动作全闭包着面板状态,搬出去只会多一层穿参 */
// The 待办 (Tasks) view — resident, lazily-loaded pane pinned in the preview area
// (mounted like <EditorPane>, shown/hidden via CSS on `active`).
//
// 2026-08-03 大改(用户在比稿台上按 A3 / B2 / D3 挑的),取代了原先「今天 / 本周 / 全部」三档:
//  * **时间范围(A3)**:左边选粒度「日 / 周 / 全部」,一对箭头按这个粒度走,中间那行字始终说清
//    你在看哪天 —— 点它开一个小月历直接跳到任意一天(有安排的日子带小点),离开今天就冒出
//    「回到今天」。范围语义的那处不对称见 task-scope.ts 的 `inScope`;未来那几格里还会多出
//    **重复的预告**(2026-08-04:一条重复待办只有一个 scheduled,不投影的话「后天的巡检」
//    就在说"后天没安排",见 task-scope 的 `ghostsIn`);
//  * **过滤(B2)**:一颗「筛选」按钮 + 一个分组的浮层(状态 / 来源 / 标签),一旦有
//    条件,顶部就多出一条「正在筛」把它们摊开 —— 藏起来的是选项,结果永远明说;
//    **搜标题不在浮层里**(2026-09-02 搬到 head 中央):它是唯一边打字边看结果的那种筛,
//    关在浮层里等于每换一个词都要先点开一次。**打开待办光标就落在它上面**(`/` 从清单里
//    跳回来,↓ / ⏎ / **Esc** 从它进清单 —— 面板里那套键只在清单上生效,这是出来的路);
//  * **右边时间栏(2026-11-11,方案 A)**:清单右边一列竖向时间轴(activity-timecol.tsx)——
//    实际在干什么 vs 记到了哪件待办,没对上的段画成琥珀斜纹块:点开就地对账,或者直接拖到左边
//    清单的某一行上算给它;列底是按清单当前粒度的合计。选中一条时这一列翻到详情。`R` 收起/展开;
//  * **状态(C3)**:工作流收成两档,「等别人」变成行上一点即得的旗子(见 shared/tasks.ts)。
//
// 列表本身仍是时间线:今天 → 上午/下午/晚上(日出/太阳/月亮),周/全部 → agenda 分段;点一行
// 右边那一列翻到详情,和清单 1:1(窄面板则上下分栏)。
// 改动走 window.api.tasks.*,主进程持有的快照经 App 的 useTasks 订阅回来。

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { OrgTask, TasksSnapshot, TaskWorkflow } from '../../shared/tasks'
import { NO_PRIORITY_FACET, PRIORITIES, WAITING_FACET, cyclePriority, priorityRank } from '../../shared/tasks'
import { isCalendarTask, isMirrorTask, mirrorNoun } from '../../shared/butler'
import { TaskRow } from './task-row'
import { useMinuteTick, useTaskElapsedSec } from './task-clock'
import { useTagStamps } from './tag-stamps'
import { TaskDetail } from './task-detail'
import { SEG_MIME, TimeColumn, applyMany, applyOne, manyText, runUndo, undoTrouble } from './activity-timecol'
import { localDayOf, shiftDay } from './activity-timeline'
import { fmtMinutes } from './activity-pending'
import type { LedgerUndo, ReconcileSlot } from '../../shared/activity'
import { MonthGrid, WhenPopover } from './when-picker'
import type { WhenField } from './when-parse'
import { AnchoredPopover } from './ui-shared'
import { message } from './echo'
import { emacsCommandFor, isearchCommandFor } from './emacs-keys'
import { listNavKey, moveActive, moveRowCursor, pageRowIndex, type ListNav } from './list-nav'
import { CANCEL_LEVEL, fireCancel, useCancelable } from './cancel-stack'
import { focusHomeless, returnFocusTo } from './focus-return'
import { shouldYield, useKeymap } from './use-keymap'
import { CARD_ACTIONS, DATE_ELSEWHERE, NO_CLOCK, NO_ROW, NOT_ON_BOARD, pass } from './task-keys'
import { taskAtPoint, useTaskCommands } from './task-commands'
import { openTaskLink } from './task-link'
import { pageScreenDir, pageSpan, useEmacsPaging } from './emacs-scroll'
import { useFlip, useSegIndicator } from './motion'
import { takeArg, takeOptionalArg } from './prefix-arg'
import {
  bucketOf,
  daypartAt,
  daypartOf,
  fmtDate,
  fmtTime,
  isProvenanceTag,
  sourceMeta,
  sourceTint,
  stateClass,
  taskTotalMs
} from './task-types'
import {
  EMPTY_FILTER,
  GRANS,
  coerceFilter,
  clockedInScope,
  doneInScope,
  facetCounts,
  facetsActive,
  ghostsIn,
  inScope,
  markedDays,
  matchesFilter,
  parseSearchQuery,
  pickProjectTags,
  scopeForDay,
  scopeWindow,
  shiftScope,
  taskWhen,
  type Gran,
  type TaskFilter,
  type TimeScope
} from './task-scope'
import './tasks-sched.css'
import { useSchedPrefs } from './use-sched-prefs'
import { useWorkcal } from './use-workcal'
import { ProjectGuessStrip, useProjectGuesses } from './task-project-guess-ui'
import { DayCalMenu, TaskEffortPopover } from './task-sched-pops'
import { QuickAddFab, type QuickAddResult } from './task-quickadd-fab'
import { UndoToast } from './undo-toast'
import { changeState, clearTaskUndo, editTask, pushTaskUndo, restoreTask, trashTask, undoLastTask, type UndoRun } from './task-undo'
import { runIntegBulk, useIntegBulkActions } from './integrations'
import { CapBar, IconSparkle, LeftLabel, ProjectPill, blockCounts, type CapSeg } from './task-sched-ui'
import { TaskBoard, boardRel, boardWeeks, md, wdName, type BoardDraft } from './task-board'
import { TaskQuickDetail } from './task-quick-detail'
import { PlanPopover, fromPlan } from './task-plan-pop'
import { compareInDay, dayLoads, dayStart, fmtEffort, isBlockTask, isDateOnlyTask, roundUpNow, spanOf, type Iv } from '../../shared/task-capacity'
import { daySlots } from './task-board-lay'
import { nextSwatch, projectOf } from '../../shared/task-sched'

type SectKind = 'sunrise' | 'sun' | 'moon' | 'node' | 'warn'
/** 分段里的一行:一条真待办,或者一条**重复预告**(`ghostAt` = 推算出来的那一刻,见 task-row)。 */
interface Item {
  task: OrgTask
  ghostAt?: number
  /** 只有日期、看板给它估出来的那几段(日视图用;见下面 slotsOfDay)。排序按第一段的开始。 */
  est?: Iv[]
}
interface Sect {
  key: string
  label: string
  kind: SectKind
  items: Item[]
}

const LS_GRAN = 'selena.tasks.gran'
const LS_FILTER = 'selena.tasks.filter'
const LS_MODE = 'selena.tasks.mode'
const LS_BOARD_WEEKS = 'selena.tasks.boardWeeks'
const LS_BOARD_DONE = 'selena.tasks.boardShowDone'
const LS_BOARD_WKEND = 'selena.tasks.boardWeekendOpen'
const LS_TIME_HIDDEN = 'selena.tasks.timeColHidden'

/** 浮层里能点的那几组 —— 刻意不含 `q`(它是字符串、也不长在浮层里,见 task-scope 的 facetsActive)。 */
type FacetKey = 'states' | 'prios' | 'sources' | 'tags'

/** 时段图标(日出/白天/夜里),时间线分段标题(`.tv-sect-dot`,16px)用。
 *
 *  画在 16 网格上、线宽 1(不是 24 网格缩放):理由见 ui-shared 的 `Svg` 注释 ——
 *  24 网格缩到 16px 会把每条线摊糊。 */
function TimeGlyph({ kind, cls }: { kind: 'sunrise' | 'sun' | 'moon'; cls: string }) {
  if (kind === 'sunrise')
    return (
      <svg className={cls} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true">
        <path d="M1.5 14.5h13" />
        <path d="M11.5 12.5a3.5 3.5 0 0 0-7 0" />
        <path d="M8 1.5v4" />
        <path d="M6 3.5 8 1.5l2 2" />
        <path d="M2.2 8.2l1.6 1.6M13.8 8.2l-1.6 1.6" />
      </svg>
    )
  if (kind === 'sun')
    return (
      <svg className={cls} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} aria-hidden="true">
        <circle cx="8" cy="8" r="2.6" fill="currentColor" stroke="none" />
        <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.2 1.2M11.4 11.4l1.2 1.2M11.4 4.6l1.2-1.2M3.4 12.6l1.2-1.2" />
      </svg>
    )
  return <svg className={cls} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M13.3 9.6A5.7 5.7 0 1 1 6.4 2.7 4.5 4.5 0 0 0 13.3 9.6z" /></svg>
}

/** 分段图标。三枚时段图标走 `TimeGlyph`;`node`/`warn` 是两个圆点,只在这里画。 */
function SectDot({ kind }: { kind: SectKind }) {
  if (kind === 'sunrise' || kind === 'sun' || kind === 'moon') return <TimeGlyph kind={kind} cls="tv-sect-dot" />
  return <svg className="tv-sect-dot" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="8" r="2.3" /></svg>
}

const IconLeft = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true"><path d="M9.5 3.5 5.5 8l4 4.5" /></svg>
)
const IconRight = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true"><path d="M6.5 3.5 10.5 8l-4 4.5" /></svg>
)
const IconViewList = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinecap="round" aria-hidden="true">
    <path d="M5.5 4h8M5.5 8h8M5.5 12h8" />
    <circle cx="2.6" cy="4" r=".6" /><circle cx="2.6" cy="8" r=".6" /><circle cx="2.6" cy="12" r=".6" />
  </svg>
)
const IconViewBoard = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="2.5" width="3.4" height="11" rx="1" /><rect x="6.3" y="2.5" width="3.4" height="7" rx="1" /><rect x="10.6" y="2.5" width="3.4" height="9" rx="1" />
  </svg>
)
const IconFilter = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true"><path d="M1.5 3.5h13l-5 5.5v4.5l-3-1.5V9z" /></svg>
)
const IconSearch = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.5" /><path d="m10 10 4.5 4.5" /></svg>
)
const IconTrash = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true">
    <path d="M1.5 3.5h13" />
    <path d="M5.5 3.5v-1a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1" />
    <path d="M3.5 3.5v10a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-10" />
    <path d="M6.5 6.5v5M9.5 6.5v5" />
  </svg>
)

/**
 * `t` 的状态快选弹层。chip 列表和详情栏「状态」那一行**同一份数据、同一条 setState 分支**
 * (task-detail.tsx 的 `setState` 那条注释解释了为什么 done[0] 走 complete 而不是 setState:
 * 重复只由 completeTask 推进,直接 setState 成 DONE 会把一条重复待办的循环断掉)——
 * 这个弹层只是把那排 chip 挪到光标跟前,再给每颗 chip 编个号,免得非得先展开详情、
 * 再用鼠标去点。参考 org-agenda 的 `t`(`org-agenda-todo`)—— 那本来就是改 TODO 状态的键,
 * 之前拿去做计时反而是错的位置。
 *
 * ⚠️ 数字键只覆盖 1-9:工作流最多 `MAX_WORKFLOW_STATES`(12)个状态,第 10 个往后没有
 * 单键可按,只能点。默认工作流只有 3 档(TODO/DONE/CANCELLED),这个上限实际用不到。
 */
/**
 * 状态快选弹层的键位徽标 —— 每个状态的首字母(小写)当键。工作流的关键词是用户/org 文件
 * 自定义的字符串,首字母可能撞车(比如自定义出 `TODO` 和 `TASK`),2026-09-29 用户拍板的
 * 规则:先到的用小写首字母,撞了的下一个改用大写首字母(同一物理键,靠 Shift 区分,
 * `e.key` 本身就是区分大小写的,配对处理不用另开一套逻辑)。三个都撞了才落到数字兜底
 * (真实工作流目前没出现过三档同首字母的情况,这儿只是不让极端自定义把弹层弄坏)。
 */
function stateKeyBadges(seq: string[]): string[] {
  const used = new Set<string>()
  return seq.map((s, i) => {
    const lower = s.charAt(0).toLowerCase()
    if (!used.has(lower)) {
      used.add(lower)
      return lower
    }
    const upper = s.charAt(0).toUpperCase()
    if (!used.has(upper)) {
      used.add(upper)
      return upper
    }
    const digit = String(i + 1)
    used.add(digit)
    return digit
  })
}

function TaskStatePopover({
  anchor,
  task,
  workflow,
  onClose
}: {
  anchor: HTMLElement
  task: OrgTask
  workflow: TaskWorkflow
  onClose: () => void
}): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement | null>(null)
  // 弹层一开就落焦点在这块容器上 —— 数字键要在这儿被接住,不能留在光标原来那一行上
  // (那边归 `.tv-body` 的裸键分发器管,数字没登记在那张表里,焦点不搬过来数字键就没反应)。
  useEffect(() => {
    boxRef.current?.focus()
  }, [])
  const seq = [...workflow.active, ...workflow.done]
  const badges = stateKeyBadges(seq)
  const pick = (s: string): void => {
    onClose()
    changeState(task, s, workflow)
  }
  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tv-pop--state" onClose={onClose}>
      <div
        ref={boxRef}
        className="tv-states tv-states--pop"
        tabIndex={-1}
        onKeyDown={(e) => {
          const i = badges.indexOf(e.key)
          if (i < 0) return
          e.preventDefault()
          pick(seq[i])
        }}
      >
        {seq.map((s, i) => (
          <button
            key={s}
            type="button"
            className={`tv-st ${stateClass(s, workflow)}${task.state === s ? ' is-on' : ''}`}
            onClick={() => pick(s)}
          >
            <span className="tv-pop__key" aria-hidden="true">{badges[i]}</span>
            {s}
          </button>
        ))}
      </div>
    </AnchoredPopover>
  )
}

/**
 * `,` 的优先级快选弹层 —— org-agenda 的 `org-agenda-priority`,那记键在 minibuffer 里问
 * 「Priority A/B/C, SPC to remove:」,这儿把同一个问句画成贴着光标那一行的三颗按钮 + 一颗清除。
 *
 * 形状照 `TaskStatePopover`(容器 `tabIndex={-1}` + 开局落焦点 + 在容器上接键),不是第二套写法。
 * 差别只在**按什么键**:状态那个用首字母(关键词是用户自定义的,没有天然字母,见
 * `stateKeyBadges`);优先级的字母就是它自己的名字,按 `a`/`b`/`c` 比按状态那套的首字母推导
 * 更直接,`a`/`b`/`c` 三颗按钮同时也标了同名徽标(2026-09-29,和状态/删除弹层统一格式)。
 * 空格 = 清除,逐字照 org。「清除」的徽标画 `␣`(U+2423 OPEN BOX,2026-09-29 定稿)——
 * 空格键本身不像字母那样有个天然字形,这是键盘排版里约定俗成拿来代表空格的符号。
 *
 * ⚠️ 「清除」和 `[#B]` **不是同一件事**,尽管它俩在排序上等价(见 shared/tasks 的 priorityRank)——
 *    所以这四颗按钮是四个出口,不能把「清除」画成"再点一次 B"。
 */
function TaskPriorityPopover({
  anchor,
  task,
  onClose
}: {
  anchor: HTMLElement
  task: OrgTask
  onClose: () => void
}): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    boxRef.current?.focus()
  }, [])
  const pick = (p: string | undefined): void => {
    onClose()
    if ((task.priority ?? null) === (p ?? null)) return
    // `null` 而不是 undefined:主进程用 `'priority' in o` 判断这次补丁有没有碰这个字段,
    // undefined 会被 JSON 序列化整个丢掉 —— 于是"清除"变成"什么都没发生"(同 scheduled 那条)。
    editTask(task, { priority: p ?? null })
  }
  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tv-pop--prio" onClose={onClose}>
      <div
        ref={boxRef}
        className="tv-prios"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === ' ') {
            e.preventDefault()
            pick(undefined)
            return
          }
          const p = e.key.toUpperCase()
          if (!(PRIORITIES as readonly string[]).includes(p)) return
          e.preventDefault()
          pick(p)
        }}
      >
        {PRIORITIES.map((p) => (
          <button
            key={p}
            type="button"
            className={`tv-prio-pick tv-prio--${p.toLowerCase()}${task.priority === p ? ' is-on' : ''}`}
            onClick={() => pick(p)}
          >
            <span className="tv-pop__key" aria-hidden="true">{p.toLowerCase()}</span>#{p}
          </button>
        ))}
        <button
          type="button"
          className={`tv-prio-pick tv-prio--none${task.priority ? '' : ' is-on'}`}
          title="不标优先级 —— 排序上等同 B,行上不画 cookie(空格)"
          onClick={() => pick(undefined)}
        >
          <span className="tv-pop__key" aria-hidden="true">␣</span>清除
        </button>
      </div>
    </AnchoredPopover>
  )
}

/**
 * `⇧D` 的删除确认(2026-09-30 前是裸的 `d`,腾出来给了天/周视图切换,见 emacs/bare-keys.ts
 * 的 tasks 表)—— 取代原先"按两次上膛,横幅提示"那套(2026-09-29)。横幅是一条占位的
 * `<div>`,会把清单挤下去一截,而且"上膛"靠的是同一物理按键的第二次 keydown,被系统的
 * 自动重复(长按触发的连续 keydown)一绕就穿:第一下开膛、紧跟着的重复事件立刻满足"再按
 * 一次"的条件,一次按键就把待办删没了还看不到任何提示。
 *
 * 形状照 `TaskStatePopover`/`TaskPriorityPopover`(容器 `tabIndex={-1}` + 开局落焦点 +
 * 在容器上接键),只是这次真正危险的是**确认**而不是选项,所以配色走 `--err`(危险色,
 * 见 styles.css 那条「`--err` 是文字/边框,`--danger` 是纯图标实心底」的判据)。
 *
 * ⚠️ `e.repeat` 必须挡在这儿 —— 就是它把原来那套"按两次"绕穿的。现在即使某次 `d` 被系统
 *    当成长按触发了自动重复,重复事件到这儿会被原样吞掉,不会被当成一次独立的确认。
 * ⚠️ `Esc` **不在这儿接** —— `AnchoredPopover` 已经把它收进统一取消链(`CANCEL_LEVEL.OVERLAY`),
 *    同 `TaskStatePopover`。这儿只需要认 `d`/`y`(确认)和 `n`(取消)。
 */
function TaskDeleteConfirm({
  anchor,
  task,
  onDeleted,
  onClose
}: {
  anchor: HTMLElement
  task: OrgTask
  /** 真的删掉之前触发一次 —— 只在**确认**那条路上跑,取消/Esc/点外部都不该碰选中态。 */
  onDeleted: () => void
  onClose: () => void
}): React.JSX.Element {
  return (
    <ConfirmPop
      anchor={anchor}
      hotkey="d"
      yes="删除"
      no="取消"
      onYes={() => {
        onDeleted()
        trashTask(task)
      }}
      onClose={onClose}
    >
      移入回收站「{task.title}」——
      {isMirrorTask(task)
        ? `${task.mirror?.ownerName ? `${task.mirror.ownerName}上` : '源头'}这条${mirrorNoun(task)}还在的话,下一次同步会把它建回来;回收站里也能找回`
        : '可以在回收站里恢复'}
    </ConfirmPop>
  )
}

/** ⇧→ 连着按算「还在挪同一条」的间隔。 */
const SHIFT_CHAIN_MS = 1500

/** 贴着光标那一行问一句「真的?」—— `⇧D` 删除和 `X` 取消计时共用(接键的讲究见上面那段)。 */
function ConfirmPop({
  anchor,
  hotkey,
  yes,
  no,
  onYes,
  onClose,
  children
}: {
  anchor: HTMLElement
  /** 开它的那一记(小写)。再按一次等于 y。 */
  hotkey: string
  yes: string
  no: string
  onYes: () => void
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    boxRef.current?.focus()
  }, [])
  const confirm = (): void => {
    onClose()
    onYes()
  }
  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tv-pop--danger" onClose={onClose}>
      <div
        ref={boxRef}
        className="tv-danger"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.repeat) return
          // 大小写都认:⇧D 开出这个弹层之后手多半还按着 ⇧,再按一次落下来的是 'D' 不是
          // 'd'。副作用是 ⇧Y/⇧N 也会被认,是想要的,不是将就。
          const k = e.key.toLowerCase()
          if (k === hotkey || k === 'y') {
            e.preventDefault()
            confirm()
          } else if (k === 'n') {
            e.preventDefault()
            onClose()
          }
        }}
      >
        <div className="tv-danger__msg">{children}</div>
        <div className="tv-danger__row">
          {/* 键位徽标在前、说明在后 —— 同 t/, 两个弹层共用 `.tv-pop__key`,2026-09-29 定稿。
              标 y/n(不是 d/esc):`d` 是打开这个弹层的键,弹层里再画一遍容易让人以为
              "按 d 才能删"而漏了 y;Esc 已经由 AnchoredPopover 收进三个弹层共用的统一
              取消链,不需要在按钮上单独标出来。`d` 依然是可用的等价键(见下面
              onKeyDown),只是不再是徽标画的那个。 */}
          <button type="button" className="tv-danger__ok" title={`y / ${hotkey}`} onClick={confirm}>
            <span className="tv-pop__key" aria-hidden="true">y</span>{yes}
          </button>
          <button type="button" className="tv-danger__no" title="n" onClick={onClose}>
            <span className="tv-pop__key" aria-hidden="true">n</span>{no}
          </button>
        </div>
      </div>
    </AnchoredPopover>
  )
}

/**
 * 回收站里"彻底删除"/"清空"这类**不可逆**操作的按钮 —— 点一下上膛(按钮文案换成确认态),
 * 再点一下才真的调用 `onConfirm`。形状照 `task-detail.tsx` 的 `armDelete`/`confirmDel`
 * (那套已经在软删除按钮上验证过),3 秒没等到第二下就自动回弹 —— 这儿删的是已经在回收站
 * 里的东西,不再有"备注不可再生"那道"不自动回弹"的顾虑。
 */
function ArmedAction({
  label,
  confirmLabel,
  className,
  onConfirm
}: {
  label: string
  confirmLabel: string
  className: string
  onConfirm: () => void
}): React.JSX.Element {
  const [armed, setArmed] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  if (armed) {
    return (
      <button
        type="button"
        className={`${className} is-confirm`}
        onClick={() => {
          if (timer.current) clearTimeout(timer.current)
          setArmed(false)
          onConfirm()
        }}
      >
        {confirmLabel}
      </button>
    )
  }
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        setArmed(true)
        timer.current = setTimeout(() => setArmed(false), 3000)
      }}
    >
      {label}
    </button>
  )
}

/**
 * **行锚定浮层(`s`/`t`/`,`/`d`)关掉之后把焦点还回去** —— when/state/prio/del 四份
 * 本该同构的收尾,之前各自内联写在 `onClose` 里,结果都在同一个时序坑上翻车:
 * `onClose` 是**同步**地在触发关闭的那次事件里(浮层自己的 keydown / 点按钮 / Esc 的
 * 取消链)当场调用的,这时候浮层**还没真的从 DOM 上卸载**——`returnFocusTo` 的"焦点已经
 * 落到 body 了吗"和 `focusHomeless` 的"无主了吗"两道闸,量到的都还是"焦点如假包换地在
 * 浮层盒子上",两道闸如实地判"不是我的",安静地什么都不做。而 `.tv-body` 的 `onBlur`
 * 在浮层挂载的那一刻(焦点送进 portal 到 body 外的盒子)已经把 `hadFocus` 销了账,连
 * 守门人 `useLayoutEffect` 也指望不上——这条路唯一活着的收尾就是这个 onClose 内联判断,
 * 而它恰好是被时序坑死的那个。`pop`(jump/filter/trash)那个 effect 早就踩过这同一个坑
 * 并绕开了(见它自己的那段注释):把回焦这一步挪进**按状态触发的 `useEffect`**里,
 * 让它在浮层真正卸载、原生焦点已经落回 body 之后才跑——这时 `returnFocusTo` 量到的
 * `now === document.body`,第一道闸就能直接过。这个 hook 就是把 `pop` 那份验证过的
 * 时序抽出来,四处共用,而不是把同一个易错的坑再抄三遍。
 */
function useReturnFocusOnClose(anchor: HTMLElement | null, parkFocus: () => void): void {
  const backRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (anchor) {
      backRef.current = anchor
      return
    }
    const back = backRef.current
    backRef.current = null
    if (!back) return
    if (!returnFocusTo(back, null) && focusHomeless()) parkFocus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor])
}

export interface TasksPaneProps {
  active: boolean
  snapshot: TasksSnapshot
  running: { entry: { id: string; taskId: string; start: string }; task: OrgTask } | null
  /**
   * 「把这一条摆到眼前」—— 点了到点/截止提醒那张系统横幅时,App 把待办 id 送进来
   * (通知去处见 shared/nav.ts)。
   *
   * `nonce` 每次点击都换:光看 id 的话,你从这条待办翻走之后再点同一张横幅就没反应了。
   */
  focus?: { id: string; nonce: number } | null
  /** `⌥M a j` 每按一次 +1(0 = 还没按过)。只有排期看板用它:光标落到今天那列。 */
  jump?: number
  /**
   * 「开一张空白待办」—— 通知中心小组件那个 `+` 打来的(`selena://task/new`,
   * 链路见 main/selena-url.ts)。没有载荷,`nonce` 的作用同 `focus`:面板本来就开着时,
   * 值不变的话下面那个 effect 不会再跑一次,连按两下 `+` 就只会建出一张。
   */
  create?: { nonce: number } | null
  /**
   * 「记待办」—— 全局 `⌥M a a`(2026-12-18)打来的:弹出录入框。`nonce` 同上。
   * `transient` = 叫出来之前待办层是关着的:记完 / Esc 收起录入框时,经 `onCaptureDone` 让 App
   * 把待办层一起收回(org-capture 的手感,用户定的)。撤销条交给 App 画 —— 层收回去就看不见了。
   * 「加入并 AI 排期」那一下例外:人要看排期草案,层留着。
   */
  capture?: { nonce: number; transient: boolean } | null
  /**
   * 「只露录入框」(2026-12-22):App 把清单整块藏了,屏幕上只剩录入框浮在原来那页上(CSS 在
   * `.tasks-stage.is-capture`)。真→假且层还开着 = 被摊开成整层了(标题栏按钮 / `⌥M a j` /
   * AI 排期):这次录入从此不算临时的,记完不再收层。
   */
  captureOnly?: boolean
  /** 临时叫出来的这次录入收尾了:App 把待办层收回(焦点由层的 floater 还回原处)。 */
  onCaptureDone?: () => void
  /** 「加入并 AI 排期」:让 App 从只露录入框摊开成整层(要看排期草案)。 */
  onCaptureExpand?: () => void
  /** 待办层已收回时的撤销条 / 回执,画在 App 那层(层里的那条看不见)。 */
  onAppToast?: (toast: { text: string; undo?: () => void }) => void
}

// 2026-09-19:`presetTags` 这个 prop 拿掉了。它唯一的去处是详情里那排「+词」,而那排现在走
// 待办自己的词表(`suggestTags(snapshot.tasks)`,见 task-detail.tsx 的 `vocab`)——
// 会话那张表跟这个面板没关系了,留着只会让人以为待办也吃它。
/** 取消计时那句里的「已经计了 1h20m」。走钟在这儿,不在面板上(理由见 task-clock.tsx)。 */
function ClockedSoFar({ start }: { start: string }): React.ReactNode {
  return fmtMinutes(Math.floor(useTaskElapsedSec(start) / 60))
}

function TasksPane({
  active,
  snapshot,
  running,
  focus,
  jump = 0,
  create,
  capture,
  captureOnly = false,
  onCaptureDone,
  onCaptureExpand,
  onAppToast
}: TasksPaneProps) {
  // 粒度记住,**偏移量不记** —— 重开应用落在"三天前"那一屏,是最容易读成"我的待办没了"的开局。
  const [gran, setGran] = useState<Gran>(() => {
    const v = localStorage.getItem(LS_GRAN)
    return v === 'week' || v === 'all' ? v : 'day'
  })
  const [off, setOff] = useState(0)
  const [filter, setFilter] = useState<TaskFilter>(() => {
    try {
      return coerceFilter(JSON.parse(localStorage.getItem(LS_FILTER) ?? '{}'))
    } catch {
      return EMPTY_FILTER
    }
  })
  const [pop, setPop] = useState<'filter' | 'jump' | 'trash' | null>(null)
  /**
   * 浮层收起时,焦点还给谁 —— 叫它出来的那个东西(键盘:光标那一行;鼠标:被点的那颗按钮)。
   *
   * ⚠️ **两条路都要记**(2026-09-24 改)。原先只记键盘那条,于是鼠标点开月历、选完一天之后
   *    焦点掉在 body 上 —— 层栈塌成 global,和键盘那条一模一样的毛病,只是鼠标用户不容易
   *    察觉(下一步多半又是用鼠标)。
   */
  const popBack = useRef<HTMLElement | null>(null)
  /**
   * 打开那一下要不要把焦点**送进浮层里**。只有键盘开的才要:鼠标点开时焦点本来就在被点的
   * 那颗按钮上,再搬一次只会让人莫名其妙。和 `popBack` 分开两个 ref 正是因为这一条 ——
   * "还给谁"两条路都要,"送不送进去"只有键盘要。
   */
  const popKeyed = useRef(false)
  /**
   * `d` 弹出来的删除确认弹层:删哪一条 + 锚在哪儿 —— 形状同 `whenFor`/`stateFor`/`prioFor`
   * (2026-09-29 取代原先"按两次上膛"的 `delArm`,见 `TaskDeleteConfirm` 的注释)。
   */
  const [delFor, setDelFor] = useState<{ id: string; anchor: HTMLElement } | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // 排期看板上的「完整详情」侧栏开着没有(浮卡里点「完整详情 ↗」打开)。开着的时候选中走侧栏、不弹浮卡;
  // 选中一清空(× / Esc / 再点同一张)就收起,下次点卡回到浮卡 —— 浮卡是默认的快看,侧栏是要看备注时才拉开。
  const [boardSide, setBoardSide] = useState(false)
  useEffect(() => {
    if (!selectedId) setBoardSide(false)
  }, [selectedId])
  // 「刚刚手动新建的那一条」。只有它的详情面板开局是空标题 + 光标在里面 —— 后来再点开同一条,
  // 就是在看一条已有的待办了,标题该照实显示。所以选中态一变就把这枚标记清掉。
  const [freshId, setFreshId] = useState<string | null>(null)
  /** `:` 要改标签:详情摊开后光标直接进「加标签」那个框。每按一次换一个数。 */
  const [focusTags, setFocusTags] = useState(0)
  /** `z` / ⌃C ⌃Z 要写备注:同上,光标落在备注末尾。 */
  const [focusNotes, setFocusNotes] = useState(0)
  const select = (id: string | null): void => {
    setFreshId(null)
    setSelectedId(id)
  }
  /**
   * 多选(⌘/⌃ 点行)。目前它唯一的出口是底栏上外部集成给的那几颗(「排进……」),所以没装集成时
   * ⌘ 点照旧只是打开详情,不进多选 —— 勾上了却什么都做不了,比不让勾更糟。
   * Esc 清空。档位和详情同为 SUBPANEL + region 'tasks':必须比待办面板自己(App.tsx 的 PANEL=30)
   * 内,否则 Esc 先把整块面板关了、多选还挂着(最初写成 MODE=15 就是这么坏的,e2e integrations-probe
   * 的 I7 抓到)。同档后登记的先试 —— 多选总在详情之后才出现,所以顺序是:多选 → 详情 → 面板。
   */
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set())
  const bulkActions = useIntegBulkActions()
  const togglePick = (id: string): void =>
    setPicked((p) => {
      const n = new Set(p)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  useCancelable(
    CANCEL_LEVEL.SUBPANEL,
    () => {
      if (picked.size === 0) return false
      setPicked(new Set())
      return true
    },
    picked.size > 0,
    'tasks'
  )
  // 浮卡的 onClose 进了它自己的 effect 依赖(点外面关的那条监听),给个稳定引用免得每次渲染重挂。
  const closeQuick = useCallback(() => {
    setFreshId(null)
    setSelectedId(null)
  }, [])
  /**
   * `s` / ⌃C ⌃D 弹出来的那个日期弹层:改哪一条的哪个日子 + 锚在哪儿。`back` = 收起后焦点还给谁
   * (不给就是还给锚点:清单上锚点就是光标那一行;从详情里叫出来的锚在「截止」那行上,光标在别处)。
   *
   * ⚠️ 存的是 **id 而不是 task 对象** —— 弹层开着的时候那条待办会被改(它自己在改),
   *    存快照的话面板底下那句「07-31 16:30 · 明天」会停在你按 s 那一刻的值。
   * ⚠️ anchor 存的是 DOM 元素。它可能在弹层开着时被重画掉(勾掉别的行会重排),
   *    但 `document.contains` 那道判断留给关闭时机 —— 弹层自己只在挂载时量一次位置,
   *    锚点没了也就是不再跟着动,不会炸。
   */
  const [whenFor, setWhenFor] = useState<{ id: string; field: WhenField; anchor: HTMLElement; back?: HTMLElement } | null>(null)
  /** `t` 的状态快选弹层锚在哪一行上 —— 形状和 `whenFor` 一样,理由同上面那条注释。 */
  const [stateFor, setStateFor] = useState<{ id: string; anchor: HTMLElement } | null>(null)
  /** `,` 的优先级快选弹层。同上,第三个同形状的 —— 它们共用 `parkFocus` 那条收尾规则。 */
  const [prioFor, setPrioFor] = useState<{ id: string; anchor: HTMLElement } | null>(null)
  /** `e` 的预估快选弹层。同 prioFor 的形状。 */
  const [effFor, setEffFor] = useState<{ id: string; anchor: HTMLElement } | null>(null)
  /** `X` 的「不要这段计时了」确认锚在哪。只存锚点:取消的永远是正在走的那只钟。 */
  const [dropClock, setDropClock] = useState<HTMLElement | null>(null)
  // 问着的时候钟在别处停了:这一问就作废,不然下次一开始计时它自己又冒出来。
  useEffect(() => {
    if (!running) setDropClock(null)
  }, [running])
  // ── 排期(2026-11-09)────────────────────────────────────────────────────
  // 「排期」看板是和日/周/全部并列的第四格,但它**不是一种 Gran**(时间窗/柱图/统计那一整套都
  // 不适用),所以单开一个 mode,v 轮到「全部」之后再进它。记住,同粒度。
  const [mode, setModeRaw] = useState<'list' | 'board'>(() => (localStorage.getItem(LS_MODE) === 'board' ? 'board' : 'list'))
  const setMode = (m: 'list' | 'board'): void => {
    setModeRaw(m)
    localStorage.setItem(LS_MODE, m)
  }
  const board = mode === 'board'
  const [boardOff, setBoardOff] = useState(0)
  const [boardN, setBoardNRaw] = useState<1 | 2>(() => (localStorage.getItem(LS_BOARD_WEEKS) === '2' ? 2 : 1))
  const setBoardN = (n: 1 | 2): void => {
    setBoardNRaw(n)
    localStorage.setItem(LS_BOARD_WEEKS, String(n))
  }
  // 看板默认只摆还要做的;开了这个,排在那天、已经做完的也在列底出一张(置灰,不吃容量,拖不动)。记住,同周数。
  const [boardDone, setBoardDoneRaw] = useState(() => localStorage.getItem(LS_BOARD_DONE) === '1')
  const setBoardDone = (on: boolean): void => {
    setBoardDoneRaw(on)
    localStorage.setItem(LS_BOARD_DONE, on ? '1' : '0')
  }
  // 周末展开成两整列还是一条窄的(看板周末条上的「周末 ›」/ 周六列头的 ‹)。记住,同周数。
  const [boardWkend, setBoardWkendRaw] = useState(() => localStorage.getItem(LS_BOARD_WKEND) === '1')
  const setBoardWkend = (on: boolean): void => {
    setBoardWkendRaw(on)
    localStorage.setItem(LS_BOARD_WKEND, on ? '1' : '0')
  }
  const [draft, setDraft] = useState<BoardDraft | null>(null)
  const [planOpen, setPlanOpen] = useState(false)
  // 用 state 不用 ref:⌘⇧⏎ 把「切看板」和「开弹层」放在同一次渲染里,那一刻 ref 还是空的、之后又没人触发重画,
  // 弹层就一直不出来(2026-12-29)。按钮挂上来会 set 一次,自然再画一遍。
  const [planBtn, setPlanBtn] = useState<HTMLButtonElement | null>(null)
  const [fabOpen, setFabOpen] = useState(false)
  const [toast, setToast] = useState<{ text: string; undo?: () => void; n: number } | null>(null)
  // 带「撤销」的提示条同时进 ⌃/ 那条栈(task-undo.ts):提示条 8 秒就走,想起来要撤往往在那之后。
  const showToast = (t: { text: string; undo?: UndoRun }): void =>
    setToast({ text: t.text, ...(t.undo ? { undo: pushTaskUndo(t.text, t.undo) } : {}), n: Date.now() })
  // 面板收起就清空(连同卸载)。
  useEffect(() => clearTaskUndo, [active])
  const schedPrefs = useSchedPrefs()
  /** 看板列头右键菜单(人手标这天休息 / 上班):哪一天、锚在哪。 */
  const [dayMenu, setDayMenu] = useState<{ day: number; el: HTMLElement } | null>(null)
  // 法定节假日表换了(首次拿到 / 联网刷新 / 人手标了一天)→ 整个面板重画:逾期、跨天、看板列都跟着变。
  useWorkcal()
  const projectGuesses = useProjectGuesses()
  /**
   * 清单右边那一列(2026-11-11 改版,方案 A):`time` = 时间栏,`detail` = 选中那条的详情。
   * 选中一条就翻到详情;详情收起(Esc / ✕)就回到时间栏。`R` 把整列收起/展开(记住)——
   * 收着时选中一条照样摊开详情,只是不再有时间栏可回。
   */
  const [sideTab, setSideTab] = useState<'time' | 'detail'>('time')
  /** 时间栏上点了一块钟、清单里又找不到那一条时,贴着那块钟弹的精简浮卡(见 focusTaskRow)。 */
  const [peek, setPeek] = useState<{ id: string; anchor: HTMLElement } | null>(null)
  const closePeek = useCallback(() => setPeek(null), [])
  const peekAnchor = useMemo(
    () => (peek ? { el: () => (peek.anchor.isConnected ? peek.anchor : null), bounds: '.tc' } : undefined),
    [peek]
  )
  // Esc 先收这张浮卡(OVERLAY 比详情的 SUBPANEL 内)。
  useCancelable(
    CANCEL_LEVEL.OVERLAY,
    () => {
      if (!peek) return false
      setPeek(null)
      return true
    },
    !!peek
  )
  const [timeHidden, setTimeHiddenRaw] = useState(() => localStorage.getItem(LS_TIME_HIDDEN) === '1')
  const setTimeHidden = (v: boolean): void => {
    setTimeHiddenRaw(v)
    localStorage.setItem(LS_TIME_HIDDEN, v ? '1' : '0')
  }
  /** 时间栏看的是哪一天。清单在「日」粒度时跟着清单翻(下面那个 effect);别的粒度它自己翻。 */
  const [tcDay, setTcDay] = useState(() => localDayOf(Date.now()))
  // 换去看板 / 时间栏翻天 / 右边翻到详情:那块钟不在了,浮卡跟着收(不然藏着的浮卡回来时贴错地方)。
  useEffect(() => setPeek(null), [mode, tcDay, sideTab])
  /** 清单行 ↔ 轴上的钟互相点亮:鼠标停在哪件待办上。 */
  const [linkTid, setLinkTid] = useState<string | null>(null)
  /** 正在从时间栏拖过来的那一段(dragover 里读不到 dataTransfer 的内容,只能靠这个知道是几分钟)。 */
  const dragSlot = useRef<{ day: string; slot: ReconcileSlot; group?: ReconcileSlot[] } | null>(null)
  /** 拖着经过的那一行 —— 直接打 DOM 属性(`data-drop`),不进 React:dragover 一秒几十次。 */
  const dropRow = useRef<HTMLElement | null>(null)
  // 选中一条 → 翻到详情;清空选中 → 回时间栏。
  useEffect(() => {
    setSideTab(selectedId ? 'detail' : 'time')
  }, [selectedId])
  const [doneOpen, setDoneOpen] = useState(false)
  const filterBtn = useRef<HTMLButtonElement | null>(null)
  const jumpBtn = useRef<HTMLButtonElement | null>(null)
  const trashBtn = useRef<HTMLButtonElement | null>(null)
  /** head 中央那个搜标题的框 —— `/`(find-in-panel)跳进去、Esc 从这儿退回清单,都得先拿到它。 */
  const qInput = useRef<HTMLInputElement | null>(null)
  // 清单那个容器。以前这些逻辑写在内联 onKeyDown 里、靠 `e.currentTarget` 拿到它;
  // 换成表驱动之后动作实现是**普通函数**(不带事件),所以得有个 ref。
  const bodyRef = useRef<HTMLDivElement | null>(null)

  // ── 清单的行导航 ──────────────────────────────────────────────────────────
  //
  // 这几个函数就是原先那段内联 onKeyDown 的正文,一行逻辑都没改,只是从"事件处理器里的
  // 一段 if"变成了"有名字的动作"。名字是它们能被 `?` 面板列出来、被 `⌥M h m` 查到的
  // 全部原因 —— 散在 onKeyDown 里的那些,除了读代码没有第二种办法知道它们存在。
  //
  // 只取清单那一列(`.tv-stream` 下面)—— 详情栏 `.tv-detail` 也在这个容器里,
  // 但它不是清单的一部分。
  //
  // 排期看板上「行」就是卡片,DOM 序正好是「待排池 → 一列一列、列内从上到下」,所以 n 到了列底
  // 自然接下一列。跨天那件事的续段没有 `data-bid`,不算一站(同一件事不该走好几遍)。
  const cardRows = (): HTMLElement[] => [
    ...(bodyRef.current?.querySelectorAll<HTMLElement>(
      board ? '.tp-board [data-zone] .tp-card[data-bid]' : '.tv-stream .tv-card'
    ) ?? [])
  ]
  const focusCard = (to: number, rows: HTMLElement[]): void => {
    rows[to].focus()
    rows[to].scrollIntoView({ block: 'nearest' })
  }
  /** 光标**走**到某一行(n / p / g / 翻屏)。看板上浮卡开着时跟着换成那一条,同看板自己的 ← →。 */
  const walkTo = (to: number, rows: HTMLElement[]): void => {
    focusCard(to, rows)
    const id = rows[to].dataset.tid
    if (board && selectedId && id && id !== selectedId) select(id)
  }
  /** 看板:今天那列第一张;今天是空的就今天往后第一张;往后都没有就整块的第一张。 */
  const focusToday = (): void => {
    const rows = cardRows()
    if (rows.length === 0) return bodyRef.current?.focus()
    const today = dayStart(Date.now())
    const at = rows.findIndex((r) => Number(r.closest<HTMLElement>('[data-zone]')?.dataset.zone) >= today)
    focusCard(Math.max(0, at), rows)
  }
  /**
   * ── 焦点守门人 ────────────────────────────────────────────────────────────
   *
   * **光标那一行被拆掉时,把焦点接住。**
   *
   * 这块清单是会**整批换人**的:f/b 翻一天、v 换粒度、c 勾掉一条让它飞进「已完成」(默认
   * 折叠着 = 那张卡直接不见了)、d 删掉一条、秘书在别处改了什么推回来一份新快照。焦点所在
   * 的那个 DOM 节点一旦卸载,焦点就掉到 `body` 上 —— 而层栈是**顺着 activeElement 往上找**
   * `data-focus-region` 算的(ui-shared 的 focusRegion 那段注释),掉到 body 就塌成
   * `['global']`。表现是「按了 b 之后整块面板不认键盘了」,还得用鼠标点回来
   * (用户 2026-09-24 报的;`c` 那条在这一批键之前就有,同一个洞)。
   *
   * ⚠️ **接住的落点分两档**:还有行就落在原来那个位置的行上(翻到别的一天时那一格的第几行,
   *    比"永远第一行"更接近人的预期);一行都没有(空的一天)就停在 `.tv-body` 自己身上 ——
   *    它带 `tabIndex={-1}` 且是 `data-focus-region` 的锚点,停在那儿层还在,f/b/. 照旧能按。
   * ⚠️ **只在焦点原本就在这块面板里时**才接(`hadFocus`)。不判这一条的话,你在对话框里打字
   *    而待办正好收到一份新快照,光标会被抢到待办里去 —— 比失焦更坏。
   * ⚠️ 停在容器上**不算失焦**,不去"顺手挪到第一行":那正是 `⌥M a j` 跳进来时的落点
   *    (focusRegion 聚焦的就是容器),再挪一次等于跟那条契约打架。
   */
  const hadFocus = useRef(false)
  /** 焦点最后落在第几行上 —— 接住时按它复位(行没了就取最后一行)。 */
  const lastRow = useRef(0)
  /**
   * 焦点最后是在**详情栏**里,还是在清单里。
   *
   * 分这一档是因为详情栏里有一整类「点一下就把自己点没」的按钮:标签那枚 ×、自动标签的
   * 「收下」/「否掉」、`+预设词`、清除重复 —— 它们的出现条件就是它们自己要改的那个状态,
   * 点完当场从 DOM 上摘掉,焦点掉 body。守门人接是对的,但**不能接到清单里去**:人正在
   * 详情里改标签,光标突然跳到某一行上、还跟着 `scrollIntoView` 滚一下,比失焦更烦。
   */
  const lastInDetail = useRef(false)
  /** 同上,时间栏那一份:停在第几段上;`inTime` = 人还在那一列(连同它贴着块弹的浮层)里。 */
  const lastSlot = useRef(-1)
  const lastInTime = useRef(false)
  /** 焦点最后停在哪一条待办上。 */
  const lastTid = useRef<string | undefined>(undefined)
  /**
   * ⇧← / ⇧→ / ⌃/ 改完之后光标要跟着的那一条。改了日期它会换列、换段、甚至离开这一屏 —— 守门人只会
   * 接到「原来那个位置」上的别人,而 ⇧→ 是要连着按的,第二下就挪错了人。`as` = 刚写下去的样子:
   * 按得快时新快照还没回来,下一下要从它接着算。按了别的键、光标去了别处就作废(tv-body 的
   * onKeyDownCapture / onFocus)。`as` 还过一会儿就过期(SHIFT_CHAIN_MS):那一条已经不在这一屏、
   * 光标停在别人身上时,隔了一会儿再按的 ⇧→ 说的是眼前这一条。
   */
  const follow = useRef<{ id: string; as?: OrgTask; at: number } | null>(null)
  /**
   * 外面点名要看的那一条(标题栏计时药丸 / 到点提醒横幅 → `focus` prop)—— 光标要落到**它**那一行上。
   *
   * ⚠️ 只 `setSelectedId` 不够(2026-11-10 用户报的):详情摊开的是 A,打开面板那一下
   *    `parkFocus` 却按 `lastRow` 把光标落回上次停的第 N 行 B,于是焦点那圈实线框在 B 上、
   *    A 只有一层 11% 的选中洗色 —— 看着就是「选中的不是它」。
   * ⚠️ 不能在 focus effect 里当场找行:它同一拍才 `setOff(0)`,新时间窗的行要下一次提交才挂出来;
   *    面板首开时还是懒加载的。所以记一笔,交给 `parkFocus` 和下面那个 layout effect 去兑现。
   */
  const wantRow = useRef<string | null>(null)
  const [, bumpWant] = useState(0)
  /**
   * **把焦点放回这块面板该在的地方** —— 上面那两档("有行落回原位 / 没行停容器")的实现,
   * 抽出来是因为它有**三个**调用点,而三处必须是同一条规则:
   *  ① 守门人(下面那个 layout effect)—— 光标那一行被拆了;
   *  ② 浮层收起时**原来那一行已经不在了**(`returnFocusTo` 还不回去,见那个 effect);
   *  ③ `s` / `t` 那两个锚在行上的弹层关掉时,锚点已经被重排掉。
   * 各写一份的话,三处迟早在"没有行的时候落在哪儿"上漂开 —— 而那正是最难发现的一档
   * (平时清单都不空)。
   */
  const parkFocus = (): void => {
    const rows = cardRows()
    if (wantRow.current) {
      const at = rows.findIndex((r) => r.dataset.tid === wantRow.current)
      if (at >= 0) {
        wantRow.current = null
        focusCard(at, rows)
        return
      }
    }
    if (lastInTime.current && parkInTime()) return
    // 从详情里掉的、而详情还开着 = 人还在那儿干活,停在容器上就够了(层还在、不滚动、
    // 不换"光标那一行")。详情已经关掉的那种(× 收起 / 确认删除)不算,那时回清单才对。
    const stayPut = lastInDetail.current && !!bodyRef.current?.querySelector('.tv-detail')
    if (rows.length === 0 || stayPut) bodyRef.current?.focus()
    else focusCard(Math.min(lastRow.current, rows.length - 1), rows)
  }
  // `focusHomeless`(parkFocus 的准入条件)搬去了 focus-return.ts —— 会话列表那边的行内态
  // 要用同一条判据(2026-09-25),两处各写一遍就是下一个"只在其中一处成立"的坑。

  // s / t /, / d 四个行锚定浮层关掉之后的回焦,统一交给 useReturnFocusOnClose(见它定义上
  // 那段注释)—— onClose 里不再内联判断,只管 setXFor(null)。
  useReturnFocusOnClose(whenFor?.back ?? whenFor?.anchor ?? null, parkFocus)
  useReturnFocusOnClose(stateFor?.anchor ?? null, parkFocus)
  useReturnFocusOnClose(prioFor?.anchor ?? null, parkFocus)
  useReturnFocusOnClose(delFor?.anchor ?? null, parkFocus)
  useReturnFocusOnClose(effFor?.anchor ?? null, parkFocus)
  useReturnFocusOnClose(dropClock, parkFocus)

  /** 键盘叫出一个浮层:记下从哪儿来的 + 标记「要把焦点送进去」(见 popBack / popKeyed)。 */
  const openPopByKey = (kind: 'filter' | 'jump' | 'trash'): void => {
    popBack.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    popKeyed.current = true
    setPop(kind)
  }
  /**
   * 鼠标点开一个浮层:只记来处,**不**把焦点送进去。
   *
   * 记来处是为了收起那一刻有个落点 —— 鼠标点月历挑一天同样会把叫它出来的那一行(或者那颗
   * 按钮所在的时间窗)换掉,焦点一样会掉到 body 上、层栈一样塌成 global。差别只是鼠标用户
   * 下一步多半还用鼠标,不容易察觉。
   */
  const openPopByClick = (kind: 'filter' | 'jump' | 'trash'): void => {
    popBack.current = kind === 'jump' ? jumpBtn.current : kind === 'trash' ? trashBtn.current : filterBtn.current
    popKeyed.current = false
    setPop(kind)
  }
  /**
   * 收起浮层。
   *
   * ⚠️ **必须把 `popBack` 一起抹掉**:这条路(再按一次那记键 / 再点一次那颗按钮)的焦点
   *    此刻就在"要还回去的那个东西"上或者浮层里,`returnFocusTo` 的第二条闸会判成
   *    「焦点已经落在别的实体元素上,别抢」而返回 false —— 那时若再兜底 parkFocus(),
   *    就成了"我只是把筛选浮层关掉,光标却被拽进清单里"。
   */
  const closePop = (): void => {
    popBack.current = null
    setPop(null)
  }
  // 清单 ⇄ 看板:行全换了,第几行说明不了什么。切到看板落在今天那列,切回清单从头。
  useLayoutEffect(() => {
    lastRow.current = 0
    if (board && active && hadFocus.current && focusHomeless()) focusToday()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [board])
  useLayoutEffect(() => {
    if (!active || !hadFocus.current) return
    // 还在某个实体元素上(包括浮层里、详情里)= 没掉,别抢。
    if (!focusHomeless()) return
    // 守门人挪的不算「光标去了别处」:要跟的那一条接着跟。
    const f = follow.current
    parkFocus()
    follow.current = f
  })
  // 改过的那一条还在这一屏里:光标跟着它(见 follow)。
  useLayoutEffect(() => {
    const id = follow.current?.id
    if (!id || !active || !hadFocus.current) return
    const rows = cardRows()
    const at = rows.findIndex((r) => r.dataset.tid === id)
    if (at >= 0 && rows[at] !== document.activeElement) focusCard(at, rows)
  })

  /** 光标在时间栏里时,走的是轴上的段(DOM 序就是时间先后),不是清单。 */
  const timeCol = (): HTMLElement | null => document.activeElement?.closest<HTMLElement>('.tc') ?? null
  const slotsIn = (tc: Element): HTMLElement[] => [...tc.querySelectorAll<HTMLElement>('.tc-b')]
  /** 光标进时间栏:回上次停的那段,头一回落在离现在最近的一段(还没到的不算)。没有段可落就给 false。 */
  const focusSlot = (): boolean => {
    const tc = bodyRef.current?.querySelector('.tc')
    const rows = tc ? slotsIn(tc) : []
    if (rows.length === 0) return false
    const latest = Math.max(0, rows.findLastIndex((r) => !r.classList.contains('is-plan')))
    focusCard(Math.min(lastSlot.current < 0 ? latest : lastSlot.current, rows.length - 1), rows)
    return true
  }
  /** 正停在哪颗按钮上等时间栏读完(见 parkInTime);光标自己去了别处就不等了。 */
  const timeHold = useRef<HTMLElement | null>(null)
  /**
   * 人在时间栏里、脚下那段没了(翻了一天、或者刚把这一段处理掉)。有段就接到段上;还在读、或者这一天
   * 一段都没有,就停在它顶上翻天那颗按钮上 —— 人仍在这一列,键还归它管,读完了再送进去(onTimePaint)。
   */
  const parkInTime = (): boolean => {
    const tc = bodyRef.current?.querySelector('.tc')
    if (!tc) return false
    if (!tc.querySelector('.tc-state') && focusSlot()) return true
    timeHold.current = tc.querySelector<HTMLElement>('.tc-nav:not([disabled])')
    timeHold.current?.focus()
    return true
  }
  // 换一天,「第几段」就没意义了。
  useEffect(() => {
    lastSlot.current = -1
  }, [tcDay])
  // `o`:时间栏可能还没画出来(收着 / 右边正翻着详情),或者画出来了还在读 —— 等有段了再送光标进去。
  // 等的时候按了别的键就算了(onKeyDownCapture)。
  const wantTime = useRef(false)
  useLayoutEffect(() => {
    const tc = wantTime.current && bodyRef.current?.querySelector('.tc')
    if (!tc || tc.querySelector('.tc-state')) return
    wantTime.current = false
    if (!focusSlot()) message('这一天的时间栏是空的')
  })
  /** 时间栏换了一批段。它自己重画时上面那位守门人不跑,得由它来说一声。 */
  const onTimePaint = (): void => {
    const lost = focusHomeless() || document.activeElement === timeHold.current
    if (active && hadFocus.current && lastInTime.current && lost) wantTime.current = true
    if (wantTime.current) bumpWant((n) => n + 1)
  }
  // 时间栏里 Esc = 换回清单。排在它自己的浮层(OVERLAY)后面、收详情前面。
  const leaveTime = (): boolean => {
    if (!timeCol()) return false
    lastInTime.current = false
    wantTime.current = false
    parkFocus()
    return true
  }

  const moveCard = (nav: Exclude<ListNav, null>, n = 1): void => {
    if (n < 0) return moveCard(nav === 'next' ? 'prev' : 'next', -n) // ⌃U -3 n = 往上三张
    const tc = timeCol()
    const rows = tc ? slotsIn(tc) : cardRows()
    if (rows.length === 0) return message(tc ? '这一天的时间栏是空的' : board ? '看板上没有卡片' : '清单里没有待办')
    const cur = document.activeElement as HTMLElement
    const at = rows.indexOf(cur)
    if (at >= 0) return walkTo(moveActive(at, nav, rows.length, n), rows)
    // 停在看板上一段续段上(点出来的)、或者时间栏的别的按钮上:走到它前面 / 后面那一张。
    if (tc || cur.classList.contains('tp-card')) {
      const after = rows.findIndex((r) => cur.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING)
      const next = after < 0 ? rows.length : after
      return walkTo(Math.min(Math.max(nav === 'next' ? next + n - 1 : next - n, 0), rows.length - 1), rows)
    }
    // 还没落在任何一行上(刚跳进来):从已选中那条起步,没有就按方向取两端;看板往下走是从今天那列起。
    const sel = selectedRow(rows)
    if (sel < 0 && board && nav === 'next') {
      focusToday()
      if (n > 1) moveCard(nav, n - 1)
    } else focusCard(moveRowCursor(-1, sel, nav, rows.length, n), rows)
  }
  const selectedRow = (rows: HTMLElement[]): number =>
    selectedId ? rows.findIndex((r) => r.dataset.tid === selectedId) : -1
  /**
   * ⌃V / ⌃⇧V:翻一屏 —— 挪的是**焦点所在的那张卡**,不是滚动条(2026-09-20 修)。
   *
   * 原先这一记键没人在这儿接,掉到 window 上 `useEmacsPaging` 那道监听里,只 `scrollTop +=
   * 一屏`。焦点那张卡纹丝不动,于是翻下去几屏再按一记 n / ⌃N,`focusCard` 的 scrollIntoView
   * 把视口整个拽回原处 —— 翻页和走行各记着一份"当前在哪儿"。magit / helm / @候选列表是同一
   * 个 bug,同一天一起修的。
   *
   * ⚠️ 按**行的实际位置**算(`pageRowIndex`),不是"一屏几行" —— 待办卡片不等高,带备注的
   *    那种能高出一倍。
   * ⚠️ 焦点还没落在任何一行上(刚 ⌥M j 跳进来)时从**选中**那条起步,同 `moveCard`。
   */
  const pageCard = (dir: 1 | -1): void => {
    const tc = timeCol()
    const all = tc ? slotsIn(tc) : cardRows()
    if (all.length === 0) return moveCard('next') // 一张都没有:那边会说一句
    // 看板:一列是一条自己的竖列,翻屏只在光标那一列里翻(隔壁列的卡和它一样高,混在一起量没有意义)。
    const zone = document.activeElement?.closest('[data-zone]')
    if (board && !zone) return moveCard(dir === 1 ? 'next' : 'prev')
    const rows = zone ? all.filter((r) => zone.contains(r)) : all
    const box = zone ? zone.closest<HTMLElement>('.tp-pool, .tp-days') : tc ?? cardFlip.current
    if (rows.length === 0 || !box) return
    const at = rows.indexOf(document.activeElement as HTMLElement)
    const from = at >= 0 ? at : Math.max(0, selectedRow(rows))
    const tops = rows.map((r) => r.getBoundingClientRect().top)
    const to = pageRowIndex(tops, from, dir, pageSpan(box))
    if (to === at && zone) return message(dir === 1 ? '到这一列的底了' : '到这一列的顶了')
    walkTo(to, rows)
  }
  const edgeCard = (which: 'first' | 'last'): void => {
    const tc = timeCol()
    const rows = tc ? slotsIn(tc) : cardRows()
    if (rows.length === 0) return moveCard('next')
    walkTo(which === 'first' ? 0 : rows.length - 1, rows)
  }
  /**
   * 光标停在**哪一条**待办上。拿不到就是 null —— 三种情况都算:焦点根本不在清单里、
   * 焦点在某个按钮上、以及焦点停在一条**重复预告**行上(那行没有 `data-tid`,见 task-row.tsx)。
   *
   * 三种情况处置相同(在底栏说一句,见 `needRow`),但只有第三种是设计:
   * 预告那一次还没落盘,勾它办掉的其实是别的那次,界面上完全看不出来。
   */
  const focusedTask = (): OrgTask | null => {
    const el = document.activeElement
    const id = el instanceof HTMLElement ? el.dataset.tid : undefined
    return id ? tasks.find((t) => t.id === id) ?? null : null
  }
  /** `+` / `-` 的正文。返回值就是"这一记键接住了没有"(接不住 → 放行,同这一批的其余动作)。 */
  const bumpPriority = (dir: 'up' | 'down', key: string): boolean => {
    const t = focusedTask()
    if (!t) return needRow(key)
    editTask(t, { priority: cyclePriority(t.priority, dir) })
    return true
  }
  /** 光标没停在一条待办上:说一句,那一记键放行。 */
  const needRow = (key = ''): false => pass(NO_ROW, key)
  const nameOf = (t: OrgTask): string => `「${t.title || '(无标题)'}」`
  /** ⇧← / ⇧→:日期挪一天,钟点不动(会占时段的,结束时间一起挪)。能不能挪跟看板拖动同一条规则。 */
  const shiftDate = (days: 1 | -1): boolean => {
    const f = follow.current
    const t = f?.as && Date.now() - f.at < SHIFT_CHAIN_MS ? f.as : focusedTask()
    if (!t) return needRow()
    const no = isMirrorTask(t)
      ? DATE_ELSEWHERE
      : workflow.done.includes(t.state)
        ? '已经做完了,日期不动'
        : t.recurrence
          ? '是重复的,挪一天会牵动整条规则 —— 按 s 改'
          : !t.scheduled
            ? '还没有日期 —— 按 s 排一个'
            : ''
    if (no) {
      message(`${nameOf(t)}${no}`)
      return true
    }
    if (board && (draft?.status === 'ready' || draft?.status === 'thinking')) {
      message('排期草案还没定 —— 先应用或者丢掉它')
      return true
    }
    const move = (iso: string): string => {
      const d = new Date(iso)
      d.setDate(d.getDate() + days)
      return d.toISOString()
    }
    const scheduled = move(t.scheduled as string)
    const patch = { scheduled, ...(t.scheduledEnd ? { scheduledEnd: move(t.scheduledEnd) } : {}) }
    editTask(t, patch)
    follow.current = { id: t.id, as: { ...t, ...patch }, at: Date.now() }
    const ms = Date.parse(scheduled)
    message(`${nameOf(t)}→ ${md(ms)} ${wdName(ms)}`)
    return true
  }
  /** `X` 确认之后:停钟,再把刚停下来的那段删掉。 */
  const cancelClock = async (t: OrgTask): Promise<void> => {
    const entry = await window.api.tasks.clockOut(t.id)
    if (!entry) return message(`${nameOf(t)}已经不在计时了`)
    const r = await window.api.activity.undo({ removeClocks: [entry.id] })
    message(r.ok ? `取消了${nameOf(t)}这段计时,没留记录` : `没取消成:${r.failed[0] ?? '原因不明'}(计时已经停了)`)
  }
  /** ⌃/:撤最近一次改动,光标跟到那一条上。提示条上那颗「撤销」多半说的就是这一步,一起收掉。 */
  const undoLast = (): void => {
    const id = undoLastTask() ?? follow.current?.id ?? lastTid.current
    // 人在清单上才跟 —— 在详情 / 时间栏里撤的话,光标留在原处。
    const here = document.activeElement as HTMLElement
    follow.current = id && (here === bodyRef.current || cardRows().includes(here)) ? { id, at: Date.now() } : null
    setToast((t) => (t?.undo ? null : t))
  }
  /** 进 head 中央那个搜标题的框。看板上没有它。 */
  const findInPanel = (): void => {
    if (!qInput.current) return message('看板上没有搜索框 —— 按 V 切到清单再找')
    qInput.current.focus()
    qInput.current.select()
  }
  /** 右边那一列翻到这一条的详情,光标不动(看板上开的是完整详情,不是浮卡 —— 浮卡会盖住旁边的卡)。 */
  const showDetailOf = (t: OrgTask): void => {
    if (selectedId !== t.id) select(t.id)
    setSideTab('detail')
    if (board) setBoardSide(true)
  }
  /** 摊开这一条,光标落在它备注的末尾接着写。会议的备注也是人写的,照样进得去。 */
  const writeNote = (t: OrgTask): true => {
    setPeek(null)
    showDetailOf(t)
    setFocusNotes(performance.now())
    return true
  }
  /** 清单上那一行、贴着卡的小卡、正摊开的详情 —— 光标在哪儿说的就是哪一条。 */
  const pointed = (): ReturnType<typeof taskAtPoint> => taskAtPoint(tasks, showDetail ? selected : null, bodyRef.current)
  useTaskCommands(active, (id) => {
    const p = pointed()
    if (!p) return NO_ROW
    const t = p.task
    if (id === 'task-open-link') return openTaskLink(t, message)
    if (id === 'task-add-note') return writeNote(t) && null
    if (isMirrorTask(t)) return `${nameOf(t)}${DATE_ELSEWHERE}`
    setWhenFor({ id: t.id, field: 'deadline', anchor: p.anchor, back: p.el })
    // 弹层和 `s` 那个长得一样,改的是哪个日子得说出来。
    message(`${nameOf(t)}的截止时间`)
    return null
  }, () => pointed()?.task.id)
  const NO_TIMECOL = '看板上没有时间栏 —— 按 V 切到清单'
  const ALL_HAS_NO_TURN = '看的是全部,没有前后可翻 —— 按 d 看日、w 看周'
  const keymap = useKeymap('tasks', {
    'next-row': (n) => moveCard('next', n),
    'prev-row': (n) => moveCard('prev', n),
    'first-row': () => edgeCard('first'),
    'last-row': () => edgeCard('last'),
    // q = Esc,先收详情再关面板 —— 顺序在取消链里,这儿不另写一份。
    'quit-panel': () => fireCancel(),
    // ── c / Space / t / s ───────────────────────────────────────────────────
    //
    // 四记都**照抄界面上已有的动作**,不是键盘专属的第二套逻辑:
    // c = TaskRow 的 ✓ 键、Space = TaskRow 的 ▶ 键、s = 详情栏「计划」那一行的弹层、
    // t = 详情栏「状态」那排 chip(只是不用先展开详情就能按 —— 那排 chip 本来就在鼠标
    // 够得到的地方,键盘只是抄近路,不是新发明一个操作)。
    // 键盘能干而鼠标干不了的事,过一阵就没人记得它存在了。
    'toggle-done': (_n, _g, key) => {
      const t = focusedTask()
      if (!t) return needRow(key)
      // 与 task-row.tsx 的 `toggleDone` 逐字同构:已完成 → 打回工作流第一个 active,
      // 否则走 complete(它还管重复规则往后推一格,不能换成 setState)。
      changeState(t, workflow.done.includes(t.state) ? workflow.active[0] ?? 'TODO' : workflow.done[0], workflow)
      return true
    },
    'toggle-clock': (_n, _g, key) => {
      const t = focusedTask()
      if (!t) return needRow(key)
      // 「在跑的是不是它」用的是 `running`(全局只有一条在跑),不是这一行自己的状态 ——
      // 同 TaskRow 的 isRunning 那个入参。按在别的待办上就是切过去,主进程会自动把上一条打卡下班。
      if (running?.task.id === t.id) void window.api.tasks.clockOut(t.id)
      else void window.api.tasks.clockIn(t.id)
      return true
    },
    // I / O / X 说的是「就要开 / 就要停 / 不要这段」,已经是那样了就说一句,不来回切(那是 Space)。
    // O 和 X 管的是**正在走的那只钟**,不看光标在哪(同 org):全局只有一只。
    'clock-in': () => {
      const t = focusedTask()
      if (!t) return needRow()
      if (running?.task.id === t.id) {
        message(`${nameOf(t)}已经在计时了`)
        return true
      }
      const was = running?.task
      void window.api.tasks.clockIn(t.id).then((e) =>
        message(e ? `${was ? `停了${nameOf(was)},` : ''}开始给${nameOf(t)}计时` : `没开成:${nameOf(t)}现在不能计时`)
      )
      return true
    },
    'clock-out': () => {
      if (!running) {
        message(NO_CLOCK)
        return true
      }
      const t = running.task
      void window.api.tasks.clockOut(t.id).then(() => message(`停了${nameOf(t)}的计时`))
      return true
    },
    'clock-cancel': () => {
      const el = document.activeElement
      if (!running) message(NO_CLOCK)
      else if (el instanceof HTMLElement) setDropClock(el)
      return true
    },
    'date-earlier': () => shiftDate(-1),
    'date-later': () => shiftDate(1),
    // 停在行里的按钮上时放行:那一记 ⇥ 是浏览器的「下一站」。
    'peek-item': () => {
      const t = focusedTask()
      if (!t) return false
      if (selectedId === t.id && showDetail) select(null)
      else showDetailOf(t)
      return true
    },
    'edit-tags': () => {
      const t = focusedTask()
      if (!t) return needRow()
      showDetailOf(t)
      setFocusTags(performance.now())
      return true
    },
    'add-note': (_n, _g, key) => {
      const p = pointed()
      return p ? writeNote(p.task) : needRow(key)
    },
    'swap-timecol': () => {
      if (leaveTime()) return true
      if (board) {
        message(NO_TIMECOL)
        return true
      }
      setTimeHidden(false)
      setSideTab('time')
      wantTime.current = true
      bumpWant((n) => n + 1)
      return true
    },
    'open-trash': () => {
      if (pop === 'trash') closePop()
      else openPopByKey('trash')
      return true
    },
    'change-state': (_n, _g, key) => {
      const el = document.activeElement
      const t = focusedTask()
      if (!t || !(el instanceof HTMLElement)) return needRow(key)
      // 锚点同 reschedule 那条:光标那一行,弹层自己会 clamp 进视口。
      setStateFor({ id: t.id, anchor: el })
      return true
    },
    'reschedule': (_n, _g, key) => {
      const el = document.activeElement
      const t = focusedTask()
      if (!t || !(el instanceof HTMLElement)) return needRow(key)
      // 改了也会被源头盖回去,主进程本来就不收 —— 别等人挑完日子才发现白挑。
      if (isMirrorTask(t)) {
        message(`${nameOf(t)}${DATE_ELSEWHERE}`)
        return true
      }
      // 锚点是**光标那一行**。弹层会 clamp 进视口(靠底边打开就往上翻),所以清单最后一行
      // 也弹得出来 —— 这一条不用在这儿重做一遍。
      setWhenFor({ id: t.id, field: 'scheduled', anchor: el })
      return true
    },
    // ⚠️ 焦点不在任何一行上时**返回 false**(= 这一记我接不住,放行)。
    //    吞掉的话焦点在筛选按钮上时按 Enter 会变成哑键。
    'open-row': (_n, _g, key) => {
      const rows = cardRows()
      const at = rows.indexOf(document.activeElement as HTMLElement)
      if (at < 0) return pass('先把光标停到一条上', key)
      rows[at].click()
      return true
    },
    // `/` = 在这块面板里找 → 跳进 head 中央那个搜标题的框(对话记录那份落在 swoop 上,
    // 见 App.tsx 的同名实现:同一记键、每块面板落到**它自己已有的**那个搜索上)。
    // 搜索框搬出浮层之前这一条没法实现 —— 那时"找"要先点开一个浮层,不是一记键的事。
    'find-in-panel': findInPanel,
    // ── org-agenda 那批(2026-09-24,用户挑的)────────────────────────────────
    //
    // 每一记照旧对着界面上**已经有的**那颗按钮(head 那对箭头 / 「回到今天」/ 日期标题那个
    // 月历 / 粒度那排格子 / 「筛选」/「＋ 新建」/ 底部抽屉 /「已完成」那个折叠头),
    // 出处和取舍写在 emacs/bare-keys.ts 的 tasks 表上。
    //
    // 「此刻做不了」一律走 `pass`(task-keys.ts):底栏说一句为什么,那一记键放行。
    // 「全部」那一格里没有"后一天"可言、没在计时时没有"那一条"可跳 —— 一声不吭的话,
    // 人分不清是没按着、还是这儿不行。
    'scope-later': (_n, _g, key) => {
      if (board) {
        setBoardOff((o) => o + 1)
        return true
      }
      if (gran === 'all') return pass(ALL_HAS_NO_TURN, key)
      setScope(shiftScope(scope, 1))
      return true
    },
    'scope-earlier': (_n, _g, key) => {
      if (board) {
        setBoardOff((o) => o - 1)
        return true
      }
      if (gran === 'all') return pass(ALL_HAS_NO_TURN, key)
      setScope(shiftScope(scope, -1))
      return true
    },
    'scope-today': (_n, _g, key) => {
      if (board) {
        if (boardOff === 0) return pass('已经是这一周了', key)
        setBoardOff(0)
        return true
      }
      // 已经在今天那一格上:没有事可做,head 上那颗「回到今天」同样只在 off !== 0 时才画出来。
      if (gran === 'all') return pass('看的是全部,今天的也在里面', key)
      if (off === 0) return pass(gran === 'day' ? '已经是今天了' : '已经是这一周了', key)
      setScope({ gran, off: 0 })
      return true
    },
    'scope-jump': (_n, _g, key) => {
      // 「全部」没有"某一天"可跳(head 上那个日期标题连同月历一起就不画)。看板同理(按周翻)。
      if (board) return pass(NOT_ON_BOARD, key)
      if (gran === 'all') return pass('看的是全部,没有哪一天可跳 —— 按 d 看日、w 看周', key)
      openPopByKey('jump')
      return true
    },
    // 日 → 周 → 全部 → 日。偏移量归零,同点 head 那排格子(它们也传 off: 0)——
    // 「周四那一格」换成周视图时 off 的含义从"天"变成"周",不归零就会跳到三周之后。
    // 看板上没有这排格子(切视图是 ⇧V)。
    'scope-gran': (_n, _g, key) => {
      if (board) return pass(NOT_ON_BOARD, key)
      const i = GRANS.findIndex((g) => g.id === gran)
      setScope({ gran: GRANS[(i + 1) % GRANS.length].id, off: 0 })
      return true
    },
    // 清单 ⇄ 排期。两边各自翻到哪儿都记着(同点 head 最左那组开关)。
    'toggle-view': () => {
      setMode(board ? 'list' : 'board')
      return true
    },
    // 直接切到日 / 周视图(同 scope-gran 归零 off,理由一样)。已经在那一档上时同 scope-today 的分寸。
    'scope-day': (_n, _g, key) => {
      if (gran === 'day' && !board) return pass('已经是日视图了', key)
      setMode('list')
      setScope({ gran: 'day', off: 0 })
      return true
    },
    'scope-week': (_n, _g, key) => {
      if (gran === 'week' && !board) return pass('已经是周视图了', key)
      setMode('list')
      setScope({ gran: 'week', off: 0 })
      return true
    },
    'open-filter': (_n, _g, key) => {
      if (board) return pass(NOT_ON_BOARD, key)
      if (pop === 'filter') {
        closePop()
        return true
      }
      openPopByKey('filter')
      return true
    },
    // 「全部清除」那颗按钮的键盘版,连搜索词一起清(它说的就是"全部")。
    // 看板不吃这份筛选(它只管清单),在那边清掉的是眼前看不见的东西。
    'clear-filter': (_n, _g, key) => {
      if (board) return pass(NOT_ON_BOARD, key)
      if (facetsActive(filter) === 0 && filter.q === '') return pass('没有在筛', key)
      patchFilter(EMPTY_FILTER)
      return true
    },
    // 看板没有右边那一列(它的详情是贴卡浮出来的)。
    'toggle-timecol': (_n, _g, key) => {
      if (board) return pass(NO_TIMECOL, key)
      setTimeHidden(!timeHidden)
      return true
    },
    // 「已完成」那一段没有内容时它根本不画(下面 `doneTasks.length > 0` 那个判断),
    // 那时这一记键也没有可折叠的东西。看板上显不显示做完的是另一个开关,这一段折没折在那边看不见。
    'toggle-done-list': (_n, _g, key) => {
      if (board) return pass(NOT_ON_BOARD, key)
      if (doneTasks.length === 0) return pass('这一段里没有已完成的', key)
      setDoneOpen((v) => !v)
      return true
    },
    // 2026-11-09:`a` 不再直接建一张空白待办,而是打开右下角的录入框(和 head 上撤掉的
    // 「＋ 新建」同一次改的,用户定)。空白新建那条路还在 —— 小组件的 `+` 走 createTask。
    'new-item': () => {
      setFabOpen(true)
      return true
    },
    /**
     * 删除 —— 弹出 `TaskDeleteConfirm`(见那个组件定义上的注释,2026-09-29 取代原先
     * "按两次上膛"的 `delArm`)。形状同 `set-priority`:锚点是当前焦点元素,`delFor` 存下来,
     * 真正的确认/取消交给弹层自己接键。
     *
     * ⚠️ 删的是**光标那一条**,不是选中那条 —— 同 c / Space / t / s 那四记。
     *    光标停在一条**重复预告**上时 `focusedTask()` 给 null → 不删:那一次还没落盘,
     *    "删掉它"删的其实是别的那次(见 focusedTask 的注释)。
     * ⚠️ 删的正好是详情里摊开的那条时要把详情收起来 —— 见 `TaskDeleteConfirm` 渲染点的
     *    `onDeleted`。不收的话详情会停在一条已经不存在的待办上(`selected` 查不到就不画,
     *    但 `selectedId` 还挂着,compact 也就一直开着)。
     */
    'delete-item': (_n, _g, key) => {
      const t = focusedTask()
      const el = document.activeElement
      if (!t || !(el instanceof HTMLElement)) return needRow(key)
      setDelFor({ id: t.id, anchor: el })
      return true
    },
    /**
     * 跳到**正在计时**的那一条(org 的 `J` = `org-agenda-clock-goto`)。
     *
     * 全局只有一条在跑(见 toggle-clock 那条注释),所以不需要"跳到下一条"。
     *
     * ⚠️ 那条待办**可能不在这一格里**(排在别的日子、或者被筛掉了)—— 那时清单里没有它
     *    这一行,焦点就留在原处,只把详情摊开。详情不受时间窗和筛选影响,所以它是这一记键
     *    的保底反馈;刻意**不去改时间窗/清筛选**替用户做主张(同到点提醒那处的分寸)。
     * ⚠️ 先 focus 再 select:select 会把详情推出来、清单压成 compact,但那是同一批 DOM 节点
     *    (key 是 task.id)重画,焦点跟着节点走,不会丢。
     */
    'goto-running': (_n, _g, key) => {
      if (!running) return pass(NO_CLOCK, key)
      const rows = cardRows()
      const at = rows.findIndex((r) => r.dataset.tid === running.task.id)
      if (at >= 0) focusCard(at, rows)
      select(running.task.id)
      return true
    },
    // ── , / + / - ───────────────────────────────────────────────────────────
    //
    // org-agenda 的 `org-agenda-priority` / `-up` / `-down`。语义(没标 ≡ B、循环环绕、
    // 起手给 A/C 而不是 B)全在 shared/tasks.ts 的 `priorityRank` / `cyclePriority` 上,
    // 连同它们为什么反直觉 —— 这儿只负责"哪条待办"和"怎么落下去"。
    'set-priority': (_n, _g, key) => {
      const el = document.activeElement
      const t = focusedTask()
      if (!t || !(el instanceof HTMLElement)) return needRow(key)
      setPrioFor({ id: t.id, anchor: el })
      return true
    },
    // ⚠️ 这两记**不弹任何东西**,就地改完 —— org 的 `+`/`-` 也是就地改。给它们弹个层的话,
    //    "连按三下 + 走一圈"这个用法(三档轮盘的全部意义)就没了。
    'priority-up': (_n, _g, key) => bumpPriority('up', key),
    'priority-down': (_n, _g, key) => bumpPriority('down', key),
    // `e` = 设预估(形状同 set-priority)。会议 / 占时段的不给估(它们本身就是时长)。
    'set-effort': (_n, _g, key) => {
      const el = document.activeElement
      const t = focusedTask()
      if (!t || !(el instanceof HTMLElement)) return needRow(key)
      if (isCalendarTask(t)) return pass(`${mirrorNoun(t)}本身就是时长,不用估`, key)
      if (isBlockTask(t)) return pass('这一条占着一段时间,本身就是时长,不用估', key)
      if (doneSet.has(t.state)) return pass('已经做完了,不用估', key)
      setEffFor({ id: t.id, anchor: el })
      return true
    },
    // 看板上挪卡的那几记归卡片自己接(task-board.tsx 的 cardKey);落到这儿 = 光标没停在卡上。
    // 清单里不给实现:⌥ 方向键在那儿什么都不是。
    ...(board ? Object.fromEntries(CARD_ACTIONS.map((a) => [a, () => needRow()])) : {})
  }, true, board ? 'board' : 'list')

  // 面板开着时一分钟重渲一次,下面这个 now 跟着走(已计时、「此刻」、过没过点都按它算)。
  useMinuteTick(active)
  const now = Date.now()
  const { tasks, workflow, clocks } = snapshot
  const scope: TimeScope = { gran, off }
  /** head 上三组格子的滑动指示条(约定见 `motion.ts` 的 `useSegIndicator`)。 */
  // 粒度 / 看几周两组只在各自的视图里挂着,切回来是**重新挂载**:key 里要带上 board,
  // 不然 gran(或 boardN)没变 ⇒ effect 不重跑 ⇒ 新挂上的那组量不到,滑块是 0 宽。
  const granSeg = useSegIndicator<HTMLDivElement>(board ? 'board' : gran)
  const weeksSeg = useSegIndicator<HTMLDivElement>(board ? boardN : 'list')
  const viewSeg = useSegIndicator<HTMLDivElement>(board)
  const w = scopeWindow(scope, now)
  // 清单在「日」粒度时,时间栏跟着清单那一天走;反过来时间栏里翻天也翻清单(见 onTcDay)。
  useEffect(() => {
    if (!board && gran === 'day') setTcDay(shiftDay(localDayOf(Date.now()), off))
  }, [board, gran, off])
  const onTcDay = (day: string): void => {
    setTcDay(day)
    if (gran !== 'day') return
    const [y, m, d] = day.split('-').map(Number)
    const t = new Date()
    setOff(Math.round((new Date(y, m - 1, d).getTime() - new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()) / 86400000))
  }
  const doneSet = new Set(workflow.done)


  // 点了到点提醒的横幅 → 选中那一条(详情面板随之摊开),并把时间窗拨回**现在**那一屏:
  // 提醒说的事就在此刻,而你可能正停在"上周"上,不拨回去的话清单里根本没有它那一行。
  // 刻意**不动筛选**:那是用户自己存下来的偏好,详情面板本来就不受筛选影响,照样看得到。
  useEffect(() => {
    if (!focus) return
    setFreshId(null)
    setSelectedId(focus.id)
    setOff(0)
    wantRow.current = focus.id
    // 面板本来就开着、选中和时间窗都已经是它时,上面两句是空操作、不会再提交一次 —— 下面那个
    // layout effect 就永远等不到。补一拍。
    bumpWant((n) => n + 1)
    // 依赖只盯 nonce:同一条待办被再次要求聚焦时也要重跑(见 focus 的注释)。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce])
  // 兑现 `wantRow`:等上面那两个 setState 落进 DOM(selectedId 已是它、时间窗已拨回现在)再找行。
  // ⚠️ 这一屏里没有它那一行(排在别的日子 / 被筛掉)时,光标停在**容器**上,而不是留在 `parkFocus`
  //    落下的那个别人身上 —— 详情是 A、实线框在 B,比没有框更容易读错。
  useLayoutEffect(() => {
    const want = wantRow.current
    if (!want || !active || selectedId !== want || off !== 0) return
    wantRow.current = null
    const rows = cardRows()
    const at = rows.findIndex((r) => r.dataset.tid === want)
    if (at >= 0) focusCard(at, rows)
    else bodyRef.current?.focus()
  })

  /**
   * **打开待办 → 光标落在清单本身(而不是搜索框)上。**
   *
   * ⚠️ **依赖数组只有 `active`,而这就是"只在打开那一下抢"的全部机制** —— 别往里加
   *    `snapshot` 之类的东西。待办的快照是订阅回来的(别处勾掉一条、秘书新建一条都会重画),
   *    多一个依赖就等于"你正停在某一行上、光标自己跳回来",而那种毛病没有任何报错。
   * ⚠️ 这块面板是**常驻**的(开过一次就一直挂着,关掉只是 `display:none`,见 App.tsx 的
   *    `tasksMounted`),所以判据是 `active` 的**跳变**而不是"挂载即抢" —— 那样第二次打开
   *    就没有了。
   * ⚠️ 与 App 那记 `focusRegion('tasks')`(⌥M a j)的分工:**这块面板自己管"刚打开"那一下**,
   *    focusRegion 只管"已经开着、把焦点从别处拽回来",那时它照旧落在清单上。分工写在
   *    App.tsx 那处 `wasOpen` 上 —— 两边都抢的话,首次打开会变成一场竞态(面板是懒加载的,
   *    focusRegion 那个 rAF 循环恰好会等到它挂出来才 focus,于是先后顺序跟着 chunk 的加载
   *    快慢变)。
   * ⚠️ 落点用 `parkFocus`(有行落回上次那行,没行停容器),和守门人 / 浮层收起时是同一条
   *    规则 —— 不单独另写"落在第一行"之类的第四份实现。
   * ⚠️ 排期看板例外:落在**今天那列**(上次停的那张多半已经挪走了,而看板打开就是为了看今天)。
   *    外面点名要看某一条时(wantRow)仍然先听点名的。
   */
  useEffect(() => {
    // ⚠️ 不需要在这儿卸掉 `delFor`(不像原来的 `delArm`)—— 它现在是个 `AnchoredPopover`,
    //    同 `whenFor`/`stateFor`/`prioFor` 一样已经挂进了统一取消链:Esc 关面板之前必然先
    //    经过 OVERLAY 那一档把它关掉,不会有"面板关了、弹层还悬在那儿"的中间态。
    if (!active) return
    if (board && !wantRow.current) focusToday()
    else parkFocus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  // ⌥M a j 在看板上 = 跳到今天:翻到别的周了先翻回来,光标落在今天那列。换周的那一下要等下一次
  // 提交,所以先记一笔(同 wantRow)。清单模式不用这条,App 的 focusRegion 已经把光标送进来了。
  const wantToday = useRef(false)
  useEffect(() => {
    if (!jump || !board) return
    wantToday.current = true
    setBoardOff(0)
    bumpWant((n) => n + 1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump])
  useEffect(() => {
    if (!wantToday.current || !active || boardOff !== 0) return
    wantToday.current = false
    if (board) focusToday()
  })

  /**
   * **键盘叫出来的浮层:焦点进到它里面去,收起时再还回来。**
   *
   * 不这么做的话 `j` / `F` 弹出来的东西是**驱动不了**的:光标还停在清单那一行上,
   * n/p/c/t/s 会在浮层背后继续动列表(而人眼前明明是一张月历),Tab 也够不着浮层里的
   * 按钮 —— 它 portal 到 body(见 when-picker 文件头那条 backdrop-filter 的坑),
   * DOM 顺序上离清单十万八千里。`t` 那个状态弹层早就自己做了这件事(TaskStatePopover
   * 里那句 `boxRef.current?.focus()`),这儿只是把同一件事补给另外两个。
   *
   * ⚠️ **送进去**只对键盘开的那次做(`popKeyed`)。鼠标点开时焦点本来就在被点的那颗按钮上,
   *    再搬一次纯属抢焦点。**还回来**则两条路都要(见 `popBack` 那条注释)。
   * ⚠️ 落点是"当前那一天"而不是第一格:月历 42 格,落在 1 号上等于每次都要自己走回来。
   *    周视图下 `.is-on` 是一整行七格,`querySelector` 取头一个(周一),正确。
   */
  useEffect(() => {
    const back = popBack.current
    const keyed = popKeyed.current
    if (!pop) {
      popBack.current = null
      popKeyed.current = false
      if (!back) return
      // 浮层已经拆了 → 焦点此刻在 body 上,`returnFocusTo` 的第二条闸正是为这一刻写的
      // (人要是已经点到别处去了就别抢)。
      //
      // ⚠️ **还不回去的时候必须停靠**(2026-09-24 用户报的「j 打开日历,选中日期,回车,
      //    又失去焦点了」)。月历那条路上"还不回去"是**常态**而不是意外:你挑的就是**别的
      //    一天**,时间窗一换,叫它出来的那一行往往已经不在清单里了 —— `returnFocusTo`
      //    于是安静地什么都不做,焦点留在 body 上,整块面板不认键盘。
      //    这里也不能指望守门人兜底:焦点进过浮层(portal 在 `.tv-body` 外),`onBlur` 已经
      //    把 `hadFocus` 销了账。
      if (!returnFocusTo(back, null) && focusHomeless()) parkFocus()
      return
    }
    if (!keyed) return
    if (pop === 'trash') return focusTrash(0)
    const sel =
      pop === 'jump' ? '.tv-pop--cal .wp-cal__d.is-on, .tv-pop--cal .wp-cal__d.is-today' : '.tv-pop .tv-chip'
    document.querySelector<HTMLElement>(sel)?.focus()
    // `parkFocus` 每次渲染都是个新函数,进依赖数组等于"每渲染一次就跑一遍这个 effect" ——
    // 那会在浮层开着的时候反复往清单里送焦点。这个 effect 要的就是"只在 pop 变的那一拍跑"。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pop])

  // 回收站里的光标 = 每行那颗「恢复」(⏎ 是它自己的点击)。恢复掉一条那颗按钮就没了,接到补上来的那条。
  const trashBox = useRef<HTMLDivElement | null>(null)
  const trashAt = useRef(0)
  const focusTrash = (to: number): void => {
    const rows = [...(trashBox.current?.querySelectorAll<HTMLElement>('.tv-trash__restore') ?? [])]
    trashAt.current = Math.max(0, Math.min(to, rows.length - 1))
    ;(rows[trashAt.current] ?? trashBox.current)?.focus()
  }
  useLayoutEffect(() => {
    if (pop === 'trash' && popKeyed.current && focusHomeless()) focusTrash(trashAt.current)
  })
  const trashKey = (e: React.KeyboardEvent): void => {
    if (e.nativeEvent.isComposing || e.metaKey || e.altKey) return
    const nav = listNavKey(e.nativeEvent) ?? (e.ctrlKey ? null : e.key === 'n' ? 'next' : e.key === 'p' ? 'prev' : null)
    if (nav) focusTrash(trashAt.current + (nav === 'next' ? 1 : -1))
    else if (!e.ctrlKey && e.key === 'r') trashBox.current?.querySelectorAll<HTMLElement>('.tv-trash__restore')[trashAt.current]?.click()
    else if (!e.ctrlKey && e.key === 'T') setPop(null)
    else return
    e.preventDefault()
  }

  const setScope = (next: TimeScope): void => {
    if (next.gran !== gran) {
      setGran(next.gran)
      localStorage.setItem(LS_GRAN, next.gran)
    }
    setOff(next.off)
  }
  const patchFilter = (next: TaskFilter): void => {
    setFilter(next)
    localStorage.setItem(LS_FILTER, JSON.stringify(next))
  }
  const toggleFacet = (key: FacetKey, v: string): void => {
    const cur = filter[key]
    patchFilter({ ...filter, [key]: cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v] })
  }
  /**
   * **光标在搜索框里时,Esc 把焦点交给清单** —— 不是关掉待办,也不是撤这次搜索。
   *
   * 2026-09-24 用户定的契约,和详情面板那一档是同一个形状(往外退一层,不是一步到底):
   *
   * ```
   * 搜索框 --Esc--> 清单(面板里的快捷键从这儿开始生效) --Esc--> [详情开着的话先收详情] --Esc--> 关掉待办
   * ```
   *
   * 为什么非有这一记:人用 `/` 或鼠标进了搜索框之后,这块面板的键(n/p/c/t/s/f/b/./j/v/…)
   * 按定义都只在清单里生效 —— 输入框里裸键一律让路(use-keymap 的 shouldYield),不给一条
   * "出来"的路,人就只能用鼠标点一下清单才开得了工。
   * 此前那条路只有 ↓ / ⏎ / ⌃N(见搜索框的 onKeyDown),而手指在 Esc 上的人找不到它。
   * (原先这里写的理由是「搜索框是打开待办的默认落点」—— 2026-09-25 的 3ee7349e 起打开待办
   *  落在清单上(上面那个 `active` effect → parkFocus),那句已经不成立了。)
   *
   * ⚠️ **不再顺手清掉搜索词**(原先第一记 Esc 是"撤词")。代价是"打错了想撤掉这个词"要按
   *    那颗 ✕ 或者重打 —— 认这个代价:词就白纸黑字写在框里、旁边就是 ✕,它是**看得见**的
   *    状态;而"Esc 到底是撤词还是退一层"两义并存才是真正记不住的那种。
   * ⚠️ 判据里的 `activeElement` 不能省:焦点已经在清单上时这条必须放行(return false),
   *    否则它会抢走本该轮到详情/面板的那一记 Esc。
   * ⚠️ 清单一行都没有时落在容器上 —— 同焦点守门人那条(容器带 tabIndex/region 锚点,
   *    停在那儿键照旧能按)。
   */
  useCancelable(
    CANCEL_LEVEL.INLINE,
    () => {
      if (document.activeElement !== qInput.current) return false
      if (cardRows().length === 0) bodyRef.current?.focus()
      // 落点同 ↓:有选中那条就落在它上面,否则第一行(见 moveCard)。
      else moveCard('next')
      return true
    },
    active,
    'tasks'
  )

  /**
   * **详情面板展开着 ⇒ Esc 先收起它,清单和选中态都留着**。档位 `SUBPANEL`(2026-09-07,
   * 用户报的「按 Esc 结果把整块待办都关了,其实只想收起详情」)——
   * 比面板自己(PANEL=30)更内,比详情里的浮层/就地编辑(OVERLAY=40、INLINE=50,
   * 比如详情里改期的时间选择器、就地改标题)更外:那些开着时先撤那个,详情本身
   * 再等下一记 Esc,整块面板最后关(接回 App.tsx 的 PANEL 登记)。
   *
   * ⚠️ region 打 `'tasks'`(2026-09-20):和草稿纸(PANEL=30 + region:'scratch')同时开着时,
   * 数字表本身判不出该先关谁——SUBPANEL(35)恒比 PANEL(30)内。焦点如果在草稿纸里,
   * fireCancel() 会先试草稿纸;焦点在待办详情里,才轮到这一条按原来的档位关。
   */
  useCancelable(
    CANCEL_LEVEL.SUBPANEL,
    () => {
      if (!selectedId) return false
      select(null)
      return true
    },
    active,
    'tasks'
  )
  // 光标在时间栏里:Esc 先换回清单(同 o)。登记在详情后面 = 同档里先试它。
  useCancelable(CANCEL_LEVEL.SUBPANEL, leaveTime, active, 'tasks')

  // 搜索框里的词解析一次、每行都传同一份 —— TaskRow 拿它去高亮标题/标签里对上的那几个字符
  // (task-row.tsx 的 `search` 入参)。`matchesFilter` 内部自己也调 `parseSearchQuery`,
  // 那份是筛选热路径、每条待办各算一次;这份是渲染要用的,算一次就够,没必要合并 ——
  // 合并意味着筛选函数要多返回一份高亮才用得到的数据,而它在别处(hidden count 那些地方)
  // 根本不需要。
  const search = useMemo(() => parseSearchQuery(filter.q), [filter.q])

  const open = tasks.filter((t) => !doneSet.has(t.state) && !t.deletedAt)
  const scoped = open.filter((t) => inScope(t, w))
  const shown = scoped.filter((t) => matchesFilter(t, filter, workflow))
  // **重复预告**(2026-08-04 用户报的「后天的巡检看不到」):一条重复待办在清单里只有一个
  // scheduled(下一次),所以未来那几格必须现算(见 task-scope 的 `ghostsIn`)。筛选照样作用在
  // 它们身上 —— 预告是那条待办的一次,不是另一件事。
  const scopedGhosts = ghostsIn(open, w)
  const ghosts = scopedGhosts.filter((g) => matchesFilter(g.task, filter, workflow))
  // 过去那一格里**记过钟**、但既没排在这格也不是这格完成的(见 task-scope 的 clockedInScope)——
  // 单收一段「那天记过时间」。已经在别的段 / 「已完成」里的不重复列。
  const clockedAt = clockedInScope(clocks, w, now)
  const scopedIds = new Set(scoped.map((t) => t.id))
  const scopedClocked = tasks.filter(
    (t) => clockedAt.has(t.id) && !t.deletedAt && !scopedIds.has(t.id) && !(doneSet.has(t.state) && doneInScope(t, w))
  )
  const clockedShown = scopedClocked.filter((t) => matchesFilter(t, filter, workflow))
  // 「被筛掉了几条」必须能说出来 —— 列表空了而不解释,读作"这个范围没有待办"(本仓最忌的
  // 那类静默失效:读不到 ≠ 没有)。
  const hiddenByFilter =
    scoped.length - shown.length + (scopedGhosts.length - ghosts.length) + (scopedClocked.length - clockedShown.length)

  // 日视图那天(本地 0 点)/ 今天 / 此刻取整到 5 分钟 —— 下面分段、今天的容量账、跨天分摊都用这几个。
  // 今天的容量从此刻往后算(§7.1-10),拿取整后的值当依赖,免得每次渲染都重算。
  const viewDay = gran === 'day' && Number.isFinite(w.from) ? dayStart(w.from) : NaN
  const todayMs = dayStart(now)
  const nowSlot = roundUpNow(now)
  /**
   * 只有日期的那几条在这天的钟点 —— 和看板那一列**同一份**(task-board-lay 的 daySlots)。2026-11-14:
   * 原来清单按「有没有钟点」分,只有日期的一律进「超出」,可看板上它明明排进了 ≈10:50;现在放得下的
   * 按估出来的开始落上午 / 下午 / 晚上(行尾「≈ 10:50」),排到最后一段工作时间都放不下的才是「超出」。
   * 过去的日子不估(看板那边也不估,写「已过」)。
   */
  const slotsOfDay = useMemo(
    () =>
      Number.isFinite(viewDay) && viewDay >= todayMs && !board
        ? daySlots({ tasks, doneStates: workflow.done, day: viewDay, spans: schedPrefs.workSpans, nowMs: nowSlot })
        : null,
    [tasks, workflow, viewDay, todayMs, nowSlot, schedPrefs.workSpans, board]
  )

  let sects: Sect[]
  if (gran === 'day') {
    // 「超出」(planned)和「随时」分开(用户 2026-11-10:「排好期的待办为什么在『随时』里」):
    // 排给这天、但 scheduled 只有日期没钟点的落这里 —— 和没排期的那堆「随时」不是一回事。
    // 段名叫「超出」(用户 2026-11-12):c939069b 起排期会把钟点写进 scheduled,还只有日期的
    // 主要就是这天工作时间放不下、被 task-slots 标了超出的那几条(§7.2:第一条放不下,后面全超出)。
    // 跨天那件的后几段(起始日在前)也落这里。
    // 2026-11-14 按 task-slots 的结果分,不再按「有没有钟点」:只有日期、但放得下的(用 s 只改了日期、
    // 录入框 @明天 记的,都还没被写过钟点)按看板估的钟点落上午 / 下午 / 晚上;「超出」只收 slotsOfDay
    // 真标了 over 的;看板算不出钟点的(过去的日子、只有日期的重复预告)单收一段「排在这天」——
    // 不能叫超出,它们没被谁判过放不下。
    const g: Record<string, Item[]> = { overdue: [], morning: [], afternoon: [], evening: [], planned: [], dated: [], anytime: [] }
    for (const t of shown) {
      if (w.isNow && bucketOf(t, now) === 'overdue') g.overdue?.push({ task: t })
      else {
        const dp = daypartOf(t)
        if (dp) g[dp]?.push({ task: t })
        else if (isDateOnlyTask(t)) {
          const s = slotsOfDay?.get(t.id)
          const at = s && !s.over ? s.segs[0]?.[0] : undefined
          if (s && at !== undefined) g[daypartAt(at) ?? 'morning']?.push({ task: t, est: s.segs })
          else if (s?.over) g.planned?.push({ task: t })
          else g.dated?.push({ task: t })
        } else g.anytime?.push({ task: t })
      }
    }
    // 预告按**推算的那一刻**落时段(不是那条待办当前的 scheduled),否则后天早上的巡检会跟着
    // "下一次"的时刻跑到别的时段里去。逾期一档与它无关:预告永远在未来。
    for (const gh of ghosts) {
      const dp = daypartAt(gh.at)
      const item: Item = { task: gh.task, ghostAt: gh.at }
      if (dp) g[dp]?.push(item)
      else g.dated?.push(item) // 推算的那一次落在这天、只有日期 —— 排给这天的,但看板不给预告估钟点
    }
    sects = [
      { key: 'overdue', label: '逾期', kind: 'warn', items: g.overdue ?? [] },
      { key: 'morning', label: '上午', kind: 'sunrise', items: g.morning ?? [] },
      { key: 'afternoon', label: '下午', kind: 'sun', items: g.afternoon ?? [] },
      { key: 'evening', label: '晚上', kind: 'moon', items: g.evening ?? [] },
      { key: 'planned', label: '超出', kind: 'node', items: g.planned ?? [] },
      { key: 'dated', label: w.isNow ? '排在今天' : '排在这天', kind: 'node', items: g.dated ?? [] },
      { key: 'anytime', label: '随时', kind: 'node', items: g.anytime ?? [] }
    ]
  } else if (gran === 'week') {
    const g: Record<string, Item[]> = { overdue: [], week: [], anytime: [] }
    for (const t of shown) {
      const m = taskWhen(t)
      if (w.isNow && bucketOf(t, now) === 'overdue') g.overdue?.push({ task: t })
      else if (!Number.isNaN(m)) g.week?.push({ task: t })
      else g.anytime?.push({ task: t })
    }
    for (const gh of ghosts) g.week?.push({ task: gh.task, ghostAt: gh.at })
    sects = [
      { key: 'overdue', label: '逾期', kind: 'warn', items: g.overdue ?? [] },
      { key: 'week', label: w.rel, kind: 'node', items: g.week ?? [] },
      { key: 'anytime', label: '随时', kind: 'node', items: g.anytime ?? [] }
    ]
  } else {
    // 「全部」不投影预告(无界,见 ghostsIn)—— 那一格问的是"我有哪些事"。
    const g: Record<string, Item[]> = { overdue: [], today: [], upcoming: [], someday: [] }
    for (const t of shown) g[bucketOf(t, now)]?.push({ task: t })
    sects = [
      { key: 'overdue', label: '逾期', kind: 'warn', items: g.overdue ?? [] },
      { key: 'today', label: '今天', kind: 'sun', items: g.today ?? [] },
      { key: 'upcoming', label: '已排期', kind: 'node', items: g.upcoming ?? [] },
      { key: 'someday', label: '随时', kind: 'node', items: g.someday ?? [] }
    ]
  }
  // 排序看的是**这一行说的那个时刻**:预告用推算出来的那一刻,真行用 scheduled/deadline。
  // 拿 taskWhen 去排预告行,一整段会按"下一次"的时刻排,和行上写的日期对不上。
  // 看板估了钟点的(只有日期的那几条,见 slotsOfDay)按估的开始排,和行尾的「≈ 10:50」对得上。
  const itemWhen = (i: Item): number =>
    i.ghostAt !== undefined ? i.ghostAt : i.est?.[0] ? i.est[0][0] : taskWhen(i.task)
  /**
   * 排序 —— 照 org-agenda 的默认策略 `(time-up priority-down category-keep)`:
   * **时刻在前,优先级是 tie-breaker**,最后才是建的先后。
   *
   * ⚠️ 优先级**不能**排在时刻前面,尽管"重要的排上面"听着更对。理由是这块清单的分段就是
   *    时间(上午/下午/晚上、逾期、随时):让 `[#A]` 越过时刻的话,下午三点那场会会跑到上午
   *    九点那条前面 —— 一个按时间读的清单里,这是读不通的。org 想让优先级压过时间的人得自己
   *    改 `org-agenda-sorting-strategy`,默认就是这个次序。
   * ⚠️ 所以优先级真正起作用的地方是**「随时」和「逾期」那两段**(整段都没有时刻,`taskWhen`
   *    给 NaN),以及同一时刻撞在一起的那些。这正是它该起作用的地方 —— 一堆没有时刻的事,
   *    "先做哪个"本来就只能靠优先级回答。
   */
  const byWhen = (a: Item, b: Item): number => {
    const ma = itemWhen(a)
    const mb = itemWhen(b)
    const prio = priorityRank(a.task) - priorityRank(b.task)
    if (Number.isNaN(ma) && Number.isNaN(mb)) {
      return prio || Date.parse(a.task.createdAt) - Date.parse(b.task.createdAt)
    }
    if (Number.isNaN(ma)) return 1
    if (Number.isNaN(mb)) return -1
    // 同一天、都「只有日期」的两条:按人在看板上排的先后(rank),没排过的照旧优先级 → 创建时间。
    if (ma === mb && a.ghostAt === undefined && b.ghostAt === undefined && isDateOnlyTask(a.task) && isDateOnlyTask(b.task)) {
      return compareInDay(a.task, b.task)
    }
    return ma - mb || prio
  }
  sects.forEach((s) => s.items.sort(byWhen))
  // 「记过时间」那段按**这一格里第一次记钟**的先后排 —— 它们多半没有排期,byWhen 只能按优先级乱序。
  if (clockedShown.length > 0) {
    sects.push({
      key: 'clocked',
      label: gran === 'week' ? '那周记过时间' : '那天记过时间',
      kind: 'node',
      items: clockedShown
        .map((t) => ({ task: t }))
        .sort((a, b) => (clockedAt.get(a.task.id) ?? 0) - (clockedAt.get(b.task.id) ?? 0))
    })
  }

  // 「今天」的容量账 —— 日视图停在今天时挂在第一个有内容、又不是「逾期」的分节头上(会 · 活 · 剩),
  // 和看板列头是同一个 dayLoads,两处说的数必须一样。todayMs / nowSlot 在分段前面定义。
  const todayLoad = useMemo(() => {
    const live = tasks.filter((t) => !t.deletedAt)
    const { loads, share } = dayLoads({
      days: [todayMs],
      tasks: live.filter((t) => !doneSet.has(t.state) && !isBlockTask(t)),
      blocks: live.filter((t) => isBlockTask(t) && blockCounts(t)),
      spans: schedPrefs.workSpans,
      nowMs: nowSlot
    })
    const load = loads[0]
    if (!load) return null
    const segs: CapSeg[] = []
    const ids = [...share.keys()]
    const byId = new Map(live.map((t) => [t.id, t]))
    for (const id of ids) {
      const t = byId.get(id)
      const min = share.get(id)?.get(0) ?? 0
      if (!t || min <= 0) continue
      const pj = projectOf(t, schedPrefs.projects)
      segs.push({ id, title: t.title, min, ...(pj ? { color: pj.color } : {}) })
    }
    segs.sort((a, b) => {
      const ta = byId.get(a.id)
      const tb = byId.get(b.id)
      return ta && tb ? compareInDay(ta, tb) : 0
    })
    return { load, segs }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasks, todayMs, nowSlot, schedPrefs, workflow])
  const pcolStyle = { ['--pcol-w' as string]: `${schedPrefs.pcolEm}em` } as React.CSSProperties
  // 不挂在「逾期」上(2026-11-14):逾期几乎总有,挂上去读成「逾期的容量」;只剩逾期一段时宁可不挂。
  const capSect =
    gran === 'day' && w.isNow && !board ? sects.find((s) => s.items.length > 0 && s.key !== 'overdue')?.key : undefined
  // 日视图里跨天的事:预估徽标显示「分到这天的那份 / 总预估」(比稿页 §5 那张表最后一行)。
  // 分摊和看板列头、今天容量条是同一个 dayLoads —— 三处数对不上,读者会以为哪边算错了。
  const dayShare = useMemo(() => {
    if (!Number.isFinite(viewDay)) return null
    const live = tasks.filter((t) => !t.deletedAt)
    if (!live.some((t) => spanOf(t) > 1)) return null
    const { share } = dayLoads({
      days: [viewDay],
      tasks: live.filter((t) => !doneSet.has(t.state) && !isBlockTask(t)),
      blocks: live.filter((t) => isBlockTask(t) && blockCounts(t)),
      spans: schedPrefs.workSpans,
      nowMs: nowSlot
    })
    const out = new Map<string, number>()
    for (const t of live) {
      if (spanOf(t) <= 1) continue
      const m = share.get(t.id)?.get(0)
      if (m !== undefined) out.set(t.id, m)
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasks, viewDay, nowSlot, schedPrefs, workflow])

  const doneTasks = tasks
    .filter((t) => doneSet.has(t.state) && !t.deletedAt)
    .filter((t) => doneInScope(t, w))
    .filter((t) => matchesFilter(t, filter, workflow))
    .sort((a, b) => Date.parse(b.closedAt ?? b.createdAt) - Date.parse(a.closedAt ?? a.createdAt))
    .slice(0, 80)

  // 回收站 —— 不受时间窗/筛选影响(那两样问的是"我该操心哪些事",回收站问的是"我删了什么",
  // 是完全另一个问题;筛掉了会显得"回收站是空的"而其实不是,同本仓最忌的静默失效)。
  // 按删除时间**倒序**:刚删的排最上面,误删了想恢复不用现找。
  const trashed = tasks
    .filter((t) => t.deletedAt)
    .sort((a, b) => Date.parse(b.deletedAt as string) - Date.parse(a.deletedAt as string))

  const selected = selectedId ? tasks.find((t) => t.id === selectedId) ?? null : null
  // 改期弹层要显示的那条。**每次渲染重查**(而不是按 s 时存下来):弹层里改一下,
  // 底下那句「07-31 16:30 · 明天」要跟着变。查不到 = 那条在弹层开着时被删了 → 不画。
  const whenTask = whenFor ? tasks.find((t) => t.id === whenFor.id) ?? null : null
  // 状态快选弹层要显示的那条,同上一条同样的理由(每次重查,查不到就不画)。
  const stateTask = stateFor ? tasks.find((t) => t.id === stateFor.id) ?? null : null
  // 优先级弹层要显示的那条,同上(每次重查 —— 那四颗按钮的 `is-on` 要跟着当前值走)。
  const prioTask = prioFor ? tasks.find((t) => t.id === prioFor.id) ?? null : null
  // 删除确认弹层要显示的那条,同上一条同样的理由(查不到 = 弹层开着的时候它被别处删了 →
  // 弹层自己不画,不是钉着一条指向空气的确认框)。
  const delTask = delFor ? tasks.find((t) => t.id === delFor.id) ?? null : null
  const effTask = effFor ? tasks.find((t) => t.id === effFor.id) ?? null : null
  /** 回收站浮层挂在哪颗按钮下面。看板的 head 上没有它,借右上角「AI 排期」那颗的位置。 */
  const trashAnchor = trashBtn.current ?? planBtn
  const peekTask = peek ? tasks.find((t) => t.id === peek.id && !t.deletedAt) ?? null : null
  // 排期看板上默认不开完整详情、不压看板 —— 选中走贴卡的精简浮卡(TaskQuickDetail,用户 2026-11-09 选的方案 A);
  // 浮卡里点「完整详情 ↗」才拉开右边那条固定宽的侧栏(boardSide),看板只让出那一条、不切走视图。
  const sideOpen = !!selected && (!board || boardSide)
  // 清单模式下右边那一列:选中时可在 时间/详情 间切,没选中就只有时间栏(`R` 收起时整列不在)。
  const showDetail = sideOpen && (board || sideTab === 'detail')
  const showTime = !board && !timeHidden && !showDetail
  const compact = showDetail
  const fromIso = new Date(Number.isFinite(w.from) ? w.from : 0).toISOString()
  const toIso = new Date(Number.isFinite(w.to) ? w.to : now).toISOString()
  const anyTasks = sects.some((s) => s.items.length > 0) || doneTasks.length > 0
  /**
   * 待办卡的 FLIP。key 是**这一屏卡片的排列顺序** —— 顺序一变就重新量,勾掉一条时那张卡
   * 从原来的分段飞到「已完成」。
   *
   * ⚠️ 「已完成」是可折叠的,所以 `doneOpen` 也得进 key:展开的那一下下面所有卡都往下挪,
   *    不进 key 的话它们瞬移、而刚勾掉的那张在飞,同一屏两种动法。
   */
  const cardFlip = useFlip<HTMLDivElement>(
    `${doneOpen ? 'o' : 'c'}:` +
      sects.flatMap((s) => s.items.map((it) => it.task.id)).join('|') +
      '#' +
      doneTasks.map((t) => t.id).join('|')
  )
  const clearDrop = (): void => {
    dropRow.current?.removeAttribute('data-drop')
    dropRow.current = null
  }
  /** 清单里那一行。逐个比属性而不拼 `[data-tid="…"]`:理由见 point.ts 的 findRow(jsdom 没有 CSS.escape)。 */
  const rowOfTask = (tid: string): HTMLElement | null =>
    [...(bodyRef.current?.querySelectorAll<HTMLElement>('.tv-stream .tv-card[data-tid]') ?? [])].find((el) => el.dataset.tid === tid) ?? null
  /**
   * 时间栏上点一块钟 → 清单光标挪到那一条。清单里没有它(被筛掉 / 今天那格里排在别的日子的),
   * 就贴着那块钟弹精简浮卡(2026-11-17,用户选的):原来那句「不在这一屏的清单里」是条死路 ——
   * 点了什么都看不到。再点同一块 = 收起。
   */
  const focusTaskRow = (tid: string, anchor?: HTMLElement): void => {
    const row = rowOfTask(tid)
    if (!row) {
      if (!tasks.some((x) => x.id === tid && !x.deletedAt)) {
        showToast({ text: '那件待办已经不在了' })
        return
      }
      setPeek((cur) => (cur && cur.id === tid && cur.anchor === anchor ? null : anchor ? { id: tid, anchor } : null))
      return
    }
    setPeek(null)
    row.focus({ preventScroll: true })
    row.scrollIntoView({ block: 'nearest' })
  }
  // 时间栏那边悬停一块钟 → 清单里那一行亮一下。打 DOM 属性不进 TaskRow 的 props:
  // 悬停一秒能换好几次,别为它把整张清单重渲。
  useEffect(() => {
    for (const el of bodyRef.current?.querySelectorAll('.tv-stream [data-linked]') ?? []) el.removeAttribute('data-linked')
    if (linkTid) rowOfTask(linkTid)?.setAttribute('data-linked', '')
  }, [linkTid])
  // ⌃V / ⌥V 翻**这份清单**,而不是背后那条对话 —— 前提是光标真的在待办里(`.tv-body` 那一片,
  // 第三个参数)。翻的是 `.tv-stream`(有 overflow 的是它,`.tv-body` 只是个 flex 容器)。
  //
  // ⚠️ 第三个参数不能省。待办是**并排**的常驻面板,不是 helm / magit 那种盖上来的层:
  //    照 overlay 的规矩「最近挂载的接管」注册的话,它比对话记录挂得晚,于是从输入框按 ⌃V
  //    会去翻待办 —— 换一个方向的同一个 bug(见 emacs-scroll.ts 的 `pick`)。
  // ⚠️ enabled 只跟 `active` 走:藏起来的时候(CSS 隐藏,组件还在)得**根本不在栈里**,
  //    同 useKeymap 那个 enabled 的理由。
  useEmacsPaging(cardFlip, active, bodyRef)
  // 角标与「正在筛」都只数**浮层里那三组** —— 搜索词长在 head 上、自带一颗 ✕,
  // 数它就是让按钮说一句它自己兑现不了的话(理由全文见 task-scope 的 facetsActive)。
  const nFacet = facetsActive(filter)
  const facets = useMemo(() => facetCounts(tasks, workflow), [tasks, workflow])
  const tagStamps = useTagStamps()
  // 来源筛选的 chip 只有 kind;外部来源的名字 / 字形盖在每条任务的 source 上 —— 取这一类的任意一条。
  const sourceByKind = useMemo(() => new Map(tasks.map((t) => [t.source.kind, t.source] as const)), [tasks])
  // 月历上"这天有安排"的小点 —— 真排期 + 重复预告(见 markedDays)。投影的范围按**当前这一格
  // 前后各 45 天**给:月历固定 42 格,这个范围恒能盖住屏幕上看得见的每一天;写死一个"未来一年"
  // 的地平线的话,往后翻几个月小点就会静默地消失。
  // ⚠️ 依赖里放的是 `dayKey`(今天 0 点)而不是 `now`:后者每次 render 都是新数字,memo 直接失效。
  const dayKey = new Date(now).setHours(0, 0, 0, 0)
  const marks = useMemo(() => {
    const anchor = Number.isFinite(w.from) ? w.from : dayKey
    const end = Number.isFinite(w.to) ? w.to : dayKey
    return markedDays(tasks, anchor - 45 * 86400000, end + 45 * 86400000)
  }, [tasks, w.from, w.to, dayKey])

  // 新建 = 开一张空白的详情,光标已经在标题里,直接打字就行。
  // 落盘的标题**不能真的是空的**(主进程 addTask 会把空标题兜成一个占位名),所以这里主动写成
  // 和详情面板 onBlur 那条兜底一模一样的 '未命名待办' —— 两处叫法不一致的话,建完什么都不改、
  // 只是点一下别处,清单行上的名字就会莫名其妙地换一个。
  const createTask = (): void => {
    void window.api.tasks.add({ title: '未命名待办', state: workflow.active[0] }).then((t) => {
      setSelectedId(t.id)
      setFreshId(t.id)
    })
  }
  // 小组件那个 `+` 打来的「开一张空白待办」—— 和你自己按「新建」走的是**同一个**
  // `createTask`,不是另一条平行实现(两条的话"未命名待办"这个名字迟早会在一边漂掉)。
  //
  // ⚠️ 依赖只盯 nonce,理由同上面 focus 那处。`createTask` 刻意**不**进依赖:它每次渲染
  //    都是新的一个,进去就等于每渲染一次建一条待办。
  useEffect(() => {
    if (!create) return
    createTask()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [create?.nonce])

  // `⌥M a a` 打来的「记待办」(见 props 上 `capture` 那段)。录入框已经开着(草稿还在)就只把焦点
  // 送回去 —— 它自己的同步 focus 只在 open 跳变那一拍跑。
  // ⚠️ 顺序:同一拍里面板从关到开时,上面 `active` 那个 effect 先 parkFocus 到清单,录入框的
  //    layout effect 在下一次提交才 focus —— 后者赢,焦点落在录入框里(探针钉着)。
  const captureTransient = useRef(false)
  useEffect(() => {
    if (!capture) return
    captureTransient.current = capture.transient
    if (fabOpen) document.querySelector<HTMLTextAreaElement>('.tp-qa__ta')?.focus({ preventScroll: true })
    else setFabOpen(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capture?.nonce])
  // 层被别的路关掉了(点录入框外面、秘书叫出来让位):这次临时录入作废,不然下次手动开着待办、
  // 收起录入框时会把整层一起收掉。录入框也一起收(草稿留着)—— 不收的话下次正经打开待办,
  // 迎面是一个上回没收的录入框。
  useEffect(() => {
    if (active) return
    if (captureTransient.current) setFabOpen(false)
    captureTransient.current = false
  }, [active])
  // 只露录入框 → 被摊开成整层(层还开着):从此按普通录入算,记完 / Esc 只收录入框。
  useEffect(() => {
    if (!captureOnly && active) captureTransient.current = false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [captureOnly])
  /** 这次录入是 `⌥M a a` 临时叫出来的:收尾交给 App(收回待办层),回 true。 */
  const endCapture = (): boolean => {
    if (!captureTransient.current) return false
    captureTransient.current = false
    onCaptureDone?.()
    return true
  }


  // 预告行的 key 必须带上那一刻:同一条待办在一周视图里会出现七次(每天一次),只用 id 做 key
  // 的话 React 会当成同一行,只画得出一条。
  const card = ({ task: t, ghostAt, est }: Item): React.ReactNode => (
    <TaskRow
      key={ghostAt === undefined ? t.id : `${t.id}@${ghostAt}`}
      task={t}
      workflow={workflow}
      compact={compact}
      selected={selectedId === t.id}
      isRunning={ghostAt === undefined && running?.task.id === t.id}
      {...(ghostAt === undefined && running?.task.id === t.id ? { clockStart: running.entry.start, clockOn: active } : {})}
      accumulatedMs={ghostAt === undefined ? taskTotalMs(clocks, t.id, now) : 0}
      anotherRunning={!!running}
      now={now}
      {...(ghostAt === undefined ? {} : { ghostAt })}
      search={search}
      projects={schedPrefs.projects}
      {...(ghostAt === undefined && dayShare?.has(t.id) ? { shareMin: dayShare.get(t.id) as number } : {})}
      {...(Number.isFinite(viewDay) ? { viewDay } : {})}
      {...(est ? { est } : {})}
      picked={ghostAt === undefined && picked.has(t.id)}
      onSelect={(e) => {
        if ((e.metaKey || e.ctrlKey) && ghostAt === undefined && bulkActions.length > 0) togglePick(t.id)
        else select(selectedId === t.id ? null : t.id)
      }}
    />
  )

  // ── 排期:FAB 加完 / 发 AI 请求 ─────────────────────────────────────────
  const onQuickAdded = (r: QuickAddResult): void => {
    setFabOpen(false)
    // `⌥M a a` 临时叫出来的:加完收回待办层,撤销条(连同撤销之后那句回执)改画在 App 那层。
    // 「加入并 AI 排期」不收:人要看草案。
    if (r.plan) {
      captureTransient.current = false
      onCaptureExpand?.()
    }
    const away = !r.plan && endCapture()
    const text = `加了 ${r.ids.length} 条待办`
    const discard = (): Promise<string | undefined> =>
      window.api.tasks
        .discardMany(r.ids)
        .then((x) => (x.kept > 0 ? `撤掉 ${x.removed} 条;${x.kept} 条已经有备注 / 计时,留着了` : undefined))
    if (away && onAppToast) {
      onAppToast({ text, undo: () => void discard().then((why) => why && onAppToast({ text: why })) })
    } else showToast({ text, undo: discard })
    if (r.plan) {
      setMode('board')
      setBoardOff(0)
      setPlanOpen(true) // 看板和 planBtn 挂出来之后弹层才画(见 planBtn 那句)
    }
  }
  /** 收起录入框。⌥M a a 临时叫出来的那次连待办层一起收,回 true。 */
  const closeFab = (): boolean => {
    setFabOpen(false)
    if (endCapture()) return true
    // 录入框在 .tv-body 外面(浮在面板上),收起时焦点会掉 body —— 停回清单。
    requestAnimationFrame(() => {
      if (focusHomeless()) parkFocus()
    })
    return false
  }
  /** 录入框里按了 ⌃C ⌃K。层也收了的那次提示画在外面,撤销就把录入框再叫出来一次。 */
  const onDraftDiscarded = (lines: number, putBack: () => void): void => {
    const away = closeFab()
    if (lines === 0) return
    const text = `放弃了 ${lines} 行草稿`
    const undo = (reopen: () => void) => (): void => {
      putBack()
      reopen()
    }
    if (away && onAppToast) onAppToast({ text, undo: undo(() => window.api.shortcuts.runCommand('capture-task')) })
    else showToast({ text, undo: undo(() => setFabOpen(true)) })
  }
  const runPlan = (req: Parameters<typeof window.api.tasks.planDraft>[0], days: number[]): void => {
    setPlanOpen(false)
    setMode('board')
    // 让看板这一屏盖住整个期间:起点那周 + 够不够两周。
    const first = days[0] ?? now
    const monOf = (ms: number): number => boardWeeks(ms, 0, 1)[0]?.[0] ?? dayStart(ms)
    setBoardOff(Math.round((monOf(first) - monOf(now)) / (7 * 86_400_000)))
    const last = days.at(-1) ?? first
    setBoardN(monOf(last) > monOf(first) ? 2 : 1)
    const thinking: BoardDraft = { status: 'thinking', days, pos: new Map(), reserve: new Map() }
    setDraft(thinking)
    void window.api.tasks
      .planDraft(req)
      .then((d) => setDraft(fromPlan(d, tasks)))
      .catch((e: unknown) =>
        setDraft({ ...thinking, status: 'error', error: `没排成:${e instanceof Error ? e.message : String(e)}` })
      )
  }
  const bWeeks = boardWeeks(now, boardOff, boardN)
  const bFirst = bWeeks[0]?.[0] ?? now
  const bLast = bWeeks.at(-1)?.[4] ?? now

  const chip = (key: FacetKey, v: string, label: React.ReactNode, count?: number): React.ReactNode => (
    <button
      key={key + v}
      type="button"
      className={`tv-chip${filter[key].includes(v) ? ' is-on' : ''}${count === 0 ? ' is-zero' : ''}`}
      onClick={() => toggleFacet(key, v)}
    >
      {label}
      {count !== undefined && <i>{count}</i>}
    </button>
  )
  const sourceChip = (kind: string, count: number): React.ReactNode => {
    const meta = sourceMeta(sourceByKind.get(kind) ?? kind)
    const Icon = meta.icon
    return chip(
      'sources',
      kind,
      <>
        <span className="tv-chip__ic" style={{ color: sourceTint(meta.tone) }}><Icon size={16} /></span>
        {meta.label}
      </>,
      count
    )
  }
  // 状态档 = 工作流的关键词 + 「等别人」。后者不是关键词(见 shared/tasks.ts),摆在活跃态之后、
  // 完成态之前 —— 它讲的是一条**未完成**的事为什么没进展。
  const stateFacetList = [...workflow.active, WAITING_FACET, ...workflow.done]
  // 来源词标签(会议/外部来源名/秘书…)排在真内容标签之后:实测用户 33 个标签里 31 个是这类词,
  // 摆在前面会把 SRE / 笔记 这种真正有用的挤到看不见(见 task-types 的 isProvenanceTag)。
  const tagList = [...facets.tags.keys()]
  // 标签 chip 右键 = 设成项目 / 取消项目(比稿页:「设置 › 待办;筛选浮层里右键标签也能设」)。
  // 不弹菜单:只有这一个动作,菜单多一步还得再点一下;toast 说清刚发生了什么,带撤销。
  const toggleProjectTag = (g: string): void => {
    const ps = schedPrefs.projects
    const was = ps.some((p) => p.tag === g)
    void window.api.tasks.setSchedPrefs({
      projects: was ? ps.filter((p) => p.tag !== g) : [...ps, { tag: g, color: nextSwatch(ps) }]
    })
    showToast({
      text: was ? `#${g} 不再是项目` : `把 #${g} 设成了项目`,
      undo: () => void window.api.tasks.setSchedPrefs({ projects: ps })
    })
  }
  const tagChip = (g: string): React.ReactNode => {
    const pj = schedPrefs.projects.find((p) => p.tag === g)
    return (
      <span
        key={'tags' + g}
        className="tv-chipwrap"
        title={pj ? '右键:取消项目' : '右键:设成项目'}
        onContextMenu={(e) => {
          e.preventDefault()
          toggleProjectTag(g)
        }}
      >
        {chip('tags', g, pj ? <ProjectPill project={pj} className="tv-chip__pill" /> : `#${g}`, facets.tags.get(g))}
      </span>
    )
  }
  // 清单顶上的项目快筛(见 task-scope 的 pickProjectTags)。刻意**不带条数**:现成的 facets.tags
  // 是按全部待办(含已完成、不分时间格)数的,摆在清单正上方会被读成"这一格里有几条"。
  const projTags = schedPrefs.projects.map((p) => p.tag)
  const projOn = filter.tags.filter((g) => projTags.includes(g))
  const pickProject = (tag: string | null, additive = false): void =>
    patchFilter({ ...filter, tags: pickProjectTags(filter.tags, projTags, tag, additive) })
  // 插件声明成图章的标签也只是复述一个事实(行里画成图章,不画 #标签),和来源词一起排到后面。
  // 来源词按 task-types 的 isProvenanceTag 认:核心的语义词,加上现有各来源自己报的名字(核心不写厂商名)。
  const provLike = (g: string): boolean =>
    isProvenanceTag(g, '') || [...sourceByKind.values()].some((src) => isProvenanceTag(g, src)) || tagStamps.some((s) => s.tag === g)
  const realTags = tagList.filter((g) => !provLike(g))
  const provTags = tagList.filter(provLike)

  return (
    // `is-off` = 已经离开今天 / 本周 → head 里多出「回到今天 / 本周」一颗。窄面板下靠它再收一档文字
    // (容器查询看不到这个状态,只能由类名带进去)。
    <div className={`tasksv${active ? '' : ' is-hidden'}${compact ? ' is-split' : ''}${(board ? boardOff !== 0 : off !== 0 && gran !== 'all') ? ' is-off' : ''}${board ? ' is-board' : ''}`}>
      <div className="tv-head">
        {/* 左组 `.tv-head__l` / 右组 `.tv-head__r`(2026-12-09):清单视图下两组**等分**剩余宽度,
            搜标题夹在中间就是 head 的正中 —— 跟左边日期标题多宽无关,切日 / 周 / 全部不跳
            (11-14 那次挪到右边贴「筛选」就是为了治"跳",这里换成等分,两头都要)。左组内容
            比半边宽时它按内容撑开,框往右让,不会盖住左边。窄面板的退法见 styles.css 那几档。 */}
        <div className="tv-head__l">
        {/* 视图开关(清单 / 排期)单独一组摆最左,后面跟当前视图自己的控件。两个视图的时间段
            控件排成同一个顺序、同一副样子:档位格子 → ‹ › → 日期 → 回到今天/本周。
            排期不是一档粒度,是另一种看法,所以不和日/周/全部挤一排(见 DECISIONS)。 */}
        <div className="tv-view seg-track" role="radiogroup" aria-label="视图" ref={viewSeg}>
          <button type="button" role="radio" aria-checked={!board} title="清单(⇧V 切换)" onClick={() => setMode('list')}>
            <IconViewList />
            <span className="tv-view__t">清单</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={board}
            title="排期看板:按天摆、拖动排先后、AI 排一段时间(⇧V 切换)"
            onClick={() => setMode('board')}
          >
            <IconViewBoard />
            <span className="tv-view__t">排期</span>
          </button>
        </div>
        {!board && (
          <div className="tv-seg seg-track" role="group" aria-label="时间粒度" ref={granSeg}>
            {GRANS.map((g) => (
              <button
                key={g.id}
                className={gran === g.id ? 'is-on' : ''}
                {...(gran === g.id ? { 'data-seg-on': '' } : {})}
                onClick={() => setScope({ gran: g.id, off: 0 })}
              >
                {g.label}
              </button>
            ))}
          </div>
        )}
        {board && (
          <>
            <div className="tv-seg seg-track" role="radiogroup" aria-label="看几周" ref={weeksSeg}>
              {([1, 2] as const).map((n) => (
                <button key={n} type="button" role="radio" aria-checked={boardN === n} className={boardN === n ? 'is-on' : ''} onClick={() => setBoardN(n)}>
                  {n} 周
                </button>
              ))}
            </div>
            <div className="tv-nav">
              <button title="上一周" aria-label="上一周" onClick={() => setBoardOff((o) => o - 1)}><IconLeft /></button>
              <button title="下一周" aria-label="下一周" onClick={() => setBoardOff((o) => o + 1)}><IconRight /></button>
            </div>
            <span className="tv-when-lbl" style={{ cursor: 'default' }}>
              {md(bFirst)} – {md(bLast)}
              <span className={`tv-when-rel${boardOff === 0 ? ' is-now' : ''}`}>{boardRel(boardOff)}</span>
            </span>
            {boardOff !== 0 && (
              <button className="tv-today" onClick={() => setBoardOff(0)}>
                <span className="tv-today__long">回到</span>本周
              </button>
            )}
            <div className="tp-seg">
              <button
                type="button"
                aria-pressed={boardDone}
                className={boardDone ? 'is-on' : ''}
                title={boardDone ? '隐藏已完成的' : '把排在当天、已经完成的也显示出来(列底置灰,不算进容量)'}
                onClick={() => setBoardDone(!boardDone)}
              >
                已完成
              </button>
            </div>
          </>
        )}
        {!board && gran !== 'all' && (
          <>
            <div className="tv-nav">
              <button title="上一个" aria-label="上一个" onClick={() => setScope(shiftScope(scope, -1))}><IconLeft /></button>
              <button title="下一个" aria-label="下一个" onClick={() => setScope(shiftScope(scope, 1))}><IconRight /></button>
            </div>
            <button
              ref={jumpBtn}
              className="tv-when-lbl"
              title="跳到某一天"
              onClick={() => (pop === 'jump' ? closePop() : openPopByClick('jump'))}
            >
              {w.title}
              <span className={`tv-when-rel${w.isNow ? ' is-now' : ''}`}>{w.rel}</span>
              <span className="tv-when-chev" aria-hidden="true">▾</span>
            </button>
            {off !== 0 && (
              // 「回到」两个字在窄面板下由 CSS 收掉(见 styles.css 的容器查询)—— 多这一颗按钮
              // 就会让整条 head 挤爆,而它是离开今天之后唯一的返回口,不能省掉整颗。
              //
              // ⚠️ **点完要把焦点交出去**:这颗按钮的出现条件(`off !== 0`)正是它自己要改的那个
              //    状态 —— 点下去它当场把自己从 DOM 上摘掉,而鼠标按下那一刻焦点就在它身上,
              //    于是掉到 body、层栈塌成 `['global']`(head 在 `.tv-body` 外面,清单那个
              //    焦点守门人看不见它)。交给隔壁那颗跳转按钮:它讲的是同一件事("现在在看哪
              //    一天"),而且刚被改成「今天」,落在那儿等于顺手指了一下结果。
              //    ✕ 清空搜索那颗是同一个形状,它早就自己 `qInput.focus()` 了。
              <button
                className="tv-today"
                onClick={() => {
                  setScope({ gran, off: 0 })
                  jumpBtn.current?.focus()
                }}
              >
                <span className="tv-today__long">回到</span>今天
              </button>
            )}
          </>
        )}
        </div>
        {board && (
          <>
            <span className="tv-sp" />
            <button
              ref={setPlanBtn}
              type="button"
              className="tp-btn tp-btn--ai"
              disabled={draft?.status === 'thinking'}
              onClick={() => setPlanOpen((v) => !v)}
            >
              <IconSparkle />
              {/* 草案摊着的时候这颗就是「再排一次」(同比稿页);弹层里的期间 / 范围照旧可改。 */}
              {draft?.status === 'ready' ? '重新排' : 'AI 排期'}
            </button>
          </>
        )}
        {!board && (
          <>
        {/* 搜标题(2026-09-02 从筛选浮层里搬出来)。**它不在浮层里** —— 搬走之后待办是整块主区,
            head 上空得下,而搜索是这排里唯一"边打字边看结果"的东西:关在浮层里等于每敲一个词
            都要先点开一次。状态/来源/标签还留在浮层,它们是**选一次就走**的开关,不一样。
            位置:**head 正中**(2026-12-09),靠左右两组等分钉住,见 head 开头那段注释。
            11-14 曾挪到右边贴「筛选」—— 当时两个 `.tv-sp` 夹着它,位置跟着左边那组控件的宽度走,
            日 / 周 / 全部三档实测 x 是 750 / 784 / 662,切一下档位框就跳一下。

            2026-09-10:这个框里也认 `#标签`(见 task-scope.ts 的 parseSearchQuery)——
            `#AI #LOG 运维` = 同时带 AI、LOG 两个标签且标题含「运维」,`#AI` 单独一个词就是
            只筛标签、标题任意。放在 placeholder 里提示一下,不然这条只有读源码才会发现。 */}
        <label className="tv-search tv-search--head">
          <IconSearch />
          <input
            ref={qInput}
            /* ⌘F 的落点(2026-09-04)。待办这一层**不开那条查找栏** —— 它自己就有这个框,
               再叠一条是同一块面板上两个搜索框各持一个光标,而 2026-09-02 把这个框从筛选
               浮层搬出来时踩的正是这件事(见上面那段注释的最后一条)。
               ⚠️ 用 data 属性而不是让 App 去 querySelector('.tv-search--head input'):
                  类名是**样式**的名字,改个皮肤就可能动;这个属性是**契约**,改它会在
                  find-anchors.test.tsx 里当场红。别的面板要接 ⌘F 也照这个加一个。 */
            data-find-input="tasks"
            value={filter.q}
            placeholder="搜标题,或 #标签"
            aria-label="搜标题,支持 #标签"
            onChange={(e) => patchFilter({ ...filter, q: e.target.value })}
            // ↓ / ⌃N / ⏎ = **从框里进清单**。这一条是"打开就落在框里"的配套:光标在输入框里时
            // 裸键一律让路(use-keymap 的 shouldYield),不给一条出路的话 n/p/c/t/s 那一套
            // 得先用鼠标点一下清单才活 —— 而那正是键盘用户会当成"键位坏了"的样子。
            // 只认**往下**:↑ 在单行输入框里是"回到行首"那类原生行为,抢掉它没有好处。
            onKeyDown={(e) => {
              // ⚠️ **输入法组合中一律放行**。中文打到一半时 ⏎ 是"确认候选词"、↓ 是"翻候选"
              //    (两记都带 `isComposing`)—— 抢掉的话搜个中文词根本敲不完,而且看着像
              //    "回车怎么把我踢到清单去了"。同 cancel-stack / 对话输入框那几处的判断。
              if (e.nativeEvent.isComposing) return
              const down = e.key === 'ArrowDown' || e.key === 'Enter' || listNavKey(e.nativeEvent) === 'next'
              if (!down) return
              e.preventDefault()
              // 落点同 n:有选中那条就落在它上面,否则第一行(见 moveCard)。
              moveCard('next')
            }}
          />
          {/* 清掉这个词。**只在有词时才在**(占位不留空按钮:一颗点下去什么都不发生的 × 比
              没有更糟)。清完把光标送回框里 —— 你按它是想换个词搜,不是想离开这儿。
              `tabIndex={-1}`:Tab 从框里出去该到「筛选」,不该先卡在这颗上。
              ⚠️ 2026-09-24 起它是「撤掉这个词」**唯一**的一步操作 —— Esc 改成了"退回清单"
                 (见上面那记 INLINE 取消),所以这颗按钮不能再当可有可无的冗余入口删掉。
                 (原先括号里还记着另一条「打开待办时那次整段选中、直接重打」,3ee7349e 起打开
                 落在清单上、不再选中旧词,那条已经没了。) */}
          {filter.q !== '' && (
            <button
              type="button"
              className="tv-search__x"
              tabIndex={-1}
              aria-label="清掉搜索词"
              title="清掉搜索词"
              onClick={() => {
                patchFilter({ ...filter, q: '' })
                qInput.current?.focus()
              }}
            >
              ✕
            </button>
          )}
        </label>
        <div className="tv-head__r">
        <button
          ref={filterBtn}
          className={`tv-filtbtn${nFacet ? ' is-on' : ''}`}
          onClick={() => (pop === 'filter' ? closePop() : openPopByClick('filter'))}
        >
          <IconFilter /><span className="tv-filtbtn__t">筛选</span>{nFacet > 0 && <b>{nFacet}</b>}
        </button>
        {/* 回收站。**不随 `trashed.length` 有无条件渲染**(同 filterBtn 不随 `nFacet` 有无
            渲染是一个道理)——popover 开着的时候把最后一条恢复/彻底删除掉,按钮要是跟着
            这一下从 DOM 上消失,`trashBtn.current` 当场变 null,下面 `pop === 'trash'` 那块
            popover 的 `anchor` 就没了,整层会在你操作的那一刻被硬生生拽掉。空的时候只是
            角标不出现,同 `nFacet === 0` 时「筛选」按钮上不出现数字一样。 */}
        <button
          ref={trashBtn}
          className={`tv-trashbtn${trashed.length > 0 ? ' is-on' : ''}`}
          title="回收站"
          onClick={() => (pop === 'trash' ? closePop() : openPopByClick('trash'))}
        >
          <IconTrash /><span className="tv-trashbtn__t">回收站</span>{trashed.length > 0 && <b>{trashed.length}</b>}
        </button>
        </div>
          </>
        )}
        {/* ⚠️ 这儿**不放关闭按钮**(2026-08-18 加过一颗 `.tv-close`,当天就撤了 —— 别写回来)。
            退出这一层只走 Esc(App.tsx 的 useCancelable,档位 PANEL)。head 上这一排全是
            "看哪一段"的开关,混一颗"不看了"进来是另一类东西,而且挨着「＋ 新建」容易误点。
            2026-11-09:「＋ 新建」也撤了 —— 记待办走右下角的录入框(a)。 */}
      </div>
      {/* 范围说明自成一行,**不在 `.tv-head` 里** —— head 一旦允许换行,「＋ 新建」在窄面板下
          就会被挤到第二行、白占一整行(实测 487px 就发生了)。「明天」里看不到逾期是刻意的,
          不说的话读作漏了。 */}
      {!board && gran === 'day' && off !== 0 && (
        <div className="tv-hint">
          {off < 0
            ? '过去的日子:显示排在那天的、那天完成的、那天记过时间的。'
            : '未来的日子:排在那天的事 + 重复的预告 —— 逾期和「随时」留在今天。'}
        </div>
      )}
      {/* ⚠️ 这两块浮层的 `onClose` / `onPick` 用的是**裸** `setPop(null)`,不是 `closePop()` ——
          差别是它们**留着 `popBack`**,好让那个 effect 把焦点还回去。`closePop()` 专给
          "再按一次那记键 / 再点一次那颗按钮"那条路(焦点此刻就在要还的那个东西上,还等于抢)。 */}
      {pop === 'jump' && jumpBtn.current && (
        <AnchoredPopover anchor={jumpBtn.current} className="tv-pop tv-pop--cal" onClose={() => setPop(null)}>
          <MonthGrid
            view={new Date(Number.isFinite(w.from) ? w.from : now)}
            onView={(d) => setScope(scopeForDay(gran, d.getTime(), now))}
            isOn={(d) => d.getTime() >= w.from && d.getTime() <= w.to}
            onPick={(d) => {
              setScope(scopeForDay(gran, d.getTime(), now))
              setPop(null)
            }}
            marks={marks}
          />
        </AnchoredPopover>
      )}

      {pop === 'filter' && filterBtn.current && (
        <AnchoredPopover anchor={filterBtn.current} className="tv-pop" align="right" onClose={() => setPop(null)}>
          <div className="tv-pop__grp">
            <b>状态</b>
            <div className="tv-pop__row">
              {stateFacetList.map((s) =>
                chip('states', s, <span className={`tv-chip__st ${s === WAITING_FACET ? 'is-waiting' : stateClass(s, workflow)}`}>{s}</span>, facets.states.get(s) ?? 0)
              )}
            </div>
          </div>
          <div className="tv-pop__grp">
            <b>优先级</b>
            <div className="tv-pop__row">
              {/* 和行上那枚 cookie 长得一样(`tv-prio--a` 那条色规则两边共用)—— 用户是照着行上
                  看到的 `#A` 来点这一档的,两处不同形会让人以为筛的是别的东西。
                  「没标」排在 A/B/C 之后、自成一档,理由在 shared/tasks.ts 的 NO_PRIORITY_FACET。 */}
              {PRIORITIES.map((p) =>
                chip('prios', p, <span className={`tv-chip__prio tv-prio--${p.toLowerCase()}`}>#{p}</span>, facets.prios.get(p) ?? 0)
              )}
              {chip('prios', NO_PRIORITY_FACET, NO_PRIORITY_FACET, facets.prios.get(NO_PRIORITY_FACET) ?? 0)}
            </div>
          </div>
          <div className="tv-pop__grp">
            <b>来源</b>
            <div className="tv-pop__row">{[...facets.sources].map(([k, n]) => sourceChip(k, n))}</div>
          </div>
          {tagList.length > 0 && (
            <div className="tv-pop__grp">
              <b>标签</b>
              <div className="tv-pop__row">
                {realTags.map(tagChip)}
                {provTags.map(tagChip)}
              </div>
              {provTags.length > 0 && <span className="tv-pop__note">后面几个只是把来源再说一遍 —— 用上面那行「来源」更准。</span>}
              <span className="tv-pop__note">右键一个标签,把它设成项目(或取消)。</span>
            </div>
          )}
          {/* ⚠️ 「搜标题」**不在这儿**了(2026-09-02 搬到 head 中央,见那处注释)。别写回来 ——
              同一个 `filter.q` 两个输入框会各自持有光标,而值是同一个:在浮层里打字,head 里
              那个的选区就没了。 */}
        </AnchoredPopover>
      )}

      {/* 回收站 —— 故意不按当前时间窗/搜索词筛(`trashed` 那处算的时候已经写了理由):
          这儿要答的是"我删过什么",不是"现在该操心什么"。 */}
      {pop === 'trash' && trashAnchor && (
        <AnchoredPopover anchor={trashAnchor} className="tv-pop tv-pop--trash" align="right" onClose={() => setPop(null)}>
          <div ref={trashBox} tabIndex={-1} onKeyDown={trashKey}>
          {trashed.length === 0 ? (
            <div className="tv-pop__note">回收站是空的</div>
          ) : (
            <>
              <div className="tv-trash__list">
                {trashed.map((t) => (
                  <div key={t.id} className="tv-trash__row">
                    <div className="tv-trash__info">
                      <span className="tv-trash__title">{t.title || '(无标题)'}</span>
                      <span className="tv-trash__at">{fmtDate(t.deletedAt)} {fmtTime(t.deletedAt)}</span>
                    </div>
                    <div className="tv-trash__ops">
                      <button
                        type="button"
                        className="tv-trash__restore"
                        onClick={() => restoreTask(t)}
                      >
                        恢复
                      </button>
                      <ArmedAction
                        label="彻底删除"
                        confirmLabel="确认彻底删除"
                        className="tv-trash__wipe"
                        onConfirm={() => void window.api.tasks.removePermanent(t.id)}
                      />
                    </div>
                  </div>
                ))}
              </div>
              <div className="tv-trash__foot">
                <ArmedAction
                  label="清空回收站"
                  confirmLabel={`确认清空(${trashed.length} 条)`}
                  className="tv-trash__empty"
                  onConfirm={() => void window.api.tasks.emptyTrash()}
                />
              </div>
            </>
          )}
          </div>
        </AnchoredPopover>
      )}

      {/* 「正在筛」—— 条件藏在浮层里,但**生效中的条件永远摊在这儿**。没有它,一个记在
          localStorage 里的筛选条件会让你下次打开时对着一个短列表以为待办丢了。

          ⚠️ 判据是 `nFacet` 而不是 `nFilter`,而且**搜索词不在这儿摊**(2026-09-02):它已经
             白纸黑字写在 head 那个框里、旁边就是清掉它的 ×,再摊一遍就是同一个词在屏幕上
             出现两次。上面那条「怕你以为待办丢了」的理由对它不成立 —— 它自己就是可见的。
             所以只筛了一个词时这一整条不出现(不然会是一条只有「正在筛 … 全部清除」的空行)。 */}
      {!board && nFacet > 0 && (
        <div className="tv-active">
          <span className="tv-active__k">正在筛</span>
          {filter.states.map((s) => chip('states', s, s))}
          {/* 「没标」原样写,A/B/C 前面带 `#` —— 摊在这儿的东西要能对上行里那枚 cookie。 */}
          {filter.prios.map((p) => chip('prios', p, p === NO_PRIORITY_FACET ? p : `#${p}`))}
          {filter.sources.map((s) => chip('sources', s, sourceMeta(sourceByKind.get(s) ?? s).label))}
          {filter.tags.map((g) => {
            const pj = schedPrefs.projects.find((p) => p.tag === g)
            return chip('tags', g, pj ? <ProjectPill project={pj} className="tv-chip__pill" /> : `#${g}`)
          })}
          {/* 「全部清除」照旧把搜索词一起清掉(EMPTY_FILTER)—— 它说的是"全部",
              而此刻框里那个词也是生效中的条件之一。 */}
          <button className="tv-clear" onClick={() => patchFilter(EMPTY_FILTER)}>全部清除</button>
        </div>
      )}

      {/* 前缀键 ⌥M a j 的落点(见 ui-shared 的 focusRegion)。
          ↑↓ / ⌃N ⌃P 走行,Enter 展开详情。光标是**焦点**不是 selectedId —— 选中会把详情栏
          推出来、把清单挤成紧凑版(compact = !!selected),按住 ↓ 划过去等于让整块界面抽搐。
          与文件树同一个契约,与 Git 改动列表刻意不同(那边选中只是换一份 diff,便宜)。 */}
      <div
        className="tv-body"
        data-focus-region="tasks"
        ref={bodyRef}
        tabIndex={-1}
        // 焦点守门人的两个输入(见上面 hadFocus 那段):进来记一笔"人在这儿 + 停在第几行",
        // 出去时**只有真的去了别处**才销账 —— relatedTarget 为 null 恰恰是"那个节点被拆了 /
        // 窗口失焦",而前者正是要接住的那一种,销了账就接不住了。
        // 用 React 的 onFocus/onBlur(底下是会冒泡的 focusin/focusout),不用自己 addEventListener。
        onFocus={(e) => {
          hadFocus.current = true
          lastInDetail.current = !!e.target.closest('.tv-detail')
          // 时间栏的浮层 portal 在外面,React 的 focus 事件照样冒到这儿 —— 在它里头也算「人在时间栏」。
          lastInTime.current = !!e.target.closest('.tc, .tc-pop')
          if (e.target !== timeHold.current) timeHold.current = null
          if (e.target.classList.contains('tc-b')) lastSlot.current = slotsIn(e.target.closest('.tc') as HTMLElement).indexOf(e.target)
          if (follow.current && e.target.dataset.tid !== follow.current.id) follow.current = null
          const at = cardRows().indexOf(e.target)
          if (at < 0) return
          lastRow.current = at
          lastTid.current = e.target.dataset.tid
        }}
        // 按了别的键:不再「跟着刚改的那一条」了(见 follow),也不再等着进时间栏。单按修饰键不算。
        onKeyDownCapture={(e) => {
          const chain =
            (e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) ||
            ['Shift', 'Control', 'Alt', 'Meta'].includes(e.key) ||
            emacsCommandFor(e.nativeEvent, 'tasks') === 'undo'
          if (chain) return
          follow.current = null
          wantTime.current = false
        }}
        onBlur={(e) => {
          if (e.relatedTarget instanceof Node && !bodyRef.current?.contains(e.relatedTarget)) {
            hadFocus.current = false
          }
        }}
        onKeyDown={(e) => {
          // 时间栏的浮层里按的键(同样是冒上来的)不归清单:n 会把光标拽到清单上、浮层跟着关掉。
          if ((e.target as HTMLElement).closest('.tc-pop')) return
          // ① 裸键(n / p / g / ⇧G / ⏎)走分层表。输入框让路、修饰键排除都在里头,
          //    这块面板不用自己记得 —— 那正是把它收进分发器的理由。
          keymap.onKeyDown(e)
          if (e.defaultPrevented) return
          // ② ⌃N / ⌃P 那半边。它们**带修饰键**,所以进不了裸键表(裸键的定义就是不带修饰键),
          //    但它们和 n / p 是同一件事 —— 落到同一个 moveCard 上,不是第二份实现。
          // ⚠️ 得单独补一道 shouldYield:①的裸键分发已经在 use-keymap.ts 里为可编辑区域让路了,
          //    但那道闸不覆盖这半边(方向键/⌃N⌃P 走的是另一条判断)。TaskDetail 的 MDXEditor
          //    就挂在这同一个 .tv-body 容器下,编辑器里按 ⌃N 不该被这儿当成"选下一条待办"。
          if (shouldYield(e.target)) return
          // ⌃S / ⌃R = 在这块面板里找,同 `/`;⌃/ = 撤最近一次待办改动。输入法组字中的不抢。
          if (e.nativeEvent.keyCode !== 229 && !e.nativeEvent.isComposing) {
            const find = isearchCommandFor(e.nativeEvent, 'tasks')
            if (find || emacsCommandFor(e.nativeEvent, 'tasks') === 'undo') {
              e.preventDefault()
              if (find) findInPanel()
              else undoLast()
              return
            }
          }
          // ③ ⌃V / ⌃⇧V 翻一屏。⚠️ `stopPropagation` 不能省:`useEmacsPaging` 挂在 window 上,
          //    不拦的话它会在光标已经翻过一屏之后**再滚一屏**。上面那道 shouldYield 让路时
          //    刻意不拦 —— 焦点在详情的编辑器里时,让 window 那道监听照旧滚清单,是原有行为。
          const pageDir = pageScreenDir(e.nativeEvent)
          if (pageDir) {
            e.preventDefault()
            e.stopPropagation()
            const n = takeOptionalArg() // ⌃U N ⌃V 是 N 行,不是 N 屏
            if (n === null) pageCard(pageDir)
            else moveCard(pageDir === 1 ? 'next' : 'prev', n)
            return
          }
          // 看板上 ⌥↑ ⌥↓ 是挪卡(见单键表),不是走行。
          const nav = board && e.altKey ? null : listNavKey(e.nativeEvent)
          if (!nav) return
          e.preventDefault()
          moveCard(nav, takeArg())
        }}
      >
        {/* 勾掉一条时那张卡从「今天」飞到「已完成」—— ref 挂在**整条流**上(而不是每个分段),
            两个分段都在它下面,FLIP 才追得到跨分段的那一段位移(约定见 motion.ts 的 `useFlip`)。 */}
        {board && (
          <TaskBoard
            tasks={tasks}
            workflow={workflow}
            prefs={schedPrefs}
            now={now}
            weeks={bWeeks}
            draft={draft}
            setDraft={setDraft}
            selectedId={selectedId}
            onSelect={(id) => select(selectedId === id ? null : id)}
            onDragBegin={() => {
              if (!boardSide) select(null)
            }}
            onToast={showToast}
            showDone={boardDone}
            weekendOpen={boardWkend}
            onWeekendOpen={setBoardWkend}
            onDayMenu={(day, el) => setDayMenu({ day, el })}
          />
        )}
        {dayMenu && <DayCalMenu day={dayMenu.day} anchor={dayMenu.el} onClose={() => setDayMenu(null)} />}
        {board && selected && !boardSide && (
          <TaskQuickDetail
            key={selected.id}
            task={selected}
            workflow={workflow}
            snapshot={snapshot}
            now={now}
            onClose={closeQuick}
            // 「完整详情 ↗」:不切视图,在看板右边拉开完整详情侧栏(带备注编辑器)。
            onOpenFull={() => setBoardSide(true)}
          />
        )}
        {!board && peek && peekTask && peekAnchor && (
          <TaskQuickDetail
            key={peekTask.id}
            task={peekTask}
            workflow={workflow}
            snapshot={snapshot}
            now={now}
            anchor={peekAnchor}
            onClose={closePeek}
            // 「完整详情 ↗」:清单模式右边那一列翻到详情(选中它,同点清单里的一行)。
            onOpenFull={() => {
              setPeek(null)
              select(peekTask.id)
            }}
          />
        )}
        {!board && (
        <div
          className="tv-stream"
          ref={cardFlip}
          // 清单行 ↔ 时间栏上的钟互相点亮(悬停哪一条,轴上它的钟就亮)。委托在整条流上,不进每一行。
          onMouseOver={(e) => setLinkTid((e.target as HTMLElement).closest<HTMLElement>('.tv-card[data-tid]')?.dataset.tid ?? null)}
          onMouseLeave={() => setLinkTid(null)}
          // 从时间栏拖来的「待对账」块:经过哪一行就在那一行上写「松手 = 这 N 分钟算给它」,松手就记上。
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes(SEG_MIME)) return
            const row = (e.target as HTMLElement).closest<HTMLElement>('.tv-card[data-tid]')
            if (row !== dropRow.current) {
              clearDrop()
              dropRow.current = row
              const d = dragSlot.current
              const min = d ? (d.group ?? [d.slot]).reduce((n, x) => n + x.minutes, 0) : 0
              if (row && d) row.setAttribute('data-drop', `松手 = 这 ${fmtMinutes(min)}算给它`)
            }
            if (!row) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'link'
          }}
          onDragLeave={(e) => {
            if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) clearDrop()
          }}
          onDrop={(e) => {
            const tid = dropRow.current?.dataset.tid
            const d = dragSlot.current
            clearDrop()
            if (!tid || !d || !e.dataTransfer.types.includes(SEG_MIME)) return
            e.preventDefault()
            const title = tasks.find((t) => t.id === tid)?.title ?? '这件待办'
            // 撤销:把主进程回的 undo 原样送回去(删掉刚记的那几条钟),结果再 toast 一句。
            const undoOf = (u: LedgerUndo | undefined): { undo?: UndoRun } =>
              u
                ? {
                    undo: () =>
                      runUndo(u).then((t) => {
                        showToast({ text: t })
                        return undoTrouble(t)
                      })
                  }
                : {}
            if (d.group) {
              const min = d.group.reduce((n, x) => n + x.minutes, 0)
              void applyMany(d.day, d.group.map((x) => ({ segmentId: x.id, action: 'assign', taskId: tid }))).then((r) =>
                showToast({ text: manyText(r, `${fmtMinutes(min)}算给了「${title}」`), ...undoOf('error' in r ? undefined : r.undo) })
              )
            } else {
              void applyOne(d.day, { segmentId: d.slot.id, action: 'assign', taskId: tid }).then((r) =>
                showToast(r.ok ? { text: `${fmtMinutes(d.slot.minutes)}算给了「${title}」`, ...undoOf(r.undo) } : { text: `没记上:${r.reason}` })
              )
            }
          }}
        >
          {/* 项目快筛:点一个只看它(再点取消),⌘/⌃ 点多选。没设项目就整条不在。 */}
          {schedPrefs.projects.length > 0 && (
            <div className="tv-projbar" role="group" aria-label="按项目筛选">
              <button type="button" className={`tv-chip${projOn.length === 0 ? ' is-on' : ''}`} aria-pressed={projOn.length === 0} onClick={() => pickProject(null)}>
                全部
              </button>
              {schedPrefs.projects.map((p) => {
                const on = projOn.includes(p.tag)
                return (
                  <button
                    key={p.tag}
                    type="button"
                    className={`tv-chip${on ? ' is-on' : ''}`}
                    aria-pressed={on}
                    aria-label={`只看「${p.tag}」`}
                    title={on ? '再点取消;⌘/⌃ 点可以多选' : `只看「${p.tag}」;⌘/⌃ 点可以多选`}
                    onClick={(e) => pickProject(p.tag, e.metaKey || e.ctrlKey)}
                  >
                    <ProjectPill project={p} className="tv-chip__pill" />
                  </button>
                )
              })}
            </div>
          )}
          {/* 秘书猜的项目标签(只是建议,核对了才写)。没有就整条不在。 */}
          <ProjectGuessStrip tasks={tasks} guesses={projectGuesses} projects={schedPrefs.projects} onToast={showToast} />
          {!anyTasks && (
            <div className="tv-empty empty-state empty-state--panel">
              {hiddenByFilter > 0 ? (
                <>
                  <b>这个范围里有 {hiddenByFilter} 条,被筛选挡住了。</b>
                  <br />
                  不是没有待办 —— 是条件太窄。
                  <button onClick={() => patchFilter(EMPTY_FILTER)}>清掉筛选条件</button>
                </>
              ) : tasks.length === 0 ? (
                '还没有待办 —— 按 a 或点右下角的 +,一行一条地记。'
              ) : gran === 'all' ? (
                '没有未完成的待办。'
              ) : (
                `${w.rel || w.title}没有安排。`
              )}
            </div>
          )}
          {sects.map((s) =>
            s.items.length > 0 ? (
              <section key={s.key} className={`tv-sect tv-sect--${s.kind}`}>
                <div className="tv-sect-h">
                  {/* 标题字单独包一层:手账皮把它做成彩色索引贴(手账皮插件的 CSS),别的皮这层没样式 */}
                  <SectDot kind={s.kind} /><span className="tv-sect-t">{s.label}</span> <span className="tv-sect-n">{s.items.length}</span>
                  {capSect === s.key && todayLoad && (
                    <span className="tv-sect-cap" title="今天:每天容量 − 会议 = 可排;已排 = 排在今天、估过时的待办">
                      <span className="tv-sect-cap__txt">
                        会 {fmtEffort(todayLoad.load.blockMin) || '0m'} · 活 {fmtEffort(todayLoad.load.workMin) || '0m'} ·{' '}
                      </span>
                      <LeftLabel left={todayLoad.load.freeMin} />
                      <CapBar load={todayLoad.load} segs={todayLoad.segs} thin />
                    </span>
                  )}
                </div>
                <div className="tv-sect-list" style={pcolStyle}>{s.items.map(card)}</div>
              </section>
            ) : null
          )}
          {doneTasks.length > 0 && (
            <section className="tv-sect tv-sect--node tv-sect--done">
              <button className="tv-sect-h tv-sect-h--btn" onClick={() => setDoneOpen((v) => !v)}>
                <SectDot kind="node" /><span className="tv-sect-t">已完成</span> <span className="tv-sect-n">{doneTasks.length}</span>
                <span className="tv-sect-chev">{doneOpen ? '▾' : '▸'}</span>
              </button>
              {doneOpen && <div className="tv-sect-list" style={pcolStyle}>{doneTasks.map((t) => card({ task: t }))}</div>}
            </section>
          )}
          {anyTasks && hiddenByFilter > 0 && (
            <div className="tv-hidden-note">另有 {hiddenByFilter} 条被筛选挡住了。</div>
          )}
        </div>
        )}

        {board && selected && sideOpen && (
          <aside className="tv-detail">
            <TaskDetail
              key={selected.id}
              task={selected}
              workflow={workflow}
              snapshot={snapshot}
              now={now}
              autoFocusTitle={freshId === selected.id}
              focusTags={focusTags}
              focusNotes={focusNotes}
              onClose={() => select(null)}
            />
          </aside>
        )}
        {/* 清单右边那一列(方案 A):时间栏 / 选中那条的详情,二选一。选中时顶上一排小 tab 可以
            切回时间栏看一眼(选中不丢);没选中就只有时间栏,不画 tab。 */}
        {!board && (showTime || showDetail) && (
          <aside className={`tv-side${showDetail ? ' is-detail' : ''}`}>
            {selected && sideOpen && (
              <div className="tv-side__tabs" role="tablist">
                <button type="button" role="tab" aria-selected={!showDetail} className={showDetail ? '' : 'is-on'} onClick={() => setSideTab('time')}>
                  时间
                </button>
                <button type="button" role="tab" aria-selected={showDetail} className={showDetail ? 'is-on' : ''} onClick={() => setSideTab('detail')}>
                  详情
                </button>
              </div>
            )}
            {showDetail && selected ? (
              <div className="tv-detail">
                <TaskDetail
                  key={selected.id}
                  task={selected}
                  workflow={workflow}
                  snapshot={snapshot}
                  now={now}
                  autoFocusTitle={freshId === selected.id}
                  focusTags={focusTags}
                  focusNotes={focusNotes}
                  onClose={() => select(null)}
                />
              </div>
            ) : (
              <TimeColumn
                active={active}
                snapshot={snapshot}
                day={tcDay}
                onDay={onTcDay}
                workSpans={schedPrefs.workSpans}
                totals={{ from: fromIso, to: toIso, label: gran === 'all' ? '全部' : w.rel || w.title }}
                projects={schedPrefs.projects}
                linkedTask={linkTid}
                onLinkTask={setLinkTid}
                onFocusTask={focusTaskRow}
                onDragSlot={(d) => {
                  dragSlot.current = d
                  if (!d) clearDrop()
                }}
                onToast={(text, undo) => showToast(undo ? { text, undo } : { text })}
                onPaint={onTimePaint}
              />
            )}
          </aside>
        )}
      </div>

      {/* `s`(计划)、⌃C ⌃D(截止)的日期弹层 —— 和详情栏那两行**同一个组件**(见 when-picker 的 WhenPopover
          导出注释)。锚在光标那一行上,所以它就贴着你正在看的那条弹出来。 */}
      {whenFor && whenTask && (
        <WhenPopover
          anchor={whenFor.anchor}
          field={whenFor.field}
          value={whenTask[whenFor.field] ? new Date(whenTask[whenFor.field] as string) : null}
          // ⚠️ 清空必须传 **null 而不是 undefined**:主进程用 `'scheduled' in o` 判断这次更新
          //    有没有碰这个字段,undefined 会被 JSON 序列化整个丢掉,于是"清除"变成"什么都没发生"
          //    (task-detail.tsx 的 setWhen 那条注释是同一件事)。
          onChange={(d) => editTask(whenTask, { [whenFor.field]: d ? d.toISOString() : null })}
          // 回焦交给 useReturnFocusOnClose(见它定义上那段注释)——这儿只管关。
          onClose={() => setWhenFor(null)}
        />
      )}

      {/* `t` 的状态快选弹层 —— 见 TaskStatePopover 定义上那段注释。*/}
      {stateFor && stateTask && (
        <TaskStatePopover
          anchor={stateFor.anchor}
          task={stateTask}
          workflow={workflow}
          // 回焦交给 useReturnFocusOnClose——这儿只管关。
          onClose={() => setStateFor(null)}
        />
      )}

      {/* `,` 的优先级快选弹层 —— 见 TaskPriorityPopover 定义上那段注释。*/}
      {prioFor && prioTask && (
        <TaskPriorityPopover
          anchor={prioFor.anchor}
          task={prioTask}
          // 回焦交给 useReturnFocusOnClose——这儿只管关。
          onClose={() => setPrioFor(null)}
        />
      )}

      {/* `⇧D` 的删除确认弹层 —— 见 TaskDeleteConfirm 定义上那段注释。*/}
      {delFor && delTask && (
        <TaskDeleteConfirm
          anchor={delFor.anchor}
          task={delTask}
          onDeleted={() => {
            if (selectedId === delTask.id) select(null)
          }}
          // 回焦交给 useReturnFocusOnClose——这儿只管关。
          onClose={() => setDelFor(null)}
        />
      )}

      {/* `e` 的预估快选弹层 —— 见 task-sched-pops.tsx。回焦交给 useReturnFocusOnClose。 */}
      {effFor && effTask && <TaskEffortPopover anchor={effFor.anchor} task={effTask} onClose={() => setEffFor(null)} />}

      {/* `X` 取消计时的确认。不问就删的话,一记误按把一下午的工时抹掉了。 */}
      {dropClock && running && (
        <ConfirmPop
          anchor={dropClock}
          hotkey="x"
          yes="取消计时"
          no="接着计"
          onYes={() => void cancelClock(running.task)}
          onClose={() => setDropClock(null)}
        >
          不要「{running.task.title}」这段计时了?已经计了 <ClockedSoFar start={running.entry.start} />,不留记录
        </ConfirmPop>
      )}

      {board && planOpen && planBtn && (
        <PlanPopover
          anchor={planBtn}
          tasks={tasks}
          workflow={workflow}
          prefs={schedPrefs}
          now={now}
          onClose={() => setPlanOpen(false)}
          onSubmit={runPlan}
        />
      )}

      <QuickAddFab
        open={fabOpen}
        onOpen={() => setFabOpen(true)}
        onClose={closeFab}
        onDiscard={onDraftDiscarded}
        prefs={schedPrefs}
        tasks={tasks}
        active={active}
        onAdded={onQuickAdded}
      />
      {picked.size > 0 && (
        <div className="tv-pickbar tp-glass" role="toolbar" aria-label="多选">
          <span className="tv-pickbar__n">已选 {picked.size} 条</span>
          {bulkActions.map((a) => (
            <button
              key={`${a.integrationId}:${a.id}`}
              type="button"
              className="btn btn--sm"
              onClick={() => {
                const ids = [...picked]
                setPicked(new Set())
                void runIntegBulk(a, ids)
              }}
            >
              {a.label}
            </button>
          ))}
          <button type="button" className="btn btn--sm btn--ghost" title="清空多选(Esc)" onClick={() => setPicked(new Set())}>
            取消
          </button>
        </div>
      )}
      {toast && (
        <UndoToast
          key={toast.n}
          text={toast.text}
          {...(toast.undo ? { onUndo: toast.undo } : {})}
          onDone={() => setToast((t) => (t?.n === toast.n ? null : t))}
        />
      )}

    </div>
  )
}

/**
 * ⚠️ 必须 memo:这块面板开过一次就常驻,藏着的时候也挂着,而 App 在对话流式输出时一直在重渲 ——
 *    不拦的话每次都把整块看板重算一遍。所以 App 传进来的回调也得是稳的(useCallback)。
 */
export default memo(TasksPane)
