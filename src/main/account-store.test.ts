import { describe, it, expect, vi } from 'vitest'

// 同 model-config.test.ts:electron 在模块作用域被 import,给最小桩;每份测试用**独立**临时目录
// (mkdtempSync),不共享 /tmp/selena-test(并发跑 vitest 会撞车,设计文档 P1-7)。
const userData = mkdtempSync(join(tmpdir(), 'selena-account-'))
vi.mock('electron', () => ({
  app: { getPath: () => userData },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  __resetAccountStoreForTest,
  accountRecord,
  accountTokenStatus,
  createAccount,
  deleteAccount,
  ensureSeedAccounts,
  getAccountToken,
  getAccountUsage,
  listAccounts,
  setAccountModelCatalog,
  setAccountToken,
  setAccountUsage,
  updateAccount
} from './account-store'
import { coerceAccount } from '../shared/account'

describe('createAccount / updateAccount / deleteAccount', () => {
  const clean = (): void => {
    rmSync(userData, { recursive: true, force: true })
    __resetAccountStoreForTest()
  }

  it('建一个账号,回包给的是表里那条(种子两条 + 新建这条)', () => {
    clean()
    const r = createAccount({ id: 'gw-x', name: '测试网关', protocol: 'anthropic', kind: 'gateway', baseUrl: 'https://x.example.com' })
    expect(r.ok).toBe(true)
    expect(listAccounts().map((a) => a.id).sort()).toEqual(['gateway', 'gw-x', 'subscription'])
  })

  it('id 重复 → 拒', () => {
    clean()
    expect(createAccount({ id: 'subscription', name: 'x', protocol: 'anthropic', kind: 'subscription' }).ok).toBe(false)
  })

  it('models 按槽位合并,不是整份替换', () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' })
    expect(updateAccount('gw-x', { models: { main: 'm1' } }).ok).toBe(true)
    expect(updateAccount('gw-x', { models: { butler: 'm2' } }).ok).toBe(true)
    expect(accountRecord('gw-x')?.models).toEqual({ main: 'm1', butler: 'm2' })
  })

  it('★ 给插件选的模型按插件合并;空串 = 恢复默认;不像插件 id 的丢掉;不碰槽位', () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway', models: { main: 'm1' } })
    updateAccount('gw-x', { pluginModels: { release: 'a', other: 'b' } })
    updateAccount('gw-x', { pluginModels: { release: ' c ', '../x': 'd' } })
    expect(accountRecord('gw-x')?.pluginModels).toEqual({ release: 'c', other: 'b' })
    updateAccount('gw-x', { name: 'y' })
    expect(accountRecord('gw-x')?.pluginModels).toEqual({ release: 'c', other: 'b' })
    updateAccount('gw-x', { pluginModels: { release: '', other: '' } })
    expect(accountRecord('gw-x')).not.toHaveProperty('pluginModels')
    expect(accountRecord('gw-x')?.models).toEqual({ main: 'm1' })
  })

  it('只有网关账号能填服务地址', () => {
    clean()
    createAccount({ id: 's2', name: 's2', protocol: 'anthropic', kind: 'subscription' })
    expect(updateAccount('s2', { baseUrl: 'https://x.example.com' }).ok).toBe(false)
  })

  it('Grok Build 的 key 账号没有服务地址、没有接入方式:填了就拒,存着的读进来就丢', () => {
    clean()
    const r = createAccount({ id: 'cu', name: 'cu', protocol: 'cursor', kind: 'gateway', models: {} })
    expect(r).toMatchObject({ ok: true, account: { protocol: 'cursor', kind: 'gateway' } })
    expect(updateAccount('cu', { baseUrl: 'https://x' })).toMatchObject({ ok: false })
    expect(updateAccount('cu', { provider: 'acme/lite' })).toMatchObject({ ok: false })
    expect(updateAccount('cu', { models: { main: 'm' } })).toMatchObject({ ok: true })
    const a = coerceAccount({ id: 'cu', name: 'cu', protocol: 'cursor', kind: 'gateway', baseUrl: 'https://x', provider: 'acme/lite' })
    expect(a).toMatchObject({ protocol: 'cursor', kind: 'gateway' })
    expect([a?.baseUrl, a?.provider]).toEqual([undefined, undefined])
    expect(coerceAccount({ id: 'z', name: 'z', protocol: 'nope', kind: 'gateway' })?.protocol).not.toBe('nope')
  })

  it('baseUrl: null 清空;空字符串等价于清空', () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway', baseUrl: 'https://x.example.com' })
    expect(updateAccount('gw-x', { baseUrl: null }).ok).toBe(true)
    expect(accountRecord('gw-x')?.baseUrl).toBeUndefined()
  })

  it('provider:只网关能选;名字要像「插件/id」;null / 空串 = 改回内置;落盘读回来还在', async () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' })
    createAccount({ id: 's2', name: 's2', protocol: 'anthropic', kind: 'subscription' })
    expect(updateAccount('s2', { provider: 'acme/lite' }).ok).toBe(false)
    expect(updateAccount('gw-x', { provider: 'no-slash' }).ok).toBe(false)
    expect(updateAccount('gw-x', { provider: 'acme/lite' }).ok).toBe(true)
    const { flushAllStores } = await import('./store-file')
    flushAllStores()
    __resetAccountStoreForTest()
    expect(accountRecord('gw-x')?.provider).toBe('acme/lite')
    expect(updateAccount('gw-x', { provider: '' }).ok).toBe(true)
    expect(accountRecord('gw-x')?.provider).toBeUndefined()
    expect(updateAccount('gw-x', { provider: 'acme/lite' }).ok).toBe(true)
    expect(updateAccount('gw-x', { provider: null }).ok).toBe(true)
    expect(accountRecord('gw-x')?.provider).toBeUndefined()
  })

  it('coerceAccount:订阅账号身上的 provider、格式不对的 provider 读进来就丢', () => {
    expect(coerceAccount({ id: 's', name: 's', protocol: 'anthropic', kind: 'subscription', provider: 'acme/lite' })?.provider).toBeUndefined()
    expect(coerceAccount({ id: 'g', name: 'g', protocol: 'anthropic', kind: 'gateway', provider: '../x' })?.provider).toBeUndefined()
    expect(coerceAccount({ id: 'g', name: 'g', protocol: 'anthropic', kind: 'gateway', provider: 'acme/lite' })?.provider).toBe('acme/lite')
  })

  it('删除:表里没有它了', () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' })
    expect(deleteAccount('gw-x').ok).toBe(true)
    expect(accountRecord('gw-x')).toBeUndefined()
  })
})

describe('setAccountModelCatalog—落盘缓存,不走 AccountPatch', () => {
  const clean = (): void => {
    rmSync(userData, { recursive: true, force: true })
    __resetAccountStoreForTest()
  }

  it('存进去之后 accountRecord 能读到', () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' })
    const r = setAccountModelCatalog('gw-x', { fetchedAt: 12345, items: [{ id: 'sonnet', inputPrice: 2.75 }] })
    expect(r.ok).toBe(true)
    expect(accountRecord('gw-x')?.modelCatalog).toEqual({ fetchedAt: 12345, items: [{ id: 'sonnet', inputPrice: 2.75 }] })
  })

  it('账号不存在 → 拒', () => {
    clean()
    expect(setAccountModelCatalog('ghost', { fetchedAt: 1, items: [] }).ok).toBe(false)
  })

  it('★ 真的落盘了(重开 store 还在)——不是纯内存', async () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' })
    setAccountModelCatalog('gw-x', { fetchedAt: 1, items: [{ id: 'm1' }] })
    const { flushAllStores } = await import('./store-file') // 写是去抖的,不 flush 读到的还是上一份
    flushAllStores()
    __resetAccountStoreForTest()
    expect(accountRecord('gw-x')?.modelCatalog?.items).toEqual([{ id: 'm1' }])
  })
})

describe('用量快照—内存态,★ 不落盘', () => {
  const clean = (): void => {
    rmSync(userData, { recursive: true, force: true })
    __resetAccountStoreForTest()
  }

  it('没查过 → undefined', () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' })
    expect(getAccountUsage('gw-x')).toBeUndefined()
    expect(accountRecord('gw-x')?.usage).toBeUndefined()
  })

  it('存了之后 listAccounts / accountRecord 都现拼得上', () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' })
    setAccountUsage('gw-x', { kind: 'gateway', fetchedAt: 999, spent: 24.5, limit: 120, window: '1mo', resetAt: '2026-09-01T00:00:00Z' })
    expect(accountRecord('gw-x')?.usage).toEqual({ kind: 'gateway', fetchedAt: 999, spent: 24.5, limit: 120, window: '1mo', resetAt: '2026-09-01T00:00:00Z' })
    expect(listAccounts().find((a) => a.id === 'gw-x')?.usage?.kind).toBe('gateway')
  })

  it('★ 重开 store(等价重启 Selena)之后没了 —— 证明真的没落盘', () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' })
    setAccountUsage('gw-x', { kind: 'gateway', fetchedAt: 1, spent: 1, limit: null, window: '', resetAt: null })
    __resetAccountStoreForTest()
    expect(accountRecord('gw-x')?.usage).toBeUndefined()
  })

  it('删账号顺带清掉它的用量缓存(不留孤儿数据等下一个同 id 账号捡到)', () => {
    clean()
    createAccount({ id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' })
    setAccountUsage('gw-x', { kind: 'gateway', fetchedAt: 1, spent: 1, limit: null, window: '', resetAt: null })
    deleteAccount('gw-x')
    createAccount({ id: 'gw-x', name: '重新建的同名账号', protocol: 'anthropic', kind: 'gateway' })
    expect(accountRecord('gw-x')?.usage).toBeUndefined()
  })
})

describe('accountsForProtocol — §1.1③ 协议过滤', () => {
  const clean = (): void => {
    rmSync(userData, { recursive: true, force: true })
    __resetAccountStoreForTest()
  }
  it('只有匹配协议的账号出现', async () => {
    clean()
    createAccount({ id: 'oai-1', name: 'openai 网关', protocol: 'openai', kind: 'gateway' })
    const { accountsForProtocol } = await import('./account-store')
    expect(accountsForProtocol('openai').map((a) => a.id)).toEqual(['oai-1'])
    expect(accountsForProtocol('anthropic').map((a) => a.id).sort()).toEqual(['gateway', 'subscription'])
  })
})

describe('令牌(按 accountId 分桶)', () => {
  const clean = (): void => {
    rmSync(userData, { recursive: true, force: true })
    __resetAccountStoreForTest()
  }

  it('没设过 → hasToken false,取值 null', () => {
    clean()
    expect(accountTokenStatus('gw-x')).toEqual({ hasToken: false, secureStorage: true })
    expect(getAccountToken('gw-x')).toBeNull()
  })

  it('存了 → hasToken true,能原样取回(密文按 base64 存,值本身不做别的变换)', () => {
    clean()
    expect(setAccountToken('gw-x', 'sk-secret')).toBe(true)
    expect(accountTokenStatus('gw-x').hasToken).toBe(true)
    expect(getAccountToken('gw-x')).toBe('sk-secret')
  })

  it('空串 = 清除', () => {
    clean()
    setAccountToken('gw-x', 'sk-secret')
    expect(setAccountToken('gw-x', '')).toBe(true)
    expect(accountTokenStatus('gw-x').hasToken).toBe(false)
  })

  it('两个账号的令牌互不相干(不再按 harnessId 回落,§1.1④)', () => {
    clean()
    setAccountToken('gw-a', 'A')
    setAccountToken('gw-b', 'B')
    expect(getAccountToken('gw-a')).toBe('A')
    expect(getAccountToken('gw-b')).toBe('B')
    expect(getAccountToken('gw-c')).toBeNull() // 没有隐式回落
  })
})

// ── ensureSeedAccounts —— 没有迁移,只种两条种子账号 ────────────────────────────────
describe('ensureSeedAccounts', () => {
  const clean = (): void => {
    rmSync(userData, { recursive: true, force: true })
    __resetAccountStoreForTest()
  }
  const mcFile = join(userData, 'model-config.json')
  const hFile = join(userData, 'harnesses.json')
  const secretsFile = join(userData, 'model-secrets.json')

  it('accounts.json 不存在 → 种两条种子账号(订阅/网关),都是空壳', () => {
    clean()
    ensureSeedAccounts()
    const accounts = JSON.parse(readFileSync(join(userData, 'accounts.json'), 'utf8')) as {
      accounts: Array<{ id: string; baseUrl?: string }>
    }
    expect(accounts.accounts.map((a) => a.id).sort()).toEqual(['gateway', 'subscription'])
    const gw = accounts.accounts.find((a) => a.id === 'gateway')
    expect(gw?.baseUrl).toBeUndefined() // 没有自动带任何地址过来
  })

  it('★ 老版本留下的 model-config.json/harnesses.json/model-secrets.json 一个字段都不会被读或改写', () => {
    clean()
    mkdirSync(userData, { recursive: true })
    writeFileSync(mcFile, JSON.stringify({ source: 'system', baseUrl: 'https://mine.example.com', models: { main: 'mine-model' } }))
    writeFileSync(hFile, JSON.stringify({ harnesses: [{ id: 'local', modelOverride: { baseUrl: 'https://vm.example.com' } }] }))
    writeFileSync(secretsFile, JSON.stringify({ gatewayToken: 'CIPHER' }))
    ensureSeedAccounts()
    // 三份老文件原样留在磁盘,内容一个字节没变——没有迁移读它们,也没有迁移改写它们。
    expect(JSON.parse(readFileSync(mcFile, 'utf8'))).toEqual({ source: 'system', baseUrl: 'https://mine.example.com', models: { main: 'mine-model' } })
    expect(readFileSync(hFile, 'utf8')).toContain('modelOverride')
    expect(JSON.parse(readFileSync(secretsFile, 'utf8'))).toEqual({ gatewayToken: 'CIPHER' })
    expect(existsSync(`${mcFile}.pre-account-migration.bak`)).toBe(false) // 没有备份,因为压根没迁移
    // accounts.json 只有两条空壳种子,没有任何一个字段是从老文件搬过来的。
    const accounts = JSON.parse(readFileSync(join(userData, 'accounts.json'), 'utf8')) as {
      accounts: Array<{ id: string; baseUrl?: string; models: Record<string, string> }>
    }
    const gw = accounts.accounts.find((a) => a.id === 'gateway')
    expect(gw?.baseUrl).toBeUndefined()
    expect(gw?.models).toEqual({})
  })

  it('★ 只在 accounts.json 不存在时跑;跑过一次之后再调是 no-op(不会用新种子覆盖用户已经改过的账号表)', () => {
    clean()
    ensureSeedAccounts()
    createAccount({ id: 'gw-x', name: '我自己配的网关', protocol: 'anthropic', kind: 'gateway', baseUrl: 'https://mine.example.com' })
    ensureSeedAccounts() // 再调一次
    expect(listAccounts().map((a) => a.id).sort()).toEqual(['gateway', 'gw-x', 'subscription'])
  })
})
