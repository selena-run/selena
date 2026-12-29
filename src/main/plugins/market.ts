// 插件市场的主进程一侧:取索引、下包、核 sha256。**不碰 electron**(路径、fetch 都注入),单测直接跑。
// 下好的包交给 install.ts 那条现成的线(stage → previewOf → 同意卡 → commit),这里不另起一套安装。
//
// 联网只在两种时候发生,都是用户点出来的:
//   ① 打开「设置 → 插件管理」那一页 / 点「刷新」:GET 每个启用的源的索引(源之间并发,互不连累);
//   ② 点某个插件的「安装 / 升级」:GET 那一个包。
// 没有后台轮询、不带任何凭据、不上传任何东西。
//
// ⚠️ 渲染层**只送插件 id**,不送 URL:下哪个地址由主进程按自己缓存的索引定。要是让渲染层传 URL,
//    这条 IPC 就成了「替任何页面下任意地址的文件」。

import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { explainNetError } from '../lsp/download'
import {
  isAllowedMarketUrl,
  MARKET_INDEX_MAX_BYTES,
  MARKET_PACKAGE_MAX_BYTES,
  parseMarketIndex,
  pickMarketVersion,
  normalizeMarketSettings,
  validateMarketSources,
  type MarketEntryView,
  type MarketIndex,
  type MarketPlugin,
  type MarketSettings,
  type MarketSourceView,
  type MarketVersion,
  type MarketView
} from '../../shared/plugin-market'

const INDEX_TIMEOUT_MS = 15_000
const PACKAGE_TIMEOUT_MS = 5 * 60_000
/** 打开插件管理页时,索引在这么久之内取过就不重取(点「刷新」不受它限)。 */
const INDEX_FRESH_MS = 10 * 60_000

export interface MarketDeps {
  apiVersion: string
  platform: string
  /** 读 / 写市场自己的设置(`userData/plugin-market.json`)。读回来的是盘上原样,这里规整 / 迁移。 */
  load: () => unknown
  save: (s: MarketSettings) => void
  /** 下载的包落到哪个目录(install.ts 的暂存区;启动时整个清掉)。 */
  downloadDir: () => string
  writeFile: (path: string, data: Buffer) => void
  fetchImpl?: typeof fetch
  now?: () => number
  /**
   * 默认源:安装包发行配置给的(distribution.ts 的 `marketSources`;没有发行配置就是空的)。
   * 总在源列表里,只能停用不能删。
   */
  defaultUrls: readonly string[]
}

export type MarketDownload =
  | { ok: true; file: string; plugin: MarketPlugin; version: MarketVersion; source: string; movedFrom?: string }
  | { ok: false; message: string; detail?: string }

export interface Market {
  settings(): MarketSettings
  /** 整张源列表换掉(增 / 改 / 停用 / 删 / 调顺序都走这一个)。 */
  setSources(list: unknown): { ok: true } | { ok: false; message: string }
  /** 插件管理页要的东西。`refresh` = 不管缓存新不新都重取。 */
  view(refresh: boolean): Promise<MarketView>
  /** 按缓存的索引下一个插件的包,核 sha256。不装。 */
  download(id: string): Promise<MarketDownload>
  /** 从市场装好了:记下装它的源(`null` = 换成了别处来的包,忘掉)。 */
  noteOrigin(id: string, url: string | null): void
}

/** GET 一个地址,边收边数,超过 `max` 字节立刻掐断。最终地址(跟过重定向之后)也得过 `isAllowedMarketUrl`。 */
async function getCapped(f: typeof fetch, url: string, max: number, timeoutMs: number): Promise<{ ok: true; body: Buffer } | { ok: false; message: string }> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await f(url, { redirect: 'follow', signal: ac.signal, headers: { accept: 'application/json, application/octet-stream;q=0.9, */*;q=0.1' } })
    if (res.url && !isAllowedMarketUrl(res.url)) return { ok: false, message: `重定向到了不认的地址(只认 https):${res.url}` }
    if (!res.ok) return { ok: false, message: `HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''} ← ${url}` }
    const len = Number(res.headers.get('content-length') ?? 0)
    if (len > max) return { ok: false, message: `对面说有 ${Math.round(len / 1024)}KB,超过上限 ${Math.round(max / 1024)}KB` }
    if (!res.body) return { ok: false, message: `${url} 没有回包体` }
    const chunks: Buffer[] = []
    let got = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      got += value.byteLength
      if (got > max) {
        ac.abort()
        return { ok: false, message: `收到的超过上限 ${Math.round(max / 1024)}KB,掐断了` }
      }
      chunks.push(Buffer.from(value))
    }
    return { ok: true, body: Buffer.concat(chunks) }
  } catch (e) {
    if (ac.signal.aborted) return { ok: false, message: `${Math.round(timeoutMs / 1000)} 秒没取完,超时了` }
    return { ok: false, message: explainNetError(e) }
  } finally {
    clearTimeout(timer)
  }
}

type Cached = { at: number; index: MarketIndex; skipped: string[] }

export function createMarket(deps: MarketDeps): Market {
  const f = deps.fetchImpl ?? fetch
  const now = deps.now ?? Date.now
  const defaults = deps.defaultUrls
  // 三张表都按源地址记:源之间互不连累,改了源之后旧那趟还没回来也不会让新地址白等它一趟。
  const cache = new Map<string, Cached>()
  const errors = new Map<string, string>()
  const inflight = new Map<string, Promise<void>>()

  const settings = (): MarketSettings => normalizeMarketSettings(deps.load(), defaults)

  const fetchIndex = async (u: string): Promise<void> => {
    const r = await getCapped(f, u, MARKET_INDEX_MAX_BYTES, INDEX_TIMEOUT_MS)
    if (!r.ok) {
      errors.set(u, r.message)
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(r.body.toString('utf8'))
    } catch {
      errors.set(u, '索引不是合法的 JSON')
      return
    }
    const p = parseMarketIndex(raw, u, deps.apiVersion)
    if (!p.ok) {
      errors.set(u, p.message)
      return
    }
    // 在路上的时候这个源被删了:回来的列表不要了(不然以后再加回来会把它当成新鲜的)。
    if (!settings().sources.some((x) => x.url === u)) return
    cache.set(u, { at: now(), index: p.index, skipped: p.skipped })
    errors.delete(u)
  }

  const ensure = (u: string): Promise<void> => {
    // 同时来几次(页面挂载 + 手快点了刷新)只发一趟。
    let p = inflight.get(u)
    if (!p) {
      p = fetchIndex(u).finally(() => inflight.delete(u))
      inflight.set(u, p)
    }
    return p
  }

  /**
   * 各个启用的源合并成「每个 id 用哪一条」。顺序 = 优先级;装过的插件优先用装它的那个源
   * (防后加的源发个更高的版本号,把别人的插件「升级」成自己的包)。只读缓存,不联网。
   */
  const resolve = (s: MarketSettings): Map<string, { plugin: MarketPlugin; source: string; alsoIn: string[]; movedFrom?: string }> => {
    const live = s.sources.filter((x) => x.enabled && cache.has(x.url)).map((x) => x.url)
    const has = new Map<string, string[]>()
    for (const u of live) for (const p of cache.get(u)?.index.plugins ?? []) has.set(p.id, [...(has.get(p.id) ?? []), u])
    const out = new Map<string, { plugin: MarketPlugin; source: string; alsoIn: string[]; movedFrom?: string }>()
    for (const [id, urls] of has) {
      const pinned = s.origin[id]
      const first = urls[0]
      if (!first) continue
      const src = pinned && urls.includes(pinned) ? pinned : first
      const plugin = cache.get(src)?.index.plugins.find((p) => p.id === id)
      if (!plugin) continue
      out.set(id, { plugin, source: src, alsoIn: urls.filter((u) => u !== src), ...(pinned && pinned !== src ? { movedFrom: pinned } : {}) })
    }
    return out
  }

  const view = async (refresh: boolean): Promise<MarketView> => {
    const s = settings()
    const on = s.sources.filter((x) => x.enabled)
    await Promise.all(
      on.map((x) => {
        const c = cache.get(x.url)
        return refresh || !c || now() - c.at >= INDEX_FRESH_MS ? ensure(x.url) : undefined
      })
    )
    const sources: MarketSourceView[] = s.sources.map((x) => {
      const c = cache.get(x.url)
      const err = x.enabled ? errors.get(x.url) : undefined
      return {
        url: x.url,
        enabled: x.enabled,
        builtin: defaults.includes(x.url),
        ...(c?.index.name ? { name: c.index.name } : {}),
        fetchedAt: c?.at ?? null,
        count: c?.index.plugins.length ?? 0,
        skipped: c?.skipped ?? [],
        ...(err ? { error: err } : {})
      }
    })
    const entries: MarketEntryView[] = [...resolve(s).values()].map(({ plugin: p, source, alsoIn, movedFrom }) => {
      const k = pickMarketVersion(p, deps.apiVersion, deps.platform)
      return {
        id: p.id,
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        ...(p.category ? { category: p.category } : {}),
        ...(p.features ? { features: p.features } : {}),
        ...(p.setup ? { setup: p.setup } : {}),
        ...(p.author ? { author: p.author } : {}),
        ...(p.homepage ? { homepage: p.homepage } : {}),
        pick: k.ok ? k.v : null,
        latest: k.ok ? (p.versions[0] ?? k.v) : k.latest,
        ...(k.ok ? (k.latestProblem ? { latestProblem: k.latestProblem } : {}) : { incompatible: k.reason }),
        source,
        alsoIn,
        ...(movedFrom ? { movedFrom } : {})
      }
    })
    return { sources, entries, origin: { ...s.origin } }
  }

  const download = async (id: string): Promise<MarketDownload> => {
    const hit = resolve(settings()).get(id)
    if (!hit) return { ok: false, message: '市场列表里没有这个插件了,刷新一下再试' }
    const p = hit.plugin
    const k = pickMarketVersion(p, deps.apiVersion, deps.platform)
    if (!k.ok) return { ok: false, message: `${p.name} 装不了:${k.reason}` }
    const v = k.v
    const r = await getCapped(f, v.url, MARKET_PACKAGE_MAX_BYTES, PACKAGE_TIMEOUT_MS)
    if (!r.ok) return { ok: false, message: `下载 ${p.name} ${v.version} 失败:${r.message}` }
    // ⚠️ 硬失败,不是警告:对不上的字节一个都不落盘,更不往 stage 里送。
    const got = createHash('sha256').update(r.body).digest('hex')
    if (got !== v.sha256)
      return {
        ok: false,
        message: `${p.name} ${v.version} 的包和市场上登记的不一致(sha256 对不上),没装`,
        detail: `市场登记:${v.sha256}\n实际下到:${got}\n地址:${v.url}\n源:${hit.source}`
      }
    const file = join(deps.downloadDir(), `market-${randomBytes(6).toString('hex')}.tgz`)
    try {
      deps.writeFile(file, r.body)
    } catch (e) {
      return { ok: false, message: `${p.name} 下好了但存不下来:${e instanceof Error ? e.message : String(e)}` }
    }
    return { ok: true, file, plugin: p, version: v, source: hit.source, ...(hit.movedFrom ? { movedFrom: hit.movedFrom } : {}) }
  }

  return {
    settings,
    setSources: (raw) => {
      const v = validateMarketSources(raw, defaults)
      if (!v.ok) return v
      const s = settings()
      deps.save({ sources: v.sources, origin: s.origin })
      // 删掉的源连缓存一起扔;留着的源缓存照用(改顺序 / 停用不该触发重取)。
      for (const u of [...cache.keys()]) if (!v.sources.some((x) => x.url === u)) cache.delete(u)
      for (const u of [...errors.keys()]) if (!v.sources.some((x) => x.url === u)) errors.delete(u)
      return { ok: true }
    },
    view,
    download,
    noteOrigin: (id, url) => {
      const s = settings()
      if ((s.origin[id] ?? null) === url) return
      const origin = { ...s.origin }
      if (url) origin[id] = url
      else delete origin[id]
      deps.save({ sources: s.sources, origin })
    }
  }
}
