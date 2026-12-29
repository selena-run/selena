// 插件市场:源上那份索引(index.json)的契约 + 校验 + 挑版本。纯函数,主进程和单测共用。
//
// 协议原文在 设计文档(服务端照那份做)。这里是它的**唯一实现**:
// 改字段 = 两边一起改,文档里的「版本历史」记一笔。
//
// 信任模型(第一版,他 12-20 定的):只有 sha256 —— 索引里钉每个包的 sha256,下下来对不上整个失败。
// 没有签名:索引本身被换掉(源被黑 / 中间人)这一版防不住,只靠 HTTPS。签名留到下一版(文档 §5)。

import {
  externalSchemeProblem,
  isPluginId,
  isPluginVersion,
  parseAbout,
  pickEgress,
  PLUGIN_API_VERSION,
  PLUGIN_CAPABILITIES,
  PLUGIN_PLATFORMS,
  compareVersions,
  engineProblem,
  satisfiesRange
} from './plugins'
import type { PluginAbout, PluginCapability, PluginEgress, PluginExternalScheme, PluginPlatform } from './plugins'

/** 协议版本。索引里的 `schema` 大于它 = 这个 Selena 太旧,整份不认(说清楚让他升级)。 */
export const MARKET_SCHEMA = 1

/** 索引体积上限:超过就当源出了问题,不往下解析。 */
export const MARKET_INDEX_MAX_BYTES = 5 * 1024 * 1024
/** 单个插件包的上限(下载时边下边数,超过立刻掐断)。 */
export const MARKET_PACKAGE_MAX_BYTES = 50 * 1024 * 1024

export interface MarketVersion {
  version: string
  engines: { selena: string }
  platforms?: PluginPlatform[]
  requires?: string[]
  /** 给市场页展示用;装的时候以包里的清单为准,两边对不上整个失败。 */
  capabilities: PluginCapability[]
  egress: PluginEgress[]
  /** 包里清单的 `externalSchemes` 原样抄来;没有就不挂。协议名集合必须和包里的相同(manifestMismatch)。 */
  externalSchemes?: PluginExternalScheme[]
  /** 这一版要更新的 Selena,而且写了这个 Selena 认不出的内容(每条是给人看的名字)—— 上面几项因此不全。能装的版本不会有。 */
  unread?: string[]
  /** 包的绝对地址(索引里可以写相对地址,解析时按索引的 URL 补全)。 */
  url: string
  /** 小写 64 位十六进制。 */
  sha256: string
  size?: number
  publishedAt?: string
}

export interface MarketPlugin extends PluginAbout {
  id: string
  name: string
  description?: string
  author?: string
  homepage?: string
  /** 新的在前(解析时排好)。 */
  versions: MarketVersion[]
}

export interface MarketIndex {
  schema: number
  name?: string
  plugins: MarketPlugin[]
}

export type MarketParse = { ok: true; index: MarketIndex; skipped: string[] } | { ok: false; message: string }

const SHA_RE = /^[0-9a-f]{64}$/i

/** 地址能不能拿来下:https;本机回环(探针 / 自己起服务调试)允许 http。 */
export function isAllowedMarketUrl(u: string): boolean {
  let x: URL
  try {
    x = new URL(u)
  } catch {
    return false
  }
  if (x.username || x.password) return false
  if (x.protocol === 'https:') return true
  return x.protocol === 'http:' && (x.hostname === '127.0.0.1' || x.hostname === 'localhost' || x.hostname === '[::1]')
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

/** 逐条挑出认得的;`name` 给认不出的那条起个给人看的名字。整个不是数组 = 一条认不出的。 */
function sift(raw: unknown, ok: (x: unknown) => boolean, name: (x: unknown) => string): { good: unknown[]; bad: string[] } {
  if (!Array.isArray(raw)) return { good: [], bad: [name(undefined)] }
  return { good: raw.filter(ok), bad: raw.filter((x) => !ok(x)).map(name) }
}
/** `能力 foo.bar`;没有名字可写时只写是哪一类。 */
const label = (what: string, x: unknown): string => (typeof x === 'string' && x.trim() ? `${what} ${x.trim().slice(0, 60)}` : what)
const field = (x: unknown, k: string): unknown => (x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined)

function parseVersion(raw: unknown, base: string, apiVersion: string): { ok: true; v: MarketVersion } | { ok: false; why: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, why: '不是对象' }
  const o = raw as Record<string, unknown>
  const version = str(o.version)
  if (!version || !isPluginVersion(version)) return { ok: false, why: `version 不对(${JSON.stringify(o.version)})` }
  const range = (o.engines as { selena?: unknown } | undefined)?.selena
  // 范围认不认得出交给 satisfiesRange:认不出 = 这台装不了,不算格式错(市场页会说「需要更新 Selena」)。
  if (typeof range !== 'string' || !range.trim()) return { ok: false, why: `${version}:缺 engines.selena` }
  const sha256 = str(o.sha256)
  if (!sha256 || !SHA_RE.test(sha256)) return { ok: false, why: `${version}:sha256 要是 64 位十六进制` }
  const rel = str(o.url)
  if (!rel) return { ok: false, why: `${version}:缺 url` }
  let url: string
  try {
    url = new URL(rel, base).toString()
  } catch {
    return { ok: false, why: `${version}:url 认不出` }
  }
  if (!isAllowedMarketUrl(url)) return { ok: false, why: `${version}:包地址只认 https(${url})` }
  // 要更新的 Selena 才能装的版本只拿来显示,认不出的多半是新东西:剔掉、记进 unread,这一版留着。
  // 整版丢掉的话市场页只能说「没有一个能用的版本」,说不出真正的原因(该更新 Selena 了)。
  const showOnly = !satisfiesRange(apiVersion, range)
  const platforms = o.platforms === undefined ? null : sift(o.platforms, (p) => (PLUGIN_PLATFORMS as readonly unknown[]).includes(p), (p) => label('平台', p))
  if (platforms?.bad.length && !showOnly) return { ok: false, why: `${version}:platforms 只认 ${PLUGIN_PLATFORMS.join(' / ')}` }
  const requires = o.requires === undefined ? null : sift(o.requires, (r) => typeof r === 'string' && isPluginId(r), (r) => label('依赖', r))
  if (requires?.bad.length && !showOnly) return { ok: false, why: `${version}:requires 要是插件 id 数组` }
  const caps = sift(o.capabilities ?? [], (c) => (PLUGIN_CAPABILITIES as readonly unknown[]).includes(c), (c) => label('能力', c))
  if (caps.bad.length && !showOnly) return { ok: false, why: `${version}:capabilities 里有认不出的能力` }
  const eg = sift(o.egress ?? [], (e) => ['host', 'when', 'why'].every((k) => str(field(e, k))), (e) => label('联网出口', field(e, 'host')))
  if (eg.bad.length && !showOnly) return { ok: false, why: `${version}:egress 每条要有 host / when / why` }
  // 可选(schema 仍是 1:旧客户端不认这个字段也能照常装)。规则和清单同一条,不合规只跳过这个版本。
  const xs = sift(o.externalSchemes ?? [], (e) => !!str(field(e, 'why')) && typeof field(e, 'scheme') === 'string', (e) => label('外部协议', field(e, 'scheme')))
  if (xs.bad.length && !showOnly) return { ok: false, why: `${version}:externalSchemes 每条要有 scheme / why` }
  let schemes = (xs.good as PluginExternalScheme[]).map(({ scheme, why }) => ({ scheme, why }))
  const badSchemes = schemes.filter((s) => externalSchemeProblem(s.scheme))
  if (badSchemes.length && !showOnly) return { ok: false, why: `${version}:externalSchemes ${externalSchemeProblem(badSchemes[0].scheme)}` }
  schemes = schemes.filter((s) => !badSchemes.includes(s))
  if (new Set(schemes.map((s) => s.scheme)).size !== schemes.length) {
    if (!showOnly) return { ok: false, why: `${version}:externalSchemes 里有重复的协议` }
    schemes = schemes.filter((s, i) => schemes.findIndex((x) => x.scheme === s.scheme) === i)
  }
  const unread = [
    ...new Set([...(platforms?.bad ?? []), ...(requires?.bad ?? []), ...caps.bad, ...eg.bad, ...xs.bad, ...badSchemes.map((s) => label('外部协议', s.scheme))])
  ]
  const size = typeof o.size === 'number' && Number.isFinite(o.size) && o.size > 0 ? o.size : undefined
  return {
    ok: true,
    v: {
      version,
      engines: { selena: range },
      ...(platforms && (platforms.good.length || !platforms.bad.length) ? { platforms: platforms.good as PluginPlatform[] } : {}),
      ...(requires ? { requires: requires.good as string[] } : {}),
      capabilities: [...new Set(caps.good as PluginCapability[])],
      egress: pickEgress(eg.good as PluginEgress[]),
      ...(schemes.length ? { externalSchemes: schemes } : {}),
      ...(unread.length ? { unread } : {}),
      url,
      sha256: sha256.toLowerCase(),
      ...(size ? { size } : {}),
      ...(str(o.publishedAt) ? { publishedAt: o.publishedAt as string } : {})
    }
  }
}

/**
 * 解析一份已经 JSON.parse 过的索引。`base` = 索引自己的 URL(相对包地址按它补全)。
 *
 * **宽进**:单个插件 / 单个版本格式不对只跳过它(记进 `skipped` 让市场页说一句),不连累整份 ——
 * 源上一条写错不该让整个市场打不开。要更新的 Selena 才能装的版本再宽一层:认不出的内容剔掉,版本留着(见 parseVersion)。**整份不认**只有两种:不是对象 / schema 比这个 Selena 新。
 */
export function parseMarketIndex(raw: unknown, base: string, apiVersion: string = PLUGIN_API_VERSION): MarketParse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: '索引不是一个 JSON 对象' }
  const o = raw as Record<string, unknown>
  const schema = o.schema
  if (typeof schema !== 'number' || !Number.isInteger(schema) || schema < 1) return { ok: false, message: '索引缺 schema(协议版本号)' }
  if (schema > MARKET_SCHEMA) return { ok: false, message: `插件源用的是第 ${schema} 版协议,这个 Selena 只认到第 ${MARKET_SCHEMA} 版,先升级 Selena` }
  if (!Array.isArray(o.plugins)) return { ok: false, message: '索引缺 plugins 数组' }
  const skipped: string[] = []
  const seen = new Set<string>()
  const plugins: MarketPlugin[] = []
  for (const p of o.plugins as unknown[]) {
    const r = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>
    const id = str(r.id)
    if (!id || !isPluginId(id)) {
      skipped.push(`id 不对:${JSON.stringify(r.id)}`)
      continue
    }
    if (seen.has(id)) {
      skipped.push(`${id}:重复出现,只认第一条`)
      continue
    }
    const name = str(r.name)
    if (!name) {
      skipped.push(`${id}:缺 name`)
      continue
    }
    const versions: MarketVersion[] = []
    for (const v of Array.isArray(r.versions) ? r.versions : []) {
      const x = parseVersion(v, base, apiVersion)
      if (x.ok) {
        if (!versions.some((y) => y.version === x.v.version)) versions.push(x.v)
      } else skipped.push(`${id} ${x.why}`)
    }
    if (!versions.length) {
      skipped.push(`${id}:没有一个能用的版本`)
      continue
    }
    seen.add(id)
    versions.sort((a, b) => compareVersions(b.version, a.version))
    const homepage = str(r.homepage)
    plugins.push({
      id,
      name,
      ...(str(r.description) ? { description: r.description as string } : {}),
      // 可选(schema 仍是 1:旧客户端忽略)。写错的当没写。
      ...parseAbout(r),
      ...(str(r.author) ? { author: r.author as string } : {}),
      // 主页只认 https —— 市场页会把它做成可点的链接。
      ...(homepage && /^https:\/\//i.test(homepage) ? { homepage } : {}),
      versions
    })
  }
  return { ok: true, index: { schema, ...(str(o.name) ? { name: o.name as string } : {}), plugins }, skipped }
}

/**
 * 给这台机器挑一个版本:满足插件 API 版本、平台对得上的里面**最新**的那个。`latestProblem` = 源上还有更新的,但这台用不了。
 * 一个都没有 → 回最新那个 + 原因(市场页照写,不给装按钮)。
 */
export function pickMarketVersion(
  p: MarketPlugin,
  apiVersion: string,
  platform: string
): { ok: true; v: MarketVersion; latestProblem?: string } | { ok: false; latest: MarketVersion; reason: string } {
  const problem = (v: MarketVersion): string | null =>
    engineProblem(v.engines.selena, apiVersion) ?? (v.platforms && !(v.platforms as string[]).includes(platform) ? `只支持 ${v.platforms.join(' / ')}` : null)
  // 解析时保证了至少一个版本;手搓的空 versions 也别炸。
  const latest = p.versions[0]
  if (!latest) throw new Error(`${p.id}:没有版本`)
  const reason = problem(latest)
  if (!reason) return { ok: true, v: latest }
  const v = p.versions.find((x) => !problem(x))
  return v ? { ok: true, v, latestProblem: reason } : { ok: false, latest, reason }
}

/**
 * 包里的清单和索引上写的是不是同一个东西。不一致 = 整个失败 —— 不然索引上写得很干净,
 * 包里装的是另一套能力 / 出口,而市场页给人看的是索引那份。
 * 同意卡以包里的清单为准(它才是真要跑的),这一道只防「两份说法不一样」。
 */
export function manifestMismatch(
  m: { id: string; version: string; capabilities: readonly string[]; egress: readonly PluginEgress[]; externalSchemes?: readonly PluginExternalScheme[] },
  pluginId: string,
  v: MarketVersion
): string | null {
  if (m.id !== pluginId) return `包里的插件 id 是 ${m.id},市场上写的是 ${pluginId}`
  if (m.version !== v.version) return `包里的版本是 ${m.version},市场上写的是 ${v.version}`
  const set = (xs: readonly string[]): string => [...new Set(xs)].sort().join(',')
  if (set(m.capabilities) !== set(v.capabilities)) return `包里声明的能力(${set(m.capabilities) || '无'})和市场上写的(${set(v.capabilities) || '无'})不一样`
  if (set(m.egress.map((e) => e.host)) !== set(v.egress.map((e) => e.host)))
    return `包里声明的联网出口(${set(m.egress.map((e) => e.host)) || '无'})和市场上写的(${set(v.egress.map((e) => e.host)) || '无'})不一样`
  // 没写 = 空集:索引漏抄了包里的协议,市场页上就会少一行「能交给系统的协议」,同样算两份说法不一样。
  const ms = set((m.externalSchemes ?? []).map((s) => s.scheme))
  const vs = set((v.externalSchemes ?? []).map((s) => s.scheme))
  if (ms !== vs) return `包里声明的外部协议(${ms || '无'})和市场上写的(${vs || '无'})不一样`
  return null
}

// ── 插件源(可以配好几个,像 JetBrains 的「管理插件仓库」) ─────────────────────────

/** 最多配几个源。 */
export const MARKET_MAX_SOURCES = 20

export interface MarketSource {
  url: string
  enabled: boolean
}

/** `userData/plugin-market.json` 的形状(v2)。v1 是 `{ url }`,读的时候迁过来。 */
export interface MarketSettings {
  /** 顺序 = 优先级:同一个插件 id 几个源都有时,排在前面的说了算。 */
  sources: MarketSource[]
  /** 从市场装的插件 → 装它的那个源。以后只从这个源升级(它用不了才按顺序找别的源,同意卡上点名)。 */
  origin: Record<string, string>
}

/**
 * 读盘上的设置,认 v1(`{ url }`)和 v2;坏掉的条目直接丢。`defaults`(安装包发行配置里的默认源,见
 * main/plugins/distribution.ts)保证都在列表里,缺的按给定顺序补到最前面
 * (默认源不让删,删了下次启动又会冒出来 —— 不如说清楚不能删)。
 */
export function normalizeMarketSettings(raw: unknown, defaults: readonly string[]): MarketSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const sources: MarketSource[] = []
  const push = (url: unknown, enabled: unknown): void => {
    if (typeof url !== 'string') return
    const u = url.trim()
    if (!u || !isAllowedMarketUrl(u) || sources.some((s) => s.url === u) || sources.length >= MARKET_MAX_SOURCES) return
    sources.push({ url: u, enabled: enabled !== false })
  }
  if (Array.isArray(o.sources)) {
    for (const x of o.sources) if (x && typeof x === 'object') push((x as Record<string, unknown>).url, (x as Record<string, unknown>).enabled)
  } else push(o.url, true)
  const missing = defaults.filter((d, i) => d && defaults.indexOf(d) === i && !sources.some((s) => s.url === d))
  sources.unshift(...missing.map((url) => ({ url, enabled: true })))
  if (sources.length > MARKET_MAX_SOURCES) sources.length = MARKET_MAX_SOURCES
  const origin: Record<string, string> = {}
  if (o.origin && typeof o.origin === 'object')
    for (const [k, v] of Object.entries(o.origin as Record<string, unknown>)) if (isPluginId(k) && typeof v === 'string' && v) origin[k] = v
  return { sources, origin }
}

/** 设置页送来的整张源列表:能存就回规整好的,不能存回一句人话。 */
export function validateMarketSources(raw: unknown, defaults: readonly string[]): { ok: true; sources: MarketSource[] } | { ok: false; message: string } {
  if (!Array.isArray(raw)) return { ok: false, message: '参数不对' }
  if (raw.length > MARKET_MAX_SOURCES) return { ok: false, message: `插件源最多 ${MARKET_MAX_SOURCES} 个` }
  const out: MarketSource[] = []
  for (const x of raw) {
    const r = x && typeof x === 'object' ? (x as Record<string, unknown>) : null
    if (!r || typeof r.url !== 'string' || typeof r.enabled !== 'boolean') return { ok: false, message: '参数不对' }
    const u = r.url.trim()
    if (!u) return { ok: false, message: '地址不能是空的' }
    if (!isAllowedMarketUrl(u)) return { ok: false, message: `${u}:要是 https:// 开头的完整地址(本机调试可以用 http://127.0.0.1),不能带用户名密码` }
    if (out.some((s) => s.url === u)) return { ok: false, message: `${u} 已经在列表里了` }
    out.push({ url: u, enabled: r.enabled })
  }
  const gone = defaults.find((d) => d && !out.some((s) => s.url === d))
  if (gone) return { ok: false, message: `默认源不能删,只能停用(${gone})` }
  return { ok: true, sources: out }
}

// ── 给渲染层的视图 ────────────────────────────────────────────────────────────

export interface MarketEntryView extends PluginAbout {
  id: string
  name: string
  description?: string
  author?: string
  homepage?: string
  /** 这台机器能装的那个版本;没有就是 null,`incompatible` 写原因。 */
  pick: MarketVersion | null
  latest: MarketVersion
  incompatible?: string
  /** 有能装的,但 `latest` 比它新、这台用不了的原因。 */
  latestProblem?: string
  /** 这一条用的是哪个源(源地址)。 */
  source: string
  /** 别的启用中的源也发了同一个 id(按优先级没轮上)。 */
  alsoIn: string[]
  /** 装着的这个插件是从哪个源装的,而那个源这次用不了 —— 这一条来自别的源(同意卡上会点名)。 */
  movedFrom?: string
}

export interface MarketSourceView {
  url: string
  enabled: boolean
  /** 内置的默认源:只能停用,不能删。 */
  builtin: boolean
  /** 源自己 index.json 里的 `name`。 */
  name?: string
  /** 上次成功取到索引的时刻(ms);没取到过 = null。 */
  fetchedAt: number | null
  /** 这个源上有几个插件(格式对的)。 */
  count: number
  /** 源上格式不对、被跳过的条目(一条一句)。 */
  skipped: string[]
  /** 这一次没取到(断网 / 地址错 / 格式错)。有旧的照样用。 */
  error?: string
}

export interface MarketView {
  /** 全部源,按优先级(停用的也在,enabled = false)。空 = 一个都没配。 */
  sources: MarketSourceView[]
  /** 各个启用的源合并之后的条目:同 id 只留一条。 */
  entries: MarketEntryView[]
  /** 插件 id → 装它的那个源(源地址)。只有从市场装的插件有;源删了这条照留(详情页 / 删源确认要点名)。 */
  origin: Record<string, string>
}
