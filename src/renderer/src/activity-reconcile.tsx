// 待办自动计时的对账 —— 时间栏浮层(activity-timecol.tsx 的 SlotPopover)用到的那几样:
// 一段「在哪儿干的」怎么说、证据怎么列、新建时默认叫什么、「改」那个搜待办的选择器。
// 方案稿:设计文档 §3.4。数据形状见 shared/activity.ts。
//
// (2026-11-11 起横幅和就地展开的对账卡都撤了:没对上的段直接画在时间栏的轴上,一块一块地对,
//  或者拖到清单里的一条待办上 —— 见 activity-timecol.tsx 文件头。)

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ActivityContext, ReconcileSegment } from '../../shared/activity'
import { evidenceDoing, segmentEvidence } from '../../shared/activity'
import type { ClockEntry, OrgTask, TasksSnapshot } from '../../shared/tasks'
import { isTrashedTask, searchTags } from '../../shared/tasks'
import { fmtTime } from './task-types'
import { localDayOf } from './activity-timeline'

/** 「改」那个选择器一次列几条。 */
const PICK_MAX = 8

// ── 纯函数(导出给单测) ─────────────────────────────────────────────────────

/** 这一段是在哪儿干的 —— 给人认的那一句。 */
export function contextLabel(c: ActivityContext): string {
  switch (c.kind) {
    case 'selena':
      return c.projectName || c.projectId
    case 'browser':
      return c.host || `${c.app} · 没拿到标签页`
    case 'im':
      return c.label || 'IM'
    case 'vc':
      return c.topic ? `临时会议 · ${c.topic}` : '临时会议'
    case 'app':
      return c.app
    case 'away':
      // 没有行的那几分钟是**推出来的**离开(电脑睡着 / Selena 没开),要说出来,别都念成「离开」。
      return c.unsampled ? `离开电脑 · 其中 ${c.unsampled} 分钟没有记录` : '离开电脑'
    case 'phone':
      // 锁着电脑、拿手机驱动 Selena。没开具体对话(停在列表 / 待办 / 秘书)时没有项目。
      return c.projectId ? `手机 · ${c.projectName || c.projectId}` : '手机上的 Selena'
  }
}

/** 证据:浏览器标签页 / 应用窗口的标题原样,点事件写成「12:07 和 X 聊」/「12:30 看了《Y》」。 */
export function evidenceLines(s: ReconcileSegment): string[] {
  return [...s.titles, ...segmentEvidence(s).map((e) => `${fmtTime(e.at)} ${evidenceDoing(e)}`)]
}

/** 「新建」的默认标题 —— 从上下文里挑一句最像事情名字的。 */
export function defaultTitle(s: ReconcileSegment): string {
  const c = s.context
  switch (c.kind) {
    case 'selena':
      return c.projectName || c.projectId
    case 'browser':
      return s.titles[0] || c.host || c.app
    case 'im':
    case 'away': {
      // 离开电脑那段唯一的线索也是这些点事件(他在手机上回的消息、看的文档)。
      const e = segmentEvidence(s)[0]
      if (!e) return c.kind === 'away' ? '线下沟通' : c.label ? `${c.label}沟通` : '线上沟通'
      return e.kind === 'doc' ? `看《${e.label}》` : e.kind === 'msg' ? `和 ${e.label} 沟通` : e.label
    }
    case 'vc':
      return c.topic || '临时会议'
    case 'app':
      return c.app
    case 'phone':
      return c.projectId ? c.projectName || c.projectId : 'Selena 开发'
  }
}

/**
 * 「未完成」= 不在工作流的完成态里、也没进回收站。
 * 回收站那半句用 shared/tasks.ts 的 `isTrashedTask`(2026-11-07 起有了这个 helper;tasks.tsx 的
 * `open` 还是内联 `!t.deletedAt`,判据相同)。
 */
export function openTasksOf(snapshot: TasksSnapshot): OrgTask[] {
  const done = new Set(snapshot.workflow.done)
  return snapshot.tasks.filter((t) => !done.has(t.state) && !isTrashedTask(t))
}

/**
 * 「改」能挑的 = 未完成的 ∪ **这一天**办完的(都不含回收站)。
 *
 * 日历会议到点自动完成(main/meeting-clock.ts「会议结束 → 停止计时并完成」),对账的又总是过去的时段 ——
 * 只列未完成的话,那天开过的会恰恰一场都搜不到(用户 2026-11-13:「这里搜索会议没有结果」)。
 * 「这一天」= scheduled 或 closedAt 落在 day(本地日历);更早办完的照旧不列,免得几百条旧事淹掉候选。
 */
export function pickableTasksOf(snapshot: TasksSnapshot, day: string): OrgTask[] {
  const done = new Set(snapshot.workflow.done)
  const onDay = (iso: string | undefined): boolean => {
    const ms = iso ? Date.parse(iso) : NaN
    return Number.isFinite(ms) && localDayOf(ms) === day
  }
  return snapshot.tasks.filter((t) => !isTrashedTask(t) && (!done.has(t.state) || onDay(t.scheduled) || onDay(t.closedAt)))
}

/** 选择器的匹配:标题或标签(searchTags 口径 —— 清单里看得见的词都能搜,`会议` 也算)。 */
export function pickMatches(t: OrgTask, rawQuery: string): boolean {
  const k = rawQuery.trim().toLowerCase()
  if (!k) return true
  return t.title.toLowerCase().includes(k) || searchTags(t).some((g) => g.toLowerCase().includes(k))
}

/** 每件待办最近一次开钟的时刻 —— 「改」的选择器按它排,刚做过的那几件在最上面。 */
export function lastClocked(clocks: readonly ClockEntry[]): Map<string, number> {
  const m = new Map<string, number>()
  for (const c of clocks) {
    const t = Date.parse(c.start)
    if (Number.isFinite(t) && t > (m.get(c.taskId) ?? -Infinity)) m.set(c.taskId, t)
  }
  return m
}

// ── 「改」:搜一件待办(未完成的 + 这天办完的)─────────────────────────────────────────────────

export function TaskPicker({
  tasks,
  recency,
  onPick
}: {
  tasks: OrgTask[]
  recency: ReadonlyMap<string, number>
  onPick: (taskId: string) => void
}): React.JSX.Element {
  const [q, setQ] = useState('')
  const [at, setAt] = useState(0)
  const listId = useId()
  const input = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    input.current?.focus()
  }, [])

  const hits = useMemo(() => {
    return tasks
      .filter((t) => pickMatches(t, q))
      .sort((a, b) => (recency.get(b.id) ?? 0) - (recency.get(a.id) ?? 0))
      .slice(0, PICK_MAX)
  }, [tasks, recency, q])
  const cur = Math.min(at, Math.max(0, hits.length - 1))
  const optId = (i: number): string => `${listId}-${i}`

  return (
    <div className="tv-rc-pick">
      <input
        ref={input}
        className="tv-rc-pick__input"
        role="combobox"
        aria-expanded={hits.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={hits.length > 0 ? optId(cur) : undefined}
        aria-label="搜一件待办"
        placeholder="搜标题或标签"
        value={q}
        onChange={(e) => {
          setQ(e.target.value)
          setAt(0)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setAt(Math.min(cur + 1, hits.length - 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setAt(Math.max(cur - 1, 0))
          } else if (e.key === 'Enter') {
            e.preventDefault()
            if (hits[cur]) onPick(hits[cur].id)
          }
        }}
      />
      {hits.length === 0 ? (
        <div className="tv-rc-pick__empty empty-state empty-state--sm">没有对得上的待办 —— 可以改用「新建」。</div>
      ) : (
        <ul className="tv-rc-pick__list" id={listId} role="listbox" aria-label="可挑的待办">
          {hits.map((t, i) => (
            <li
              key={t.id}
              id={optId(i)}
              role="option"
              aria-selected={i === cur}
              className={`tv-rc-pick__opt${i === cur ? ' is-active' : ''}`}
              // mousedown 里拦掉默认行为:焦点留在搜索框上,点完不会先 blur 一下再挑。
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setAt(i)}
              onClick={() => onPick(t.id)}
            >
              {t.title || '(无标题)'}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
