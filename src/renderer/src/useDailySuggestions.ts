// 新对话空态那三颗「每日灵感」chip —— 从 App.tsx 搬出来的一簇(A1,2026-10-31)。
//
// 它在 App.tsx 里本来就是一个**模块级**的 hook,不读 App 的任何 state、不吃任何参数,依赖面
// 只有 `window.api.suggestions` 和 localStorage —— 所以这一簇是"整段剪走",不是从 App() 里
// 往外抠状态。App() 那边的调用点(`const { chips: dailyChips, … } = useDailySuggestions()`)
// 一个字没动。
//
// 引用稳定性:`refresh` / `reloadMeta` 是 useCallback,依赖链只到 `apply` / `flashHint`
// 这两个空依赖的 useCallback 为止,和搬之前同一份代码、同样稳定 —— App 往下传给空态组件时
// 不会因为搬家多出重渲。
//
// 纯函数(`suggestTodayKey` / `readSuggestMirror` / `parseSuggestResult`)导出给
// useDailySuggestions.test.ts 用;"一次会话只拉一次"那个闸仍然是模块级变量(空态随切标签
// 挂了又卸,闸放在组件里每次挂载都会重新打一次生成器),测试靠 `vi.resetModules()` 换一份新模块。
//
// recommendations.tsx 头注解释了为什么推荐仓库 / 大模型资讯那两块**没有**并进这一套。

import { useCallback, useEffect, useRef, useState } from 'react'

/** First-run example prompts — the ultimate fallback for the daily suggestions (below).
 *  ⚠️ 这三条是 `FALLBACK_POOL`(suggestions.ts)之前的**最后**一道兜底(连缓存都没有时),
 *  所以要和那个池子同一个口径:他真会办的事,不是玩具网页。 */
export const EMPTY_EXAMPLES = [
  '给这个仓库补一份 CI',
  '解释这段报错,给个修法',
  '给这个函数补几个单测'
]

// Daily AI-generated welcome chips. localStorage mirrors the main-process result so the
// empty state paints instantly (no flash) on launch, before the async IPC resolves.
export const SUGGEST_LS_KEY = 'selena:suggestions'
// Fetch at most once per app session (the empty state mounts/unmounts as tabs switch;
// a module-level guard keeps that from re-hitting the generator).
let suggestFetchedThisSession = false

/** 本地日期的 `YYYY-MM-DD`。参数只给测试用(钉住跨月补零、本地时区而不是 UTC)。 */
export function suggestTodayKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** The live context that shaped today's chips (weekday + optional city/weather). */
export type SuggestMeta = { weekdayLabel?: string; city?: string; weather?: string }

export type SuggestMirror = { chips: string[]; meta: SuggestMeta }

/** Read the localStorage mirror if it's for today and has ≥3 chips, else null. */
export function readSuggestMirror(): SuggestMirror | null {
  try {
    const raw = localStorage.getItem(SUGGEST_LS_KEY)
    if (!raw) return null
    const p = JSON.parse(raw) as { dateKey?: unknown; suggestions?: unknown; meta?: unknown }
    if (p?.dateKey !== suggestTodayKey() || !Array.isArray(p.suggestions)) return null
    const s = p.suggestions.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    if (s.length < 3) return null
    const m = (p.meta && typeof p.meta === 'object' ? p.meta : {}) as Record<string, unknown>
    const meta: SuggestMeta = {
      weekdayLabel: typeof m['weekdayLabel'] === 'string' ? m['weekdayLabel'] : undefined,
      city: typeof m['city'] === 'string' ? m['city'] : undefined,
      weather: typeof m['weather'] === 'string' ? m['weather'] : undefined
    }
    return { chips: s.slice(0, 3), meta }
  } catch {
    return null
  }
}

/** Normalize the IPC result into (chips, meta), or null if it lacks ≥3 chips. */
export function parseSuggestResult(d: { suggestions?: unknown; meta?: unknown } | null): SuggestMirror | null {
  const s = Array.isArray(d?.suggestions)
    ? d!.suggestions.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : []
  if (s.length < 3) return null
  const m = (d?.meta && typeof d.meta === 'object' ? d.meta : {}) as Record<string, unknown>
  return {
    chips: s.slice(0, 3),
    meta: {
      weekdayLabel: typeof m['weekdayLabel'] === 'string' ? m['weekdayLabel'] : undefined,
      city: typeof m['city'] === 'string' ? m['city'] : undefined,
      weather: typeof m['weather'] === 'string' ? m['weather'] : undefined
    }
  }
}

/** The daily welcome chips: instant fallback → AI-generated set swaps in when ready. */
export function useDailySuggestions(): {
  chips: string[]
  meta: SuggestMeta
  refresh: () => void
  reloadMeta: () => void
  generating: boolean
  hint: string | null
} {
  const seed = useRef<SuggestMirror | null>(readSuggestMirror()).current
  const [chips, setChips] = useState<string[]>(seed?.chips ?? EMPTY_EXAMPLES)
  const [meta, setMeta] = useState<SuggestMeta>(seed?.meta ?? {})
  const [generating, setGenerating] = useState(false)
  // Transient feedback for 换一批 (failure / nothing-new); auto-clears.
  const [hint, setHint] = useState<string | null>(null)
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Track the shown chips so refresh() can tell the generator what NOT to repeat,
  // without re-creating the callback (and without a stale closure over `chips`).
  const chipsRef = useRef(chips)
  chipsRef.current = chips

  const flashHint = useCallback((msg: string): void => {
    setHint(msg)
    if (hintTimer.current) clearTimeout(hintTimer.current)
    hintTimer.current = setTimeout(() => setHint(null), 2600)
  }, [])
  useEffect(() => () => { if (hintTimer.current) clearTimeout(hintTimer.current) }, [])

  const apply = useCallback((m: SuggestMirror): void => {
    setChips(m.chips)
    setMeta(m.meta)
    try {
      localStorage.setItem(
        SUGGEST_LS_KEY,
        JSON.stringify({ dateKey: suggestTodayKey(), suggestions: m.chips, meta: m.meta })
      )
    } catch {
      /* ignore quota/serialize failures */
    }
  }, [])

  useEffect(() => {
    if (suggestFetchedThisSession) return
    suggestFetchedThisSession = true
    let alive = true
    window.api.suggestions
      .today()
      .then((d) => {
        const parsed = parseSuggestResult(d)
        if (alive && parsed) apply(parsed)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [apply])

  const refresh = useCallback((): void => {
    setGenerating(true)
    const prev = chipsRef.current
    window.api.suggestions
      .today({ refresh: true, avoid: prev })
      .then((d) => {
        const parsed = parseSuggestResult(d)
        if (!parsed) {
          flashHint('换一批没成功,稍后再试')
          return
        }
        // Same three as before → the generator/pool had nothing new to offer.
        const unchanged =
          parsed.chips.length === prev.length && parsed.chips.every((c, i) => c === prev[i])
        apply(parsed)
        if (unchanged) flashHint('暂时没有更多灵感啦')
      })
      .catch(() => flashHint('换一批没成功,稍后再试'))
      .finally(() => setGenerating(false))
  }, [apply, flashHint])

  // Re-pull today's cached set to pick up refreshed meta (e.g. after the user pins a
  // different weather city in settings) — no AI regeneration, chips stay the same.
  const reloadMeta = useCallback((): void => {
    window.api.suggestions
      .today()
      .then((d) => {
        const parsed = parseSuggestResult(d)
        if (parsed) apply(parsed)
      })
      .catch(() => {})
  }, [apply])

  // Keep the new-tab weather from freezing at the morning's value: nudge today() every 30
  // min and whenever the window regains focus. These are cheap no-ops unless MAIN decides
  // the reading is actually stale (see WEATHER_TTL_MS) — only then does it hit the network,
  // so the churn is bounded. Also picks up a day-rollover regen if the app stays open.
  useEffect(() => {
    const id = setInterval(() => reloadMeta(), 30 * 60 * 1000)
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') reloadMeta()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [reloadMeta])

  return { chips, meta, refresh, reloadMeta, generating, hint }
}
