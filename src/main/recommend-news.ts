// ─────────────────────────────────────────────────────────────────────────────
// 大模型(LLM)相关实时资讯 —— 新对话空态「大模型资讯」列表,MAIN PROCESS ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// 数据源:两个中文站的公开 RSS —— 匿名只读、免 key,和 suggestions-context.ts 选国内天气
// 接口同一条准则(文件头「NETWORK NOTE」):OPTIONAL、key-free、失败静默降级。
//   · 量子位 `qbitai.com/feed`:整站就是 AI 媒体,条目**全收**(偶尔夹一条非大模型的科技
//     新闻,比为了它写一套过滤规则误伤「具身/机器人」这类 AI 条目划算)。
//   · InfoQ 中文 `infoq.cn/feed`:AI 和一般软件工程混发,只留标题命中 `AI_RE` 的那些。
//
// ⚠️ 2026-11-27 之前数据源是 HN Algolia(英文标题 + 点赞数),用户要求这块显示中文内容,
//    在「换中文源」和「HN 保留 + Haiku 翻标题」之间选了前者:不花 token、不依赖登录态、
//    没有翻译那一跳的延迟。代价是没了 HN 的工程社区讨论帖和 `points`(NewsItem.points
//    字段保留,渲染层有就画、没有就不画)。
//
// 两个源并发拉、合并去重、按发布时间倒序成一个池子,交给 recommend-pool.ts 在本地转 ——
// 换一批不是每次都要发请求。

import { app } from 'electron'
import { join } from 'path'
import type { NewsItem } from '../shared/api/recommendations'
import { rotatePool, type RotateResult } from './recommend-pool'

/** 半小时 —— 比仓库榜单(12 小时)短得多,呼应「实时」;仍然是本地滚动窗口用完才再刷。 */
const POOL_TTL_MS = 30 * 60 * 1000
const PAGE_SIZE = 5
/** 每个源各自的请求超时(和 suggestions-context.ts 的 NET_TIMEOUT_MS 同一量级)。 */
const NET_TIMEOUT_MS = 4_000

/** InfoQ 那一路的「是不是 AI/大模型相关」判据。拉丁词带 `\b`:中文字符算 \W,所以
 *  「用AI打开」里的 AI 照样能命中,而 `mail`/`said` 这类不会被 `AI` 误伤。 */
export const AI_RE =
  /\b(AI|AIGC|LLM|GPT|Claude|Gemini|Anthropic|OpenAI|DeepSeek|Qwen|Kimi|Copilot|Cursor|Agents?|RAG|MCP|Prompt|Token)\b|大模型|智能体|生成式|机器学习|深度学习|通义|千问|豆包|混元|文心|多模态|具身/i

interface FeedSource {
  url: string
  /** 显示在条目下面那行的来源名。 */
  source: string
  /** 返回 false 的条目丢掉;不给就全收。 */
  keep?: (title: string) => boolean
}

const SOURCES: FeedSource[] = [
  { url: 'https://www.qbitai.com/feed', source: '量子位' },
  { url: 'https://www.infoq.cn/feed', source: 'InfoQ', keep: (t) => AI_RE.test(t) }
]

/** 兜底池:离线/限流时用。都是没有时效性的资讯入口页,不是具体某条新闻(具体新闻一旦写死
 *  就立刻过期,不如给个"自己去看"的门)。 */
const FALLBACK: NewsItem[] = [
  { title: '量子位:追踪人工智能新趋势', url: 'https://www.qbitai.com', source: 'qbitai.com' },
  { title: 'InfoQ 中文:AI 与大模型专题', url: 'https://www.infoq.cn/topic/AI&LLM', source: 'infoq.cn' },
  { title: 'Anthropic 新闻', url: 'https://www.anthropic.com/news', source: 'anthropic.com' }
]

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** 去 CDATA 壳 + 解 XML 实体(命名的五个 + nbsp + 十进制/十六进制数字实体)。 */
function decodeXmlText(s: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(s)
  if (cdata) return cdata[1].trim()
  return s
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
      if (e[0] === '#') {
        const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : all
      }
      return ENTITIES[e.toLowerCase()] ?? all
    })
    .trim()
}

function tag(block: string, name: string): string {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block)
  return m ? decodeXmlText(m[1]) : ''
}

/**
 * RSS 2.0 → NewsItem[]。只认 `<item>` 里的 `title` / `link` / `pubDate`,够这一块用,
 * 不为它引一个 XML 库(主进程没有 DOMParser,仓库里也没有现成的 XML 依赖)。
 * 没标题或没 http(s) 链接的条目丢掉;pubDate 解析不出来就不带时间(渲染层不画那一段)。
 */
export function parseRss(xml: string, src: Pick<FeedSource, 'source' | 'keep'>): NewsItem[] {
  const out: NewsItem[] = []
  for (const m of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    const block = m[1]
    const title = tag(block, 'title').replace(/\s+/g, ' ')
    const url = tag(block, 'link')
    if (!title || !/^https?:\/\//i.test(url)) continue
    if (src.keep && !src.keep(title)) continue
    const t = Date.parse(tag(block, 'pubDate'))
    out.push({
      title,
      url,
      source: src.source,
      publishedAt: Number.isFinite(t) ? new Date(t).toISOString() : undefined
    })
  }
  return out
}

/** 一个源一次请求。失败/超时返回空数组(不是 null)——一个源挂了不该拖累另一个。 */
async function fetchFeed(src: FeedSource): Promise<NewsItem[]> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), NET_TIMEOUT_MS)
  try {
    const r = await fetch(src.url, { signal: ctrl.signal, headers: { accept: 'application/rss+xml, application/xml, text/xml' } })
    if (!r.ok) return []
    return parseRss(await r.text(), src)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

/** 合并去重(按 url,也按标题——两家常转同一篇通稿)、按时间倒序。纯函数,单测直接测它。 */
export function mergeNews(lists: NewsItem[][]): NewsItem[] {
  const seenUrl = new Set<string>()
  const seenTitle = new Set<string>()
  const merged: NewsItem[] = []
  for (const list of lists) {
    for (const it of list) {
      const tk = it.title.replace(/\s+/g, '')
      if (seenUrl.has(it.url) || seenTitle.has(tk)) continue
      seenUrl.add(it.url)
      seenTitle.add(tk)
      merged.push(it)
    }
  }
  return merged.sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''))
}

/** 并发拉完全部源、合并。全军覆没(比如整个离线)才返回 null。 */
async function fetchPool(): Promise<NewsItem[] | null> {
  const items = mergeNews(await Promise.all(SOURCES.map(fetchFeed)))
  return items.length > 0 ? items : null
}

function cachePath(): string {
  // 换了数据源,文件名跟着换:老的 recommend-news-cache.json 里是 30 分钟内的 HN 英文池,
  // 沿用同一个文件的话升级后头半小时还会显示英文。
  return join(app.getPath('userData'), 'recommend-news-cn-cache.json')
}

/** 当前一页大模型资讯(本地滚动窗口内)。`refresh` = 换一批。永不抛,失败落到兜底池。 */
export async function getLlmNews(opts?: { refresh?: boolean }): Promise<RotateResult<NewsItem>> {
  return rotatePool({
    path: cachePath(),
    refresh: opts?.refresh === true,
    ttlMs: POOL_TTL_MS,
    pageSize: PAGE_SIZE,
    fetchPool,
    fallback: FALLBACK
  })
}
