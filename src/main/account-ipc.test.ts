// account-ipc 的口子:list / create / update / delete(带引用闸)/ token-status / set-token。
//
// 为什么单独测:account-store.ts 自己不 import model-config.ts/harness-store.ts(避免成环,
// 见 account-store.ts 文件头),「还有谁在引用这个账号」这道闸因此只能长在这一层 —— 三个模块
// 在这里才都看得见。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Account, AccountPatch } from '../shared/account'

const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn)
  }
}))

type Rec = Partial<Account> & { id: string; name: string }
let table: Rec[] = []
const resetTable = (): void => {
  table = [
    { id: 'subscription', name: 'Claude 订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} },
    { id: 'gateway', name: '自建网关', short: '网关', protocol: 'anthropic', kind: 'gateway', models: {} }
  ]
}
const patchCalls: Array<{ id: string; patch: AccountPatch }> = []
const tokenSets: Array<{ id: string; token: unknown }> = []

vi.mock('./account-store', () => ({
  listAccounts: () => table.map((a) => ({ ...a })),
  accountRecord: (id: string) => table.find((a) => a.id === id),
  createAccount: (input: unknown) => {
    const o = (input ?? {}) as Rec
    if (table.some((a) => a.id === o.id)) return { ok: false, error: `已经有一个叫 ${o.id} 的账号了` }
    table.push(o)
    return { ok: true, account: o }
  },
  updateAccount: (id: string, patch: AccountPatch) => {
    patchCalls.push({ id, patch })
    const cur = table.find((a) => a.id === id)
    if (!cur) return { ok: false, error: '没有这个账号。' }
    Object.assign(cur, patch)
    return { ok: true, account: cur }
  },
  deleteAccount: (id: string) => {
    const i = table.findIndex((a) => a.id === id)
    if (i < 0) return { ok: false, error: '没有这个账号。' }
    table.splice(i, 1)
    return { ok: true }
  },
  accountTokenStatus: (id: string) => ({ hasToken: id === 'gateway', secureStorage: true }),
  setAccountToken: (id: string, token: unknown) => {
    tokenSets.push({ id, token })
    return true
  },
  getAccountToken: (id: string) => tokens[id] ?? null,
  setAccountModelCatalog: (id: string, catalog: unknown) => {
    const cur = table.find((a) => a.id === id)
    if (cur) cur.modelCatalog = catalog as Rec['modelCatalog']
    catalogSets.push({ id, catalog })
    return cur ? { ok: true, account: cur } : { ok: false, error: 'no such account' }
  },
  setAccountUsage: (id: string, snapshot: unknown) => {
    const cur = table.find((a) => a.id === id)
    if (cur) cur.usage = snapshot as Rec['usage']
    usageSets.push({ id, snapshot })
  }
}))

/** `account:refresh-*` 两条:令牌桶(独立于 accountTokenStatus 那个假布尔)+ 两次调用各自的记录。 */
let tokens: Record<string, string | null> = {}
const catalogSets: Array<{ id: string; catalog: unknown }> = []
const usageSets: Array<{ id: string; snapshot: unknown }> = []
let catalogFetch: (...a: unknown[]) => unknown = () => ({ ok: false, message: '没配 mock' })
/** openai 协议账号走另一条(路径不同:base_url 带 /v1)。记下来以便断言"走的是哪一条"。 */
const openAiCatalogCalls: unknown[][] = []
/** 用量只有插件的接入方式给得出(内置不查);`bindUsageProvider()` 登记的那个假插件回的就是它。 */
let usageFetch: (...a: unknown[]) => unknown = () => ({ ok: false, message: '没配 mock' })
vi.mock('./gateway-catalog', () => ({
  fetchAnthropicModels: (...a: unknown[]) => catalogFetch(...a),
  fetchOpenAiModels: (...a: unknown[]) => {
    openAiCatalogCalls.push(a)
    return { ok: true, value: [{ id: 'gpt-5.5' }] }
  }
}))

/** 引擎自己问目录的那条(Cursor):记下拿哪份 key 去问的。 */
const keyAsked: string[] = []
vi.mock('./harness/engines', () => ({
  ENGINE_MAIN: {
    'claude-code': {},
    codex: {},
    cursor: {
      keyCatalog: async (key: string) => {
        keyAsked.push(key)
        if (key === 'bad') throw new Error('key 不对')
        return [{ id: 'composer-2' }]
      }
    }
  }
}))

/** 全局默认账号 = 'gateway'(用来测「它是默认账号 → 删不掉」那道闸)。 */
let globalAccountId = 'gateway'
let engineAccounts: Record<string, string> | undefined
let slotLayers: Record<string, { accountId?: string }> = {}
vi.mock('./slot-bindings', () => ({ listSlotBindings: () => slotLayers }))
vi.mock('./model-config', () => ({
  getModelConfig: () => ({ accountId: globalAccountId, engineAccounts, permissions: { allow: [], deny: [] }, compactWindow: 150_000 })
}))

/** 'colima' 这台引擎单独钉着 'gw-x' 账号 —— 用来测「还有引擎引用着 → 删不掉」那道闸。 */
let harnessLayers: Array<{ id: string; name: string; layer?: { accountId?: string } }> = []
// 2026-10-23:删账号时要把它那份模型单子缓存一起删掉(账号 id 会复用)。真模块要
// `app.getPath`,这里只看"叫没叫、叫的是谁"。
const modelsForgotten: string[] = []
vi.mock('./models-cache', () => ({ forgetAccountModels: (id: string) => modelsForgotten.push(id) }))

vi.mock('./harness-store', () => ({
  listHarnessRecords: () => harnessLayers
}))

const broadcasts: Array<{ ch: string; payload: unknown }> = []
vi.mock('./fanout', () => ({ broadcast: (ch: string, payload: unknown) => broadcasts.push({ ch, payload }) }))

/** 存一份当下加载出来的模块——`maybeRefreshGatewayUsageOnTurnEnd` 这类导出函数不走
 *  `ipcMain.handle`,得直接调,同 `handlers`/`call()` 一样在每个 `beforeEach` 里重置。 */
let mod: typeof import('./account-ipc')
async function loadModule(): Promise<typeof import('./account-ipc')> {
  vi.resetModules()
  handlers.clear()
  mod = await import('./account-ipc')
  mod.registerAccountHandlers()
  return mod
}
/** 登记一个用量走 `usageFetch` 的假插件,把 'gateway' 账号绑上它。拿的是 loadModule 之后那份 account-providers。 */
async function bindUsageProvider(): Promise<void> {
  const ap = await import('./account-providers')
  ap.setAccountProviders('acme', [
    {
      key: 'acme/lite',
      plugin: 'acme',
      owner: 'Acme',
      label: 'Acme 网关',
      kind: 'gateway',
      catalog: false,
      usage: true,
      fetchUsage: async () => {
        const r = usageFetch() as { ok: boolean; value?: unknown; message?: string }
        if (!r.ok) throw new Error(r.message)
        return r.value as import('./account-providers').GatewayUsageValue
      }
    }
  ])
  table.find((a) => a.id === 'gateway')!.provider = 'acme/lite'
}
function call(channel: string, ...args: unknown[]): unknown {
  const h = handlers.get(channel)
  if (!h) throw new Error(`no handler registered for ${channel}`)
  return h({}, ...args)
}

beforeEach(async () => {
  patchCalls.length = 0
  broadcasts.length = 0
  tokenSets.length = 0
  catalogSets.length = 0
  keyAsked.length = 0
  openAiCatalogCalls.length = 0
  usageSets.length = 0
  tokens = {}
  catalogFetch = () => ({ ok: false, message: '没配 mock' })
  usageFetch = () => ({ ok: false, message: '没配 mock' })
  globalAccountId = 'gateway'
  harnessLayers = []
  engineAccounts = undefined
  slotLayers = {}
  resetTable()
  await loadModule()
})

describe('account:list / account:create', () => {
  it('list 回当下那张表', () => {
    expect((call('account:list') as Account[]).map((a) => a.id)).toEqual(['subscription', 'gateway'])
  })
  it('create 转发给 store', () => {
    const r = call('account:create', { id: 'gw-x', name: 'x', protocol: 'anthropic', kind: 'gateway' }) as { ok: boolean }
    expect(r.ok).toBe(true)
  })
})

describe('account:update — pickPatch', () => {
  it('没说改哪个 → 拒', () => {
    expect((call('account:update', undefined, { name: 'x' }) as { ok: boolean; error?: string }).ok).toBe(false)
  })
  it('只摘出现过的键', () => {
    call('account:update', 'gateway', { name: '新名字', extra: 'noise' })
    expect(patchCalls[0].patch).toEqual({ name: '新名字' })
  })
  it('provider:字符串 / null 原样带下去,别的类型不带', () => {
    call('account:update', 'gateway', { provider: 'acme/lite' })
    call('account:update', 'gateway', { provider: null })
    call('account:update', 'gateway', { provider: 42 })
    expect(patchCalls.map((c) => c.patch)).toEqual([{ provider: 'acme/lite' }, { provider: null }, {}])
  })
  it('baseUrl: null 与缺席的区别原样保留', () => {
    call('account:update', 'gateway', { baseUrl: null })
    expect(patchCalls[0].patch).toEqual({ baseUrl: null })
    patchCalls.length = 0
    call('account:update', 'gateway', {})
    expect(patchCalls[0].patch).toEqual({})
  })
})

describe('account:delete — 两道闸', () => {
  it('★ 它是全局默认账号 → 拒', () => {
    const r = call('account:delete', 'gateway') as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('默认账号')
  })

  it('★ 还有引擎单独钉着它 → 拒,并带回哪几台', () => {
    globalAccountId = 'subscription' // 不是默认账号,才能走到第二道闸
    harnessLayers = [{ id: 'colima', name: 'Colima 执行节点', layer: { accountId: 'gateway' } }]
    const r = call('account:delete', 'gateway') as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('Colima 执行节点')
  })

  it('★ 它是别的引擎的全局默认 → 一样拒,说清是哪个引擎的', () => {
    globalAccountId = 'subscription'
    engineAccounts = { codex: 'gateway' }
    const r = call('account:delete', 'gateway') as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('Codex')
  })

  it('★ 有后台槽位单独选了它 → 拒,点名是哪一格', () => {
    globalAccountId = 'subscription'
    slotLayers = { butler: { accountId: 'gateway' } }
    const r = call('account:delete', 'gateway') as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('助理')
  })

  it('两道闸都不挡 → 真删掉,顺带把它那份模型单子缓存也删掉', () => {
    globalAccountId = 'subscription'
    harnessLayers = []
    modelsForgotten.length = 0
    const r = call('account:delete', 'gateway') as { ok: boolean }
    expect(r.ok).toBe(true)
    expect((call('account:list') as Account[]).map((a) => a.id)).toEqual(['subscription'])
    // 不删的后果不是"多占几 KB":账号 id 会复用,新账号的菜单会先显示旧账号的模型,
    // 而那些名字在新账号的命名空间里可能根本不存在(同 forgetEngineCommands)。
    expect(modelsForgotten).toEqual(['gateway'])
  })

  it('★ 闸挡下来(没真删)⇒ 缓存也不许删 —— 账号还在,单子还得能用', () => {
    globalAccountId = 'gateway' // 第一道闸:它是全局默认账号
    harnessLayers = []
    modelsForgotten.length = 0
    expect((call('account:delete', 'gateway') as { ok: boolean }).ok).toBe(false)
    expect(modelsForgotten).toEqual([])
  })

  it('没说删哪个 / 表里没有 → 拒', () => {
    for (const bad of [undefined, '', 'ghost']) {
      expect((call('account:delete', bad) as { ok: boolean }).ok).toBe(false)
    }
  })
})

describe('account:token-status / account:set-token', () => {
  it('空/非字符串 id → 问的是空桶(不落到某个默认账号 —— 账号本来就没有隐式回落,§1.1④)', () => {
    for (const bad of [undefined, '', 42, null]) {
      expect(call('account:token-status', bad)).toEqual({ hasToken: false, secureStorage: true })
    }
  })
  it('传了 id → 问的是那个账号', () => {
    expect(call('account:token-status', 'gateway')).toEqual({ hasToken: true, secureStorage: true })
    expect(call('account:token-status', 'subscription')).toEqual({ hasToken: false, secureStorage: true })
  })
  it('set-token:id 摘不干净 → false,一个字节都不写', () => {
    for (const bad of [undefined, '', 42, null]) {
      expect(call('account:set-token', bad, 'sk-x')).toBe(false)
    }
    expect(tokenSets).toHaveLength(0)
  })
  it('令牌值原样往下传(空串 = 清除)', () => {
    expect(call('account:set-token', 'gateway', 'sk-x')).toBe(true)
    expect(call('account:set-token', 'gateway', '')).toBe(true)
    expect(tokenSets).toEqual([
      { id: 'gateway', token: 'sk-x' },
      { id: 'gateway', token: '' }
    ])
  })
})

describe('account:refresh-model-catalog(§3.2)', () => {
  it('没说刷新哪个 → 拒,不打请求', async () => {
    const r = (await call('account:refresh-model-catalog', undefined)) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(catalogSets).toHaveLength(0)
  })

  it('订阅账号(没有 baseUrl)→ 拒', async () => {
    const r = (await call('account:refresh-model-catalog', 'subscription')) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('网关账号')
  })

  it('网关账号但没设 baseUrl → 拒(种子网关账号没填地址)', async () => {
    const r = (await call('account:refresh-model-catalog', 'gateway')) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('服务地址')
  })

  it('填了地址但没令牌 → 拒,不打请求', async () => {
    table.find((a) => a.id === 'gateway')!.baseUrl = 'https://gw.example.com'
    const r = (await call('account:refresh-model-catalog', 'gateway')) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('令牌')
  })

  it('★ 拉成功 → 落进 setAccountModelCatalog,回包带上新账号', async () => {
    table.find((a) => a.id === 'gateway')!.baseUrl = 'https://gw.example.com'
    tokens['gateway'] = 'sk-x'
    catalogFetch = () => ({ ok: true, value: [{ id: 'sonnet' }] })
    const r = (await call('account:refresh-model-catalog', 'gateway')) as { ok: boolean; account?: Account }
    expect(r.ok).toBe(true)
    expect(catalogSets).toHaveLength(1)
    expect(catalogSets[0].id).toBe('gateway')
    expect((catalogSets[0].catalog as { items: unknown[] }).items).toEqual([{ id: 'sonnet' }])
    expect(r.account?.modelCatalog?.items).toEqual([{ id: 'sonnet' }])
  })

  it('openai 协议账号 → 走 fetchOpenAiModels(地址和令牌原样递过去),不走 Anthropic 那条', async () => {
    table.push({ id: 'oa', name: 'OpenAI', short: 'OA', protocol: 'openai', kind: 'gateway', models: {}, baseUrl: 'https://api.openai.com/v1' })
    tokens['oa'] = 'sk-o'
    let anthropicCalled = false
    catalogFetch = () => {
      anthropicCalled = true
      return { ok: true, value: [] }
    }
    const r = (await call('account:refresh-model-catalog', 'oa')) as { ok: boolean; account?: Account }
    expect(r.ok).toBe(true)
    expect(openAiCatalogCalls).toEqual([['https://api.openai.com/v1', 'sk-o']])
    expect(anthropicCalled).toBe(false)
    expect(r.account?.modelCatalog?.items).toEqual([{ id: 'gpt-5.5' }])
  })

  it('★ 没有服务地址的 key 账号(Grok Build)→ 拿这份 key 去问引擎;key 不对就把原话带回来,不写 store', async () => {
    table.push({ id: 'cu', name: 'Grok Build key', protocol: 'cursor', kind: 'gateway', models: {} })
    expect(await call('account:refresh-model-catalog', 'cu')).toMatchObject({ ok: false })
    expect(keyAsked).toEqual([])
    tokens = { cu: 'key-1' }
    expect(await call('account:refresh-model-catalog', 'cu')).toMatchObject({ ok: true })
    expect(keyAsked).toEqual(['key-1'])
    expect((catalogSets[0].catalog as { items: unknown[] }).items).toEqual([{ id: 'composer-2' }])
    tokens = { cu: 'bad' }
    expect(await call('account:refresh-model-catalog', 'cu')).toMatchObject({ ok: false, error: expect.stringContaining('key 不对') })
    expect(catalogSets).toHaveLength(1)
  })

  it('拉失败(网关报 401)→ 原样带回错误消息,不写 store', async () => {
    table.find((a) => a.id === 'gateway')!.baseUrl = 'https://gw.example.com'
    tokens['gateway'] = 'sk-bad'
    catalogFetch = () => ({ ok: false, message: '令牌不对或没权限(HTTP 401)。' })
    const r = (await call('account:refresh-model-catalog', 'gateway')) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('令牌不对')
    expect(catalogSets).toHaveLength(0)
  })
})

describe('account:refresh-usage(§3.3)', () => {
  it('订阅账号 → 拒,说清楚这条路管不到它', async () => {
    const r = (await call('account:refresh-usage', 'subscription')) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('会话内')
  })

  it('★ 内置接入方式 → 拒,说清楚内置不查用量、该去换接入方式;不写 store', async () => {
    table.find((a) => a.id === 'gateway')!.baseUrl = 'https://gw.example.com'
    tokens['gateway'] = 'sk-x'
    const r = (await call('account:refresh-usage', 'gateway')) as { ok: boolean; error?: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('内置的接入方式不查用量')
    expect(usageSets).toHaveLength(0)
  })

  it('★ 拉成功 → 落进 setAccountUsage,kind 恒为 gateway', async () => {
    table.find((a) => a.id === 'gateway')!.baseUrl = 'https://gw.example.com'
    tokens['gateway'] = 'sk-x'
    await bindUsageProvider()
    usageFetch = () => ({ ok: true, value: { spent: 24.5, limit: 120, window: '1mo', resetAt: '2026-09-01T00:00:00Z' } })
    const r = (await call('account:refresh-usage', 'gateway')) as { ok: boolean; account?: Account }
    expect(r.ok).toBe(true)
    expect(usageSets).toHaveLength(1)
    expect(usageSets[0].snapshot).toMatchObject({ kind: 'gateway', spent: 24.5, limit: 120 })
    expect(r.account?.usage).toMatchObject({ kind: 'gateway', spent: 24.5 })
  })
})

// §10 第 1 条(2026-08-31 拍板):一段会话结束时顺手刷一次网关用量,带节流。
describe('maybeRefreshGatewayUsageOnTurnEnd(§10 第 1 条)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-31T00:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('订阅账号 ⇒ 什么都不做(那条路是会话内推送,这里管不到)', async () => {
    await mod.maybeRefreshGatewayUsageOnTurnEnd('subscription')
    expect(usageSets).toHaveLength(0)
  })

  it('★ 网关账号、有令牌 ⇒ 刷一次', async () => {
    table.find((a) => a.id === 'gateway')!.baseUrl = 'https://gw.example.com'
    tokens['gateway'] = 'sk-x'
    await bindUsageProvider()
    usageFetch = () => ({ ok: true, value: { spent: 1, limit: 100, window: '1mo', resetAt: null } })
    await mod.maybeRefreshGatewayUsageOnTurnEnd('gateway')
    expect(usageSets).toHaveLength(1)
  })

  it('★ 节流:5 分钟内第二次调用不真的打请求', async () => {
    table.find((a) => a.id === 'gateway')!.baseUrl = 'https://gw.example.com'
    tokens['gateway'] = 'sk-x'
    await bindUsageProvider()
    let fetchCalls = 0
    usageFetch = () => {
      fetchCalls++
      return { ok: true, value: { spent: 1, limit: 100, window: '1mo', resetAt: null } }
    }
    await mod.maybeRefreshGatewayUsageOnTurnEnd('gateway')
    vi.setSystemTime(new Date('2026-08-31T00:04:00Z')) // 4 分钟后,还在节流窗口内
    await mod.maybeRefreshGatewayUsageOnTurnEnd('gateway')
    expect(fetchCalls).toBe(1)
    vi.setSystemTime(new Date('2026-08-31T00:06:00Z')) // 过了 5 分钟
    await mod.maybeRefreshGatewayUsageOnTurnEnd('gateway')
    expect(fetchCalls).toBe(2)
  })

  it('内置接入方式 ⇒ 不写 store,不抛错', async () => {
    table.find((a) => a.id === 'gateway')!.baseUrl = 'https://gw.example.com'
    tokens['gateway'] = 'sk-x'
    await expect(mod.maybeRefreshGatewayUsageOnTurnEnd('gateway')).resolves.toBeUndefined()
    expect(usageSets).toHaveLength(0)
  })

  it('没有令牌 ⇒ 跳过,不抛错(这条不是用户主动点的按钮)', async () => {
    table.find((a) => a.id === 'gateway')!.baseUrl = 'https://gw.example.com'
    await expect(mod.maybeRefreshGatewayUsageOnTurnEnd('gateway')).resolves.toBeUndefined()
    expect(usageSets).toHaveLength(0)
  })

  it('没有服务地址 ⇒ 跳过', async () => {
    await mod.maybeRefreshGatewayUsageOnTurnEnd('gateway')
    expect(usageSets).toHaveLength(0)
  })

  it('账号不存在(可能刚被删掉)⇒ 跳过,不抛错', async () => {
    await expect(mod.maybeRefreshGatewayUsageOnTurnEnd('ghost')).resolves.toBeUndefined()
  })
})

// 插件化 §4.3 ⑤:网关账号选了插件的接入方式 ⇒ 目录 / 用量交给那个插件;插件没在跑 ⇒ 说清楚,不回落内置。
describe('account.provider:按账号的接入方式分派', () => {
  /** account-ipc 在 loadModule 里被 resetModules 重新加载过,这里也得拿同一份 account-providers 实例。 */
  const providers = (): Promise<typeof import('./account-providers')> => import('./account-providers')
  const gw = (): Rec => {
    const g = table.find((a) => a.id === 'gateway')!
    g.baseUrl = 'https://gw.example.com'
    tokens['gateway'] = 'sk-gw'
    return g
  }
  const entry = (over: Partial<import('./account-providers').AccountProviderEntry> = {}): import('./account-providers').AccountProviderEntry => ({
    key: 'acme/lite',
    plugin: 'acme',
    owner: 'Acme',
    label: 'Acme 网关',
    kind: 'gateway',
    catalog: true,
    usage: true,
    ...over
  })

  it('★ 选了插件 ⇒ 目录交给插件,只递这个账号的地址和令牌;内置一次都不打', async () => {
    const ap = await providers()
    const seen: unknown[] = []
    ap.setAccountProviders('acme', [entry({ fetchCatalog: async (a) => (seen.push(a), [{ id: 'plug-model' }]) })])
    gw().provider = 'acme/lite'
    tokens['subscription'] = 'sk-other'
    let builtin = 0
    catalogFetch = () => (builtin++, { ok: true, value: [{ id: 'builtin' }] })
    const r = (await call('account:refresh-model-catalog', 'gateway')) as { ok: boolean; account?: Account }
    expect(r.ok).toBe(true)
    expect(seen).toEqual([{ baseUrl: 'https://gw.example.com', token: 'sk-gw' }])
    expect(builtin).toBe(0)
    expect((catalogSets[0].catalog as { items: unknown[] }).items).toEqual([{ id: 'plug-model' }])
  })

  it('★ 插件没在跑 ⇒ 报「没在跑」,不悄悄回落内置', async () => {
    gw().provider = 'acme/lite'
    let builtin = 0
    catalogFetch = () => (builtin++, { ok: true, value: [] })
    const c = (await call('account:refresh-model-catalog', 'gateway')) as { ok: boolean; error?: string }
    const u = (await call('account:refresh-usage', 'gateway')) as { ok: boolean; error?: string }
    expect(c.ok).toBe(false)
    expect(c.error).toContain('没在跑')
    expect(u.error).toContain('没在跑')
    expect(builtin).toBe(0)
    expect(catalogSets).toHaveLength(0)
    expect(usageSets).toHaveLength(0)
  })

  it('插件抛错 / 不提供这一项 ⇒ 错误带插件名,不写 store', async () => {
    const ap = await providers()
    ap.setAccountProviders('acme', [entry({ usage: false, fetchCatalog: async () => Promise.reject(new Error('网关 502')) })])
    gw().provider = 'acme/lite'
    const c = (await call('account:refresh-model-catalog', 'gateway')) as { ok: boolean; error?: string }
    expect(c.error).toContain('Acme')
    expect(c.error).toContain('网关 502')
    const u = (await call('account:refresh-usage', 'gateway')) as { ok: boolean; error?: string }
    expect(u.error).toContain('不提供用量')
    expect(catalogSets).toHaveLength(0)
    expect(usageSets).toHaveLength(0)
  })

  it('★ 会话结束顺手刷用量也走插件', async () => {
    const ap = await providers()
    ap.setAccountProviders('acme', [entry({ fetchUsage: async () => ({ spent: 7, limit: 50, window: '1mo', resetAt: null }) })])
    gw().provider = 'acme/lite'
    await mod.maybeRefreshGatewayUsageOnTurnEnd('gateway')
    expect(usageSets[0].snapshot).toMatchObject({ kind: 'gateway', spent: 7, limit: 50 })
  })

  it('没选插件的账号照走内置,哪怕有插件登记着', async () => {
    const ap = await providers()
    const fetchCatalog = vi.fn(async () => [{ id: 'plug' }])
    ap.setAccountProviders('acme', [entry({ fetchCatalog })])
    gw()
    catalogFetch = () => ({ ok: true, value: [{ id: 'builtin' }] })
    await call('account:refresh-model-catalog', 'gateway')
    expect(fetchCatalog).not.toHaveBeenCalled()
    expect((catalogSets[0].catalog as { items: unknown[] }).items).toEqual([{ id: 'builtin' }])
  })

  it('providers 只回视图(不带函数);登记变了广播;登录入口不在 / 抛错都回 ok:false 不抛', async () => {
    const ap = await providers()
    ap.setAccountProviders('acme', [entry({ login: { label: '登录' }, fetchCatalog: async () => [], runLogin: async () => ({ message: '好了' }) })])
    expect(broadcasts.some((b) => b.ch === 'account:providers-changed')).toBe(true)
    const list = (await call('account:providers')) as Array<Record<string, unknown>>
    expect(list).toEqual([{ key: 'acme/lite', plugin: 'acme', owner: 'Acme', label: 'Acme 网关', kind: 'gateway', catalog: true, usage: true, login: { label: '登录' } }])
    expect(await call('account:provider-login', 'acme/lite')).toEqual({ ok: true, message: '好了' })
    expect(await call('account:provider-login', 'nope/x')).toMatchObject({ ok: false })
    expect(await call('account:provider-login', 42)).toMatchObject({ ok: false })
    ap.setAccountProviders('acme', [entry({ login: { label: '登录' }, runLogin: async () => Promise.reject(new Error('用户关了')) })])
    expect(await call('account:provider-login', 'acme/lite')).toMatchObject({ ok: false, error: expect.stringContaining('用户关了') })
  })
})

describe('account-providers 的两道清洗', () => {
  it('sanitizeCatalog:去重、剪 id、丢负数 / 非数;上限 2000', async () => {
    const { sanitizeCatalog, PROVIDER_CATALOG_MAX } = await import('./account-providers')
    expect(sanitizeCatalog('x')).toEqual([])
    expect(sanitizeCatalog([{ id: ' a ', contextWindow: 0, inputPrice: 0 }, { id: 'a' }, null, { id: 3 }, { id: 'b', contextWindow: Infinity, inputPrice: NaN }])).toEqual([
      { id: 'a', inputPrice: 0 },
      { id: 'b' }
    ])
    const many = Array.from({ length: PROVIDER_CATALOG_MAX + 5 }, (_, i) => ({ id: `m${i}` }))
    expect(sanitizeCatalog(many)).toHaveLength(PROVIDER_CATALOG_MAX)
  })
  it('sanitizeUsage:spent 必须是非负数;limit ≤ 0 当没有;resetAt 解析不了当没有', async () => {
    const { sanitizeUsage } = await import('./account-providers')
    expect(sanitizeUsage(null)).toBeNull()
    expect(sanitizeUsage({ spent: '3' })).toBeNull()
    expect(sanitizeUsage({ spent: -0.1 })).toBeNull()
    expect(sanitizeUsage({ spent: 0 })).toEqual({ spent: 0, limit: null, window: '', resetAt: null })
    expect(sanitizeUsage({ spent: 2, limit: 10, window: ' 1mo-very-long-window-name ', resetAt: '2026-12-31T00:00:00Z' })).toEqual({
      spent: 2,
      limit: 10,
      window: '1mo-very-long-window',
      resetAt: '2026-12-31T00:00:00Z'
    })
  })
})
