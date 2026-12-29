// 排期看板上点一张卡 → 贴着那张卡弹出来的精简详情(用户 2026-11-09 在
// 比稿页选的方案 A)。
//
// 为什么不复用完整详情:那块是 flex 3 对看板 flex 1(styles.css 的 `.tasksv.is-split`),看板的列有
// 150px 最小宽度,于是被挤成横向滚动、一屏只剩一天半 —— 排期最需要「一眼看全周」的时候它把全周
// 拿走了。排期时也基本不改备注(用户原话),MDX 编辑器在这儿是纯负担。
//
// 放什么:排期会动的字段(标题、状态、计划、项目 / 预估 / 跨天、优先级)+ 只读的 AI 理由和备注前两行。
// 其余(截止、重复、标签、来源、等别人、备注编辑)一律「完整详情 ↗」—— 在看板右边拉开固定宽的完整详情侧栏,
// 不切视图(用户 2026-11-09:切去清单会丢掉看板)。
//
// ⚠️ 行组件全部复用完整详情那几个(WhenRow / SchedDetailRows),**不另写一份**:改期、预估、项目菜单
//    的写法和 null 清除那些坑都在它们里头,两份就会漂。
// ⚠️ 不抢焦点:开着的时候方向键照旧在卡片之间走(看板的 cardKey),浮卡跟着选中走。
// ⚠️ 挂在 body 上(portal),所以根上要打 `data-focus-region="tasks"` —— 不然焦点在标题框里时
//    Esc 认不出这是待办这一层的(cancel-stack 的 region 判据按 DOM 祖先找)。

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isMirrorTask } from '../../shared/butler'
import type { OrgTask, TasksSnapshot, TaskWorkflow } from '../../shared/tasks'
import { PRIORITIES } from '../../shared/tasks'
import { fmtDate, fmtTime, stateClass, taskTotalMs } from './task-types'
import { WhenRow } from './when-picker'
import { SchedDetailRows } from './task-sched-pops'
import { useFocusReturn } from './focus-return'
import { useSchedPrefs } from './use-sched-prefs'
import { changeState, editTask, trashTask } from './task-undo'

const W = 320
const GAP = 10
const EDGE = 8

/** 备注 → 两行只读预览用的纯文本(去掉 markdown 记号、图片、链接地址;只在本地显示)。 */
export function notePreview(md: string | undefined, max = 160): string {
  if (!md) return ''
  const s = md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function cardEl(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.tp-board .tp-card[data-bid="${CSS.escape(id)}"]`)
}

export function TaskQuickDetail({
  task,
  workflow,
  snapshot,
  now,
  onClose,
  onOpenFull,
  anchor
}: {
  task: OrgTask
  workflow: TaskWorkflow
  snapshot: TasksSnapshot
  now: number
  onClose: () => void
  /** 「完整详情 ↗」—— 在看板右边拉开完整详情侧栏。 */
  onOpenFull: () => void
  /**
   * 不贴看板的卡、改贴别的东西(2026-11-17:清单模式下时间栏上点一块钟、清单里又找不到那一条时,
   * 贴着那块钟弹它)。`el` 每次量位置时现取 —— 返回 null = 锚没了,浮卡藏起来;`bounds` 是可视范围
   * (锚滚出它就藏)。点外面关:除了浮卡自己和锚,点哪儿都关(再点同一块钟由调用方当成开关)。
   */
  anchor?: { el: () => HTMLElement | null; bounds: string }
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number; flip: boolean } | null>(null)
  const [title, setTitle] = useState(task.title)
  const [confirmDel, setConfirmDel] = useState(false)
  const prefs = useSchedPrefs()
  const mirrored = isMirrorTask(task)
  useEffect(() => setTitle(task.title), [task.title])

  // 贴着卡放:右边放不下翻到左边;上下夹在视口里。卡不在看得见的地方(换了周 / 滚出看板)就藏起来,
  // 不关 —— 翻回来还在。每次渲染都量一次,外加滚动 / 改窗口大小。
  const place = (): void => {
    const el = ref.current
    const a = anchor ? anchor.el() : cardEl(task.id)
    const view = document.querySelector<HTMLElement>(anchor ? anchor.bounds : '.tp-board')?.getBoundingClientRect()
    if (!el || !a || !view) return setPos((p) => (p === null ? p : null))
    const r = a.getBoundingClientRect()
    if (r.bottom < view.top || r.top > view.bottom || r.right < view.left || r.left > view.right) return setPos((p) => (p === null ? p : null))
    let left = r.right + GAP
    let flip = false
    if (left + W > window.innerWidth - EDGE) {
      left = r.left - GAP - W
      flip = true
    }
    left = Math.max(EDGE, left)
    const h = el.offsetHeight
    const top = Math.round(Math.max(EDGE, Math.min(r.top - 4, window.innerHeight - h - EDGE)))
    setPos((p) => (p && p.left === left && p.top === top && p.flip === flip ? p : { left, top, flip }))
  }
  useLayoutEffect(place)
  useEffect(() => {
    const on = (): void => place()
    window.addEventListener('scroll', on, true)
    window.addEventListener('resize', on)
    return () => {
      window.removeEventListener('scroll', on, true)
      window.removeEventListener('resize', on)
    }
  })

  // 点看板的空白处关;点别的卡由卡自己的 onClick 换选中(再点同一张 = 关),点浮卡里 / 它弹出的
  // 子弹层(那些也挂在 body 上,不在 .tp-board 里)都不算「外面」。
  useEffect(() => {
    const down = (e: MouseEvent): void => {
      const t = e.target as Element | null
      if (!t || ref.current?.contains(t)) return
      if (anchor) {
        // 浮卡弹出的子弹层(改期 .wp-pop、预估 / 项目菜单 .tv-pop)也挂在 body 上,点它们不算外面。
        if (anchor.el()?.contains(t) || t.closest('.tv-pop, .wp-pop')) return
        onClose()
        return
      }
      if (t.closest('.tp-board') && !t.closest('.tp-card')) onClose()
    }
    document.addEventListener('mousedown', down, true)
    return () => document.removeEventListener('mousedown', down, true)
  }, [onClose, anchor])

  // 关的时候焦点在浮卡里(或已掉到 body)→ 还给来处那张卡。掉到 body 会让层栈塌成 global,下一记
  // Esc 直接关掉整个待办面板(floater-registry.test.ts 守的就是这一类)。
  useFocusReturn(ref)
  // 兜底:来处那张卡的 DOM 可能已经换掉了 —— 在浮卡里改了「计划」,卡挪到别的列,React 换了节点,
  // useFocusReturn 记的那个旧节点 isConnected=false、不还。按 id 重新找一次。卸载时 effect 按声明
  // 顺序清理,上面那条还成了的话焦点已不在 body,这里什么都不做。
  useEffect(
    () => () => {
      const ae = document.activeElement
      if (!ae || ae === document.body) (anchor ? anchor.el() : cardEl(task.id))?.focus()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [task.id]
  )

  const patch = (p: Record<string, unknown>): void => editTask(task, p)
  const commitTitle = (): void => {
    const v = title.trim()
    // 标题不进撤销栈(打字有输入框自己的撤销)。
    if (v && v !== task.title) void window.api.tasks.update(task.id, { title: v })
    else setTitle(task.title)
  }
  const note = notePreview(task.notes)
  const total = taskTotalMs(snapshot.clocks, task.id, now)

  return createPortal(
    <div
      ref={ref}
      className={`tp-qd${pos?.flip ? ' is-flip' : ''}`}
      role="dialog"
      aria-label={`待办:${task.title}`}
      data-focus-region="tasks"
      data-qd={task.id}
      style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden', left: 0, top: 0 }}
    >
      <div className="tp-qd__head">
        {mirrored ? (
          <div className="tp-qd__title is-ro" title={task.title}>{task.title}</div>
        ) : (
          <input
            className="tp-qd__title"
            value={title}
            aria-label="标题"
            onChange={(e) => setTitle(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitTitle()
                ;(e.currentTarget as HTMLInputElement).blur()
              }
            }}
          />
        )}
        <button type="button" className="tp-qd__x" aria-label="关" title="关(Esc)" onClick={onClose}>
          ×
        </button>
      </div>

      <div className="tp-qd__rows tv-fields">
        <div className="tv-frow">
          <span className="tv-frow__k">状态</span>
          <div className="tv-states">
            {[...workflow.active, ...workflow.done].map((s) => (
              <button key={s} type="button" className={`tv-st ${stateClass(s, workflow)}${task.state === s ? ' is-on' : ''}`} onClick={() => changeState(task, s, workflow)}>
                {s}
              </button>
            ))}
          </div>
        </div>
        {mirrored ? (
          <div className="tv-frow">
            <span className="tv-frow__k">时间</span>
            <b className="tv-frow__ro">
              {fmtDate(task.scheduled) ? `${fmtDate(task.scheduled)}${task.scheduledEnd ? `–${fmtTime(task.scheduledEnd)}` : ''}` : '未标注时刻'}
            </b>
          </div>
        ) : (
          // 清除送 null(同完整详情 setWhen 那条:undefined 过不了 IPC,清除会静默失效)。
          <WhenRow label="计划" field="scheduled" value={task.scheduled} onChange={(v) => patch({ scheduled: v ?? null })} />
        )}
        <SchedDetailRows task={task} projects={prefs.projects} spentMs={total} />
        <div className="tv-frow">
          <span className="tv-frow__k">优先级</span>
          <div className="tv-prios">
            {PRIORITIES.map((p) => (
              <button key={p} type="button" className={`tv-prio-pick tv-prio--${p.toLowerCase()}${task.priority === p ? ' is-on' : ''}`} onClick={() => patch({ priority: p })}>
                #{p}
              </button>
            ))}
            <button type="button" className={`tv-prio-pick tv-prio--none${task.priority ? '' : ' is-on'}`} onClick={() => patch({ priority: null })}>
              不标
            </button>
          </div>
        </div>
      </div>

      {note && (
        <div className="tp-qd__note" title="备注只在完整详情里改">
          {note}
        </div>
      )}

      <div className="tp-qd__foot">
        <button type="button" className="tp-qd__full" onClick={onOpenFull} title="在右边拉开完整详情(备注 / 截止 / 重复 / 标签都在那儿),看板不动">
          完整详情 ↗
        </button>
        <span className="tp-sp" />
        {confirmDel ? (
          <>
            <button
              type="button"
              className="tp-qd__del is-confirm"
              onClick={() => {
                trashTask(task)
                onClose()
              }}
            >
              移入回收站
            </button>
            <button type="button" className="tp-qd__del" onClick={() => setConfirmDel(false)}>
              取消
            </button>
          </>
        ) : (
          <button type="button" className="tp-qd__del" onClick={() => setConfirmDel(true)}>
            删除
          </button>
        )}
      </div>
    </div>,
    document.body
  )
}
