// ─────────────────────────────────────────────────────────────────────────────
// Cursor 的模型目录:给人选的单子、默认模型、推理档怎么映射
// ─────────────────────────────────────────────────────────────────────────────
//
// SDK 要求本机会话**必须**给模型,所以「默认」得由 Selena 挑一个:目录里有 auto 就用它,没有就用最新的 Composer。
//
// 推理强度没有统一参数,各模型在 `parameters` 里自己列(id 叫什么、有哪几档都不一样)。这里按名字认出管推理的那个,
// 把 Selena 的档位对到它的取值上;认不出就不带,用模型自己的默认。
//
// R7:不许 import electron。

import type { AgentEffort, ModelChoice } from '../../../shared/agent'
import type { CursorModelItem, CursorModelRef } from './cursor-protocol'

/** 目录一直拿不到时用的模型(SDK 自己的文档和示例都用它)。 */
export const CURSOR_FALLBACK_MODEL = 'composer-2'

const EFFORT_PARAM = /effort|reasoning|thinking/i

/** 从低到高。取值里认得的才算。 */
const LADDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const rank = (v: string): number => LADDER.indexOf(v.toLowerCase().replace(/[-_\s]/g, '').replace(/^extrahigh$/, 'xhigh'))

export const findCursorModel = (models: readonly CursorModelItem[], id: string | undefined): CursorModelItem | undefined =>
  id ? models.find((m) => m.id === id || m.aliases?.includes(id)) : undefined

export function defaultCursorModel(models: readonly CursorModelItem[] | undefined): string {
  if (!models?.length) return CURSOR_FALLBACK_MODEL
  const auto = models.find((m) => /^(auto|default)$/i.test(m.id))
  if (auto) return auto.id
  const composer = models.filter((m) => /^composer/i.test(m.id)).sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }))
  // `composer-2` 和 `composer-2-fast` 都有时要不带后缀的那个。
  const plain = composer.filter((m) => /^composer-[\d.]+$/i.test(m.id))
  return (plain[0] ?? composer[0] ?? models[0]).id
}

/** 起名、打标签这类小活用哪个:名字上写明是轻量的,没有就用默认。 */
export function lightCursorModel(models: readonly CursorModelItem[] | undefined): string {
  const light = (models ?? []).filter((m) => /fast|mini|flash|haiku|nano|lite/i.test(m.id))
  const own = light.find((m) => /^composer/i.test(m.id))
  return own?.id ?? defaultCursorModel(models)
}

/** 这个模型管推理的那个参数,和 Selena 的档位对上的取值。 */
export function effortParams(model: CursorModelItem | undefined, effort: AgentEffort | undefined, ultra: boolean): Array<{ id: string; value: string }> {
  const want = ultra ? 'ultra' : effort
  if (!want || !model?.parameters) return []
  for (const p of model.parameters) {
    if (!EFFORT_PARAM.test(p.id)) continue
    const values = (p.values ?? []).map((v) => v.value).filter((v) => rank(v) >= 0).sort((a, b) => rank(a) - rank(b))
    if (values.length === 0) continue
    const at = rank(want)
    // 没有正好这一档就取不超过它的最高一档;比最低的还低,取最低的(但不取「关」)。
    const below = values.filter((v) => rank(v) <= at)
    const on = values.filter((v) => rank(v) >= rank('low'))
    const pick = below.filter((v) => rank(v) >= rank('low')).at(-1) ?? on[0] ?? values.at(-1)
    return pick ? [{ id: p.id, value: pick }] : []
  }
  return []
}

export function cursorModelRef(models: readonly CursorModelItem[] | undefined, id: string | undefined, effort: AgentEffort | undefined, ultra: boolean): CursorModelRef {
  const model = id || defaultCursorModel(models)
  const params = effortParams(findCursorModel(models ?? [], model), effort, ultra)
  return { id: model, ...(params.length ? { params } : {}) }
}

/** 目录 → 给人选的单子,最前面一行「默认」。 */
export function cursorModelChoices(models: readonly CursorModelItem[]): ModelChoice[] {
  const d = defaultCursorModel(models)
  const name = (m: CursorModelItem | undefined): string => m?.displayName || m?.id || d
  return [
    { id: '', name: '默认', desc: `没选时用 ${name(findCursorModel(models, d))}` },
    ...models.map((m) => ({ id: m.id, name: name(m), desc: m.description ?? '' }))
  ]
}
