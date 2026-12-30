import { describe, expect, it } from 'vitest'
import {
  cachedUtilization,
  createCliUsage,
  modelScopedFromLimits,
  screenEnv,
  subscriptionAccount,
  usageFromEndpoint
} from './reset-vouchers'

const MIN = 60_000
const grant = { id: 'g1', label: 'x', resets_left: 1, clears: ['five_hour', 'seven_day'], ends_at: null }

/** 一台假的 CLI:配置文件在内存里,问会话 / 开界面各按 CLI 实测的脾气改它。 */
function rig(opts: { ageMs?: number | null; login?: string | null } = {}) {
  const w = {
    now: 1_800_000_000_000,
    login: opts.login === undefined ? 'acc-a' : opts.login,
    cache: null as { fetchedAtMs: number; accountUuid: string; utilization: unknown } | null,
    pct: 10,
    asks: 0,
    screens: 0,
    /** 会话答得出来吗 / 界面查得成吗。 */
    askWorks: true,
    screenWorks: true,
    grants: [grant] as unknown[]
  }
  const fetchNow = (withVouchers: boolean): void => {
    w.cache = {
      fetchedAtMs: w.now,
      accountUuid: w.login ?? '',
      utilization: { five_hour: { utilization: w.pct, resets_at: null }, cedar_ember: withVouchers ? { eligible: true, grants: w.grants } : null }
    }
  }
  if (opts.ageMs != null) {
    fetchNow(false)
    w.now += opts.ageMs
  }
  const cli = createCliUsage({
    now: () => w.now,
    readConfig: async () => ({
      ...(w.login ? { oauthAccount: { accountUuid: w.login, organizationType: 'claude_team' } } : {}),
      ...(w.cache ? { cachedUsageUtilization: w.cache } : {})
    }),
    openScreen: async (done) => {
      w.screens++
      expect(await done()).toBe(false) // 开着的那一刻还没查完
      w.now += 2_000
      if (w.screenWorks) fetchNow(true)
      expect(await done()).toBe(w.screenWorks)
    }
  })
  const ask = async (): Promise<void> => {
    w.asks++
    if (w.askWorks) fetchNow(false)
  }
  const five = async (): Promise<number | undefined> => (await cli.readUsage(ask))?.windows[0]?.utilization
  return { w, cli, ask, five, fetchNow }
}

describe('createCliUsage —— 什么时候问会话、什么时候开界面', () => {
  it('★ 没用订阅登录(API key / 没登录)—— 一个 CLI 都不起', async () => {
    const { w, cli, ask } = rig({ login: null })
    expect(await cli.readUsage(ask)).toBeNull()
    expect(await cli.readVouchers()).toBeNull()
    expect([w.asks, w.screens]).toEqual([0, 0])
  })

  it('★ 冷启动:开一次界面,券单和用量一起到手,不再问会话', async () => {
    const { w, cli, five } = rig()
    expect(await five()).toBe(10)
    expect((await cli.readVouchers())?.vouchers.map((v) => v.id)).toEqual(['g1'])
    expect([w.asks, w.screens]).toEqual([0, 1])
  })

  it('pill 和礼盒同时来问 —— 只开一次界面', async () => {
    const { w, cli, ask } = rig()
    const [u, v] = await Promise.all([cli.readUsage(ask), cli.readVouchers()])
    expect(u?.windows).toHaveLength(1)
    expect(v?.vouchers).toHaveLength(1)
    expect(w.screens).toBe(1)
  })

  it('★ 之后每分钟只问一段会话;它那份不带券单,已经拿到的券不能因此消失', async () => {
    const { w, cli, five } = rig()
    await five()
    w.now += 90_000
    w.pct = 12
    expect(await five()).toBe(12)
    expect([w.asks, w.screens]).toEqual([1, 1])
    expect((await cli.readVouchers())?.vouchers).toHaveLength(1)
  })

  it('缓存不到一分钟 —— 谁都不问,给同一个对象', async () => {
    const { w, cli, ask } = rig()
    const first = await cli.readUsage(ask)
    w.now += 40_000
    expect(await cli.readUsage(ask)).toBe(first)
    expect([w.asks, w.screens]).toEqual([0, 1])
  })

  it('★ 缓存太新时不开界面(CLI 会直接画缓存、不发请求),等它旧了再开', async () => {
    const { w, cli } = rig({ ageMs: 30_000 })
    expect(await cli.readVouchers()).toBeNull()
    expect(w.screens).toBe(0)
    w.now += MIN
    expect((await cli.readVouchers())?.vouchers).toHaveLength(1)
  })

  it('★ 半小时才为券单再开一次;券用掉了就如实变空', async () => {
    const { w, cli } = rig()
    await cli.readVouchers()
    w.now += 25 * MIN
    await cli.readVouchers()
    expect(w.screens).toBe(1)
    w.now += 6 * MIN
    w.grants = []
    expect((await cli.readVouchers())?.vouchers).toEqual([])
    expect(w.screens).toBe(2)
  })

  it('★ 界面没查成 —— 5 分钟内不再开,用量改问会话,券单保留上一份', async () => {
    const { w, cli, five } = rig()
    await five()
    w.now += 31 * MIN
    w.screenWorks = false
    w.pct = 20
    expect(await five()).toBe(20)
    expect([w.asks, w.screens]).toEqual([1, 2])
    expect((await cli.readVouchers())?.vouchers).toHaveLength(1)
    w.now += 2 * MIN
    await five()
    expect(w.screens).toBe(2)
    w.now += 4 * MIN
    await five()
    expect(w.screens).toBe(3)
  })

  it('一段能问的会话都没有 —— 用量每 5 分钟靠开界面', async () => {
    const { w, five } = rig()
    w.askWorks = false
    await five()
    w.now += 3 * MIN
    w.pct = 30
    expect(await five()).toBe(10) // 还在信任期里,沿用
    w.now += 3 * MIN
    expect(await five()).toBe(30)
    expect(w.screens).toBe(2)
  })

  it('★ 哪条路都查不成 —— 上一份只撑 10 分钟,再老给 null', async () => {
    const { w, five } = rig()
    await five()
    w.askWorks = w.screenWorks = false
    w.now += 9 * MIN
    expect(await five()).toBe(10)
    w.now += 2 * MIN
    expect(await five()).toBeUndefined()
  })

  it('★ 换了账号 —— 旧账号的用量和券都不算', async () => {
    const { w, cli, ask } = rig()
    await cli.readVouchers()
    w.askWorks = w.screenWorks = false
    w.login = 'acc-b'
    expect(await cli.readUsage(ask)).toBeNull()
    expect(await cli.readVouchers()).toBeNull()
  })
})

describe('从 .claude.json 里认', () => {
  it('订阅账号:组织类型去掉 claude_ 前缀就是 pill 上那个套餐名', () => {
    expect(subscriptionAccount({ oauthAccount: { accountUuid: 'a', organizationType: 'claude_team' } })).toEqual({ uuid: 'a', subscriptionType: 'team' })
    expect(subscriptionAccount({ oauthAccount: { accountUuid: 'a' } })).toEqual({ uuid: 'a', subscriptionType: null })
    for (const c of [null, 'x', {}, { oauthAccount: {} }]) expect(subscriptionAccount(c)).toBeNull()
  })

  it('用量缓存:形状不对 / 不是这个账号的 = 没有', () => {
    const c = { fetchedAtMs: 5, accountUuid: 'a', utilization: { five_hour: {} } }
    expect(cachedUtilization({ cachedUsageUtilization: c }, 'a')).toEqual({ json: { five_hour: {} }, fetchedAt: 5 })
    expect(cachedUtilization({ cachedUsageUtilization: c }, 'b')).toBeNull()
    expect(cachedUtilization({ cachedUsageUtilization: { ...c, fetchedAtMs: '5' } }, 'a')).toBeNull()
    expect(cachedUtilization({}, 'a')).toBeNull()
  })
})

describe('screenEnv', () => {
  it('★ 别处带来的网关地址、令牌、会话变量都不进去;配置目录留着', () => {
    const env = screenEnv({ PATH: '/bin', ANTHROPIC_BASE_URL: 'u', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: '/d' })
    expect(env).toMatchObject({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/d' })
    expect(Object.keys(env).filter((k) => /^ANTHROPIC|TOKEN|^CLAUDECODE$/.test(k))).toEqual([])
  })
})

describe('usageFromEndpoint —— 用量回包 → 权威 AccountUsage', () => {
  // 2026-12-02 实测回包的节选(这台节点上真打的,字段原样)。
  const body = {
    five_hour: { utilization: 16, utilization_precise: 15.6, resets_at: '2026-12-02T10:30:00.845599+00:00', limit_dollars: null },
    seven_day: { utilization: 19, utilization_precise: 19, resets_at: '2026-12-05T12:00:00.845622+00:00', limit_dollars: null },
    seven_day_oauth_apps: null,
    seven_day_opus: null,
    seven_day_sonnet: null,
    limits: [{ kind: 'weekly_scoped', group: 'weekly', percent: 0, scope: { model: { id: null, display_name: 'Fable' } } }],
    cedar_ember: { eligible: true, grants: [] }
  }

  it('five_hour / seven_day 照 normalizeUsage 的口径映射,打上 fetchedAt;limits 里的 Fable 落成 model:Fable', () => {
    expect(usageFromEndpoint(body, 'team', 1234)).toEqual({
      available: true,
      subscriptionType: 'team',
      fetchedAt: 1234,
      windows: [
        { key: 'five_hour', label: 'Session · 5 小时', utilization: 15.6, resetsAt: '2026-12-02T10:30:00.845599+00:00' },
        { key: 'seven_day', label: 'Weekly · 7 天', utilization: 19, resetsAt: '2026-12-05T12:00:00.845622+00:00' },
        { key: 'model:Fable', label: 'Weekly · Fable', utilization: 0, resetsAt: null }
      ]
    })
  })

  it('utilization_precise 优先:utilization 是向上取整的(2026-12-05 实测 99.1 → 100),照它会把还剩 0.9% 说成满了', () => {
    const b = {
      five_hour: { utilization: 1, utilization_precise: 0.9, resets_at: null },
      seven_day: { utilization: 100, utilization_precise: 99.1, resets_at: null }
    }
    expect(usageFromEndpoint(b, null, 1)?.windows.map((w) => w.utilization)).toEqual([0.9, 99.1])
  })

  it('utilization_precise 缺失或不是数 → 退回 utilization', () => {
    const b = {
      five_hour: { utilization: 7, resets_at: null },
      seven_day: { utilization: 40, utilization_precise: null, resets_at: null }
    }
    expect(usageFromEndpoint(b, null, 1)?.windows.map((w) => w.utilization)).toEqual([7, 40])
  })

  // 2026-12-07 实测回包的 limits(字段原样):All models 51.4%、Fable 81.6% —— claude.ai 后台同一时刻
  // 显示 51% / 82%。这一格从 limits 里来。
  const limits1207 = [
    { kind: 'session', group: 'session', percent: 44, severity: 'normal', resets_at: '2026-12-07T09:00:00.407306+00:00', scope: null, is_active: false, percent_precise: 43.8 },
    { kind: 'weekly_all', group: 'weekly', percent: 52, severity: 'normal', resets_at: '2026-12-12T12:00:00.407334+00:00', scope: null, is_active: false, percent_precise: 51.4 },
    {
      kind: 'weekly_scoped',
      group: 'weekly',
      percent: 82,
      severity: 'warning',
      resets_at: '2026-12-12T12:00:00.407510+00:00',
      scope: { model: { id: null, display_name: 'Fable' }, surface: null },
      is_active: true,
      percent_precise: 81.6
    }
  ]

  it('★ 按模型的周额度不经 CLI 的 allowlist:Fable 那格出现,取 percent_precise', () => {
    const b = { ...body, limits: limits1207 }
    const fable = usageFromEndpoint(b, 'team', 1)?.windows.find((w) => w.key === 'model:Fable')
    expect(fable).toEqual({ key: 'model:Fable', label: 'Weekly · Fable', utilization: 81.6, resetsAt: '2026-12-12T12:00:00.407510+00:00' })
  })

  it('scope:null 的 session / weekly_all 不重复成一格(已由 five_hour / seven_day 覆盖)', () => {
    const keys = usageFromEndpoint({ ...body, limits: limits1207 }, 'team', 1)?.windows.map((w) => w.key)
    expect(keys).toEqual(['five_hour', 'seven_day', 'model:Fable'])
  })

  it('两格都认不出 = null(接口改了形状,退回会话那条路)', () => {
    expect(usageFromEndpoint({ cedar_ember: {} }, 'team', 1)).toBeNull()
    expect(usageFromEndpoint({ five_hour: { utilization: 'x' } }, 'team', 1)).toBeNull()
    expect(usageFromEndpoint(null, 'team', 1)).toBeNull()
    expect(usageFromEndpoint('oops', 'team', 1)).toBeNull()
  })
})

describe('modelScopedFromLimits —— 哪些 limits 条目算「按模型的周额度」', () => {
  const fable = { group: 'weekly', percent: 82, percent_precise: 81.6, resets_at: 'R', scope: { model: { display_name: 'Fable' }, surface: null } }

  it('percent_precise 缺失或不是数 → 退回 percent;两样都没有 = 整条不要', () => {
    expect(modelScopedFromLimits([{ ...fable, percent_precise: null }])).toEqual([{ display_name: 'Fable', utilization: 82, resets_at: 'R' }])
    expect(modelScopedFromLimits([{ ...fable, percent: 'x', percent_precise: undefined }])).toEqual([])
  })

  it('不是 weekly 组 / 没有模型名 / 带 surface(按入口计)的都不收', () => {
    expect(modelScopedFromLimits([{ ...fable, group: 'session' }])).toEqual([])
    expect(modelScopedFromLimits([{ ...fable, scope: { model: { display_name: '' }, surface: null } }])).toEqual([])
    expect(modelScopedFromLimits([{ ...fable, scope: { model: null, surface: null } }])).toEqual([])
    expect(modelScopedFromLimits([{ ...fable, scope: { model: { display_name: 'Fable' }, surface: 'cowork' } }])).toEqual([])
  })

  it('同名只取第一条(一个模型一格);认不出的形状不抛', () => {
    expect(modelScopedFromLimits([fable, { ...fable, percent_precise: 10 }])).toHaveLength(1)
    expect(modelScopedFromLimits(null)).toEqual([])
    expect(modelScopedFromLimits([null, 3, 'x', {}])).toEqual([])
  })
})
