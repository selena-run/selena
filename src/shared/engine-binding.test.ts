import { describe, expect, it } from 'vitest'
import type { Account } from './account'
import {
  backgroundTarget,
  coerceEnginePick,
  defaultEngine,
  engineAccountId,
  engineChoices,
  nodeWithAccount,
  parsePickKey,
  pickKey,
  slotPick
} from './engine-binding'
import { ENGINES, creatableRuntimes } from './engines'
import type { Harness, HarnessRuntime } from './harness'

const acc = (id: string, protocol: Account['protocol'], kind: Account['kind'] = 'subscription'): Account => ({ id, name: `账号 ${id}`, short: id, protocol, kind, models: {} })
const node = (id: string, runtime: HarnessRuntime, over: Partial<Harness> = {}): Harness => ({ id, name: id, runtime, location: 'local', ...over }) as Harness

const SUB = acc('sub', 'anthropic')
const GW = acc('gw', 'anthropic', 'gateway')
const CX = acc('cx-sub', 'openai')
const KEY = acc('cx-key', 'openai', 'gateway')
const ALL = [SUB, GW, CX, KEY]
const LOCAL = node('local', 'claude-code')
const CODEX = node('codex-local', 'codex')
const cfg = { accountId: 'gw' }

describe('engineChoices:能选什么只由引擎表决定', () => {
  it('每个已接通的引擎都有得选 —— 哪怕一个账号都没建', () => {
    for (const runtime of creatableRuntimes().filter((r) => ENGINES[r].ownLogin)) {
      expect(engineChoices([]).some((c) => c.runtime === runtime)).toBe(true)
    }
    expect(new Set(engineChoices(ALL).map((c) => c.runtime))).toEqual(new Set(creatableRuntimes()))
  })

  it('没接通的引擎一项都不列(选了跑不起来)', () => {
    expect(engineChoices(ALL).every((c) => ENGINES[c.runtime].implemented)).toBe(true)
  })

  it('账号归到吃它那种协议的引擎名下;有订阅账号记录时不再单列官方登录那一项', () => {
    expect(engineChoices(ALL).map((c) => c.key)).toEqual(['claude-code|sub', 'claude-code|gw', 'codex|cx-sub', 'codex|cx-key'])
    expect(engineChoices([SUB, KEY]).map((c) => c.key)).toEqual(['claude-code|sub', 'codex|cx-key', 'codex|'])
  })

  it('现在生效的那个哪怕不合规矩也补上,不让下拉默默显示成第一项', () => {
    const c = engineChoices([SUB], { runtime: 'codex', accountId: 'gone' }).find((x) => x.key === 'codex|gone')
    expect(c?.name).toContain('已不存在')
  })

  it('说明里:能填地址的写「网关 / API key」,只认官方 key 的只写「API key」', () => {
    const cu = ENGINES.cursor as { implemented: boolean }
    const real = cu.implemented
    cu.implemented = true
    try {
      const desc = new Map(engineChoices([KEY, acc('cu', 'cursor', 'gateway')]).map((c) => [c.accountId, c.desc]))
      expect(desc.get('cx-key')).toBe('Codex · 按量付费的网关 / API key')
      expect(desc.get('cu')).toBe('Grok Build · API key')
    } finally {
      cu.implemented = real
    }
  })
})

describe('pickKey / coerceEnginePick', () => {
  it('来回一致;认不出引擎 → null', () => {
    for (const p of [{ runtime: 'codex' as const }, { runtime: 'claude-code' as const, accountId: 'a|b' }]) expect(parsePickKey(pickKey(p))).toEqual(p)
    expect(parsePickKey('nope|x')).toBeNull()
    expect(parsePickKey('')).toBeNull()
    expect(coerceEnginePick({ runtime: 'nope' })).toBeNull()
    expect(coerceEnginePick(null)).toBeNull()
    expect(coerceEnginePick({ runtime: 'codex', accountId: '  ' })).toEqual({ runtime: 'codex' })
  })
})

describe('engineAccountId', () => {
  it('链上第一个它用得了的;协议对不上的跳过,不硬用', () => {
    expect(engineAccountId('codex', ['gw', 'cx-key'], cfg, ALL)).toBe('cx-key')
    expect(engineAccountId('claude-code', ['cx-key', 'sub'], cfg, ALL)).toBe('sub')
  })

  it('链上没有 → 这个引擎自己的全局默认,不拿别的引擎的顶', () => {
    expect(engineAccountId('claude-code', [undefined], cfg, ALL)).toBe('gw')
    expect(engineAccountId('codex', [undefined], { accountId: 'gw', engineAccounts: { codex: 'cx-key' } }, ALL)).toBe('cx-key')
    expect(engineAccountId('codex', [], cfg, ALL)).toBe('cx-sub')
    expect(engineAccountId('codex', [], cfg, [SUB, GW, KEY])).toBe('')
    // `''` = 自己的登录:Claude 没有这回事,当没表态。
    expect(engineAccountId('codex', [''], { ...cfg, engineAccounts: { codex: 'cx-key' } }, [SUB, KEY])).toBe('')
    expect(engineAccountId('claude-code', [''], cfg, [SUB, GW])).toBe(cfg.accountId)
  })

  it('钉的账号被删了:原样回那个 id(上层报「账号不存在」),不换成另一份额度', () => {
    expect(engineAccountId('codex', ['gone'], cfg, ALL)).toBe('gone')
  })
})

describe('backgroundTarget:后台一格由谁跑', () => {
  const t = (slot: Parameters<typeof backgroundTarget>[0]['slot'], harnesses: Harness[], c: Parameters<typeof backgroundTarget>[0]['cfg'] = cfg, accounts = ALL) =>
    backgroundTarget({ slot, cfg: c, harnesses, accounts })

  it('没钉 ⇒ 跟默认节点的引擎', () => {
    expect(t(undefined, [LOCAL, CODEX])).toMatchObject({ runtime: 'claude-code', accountId: 'gw', pinned: false })
    expect(t(undefined, [LOCAL, { ...CODEX, isDefault: true }])).toMatchObject({ runtime: 'codex', accountId: 'cx-sub', pinned: false })
  })

  it('钉在 Codex 上、默认还是 Claude ⇒ 这一格走 Codex;反过来也一样', () => {
    expect(t({ runtime: 'codex', accountId: 'cx-key' }, [LOCAL, CODEX])).toMatchObject({ runtime: 'codex', accountId: 'cx-key', pinned: true })
    expect(t({ runtime: 'claude-code', accountId: 'sub' }, [LOCAL, { ...CODEX, isDefault: true }])).toMatchObject({ runtime: 'claude-code', accountId: 'sub', pinned: true })
  })

  it('老存档只有账号:引擎按账号协议推', () => {
    expect(slotPick({ accountId: 'gw' }, [LOCAL, { ...CODEX, isDefault: true }], ALL)).toEqual({ runtime: 'claude-code', accountId: 'gw' })
  })

  it('只有别的字段(压缩窗口)的层不算钉了引擎', () => {
    expect(t({ compactWindow: 200_000 }, [LOCAL, { ...CODEX, isDefault: true }])).toMatchObject({ runtime: 'codex', pinned: false })
  })

  it('明确选了「自己的登录」⇒ 不落回节点上钉的 API key', () => {
    const n = { ...CODEX, layer: { accountId: 'cx-key' } }
    expect(t({ runtime: 'codex' }, [LOCAL, n], cfg, [SUB, KEY]).accountId).toBe('')
    expect(t({ runtime: 'codex' }, [LOCAL, n]).accountId).toBe('cx-sub')
  })

  it('钉的引擎在本机没有节点 ⇒ 跟随默认,不是选了个跑不起来的', () => {
    expect(t({ runtime: 'codex' }, [LOCAL])).toMatchObject({ runtime: 'claude-code', pinned: false })
  })

  it('默认节点在 VM 上 / 引擎没接通 ⇒ Claude(后台恒在本机)', () => {
    const vmCodex = node('vm', 'codex', { location: 'remote', isDefault: true })
    // 后台小会话恒在本机:默认节点在 VM 上时,要看本机有没有这个引擎。
    expect(defaultEngine([LOCAL, vmCodex])).toBe('claude-code')
    expect(defaultEngine([LOCAL, CODEX, vmCodex])).toBe('codex')
    expect(backgroundTarget({ slot: undefined, cfg, harnesses: [LOCAL, CODEX, vmCodex], accounts: ALL }).harness?.id).toBe('codex-local')
    expect(defaultEngine([LOCAL, CODEX, node('vm', 'claude-code', { location: 'remote', isDefault: true })])).toBe('claude-code')
    expect(defaultEngine([LOCAL, node('cur', 'cursor', { isDefault: true })])).toBe('claude-code')
  })

  it('账号和节点自己的不一样 ⇒ 派生记录,id 不同(不顶掉节点上正在跑的对话);一样 ⇒ 就是节点本身', () => {
    expect(t({ runtime: 'codex', accountId: 'cx-key' }, [LOCAL, CODEX]).harness).toMatchObject({ id: 'codex-local~cx-key', layer: { accountId: 'cx-key' } })
    expect(t({ runtime: 'codex', accountId: 'cx-sub' }, [LOCAL, CODEX]).harness).toBe(CODEX)
    // 派生记录自己解析出来的账号就是选的那个(引擎侧按记录再算一遍,两边得对得上)。
    const own = nodeWithAccount({ ...CODEX, layer: { accountId: 'cx-key' } }, '', cfg, [SUB, KEY])
    expect(own.id).toBe('codex-local~own')
    expect(engineAccountId('codex', [own.layer?.accountId], cfg, [SUB, KEY])).toBe('')
  })
})
