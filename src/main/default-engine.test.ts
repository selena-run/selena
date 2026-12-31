import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// 设置页「全局默认」/ 后台槽位选引擎,从写入口到「实际由谁跑」走真 store(只桩 electron 和
// 引擎进程的驱逐):要钉的正是「选了 → 后台真的由它跑」这条接线。

const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>()
let userData = ''
vi.mock('electron', () => ({
  app: { getPath: () => userData, getAppPath: () => process.cwd() },
  ipcMain: { handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => handlers.set(ch, fn) },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))
const forgotten: string[] = []
vi.mock('./harness/registry', () => ({ forgetHarnessRuntime: (id: string) => void forgotten.push(id) }))

type Mods = {
  def: typeof import('./default-engine')
  mc: typeof import('./model-config')
  hs: typeof import('./harness-store')
  as: typeof import('./account-store')
  sb: typeof import('./slot-bindings')
}
let m: Mods
const patchSlot = (slot: string, patch: unknown): unknown => handlers.get('slot-bindings:patch')!({}, slot, patch)

beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'selena-default-engine-'))
  forgotten.length = 0
  vi.resetModules()
  handlers.clear()
  m = {
    def: await import('./default-engine'),
    mc: await import('./model-config'),
    hs: await import('./harness-store'),
    as: await import('./account-store'),
    sb: await import('./slot-bindings')
  }
  ;(await import('./slot-bindings-ipc')).registerSlotBindingsHandlers()
  expect(m.as.createAccount({ id: 'cx', name: 'Codex 订阅', protocol: 'openai', kind: 'subscription' }).ok).toBe(true)
  expect(m.as.createAccount({ id: 'cx-key', name: 'OpenAI key', protocol: 'openai', kind: 'gateway' }).ok).toBe(true)
})

describe('setDefaultEngine', () => {
  it('选 Codex 的账号:没有节点就登记一台并设默认,后台每一格和秘书都改由它跑', () => {
    const before = m.mc.getModelConfig().accountId
    expect(m.def.setDefaultEngine({ runtime: 'codex', accountId: 'cx-key' }).error).toBeUndefined()
    expect(m.hs.harnessRecord(m.hs.defaultHarnessId())).toMatchObject({ runtime: 'codex', location: 'local' })
    for (const s of ['butler', 'classify', 'tasktag'] as const) expect(m.mc.backgroundTargetFor(s)).toMatchObject({ runtime: 'codex', accountId: 'cx-key', pinned: false })
    // Claude 那份默认没被动过,切回来还是原来的账号。
    expect(m.mc.getModelConfig().accountId).toBe(before)
  })

  it('切回 Claude:节点切回本机 Claude,Codex 的默认账号还留着;再切回来不重复建节点', () => {
    m.def.setDefaultEngine({ runtime: 'codex', accountId: 'cx-key' })
    expect(m.def.setDefaultEngine({ runtime: 'claude-code', accountId: 'gateway' }).error).toBeUndefined()
    expect(m.hs.defaultHarnessId()).toBe('local')
    expect(m.mc.backgroundTargetFor('butler')).toMatchObject({ runtime: 'claude-code', accountId: 'gateway' })
    expect(m.mc.getModelConfig().engineAccounts).toEqual({ codex: 'cx-key' })
    m.def.setDefaultEngine({ runtime: 'codex', accountId: 'cx-key' })
    expect(m.hs.listHarnessRecords().filter((h) => h.runtime === 'codex')).toHaveLength(1)
  })

  it('同一个引擎只换账号:默认节点不动,常驻进程按新账号重起', () => {
    m.def.setDefaultEngine({ runtime: 'codex', accountId: 'cx' })
    const node = m.hs.defaultHarnessId()
    forgotten.length = 0
    m.def.setDefaultEngine({ runtime: 'codex', accountId: 'cx-key' })
    expect(m.hs.defaultHarnessId()).toBe(node)
    expect(forgotten).toEqual([node])
  })

  // 远程那条的账号是每次开会话现算、跟着会话配置过去的;断它的连接只会白白中断 VM 上正在跑的会话。
  it('★ 换 Codex 的默认账号:只收本机那个常驻进程,VM 上的 Codex 不断', () => {
    m.def.setDefaultEngine({ runtime: 'codex', accountId: 'cx' })
    const node = m.hs.defaultHarnessId()
    const vm = m.hs.createHarness({ id: 'codex-stable', name: 'VM Codex', runtime: 'codex', location: 'remote', transport: { kind: 'colima', profile: 'stable', localPort: 60010 } })
    if (!vm.ok) throw new Error(vm.error)
    forgotten.length = 0
    m.def.setDefaultEngine({ runtime: 'codex', accountId: 'cx-key' })
    expect(forgotten).toEqual([node])
  })

  // 默认节点已经是 VM 上的 Codex、本机还没有:后台只能在本机跑,不补本机那台的话选了等于没选。
  it('★ 默认节点是 VM 上的同一个引擎:本机补一台让后台也用它,新项目的落点不搬', () => {
    const vm = m.hs.createHarness({ id: 'codex-stable', name: 'VM Codex', runtime: 'codex', location: 'remote', transport: { kind: 'colima', profile: 'stable', localPort: 60010 } })
    if (!vm.ok) throw new Error(vm.error)
    expect(m.hs.updateHarness('codex-stable', { isDefault: true }).ok).toBe(true)
    expect(m.mc.backgroundTargetFor('butler')).toMatchObject({ runtime: 'claude-code' })
    expect(m.def.setDefaultEngine({ runtime: 'codex', accountId: 'cx-key' }).error).toBeUndefined()
    expect(m.mc.backgroundTargetFor('butler')).toMatchObject({ runtime: 'codex', accountId: 'cx-key' })
    expect(m.hs.defaultHarnessId()).toBe('codex-stable')
    expect(m.hs.listHarnessRecords().filter((h) => h.runtime === 'codex' && h.location === 'local')).toHaveLength(1)
  })

  it('默认节点是 VM 上的 Codex,改选 Claude:落点回到本机 Claude', () => {
    const vm = m.hs.createHarness({ id: 'codex-stable', name: 'VM Codex', runtime: 'codex', location: 'remote', transport: { kind: 'colima', profile: 'stable', localPort: 60010 } })
    if (!vm.ok) throw new Error(vm.error)
    m.hs.updateHarness('codex-stable', { isDefault: true })
    expect(m.def.setDefaultEngine({ runtime: 'claude-code', accountId: 'gateway' }).error).toBeUndefined()
    expect(m.hs.defaultHarnessId()).toBe('local')
  })

  it('accountOnly:只改那个引擎的默认账号,默认引擎不动', () => {
    expect(m.def.setDefaultEngine({ runtime: 'codex', accountId: 'cx-key' }, true).error).toBeUndefined()
    expect(m.hs.defaultHarnessId()).toBe('local')
    expect(m.mc.getModelConfig().engineAccounts).toEqual({ codex: 'cx-key' })
    expect(m.hs.listHarnessRecords().every((h) => h.runtime === 'claude-code')).toBe(true)
  })

  it('选不了的说清楚,什么都不改', () => {
    const cfg = m.mc.getModelConfig()
    for (const bad of [null, { runtime: 'cursor' }, { runtime: 'claude-code' }, { runtime: 'codex', accountId: 'gone' }, { runtime: 'codex', accountId: 'gateway' }]) {
      expect(m.def.setDefaultEngine(bad).error).toBeTruthy()
    }
    expect(m.mc.getModelConfig()).toEqual(cfg)
    expect(m.hs.listHarnessRecords().every((h) => h.runtime === 'claude-code')).toBe(true)
  })
})

describe('后台槽位单独选引擎', () => {
  it('默认是 Claude,秘书单独选 Codex ⇒ 只有这一格走 Codex,落盘重读还在', async () => {
    patchSlot('butler', { runtime: 'codex', accountId: 'cx-key' })
    expect(m.mc.backgroundTargetFor('butler')).toMatchObject({ runtime: 'codex', accountId: 'cx-key', pinned: true })
    expect(m.mc.backgroundTargetFor('classify').runtime).toBe('claude-code')
    expect(m.hs.defaultHarnessId()).toBe('local')
    expect(m.sb.slotLayer('butler')).toEqual({ runtime: 'codex', accountId: 'cx-key' })
  })

  it('钉在 Codex 上的账号不流进 Claude 那条链(这一次退回 Claude 时用 Claude 自己的账号)', () => {
    patchSlot('classify', { runtime: 'codex', accountId: 'cx-key' })
    expect(m.mc.resolvedFor({ slot: 'classify' }).accountId).toBe(m.mc.getModelConfig().accountId)
  })

  it('换引擎没带账号 = 用它自己的登录,旧引擎的账号不留', () => {
    patchSlot('butler', { accountId: 'gateway' })
    patchSlot('butler', { runtime: 'codex' })
    expect(m.sb.slotLayer('butler')).toEqual({ runtime: 'codex' })
  })

  it('没接通 / 不认识的引擎:不改', () => {
    patchSlot('butler', { accountId: 'gateway' })
    patchSlot('butler', { runtime: 'cursor' })
    patchSlot('butler', { runtime: 'nope' })
    expect(m.sb.slotLayer('butler')).toEqual({ accountId: 'gateway' })
  })

  it('网关没配模型的提醒按这一格实际的引擎查', () => {
    m.as.updateAccount('cx-key', { baseUrl: 'https://gw.example/v1' })
    patchSlot('butler', { runtime: 'codex', accountId: 'cx-key' })
    expect(m.mc.modelUnconfiguredWarning('butler', { slot: 'butler' })).toContain('OpenAI key')
    m.as.updateAccount('cx-key', { baseUrl: 'https://api.openai.com/v1' })
    expect(m.mc.modelUnconfiguredWarning('butler', { slot: 'butler' })).toBeNull()
  })

  it('★ 只收官方 key 的引擎(Grok Build):没配模型不拦,由它自己的默认顶上', async () => {
    const cursor = (await import('../shared/engines')).ENGINES.cursor as { implemented: boolean }
    const real = cursor.implemented
    cursor.implemented = true
    try {
      expect(m.as.createAccount({ id: 'cu-key', name: 'Grok Build key', protocol: 'cursor', kind: 'gateway' }).ok).toBe(true)
      patchSlot('butler', { runtime: 'cursor', accountId: 'cu-key' })
      expect(m.mc.backgroundTargetFor('butler')).toMatchObject({ runtime: 'cursor', accountId: 'cu-key' })
      expect(m.mc.modelUnconfiguredWarning('butler', { slot: 'butler' })).toBeNull()
    } finally {
      cursor.implemented = real
    }
  })
})

describe('项目节点是 Codex 时的账号', () => {
  it('用 Codex 的默认账号,不是 Claude 的全局账号', () => {
    const n = m.hs.ensureLocalHarness('codex')
    if (!n.ok) throw new Error(n.error)
    m.mc.setModelConfig({ engineAccounts: { codex: 'cx-key' } })
    expect(m.mc.resolvedFor({ harnessId: n.harness.id }).accountId).toBe('cx-key')
    expect(m.mc.nodeAccountId(n.harness)).toBe('cx-key')
  })
})
