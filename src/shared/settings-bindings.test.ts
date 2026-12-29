import { describe, it, expect } from 'vitest'
import { firstDefined, resolveChain, resolveMain, resolveSlot } from './settings-bindings'
import { defaultModelConfig } from './model-config'

describe('firstDefined', () => {
  it('挑第一个不是 undefined 的值', () => {
    expect(firstDefined(undefined, undefined, 3, 5)).toBe(3)
    expect(firstDefined(1, 2)).toBe(1)
    expect(firstDefined(undefined, undefined)).toBeUndefined()
  })
  // 回归:§6.5.6 那条 ⚠️——不能写成 `??`,0 和 '' 是合法的"这一层设过"的值。
  it('0 / \'\' 是合法值,不会被当成"没给"跳过', () => {
    expect(firstDefined(undefined, 0, 5)).toBe(0)
    expect(firstDefined(undefined, '', 'x')).toBe('')
  })
})

describe('resolveChain', () => {
  const base = { ...defaultModelConfig(), accountId: 'global-acc', compactWindow: 150_000, permissions: { allow: [], deny: ['G'] } }

  it('没有任何覆盖 → 原样是全局', () => {
    const r = resolveChain([undefined, undefined], base)
    expect(r).toEqual({ accountId: 'global-acc', compactWindow: 150_000, perm: { allow: [], deny: ['G'] } })
  })

  it('accountId / compactWindow 替换:近的赢,第一个给了值的层生效', () => {
    const r = resolveChain([{ accountId: 'near' }, { accountId: 'far', compactWindow: 999 }], base)
    expect(r.accountId).toBe('near') // 近层赢
    expect(r.compactWindow).toBe(999) // 近层没提,落到远层
  })

  it('compactWindow: 0(显式关闭)是合法值,不会被 firstDefined 跳过', () => {
    const r = resolveChain([{ compactWindow: 0 }], base)
    expect(r.compactWindow).toBe(0)
  })

  // 回归:设计文档 §6.5.2/§9.1——放行名单必须是并集,不能因为某一层
  // 单独配过就让上层的 deny 消失(方向是静默变松,是这次改动认定的真 bug)。
  it('★ permissions 是链上每一层的并集,不是替换 —— 全局 deny 永远在', () => {
    const r = resolveChain(
      [
        { accountId: 'near', permissions: { allow: ['near-allow'], deny: [] } },
        { permissions: { allow: [], deny: ['far-deny'] } }
      ],
      base
    )
    expect(r.perm.deny).toEqual(expect.arrayContaining(['G', 'far-deny']))
    expect(r.perm.allow).toContain('near-allow')
  })

  it('并集去重(两层都提到同一条规则,只出现一次)', () => {
    const r = resolveChain([{ permissions: { allow: [], deny: ['G'] } }], base)
    expect(r.perm.deny).toEqual(['G'])
  })
})

describe('resolveMain — 项目 → 节点 → 全局(main 槽位没有 bySlot 那一层,§10.5)', () => {
  const base = { ...defaultModelConfig(), accountId: 'global' }

  it('都没覆盖 → 全局', () => {
    expect(resolveMain(base, {}).accountId).toBe('global')
  })
  it('项目覆盖优先于节点覆盖', () => {
    const r = resolveMain(base, { project: { accountId: 'proj' }, node: { accountId: 'node' } })
    expect(r.accountId).toBe('proj')
  })
  it('只有节点覆盖时落到节点', () => {
    const r = resolveMain(base, { node: { accountId: 'node' } })
    expect(r.accountId).toBe('node')
  })
})

describe('resolveSlot — 槽位 → 本机节点 → 全局(恒在本机,与项目无关,§2.3)', () => {
  const base = { ...defaultModelConfig(), accountId: 'global' }

  it('槽位自己钉过 → 槽位赢', () => {
    const r = resolveSlot(base, { slot: { accountId: 'slot-x' }, localNode: { accountId: 'node' } })
    expect(r.accountId).toBe('slot-x')
  })
  it('槽位没钉、本机节点钉过 → 本机节点赢', () => {
    const r = resolveSlot(base, { localNode: { accountId: 'node' } })
    expect(r.accountId).toBe('node')
  })
  it('都没钉 → 全局', () => {
    expect(resolveSlot(base, {}).accountId).toBe('global')
  })
})
