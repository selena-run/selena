// 今天的天气(结构化)—— 插件能力 `weather.read` 的核心那半边,也是欢迎页那句「晴 1°C」的来源。
//
// 网络和设置都从外面注入(suggestions-context.ts 接真的),这里只管两件事,所以不碰 electron、能单测:
//   · parseSojson:t.weather.sojson.com 的回包 → WeatherToday。字段是 2026-12-21 抓的真实回包核过的:
//       data.wendu "1.2" / data.shidu "28%" / data.quality "优"
//       data.forecast[i] = { ymd:'2026-12-21', type:'晴', high:'高温 4℃', low:'低温 -8℃', fx:'西风', fl:'1级', aqi:92 }
//       cityInfo.city "北京市"
//   · makeTodayWeather:按「钉的城市 / IP 定位 + 隐私开关」取今天天气,缓存 30 分钟(失败缓存 5 分钟)。
//     插件可能每 5 分钟问一次,数据源半小时才更新一次,没必要每次都打出去。
//     回包里带 15 天预报,今天起的那些一起交出去(同一份缓存,不多发请求)—— Kindle 断线后要靠它自己往后翻。

export interface WeatherDay {
  /** 本地日期 YYYY-MM-DD。 */
  date: string
  condition: string
  high: number | null
  low: number | null
}

export interface WeatherToday {
  city: string
  temp: number | null
  condition: string
  high: number | null
  low: number | null
  humidity: number | null
  wind: string
  aqi: number | null
  quality: string
  /** 今天起的逐日预报,按日期排;数据源没给 = 空。 */
  forecast: WeatherDay[]
}

export type WeatherTodayResult = { ok: true; weather: WeatherToday; fetchedAt: number } | { ok: false; reason: 'off' | 'unavailable' }

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** 「高温 4℃」「低温 -8℃」「28%」「1.2」→ 数;没有数字 = null。 */
function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const m = /-?\d+(?:\.\d+)?/.exec(v)
  return m ? Number(m[0]) : null
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** sojson 回包 → 今天的天气。`todayKey` 是本地日期 YYYY-MM-DD(挑 forecast 里今天那条,没有就退回第一条)。 */
export function parseSojson(json: unknown, todayKey: string): WeatherToday | null {
  const o = rec(json)
  if (o['status'] !== 200) return null
  const data = rec(o['data'])
  const city = text(rec(o['cityInfo'])['city']).replace(/市$/, '') // 北京市 → 北京;区 / 县不动
  const forecast = Array.isArray(data['forecast']) ? data['forecast'].map(rec) : []
  const today = forecast.find((f) => f['ymd'] === todayKey) ?? forecast[0] ?? {}
  const wendu = num(data['wendu'])
  const out: WeatherToday = {
    city,
    temp: wendu === null ? null : Math.round(wendu),
    condition: text(today['type']),
    high: num(today['high']),
    low: num(today['low']),
    humidity: num(data['shidu']),
    wind: [text(today['fx']), text(today['fl'])].filter(Boolean).join(' '),
    aqi: num(today['aqi']),
    quality: text(data['quality']),
    forecast: forecast
      .map((f): WeatherDay => ({ date: text(f['ymd']), condition: text(f['type']), high: num(f['high']), low: num(f['low']) }))
      .filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f.date) && f.date >= todayKey && f.condition)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  }
  if (!out.city && !out.condition && out.temp === null) return null
  return out
}

/** 欢迎页 / 每日灵感用的那一句:「晴 1°C」。温度取不到就只有天气现象。 */
export function weatherLabel(w: WeatherToday): string {
  return [w.condition, w.temp === null ? '' : `${w.temp}°C`].filter(Boolean).join(' ')
}

export const WEATHER_TTL_MS = 30 * 60_000
export const WEATHER_FAIL_TTL_MS = 5 * 60_000

export interface TodayWeatherDeps {
  /** Selena 的设置:钉的城市(中国天气网代码)、自动定位开关(缺省开)。 */
  prefs(): { pinned: { name: string; code: string } | null; allowAuto: boolean }
  /** IP → 中国天气网代码;失败 null。 */
  autoDetectCode(): Promise<string | null>
  /** 代码 → sojson 回包;失败 null。 */
  fetchByCode(code: string): Promise<unknown | null>
  now(): number
  /** 本地日期 YYYY-MM-DD。 */
  ymd(ms: number): string
}

/** 造一个带缓存的「今天天气」。缓存键带日期:过了零点今天的预报就换了一条。 */
export function makeTodayWeather(deps: TodayWeatherDeps): () => Promise<WeatherTodayResult> {
  let cache: { key: string; at: number; result: WeatherTodayResult } | null = null
  let inflight: { key: string; p: Promise<WeatherTodayResult> } | null = null

  async function load(pinned: { name: string; code: string } | null, day: string): Promise<WeatherTodayResult> {
    const code = pinned ? pinned.code : await deps.autoDetectCode()
    if (!code) return { ok: false, reason: 'unavailable' }
    const w = parseSojson(await deps.fetchByCode(code), day)
    if (!w) return { ok: false, reason: 'unavailable' }
    // 钉的城市以用户起的名字为准(同 gatherContext 原来的口径)。
    return { ok: true, weather: pinned?.name ? { ...w, city: pinned.name } : w, fetchedAt: deps.now() }
  }

  return async () => {
    const { pinned, allowAuto } = deps.prefs()
    // 钉了城市是用户明确给的输入,不受定位开关管;没钉又关了定位 = 用户不让取,不是取不到。
    if (!pinned && !allowAuto) return { ok: false, reason: 'off' }
    const t = deps.now()
    const day = deps.ymd(t)
    const key = `${pinned ? `pin:${pinned.code}:${pinned.name}` : 'auto'}@${day}`
    if (cache && cache.key === key && t - cache.at < (cache.result.ok ? WEATHER_TTL_MS : WEATHER_FAIL_TTL_MS)) return cache.result
    if (inflight && inflight.key === key) return inflight.p
    const p = load(pinned, day)
      .catch((): WeatherTodayResult => ({ ok: false, reason: 'unavailable' }))
      .then((result) => {
        cache = { key, at: t, result }
        return result
      })
      .finally(() => {
        if (inflight?.p === p) inflight = null
      })
    inflight = { key, p }
    return p
  }
}
