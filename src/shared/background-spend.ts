// ─────────────────────────────────────────────────────────────────────────────
// 后台槽位的花销台账 —— 纯逻辑,两边都跑。
// ─────────────────────────────────────────────────────────────────────────────
//
// 记的是 `askOnce()` 打出去的那些**一次性小调用**(建议卡片 / 秘书问候 / 会话打标签 /
// 每日扫描 / 待办打标签 / 判断要不要回 / 判断告警 / 秘书),按**槽位**分开。
//
// 为什么要有这个东西:2026-09-18 用户在自己的账单上对出来,同一批 295 次待办分类走 Haiku
// ~1,121 万 token、落 Opus 5,955 万 —— 7 倍。而这次静默回归能安安静静跑两周,根本原因不是
// 那行代码写错了,是**没有任何地方会说"后台这一摊烧了多少"**:主对话那条线有记账
// (`agent-translate.ts` 的 usage 事件),后台这八个槽位一个字都没有。
//
// ⚠️ **token 是主角,钱是配角**。订阅制下稀缺的是额度不是钱,用户自己量的那笔也是 token。
//    `costUsd` 照记(网关账号那边它才是真的),但界面上该先说 token。
//
// ⚠️ **和「用量详情」不是一个东西,两个数不许互相解释**(同 usage-detail.ts 顶注的那条规矩):
//    那边扫的是本机 Claude Code 的**会话日志**,全口径、按模型/按项目;这边是 `askOnce` 在
//    发起时**自己记的**,只有后台这些一次性调用、但能按槽位分开 —— 而槽位正是设置页里
//    一格一格改的那个东西。会话日志里没有"槽位"这个概念,这份账目换不出来。
//
// ⚠️ **一次性调用不做 delta**。`agent-translate.ts` 里 `total_cost_usd` 必须取差值,因为那是
//    一条长会话、SDK 报的是**会话累计**。这里每一次 `askOnce` 都是新起的子进程 + 新会话,
//    终结的那条 result 消息上带的就是这一次的全部 —— 照抄那边的 delta 逻辑会把每一笔都记成 0。

import type { ModelSlot } from './model-config'

/** 台账里保留多少天。再往前的按天丢掉 —— 这是一份"最近烧得怎么样",不是账本。 */
export const SPEND_KEEP_DAYS = 30

/**
 * 界面默认看多长的窗口。
 *
 * 取 30 天而不是跟 pill 上那个「7 天」对齐:后台这些活有的一天只跑一两次(每日扫描),7 天
 * 窗口下小样本抖得厉害,读不出"这一格贵不贵"。而且这张表是用来做**换模型**这个决定的,
 * 它要的是趋势不是实时。
 */
export const SPEND_WINDOW_DAYS = 30

/** 一格汇总。 */
export interface SpendBucket {
  /** 打出去几次。**含没跑完的那些**(见 `aborted`)。 */
  calls: number
  /** input + output + 两档缓存,全部加起来。 */
  tokens: number
  /** SDK 给的 `total_cost_usd`。订阅账号下它是**折算**不是账单(见 usage-detail.ts 顶注)。 */
  costUsd: number
  /**
   * 这几次**没拿到 result 消息**(超时被 abort 掉的那种),所以它们烧掉的 token 数**取不到**。
   *
   * ⚠️ 单独记一格而不是默默算 0:`classify` 那条路 12s 就超时,真超起来是成批的。把它们当
   *    "没花钱"混进上面那三个数里,这张表就变成一个**会低报**的计数 —— 而一个会低报的计数比
   *    没有计数更坏(它会被当成"这一格很便宜"的证据)。宁可在界面上写一句"另有 N 次没数着"。
   */
  aborted: number
}

/** 某一天的一格。`day` 是**本地**日期 `YYYY-MM-DD`(人看的是自己的一天,不是 UTC 的)。 */
export interface SpendDay extends SpendBucket {
  day: string
}

/** 整张台账:槽位 → 按天倒不倒序都行(读的时候按 `day` 比字符串)。 */
export type BackgroundSpend = Partial<Record<ModelSlot, SpendDay[]>>

export function emptyBucket(): SpendBucket {
  return { calls: 0, tokens: 0, costUsd: 0, aborted: 0 }
}

/** 本地日期键。⚠️ 不能用 `toISOString()`(那是 UTC,东八区的晚上 8 点之后会记到明天)。 */
export function dayKey(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 窗口的第一天(含)。`days=30` ⇒ 今天往前数 30 天,含今天。 */
export function windowStart(nowMs: number, days: number): string {
  const d = new Date(nowMs)
  d.setDate(d.getDate() - Math.max(0, days - 1))
  return dayKey(d.getTime())
}

/**
 * 记一笔。**纯函数**:返回新的台账,不改传进来的那份。
 *
 * 同一天同一个槽位累加进同一格 —— 一天几十次调用各存一行没有意义,而按天分格是为了能丢掉
 * 30 天之前的(见 `pruneSpend`)。
 */
export function recordInto(
  spend: BackgroundSpend,
  slot: ModelSlot,
  day: string,
  delta: Partial<SpendBucket>
): BackgroundSpend {
  const rows = spend[slot] ?? []
  const i = rows.findIndex((r) => r.day === day)
  const cur = i >= 0 ? rows[i]! : { day, ...emptyBucket() }
  const next: SpendDay = {
    day,
    calls: cur.calls + (delta.calls ?? 0),
    tokens: cur.tokens + (delta.tokens ?? 0),
    costUsd: cur.costUsd + (delta.costUsd ?? 0),
    aborted: cur.aborted + (delta.aborted ?? 0)
  }
  const out = i >= 0 ? [...rows.slice(0, i), next, ...rows.slice(i + 1)] : [...rows, next]
  return { ...spend, [slot]: out }
}

/** 丢掉窗口之外的天。 */
export function pruneSpend(spend: BackgroundSpend, nowMs: number, keepDays = SPEND_KEEP_DAYS): BackgroundSpend {
  const from = windowStart(nowMs, keepDays)
  const out: BackgroundSpend = {}
  for (const [slot, rows] of Object.entries(spend) as [ModelSlot, SpendDay[]][]) {
    const kept = rows.filter((r) => r.day >= from)
    if (kept.length > 0) out[slot] = kept
  }
  return out
}

/** 一个槽位在窗口里的合计。 */
export function spendWindow(
  spend: BackgroundSpend,
  slot: ModelSlot,
  nowMs: number,
  days = SPEND_WINDOW_DAYS
): SpendBucket {
  const from = windowStart(nowMs, days)
  const out = emptyBucket()
  for (const r of spend[slot] ?? []) {
    if (r.day < from) continue
    out.calls += r.calls
    out.tokens += r.tokens
    out.costUsd += r.costUsd
    out.aborted += r.aborted
  }
  return out
}

/** 所有槽位在窗口里的合计(面板顶上那句"后台一共烧了多少")。 */
export function spendTotal(spend: BackgroundSpend, nowMs: number, days = SPEND_WINDOW_DAYS): SpendBucket {
  const out = emptyBucket()
  for (const slot of Object.keys(spend) as ModelSlot[]) {
    const b = spendWindow(spend, slot, nowMs, days)
    out.calls += b.calls
    out.tokens += b.tokens
    out.costUsd += b.costUsd
    out.aborted += b.aborted
  }
  return out
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

/** 落盘的那份是**不可信输入**(手改过 / 旧版本 / 半截写坏),读进来先过一遍。 */
export function coerceBackgroundSpend(raw: unknown): BackgroundSpend {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: BackgroundSpend = {}
  for (const [slot, v] of Object.entries(o)) {
    if (!Array.isArray(v)) continue
    const rows: SpendDay[] = []
    for (const r of v) {
      const rec = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
      const day = rec['day']
      // 日期形状对不上就整行丢掉:它是窗口和清理的唯一判据,一个坏值会让那行永远删不掉。
      if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
      rows.push({
        day,
        calls: num(rec['calls']),
        tokens: num(rec['tokens']),
        costUsd: num(rec['costUsd']),
        aborted: num(rec['aborted'])
      })
    }
    if (rows.length > 0) out[slot as ModelSlot] = rows
  }
  return out
}
