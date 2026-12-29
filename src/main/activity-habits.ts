// 「他老是丢掉这个」—— 按习惯建议丢掉(2026-11-18)。MAIN PROCESS ONLY。
//
// 对账时同一个来源(某个网站 / 某个应用)**连续**丢了 HABIT_MIN_DROPS 次,之后再出现就直接带上
// 「建议丢掉」,不再占模型的名额;他把这个来源的某一段算给了任何一件待办,连击清零。
//
// 刻意的取舍:
//  * **分工作时间内外各记各的**(键里带 `off:` / `work:`):下班后刷 B 站丢了三回,不等于上班时间的
//    B 站也该丢;反过来,晚上看 github 丢了,白天看 github 多半是在干活。混成一个键会把后者也判成丢。
//  * **只认网站和应用**:Selena 项目本来就是工作;IM / 视频会只有一个笼统的「某个 IM 在前台」,
//    丢过几次 IM 段不代表下次 IM 也是私事;离开段有休息时间规则管(shared/activity-rest.ts)。
//  * 只是**建议** —— 落账照旧要他点。猜错的代价是他得点一下「算给…」,这一点就把连击清零了。
//
// 文件:userData/activity/drop-habits.json,`{ [键]: { n: 连续丢了几次, at: 最后一次的 ISO } }`。
// UNTRUSTED(手改 / 写坏),读的时候逐条校验;超过 HABIT_TTL_DAYS 没再动过的键丢掉。

import { join } from 'path'
import { app } from 'electron'
import type { ActivityContext } from '../shared/activity'
import { isOffHours } from '../shared/activity-rest'
import type { WorkSpan } from '../shared/task-capacity'
import { readJson, writeJsonAtomic } from './store-file'

/** 连续丢几次算习惯。3:一两次可能是那天的事,三次就是规律了。 */
export const HABIT_MIN_DROPS = 3
/** 这么久没再碰过的键作废(作息 / 习惯会变)。 */
export const HABIT_TTL_DAYS = 30
const MAX_KEYS = 500

type Habits = Record<string, { n: number; at: string }>

function habitsPath(): string {
  return join(app.getPath('userData'), 'activity', 'drop-habits.json')
}

/** 校验 + 归一。导出给测试。 */
export function coerceHabits(raw: unknown): Habits {
  const out: Habits = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.length > 300 || !v || typeof v !== 'object') continue
    const { n, at } = v as Record<string, unknown>
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) continue
    out[k] = { n: Math.min(n, 1000), at }
  }
  return out
}

/**
 * 一段的习惯键;不参与习惯的来源 ⇒ null。纯函数,导出给测试。
 * 网站按 host(去掉 `www.`),应用按 bundleId(没有就用名字)。
 */
export function habitKey(seg: { start: string; minutes: number; context: ActivityContext }, spans: readonly WorkSpan[]): string | null {
  const c = seg.context
  let src: string | null = null
  if (c.kind === 'browser' && c.host) src = `host:${c.host.toLowerCase().replace(/^www\./, '')}`
  else if (c.kind === 'app' && (c.bundleId || c.app)) src = `app:${c.bundleId || c.app}`
  if (!src) return null
  return `${isOffHours(seg, spans) ? 'off' : 'work'}:${src}`
}

/** 给人看的来源名:网站 host / 应用名。 */
function sourceLabel(c: ActivityContext): string {
  if (c.kind === 'browser') return c.host?.replace(/^www\./, '') ?? c.app
  if (c.kind === 'app') return c.app
  return '这个来源'
}

function read(): Habits {
  return readJson(habitsPath(), coerceHabits)
}

function prune(all: Habits, now: number): Habits {
  const cutoff = now - HABIT_TTL_DAYS * 86_400_000
  const kept = Object.entries(all)
    .filter(([, v]) => Date.parse(v.at) >= cutoff)
    .sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at))
    .slice(0, MAX_KEYS)
  return Object.fromEntries(kept)
}

/**
 * 落账之后记一笔:丢掉 ⇒ 这个键连击 +1;算给 / 新建 ⇒ 清零。**永不抛**(记不上只是少一条建议)。
 * 一批里多段一起记,只读写一次文件。
 */
export function noteDecisions(
  items: ReadonlyArray<{ seg: { start: string; minutes: number; context: ActivityContext }; dropped: boolean }>,
  spans: readonly WorkSpan[],
  now = Date.now()
): void {
  try {
    const keyed = items.map((x) => ({ key: habitKey(x.seg, spans), dropped: x.dropped })).filter((x): x is { key: string; dropped: boolean } => !!x.key)
    if (!keyed.length) return
    const all = read()
    const at = new Date(now).toISOString()
    for (const { key, dropped } of keyed) {
      if (dropped) all[key] = { n: (all[key]?.n ?? 0) + 1, at }
      else delete all[key]
    }
    writeJsonAtomic(habitsPath(), prune(all, now))
  } catch (e) {
    console.warn(`[habits] 没记上:${(e as Error).message}`)
  }
}

/** 一次读好,给一整天的段逐个查(pendingDays / timelineForDay / 出卡各调一次)。 */
export function habitLookup(
  spans: readonly WorkSpan[],
  now = Date.now()
): (seg: { start: string; minutes: number; context: ActivityContext }) => { by: 'habit'; why: string } | undefined {
  let all: Habits
  try {
    all = prune(read(), now)
  } catch {
    return () => undefined
  }
  return (seg) => {
    const key = habitKey(seg, spans)
    const h = key ? all[key] : undefined
    if (!h || h.n < HABIT_MIN_DROPS) return undefined
    const when = key!.startsWith('off:') ? '工作时间以外' : '工作时间里'
    return { by: 'habit', why: `${when}的 ${sourceLabel(seg.context)} 你最近连续丢了 ${h.n} 次` }
  }
}
