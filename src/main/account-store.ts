// ─────────────────────────────────────────────────────────────────────────────
// 账号表 —— 「有哪些接入、烧谁的额度」那张表,住在磁盘上。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 设计文档 §6/§8(P1)。结构完全照抄 `harness-store.ts` 的套路(种子记录 +
// 内存缓存 + 去抖原子写),只是这张表的"内建记录"是**两条**种子账号(订阅 / 网关),而不是一条。
//
// 令牌在这里(不在 `model-config.ts`):账号是"烧谁的额度"的那个实体,网关令牌天然是账号的机密,
// 按 `accountId` 分桶。**没有自动迁移**(§10 第 9 条拍板推翻了 §7 原方案):不读老版本的
// `model-config.json`/`harnesses.json`/`model-secrets.json`,账号/网关地址/令牌一律由用户自己
// 在设置页配一遍。

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { secretBox } from './secret-box'
import { createSecretStore } from './secret-store'
import { createWriter, readJson, writeJsonAtomic } from './store-file'
import { ACCOUNT_PROVIDER_KEY_RE, MAX_ACCOUNT_SHORT_LEN, coerceAccount, isValidAccountId, needsBaseUrl, type Account, type AccountPatch } from '../shared/account'
import { DEFAULT_GATEWAY_ACCOUNT_ID, DEFAULT_SUBSCRIPTION_ACCOUNT_ID } from '../shared/model-config'

function accountsFile(): string {
  return join(app.getPath('userData'), 'accounts.json')
}

/**
 * 两条种子账号。**账号表不存在时必建**(见下面 `ensureSeedAccounts()`)——两种都建出来,这样
 * 第一次打开就能一键互切;也是 `DEFAULT_MODEL_CONFIG.accountId` 指向订阅这一条的兜底,必须有个
 * 真实记录接得住它。
 */
const SEED_ACCOUNTS: Account[] = [
  { id: DEFAULT_SUBSCRIPTION_ACCOUNT_ID, name: 'Claude 订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} },
  { id: DEFAULT_GATEWAY_ACCOUNT_ID, name: '自建网关', short: '网关', protocol: 'anthropic', kind: 'gateway', models: {} }
]

interface AccountStoreFile {
  accounts: Account[]
}

/** 整份文件的兜底:单条那一层(`coerceAccount`)在 shared,这一层管跨行不变式(id 去重)。 */
export function coerceAccountStore(raw: unknown): AccountStoreFile {
  const rows: unknown[] = Array.isArray((raw as Record<string, unknown> | null)?.['accounts'])
    ? ((raw as Record<string, unknown>)['accounts'] as unknown[])
    : []
  const out: Account[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    const a = coerceAccount(r)
    if (!a || seen.has(a.id)) continue
    seen.add(a.id)
    out.push(a)
  }
  return { accounts: out }
}

let cache: AccountStoreFile | null = null
let index = new Map<string, Account>()

const writer = createWriter(accountsFile, () => cache ?? { accounts: SEED_ACCOUNTS })

function reindex(): void {
  index = new Map((cache?.accounts ?? []).map((a) => [a.id, a]))
}

function persist(next: Account[]): void {
  cache = coerceAccountStore({ accounts: next })
  reindex()
  writer.schedule()
}

/**
 * 读表(带内存缓存)。**文件不存在时先种两条种子账号**(`ensureSeedAccounts()`)——幂等(靠
 * "accounts.json 存不存在"这一个 gate),真正的执行顺序由 `main/index.ts` 在
 * `registerIpcHandlers()` 之前再显式调一次兜底 —— 这里的调用是双保险,防哪天有代码在那之前就
 * 摸到了这张表。
 */
function load(): AccountStoreFile {
  if (cache) return cache
  const fresh = !existsSync(accountsFile())
  if (fresh) ensureSeedAccounts()
  cache = readJson(accountsFile(), coerceAccountStore)
  if (fresh && cache.accounts.length === 0) {
    // `ensureSeedAccounts()` 已经把两条种子写进 accounts.json 了;这里只是双保险(写盘因为
    // 某种原因没生效),别让表空着导致 DEFAULT_MODEL_CONFIG.accountId 指向一个不存在的账号。
    cache = coerceAccountStore({ accounts: SEED_ACCOUNTS })
    writer.schedule()
  }
  reindex()
  return cache
}

// ── 读 ────────────────────────────────────────────────────────────────────────
//
// `usage` 是内存态(见下面「用量快照」那一块),读表时现拼上去 —— 磁盘/index 那份 `Account`
// 本身永远不带这个字段(§6 的注释:落盘只落配置,不落这一刻查到的运行态)。

function withUsage(a: Account): Account {
  const u = usageCache.get(a.id)
  return u ? { ...a, usage: u } : a
}

export function listAccounts(): readonly Account[] {
  return load().accounts.map(withUsage)
}

export function accountRecord(id: string | undefined): Account | undefined {
  if (!id) return undefined
  load()
  const a = index.get(id)
  return a ? withUsage(a) : undefined
}

/** 某个协议下有哪些账号(§1.1③ 的协议过滤:引擎只能引用协议匹配的账号)。 */
export function accountsForProtocol(protocol: string): Account[] {
  return load().accounts.filter((a) => a.protocol === protocol)
}

// ── 写 ────────────────────────────────────────────────────────────────────────

export type AccountMutation = { ok: true; account: Account } | { ok: false; error: string }

/** 建一个账号。入参从 IPC 来,一律不可信。 */
export function createAccount(input: unknown): AccountMutation {
  const a = coerceAccount(input)
  if (!a) {
    const o = (input && typeof input === 'object' ? (input as Record<string, unknown>) : {}) as Record<string, unknown>
    if (!isValidAccountId(o['id'])) return { ok: false, error: 'id 只能是字母/数字/下划线/连字符,1–64 个字符' }
    if (typeof o['name'] !== 'string' || !o['name'].trim()) return { ok: false, error: '得给它起个名字' }
    return { ok: false, error: 'protocol/kind 必须是已知的值' }
  }
  if (accountRecord(a.id)) return { ok: false, error: `已经有一个叫 ${a.id} 的账号了` }
  persist([...load().accounts, a])
  return { ok: true, account: accountRecord(a.id) ?? a }
}

/** 改一个账号。身份三件套(id/protocol/kind)不能改 —— 协议决定了哪些引擎能引用它,换协议
 *  等于换了一个完全不同的实体,该删了重建。 */
export function updateAccount(id: string, patch: AccountPatch): AccountMutation {
  const cur = accountRecord(id)
  if (!cur) return { ok: false, error: '没有这个账号(可能刚被删掉)' }
  const merged: Account = { ...cur, models: { ...cur.models } }
  if (patch.name !== undefined) {
    const name = patch.name.trim()
    if (!name) return { ok: false, error: '名字不能空' }
    merged.name = name
  }
  if (patch.short !== undefined) {
    const short = patch.short.trim().slice(0, MAX_ACCOUNT_SHORT_LEN)
    if (short) merged.short = short
  }
  if (patch.baseUrl !== undefined) {
    if (patch.baseUrl && !needsBaseUrl(merged.protocol)) return { ok: false, error: '这种账号没有服务地址可填' }
    if (merged.kind !== 'gateway' && patch.baseUrl) return { ok: false, error: '只有网关账号能填服务地址' }
    if (patch.baseUrl === null || !patch.baseUrl.trim()) delete merged.baseUrl
    else merged.baseUrl = patch.baseUrl.trim()
  }
  if (patch.provider !== undefined) {
    if (patch.provider === null || !patch.provider) delete merged.provider
    else if (merged.kind !== 'gateway' || !needsBaseUrl(merged.protocol)) return { ok: false, error: '只有网关账号能选接入方式' }
    else if (!ACCOUNT_PROVIDER_KEY_RE.test(patch.provider)) return { ok: false, error: '接入方式的名字不对' }
    else merged.provider = patch.provider
  }
  if (patch.models) merged.models = { ...merged.models, ...patch.models }
  if (patch.pluginModels) merged.pluginModels = { ...merged.pluginModels, ...patch.pluginModels }
  const coerced = coerceAccount(merged)
  if (!coerced) return { ok: false, error: '改完之后这条配置不完整' }
  persist(load().accounts.map((a) => (a.id === id ? coerced : a)))
  return { ok: true, account: accountRecord(id) ?? coerced }
}

/**
 * 落盘缓存这个账号的模型目录(P3/网关接入,§3.2)。**不走 `AccountPatch`**——那条路是
 * 用户在设置页能编辑的字段,这一位是`account-ipc.ts` 拉完网关目录之后**代**用户写回的缓存,
 * 混进同一条 patch 语义只会让"我什么都没改,为什么账号记录变了"更难查。
 */
export function setAccountModelCatalog(id: string, catalog: Account['modelCatalog']): AccountMutation {
  const cur = accountRecord(id)
  if (!cur) return { ok: false, error: '没有这个账号(可能刚被删掉)' }
  const merged: Account = { ...cur, modelCatalog: catalog }
  delete merged.usage // withUsage() 会现拼回去;这里存的是磁盘记录,不该带内存态字段。
  persist(load().accounts.map((a) => (a.id === id ? merged : a)))
  return { ok: true, account: accountRecord(id) ?? merged }
}

/** 删一个账号。**这一层只查"表里有没有它"**——「还有谁在引用它」(全局默认/节点层/项目层/槽位)
 *  那道闸和 harness 的"还有项目绑着"是同一个理由:查引用要 import 别的 store,成环的风险留给
 *  IPC 层去处理(那里两个 store 都看得见)。 */
export function deleteAccount(id: string): { ok: true } | { ok: false; error: string } {
  const cur = accountRecord(id)
  if (!cur) return { ok: false, error: '没有这个账号' }
  persist(load().accounts.filter((a) => a.id !== id))
  usageCache.delete(id)
  return { ok: true }
}

// ── 用量快照(内存态,§6 的注释:从没人会把它写进 accounts.json)──────────────────────
//
// 和上面 `modelCatalog` 不一样:这一位**故意不落盘**。它是"这一刻查到的运行态"(订阅档是每回合
// 会话内推送的限流窗口,网关档是探一次网关就有的花费),重启 Selena 就该是空的、等下一次
// 真实来源重新报,而不是显示一份可能已经过期一整天的旧数字却不带任何"这是缓存"的信号。
const usageCache = new Map<string, Account['usage']>()

export function getAccountUsage(id: string): Account['usage'] {
  return usageCache.get(id)
}

export function setAccountUsage(id: string, snapshot: NonNullable<Account['usage']>): void {
  usageCache.set(id, snapshot)
}

/** 测试用:丢掉内存缓存,下次 `load()` 重新读盘。 */
export function __resetAccountStoreForTest(): void {
  cache = null
  index = new Map()
  usageCache.clear()
}

// ── 令牌(加密 sidecar,按 accountId 分桶;仿 `main/model-config.ts` 曾经按 harnessId 分桶那套)──
//
// 密钥盒读写这一层(path/available/read(enc)/write(enc)/decrypt(单值))下沉到了 `secret-store.ts`
// (P2-5)——这里只留这张表自己的形状(`accountId:name` 复合键)和令牌语义。

const secrets = createSecretStore('account-secrets.json')

const ACCOUNT_TOKEN_SECRET = 'token'

function accountSecretKey(accountId: string, name: string): string {
  return `${accountId}:${name}`
}

/** 某个账号的网关令牌(解密后,只在主进程用)。没设/解不开 → null。**没有"回落到别的账号"** ——
 *  §1.1④ 拆掉 `fallbackToLocal` 之后,账号是横切实体,不再需要"回落到某台默认引擎"这层间接。 */
export function getAccountToken(accountId: string): string | null {
  return secrets.decrypt(secrets.read()[accountSecretKey(accountId, ACCOUNT_TOKEN_SECRET)])
}

/** 存某个账号的令牌;空串 = 清除。安全存储不可用时返回 false。 */
export function setAccountToken(accountId: string, value: unknown): boolean {
  const v = typeof value === 'string' ? value.trim() : ''
  const enc = secrets.read()
  const key = accountSecretKey(accountId, ACCOUNT_TOKEN_SECRET)
  if (!v) delete enc[key]
  else {
    if (!secrets.available()) return false
    enc[key] = secretBox.encryptString(v).toString('base64')
  }
  return secrets.write(enc)
}

/** 账号令牌的状态(不含值)。给设置页的账号卡用。 */
export function accountTokenStatus(accountId: string): { hasToken: boolean; secureStorage: boolean } {
  return { hasToken: Boolean(secrets.read()[accountSecretKey(accountId, ACCOUNT_TOKEN_SECRET)]), secureStorage: secrets.available() }
}

// ── 首次启动种子 ──────────────────────────────────────────────────────────────
//
// 只在**账号表这张文件根本不存在**时跑一次(`load()` 的 `fresh` 分支)。**没有迁移**:不读、
// 不改、不备份老版本的 `model-config.json`/`harnesses.json`/`model-secrets.json`——那几份文件
// 里的 `baseUrl`/`source`/`modelOverride`/`gatewayToken` 一个字段都不会被自动带过来。账号、
// 网关地址、令牌,一律由用户自己在设置页配一遍(设计文档 §10 第 9 条拍板,
// 推翻了 §7 原本"自动迁移 + 一次性提示"的方案)。

/**
 * 幂等 gate 是"`accounts.json` 存不存在":这个函数在 `main/index.ts` 的
 * `registerIpcHandlers()` 之前会显式调一次,`account-store.load()` 的 `fresh` 分支里也调一次
 * (双保险,防哪天有代码在 index.ts 那个点之前就摸到了这张表)——**只有第一次真正生效**,
 * 之后每次调用都在文件已存在时直接返回。
 */
export function ensureSeedAccounts(): void {
  if (existsSync(accountsFile())) return
  writeJsonAtomic(accountsFile(), { accounts: SEED_ACCOUNTS })
}
