// 重置券的 IO 半边:读本机 Claude 凭据(**只读**)→ 拉 `cedar_ember` → 交给 shared 那份解析。
//
// ── 为什么不走会话 ──────────────────────────────────────────────────────────
// 用量 pill 走 SDK 的 `get_usage` 控制请求,那份回包(`SDKControlGetUsageResponse`)里没有
// `cedar_ember`。而且 SDK 会话的 UA 是 `(external, sdk-ts)`,服务端对这个 surface 直接回
// `eligible:false, ineligible_reason:"surface"`、grants 为空(2026-11-27 实测)—— 这也是 Selena
// 里从来看不到 CLI 那条「你有一张重置券」提示的原因。所以这里自己发请求,UA 冒充 CLI。
//
// ── 凭据纪律(和 CLI 共用同一份,不能把它弄坏)─────────────────────────────────
//  · **只读,永不 refresh。** refresh token 是轮换的:我们刷一次,CLI 手里那份就作废,下次它
//    自己刷会失败 → 用户被登出。令牌过期就跳过这一轮,等 CLI(任何一段会话)自己刷新。
//  · **永不 POST。** 真正「用掉一张券」的是 `POST /api/organizations/{org}/reset_rate_limits`,
//    这个模块不碰它;去使用一律跳 claude.ai 或终端 `/limit-reset`。
//  · 需要 `user:profile` scope。`setup-token` / `CLAUDE_CODE_OAUTH_TOKEN` 那种长期令牌没有它,
//    读到这种就直接放弃。
//
// ── 同一个回包也是 pill 的权威用量(2026-12-02 起)────────────────────────────
// 这个接口就是 CLI `/usage` 背后那个,`five_hour` / `seven_day` 的形状和 SDK `rate_limits` 逐字段一样
// (实测 `{utilization, utilization_precise, resets_at, …}`)。会话的 get_usage 会退回内存里冻住的
// 响应头快照(见 shared/usage.ts `compareUsageRecency` 第 0 级),所以 pill 改成先用这里直取的那份,
// 打上 `fetchedAt`;取不到才退回问会话。券单和用量**共用一次请求**(60 秒节流)—— 这个接口按令牌
// 限流,多一路请求就多一份 429 的机会。
//
// ── 凭据在哪 ───────────────────────────────────────────────────────────────
//  · macOS:Keychain,service = `Claude Code-credentials` + (设了 CLAUDE_CONFIG_DIR 时)
//    `-<sha256(NFC(dir)) 前 8 位>`,account = $USER。Selena 打包版实测是
//    `Claude Code-credentials-4621f3d0`(claude-home)。用 `/usr/bin/security` 读 —— 那一项是
//    CLI 用同一个 `security` 写进去的,ACL 里信任的就是它,不会弹授权框。
//  · 其他平台(以及 mac 上 keychain 读不到时的兜底):`<claudeHomeDir()>/.credentials.json`。

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk'
import type { AccountUsage } from '../shared/agent'
import { parseResetVouchers, type ResetVouchers } from '../shared/reset-vouchers'
import { USAGE_AUTHORITY_TRUST_MS } from '../shared/usage'
import { normalizeUsage, throttleAsync } from './agent-helpers'
import { bundledCliVersion } from './claude-auth'
import { noteSwallowed } from './swallow'
import { claudeHomeDir } from './transcript-dir'

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1'
const FETCH_TIMEOUT_MS = 10_000
/** 令牌离过期不到这么久就不用了 —— 请求在路上过期会吃一个 401,没意义。 */
const EXPIRY_MARGIN_MS = 60_000

export interface OAuthCreds {
  accessToken: string
  /** ms epoch;缺省 = 不知道(照用)。 */
  expiresAt: number | null
  scopes: string[] | null
  /** 'team' / 'max' / …;pill 上那行「用量 · TEAM」要它。凭据里没有 = null。 */
  subscriptionType: string | null
}

/** CLI 的 keychain service 名。和 CLI 的算法逐字对齐(NFC 归一后 sha256 取前 8 位 hex)。 */
export function keychainService(configDir: string | undefined): string {
  if (!configDir) return 'Claude Code-credentials'
  const h = createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8)
  return `Claude Code-credentials-${h}`
}

/** `.credentials.json` / keychain 里那段 JSON → 只取 claudeAiOauth 的三样。认不出 = null。 */
export function parseCreds(text: string): OAuthCreds | null {
  try {
    const o = JSON.parse(text) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown; scopes?: unknown; subscriptionType?: unknown }
    }
    const a = o?.claudeAiOauth
    if (!a || typeof a.accessToken !== 'string' || !a.accessToken) return null
    return {
      accessToken: a.accessToken,
      expiresAt: typeof a.expiresAt === 'number' ? a.expiresAt : null,
      scopes: Array.isArray(a.scopes) ? a.scopes.filter((s): s is string => typeof s === 'string') : null,
      subscriptionType: typeof a.subscriptionType === 'string' && a.subscriptionType ? a.subscriptionType : null
    }
  } catch {
    return null
  }
}

/** 这份令牌此刻能不能拿来问券。不能就给原因(进日志),能就 null。 */
export function credsUnusableReason(c: OAuthCreds | null, now: number): string | null {
  if (!c) return 'no-creds'
  if (c.expiresAt !== null && c.expiresAt - EXPIRY_MARGIN_MS <= now) return 'expired'
  // scopes 缺省时不拦:老格式没这个字段,让服务端去判。
  if (c.scopes && !c.scopes.includes('user:profile')) return 'no-profile-scope'
  return null
}

function readKeychain(service: string): Promise<string | null> {
  const account = process.env['USER'] || userInfo().username
  return new Promise((resolve) => {
    execFile('/usr/bin/security', ['find-generic-password', '-a', account, '-s', service, '-w'], { timeout: 5_000 }, (err, stdout) => {
      resolve(err ? null : String(stdout).trim() || null)
    })
  })
}

async function readCredsText(): Promise<string | null> {
  if (process.platform === 'darwin') {
    const k = await readKeychain(keychainService(process.env['CLAUDE_CONFIG_DIR']))
    if (k) return k
  }
  try {
    return await readFile(join(claudeHomeDir(), '.credentials.json'), 'utf8')
  } catch {
    return null
  }
}

/**
 * 读不到 SDK 随附 CLI 版本时的兜底。⚠️ 服务端**校验版本号**:2026-11-27 实测 `2.1.0` 回
 * `ineligible_reason:"cli_version"`、`2.1.308`/`2.1.322` 正常 —— 所以这里不能随手写个小版本,
 * 写当时实测过能用的那个。
 */
const FALLBACK_CLI_VERSION = '2.1.322'
let cliVersion: string | null = null
/** 冒充 CLI 的 UA。版本取 SDK 包里随附的那份 CLI 的版本号(它就是会话真在跑的那份)。 */
function cliUserAgent(): string {
  cliVersion ??= bundledCliVersion() ?? FALLBACK_CLI_VERSION
  return `claude-cli/${cliVersion} (external, cli)`
}

/** 一次直取的原始回包 + 取到的时刻。 */
export interface OAuthUsageFetch {
  json: unknown
  fetchedAt: number
  subscriptionType: string | null
}

/**
 * 60 秒问一次。原来只为券单时是 5 分钟(券几周才变一次);现在这份回包也是 pill 的权威用量,
 * 5 小时那格每 1% 大约 3 分钟,5 分钟太粗。60 秒对按令牌的限流仍然很轻(实测限流窗口在秒级)。
 * 失败也缓存(throttleAsync 的既定语义),免得凭据过期期间每次来问都去读一次 keychain。
 */
const USAGE_FETCH_TTL_MS = 60_000
const throttled = throttleAsync(USAGE_FETCH_TTL_MS, () => fetchOAuthUsage())

/** IPC 入口:TTL 内给缓存。 */
export async function readResetVouchers(): Promise<ResetVouchers | null> {
  const r = await throttled.get()
  if (!r) return null
  const parsed = parseResetVouchers(r.json, r.fetchedAt)
  if (!parsed) {
    const ce = (r.json as { cedar_ember?: { ineligible_reason?: unknown } } | null)?.cedar_ember
    noteSwallowed('usage:vouchers', `rejected:${String(ce?.ineligible_reason ?? 'unrecognized-shape')}`, { ctx: cliUserAgent() })
  }
  return parsed
}

/**
 * 回包 → 一份权威的 AccountUsage(带 `fetchedAt`)。`five_hour` 和 `seven_day` 一格都认不出 = null
 * (接口改了形状 —— 当没取到,让调用方退回会话那条路,别画一份空的)。
 *
 * 收 `five_hour` / `seven_day` / `seven_day_opus` / `seven_day_sonnet` 这几个固定键,复用
 * `normalizeUsage` 那份映射(两边形状逐字段一样);再加上 `limits[]` 里**按模型的周额度**
 * (见 {@link modelScopedFromLimits}),落成 `model:<展示名>` 那几格。
 */
export function usageFromEndpoint(json: unknown, subscriptionType: string | null, fetchedAt: number): AccountUsage | null {
  if (!json || typeof json !== 'object') return null
  const o = json as Record<string, unknown>
  const win = (v: unknown): boolean => !!v && typeof v === 'object' && typeof (v as { utilization?: unknown }).utilization === 'number'
  if (!win(o['five_hour']) && !win(o['seven_day'])) return null
  const pick = (k: string): unknown => (win(o[k]) ? o[k] : undefined)
  const modelScoped = modelScopedFromLimits(o['limits'])
  const u = normalizeUsage({
    subscription_type: subscriptionType,
    rate_limits_available: true,
    rate_limits: {
      five_hour: pick('five_hour'),
      seven_day: pick('seven_day'),
      seven_day_opus: pick('seven_day_opus'),
      seven_day_sonnet: pick('seven_day_sonnet'),
      ...(modelScoped.length > 0 ? { model_scoped: modelScoped } : {})
    }
  } as unknown as SDKControlGetUsageResponse)
  return u ? { ...u, fetchedAt } : null
}

/**
 * `limits[]` → 按模型的周额度。实测(2026-12-07)Fable 那条长这样:
 * `{kind:'weekly_scoped', group:'weekly', percent:82, percent_precise:81.6, resets_at:'…',
 *   scope:{model:{id:null, display_name:'Fable'}, surface:null}}`。
 *
 * ⚠️ **不照 CLI 的 allowlist 过滤**。CLI 的 `model_scoped` 只放行 GrowthBook 那份「overage-included
 * models」名单里的模型(CLI 源码 `$jn`/`kXe`),Fable 不在里面 —— 于是 SDK 那条路从来不给它。
 * 但 claude.ai 后台照样列出 Fable,而且它是**最先撞墙**的那一格:2026-12-07 All models 51%、
 * Fable 82%,Fable 会话里 CLI 的「本周用量 78%」说的就是它,pill 上却找不到对应的数。
 *
 * 只收 `group:'weekly'`、`scope.model.display_name` 是非空串、`surface` 为空的条目:session/weekly_all
 * 两条 `scope:null`(已由 five_hour/seven_day 覆盖);带 surface 的是按入口计的额度,不是按模型。
 * `percent_precise` 优先,理由同 normalizeUsage 的 `utilization_precise`(`percent` 是向上取整的)。
 */
export function modelScopedFromLimits(
  limits: unknown
): Array<{ display_name: string; utilization: number; resets_at: string | null }> {
  if (!Array.isArray(limits)) return []
  const out: Array<{ display_name: string; utilization: number; resets_at: string | null }> = []
  const seen = new Set<string>()
  for (const l of limits) {
    if (!l || typeof l !== 'object') continue
    const e = l as { group?: unknown; percent?: unknown; percent_precise?: unknown; resets_at?: unknown; scope?: unknown }
    if (e.group !== 'weekly') continue
    const scope = e.scope as { model?: { display_name?: unknown } | null; surface?: unknown } | null | undefined
    const name = scope?.model?.display_name
    if (typeof name !== 'string' || !name.trim() || scope?.surface != null) continue
    const pct =
      typeof e.percent_precise === 'number' && Number.isFinite(e.percent_precise)
        ? e.percent_precise
        : typeof e.percent === 'number' && Number.isFinite(e.percent)
          ? e.percent
          : null
    if (pct === null || seen.has(name)) continue
    seen.add(name)
    out.push({ display_name: name, utilization: pct, resets_at: typeof e.resets_at === 'string' ? e.resets_at : null })
  }
  return out
}

let lastDirect: { src: OAuthUsageFetch; usage: AccountUsage } | null = null

/**
 * pill 的权威用量。直取失败时沿用上一份成功的,但只在 {@link USAGE_AUTHORITY_TRUST_MS} 以内 ——
 * 再老就返回 null,让 readUsage 退回问会话(那条路至少还在涨)。
 *
 * 同一份回包返回**同一个对象**:渲染侧 45 秒问一次、这里 60 秒才真取一次,不必每次造新对象。
 */
export async function readDirectUsage(now: () => number = Date.now): Promise<AccountUsage | null> {
  const r = await throttled.get()
  if (r && lastDirect?.src !== r) {
    const u = usageFromEndpoint(r.json, r.subscriptionType, r.fetchedAt)
    if (u) lastDirect = { src: r, usage: u }
    else noteSwallowed('usage:direct', 'unrecognized-shape')
  }
  if (!lastDirect) return null
  return now() - (lastDirect.usage.fetchedAt ?? 0) < USAGE_AUTHORITY_TRUST_MS ? lastDirect.usage : null
}

/**
 * 429 之后隔多久补发那**唯一一次**。null = 不补(服务端要我们等的比一个轮询周期的零头还久)。
 *
 * 为什么要补:这个接口按令牌限流,窗口在秒级(2026-11-27 实测:两次相隔 0.5s,后一次 429、
 * `Retry-After: 0`;单独发都是 200)。而 Selena 起来的那一秒,还有别的东西(很可能是同一秒
 * 恢复出来的那批 CLI 会话)也在打它,而且跟我们的 5 分钟节流同相 —— 实测连续三轮都落在
 * `:x9:08`、三轮全 429,礼盒于是一直不出来。错开几秒就过,所以补一次、带抖动;**只补一次**,
 * 最坏每轮多一个请求,不会变成连发。
 */
export function retryDelayAfter429(retryAfter: string | null, rand: () => number = Math.random): number | null {
  const secs = retryAfter === null ? 0 : Number(retryAfter)
  const asked = Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0
  if (asked > 30_000) return null
  return Math.max(asked, 3_000) + Math.floor(rand() * 4_000)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * 拉一次 `/api/oauth/usage`。拉不到(没凭据 / 过期 / 没 scope / 网络 / 非 200 / 不是 JSON)一律 null,
 * 原因进运行日志(`usage:vouchers`,swallow 限流);**不抛**。429 补发一次,见 {@link retryDelayAfter429}。
 */
export async function fetchOAuthUsage(
  now: () => number = Date.now,
  wait: (ms: number) => Promise<void> = sleep
): Promise<OAuthUsageFetch | null> {
  const creds = parseCreds((await readCredsText()) ?? '')
  const why = credsUnusableReason(creds, now())
  if (why || !creds) {
    noteSwallowed('usage:vouchers', why ?? 'no-creds')
    return null
  }
  const get = (): Promise<Response> =>
    fetch(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': cliUserAgent(),
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
  try {
    let res = await get()
    if (res.status === 429) {
      const ra = res.headers.get('retry-after')
      const delay = retryDelayAfter429(ra)
      // 头记下来:限流窗口到底多大,攒几条就看得出来。
      noteSwallowed('usage:vouchers', `http 429 retry-after=${ra ?? '-'} → ${delay === null ? '不补' : `${delay}ms 后补一次`}`)
      if (delay !== null) {
        await wait(delay)
        res = await get()
      }
    }
    if (!res.ok) {
      noteSwallowed('usage:vouchers', `http ${res.status}`)
      return null
    }
    const json: unknown = await res.json()
    return { json, fetchedAt: now(), subscriptionType: creds.subscriptionType }
  } catch (err) {
    noteSwallowed('usage:vouchers', err)
    return null
  }
}
