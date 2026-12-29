// 「被外部镜像的待办」的核心那一半(插件化方案 §4.3 ② `tasks.mirror`)。
//
// 生产方(日历同步、插件)只交出「这个窗口里外部现在有哪些条目」;落库、锁字段(`MIRRORED_FIELDS`,由
// `importTasks` 覆写)、窗口里消失了的怎么撤,都由核心做 —— 撤的规矩只有一份:
//   * 上面没有人写的东西(备注、计时)→ 删;
//   * 有 → 留着,标成「已取消」,说一声(只说一次);
//   * 正在计时的 → 这一跳不动,等收了钟再说。
import type { OrgTask, TaskImport, TaskMirror, TaskSource } from '../shared/tasks'
import { isTrashedTask } from '../shared/tasks'
import { addDerivedMirrorTags, backfillMirror, getSnapshot, importTasks, removeTask, setTaskState } from './tasks'
import { notifyEvent } from './notify-event'

/** `importTasks` 给外部条目起的 id。 */
export function mirrorTaskId(kind: string, externalId: string): string {
  return `imp:${kind}:${externalId}`
}

/**
 * 这个工作流里"已取消"叫什么。默认工作流的 done 是 `['DONE','CANCELLED']`,而"外部那条被取消"跟
 * "我做完了"不是一回事 —— 所以优先找名字带 CANCEL 的那个状态,没有就退回第一个 done 状态。
 */
export function cancelledState(done: string[]): string {
  return done.find((s) => /cancel/i.test(s)) ?? done[0] ?? 'DONE'
}

/** 已经"留着 + 标成已取消"并提示过的待办。刻意只活在内存里:重启后最多再说一次。 */
const keptReported = new Set<string>()

export interface PruneMirrorOptions {
  kind: string
  /** 这次外部还在的 externalId。 */
  alive: Iterable<string>
  /** 取数窗口(毫秒时间戳,含两端)。**必须正好等于这次的取数范围**:窄了留幽灵,宽了拿没查过的日子去否定。 */
  from: number
  to: number
  /** 留着的那条怎么说(what = 「你写的备注」/「你的计时记录」,cancelled = 标成的状态名)。 */
  notice: (t: OrgTask, what: string, cancelled: string) => { key: string; title: string; body: string }
}

/** 窗口里外部已经没有了的镜像待办:能删就删,删不了就留着标成已取消。只碰 `imp:<kind>:` 这一片。 */
export function pruneMirror(o: PruneMirrorOptions): { removed: number; kept: number } {
  const alive = new Set([...o.alive].map((id) => mirrorTaskId(o.kind, id)))
  const prefix = mirrorTaskId(o.kind, '')
  const s = getSnapshot()
  const active = new Set(s.workflow.active)
  const cancelled = cancelledState(s.workflow.done)
  let removed = 0
  let kept = 0
  for (const t of s.tasks) {
    if (t.source.kind !== o.kind || !t.id.startsWith(prefix) || alive.has(t.id)) continue
    if (!t.scheduled) continue
    const ts = Date.parse(t.scheduled)
    if (!Number.isFinite(ts) || ts < o.from || ts > o.to) continue
    if (s.clocks.some((c) => c.taskId === t.id && c.end === null)) continue // 正在计时 → 等下一跳
    const r = removeTask(t.id, { auto: true })
    if (r.ok) {
      removed += 1
      continue
    }
    if (r.reason === 'not-found') continue
    kept += 1
    // 已经是完成/取消态的就别再动它,也别再提;回收站里的同理(他自己已经删了)。
    if (!active.has(t.state) || isTrashedTask(t)) continue
    setTaskState(t.id, cancelled)
    if (keptReported.has(t.id)) continue
    keptReported.add(t.id)
    const what = r.reason === 'has-notes' ? '你写的备注' : '你的计时记录'
    const n = o.notice(t, what, cancelled)
    // 说的是一条待办,点开就落在它身上。
    notifyEvent({ ...n, banner: false, target: { kind: 'tasks', taskId: t.id } })
  }
  return { removed, kept }
}

/** 插件交来的一条外部条目(核心盖上 source / mirror 再交给 importTasks)。 */
export interface MirrorItem {
  externalId: string
  title: string
  scheduled?: string
  scheduledEnd?: string
  deadline?: string
  tags?: string[]
  sourceInfo?: string
  room?: string
  /** 只在创建那一次落到备注上。 */
  notes?: string
}

export interface MirrorBatch {
  kind: string
  look: Pick<TaskSource, 'label' | 'glyph' | 'tone'>
  mirror: TaskMirror
  items: MirrorItem[]
  /** 给了 = 这是窗口内的全量,窗口里不在这批的要撤;不给 = 只增改。 */
  window?: { from: number; to: number }
}

/** 派生器看得见的那一条(落库之前)。 */
export interface MirrorDeriveInput {
  kind: string
  externalId: string
  mirror: TaskMirror
  scheduled?: string
}

/**
 * 镜像派生标签:按**核心**这边的状态给外部条目补标签(会议室那套还在核心时,由它补到场标签)。
 *
 * 为什么非得在落库前问:`importTasks` 会整片覆盖 `tags`,事后贴的活不过下一次同步;生产方(插件)又
 * 看不见核心的状态。派生器抛错就跳过它,不挡同步;去重、丢非字符串、封顶条数都由 importTasks 的 coerceTags 做。
 */
export type MirrorTagDeriver = (item: MirrorDeriveInput) => readonly string[]

const derivers = new Map<string, MirrorTagDeriver>()

/** 登记一个派生器。回注销函数(只撤自己登记的那一个)。 */
export function registerMirrorTagDeriver(id: string, fn: MirrorTagDeriver): () => void {
  derivers.set(id, fn)
  return () => {
    if (derivers.get(id) === fn) derivers.delete(id)
  }
}

/**
 * 插件声明的一枚派生标签(`ctx.tasks.mirrorTags.set`):「`kind` 来源里 `externalId` 这一条、开始时刻是
 * `scheduled` 的那一次,带上 `tag`」。核心不懂标签的意思 —— 会议室插件用它打到场标签。
 */
export interface MirrorTagEntry {
  kind: string
  externalId: string
  /** 给了 = 只认开始时刻(按毫秒比)相同的那一次 —— 会改了时间就不继承;不给 = 只认没有开始时刻的那条。 */
  scheduled?: string
  tag: string
}

function occurrence(kind: string, externalId: string, scheduled?: string): string {
  const t = scheduled ? Date.parse(scheduled) : NaN
  return `${kind}\u0000${externalId}\u0000${Number.isFinite(t) ? t : ''}`
}

/** owner → (条目 → 标签)。整表替换,不做增量 —— 插件那边自己的库才是真相,每次交全量。 */
const declared = new Map<string, Map<string, string[]>>()

/**
 * 登记(替换)某个插件声明的派生标签,并**当场**补到已经落库的匹配待办上(只增不减,见
 * tasks.ts 的 `addDerivedMirrorTags`)。空表 = 撤掉这个插件的派生器(已经贴上的等下一次同步自然消失)。
 * 回当场补上了几条。
 */
export function setMirrorTags(owner: string, entries: readonly MirrorTagEntry[]): { applied: number } {
  const id = `declared:${owner}`
  if (!entries.length) {
    declared.delete(owner)
    derivers.delete(id)
    return { applied: 0 }
  }
  const table = new Map<string, string[]>()
  for (const e of entries) {
    const k = occurrence(e.kind, e.externalId, e.scheduled)
    const cur = table.get(k)
    if (!cur) table.set(k, [e.tag])
    else if (!cur.includes(e.tag)) cur.push(e.tag)
  }
  declared.set(owner, table)
  derivers.set(id, (it) => table.get(occurrence(it.kind, it.externalId, it.scheduled)) ?? [])
  const changed = addDerivedMirrorTags((t) => (t.source.externalId ? (table.get(occurrence(t.source.kind, t.source.externalId, t.scheduled)) ?? []) : []))
  return { applied: changed.length }
}

function derivedTags(item: MirrorDeriveInput): string[] {
  const out: string[] = []
  for (const fn of derivers.values()) {
    try {
      out.push(...fn(item))
    } catch {
      /* 一个派生器坏了不挡同步 */
    }
  }
  return out
}

function withDerived(own: readonly string[] | undefined, item: MirrorDeriveInput): string[] | undefined {
  const extra = derivedTags(item)
  if (!extra.length) return own ? [...own] : undefined
  return [...(own ?? []), ...extra]
}

/** 一次镜像同步:增改 + (给了窗口时)撤掉窗口里消失的。 */
export function syncMirror(b: MirrorBatch): { added: number; updated: number; removed: number; kept: number } {
  // 插件化 1b 之前落盘的同 kind 旧条目没有 mirror / 外观:这批不覆盖的那些(早就过去的会)只能在这儿补。
  backfillMirror(b.kind, b.mirror, b.look)
  const batch: TaskImport[] = b.items.map((it) => {
    const tags = withDerived(it.tags, { kind: b.kind, externalId: it.externalId, mirror: b.mirror, ...(it.scheduled ? { scheduled: it.scheduled } : {}) })
    return {
      source: { kind: b.kind, externalId: it.externalId, ...b.look },
      mirror: { ...b.mirror },
      title: it.title,
      ...(tags ? { tags } : {}),
      ...(it.scheduled ? { scheduled: it.scheduled } : {}),
      ...(it.scheduledEnd ? { scheduledEnd: it.scheduledEnd } : {}),
      ...(it.deadline ? { deadline: it.deadline } : {}),
      ...(it.sourceInfo ? { sourceInfo: it.sourceInfo } : {}),
      ...(it.room ? { room: it.room } : {}),
      ...(it.notes ? { notes: it.notes } : {})
    }
  })
  const { added, updated } = importTasks(batch)
  if (!b.window) return { added, updated, removed: 0, kept: 0 }
  const noun = b.mirror.noun || '同步来的待办'
  const owner = b.mirror.ownerName || '来源'
  const { removed, kept } = pruneMirror({
    kind: b.kind,
    alive: b.items.map((i) => i.externalId),
    from: b.window.from,
    to: b.window.to,
    notice: (t, what, cancelled) => ({
      key: `mirror:cancelled-kept:${t.id}`,
      title: `${noun}没了,${what}我留着:「${t.title}」`,
      body: `${owner}上这条${noun}已经取消或移出了同步范围。它上面有${what},所以我没有删,只把它标成「${cancelled}」——要彻底删除请在待办里自己动手。`
    })
  })
  return { added, updated, removed, kept }
}
