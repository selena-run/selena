import { describe, it, expect, vi } from 'vitest'
import { __resetSwallowForTest } from './swallow'
import { CONNECT_FAILED_TEXT, LOGIN_GUIDANCE, dedupeCapabilityNames, friendlyResultError, isAuthExpiredText, isAuthMessage, isConnectFailedText, isSubstantiveEvent, mapMode, modeFromSdk, normalizeUsage, parseQuestions, rewindWithFileList, throttleAsync, toContextBreakdown, toContextCost, toFriendlyError, askSideVia } from './agent-helpers'
import type { SDKControlGetContextUsageResponse, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk'
import type { Capabilities } from '../shared/mcp'

const usage = (o: unknown): SDKControlGetUsageResponse => o as SDKControlGetUsageResponse

describe('normalizeUsage', () => {
  it('returns null for undefined input', () => {
    expect(normalizeUsage(undefined)).toBeNull()
  })

  it('marks unavailable when rate_limits_available is false', () => {
    const r = normalizeUsage(usage({ subscription_type: 'max', rate_limits_available: false }))
    expect(r).toEqual({ available: false, subscriptionType: 'max', windows: [] })
  })

  it('marks unavailable when rate_limits object is missing', () => {
    const r = normalizeUsage(usage({ subscription_type: null, rate_limits_available: true }))
    expect(r).toEqual({ available: false, subscriptionType: null, windows: [] })
  })

  it('maps the named windows and treats null utilization as 0 (does not drop them)', () => {
    const r = normalizeUsage(
      usage({
        subscription_type: 'pro',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 42, resets_at: '2026-01-01T00:00:00Z' },
          seven_day: { utilization: null, resets_at: null }
        }
      })
    )
    expect(r?.available).toBe(true)
    expect(r?.subscriptionType).toBe('pro')
    expect(r?.windows).toEqual([
      { key: 'five_hour', label: 'Session · 5 小时', utilization: 42, resetsAt: '2026-01-01T00:00:00Z' },
      { key: 'seven_day', label: 'Weekly · 7 天', utilization: 0, resetsAt: null }
    ])
  })

  it('appends model_scoped windows with a model: key', () => {
    const r = normalizeUsage(
      usage({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          model_scoped: [{ display_name: 'Fable', utilization: 10, resets_at: null }]
        }
      })
    )
    expect(r?.windows).toContainEqual({ key: 'model:Fable', label: 'Weekly · Fable', utilization: 10, resetsAt: null })
  })
})

describe('mapMode', () => {
  it('maps each friendly mode to the SDK permissionMode', () => {
    expect(mapMode('manual')).toBe('default')
    expect(mapMode('plan')).toBe('plan')
    expect(mapMode('auto')).toBe('auto')
    expect(mapMode('edit')).toBe('acceptEdits')
  })

  it('defaults to acceptEdits when unset', () => {
    expect(mapMode(undefined)).toBe('acceptEdits')
  })
})

describe('modeFromSdk(模型自己换档时唯一认得出来的信号)', () => {
  it('四档都能从 SDK 的 permissionMode 认回来 —— 且是 mapMode 的逆', () => {
    for (const m of ['manual', 'edit', 'plan', 'auto'] as const) expect(modeFromSdk(mapMode(m))).toBe(m)
  })

  // Selena 的四档里没有这两个,`mapMode` 也从不产出它们。编一个最像的塞进去 = 界面显示一个
  // 和实际不符的档,比不显示坏(「宁可不给,也别给一个会被误读的」)。
  it('bypassPermissions / dontAsk → null(别硬塞一档)', () => {
    expect(modeFromSdk('bypassPermissions')).toBeNull()
    expect(modeFromSdk('dontAsk')).toBeNull()
  })

  // 调用方是直接喂 `message.permissionMode` 进来的 —— 绝大多数 system 消息根本没有这个字段。
  it('缺席 / 非字符串 / 不认识的值 → null(= 别动当前档)', () => {
    expect(modeFromSdk(undefined)).toBeNull()
    expect(modeFromSdk(null)).toBeNull()
    expect(modeFromSdk(42)).toBeNull()
    expect(modeFromSdk('Plan')).toBeNull()
  })
})

describe('isAuthMessage', () => {
  it.each([
    'Invalid API key provided',
    'HTTP 401 Unauthorized',
    '403 forbidden',
    'oauth token expired',
    'you are not logged in',
    'authentication failed',
    'invalid_token'
  ])('flags auth-related message: %s', (msg) => {
    expect(isAuthMessage(msg)).toBe(true)
  })

  it('does not flag unrelated errors', () => {
    expect(isAuthMessage('file not found')).toBe(false)
    expect(isAuthMessage('syntax error near line 3')).toBe(false)
  })
})

describe('isAuthExpiredText — 认出 CLI 那句"登录挂了",且**只**认它', () => {
  it.each([
    // 用户实际撞到的那句(从 selena-state.json 的事件里原样抄回来的)
    'Failed to authenticate: OAuth session expired and could not be refreshed',
    'Failed to authenticate: invalid credentials',
    'OAuth session expired and could not be refreshed',
    'Your session has expired',
    'Invalid API key · Please run /login',
    'Not logged in'
  ])('认: %s', (t) => {
    expect(isAuthExpiredText(t)).toBe(true)
  })

  // ★ 这几条是这个函数存在的**全部理由**:它判的是模型写的话,判错就是往人脸上糊一个登录框。
  //   用户是工程师,让她讲 OAuth、贴带 401 的日志是日常 —— 宽口径的 isAuthMessage 在这里全踩雷。
  it.each([
    'OAuth 的刷新令牌过期之后,服务端会返回 invalid_grant,你可以这样处理……',
    '我看了一下,这个报错 "Failed to authenticate" 是从 src/auth.ts:42 抛出来的,原因是……',
    'You are not logged in to the staging environment — 我给你加一段登录逻辑?',
    '好的,我把 401 的分支补上了。'
  ])('不认(这是她在说话,不是它在报错): %s', (t) => {
    expect(isAuthExpiredText(t)).toBe(false)
  })

  it('长文本一律不认 —— 机器那句是孤零零一行', () => {
    expect(isAuthExpiredText(`Failed to authenticate: ${'x'.repeat(300)}`)).toBe(false)
  })

  it('空白不认', () => {
    expect(isAuthExpiredText('')).toBe(false)
    expect(isAuthExpiredText('   \n ')).toBe(false)
  })

  it('宽口径会误伤的那些,窄口径放过', () => {
    // isAuthMessage 对这两句都是 true —— 两者的口径差别就是这个 bug 的修法本身
    expect(isAuthMessage('我给这个接口加了 login 按钮')).toBe(true)
    expect(isAuthExpiredText('我给这个接口加了 login 按钮')).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// isConnectFailedText —— 与上面那个函数同构:CLI 把「连不上服务」也当一句普通正文发出来。
// 2026-08-29 用户在 colima 引擎上撞到的就是它(界面上只剩孤零零一句 "Request timed out")。
// ─────────────────────────────────────────────────────────────────────────────
describe('isConnectFailedText — 认出「连不上服务」那句机器话,且**只**认它', () => {
  it.each([
    'Request timed out', // MCP/控制协议那层(不带句号)
    'Request timed out.', // @anthropic-ai/sdk 的 APIConnectionTimeoutError(带句号)
    'Connection error.',
    'API Error: Connection error.',
    'Unable to connect to Anthropic services',
    'Failed to connect to api.anthropic.com: ETIMEOUT'
  ])('认: %s', (t) => {
    expect(isConnectFailedText(t)).toBe(true)
  })

  // ★ 同上:判的是**模型写的话**。判错的后果比认证那条更重 —— 那边是多弹一个登录框,
  //   这边是把模型真正的回答**整段换掉**。所以名单里只准有整句定式。
  it.each([
    '这个报错 "Request timed out" 一般是重试策略没配好,我建议……',
    '日志里那句 Connection error. 是 SDK 抛的,对应 APIConnectionError。',
    '我给这次请求加了超时:timeout 设成 30s,超了就 Request timed out。',
    'Failed to connect to the database: check the port first'
  ])('不认(这是她在说话,不是它在报错): %s', (t) => {
    expect(isConnectFailedText(t)).toBe(false)
  })

  it('长文本一律不认 —— 机器那句是孤零零一行', () => {
    expect(isConnectFailedText(`Request timed out ${'x'.repeat(200)}`)).toBe(false)
  })

  it('空白不认', () => {
    expect(isConnectFailedText('')).toBe(false)
    expect(isConnectFailedText('  \n ')).toBe(false)
  })

  it('顶替的那句人话得说清「跑在远程节点上时该查哪台机器」', () => {
    // 这次 bug 的用户价值全在这句话上:她的 VM 出不去外网,而界面此前只说"超时"。
    expect(CONNECT_FAILED_TEXT).toContain('远程节点')
  })
})

describe('friendlyResultError', () => {
  it('maps known subtypes to specific guidance', () => {
    expect(friendlyResultError('error_max_turns')).toContain('拆小')
    expect(friendlyResultError('error_max_budget_usd')).toContain('用量上限')
  })

  it('falls back to a generic message for unknown subtypes', () => {
    expect(friendlyResultError('error_something_new')).toContain('换个说法')
  })
})

describe('toFriendlyError', () => {
  it('returns login guidance for auth errors', () => {
    expect(toFriendlyError(new Error('401 unauthorized'))).toBe(LOGIN_GUIDANCE)
  })

  it('returns a generic message for other errors, never leaking the stack', () => {
    const msg = toFriendlyError(new Error('ENOENT: boom at /secret/path'))
    expect(msg).not.toContain('ENOENT')
    expect(msg).not.toContain('/secret/path')
  })

  it('handles non-Error throwables', () => {
    expect(typeof toFriendlyError('some string')).toBe('string')
    expect(typeof toFriendlyError(null)).toBe('string')
  })
})

describe('parseQuestions', () => {
  it('returns [] for non-array input', () => {
    expect(parseQuestions(undefined)).toEqual([])
    expect(parseQuestions({})).toEqual([])
  })

  it('parses a well-formed question', () => {
    const out = parseQuestions([
      {
        question: '删除范围?',
        header: '范围',
        multiSelect: true,
        options: [
          { label: '仅此文件', description: '' },
          { label: '整个目录', description: '含子目录' }
        ]
      }
    ])
    expect(out).toEqual([
      {
        question: '删除范围?',
        header: '范围',
        multiSelect: true,
        options: [
          { label: '仅此文件', description: '' },
          { label: '整个目录', description: '含子目录' }
        ]
      }
    ])
  })

  it('drops options with no label and questions with no valid options', () => {
    const out = parseQuestions([
      { question: 'ok?', header: 'h', options: [{ description: 'no label' }] },
      { question: '', header: 'h', options: [{ label: 'x', description: '' }] }
    ])
    expect(out).toEqual([])
  })

  it('defaults multiSelect to false and missing description to empty string', () => {
    const out = parseQuestions([{ question: 'q', header: '', options: [{ label: 'a' }] }])
    expect(out[0].multiSelect).toBe(false)
    expect(out[0].options[0].description).toBe('')
  })
})

describe('isSubstantiveEvent — 首响应看门狗的判据', () => {
  it('treats the "nothing actually happened yet" kinds as non-substantive', () => {
    // 实测:服务地址连不上时,一轮里只会出现 session + thinking-start,然后彻底安静。
    for (const k of ['session', 'thinking-start', 'busy', 'title']) expect(isSubstantiveEvent(k), k).toBe(false)
  })
  it('counts anything that means the model/tools actually responded', () => {
    // usage 很关键:扩展思考时每 ~1.5s 一条(thinking_tokens),所以"想很久"不会误报。
    // tool 同理:长命令一开始就有 start 事件。
    for (const k of ['usage', 'tool', 'assistant-delta', 'assistant-text', 'thinking-delta', 'todos', 'result', 'notice'])
      expect(isSubstantiveEvent(k), k).toBe(true)
  })
  // ⚠️ `compacting` 落在"实质事件"这一边 —— 这正是 agent.ts 的 emit 必须**先**接住它、
  //    而且那三支必须是 if/else 链的原因(见下面那条源码约定)。
  it('compacting 也算实质事件(所以 emit 里的顺序不是可有可无的)', () => {
    expect(isSubstantiveEvent('compacting')).toBe(true)
  })
})

// ⓘ 「整理记忆期间看门狗得下岗」那条约定原来在这里、靠 grep agent.ts 的源码守着(emit 是
//   createSession 内部的闭包,拿不到手)。2026-08-29 判据抽成了纯函数 `stallAction`
//   (agent-stall.ts),于是那条约定升级成了**真的行为测试** —— 见 agent-stall.test.ts。

// ─────────────────────────────────────────────────────────────────────────────
// throttleAsync —— 用量探测的节流(agent.ts 的 probeUsage)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 守的是「别把子进程拉爆」:渲染侧每 45s 轮询一次 agent:usage,没有活跃会话时每一次都会
// 落到探测上,而每次真探测都要拉起一个 claude 子进程。TTL 和「失败也缓存」这两条一旦回归,
// 表现不是报错,是后台默默每分钟起一个进程 —— 没人会注意到,所以得有测试盯着。

describe('throttleAsync', () => {
  it('TTL 内只跑一次,后来的调用拿的是同一个结果', async () => {
    let calls = 0
    let now = 1000
    const t = throttleAsync(500, async () => ++calls, () => now)
    expect(await t.get()).toBe(1)
    now = 1400 // 还没到 500
    expect(await t.get()).toBe(1)
    expect(calls).toBe(1)
  })

  it('过了 TTL 才真跑第二次', async () => {
    let calls = 0
    let now = 1000
    const t = throttleAsync(500, async () => ++calls, () => now)
    await t.get()
    now = 1500 // 边界:>= ttl 就算过期
    expect(await t.get()).toBe(2)
    expect(calls).toBe(2)
  })

  it('并发调用共享同一次执行 —— 不会同时拉起两个子进程', async () => {
    let calls = 0
    let release: (v: number) => void = () => {}
    const t = throttleAsync(500, () => {
      calls++
      return new Promise<number>((r) => {
        release = r
      })
    }, () => 1000)
    const a = t.get()
    const b = t.get()
    const c = t.get()
    expect(calls).toBe(1)
    release(7)
    expect(await Promise.all([a, b, c])).toEqual([7, 7, 7])
  })

  it('失败也进缓存 —— 稳定失败的探测不会被轮询无限重试', async () => {
    // 这一条是刻意的行为,不是 bug:重试的代价是每 45s 白拉一个子进程。
    let calls = 0
    let now = 1000
    const t = throttleAsync(500, async () => {
      calls++
      return null
    }, () => now)
    expect(await t.get()).toBeNull()
    now = 1200
    expect(await t.get()).toBeNull()
    expect(calls).toBe(1)
    now = 1600 // 等满一个 TTL 之后才允许再试
    expect(await t.get()).toBeNull()
    expect(calls).toBe(2)
  })

  it('抛出来的错误不进缓存 —— 下一次照样重试', async () => {
    // 和「返回 null」不同:probeUsage 自己 catch 成 null,所以真抛到这一层的是编程错误,
    // 缓存一个异常只会把它藏起来。
    let calls = 0
    const t = throttleAsync(500, async () => {
      calls++
      throw new Error('boom')
    }, () => 1000)
    await expect(t.get()).rejects.toThrow('boom')
    await expect(t.get()).rejects.toThrow('boom')
    expect(calls).toBe(2)
  })

  it('reset() 之后立刻重跑', async () => {
    let calls = 0
    const t = throttleAsync(500, async () => ++calls, () => 1000)
    await t.get()
    t.reset()
    expect(await t.get()).toBe(2)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// rewindWithFileList —— B7 的补丁(设计文档 §6.5)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 2026-08-27 真机实测:`q.rewindFiles(uuid)` 在**非 dryRun** 时不回 `filesChanged`,于是
// 界面上确认卡刚写「涉及 3 个文件」、按下去回一句「还原了 0 个文件」,而文件其实全回去了。
// 四条回退路(mac 活/历史标签 × VM 活/历史标签)都从这里过,所以这一组测试是那四条路的共同底。

describe('rewindWithFileList —— 真回退也要回得出「改了哪些文件」(B7)', () => {
  it('★ 非 dryRun 没有清单 ⇒ 用干跑那份,而且干跑必须**排在真回退之前**', async () => {
    const order: boolean[] = []
    const r = await rewindWithFileList(async (dryRun) => {
      order.push(dryRun)
      return dryRun
        ? { canRewind: true, filesChanged: ['a.ts', 'b.ts'], insertions: 3, deletions: 1 }
        : { canRewind: true }
    })
    // 顺序反了就永远拿不到数:回退之后再干跑,已经在检查点上、清单必然空。
    expect(order).toEqual([true, false])
    expect(r).toEqual({ canRewind: true, filesChanged: ['a.ts', 'b.ts'], insertions: 3, deletions: 1 })
  })

  it('★ 非 dryRun 回的是空数组也算「没有」(所以是 ||,不是 ??)', async () => {
    const r = await rewindWithFileList(async (dryRun) =>
      dryRun
        ? { canRewind: true, filesChanged: ['a.ts'], insertions: 2, deletions: 0 }
        : { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 }
    )
    expect(r.filesChanged).toEqual(['a.ts'])
    expect(r.insertions).toBe(2)
  })

  it('哪天 SDK 补上了非 dryRun 的清单 ⇒ 优先用真回退那份(干跑那份自动失效)', async () => {
    const r = await rewindWithFileList(async (dryRun) =>
      dryRun
        ? { canRewind: true, filesChanged: ['stale.ts'], insertions: 9, deletions: 9 }
        : { canRewind: true, filesChanged: ['real.ts'], insertions: 1, deletions: 2 }
    )
    expect(r).toEqual({ canRewind: true, filesChanged: ['real.ts'], insertions: 1, deletions: 2 })
  })

  it('★ 干跑失败**不挡**真回退 —— 拿不到数字而已,回退本身是用户已经按下去的那件事', async () => {
    let real = 0
    const r = await rewindWithFileList(async (dryRun) => {
      if (dryRun) throw new Error('干跑炸了')
      real++
      return { canRewind: true }
    })
    expect(real).toBe(1)
    expect(r).toEqual({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 })
  })

  it('干跑失败要进运行日志 —— 否则界面那句「还原了 0 个文件」查不到原因(R4)', async () => {
    __resetSwallowForTest()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await rewindWithFileList(async (dryRun) => {
        if (dryRun) throw new Error('干跑炸了')
        return { canRewind: true }
      })
      const logged = warn.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
      expect(logged).toContain('[sdk:rewind-dry]')
      expect(logged).toContain('干跑炸了')
    } finally {
      warn.mockRestore()
    }
  })

  it('回不去 ⇒ 带 error,而且缺 error 时补的是那句人话', async () => {
    expect(await rewindWithFileList(async () => ({ canRewind: false, error: '这条消息之前没有文件快照。' }))).toEqual({
      canRewind: false,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
      error: '这条消息之前没有文件快照。'
    })
    expect((await rewindWithFileList(async () => ({ canRewind: false }))).error).toBe('无法回退到该版本。')
  })

  it('真回退抛了就往外抛 —— 翻人话是各调用点自己的 catch 干的(别在这儿吞)', async () => {
    await expect(
      rewindWithFileList(async (dryRun) => {
        if (dryRun) return { canRewind: true, filesChanged: ['a.ts'] }
        throw new Error('CLI 没了')
      })
    ).rejects.toThrow('CLI 没了')
  })

  it('约定:四条回退路都不许裸调非 dryRun 的 rewindFiles', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    for (const f of ['./agent.ts', './harness/node/headless-query-driver.ts', './harness/node/rewind.ts']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8')
      expect(src, `${f} 不再经 rewindWithFileList —— B7 回归:界面又要报「还原了 0 个文件」`).toContain(
        'rewindWithFileList'
      )
    }
  })
})

describe('dedupeCapabilityNames', () => {
  const caps = (o: Partial<Capabilities>): Capabilities => ({
    tools: [],
    skills: [],
    agents: [],
    mcpServers: [],
    slashCommands: [],
    plugins: [],
    model: '',
    permissionMode: '',
    version: '',
    ok: true,
    ...o
  })

  it('真实现场:2026-09-11 那份快照里 selena-skills:archify 出现两次', () => {
    // 原样搬自 ~/Library/Application Support/selena-dev/capabilities.json
    // (capturedAt 2026-09-11T08:20:07.096Z —— 比第一条 duplicate key 警告早 10ms)。
    const out = dedupeCapabilityNames(
      caps({ skills: ['selena-commands:feishu-todo', 'selena-skills:archify', 'selena-skills:archify', 'design'] })
    )
    expect(out.skills).toEqual(['selena-commands:feishu-todo', 'selena-skills:archify', 'design'])
    // 计数才是用户看得见的那一半:面板当时写的是 4,实际 3。
    expect(out.skills.length).toBe(3)
  })

  it('保序 —— 留第一次出现的位置,不重排', () => {
    const out = dedupeCapabilityNames(caps({ tools: ['Bash', 'Read', 'Bash', 'Edit', 'Read'] }))
    expect(out.tools).toEqual(['Bash', 'Read', 'Edit'])
  })

  it('四张名字清单都洗(tools / skills / agents / slashCommands)', () => {
    const out = dedupeCapabilityNames(
      caps({ tools: ['a', 'a'], skills: ['b', 'b'], agents: ['c', 'c'], slashCommands: ['d', 'd'] })
    )
    expect([out.tools, out.skills, out.agents, out.slashCommands]).toEqual([['a'], ['b'], ['c'], ['d']])
  })

  it('mcpServers / plugins 原样不动 —— 同名对象算不算同一个还没有判据', () => {
    const mcpServers = [
      { name: 'x', status: 'connected' },
      { name: 'x', status: 'failed' }
    ]
    const plugins = [{ name: 'p' }, { name: 'p' }]
    const out = dedupeCapabilityNames(caps({ mcpServers, plugins }))
    expect(out.mcpServers).toEqual(mcpServers)
    expect(out.plugins).toEqual(plugins)
  })

  it('不改原对象,其余字段原样带过', () => {
    const src = caps({ skills: ['a', 'a'], model: 'opus', version: '2.1.0', capturedAt: '2026-09-11T08:20:07.096Z' })
    const out = dedupeCapabilityNames(src)
    expect(src.skills).toEqual(['a', 'a']) // 原对象没被动
    expect(out).not.toBe(src)
    expect([out.model, out.version, out.capturedAt]).toEqual(['opus', '2.1.0', '2026-09-11T08:20:07.096Z'])
  })

  it('约定:写快照只许走 rememberCapabilities 那一个口', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const src = readFileSync(new URL('./agent.ts', import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)) // 注释里提到这个名字的不算
      .join('\n')
    // 每一处给 `lastCapabilities` 赋值的右边都必须是洗过的东西。`===` 排除掉(那是比较,
    // 不是赋值)。今天应该是两处:rememberCapabilities 里的 `clean`、读盘那条的
    // `dedupeCapabilityNames(disk)` —— 数量不钉死,钉的是"每一处都洗过"这条性质。
    const rhs = [...src.matchAll(/lastCapabilities\s*=(?!=)\s*(.+)/g)].map((m) => m[1])
    expect(rhs.length, '一处赋值都没有了?那这条守卫在守空气').toBeGreaterThanOrEqual(2)
    for (const r of rhs) {
      expect(/\bclean\b|dedupeCapabilityNames\(/.test(r), `这一处绕开了去重:lastCapabilities = ${r}`).toBe(true)
    }
  })
})

describe('toContextCost —— 逐项上下文占用', () => {
  // 原样搬自 e2e/labs/_context-usage-probe.mjs 第三趟(detail:'full' + 一台进程内 MCP server)
  // 的真回包骨架。**这几个数是实测的,不是编的** —— 下面两条不变式都靠它们才有意义。
  const real = {
    model: 'claude-opus-5[1m]',
    totalTokens: 13801,
    maxTokens: 300000,
    percentage: 5,
    categories: [
      { name: 'System prompt', tokens: 2973, color: '' },
      { name: 'System tools', tokens: 7299, color: '' },
      { name: 'MCP tools (deferred)', tokens: 582, color: '', isDeferred: true },
      { name: 'System tools (deferred)', tokens: 13074, color: '', isDeferred: true },
      { name: 'Custom agents', tokens: 662, color: '' },
      { name: 'Skills', tokens: 2859, color: '' },
      { name: 'Messages', tokens: 8, color: '' },
      { name: 'Free space', tokens: 253199, color: '' }
    ],
    mcpTools: [
      { name: 'mcp__probe__chunky', serverName: 'probe', tokens: 489, isLoaded: false },
      { name: 'mcp__probe__tiny', serverName: 'probe', tokens: 93, isLoaded: false }
    ],
    agents: [],
    skills: {
      totalSkills: 22,
      includedSkills: 22,
      tokens: 2859,
      skillFrontmatter: [
        { name: 'claude-security:scan', source: 'plugin', tokens: 154 },
        { name: 'cwc-makers:cardputer-buddy', source: 'plugin', tokens: 147 }
      ]
    },
    isAutoCompactEnabled: true,
    apiUsage: null
  }
  const raw = (o: unknown): SDKControlGetContextUsageResponse => o as SDKControlGetContextUsageResponse

  it('读得出总量、窗口、逐项', () => {
    const c = toContextCost(raw(real))!
    expect(c.totalTokens).toBe(13801)
    expect(c.maxTokens).toBe(300000)
    expect(c.skills).toEqual([
      { name: 'claude-security:scan', tokens: 154 },
      { name: 'cwc-makers:cardputer-buddy', tokens: 147 }
    ])
    expect(c.mcpTools).toEqual([
      { name: 'mcp__probe__chunky', server: 'probe', tokens: 489, loaded: false },
      { name: 'mcp__probe__tiny', server: 'probe', tokens: 93, loaded: false }
    ])
  })

  it('deferredTokens 从 categories 的 isDeferred 行来 —— 而不是从 mcpTools 求和', () => {
    // 这一条钉的是实测踩到的坑:内置工具那 13074 **只有 categories 报得出来**
    // (`deferredBuiltinTools[]` 在这个 CLI 版本是空数组)。按 mcpTools 求和会漏成 582。
    const c = toContextCost(raw(real))!
    expect(c.deferredTokens).toBe(582 + 13074)
    expect(c.deferredTokens).not.toBe(582)
  })

  it('不变式:deferred 不在 totalTokens 里 —— 非 deferred 的几类加起来正好等于 total', () => {
    // 2973+7299+662+2859+8 = 13801。这条一旦变了,面板上"按需加载省下 X"就从
    // "省下的"变成了"已经花了的",必须当场红。
    const inWindow = real.categories
      .filter((x) => !x.isDeferred && x.name !== 'Free space')
      .reduce((s, x) => s + x.tokens, 0)
    expect(inWindow).toBe(real.totalTokens)
  })

  it('同名去重 —— 带数的表重复一条就是合计往多了报', () => {
    const dup = {
      ...real,
      mcpTools: [...real.mcpTools, { name: 'mcp__probe__chunky', serverName: 'probe', tokens: 489, isLoaded: false }],
      skills: {
        ...real.skills,
        skillFrontmatter: [...real.skills.skillFrontmatter, { name: 'claude-security:scan', source: 'plugin', tokens: 154 }]
      }
    }
    const c = toContextCost(raw(dup))!
    expect(c.mcpTools).toHaveLength(2)
    expect(c.skills).toHaveLength(2)
    expect(c.mcpTools.reduce((s, t) => s + t.tokens, 0)).toBe(582)
  })

  it('isLoaded 缺省当 false —— 宁可说成"没进窗口"也别把省下的报成花掉的', () => {
    const c = toContextCost(raw({ ...real, mcpTools: [{ name: 'mcp__x__y', serverName: 'x', tokens: 10 }] }))!
    expect(c.mcpTools[0]!.loaded).toBe(false)
  })

  it('读不出总量/窗口就是 null(不是一份全 0 的数)——"没测到"和"不占地方"必须分得开', () => {
    expect(toContextCost(null)).toBeNull()
    expect(toContextCost(undefined)).toBeNull()
    expect(toContextCost(raw({ totalTokens: 0, maxTokens: 300000 }))).toBeNull()
    expect(toContextCost(raw({ totalTokens: 100, maxTokens: 0 }))).toBeNull()
    expect(toContextCost(raw({ totalTokens: 'x', maxTokens: 'y' }))).toBeNull()
  })

  it('缺字段不抛 —— 控制协议的回包是实验性的,少一段就当没有', () => {
    const c = toContextCost(raw({ totalTokens: 100, maxTokens: 200 }))!
    expect(c).toEqual({ totalTokens: 100, maxTokens: 200, deferredTokens: 0, skills: [], mcpTools: [] })
  })

  it('dedupeCapabilityNames 顺手把 contextCost 里的两张表也洗了', () => {
    const caps2 = {
      tools: [], skills: [], agents: [], mcpServers: [], slashCommands: [], plugins: [],
      model: '', permissionMode: '', version: '', ok: true,
      contextCost: {
        totalTokens: 10, maxTokens: 100, deferredTokens: 0,
        skills: [{ name: 'a', tokens: 5 }, { name: 'a', tokens: 5 }],
        mcpTools: [{ name: 'b', server: 's', tokens: 3, loaded: false }, { name: 'b', server: 's', tokens: 3, loaded: false }]
      }
    } satisfies Capabilities
    const out = dedupeCapabilityNames(caps2)
    expect(out.contextCost!.skills).toHaveLength(1)
    expect(out.contextCost!.mcpTools).toHaveLength(1)
  })

  it('没有 contextCost 的快照过一遍去重也不会平白长出一个空的', () => {
    const out = dedupeCapabilityNames({
      tools: [], skills: [], agents: [], mcpServers: [], slashCommands: [], plugins: [],
      model: '', permissionMode: '', version: '', ok: true
    })
    expect('contextCost' in out).toBe(false)
  })
})

describe('约定:探上下文占用必须排在 MCP 握手落定之后', () => {
  it('refreshCapabilities 里 settleMcpStatus 在 probeContextCost 前面', () => {
    // 实测过的坑(e2e/labs/_context-usage-probe.mjs 第三趟 vs 第四趟):握手还没落定就问
    // getContextUsage,`mcpTools` **恒空**,而且不抛、不报错、只是少一段 —— 面板会安安静静
    // 地把"外部工具不占地方"画出来。顺序一旦被哪次重构调过来,这里当场红。
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const src = readFileSync(new URL('./agent.ts', import.meta.url), 'utf8')
    const body = src.slice(src.indexOf('export async function refreshCapabilities'))
    const settle = body.indexOf('await settleMcpStatus(')
    const probe = body.indexOf('await probeContextCost(')
    expect(settle, 'refreshCapabilities 里找不到 settleMcpStatus 调用了?').toBeGreaterThan(-1)
    expect(probe, 'refreshCapabilities 里找不到 probeContextCost 调用了?').toBeGreaterThan(-1)
    expect(settle, '顺序反了:probeContextCost 跑在握手落定之前,mcpTools 会静默为空').toBeLessThan(probe)
  })

  it('探占用走的是 summary —— full 的 3~11s 会把 20s 预算顶穿', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const src = readFileSync(new URL('./agent.ts', import.meta.url), 'utf8')
    expect(/getContextUsage\(\{\s*detail:\s*'summary'\s*\}\)/.test(src)).toBe(true)
  })
})

describe('toContextBreakdown —— 「记忆」表点开后的分项', () => {
  // 骨架原样搬自 2026-11-19 在 0.3.322 上的 `getContextUsage({ detail: 'full' })` 实测(idle 会话)。
  // 那一趟 summary 报 Memory files 5564、full 报 12494 —— 所以分项只走 full。
  const real = {
    model: 'claude-opus-5-5',
    totalTokens: 23794,
    maxTokens: 250000,
    percentage: 10,
    categories: [
      { id: 'system_prompt', name: 'System prompt', kind: 'used', tokens: 142, color: '' },
      { id: 'system_tools', name: 'System tools', kind: 'used', tokens: 8838, color: '' },
      { id: 'system_tools_deferred', name: 'System tools (deferred)', kind: 'deferred', tokens: 16432, color: '', isDeferred: true },
      { id: 'memory_files', name: 'Memory files', kind: 'used', tokens: 12494, color: '' },
      { id: 'skills', name: 'Skills', kind: 'used', tokens: 2310, color: '' },
      { id: 'messages', name: 'Messages', kind: 'used', tokens: 10, color: '' },
      { id: 'autocompact_buffer', name: 'Autocompact buffer', kind: 'buffer', tokens: 33000, color: '' },
      { id: 'free_space', name: 'Free space', kind: 'free', tokens: 193206, color: '' }
    ],
    memoryFiles: [{ path: '/x/MEMORY.md', type: 'AutoMem', tokens: 12494 }],
    mcpTools: [
      { name: 'mcp__a__big', serverName: 'a', tokens: 300, isLoaded: true },
      { name: 'mcp__a__small', serverName: 'a', tokens: 20, isLoaded: true },
      { name: 'mcp__b__x', serverName: 'b', tokens: 900, isLoaded: false }
    ],
    agents: [],
    autoCompactThreshold: 217000,
    isAutoCompactEnabled: true,
    messageBreakdown: {
      toolCallTokens: 40, toolResultTokens: 400, attachmentTokens: 0, assistantMessageTokens: 50, userMessageTokens: 30,
      redirectedContextTokens: 2, unattributedTokens: 10,
      toolCallsByType: [
        { name: 'Read', callTokens: 10, resultTokens: 300 },
        { name: 'Bash', callTokens: 30, resultTokens: 100 },
        { name: 'Noop', callTokens: 0, resultTokens: 0 }
      ],
      attachmentsByType: []
    },
    apiUsage: null
  }
  const raw = (o: unknown): SDKControlGetContextUsageResponse => o as SDKControlGetContextUsageResponse

  it('总量 / 窗口 / 压缩点 / 行按 CLI 顺序原样收', () => {
    const b = toContextBreakdown(raw(real))!
    expect(b.totalTokens).toBe(23794)
    expect(b.maxTokens).toBe(250000)
    expect(b.autoCompactAt).toBe(217000)
    expect(b.rows.map((r) => r.id)).toEqual(real.categories.map((c) => c.id))
    expect(b.rows.find((r) => r.id === 'system_tools_deferred')!.kind).toBe('deferred')
  })

  it('不变式:used 的几行加起来就是 total —— deferred / buffer / free 都不在里面', () => {
    const b = toContextBreakdown(raw(real))!
    expect(b.rows.filter((r) => r.kind === 'used').reduce((s, r) => s + r.tokens, 0)).toBe(b.totalTokens)
  })

  it('「对话」拆开的几项含 other(unattributed + redirected);按工具降序、丢掉 0', () => {
    const b = toContextBreakdown(raw(real))!
    expect(b.messages).toMatchObject({ toolCalls: 40, toolResults: 400, assistant: 50, user: 30, other: 12 })
    expect(b.messages!.byTool).toEqual([
      { name: 'Read', tokens: 310 },
      { name: 'Bash', tokens: 130 }
    ])
  })

  it('MCP 按服务器合计,只算进了窗口的(isLoaded:true)', () => {
    const b = toContextBreakdown(raw(real))!
    expect(b.mcpServers).toEqual([{ name: 'a', tokens: 320, tools: 2 }])
  })

  it('自动压缩关着 → autoCompactAt 为 null(不拿阈值数充数)', () => {
    expect(toContextBreakdown(raw({ ...real, isAutoCompactEnabled: false }))!.autoCompactAt).toBeNull()
  })

  it('kind 不认识的行丢掉 —— SDK 说未知值当没有,硬塞进 used 会把没进窗口的画成正在花', () => {
    const b = toContextBreakdown(raw({ ...real, categories: [...real.categories, { name: 'Future', kind: 'mystery', tokens: 5 }] }))!
    expect(b.rows.some((r) => r.name === 'Future')).toBe(false)
  })

  it('读不出总量/窗口 → null;缺 messageBreakdown → messages 为 null(不是一份全 0)', () => {
    expect(toContextBreakdown(null)).toBeNull()
    expect(toContextBreakdown(raw({ totalTokens: 0, maxTokens: 1 }))).toBeNull()
    const b = toContextBreakdown(raw({ totalTokens: 100, maxTokens: 200 }))!
    expect(b.messages).toBeNull()
    expect(b.rows).toEqual([])
    expect(b.autoCompactAt).toBeNull()
  })
})

describe('askSideVia —— 侧问(CLI /btw)', () => {
  const qWith = (fn: unknown) => ({ askSideQuestion: fn })

  it('SDK 没有这个方法 → 说清楚,不抛', async () => {
    await expect(askSideVia({}, 'q', [])).resolves.toEqual({ ok: false, error: expect.stringContaining('没有侧问接口') })
    await expect(askSideVia(null, 'q', [])).resolves.toMatchObject({ ok: false })
  })

  it('正常回答 → ok + text;synthetic 原样带出', async () => {
    await expect(askSideVia(qWith(async () => ({ response: 'PLUM-7', synthetic: false })), 'q', [])).resolves.toEqual({
      ok: true,
      text: 'PLUM-7',
      synthetic: false
    })
    await expect(askSideVia(qWith(async () => ({ response: '(兜底的话)', synthetic: true })), 'q', [])).resolves.toEqual({
      ok: true,
      text: '(兜底的话)',
      synthetic: true
    })
  })

  // CLI 明说"这次没有答案"是 response:null / 整个回 null —— 不能收成空串,界面要照实说。
  it('没有答案 → text:null(不是空串)', async () => {
    await expect(askSideVia(qWith(async () => null), 'q', [])).resolves.toEqual({ ok: true, text: null, synthetic: false })
    await expect(askSideVia(qWith(async () => ({ response: null, synthetic: true })), 'q', [])).resolves.toEqual({
      ok: true,
      text: null,
      synthetic: false
    })
  })

  it('history 只在非空时带;signal 透传;this 绑在 q 上', async () => {
    const seen: unknown[] = []
    const q = {
      tag: 'Q',
      askSideQuestion(this: { tag: string }, question: string, opts: unknown) {
        seen.push(this.tag, question, opts)
        return Promise.resolve({ response: 'x', synthetic: false })
      }
    }
    await askSideVia(q, 'a', [])
    expect(seen).toEqual(['Q', 'a', {}])
    seen.length = 0
    const ac = new AbortController()
    const h = [{ question: 'q0', response: 'r0' }]
    await askSideVia(q, 'b', h, ac.signal)
    expect(seen).toEqual(['Q', 'b', { history: h, signal: ac.signal }])
  })

  // 实测:abort 之后 SDK 是 **reject**(DOMException AbortError),不是 resolve null。
  it('abort → reject 也落成 cancelled,不是失败', async () => {
    const ac = new AbortController()
    const q = qWith(
      (_q: string, opts: { signal: AbortSignal }) =>
        new Promise((_res, rej) => opts.signal.addEventListener('abort', () => rej(new DOMException('This operation was aborted', 'AbortError'))))
    )
    const p = askSideVia(q, 'q', [], ac.signal)
    ac.abort()
    await expect(p).resolves.toEqual({ ok: false, error: '已取消。', cancelled: true })
  })

  it('已经 abort 的 signal → 不调 SDK', async () => {
    const fn = vi.fn()
    const ac = new AbortController()
    ac.abort()
    await expect(askSideVia(qWith(fn), 'q', [], ac.signal)).resolves.toMatchObject({ cancelled: true })
    expect(fn).not.toHaveBeenCalled()
  })

  it('别的错误 → ok:false + 人话,不带 cancelled', async () => {
    const r = await askSideVia(qWith(async () => { throw new Error('boom') }), 'q', [])
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.cancelled).toBeFalsy()
  })
})
