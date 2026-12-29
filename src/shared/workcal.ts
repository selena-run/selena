// ─────────────────────────────────────────────────────────────────────────────
// 「哪天上班」的唯一判据 —— 法定节假日 + 调休补班 + 人手覆盖,纯函数(主进程 / 渲染层同一份)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 数据源是 NateScarlet/holiday-cn 的年文件(从国务院办公厅通知整理,`papers` 里带原文链接),
// 一年一个 `{year, papers, days:[{name, date, isOffDay}]}`,只列例外:isOffDay=true 放假、
// false 调休补班。落盘 / 刷新 / 合并在 main/holidays.ts;这里只认「一张表」,不碰 IO。
//
// 判定顺序:人手覆盖 > 这一年的官方表 > 周一到周五。
//
// ⚠️ **这一年没有官方表时退回「只看周末」,但调用方能问 `coverage()` 知道这是退回来的** ——
//    一份年历总有过期的时候,过期后不能静默给错答案:「没数据」必须看得见(看板列头会提示)。
// ⚠️ 表是模块级的一份状态:主进程启动时 `setWorkcal` 一次、刷新后再设;渲染层从 IPC 拿快照设进来。
//    两个进程各有各的副本,同一份数据。没设之前 = 空表 = 全部退回周末规则(单测默认就是这个)。

/** holiday-cn 年文件里的一天。 */
export interface HolidayDay {
  name: string
  /** 本地日期 `YYYY-MM-DD`。 */
  date: string
  /** true = 放假;false = 调休补班。 */
  isOffDay: boolean
}

/** holiday-cn 的一年(原格式,多余字段丢掉)。 */
export interface HolidayYear {
  year: number
  papers: string[]
  days: HolidayDay[]
}

/** 人手覆盖的一天:`off` true = 这天休息(年假 / 公司额外放假),false = 这天上班。 */
export interface DayOverride {
  off: boolean
  name?: string
}

/** 某一年的数据有了 / 变了 —— 设置页那一行「2027 年放假安排已更新」。 */
export interface WorkcalChange {
  year: number
  kind: 'added' | 'updated'
  /** ISO 时刻。 */
  at: string
}

/** 主进程 → 渲染层的整份快照。 */
export interface WorkcalSnapshot {
  years: HolidayYear[]
  /** `YYYY-MM-DD` → 覆盖。 */
  overrides: Record<string, DayOverride>
  /** 上次联网检查(不论成败)的 ISO 时刻;没检查过不给。 */
  checkedAt?: string
  /** 上次检查失败的原因(成功就清掉)。 */
  checkError?: string
  /** 最近几次「新增 / 更新」(新的在前,最多 MAX_CHANGES 条)。 */
  changes: WorkcalChange[]
}

export const MAX_CHANGES = 6

export type DayKind = 'work' | 'weekend' | 'holiday' | 'makeup'

export interface DayInfo {
  /** work = 平常工作日;weekend = 平常周末;holiday = 放假(含落在周末的法定假);makeup = 周末补班。 */
  kind: DayKind
  /** 节日名(「国庆节」)/ 覆盖的名字。平常日子没有。 */
  name?: string
  /** manual = 人手覆盖;official = 这一年有官方表(这天不论在不在表里都算);fallback = 这一年没表,按周末猜的。 */
  source: 'manual' | 'official' | 'fallback'
}

// ── 模块状态 ────────────────────────────────────────────────────────────────

const EMPTY: WorkcalSnapshot = { years: [], overrides: {}, changes: [] }

let snap: WorkcalSnapshot = EMPTY
/** year → (date → day),setWorkcal 时建好。 */
let index = new Map<number, Map<string, HolidayDay>>()
let version = 0
const subs = new Set<() => void>()

/** 换一张表(主进程:启动 / 刷新后;渲染层:拿到快照 / 收到推送)。 */
export function setWorkcal(next: WorkcalSnapshot): void {
  snap = next
  index = new Map(next.years.map((y) => [y.year, new Map(y.days.map((d) => [d.date, d]))]))
  version++
  for (const f of subs) f()
}

export function getWorkcal(): WorkcalSnapshot {
  return snap
}

/** 每换一次表 +1 —— 渲染层拿它当 memo 依赖(useSyncExternalStore 的 snapshot)。 */
export function workcalVersion(): number {
  return version
}

export function subscribeWorkcal(cb: () => void): () => void {
  subs.add(cb)
  return () => {
    subs.delete(cb)
  }
}

// ── 判定 ────────────────────────────────────────────────────────────────────

/** 本地日期 → `YYYY-MM-DD`(同 task-plan.ts 的 ymd;这里不 import 它,保持零依赖)。 */
export function localYmd(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function calWeekend(ms: number): boolean {
  const w = new Date(ms).getDay()
  return w === 0 || w === 6
}

/** 这一天是什么日子。 */
export function dayInfo(ms: number): DayInfo {
  const key = localYmd(ms)
  const wkend = calWeekend(ms)
  const o = snap.overrides[key]
  if (o) {
    if (o.off) return { kind: 'holiday', name: o.name || '休息', source: 'manual' }
    return { kind: wkend ? 'makeup' : 'work', ...(o.name ? { name: o.name } : {}), source: 'manual' }
  }
  const year = index.get(new Date(ms).getFullYear())
  if (!year) return { kind: wkend ? 'weekend' : 'work', source: 'fallback' }
  const d = year.get(key)
  if (!d) return { kind: wkend ? 'weekend' : 'work', source: 'official' }
  if (d.isOffDay) return { kind: 'holiday', name: d.name, source: 'official' }
  return { kind: wkend ? 'makeup' : 'work', name: d.name, source: 'official' }
}

/** 上班?(平常工作日 + 补班)。 */
export function isWorkday(ms: number): boolean {
  const k = dayInfo(ms).kind
  return k === 'work' || k === 'makeup'
}

/** 这一年有没有官方表。 */
export function coverage(year: number): 'official' | 'none' {
  return index.has(year) ? 'official' : 'none'
}

/** 有官方表的年份(升序)。 */
export function coveredYears(): number[] {
  return [...index.keys()].sort((a, b) => a - b)
}

/** 这几天里落在「没有官方表」的年份(去重升序)—— 看板 / 排期弹层据此提示。 */
export function uncoveredYears(days: readonly number[]): number[] {
  const ys = new Set<number>()
  for (const d of days) {
    const y = new Date(d).getFullYear()
    if (!index.has(y)) ys.add(y)
  }
  return [...ys].sort((a, b) => a - b)
}

// ── 读入 / 比较(主进程合并用,放这里是为了能裸测) ────────────────────────────

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/

/** 任意输入 → holiday-cn 年文件;形状不对回 null。`days` 按日期排序、同日去重(后者赢)。 */
export function coerceHolidayYear(raw: unknown): HolidayYear | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const year = Number(o['year'])
  if (!Number.isInteger(year) || year < 1990 || year > 2200) return null
  if (!Array.isArray(o['days'])) return null
  const byDate = new Map<string, HolidayDay>()
  for (const d of o['days'] as unknown[]) {
    if (!d || typeof d !== 'object') continue
    const r = d as Record<string, unknown>
    const date = r['date']
    if (typeof date !== 'string' || !YMD_RE.test(date) || !date.startsWith(`${year}-`)) continue
    if (typeof r['isOffDay'] !== 'boolean') continue
    byDate.set(date, { name: typeof r['name'] === 'string' ? r['name'] : '', date, isOffDay: r['isOffDay'] })
  }
  const papers = Array.isArray(o['papers']) ? (o['papers'] as unknown[]).filter((p): p is string => typeof p === 'string') : []
  return { year, papers, days: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)) }
}

/** 内容指纹:只看 days + papers(都已规整),不看字段顺序 / 缩进 / $schema。 */
export function holidayYearSig(y: HolidayYear): string {
  return JSON.stringify({ papers: y.papers, days: y.days.map((d) => [d.date, d.isOffDay, d.name]) })
}

/**
 * 按「年」合并(用户 2026-11-20 定:新增的保留、变了的更新):
 *  - 远端有、本地没有 → 新增;
 *  - 两边都有、指纹不同 → **整年替换**(逐天合并会把新通知里撤掉的那天留下来);
 *  - 远端这一年 `days` 为空 → 当没发布,不覆盖;
 *  - 本地有、远端没给 → 原样保留。
 */
export function mergeHolidayYears(
  local: readonly HolidayYear[],
  remote: readonly HolidayYear[]
): { years: HolidayYear[]; changed: Array<{ year: number; kind: 'added' | 'updated' }> } {
  const out = new Map(local.map((y) => [y.year, y]))
  const changed: Array<{ year: number; kind: 'added' | 'updated' }> = []
  for (const r of remote) {
    if (!r.days.length) continue
    const cur = out.get(r.year)
    if (!cur) {
      out.set(r.year, r)
      changed.push({ year: r.year, kind: 'added' })
    } else if (holidayYearSig(cur) !== holidayYearSig(r)) {
      out.set(r.year, r)
      changed.push({ year: r.year, kind: 'updated' })
    }
  }
  return { years: [...out.values()].sort((a, b) => a.year - b.year), changed }
}

/** 任意输入 → 覆盖表(日期格式不对的丢掉)。 */
export function coerceOverrides(raw: unknown): Record<string, DayOverride> {
  const out: Record<string, DayOverride> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!YMD_RE.test(k) || !v || typeof v !== 'object') continue
    const r = v as Record<string, unknown>
    if (typeof r['off'] !== 'boolean') continue
    const name = typeof r['name'] === 'string' ? r['name'].trim().slice(0, 20) : ''
    out[k] = { off: r['off'], ...(name ? { name } : {}) }
  }
  return out
}
