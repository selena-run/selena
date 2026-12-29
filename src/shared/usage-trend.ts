// 「7 天」那格在本周期里是怎么涨上来的 —— 采样怎么攒、图上哪段算"没看到"、按这个速度会不会提前撞满。
//
// 为什么要自己攒:SDK 的 /usage 只给**当前**一个百分比,没有历史;会话日志(usage-ledger)里有 token
// 和折算美元,但百分比按什么口径算没公开,拿美元曲线缩放成百分比是在编数。所以只能从 pill 每 45s
// 收下的那份快照开始,一笔一笔记。代价是:功能上线前的那段、Selena 没开的那段,都只能画成"没记录"。
//
// 记法的核心是一条事实:**同一代窗口里利用率只增不减**(额度只会花出去,不会长回来,shared/usage.ts
// 的 compareUsageRecency 靠的也是它)。于是:
//   * 两次看到同一个值,中间不管隔了多久(Mac 睡了一夜),那段一定也是这个值 —— 合并成一段,不算缺口。
//   * 只有**值变了、而上一次看到它和这一次看到它隔得太远**,才是真的缺口:知道它涨了,不知道怎么涨的。
//   * 周期起点一定是 0%(重置就是归零),所以就算一笔都没记到,起点也是已知的。
// 这让采样稀疏(没开着、轮询被节流)时图仍然是对的,只是缺口多一点,而不是画错。
//
// ⚠️ **「只增不减」有一个例外:重置券**(claude.ai 的 Limit resets / 终端 `/limit-reset`)。
// 2026-12-02 现场:用了一张满额券,服务端 7 天那格从 100% 清到 6%,但 `seven_day.resets_at` **不变**
// (仍是周六 20:00)—— 同一代窗口里值合法地掉了下去。旧逻辑把它当旧快照拒收,pill 那边因为
// 5 小时那格换了代自己恢复了,这张图却钉死在 100%、一直喊「本周期额度已经用满」。
// 所以回落不是一律拒收:这份是主进程直取的权威快照(见 {@link isAuthoritativeUsage})时照收。
// 掉下去的那一截记成「券前已用」(WeekTrendView.spent),外推照旧从周期起点算、把它也算进消耗里
// (见 {@link trendRate})—— 第一版把外推起点挪到券那一刻,结果券后一整天都给不出预计。

import type { AccountUsage, UsageWindow } from './agent'

/** 7 天窗口的长度。周期起点 = resetsAt − 这么多。 */
export const WEEK_MS = 7 * 24 * 3600_000

/**
 * 两次看到的值不一样、且隔了超过这么久 —— 中间那段算"没看到怎么涨的"。
 *
 * 轮询 45s 一次,但主进程 probeUsage 有 5 分钟缓存(值可能晚 5 分钟才变),后台窗口的定时器还会被
 * 节流。15 分钟能盖住这些正常延迟,又短到"睡了一中午"会老实地显示成缺口。
 */
export const TREND_HOLE_MS = 15 * 60_000

/** 和 shared/usage.ts 的 USAGE_STAMP_JITTER_MS 同一个理由:同一代窗口的 resetsAt 有秒级抖动。 */
const RESET_JITTER_MS = 60_000

/**
 * 外推至少要看过这么长的周期才说结论。
 *
 * 周期开头两小时用掉 5%,线性外推是 420% —— 一句"按这个速度周日就撞满"是把早上开工读成了常态。
 * 一整天至少包含一轮昼夜,平均速度才有意义。
 */
export const TREND_MIN_ELAPSED_MS = 24 * 3600_000

/** 连续看到同一个值的一段:[t0, t1] 都是 u。 */
export interface TrendRun {
  t0: number
  t1: number
  u: number
}

/** 一个周期的记录。只留当前这一代 —— 图只画本周期。 */
export interface WeekTrend {
  v: 1
  /** 这一代的重置时刻(ms)。周期起点 = resetsAt − WEEK_MS。 */
  resetsAt: number
  runs: TrendRun[]
}

export function weekWindow(usage: AccountUsage | null): UsageWindow | null {
  if (!usage?.available) return null
  return usage.windows.find((w) => w.key === 'seven_day') ?? null
}

function resetMs(w: UsageWindow): number | null {
  if (!w.resetsAt) return null
  const ms = new Date(w.resetsAt).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * 记一笔。返回新的记录;**没变化时原样返回同一个引用**(调用方据此决定要不要写盘)。
 *
 * `opts.authoritative` = 这份是主进程直取的权威快照(见 {@link isAuthoritativeUsage})。
 *
 * 不收的几种:
 *  * 没有 seven_day / resetsAt 认不出 —— 横轴都定不了。
 *  * resetsAt 和手上这代对不上(换代),而这份**不是权威快照** —— 不管往前还是往后。见函数体里的注释。
 *  * 同一代里值**变小了** —— 同理是旧快照;单调性是这份记录能成立的前提,不能被一份脏数据破掉。
 *    **例外**:权威快照 —— 那是一次重置券,照收。掉下去的那截由 {@link weekTrendView} 从 runs 里
 *    算出来,不另记。
 */
export function recordWeekSample(
  prev: WeekTrend | null,
  usage: AccountUsage | null,
  now: number,
  opts: { authoritative?: boolean } = {}
): WeekTrend | null {
  const w = weekWindow(usage)
  if (!w) return prev
  const reset = resetMs(w)
  if (reset == null || !Number.isFinite(w.utilization)) return prev
  const u = w.utilization

  if (!prev || Math.abs(reset - prev.resetsAt) > RESET_JITTER_MS) {
    // **换代只认权威快照**,方向不论(还一笔都没记的时候除外 —— 没有可冲掉的东西)。
    //  · 往前挪:2026-12-09 现场,服务端把周期整个改了锚点,seven_day.resets_at 从 12-12 12:00Z 提前到
    //    12-10 19:00Z。旧逻辑"更早 = 旧快照"把每一份直取都扔掉,记录钉死在旧一代上,weekTrendView 又因为
    //    两代对不上返回 null —— 图上一直是「还没采到本周期的数据」,要等新周期过完才自愈。
    //  · 往后挪:会话答的 `seven_day` 是**那个会话所用模型**的周额度(Fable 会话答的是 Fable 那格,
    //    CLI 照样标 seven_day)。两格的重置时刻一旦分开,直取坏掉的那段里 Fable 会话的一份就会被当成换代,
    //    把本周的记录冲掉,之后在两代之间来回翻。
    // 代价:直取长时间坏着时,正常的周换代要等它恢复才跟上(这期间图是空的,不是错的)。
    // 旧一代的 runs 不搬过来:锚点换了,计数器也是另一个,接上去就是把两条曲线拼成一条。
    if (prev && !opts.authoritative) return prev
    return { v: 1, resetsAt: reset, runs: [{ t0: now, t1: now, u }] }
  }

  const last = prev.runs[prev.runs.length - 1]
  if (!last) return { ...prev, runs: [{ t0: now, t1: now, u }] }
  if (now <= last.t1) return prev // 时钟回拨 / 同一时刻重复收到
  // 掉了**不到 1 个点** = 取整口径不同,不是重置券。服务端的整数 `utilization` 是向上取整的
  // (99.1 → 100),而直取那份带 `utilization_precise`(2026-12-05 起 pill 用它):升级前记下的 100、
  // 或直取坏掉时会话答的 100,后面接一份直取的 99.1,就是这个形状。当成重置会让 weekTrendView 把
  // 整整 100 记进 spent,外推速度直接翻倍。原地延长上一段 —— 图上至多高画不到 1 个点,等真值追上来。
  // 真的重置券是一次清掉一大截(实测 100 → 6),离这条线远得很。
  if (u < last.u && last.u - u < 1) return { ...prev, runs: [...prev.runs.slice(0, -1), { ...last, t1: now }] }
  if (u < last.u) {
    if (!opts.authoritative) return prev
    return { ...prev, runs: [...prev.runs, { t0: now, t1: now, u }] }
  }
  if (u === last.u) return { ...prev, runs: [...prev.runs.slice(0, -1), { ...last, t1: now }] }
  return { ...prev, runs: [...prev.runs, { t0: now, t1: now, u }] }
}

/**
 * 这份是不是**权威快照**(`fetchedAt`,主进程直取 `/api/oauth/usage` 的那份)。它是服务端此刻、
 * All models 口径的值,所以只有它能让记录换代、或在同一代里往下掉(重置券)。
 *
 * 会话答的那份一律不认:那天现场里会话答过券前冻住的 91%,而"拿 pill 手上那份比一比"这类推断
 * (第一版这么写过)会把 91 < 100 读成一次重置;它的 seven_day 还可能是别的模型那格(见 recordWeekSample)。
 */
export function isAuthoritativeUsage(incoming: AccountUsage): boolean {
  return incoming.fetchedAt != null
}

/** 从磁盘读回来的东西形状不对就当没有 —— 一份坏记录画出来的是一张错的图。 */
export function parseWeekTrend(raw: unknown): WeekTrend | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Partial<WeekTrend>
  if (o.v !== 1 || typeof o.resetsAt !== 'number' || !Array.isArray(o.runs)) return null
  const ok = o.runs.every(
    (r) => r && typeof r.t0 === 'number' && typeof r.t1 === 'number' && typeof r.u === 'number' && r.t0 <= r.t1
  )
  return ok ? (o as WeekTrend) : null
}

/** 图上的一个缺口:知道两端,不知道中间怎么走的。`pre` = 本周期开始记录之前那段。 */
export interface TrendHole {
  t0: number
  t1: number
  u0: number
  u1: number
  kind: 'pre' | 'mid'
}

export interface WeekTrendView {
  start: number
  end: number
  /** 已知的段(含起点那个虚拟的 0%),按时间排好、相邻同值已合并。 */
  runs: TrendRun[]
  holes: TrendHole[]
  /** 最后一次看到的值和时刻 —— 「现在」那个点。 */
  last: { t: number; u: number }
  /** 第一笔真实记录的时刻;它明显晚于周期起点时,图要说一句"从这时才开始记"。 */
  firstSeen: number
  /**
   * 被重置券清掉之前已经用掉的(百分点,可以超过 100:一周用两张券)。没用过券就是 0。
   * 本周期实际消耗 = spent + last.u。
   */
  spent: number
}

/**
 * 把记录整理成能画的样子。记录和当前窗口不是同一代(刚重置、还没收到新的一笔)时返回 null ——
 * 拿上一周期的线配这一周期的横轴,画出来是错的。
 */
export function weekTrendView(trend: WeekTrend | null, usage: AccountUsage | null): WeekTrendView | null {
  const w = weekWindow(usage)
  if (!trend || !w || trend.runs.length === 0) return null
  const reset = resetMs(w)
  if (reset == null || Math.abs(reset - trend.resetsAt) > RESET_JITTER_MS) return null

  const start = trend.resetsAt - WEEK_MS
  const merged: TrendRun[] = [{ t0: start, t1: start, u: 0 }]
  for (const r of trend.runs) {
    const prev = merged[merged.length - 1]
    if (r.u === prev.u) merged[merged.length - 1] = { ...prev, t1: Math.max(prev.t1, r.t1) }
    else merged.push({ ...r, t0: Math.max(r.t0, start) })
  }

  // 同一代里往下掉只可能是重置券(recordWeekSample 只在那时收回落),掉之前那一格就是券前用掉的。
  let spent = 0
  for (let i = 1; i < merged.length; i++) if (merged[i].u < merged[i - 1].u) spent += merged[i - 1].u

  const holes: TrendHole[] = []
  for (let i = 1; i < merged.length; i++) {
    const a = merged[i - 1]
    const b = merged[i]
    // `a.t1 === start`:a 还是那个虚拟起点(没被一笔真实的 0% 续长过)—— 这才是"开始记录之前"。
    if (b.t0 - a.t1 > TREND_HOLE_MS)
      holes.push({ t0: a.t1, t1: b.t0, u0: a.u, u1: b.u, kind: i === 1 && a.t1 === start ? 'pre' : 'mid' })
  }
  const lastRun = merged[merged.length - 1]
  return {
    start,
    end: trend.resetsAt,
    runs: merged,
    holes,
    last: { t: lastRun.t1, u: lastRun.u },
    firstSeen: trend.runs[0].t0,
    spent
  }
}

export type TrendVerdict =
  | { kind: 'early' }
  | { kind: 'full' }
  | { kind: 'ok'; atReset: number }
  | { kind: 'hit'; hitAt: number }

/**
 * 按**本周期平均速度**(含夜里和没开机的时间)外推到重置。
 *
 * 为什么用全周期平均、不用最近 24 小时:后者对"今天猛用"反应快,但每周一早上一开工就会喊
 * "要撞满",喊多了就没人看了。全周期平均天然把昼夜和周末都算进去,是更稳的那把尺。
 * 起点 0% 是确定的,所以斜率就是 u / 已过时长,不依赖中间有没有缺口。
 *
 * 用过重置券的话,券前烧掉的那截(`v.spent`)也算进速度里:券只是把额度补满,不改你的用法 ——
 * 周二到周六烧掉 100% 的人,券后照样是那个节奏。把起点挪到券那一刻(第一版)会让券后整整一天
 * 都是「看不出节奏」,而那一天恰好是最想知道"这张券够不够撑到重置"的时候。
 */
export function trendVerdict(v: WeekTrendView): TrendVerdict {
  const { u, t } = v.last
  if (u >= 100) return { kind: 'full' }
  const rate = trendRate(v)
  if (rate == null) return { kind: 'early' }
  const atReset = u + rate * (v.end - t)
  if (atReset < 100) return { kind: 'ok', atReset }
  return { kind: 'hit', hitAt: t + (100 - u) / rate }
}

/** 外推用的速度(%/ms):周期起点到「现在」的平均消耗(含券前用掉的)。看过的时长不够 / 还是 0 时给 null。 */
export function trendRate(v: Pick<WeekTrendView, 'start' | 'last' | 'spent'>): number | null {
  const elapsed = v.last.t - v.start
  const burned = v.spent + v.last.u
  if (elapsed < TREND_MIN_ELAPSED_MS || burned <= 0) return null
  return burned / elapsed
}

/** 匀速线在时刻 t 的值:起点 0%、重置时 100%。 */
export function paceAt(v: Pick<WeekTrendView, 'start' | 'end'>, t: number): number {
  return Math.max(0, Math.min(100, ((t - v.start) / (v.end - v.start)) * 100))
}
