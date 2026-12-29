// ─────────────────────────────────────────────────────────────────────────────
// 插件登记的账号接入方式(能力 `account.provider`,插件化方案 §4.3 ⑤ / §4.7)。MAIN PROCESS ONLY,
// 但不 import electron —— 插件那头的调用由 plugins/bridge.ts 包成闭包塞进来。
// ─────────────────────────────────────────────────────────────────────────────
//
// 核心只认两种账号 kind(订阅 / 网关)。插件能加的是「同一种 kind 下的一种接入方式」:
//  · 网关账号的模型目录 / 用量怎么拉(各家网关自己的管理接口不一样,内置只认 Anthropic 兼容那一层);
//  · 登录框里多一个登录入口(内嵌登录终端这类)。
// 插件**不能**加新 kind、不能改账号怎么变成环境变量(那是 model-config 的事,和权限一样只在核心)。
//
// 令牌的边界:插件只拿得到**选了它的那几个网关账号**的地址和令牌(account-ipc.ts 按 `account.provider`
// 查到它之后才递过去)。没选它的账号、订阅账号的凭据,它一概拿不到。
import type { AccountModelCatalogItem, AccountProviderView } from '../shared/account'
import { MAX_MODEL_ID_LEN } from '../shared/model-config'

export interface GatewayUsageValue {
  spent: number
  limit: number | null
  window: string
  resetAt: string | null
}

export interface AccountProviderEntry extends AccountProviderView {
  fetchCatalog?: (acct: { baseUrl: string; token: string }) => Promise<AccountModelCatalogItem[]>
  fetchUsage?: (acct: { baseUrl: string; token: string }) => Promise<GatewayUsageValue>
  runLogin?: () => Promise<{ message?: string }>
}

const byOwner = new Map<string, AccountProviderEntry[]>()
const listeners = new Set<() => void>()

/** 整份替换一个插件登记的接入方式。 */
export function setAccountProviders(owner: string, list: AccountProviderEntry[]): void {
  if (list.length) byOwner.set(owner, list)
  else byOwner.delete(owner)
  for (const f of listeners) f()
}

export function clearAccountProviders(owner: string): void {
  if (byOwner.delete(owner)) for (const f of listeners) f()
}

export function accountProvider(key: string): AccountProviderEntry | undefined {
  for (const list of byOwner.values()) {
    const hit = list.find((p) => p.key === key)
    if (hit) return hit
  }
  return undefined
}

/** 给渲染层的那份:去掉函数。 */
export function listAccountProviders(): AccountProviderView[] {
  return [...byOwner.values()].flat().map(({ key, plugin, owner, label, kind, catalog, usage, login }) => ({
    key,
    plugin,
    owner,
    label,
    kind,
    catalog,
    usage,
    ...(login ? { login: { label: login.label } } : {})
  }))
}

export function onAccountProvidersChanged(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function resetAccountProvidersForTest(): void {
  byOwner.clear()
  listeners.clear()
}

// ── 插件回来的东西要过一道(内置目录 gateway-catalog.ts 也过这一道) ────────────────────────

export const PROVIDER_CATALOG_MAX = 2000

export function sanitizeCatalog(raw: unknown): AccountModelCatalogItem[] {
  const rows = Array.isArray(raw) ? raw : []
  const out: AccountModelCatalogItem[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    if (out.length >= PROVIDER_CATALOG_MAX) break
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    const id = typeof o['id'] === 'string' ? o['id'].trim().slice(0, MAX_MODEL_ID_LEN) : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const item: AccountModelCatalogItem = { id }
    if (typeof o['contextWindow'] === 'number' && Number.isFinite(o['contextWindow']) && o['contextWindow'] > 0) item.contextWindow = o['contextWindow']
    if (typeof o['inputPrice'] === 'number' && Number.isFinite(o['inputPrice']) && o['inputPrice'] >= 0) item.inputPrice = o['inputPrice']
    out.push(item)
  }
  return out
}

export function sanitizeUsage(raw: unknown): GatewayUsageValue | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const spent = o['spent']
  if (typeof spent !== 'number' || !Number.isFinite(spent) || spent < 0) return null
  const limit = typeof o['limit'] === 'number' && Number.isFinite(o['limit']) && o['limit'] > 0 ? o['limit'] : null
  const window = typeof o['window'] === 'string' ? o['window'].trim().slice(0, 20) : ''
  const resetAt = typeof o['resetAt'] === 'string' && o['resetAt'].trim() && !Number.isNaN(Date.parse(o['resetAt'])) ? o['resetAt'] : null
  return { spent, limit, window, resetAt }
}
