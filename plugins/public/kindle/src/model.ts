// 看板模型:从 Selena 拿到的原始数据 → 一份只含「屏上要画什么」的 JSON。
//
// 两个用途,所以要纯:
//  1. 交给渲染子进程排版(它只认这份 JSON,不碰 ctx);
//  2. 去重 —— 没有值得闪一次的变化就不推(墨水屏整屏刷新会闪)。分两层:`dashKey` 是变了就推的那些;
//     一直在小幅动的数(额度百分比、气温)不进键,由 `softMoved` 比「离屏上那个数差了多少」。
//     「更新于」、湿度、风两层都不管,别的变化推图时顺带更新。
//
// 取数口径(2026-12-21 和他对过):
//  · 今日待办 = 排期在今天、或截止在今天及以前,且没做完;再加上今天做完的(画成划掉的那几行)。
//    日程镜像(飞书同步来的会,`mirror.event`)不算待办,它们在「今日日程」里。
//    排期在今天以前、没截止日期、又没做完的**不算**(那是「滞后」,不是今天的事)。
//    例外:跨天的(spanDays > 1)按工作日铺开后今天落在它身上的,算今天的(12-23 补,同排期板的续段)。
//    重复的:当前这一轮排在今天或更早就是没做完,哪怕今天勾过一笔(勾的是欠下的那一轮)。
//  · 今日日程 = 镜像来的日程(`mirror.event`),开始时刻在今天。只认核心的通用标记,不认哪家厂商的 kind。
//  · 额度 = Claude 账号的 5 小时窗口和本周窗口。

import { createHash } from 'node:crypto'
import type { OrgTask, PluginTasksView, PluginUsageSnapshot, PluginWeather, PluginWeatherDay } from '../../../../src/plugin-api'
import { shortRoomName } from '../../../../src/shared/meeting-room'
import { isDateOnlyMs, spanOf, spanSegmentOn } from '../../../../src/shared/task-capacity'
import { localYmd } from '../../../../src/shared/workcal'

export interface DashTodo {
  text: string
  /** 右侧的小字:钟点(`12:00`)、过期的截止日(`12-19`)或「今天」。 */
  due?: string
  overdue?: boolean
  done?: boolean
}

export interface DashEvent {
  start: string
  end?: string
  title: string
  location?: string
  allDay?: boolean
  /** 相对「现在」:已结束画灰、进行中加粗加三角。由取数这边算好,排版不看钟。 */
  phase: 'ended' | 'current' | 'upcoming'
}

export interface DashQuota {
  name: string
  /** 0–100。 */
  pct: number
  detail: string
}

export type DashIcon = 'sunny' | 'partly_cloudy' | 'cloudy' | 'rain' | 'snow' | 'sleet' | 'fog' | 'thunder'

export interface DashWeather {
  city: string
  temp: number | null
  condition: string
  icon: DashIcon
  high: number | null
  low: number | null
  /** 第二行的细节,已经拼好(湿度、风、空气)。 */
  details: string[]
  /** `details` 里只变了它们不值得刷屏的那几项(湿度、风),原样再列一遍。排版不看。 */
  minor?: string[]
}

export interface DashModel {
  /** `YYYY-MM-DD`。 */
  date: string
  /** 「更新于 HH:MM」。不进去重键。 */
  updated: string
  weather: DashWeather | null
  /** 天气为什么没有(「设置里没开天气」);有天气时不给。 */
  weatherNote?: string
  todos: DashTodo[]
  events: DashEvent[]
  quotas: DashQuota[]
  note?: string
  /** 锁屏页:只画日期和天气(layouts.ts 的 LOCK_PAGE)。这时上面的待办 / 日程 / 额度都是空的,备注没有。 */
  locked?: true
  /** 画上今天的角色(buddy.ts)。只有经典版认;关掉时不带这个字段。 */
  buddy?: true
}

const pad = (n: number): string => String(n).padStart(2, '0')
const hm = (ms: number): string => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const md = (ms: number): string => {
  const d = new Date(ms)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const ms = (iso: string | undefined): number => (iso ? Date.parse(iso) : NaN)

/** 天气现象 → 几何图标。顺序有讲究:「雷阵雨」先认雷,「雨夹雪」先于雨和雪。 */
export function iconFor(condition: string): DashIcon {
  const c = condition || ''
  if (c.includes('雷')) return 'thunder'
  if (c.includes('雨夹雪') || c.includes('冻雨')) return 'sleet'
  if (c.includes('雪')) return 'snow'
  if (c.includes('雨')) return 'rain'
  if (/[雾霾沙尘]/.test(c)) return 'fog'
  if (c.includes('晴') && c.includes('云')) return 'partly_cloudy'
  if (c.includes('多云')) return 'partly_cloudy'
  if (c.includes('晴')) return 'sunny'
  return 'cloudy'
}

/** `note`:这份不是刚取的实况,写在细节那行(见 {@link staleWeather})。 */
type WeatherIn = PluginWeather & { note?: string }

function weatherOf(w: WeatherIn): DashWeather {
  const humidity = w.humidity !== null ? [`湿度 ${w.humidity}%`] : []
  const wind = w.wind ? [w.wind] : []
  const details = [...(w.note ? [w.note] : []), ...humidity, ...(w.quality ? [`空气 ${w.quality}`] : []), ...wind]
  const minor = [...humidity, ...wind]
  return { city: w.city, temp: w.temp, condition: w.condition, icon: iconFor(w.condition), high: w.high, low: w.low, details, ...(minor.length ? { minor } : {}) }
}

function isDone(t: OrgTask, view: PluginTasksView): boolean {
  return view.workflow.done.includes(t.state)
}

/**
 * 今天做完了没有:一次性的看 closedAt;重复的看 completions 里有没有今天那一笔(做完后 scheduled 已经挪到下一轮)。
 * 重复的那种,**当前这一轮还排在今天或更早**就不算做完 —— 今天那一笔勾的是之前欠下的那一轮
 * (2026-12-23 实例:早上补勾了昨晚的「巡检(晚)」,scheduled 推到今晚 18:45,今晚这一轮还没做)。
 */
function doneToday(t: OrgTask, view: PluginTasksView, today: string): boolean {
  if (isDone(t, view) && t.closedAt && localYmd(ms(t.closedAt)) === today) return true
  if (!t.recurrence || !t.completions?.some((c) => localYmd(ms(c)) === today)) return false
  const s = ms(t.scheduled)
  return !(Number.isFinite(s) && localYmd(s) <= today)
}

interface Ranked extends DashTodo {
  sort: [number, number, number]
}

/** 同一个钟点、挪到 `now` 那一天(重复任务今天那一轮大致在什么时候 —— 重复只换日子不换钟点)。 */
function sameClockOn(s: number, now: number): number {
  if (!Number.isFinite(s)) return NaN
  const a = new Date(s)
  const b = new Date(now)
  b.setHours(a.getHours(), a.getMinutes(), 0, 0)
  return b.getTime()
}

export function todosOf(view: PluginTasksView, now: number): DashTodo[] {
  const today = localYmd(now)
  const out: Ranked[] = []
  for (const t of view.tasks) {
    if (t.mirror?.event) continue
    let s = ms(t.scheduled)
    let d = ms(t.deadline)
    const done = doneToday(t, view, today)
    if (done && t.recurrence && Number.isFinite(s)) {
      // 重复的做完后 scheduled(和 deadline,同步平移)已经是下一轮了;挪回今天那一轮,好排回它原来的位置
      const back = sameClockOn(s, now)
      if (Number.isFinite(d)) d -= s - back
      s = back
    }
    const schedToday = Number.isFinite(s) && localYmd(s) === today
    const dueByToday = Number.isFinite(d) && localYmd(d) <= today
    // 跨天的(spanDays > 1)按工作日铺开,今天落在它的哪一段 —— 排期板上虚线的「2/3 ← 周二」那种续段。
    // 起始日在今天以前,光看 scheduled 会被当成「滞后」漏掉。
    const span = spanOf(t)
    const seg = span > 1 ? spanSegmentOn(t, now) : -1
    const onToday = schedToday || seg >= 0
    if (done ? !(onToday || dueByToday || t.recurrence) : isDone(t, view) || !(onToday || dueByToday)) continue
    const overdue = Number.isFinite(d) && localYmd(d) < today
    const clockToday = schedToday && !isDateOnlyMs(s)
    let due: string | undefined
    let timed = false
    if (overdue) due = md(d)
    else if (Number.isFinite(d) && localYmd(d) === today) {
      timed = !isDateOnlyMs(d)
      due = timed ? hm(d) : '今天'
    } else if (clockToday) {
      timed = true
      due = hm(s)
    } else if (seg >= 0) due = `${seg + 1}/${span}`
    // 逾期 → 前几天接过来的续段(排期板上也压在列顶)→ 带钟点的(按钟点)→ 只排到今天的(按排期板上的先后)。
    // 做完的**留在原位**(勾掉不挪到最后),只是不写右侧小字
    const rank = t.rank ?? Number.MAX_SAFE_INTEGER
    const key: [number, number, number] = overdue
      ? [0, d, 0]
      : seg > 0
        ? [1, s, rank]
        : timed
          ? [2, clockToday ? s : d, 0]
          : [3, rank, ms(t.createdAt) || 0]
    out.push(done ? { text: t.title, done: true, sort: key } : { text: t.title, due, overdue: overdue || undefined, sort: key })
  }
  out.sort((a, b) => a.sort[0] - b.sort[0] || a.sort[1] - b.sort[1] || a.sort[2] - b.sort[2])
  return out.map(({ sort: _sort, ...t }) => t)
}

export function eventsOf(view: PluginTasksView, now: number): DashEvent[] {
  const today = localYmd(now)
  const list = view.tasks
    .filter((t) => t.mirror?.event && Number.isFinite(ms(t.scheduled)) && localYmd(ms(t.scheduled)) === today)
    .sort((a, b) => ms(a.scheduled) - ms(b.scheduled))
  return list.map((t) => {
    const s = ms(t.scheduled)
    const e = ms(t.scheduledEnd)
    const allDay = isDateOnlyMs(s)
    const hasEnd = Number.isFinite(e) && e > s
    const ended = hasEnd ? e <= now : allDay ? false : s <= now - 60 * 60_000
    const current = !ended && s <= now && (!hasEnd || now < e)
    const ev: DashEvent = { start: allDay ? '' : hm(s), title: t.title, phase: ended ? 'ended' : current ? 'current' : 'upcoming' }
    if (hasEnd && !allDay) ev.end = hm(e)
    if (allDay) ev.allDay = true
    const room = shortRoomName(t.room)
    if (room) ev.location = room
    return ev
  })
}

const usedText = (pct: number): string => `已用 ${Math.round(pct)}%`

const QUOTA_NAMES: Record<string, string> = { five_hour: 'Claude 5 小时', seven_day: 'Claude 本周' }

export function quotasOf(u: PluginUsageSnapshot | null, now: number): DashQuota[] {
  if (!u || !u.available) return []
  const out: DashQuota[] = []
  for (const key of ['five_hour', 'seven_day']) {
    const w = u.windows.find((x) => x.key === key)
    if (!w) continue
    const pct = Math.max(0, Math.min(100, w.utilization))
    // 同一个重置时刻,服务端这次给 06:59:59.8、下次给 07:00:00.3:取整到分钟,不然屏上在两个钟点之间来回跳
    const r = Math.round(ms(w.resetsAt ?? undefined) / 60_000) * 60_000
    const parts = [usedText(pct)]
    if (Number.isFinite(r)) parts.push(`重置 ${localYmd(r) === localYmd(now) ? hm(r) : md(r)}`)
    // 过期的数不当现在的数说:明说「数据旧了」,别让人照着一个早就重置过的百分比做决定
    if (u.stale) parts.push('数据旧了')
    out.push({ name: QUOTA_NAMES[key], pct, detail: parts.join(' · ') })
  }
  return out
}

export interface ModelInput {
  now: number
  tasks: PluginTasksView
  weather: ({ ok: true } & WeatherIn) | { ok: false; reason: 'off' | 'unavailable' } | null
  usage: PluginUsageSnapshot | null
  note?: string
  /** 隐私模式(F8):会议标题一律画成「忙碌」,会议室也不画。钟点照常 —— 那正是看板要告诉你的。 */
  privacy?: boolean
  /** 看板上要不要角色。 */
  buddy?: boolean
}

export const PRIVATE_TITLE = '忙碌'

export function buildModel(i: ModelInput): DashModel {
  const m: DashModel = {
    date: localYmd(i.now),
    updated: hm(i.now),
    weather: i.weather?.ok ? weatherOf(i.weather) : null,
    todos: todosOf(i.tasks, i.now),
    events: i.privacy ? eventsOf(i.tasks, i.now).map(({ location: _loc, ...e }) => ({ ...e, title: PRIVATE_TITLE })) : eventsOf(i.tasks, i.now),
    quotas: quotasOf(i.usage, i.now)
  }
  if (!m.weather) m.weatherNote = i.weather && !i.weather.ok && i.weather.reason === 'off' ? '天气没开:设置 → 通用里钉一个城市' : '天气暂时取不到'
  const note = i.note?.trim()
  if (note) m.note = note
  if (i.buddy) m.buddy = true
  return m
}

/** 存着的逐日预报(天气取不到时顶上;离线包也用它)。 */
export interface SavedForecast {
  city: string
  days: PluginWeatherDay[]
  /** 核心取到它的时刻。 */
  at: number
}

/** 天气这会儿取不到:用存着的预报顶上今天那份,写明是几点的预报;没有实况温度。存的里没有今天 = null。 */
export function staleWeather(f: SavedForecast | undefined, now: number): Extract<ModelInput['weather'], { ok: true }> | null {
  const d = f?.days.find((x) => x.date === localYmd(now))
  if (!f || !d) return null
  const when = localYmd(f.at) === localYmd(now) ? hm(f.at) : `${md(f.at)} ${hm(f.at)}`
  return { ok: true, city: f.city, temp: null, condition: d.condition, high: d.high, low: d.low, humidity: null, wind: '', aqi: null, quality: '', fetchedAt: f.at, note: `${when} 的预报` }
}

/**
 * 电脑锁着时的模型:只剩日期和天气。隐私内容**不进模型**(不是进了再不画),渲染子进程和设备上的图里都不会有。
 */
export function lockModel(now: number, weather: ModelInput['weather']): DashModel {
  return {
    date: localYmd(now),
    updated: hm(now),
    weather: weather?.ok ? weatherOf(weather) : null,
    todos: [],
    events: [],
    quotas: [],
    locked: true
  }
}

/** 去重键:变了就值得闪一次的那些。「更新于」、湿度、风不算;额度百分比和气温看 {@link softMoved}。 */
export function dashKey(m: DashModel): string {
  const { updated: _updated, weather, quotas, ...rest } = m
  const loud = {
    ...rest,
    // 气温只看有没有(没有 = 屏上是存着的预报)
    weather: weather && { ...weather, temp: weather.temp !== null, details: weather.details.filter((d) => !weather.minor?.includes(d)), minor: undefined },
    // 百分比挖掉,剩下重置时刻和「数据旧了」
    quotas: quotas.map((q) => [q.name, q.detail.replace(usedText(q.pct), '')])
  }
  return createHash('sha1').update(JSON.stringify(loud)).digest('hex')
}

/** 额度离屏上那个数差这么多个点才值得刷。再小,用得多的时候几乎每 5 分钟都会闪。 */
export const QUOTA_STEP = 5
/** 气温差这么多度才值得刷。 */
export const TEMP_STEP = 2

/** 屏上那几个会小幅变动的数,按画出来的样子(整数)记。 */
export interface DashSoft {
  temp: number | null
  pcts: number[]
}

export function softOf(m: DashModel): DashSoft {
  const t = m.weather?.temp ?? null
  return { temp: t === null ? null : Math.round(t), pcts: m.quotas.map((q) => Math.round(q.pct)) }
}

/**
 * 这几个数离**屏上那份**够不够远(和上一次推上去的比,不是和上一次看到的比,所以慢慢涨也会攒够)。
 * 只在 {@link dashKey} 相同时有意义:额度有哪几格、气温有没有,都在键里。
 */
export function softMoved(shown: DashSoft, cur: DashSoft): boolean {
  if (shown.temp !== null && cur.temp !== null && Math.abs(cur.temp - shown.temp) >= TEMP_STEP) return true
  return cur.pcts.some((p, i) => {
    const was = shown.pcts[i] ?? 0
    // 用光了一定要说:从 96 涨到 100 不够一档,屏上会一直写着还剩一点
    return Math.abs(p - was) >= QUOTA_STEP || (p >= 100 && was < 100)
  })
}
