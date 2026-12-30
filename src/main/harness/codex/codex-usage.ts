// ─────────────────────────────────────────────────────────────────────────────
// Codex 的账号额度 → 标题栏那颗用量条(AccountUsage 的形状)—— 纯函数
// ─────────────────────────────────────────────────────────────────────────────
//
// 数据来源两条,都在引擎(codex-engine.ts)上收:
//   · `account/rateLimits/updated` 推送 —— 协议注明是**稀疏**的滚动更新:「Nullable account metadata may be
//     unavailable in a rolling update and does not clear a previously observed value」。所以不能整份覆盖,
//     要按字段合并({@link mergeRateLimits});
//   · `account/rateLimits/read` 主动读 —— 完整快照,整份替换。
//
// 字段语义(12-23 在 ChatGPT 订阅登录下核过真样本):usedPercent 0-100、resetsAt 是 unix 秒、
// windowDurationMins 300 = 5 小时。API key 会话(12-22 经网关)primary / secondary 恒为 null,主动读回 -32600。

import type { AccountUsage, EngineUsageDay, UsageWindow } from '../../../shared/agent'
import type { ResetVoucher, ResetVouchers } from '../../../shared/reset-vouchers'
import type { RateLimitResetCreditsSummary, RateLimitSnapshot, RateLimitWindow } from './codex-protocol.gen'

/** 稀疏推送合并进上一份:推送里是 null 的字段**不清掉**旧值(协议原话见文件头)。 */
export function mergeRateLimits(prev: RateLimitSnapshot | null, next: RateLimitSnapshot): RateLimitSnapshot {
  if (!prev) return next
  const out = { ...prev } as Record<string, unknown>
  for (const [k, v] of Object.entries(next)) if (v !== null && v !== undefined) out[k] = v
  return out as RateLimitSnapshot
}

/** 窗口的稳定键:和撞额度停车(codex-translate 的 windowName)同一套,`five_hour` / `seven_day` 让渲染层的短标签认得。 */
export function codexWindowKey(w: RateLimitWindow): string {
  if (w.windowDurationMins === 300) return 'five_hour'
  if (w.windowDurationMins === 7 * 24 * 60) return 'seven_day'
  return `codex_${w.windowDurationMins ?? '?'}m`
}

/** 面板标题已经写了引擎名,这里只说是哪个窗口;两档常见的和 Claude 那边(agent-helpers 的 normalizeUsage)同一个写法。 */
function windowLabel(w: RateLimitWindow): string {
  const m = w.windowDurationMins
  if (m === null) return '额度'
  if (m === 300) return 'Session · 5 小时'
  if (m === 7 * 24 * 60) return 'Weekly · 7 天'
  if (m % (24 * 60) === 0) return `${m / (24 * 60)} 天`
  if (m % 60 === 0) return `${m / 60} 小时`
  return `${m} 分钟`
}

/** 「这个账号没有套餐额度」的快照。之后真有推送来,按字段合并上去就又有了。 */
export const NO_RATE_LIMITS: RateLimitSnapshot = {
  limitId: null,
  limitName: null,
  normalModelSlug: null,
  primary: null,
  secondary: null,
  credits: null,
  individualLimit: null,
  spendControlReached: null,
  planType: null,
  rateLimitReachedType: null
}

/**
 * 映射成 {@link AccountUsage}。还没收到过快照 → null(不知道);有快照但一个窗口都没有(API key 会话)→
 * `available: false`(知道:没有额度)。
 * 重置时间已经过了的窗口按 0% 算:那一格已经翻篇,而新一格的用量要等下一次请求才推过来 —— 不能让
 * 上一格的 100% 一直挂着。
 */
export function codexAccountUsage(snap: RateLimitSnapshot | null, now: number): AccountUsage | null {
  if (!snap) return null
  const windows: UsageWindow[] = []
  for (const w of [snap.primary, snap.secondary]) {
    if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue
    const resetMs = typeof w.resetsAt === 'number' && w.resetsAt > 0 ? w.resetsAt * 1000 : null
    const rolledOver = resetMs !== null && resetMs <= now
    windows.push({
      key: codexWindowKey(w),
      label: windowLabel(w),
      utilization: rolledOver ? 0 : Math.max(0, Math.min(100, w.usedPercent)),
      resetsAt: resetMs !== null && !rolledOver ? new Date(resetMs).toISOString() : null
    })
  }
  if (windows.length === 0) return { available: false, subscriptionType: null, windows: [] }
  // 不填 fetchedAt:那一格在 AccountUsage 里专指「Claude Code 自己记下的那份」权威快照,Codex 这份不是。
  return { available: true, subscriptionType: snap.planType && snap.planType !== 'unknown' ? snap.planType : null, windows }
}

/** 服务端只给张数、没给明细的券最多画几行(正常是一两张;这只是防着一个离谱的数把浮层撑爆)。 */
const UNLISTED_MAX = 20

/**
 * `account/rateLimits/read` 里的重置券 → 标题栏礼盒的券单(形状同 Claude 的,全算「满额」)。
 *
 * 真回包(0.180.0,ChatGPT 订阅,12-23):一张都没有时是 `{ availableCount: 0, credits: [] }`。`null` = 这次没给,
 * 不等于没有券 → 回 null,渲染层留着上一份。`credits` 可以是 null 或比 `availableCount` 少(协议注明),
 * 差的那几张没有 id 和到期时间,按序号补 —— 序号稳定,「新到账」的判断(比 id)才不会因为用掉一张而误亮。
 */
export function codexResetVouchers(raw: RateLimitResetCreditsSummary | null | undefined, now: number): ResetVouchers | null {
  if (!raw || typeof raw !== 'object') return null
  const total = Number(raw.availableCount)
  if (!Number.isFinite(total)) return null
  const vouchers: ResetVoucher[] = []
  let listed = 0
  for (const c of Array.isArray(raw.credits) ? raw.credits : []) {
    if (!c || c.status !== 'available') continue
    listed++
    const endMs = typeof c.expiresAt === 'number' && c.expiresAt > 0 ? c.expiresAt * 1000 : null
    if (endMs !== null && endMs <= now) continue
    vouchers.push({ id: c.id, kind: 'full', left: 1, endsAt: endMs === null ? null : new Date(endMs).toISOString(), label: [c.title, c.description].filter(Boolean).join('\n') })
  }
  for (let i = 1; i <= Math.min(UNLISTED_MAX, total - listed); i++) vouchers.push({ id: `unlisted-${i}`, kind: 'full', left: 1, endsAt: null, label: '' })
  return { vouchers, fetchedAt: now }
}

/**
 * `account/usage/read` 的回包 → 按天的 token 数,日期升序。
 *
 * 12-23 订阅实测(0.180.0):`dailyUsageBuckets: [{ startDate: '2026-12-22', tokens: 51101430 }, …]`,没用过的日子
 * 没有那一条,当天的下午还没出来。类型没收进 codex-protocol.gen.ts(那份停在 0.179),字段在这里自己验。
 * 一条都没有 → null。
 */
export function codexUsageDays(raw: unknown): EngineUsageDay[] | null {
  const buckets = raw && typeof raw === 'object' ? (raw as { dailyUsageBuckets?: unknown }).dailyUsageBuckets : null
  if (!Array.isArray(buckets)) return null
  const days: EngineUsageDay[] = []
  for (const b of buckets as Array<{ startDate?: unknown; tokens?: unknown } | null>) {
    if (typeof b?.startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.startDate)) continue
    if (typeof b.tokens !== 'number' || !Number.isFinite(b.tokens) || b.tokens < 0) continue
    days.push({ date: b.startDate, tokens: b.tokens })
  }
  return days.length > 0 ? days.sort((a, b) => a.date.localeCompare(b.date)) : null
}
