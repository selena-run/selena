// 引擎自己报的账号额度(今天是 Codex),按当前项目问。Claude Code 的那份在 useAccountUsage.ts —— 两条数据源、
// 两套"这次的回包算不算数"的判断,但出口形状一样(usage + 7 天曲线),画的是同一个组件(usage-pill.tsx)。
//
// 引擎没起过时主进程说"此刻不知道"(不为了一颗条去起 codex 进程),这时拿上一次记下的那份顶着 —— 否则每次
// 重开 Selena,这颗条都要等说过一句话才出现。上次那份和曲线都**按账号**存:不同项目可以绑不同的账号。

import { useEffect, useState } from 'react'
import type { AccountUsage, EngineUsageReading } from '../../shared/agent'
import type { ResetVouchers } from '../../shared/reset-vouchers'
import { parseWeekTrend, recordWeekSample, type WeekTrend } from '../../shared/usage-trend'
import { USAGE_POLL_MS } from './useAccountUsage'

export interface EngineUsageView {
  usage: AccountUsage | null
  weekTrend: WeekTrend | null
}

/** 额度之外,同一次回答里还带着这个账号的重置券(礼盒)。券和额度各认各的新旧。 */
export interface EngineAccountView extends EngineUsageView {
  /** 是哪个账号的;还没问到过是 null。 */
  account: string | null
  vouchers: ResetVouchers | null
}

const NONE: EngineUsageView = { usage: null, weekTrend: null }
const NO_ACCOUNT: EngineAccountView = { ...NONE, account: null, vouchers: null }

const usageKey = (account: string): string => `selena:engine-usage:${account}`
const vouchersKey = (account: string): string => `selena:engine-reset-vouchers:${account}`
const trendKey = (account: string): string => `selena:engine-usage-trend:${account}`

function load(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

function save(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    /* 存不下就下次重问 */
  }
}

/** 盘上那份:额度 + 是什么时候读到的。`usage.available === false` 也存 —— 「确认过没有额度」同样是一次读数。 */
interface StoredReading {
  at: number
  usage: AccountUsage
}

function loadReading(account: string): StoredReading | null {
  const raw = load(usageKey(account)) as Partial<StoredReading> | null
  return typeof raw?.at === 'number' && raw.usage && Array.isArray(raw.usage.windows) ? { at: raw.at, usage: raw.usage } : null
}

/**
 * 按**现在**的时间看一份读数:过了重置时刻的窗口归 0(那一格已经翻篇),全都翻篇了就当没有 ——
 * 一排 0% 是推算出来的,不是问到的。没有额度的账号也是 null。
 */
export function usageAsOf(usage: AccountUsage, now: number): AccountUsage | null {
  if (!usage.available || usage.windows.length === 0) return null
  const over = (iso: string | null): boolean => iso !== null && Date.parse(iso) <= now
  if (usage.windows.every((w) => over(w.resetsAt))) return null
  return { ...usage, windows: usage.windows.map((w) => (over(w.resetsAt) ? { ...w, utilization: 0, resetsAt: null } : w)) }
}

/**
 * 收下一次回答,返回要画的那份。**只有比手上更新的读数才存、才记进曲线**:引擎进程退出后回的一直是同一份旧值,
 * 当新的收下会把别处问到的新值盖回去,曲线还会把那一下回落记成一次重置。
 */
export function takeReading({ account, usage, at }: EngineUsageReading, now: number): EngineUsageView {
  const stored = loadReading(account)
  const trend = parseWeekTrend(load(trendKey(account)))
  if (!usage || (stored && at <= stored.at)) {
    const shown = stored && usageAsOf(stored.usage, now)
    return shown ? { usage: shown, weekTrend: trend } : NONE
  }
  save(usageKey(account), { at, usage } satisfies StoredReading)
  // 记在**读到的那一刻**上,不是现在。新读数就是这个账号的值,所以按权威的收(变小 = 真的重置了)。
  const next = recordWeekSample(trend, usage, at, { authoritative: true })
  if (next && next !== trend) save(trendKey(account), next)
  const shown = usageAsOf(usage, now)
  return shown ? { usage: shown, weekTrend: next } : NONE
}

/** 收下一次回答里的券:没带(null)或者比手上旧就用上次那份。过没过期由礼盒画的时候算。 */
export function takeVouchers({ account, vouchers }: Pick<EngineUsageReading, 'account' | 'vouchers'>): ResetVouchers | null {
  const raw = load(vouchersKey(account)) as Partial<ResetVouchers> | null
  const stored = raw && Array.isArray(raw.vouchers) && typeof raw.fetchedAt === 'number' ? { vouchers: raw.vouchers, fetchedAt: raw.fetchedAt } : null
  if (!vouchers || (stored && vouchers.fetchedAt <= stored.fetchedAt)) return stored
  save(vouchersKey(account), vouchers)
  return vouchers
}

/**
 * `binding` = 这个项目此刻绑的「节点 + 账号」。它一变就重问,旧绑定问到的那份也不再画 —— 换了账号还挂着上一个
 * 账号的数,是最容易被当真的错。`refreshKey` 变一下只重问(一轮跑完,额度刚变),不清屏。
 */
export function useEngineUsage(projectId: string | undefined, binding: string, enabled: boolean, refreshKey: unknown): EngineAccountView {
  // 按项目留着:在两个项目之间来回切,回来时直接是上次那份,不用从占位开始。
  const [views, setViews] = useState<Readonly<Record<string, { binding: string; view: EngineAccountView }>>>({})
  useEffect(() => {
    if (!enabled || !projectId) return
    let alive = true
    const tick = (): void => {
      void window.api.agent
        .getEngineUsage(projectId)
        .then((r) => {
          // null = 主进程那边对不上(项目刚换了引擎之类),这次不算数。
          if (alive && r) setViews((m) => ({ ...m, [projectId]: { binding, view: { ...takeReading(r, Date.now()), account: r.account, vouchers: takeVouchers(r) } } }))
        })
        .catch(() => {})
    }
    tick()
    const id = setInterval(tick, USAGE_POLL_MS)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [projectId, binding, enabled, refreshKey])
  const hit = enabled && projectId ? views[projectId] : undefined
  return hit?.binding === binding ? hit.view : NO_ACCOUNT
}
