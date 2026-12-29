// 顶栏那颗用量 pill 的数据层 —— 从 App() 拆出来的一簇(A1,2026-10-31)。
//
// 原来散在 App() 里三处:state 声明 + 两个 ref + `applyUsage`(在声明区)、45s 轮询那条
// effect(隔了两千行)、一轮跑完之后补拉一次(在「哪些 tab 跑完了」那条大 effect 里)。
// 收进来之后 App() 只剩一行调用 + 那条大 effect 里的一句 `refreshUsage()`。
//
// 依赖面:**只吃一个 `settingsOpen`**(设置页关掉时重读一次账号表,见 pinnedModelIds);
// 出口五个 —— `usage` / `pinnedModelIds` 给 UsagePill(memo 组件),`usagePollTick` 给
// `acctRefreshKey`,`refreshUsage` 给跑完一轮那条 effect,`poll` 给 {@link useUsagePolling}
// (45s 轮询单独一个 hook、留在 App 原来的位置调用 —— 理由见它的文档)。
//
// 引用稳定性(UsagePill 是 memo 的,见它定义处那句"App 每 16ms 一次的流式提交并不会改
// usage/pinnedModelIds"):`usage` / `pinnedModelIds` 仍是 useState 的值,只在真变时换引用;
// `applyUsage` 从"每次渲染现造一个函数"改成了空依赖的 useCallback —— 它只读 ref 和 setter,
// 原来那样写不出错只是因为调用点恰好都不把它放进依赖或往下传,搬出来之后对外暴露的
// `refreshUsage` 必须稳定,于是一起收紧。
//
// 判断本身("这次的回包算不算数、宽限期攒到第几次了")在 shared/usage.ts 的 `reconcileUsage`,
// 那儿有全部退化路径的测试;这里只负责把它需要的两个状态递给它、把结果落到 state + 本地缓存。
// 这一簇自己的纯逻辑(缓存读写、从账号表取钉住的模型 id)导出给 useAccountUsage.test.tsx。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Account } from '../../shared/account'
import type { AccountUsage } from '../../shared/agent'
import { reconcileUsage } from '../../shared/usage'
import { parseWeekTrend, recordWeekSample, isAuthoritativeUsage, type WeekTrend } from '../../shared/usage-trend'

/** localStorage 里那份"上一次可用的用量"。冷启动先拿它把 pill 画出来。 */
export const USAGE_LS_KEY = 'selena:usage'

/** 本周期「7 天」那格的采样记录(详情里那张趋势图的数据,shared/usage-trend.ts)。 */
export const WEEK_TREND_LS_KEY = 'selena:usage-week-trend'

export function readWeekTrend(): WeekTrend | null {
  try {
    const s = localStorage.getItem(WEEK_TREND_LS_KEY)
    return s ? parseWeekTrend(JSON.parse(s)) : null
  } catch {
    return null
  }
}

function writeWeekTrend(t: WeekTrend | null): void {
  try {
    if (t) localStorage.setItem(WEEK_TREND_LS_KEY, JSON.stringify(t))
  } catch {
    /* ignore */
  }
}

/** 用量多久轮询一次(毫秒)。网关账号的刷新信号 `usagePollTick` 也蹭这根心跳。 */
export const USAGE_POLL_MS = 45000

// Seed the usage pill from the last cached value so it doesn't blank out on restart
// (account usage needs a live session to refresh; a fresh launch has none until the
// first message).
export function readCachedUsage(): AccountUsage | null {
  try {
    const s = localStorage.getItem(USAGE_LS_KEY)
    return s ? (JSON.parse(s) as AccountUsage) : null
  } catch {
    return null
  }
}

export function writeCachedUsage(u: AccountUsage | null): void {
  try {
    // 只缓存真正可用的那一份 —— 把 `{available:false}` 写进去,下次冷启动就会拿它当"上一次
    // 的值",宽限期直接从一个坏值开始,这个修复也就白做了。
    if (u?.available) localStorage.setItem(USAGE_LS_KEY, JSON.stringify(u))
    else localStorage.removeItem(USAGE_LS_KEY)
  } catch {
    /* ignore */
  }
}

/**
 * §10 第 3 条(2026-08-31 拍板):槽位能单独钉模型之后,顶栏这颗 pill 只看 five_hour/
 * seven_day 会说谎——钉死用 Opus 的槽位撞的其实是 seven_day_opus/model:* 那道墙,
 * pill 却还在说"7 天 45%"。这里把**订阅账号自己 `models` 表里配置过的那些模型 id**
 * 取出来,喂给 `pickUsageLegs` 当额外候选墙(纯字符串,不碰任何项目/节点解析——
 * 后台槽位的账号链本来就与项目无关,§2.3)。
 */
export function pinnedModelIdsOf(accts: readonly Account[]): string[] {
  const ids = accts.filter((a) => a.kind === 'subscription').flatMap((a) => Object.values(a.models))
  return ids.filter((id): id is string => !!id?.trim())
}

export interface AccountUsageState {
  /** 订阅账号的限额窗口(SDK `/usage` 探测);null = 从没拿到过。 */
  usage: AccountUsage | null
  /** 本周期「7 天」那格的采样记录;null = 一笔都没记到。只在收下一份新快照时才变。 */
  weekTrend: WeekTrend | null
  /** 见 {@link pinnedModelIdsOf}。设置页里改了模型名之后关掉面板就会刷新。 */
  pinnedModelIds: string[]
  /**
   * 网关账号的用量走的是另一条完全不同的数据源(App 里的 `resolvedMainAccount`/`Account.usage`,
   * account-ipc.ts 的 `maybeRefreshGatewayUsageOnTurnEnd`)——每段会话结束后 main 那边会顺手刷新,
   * 但 renderer 这份 `Account[]` 快照不会自己跟着动。蹭这颗用量轮询本来就有的 45s 心跳,
   * 顺带把它当 `acctRefreshKey` 的一味信号,没有另开一根定时器。
   */
  usagePollTick: number
  /** 现在就去问一次(一轮刚跑完时用:利用率刚变)。引用稳定。 */
  refreshUsage: () => void
  /** 只交给 {@link useUsagePolling};引用稳定。 */
  poll: UsagePollHandle
}

/** 45s 轮询要的两样东西:把回包喂进宽限期判断、给 `usagePollTick` 打一拍。 */
export interface UsagePollHandle {
  apply: (u: AccountUsage | null) => void
  bump: () => void
}

/**
 * 45s 轮询那条 effect,**单独成一个 hook,由 App 在原来的位置调用**。
 *
 * 为什么不放进 useAccountUsage 里:effect 在一次提交里按声明顺序跑。轮询原来声明在 App()
 * 中后段(隔着两千行、几十条 effect),跟着 useAccountUsage 的调用点挪到声明区之后,挂载那一刻
 * `getUsage` IPC 会抢在中间那些 effect 的 IPC 前面发出去 —— 而冷启动时一段会话都没有,
 * main 那边的 `readUsage` 会走 `probeUsage()` **现起一段 idle SDK 会话**,不是一次廉价的读。
 * 拆开调用就让挂载期的 effect 次序和 A1 之前逐条一致,不必去论证"抢先了也没事"。
 *
 * `wanted` = 要不要问 Claude 账号的额度。只用别的引擎的人不需要这份数,而每问一次都可能现起一段
 * Claude 会话 —— 假时只打拍子不问;变真的那一刻立刻问一次。
 */
export function useUsagePolling({ apply, bump }: UsagePollHandle, wanted: boolean): void {
  // 给网关用量的刷新信号打拍子(见 `usagePollTick` 的注释)—— 和订阅那份探测是两条不相干的数据源。
  useEffect(() => {
    bump()
    const id = setInterval(bump, USAGE_POLL_MS)
    return () => clearInterval(id)
  }, [bump])
  // Account usage (plan rate-limit windows) for the titlebar bar: poll periodically.
  useEffect(() => {
    if (!wanted) return
    let alive = true
    const tick = (): void => {
      void window.api.agent
        .getUsage()
        .then((u) => {
          if (alive) apply(u)
        })
        .catch(() => {})
    }
    tick()
    const id = setInterval(tick, USAGE_POLL_MS)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [apply, wanted])
}

export function useAccountUsage(settingsOpen: boolean): AccountUsageState {
  const [usage, setUsage] = useState<AccountUsage | null>(readCachedUsage)
  // ⚠️ **两个都必须是 ref,不能直接读 state**:轮询挂在 `[]` 依赖的 effect 里,它捕获的是
  // 首次渲染那一份闭包 —— 读 `usage` 永远读到初始值,`misses` 更是压根攒不起来。
  const usageRef = useRef(usage)
  usageRef.current = usage
  const usageMissesRef = useRef(0)
  const [weekTrend, setWeekTrend] = useState<WeekTrend | null>(readWeekTrend)
  const weekTrendRef = useRef(weekTrend)
  const [usagePollTick, setUsagePollTick] = useState(0)
  const [pinnedModelIds, setPinnedModelIds] = useState<string[]>([])
  useEffect(() => {
    let alive = true
    void window.api.account.list().then((accts) => {
      if (!alive) return
      setPinnedModelIds(pinnedModelIdsOf(accts))
    })
    return () => {
      alive = false
    }
  }, [settingsOpen])

  const applyUsage = useCallback((u: AccountUsage | null): void => {
    const next = reconcileUsage(usageRef.current, u, usageMissesRef.current)
    usageMissesRef.current = next.misses
    // 只记**这一次真收下的**那份:被判过期 / 回退而丢掉的、宽限期里保住的旧值,都不是"此刻看到了它"。
    // 冷启动从 localStorage 种出来的那份也不走这里 —— 它可能是几小时前的,不能盖上现在的时间戳。
    if (next.usage === u && u) {
      const t = recordWeekSample(weekTrendRef.current, u, Date.now(), { authoritative: isAuthoritativeUsage(u) })
      if (t !== weekTrendRef.current) {
        weekTrendRef.current = t
        setWeekTrend(t)
        writeWeekTrend(t)
      }
    }
    if (next.usage === usageRef.current) return
    usageRef.current = next.usage
    setUsage(next.usage)
    writeCachedUsage(next.usage)
  }, [])

  const refreshUsage = useCallback((): void => {
    void window.api.agent
      .getUsage()
      .then(applyUsage)
      .catch(() => {})
  }, [applyUsage])

  const bump = useCallback((): void => setUsagePollTick((t) => t + 1), [])
  const poll = useMemo<UsagePollHandle>(() => ({ apply: applyUsage, bump }), [applyUsage, bump])

  return { usage, weekTrend, pinnedModelIds, usagePollTick, refreshUsage, poll }
}
