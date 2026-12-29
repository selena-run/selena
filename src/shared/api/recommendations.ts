// Bridge contract fragment: the `recommendations` namespace — welcome-screen "推荐仓库" +
// "大模型资讯" widgets on the chat empty state. Both are MAIN-PROCESS fetches (see
// src/main/recommend-repos.ts / recommend-news.ts); the renderer only calls repos()/news()
// and paints. See src/main/recommend-pool.ts for why 换一批 rarely re-hits the network:
// each call serves a slice of a locally cached, rotating pool and only refetches when that
// pool is stale or the rotation has wrapped all the way around.

/** One recommended GitHub repo. */
export interface RepoRecommendation {
  /** "owner/repo". */
  fullName: string
  /** 中文译文(主进程用 Haiku 批量翻的,见 recommend-repos.ts);没翻成就是 GitHub 原文。 */
  description: string
  url: string
  /** Absent for the static fallback entries — no live count to show, so we don't fake one. */
  stars?: number
  language?: string
}

/** One LLM/大模型相关资讯条目(量子位 + InfoQ 中文的 RSS,见 src/main/recommend-news.ts)。 */
export interface NewsItem {
  title: string
  url: string
  /** Display source label, e.g. "量子位". */
  source: string
  /** 热度分。现在两个中文源都没有这个数(2026-11-27 前的 HN 源才有),字段留着,有就画。 */
  points?: number
  /** ISO timestamp, when known. */
  publishedAt?: string
}

/** A page of recommendations, with degrade/rotation signaling for the transient hint UI
 *  (mirrors the daily-suggestion chips' 换一批 hint — see App.tsx `useDailySuggestions`). */
export interface RecommendationPage<T> {
  items: T[]
  /** true when this page came from the static fallback pool (offline / rate-limited / no cache yet). */
  degraded: boolean
  /** true when 换一批 wrapped back to the start of the pool — nothing new to show right now. */
  exhausted: boolean
}

export interface RecommendationsApi {
  /** 优秀 / 近期活跃的热门 GitHub 仓库(GitHub Search API,匿名只读)。 */
  repos: (opts?: { refresh?: boolean }) => Promise<RecommendationPage<RepoRecommendation>>
  /** 大模型(LLM)相关实时资讯(量子位 + InfoQ 中文 RSS)。 */
  news: (opts?: { refresh?: boolean }) => Promise<RecommendationPage<NewsItem>>
}
