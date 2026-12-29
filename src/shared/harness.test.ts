import { describe, it, expect } from 'vitest'
import {
  coerceHarness,
  coerceHarnessLayer,
  mergeNodeLayer,
  isReservedLocalPort,
  authLoginTarget,
  LOCAL_CLAUDE_HARNESS_ID,
  HARNESS_VM_PORT,
  resolveProjectSkill
} from './harness'
import { defaultModelConfig } from './model-config'

describe('coerceHarnessLayer', () => {
  it('只保留真的出现过的键;空对象/undefined 都是"没有覆盖"', () => {
    expect(coerceHarnessLayer(undefined)).toBeUndefined()
    expect(coerceHarnessLayer({})).toBeUndefined()
    expect(coerceHarnessLayer({ accountId: 'gw-1' })).toEqual({ accountId: 'gw-1' })
  })
  it('compactWindow 走共享的 coerceCompactWindow(越界会被夹)', () => {
    expect(coerceHarnessLayer({ compactWindow: 50 })?.compactWindow).toBe(100_000)
  })
  it('permissions 走共享的 coercePermRules', () => {
    expect(coerceHarnessLayer({ permissions: { allow: [' Bash '], deny: 'x' } })?.permissions).toEqual({
      allow: ['Bash'],
      deny: []
    })
  })
  it('skills 只留布尔值,全空就整个字段消失(同 mcp 字段的既有规矩)', () => {
    expect(coerceHarnessLayer({ skills: { foo: false, bar: 'nope' as unknown as boolean } })).toEqual({ skills: { foo: false } })
    expect(coerceHarnessLayer({ skills: {} })).toBeUndefined()
    expect(coerceHarnessLayer({ skills: 'not an object' })).toBeUndefined()
  })
})

describe('resolveProjectSkill', () => {
  it('没写这个技能 / 没有项目层 → 默认启用', () => {
    expect(resolveProjectSkill('foo', undefined)).toBe(true)
    expect(resolveProjectSkill('foo', {})).toBe(true)
    expect(resolveProjectSkill('foo', { skills: { bar: false } })).toBe(true)
  })
  it('项目层显式写了 → 听项目层的', () => {
    expect(resolveProjectSkill('foo', { skills: { foo: false } })).toBe(false)
    expect(resolveProjectSkill('foo', { skills: { foo: true } })).toBe(true)
  })
})

describe('mergeNodeLayer', () => {
  it('没有节点层覆盖 → 原样返回全局(新对象)', () => {
    const base = defaultModelConfig()
    const merged = mergeNodeLayer(base)
    expect(merged).toEqual(base)
    expect(merged).not.toBe(base)
  })

  it('accountId / compactWindow 是替换语义', () => {
    const base = { ...defaultModelConfig(), accountId: 'subscription', compactWindow: 150_000 }
    const merged = mergeNodeLayer(base, { accountId: 'gw-x', compactWindow: 400_000 })
    expect(merged.accountId).toBe('gw-x')
    expect(merged.compactWindow).toBe(400_000)
  })

  // 回归:设计文档 §6.5.2/§9.1(P0 那条真 bug,合并逻辑搬到这里之后仍然要钉住)。
  // 旧的 `mergeModelConfig` 曾经是 `override.permissions ?? base.permissions`(整副替换)——
  // 一台引擎只要"单独配"过名单,全局那副 deny 就整副不存在了。方向是静默变松。
  it('permissions 是并集,不是替换(§9.1 真 bug 的回归)', () => {
    const base = { ...defaultModelConfig(), permissions: { allow: [], deny: ['Bash(rm -rf *)'] } }
    const merged = mergeNodeLayer(base, { permissions: { allow: ['Bash(git *)'], deny: [] } })
    expect(merged.permissions.deny).toContain('Bash(rm -rf *)')
    expect(merged.permissions.allow).toContain('Bash(git *)')
  })

  it('只有全局一份的字段原样带过去(漏一个就会被悄悄改回默认)', () => {
    const base = { ...defaultModelConfig(), suggestPauseAt: 55, crossAccountResume: true }
    const merged = mergeNodeLayer(base, { accountId: 'gw-x' })
    expect(merged.suggestPauseAt).toBe(55)
    expect(merged.crossAccountResume).toBe(true)
  })

  it('节点层完全没提 permissions(undefined,不是空对象)时,原样沿用全局', () => {
    const base = { ...defaultModelConfig(), permissions: { allow: ['Read'], deny: ['Bash'] } }
    const merged = mergeNodeLayer(base, { accountId: 'gw-x' })
    expect(merged.permissions).toEqual({ allow: ['Read'], deny: ['Bash'] })
  })
})

describe('coerceHarness — layer 取代了 modelOverride,backend 那个 legacy 字段整个消失', () => {
  const REMOTE_BASE = { id: 'vm-a', name: 'VM', runtime: 'claude-code', location: 'remote', transport: { kind: 'colima', profile: 'x', localPort: 60800 } }

  it('layer 非空时保留,空/坏值时不出现在记录上', () => {
    expect(coerceHarness({ ...REMOTE_BASE, layer: { accountId: 'gw-1' } })?.layer).toEqual({ accountId: 'gw-1' })
    expect(coerceHarness({ ...REMOTE_BASE, layer: {} })?.layer).toBeUndefined()
  })

  it('老存档里的 backend / modelOverride 字段被无声忽略(不再是这个类型的一部分)', () => {
    const h = coerceHarness({ ...REMOTE_BASE, backend: { baseUrl: 'https://old' }, modelOverride: { baseUrl: 'https://old2' } })
    expect(h).toBeDefined()
    expect((h as unknown as Record<string, unknown>)['backend']).toBeUndefined()
    expect((h as unknown as Record<string, unknown>)['modelOverride']).toBeUndefined()
  })
})

describe('isReservedLocalPort', () => {
  it('只有 VM 内节点那个口是保留的', () => {
    expect(isReservedLocalPort(HARNESS_VM_PORT)).toBe(true)
    expect(isReservedLocalPort(60790)).toBe(false)
  })
})

// 「登录挂了」该把人往哪台机器送。判错的表现是**人怎么做都修不好**(2026-09-03 实测:
// VM 里没登录却弹 mac 的登录框,登上了照旧失败;当前项目在 VM 上时那个框还起不来)。
describe('authLoginTarget — 弹 mac 的登录框,还是只指路到那台引擎', () => {
  it('缺席 / 本机 = 这台 mac(老主进程发的事件没有这一格,必须落在今天的行为上)', () => {
    expect(authLoginTarget(undefined)).toBe('this-mac')
    expect(authLoginTarget('')).toBe('this-mac')
    expect(authLoginTarget(LOCAL_CLAUDE_HARNESS_ID)).toBe('this-mac')
  })

  it('★ 任何别的引擎 id = 那台机器上的凭据 —— 不许弹这台 mac 的登录框', () => {
    expect(authLoginTarget('colima')).toBe('engine')
    expect(authLoginTarget('vm-b')).toBe('engine')
  })
})
