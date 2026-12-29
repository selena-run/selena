// ─────────────────────────────────────────────────────────────────────────────
// Daily-suggestions + today's-weather CONTEXT gathering — MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// Builds the ground-truth context injected into the suggestion generator (see
// suggestions.ts) AND the weather line shown on the welcome / new-tab screen: the
// authoritative local date + weekday (the model has no clock), plus — when allowed —
// the user's city and live weather.
//
// WHY CHINESE ENDPOINTS: the app's users are in mainland China, often behind a VPN.
// Western geo/weather APIs (ipapi.co, open-meteo, …) are unreliable there — some are
// Cloudflare-challenged, some are simply slow/blocked. Chinese sites, by contrast,
// route DIRECT (a typical split-tunnel VPN excludes domestic traffic), so they both
// work AND report the user's REAL location instead of the VPN's exit. We therefore use:
//   • wgeo.weather.com.cn/ip  — IP → 中国天气网 weather code (direct-routed, VPN-immune-ish)
//   • whois.pconline.com.cn   — IP → city name  (fallback; mapped to a code via cn-cities)
//   • t.weather.sojson.com    — weather code → live weather (keyless)
// A pinned city (store.weatherCity) skips IP detection entirely — the only way to be
// fully VPN-proof — and is honored regardless of the privacy toggle (it's explicit input,
// not geolocation).
//
// NETWORK NOTE (CLAUDE.md "唯一联网点 = Anthropic 推理"): these are OPTIONAL, key-free,
// silently-degrading GETs, gated by `allowLocationWeather` for the auto path. Every
// failure is swallowed → the feature degrades to just { dateKey, weekdayLabel }. Nothing
// is stored or forwarded beyond shaping today's chips + weather line.

import { loadState } from './store'
import { matchCnCity } from '../shared/cn-cities'
import { makeTodayWeather, parseSojson, weatherLabel } from './weather-today'

/** Live context that flavors today's suggestions. All fields but the date/weekday are best-effort. */
export interface SuggestionContext {
  /** Local calendar day, YYYY-MM-DD — the daily cache key and gate. */
  dateKey: string
  /** Chinese weekday label, e.g. 星期一. */
  weekdayLabel: string
  /** Full local date phrase for the prompt, e.g. 2026年7月21日. */
  dateLabel: string
  /** City (pinned, or resolved from IP). */
  city?: string
  /** Region/province, for prompt color (only when available). */
  region?: string
  /** Short Chinese weather label, e.g. 晴 22°C (only when available). */
  weather?: string
}

/** Soft per-request network timeout (geolocation, weather). */
const NET_TIMEOUT_MS = 3_000

const UA = 'Selena/0.0.0'

/** Fetch raw text with an AbortController timeout; resolves null on any failure. Never throws. */
async function fetchText(url: string): Promise<string | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), NET_TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'user-agent': UA } })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Fetch UTF-8 JSON; resolves null on any failure. Never throws. */
async function fetchJson(url: string): Promise<unknown | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), NET_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { accept: 'application/json', 'user-agent': UA }
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Fetch GBK-encoded text (some Chinese endpoints) and decode to a JS string, or null. */
async function fetchGbkText(url: string): Promise<string | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), NET_TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'user-agent': UA } })
    if (!res.ok) return null
    const buf = await res.arrayBuffer()
    // Electron/Node ship full ICU, so 'gbk' decoding is available; guard just in case.
    return new TextDecoder('gbk').decode(buf)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Local YYYY-MM-DD for `d` (uses local time — the calendar day the user is living in). */
function localDateKey(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Auto-detect the 中国天气网 weather code for the user's location.
 * Primary: wgeo.weather.com.cn/ip returns `var id="101190104";` — we only read the ASCII
 * digits, so its GBK body needs no decoding. Fallback: pconline's IP→city (GBK), matched
 * to a bundled major-city code. Null if both fail. All-domestic → bypasses the VPN.
 */
async function autoDetectCode(): Promise<string | null> {
  const wgeo = await fetchText('https://wgeo.weather.com.cn/ip/')
  if (wgeo) {
    const m = wgeo.match(/id\s*=\s*"(\d{5,12})"/)
    if (m) return m[1]
  }
  const pc = await fetchGbkText('https://whois.pconline.com.cn/ipJson.jsp?json=true')
  if (pc) {
    const cm = pc.match(/"city"\s*:\s*"([^"]*)"/)
    const hit = cm ? matchCnCity(cm[1]) : null
    if (hit) return hit.code
  }
  return null
}

/** City + one-line label for the suggestion prompt / welcome screen ("晴 1°C"). */
interface WeatherResult {
  /** City display name (trailing 市 stripped), e.g. 北京, 江宁区. */
  city: string
  /** Short label like "多云 34°C" (temp always present; type omitted if unknown). */
  weather: string
}

/** Live weather by 中国天气网 code via sojson (keyless, UTF-8 JSON). Null on any failure.
 *  HTTP only — the host serves no valid TLS (https times out). Main-process fetch, so no
 *  CSP / mixed-content concern; the payload is public, non-sensitive weather data.
 *  Parsing lives in weather-today.ts (shared with the plugin capability `weather.read`). */
async function fetchWeatherByCode(code: string): Promise<WeatherResult | null> {
  const w = parseSojson(await fetchSojson(code), localDateKey(new Date()))
  return w ? { city: w.city, weather: weatherLabel(w) } : null
}

function fetchSojson(code: string): Promise<unknown | null> {
  return fetchJson(`http://t.weather.sojson.com/api/weather/city/${code}`)
}

/**
 * Today's weather, structured — for the plugin capability `weather.read`. Same city rules as
 * gatherContext below (pinned city wins and ignores the privacy toggle; otherwise IP auto-detect,
 * gated by `allowLocationWeather`). Cached 30 min (failures 5 min) in weather-today.ts.
 */
export const todayWeather = makeTodayWeather({
  prefs: () => {
    const state = loadState()
    const pinned = state.weatherCity && state.weatherCity.code ? state.weatherCity : null
    return { pinned, allowAuto: state.allowLocationWeather !== false }
  },
  autoDetectCode,
  fetchByCode: fetchSojson,
  now: Date.now,
  ymd: (ms) => localDateKey(new Date(ms))
})

/**
 * Gather today's context. Date/weekday are always present (from the main-process clock).
 * City + weather come from: a pinned city (explicit input → always allowed, VPN-proof),
 * else IP auto-detection when the privacy toggle is on. Never throws.
 */
export async function gatherContext(): Promise<SuggestionContext> {
  const now = new Date()
  const dateKey = localDateKey(now)
  let weekdayLabel = ''
  let dateLabel = dateKey
  try {
    weekdayLabel = new Intl.DateTimeFormat('zh-CN', { weekday: 'long' }).format(now)
    dateLabel = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }).format(now)
  } catch {
    /* Intl always exists in Node 22; guard anyway so a bad locale can't break generation */
  }

  const base: SuggestionContext = { dateKey, weekdayLabel, dateLabel }
  const state = loadState()

  // Pinned city: explicit user choice, no IP geolocation → honored regardless of the toggle.
  const pinned = state.weatherCity
  if (pinned && pinned.code) {
    const w = await fetchWeatherByCode(pinned.code)
    base.city = pinned.name || w?.city || undefined
    if (w?.weather) base.weather = w.weather
    return base
  }

  // Auto path: gated by the privacy toggle (coarse IP location + weather).
  if (state.allowLocationWeather === false) return base
  const code = await autoDetectCode()
  if (!code) return base
  const w = await fetchWeatherByCode(code)
  if (w) {
    if (w.city) base.city = w.city
    if (w.weather) base.weather = w.weather
  }
  return base
}
