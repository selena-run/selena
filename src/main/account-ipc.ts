// 账号 IPC —— 控制面把「有哪些接入」交给 renderer。渲染层永远只拿 `id` 和纯值(Account),
// 令牌只进不出(同 harness-ipc.ts 的令牌那两条)。
//
// 「还有谁在引用它」这道闸(§3.1 的同款问题)放在这一层:`account-store.ts` 自己不 import
// `model-config.ts`/`harness-store.ts`(避免成环),而这一层三个模块都看得见。

import { ipcMain } from 'electron'
import { needsBaseUrl, type Account, type AccountModelCatalogItem, type AccountPatch } from '../shared/account'
import {
  accountRecord,
  accountTokenStatus,
  createAccount,
  deleteAccount,
  getAccountToken,
  listAccounts,
  setAccountModelCatalog,
  setAccountToken,
  setAccountUsage,
  updateAccount
} from './account-store'
import { forgetAccountModels } from './models-cache'
import { getModelConfig } from './model-config'
import { listHarnessRecords } from './harness-store'
import { listSlotBindings } from './slot-bindings'
import { ENGINES, engineLabel, isHarnessRuntime } from '../shared/engines'
import { MODEL_SLOT_META } from '../shared/model-config'
import { fetchAnthropicModels, fetchOpenAiModels } from './gateway-catalog'
import type { FetchResult } from '../shared/gateway-http'
import { accountProvider, listAccountProviders, onAccountProvidersChanged, type GatewayUsageValue } from './account-providers'
import { broadcast } from './fanout'
import { CH } from '../shared/api/channels'

/** 谁在引用这个账号:某个引擎的全局默认、某台引擎的节点层覆盖,或某个后台槽位。名字给全了才不用人一个个引擎翻。 */
function referencesOf(accountId: string): { global: string | null; harnesses: Array<{ id: string; name: string }>; slots: string[] } {
  const cfg = getModelConfig()
  const other = Object.entries(cfg.engineAccounts ?? {}).find(([, id]) => id === accountId)?.[0]
  const slots = listSlotBindings()
  return {
    global: cfg.accountId === accountId ? engineLabel('claude-code') : isHarnessRuntime(other) ? engineLabel(other) : null,
    slots: MODEL_SLOT_META.filter((s) => s.id !== 'main' && slots[s.id]?.accountId === accountId).map((s) => s.name),
    harnesses: listHarnessRecords()
      .filter((h) => h.layer?.accountId === accountId)
      .map((h) => ({ id: h.id, name: h.name }))
  }
}

/** 摘出 `AccountPatch`(同 harness-ipc.ts 的 `pickPatch`,只认字面出现过的键)。 */
function pickPatch(raw: unknown): AccountPatch {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const patch: AccountPatch = {}
  if (typeof o['name'] === 'string') patch.name = o['name']
  if (typeof o['short'] === 'string') patch.short = o['short']
  if (o['baseUrl'] !== undefined) patch.baseUrl = o['baseUrl'] === null ? null : (o['baseUrl'] as string)
  if (o['provider'] === null || typeof o['provider'] === 'string') patch.provider = o['provider']
  if (o['models'] && typeof o['models'] === 'object') patch.models = o['models'] as AccountPatch['models']
  if (o['pluginModels'] && typeof o['pluginModels'] === 'object') patch.pluginModels = o['pluginModels'] as AccountPatch['pluginModels']
  return patch
}

export function registerAccountHandlers(): void {
  ipcMain.handle(CH.account.list, () => listAccounts())

  ipcMain.handle(CH.account.create, (_event, input: unknown) => createAccount(input))

  ipcMain.handle(CH.account.update, (_event, id: unknown, patch: unknown) => {
    if (typeof id !== 'string' || !id) return { ok: false, error: '没说改哪个账号。' }
    return updateAccount(id, pickPatch(patch))
  })

  // 删一个 —— 一道闸:还有谁引用着它。VM 里的登录态、账号这条记录本身的意义(它只是"引用",
  // 不是凭据本身)删了不影响别处的凭据存在与否,所以不像 harness 删除那样有"销毁"的顾虑。
  ipcMain.handle(CH.account.delete, (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return { ok: false, error: '没说删哪个账号。' }
    const cur = accountRecord(id)
    if (!cur) return { ok: false, error: '没有这个账号(可能刚被删掉)。' }
    const refs = referencesOf(id)
    if (refs.global) return { ok: false, error: `它是 ${refs.global} 的默认账号 —— 先选别的账号当默认,再来删它。` }
    if (refs.harnesses.length > 0) {
      return {
        ok: false,
        error: `还有 ${refs.harnesses.length} 台节点(${refs.harnesses.map((h) => h.name).join('、')})单独钉着它 —— 先把它们改成跟随全局或换别的账号,再删。`
      }
    }
    if (refs.slots.length > 0) return { ok: false, error: `「${refs.slots.join('」「')}」单独选了它 —— 先在「各处用哪个模型」里换掉,再删。` }
    const out = deleteAccount(id)
    // 这个账号那份模型单子缓存跟着删 —— 账号 id 会复用,留着的话新账号的菜单会先显示旧账号
    // 的模型,而那些名字在新账号的命名空间里可能根本不存在(同 forgetEngineCommands)。
    if (out.ok) forgetAccountModels(id)
    return out
  })

  ipcMain.handle(CH.account.tokenStatus, (_event, id: unknown) => {
    return accountTokenStatus(typeof id === 'string' && id ? id : '')
  })
  ipcMain.handle(CH.account.setToken, (_event, id: unknown, token: unknown) => {
    if (typeof id !== 'string' || !id) return false
    return setAccountToken(id, token)
  })

  // ── 网关账号的模型目录 / 用量(设计文档 §3)─────────────────────────
  // 手动按钮之外,还有两条自动触发(§10 第 1 条,2026-08-31 拍板):设置页打开时自动刷一次
  // (settings.tsx 的 AccountCard),以及每段会话结束后至多刷一次、带节流(见下面
  // `maybeRefreshGatewayUsageOnTurnEnd`)。**定时轮询依然不做**——那条本来就没打算要,
  // 用量不是"越新越好"到需要盯着的地步。

  ipcMain.handle(CH.account.refreshModelCatalog, async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return { ok: false, error: '没说刷新哪个账号。' }
    const cur = accountRecord(id)
    if (!cur) return { ok: false, error: '没有这个账号(可能刚被删掉)。' }
    if (cur.kind !== 'gateway' || (!cur.baseUrl && needsBaseUrl(cur.protocol))) return { ok: false, error: '这个账号没有服务地址 —— 只有网关账号才有模型目录。' }
    const token = getAccountToken(id)
    if (!token) return { ok: false, error: '这个账号还没设访问令牌,拉不到目录。' }
    const r = cur.baseUrl ? await fetchCatalogFor(cur, cur.baseUrl, token) : await keyCatalogFor(cur, token)
    if (!r.ok) return { ok: false, error: r.message }
    // Date.now() 只在这一条真实的、有副作用的 IPC handler 里用——不在任何脚本化/可重放的路径上,
    // 这里的时间戳单纯是给用户看"这份目录是几点拉的",不影响任何判定逻辑。
    setAccountModelCatalog(id, { fetchedAt: Date.now(), items: r.value })
    return { ok: true, account: accountRecord(id) }
  })

  ipcMain.handle(CH.account.refreshUsage, async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return { ok: false, error: '没说刷新哪个账号。' }
    const cur = accountRecord(id)
    if (!cur) return { ok: false, error: '没有这个账号(可能刚被删掉)。' }
    if (cur.kind !== 'gateway') {
      // 订阅档的用量走另一条已有的路(会话内的 rate_limit_event 推送,§4)——这里点了会白等,
      // 得说清楚"这个按钮管不到你",而不是安静地转一圈什么都没发生。
      return { ok: false, error: '订阅账号的用量不走这里 —— 那是会话内实时推送的,开一段对话就有。' }
    }
    if (!cur.baseUrl) return { ok: false, error: '这个账号没有服务地址,查不了用量。' }
    const token = getAccountToken(id)
    if (!token) return { ok: false, error: '这个账号还没设访问令牌,拉不到用量。' }
    const r = await fetchUsageFor(cur, cur.baseUrl, token)
    if (!r.ok) return { ok: false, error: r.message }
    setAccountUsage(id, { kind: 'gateway', fetchedAt: Date.now(), ...r.value })
    return { ok: true, account: accountRecord(id) }
  })

  // ── 插件登记的接入方式(account-providers.ts)──────────────────────────────────
  ipcMain.handle(CH.account.providers, () => listAccountProviders())
  onAccountProvidersChanged(() => broadcast(CH.account.providersChanged, null))
  ipcMain.handle(CH.account.providerLogin, async (_event, key: unknown) => {
    const p = typeof key === 'string' ? accountProvider(key) : undefined
    if (!p?.runLogin) return { ok: false, error: '这个登录入口现在不在了(插件可能刚被关掉)。' }
    try {
      const r = await p.runLogin()
      return { ok: true, ...(r.message ? { message: r.message } : {}) }
    } catch (e) {
      return { ok: false, error: `插件「${p.owner}」的登录没办成:${e instanceof Error ? e.message : String(e)}` }
    }
  })
}

/**
 * 网关账号的目录 / 用量由谁来拉:账号选了插件的接入方式 ⇒ 交给那个插件(只递**这个**账号的地址和令牌);
 * 没选 ⇒ 核心内置那套(`gateway-catalog.ts`,只有目录、没有用量)。插件没在跑时说清楚,别悄悄回落到
 * 内置 —— 选插件就是因为内置那套在这台网关上不够用。
 */
function providerUnavailable(key: string): string {
  return `这个账号的接入方式由插件「${key.split('/')[0]}」提供,插件现在没在跑 —— 去「设置 → 插件管理」打开它,或者把接入方式改回内置。`
}

/** 没有服务地址的 key 账号:目录由吃这种账号的引擎自己去问。 */
async function keyCatalogFor(cur: Account, token: string): Promise<FetchResult<AccountModelCatalogItem[]>> {
  const { ENGINE_MAIN } = await import('./harness/engines')
  const ask = Object.values(ENGINES)
    .filter((e) => e.accountProtocols.includes(cur.protocol))
    .map((e) => ENGINE_MAIN[e.runtime].keyCatalog)
    .find((f) => f !== undefined)
  if (!ask) return { ok: false, message: '这种账号没有模型目录。' }
  try {
    return { ok: true, value: await ask(token) }
  } catch (e) {
    return { ok: false, message: `没拉到:${e instanceof Error ? e.message : String(e)}` }
  }
}

async function fetchCatalogFor(cur: Account, baseUrl: string, token: string): Promise<FetchResult<AccountModelCatalogItem[]>> {
  if (!cur.provider) return cur.protocol === 'openai' ? fetchOpenAiModels(baseUrl, token) : fetchAnthropicModels(baseUrl, token)
  const p = accountProvider(cur.provider)
  if (!p) return { ok: false, message: providerUnavailable(cur.provider) }
  if (!p.fetchCatalog) return { ok: false, message: `接入方式「${p.label}」(插件「${p.owner}」)不提供模型目录。` }
  try {
    return { ok: true, value: await p.fetchCatalog({ baseUrl, token }) }
  } catch (e) {
    return { ok: false, message: `插件「${p.owner}」拉目录失败:${e instanceof Error ? e.message : String(e)}` }
  }
}

/** 内置接入方式不查用量时的那句话。设置页在内置档不画「刷新用量」,这句只有直接调 IPC 的人看得到。 */
export const BUILTIN_NO_USAGE = '内置的接入方式不查用量 —— Anthropic 兼容接口里没有这条端点。要看用量,把「接入方式」换成提供用量的插件。'

async function fetchUsageFor(cur: Account, baseUrl: string, token: string): Promise<FetchResult<GatewayUsageValue>> {
  if (!cur.provider) return { ok: false, message: BUILTIN_NO_USAGE }
  const p = accountProvider(cur.provider)
  if (!p) return { ok: false, message: providerUnavailable(cur.provider) }
  if (!p.fetchUsage) return { ok: false, message: `接入方式「${p.label}」(插件「${p.owner}」)不提供用量。` }
  try {
    return { ok: true, value: await p.fetchUsage({ baseUrl, token }) }
  } catch (e) {
    return { ok: false, message: `插件「${p.owner}」拉用量失败:${e instanceof Error ? e.message : String(e)}` }
  }
}

/** 同一账号 5 分钟内只自动刷一次——够让"这段对话花了多少"大致跟得上,又不会每轮都打。 */
const USAGE_REFRESH_THROTTLE_MS = 5 * 60_000
const usageRefreshedAt = new Map<string, number>()

/**
 * 一段会话真正结束(busy:false)时,顺手刷新一次这个账号的网关用量(§10 第 1 条,
 * 2026-08-31 拍板)。调用点见 `ipc-context.ts` 的 `makeSession`——那里已经算出了这段会话
 * 用的是哪个账号(`resolvedFor(...).accountId`),不用在这儿重新解析一遍。
 *
 * 只对 `kind:'gateway'` 有意义:订阅账号的用量走会话内的 `rate_limit_event` 推送(§4),
 * 这条管不到、也不该管(手动按钮那条已经把这句话说给用户听了,这里默默跳过就好,
 * 不是用户主动点的操作,不该弹错误)。
 *
 * ⚠️ 节流戳**在真正打请求之前**就写下——包括即将因为"没有令牌"提前退出的那几种情况都算
 * 一次尝试。这跟 `throttleAsync`(agent-helpers.ts)"失败也进缓存"是同一条哲学:宁可等一个
 * 节流窗口再试,也不要因为一个持续失败的账号每轮对话都白打一次。
 */
export async function maybeRefreshGatewayUsageOnTurnEnd(accountId: string): Promise<void> {
  const cur = accountRecord(accountId)
  if (!cur || cur.kind !== 'gateway' || !cur.baseUrl) return
  const last = usageRefreshedAt.get(accountId) ?? 0
  if (Date.now() - last < USAGE_REFRESH_THROTTLE_MS) return
  usageRefreshedAt.set(accountId, Date.now())
  const token = getAccountToken(accountId)
  if (!token) return
  const r = await fetchUsageFor(cur, cur.baseUrl, token)
  if (r.ok) setAccountUsage(accountId, { kind: 'gateway', fetchedAt: Date.now(), ...r.value })
}
