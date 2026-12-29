// ─────────────────────────────────────────────────────────────────────────────
// Codex 的模型目录(`model/list`)里能用来做决定的两件事:推理档支持到哪、哪个是省额度的轻量模型
// ─────────────────────────────────────────────────────────────────────────────
//
// 12-23 订阅账号实测(0.180.0):每个模型带 `supportedReasoningEfforts` —— astra / sol / terra 到 `ultra`,
// luna 到 `max`;不支持的档位发过去是 400。目录按引擎缓存,只在真要用的时候问一次。
//
// 网关账号的 `model/list` 回的是 Codex 内置的 OpenAI 目录(见 codex-one-shot 的 codexAccountModels),和网关上的
// 模型对不上:调用方在网关账号下不该来问这里。
//
// R7:不许 import electron。

import type { AgentEffort, ModelChoice } from '../../../shared/agent'
import type { CodexEngine } from './codex-engine'
import type { GetAccountResponse, Model, ModelListResponse } from './codex-protocol.gen'

/** 目录缓存多久。模型上新 / 换登录之后最多晚这么久认得。 */
const TTL_MS = 10 * 60_000

/** 发一句之前顺手问的那几样(模型目录、技能单子)最多等多久;等不到就按不知道处理,不挡这一轮。 */
const LOOKUP_WAIT_MS = 3_000

const cache = new WeakMap<CodexEngine, { at: number; models: Promise<Model[]> }>()

/** 这台引擎的模型目录(含隐藏的)。失败不缓存,抛给调用方。 */
export function codexModels(engine: CodexEngine, now: number = Date.now()): Promise<Model[]> {
  const hit = cache.get(engine)
  if (hit && now - hit.at < TTL_MS) return hit.models
  const models = engine.request<ModelListResponse>('model/list', { limit: 100 }).then((r) => r.data)
  cache.set(engine, { at: now, models })
  models.catch(() => {
    if (cache.get(engine)?.models === models) cache.delete(engine)
  })
  return models
}

/** Selena 的「最高」/「Ultracode」依次想要的 Codex 档,第一个支持的就是它。 */
const ULTRA_ORDER = ['ultra', 'max', 'xhigh', 'high']
const MAX_ORDER = ['max', 'xhigh', 'high']

/** 这一档要不要先知道模型支持到哪(只有最高两档要问)。 */
export const effortNeedsModel = (e: AgentEffort | undefined, ultra: boolean): boolean => ultra || e === 'max'

/**
 * Selena 的 effort → Codex 的 ReasoningEffort。
 *
 * Ultracode → `ultra`:Codex 官方说明是「Maximum reasoning with automatic task delegation」,和 Selena 那一档
 * (最高推理 + 自己派活)是同一个意思。`supported` 缺席 = 不知道(网关账号、目录没拿到)⇒ 落到 xhigh ——
 * 不支持的档位是 400,宁可低一档也别让这一轮发不出去。
 */
export function codexEffort(e: AgentEffort | undefined, ultra: boolean, supported?: readonly string[]): string | undefined {
  if (!effortNeedsModel(e, ultra)) return e
  if (!supported || supported.length === 0) return 'xhigh'
  return (ultra ? ULTRA_ORDER : MAX_ORDER).find((x) => supported.includes(x)) ?? supported[supported.length - 1]
}

/** 目录里这个模型支持的档位;`model` 缺席 = 默认模型。找不到 → undefined(当不知道处理)。 */
export function supportedEfforts(models: readonly Model[], model: string | undefined): string[] | undefined {
  return findModel(models, model)?.supportedReasoningEfforts.map((x) => x.reasoningEffort)
}

/**
 * 这个模型的 Fast 档(没有 → undefined)。12-23 订阅实测(0.180.0):目录里每个模型的 `serviceTiers` 都是一条
 * `{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }`,倍数按模型不同。
 */
export const fastTierOf = (m: Model | undefined): Model['serviceTiers'][number] | undefined => m?.serviceTiers?.find((t) => t.id === 'priority' || /^fast$/i.test(t.name))

/** 目录里的一个模型;`model` 缺席 = 默认模型。 */
export const findModel = (models: readonly Model[], model: string | undefined): Model | undefined =>
  model ? models.find((x) => x.model === model || x.id === model) : models.find((x) => x.isDefault)

/**
 * 给起名 / 打标签这类小活挑一个轻量模型。按目录自己的说明认(「affordable」「easier / simpler tasks」),
 * 不写死名字 —— 名字带版本号,写死的那个过几个月就成了「Legacy」。标着 legacy / previous 的不要;剩下的取版本最新的。
 */
export function pickLightModel(models: readonly Model[]): string | undefined {
  const light = models.filter((m) => !m.hidden && /\b(affordable|easier|simpler|lightweight)\b/i.test(m.description) && !/\b(legacy|previous)\b/i.test(m.description))
  return light.sort((a, b) => b.model.localeCompare(a.model, 'en', { numeric: true }))[0]?.model
}

/** 省额度的小活在这台引擎上用哪个模型:只有 ChatGPT 订阅登录才挑(API key / 网关上不知道有没有这个模型)。 */
export async function codexLightModel(engine: CodexEngine): Promise<string | undefined> {
  try {
    const acc = await engine.request<GetAccountResponse>('account/read', { refreshToken: false })
    if (acc.account?.type !== 'chatgpt') return undefined
    return pickLightModel(await codexModels(engine))
  } catch {
    return undefined
  }
}

/** 等一个顺手问的东西:失败、或者 {@link LOOKUP_WAIT_MS} 内没回来 → undefined。 */
export async function settled<T>(p: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), LOOKUP_WAIT_MS)))
  try {
    return await Promise.race([p, late])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** 目录 → 给人选的单子:隐藏的不列,最前面一行「默认」= 不指定。会话里的模型菜单和设置页共用。 */
export function codexModelChoices(models: readonly Model[]): ModelChoice[] {
  const row = (m: Model | undefined, base: ModelChoice): ModelChoice => {
    const fast = fastTierOf(m)
    return { ...base, ...(fast ? { fast: fast.description || fast.name } : {}) }
  }
  return [
    row(findModel(models, undefined), { id: '', name: '默认', desc: 'Codex 当前配置的默认模型' }),
    ...models.filter((m) => !m.hidden).map((m) => row(m, { id: m.model, name: m.displayName || m.model, desc: m.description }))
  ]
}
