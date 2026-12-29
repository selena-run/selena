import { describe, expect, it, vi } from 'vitest'
import type { CodexEngine } from './codex-engine'
import type { Model } from './codex-protocol.gen'
import { codexEffort, codexLightModel, codexModelChoices, codexModels, pickLightModel, supportedEfforts } from './codex-models'

const upTo = (top: string): string[] => {
  const all = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  return all.slice(0, all.indexOf(top) + 1)
}
const m = (model: string, description: string, top: string, over: Partial<Model> = {}): Model =>
  ({ id: model, model, description, hidden: false, isDefault: false, supportedReasoningEfforts: upTo(top).map((reasoningEffort) => ({ reasoningEffort, description: '' })), ...over }) as unknown as Model

/** 12-23 订阅账号 `model/list` 的原样说明(0.180.0)。 */
const CATALOG = [
  m('gpt-6.3-astra', 'Our most capable and intuitive model.', 'ultra', { isDefault: true }),
  m('gpt-6.2-sol', 'Fast, go-to model for coding and everyday work.', 'ultra'),
  m('gpt-6.1-terra', 'Efficient model that excels at visual understanding and computer use.', 'ultra'),
  m('gpt-6-sol', 'Legacy model for coding and everyday work.', 'ultra'),
  m('gpt-5.6-luna', 'Legacy fast model for simpler tasks.', 'max'),
  m('gpt-6-luna', 'Fast and affordable model for easier tasks.', 'max')
]

describe('codexEffort:Selena 的档位 → Codex 的档位', () => {
  it('Ultracode → ultra,「最高」→ max;模型不支持就取它支持的最高那档', () => {
    expect(codexEffort('low', true, upTo('ultra'))).toBe('ultra')
    expect(codexEffort('low', true, upTo('max'))).toBe('max')
    expect(codexEffort('max', false, upTo('ultra'))).toBe('max')
    expect(codexEffort('max', false, upTo('high'))).toBe('high')
    expect(codexEffort('max', false, ['low'])).toBe('low')
  })

  it('不知道模型支持到哪(网关、目录没拿到):落到 xhigh;其余档位原样', () => {
    expect(codexEffort('max', false)).toBe('xhigh')
    expect(codexEffort('low', true, [])).toBe('xhigh')
    expect(codexEffort('medium', false)).toBe('medium')
    expect(codexEffort(undefined, false)).toBeUndefined()
  })

  it('supportedEfforts:没选模型看默认那个;不认识的 → undefined', () => {
    expect(supportedEfforts(CATALOG, undefined)?.at(-1)).toBe('ultra')
    expect(supportedEfforts(CATALOG, 'gpt-6-luna')?.at(-1)).toBe('max')
    expect(supportedEfforts(CATALOG, 'deepseek')).toBeUndefined()
  })
})

describe('轻量模型', () => {
  it('按目录说明认,不要 legacy / 隐藏的;多个取版本最新;没有就不挑', () => {
    expect(pickLightModel(CATALOG)).toBe('gpt-6-luna')
    expect(pickLightModel([...CATALOG, m('gpt-10-luna', 'Fast and affordable model for easier tasks.', 'max')])).toBe('gpt-10-luna')
    expect(pickLightModel([m('x-luna', 'Affordable model for easier tasks.', 'max', { hidden: true }), ...CATALOG.slice(0, 5)])).toBeUndefined()
  })

  const engine = (account: unknown, list: () => Promise<unknown>): CodexEngine =>
    ({ request: vi.fn((method: string) => (method === 'account/read' ? Promise.resolve({ account }) : list())) }) as unknown as CodexEngine

  it('只在订阅登录时挑;目录问不到 → 不挑', async () => {
    const ok = async (): Promise<unknown> => ({ data: CATALOG })
    expect(await codexLightModel(engine({ type: 'chatgpt' }, ok))).toBe('gpt-6-luna')
    expect(await codexLightModel(engine({ type: 'apiKey' }, ok))).toBeUndefined()
    expect(await codexLightModel(engine(null, ok))).toBeUndefined()
    expect(await codexLightModel(engine({ type: 'chatgpt' }, () => Promise.reject(new Error('x'))))).toBeUndefined()
  })

  it('目录按引擎缓存;过期重问;失败不缓存', async () => {
    let fail = true
    const e = engine(null, async () => {
      if (fail) throw new Error('x')
      return { data: CATALOG }
    })
    await expect(codexModels(e, 0)).rejects.toThrow()
    fail = false
    await codexModels(e, 1)
    await codexModels(e, 2)
    expect(e.request).toHaveBeenCalledTimes(2)
    await codexModels(e, 11 * 60_000)
    expect(e.request).toHaveBeenCalledTimes(3)
  })
})

it('codexModelChoices:「默认」在最前,隐藏的不列,Fast 说明带上', () => {
  const fast = { serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }] } as unknown as Partial<Model>
  const list = codexModelChoices([m('a', 'A desc', 'max', { isDefault: true, displayName: 'Model A', ...fast }), m('b', '', 'max', { hidden: true }), m('c', 'C desc', 'max', { displayName: '' })])
  expect(list).toEqual([
    { id: '', name: '默认', desc: 'Codex 当前配置的默认模型', fast: '2x speed' },
    { id: 'a', name: 'Model A', desc: 'A desc', fast: '2x speed' },
    { id: 'c', name: 'c', desc: 'C desc' }
  ])
})
