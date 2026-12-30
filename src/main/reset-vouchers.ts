// 账号用量 + 重置券的 IO 半边:让**没改过的 Claude Code 自己去查**,这里只读它记下的结果。
//
// ── 数从哪来 ───────────────────────────────────────────────────────────────
// CLI 每查一次用量,就把整份回包写进 `.claude.json` 的 `cachedUsageUtilization`:
// `{ fetchedAtMs, accountUuid, utilization }`,`utilization` 里有 `five_hour` / `seven_day` / `limits`,
// 查的人是交互界面时还有券单 `cedar_ember`。所以请求由 CLI 用它自己的登录去发,Selena 不读令牌、
// 不自己打 Anthropic 的接口。
//
// 让 CLI 去查有两种办法(2.1.356 实测):
//  · **问一段活着的会话**(SDK `get_usage`)—— 便宜,缓存满一分钟它就重新查、并写回那份缓存。
//    但这一路的 `cedar_ember` 恒为 null:券只给交互界面。
//  · **开一次 `/usage` 界面**(`claude --safe-mode … /usage`,跑在 pty 里)—— 约 2 秒、零 token,
//    券单和用量一起到手,拿到就关。起一个进程不便宜,所以半小时才为券单开一次。
//
// ⚠️ **绝不往那个 pty 里写任何按键。** CLI 随时可能多弹一个「要不要改某项设置」的框,而回车是选中 ——
//    命令只经启动参数给;被框挡住就当这次没查到,超时收摊。
//
// 只在 `.claude.json` 里有 `oauthAccount`(用订阅登录)时才查;没登录、用 API key 的,这里恒 null。

import { mkdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk'
import type { AccountUsage } from '../shared/agent'
import { parseResetVouchers, type ResetVouchers } from '../shared/reset-vouchers'
import { USAGE_AUTHORITY_TRUST_MS } from '../shared/usage'
import { normalizeUsage } from './agent-helpers'
import { claudeBinPath } from './claude-auth'
import { noteSwallowed } from './swallow'
import { claudeHomeDir } from './transcript-dir'

/** 缓存不到这么旧就直接用,不去麻烦 CLI。 */
const FRESH_MS = 60_000
/**
 * 缓存至少这么旧才值得开界面:不到一分钟的缓存 CLI 会直接拿来画,一个请求都不发(实测 33 秒旧不发、
 * 65 秒旧才发),那一趟就白开了。留 15 秒余量。
 */
const SCREEN_MIN_AGE_MS = 75_000
/** 券几周才变一次。 */
const VOUCHERS_EVERY_MS = 30 * 60_000
/** 上一趟没拿到券单 / 没有会话可问时,隔多久再开一次界面。 */
const SCREEN_RETRY_MS = 5 * 60_000
const SCREEN_TIMEOUT_MS = 10_000
const SCREEN_POLL_MS = 250

type Json = Record<string, unknown>
const obj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null)

/** `.claude.json` 里此刻登着的订阅账号。没有 = 没登录,或用的是 API key。 */
export function subscriptionAccount(config: unknown): { uuid: string; subscriptionType: string | null } | null {
  const a = obj(obj(config)?.['oauthAccount'])
  const uuid = a?.['accountUuid']
  if (typeof uuid !== 'string' || !uuid) return null
  const org = a?.['organizationType'] // `claude_team` / `claude_max` / …
  return { uuid, subscriptionType: typeof org === 'string' && org ? org.replace(/^claude_/, '') : null }
}

export interface CliUsageSnapshot {
  json: Json
  fetchedAt: number
}

/** CLI 记下的那份回包。**换过账号之后剩下的旧账号那份不算**。 */
export function cachedUtilization(config: unknown, accountUuid: string): CliUsageSnapshot | null {
  const c = obj(obj(config)?.['cachedUsageUtilization'])
  const json = obj(c?.['utilization'])
  const at = c?.['fetchedAtMs']
  if (!json || typeof at !== 'number' || c?.['accountUuid'] !== accountUuid) return null
  return { json, fetchedAt: at }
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
 * ⚠️ **不照 CLI 的 allowlist 过滤**,`limits` 里有几个模型就给几格。Fable 往往是**最先撞墙**的那一格:2026-12-07 All models 51%、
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

export interface CliUsageDeps {
  now: () => number
  readConfig: () => Promise<unknown>
  /**
   * 开一次 `/usage` 界面,等到 `done()` 为真或超时才回。`done` 每隔 {@link SCREEN_POLL_MS} 问一次。
   */
  openScreen: (done: () => Promise<boolean>) => Promise<void>
}

export interface CliUsage {
  /**
   * pill 的权威用量。`ask` = 随便找一段活着的本机会话问一次 `get_usage`(答什么不重要,要的是它顺手
   * 刷新那份缓存)。查不到时沿用上一份,但只在 {@link USAGE_AUTHORITY_TRUST_MS} 以内 —— 再老就给 null,
   * 让 readUsage 退回会话自己的答案。同一份回包返回**同一个对象**。
   */
  readUsage: (ask: () => Promise<unknown>) => Promise<AccountUsage | null>
  /** 券单。null = 还没拿到过(渲染侧保留它自己存的那份)。 */
  readVouchers: () => Promise<ResetVouchers | null>
}

export function createCliUsage(deps: CliUsageDeps): CliUsage {
  let account: string | null = null
  let latest: { fetchedAt: number; usage: AccountUsage } | null = null
  let vouchers: ResetVouchers | null = null
  /** 上次开界面的时刻,以及那一趟有没有拿到券单。 */
  let screen: { at: number; gotVouchers: boolean } | null = null

  /** 读一遍缓存,把里面的用量和券单收下。回那份缓存的取数时刻;没登录 = null。 */
  async function take(): Promise<number | null> {
    const config = await deps.readConfig()
    const acct = subscriptionAccount(config)
    if (acct?.uuid !== account) {
      account = acct?.uuid ?? null
      latest = vouchers = screen = null
    }
    if (!acct) return null
    const snap = cachedUtilization(config, acct.uuid)
    if (!snap) return 0
    if (latest?.fetchedAt !== snap.fetchedAt) {
      const usage = usageFromEndpoint(snap.json, acct.subscriptionType, snap.fetchedAt)
      if (usage) latest = { fetchedAt: snap.fetchedAt, usage }
      else noteSwallowed('usage:cli', 'unrecognized-shape')
    }
    // 会话刷新的那份不带券单,这时 parse 给 null:券单不动,**不是**「没有券了」。
    if (vouchers?.fetchedAt !== snap.fetchedAt) vouchers = parseResetVouchers(snap.json, snap.fetchedAt) ?? vouchers
    return snap.fetchedAt
  }

  async function runScreen(): Promise<void> {
    const startedAt = deps.now()
    screen = { at: startedAt, gotVouchers: false }
    const got = (): boolean => vouchers !== null && vouchers.fetchedAt >= startedAt
    await deps.openScreen(async () => {
      await take()
      return got()
    })
    // 换过账号的话 take 已经把 screen 清掉了,那就让它保持「没开过」。
    if (screen) screen = { at: startedAt, gotVouchers: got() }
    if (!got()) noteSwallowed('usage:cli', 'no-vouchers')
  }

  async function refresh(ask: (() => Promise<unknown>) | null): Promise<void> {
    let at = await take()
    if (at === null) return
    const age = (): number => deps.now() - (at ?? 0)
    const sinceScreen = (): number => (screen ? deps.now() - screen.at : Infinity)
    if (age() >= SCREEN_MIN_AGE_MS && sinceScreen() >= (screen?.gotVouchers ? VOUCHERS_EVERY_MS : SCREEN_RETRY_MS)) {
      await runScreen()
      at = await take()
    }
    if (!ask || at === null || age() < FRESH_MS) return
    await ask()
    at = await take()
    // 一段能问的会话都没有(刚启动、开着的全是别的引擎或网关账号)—— 用量也靠开界面。
    if (at !== null && age() >= SCREEN_MIN_AGE_MS && sinceScreen() >= SCREEN_RETRY_MS) {
      await runScreen()
      await take()
    }
  }

  // 排队而不是合并:pill 和礼盒带的参数不同。后到的那个看到的多半已经是新缓存,读一遍文件就回。
  let queue: Promise<void> = Promise.resolve()
  const queued = (ask: (() => Promise<unknown>) | null): Promise<void> => {
    queue = queue.then(() => refresh(ask)).catch((err) => noteSwallowed('usage:cli', err))
    return queue
  }

  return {
    async readUsage(ask) {
      await queued(ask)
      return latest && deps.now() - latest.fetchedAt < USAGE_AUTHORITY_TRUST_MS ? latest.usage : null
    },
    async readVouchers() {
      await queued(null)
      return vouchers
    }
  }
}

// ── 真的那一套 IO ───────────────────────────────────────────────────────────

function configPath(): string {
  return join(process.env['CLAUDE_CONFIG_DIR'] || homedir(), '.claude.json')
}

async function readConfig(): Promise<unknown> {
  try {
    return JSON.parse(await readFile(configPath(), 'utf8'))
  } catch {
    return null
  }
}

/**
 * 交互界面第一次开会先停在主题选择、再停在「信任这个目录吗」。Selena 自己的配置目录从没在终端里
 * 用过,两样都没记过 —— 替那个**空目录**记上(别的项目一个都不碰)。缺了才写。
 *
 * `.claude.json` 是 CLI 的文件,可能正有会话在写:照 CLI 的规矩先占 `<文件>.lock` 这个目录,
 * 占不到就算了,这一趟多半查不到,下次再来。
 */
async function acceptFirstRunPrompts(cwd: string): Promise<void> {
  const path = configPath()
  const ready = (c: Json | null): boolean =>
    c?.['hasCompletedOnboarding'] === true && obj(obj(c?.['projects'])?.[cwd])?.['hasTrustDialogAccepted'] === true
  if (ready(obj(await readConfig()))) return
  const lock = `${path}.lock`
  try {
    await mkdir(lock)
  } catch {
    return
  }
  const tmp = `${path}.${process.pid}.selena.tmp`
  try {
    const c = obj(JSON.parse(await readFile(path, 'utf8')))
    if (!c || ready(c)) return
    const projects = obj(c['projects']) ?? {}
    const next = {
      ...c,
      hasCompletedOnboarding: true,
      projects: { ...projects, [cwd]: { ...obj(projects[cwd]), hasTrustDialogAccepted: true } }
    }
    await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
    await rmdir(lock)
  }
}

/** 用量是订阅账号自己的,不掺进程里别处带来的网关地址、令牌和会话变量。 */
export function screenEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !/^(CLAUDE|ANTHROPIC)/.test(k)) out[k] = v
  const dir = env['CLAUDE_CONFIG_DIR']
  return {
    ...out,
    ...(dir ? { CLAUDE_CONFIG_DIR: dir } : {}),
    TERM: 'xterm-256color',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
    // 不设的话 2.1.356 会先弹一个「自动压缩默认值变了,要不要应用」的框,挡在用量页前面。
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000'
  }
}

async function openScreen(done: () => Promise<boolean>): Promise<void> {
  const dir = join(claudeHomeDir(), 'selena-usage')
  await mkdir(dir, { recursive: true })
  const cwd = await realpath(dir)
  await acceptFirstRunPrompts(cwd)
  const { spawn } = await import('node-pty')
  const pty = spawn(claudeBinPath(), ['--safe-mode', '--setting-sources', '', '/usage'], {
    cwd,
    cols: 120,
    rows: 40,
    env: screenEnv(process.env)
  })
  let exited = false
  pty.onExit(() => {
    exited = true
  })
  const debug = !!process.env['SELENA_DEBUG']
  // 输出必须有人读走,否则管子满了 CLI 会卡住。
  pty.onData((d) => {
    if (debug) console.error('[usage:cli]', JSON.stringify(d))
  })
  const until = Date.now() + SCREEN_TIMEOUT_MS
  try {
    while (!exited && Date.now() < until && !(await done())) await new Promise((r) => setTimeout(r, SCREEN_POLL_MS))
  } finally {
    if (!exited) {
      pty.kill()
      setTimeout(() => {
        if (!exited) pty.kill('SIGKILL')
      }, 5_000).unref()
    }
  }
}

const shared = createCliUsage({ now: Date.now, readConfig, openScreen })
export const readCliUsage = shared.readUsage
export const readResetVouchers = shared.readVouchers
