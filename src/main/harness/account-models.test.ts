import { describe, expect, it } from 'vitest'
import type { Account } from '../../shared/account'
import { accountModelChoices, accountSlotModel } from './account-models'

const key = (over: Partial<Account> = {}): Account => ({ id: 'k', name: 'k', short: 'k', protocol: 'cursor', kind: 'gateway', models: {}, ...over })

describe('账号上写着的模型', () => {
  it('各格写了什么用什么,没写交给引擎;排期没写跟秘书', () => {
    const a = key({ models: { main: ' m1 ', butler: 'b1' } })
    expect(accountSlotModel('cursor', a, 'main')).toBe('m1')
    expect(accountSlotModel('cursor', a, 'schedule')).toBe('b1')
    expect(accountSlotModel('cursor', key(), 'main')).toBeUndefined()
  })

  it('★ 别的引擎的账号不认:Codex 的模型名不能发给 Grok Build', () => {
    const cx = key({ protocol: 'openai', models: { main: 'gpt-6-sol' } })
    expect(accountSlotModel('cursor', cx, 'main')).toBeUndefined()
    expect(accountModelChoices('cursor', cx)).toBeNull()
    expect(accountSlotModel('codex', cx, 'main')).toBe('gpt-6-sol')
  })

  it('key 账号:拉过目录用目录,没拉过列各格写的;官方登录去问引擎', () => {
    const a = key({ models: { main: 'm1', butler: 'm1', review: 'm2' } as Account['models'] })
    expect(accountModelChoices('cursor', a)!.map((m) => m.id)).toEqual(['', 'm1', 'm2'])
    expect(accountModelChoices('cursor', { ...a, modelCatalog: { fetchedAt: 1, items: [{ id: 'x' }, { id: 'y' }] } as Account['modelCatalog'] })!.map((m) => m.id)).toEqual(['', 'x', 'y'])
    expect(accountModelChoices('cursor', key({ kind: 'subscription' }))).toBeNull()
    expect(accountModelChoices('cursor', undefined)).toBeNull()
  })
})
