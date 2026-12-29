// `engine.*` 回包的校验:形状对的原样过,任一格不对整条不认,多余的键不带过来。
//
// 坏样本不是手写的几条,是拿一份好样本把**每一格**挨个换成别的类型 / 拿掉生成的:漏校一格的后果是界面拿到
// undefined 去画,而那一格恰好没人想到要写用例。
import { describe, expect, it } from 'vitest'
import { engineInstallOf, engineModelsOf, engineStatusOf, engineUsageDaysOf, engineUsageOf } from './engine-rpc-coerce'

const WRONG: unknown[] = [undefined, null, 42, NaN, '别的', true, {}, []]
const kind = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isNaN(v) ? 'nan' : typeof v)

interface Swap {
  /** 换的是哪一格,数组下标写成 `[]`。 */
  at: string
  to: unknown
  /** 换过之后的整份。 */
  whole: unknown
}
function swaps(v: unknown, at = '', put: (x: unknown) => unknown = (x) => x): Swap[] {
  const here = WRONG.filter((w) => kind(w) !== kind(v)).map((to) => ({ at, to, whole: put(to) }))
  if (Array.isArray(v)) return [...here, ...v.flatMap((x, i) => swaps(x, `${at}[]`, (y) => put(v.map((old, j) => (j === i ? y : old)))))]
  if (v === null || typeof v !== 'object') return here
  return [...here, ...Object.entries(v).flatMap(([k, x]) => swaps(x, at ? `${at}.${k}` : k, (y) => put({ ...v, [k]: y })))]
}

/** 每一层对象都塞一个协议里没有的键。 */
function withExtra(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withExtra)
  if (v === null || typeof v !== 'object') return v
  return { ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withExtra(x)])), 多余: '别带过来' }
}

/** `nullable` 里的格子换成 null 是合法的,`optional` 里的可以没有;其余的换掉就该整条不认。 */
function check(of: (v: unknown) => unknown, sample: unknown, legal: { nullable?: string[]; optional?: string[] } = {}): void {
  expect(of(sample)).toStrictEqual(sample)
  expect(of(withExtra(sample))).toStrictEqual(sample)
  const all = swaps(sample)
  expect(all.length).toBeGreaterThan(5)
  for (const { at, to, whole } of all) {
    const ok = (to === null && legal.nullable?.includes(at)) || (to === undefined && legal.optional?.includes(at))
    const got = of(whole)
    if (ok) expect(got, `${at} 换成 ${String(to)} 是合法的`).toEqual(whole)
    else expect(got, `${at} 换成 ${kind(to)} 该整条不认`).toBeNull()
  }
}

const OK = { state: 'ok', path: '/opt/codex', version: '0.180.0' }
const IN = { state: 'in', via: 'ChatGPT 账号', subscription: true }
const status = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  detect: OK,
  login: IN,
  loginCommand: ['/opt/codex', 'login'],
  install: { phase: 'done', version: '0.180.0' },
  ...over
})

describe('engine.status', () => {
  const NULLABLE = { nullable: ['loginCommand', 'install'] }

  it.each([
    { state: 'missing', hint: '没装' },
    { state: 'broken', path: '/opt/codex', error: '跑不起来' },
    { state: 'old', path: '/opt/codex', version: '0.1.0', min: '0.180.0', hint: '太旧' },
    OK
  ])('★ 装没装的「$state」:认得,每一格都校', (detect) => {
    check(engineStatusOf, status({ detect }), NULLABLE)
  })

  it.each([{ state: 'no-cli', hint: '没装' }, { state: 'out' }, IN, { state: 'in', via: 'API key', subscription: false }, { state: 'unknown', error: '认不出' }])(
    '★ 登录的「$state」:认得,每一格都校',
    (login) => {
      check(engineStatusOf, status({ login }), NULLABLE)
    }
  )

  it('没听说过的 state 不认(不猜成「没装」「没登录」)', () => {
    expect(engineStatusOf(status({ detect: { ...OK, state: 'fine' } }))).toBeNull()
    expect(engineStatusOf(status({ login: { ...IN, state: 'yes' } }))).toBeNull()
    expect(engineStatusOf(status({ install: { phase: 'queued' } }))).toBeNull()
  })

  it('★ 登录命令是空数组 ⇒ 不认:照着跑会开一个什么都不做的终端', () => {
    expect(engineStatusOf(status({ loginCommand: [] }))).toBeNull()
  })
})

describe('engine.install', () => {
  it.each([
    { phase: 'installing' },
    { phase: 'done', version: '0.180.0' },
    { phase: 'failed', error: 'E404' }
  ])('★ 「$phase」:认得,每一格都校', (install) => {
    check(engineInstallOf, install)
  })

  it('没听说过的 phase 不认', () => {
    expect(engineInstallOf({ phase: 'queued', version: '1', error: 'x' })).toBeNull()
  })
})

describe('engine.usage', () => {
  const win = (key: string, utilization: number): unknown => ({ key, label: key, utilization, resetsAt: '2026-12-24T00:00:00.000Z' })
  const voucher = (id: string, k: string): unknown => ({ id, kind: k, left: 1, endsAt: '2026-12-31T00:00:00.000Z', label: 'Full reset' })
  const USAGE = {
    usage: { available: true, subscriptionType: 'pro', windows: [win('five_hour', 0), win('seven_day', 62.5)] },
    at: 1_766_000_000_000,
    vouchers: { vouchers: [voucher('a', 'full'), voucher('b', 'fable')], fetchedAt: 1_766_000_000_000 }
  }

  it('★★ 每一格都校;「不知道」的几格(整份额度、券、重置时刻、套餐名)是 null 时照样认', () => {
    check(engineUsageOf, USAGE, {
      nullable: ['usage', 'vouchers', 'usage.subscriptionType', 'usage.windows[].resetsAt', 'vouchers.vouchers[].endsAt']
    })
  })

  it('没有套餐额度(API key)、一张券都没有:空数组是合法回答', () => {
    const none = { usage: { available: false, subscriptionType: null, windows: [] }, at: 0, vouchers: { vouchers: [], fetchedAt: 1 } }
    expect(engineUsageOf(none)).toStrictEqual(none)
  })

  it('没听说过的券种不认(画成满额券会让人以为能清本周)', () => {
    expect(engineUsageOf({ ...USAGE, vouchers: { vouchers: [voucher('a', 'half')], fetchedAt: 1 } })).toBeNull()
  })
})

describe('engine.usageDays', () => {
  it('★ 有一天不对就整条不认(少一天在曲线上看不出来);空数组照认', () => {
    check(engineUsageDaysOf, [
      { date: '2026-12-22', tokens: 0 },
      { date: '2026-12-23', tokens: 1234 }
    ])
    expect(engineUsageDaysOf([])).toEqual([])
  })
})

describe('engine.models', () => {
  const OPTIONAL = { optional: ['[].resolvedModel', '[].fast'] }

  it('★ 有一行不对就整条不认;「解析成哪个模型」「Fast 说明」可以没有,有就得是字符串', () => {
    check(
      engineModelsOf,
      [
        { id: '', name: '默认', desc: '' },
        { id: 'gpt-6-sol', name: 'Sol', desc: '主力', resolvedModel: 'gpt-6-sol-1201', fast: '更快,多花额度' }
      ],
      OPTIONAL
    )
  })

  it('没给的那两格不补出来(补个空串,界面会多一颗没说明的 Fast 开关)', () => {
    const [row] = engineModelsOf([{ id: 'a', name: 'A', desc: '' }]) ?? []
    expect(Object.keys(row ?? {})).toEqual(['id', 'name', 'desc'])
  })
})
