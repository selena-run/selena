// 待办「排期」看板(2026-11-09,设计稿第四轮定稿)。
//
// 左边一列「待排」(没定日期的 + 逾期的),右边按周排成行、每行周一到周五五列 + 一条窄的周末。
// 周末那条可以展开成周六 / 周日两整列(列头「周末 ›」,收起时下面按项目色一条一个点;2026-11-20 比稿方案 ③)。
// 展开后的周末列能拖进去、⌥←→ 会经过它,但不画容量条 —— 容量账只算上班的日子(dayLoads 只喂 days)。
//
// 法定节假日 / 调休(shared/workcal.ts):放假的工作日照样占一列,置灰、列头写节日名、不画容量条,
// 照样能拖进去(亲手拖就是意图);这一屏里有周末补班时周末自动展开(收不起来),补班那天有容量条。
// 列头右键 = 人手标这天休息 / 上班。这一屏落在没收录的年份时,顶上一条提示 + 让主进程补拉一次。
// 每列头上一条容量条(会议斜纹 / 留出 / 按项目着色的活 / 容量竖线 / 超出红纹)和「剩 Xh」。
//
// 卡片怎么摆(§7,摆法和写盘补丁在 task-board-lay.ts):
//  ① 跨天的事在后面几天**先占时间**(续段,虚线色条)—— 第二天上班接着做;
//  ② 带钟点的照钟点画;只有日期的按 rank 往工作时间段剩下的空里填,画成「≈ 10:00–11:00」;超出的垫底;
//  ③ 📌 = 钉住的(OrgTask.pinned)和锁死的(日历同步 / 重复 —— 拖不动)。
//
// 两种状态共用一套画法:
//  - **真实**:拖一下 = 当场写盘 —— 目标那天按落点的先后整列重写未钉住的钟点(§7.4-2),给撤销;
//    今天那列头上的「重排」= 从此刻起把今天未钉住的重新摆一遍;
//  - **草案**(AI 排出来的):拖一下只改内存里的草案,点「应用排期」才一次写盘(连钟点),同样可整批撤销。
//
// ⚠️ 理由(why)**只在悬停气泡里出**,卡片本身任何时候都不因悬停改变尺寸(用户 2026-11-09 定)。
//    待排池里那几条「为什么没排上」例外,常显 —— 它们不随悬停变,而且那正是你要看的。
// ⚠️ 气泡 portal 到 body:`.tasksv` 有 `container-type`,它会成为 fixed 定位的包含块。

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { OrgTask, TaskWorkflow } from '../../shared/tasks'
import { taskTags } from '../../shared/tasks'
import type { TaskPatchItem } from '../../shared/api/tasks'
import { isMirrorTask } from '../../shared/butler'
import {
  addDays,
  blockIvsOn,
  blocksOn,
  compareInDay,
  dayLoads,
  dayStart,
  fmtEffort,
  isBlockTask,
  isWeekend,
  isWorkday,
  mondayOf,
  roundUpNow
} from '../../shared/task-capacity'
import { dayInfo, uncoveredYears } from '../../shared/workcal'
import { ensureWorkcalYears, useWorkcal } from './use-workcal'
import { fmtSegs, hhmm, type Slot } from '../../shared/task-slots'
import { WD, ymd } from '../../shared/task-plan'
import { projectOf, type TaskSchedPrefs } from '../../shared/task-sched'
import { CapBar, IconPin, IconSparkle, LeftLabel, ProjectPill, blockCounts, type CapSeg } from './task-sched-ui'
import { focusHomeless } from './focus-return'
import { rowNavKey } from './list-nav'
import { message } from './echo'
import { bareActionFor } from './emacs/bare-keys'
import { AT_EDGE } from './task-keys'
import { pushTaskUndo, undoOfMany, type UndoRun } from './task-undo'
import { IntegLayerBand, dayKey, useIntegLayers } from './integrations'
import { DOT, routeLinks, type LinkHop, type LinkPath } from './task-board-links'

import {
  cardOrder,
  draftPatches,
  draftPosOf,
  layColumn,
  makeCard,
  posAfter,
  realPosOf,
  restampColumn,
  runOf,
  spanPatch,
  type BoardDraft,
  type Card,
  type DraftPos,
  type LayCtx,
  type Pos
} from './task-board-lay'

export type { BoardDraft, DraftPos } from './task-board-lay'
export { draftPatches } from './task-board-lay'

export function md(ms: number): string {
  const d = new Date(ms)
  return `${d.getMonth() + 1}-${d.getDate()}`
}
export function wdName(ms: number): string {
  return `周${WD[new Date(ms).getDay()]}`
}

/** 看板这一屏:本周一 + off 周起,共 weeks 周;每行周一到周日七天(本地 0 点)。上不上班由看板问 workcal。 */
export function boardWeeks(now: number, off: number, weeks: number): number[][] {
  const mon = addDays(mondayOf(now), off * 7)
  return Array.from({ length: weeks }, (_, w) => Array.from({ length: 7 }, (_, k) => addDays(mon, w * 7 + k)))
}

export function boardRel(off: number): string {
  if (off === 0) return '本周'
  if (off === 1) return '下周'
  if (off === -1) return '上周'
  return off > 0 ? `${off} 周后` : `${-off} 周前`
}

// ── 看板 ────────────────────────────────────────────────────────────────────

/**
 * 「显示已完成」开着时,`day` 那一列底下要画的已完成待办:scheduled 落在这天的(跨天的只在第一天出一张,
 * 它不再占后面几天的位置)。会议(占时段的)照旧只进列头摘要。顺序同可排序那一摞(rank → 优先级 → 创建时间)。
 *
 * 只认 scheduled,不认 closedAt:要看的是「排在这天的那些里,哪些已经做完了」,不是「这天做完了什么」。
 */
export function doneOnDay(tasks: readonly OrgTask[], doneStates: readonly string[], day: number): OrgTask[] {
  const done = new Set(doneStates)
  return tasks
    .filter((t) => !t.deletedAt && done.has(t.state) && !!t.scheduled && !isBlockTask(t) && dayStart(Date.parse(t.scheduled)) === day)
    .sort((a, b) => compareInDay(a, b))
}

type TipKind = 'ai' | 'pin' | 'clock'

/** 一件事最多跨几个工作日。 */
const MAX_SPAN = 10

/** 锁死的卡为什么挪不动。悬停的气泡和 ⌥ 键说的是同一句。 */
const lockedWhy = (t: OrgTask): string =>
  isMirrorTask(t) ? `${t.mirror?.ownerName ?? '外部'}同步来的,时间以源头为准。` : '重复的待办,挪它会改整个序列 —— 去详情里改。'

interface Toast {
  text: string
  undo?: UndoRun
}

export function TaskBoard({
  tasks,
  workflow,
  prefs,
  now,
  weeks,
  draft,
  setDraft,
  selectedId,
  onSelect,
  onDragBegin,
  onToast,
  showDone = false,
  weekendOpen = false,
  onWeekendOpen,
  onDayMenu
}: {
  tasks: readonly OrgTask[]
  workflow: TaskWorkflow
  prefs: TaskSchedPrefs
  now: number
  /** 一行一周,每行周一到周日七天(本地 0 点,boardWeeks 给的)。 */
  weeks: number[][]
  draft: BoardDraft | null
  setDraft: React.Dispatch<React.SetStateAction<BoardDraft | null>>
  selectedId: string | null
  onSelect: (id: string) => void
  /** 开始拖一张卡 —— 精简浮卡收起(挡落点)。 */
  onDragBegin?: () => void
  onToast: (t: Toast) => void
  /** 「显示已完成」:排在这天、已经做完的也画出来(列底,置灰划线)。只是看,不参与排期和容量。 */
  showDone?: boolean
  /** 周末展开成周六 / 周日两整列(否则是一条窄的)。两周模式两行一起开关。 */
  weekendOpen?: boolean
  onWeekendOpen?: (open: boolean) => void
  /** 列头右键(人手标这天休息 / 上班)—— 菜单由面板画(task-sched-pops 的 DayCalMenu),看板不碰 ui-shared。 */
  onDayMenu?: (day: number, anchor: HTMLElement) => void
}) {
  const today = dayStart(now)
  const wcv = useWorkcal()
  /** 上班的日子(放假的工作日不在里面,补班的周末在)—— 容量账、跨天分摊都按它。连续的一串上班日。 */
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const days = useMemo(() => weeks.flat().filter(isWorkday), [weeks, wcv])
  /** 每行的周一到周五 / 周六、周日。 */
  const wkdays = useMemo(() => weeks.map((wk) => wk.slice(0, 5)), [weeks])
  const wkends = useMemo(() => weeks.map((wk) => wk.slice(5, 7)), [weeks])
  /** 这一屏里有周末补班 → 周末强制展开(补班那天要有自己的一列和容量条,收起来就看不见了)。 */
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const forceWkend = useMemo(() => wkends.some((p) => p.some(isWorkday)), [wkends, wcv])
  const wkOpen = weekendOpen || forceWkend
  // 外部集成的只读图层(设置里开了才有)。每周一行横条,挂在那一周日列的正上方。
  const layerFrom = weeks[0]?.[0]
  const layerTo = weeks[weeks.length - 1]?.[6]
  const layers = useIntegLayers(layerFrom === undefined ? '' : dayKey(layerFrom), layerTo === undefined ? '' : dayKey(layerTo))
  const hasLayer = layers.some((l) => l.bars.length > 0 || l.error)
  /** 屏上实际摆出来的天,按显示顺序 —— ⌥←→ 换天按它走(展开时会经过周末,放假的那几列也会经过)。 */
  const shownDays = useMemo(() => (wkOpen ? weeks.flat() : wkdays.flat()), [wkOpen, weeks, wkdays])
  /** 这一屏落在没收录放假安排的年份 —— 顶上提示 + 让主进程补拉一次(它自己限频)。 */
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const missYears = useMemo(() => uncoveredYears(weeks.flat()), [weeks, wcv])
  useEffect(() => {
    if (missYears.length) ensureWorkcalYears(missYears)
  }, [missYears])

  const doneSet = useMemo(() => new Set(workflow.done), [workflow])
  const live = useMemo(() => tasks.filter((t) => !t.deletedAt), [tasks])
  const open = useMemo(() => live.filter((t) => !doneSet.has(t.state)), [live, doneSet])
  const draftOn = !!draft && (draft.status === 'ready' || draft.status === 'thinking')
  const thinking = draft?.status === 'thinking'

  // 真实模式下拖完之后、新快照回来之前的那一拍,先按拖的结果画(不然卡片会弹回原处再跳过去)。
  const [optim, setOptim] = useState<Map<string, Pos>>(new Map())
  useEffect(() => setOptim(new Map()), [tasks])

  const realPos = (t: OrgTask): Pos => optim.get(t.id) ?? realPosOf(t)
  const posOf = (t: OrgTask): { pos: Pos; d?: DraftPos } => {
    const d = draftOn ? draft?.pos.get(t.id) : undefined
    if (d) return { pos: draftPosOf(t, d), d }
    return { pos: realPos(t) }
  }

  // 能上板的:未完成、不是占时段的会议(那些只进列头的会议摘要)。
  const cards: Card[] = []
  for (const t of open) {
    if (isBlockTask(t)) continue
    const { pos, d } = posOf(t)
    const c = makeCard(t, pos, d)
    if (pos.day < 0 && c.locked) continue // 没日期的会议/重复:不在池里拖
    cards.push(c)
  }

  // 摆钟点的上下文。今天从此刻(取整到 5 分钟)往后排 —— 拿取整后的值当依赖,不至于每次渲染都重摆。
  const nowSlot = roundUpNow(now)
  const ctx = useMemo<LayCtx>(() => {
    const memo = new Map<number, ReturnType<typeof blockIvsOn>>()
    return {
      spans: prefs.workSpans,
      nowMs: nowSlot,
      blocksOn: (day) => {
        let v = memo.get(day)
        if (!v) memo.set(day, (v = blockIvsOn(live, day, blockCounts)))
        return v
      }
    }
  }, [prefs.workSpans, nowSlot, live])

  /** 某天那一列:续段 / 当天起的(显示顺序 = 开始时刻)/ 已完成的,外加每张卡在这天的钟点。 */
  const column = (day: number): { conts: Card[]; items: Card[]; dones: Card[]; slots: Map<string, Slot> } => {
    const { conts, items, slots } = layColumn(cards, day, ctx)
    // 已完成的不进 cards(待排池 / 逾期 / 容量账 / 拖放下标都不该看见它们),只在列底单独画。
    const dones: Card[] = showDone
      ? doneOnDay(live, workflow.done, day).map((t) => ({ ...makeCard(t, { ...realPosOf(t), day, span: 1 }), locked: true, done: true }))
      : []
    return { conts, items, dones, slots }
  }
  const visible = new Set(shownDays)
  const pool = cards.filter((c) => c.pos.day < 0 && !c.locked).sort(cardOrder)
  // 逾期:排到某天、整段都已经过去了、又不在这一屏里的。
  const overdue = cards
    .filter((c) => c.pos.day >= 0 && !c.locked && !c.draft && !visible.has(c.pos.day))
    .filter((c) => (runOf(c).at(-1) as number) < today)
    .sort((a, b) => a.pos.day - b.pos.day)

  // 容量账:用「草案 / 乐观值」覆盖过的位置算(dayLoads 只认 scheduled/spanDays/rank,喂它一份改过的影子)。
  // 锁死的(重复 / 日历来源)原样喂进去;其余带钟点的照钟点(别拿 0 点改写它,会抹成"只有日期")。
  const shadow = useMemo(
    () =>
      cards
        .filter((c) => c.pos.day >= 0)
        .map((c) =>
          c.locked
            ? c.t
            : {
                ...c.t,
                scheduled: new Date(c.pos.at ?? c.pos.day).toISOString(),
                scheduledEnd: undefined,
                spanDays: c.pos.span > 1 ? c.pos.span : undefined,
                rank: c.pos.rank
              }
        ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tasks, draft, optim]
  )
  const blocks = useMemo(() => live.filter((t) => isBlockTask(t) && blockCounts(t)), [live])
  const { loads, share } = useMemo(
    () =>
      dayLoads({
        days,
        tasks: shadow,
        blocks,
        spans: prefs.workSpans,
        nowMs: nowSlot,
        ...(draftOn && draft ? { reserve: draft.reserve } : {})
      }),
    [days, shadow, blocks, prefs.workSpans, nowSlot, draftOn, draft]
  )

  // ── 拖放 ──────────────────────────────────────────────────────────────────
  const [drag, setDrag] = useState<string | null>(null)
  const [drop, setDrop] = useState<{ zone: number; index: number } | null>(null)
  /** 悬停中的跨天那件事(它的每一段都浮起来)。 */
  const [sib, setSib] = useState<string | null>(null)
  const focusAfter = useRef<string | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  // 键盘挪完一张卡:它换了列 = 旧 DOM 被卸掉、焦点掉到 body 上,这里把焦点接到新位置那张卡上。
  // 乐观值一拍、快照推送又一拍,所以窗口开 1.5s。
  // ⚠️ 只接「无家可归」的焦点:窗口里人已经用方向键走到别的卡、或者按 e 开了弹层,那是他自己
  //    挪走的,一律别抢(2026-11-09 探针抓到:⌥0 之后 1.5s 内按 e,弹层的焦点被拽回刚挪的卡,
  //    数字键落空)。
  useLayoutEffect(() => {
    const id = focusAfter.current
    if (!id || !focusHomeless()) return
    const el = rootRef.current?.querySelector<HTMLElement>(`.tp-card[data-bid="${CSS.escape(id)}"]`)
    if (el) el.focus()
  })

  const findCard = (id: string): Card | undefined => cards.find((c) => c.t.id === id)

  /** 写盘 + 乐观值 + toast(带撤销)。`say` 拿到的是这次真写了的补丁。 */
  const commit = (patches: TaskPatchItem[], say: (written: TaskPatchItem[]) => string): void => {
    if (!patches.length) return
    const opt = new Map(optim)
    for (const { id, patch } of patches) {
      const t = live.find((x) => x.id === id)
      if (t) opt.set(id, posAfter(t, patch))
    }
    setOptim(opt)
    void window.api.tasks.updateMany(patches).then((r) => {
      if (r.refused.length) {
        setOptim(new Map())
        onToast({ text: `有 ${r.refused.length} 条没挪成(会议 / 回收站里的不能挪)` })
        return
      }
      onToast({ text: say(patches), undo: undoOfMany(r) })
    })
  }
  /** 除了 `except` 之外,改了钟点的有几条。 */
  const retimed = (patches: TaskPatchItem[], except?: string): number =>
    patches.filter((p) => p.id !== except && 'scheduled' in p.patch).length

  /**
   * 把一条挪到 `zone`(本地 0 点;-1 = 待排)的第 `index` 位(数的是那一列当天起的卡,按显示顺序,
   * 不含被挪的这张)。`span` 给了就顺手改跨天。真实模式写盘,草案模式改草案。
   */
  const move = (id: string, zone: number, index: number, span?: number): void => {
    const c = findCard(id)
    if (!c || c.locked) return
    if (draftOn && c.pin) return // 草案里钉住的不参与(AI 排期本来就不挪它)
    const nextSpan = Math.max(1, Math.min(MAX_SPAN, span ?? (zone < 0 ? 1 : c.pos.span)))
    focusAfter.current = id
    setTimeout(() => {
      if (focusAfter.current === id) focusAfter.current = null
    }, 1500)
    if (draftOn && draft) {
      const pos = new Map(draft.pos)
      // 人亲手拖了 📌(期间里原来就排着的)= 他就是要挪它:摘掉 fixed,应用时照新位置写盘(同比稿页)。
      const was = pos.get(id)
      const old: DraftPos = { ...(was ?? { day: c.pos.day, span: c.pos.span, ord: 0 }), fixed: undefined }
      if (zone >= 0) {
        const list = column(zone).items.filter((x) => x.t.id !== id)
        list.splice(Math.max(0, Math.min(index, list.length)), 0, c)
        let ord = 0
        for (const x of list) {
          if (x.pin) continue // 钉住的不进草案
          const p = pos.get(x.t.id) ?? { day: zone, span: x.pos.span, ord, fixed: true }
          pos.set(x.t.id, x.t.id === id ? { ...old, day: zone, span: nextSpan, ord, moved: true } : { ...p, ord })
          ord++
        }
      } else {
        pos.set(id, { ...old, day: -1, span: 1, ord: 0, moved: true })
      }
      setDraft({ ...draft, pos })
      return
    }
    const title = `「${c.t.title.slice(0, 16)}」`
    if (zone < 0) {
      commit([{ id, patch: { scheduled: null, spanDays: null, rank: null, ...(c.t.scheduledEnd ? { scheduledEnd: null } : {}) } }], () => `${title}→ 待排`)
      return
    }
    const col = column(zone)
    const list = col.items.filter((x) => x.t.id !== id)
    const at = Math.max(0, Math.min(index, list.length))
    // 钉住的原地改跨天(+1天 / ⌥⇧→):钟点不动,只改天数 —— 改跨天不是「挪」。
    const inPlace = zone === c.pos.day && col.items.indexOf(c) === at && c.pin && c.pos.at !== undefined
    const moved: Card = { ...c, pos: inPlace ? { ...c.pos, span: nextSpan } : { day: zone, span: nextSpan, rank: c.pos.rank } }
    list.splice(at, 0, moved)
    const extra = spanPatch(c.t, nextSpan)
    const { patches, slots } = restampColumn({
      day: zone,
      conts: col.conts.filter((x) => x.t.id !== id),
      list,
      ...(inPlace ? {} : { moved: id }),
      ctx,
      ...(Object.keys(extra).length ? { extra: new Map([[id, extra]]) } : {})
    })
    const s = slots.get(id)
    const when = s && !s.over && s.segs[0] ? hhmm(s.segs[0][0]) : null
    const where = `${md(zone)} ${wdName(zone)}`
    commit(patches, (w) => {
      const head = c.pin
        ? when
          ? `${title}钉在 ${where} ${when}`
          : `${title}→ ${where} · 超出工作时间,只排了日期(仍钉住)`
        : `${title}→ ${where}${when ? ` ${when}` : ' · 超出工作时间,只排了日期'}`
      const n = retimed(w, id)
      return `${head}${nextSpan > 1 ? ` · 跨 ${nextSpan} 天` : ''}${n > 0 ? ` · 顺带重排了 ${n} 条` : ''}`
    })
  }

  /**
   * 「按现在重排」今天那列:补丁 + 看得见的钟点会变几条。只有日期的那几张本来就按「≈」画在
   * 重排会写的位置上,写进去画面不变 —— 不算「会变」,不然今天有一张没定钟点的卡按钮就常驻。
   */
  const restampPlan = (col: ReturnType<typeof column>): { patches: TaskPatchItem[]; shifted: number } => {
    const { patches, slots } = restampColumn({ day: today, conts: col.conts, list: col.items, ctx })
    const start = (s: Slot | undefined): number => (s && !s.over && s.segs[0] ? s.segs[0][0] : -1)
    const shifted = col.items.filter((c) => !c.pin && start(slots.get(c.t.id)) !== start(col.slots.get(c.t.id))).length
    return { patches, shifted }
  }
  /** 「重排」:从此刻起把今天未钉住的按现在的先后重新摆一遍(§7.1-6 第三种动手)。 */
  const restampToday = (): void => {
    const { patches, shifted } = restampPlan(column(today))
    if (!patches.length) {
      onToast({ text: '今天的已经是按现在排的了' })
      return
    }
    commit(patches, () => `按现在重排了今天 ${shifted} 条`)
  }

  const dropIndex = (zoneEl: HTMLElement, y: number): number => {
    const els = [...zoneEl.querySelectorAll<HTMLElement>('.tp-card[data-ord]')]
    let i = 0
    for (const el of els) {
      if (el.dataset.bid === drag) continue
      const r = el.getBoundingClientRect()
      if (y > r.top + r.height / 2) i++
    }
    return i
  }
  const zoneProps = (zone: number) => ({
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      if (!drag) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      const index = dropIndex(e.currentTarget, e.clientY)
      if (drop?.zone !== zone || drop.index !== index) setDrop({ zone, index })
    },
    onDragLeave: (e: React.DragEvent<HTMLElement>) => {
      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
      setDrop((d) => (d?.zone === zone ? null : d))
    },
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      e.preventDefault()
      const id = drag ?? e.dataTransfer.getData('text/plain')
      const index = dropIndex(e.currentTarget, e.clientY)
      setDrag(null)
      setDrop(null)
      if (id) move(id, zone, index)
    }
  })

  // ── 键盘(卡片上) ─────────────────────────────────────────────────────────
  /** ⌥ 那几记在这张卡上做什么。做不了就给一句原因,做了给空串。 */
  const cardMove = (act: string, dir: 1 | -1, c: Card): string => {
    if (c.done) return '已经做完了,不用再挪'
    if (c.locked) return lockedWhy(c.t)
    if (draftOn && c.pin) return '钉住的不进排期草案 —— 先应用或者丢掉草案再挪'
    const z = c.pos.day
    const id = c.t.id
    const list = z >= 0 ? column(z).items : pool
    const at = list.findIndex((x) => x.t.id === id)
    const pooled = z < 0 && !c.t.scheduled
    if (act === 'card-unschedule') {
      if (pooled) return '已经在待排里了'
      move(id, -1, 0)
    } else if (act === 'card-order') {
      if (z < 0) return '待排里不分先后,排到某一天才有'
      if (at < 0 || at + dir < 0 || at + dir >= list.length) return AT_EDGE
      move(id, z, at + dir)
    } else if (act === 'card-span') {
      if (z < 0) return '还没排到哪一天,跨不了天'
      const span = c.pos.span + dir
      if (span < 1 || span > MAX_SPAN) return dir < 0 ? '已经只占一天了' : `最多跨 ${MAX_SPAN} 天`
      move(id, z, Math.max(0, at), span)
    } else {
      const di = shownDays.indexOf(z)
      const to = dir < 0 ? (di > 0 ? shownDays[di - 1] : -1) : z < 0 ? days.find((d) => d >= today) ?? days[0] : shownDays[di + 1]
      if (to === undefined || (to < 0 && pooled)) return AT_EDGE
      move(id, to, to < 0 ? 0 : column(to).items.length)
    }
    return ''
  }
  const cardKey = (e: React.KeyboardEvent<HTMLElement>, c: Card): void => {
    if (e.altKey && !e.metaKey && !e.ctrlKey) {
      // 哪几记算数以单键表为准(emacs/bare-keys.ts)—— 帮助里列的也是它。
      const act = bareActionFor(e.nativeEvent, 'tasks')
      if (!act?.startsWith('card-')) return
      e.preventDefault()
      e.stopPropagation()
      const no = cardMove(act, e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1, c)
      if (no) message(no)
      return
    }
    if (e.metaKey || e.shiftKey || (e.ctrlKey && e.key.startsWith('Arrow'))) return
    if (e.key === 'Enter' && !e.ctrlKey) {
      e.preventDefault()
      e.stopPropagation()
      onSelect(c.t.id)
      return
    }
    // ← → / ⌃B ⌃F 换列(落在差不多高的那张)。上下(↓ ↑ / n p / ⌃N ⌃P)不在这儿:面板那一层
    // 按整块看板的卡片顺序走,到底接下一列(tasks.tsx 的 moveCard)。⇧← ⇧→ 是挪日期,也归那边。
    const nav = rowNavKey(e.nativeEvent)
    if (!nav) return
    const zones = [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-zone]') ?? [])]
    const zoneEl = e.currentTarget.closest<HTMLElement>('[data-zone]')
    if (!zoneEl) return
    const cardsIn = (z: HTMLElement): HTMLElement[] => [...z.querySelectorAll<HTMLElement>('.tp-card[data-bid]')]
    // 停在续段上时它自己不在这一串里,按第一张算(续段本来就画在列顶)。
    const i = Math.max(0, cardsIn(zoneEl).indexOf(e.currentTarget))
    const step = nav === 'next' ? 1 : -1
    let to: HTMLElement | undefined
    for (let k = zones.indexOf(zoneEl) + step; k >= 0 && k < zones.length && !to; k += step) {
      const cs = cardsIn(zones[k] as HTMLElement)
      to = cs[Math.min(i, cs.length - 1)]
    }
    e.preventDefault()
    e.stopPropagation()
    if (!to) return message(AT_EDGE)
    to.focus()
    // 浮卡开着时跟着光标走(比稿页方案 A 的「换卡时浮卡跟着走」)。
    const nid = to.dataset['bid']
    if (selectedId && nid && nid !== selectedId) onSelect(nid)
  }

  // ── 理由气泡 ──────────────────────────────────────────────────────────────
  // kind:'ai' = 草案里 AI 给的理由;'pin' = 锁死的卡为什么挪不动;'clock' = 带钟点的卡拖起来是什么规矩
  // (后两种原来是浏览器原生 title,样式和 AI 气泡不一样,用户 2026-11-09 悬停时把它当成「AI 气泡没出来」)。
  const [tip, setTip] = useState<{ text: string; kind: TipKind; head?: string; x: number; y: number; left: boolean } | null>(null)
  const tipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (tipTimer.current) clearTimeout(tipTimer.current)
  }, [])
  const showTip = (el: HTMLElement, text: string, kind: TipKind = 'ai', head?: string): void => {
    if (tipTimer.current) clearTimeout(tipTimer.current)
    tipTimer.current = setTimeout(() => {
      const r = el.getBoundingClientRect()
      const left = r.right + 262 > window.innerWidth
      setTip({ text, kind, head, x: left ? r.left - 262 : r.right + 10, y: Math.max(8, r.top - 2), left })
    }, 250)
  }
  const hideTip = (): void => {
    if (tipTimer.current) clearTimeout(tipTimer.current)
    setTip(null)
  }

  // ── 画卡 ──────────────────────────────────────────────────────────────────
  const renderCard = (c: Card, opts: { day?: number; seg?: number; ord?: boolean; inPool?: boolean; slot?: Slot }): React.ReactNode => {
    const { t } = c
    const proj = projectOf(t, prefs.projects)
    const seg = opts.seg ?? 0
    const cont = seg > 0
    const sh = opts.day !== undefined ? share.get(t.id)?.get(days.indexOf(opts.day)) : undefined
    const late = !c.done && t.deadline && Date.parse(t.deadline) < (c.pos.day >= 0 ? (runOf(c).at(-1) as number) + 86_400_000 : now)
    const why = c.draft?.why
    // 应用过的那次排期留下的理由(OrgTask.planNote)—— 草案开着的时候让位给草案自己的理由。
    // 后来被挪过(现在这天 ≠ AI 排的那天)照样给看,但气泡头要说清这是「当时」的理由。
    const saved = !c.draft && !opts.inPool ? t.planNote : undefined
    const savedHead = saved
      ? saved.day === ymd(c.pos.day)
        ? `AI 排在这儿 · ${md(Date.parse(saved.at))} 应用`
        : `AI 当时排在 ${md(Date.parse(`${saved.day}T00:00:00`))} · 后来挪过`
      : undefined
    const pinWhy: { text: string; kind: TipKind } | undefined = c.done
      ? undefined
      : c.locked
      ? { text: lockedWhy(t), kind: 'pin' }
      : c.pin
        ? { text: 'AI 排期和「重排」都不挪它,到点会提醒。拖动照样能挪,钟点按落点算,仍然钉住。取消钉住在详情里。', kind: 'clock' }
        : undefined
    const past = opts.day !== undefined && opts.day < today
    const clock = clockLabel(c, opts.slot, past, now, draftOn)
    const spanning = c.pos.span > 1 && !opts.inPool
    // 跨天那件事的「接着去哪 / 从哪接过来」(同比稿页 `→ 周五` / `← 周四`):不看续段的人也知道它没在这天结束。
    const run = spanning ? runOf(c) : []
    const go = spanning ? (seg < c.pos.span - 1 ? `→ ${wdName(run[seg + 1] as number)}` : `← ${wdName(run[seg - 1] as number)}`) : ''
    // 卡上的 #标签:项目那个已经是胶囊了,不重复;最多两个(卡片窄)。
    const tags = taskTags(t).filter((g) => g !== proj?.tag).slice(0, 2)
    const cls = [
      'tp-card',
      cont ? 'is-cont' : '',
      c.locked ? 'is-fixed' : '',
      c.done ? 'is-done' : '',
      c.draft && !c.draft.fixed ? 'is-draft' : '',
      // 草案刚出来那一下的入场(比稿页 `is-fresh`):亲手挪过的不再播,免得换列重挂时又弹一次。
      c.draft && !c.draft.fixed && !c.draft.moved && draft?.status === 'ready' ? 'is-fresh' : '',
      // 悬停跨天那件事的任意一段,其余几段一起浮起来。
      spanning && sib === t.id ? 'is-sib' : '',
      drag === t.id ? 'is-drag' : '',
      selectedId === t.id ? 'is-focus' : ''
    ]
      .filter(Boolean)
      .join(' ')
    // 草案里的 📌(期间里原来就排着的)也能拖:拖了 = 摘掉 📌、按新位置应用(同比稿页)。
    // 钉住的在草案里拖不动 —— AI 排期本来就不碰它,拖进草案反而说不清应用时算谁的。
    const draggable = !c.locked && !(draftOn && c.pin)
    return (
      <div
        key={`${t.id}:${seg}`}
        className={cls}
        style={proj ? { ['--pc' as string]: proj.color } : undefined}
        data-bid={cont ? undefined : t.id}
        data-tid={cont ? undefined : t.id}
        // 跨天那件事的第几段 —— SpanLinks 按它把几段串起来画连接线。
        {...(spanning ? { 'data-span': t.id, 'data-seg': String(seg) } : {})}
        {...(opts.ord ? { 'data-ord': '1' } : {})}
        tabIndex={-1}
        draggable={draggable}
        onDragStart={(e) => {
          hideTip()
          if (selectedId) onDragBegin?.()
          e.dataTransfer.setData('text/plain', t.id)
          e.dataTransfer.effectAllowed = 'move'
          setDrag(t.id)
        }}
        onDragEnd={() => {
          setDrag(null)
          setDrop(null)
        }}
        onClick={() => {
          hideTip()
          onSelect(t.id)
        }}
        onKeyDown={(e) => cardKey(e, c)}
        onMouseEnter={(e) => {
          if (spanning) setSib(t.id)
          // 浮卡开着的那张不出气泡 —— 两样都贴在卡右边,会叠在一起(理由浮卡里也有)。
          if (selectedId === t.id) return
          if (why) showTip(e.currentTarget, why)
          else if (saved) showTip(e.currentTarget, saved.why, 'ai', savedHead)
          else if (pinWhy) showTip(e.currentTarget, pinWhy.text, pinWhy.kind)
        }}
        onMouseLeave={() => {
          if (spanning) setSib(null)
          hideTip()
        }}
      >
        {/* 优先级放在标题前(同比稿页 / 清单行):扫一列先看到的是 #A。 */}
        <div className="tp-card__t">
          {t.priority && <span className={`tv-prio tv-prio--${t.priority.toLowerCase()}`}>#{t.priority}</span>} {t.title}
        </div>
        <div className="tp-card__m">
          {clock && (
            <span className={`tp-card__clk${clock.warn ? ' is-warn' : ''}${clock.est ? ' is-est' : ''}`} title={clock.title}>
              {/* 拆段的(`11:30–12:30 · 14:00–15:00`)整串不断行会撑出卡片(112px 窄列量过):
                  每段自己不断,段与段之间的 ` · ` 可以折。textContent 和原来一字不差。 */}
              {clock.text.split(' · ').map((s, i) => (
                <Fragment key={i}>
                  {i > 0 && ' · '}
                  <span>{s}</span>
                </Fragment>
              ))}
            </span>
          )}
          {spanning && (
            <>
              <span className="tp-card__seq" title={`跨 ${c.pos.span} 个工作日`}>
                {seg + 1}/{c.pos.span}
              </span>
              <span className="tp-card__go">{go}</span>
            </>
          )}
          {c.done && (
            <span className="tp-card__state" title={t.closedAt ? `${md(Date.parse(t.closedAt))} 完成` : undefined}>
              {t.state === workflow.done[0] ? '✓ 已完成' : t.state}
            </span>
          )}
          {c.pin && (
            <span className="tp-card__pin">
              <IconPin />
            </span>
          )}
          {c.draft?.fixed && draftOn && <span title="期间里原来就排着,这次没让 AI 挪">📌</span>}
          {proj && <ProjectPill project={proj} />}
          {tags.map((g) => (
            <span key={g} className="tp-card__tag">
              #{g}
            </span>
          ))}
          {opts.inPool && t.scheduled && <span className="tp-card__dl is-late">原排 {md(c.pos.day)}</span>}
          {t.deadline && <span className={`tp-card__dl${late ? ' is-late' : ''}`}>⚑ {md(Date.parse(t.deadline))}</span>}
          {(why || saved) && (
            <span className={`tp-card__ai${saved ? ' is-saved' : ''}`} aria-label="AI 给了理由,悬停查看">
              <IconSparkle size={10} />
            </span>
          )}
          {c.draft?.moved && <span className="tp-card__moved" title="你在草案上亲手挪过">✎</span>}
          {past && !c.pin && !c.done && !clock?.warn && <span className="tp-card__dl is-late">已过</span>}
          <EffortText effortMin={t.effortMin} share={c.pos.span > 1 ? sh : undefined} pin={c.pin || !!c.done} />
        </div>
        {draggable && !opts.inPool && !cont && (
          <div className="tp-card__ops">
            <button
              type="button"
              tabIndex={-1}
              title="多跨一天(⌥⇧→)"
              onClick={(e) => {
                e.stopPropagation()
                move(t.id, c.pos.day, Math.max(0, column(c.pos.day).items.findIndex((x) => x.t.id === t.id)), c.pos.span + 1)
              }}
            >
              +1天
            </button>
            {c.pos.span > 1 && (
              <button
                type="button"
                tabIndex={-1}
                title="少跨一天(⌥⇧←)"
                onClick={(e) => {
                  e.stopPropagation()
                  move(t.id, c.pos.day, Math.max(0, column(c.pos.day).items.findIndex((x) => x.t.id === t.id)), c.pos.span - 1)
                }}
              >
                −1天
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  const zoneCards = (zone: number, list: Card[], render: (c: Card) => React.ReactNode): React.ReactNode[] => {
    const out: React.ReactNode[] = []
    const idx = drop?.zone === zone ? drop.index : -1
    let ordI = 0
    for (const c of list) {
      if (idx === ordI && c.t.id !== drag) out.push(<div key="__drop" className="tp-dropline" />)
      out.push(render(c))
      if (c.t.id !== drag) ordI++
    }
    if (idx >= ordI) out.push(<div key="__drop" className="tp-dropline" />)
    return out
  }

  const [openMeets, setOpenMeets] = useState<Set<number>>(new Set())
  const toggleMeets = (d: number): void =>
    setOpenMeets((s) => {
      const n = new Set(s)
      if (n.has(d)) n.delete(d)
      else n.add(d)
      return n
    })

  const renderDay = (day: number, wk: number): React.ReactNode => {
    const i = days.indexOf(day)
    const load = loads[i]
    const { conts, items, dones, slots } = column(day)
    const meets = blocksOn(blocks, day)
    const segs: CapSeg[] = [...conts, ...items].map((c) => ({
      id: c.t.id,
      title: c.t.title,
      min: share.get(c.t.id)?.get(i) ?? 0,
      ...(projectOf(c.t, prefs.projects) ? { color: projectOf(c.t, prefs.projects)?.color as string } : {})
    }))
    const reserve = draftOn ? draft?.reserve.get(day) : undefined
    // 今天那列:「按现在重排」会改几条的钟点 —— 0 条就不出按钮(没什么可重排的时候它只是噪音)。
    const restamp = day === today && !draftOn ? restampPlan({ conts, items, dones, slots }).shifted : 0
    const wkend = isWeekend(day)
    const isSat = new Date(day).getDay() === 6
    const info = dayInfo(day)
    // 放假的工作日:置灰、不画容量条;周末那两列本来就没有容量条,只在是法定假时多写个节日名。
    const offWeekday = !wkend && !isWorkday(day)
    // 「补班」专指国务院的调休;人手标的上班(哪怕在周末)写「上班」,和右键菜单那句对上。
    const tag =
      info.kind === 'holiday' ? info.name ?? '休息' : info.source === 'manual' ? '上班' : info.kind === 'makeup' ? '补班' : null
    const tagWhy =
      info.source === 'manual'
        ? '你手动标的。右键改回来'
        : info.kind === 'makeup'
          ? `${info.name ?? ''}调休补班(国务院放假安排)。右键可改`
          : info.kind === 'holiday'
            ? `${info.name ?? ''}放假(国务院放假安排)。右键可改`
            : undefined
    return (
      <div
        key={day}
        className={`tp-day${wkend ? ' is-wkend' : ''}${offWeekday ? ' is-off' : ''}${info.kind === 'makeup' ? ' is-makeup' : ''}${day === today ? ' is-today' : ''}${day < today ? ' is-past' : ''}${wk > 0 ? ' is-wk2' : ''}${drop?.zone === day ? ' is-drop' : ''}`}
        data-zone={day}
        data-daykind={info.kind}
        {...zoneProps(day)}
      >
        <div
          className="tp-day__h"
          onContextMenu={(e) => {
            e.preventDefault()
            onDayMenu?.(day, e.currentTarget)
          }}
        >
          {isSat && onWeekendOpen && !forceWkend && (
            <button type="button" className="tp-wkend__fold" onClick={() => onWeekendOpen(false)} title="收起周末" aria-label="收起周末">
              <IconChev dir="left" />
            </button>
          )}
          <b>{wdName(day)}</b>
          {md(day)}
          {day === today && <span>今天</span>}
          {tag && (
            <span className={`tp-day__cal${info.kind === 'makeup' || info.kind === 'work' ? ' is-work' : ''}`} title={tagWhy}>
              {tag}
            </span>
          )}
          {/* 「剩」挂在标题行右边(同比稿页):扫一眼一排列头就知道哪天还有空,不用往下找第二行。 */}
          {load && (
            <>
              <span className="tp-sp" />
              <LeftLabel left={load.freeMin} />
            </>
          )}
        </div>
        {offWeekday && <div className="tp-day__offnote">{info.name ? `${info.name} · 放假` : '休息'},不算容量</div>}
        {load && (
          <>
            <CapBar load={load} segs={segs} />
            <div className="tp-cap__lbl">
              <span>
                会 {fmtEffort(load.blockMin) || '0m'}
                {load.reserveMin > 0 && <> · 留 {fmtEffort(load.reserveMin)}</>} · 活 {fmtEffort(load.workMin) || '0m'}
              </span>
              <span>/ {fmtEffort(load.capMin)}</span>
            </div>
          </>
        )}
        {restamp > 0 && (
          <div className="tp-restamp">
            <button
              type="button"
              className="tp-btn"
              onClick={restampToday}
              title="从此刻起,把今天没钉住的按现在的先后重新排钟点(钉住的、日历的不动)。toast 里能撤销。"
            >
              按现在重排
            </button>
            <span>{restamp} 条的钟点会变</span>
          </div>
        )}
        {reserve ? (
          <div className="tp-card__why" style={{ marginTop: -4, marginBottom: 8, boxShadow: 'none', paddingTop: 0 }}>
            留出 {fmtEffort(reserve)}{draft?.reserveWhy ? ` —— ${draft.reserveWhy}` : ''}
          </div>
        ) : null}
        {meets.length > 0 && (
          <div className="tp-meets">
            <button type="button" className="tp-meets__sum" onClick={() => toggleMeets(day)} aria-expanded={openMeets.has(day)}>
              <IconCal />
              {meets.length} 场会 · {fmtEffort(load?.blockMin ?? 0) || '0m'}
              <span className="tp-meets__chev" aria-hidden="true">{openMeets.has(day) ? '▾' : '▸'}</span>
            </button>
            {openMeets.has(day) && (
              <div className="tp-meets__list">
                {meets.map((m) => (
                  <div key={m.id}>
                    <span>{new Date(m.scheduled as string).toTimeString().slice(0, 5)}</span>
                    <em title={m.title}>{m.title}</em>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="tp-zone">
          {conts.map((c) => renderCard(c, { day, seg: runOf(c).indexOf(day), ...slotOf(slots, c) }))}
          {zoneCards(day, items, (c) => renderCard(c, { day, ord: true, ...slotOf(slots, c) }))}
          {dones.map((c) => renderCard(c, { day }))}
        </div>
      </div>
    )
  }

  /**
   * 收起的周末条:列头「周末 ›」是按钮(整条也能点),下面六 / 日两组,每条一个项目色点(没项目的 muted)。
   * 点数封顶 WK_DOTS,多出来的写「+n」—— 不默默截断(会低报的计数比没有更坏)。
   * 用 cards 而不是原始 tasks:草案 / 刚拖完的乐观值也照着画。
   */
  const renderWkStrip = (w: number): React.ReactNode => {
    const pair = wkends[w] as number[]
    const toggle = onWeekendOpen ? () => onWeekendOpen(true) : undefined
    return (
      <div
        key={`we-${w}`}
        className={`tp-wkend${w > 0 ? ' is-wk2' : ''}${toggle ? ' is-btn' : ''}`}
        onClick={toggle}
        title="周末不排活;排在周末的照样在清单里。点开看周六 / 周日"
      >
        {toggle ? (
          <button
            type="button"
            className="tp-wkend__open"
            aria-label="展开周末"
            aria-expanded={false}
            onClick={(e) => {
              e.stopPropagation()
              toggle()
            }}
          >
            周末
            <IconChev dir="right" />
          </button>
        ) : (
          <div className="tp-day__h">周末</div>
        )}
        {pair.map((d) => {
          const on = cards.filter((c) => c.pos.day === d).sort(cardOrder)
          return (
            <div key={d} className="tp-wkend__grp">
              <em>{WD[new Date(d).getDay()]}</em>
              {on.slice(0, WK_DOTS).map((c) => (
                <i key={c.t.id} style={{ ['--pc' as string]: projectOf(c.t, prefs.projects)?.color ?? 'var(--muted)' }} title={c.t.title} />
              ))}
              {on.length > WK_DOTS && <small>+{on.length - WK_DOTS}</small>}
            </div>
          )
        })}
      </div>
    )
  }

  // 标题的数 = 池里看得见的每一张(逾期 + 没定日期)。原来只数没定日期的:池里 6 张、标题写 4 条。
  const poolTotal = [...overdue, ...pool].reduce((a, c) => a + (c.t.effortMin ?? 0), 0)

  return (
    <div className="tp-board-wrap" ref={rootRef}>
      {draft && (
        <DraftBar draft={draft} tasks={tasks} plan={{ spans: prefs.workSpans, nowMs: nowSlot, doneStates: workflow.done }} setDraft={setDraft} onToast={onToast} />
      )}
      <div className={`tp-board${thinking ? ' is-thinking' : ''}`}>
        <div className={`tp-pool${drop?.zone === -1 ? ' is-drop' : ''}`} data-zone="-1" {...zoneProps(-1)}>
          <div className="tp-pool__h">
            待排 <em>{overdue.length + pool.length} 条{poolTotal > 0 ? ` · ≈${fmtEffort(poolTotal)}` : ''}</em>
          </div>
          {thinking && (
            <div className="tp-thinking">
              <span className="tp-spin" />
              助理在排…
            </div>
          )}
          {overdue.length > 0 && (
            <>
              <div className="tp-pool__sub">逾期 {overdue.length}</div>
              {overdue.map((c) => renderCard(c, { inPool: true }))}
            </>
          )}
          {overdue.length > 0 && pool.length > 0 && <div className="tp-pool__sub" style={{ color: 'var(--muted)' }}>没定日期 {pool.length}</div>}
          {zoneCards(-1, pool, (c) => renderCard(c, { ord: true, inPool: true }))}
          {pool.length === 0 && overdue.length === 0 && !thinking && (
            <div className="tp-board-empty">没有待排的。用右下角的 + 记几条,或者把卡片拖回这里。</div>
          )}
          <div className="tp-keys">
            拖动排先后 / 换天,钟点按落点重算 · <kbd>⌥↑↓</kbd> 先后 · <kbd>⌥←→</kbd> 换天 · <kbd>⌥⇧←→</kbd> 跨天 · <kbd>⌥0</kbd> 放回待排 · <kbd>e</kbd> 估时
          </div>
        </div>
        <div className="tp-days-col">
          {missYears.length > 0 && (
            <div className="tp-calmiss" role="status">
              {missYears.join('、')} 年的放假安排还没收录,这几天只按周末算(国务院一般 11 月发下一年的安排,发了会自动更新)
            </div>
          )}
          <div
            className={`tp-days${wkOpen ? ' is-wkend-open' : ''}`}
            style={{
              gridTemplateColumns: wkOpen
                ? 'repeat(7, minmax(var(--tp-col-min, 150px), 1fr))'
                : 'repeat(5, minmax(var(--tp-col-min, 150px), 1fr)) 56px',
              // 有图层时每周多出一行横条:那一行按内容高(max-content),不参与 align-content 的拉伸 ——
              // 日列那一行照旧 minmax(max-content, auto)(理由见 tasks-sched.css 的 .tp-days)。
              ...(hasLayer ? { gridTemplateRows: weeks.map(() => 'max-content minmax(max-content, auto)').join(' ') } : {})
            }}
          >
            <SpanLinks sib={sib} />
            {wkdays.map((wk, w) => [
              ...(hasLayer
                ? [
                    <IntegLayerBand
                      key={`layer-${w}`}
                      layers={layers}
                      cols={wkOpen ? (weeks[w] ?? []).map((d) => [d]) : [...wk.map((d) => [d]), wkends[w] ?? []]}
                      onOpenTask={onSelect}
                    />
                  ]
                : []),
              ...wk.map((d) => renderDay(d, w)),
              ...(wkOpen ? (wkends[w] as number[]).map((d) => renderDay(d, w)) : [renderWkStrip(w)])
            ])}
          </div>
        </div>
      </div>
      {tip &&
        createPortal(
          <div className={`tp-whytip${tip.left ? ' is-left' : ''}`} style={{ left: tip.x, top: tip.y, ['--dx' as string]: tip.left ? '4px' : '-4px' }}>
            <div className="tp-whytip__h">
              {tip.kind === 'ai' ? (
                <>
                  <IconSparkle size={11} />
                  {tip.head ?? 'AI 为什么排在这儿'}
                </>
              ) : tip.kind === 'clock' ? (
                <>
                  <IconPin />
                  钉住的
                </>
              ) : (
                <>
                  <IconPin />
                  挪不动的
                </>
              )}
            </div>
            {tip.text}
          </div>,
          document.body
        )}
    </div>
  )
}

/**
 * 跨天那件事几段卡之间的连接线(走线规则在 task-board-links.ts)。挂在 `.tp-days` 第一个孩子的位置:
 * 绝对定位、坐标用滚动容器的内容坐标(跟着一起滚);排在卡片前面,所以线从卡片底下穿过、不压卡。
 *
 * ⚠️ svg 本身只有 1×1、overflow 可见 —— 撑成内容那么大的话,内容变小时它会把滚动区域顶住不缩。
 * ⚠️ 每次看板渲染都量一次(useLayoutEffect 不带依赖)+ 容器尺寸变了(改窗口 / 拉开侧栏,卡片折行会变高)
 *    + 动画演完(草案卡的入场是 transform,演到一半量的位置是歪的)。量出来没变就不 setState,不会自激。
 */
function SpanLinks({ sib }: { sib: string | null }): React.JSX.Element {
  const ref = useRef<SVGSVGElement | null>(null)
  const [paths, setPaths] = useState<LinkPath[]>([])
  const measure = useRef((): void => {
    const host = ref.current?.parentElement
    if (!host) return
    const runs = new Map<string, HTMLElement[]>()
    host.querySelectorAll<HTMLElement>('.tp-card[data-span]').forEach((el) => {
      const id = el.dataset['span'] as string
      const arr = runs.get(id) ?? []
      arr[Number(el.dataset['seg'])] = el
      runs.set(id, arr)
    })
    // 没有跨天的卡就别碰几何:下面第一次读位置会逼浏览器当场把整页排一遍(几十毫秒)。
    if (runs.size === 0) {
      setPaths((p) => (p.length === 0 ? p : []))
      return
    }
    const hr = host.getBoundingClientRect()
    const ox = host.scrollLeft - hr.left
    const oy = host.scrollTop - hr.top
    // 接在标题那一行的高度(卡片上内边距 7 + 半行),不接在卡片正中:几段卡高矮不一(第一段带标签那排),
    // 接正中的话顶端对齐的两张卡也会拐两个弯。
    const port = (r: DOMRect): number => r.top + oy + Math.min(17, r.height / 2)
    const hops: LinkHop[] = []
    for (const [id, els] of runs) {
      for (let k = 0; k + 1 < els.length; k++) {
        const a = els[k]
        const b = els[k + 1]
        if (!a || !b) continue
        const ra = a.getBoundingClientRect()
        const rb = b.getBoundingClientRect()
        hops.push({ id, k, color: a.style.getPropertyValue('--pc'), x1: ra.right + ox, y1: port(ra), x2: rb.left + ox, y2: port(rb) })
      }
    }
    const next = routeLinks(hops)
    // 端点只由两端坐标决定,而 d 已经包含两端坐标 —— 比 d 就够了。
    setPaths((p) => (p.length === next.length && p.every((x, i) => x.d === next[i]?.d && x.color === next[i]?.color) ? p : next))
  })
  useLayoutEffect(() => measure.current())
  useEffect(() => {
    const host = ref.current?.parentElement
    if (!host) return
    const on = (): void => measure.current()
    const ro = new ResizeObserver(on)
    ro.observe(host)
    host.addEventListener('animationend', on)
    host.addEventListener('transitionend', on)
    return () => {
      ro.disconnect()
      host.removeEventListener('animationend', on)
      host.removeEventListener('transitionend', on)
    }
  }, [])
  return (
    <svg ref={ref} className="tp-links" width={1} height={1} aria-hidden="true">
      {paths.map((p) => (
        <g key={`${p.id}:${p.k}`} className={sib === p.id ? 'is-sib' : undefined} style={p.color ? { color: p.color } : undefined}>
          <path d={p.d} data-link={p.id} />
          {p.ends.map(([cx, cy], i) => (
            <circle key={i} cx={cx} cy={cy} r={DOT} data-end={i === 0 ? 'out' : 'in'} />
          ))}
        </g>
      ))}
    </svg>
  )
}

/** 列里那张卡在这天的钟点(续段用续段那一天的)。 */
function slotOf(slots: Map<string, Slot>, c: Card): { slot?: Slot } {
  const s = slots.get(c.t.id)
  return s ? { slot: s } : {}
}

/**
 * 卡上的钟点那一小段:
 *  - 带钟点的(锚)照写着的画;没钉住、钟点已经过了还没做完 → 「原定 10:00」警示色(§7.1-6:不在后台自动改,
 *    等你动这一列或点「按现在重排」);
 *  - 只有日期的 → 「≈ 10:00–11:00」(按工作时间段和先后估的,没写进去;草案里 = 应用时会写的);
 *  - 排到最后一段工作时间都没放下 → 「超出」;
 *  - 过去那几天只有日期的不估(那边有「已过」)。
 */
export function clockLabel(
  c: Pick<Card, 'pin' | 'pos' | 'done' | 't'>,
  slot: Slot | undefined,
  past: boolean,
  now: number,
  draftOn: boolean
): { text: string; warn?: boolean; est?: boolean; title?: string } | null {
  if (c.done) return c.pos.at !== undefined ? { text: hhmm(c.pos.at) } : null
  if (!slot) return null
  if (slot.over) return { text: '超出', warn: true, title: '排到最后一段工作时间结束都没放下 —— 只有日期,没给钟点' }
  if (slot.anchor) {
    const end = (slot.segs.at(-1) as [number, number])[1]
    if (!c.pin && c.pos.at !== undefined && end <= now) {
      return {
        text: `原定 ${hhmm(c.pos.at)}`,
        warn: true,
        title: '定的钟点已经过了、还没做完。动一下这一列(拖一张卡),或者今天那列的「按现在重排」,会给它重新排。'
      }
    }
    return { text: fmtSegs(slot.segs) }
  }
  if (past) return null
  return {
    text: `≈ ${fmtSegs(slot.segs)}`,
    est: true,
    title: draftOn ? '应用排期时按这个钟点写进去' : '按工作时间段和先后估的,还没写进去 —— 拖一下这一列或「按现在重排」才会写'
  }
}

const IconCal = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3.5" y="5" width="17" height="15" rx="2" />
    <path d="M3.5 10h17M8 3v4M16 3v4" />
  </svg>
)

function EffortText({ effortMin, share, pin }: { effortMin: number | undefined; share: number | undefined; pin: boolean }) {
  if (pin && !effortMin) return null
  if (!effortMin)
    return (
      <span className="tp-card__eff is-none" title="还没估时 —— 选中后按 e">
        ≈?
      </span>
    )
  return (
    <span className="tp-card__eff">
      ≈{fmtEffort(share ?? effortMin) || '0m'}
      {share !== undefined && share !== effortMin && <small> / {fmtEffort(effortMin)}</small>}
    </span>
  )
}

function DraftBar({
  draft,
  tasks,
  plan,
  setDraft,
  onToast
}: {
  draft: BoardDraft
  tasks: readonly OrgTask[]
  plan: Parameters<typeof draftPatches>[2]
  setDraft: React.Dispatch<React.SetStateAction<BoardDraft | null>>
  onToast: (t: Toast) => void
}) {
  const [busy, setBusy] = useState(false)
  if (draft.status === 'thinking') return null
  if (draft.status === 'error')
    return (
      <div className="tp-draftbar is-err" role="status">
        <b>没排成</b>
        {draft.error}
        <span className="tp-sp" />
        <button type="button" className="tp-btn" onClick={() => setDraft(null)}>
          知道了
        </button>
      </div>
    )
  if (draft.status === 'applied')
    return (
      <div className="tp-draftbar is-applied" role="status">
        <b>已应用</b>
        改了 {draft.appliedN ?? 0} 条待办的日期 / 钟点 / 先后。
        <span className="tp-sp" />
        {draft.undo && (
          <button type="button" className="tp-btn" onClick={draft.undo}>
            撤销
          </button>
        )}
        <button type="button" className="tp-btn" onClick={() => setDraft(null)}>
          关闭
        </button>
      </div>
    )
  const all = [...draft.pos.values()]
  const placed = all.filter((p) => p.day >= 0 && !p.fixed).length
  const left = all.filter((p) => p.day < 0).length
  const moved = all.filter((p) => p.moved).length
  const spans = all.filter((p) => p.day >= 0 && !p.fixed && p.span > 1).length
  const patches = draftPatches(draft, tasks, plan)
  return (
    <div className="tp-draftbar" role="status">
      <b>草案</b>
      排了 {placed} 条{spans > 0 && `(${spans} 条跨天)`}
      {left > 0 && `,${left} 条放不下留在待排`}
      {moved > 0 && ` · 你挪过 ${moved} 条`}
      {draft.model && <small>· {draft.model}</small>}
      <small>· 悬停卡片看理由,上下拖调先后 · 还没写盘</small>
      <span className="tp-sp" />
      <button type="button" className="tp-btn" onClick={() => setDraft(null)}>
        放弃
      </button>
      <button
        type="button"
        className="tp-btn tp-btn--pri"
        disabled={busy || patches.length === 0}
        onClick={() => {
          setBusy(true)
          void window.api.tasks
            .updateMany(patches)
            .then((r) => {
              const run = undoOfMany(r)
              const undo =
                r.undo.length > 0
                  ? pushTaskUndo('这次 AI 排期', async () => {
                      const why = await run()
                      // 只收「已应用」那条:⌃/ 按下来的时候,人可能已经在看下一份草案了。
                      setDraft((d) => (d?.status === 'applied' ? null : d))
                      return why
                    })
                  : undefined
              setDraft({ ...draft, status: 'applied', ...(undo ? { undo } : {}), appliedN: new Set(patches.map((p) => p.id)).size - r.refused.length })
              if (r.refused.length) onToast({ text: `${r.refused.length} 条没写进去(会议 / 回收站里的)` })
            })
            .finally(() => setBusy(false))
        }}
      >
        应用排期{patches.length > 0 ? `(${new Set(patches.map((p) => p.id)).size})` : ''}
      </button>
    </div>
  )
}

/** 收起的周末条上每天最多画几个点;条只有 56px 宽、竖着排,再多就是一根柱子了。 */
const WK_DOTS = 8

function IconChev({ dir }: { dir: 'left' | 'right' }): React.JSX.Element {
  return (
    <svg data-glyph="chevron" data-glyph-variant={dir} viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={dir === 'right' ? 'M4.5 2.5 8 6l-3.5 3.5' : 'M7.5 2.5 4 6l3.5 3.5'} />
    </svg>
  )
}

/** 一天是不是周末 —— 再导出一次,省得 tasks.tsx 为一个判断多 import 一个模块。 */
export { isWeekend }

