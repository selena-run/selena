// 「撞 5 小时额度 → 停车 → 到点自动续跑」的纯判定(main/limit-resume.ts 是 IO 那半边)。
//
// 拍板(2026-12-08):
//  · **默认对所有会话开**,不用逐个勾;
//  · **只认 5 小时窗口**。周额度(seven_day / 各模型周额度)一停就是几天,几天后突然自己跑起来
//    比停着更吓人 —— 那几种照旧只提示,不续跑。
//
// 单独一个纯文件:时间全由调用方传入(`now`),vitest 不用假时钟、不用起 electron。

/** 停车的一条记录。也是落盘的形状(`limit-resume.json`)。 */
export interface ParkedEntry {
  tabId: string
  /** `rateLimitType` 原值。今天只会是 `five_hour`,留着是给日志/对账。 */
  window: string
  /** 服务端说的重置时刻,unix **秒**(原样存,对账用)。 */
  resetsAt: number
  /** 打算续跑的时刻,unix **毫秒**。 */
  fireAt: number
  /** 停车的时刻,unix 毫秒。 */
  parkedAt: number
}

/** 只有这个窗口会自动续跑。 */
export const AUTO_RESUME_WINDOW = 'five_hour'

/**
 * 过了 resetsAt 再等多久才发。服务端的窗口边界和本机时钟不一定对得齐,掐着点发大概率还是被拒,
 * 白白吃一次"再撞一次"的名额。
 */
export const RESUME_GRACE_MS = 60_000

/**
 * 再撞一次时最少等多久。resetsAt 已经过去了服务端却还在拒(时钟偏差 / 窗口刚好滚动)时,
 * 不能按 resetsAt 算 —— 那会是"马上再发",一分钟内连撞三次直接放弃。
 */
export const RETRY_FLOOR_MS = 3 * 60_000

/** 同时到点的几段对话之间错开多久。一起醒会把刚重置的窗口瞬间烧掉一大块。 */
export const STAGGER_MS = 20_000

/** 「续跑完又被拒」算作连续失败的时间窗:续跑之后这么久之内又撞墙,算同一串。 */
export const STRIKE_WINDOW_MS = 15 * 60_000

/** 连续这么多次续跑都又撞墙 ⇒ 不再自动续,交给人。 */
export const MAX_STRIKES = 3

/** 续跑时替人发的那句话。会作为一条用户气泡出现在时间线上(两块屏都看得见),所以写成人话。 */
export const RESUME_PROMPT = '(自动续跑)5 小时额度已经恢复了。接着做刚才被用量上限打断的事,从中断的地方继续;如果其实已经做完了,简单说一声就好。'

export function shouldAutoResume(window: string): boolean {
  return window === AUTO_RESUME_WINDOW
}

/** 打算在什么时候续跑。 */
export function fireAtFor(resetsAtSec: number, now: number): number {
  return Math.max(resetsAtSec * 1000 + RESUME_GRACE_MS, now + RETRY_FLOOR_MS)
}

/** 最近一次自动续跑的记账:第几次、什么时候。 */
export interface Strike {
  count: number
  at: number
}

/** 续跑那一下记一笔。距上一笔超过 STRIKE_WINDOW_MS 就重新从 1 数(中间一定成功跑过一阵)。 */
export function nextStrike(prev: Strike | undefined, now: number): Strike {
  return prev && now - prev.at < STRIKE_WINDOW_MS ? { count: prev.count + 1, at: now } : { count: 1, at: now }
}

/** 又撞墙了 —— 还要不要再停一次车。 */
export function strikesExhausted(prev: Strike | undefined, now: number): boolean {
  return !!prev && now - prev.at < STRIKE_WINDOW_MS && prev.count >= MAX_STRIKES
}

/**
 * 到点的那些按什么顺序、各自在什么时刻发。第一条立刻发,后面每条比前一条晚 STAGGER_MS。
 * 没到点的不在结果里。
 */
export function dueSchedule(entries: readonly ParkedEntry[], now: number): Array<{ tabId: string; at: number }> {
  return entries
    .filter((e) => e.fireAt <= now)
    .sort((a, b) => a.fireAt - b.fireAt || a.parkedAt - b.parkedAt)
    .map((e, i) => ({ tabId: e.tabId, at: now + i * STAGGER_MS }))
}

/** 盘上的东西一律 UNTRUSTED。 */
export function coerceParked(raw: unknown): ParkedEntry[] {
  if (!Array.isArray(raw)) return []
  const out: ParkedEntry[] = []
  const seen = new Set<string>()
  for (const x of raw) {
    if (!x || typeof x !== 'object') continue
    const o = x as Record<string, unknown>
    const num = (k: string): number => (typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : NaN)
    const tabId = typeof o['tabId'] === 'string' ? o['tabId'] : ''
    const window = typeof o['window'] === 'string' ? o['window'] : ''
    const e = { tabId, window, resetsAt: num('resetsAt'), fireAt: num('fireAt'), parkedAt: num('parkedAt') }
    if (!tabId || seen.has(tabId) || !shouldAutoResume(window)) continue
    if (![e.resetsAt, e.fireAt, e.parkedAt].every((n) => n > 0)) continue
    seen.add(tabId)
    out.push(e)
  }
  return out
}

/** 「约 2 小时 13 分后(20:01)」。5 小时窗口以内,所以带上钟点不会被误读成别的日子。 */
export function describeFireAt(fireAt: number, now: number): string {
  const mins = Math.max(1, Math.round((fireAt - now) / 60_000))
  const h = Math.floor(mins / 60)
  const m = mins % 60
  const rel = h > 0 ? `${h} 小时${m ? ` ${m} 分` : ''}` : `${m} 分钟`
  const d = new Date(fireAt)
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return `约 ${rel}后(${hhmm})`
}
