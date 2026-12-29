// Shared "rotate through a cached pool, refetch only when exhausted" helper for the
// welcome-screen recommendation widgets (recommend-repos.ts / recommend-news.ts).
//
// Both widgets want the same 换一批 UX as the daily suggestion chips (suggestions.ts):
// show a small slice, and clicking 换一批 should feel instant, not fire a fresh network
// request every time. So each widget fetches a bigger pool (30 repos / dozens of news
// hits) in one shot, caches it in a main-only sidecar file, and 换一批 just slides the
// window forward inside that cache — a real refetch only happens when the cache is
// missing/stale (`ttlMs`) or the window has rotated all the way around (`exhausted`).
//
// This file owns just the rotation + sidecar mechanics; each widget supplies HOW to
// fetch a fresh pool (`fetchPool`, GitHub Search API / HN Algolia respectively) and a
// static `fallback` for when there's no cache yet AND the fetch failed (offline, rate
// limited, first run with no network) — the welcome screen must never show an empty or
// broken widget.

import { readFileSync } from 'fs'
import { writeJsonAtomic } from './store-file'

interface PoolCache<T> {
  items: T[]
  fetchedAt: number
  /** Index into `items` where the currently-shown page starts. */
  cursor: number
}

function readPoolCache<T>(path: string): PoolCache<T> | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object') return null
    const o = raw as Record<string, unknown>
    if (!Array.isArray(o.items) || typeof o.fetchedAt !== 'number' || typeof o.cursor !== 'number') return null
    return o as unknown as PoolCache<T>
  } catch {
    return null
  }
}

/** 池子里当前的全部条目(不动游标、不发请求);没缓存就是空数组。给"出页之后顺手处理整池"
 *  的调用方用(recommend-repos.ts 拿它在后台补齐整池的描述译文)。 */
export function readPoolItems<T>(path: string): T[] {
  return readPoolCache<T>(path)?.items ?? []
}

function writePoolCache<T>(path: string, cache: PoolCache<T>): void {
  // 丢一次写只会让下次多刷一遍新鲜度判断,无所谓 —— writeJsonAtomic 自己吞异常。
  writeJsonAtomic(path, cache, false)
}

export interface RotateResult<T> {
  items: T[]
  /** true when this page came from the static fallback pool (no cache yet + fetch failed). */
  degraded: boolean
  /** true when 换一批 wrapped back to the start of the pool with no fresh top-up available. */
  exhausted: boolean
}

/**
 * Show `pageSize` items from a cached, rotating pool at `path`.
 *
 * - No cache yet: fetch one. Fetch failure with nothing to show falls back to `fallback`.
 * - Cache present but older than `ttlMs` (and this isn't a manual refresh): refetch it,
 *   keeping the stale cache if the refetch fails (better a slightly-old pool than none).
 * - `refresh` (换一批): advance the cursor by `pageSize`. If that runs past the end of
 *   the pool, try refetching a fresh one first; only if that ALSO fails do we wrap the
 *   cursor back to 0 and report `exhausted` (so the caller can flash "没有更多了").
 *
 * `fetchPool` must never throw — return `null` on any failure.
 */
export async function rotatePool<T>(opts: {
  path: string
  refresh: boolean
  ttlMs: number
  pageSize: number
  fetchPool: () => Promise<T[] | null>
  fallback: T[]
}): Promise<RotateResult<T>> {
  const { path, refresh, ttlMs, pageSize, fetchPool, fallback } = opts
  let cache = readPoolCache<T>(path)
  const stale = !cache || Date.now() - cache.fetchedAt > ttlMs
  let exhausted = false

  if (!cache || (stale && !refresh)) {
    const fresh = await fetchPool()
    if (fresh && fresh.length > 0) {
      cache = { items: fresh, fetchedAt: Date.now(), cursor: 0 }
      writePoolCache(path, cache)
    } else if (!cache) {
      return { items: fallback.slice(0, pageSize), degraded: true, exhausted: false }
    }
    // Stale-but-refetch-failed with an existing cache: fall through, keep serving it below.
  } else if (refresh) {
    const nextCursor = cache.cursor + pageSize
    if (nextCursor >= cache.items.length) {
      const fresh = await fetchPool()
      if (fresh && fresh.length > 0) {
        cache = { items: fresh, fetchedAt: Date.now(), cursor: 0 }
      } else {
        cache = { ...cache, cursor: 0 }
        exhausted = true
      }
    } else {
      cache = { ...cache, cursor: nextCursor }
    }
    writePoolCache(path, cache)
  }

  const shown = cache.items.slice(cache.cursor, cache.cursor + pageSize)
  if (shown.length === 0) return { items: fallback.slice(0, pageSize), degraded: true, exhausted }
  return { items: shown, degraded: false, exhausted }
}
