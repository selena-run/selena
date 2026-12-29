// 新对话空态的「推荐仓库」+「大模型资讯」两块卡片区。
//
// ⚠️ 这两块的状态**没有**塞进 App() 里的 `useDailySuggestions` 那一套(尽管 chat-views.tsx
// 头注写着"state/handlers stay in App(); these just render")——那条约束防的是"EmptyState
// 自己藏状态导致 App() 与它的数据流对不上",而这两块数据完全自成一体、不依赖 App() 已有的
// 任何状态,也不会被 App() 的任何逻辑读取。硬塞进本就 1万+ 行的 App() 只会让它更肥,所以
// 单开一个文件自己管自己的 IPC 调用;EmptyState 只留一个 `children` 插槽接它,自己仍然是
// 纯展示的(它甚至不知道这个插槽里装的是什么)。
//
// 数据源见 src/main/recommend-repos.ts(GitHub Search API + Haiku 翻描述)/ recommend-news.ts
// (量子位 + InfoQ 中文 RSS)——都在主进程侧,渲染层只调 IPC、拿回来就画。

import { useCallback, useEffect, useRef, useState } from 'react'
import type { NewsItem, RecommendationPage, RepoRecommendation } from '../../shared/api/recommendations'
import { IconRefreshGlyph } from './glyphs'

/** 一次 fetch 调用的返回形状(`window.api.recommendations.repos` / `.news` 同形)。 */
type Fetcher<T> = (opts?: { refresh?: boolean }) => Promise<RecommendationPage<T>>

/**
 * 拉 + 换一批的通用状态机,repos/news 两块共用同一套(架构同 App.tsx 的
 * `useDailySuggestions`:先拉一次,换一批走同一个 IPC 带 `refresh:true`)。
 * `items === null` = 首次加载中(画骨架屏);之后失败一律保留上一批,只弹一句瞬时提示。
 */
function useRecoList<T>(fetch: Fetcher<T>): {
  items: T[] | null
  degraded: boolean
  busy: boolean
  hint: string | null
  refresh: () => void
} {
  const [items, setItems] = useState<T[] | null>(null)
  const [degraded, setDegraded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [hint, setHint] = useState<string | null>(null)
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const alive = useRef(true)
  useEffect(
    () => () => {
      alive.current = false
      if (hintTimer.current) clearTimeout(hintTimer.current)
    },
    []
  )

  const flashHint = useCallback((msg: string): void => {
    if (!alive.current) return
    setHint(msg)
    if (hintTimer.current) clearTimeout(hintTimer.current)
    hintTimer.current = setTimeout(() => {
      if (alive.current) setHint(null)
    }, 2600)
  }, [])

  useEffect(() => {
    fetch()
      .then((r) => {
        if (!alive.current) return
        setItems(r.items)
        setDegraded(r.degraded)
      })
      .catch(() => {
        if (alive.current) setItems([])
      })
    // `fetch` 是 window.api 上的稳定引用(preload 只建一次),不必进依赖数组重复订阅。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const refresh = useCallback((): void => {
    setBusy(true)
    fetch({ refresh: true })
      .then((r) => {
        if (!alive.current) return
        setItems(r.items)
        setDegraded(r.degraded)
        if (r.exhausted) flashHint('暂时没有更多了')
      })
      .catch(() => flashHint('换一批没成功,稍后再试'))
      .finally(() => {
        if (alive.current) setBusy(false)
      })
  }, [fetch, flashHint])

  return { items, degraded, busy, hint, refresh }
}

function RefreshButton({ busy, onClick, label }: { busy: boolean; onClick: () => void; label: string }) {
  return (
    <button type="button" className="chat__reco-refresh" onClick={onClick} disabled={busy} title={label} aria-label={label}>
      <IconRefreshGlyph size={13} className={busy ? 'spin' : undefined} />
    </button>
  )
}

/** `12000` → `"12.0k"`;`800` → `"800"`。没有数字(兜底条目)就不画星标那半。 */
function formatStars(n?: number): string | null {
  if (typeof n !== 'number') return null
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(n)
}

/** ISO 时间戳 → "3 小时前" 这类相对时间;解析失败或没有就是空串(不画这一段)。 */
function timeAgo(iso?: string): string {
  if (!iso) return ''
  const ms = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(ms) || ms < 0) return ''
  const min = Math.floor(ms / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  return `${Math.floor(hr / 24)} 天前`
}

function RepoCard({ repo }: { repo: RepoRecommendation }) {
  const stars = formatStars(repo.stars)
  return (
    <button
      type="button"
      className="chat__reco-repo"
      onClick={() => window.api.browser.openExternal(repo.url)}
      title={repo.url}
    >
      <span className="chat__reco-repo-name">{repo.fullName}</span>
      {repo.description && <span className="chat__reco-repo-desc">{repo.description}</span>}
      <span className="chat__reco-repo-meta">
        {repo.language && <span className="chat__reco-repo-lang">{repo.language}</span>}
        {stars && <span className="chat__reco-repo-stars">★ {stars}</span>}
      </span>
    </button>
  )
}

function NewsRow({ item }: { item: NewsItem }) {
  const age = timeAgo(item.publishedAt)
  return (
    <button type="button" className="chat__reco-news-item" onClick={() => window.api.browser.openExternal(item.url)} title={item.url}>
      <span className="chat__reco-news-title">{item.title}</span>
      <span className="chat__reco-news-meta">
        {item.source}
        {age && ` · ${age}`}
        {typeof item.points === 'number' && ` · ${item.points} 分`}
      </span>
    </button>
  )
}

/** 骨架占位——首次加载时不留一块空白,免得看着像坏了。 */
function Skeleton({ n, className }: { n: number; className: string }) {
  return (
    <>
      {Array.from({ length: n }, (_, i) => (
        <span key={i} className={`${className} is-skeleton`} aria-hidden="true" />
      ))}
    </>
  )
}

/** 挂进 EmptyState 的 children 插槽。自己管自己的 IPC,不吃任何外部 props。 */
export function RecommendationsPanel(): React.JSX.Element {
  const repos = useRecoList(window.api.recommendations.repos)
  const news = useRecoList(window.api.recommendations.news)

  return (
    <div className="chat__reco">
      <section className="chat__reco-section">
        <header className="chat__reco-head">
          <h3 className="chat__reco-title">推荐仓库{repos.degraded && <span className="chat__reco-degraded">离线</span>}</h3>
          <RefreshButton busy={repos.busy} onClick={repos.refresh} label="换一批仓库" />
        </header>
        <div className="chat__reco-repos">
          {repos.items === null ? (
            <Skeleton n={3} className="chat__reco-repo" />
          ) : (
            repos.items.map((r) => <RepoCard key={r.fullName} repo={r} />)
          )}
        </div>
        <p className={`chat__reco-tip${repos.hint ? ' is-shown' : ''}`} role="status" aria-live="polite">
          {repos.hint ?? ''}
        </p>
      </section>

      <section className="chat__reco-section">
        <header className="chat__reco-head">
          <h3 className="chat__reco-title">大模型资讯{news.degraded && <span className="chat__reco-degraded">离线</span>}</h3>
          <RefreshButton busy={news.busy} onClick={news.refresh} label="换一批资讯" />
        </header>
        <div className="chat__reco-news">
          {news.items === null ? (
            <Skeleton n={5} className="chat__reco-news-item" />
          ) : (
            news.items.map((n) => <NewsRow key={n.url} item={n} />)
          )}
        </div>
        <p className={`chat__reco-tip${news.hint ? ' is-shown' : ''}`} role="status" aria-live="polite">
          {news.hint ?? ''}
        </p>
      </section>
    </div>
  )
}
