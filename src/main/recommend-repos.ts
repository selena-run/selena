// ─────────────────────────────────────────────────────────────────────────────
// GitHub 仓库推荐 —— 新对话空态「推荐仓库」卡片,MAIN PROCESS ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// 数据源:GitHub 公开 Search API(`api.github.com/search/repositories`),匿名只读、不带
// token —— 和 skills-github.ts 的 fetchTree 同一条约定:公开仓库不需要鉴权,403/429 一律
// 归一成"这次没查到"(见 rotatePool 的失败路径),不把 GitHub 那边的错误细节透给用户。
//
// 查询是 `stars:>3000 pushed:>近 21 天 fork:false`,按 star 数降序:「优秀」按 star 数把关,
// 「热门」靠 `pushed:>` 把早已停止维护的老仓库挡在外面(否则热榜年年是同一批十年前的仓库)。
//
// 换一批不是每次都打 API —— 一次 Search 调用拿 30 条回来,交给 recommend-pool.ts 在本地转,
// 只有转完一整圈才再打一次(GitHub 匿名限额 60 次/小时/IP,这样正常一天用不完这个额度)。
//
// 描述显示中文(2026-11-27 起):池子里存的仍是 GitHub 原文,出页时经 recommend-repos-zh.ts
// 的译文表换成中文;先翻当前页、再在后台分批补齐整池,见那个文件头注。

import { app } from 'electron'
import { join } from 'path'
import type { RepoRecommendation } from '../shared/api/recommendations'
import { readPoolItems, rotatePool, type RotateResult } from './recommend-pool'
import { ensureTranslated, ensureTranslatedWithin, PAGE_WAIT_MS, zhOf } from './recommend-repos-zh'

/** 半天刷新一次 —— 「优秀仓库」榜单不该分钟级抖动,和 suggestions.ts 的天气 TTL 一个量级。 */
const POOL_TTL_MS = 12 * 60 * 60 * 1000
const PAGE_SIZE = 3

function cachePath(): string {
  return join(app.getPath('userData'), 'recommend-repos-cache.json')
}

/**
 * 兜底池:离线/限流/首次启动就没网时用。都是长期活跃、公认优秀的知名仓库 —— 刻意不写死
 * star 数(那是会过期的数字,不如干脆不显示;`RepoRecommendation.stars` 留空,UI 就不画星标)。
 */
const FALLBACK: RepoRecommendation[] = [
  { fullName: 'torvalds/linux', description: 'Linux 内核源码树', url: 'https://github.com/torvalds/linux', language: 'C' },
  { fullName: 'microsoft/vscode', description: 'Visual Studio Code 编辑器', url: 'https://github.com/microsoft/vscode', language: 'TypeScript' },
  { fullName: 'facebook/react', description: '构建 Web 与原生用户界面的库', url: 'https://github.com/facebook/react', language: 'JavaScript' },
  { fullName: 'rust-lang/rust', description: '让每个人都能写出可靠、高效的软件', url: 'https://github.com/rust-lang/rust', language: 'Rust' },
  { fullName: 'golang/go', description: 'Go 编程语言', url: 'https://github.com/golang/go', language: 'Go' },
  { fullName: 'kubernetes/kubernetes', description: '生产级容器编排系统', url: 'https://github.com/kubernetes/kubernetes', language: 'Go' },
  { fullName: 'pytorch/pytorch', description: 'Python 里的张量与动态神经网络', url: 'https://github.com/pytorch/pytorch', language: 'Python' },
  { fullName: 'sveltejs/svelte', description: '编译期增强的 Web 应用框架', url: 'https://github.com/sveltejs/svelte', language: 'JavaScript' },
  { fullName: 'redis/redis', description: '可持久化到磁盘的内存数据库', url: 'https://github.com/redis/redis', language: 'C' },
  { fullName: 'vercel/next.js', description: '面向 Web 的 React 框架', url: 'https://github.com/vercel/next.js', language: 'JavaScript' }
]

/** `YYYY-MM-DD`,`days` 天前(UTC,GitHub 的 `pushed:>` 只按日期比较,时区无所谓)。 */
function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

interface GhSearchItem {
  full_name?: unknown
  description?: unknown
  html_url?: unknown
  stargazers_count?: unknown
  language?: unknown
}

/** 一次 Search API 调用,拿回一批候选。403/429/网络失败/畸形响应一律 `null`,永不抛。 */
async function fetchPool(): Promise<RepoRecommendation[] | null> {
  const q = encodeURIComponent(`stars:>3000 pushed:>${isoDaysAgo(21)} fork:false`)
  try {
    const r = await fetch(`https://api.github.com/search/repositories?q=${q}&sort=stars&order=desc&per_page=30`, {
      headers: { accept: 'application/vnd.github+json' }
    })
    if (!r.ok) return null
    const j = (await r.json()) as { items?: unknown }
    const raw = Array.isArray(j.items) ? (j.items as GhSearchItem[]) : []
    const items: RepoRecommendation[] = raw
      .filter((it): it is GhSearchItem & { full_name: string; html_url: string } => typeof it.full_name === 'string' && typeof it.html_url === 'string')
      .map((it) => ({
        fullName: it.full_name,
        description: typeof it.description === 'string' ? it.description.slice(0, 140) : '',
        url: it.html_url,
        stars: typeof it.stargazers_count === 'number' ? it.stargazers_count : undefined,
        language: typeof it.language === 'string' ? it.language : undefined
      }))
    return items.length > 0 ? items : null
  } catch {
    return null
  }
}

/** 今天(本地滚动窗口内)的推荐仓库。`refresh` = 换一批。永不抛,失败落到兜底池。 */
export async function getRecommendedRepos(opts?: { refresh?: boolean }): Promise<RotateResult<RepoRecommendation>> {
  const page = await rotatePool({
    path: cachePath(),
    refresh: opts?.refresh === true,
    ttlMs: POOL_TTL_MS,
    pageSize: PAGE_SIZE,
    fetchPool,
    fallback: FALLBACK
  })
  // 先翻**这一页**并等一会儿(首开才会真等;兜底池本来就是中文,needsTranslation 直接放过),
  // 再在后台按批补齐整池 —— 整池 30 条一次翻实测 29–56s,首页等不起,还会贴着超时整批作废。
  // 整池从池缓存文件读:重启后沿用旧池、没触发 fetchPool 的情况也能补齐。全部命中时这两步
  // 都是同步读表就返回,不起子进程。
  await ensureTranslatedWithin(page.items.map((r) => r.description), PAGE_WAIT_MS)
  if (!page.degraded) void ensureTranslated(readPoolItems<RepoRecommendation>(cachePath()).map((r) => r.description))
  return { ...page, items: page.items.map((r) => ({ ...r, description: zhOf(r.description) })) }
}
