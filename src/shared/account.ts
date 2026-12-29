// ─────────────────────────────────────────────────────────────────────────────
// Account = 接入,烧谁的额度 —— 独立实体,被引擎按 id 引用(可多台共用)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 设计文档 §6 的数据形状。三条硬的:
//  · **账号 ≠ 凭据**(§1.1①)。这里只描述"用谁的额度",令牌本身仍在 main 的 safeStorage 里,
//    按 `accountId` 分桶(`main/account-store.ts` 的 `getAccountToken`),永不出现在这个文件的
//    任何类型里 —— 这个文件两端(main/renderer)都能 import。
//  · **协议过滤**(§1.1③):引擎只能引用 `protocol` 匹配的账号,UI 下拉要照 `protocol` 过滤,
//    不匹配的账号**直接不出现**,不是灰掉再报错。
//  · **模型名的命名空间属于账号**(§3.2b):两个账号(订阅 / 网关)的模型名空间完全不相交,
//    所以 `models` 挂在账号身上而不是全局 —— 切账号自动带着换整套模型名。

import type { ModelSlot } from './model-config'
import { DEFAULT_SMALL_MODEL, MAX_BASE_URL_LEN, MAX_MODEL_ID_LEN, MODEL_SLOTS, SMALL_MODEL_SLOTS } from './model-config'
import type { AccountUsage } from './agent'

// 定义在叶子 engine-types.ts(见那儿的文件头:留在这里 engines.ts 一 import 就成环)。
export type { AccountProtocol } from './engine-types'
import type { AccountProtocol } from './engine-types'

/** `subscription` = 订阅席位(设备/节点各自登录);`gateway` = 自建的 OpenAI 兼容网关(一把 key 走 wire)。 */
export type AccountKind = 'subscription' | 'gateway'

/**
 * 「这个账号的这一格不填,会落到哪个模型」—— 没有默认就是 `undefined`(= 不传 `Options.model`,
 * 把决定权交给 Claude Code 自己的内置兜底)。名单和常量见 {@link SMALL_MODEL_SLOTS}。
 *
 * ⚠️ **只对 `kind:'subscription'`**。网关档必须保持 `undefined`:官方模型名在网关的命名空间里
 * 压根不存在(实测 `model:"claude-opus-5"` → `400 Invalid model name`),替它填一个它不认的
 * 名字,等于把"没配置"这个**可提示**的状态换成一次静默 400。
 *
 * 住在 shared 是因为**两端都要**:主进程 `resolveModel()` 按它兜底,设置页的槽位格子按它决定
 * "空着"该显示成警告(真没配)还是一句默认(有人接得住)。两边各写一遍的下场是某天 UI 说
 * 「还没选模型」而实际上跑的是 Haiku。放在这个文件(而不是 `model-config.ts`)只是依赖方向:
 * 它要吃 `AccountKind`,而账号 → 配置是允许的那一个方向。
 */
export function slotDefaultModel(kind: AccountKind, slot: ModelSlot): string | undefined {
  if (kind !== 'subscription') return undefined
  return SMALL_MODEL_SLOTS.includes(slot) ? DEFAULT_SMALL_MODEL : undefined
}

/** 合法账号 id。和 `HARNESS_ID_RE` 同一条理由:不含 `:`(机密分桶的分隔符),长度封顶(进文件名)。 */
export const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** 插件 id(同 shared/plugins.ts 的清单校验)。 */
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/

export const MAX_ACCOUNT_NAME_LEN = 60
/** 短名的长度上限。composer chip 的账号格实测 30.7px 才够放两三个汉字(§5.2),封顶给宽松一点。 */
export const MAX_ACCOUNT_SHORT_LEN = 12

/** §3.2 拉回来的模型目录一条。`contextWindow`/`inputPrice` 只有部分模型有,UI 要能显示"未知"。 */
export interface AccountModelCatalogItem {
  id: string
  contextWindow?: number
  inputPrice?: number
}

/** 落盘缓存的模型目录,带抓取时间(过期了 UI 上标出来,§3.2)。 */
export interface AccountModelCatalog {
  fetchedAt: number
  items: AccountModelCatalogItem[]
}

/**
 * 两种 kind 的用量**不能压成同一个形状**(§6 那条大注释)。订阅是一组窗口
 * (`shared/agent.ts` 的 `AccountUsage`,直接复用不另造);网关是一个「已花 / 分母」,
 * 分母可能查不到(§3.3 实测:key 层没有预算,分母在 user 层级)。
 */
export type AccountUsageSnapshot =
  | {
      kind: 'subscription'
      fetchedAt: number
      /** 订阅是每台机各自登录、各自限流(§1.1①)⇒ 不标节点的百分比是无量纲的,这一位必填。 */
      nodeId: string
      snapshot: AccountUsage
    }
  | {
      kind: 'gateway'
      fetchedAt: number
      spent: number
      /** `null` = 查不到分母 ⇒ 只显示金额,⛔ 不画百分比条,不编一个分母(§3.3 实测)。 */
      limit: number | null
      /** 网关回包里的 `budget_duration`,实测 `'1mo'`。展示用,不解析。 */
      window: string
      resetAt: string | null
    }

export interface Account {
  id: string
  name: string
  /** 设置行和 composer chip 上显示的短名(§5.1/§5.2 的宽度前提)。 */
  short: string
  protocol: AccountProtocol
  kind: AccountKind
  /** `kind:'gateway'` 才有,而且只有要填地址的协议才有(见 {@link needsBaseUrl})。订阅档恒空。 */
  baseUrl?: string
  /**
   * `kind:'gateway'` 才有:这个网关的模型目录 / 用量由哪个插件来拉(`<插件 id>/<接入方式 id>`,
   * 插件的 `account.provider`)。不填 = 核心内置那套。插件没在跑时这一位照留(装回来接着用),
   * 只是刷新目录 / 用量会说「插件没在跑」。
   */
  provider?: string
  /** 槽位 → 模型 id,**用这个账号自己命名空间里的名字**(§3.2b)。 */
  models: Partial<Record<ModelSlot, string>>
  /** 给某个插件的 AI 会话(能力 `agent.read`)单独选的模型:插件 id → 模型 id。没有这一项 = 按 `pluginModelDefault`。 */
  pluginModels?: Record<string, string>
  modelCatalog?: AccountModelCatalog
  usage?: AccountUsageSnapshot
}

/**
 * 改一个账号时能改的字段(IPC 载荷,同 `HarnessPatch` 的分工:身份/kind/protocol 建好之后不能改,
 * 要换只能删了重建 —— 账号 id 是引擎 `accountId` 引用、机密分桶的键)。
 *
 * `models` 是**按槽位合并**,不是整份替换(同 `ModelOverride.models` 曾经的教训:整份替换会让
 * "只想改一格"连带把其余槽位钉死在这一刻的值上)。
 */
export interface AccountPatch {
  name?: string
  short?: string
  /** `null` = 清空(回到订阅档那种没有服务地址的状态);缺席 = 不动。 */
  baseUrl?: string | null
  /** `null` = 改回核心内置;缺席 = 不动。只有网关账号能设。 */
  provider?: string | null
  models?: Partial<Record<ModelSlot, string>>
  /** 按插件合并;空串 = 恢复默认。 */
  pluginModels?: Record<string, string>
}

/** 插件接入方式的键:`<插件 id>/<接入方式 id>`。 */
export const ACCOUNT_PROVIDER_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9_-]{1,40}$/

/**
 * 插件登记的一种接入方式(能力 `account.provider`),设置页和登录框拿来画的那份。**不带**任何函数和令牌。
 *
 * - `kind:'gateway'`:网关账号可以在设置里选它,之后「刷新模型目录 / 用量」由插件来拉(插件只拿得到
 *   **选了它的那几个账号**的地址和令牌)。
 * - `login`:登录框里多一颗按钮,点了由插件自己开终端 / 浏览器完成登录。
 */
export interface AccountProviderView {
  key: string
  plugin: string
  /** 插件清单里的名字。 */
  owner: string
  label: string
  kind: AccountKind
  catalog: boolean
  usage: boolean
  login?: { label: string }
}


const PROTOCOLS: readonly AccountProtocol[] = ['anthropic', 'openai', 'cursor']

/** 这种协议的 key 账号要不要填服务地址(连带「接入方式」)。Cursor 的 key 只认它自己的官方服务,没有地址可填。 */
export function needsBaseUrl(protocol: AccountProtocol): boolean {
  return protocol !== 'cursor'
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

/** 合法账号 id 吗。 */
export function isValidAccountId(id: unknown): id is string {
  return typeof id === 'string' && ACCOUNT_ID_RE.test(id)
}

/**
 * 一条记录的兜底。**返回 undefined = 这一行整条丢掉**(store 会跳过它),口径同
 * `coerceHarness`:id 非法、name 空、protocol/kind 不认,这条记录就没法用来建 env,
 * 留着只会在选中它的那一刻才炸。
 */
export function coerceAccount(raw: unknown): Account | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  if (!isValidAccountId(o['id'])) return undefined
  const name = str(o['name'], MAX_ACCOUNT_NAME_LEN)
  if (!name) return undefined
  const protocol = PROTOCOLS.find((p) => p === o['protocol'])
  if (!protocol) return undefined
  const kind: AccountKind | undefined = o['kind'] === 'subscription' || o['kind'] === 'gateway' ? o['kind'] : undefined
  if (!kind) return undefined
  const a: Account = { id: o['id'], name, short: str(o['short'], MAX_ACCOUNT_SHORT_LEN) || name.slice(0, MAX_ACCOUNT_SHORT_LEN), protocol, kind, models: {} }
  if (kind === 'gateway' && needsBaseUrl(protocol)) {
    const baseUrl = str(o['baseUrl'], MAX_BASE_URL_LEN)
    if (baseUrl) a.baseUrl = baseUrl
    if (typeof o['provider'] === 'string' && ACCOUNT_PROVIDER_KEY_RE.test(o['provider'])) a.provider = o['provider']
  }
  if (o['models'] && typeof o['models'] === 'object') {
    const src = o['models'] as Record<string, unknown>
    for (const slot of MODEL_SLOTS) {
      if (slot in src) a.models[slot] = str(src[slot], MAX_MODEL_ID_LEN)
    }
  }
  if (o['pluginModels'] && typeof o['pluginModels'] === 'object') {
    const own = Object.entries(o['pluginModels'] as Record<string, unknown>)
      .map(([id, m]) => [id, str(m, MAX_MODEL_ID_LEN)] as const)
      .filter(([id, m]) => PLUGIN_ID_RE.test(id) && m)
    if (own.length) a.pluginModels = Object.fromEntries(own)
  }
  if (o['modelCatalog'] && typeof o['modelCatalog'] === 'object') {
    const mc = o['modelCatalog'] as Record<string, unknown>
    const fetchedAt = typeof mc['fetchedAt'] === 'number' ? mc['fetchedAt'] : 0
    const items = Array.isArray(mc['items'])
      ? mc['items']
          .filter((it): it is Record<string, unknown> => !!it && typeof it === 'object')
          .map((it) => {
            const id = str(it['id'], MAX_MODEL_ID_LEN)
            const item: AccountModelCatalogItem = { id }
            if (typeof it['contextWindow'] === 'number' && Number.isFinite(it['contextWindow'])) item.contextWindow = it['contextWindow']
            if (typeof it['inputPrice'] === 'number' && Number.isFinite(it['inputPrice'])) item.inputPrice = it['inputPrice']
            return item
          })
          .filter((it) => it.id)
      : []
    if (fetchedAt > 0 && items.length > 0) a.modelCatalog = { fetchedAt, items }
  }
  // usage 是主进程自己按 kind 写回的运行态快照,不经这条"从磁盘/IPC 读一条记录"的兜底路径 ——
  // 它的形状是可辨识联合,靠字符串字段猜 kind 去兜一份 UNTRUSTED 输入不值得,而且从没人会把它
  // 写进 accounts.json(§6 的 `usage?` 是内存态,落盘只落账号本身那几件配置)。
  return a
}
