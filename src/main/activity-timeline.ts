// 时间线 → 段(§3.2)—— MAIN PROCESS ONLY。
//
// 方案稿:设计文档 §3.2(归属)、§3.4(对账卡)。
// 采样器(activity-sampler.ts)一分钟落一行;这里把一天的行切成「一段一段在干同一件事」,
// 交给对账卡(只要没被钟盖住的段)和实时开钟(只要 `contextOf` / `contextKey`)。
//
// 切段的三条规矩,每条都有它防的那件事:
//  * **桥接**:同一上下文中间缺了 ≤2 分钟(没有行,或者是 unknown)就当没断。那是采样器漏采
//    (机器卡、上一跳 spawn 没回来被让掉、lsappinfo 偶尔失败),不是人换了事。
//  * **钟 / ignored / away 永远断开**:被钟盖住的分钟已经有归属了,ignored 是他说过"这段不算",
//    away 是人不在 —— 跨过它们桥接,就等于把已经算过 / 不该算的时间又塞回对账卡。
//  * **平滑 + 5 分钟门槛**:见 `segmentDay` 第 3、4 步的注释。
//
// 时间一律按**本地时间**理解:`m` 是本地的 `YYYY-MM-DDTHH:MM`,出口的 start/end 是 ISO(UTC)。
// 两者的换算只在 `minuteMs` / `minuteKey` 这一对里发生,别处不许自己拼。

import { readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import type { ActivityContext } from '../shared/activity'
import type { ClockEntry } from '../shared/tasks'
import { LOCK_SCREEN_BUNDLE, minuteKey, type MinuteLine } from './activity-sampler'

/** 一段:连续的同一上下文(已经去掉被钟盖住的、被丢弃的、离开的分钟)。 */
export interface TimelineSegment {
  id: string // 开始那一分钟的 key
  start: string // ISO
  end: string // ISO(开区间,= 最后一分钟 + 1 分钟)
  minutes: number
  context: ActivityContext
  titles: string[]
}

/** 同一上下文中间缺行 / unknown 不超过这么多分钟就桥接过去(采样器漏采)。 */
export const BRIDGE_MAX_MINUTES = 2
/** 短于这么多分钟的段要被平滑掉(并进旁边的段,或者丢掉)。 */
export const SMOOTH_MINUTES = 3
/** 最后剩下的段短于这么多分钟就不进对账卡。 */
export const MIN_SEGMENT_MINUTES = 5
/**
 * 离开电脑(away + 没有行)连续这么久才上对账卡。和 P0「15 分钟没输入就停表」同一根线:
 * 比它短的离开,停表都不会停,本来就不是"有一段时间没算上"。
 */
export const AWAY_MIN_MINUTES = 15
/** 一段最多带几条标题(浏览器标签页 / 窗口)当证据。 */
export const MAX_TITLES = 5

const MINUTE_MS = 60_000
const DIR = 'activity'
/** 一行超过这么长就不是采样器写的(它一行只有几十到一两百字节),不去 parse。 */
const MAX_LINE_LEN = 4096

// ── 本地时间 ↔ 毫秒 ───────────────────────────────────────────────────────────

const M_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 本地 `YYYY-MM-DDTHH:MM` → 这一分钟开始的毫秒。不是合法的本地分钟 ⇒ null。
 *
 * 用 `new Date(y, mo, d, h, mi)` 而不是 `Date.parse(m)`:后者对不带时区的日期时间串怎么理解,
 * 历史上各引擎不一致;前者明确是本地时间。末尾再用 `minuteKey` 回读一遍 —— 13 月、25 点、
 * 夏令时跳过去的那一分钟,`Date` 都会**悄悄进位**成另一个时刻,回读对不上就说明这行是坏的。
 */
export function minuteMs(m: string): number | null {
  const r = M_RE.exec(m)
  if (!r) return null
  const ms = new Date(Number(r[1]), Number(r[2]) - 1, Number(r[3]), Number(r[4]), Number(r[5])).getTime()
  return Number.isFinite(ms) && minuteKey(ms) === m ? ms : null
}

// ── 上下文 ──────────────────────────────────────────────────────────────────

/** 一行时间线 → 它的上下文。离开 / 钟 / unknown ⇒ null(不是能归属的工作时间)。 */
export function contextOf(line: MinuteLine): ActivityContext | null {
  switch (line.k) {
    case 'selena':
      // 没有项目 id 就无从归属;采样器总会给一个(退回当前项目),空串只可能是坏行。
      return line.p ? { kind: 'selena', projectId: line.p } : null
    case 'browser':
      // host 空串 = 没读到(没授权 / Firefox),和缺省同一个意思,不带 —— 否则 `browser:` 会成为
      // 一个把所有"读不到的浏览器"并在一起的假 host。
      return line.host ? { kind: 'browser', app: line.app, host: line.host } : { kind: 'browser', app: line.app }
    case 'im':
      return line.label ? { kind: 'im', label: line.label } : { kind: 'im' }
    case 'vc':
      return line.topic ? { kind: 'vc', topic: line.topic } : { kind: 'vc' }
    case 'app':
      return line.bid ? { kind: 'app', app: line.app, bundleId: line.bid } : { kind: 'app', app: line.app }
    case 'phone':
      return line.p ? { kind: 'phone', projectId: line.p } : { kind: 'phone' }
    default:
      return null
  }
}

/**
 * 上下文的相等键(selena:<p> / browser:<host>(没 host 时 browser-app:<app>)/ im:<名字> / vc / app:<bid 或名字>)。
 *
 * 浏览器按 host 而不是按浏览器分:同一个站在 Chrome 和 Safari 里是同一件事;读不到 host 时只能
 * 退回浏览器本身,用另一个前缀,免得名叫 "github.com" 的 App(假设)和真 host 撞键。
 * vc 不按 topic 分:临时会的 topic 常是空的,同一场会前后两次问到的名字也可能不一样。
 */
export function contextKey(ctx: ActivityContext): string {
  switch (ctx.kind) {
    case 'selena':
      return `selena:${ctx.projectId}`
    case 'browser':
      return ctx.host ? `browser:${ctx.host}` : `browser-app:${ctx.app}`
    // 按名字分:两个不同的 IM 是两件事。0.1.3 之前的旧行没有名字(`im:`),和新行在切换那天会分成两段 —— 只此一天。
    case 'im':
      return `im:${ctx.label ?? ''}`
    case 'vc':
      return 'vc'
    case 'app':
      return `app:${ctx.bundleId || ctx.app}`
    case 'away':
      return 'away'
    // 按项目分:手机上从 A 项目的对话切到 B 项目的,是换了一件事。没开对话的那几分钟(列表 / 待办屏)
    // 是单独一个键,短的会被第 3 步平滑进两边的项目段。
    case 'phone':
      return `phone:${ctx.projectId ?? ''}`
  }
}

// ── 读盘(UNTRUSTED)────────────────────────────────────────────────────────

const str = (v: unknown): v is string => typeof v === 'string'
const optStr = (o: Record<string, unknown>, k: string): Record<string, string> => (str(o[k]) && o[k] ? { [k]: o[k] } : {})

/**
 * 一行 JSON → 合法的 `MinuteLine`,不合法 ⇒ null。文件可能被手改过、写到一半断电、来自旧版本,
 * 所以**必需字段**不对整行丢;**可选字段**类型不对只丢那个字段(行本身还能用)。
 * 只拷认识的字段 —— 多出来的东西不往下游带。
 */
export function coerceMinuteLine(raw: unknown): MinuteLine | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const m = o['m']
  if (!str(m) || minuteMs(m) === null) return null
  switch (o['k']) {
    case 'away':
    case 'unknown':
      return { m, k: o['k'] }
    // 0.1.3 之前核心自己认一个写死的 IM,写的是 `lark`;现在哪些 App 算 IM 由插件声明,旧行一律读成没有名字的 `im`。
    case 'lark':
      return { m, k: 'im' }
    case 'im':
      return { m, k: 'im', ...optStr(o, 'label') }
    case 'clock': {
      const origin = o['origin']
      if (!str(o['task'])) return null
      return { m, k: 'clock', task: o['task'], origin: origin === 'meeting' || origin === 'inferred' ? origin : 'manual' }
    }
    case 'selena':
      return str(o['p']) && o['p'] ? { m, k: 'selena', p: o['p'] } : null
    case 'phone':
      return { m, k: 'phone', ...optStr(o, 'p') }
    case 'browser': {
      if (!str(o['app'])) return null
      const tab = o['tab']
      return {
        m,
        k: 'browser',
        app: o['app'],
        ...optStr(o, 'host'),
        ...optStr(o, 'title'),
        ...(tab === 'denied' || tab === 'error' || tab === 'unsupported' ? { tab } : {})
      }
    }
    case 'vc':
      return { m, k: 'vc', ...optStr(o, 'topic') }
    case 'app':
      // 2026-12-24 之前锁屏界面在前台会写成一个叫 loginwindow 的应用;旧行读成它本来的意思「离开」。
      if (o['bid'] === LOCK_SCREEN_BUNDLE) return { m, k: 'away' }
      return str(o['app']) ? { m, k: 'app', app: o['app'], ...optStr(o, 'bid'), ...optStr(o, 'title') } : null
    default:
      return null
  }
}

/**
 * 按 m 排序;同一个 m 出现多次取**最后一行**(文件里的后写者 —— 比如重启前后各落了一次同一分钟,
 * 后落的那次是在更完整的样本上定的)。
 */
function normalize(lines: readonly MinuteLine[]): Array<{ ms: number; line: MinuteLine }> {
  const byMs = new Map<number, MinuteLine>()
  for (const line of lines) {
    const ms = minuteMs(line.m)
    if (ms !== null) byMs.set(ms, line)
  }
  return [...byMs.entries()].sort((a, b) => a[0] - b[0]).map(([ms, line]) => ({ ms, line }))
}

/** 读某一天(`YYYY-MM-DD`)的时间线。文件不在 / 坏行 ⇒ 跳过。 */
export function readDay(day: string): MinuteLine[] {
  // day 会拼进路径:不是严格的日期格式就不读(`../../x` 这类穿越在这里就挡掉)。
  if (typeof day !== 'string' || !DAY_RE.test(day)) return []
  let text: string
  try {
    text = readFileSync(join(app.getPath('userData'), DIR, `${day}.jsonl`), 'utf8')
  } catch {
    return []
  }
  const out: MinuteLine[] = []
  for (const raw of text.split('\n')) {
    if (!raw.trim() || raw.length > MAX_LINE_LEN) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue // 写到一半的那一行
    }
    const line = coerceMinuteLine(parsed)
    // 别的日子的行混进来(手改 / 拷错文件)不认:段 id 只在"同一天里"唯一。
    if (line && line.m.startsWith(day)) out.push(line)
  }
  return normalize(out).map((x) => x.line)
}

// ── 切段 ────────────────────────────────────────────────────────────────────

interface Seg {
  key: string
  ctx: ActivityContext
  startMs: number
  endMs: number // 开区间
  /** 标题 → 出现的分钟数。Map 保留首次出现的顺序,排序时用来定平局。 */
  titles: Map<string, number>
}

const segMinutes = (s: Seg): number => (s.endMs - s.startMs) / MINUTE_MS

function absorb(into: Seg, from: Seg): void {
  into.startMs = Math.min(into.startMs, from.startMs)
  into.endMs = Math.max(into.endMs, from.endMs)
  for (const [t, n] of from.titles) into.titles.set(t, (into.titles.get(t) ?? 0) + n)
}

function topTitles(titles: Map<string, number>): string[] {
  // sort 是稳定的:次数相同按首次出现的先后。
  return [...titles.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TITLES)
    .map(([t]) => t)
}

/**
 * 把一天的分钟行切成「没对上」的段:去掉被任何钟盖住的分钟、被 `ignored` 盖住的分钟,
 * 平滑掉短促的来回切换,丢掉太短的段。
 */
export function segmentDay(
  lines: readonly MinuteLine[],
  clocks: readonly ClockEntry[],
  ignored: ReadonlyArray<{ start: string; end: string }>,
  now: number = Date.now()
): TimelineSegment[] {
  // 第 6 步提前做:now 所在的这一分钟还没过完,它和它之后的分钟一律不看。这样任何段的 end 都
  // ≤ now 所在分钟的开头 —— addTimeEntry 不会收到一个"在未来结束"的区间,也不会和此刻正在走的钟
  // (end 视为 now)交叠。正常情况下采样器只落已经过完的分钟,这条防的是手改 / 系统时间被往回拨。
  const cutoff = Math.floor(now / MINUTE_MS) * MINUTE_MS
  const rows = normalize(lines).filter((r) => r.ms < cutoff)
  if (!rows.length) return []
  const dayFrom = rows[0].ms
  const dayTo = rows[rows.length - 1].ms + MINUTE_MS

  // 盖住的区间:钟(开着的 end = now)+ ignored。先按这一天的范围筛一遍,钟的全部历史可能上千条。
  const blocks: Array<[number, number]> = []
  const addBlock = (a: number, b: number): void => {
    if (Number.isFinite(a) && Number.isFinite(b) && b > a && a < dayTo && b > dayFrom) blocks.push([a, b])
  }
  for (const c of clocks) addBlock(Date.parse(c.start), c.end === null ? now : Date.parse(c.end))
  for (const g of ignored) addBlock(Date.parse(g.start), Date.parse(g.end))
  // 「盖住」= 和这一分钟**有任何交叠**,不是"整分钟都在里面"。钟是 10:03:30 开的,10:03 这一分钟
  // 就整个算钟的:段由整分钟拼成,留着它的话这一段就会和钟交叠半分钟,落账时 addTimeEntry 会因为
  // 和正在走的钟交叠而拒掉整段。宁可少给半分钟,也不给一段落不了账的。
  const blocked = (t: number): boolean => blocks.some(([a, b]) => t < b && a < t + MINUTE_MS)

  const lineAt = new Map(rows.map((r) => [r.ms, r.line]))
  /**
   * `[from, to)` 这段空当能不能桥接:不超过 BRIDGE_MAX_MINUTES 分钟,且里面每一分钟都是「漏采」
   * (没有行,或者是 unknown)。被钟 / ignored 盖住的、离开的、钟在走的(k=clock)、以及属于别的
   * 上下文的分钟,一律不能跨。k=clock 那几行也不桥:那是一段钟在走时的记录,哪怕那条钟后来被删了,
   * 这几分钟采样器也没探测过,不知道人在干嘛 —— 不是"漏采",是"没采"。
   */
  const bridgeable = (from: number, to: number): boolean => {
    if (to < from || to - from > BRIDGE_MAX_MINUTES * MINUTE_MS) return false
    for (let t = from; t < to; t += MINUTE_MS) {
      if (blocked(t)) return false
      const l = lineAt.get(t)
      if (l && l.k !== 'unknown') return false
    }
    return true
  }

  // 第 1、2 步:逐分钟拼成同一 key 的段。
  const segs: Seg[] = []
  for (const { ms, line } of rows) {
    if (blocked(ms)) continue
    const ctx = contextOf(line)
    if (!ctx) continue
    const key = contextKey(ctx)
    const title = (line.k === 'browser' || line.k === 'app') && line.title ? line.title : null
    const cur = segs[segs.length - 1]
    if (cur && cur.key === key && bridgeable(cur.endMs, ms)) {
      cur.endMs = ms + MINUTE_MS
    } else {
      segs.push({ key, ctx, startMs: ms, endMs: ms + MINUTE_MS, titles: new Map() })
    }
    if (title) {
      const s = segs[segs.length - 1]
      s.titles.set(title, (s.titles.get(title) ?? 0) + 1)
    }
  }

  // 第 3 步:平滑。
  //
  // 这是 D1「按分钟归注意力」和「对账卡别碎成几十段」之间的取舍。严格按 D1,他在写代码时切去浏览器
  // 查了一分钟文档,那一分钟就该是一段「浏览器」;可一天下来这样的一两分钟有上百次,对账卡会被切成
  // 几十条,他得一条条点 —— 那就又回到了"手动"。而这些一两分钟的切换,绝大多数就是在为两边那件事
  // 服务。所以短于 3 分钟的段不独立成段:
  //   a. 被两侧**同一个**上下文夹着(中间的空当可桥接)⇒ 三段并成一段,算两侧那件;
  //   b. 否则并进**紧挨着**的前一段(没有空当)—— 切出去之前在干的那件事,通常就是切出去的理由;
  //   c. 再不行并进紧挨着的后一段;
  //   d. 前后都不挨着(两边是离开 / 钟 / 大段空白)⇒ 一个孤零零的一两分钟,丢掉。
  // 被并掉的分钟**不丢证据**:里面的标题跟着并进去 —— "写 X 的时候查了哪几页"恰恰是对账时
  // 最能帮他认出这段是什么的东西。代价是那一两分钟会被算给邻居;按分钟算工时,这点误差远小于
  // "对账卡太碎没人点"造成的整段缺失。
  // 一次只处理最左边的一个短段,处理完从头再来:合并会改变邻居的长度和相邻关系,边改边扫容易漏。
  for (;;) {
    const i = segs.findIndex((s) => segMinutes(s) < SMOOTH_MINUTES)
    if (i < 0) break
    const s = segs[i]
    const prev = i > 0 ? segs[i - 1] : undefined
    const next = i + 1 < segs.length ? segs[i + 1] : undefined
    if (prev && next && prev.key === next.key && bridgeable(prev.endMs, s.startMs) && bridgeable(s.endMs, next.startMs)) {
      absorb(prev, s)
      absorb(prev, next)
      segs.splice(i, 2)
    } else if (prev && prev.endMs === s.startMs) {
      absorb(prev, s)
      segs.splice(i, 1)
    } else if (next && s.endMs === next.startMs) {
      absorb(next, s)
      segs.splice(i, 1)
    } else {
      segs.splice(i, 1)
    }
  }

  // 第 4、5 步:门槛 + 出口形状。minutes 直接由 start/end 算 —— 落账用的是 start/end,两边必须一致。
  const work: TimelineSegment[] = segs
    .filter((s) => segMinutes(s) >= MIN_SEGMENT_MINUTES)
    .map((s) => ({
      id: minuteKey(s.startMs),
      start: new Date(s.startMs).toISOString(),
      end: new Date(s.endMs).toISOString(),
      minutes: segMinutes(s),
      context: s.ctx,
      titles: topTitles(s.titles)
    }))

  // 第 7 步:离开电脑的长段(2026-10-31)。
  //
  // 「离开」= 采样器记了 away 的分钟,加上两行之间**整段没有行**的分钟(电脑睡着 / Selena 没开 ——
  // 合盖出门时一行 away 都不会有)。只在 [第一行, 最后一行] 之间找:早上开机之前、晚上合盖之后
  // 不是"中途走开",不该上卡。被钟 / ignored 盖住的照样断开(会议的钟本来就不受离开影响)。
  //
  // 不平滑、不桥接:它和上面那几步刻意是两套规矩。工作段怕碎,离开段不会碎 —— 中间夹一分钟
  // 有输入,就是他真回来过,那一分钟本来就该把两段离开分开。
  const away: TimelineSegment[] = []
  let runStart: number | null = null
  let unsampled = 0
  const flush = (end: number): void => {
    if (runStart === null) return
    const minutes = (end - runStart) / MINUTE_MS
    if (minutes >= AWAY_MIN_MINUTES) {
      away.push({
        id: minuteKey(runStart),
        start: new Date(runStart).toISOString(),
        end: new Date(end).toISOString(),
        minutes,
        context: unsampled ? { kind: 'away', unsampled } : { kind: 'away' },
        titles: []
      })
    }
    runStart = null
  }
  for (let t = dayFrom; t < dayTo; t += MINUTE_MS) {
    const l = lineAt.get(t)
    if (!blocked(t) && (!l || l.k === 'away')) {
      if (runStart === null) {
        runStart = t
        unsampled = 0
      }
      if (!l) unsampled++
    } else {
      flush(t)
    }
  }
  flush(dayTo)

  return away.length ? [...work, ...away].sort((a, b) => Date.parse(a.start) - Date.parse(b.start)) : work
}
