// 「AI 排期」弹层 + 模型草案 → 看板草案的转换(待办排期 P4)。
//
// 弹层只收集请求(期间 / 排哪些 / 补充要求)并当场算一笔容量账给人看 —— 真正挑候选、组装输入、
// 调模型、校验都在主进程(main/task-plan.ts),这里的计数是**同一套规则的预览**(partitionPreview
// 与主进程 partition 一一对应;不一致的话最坏是预览的数和草案的条数差几条,不会排错)。

import { useMemo, useRef, useState } from 'react'
import type { OrgTask, TaskWorkflow } from '../../shared/tasks'
import { isTrashedTask } from '../../shared/tasks'
import { isMirrorTask } from '../../shared/butler'
import {
  addDays,
  compareInDay,
  dayLoads,
  dayStart,
  fmtEffort,
  isBlockTask,
  isPinnedTask,
  isWorkday,
  restOfWeekInfo,
  workdaysFrom
} from '../../shared/task-capacity'
import { dayInfo, uncoveredYears } from '../../shared/workcal'
import { useWorkcal } from './use-workcal'
import { WD, parseYmd, ymd, type PlanDraft, type PlanRequest } from '../../shared/task-plan'
import type { TaskSchedPrefs } from '../../shared/task-sched'
import type { BoardDraft, DraftPos } from './task-board'
import { AnchoredPopover } from './ui-shared'
import { IconSparkle, blockCounts } from './task-sched-ui'

type Period = 'week' | 'two' | 'custom'

/** 自定义期间最多 15 个工作日(主进程那边同样钳 15)。 */
const MAX_DAYS = 15

function customDays(from: string, to: string): number[] {
  const a = parseYmd(from)
  const b = parseYmd(to)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return []
  const out: number[] = []
  for (let d = a; d <= b && out.length < MAX_DAYS; d = addDays(d, 1)) if (isWorkday(d)) out.push(d)
  return out
}

export function periodDays(p: Period, now: number, from: string, to: string): number[] {
  if (p === 'week') return restOfWeekInfo(now).days
  if (p === 'two') return workdaysFrom(now, 10)
  return customDays(from, to)
}

/** 主进程 partition 的渲染层镜像 —— 只用来在弹层里报数。 */
function partitionPreview(
  tasks: readonly OrgTask[],
  done: ReadonlySet<string>,
  days: readonly number[],
  today: number
): { pool: OrgTask[]; overdue: OrgTask[]; inPeriod: OrgTask[] } {
  const pool: OrgTask[] = []
  const overdue: OrgTask[] = []
  const inPeriod: OrgTask[] = []
  const set = new Set(days)
  for (const t of tasks) {
    if (done.has(t.state) || isTrashedTask(t) || isPinnedTask(t) || isMirrorTask(t) || t.recurrence || t.waiting) continue
    if (!t.scheduled) {
      pool.push(t)
      continue
    }
    const d = dayStart(Date.parse(t.scheduled))
    if (set.has(d)) inPeriod.push(t)
    else if (d < today) overdue.push(t)
  }
  return { pool, overdue, inPeriod }
}

const sumEff = (l: readonly OrgTask[]): number => l.reduce((a, t) => a + (t.effortMin ?? 0), 0)
const noEff = (l: readonly OrgTask[]): number => l.filter((t) => !t.effortMin).length

export function PlanPopover({
  anchor,
  tasks,
  workflow,
  prefs,
  now,
  onClose,
  onSubmit
}: {
  anchor: HTMLElement
  tasks: readonly OrgTask[]
  workflow: TaskWorkflow
  prefs: TaskSchedPrefs
  now: number
  onClose: () => void
  onSubmit: (req: PlanRequest, days: number[]) => void
}) {
  const today = dayStart(now)
  const wcv = useWorkcal()
  const [period, setPeriod] = useState<Period>('week')
  const [from, setFrom] = useState(() => ymd(today))
  const [to, setTo] = useState(() => ymd(addDays(today, 13)))
  const [pool, setPool] = useState(true)
  const [over, setOver] = useState(true)
  const [moveSched, setMoveSched] = useState(false)
  const [note, setNote] = useState('')
  const noteRef = useRef<HTMLTextAreaElement | null>(null)

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const days = useMemo(() => periodDays(period, now, from, to), [period, now, from, to, wcv])
  /** 期间里跳过的法定假(工作日那几天)和算进来的补班 —— 人要看得出「为什么只有 3 个工作日」。 */
  const calNote = useMemo(() => {
    if (!days.length) return ''
    const first = days[0] as number
    const last = days.at(-1) as number
    const off = new Map<string, number>()
    for (let d = first; d <= last; d = addDays(d, 1)) {
      const i = dayInfo(d)
      if (i.kind === 'holiday' && new Date(d).getDay() % 6 !== 0) off.set(i.name ?? '休息', (off.get(i.name ?? '休息') ?? 0) + 1)
    }
    const makeup = days.filter((d) => dayInfo(d).kind === 'makeup').length
    const parts = [...off].map(([n, c]) => `${n}休 ${c} 天`)
    if (makeup) parts.push(`含补班 ${makeup} 天`)
    const miss = uncoveredYears(days)
    if (miss.length) parts.push(`${miss.join('、')} 年放假安排未收录,只按周末算`)
    return parts.length ? ` · ${parts.join(' · ')}` : ''
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, wcv])
  const done = useMemo(() => new Set(workflow.done), [workflow])
  const part = useMemo(() => partitionPreview(tasks, done, days, today), [tasks, done, days, today])
  const cand = [...(pool ? part.pool : []), ...(over ? part.overdue : []), ...(moveSched ? part.inPeriod : [])]
  const live = useMemo(() => tasks.filter((t) => !isTrashedTask(t)), [tasks])
  // 扣掉的 = 除了候选之外所有未完成的非会议条目(带钟点的 / 重复的 / 等别人的也吃当天的空),
  // 同主进程 occupying() —— 两边不一致的话弹层报的「可排」和模型拿到的不是一个数。
  const acct = useMemo(() => {
    const skip = new Set(cand.map((t) => t.id))
    const busy = live.filter((t) => !done.has(t.state) && !isBlockTask(t) && !skip.has(t.id))
    const blocks = live.filter((t) => isBlockTask(t) && blockCounts(t))
    const { loads } = dayLoads({ days, tasks: busy, blocks, spans: prefs.workSpans, nowMs: now })
    const set = new Set(days)
    let cap = 0
    let meet = 0
    let fixed = 0
    let free = 0
    let nOver = 0
    for (const l of loads) {
      cap += l.capMin
      meet += l.blockMin
      fixed += l.workMin
      free += Math.max(0, l.freeMin)
      if (l.freeMin < 0) nOver++
    }
    // 场数按「开始那天落在期间里」数;时长那边重叠的已经在 dayLoads 里合并过了。
    const nMeet = blocks.filter((t) => t.scheduled && set.has(dayStart(Date.parse(t.scheduled)))).length
    return { cap, meet, fixed, free, over: nOver, nMeet }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, live, done, pool, over, moveSched, part, prefs.workSpans, now])
  const free = acct.free
  const need = sumEff(cand)
  const unk = noEff(cand)
  const label = days.length
    ? `${ymd(days[0] as number).slice(5)} 周${WD[new Date(days[0] as number).getDay()]} – ${ymd(days.at(-1) as number).slice(5)} 周${WD[new Date(days.at(-1) as number).getDay()]} · ${days.length} 个工作日`
    : '期间是空的'

  const submit = (): void => {
    if (!days.length || cand.length === 0) return
    onSubmit(
      { days: days.map(ymd), includePool: pool, includeOverdue: over, moveScheduled: moveSched, note: note.trim() },
      days
    )
  }

  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tv-pop--ai" align="right" onClose={onClose}>
      <div
        className="tp-ai"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            submit()
          }
        }}
      >
        <h4>
          <IconSparkle size={13} />
          AI 排期
        </h4>
        <div className="tp-ai__grp">
          <b>期间</b>
          <div className="tp-seg" role="radiogroup" aria-label="期间">
            {(
              [
                ['week', restOfWeekInfo(today).next ? '下周' : '本周'],
                ['two', '未来两周'],
                ['custom', '自定义']
              ] as const
            ).map(([k, l]) => (
              <button key={k} type="button" role="radio" aria-checked={period === k} className={period === k ? 'is-on' : ''} onClick={() => setPeriod(k)}>
                {l}
              </button>
            ))}
          </div>
          {period === 'custom' && (
            <div className="tp-ai__row" style={{ marginTop: 8 }}>
              <input className="tp-date" type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="从" />
              <span>–</span>
              <input className="tp-date" type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="到" />
            </div>
          )}
          <div className="tp-ai__row tp-ai__note" style={{ marginTop: 6 }}>{label}{calNote}{period === 'custom' && days.length >= MAX_DAYS ? '(最多 15 天,后面的截掉了)' : ''}</div>
        </div>
        <div className="tp-ai__grp">
          <b>排哪些</b>
          <label className="tp-chk">
            <input type="checkbox" checked={pool} onChange={(e) => setPool(e.target.checked)} />
            没定日期的 <em>{part.pool.length} 条</em>
          </label>
          <label className="tp-chk">
            <input type="checkbox" checked={over} onChange={(e) => setOver(e.target.checked)} />
            逾期没做完的 <em>{part.overdue.length} 条</em>
          </label>
          <label className="tp-chk">
            <input type="checkbox" checked={moveSched} onChange={(e) => setMoveSched(e.target.checked)} />
            期间里已经排了的也可以挪 <em>{part.inPeriod.length} 条</em>
          </label>
          <div className="tp-ai__note">会议、钉住的、重复的、等别人的不参与。排好后按工作时间段算出钟点写进去。</div>
        </div>
        <div className="tp-ai__grp tp-math">
          {/* 比稿页那笔逐行的账:人要能自己核一遍「可排」是怎么来的,只给一个结果数就只能信。 */}
          {days.length} 个工作日的工作时间 {fmtEffort(acct.cap) || '0m'}{days.includes(today) && <small>今天从此刻往后算</small>}
          <br />− 会议 {fmtEffort(acct.meet) || '0m'}({acct.nMeet} 场,重叠的先合并)
          <br />− 已固定 📌 {fmtEffort(acct.fixed) || '0m'}
          {acct.over > 0 && <small>其中 {acct.over} 天本来就排超了,那几天按 0 算,不倒扣别的天</small>}
          <br />= 可排 <b>{fmtEffort(free) || '0m'}</b>;要排 <b>{cand.length}</b> 条共 ≈
          <b className={need > free ? 'is-warn' : ''}>{fmtEffort(need) || '0m'}</b>
          {unk > 0 && <>,其中 {unk} 条没估时(AI 按标题猜)</>}
          {need > free && <span className="tp-math__warn is-warn">差 {fmtEffort(need - free)},会有放不下的留在待排,并写明原因</span>}
          {note.trim() && <small>补充要求里要留出的时间,AI 读完后从当天扣,出草案时列头会显示。</small>}
          <small>📌 = 期间里已经排着、这次不挪的(钉住的 / 重复的 / 等别人的,以及没勾「也可以挪」时排好的)。工作时间段在 设置 › 待办 里改;周末和法定假不排,调休补班照排。</small>
        </div>
        <div className="tp-ai__grp">
          <b>补充要求</b>
          <textarea
            ref={noteRef}
            className="tp-in"
            rows={3}
            value={note}
            placeholder={'比如:周三下午要面试留出 2 小时;多云迁移优先;周五不排重活'}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        {cand.length === 0 && <div className="tp-ai__err">按你选的范围,没有要排的待办。</div>}
        <div className="tp-ai__foot">
          <span className="tp-ai__note">只出草案,不写盘 · 发出去的只有标题 / 优先级 / 预估 / 截止 / 项目</span>
          <span className="tp-sp" />
          <button type="button" className="tp-btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="tp-btn tp-btn--ai" disabled={!days.length || cand.length === 0} onClick={submit}>
            <IconSparkle />
            生成草案
          </button>
        </div>
      </div>
    </AnchoredPopover>
  )
}

/**
 * 主进程的 PlanDraft → 看板草案。
 *
 * 同一天里:📌 的(人原来就排着、这次不许挪的)按它们原来的先后排在前,模型排进来的按模型给的
 * 顺序接在后面。PlanItem.rank 两种来源量纲不同(📌 是真 rank,可能是 1024 的倍数;模型的是 0 起
 * 的序号),不能直接混着比,所以在这里统一换成 0 起的 `ord`。
 */
export function fromPlan(d: PlanDraft, tasks: readonly OrgTask[]): BoardDraft {
  const days = d.days.map(parseYmd)
  if (!d.ok) return { status: 'error', error: d.error ?? '没排成', days, pos: new Map(), reserve: new Map() }
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const pos = new Map<string, DraftPos>()
  const perDay = new Map<number, typeof d.items>()
  for (const it of d.items) {
    const l = perDay.get(it.day) ?? []
    l.push(it)
    perDay.set(it.day, l)
  }
  for (const [di, list] of perDay) {
    const day = di >= 0 ? (days[di] as number) : -1
    const fixed = list.filter((x) => x.fixed)
    const placed = list.filter((x) => !x.fixed).sort((a, b) => a.rank - b.rank)
    fixed.sort((a, b) => {
      const ta = byId.get(a.id)
      const tb = byId.get(b.id)
      if (!ta || !tb) return 0
      // §7 之后 📌 里有带钟点的(上次排期写进去的):先按钟点,同一刻(都只有日期)再按 rank。
      return Date.parse(ta.scheduled ?? '') - Date.parse(tb.scheduled ?? '') || compareInDay(ta, tb)
    })
    ;[...fixed, ...placed].forEach((it, i) => {
      if (day < 0 && it.fixed) return
      pos.set(it.id, {
        day,
        span: day < 0 ? 1 : Math.max(1, it.span),
        ord: i,
        ...(it.why ? { why: it.why } : {}),
        ...(it.fixed ? { fixed: true } : {})
      })
    })
  }
  const reserve = new Map<number, number>()
  for (const [k, v] of Object.entries(d.reserve)) {
    const day = days[Number(k)]
    if (day !== undefined && v > 0) reserve.set(day, v)
  }
  return {
    status: 'ready',
    days,
    pos,
    reserve,
    ...(d.reserveWhy ? { reserveWhy: d.reserveWhy } : {}),
    ...(d.model ? { model: d.model } : {})
  }
}
