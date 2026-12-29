// 待办排期的两处编辑入口:详情里的「项目 / 预估 / 跨天 / 钉住」几行,和清单上 `e` 弹出来的预估快选。
//
// 两处用**同一个** `EffortPicker` —— 预设那排(15m 30m 1h 2h 4h)和自由输入框,一处一个写法的话
// "裸数到底算分钟还是小时"迟早两边说法不一(比稿页早期就把裸数当小时,后来改成分钟)。

import { useEffect, useRef, useState } from 'react'
import type { OrgTask } from '../../shared/tasks'
import { EFFORT_PRESETS, fmtEffort, isBlockTask, isDateOnlyTask, isPinnedTask, isPlacedTask, parseEffort, spanOf } from '../../shared/task-capacity'
import { projectOf, withProject, type TaskProject } from '../../shared/task-sched'
import { isCalendarTask, isMirrorTask } from '../../shared/butler'
import { AnchoredPopover } from './ui-shared'
import { IconFolder } from './task-sched-ui'
import { ProjectGuessHint } from './task-project-guess-ui'
import { editTask } from './task-undo'
import { dayInfo } from '../../shared/workcal'
import { ymd, WD } from '../../shared/task-plan'

/** 写一次预估。`null` = 清掉(主进程用 `'effortMin' in o` 判断碰没碰这个字段,undefined 会被序列化丢掉)。 */
export function setEffort(task: OrgTask, min: number | null): void {
  editTask(task, { effortMin: min })
}

/**
 * 预设 + 自由输入。自由输入认 `2h` `1.5h` `90`(裸数 = 分钟)`1:30` `2h30m`,读不懂标红、不提交。
 * `keys` = 给预设编号(弹层里按 1-5 直接选;详情里不需要)。
 */
export function EffortPicker({
  value,
  onPick,
  keys,
  inputRef
}: {
  value: number | undefined
  onPick: (min: number | null) => void
  keys?: boolean
  inputRef?: React.Ref<HTMLInputElement>
}) {
  const [draft, setDraft] = useState('')
  const bad = draft.trim() !== '' && parseEffort(draft) === null
  const custom = value !== undefined && !(EFFORT_PRESETS as readonly number[]).includes(value)
  const commit = (): void => {
    if (!draft.trim()) return
    const m = parseEffort(draft)
    if (m === null) return
    setDraft('')
    onPick(m)
  }
  return (
    <div className="tp-pills">
      {EFFORT_PRESETS.map((m, i) => (
        <button key={m} type="button" className={`tp-pick${value === m ? ' is-on' : ''}`} onClick={() => onPick(m)}>
          {keys && <span className="tv-pop__key" aria-hidden="true">{i + 1}</span>}
          {fmtEffort(m)}
        </button>
      ))}
      <input
        ref={inputRef}
        className={`tp-in${bad ? ' is-err' : ''}`}
        value={draft}
        placeholder={custom ? fmtEffort(value as number) : '自定义'}
        title="2h、1.5h、90(分钟)、1:30、2h30m —— 回车确定"
        aria-label="自定义预估"
        aria-invalid={bad}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') {
            e.preventDefault()
            e.stopPropagation()
            commit()
          }
        }}
      />
      {value !== undefined && (
        <button type="button" className="tp-pick" title="清掉预估" onClick={() => onPick(null)}>
          {keys && <span className="tv-pop__key" aria-hidden="true">␣</span>}
          清除
        </button>
      )}
    </div>
  )
}

/**
 * `e` 的预估快选弹层 —— 形状照 tasks.tsx 的 `TaskPriorityPopover`(容器 tabIndex=-1 + 开局落焦点
 * + 在容器上接键):1-5 = 五档预设,空格 = 清除,Tab 进自由输入框。Esc 由 AnchoredPopover 收进统一取消链。
 */
export function TaskEffortPopover({ anchor, task, onClose }: { anchor: HTMLElement; task: OrgTask; onClose: () => void }) {
  const boxRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    boxRef.current?.focus()
  }, [])
  const pick = (m: number | null): void => {
    onClose()
    if ((task.effortMin ?? null) === m) return
    setEffort(task, m)
  }
  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tv-pop--eff" onClose={onClose}>
      <div
        ref={boxRef}
        className="tv-effs"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.target instanceof HTMLInputElement) return
          if (e.key === ' ') {
            e.preventDefault()
            pick(null)
            return
          }
          const i = Number(e.key) - 1
          const m = EFFORT_PRESETS[i]
          if (m === undefined) return
          e.preventDefault()
          pick(m)
        }}
      >
        <EffortPicker value={task.effortMin} onPick={pick} keys />
      </div>
    </AnchoredPopover>
  )
}

/**
 * 详情里的几行:项目、预估、跨天、钉住。
 *
 *  - **项目**对会议也开着:项目标签落 `userTags`(同步不碰),而且给一场会打上项目之后,主进程
 *    会记下"这个标题 → 这个项目",以后同名的会自动继承(main/task-sched-prefs.ts)。
 *  - **预估**不给会议 / 占时段的条目:它们本身就是时长,估一遍是重复劳动。
 *  - **跨天**给排了期的待办(只有日期、带钟点都算;§7.3:钟点由排期现算,未钉住的带钟点的也能跨天)。
 *    没排期的、会议形状的跨天无从谈起。
 *  - **钉住**(§7.1 第 4 条):钉住 = AI 排期和「重排」都不挪它,到点提醒也只给钉住的。日历来源 / 会议形状 /
 *    重复的恒视为钉住、不给切换 —— 它们的时间本来就不归排期管(日历 / 起止时刻 / 重复规则说了算)。
 */
/**
 * 详情里那行「已计时 45m · 还剩 1h15m」;超了就说超了多少(warn,不是 err:只是估偏了)。
 * 2026-11-14:前半截原来写 `0:45`(比稿页的样子),和后半截的 `1h15m` 一行两种格式 —— 而 `0:45`
 * 恰恰是 fmtEffort 那条注释说的"读着像钟点"。两半统一走 fmtEffort。
 */
function SpentRow({ effortMin, spentMs }: { effortMin: number; spentMs: number }) {
  const spentMin = Math.floor(spentMs / 60000)
  const left = effortMin - spentMin
  return (
    <div className="tv-frow">
      <span className="tv-frow__k">已计时</span>
      <span className="tp-spent">
        {fmtEffort(spentMin)} ·{' '}
        {left >= 0 ? (
          <>还剩 {fmtEffort(left) || '0m'}</>
        ) : (
          <span className="is-over">超出 {fmtEffort(-left)}</span>
        )}
      </span>
    </div>
  )
}

export function SchedDetailRows({
  task,
  projects,
  spentMs = 0
}: {
  task: OrgTask
  projects: readonly TaskProject[]
  /** 这条累计计时(含正在走的那段)。给了预估才用得上:「已计时 45m · 还剩 1h15m」。 */
  spentMs?: number
}) {
  const [menu, setMenu] = useState(false)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const cur = projectOf(task, projects)
  const effortable = !isCalendarTask(task) && !isBlockTask(task)
  const spannable = isPlacedTask(task)
  const span = spanOf(task)
  const setProject = (tag: string | null): void => {
    setMenu(false)
    editTask(task, { userTags: withProject(task.userTags, tag, projects) }, '项目')
  }
  return (
    <>
      {projects.length > 0 && (
        <div className="tv-frow">
          <span className="tv-frow__k">项目</span>
          <div className="tp-pills">
            <button ref={btnRef} type="button" className={`tp-pick${cur ? ' is-proj' : ''}`} onClick={() => setMenu((v) => !v)}
              style={cur ? { ['--pc' as string]: cur.color } : undefined}>
              {cur ? (
                <>
                  <span style={{ color: cur.color, display: 'inline-flex' }}><IconFolder /></span>
                  {cur.tag}
                </>
              ) : (
                '未归项目'
              )}
              <span aria-hidden="true">▾</span>
            </button>
            {/* 挂了两个项目标签的:行首只显示第一个,这儿明说一句,不然读者会以为第二个丢了。 */}
            {[...(task.userTags ?? []), ...task.tags].filter((g) => g !== cur?.tag && projects.some((p) => p.tag === g)).length > 0 && (
              <span className="tv-d-hint" style={{ margin: 0 }}>另挂了别的项目标签,行首显示这一个,后面跟「+N」</span>
            )}
            {/* 没归项目、秘书又猜了一个:跟在后面,点「是」就等于在菜单里选了它。 */}
            {!cur && <ProjectGuessHint task={task} projects={projects} />}
          </div>
          {menu && btnRef.current && (
            <AnchoredPopover anchor={btnRef.current} className="tv-pop" onClose={() => setMenu(false)}>
              <div className="tp-projmenu">
                {projects.map((p) => (
                  <button key={p.tag} type="button" onClick={() => setProject(p.tag)}>
                    <span style={{ color: p.color, display: 'inline-flex' }}><IconFolder /></span>
                    {p.tag}
                    {cur?.tag === p.tag && <span aria-hidden="true">✓</span>}
                  </button>
                ))}
                {cur && (
                  <button type="button" className="tp-none" onClick={() => setProject(null)}>
                    移出项目
                  </button>
                )}
              </div>
            </AnchoredPopover>
          )}
        </div>
      )}
      {effortable && (
        <div className="tv-frow">
          <span className="tv-frow__k" title="清单上按 e 也能设">预估</span>
          <EffortPicker value={task.effortMin} onPick={(m) => setEffort(task, m)} />
        </div>
      )}
      {effortable && task.effortMin ? <SpentRow effortMin={task.effortMin} spentMs={spentMs} /> : null}
      {spannable && (
        <div className="tv-frow">
          <span className="tv-frow__k" title="一件事连着做几个工作日。估时按天均分,每天占 1/N">跨天</span>
          <div className="tp-pills">
            {[1, 2, 3, 4, 5].map((n) => (
              <button
                key={n}
                type="button"
                className={`tp-pick${span === n ? ' is-on' : ''}`}
                onClick={() => editTask(task, { spanDays: n > 1 ? n : null })}
              >
                {n === 1 ? '当天' : `${n} 天`}
              </button>
            ))}
          </div>
        </div>
      )}
      <PinRow task={task} />
      {/* AI 排期留下的理由(OrgTask.planNote,用户 2026-11-09 要的「以后能看」)。只读 —— 是那次排期的事实,
          不是可编辑的字段;不想要了给一颗「清掉」。日期都按本地日历显示,和看板列头同一个口径。 */}
      {task.planNote && (
        <div className="tv-frow tv-frow--why">
          <span className="tv-frow__k">AI 理由</span>
          <div className="tp-whyrow">
            <span className="tp-whyrow__t">{task.planNote.why}</span>
            <span className="tp-whyrow__m">
              {shortDay(task.planNote.at)} 应用 · 排在 {shortDay(`${task.planNote.day}T00:00:00`)}
              {task.scheduled && !sameLocalDay(task.scheduled, `${task.planNote.day}T00:00:00`) && ' · 后来挪过'}
              <button
                type="button"
                className="tp-whyrow__x"
                title="清掉这条理由(不影响排期)"
                onClick={() => editTask(task, { planNote: null })}
              >
                清掉
              </button>
            </span>
          </div>
        </div>
      )}
    </>
  )
}

/**
 * 「钉住」一行。只在排了期(或已经钉着、要能取消)的待办上出现 —— 没日子的事钉住无从谈起。
 *
 * 不能切换的三类不给灰掉的按钮,而是纯文本 + 一句原因(同 task-detail.tsx 会议只读那半的做法:
 * 灰按钮还得让人猜为什么灰)。取消钉住送 `null`(主进程用 `'pinned' in o` 判碰没碰,undefined 会被序列化丢掉)。
 */
function PinRow({ task }: { task: OrgTask }) {
  if (!task.scheduled && task.pinned !== true) return null
  const lockedWhy = isMirrorTask(task)
    ? `时间归${task.mirror?.ownerName ?? '源头'}管`
    : isBlockTask(task)
      ? '有起止时刻,按会议算'
      : task.recurrence
        ? '日期归重复规则管'
        : null
  if (lockedWhy) {
    return (
      <div className="tv-frow">
        <span className="tv-frow__k">钉住</span>
        <div className="tp-pills">
          <span className="tp-spent">已钉住</span>
          <span className="tp-pin__hint">{lockedWhy},排期不挪它</span>
        </div>
      </div>
    )
  }
  const pinned = isPinnedTask(task)
  const set = (on: boolean): void => {
    if (on === pinned) return
    editTask(task, { pinned: on ? true : null })
  }
  // 没钉住又带着钟点的,点明那个钟点只是建议 —— §7.1 第 7 条之后它到点不再提醒,不说的话读者会以为提醒坏了。
  const clockHint = !pinned && !!task.scheduled && !isDateOnlyTask(task)
  return (
    <div className="tv-frow">
      <span className="tv-frow__k" title="钉住 = AI 排期和「重排」都不挪它,到点会提醒;手动拖动后仍然钉住">钉住</span>
      <div className="tp-pills">
        <button type="button" className={`tp-pick${pinned ? '' : ' is-on'}`} onClick={() => set(false)}>
          不钉
        </button>
        <button type="button" className={`tp-pick${pinned ? ' is-on' : ''}`} onClick={() => set(true)}>
          钉住
        </button>
        {clockHint && (
          <span className="tp-pin__hint">
            这个钟点只是建议:排期可能挪它,到点不提醒
          </span>
        )}
      </div>
    </div>
  )
}

function shortDay(iso: string): string {
  const d = new Date(iso)
  return `${d.getMonth() + 1}-${d.getDate()}`
}
function sameLocalDay(a: string, b: string): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString()
}

/**
 * 列头右键:人手标这一天休息 / 上班(写 userData/holidays-overrides.json,联网刷新不碰它)。
 * 菜单头念出这天现在算什么、依据是什么 —— 人要知道自己是在改官方安排还是改周末规则。
 */
export function DayCalMenu({ day, anchor, onClose }: { day: number; anchor: HTMLElement; onClose: () => void }): React.JSX.Element {
  const info = dayInfo(day)
  const work = info.kind === 'work' || info.kind === 'makeup'
  const what =
    info.kind === 'holiday' ? `${info.name ?? '休息'} · 放假` : info.kind === 'makeup' ? `${info.name ?? ''}补班` : info.kind === 'weekend' ? '周末' : '工作日'
  const src = info.source === 'manual' ? '你手动标的' : info.source === 'official' ? '国务院放假安排' : '这一年的安排还没收录,按周末算'
  const set = (v: { off: boolean; name?: string } | null): void => {
    onClose()
    void window.api.tasks.workcalSetOverride?.(ymd(day), v)
  }
  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tv-pop--daycal" role="menu" onClose={onClose}>
      <div className="gitmenu__head" title={src}>
        {ymd(day).slice(5)} 周{WD[new Date(day).getDay()]} · {what}
        <small>{src}</small>
      </div>
      {work ? (
        <>
          <button type="button" role="menuitem" className="gitmenu__item" onClick={() => set({ off: true, name: '年假' })}>
            这天请年假
          </button>
          <button type="button" role="menuitem" className="gitmenu__item" onClick={() => set({ off: true, name: '休息' })}>
            这天休息
          </button>
        </>
      ) : (
        <button type="button" role="menuitem" className="gitmenu__item" onClick={() => set({ off: false })}>
          这天要上班
        </button>
      )}
      {info.source === 'manual' && (
        <button type="button" role="menuitem" className="gitmenu__item" onClick={() => set(null)}>
          恢复默认
        </button>
      )}
    </AnchoredPopover>
  )
}
