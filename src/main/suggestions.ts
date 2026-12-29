// ─────────────────────────────────────────────────────────────────────────────
// Daily welcome-screen suggestions — MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// Generates the 3 example-prompt chips on the chat empty state, fresh each local
// day. A one-shot, tool-less Agent SDK call (cheap model, reusing the user's Claude
// Code auth — NEVER an injected ANTHROPIC_API_KEY) turns today's context (date +
// weekday + optional live weather, from suggestions-context.ts) into playful,
// buildable, seasonal ideas. Cached per day in the store; the model infers holidays
// / solar terms / observances from the authoritative date we hand it.
//
// Robust by construction: any failure (offline, model unavailable, bad JSON, not
// logged in) falls back to a curated pool seeded by the date, so the welcome screen
// never blanks and never surfaces an auth error.

import { readFileSync } from 'fs'
import { writeJsonAtomic } from './store-file'
import { join } from 'path'
import { app } from 'electron'
import type { DailySuggestions } from '../shared/api/suggestions'
import { gatherContext, type SuggestionContext } from './suggestions-context'
import { askOnce } from './ask-once'
import { hasJsonObject } from '../shared/json-reply'
import { modelUnconfiguredWarning } from './model-config'
import { loadState } from './store'
import { tickMs } from './test-clock'
/**
 * Hard ceiling on the one-shot generation before we give up and use the fallback.
 *
 * e2e 档缩到 1.5s(见 test-clock.ts):离线套件用的是死地址,这 12 秒是**必然走满**的纯等待
 * (实测第 8 条 14.2s,整套里第二贵)。而那条断言测的是「模型不可用时降级到兜底 chips、不白屏」
 * —— 跟等 12 秒还是 1.5 秒无关。⚠️ live 套件(真模型)强制真实档,见 e2e/live.mjs 顶部。
 */
export const GEN_TIMEOUT_MS = tickMs(12_000, 1_500)
/** Max characters per chip (defensive trim; the prompt asks for <14 汉字). */
const MAX_CHIP_LEN = 20
/** How long a fetched weather reading stays "fresh" within the day before enrichMeta will
 *  re-fetch it (so the new-tab weather isn't frozen at the morning's value all day). The
 *  renderer nudges today() on an interval + on window focus; this TTL gates the network. */
const WEATHER_TTL_MS = 2 * 60 * 60 * 1000

/**
 * Curated static pool — the offline / failure fallback.
 *
 * 挑选判据(加新条目照此):**他真的会开一段对话来办的事** + 不预设是哪个项目/哪门语言
 * (chip 只是把话填进输入框,具体对象由他补) + 14 个汉字以内(和提示词里的要求一致)。
 * 刻意混了"写代码 / 排查 / 一次性脚本 / 收尾整理"四类 —— 一天里这四类的比重会变。
 */
const FALLBACK_POOL = [
  '给这个仓库补一份 CI',
  '给这个函数补几个单测',
  '把这段脚本改成幂等的',
  '解释这段报错,给个修法',
  '查一下 3000 端口被谁占了',
  '这条 SQL 为什么走了全表扫描',
  '看看这台机器磁盘被谁吃了',
  '把日志按错误类型统计一下',
  '给这个接口加超时和重试',
  '把这个 Dockerfile 瘦一圈',
  '把这段 shell 改写成 Python',
  '挑一遍这份 YAML 里的坑',
  '写个脚本批量改文件名',
  '把今天的排查过程整理成笔记'
]

/** Deterministic 32-bit hash of a string (FNV-1a) — seeds the daily fallback pick. */
function hashStr(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * Pick 3 distinct chips from the pool, seeded by `dateKey` (stable within a day). On a
 * manual refresh, `avoid` (the currently-shown chips) is dropped from the pool AND mixed
 * into the seed so the fallback rotates to a different set too. Falls back to the full
 * pool if avoiding would leave fewer than 3 candidates.
 */
function fallbackFor(dateKey: string, avoid: string[] = []): string[] {
  const avoidSet = new Set(avoid)
  let pool = FALLBACK_POOL.filter((s) => !avoidSet.has(s))
  if (pool.length < 3) pool = [...FALLBACK_POOL]
  const out: string[] = []
  let seed = hashStr(dateKey + (avoid.length ? `|${avoid.join(',')}` : ''))
  const work = [...pool]
  for (let i = 0; i < 3 && work.length > 0; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    const idx = seed % work.length
    out.push(work.splice(idx, 1)[0])
  }
  return out
}

/** Main-only sidecar cache path (NOT the shared store — the renderer would clobber it). */
function cachePath(): string {
  return join(app.getPath('userData'), 'suggestions-cache.json')
}

/** Cache shape: DailySuggestions + main-only bookkeeping of which city source produced the
 *  cached weather (a weather code, or 'auto' for IP detection). Lets enrichMeta detect ANY
 *  desired-source change — auto→pinned, pinned→pinned, pinned→auto — not just a name diff. */
interface CachedSuggestions extends DailySuggestions {
  weatherSrc?: string
  /** Epoch ms when the cached weather was fetched — drives the within-day TTL refresh. */
  weatherAt?: number
}

/** The current desired weather source: the pinned city's code, or 'auto' for IP detection. */
function desiredWeatherSrc(): string {
  return loadState().weatherCity?.code || 'auto'
}

/** Read the cached suggestions from the sidecar, or null if absent/malformed. */
function readCache(): CachedSuggestions | null {
  try {
    const raw = JSON.parse(readFileSync(cachePath(), 'utf8')) as unknown
    if (!raw || typeof raw !== 'object') return null
    const o = raw as Record<string, unknown>
    const meta = o['meta']
    if (!meta || typeof meta !== 'object') return null
    const dateKey = (meta as Record<string, unknown>)['dateKey']
    if (typeof dateKey !== 'string' || !dateKey) return null
    if (!Array.isArray(o['suggestions'])) return null
    const suggestions = o['suggestions'].filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    if (suggestions.length === 0) return null
    return raw as CachedSuggestions
  } catch {
    return null
  }
}

/** Persist the cache to the sidecar (best-effort). */
function writeCache(data: CachedSuggestions): void {
  // 丢一次写只会让下次启动多生成一遍,无所谓 —— writeJsonAtomic 自己吞异常。
  writeJsonAtomic(cachePath(), data, false)
}

/** Local YYYY-MM-DD (main clock) — the daily gate key. */
function todayKey(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/**
 * Build the zh-CN generation prompt, injecting the authoritative date + live context.
 *
 * 用户是这台机器的主人(工程师),要的是他今天真会开一段对话去办的事 —— 不是应景、俏皮的
 * 小网页点子。
 *
 * ⚠️ **天气与城市刻意不再进提示词**(`gatherContext` 仍然取 —— 新标签页那行天气要用它,
 * 见 suggestions-context.ts)。理由:天气推不出有意义的开发点子,硬要模型"结合天气"只会
 * 逼出「做个天气看板」这种一天一遍的废话。**星期**留着,而且是唯一真有节奏的一维
 * (周一复盘/周报、周五收尾封版);节假日也留 —— 它连着的是封版与值班,不是节气祝福。
 */
function buildPrompt(ctx: SuggestionContext, avoid: string[] = []): string {
  const lines: string[] = []
  lines.push(`今天是 ${ctx.dateLabel}，${ctx.weekdayLabel}。`)
  lines.push('')
  lines.push('你在为一个叫 Selena 的本地 AI 工作台生成「今日灵感」示例。它的用户只有一个人：这台机器的主人，一名工程师（后端 / SRE 方向）。')
  lines.push('这些示例会显示在新对话的空白页上，他点一下就把那句话填进输入框、交给 AI 去办。')
  lines.push('请给出「恰好 3 条」他今天真的可能开一段对话去办的事，覆盖不同类型，例如：')
  lines.push('写代码或补测试 / 排查一个线上或本机的问题 / 写个一次性脚本自动化掉某件重复的事 / 收尾整理（文档、笔记、周报、清理）。')
  lines.push(`可以结合**星期**带来的节奏（${ctx.weekdayLabel}：周一多是复盘与周报，周中是推进，周五偏收尾与别在这天发布），`)
  lines.push('以及这一天在中国是否临近节假日（临近长假通常意味着封版、值班安排、把手头的事收干净）——由你根据上面的准确日期判断，不确定就不要提。')
  lines.push('要求：每条不超过 14 个汉字；口语化、具体、当天可做；不要雷同；用中文。')
  lines.push('不要提具体的项目名、文件名或技术栈（你并不知道他在做什么），用「这个仓库」「这段脚本」这类指代即可。')
  lines.push('不要生成玩具网页（抽奖转盘、心情日记、生日倒数这类），也不要建议做天气看板。')
  if (avoid.length > 0) {
    lines.push(`用户想「换一批」，所以请给出和下面这些明显不同的新点子，不要重复它们：${avoid.map((s) => `「${s}」`).join('、')}。`)
  }
  lines.push('只输出严格 JSON，形如：{"suggestions":["...","...","..."]}，不要任何解释、markdown 或代码围栏。')
  return lines.join('\n')
}

/** Parse the model output into exactly 3 non-empty chips, or throw (→ fallback). */
function parseSuggestions(raw: string): string[] {
  let text = raw.trim()
  // Strip a ```json / ``` fence if the model added one despite instructions.
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) text = fence[1].trim()
  // Grab the first {...} block (greedy to the last brace) so trailing prose is ignored.
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first === -1 || last <= first) throw new Error('no json object')
  const obj = JSON.parse(text.slice(first, last + 1)) as unknown
  if (!obj || typeof obj !== 'object') throw new Error('not an object')
  const arr = (obj as Record<string, unknown>)['suggestions']
  if (!Array.isArray(arr)) throw new Error('no suggestions array')
  const out = arr
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => (s.length > MAX_CHIP_LEN ? s.slice(0, MAX_CHIP_LEN) : s))
  if (out.length < 3) throw new Error('need 3 suggestions')
  return out.slice(0, 3)
}

/** One-shot, tool-less generation reusing Claude Code auth. Throws on any failure. */
async function generateSuggestions(ctx: SuggestionContext, avoid: string[] = []): Promise<string[]> {
  // 网关账号 + 这个槽位没配模型 ⇒ 提前抛清楚的话,别让网关的 400 混进调用方的 fail-open 日志里。
  const warn = modelUnconfiguredWarning('suggestions', { slot: 'suggestions' })
  if (warn) throw new Error(warn)

  const answer = await askOnce('suggestions', buildPrompt(ctx, avoid), {
    timeoutMs: GEN_TIMEOUT_MS,
    maxTurns: 1,
    allowedTools: [],
    accept: hasJsonObject
  })

  const parsed = parseSuggestions(answer)
  // Defensive: if the model repeated something we asked it to avoid, drop the dupes;
  // only fail over to the fallback pool if that leaves us short of 3.
  if (avoid.length > 0) {
    const avoidSet = new Set(avoid)
    const fresh = parsed.filter((s) => !avoidSet.has(s))
    if (fresh.length >= 3) return fresh.slice(0, 3)
    throw new Error('generation repeated avoided items')
  }
  return parsed
}

// Serialize concurrent callers (parallel mounts / windows) onto one in-flight generation.
let inFlight: Promise<DailySuggestions> | null = null

/** Build + cache today's suggestions. Owns the daily gate; never throws. */
async function buildToday(avoid: string[] = []): Promise<DailySuggestions> {
  const ctx = await gatherContext()
  const meta = {
    dateKey: ctx.dateKey,
    weekdayLabel: ctx.weekdayLabel,
    ...(ctx.city ? { city: ctx.city } : {}),
    ...(ctx.weather ? { weather: ctx.weather } : {})
  }
  let suggestions: string[]
  try {
    suggestions = await generateSuggestions(ctx, avoid)
  } catch {
    suggestions = fallbackFor(ctx.dateKey, avoid)
  }
  const result: CachedSuggestions = {
    suggestions,
    meta,
    weatherSrc: desiredWeatherSrc(),
    weatherAt: Date.now()
  }
  writeCache(result)
  return result
}

/**
 * Refresh today's cached weather/location meta (WITHOUT regenerating the chips) when it's
 * stale, then rewrite the cache. "Stale" means any of: the desired weather source changed
 * since these chips were cached (the user pinned/changed/cleared the city in settings); the
 * meta still has no weather (an earlier fetch failed — offline / blocked — and may now
 * succeed); or the reading is older than WEATHER_TTL_MS (so it doesn't stay frozen at the
 * morning's value all day). Cheap, gated by the privacy toggle inside gatherContext (for
 * the auto path), and never throws. Skipping when NOT stale keeps cache-hits network-free.
 */
async function enrichMeta(cached: CachedSuggestions): Promise<CachedSuggestions> {
  const src = desiredWeatherSrc()
  const hasWeather = Boolean(cached.meta.city || cached.meta.weather)
  const age = typeof cached.weatherAt === 'number' ? Date.now() - cached.weatherAt : Infinity
  const stale = cached.weatherSrc !== src || !hasWeather || age > WEATHER_TTL_MS
  if (!stale) return cached
  try {
    const ctx = await gatherContext() // pinned city or (toggle-gated) IP auto-detect
    // Record the (possibly-empty) result under the current source + fetch time. A success
    // marks the source-change consumed and resets the TTL so later cache-hits skip the
    // network; an empty result (offline / blocked) leaves hasWeather false → retries next.
    const meta = {
      dateKey: cached.meta.dateKey,
      weekdayLabel: ctx.weekdayLabel || cached.meta.weekdayLabel,
      ...(ctx.city ? { city: ctx.city } : {}),
      ...(ctx.weather ? { weather: ctx.weather } : {})
    }
    const enriched: CachedSuggestions = { ...cached, meta, weatherSrc: src, weatherAt: Date.now() }
    writeCache(enriched)
    return enriched
  } catch {
    return cached
  }
}

/**
 * Today's suggestions — cached per local day in the store. Returns the cached set
 * unchanged for the rest of the day; regenerates only on day-rollover or `refresh`.
 * Never throws (falls back to a curated pool inside buildToday).
 */
export async function getDailySuggestions(opts?: { refresh?: boolean; avoid?: string[] }): Promise<DailySuggestions> {
  const refresh = opts?.refresh === true
  const avoid = Array.isArray(opts?.avoid) ? opts.avoid : []

  if (!refresh) {
    const cached = readCache()
    if (cached && cached.meta.dateKey === todayKey() && cached.suggestions.length > 0) {
      return enrichMeta(cached)
    }
    // Coalesce concurrent first-load callers onto one generation.
    if (inFlight) return inFlight
  }

  // Refresh always generates fresh (no coalescing) so each 换一批 click gets a new set.
  const p = buildToday(refresh ? avoid : []).finally(() => {
    if (inFlight === p) inFlight = null
  })
  inFlight = p
  return p
}
