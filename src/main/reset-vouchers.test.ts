import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { credsUnusableReason, keychainService, modelScopedFromLimits, parseCreds, retryDelayAfter429, usageFromEndpoint } from './reset-vouchers'

const NOW = Date.parse('2026-11-27T08:00:00Z')

describe('keychainService —— 必须和 CLI 的算法逐字一致,否则读不到它那份凭据', () => {
  it('没设 CLAUDE_CONFIG_DIR = 不带后缀', () => {
    expect(keychainService(undefined)).toBe('Claude Code-credentials')
    expect(keychainService('')).toBe('Claude Code-credentials')
  })
  it('设了 = sha256(NFC 归一后的路径) 前 8 位 hex', () => {
    const dir = '/Users/x/Library/Application Support/selena/claude-home'
    const h = createHash('sha256').update(dir).digest('hex').slice(0, 8)
    expect(keychainService(dir)).toBe(`Claude Code-credentials-${h}`)
  })
  it('NFD 写法的路径(macOS 文件系统给的)和 NFC 算出同一个名字', () => {
    const nfc = '/Users/é/claude-home'
    expect(keychainService(nfc.normalize('NFD'))).toBe(keychainService(nfc))
  })
})

describe('parseCreds', () => {
  it('取 claudeAiOauth 的 accessToken / expiresAt / scopes', () => {
    const c = parseCreds(JSON.stringify({ claudeAiOauth: { accessToken: 'tok', refreshToken: 'r', expiresAt: NOW + 1e6, scopes: ['user:inference', 'user:profile'] } }))
    expect(c).toEqual({ accessToken: 'tok', expiresAt: NOW + 1e6, scopes: ['user:inference', 'user:profile'], subscriptionType: null })
  })
  it('认不出 = null', () => {
    expect(parseCreds('')).toBeNull()
    expect(parseCreds('not json')).toBeNull()
    expect(parseCreds('{}')).toBeNull()
    expect(parseCreds(JSON.stringify({ claudeAiOauth: { accessToken: '' } }))).toBeNull()
  })
})

describe('credsUnusableReason —— 只读纪律:过期就跳过,绝不自己去 refresh', () => {
  const ok = { accessToken: 't', expiresAt: NOW + 3_600_000, scopes: ['user:profile'], subscriptionType: null }
  it('好的令牌放行', () => {
    expect(credsUnusableReason(ok, NOW)).toBeNull()
  })
  it('★ 过期 / 一分钟内要过期 = expired(等 CLI 自己刷,刷了会把 CLI 登出)', () => {
    expect(credsUnusableReason({ ...ok, expiresAt: NOW - 1 }, NOW)).toBe('expired')
    expect(credsUnusableReason({ ...ok, expiresAt: NOW + 30_000 }, NOW)).toBe('expired')
  })
  it('没有 user:profile(setup-token 那种长期令牌)= 不问', () => {
    expect(credsUnusableReason({ ...ok, scopes: ['user:inference'] }, NOW)).toBe('no-profile-scope')
  })
  it('scopes / expiresAt 缺省不拦(老格式),让服务端判', () => {
    expect(credsUnusableReason({ accessToken: 't', expiresAt: null, scopes: null, subscriptionType: null }, NOW)).toBeNull()
  })
  it('没凭据', () => {
    expect(credsUnusableReason(null, NOW)).toBe('no-creds')
  })
})

describe('retryDelayAfter429 —— 补发那一次隔多久', () => {
  it('★ Retry-After: 0 / 缺省 / 认不出 → 至少 3 秒(实测窗口是秒级,挨着补发还会撞)', () => {
    expect(retryDelayAfter429('0', () => 0)).toBe(3_000)
    expect(retryDelayAfter429(null, () => 0)).toBe(3_000)
    expect(retryDelayAfter429('soon', () => 0)).toBe(3_000)
  })
  it('带 0~4 秒抖动,免得和撞车的那一方再次同相', () => {
    expect(retryDelayAfter429('0', () => 0.999)).toBe(6_996)
  })
  it('服务端要求更久就听它的', () => {
    expect(retryDelayAfter429('10', () => 0)).toBe(10_000)
  })
  it('要等超过 30 秒 = 不补,交给下一轮', () => {
    expect(retryDelayAfter429('31', () => 0)).toBeNull()
  })
})

describe('parseCreds —— subscriptionType', () => {
  it('凭据里带着就取出来(pill 上那行「用量 · TEAM」靠它)', () => {
    const c = parseCreds(JSON.stringify({ claudeAiOauth: { accessToken: 't', subscriptionType: 'team' } }))
    expect(c?.subscriptionType).toBe('team')
  })
})

describe('usageFromEndpoint —— /api/oauth/usage 回包 → 权威 AccountUsage', () => {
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
  // 显示 51% / 82%。CLI 的 allowlist 会把 Fable 滤掉,所以这一格只能从这里来。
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
