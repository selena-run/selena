// 「默认」这一行的展示名/说明该算成什么——2026-08-30 这里从"无条件套 Opus 的中文文案"
// 改成"从 SDK 给的 resolvedModel 现算"(用户指出:旧写法照抄了 Claude Code 自己"默认(推荐)"
// 的措辞,而且不管账号是订阅还是网关都写死 Opus,§3.2b 早证明了两边命名空间不相交,
// "默认"具体解析成谁完全可能不是 Opus)。

import { describe, expect, it } from 'vitest'
import type { Account } from './account'
import type { ModelChoice } from './agent'
import {
  accountHasModel,
  configuredDefaultRow,
  DEFAULT_MODEL_ROW,
  fallbackModelsFor,
  FALLBACK_MODELS,
  findModelChoice,
  guessModelChoice,
  isKnownClaudeModel,
  liveModelRows,
  modelListFor,
  opusModelFor,
  pluginModelDefault
} from './agent-choices'
import { DEFAULT_SMALL_MODEL } from './model-config'

describe('liveModelRows — 真单子只归一 id,文案一个字都不改(2026-10-23 定的线)', () => {
  // 用户原话:「封装做不好,就不要封装了,直接显示原始模型列表」。起因是新建会话那张单子
  // (四行手写兜底)和会话开始之后那张(SDK 报的十二行)根本不是同一张。中间那层翻译+合成
  // (localizeModel / MODEL_DESC_CN / resolveDefaultRow / applyConfiguredDefault)整个删了,
  // 这一组钉的就是"别再长回来"。
  it('★ 名字和说明原样透传 —— 连 Default (recommended) 都不翻译', () => {
    const out = liveModelRows([
      { id: 'default', name: 'Default (recommended)', desc: 'Best for daily use', resolvedModel: 'claude-opus-5[1m]' },
      { id: 'opus[1m]', name: 'Opus (1M context)', desc: 'Opus 5 with 1M context', resolvedModel: 'claude-opus-5[1m]' }
    ])
    expect(out[0]!.name).toBe('Default (recommended)')
    expect(out[0]!.desc).toBe('Best for daily use')
    expect(out[1]!.name).toBe('Opus (1M context)')
    expect(out[1]!.desc).toBe('Opus 5 with 1M context')
  })

  // ★ 2026-10-23 用户实测抓到的「三个 Opus」在这一层的回归闸:以前按 id 宽松匹配 /opus/i,
  //   把**一句**族说明盖到同族每一行上,菜单里并排出现两行字字相同的说明。
  it('★ 同族两行(opus / opus[1m])的说明各是各的', () => {
    const out = liveModelRows([
      { id: 'opus', name: 'Opus 5.5', desc: 'Best for everyday, complex tasks' },
      { id: 'opus[1m]', name: 'Opus (1M context)', desc: 'Opus 5 with 1M context · Best for everyday, complex tasks' }
    ])
    expect(out.filter((m) => m.id).map((m) => m.desc)).toEqual([
      'Best for everyday, complex tasks',
      'Opus 5 with 1M context · Best for everyday, complex tasks'
    ])
  })

  it("`default` 归一成空串 —— 协议里「跟随默认」的合法值是空串,不是字面 'default'", () => {
    expect(liveModelRows([{ id: 'default', name: 'Default', desc: '' }])[0]!.id).toBe('')
  })

  it('单子里没有「默认」那一行 ⇒ 补一行在最前面(没有它就回不去默认)', () => {
    const out = liveModelRows([{ id: 'opus', name: 'Opus 5.5', desc: 'x' }])
    expect(out.map((m) => m.id)).toEqual(['', 'opus'])
    expect(out[0]).toBe(DEFAULT_MODEL_ROW)
  })

  it('已经有空 id 的行 ⇒ 不重复补', () => {
    const out = liveModelRows([
      { id: '', name: 'Default (recommended)', desc: '' },
      { id: 'opus', name: 'Opus 5.5', desc: 'x' }
    ])
    expect(out.filter((m) => m.id === '')).toHaveLength(1)
  })

  it('网关自定义名字原样透传 —— 绝不套一句编出来的规格说明', () => {
    const row = { id: 'relay-opus', name: 'relay-opus', desc: '上下文 128K · 输入 $1.2/M' }
    expect(liveModelRows([row]).find((m) => m.id === 'relay-opus')).toEqual(row)
  })

  it('不改原数组(纯函数)', () => {
    const src: ModelChoice[] = [{ id: 'default', name: 'Default', desc: '' }]
    liveModelRows(src)
    expect(src[0]!.id).toBe('default')
  })
})

describe('guessModelChoice — composer 底栏 chip 找不到这个 id 对应的单子行时怎么显示', () => {
  // 2026-09-01 用户实测抓到:静态兜底单子 FALLBACK_MODELS 用 canonical id(claude-opus-5),
  // 但会话建起来之后活单子用的是 SDK 自己的 alias(opus / opus[1m])——两边不是同一个命名
  // 空间,会话建立前选的 Opus 在活单子换上来之后就找不到了,底栏直接显示裸 id "claude-opus-5"。
  it('★ canonical id(FALLBACK_MODELS 那种)命中对应族,显示简称+真实说明', () => {
    expect(guessModelChoice('claude-opus-5')).toEqual({ id: 'claude-opus-5', name: 'Opus', desc: expect.stringContaining('Opus 5') })
    expect(guessModelChoice('claude-sonnet-5')).toMatchObject({ name: 'Sonnet' })
    expect(guessModelChoice('claude-haiku-4-5-20251001')).toMatchObject({ name: 'Haiku' })
    expect(guessModelChoice('claude-fable-5')).toMatchObject({ name: 'Fable' })
  })

  it('★ SDK 裸 alias(opus / opus[1m] 这种)也认得出来', () => {
    expect(guessModelChoice('opus')).toMatchObject({ name: 'Opus' })
    expect(guessModelChoice('opus[1m]')).toMatchObject({ name: 'Opus' })
    expect(guessModelChoice('sonnet[1m]')).toMatchObject({ name: 'Sonnet' })
  })

  it('★ 网关自定义名字(哪怕字面包含 "opus")不能被误判——如实显示原 id,不套错的说明', () => {
    // KNOWN_MODEL_ID_RE 是**锚定**的(`^opus$` / `^claude-opus-\d`),刻意不用宽松的 /opus/i:
    // relay-opus 是 litellm 目录里真实存在的自定义名字,跟 Anthropic 官方 Opus 没关系。
    // (宽松那条路 2026-10-23 在 localizeModel 里刚闯过一次祸,见那边的头注。)
    expect(guessModelChoice('relay-opus')).toEqual({ id: 'relay-opus', name: 'relay-opus', desc: '' })
  })

  it('认不出的 id(真过期 / 完全自定义)⇒ 原样显示,不瞎猜', () => {
    expect(guessModelChoice('some-old-model-id')).toEqual({ id: 'some-old-model-id', name: 'some-old-model-id', desc: '' })
  })
})

describe('findModelChoice — canonical id ↔ SDK alias 的真实身份匹配(不是猜)', () => {
  // 2026-09-01 用户追问:选中 Opus 之后应该恒定显示"Opus",而不是在活单子换成 SDK 自己的
  // alias 命名空间后退化成显示裸 id。guessModelChoice 是文字启发式兜底,这个函数才是真正的
  // 身份匹配 —— 靠 SDK 自己报的 resolvedModel(dev-02 真账号实测过,alias 行也带这个字段,
  // 不是只有"默认"那一行有,agent.ts:1056 那条注释已经改过)。
  it('★ 字面 id 相等 —— 最常见的一支,直接命中', () => {
    const list = [{ id: 'claude-opus-5', name: 'Opus', desc: '真实说明' }]
    expect(findModelChoice(list, 'claude-opus-5')).toEqual(list[0])
  })

  it('★ FALLBACK 的 canonical id 对不上活单子字面 id,但活单子那一行的 resolvedModel(去掉 [1m] 后缀)和它相同 ⇒ 借到真实那一行', () => {
    const list = [{ id: 'opus[1m]', name: 'Opus (1M context)', desc: '账号目录里的真实说明', resolvedModel: 'claude-opus-5[1m]' }]
    expect(findModelChoice(list, 'claude-opus-5')).toEqual(list[0])
  })

  it('两边都带后缀但本体一致 ⇒ 照样命中', () => {
    const list = [{ id: 'opus[1m]', name: 'Opus (1M context)', desc: '', resolvedModel: 'claude-opus-5[1m]' }]
    expect(findModelChoice(list, 'claude-opus-5[1m]')).toEqual(list[0])
  })

  it('没有 resolvedModel 字段时退回比 id 本身(去掉后缀)', () => {
    const list = [{ id: 'opus[1m]', name: 'Opus (1M context)', desc: '' }]
    expect(findModelChoice(list, 'opus')).toEqual(list[0])
  })

  it('网关自定义名字不会被误伤 —— 本体字符串就是不一样,砍后缀也救不回来', () => {
    const list = [{ id: 'relay-opus', name: 'relay-opus', desc: '' }]
    expect(findModelChoice(list, 'claude-opus-5')).toBeUndefined()
  })

  it('真的找不到(真过期的 id)⇒ undefined,交给调用方决定要不要落到 guessModelChoice', () => {
    expect(findModelChoice(FALLBACK_MODELS, 'some-retired-model')).toBeUndefined()
  })

  it('★ id 是空串(「不指定模型」那一行合法的 id)⇒ 直接命中,不能被开头的空值判断误伤', () => {
    // 这条是这次改动自己引入又自己抓到的一次回归:一开始写成"没有 id 就直接 return
    // undefined",连 `id === ''` 这个合法值都被挡在外面——mobile 端 `modelName('', MODELS)`
    // 的单测第一时间炸了,查出来才发现顺序反了。
    expect(findModelChoice(FALLBACK_MODELS, '')).toEqual(FALLBACK_MODELS[0])
  })

  it('★ 2026-09-11 用户实测抓到的真 bug:「默认」那一行恰好和用户显式钉的模型共享同一个 resolvedModel ⇒ 不能被它抢答', () => {
    // 复现:订阅账号「对话」槽位配的是 claude-sonnet-5(设置页),但用户在 composer 里显式选了
    // Opus(FALLBACK_MODELS 的 canonical id 'claude-opus-5')。会话建起来之后,活单子第一行永远
    // 是「默认」那一行(`id:''`)——它的 `resolvedModel` 答的是"完全不传 model 时 CLI 自己解析
    // 成谁"，这次恰好也是 'claude-opus-5[1m]'(和用户显式选的 Opus 是同一个模型族，纯属巧合，
    // 不代表"默认"行就是这一行)。`list.find` 只认第一个命中的，「默认」行排第一 ⇒ 明明查的是
    // 'claude-opus-5'，返回的却是 id 根本不等于它的「默认」行——展示层于是把 applyConfiguredDefault
    // 早就写好的「默认(Sonnet)」显示出来，而不是用户真正选中、真正发出去的 Opus。
    // 回复内容其实一直是对的(tab.model 从没被改过)，纯粹是 composer 的 chip 认错了行。
    const list = [
      { id: '', name: '默认(Sonnet)', desc: '账号配置里给这个槽位配的模型名', resolvedModel: 'claude-opus-5[1m]' },
      { id: 'opus[1m]', name: 'Opus (1M context)', desc: '账号目录里的真实说明', resolvedModel: 'claude-opus-5[1m]' }
    ]
    const hit = findModelChoice(list, 'claude-opus-5')
    expect(hit?.id).toBe('opus[1m]')
    expect(hit).toEqual(list[1])
  })
})

describe('fallbackModelsFor — 会话还没起来时该看哪张单子(2026-08-31 用户追加)', () => {
  const gateway: Account = {
    id: 'litellm',
    name: 'litellm',
    short: 'litellm',
    protocol: 'anthropic',
    kind: 'gateway',
    baseUrl: 'https://gateway.example.com',
    models: { main: 'tencent/hunyuan-2.0-thinking-20251109' },
    modelCatalog: {
      fetchedAt: 0,
      items: [
        { id: 'tencent/hunyuan-2.0-thinking-20251109', contextWindow: 128000, inputPrice: 1.2 },
        { id: 'relay-opus', contextWindow: 200000 }
      ]
    }
  }
  const subscription: Account = { id: 'claude', name: 'Claude 订阅', short: 'Claude', protocol: 'anthropic', kind: 'subscription', models: {} }

  it('★ 网关账号 ⇒ 拉自己的 modelCatalog,不是 Claude 官方那四个 id(选中会 400 的坑)', () => {
    const out = fallbackModelsFor(gateway)
    expect(out.map((m) => m.id)).toEqual(['', 'tencent/hunyuan-2.0-thinking-20251109', 'relay-opus'])
    expect(out.some((m) => m.id === 'claude-opus-5')).toBe(false)
  })

  it('网关目录项带上下文/价格时,说明里体现出来', () => {
    const out = fallbackModelsFor(gateway)
    expect(out[1]!.desc).toContain('128K')
    expect(out[1]!.desc).toContain('$1.2/M')
  })

  it('订阅账号 ⇒ 照旧 FALLBACK_MODELS', () => {
    expect(fallbackModelsFor(subscription)).toBe(FALLBACK_MODELS)
  })

  it('网关账号但还没拉过目录(modelCatalog 为空)⇒ 退回 FALLBACK_MODELS,不是空单子', () => {
    expect(fallbackModelsFor({ ...gateway, modelCatalog: undefined })).toBe(FALLBACK_MODELS)
    expect(fallbackModelsFor({ ...gateway, modelCatalog: { fetchedAt: 0, items: [] } })).toBe(FALLBACK_MODELS)
  })

  it('账号还没解析出来(null/undefined)⇒ 退回 FALLBACK_MODELS', () => {
    expect(fallbackModelsFor(null)).toBe(FALLBACK_MODELS)
    expect(fallbackModelsFor(undefined)).toBe(FALLBACK_MODELS)
    // 那四行是 Claude 的,别的引擎只给「默认」。
    expect(fallbackModelsFor(null, 'codex').map((m) => m.id)).toEqual([''])
    // 这一行所有引擎共用,说明里不能点名某一个(Codex 对话里写过「由 Claude Code 自己决定」)。
    expect(DEFAULT_MODEL_ROW.desc).not.toMatch(/Claude|Codex|Grok Build/)
    expect(modelListFor({ ...subscription, protocol: 'openai' }, null, 'codex').map((m) => m.id)).toEqual([''])
  })

  // ⚠️ 这里原来还有五条「和 applyConfiguredDefault 接起来」的用例(「默认」行借名 + 去重)。
  // 2026-10-23 那一层删了,用例跟着删 —— 不是漏测了。现在「默认」那一行就是单子里原本那一行。

  describe('modelListFor — 活会话的答案 vs 账号目录,谁说了算(2026-09-03 用户实测追加)', () => {
    // CLI 的 supportedModels() 在网关账号下会答出来的东西:它只认 ANTHROPIC_BASE_URL 指到哪儿,
    // 从不去问那个 base URL 的 /v1/models,所以答的永远是订阅席位那套名字。
    const liveSubscriptionList: ModelChoice[] = [
      { id: '', name: '默认(Opus)', desc: 'Opus 5…', resolvedModel: 'claude-opus-5[1m]' },
      { id: 'opus[1m]', name: 'Opus(100 万 token 上下文)', desc: 'Opus 5…', resolvedModel: 'claude-opus-5[1m]' },
      { id: 'fable', name: 'Fable', desc: 'Fable 5…' }
    ]

    it('★ 网关账号 + 有目录 ⇒ 目录说了算,活会话那份订阅单子一行都不许露面(本次报的 bug)', () => {
      const out = modelListFor(gateway, liveSubscriptionList)
      expect(out.map((m) => m.id)).toEqual(['', 'tencent/hunyuan-2.0-thinking-20251109', 'relay-opus'])
      expect(out.some((m) => m.id === 'opus[1m]' || m.id === 'fable')).toBe(false)
    })

    it('★ 目录那一支的说明来自目录自己的真数据:`relay-opus` 不该被套上 Opus 5 的规格说明', () => {
      const row = modelListFor(gateway, liveSubscriptionList).find((m) => m.id === 'relay-opus')!
      expect(row.name).toBe('relay-opus')
      expect(row.desc).toBe('上下文 200K') // 目录自己的真数据(没有价格就不编价格)
      expect(row.desc).not.toContain('100 万 token')
    })

    it('订阅账号 ⇒ 活会话的答案优先(它反映这个席位的真实 entitlement,比静态兜底准)', () => {
      expect(modelListFor(subscription, liveSubscriptionList)).toBe(liveSubscriptionList)
    })

    it('订阅账号 + 还没有活会话 ⇒ FALLBACK_MODELS', () => {
      expect(modelListFor(subscription, undefined)).toBe(FALLBACK_MODELS)
      expect(modelListFor(subscription, null)).toBe(FALLBACK_MODELS)
      expect(modelListFor(subscription, [])).toBe(FALLBACK_MODELS)
    })

    it('网关账号但目录还没拉过 ⇒ 不硬造空单子,退回今天的行为(有活会话就用活会话的)', () => {
      const noCatalog = { ...gateway, modelCatalog: undefined }
      expect(modelListFor(noCatalog, liveSubscriptionList)).toBe(liveSubscriptionList)
      expect(modelListFor(noCatalog, undefined)).toBe(FALLBACK_MODELS)
      expect(modelListFor({ ...gateway, modelCatalog: { fetchedAt: 0, items: [] } }, undefined)).toBe(FALLBACK_MODELS)
    })

    it('账号还没解析出来(null)⇒ 有活会话就用它,没有就 FALLBACK_MODELS', () => {
      expect(modelListFor(null, liveSubscriptionList)).toBe(liveSubscriptionList)
      expect(modelListFor(null, undefined)).toBe(FALLBACK_MODELS)
    })

    it('★ 接上 App.tsx 那句完整的派生:网关账号画的是自己目录那几行,订阅那套一行都不许露面', () => {
      // 2026-10-23 起 App.tsx 那句就只剩 `modelListFor` 了(外面那层 applyConfiguredDefault 删了)。
      const out = modelListFor(gateway, liveSubscriptionList)
      expect(out.map((m) => m.id)).toEqual(['', 'tencent/hunyuan-2.0-thinking-20251109', 'relay-opus'])
      expect(out[0]!.name).toBe(DEFAULT_MODEL_ROW.name)
    })
  })
})

// 2026-09-10:「这段对话绑在账号 A,而项目已经改绑 B」时,用户在菜单里选了一个 A 认不出的模型
// ⇒ 把这段对话改绑到 B(main 的 runTurn 那条路)。判据就是这个函数,所以拿不准一律 true
// ——false 的后果是拆掉一段活会话去换账号,比"没切成"重得多。
describe('accountHasModel — 这个模型名在这个账号的命名空间里立得住吗', () => {
  const gateway: Account = {
    id: 'litellm',
    name: 'litellm',
    short: 'litellm',
    protocol: 'anthropic',
    kind: 'gateway',
    baseUrl: 'https://gateway.example.com',
    models: { main: 'tencent/glm-5' },
    modelCatalog: { fetchedAt: 0, items: [{ id: 'tencent/glm-5' }, { id: 'relay-opus' }] }
  }
  const subscription: Account = { id: 'subscription', name: '订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} }

  it('空 id(「默认」那一行)对任何账号都成立', () => {
    expect(accountHasModel(gateway, '')).toBe(true)
    expect(accountHasModel(subscription, '')).toBe(true)
  })

  it('账号不存在(被删了/表没读到)⇒ 不知道,别动', () => {
    expect(accountHasModel(null, 'claude-opus-5')).toBe(true)
    expect(accountHasModel(undefined, 'tencent/glm-5')).toBe(true)
  })

  it('★ 网关账号按自己的目录判:目录里有就是它的,没有就不是', () => {
    expect(accountHasModel(gateway, 'tencent/glm-5')).toBe(true)
    expect(accountHasModel(gateway, 'claude-opus-5')).toBe(false)
    expect(accountHasModel(gateway, 'opus[1m]')).toBe(false)
  })

  it('网关账号但目录还没拉过 ⇒ 没有判据,别动', () => {
    expect(accountHasModel({ ...gateway, modelCatalog: undefined }, 'claude-opus-5')).toBe(true)
    expect(accountHasModel({ ...gateway, modelCatalog: { fetchedAt: 0, items: [] } }, 'claude-opus-5')).toBe(true)
  })

  it('★ 订阅账号认官方命名空间:canonical id / 裸 alias / [1m] 变体都算,网关自定义名字不算', () => {
    expect(accountHasModel(subscription, 'claude-opus-5')).toBe(true)
    expect(accountHasModel(subscription, 'opus[1m]')).toBe(true)
    expect(accountHasModel(subscription, 'claude-haiku-4-5-20251001')).toBe(true)
    expect(accountHasModel(subscription, 'tencent/glm-5')).toBe(false)
  })

  it('isKnownClaudeModel 就是 guessModelChoice 那张表 —— `relay-opus` 这种自定义名字不许误判', () => {
    expect(isKnownClaudeModel('sonnet')).toBe(true)
    expect(isKnownClaudeModel('relay-opus')).toBe(false)
    expect(isKnownClaudeModel('')).toBe(false)
  })
})

describe('configuredDefaultRow — 「默认」下选中设置里配的那一行(只改选中谁,不改文案)', () => {
  // 2026-10-27 用户报的真形状:下拉第一行是 SDK 的 `Default (recommended) · Opus 5.5`,
  // 「对话」槽位配的是 Sonnet 5.5,实际发出去的就是 Sonnet。
  const list: ModelChoice[] = [
    { id: '', name: 'Default (recommended)', desc: 'Opus 5.5 · Best for everyday, complex tasks', resolvedModel: 'claude-opus-5-5' },
    { id: 'opus', name: 'Opus 5.5', desc: '', resolvedModel: 'claude-opus-5-5' },
    { id: 'sonnet', name: 'Sonnet 5.5', desc: '', resolvedModel: 'claude-sonnet-5-5' }
  ]

  it('★ 槽位存的是真名,单子里是别名行 ⇒ 靠 resolvedModel 选中 Sonnet 5.5,而不是 Default 行', () => {
    expect(configuredDefaultRow(list, '', 'claude-sonnet-5-5')).toBe(list[2])
  })

  it('槽位存的是别名 ⇒ 字面命中', () => {
    expect(configuredDefaultRow(list, '', 'sonnet')).toBe(list[2])
  })

  it('★ 槽位恰好等于 Default 行的 resolvedModel(Opus)⇒ 选中的是具体的 Opus 行,不是 Default 行自己', () => {
    expect(configuredDefaultRow(list, '', 'claude-opus-5-5')).toBe(list[1])
  })

  it('★ 用户显式选过模型(value 非空)⇒ 不覆盖,返回 undefined', () => {
    expect(configuredDefaultRow(list, 'opus', 'claude-sonnet-5-5')).toBeUndefined()
  })

  it('★ 槽位没配(订阅账号留空,交给 CLI 决定)⇒ undefined,Default 行照旧', () => {
    expect(configuredDefaultRow(list, '', undefined)).toBeUndefined()
    expect(configuredDefaultRow(list, '', '')).toBeUndefined()
    expect(configuredDefaultRow(list, '', '   ')).toBeUndefined()
  })

  it('槽位配的模型不在单子里(网关目录没有它)⇒ undefined,不编一行出来', () => {
    expect(configuredDefaultRow(list, '', 'tencent/glm-5')).toBeUndefined()
  })
})

describe('opusModelFor — 调用方点名要 Opus', () => {
  const acc = (kind: Account['kind'], models: Account['models'], ids?: string[]): Account =>
    ({ id: 'a', name: 'a', short: 'a', protocol: 'anthropic', kind, models, ...(ids ? { modelCatalog: { fetchedAt: 0, items: ids.map((id) => ({ id })) } } : {}) }) as Account

  it('他自己选过的优先:这一格是 Opus / Fable 用它,再看主对话;小模型不算', () => {
    expect(opusModelFor(acc('subscription', { plugin: 'claude-fable-5-2', main: 'claude-opus-5-6' }), 'plugin')).toBe('claude-fable-5-2')
    expect(opusModelFor(acc('subscription', { plugin: 'claude-haiku-5-5', main: 'claude-opus-5-6' }), 'plugin')).toBe('claude-opus-5-6')
    expect(opusModelFor(acc('gateway', { main: 'tencent/claude-opus-5' }), 'plugin')).toBe('tencent/claude-opus-5')
    expect(opusModelFor(acc('subscription', { main: 'claude-sonnet-5' }), 'plugin')).toBe('opus')
  })

  it('★ 网关从目录里挑版本最新的;没有就 undefined,自定义名字不冒充', () => {
    const ids = ['tencent/claude-opus-4-8-1m', 'tencent/claude-opus-4-6', 'tencent/claude-opus-5', 'tencent/claude-sonnet-5', 'relay-opus']
    expect(opusModelFor(acc('gateway', { main: 'tencent/glm-5' }, ids), 'plugin')).toBe('tencent/claude-opus-5')
    expect(opusModelFor(acc('gateway', {}, ['claude-opus-4-20250514', 'claude-opus-4-6']), 'plugin')).toBe('claude-opus-4-6')
    expect(opusModelFor(acc('gateway', { main: 'relay-opus' }, ['relay-opus', 'tencent/claude-sonnet-5']), 'plugin')).toBeUndefined()
    expect(opusModelFor(acc('gateway', {}), 'plugin')).toBeUndefined()
  })

  it('插件没单独选过:清单要 Opus 就找 Opus,没要就跟「插件」那一格', () => {
    expect(pluginModelDefault(acc('subscription', { main: 'claude-opus-5-6' }), 'opus')).toBe('claude-opus-5-6')
    expect(pluginModelDefault(acc('subscription', { main: 'claude-opus-5-6' }), undefined)).toBe(DEFAULT_SMALL_MODEL)
    expect(pluginModelDefault(acc('gateway', { plugin: 'm' }), undefined)).toBe('m')
    expect(pluginModelDefault(acc('gateway', {}), 'opus')).toBeUndefined()
    expect(pluginModelDefault(acc('gateway', {}), undefined)).toBeUndefined()
  })
})
