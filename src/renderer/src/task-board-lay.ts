// 看板一列怎么摆 + 写盘补丁怎么算(设计稿 设计文档 §7)。纯函数,不碰 React。
//
// 一列 = 续段(跨天的事在前面几天起的)+ 当天起的那几张。每张卡在这天的钟点由 shared/task-slots 算:
//  - 带钟点的(钉住的、锁死的、还没被重排过的未钉住的)当锚,照写着的钟点画;
//  - 只有日期的按先后往剩下的空里填,画成「≈ 估计」;
//  - 显示顺序 = 开始时刻,超出的垫底。
//
// 什么时候写钟点(§7.1-6,只在人动手时):
//  - 拖动 / 键盘挪 → 目标那天按「人看见的先后」整列重写未钉住的(§7.4-2),被拖那条钉住的照样写、仍钉住;
//  - 「按现在重排今天」→ 今天整列重写未钉住的;
//  - 应用 AI 草案 → 草案里的那几条按草案的先后写,别的不碰。

import type { OrgTask } from '../../shared/tasks'
import type { TaskPatchItem } from '../../shared/api/tasks'
import {
  blockCounts,
  blockIvsOn,
  compareInDay,
  dayStart,
  isBlockTask,
  workdaysFrom,
  type Iv,
  type WorkSpan
} from '../../shared/task-capacity'
import { clockAt, layDay, needOn, stampDay, type Slot, type StampEntry } from '../../shared/task-slots'
import { ymd } from '../../shared/task-plan'
import { isMirrorTask } from '../../shared/butler'

// ── 草案(AI 排出来的、还没写盘的) ─────────────────────────────────────────

export interface DraftPos {
  /** 本地 0 点 ms;-1 = 留在待排。 */
  day: number
  span: number
  /** 当天的先后(0 起,草案内部用,应用时换成 RANK_STEP 的倍数)。 */
  ord: number
  why?: string
  /** 📌 期间里原来就排着、这次不许挪的。 */
  fixed?: boolean
  /** 人在草案上又亲手挪过。 */
  moved?: boolean
}

export interface BoardDraft {
  status: 'thinking' | 'ready' | 'error' | 'applied'
  error?: string
  days: number[]
  pos: Map<string, DraftPos>
  reserve: Map<number, number>
  reserveWhy?: string
  model?: string
  /** 「应用」之后的撤销(和 ⌃/ 是同一步,见 task-undo.ts)。 */
  undo?: () => void
  appliedN?: number
}

// ── 卡 ──────────────────────────────────────────────────────────────────────

export interface Pos {
  day: number
  span: number
  rank: number | undefined
  /** 带钟点的那一刻(锚);只有日期的没有。草案里模型排的没有(应用时才算)。 */
  at?: number
}

export interface Card {
  t: OrgTask
  pos: Pos
  /** 钉住的(OrgTask.pinned)或锁死的:AI 排期 / 重排不挪它,卡上画 📌。 */
  pin: boolean
  /**
   * 锁死、根本拖不动:外部镜像来的(scheduled 归源头管,主进程的镜像字段闸会拒)、重复的(挪一条 = 改整个序列)。
   * 钉住的手建待办只是 pin、不是 locked —— 拖它照样能挪,落下按落点算钟点、仍然钉住(§7.1-8)。
   */
  locked: boolean
  draft?: DraftPos
  /** 已完成的(只在「显示已完成」开着时上板):列底置灰、拖不动、不吃容量。 */
  done?: boolean
}

export function realPosOf(t: Pick<OrgTask, 'scheduled' | 'spanDays' | 'rank'>): Pos {
  if (!t.scheduled) return { day: -1, span: 1, rank: t.rank }
  const at = clockAt(t)
  return {
    day: dayStart(Date.parse(t.scheduled)),
    span: t.spanDays && t.spanDays > 1 ? t.spanDays : 1,
    rank: t.rank,
    ...(at !== undefined ? { at } : {})
  }
}

/** 草案里的位置:📌 fixed 的照它原来的钟点(应用时不挪它);模型排的、人挪过的没有钟点(应用时才算)。 */
export function draftPosOf(t: OrgTask, d: DraftPos): Pos {
  const at = d.fixed && d.day >= 0 ? clockAt(t) : undefined
  return { day: d.day, span: d.span, rank: d.ord, ...(at !== undefined ? { at } : {}) }
}

export function makeCard(t: OrgTask, pos: Pos, d?: DraftPos): Card {
  const locked = isMirrorTask(t) || !!t.recurrence
  return { t, pos, pin: locked || t.pinned === true, locked, ...(d ? { draft: d } : {}) }
}

/** 同一天里的先后:草案里的按草案(在前),其余按 rank → 优先级 → 创建时间。 */
export function cardOrder(a: Card, b: Card): number {
  if (a.draft && b.draft) return a.draft.ord - b.draft.ord
  if (a.draft || b.draft) return a.draft ? -1 : 1
  return compareInDay(
    { rank: a.pos.rank, priority: a.t.priority, createdAt: a.t.createdAt },
    { rank: b.pos.rank, priority: b.t.priority, createdAt: b.t.createdAt }
  )
}

export const runOf = (c: Card): number[] => (c.pos.span > 1 ? workdaysFrom(c.pos.day, c.pos.span) : [c.pos.day])

/** 某天那一列:续段(按起始日、先后)+ 当天起的(按先后,还不是显示顺序)。 */
export function columnCards(cards: readonly Card[], day: number): { conts: Card[]; items: Card[] } {
  const conts: Card[] = []
  const items: Card[] = []
  for (const c of cards) {
    if (c.pos.day < 0) continue
    if (c.pos.day === day) items.push(c)
    else if (c.pos.span > 1 && c.pos.day < day && runOf(c).includes(day)) conts.push(c)
  }
  items.sort(cardOrder)
  conts.sort((a, b) => a.pos.day - b.pos.day || cardOrder(a, b))
  return { conts, items }
}

export interface LayCtx {
  spans: readonly WorkSpan[]
  nowMs?: number
  /** 当天会议占掉的区间。 */
  blocksOn: (day: number) => Iv[]
}

/** 一条在列表里的角色:写钟点 + rank / 只重编 rank / 都不碰(占时间而已)。 */
export type Role = 'write' | 'rank' | 'keep'

/**
 * 列 → StampEntry。续段一律「都不碰」(rank 归起始日、钟点没地方写);不写的带钟点的当锚。
 * 显示和写盘用的是同一份,所以看板上画的就是应用 / 重排出来的样子。
 */
export function columnEntries(day: number, conts: readonly Card[], list: readonly Card[], role: (c: Card) => Role): StampEntry[] {
  const out: StampEntry[] = []
  for (const c of conts) {
    out.push({ t: c.t, need: needOn(c.t.effortMin, c.pos.span, runOf(c).indexOf(day)), write: false, keepRank: true })
  }
  for (const c of list) {
    const r = role(c)
    const at = r !== 'write' ? c.pos.at : undefined
    out.push({
      t: c.t,
      need: needOn(c.t.effortMin, c.pos.span, 0),
      ...(at !== undefined ? { at } : {}),
      write: r === 'write',
      ...(r === 'keep' ? { keepRank: true } : {})
    })
  }
  return out
}

/**
 * 摆一列(显示用,不写盘)。回来的 `items` 是显示顺序:按开始时刻,超出的垫底(保持先后)。
 */
export function layColumn(cards: readonly Card[], day: number, ctx: LayCtx): { conts: Card[]; items: Card[]; slots: Map<string, Slot> } {
  const { conts, items } = columnCards(cards, day)
  const entries = columnEntries(day, conts, items, () => 'keep')
  const slots = layDay({
    day,
    spans: ctx.spans,
    ...(ctx.nowMs !== undefined ? { nowMs: ctx.nowMs } : {}),
    blocks: ctx.blocksOn(day),
    entries: entries.map((e) => ({ id: e.t.id, need: e.need, ...(e.at !== undefined ? { at: e.at } : {}) }))
  })
  const startOf = (c: Card): number => {
    const s = slots.get(c.t.id)
    return s && !s.over && s.segs[0] ? s.segs[0][0] : Infinity
  }
  // 稳定排序:同一时刻 / 都超出的保持先后。
  const shown = items.map((c, i) => ({ c, i, s: startOf(c) })).sort((a, b) => a.s - b.s || a.i - b.i)
  return { conts, items: shown.map((x) => x.c), slots }
}

/**
 * 清单日视图要的那一天的钟点(2026-11-14):和看板那一列**同一份**摆法 —— 卡的取法照 TaskBoard
 * (未完成、不是占时段的会议;没日期的不上列),不含草案 / 乐观值。清单拿它决定只有日期的那几条
 * 落哪个时段、是不是真的「超出」;两边各算一份的话,看板写 ≈10:50、清单说超出(用户看到过)。
 */
export function daySlots(opts: {
  tasks: readonly OrgTask[]
  doneStates: readonly string[]
  day: number
  spans: readonly WorkSpan[]
  nowMs: number
}): Map<string, Slot> {
  const live = opts.tasks.filter((t) => !t.deletedAt)
  const cards: Card[] = []
  for (const t of live) {
    if (opts.doneStates.includes(t.state) || isBlockTask(t)) continue
    const c = makeCard(t, realPosOf(t))
    if (c.pos.day >= 0) cards.push(c)
  }
  return layColumn(cards, opts.day, {
    spans: opts.spans,
    nowMs: opts.nowMs,
    blocksOn: (d) => blockIvsOn(live, d, blockCounts)
  }).slots
}

/**
 * 人在 `day` 那列上动了手(拖进来 / 键盘挪 / 改跨天 / 「按现在重排」)之后,整列要写的补丁。
 *
 * `list` 是动完之后**人看见的先后**(被拖那条已经插在落点)。未钉住的全部按它重写钟点(§7.4-2);
 * `moved` 那条不管钉没钉住都写(钉住的拖了 = 改了它的钟点,仍然钉住,§7.1-8);钉住的其余几条
 * 当锚、只重编 rank;锁死的(日历 / 重复)什么都不碰。
 */
export function restampColumn(opts: {
  day: number
  conts: readonly Card[]
  list: readonly Card[]
  moved?: string
  ctx: LayCtx
  extra?: ReadonlyMap<string, Record<string, unknown>>
}): { patches: TaskPatchItem[]; slots: Map<string, Slot> } {
  const { day, ctx } = opts
  return stampDay({
    day,
    spans: ctx.spans,
    ...(ctx.nowMs !== undefined ? { nowMs: ctx.nowMs } : {}),
    blocks: ctx.blocksOn(day),
    entries: columnEntries(day, opts.conts, opts.list, (c) =>
      c.t.id === opts.moved ? 'write' : c.locked ? 'keep' : c.pin ? 'rank' : 'write'
    ),
    ...(opts.extra ? { extra: opts.extra } : {})
  })
}

/** 补丁落到一条上之后它的位置(乐观值用 —— 快照回来之前先按写进去的画)。 */
export function posAfter(t: OrgTask, patch: Record<string, unknown>): Pos {
  const pick = <K extends 'scheduled' | 'spanDays' | 'rank'>(k: K): OrgTask[K] =>
    (k in patch ? (patch[k] ?? undefined) : t[k]) as OrgTask[K]
  return realPosOf({ scheduled: pick('scheduled'), spanDays: pick('spanDays'), rank: pick('rank') })
}

/** 跨天天数变了才写。 */
export function spanPatch(t: Pick<OrgTask, 'spanDays'>, span: number): Record<string, unknown> {
  const cur = t.spanDays && t.spanDays > 1 ? t.spanDays : 1
  return cur !== span ? { spanDays: span > 1 ? span : null } : {}
}

/**
 * 草案 → 写盘补丁。草案里有条目落进去的那几天,按草案的先后摆一遍,模型排的 / 人挪过的 / 📌 只有日期的
 * 写钟点 + rank(超出的落回只有日期);📌 带钟点的当锚不动;不在草案里的(钉住的、等别人的 ……)只占时间。
 * 摆法和看板上草案的画法是同一个(显示模式、不跳游标),应用出来就是你看见的那样。
 *
 * 模型排的那些顺带把理由写进 `planNote`(用户 2026-11-09:应用之后理由要留下来,以后能看)。
 * 人在草案上亲手挪过的不写 —— 那条理由说的是模型排的那天,不是你挪去的那天;这种和"模型没给理由"
 * 一样,把旧的 planNote 清掉(它讲的是更早那次排期的位置,留着只会误导)。
 * `at` 是参数只为测试钉得住;正常调用用当下。
 */
export function draftPatches(
  draft: BoardDraft,
  tasks: readonly OrgTask[],
  opts: { spans: readonly WorkSpan[]; nowMs?: number; doneStates: readonly string[]; at?: string }
): TaskPatchItem[] {
  const at = opts.at ?? new Date().toISOString()
  const done = new Set(opts.doneStates)
  const live = tasks.filter((t) => !t.deletedAt)
  const cards: Card[] = []
  for (const t of live) {
    if (done.has(t.state) || isBlockTask(t)) continue
    const d = draft.pos.get(t.id)
    cards.push(makeCard(t, d ? draftPosOf(t, d) : realPosOf(t), d))
  }
  const ctx: LayCtx = {
    spans: opts.spans,
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    blocksOn: (day) => blockIvsOn(live, day, blockCounts)
  }
  const out: TaskPatchItem[] = []
  const days = [...new Set([...draft.pos.values()].filter((p) => p.day >= 0).map((p) => p.day))].sort((a, b) => a - b)
  for (const day of days) {
    const { conts, items } = columnCards(cards, day)
    const extra = new Map<string, Record<string, unknown>>()
    for (const c of items) {
      const p = c.draft
      if (!p || p.fixed) continue
      const patch: Record<string, unknown> = spanPatch(c.t, p.span)
      const why = !p.moved ? p.why?.trim() : undefined
      if (why) {
        if (c.t.planNote?.why !== why || c.t.planNote.day !== ymd(day)) patch['planNote'] = { why, at, day: ymd(day) }
      } else if (c.t.planNote) patch['planNote'] = null
      if (Object.keys(patch).length) extra.set(c.t.id, patch)
    }
    const { patches } = stampDay({
      day,
      spans: ctx.spans,
      ...(ctx.nowMs !== undefined ? { nowMs: ctx.nowMs } : {}),
      blocks: ctx.blocksOn(day),
      jump: false,
      entries: columnEntries(day, conts, items, (c) => (c.draft ? (c.pos.at !== undefined ? 'keep' : 'write') : 'keep')),
      extra
    })
    out.push(...patches)
  }
  // 人在草案上亲手拖回待排的、原来排着日子的 → 清掉日期。模型自己留在待排的不动(那是"没排上",不是"取消排期")。
  const byId = new Map(tasks.map((t) => [t.id, t]))
  for (const [id, p] of draft.pos) {
    if (p.day >= 0 || !p.moved) continue
    const t = byId.get(id)
    if (t?.scheduled)
      out.push({
        id,
        patch: { scheduled: null, spanDays: null, rank: null, ...(t.scheduledEnd ? { scheduledEnd: null } : {}), ...(t.planNote ? { planNote: null } : {}) }
      })
  }
  return out
}
