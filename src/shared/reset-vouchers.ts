// 重置券(claude.ai 设置页里的「Limit resets」)——纯逻辑:回包解析 + 标题栏要的几个数。
//
// 数据源是 `GET /api/oauth/usage?cedar_ember=1` 回包里的 `cedar_ember` 块(CLI 内部代号,
// 对应它的 `/limit-reset` 命令)。IO 在 main/reset-vouchers.ts;这里只认形状,好单测。
//
// ── 两种券怎么分 ─────────────────────────────────────────────────────────────
// 看 `grant.clears` 里有没有 `seven_day`:有 = 满额(5 小时 + 本周一起清零),没有 = Fable
// (只清 5 小时,再退回 Fable 占掉的那份周额度,`gives_back_weekly:true`)。
// ⚠️ 别用 `grant.type` —— 2026-11-27 实测两种券都是 `"full"`,那个字段分不开。
//
// ── 主次 ────────────────────────────────────────────────────────────────────
// 满额是主角(数字、到账「新」点、快过期提醒都只给它);Fable 只在礼盒里带一个灰色张数,
// 浮层里折成一行。这是用户拍板的 A2(比稿页)。

export type ResetVoucherKind = 'full' | 'fable'

export interface ResetVoucher {
  id: string
  kind: ResetVoucherKind
  /** 这一笔还剩几张(一笔 grant 可以有多张,`resets_left`)。只收 > 0 的。 */
  left: number
  /** 过期时刻 ISO;服务端没给就是 null(当作不过期)。 */
  endsAt: string | null
  /** 服务端给的原文标题(英文),浮层 tooltip 用。 */
  label: string
}

/** null 从 IPC 上来 = 这一轮没拉到(凭据过期/没网/没权限),渲染侧保留上一份。 */
export interface ResetVouchers {
  vouchers: ResetVoucher[]
  /** 拉到的时刻(ms)。 */
  fetchedAt: number
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

/**
 * 回包 → 券单。认不出形状返回 null(= 这一轮作废,不是"没有券");
 * `eligible:false` / 没有 grants 是合法的"没有券",返回空单。
 *
 * 过滤:剩余张数 ≤ 0 的、已经过了 `ends_at` 的不收。`paused`/`usable_now:false` 的**照收** ——
 * 券是你的,只是此刻不能用(比如没撞限额时 `use_requires_limit`),不能让它在标题栏上消失。
 */
/**
 * 这几个 `ineligible_reason` 说的是**我们这次请求**不合格,不是账号没券 —— 当成「没有券」的话
 * 礼盒会静默消失,谁也看不出是请求坏了。2026-11-27 实测:UA 写 `(external, sdk-ts)` → `surface`;
 * 版本号写 `2.1.0` → `cli_version`(`2.1.308`/`2.1.322` 正常)。
 */
const REQUEST_SIDE_INELIGIBLE = new Set(['surface', 'cli_version'])

export function parseResetVouchers(raw: unknown, now: number): ResetVouchers | null {
  if (!raw || typeof raw !== 'object') return null
  const ce = (raw as Record<string, unknown>)['cedar_ember']
  if (ce === undefined || ce === null) return { vouchers: [], fetchedAt: now }
  if (typeof ce !== 'object') return null
  const why = (ce as Record<string, unknown>)['ineligible_reason']
  if ((ce as Record<string, unknown>)['eligible'] === false && typeof why === 'string' && REQUEST_SIDE_INELIGIBLE.has(why)) return null
  const grants = (ce as Record<string, unknown>)['grants']
  if (grants === undefined || grants === null) return { vouchers: [], fetchedAt: now }
  if (!Array.isArray(grants)) return null
  const vouchers: ResetVoucher[] = []
  for (const g of grants) {
    if (!g || typeof g !== 'object') continue
    const o = g as Record<string, unknown>
    const left = typeof o['resets_left'] === 'number' ? o['resets_left'] : 0
    if (!(left > 0)) continue
    const endsAt = str(o['ends_at'])
    if (endsAt) {
      const t = Date.parse(endsAt)
      if (Number.isFinite(t) && t <= now) continue
    }
    const clears = Array.isArray(o['clears']) ? o['clears'] : []
    vouchers.push({
      id: str(o['id']) ?? `grant-${vouchers.length}`,
      kind: clears.includes('seven_day') ? 'full' : 'fable',
      left,
      endsAt,
      label: str(o['label']) ?? ''
    })
  }
  return { vouchers, fetchedAt: now }
}

export interface ResetVoucherSummary {
  fullCount: number
  fableCount: number
  /** 满额券里最早的过期时刻(ms);没有满额券 / 都不过期 = null。 */
  fullSoonestEnd: number | null
  /** Fable 券里最晚的过期时刻(ms),浮层那行「…前」用;没有 = null。 */
  fableLatestEnd: number | null
  /** 满额券的 id 集合,判「新到账」用(和上次看过的那份比)。 */
  fullIds: string[]
}

/**
 * `now` 给了就把那一刻已经过期的券剔掉 —— 渲染侧那份可能是冷启动从本地缓存种出来的、
 * 或者凭据过期期间一直没刷新的旧单,不能拿一张已经作废的券继续亮礼盒。
 */
export function summarizeResetVouchers(v: ResetVouchers | null, now?: number): ResetVoucherSummary {
  const s: ResetVoucherSummary = { fullCount: 0, fableCount: 0, fullSoonestEnd: null, fableLatestEnd: null, fullIds: [] }
  for (const x of v?.vouchers ?? []) {
    const end = x.endsAt ? Date.parse(x.endsAt) : NaN
    if (now !== undefined && Number.isFinite(end) && end <= now) continue
    if (x.kind === 'full') {
      s.fullCount += x.left
      s.fullIds.push(x.id)
      if (Number.isFinite(end) && (s.fullSoonestEnd === null || end < s.fullSoonestEnd)) s.fullSoonestEnd = end
    } else {
      s.fableCount += x.left
      if (Number.isFinite(end) && (s.fableLatestEnd === null || end > s.fableLatestEnd)) s.fableLatestEnd = end
    }
  }
  return s
}

/** 满额券剩几天算「快过期」—— 标题栏出「⏱N 天」、礼盒描金边。 */
export const RESET_SOON_DAYS = 3
const DAY_MS = 86_400_000

/**
 * 满额券最早那张还剩几天(向上取整,不足一天算 1),只在 ≤ {@link RESET_SOON_DAYS} 时给数,
 * 否则 null(= 不提醒)。
 */
export function fullExpiresInDays(s: ResetVoucherSummary, now: number): number | null {
  if (s.fullCount <= 0 || s.fullSoonestEnd === null) return null
  const ms = s.fullSoonestEnd - now
  if (ms <= 0) return null
  const days = Math.ceil(ms / DAY_MS)
  return days <= RESET_SOON_DAYS ? days : null
}

/**
 * 有没有一张**没看过**的满额券到账:当前满额券 id 里有不在 `seen` 里的。
 * `seen` 为 null(从没记过)时不算新 —— 第一次装上这个功能时手里已有的券不该亮「新」点。
 */
export function hasUnseenFull(s: ResetVoucherSummary, seen: readonly string[] | null): boolean {
  if (!seen) return false
  return s.fullIds.some((id) => !seen.includes(id))
}
