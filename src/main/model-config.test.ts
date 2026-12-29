import { afterEach, describe, it, expect, vi } from 'vitest'

// model-config → electron(app.getPath / safeStorage)在模块作用域被 import,给最小桩
// (仿 images.test.ts)。大多数用例只打纯函数,但 addAgentAllowRule / 接线那组**真写盘**。
//
// ⚠️ 这里刻意用 `mkdtempSync` 而不是写死的 `/tmp/selena-test`,理由见其余测试文件头注释:
// 并发跑 vitest 时共享路径会撞车(设计文档 P1-7)。
const userData = mkdtempSync(join(tmpdir(), 'selena-modelcfg-'))
vi.mock('electron', () => ({
  // getAppPath:sdkEnvOptions → claudeCodeExecutable 要它(找 SDK 的原生 CLI 包)。只有
  // 「sdkEnvOptions 真读 agent shell」那组用到,给仓库根就够,找不到包它自己回 undefined。
  app: { getPath: () => userData, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))
// 登录 shell 环境缓存:真的要起 `$SHELL -i -l`,这里只换掉「缓存里有什么」这一个读数,其余照旧。
const loginEnv = vi.hoisted(() => ({ value: null as Record<string, string> | null }))
vi.mock('./shell-env', async (orig) => ({
  ...(await orig<typeof import('./shell-env')>()),
  cachedShellEnv: () => loginEnv.value
}))

import {
  DEFAULT_COMPACT_WINDOW,
  DEFAULT_GATEWAY_ACCOUNT_ID,
  DEFAULT_SMALL_MODEL,
  DEFAULT_SUBSCRIPTION_ACCOUNT_ID,
  MODEL_SLOTS,
  SMALL_MODEL_SLOTS,
  compactTriggerAt
} from '../shared/model-config'
import type { Account } from '../shared/account'
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  addAgentAllowRule,
  addAgentAllowRules,
  agentAllowOverflow,
  agentShellEnvBase,
  buildSdkEnv,
  coerceCompactWindow,
  coerceModelConfig,
  effectiveAccount,
  effectiveBaseUrl,
  getAgentPermissions,
  getModelConfig,
  modelFor,
  modelUnconfiguredWarning,
  modelStatus,
  resolveModel,
  resolvedFor,
  sdkEnvOptions,
  setModelConfig,
  testGateway
} from './model-config'
import { onAgentPermissionsChanged } from './agent-perm-events'
import { __resetAgentShellForTest, setAgentShell } from './agent-shell'
// 按引擎/项目/槽位的覆盖是**真接线**的:`resolvedFor` 去 harness-store/projects.ts/
// slot-bindings.ts 取那条记录的 `layer`,再靠 accountId 去 account-store 取账号。所以这组用例
// 走真 store(同一个 userData 临时目录),不 mock —— 要钉的正是这条接线通不通。
import { updateHarness } from './harness-store'
import { createManagedProject, setProjectLayer } from './projects'
import { setSlotLayer } from './slot-bindings'
import { createAccount, listAccounts, setAccountToken } from './account-store'
import type { PermissionRules } from '../shared/perm-rules'

// account-store 的 `load()` 第一次被摸到时,如果 accounts.json 不存在就跑一次性迁移
// (读 model-config.json/harnesses.json)。这条必须在**任何别的 describe 块写盘之前**跑一遍
// (此刻 userData 还是刚 mkdtemp 出来的空目录),否则迁移会在"半路"读到别的测试留下的
// model-config.json/harnesses.json 残片,产出的种子账号就不再是确定的 [subscription, gateway]
// 两条 —— 全部依赖 module-level 单例缓存"只加载一次、之后只认内存"这条(同 harness-store 的
// `cache`),和整份文件其余 `clean()` 从不重置内存缓存是同一条约定。
listAccounts()

const BASE = { PATH: '/usr/bin', HOME: '/Users/me' } as NodeJS.ProcessEnv

const GATEWAY_ACCOUNT: Account = {
  id: 'gw-1',
  name: '测试网关',
  short: '网关',
  protocol: 'anthropic',
  kind: 'gateway',
  baseUrl: 'https://gw.example.com',
  models: { main: 'gw-model' }
}

describe('coerceModelConfig', () => {
  it('默认全局账号是订阅、名单为空', () => {
    const cfg = coerceModelConfig(undefined)
    expect(cfg.accountId).toBe(DEFAULT_SUBSCRIPTION_ACCOUNT_ID)
    expect(cfg.permissions).toEqual({ allow: [], deny: [] })
    expect(cfg.compactWindow).toBe(DEFAULT_COMPACT_WINDOW)
  })
  it('never throws on garbage and falls back per-field', () => {
    for (const junk of [null, 'nope', 42, [], { accountId: 7, permissions: 7 }]) {
      const cfg = coerceModelConfig(junk as unknown)
      expect(cfg.accountId).toBe(DEFAULT_SUBSCRIPTION_ACCOUNT_ID)
      expect(cfg.permissions).toEqual({ allow: [], deny: [] })
    }
  })
  it('accountId 被信任地存下来(合法性由 account-store 那边校验存不存在,这里只 trim/限长)', () => {
    expect(coerceModelConfig({ accountId: '  gw-1  ' }).accountId).toBe('gw-1')
  })
})

describe('resolveModel', () => {
  it('空槽位 → undefined,免得 Options.model 传一个空串', () => {
    expect(resolveModel(GATEWAY_ACCOUNT, 'butler')).toBeUndefined()
    expect(resolveModel(GATEWAY_ACCOUNT, 'main')).toBe('gw-model')
  })
  it('trims whitespace-only into undefined', () => {
    const a = { ...GATEWAY_ACCOUNT, models: { main: '   ' } }
    expect(resolveModel(a, 'main')).toBeUndefined()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 小槽位的便宜默认。2026-09-18 修的一个**静默回归**:`DEFAULT_SMALL_MODEL` 在账号重构之后
// 变成了死代码(`coerceAccount` 从 `models: {}` 起手、从不补默认),于是这四个槽位不配就是
// `undefined` → `ask-once.ts` 照直传给 SDK → 落 CLI 默认的 Opus。
// 用户在真实账单上量到的:同一批 295 个一次性分类,Haiku ~1,121 万 vs Opus 5,955 万,**7 倍**。
// ─────────────────────────────────────────────────────────────────────────────
describe('resolveModel · 小槽位的便宜默认', () => {
  const SUB: Account = { id: 'sub-1', name: '订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} }

  it('订阅账号 + 小槽位没配 → 兜 Haiku,不再淌到 SDK 变成 Opus', () => {
    for (const slot of SMALL_MODEL_SLOTS) expect(resolveModel(SUB, slot)).toBe(DEFAULT_SMALL_MODEL)
  })

  // ★★ 名单**逐字**钉死。它不是风格问题:少一个就是那一格悄悄回到 Opus(7 倍),
  //    多一个就是替他把某处降了档而他不知道。两种都只有账单能发现。
  //    2026-12-20 第八个 `plugin`(插件化第 3 期新开的格,不是给已有的哪格降档):第三方插件的一次性判断,
  //    不配就替他用 Opus 才是越权。这是我定的,方案 §6.5 记着、他还没表态。
  it('名单就是这八个,一个不多一个不少', () => {
    expect([...SMALL_MODEL_SLOTS]).toEqual(['suggestions', 'greeting', 'classify', 'scan', 'reply', 'alarm', 'tasktag', 'plugin'])
  })

  // 2026-11-07 补回(用户拍板):重构之前这两格在 `DEFAULT_MODEL_CONFIG` 里也是 Haiku,
  // 09-18 那次修复漏了它们 —— 不配就落 CLI 默认(订阅下 Opus),盯飞书 / 告警每条消息判一次。
  it('判断要不要回 / 判断告警也兜底 —— 重构前就是 Haiku', () => {
    expect(resolveModel(SUB, 'reply')).toBe(DEFAULT_SMALL_MODEL)
    expect(resolveModel(SUB, 'alarm')).toBe(DEFAULT_SMALL_MODEL)
  })

  // 除了「对话」「秘书」,每一个槽位都在名单里 —— 新加槽位时这条会红,逼着做一次显式决定。
  // 2026-11-09「待办排期」显式不进名单:一次要权衡十几条的容量/截止/项目,是推理活;而且是人
  // 点一下才发一次(不是每条消息判一次),Haiku 省下来的钱买不回排错的代价。不配 = 跟秘书。
  it('不在名单里的只剩对话、秘书、待办排期', () => {
    expect(MODEL_SLOTS.filter((s) => !SMALL_MODEL_SLOTS.includes(s))).toEqual(['main', 'butler', 'schedule'])
  })

  it('待办排期不配 → 跟秘书;秘书也没配 → 不兜 Haiku', () => {
    expect(resolveModel({ ...SUB, models: { butler: 'claude-sonnet-x' } }, 'schedule')).toBe('claude-sonnet-x')
    expect(resolveModel({ ...SUB, models: { butler: 'b', schedule: 's' } }, 'schedule')).toBe('s')
    expect(resolveModel(SUB, 'schedule')).not.toBe(DEFAULT_SMALL_MODEL)
  })

  // 2026-09-19 单开的那一格:在这之前待办打标签搭在 `classify` 上,设置页里没有它的行。
  it('待办打标签那一格也兜底 —— 那 295 次 7 倍的账量的就是它', () => {
    expect(resolveModel(SUB, 'tasktag')).toBe(DEFAULT_SMALL_MODEL)
  })

  // ★★ 「对话」和「秘书」是你自己在说话的地方 —— "不配 = 跟随 CLI 默认"是对的,
  //    替他降档才是越权。这条红了说明有人把名单扩到了不该扩的地方。
  it('对话 / 秘书**不**兜 —— 那两个槽位替他降档是越权', () => {
    expect(resolveModel(SUB, 'main')).toBeUndefined()
    expect(resolveModel(SUB, 'butler')).toBeUndefined()
  })

  // ★★ 网关的命名空间里压根没有官方模型名,实测 `model:"claude-opus-5"` → 400 Invalid model
  //    name。替网关账号填一个它不认的名字,等于把"没配置"这个可提示的状态换成一次静默 400。
  it('网关账号一个都不兜 —— 官方模型名在网关那边会 400', () => {
    const gw: Account = { ...GATEWAY_ACCOUNT, models: {} }
    for (const slot of SMALL_MODEL_SLOTS) expect(resolveModel(gw, slot)).toBeUndefined()
  })

  it('自己配过的照旧优先,默认只在"没配"时出场', () => {
    expect(resolveModel({ ...SUB, models: { classify: 'my-model' } }, 'classify')).toBe('my-model')
  })

  // 网关那条路照旧由这道闸拦(它只对 kind:'gateway' 判定)—— 兜底没有把它挡掉。
  it('订阅兜了底之后,网关那道防呆闸还在', () => {
    expect(modelUnconfiguredWarning('classify', { slot: 'classify' })).not.toBe(undefined)
  })
})

// #13:网关账号 + 槽位没配模型 ⇒ 大概率被网关 400(见 resolveModel 上面那条注释的实测结论)。
// 这道闸只对 kind:'gateway' 判定——订阅账号"不配"是安全的。
describe('modelUnconfiguredWarning(#13 网关未配模型防呆闸)', () => {
  const setup = (): void => {
    updateHarness('local', { layer: null })
    setSlotLayer('butler', null)
    if (!createAccount(GATEWAY_ACCOUNT).ok) {
      /* 已经建过(前一个 describe 块留下的),忽略 —— 内容是常量,不会跟着漂 */
    }
  }

  it('订阅账号,槽位没配模型 ⇒ null(这条路对订阅账号安全,不用拦)', () => {
    setup()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    expect(modelUnconfiguredWarning('butler', { slot: 'butler' })).toBeNull()
  })

  it('★ 网关账号,槽位没配模型 ⇒ 一句带账号名 + 槽位名的人话', () => {
    setup()
    setModelConfig({ accountId: 'gw-1' })
    const warn = modelUnconfiguredWarning('butler', { slot: 'butler' })
    expect(warn).toContain('测试网关') // 账号名
    expect(warn).toContain('助理') // MODEL_SLOT_META 里 'butler' 的展示名
  })

  it('网关账号,槽位配了模型(main,GATEWAY_ACCOUNT 自带 models.main)⇒ null', () => {
    setup()
    expect(updateHarness('colima', { layer: { accountId: 'gw-1' } }).ok).toBe(true)
    expect(modelUnconfiguredWarning('main', { harnessId: 'colima' })).toBeNull()
    updateHarness('colima', { layer: null }) // 别把这个覆盖漏给后面的用例
  })

  it('账号解析不出来(表里没有这个 id)⇒ null,不是抛错', () => {
    setup()
    setModelConfig({ accountId: 'ghost-account-id' })
    expect(modelUnconfiguredWarning('butler', { slot: 'butler' })).toBeNull()
  })
})

describe('buildSdkEnv — agentShell(设置里的「agent 命令用的 shell」)', () => {
  it('没配 = 不注入,也不删继承来的同名变量', () => {
    expect(buildSdkEnv(undefined, null, BASE, DEFAULT_COMPACT_WINDOW)['CLAUDE_CODE_SHELL']).toBeUndefined()
    const inherited = buildSdkEnv(undefined, null, { ...BASE, CLAUDE_CODE_SHELL: '/bin/zsh' }, DEFAULT_COMPACT_WINDOW, {
      agentShell: null
    })
    expect(inherited['CLAUDE_CODE_SHELL']).toBe('/bin/zsh')
  })
  it('配了就注入 CLAUDE_CODE_SHELL,压过继承来的', () => {
    const env = buildSdkEnv(undefined, null, { ...BASE, CLAUDE_CODE_SHELL: '/bin/zsh' }, DEFAULT_COMPACT_WINDOW, {
      agentShell: '/opt/homebrew/bin/bash'
    })
    expect(env['CLAUDE_CODE_SHELL']).toBe('/opt/homebrew/bin/bash')
  })
})

describe('buildSdkEnv — crossAccountResume(设置里的「换账号后接着聊」)', () => {
  const KEY = 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG'
  it('没给 / 关 = 不注入,也不删继承来的同名变量', () => {
    expect(buildSdkEnv(undefined, null, BASE, DEFAULT_COMPACT_WINDOW)[KEY]).toBeUndefined()
    expect(buildSdkEnv(undefined, null, BASE, DEFAULT_COMPACT_WINDOW, { crossAccountResume: false })[KEY]).toBeUndefined()
    expect(buildSdkEnv(undefined, null, { ...BASE, [KEY]: '1' }, DEFAULT_COMPACT_WINDOW, { crossAccountResume: false })[KEY]).toBe('1')
  })
  it('开 = 注入 1', () => {
    expect(buildSdkEnv(undefined, null, BASE, DEFAULT_COMPACT_WINDOW, { crossAccountResume: true })[KEY]).toBe('1')
  })
  // 接线那一跳不 mock:真写 model-config.json,真走 sdkEnvOptions。
  it('sdkEnvOptions 真读这个设置:默认不带,打开就带,关回去又没有', () => {
    const before = process.env[KEY]
    delete process.env[KEY]
    try {
      expect(sdkEnvOptions().env![KEY]).toBeUndefined()
      setModelConfig({ crossAccountResume: true })
      expect(sdkEnvOptions().env![KEY]).toBe('1')
      setModelConfig({ crossAccountResume: false })
      expect(sdkEnvOptions().env![KEY]).toBeUndefined()
    } finally {
      if (before !== undefined) process.env[KEY] = before
      rmSync(userData, { recursive: true, force: true })
    }
  })
})

describe('agentShellEnvBase', () => {
  const P = { PATH: '/usr/bin', HOME: '/h' }
  const L = { PATH: '/usr/local/bin:/usr/bin' }
  it('shell 和登录环境都有 → 登录环境盖在 process.env 上,换 shell', () => {
    expect(agentShellEnvBase('/opt/homebrew/bin/bash', L, P)).toEqual({
      base: { PATH: '/usr/local/bin:/usr/bin', HOME: '/h' },
      agentShell: '/opt/homebrew/bin/bash'
    })
  })
  it('缺任一样 → 原样返回 process.env(同一个对象),不换', () => {
    expect(agentShellEnvBase('/opt/homebrew/bin/bash', null, P)).toEqual({ base: P, agentShell: null })
    expect(agentShellEnvBase(null, L, P).base).toBe(P)
    expect(agentShellEnvBase(null, L, P).agentShell).toBeNull()
  })
})

// ★ 接线那一跳不 mock:真写 userData/agent-shell.json,真走 sdkEnvOptions。两端各自有测试、
//   中间没人管的那种洞(mocked-boundary)只有这样钉得住。
describe('sdkEnvOptions 真读设置里的 agent shell', () => {
  afterEach(() => {
    __resetAgentShellForTest()
    rmSync(join(userData, 'agent-shell.json'), { force: true })
    loginEnv.value = null
  })
  const realShell = ['/bin/bash', '/usr/bin/bash', '/bin/zsh'].find((p) => existsSync(p))!
  const LOGIN = { PATH: '/usr/local/bin:/opt/miniconda3/bin:/usr/bin', CONDA_PREFIX: '/opt/miniconda3' }
  it('配了真存在的 bash/zsh + 登录环境已热 → 注入它,PATH 取登录 shell 那份', () => {
    loginEnv.value = LOGIN
    setAgentShell(realShell)
    const env = sdkEnvOptions().env!
    expect(env['CLAUDE_CODE_SHELL']).toBe(realShell)
    expect(env['PATH']).toBe(LOGIN.PATH)
    expect(env['CONDA_PREFIX']).toBe(LOGIN.CONDA_PREFIX)
  })
  it('配了但登录环境还冷 → 这次不换(留在 $SHELL),PATH 也不动', () => {
    const before = process.env['CLAUDE_CODE_SHELL']
    delete process.env['CLAUDE_CODE_SHELL']
    try {
      setAgentShell(realShell)
      const env = sdkEnvOptions().env!
      expect(env['CLAUDE_CODE_SHELL']).toBeUndefined()
      expect(env['PATH']).toBe(process.env['PATH'])
    } finally {
      if (before !== undefined) process.env['CLAUDE_CODE_SHELL'] = before
    }
  })
  it('没配 → 登录环境再热也不并进来(逐字节等同以前)', () => {
    loginEnv.value = LOGIN
    const env = sdkEnvOptions().env!
    expect(env['PATH']).toBe(process.env['PATH'])
    expect(env['CONDA_PREFIX']).toBe(process.env['CONDA_PREFIX'])
  })
  it('配了不存在的路径 → 不注入(交给 CLI 也只会被它悄悄退回)', () => {
    const before = process.env['CLAUDE_CODE_SHELL']
    delete process.env['CLAUDE_CODE_SHELL']
    try {
      loginEnv.value = LOGIN
      setAgentShell('/no/such/dir/bash')
      const env = sdkEnvOptions().env!
      expect(env['CLAUDE_CODE_SHELL']).toBeUndefined()
      expect(env['PATH']).toBe(process.env['PATH'])
    } finally {
      if (before !== undefined) process.env['CLAUDE_CODE_SHELL'] = before
    }
  })
})

describe('coerceCompactWindow', () => {
  it.each([
    [undefined, DEFAULT_COMPACT_WINDOW],
    [null, DEFAULT_COMPACT_WINDOW],
    ['150000', DEFAULT_COMPACT_WINDOW],
    [NaN, DEFAULT_COMPACT_WINDOW],
    [Infinity, DEFAULT_COMPACT_WINDOW],
    [0, 0],
    [-1, 0],
    [50_000, 100_000],
    [99_999, 100_000],
    [2_000_000, 1_000_000],
    [150_004, 150_000],
    [155_000, 160_000],
    [150_000, 150_000]
  ])('%p → %p', (raw, want) => {
    expect(coerceCompactWindow(raw as unknown)).toBe(want)
  })
})

describe('buildSdkEnv — auto-compact 窗口', () => {
  it('默认就注入,且值是**纯整数字符串** —— 写 150k 会被 parseInt 成 150、再被静默抬成 10 万', () => {
    const env = buildSdkEnv(undefined, null, BASE, DEFAULT_COMPACT_WINDOW)
    expect(env['CLAUDE_CODE_AUTO_COMPACT_WINDOW']).toBe('150000')
  })
  it('关闭(0)时整个键都不出现 —— 语义是「Selena 不表态」,交回底层的 auto', () => {
    const env = buildSdkEnv(undefined, null, BASE, 0)
    expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in env).toBe(false)
  })
  it('关闭时也不去删继承来的同名变量(只写不删,shell 里 export 过的照旧透传)', () => {
    const env = buildSdkEnv(undefined, null, { ...BASE, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' }, 0)
    expect(env['CLAUDE_CODE_AUTO_COMPACT_WINDOW']).toBe('400000')
  })
  it('不影响网关三件套(压缩和认证是两回事)', () => {
    const env = buildSdkEnv(GATEWAY_ACCOUNT, 'tok', { ...BASE, ANTHROPIC_API_KEY: 'sk-old' }, DEFAULT_COMPACT_WINDOW)
    expect(env['CLAUDE_CODE_AUTO_COMPACT_WINDOW']).toBe('150000')
    expect(env['ANTHROPIC_BASE_URL']).toBe('https://gw.example.com')
    expect(env['ANTHROPIC_AUTH_TOKEN']).toBe('tok')
    expect('ANTHROPIC_API_KEY' in env).toBe(false)
  })
  it('默认窗口换算出的触发点落在模拟的 100–150K 甜点区', () => {
    const at = compactTriggerAt(DEFAULT_COMPACT_WINDOW)
    expect(at).toBe(117_000)
    expect(at).toBeGreaterThanOrEqual(100_000)
    expect(at).toBeLessThanOrEqual(150_000)
  })
})

describe('buildSdkEnv — 账号决定服务地址/令牌', () => {
  it('没有账号(undefined)= 官方/已登录的 Claude Code:什么都不注入(只有客户端标识)', () => {
    const env = buildSdkEnv(undefined, null, BASE, DEFAULT_COMPACT_WINDOW)
    expect(env['CLAUDE_AGENT_SDK_CLIENT_APP']).toBe('Selena/0.0.0')
    expect(env['ANTHROPIC_BASE_URL']).toBeUndefined()
    expect(env['ANTHROPIC_AUTH_TOKEN']).toBeUndefined()
    expect(env['PATH']).toBe('/usr/bin')
  })
  it('网关账号注入地址+令牌,并摘掉旧的 ANTHROPIC_API_KEY', () => {
    const env = buildSdkEnv(GATEWAY_ACCOUNT, 'tok', { ...BASE, ANTHROPIC_API_KEY: 'sk-old' }, DEFAULT_COMPACT_WINDOW)
    expect(env['ANTHROPIC_BASE_URL']).toBe('https://gw.example.com')
    expect(env['ANTHROPIC_AUTH_TOKEN']).toBe('tok')
    expect('ANTHROPIC_API_KEY' in env).toBe(false)
  })
  // 回归:设计文档 §9.2 的真 bug —— `buildSdkEnv` 曾经"只写不删",
  // shell 里 export 过 ANTHROPIC_BASE_URL/AUTH_TOKEN 的话,切回订阅账号后仍会静默走那个网关。
  it('★ 切回订阅账号(没有 baseUrl)时,必须显式删掉继承来的三件套(§9.2 回归)', () => {
    // 三个键**都要删**,不是只删 API_KEY —— 留着任何一个都会让 CLI 静默走别的路径
    // (它的优先级是 API_KEY > AUTH_TOKEN > 登录态),而界面上明明写着"订阅"。
    const subscription: Account = { id: 's', name: 's', short: 's', protocol: 'anthropic', kind: 'subscription', models: {} }
    const inherited = {
      ...BASE,
      ANTHROPIC_BASE_URL: 'https://leftover-gateway.example.com',
      ANTHROPIC_AUTH_TOKEN: 'leftover-tok',
      ANTHROPIC_API_KEY: 'sk-leftover'
    }
    const env = buildSdkEnv(subscription, null, inherited, DEFAULT_COMPACT_WINDOW)
    expect(env['ANTHROPIC_BASE_URL']).toBeUndefined()
    expect(env['ANTHROPIC_AUTH_TOKEN']).toBeUndefined()
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined()
  })
  it('never mutates the base env it was handed', () => {
    const base = { ...BASE, ANTHROPIC_API_KEY: 'sk-old' }
    buildSdkEnv(GATEWAY_ACCOUNT, 'tok', base, DEFAULT_COMPACT_WINDOW)
    expect(base['ANTHROPIC_API_KEY']).toBe('sk-old')
  })
})

describe('testGateway — 只探地址本身,不带令牌,不认哪一家网关的私有端点', () => {
  const originalFetch = global.fetch
  afterEach(() => {
    global.fetch = originalFetch
  })

  it('★ 打的就是填的那个地址,不带 Authorization', async () => {
    let calledUrl = ''
    let init: RequestInit | undefined
    global.fetch = vi.fn(async (u: string | URL, i?: RequestInit) => {
      calledUrl = String(u)
      init = i
      return { ok: true, status: 200 } as Response
    }) as unknown as typeof fetch
    const r = await testGateway('https://gw.example.com/anthropic')
    expect(calledUrl).toBe('https://gw.example.com/anthropic')
    expect(JSON.stringify(init?.headers ?? {})).not.toContain('Authorization')
    expect(r.ok).toBe(true)
  })

  it('非 200 也算「连上了」(地址通,只是根路径回了别的),并指去刷新目录验令牌', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 404 }) as Response) as unknown as typeof fetch
    const r = await testGateway('https://gw.example.com')
    expect(r.ok).toBe(true)
    expect(r.message).toContain('404')
    expect(r.message).toContain('刷新模型目录')
  })

  it('传输层失败 → ok:false,走 describeGatewayError 的大白话', async () => {
    global.fetch = vi.fn(async () => {
      throw Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } })
    }) as unknown as typeof fetch
    const r = await testGateway('https://gw.example.com')
    expect(r.ok).toBe(false)
    expect(r.message).toContain('拒绝连接')
  })

  it('空地址 / 非法地址 → 拒,不发请求', async () => {
    global.fetch = vi.fn() as unknown as typeof fetch
    expect((await testGateway('')).ok).toBe(false)
    expect((await testGateway('not a url')).ok).toBe(false)
    expect(global.fetch).not.toHaveBeenCalled()
  })
})

describe('addAgentAllowRule — 「永久允许」的落盘', () => {
  const clean = (): void => rmSync(userData, { recursive: true, force: true })

  it('appends the rule, dedupes, and keeps the deny list untouched', () => {
    clean()
    expect(addAgentAllowRule('WebSearch').allow).toEqual(['WebSearch'])
    const after = addAgentAllowRule('Bash(curl*)')
    expect(after.allow).toEqual(['WebSearch', 'Bash(curl*)'])
    expect(after.deny).toEqual([])
    expect(addAgentAllowRule('WebSearch').allow).toEqual(['WebSearch', 'Bash(curl*)'])
    clean()
  })

  // 2026-12-18 实测:名单停在 40 条,之后每次「永久允许」新规则都被 coerce 从末尾静默截掉。
  // 变异:去掉 addAgentAllowRules 里那道上限判断 → 「满了一条也不写」仍绿(coerce 截掉的结果一样),
  // 但「写不下的那批里有放得下的」红(会写进一半)—— 所以两条都要。
  describe('名单满了', () => {
    const fill = (n: number): string[] => Array.from({ length: n }, (_, i) => `mcp__s__t${i}`)

    it('agentAllowOverflow:放得下是 0,放不下说超几条;已经在名单上的不算', () => {
      clean()
      setModelConfig({ permissions: { allow: fill(39), deny: [] } })
      expect(agentAllowOverflow(['WebSearch'])).toBe(0)
      expect(agentAllowOverflow(['WebSearch', 'WebFetch'])).toBe(1)
      expect(agentAllowOverflow(['mcp__s__t0', 'WebSearch'])).toBe(0)
      expect(agentAllowOverflow(['WebSearch', 'WebSearch'])).toBe(0)
      clean()
    })

    it('满了:一条也不写,名单原样', () => {
      clean()
      setModelConfig({ permissions: { allow: fill(40), deny: [] } })
      expect(agentAllowOverflow(['mcp__selena__prom_query'])).toBe(1)
      const after = addAgentAllowRules(['mcp__selena__prom_query'])
      expect(after.allow).toHaveLength(40)
      expect(after.allow).not.toContain('mcp__selena__prom_query')
      clean()
    })

    it('一批里只放得下一部分:全有或全无,不写一半', () => {
      clean()
      setModelConfig({ permissions: { allow: fill(39), deny: [] } })
      const after = addAgentAllowRules(['Bash(git add*)', 'Bash(git commit*)'])
      expect(after.allow).toEqual(fill(39))
      expect(getModelConfig().permissions.allow).toEqual(fill(39))
      clean()
    })
  })
})

describe('setModelConfig — 新字段真的进得去、也不被别的 patch 冲掉', () => {
  const clean = (): void => rmSync(userData, { recursive: true, force: true })

  it('存得进去,且不动其他字段', () => {
    clean()
    const before = setModelConfig({ accountId: 'gw-1' })
    expect(before.compactWindow).toBe(DEFAULT_COMPACT_WINDOW)
    const after = setModelConfig({ compactWindow: 200_000 })
    expect(after.compactWindow).toBe(200_000)
    expect(after.accountId).toBe('gw-1')
    clean()
  })

  it('crossAccountResume:默认关,存得进去,改别的设置不会冲掉;坏值一律当关', () => {
    clean()
    expect(setModelConfig({ compactWindow: 0 }).crossAccountResume).toBe(false)
    expect(setModelConfig({ crossAccountResume: true }).crossAccountResume).toBe(true)
    expect(setModelConfig({ compactWindow: 200_000 }).crossAccountResume).toBe(true)
    for (const junk of ['true', 1, {}, null]) expect(coerceModelConfig({ crossAccountResume: junk }).crossAccountResume).toBe(false)
    clean()
  })

  it('改别的设置时不会把它冲回默认值(0 尤其危险,见 shared 那条 firstDefined 的注释)', () => {
    clean()
    setModelConfig({ compactWindow: 0 })
    const after = setModelConfig({ accountId: DEFAULT_GATEWAY_ACCOUNT_ID })
    expect(after.compactWindow).toBe(0)
    expect(after.accountId).toBe(DEFAULT_GATEWAY_ACCOUNT_ID)
    clean()
  })
})

describe('onAgentPermissionsChanged — 哪一层的名单变了都通知,没变不吭声', () => {
  const clean = (): void => rmSync(userData, { recursive: true, force: true })
  /** 每收到一次通知,当场回读一次(ipc-context 就是这么用的)。 */
  const watch = (opts: Parameters<typeof getAgentPermissions>[0]): { seen: PermissionRules[]; off: () => void } => {
    const seen: PermissionRules[] = []
    return { seen, off: onAgentPermissionsChanged(() => seen.push(getAgentPermissions(opts))) }
  }

  it('全局层:通知时回读到的已经是新名单;退订之后不再收', () => {
    clean()
    const { seen, off } = watch({})
    setModelConfig({ permissions: { allow: ['Bash(*)'], deny: ['WebFetch'] } })
    expect(seen).toEqual([{ allow: ['Bash(*)'], deny: ['WebFetch'] }])
    addAgentAllowRule('WebSearch')
    expect(seen[1]).toEqual({ allow: ['Bash(*)', 'WebSearch'], deny: ['WebFetch'] })
    off()
    setModelConfig({ permissions: { allow: [], deny: [] } })
    expect(seen).toHaveLength(2)
    clean()
  })

  it('全局层名单没变 → 一声不发(改别的字段、或原样再存一遍)', () => {
    clean()
    setModelConfig({ permissions: { allow: ['Bash(*)'], deny: [] } })
    const { seen, off } = watch({})
    setModelConfig({ accountId: 'gw-1' })
    setModelConfig({ compactWindow: 200_000 })
    setModelConfig({ permissions: { allow: ['Bash(*)'], deny: [] } })
    addAgentAllowRule('Bash(*)')
    expect(seen).toEqual([])
    off()
    clean()
  })

  it('★ 项目层、节点层改名单也通知;同一层改账号 / 原样再存不通知;清掉整层通知', () => {
    clean()
    mkdirSync(userData, { recursive: true })
    setModelConfig({ permissions: { allow: [], deny: ['G'] } })
    const proj = createManagedProject('名单通知')
    const { seen, off } = watch({ projectId: proj.id, harnessId: 'colima' })

    setProjectLayer(proj.id, { permissions: { allow: [], deny: ['P'] } })
    expect(seen).toEqual([{ allow: [], deny: ['G', 'P'] }])
    setProjectLayer(proj.id, { accountId: 'gw-1', permissions: { allow: [], deny: ['P'] } })
    expect(seen).toHaveLength(1)

    expect(updateHarness('colima', { layer: { permissions: { allow: [], deny: ['N'] } } }).ok).toBe(true)
    expect(seen[1]!.deny.sort()).toEqual(['G', 'N', 'P'])
    updateHarness('colima', { name: '换个名字' })
    updateHarness('colima', { layer: { compactWindow: 200_000, permissions: { allow: [], deny: ['N'] } } })
    expect(seen).toHaveLength(2)

    setProjectLayer(proj.id, null)
    updateHarness('colima', { layer: null })
    expect(seen.slice(2)).toEqual([
      { allow: [], deny: ['G', 'N'] },
      { allow: [], deny: ['G'] }
    ])
    off()
    clean()
  })
})

// ── 四层解析链 · 接线(§2.3/P2)────────────────────────────────────────────────
//
// `resolveMain`/`resolveSlot`(shared/settings-bindings.test.ts)只验了**纯函数的合并规则**。
// 这一组验的是**接线**:`resolvedFor` 真的去 harness-store/projects.ts/slot-bindings.ts 取到了
// 各自的 `layer`,`effectiveAccount`/`modelFor`/`effectiveBaseUrl`/`getAgentPermissions` 真的据此
// 换出了账号 / 名单。
//
// ⚠️ 只有 `main` 这一个槽位走「项目 → 节点 → 全局」链。另外七个都是不属于任何项目的后台小会话,
//    恒走「槽位 → 本机节点 → 全局」那条链(§10.5:main 不允许单独钉账号,只能通过项目/节点间接决定)。
describe('四层解析链 · 接线(§2.3)', () => {
  const clean = (): void => rmSync(userData, { recursive: true, force: true })
  const fresh = (): void => {
    clean()
    mkdirSync(userData, { recursive: true })
    updateHarness('colima', { layer: null })
    updateHarness('local', { layer: null })
    setSlotLayer('butler', null)
    if (!createAccount(GATEWAY_ACCOUNT).ok) {
      /* 已经建过(前一条用例留下的),忽略 —— 内容是常量,不会跟着漂 */
    }
  }

  it('★ 什么都没覆盖 → 逐字节等于全局那份', () => {
    fresh()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    const base = getModelConfig()
    expect(resolvedFor({}).accountId).toBe(base.accountId)
    expect(resolvedFor({ harnessId: 'colima' }).accountId).toBe(base.accountId) // 首次启动种下的那条,没有 layer
    expect(resolvedFor({ harnessId: 'ghost' }).accountId).toBe(base.accountId) // 表里没有这个 id 也不抛
  })

  it('★★ 节点层覆盖 → accountId 换掉,没说的(压缩窗口)继续跟全局', () => {
    fresh()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID, compactWindow: 150_000 })
    expect(updateHarness('colima', { layer: { accountId: 'gw-1' } }).ok).toBe(true)

    const eff = resolvedFor({ harnessId: 'colima' })
    expect(eff.accountId).toBe('gw-1')
    expect(eff.compactWindow).toBe(150_000) // 没说 → 跟全局
    expect(getModelConfig().accountId).toBe(DEFAULT_SUBSCRIPTION_ACCOUNT_ID) // 全局一个字节都没被污染
  })

  it('★★★ 项目层优先于节点层(§2.3:主对话 = 项目 → 节点 → 全局)', () => {
    fresh()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    updateHarness('colima', { layer: { accountId: 'gw-1' } })
    const proj = createManagedProject('测试项目')
    expect(effectiveAccount({ projectId: proj.id, harnessId: 'colima' })?.id).toBe('gw-1') // 项目没钉 → 落到节点
    setProjectLayer(proj.id, { accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    expect(effectiveAccount({ projectId: proj.id, harnessId: 'colima' })?.id).toBe(DEFAULT_SUBSCRIPTION_ACCOUNT_ID) // 项目钉了 → 项目赢
    setProjectLayer(proj.id, null)
  })

  it('★★ 只有 main 槽位走项目/节点链;后台那七个恒用「槽位→本机节点→全局」', () => {
    fresh()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    expect(updateHarness('colima', { layer: { accountId: 'gw-1' } }).ok).toBe(true)

    expect(modelFor('main', { harnessId: 'colima' })).toBe('gw-model')
    expect(modelFor('main')).toBeUndefined() // 订阅账号没配 main 的模型名
    // 不传 harnessId、不传 slot:纯全局,和"main 传了 colima"是两条不同的链。
    expect(modelFor('butler')).toBeUndefined()
  })

  it('★ 覆盖能换服务地址 —— 这正是"按账号的令牌"存在的理由', () => {
    fresh()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    expect(updateHarness('colima', { layer: { accountId: 'gw-1' } }).ok).toBe(true)
    expect(effectiveBaseUrl()).toBe('') // 订阅账号没有 baseUrl
    expect(effectiveBaseUrl({ harnessId: 'colima' })).toBe('https://gw.example.com')
  })

  it('★ 覆盖清成 null → 回到跟随全局', () => {
    fresh()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    updateHarness('colima', { layer: { accountId: 'gw-1' } })
    expect(resolvedFor({ harnessId: 'colima' }).accountId).toBe('gw-1')
    expect(updateHarness('colima', { layer: null }).ok).toBe(true)
    expect(resolvedFor({ harnessId: 'colima' }).accountId).toBe(DEFAULT_SUBSCRIPTION_ACCOUNT_ID)
  })

  it('★ 后台槽位走「槽位 → 本机节点 → 全局默认」,不受当前项目绑的引擎影响', () => {
    fresh()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    // 本机节点(builtin local)自己单独钉了账号 —— 这是 §1.1④ 拆掉 fallbackToLocal 之后
    // "后台槽位显式引用默认账号"的那条新规则。用 'main' 只是因为夹具账号只填了这一格模型名
    // (生产代码从不会真的用 slot 去解 main —— 那条槽位恒走显式 harnessId,见 agent.ts),
    // 这里单纯是测「本机节点覆盖能不能生效」这条机制本身。
    expect(updateHarness('local', { layer: { accountId: 'gw-1' } }).ok).toBe(true)
    expect(modelFor('main', { slot: 'butler' })).toBe('gw-model')
    // colima 那台即使也钉了账号,后台槽位仍然不看它(它们不属于任何项目/引擎)。
    updateHarness('colima', { layer: { accountId: 'gw-1' } })
    expect(modelFor('main')).toBeUndefined() // 不传 harnessId/slot 时走纯全局,和后台槽位是两条链
    updateHarness('local', { layer: null })
  })

  it('★ 槽位自己钉过账号 → 槽位赢过本机节点', () => {
    fresh()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    updateHarness('local', { layer: { accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID } })
    setSlotLayer('butler', { accountId: 'gw-1' })
    expect(modelFor('main', { slot: 'butler' })).toBe('gw-model')
    setSlotLayer('butler', null)
    updateHarness('local', { layer: null })
  })

  // 回归:§9.1/§6.5.2 那条不变式在**项目 ⊕ 全局**这一级也必须成立(不只是 harness 层)。
  it('★ 放行名单是项目 ⊕ 全局的并集,deny 永远在(不因为项目单独配过就消失)', () => {
    fresh()
    setModelConfig({ permissions: { allow: [], deny: ['G'] } })
    const proj = createManagedProject('测试项目 2')
    setProjectLayer(proj.id, { permissions: { allow: ['P'], deny: [] } })
    const perms = getAgentPermissions({ projectId: proj.id, harnessId: 'local' })
    expect(perms.deny).toContain('G')
    expect(perms.allow).toContain('P')
    setProjectLayer(proj.id, null)
  })

  it('不传 projectId/harnessId/slot 时,getAgentPermissions 就是纯全局(零开销的默认路径)', () => {
    fresh()
    setModelConfig({ permissions: { allow: ['A'], deny: ['D'] } })
    expect(getAgentPermissions()).toEqual({ allow: ['A'], deny: ['D'] })
  })
})

describe('modelStatus — 全局默认账号的令牌状态', () => {
  const clean = (): void => rmSync(userData, { recursive: true, force: true })

  it('没设过令牌 → hasToken false', () => {
    clean()
    setModelConfig({ accountId: DEFAULT_SUBSCRIPTION_ACCOUNT_ID })
    expect(modelStatus().hasToken).toBe(false)
    clean()
  })

  it('全局默认账号设过令牌 → hasToken true', () => {
    clean()
    setModelConfig({ accountId: 'gw-1' })
    if (!createAccount(GATEWAY_ACCOUNT).ok) {
      /* 已经建过,忽略 */
    }
    setAccountToken('gw-1', 'sk-x')
    expect(modelStatus().hasToken).toBe(true)
    clean()
  })
})
