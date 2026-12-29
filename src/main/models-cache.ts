// 模型下拉的**冷启动兜底**:每个账号最近一次 `supportedModels()` 问到的真单子,按账号存一份。
//
// 为什么需要这么一份东西(2026-10-23 用户实测报的):新建会话时模型菜单里是**四行**
// (`shared/agent-choices.ts` 里手写的 `FALLBACK_MODELS`,名字还停在 Fable 5 / Haiku 4.5),
// 一发消息、会话建起来就换成**十二行**真的。两张单子不一样这件事本身就够难受了,更要命的是
// 新建会话那一刻你**选不到**真实存在的那些档(Opus 5.5 / Sonnet 5.5 / Haiku 5.5 都不在那四行里)。
//
// 根子在于单子的地面真相是 `Query.supportedModels()`,而那个方法**要一段活会话才答得出来**
// —— 和斜杠命令清单是同一类问题,所以这份缓存照着 `commands-cache.ts` 写,规矩也一样:
//
// ⚠️ 这份缓存**可能是过时的**(账号的 entitlement 变了、CLI 升级加了新模型,而我们还没跟它
//    建过会话)。判据是:活会话一答出来,立刻整体换成它 —— 缓存只活到那一刻。
//
// ── 为什么按**账号**存 ───────────────────────────────────────────────────────
//
// 模型名的命名空间属于账号(§3.2b):订阅席位答的是 `opus`/`opus[1m]` 这套 SDK alias,网关账号
// 的目录里则是 `tencent/glm-5` 这种自定义名字。存一份全局的,等于让后建的那段会话覆盖掉前一段,
// 而菜单里列出的模型在这个账号上根本不存在 —— 选中了会在真发消息那一刻 400(§3.2b 实测过)。
//
// ⚠️ 网关账号其实走不到这儿:`modelListFor` 对它是**目录优先**(账号自己的 `modelCatalog` 才是
//    权威,活会话答的那份是 CLI 内置目录、在网关下整张都是假的)。这份缓存实际只对订阅账号
//    起作用。仍然按账号分桶,是因为一台机器上可以同时挂好几个订阅账号(不同席位、不同
//    entitlement),它们的单子**不一定一样**。

import { app } from 'electron'
import { join } from 'node:path'
import type { ModelChoice } from '../shared/agent'
import { readJson, writeJsonAtomic } from './store-file'

/** 解析不出账号 id 时的桶(没有账号表的旧配置、或者 `effectiveAccount` 答不出来)。 */
export const UNKNOWN_ACCOUNT_KEY = 'default'

interface CachedModels {
  models: ModelChoice[]
  /** ISO —— 这一份是哪一刻问到的。 */
  at: string
}

type CacheFile = Record<string, CachedModels>

/** 进程内的一份,省得每次读盘。盘上那份是给**重启之后**用的。 */
let memo: CacheFile | null = null

function cachePath(): string {
  return join(app.getPath('userData'), 'account-models.json')
}

/**
 * 逐条洗 —— 盘上这份是上一个版本写的、也可能被人手改过。
 *
 * ⚠️ `name` 为空的行**整条丢掉**,不补一个编出来的名字:这份缓存的全部意义就是"原样显示
 * SDK 说了什么"(见 agent-choices.ts 文件头那条线),补一个假名字正是要删掉的那层东西。
 * `id` 可以是空串 —— 那是「不指定模型」那一行的合法 id。
 */
function coerce(raw: unknown): CacheFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: CacheFile = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue
    const list = (val as { models?: unknown }).models
    if (!Array.isArray(list)) continue
    const models = list
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
      .filter((m) => typeof m['id'] === 'string' && typeof m['name'] === 'string' && !!m['name'])
      .map((m) => ({
        id: m['id'] as string,
        name: m['name'] as string,
        desc: typeof m['desc'] === 'string' ? m['desc'] : '',
        // ⚠️ `resolvedModel` 必须跟着存:`findModelChoice` 靠它把 canonical id 和 SDK alias
        //    对上(09-01/09-04/09-10 修了三次才长出来那层)。漏了这个字段,缓存那一份单子
        //    会"一行都不打勾",和 10-22 iOS 那个 bug 一模一样。
        ...(typeof m['resolvedModel'] === 'string' && m['resolvedModel'] ? { resolvedModel: m['resolvedModel'] } : {}),
        // 漏了的话,还没说过话的 Codex 标签上看不到 Fast 开关(那时单子来自这份缓存)。
        ...(typeof m['fast'] === 'string' && m['fast'] ? { fast: m['fast'] } : {})
      }))
    if (models.length === 0) continue
    const at = (val as { at?: unknown }).at
    out[key] = { models, at: typeof at === 'string' ? at : '' }
  }
  return out
}

function load(): CacheFile {
  if (!memo) memo = readJson(cachePath(), coerce)
  return memo
}

/**
 * 记下一个账号最近问到的单子。**整体替换**。
 *
 * 永不抛 —— 写不下去顶多是下次冷启动退回那四行写死的,不该把一段好好的会话带崩。
 * 空单子**不记**:那是"这一趟没问出来",记下去等于拿一次失败把上一份好数据抹掉。
 */
export function noteAccountModels(accountId: string, models: ModelChoice[]): void {
  if (models.length === 0) return
  const key = accountId || UNKNOWN_ACCOUNT_KEY
  const cache = load()
  const prev = cache[key]
  // 内容没变就不写盘 —— 每切一次 tab 都会问一趟,一天下来是几百次相同的写。
  if (prev && sameList(prev.models, models)) return
  cache[key] = { models, at: new Date().toISOString() }
  writeJsonAtomic(cachePath(), cache, false)
}

/**
 * 这个账号上一次问到的单子;没记过就是 `null`(≠ 记过一份空的)。
 *
 * `accountId` 缺席(老手机包 —— 2026-12-24 之前 `chat.models` 不说是哪一段对话,见 remote.ts 的头注)
 * 时交出**最近写的那一份**:桌面和手机同时连着同一台机器,手机那边问的就是这台电脑此刻
 * 在用的账号,拿最新的一份比拿那四行写死的近得多。⚠️ 这是个**近似**,不是真答案 ——
 * 一台机器上挂着两个账号、而手机那段会话绑的是另一个时会拿错。新手机包带上对话 id,走不到这一支。
 */
export function cachedAccountModels(accountId?: string): ModelChoice[] | null {
  const cache = load()
  if (accountId) return cache[accountId]?.models ?? null
  // ⚠️ `>=` 不是 `>`:`at` 只到毫秒,两个账号在同一毫秒里先后写入时字符串是**相等**的,
  //    用 `>` 会把更早那一桶留下。平手时取靠后的那个(JSON 对象保持插入序 ⇒ 后写的在后面),
  //    这才是"最近写的那一份"。单测 `账号 id 缺席 ⇒ 交出最近写的那一份` 当场抓到过。
  let best: CachedModels | undefined
  for (const entry of Object.values(cache)) if (!best || entry.at >= best.at) best = entry
  return best?.models ?? null
}

/**
 * 删一个账号时把它那份一起删掉。
 *
 * 不删的后果不是"多占几 KB":账号 id 会复用(删掉再建一个同 id 的),于是新账号的菜单会先
 * 显示旧账号的模型,而那些名字在新账号的命名空间里可能根本不存在 —— 同 `forgetEngineCommands`。
 */
export function forgetAccountModels(accountId: string): void {
  const cache = load()
  if (!(accountId in cache)) return
  delete cache[accountId]
  writeJsonAtomic(cachePath(), cache, false)
}

function sameList(a: ModelChoice[], b: ModelChoice[]): boolean {
  if (a.length !== b.length) return false
  return a.every((x, i) => {
    const y = b[i]
    return !!y && x.id === y.id && x.name === y.name && x.desc === y.desc && x.resolvedModel === y.resolvedModel && x.fast === y.fast
  })
}

/** 测试用:把进程内那一份丢掉,下次读盘。 */
export function _resetModelsCacheMemo(): void {
  memo = null
}
