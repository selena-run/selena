import { describe, it, expect } from 'vitest'
import {
  cacheSavedUsd,
  contextBucketIndex,
  emptyBucket,
  emptyHabits,
  emptyParts,
  fmtBucketUsd,
  fmtTokens,
  fmtUsd,
  habitAdvice,
  hitRate,
  homePath,
  longPromptAbove,
  pathLabel,
  partsOf,
  percentilesFrom,
  priceOf,
  priceUnknown,
  projectLabel,
  projectPathHint,
  usageAdvice,
  usdOf,
  CONTEXT_BUCKETS,
  type UsageDay,
  type UsageHabits,
  type UsageSlice,
  type UsageSource
} from './usage-detail'

const M = 1_000_000

const ALL = (n: number) => ({ input: n, output: n, cacheRead: n, cacheWrite1h: n, cacheWrite5m: n })
const ONLY = (k: 'input' | 'output' | 'cacheRead' | 'cacheWrite1h' | 'cacheWrite5m', n = M) => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite1h: 0,
  cacheWrite5m: 0,
  [k]: n
})

describe('priceOf', () => {
  // 对着官方价目表抄的五列(输入 / 5m 写 / 1h 写 / 命中 / 输出),逐列钉住 —— 抄错一位就红。
  it.each([
    ['claude-fable-5-2', 8, 10, 16, 0.2, 40],
    ['claude-opus-5-6', 4, 5, 8, 0.2, 20],
    ['claude-opus-5-5', 4, 5, 8, 0.2, 20],
    ['claude-opus-5', 5, 6.25, 10, 0.5, 25],
    ['claude-opus-4-1', 15, 18.75, 30, 1.5, 75],
    ['claude-sonnet-5-6', 2, 2.5, 4, 0.1, 10],
    ['claude-sonnet-5', 2, 2.5, 4, 0.2, 10],
    ['claude-sonnet-4-6', 3, 3.75, 6, 0.3, 15],
    ['claude-haiku-5-5', 0.1, 0.125, 0.2, 0.01, 0.5],
    ['claude-haiku-4-5', 1, 1.25, 2, 0.1, 5],
    ['claude-fable-5', 10, 12.5, 20, 1, 50],
    ['claude-fable-5-1', 10, 12.5, 20, 0.25, 50]
  ])('%s 照抄官方五列', (id, input, cacheWrite5m, cacheWrite1h, cacheRead, output) => {
    expect(priceOf(id)).toEqual({ input, cacheWrite5m, cacheWrite1h, cacheRead, output })
  })

  // ★ 缓存命中不再是统一的 0.1×。5.5/5.6 代是 0.05×,Fable 5.1/5.2 是 0.025× —— 按旧倍率算,
  //   主力模型的缓存读会被报成实际的 2.5 倍。
  it('缓存命中的折扣按模型不同', () => {
    const ratio = (id: string) => priceOf(id)!.cacheRead / priceOf(id)!.input
    expect(ratio('claude-opus-5-5')).toBeCloseTo(0.05, 9)
    expect(ratio('claude-fable-5-2')).toBeCloseTo(0.025, 9)
    expect(ratio('claude-opus-4-8')).toBeCloseTo(0.1, 9)
  })

  // ★ 不做前缀匹配:`claude-opus-5` 是 `claude-opus-5-6` 的前缀。之前的实现就是这么把主力模型
  //   Opus 5.5 算成了 Opus 5 的价钱。
  it('小版本不会被前缀匹配到老版本上', () => {
    expect(priceOf('claude-opus-5-5')!.input).toBe(4)
    expect(priceOf('claude-opus-5-9')).toBeNull()
    expect(priceOf('claude-sonnet-5-9')).toBeNull()
  })

  it('摘掉日期后缀和 [1m] 标记再查', () => {
    expect(priceOf('claude-haiku-4-5-20251001')).toEqual(priceOf('claude-haiku-4-5'))
    expect(priceOf('claude-opus-4-5@20251101')).toEqual(priceOf('claude-opus-4-5'))
    expect(priceOf('claude-opus-4-6[1m]')).toEqual(priceOf('claude-opus-4-6'))
  })

  // ★ 认不出就是 null —— 不拿 Opus 档顶。网关模型被报成 Opus 价钱是个看起来正常的假数。
  it('认不出的模型价格未知,不拿别的档顶', () => {
    expect(priceOf('claude-something-new-9')).toBeNull()
    expect(priceOf('')).toBeNull()
    expect(priceOf('glm-5')).toBeNull()
    expect(priceOf('tencent/deepseek-v4-flash')).toBeNull()
    // 网关前缀不摘:那是网关的计费,不是 Anthropic 的价目表。
    expect(priceOf('tencent/claude-opus-4-6')).toBeNull()
    expect(priceOf('some-haiku-thing')).toBeNull()
  })

  it('Haiku 5.5 长 prompt 档整条换价,别的模型传 longPrompt 不受影响', () => {
    expect(priceOf('claude-haiku-5-5', true)).toEqual({
      input: 0.5,
      cacheWrite5m: 0.625,
      cacheWrite1h: 1,
      cacheRead: 0.05,
      output: 2.5
    })
    expect(priceOf('claude-opus-5-5', true)).toEqual(priceOf('claude-opus-5-5'))
  })
})

describe('longPromptAbove', () => {
  it('只有分档的模型才有阈值', () => {
    expect(longPromptAbove('claude-haiku-5-5')).toBe(100_000)
    expect(longPromptAbove('claude-haiku-5-5-20261201')).toBe(100_000)
    expect(longPromptAbove('claude-haiku-4-5')).toBeUndefined()
    expect(longPromptAbove('claude-opus-5-5')).toBeUndefined()
  })
})

describe('usdOf', () => {
  it('五类各按价目表自己那一列折算', () => {
    // Opus 5.5:输入 4 + 输出 20 + 命中 0.2 + 1h 写 8 + 5m 写 5
    expect(usdOf('claude-opus-5-5', ALL(M))).toBeCloseTo(4 + 20 + 0.2 + 8 + 5, 6)
  })

  // ★ 1h 和 5m 合成一格就没法解释「缓存写这段为什么这么贵」—— 两档的溢价差 60%。
  it('缓存写的两档单价不一样(1h = 2×,5m = 1.25×)', () => {
    const a = usdOf('claude-opus-5', ONLY('cacheWrite1h'))!
    const b = usdOf('claude-opus-5', ONLY('cacheWrite5m'))!
    expect(a).toBeCloseTo(10, 6)
    expect(b).toBeCloseTo(6.25, 6)
    expect(a / b).toBeCloseTo(1.6, 6)
  })

  it('价格未知 → null,不是 0', () => {
    expect(usdOf('glm-5', ALL(M))).toBeNull()
  })

  it('长 prompt 档按高档算', () => {
    expect(usdOf('claude-haiku-5-5', ONLY('output'), true)).toBeCloseTo(2.5, 6)
    expect(usdOf('claude-haiku-5-5', ONLY('output'))).toBeCloseTo(0.5, 6)
  })
})

describe('partsOf', () => {
  it('三段加起来等于 usdOf 的总数 —— 图上的堆叠不能和总数对不上', () => {
    const t = { input: 12_345, output: 678_901, cacheRead: 98_765_432, cacheWrite1h: 4_567_890, cacheWrite5m: 1_234 }
    const p = partsOf('claude-opus-5-5', t)!
    expect(p.usdOutput + p.usdCacheWrite + p.usdCacheRead).toBeCloseTo(usdOf('claude-opus-5-5', t)!, 9)
  })

  it('没命中的输入并进「输出」那段', () => {
    const p = partsOf('claude-opus-5', ONLY('input'))!
    expect(p.usdOutput).toBeCloseTo(5, 6)
    expect(p.usdCacheWrite).toBe(0)
    expect(p.usdCacheRead).toBe(0)
  })

  // ★ 这三个字段**必须**带 usd 前缀:它们和 UsageBucket 的同名 token 字段在同一个对象上共存,
  //   重名的话交叉类型里会静默覆盖,TS 一句话都不会说。
  it('字段名和 token 那套不重名', () => {
    const p = partsOf('claude-opus-5', ONLY('output'))!
    expect(Object.keys(p).sort()).toEqual(['usdCacheRead', 'usdCacheWrite', 'usdOutput'])
  })

  it('价格未知 → null', () => {
    expect(partsOf('doubao-seed-code', ALL(M))).toBeNull()
  })
})

describe('cacheSavedUsd', () => {
  it('省下的是 全价输入 − 命中价', () => {
    expect(cacheSavedUsd([{ id: 'claude-opus-5', cacheRead: M }])).toBeCloseTo(5 - 0.5, 6)
    expect(cacheSavedUsd([{ id: 'claude-opus-5-5', cacheRead: M }])).toBeCloseTo(4 - 0.2, 6)
  })

  it('按各模型(和档位)自己的单价分别算,价格未知的不计', () => {
    const saved = cacheSavedUsd([
      { id: 'claude-opus-5-5', cacheRead: M },
      { id: 'claude-haiku-5-5', cacheRead: M, longPrompt: true },
      { id: 'glm-5', cacheRead: M }
    ])
    expect(saved).toBeCloseTo(3.8 + (0.5 - 0.05), 6)
  })

  it('没有缓存读就是 0,不是 NaN', () => {
    expect(cacheSavedUsd([])).toBe(0)
  })
})

describe('fmtBucketUsd', () => {
  const b = (requests: number, unpricedRequests: number, usd: number) => ({
    ...emptyBucket(),
    requests,
    unpricedRequests,
    usd
  })
  it('全认得 → 原样;部分未知 → 下限;全未知 → 价格未知', () => {
    expect(fmtBucketUsd(b(10, 0, 12.5))).toBe(fmtUsd(12.5))
    expect(fmtBucketUsd(b(10, 3, 12.5))).toBe(`≥ ${fmtUsd(12.5)}`)
    expect(fmtBucketUsd(b(10, 10, 0))).toBe('价格未知')
  })
  // 没跑过的那格是「$0」,不是「价格未知」—— 两句话意思完全不同。
  it('没有请求的格子不算价格未知', () => {
    expect(priceUnknown(b(0, 0, 0))).toBe(false)
    expect(fmtBucketUsd(b(0, 0, 0))).toBe(fmtUsd(0))
  })
})

describe('hitRate', () => {
  const b = (over: Partial<Parameters<typeof hitRate>[0]>) => ({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite1h: 0,
    cacheWrite5m: 0,
    requests: 0,
    usd: 0,
    unpricedRequests: 0,
    ...over
  })

  // 分母含缓存写:那部分这一次确实按写入价付了钱,算作没命中是诚实的。
  it('分母是所有喂进去的输入,含缓存写', () => {
    expect(hitRate(b({ cacheRead: 90, cacheWrite1h: 10 }))).toBeCloseTo(0.9, 6)
    expect(hitRate(b({ cacheRead: 80, input: 10, cacheWrite5m: 10 }))).toBeCloseTo(0.8, 6)
  })

  it('输出不进分母', () => {
    expect(hitRate(b({ cacheRead: 100, output: 999_999 }))).toBe(1)
  })

  // ★ 一次都没跑过时给 0 —— NaN 会在界面上渲染成「NaN%」。
  it('一条都没有时给 0 而不是 NaN', () => {
    expect(hitRate(b({}))).toBe(0)
  })
})

describe('上下文分位数', () => {
  it('空直方图给全 0,不是 NaN', () => {
    expect(percentilesFrom(new Array(CONTEXT_BUCKETS.length).fill(0))).toEqual({ p50: 0, p75: 0, p90: 0, p99: 0 })
  })

  it('全部落在一个桶里时,分位数落在这个桶的区间内', () => {
    const hist = new Array<number>(CONTEXT_BUCKETS.length).fill(0)
    const i = contextBucketIndex(200_000) // 192K–256K 那个桶
    hist[i] = 100
    const p = percentilesFrom(hist)
    expect(p.p50).toBeGreaterThanOrEqual(192_000)
    expect(p.p50).toBeLessThanOrEqual(256_000)
    expect(p.p99).toBeGreaterThanOrEqual(p.p50)
  })

  it('分位数单调不减', () => {
    const hist = new Array<number>(CONTEXT_BUCKETS.length).fill(0)
    hist[contextBucketIndex(10_000)] = 50
    hist[contextBucketIndex(200_000)] = 40
    hist[contextBucketIndex(900_000)] = 10
    const p = percentilesFrom(hist)
    expect(p.p50).toBeLessThanOrEqual(p.p75)
    expect(p.p75).toBeLessThanOrEqual(p.p90)
    expect(p.p90).toBeLessThanOrEqual(p.p99)
  })

  // ★ 最后一个桶上界是 Infinity —— 直接报出去界面上会出现「Infinity tokens」。
  it('落在最后一个开口桶里时报下界,不报 Infinity', () => {
    const hist = new Array<number>(CONTEXT_BUCKETS.length).fill(0)
    hist[hist.length - 1] = 10
    const p = percentilesFrom(hist)
    expect(Number.isFinite(p.p99)).toBe(true)
    expect(p.p99).toBe(1_000_000)
  })
})

describe('contextBucketIndex', () => {
  it('边界值落进上界更大的那个桶', () => {
    expect(contextBucketIndex(0)).toBe(0)
    expect(contextBucketIndex(7_999)).toBe(0)
    expect(contextBucketIndex(8_000)).toBe(1)
  })

  it('超过 1M 落进最后一个桶', () => {
    expect(contextBucketIndex(5_000_000)).toBe(CONTEXT_BUCKETS.length - 1)
  })
})

describe('格式化', () => {
  it('token 按量级换单位', () => {
    expect(fmtTokens(842)).toBe('842')
    expect(fmtTokens(1_500)).toBe('1.5 K')
    expect(fmtTokens(184_253)).toBe('184 K')
    expect(fmtTokens(1_500_000)).toBe('1.5 M')
    expect(fmtTokens(11_855_641)).toBe('12 M')
    expect(fmtTokens(3_773_383_362)).toBe('3.77 G')
  })

  it('钱少的时候给两位小数 —— $0 看着像没花钱', () => {
    expect(fmtUsd(0)).toBe('$0.00')
    expect(fmtUsd(4.82)).toBe('$4.82')
    expect(fmtUsd(2792.72)).toBe('$2,793')
  })
})

describe('projectLabel', () => {
  it('取路径末段', () => {
    expect(projectLabel('-Users-zhangsan-workspace-selena')).toBe('selena')
    // slug 有损:`ops-mcp` 和 `sre/mcp` 落到同一个名字,只能猜出末段。
    expect(projectLabel('-Users-zhangsan-workspace-ops-mcp')).toBe('mcp')
  })

  it('depth 往前多带几段(撞名时消歧用)', () => {
    expect(projectLabel('-Users-x-workspace-selena', 2)).toBe('workspace-selena')
    expect(projectLabel('-Users-x-workspace-selena', 99)).toBe('Users-x-workspace-selena')
  })

  it('认不出就原样给回去,不给空字符串', () => {
    expect(projectLabel('')).toBe('')
    expect(projectLabel('plain')).toBe('plain')
  })
})

describe('pathLabel / homePath', () => {
  // ★ 这就是 slug 那套猜法治不了的病:`ops-mcp` 的 slug 反解出来末段只剩 `mcp`。
  it('按真路径分段,带短横的目录名不会被拆开', () => {
    expect(pathLabel('/Users/x/workspace/ops-mcp')).toBe('ops-mcp')
    expect(pathLabel('/Users/x/workspace/ops-mcp', 2)).toBe('workspace/ops-mcp')
    expect(pathLabel('/Users/x/workspace/ops-mcp', 99)).toBe('Users/x/workspace/ops-mcp')
  })

  it('家目录折成 ~,不在家目录下的原样给', () => {
    expect(homePath('/Users/x/workspace/selena', '/Users/x')).toBe('~/workspace/selena')
    expect(homePath('/Users/x', '/Users/x')).toBe('~')
    expect(homePath('/opt/thing', '/Users/x')).toBe('/opt/thing')
    // 前缀像但不是同一层 —— `/Users/xyz` 不能被 `/Users/x` 吃掉。
    expect(homePath('/Users/xyz/a', '/Users/x')).toBe('/Users/xyz/a')
    expect(homePath('/opt/thing', '')).toBe('/opt/thing')
  })
})

describe('habitAdvice', () => {
  const ctx = { p50: 50_000, p75: 90_000, p90: 150_000, p99: 300_000 }
  const h = (over: Partial<UsageHabits> = {}): UsageHabits => ({ ...emptyHabits(), sessions: 20, ...over })

  it('会话太少时只说样本不够,不硬凑结论', () => {
    const out = habitAdvice(h({ sessions: 2, backgroundSessions: 300 }), ctx)
    expect(out).toHaveLength(1)
    expect(out[0]!.id).toBe('habit-too-few')
    // 后台会话数要说出来 —— 否则「才 2 个会话」和用户看到的活跃度对不上。
    expect(out[0]!.body).toContain('300')
  })

  const idsOf = (x: UsageHabits): string[] => habitAdvice(x, ctx).map((a) => a.id)

  it('搜索大半走 shell 时报出来,偶尔用不报', () => {
    expect(idsOf(h({ shellGrep: 900, grepTool: 100 }))).toContain('habit-shell-search')
    expect(idsOf(h({ shellGrep: 100, grepTool: 900 }))).not.toContain('habit-shell-search')
    // 样本太小不下结论 —— 3 比 1 也是 75%,但说明不了什么。
    expect(idsOf(h({ shellGrep: 3, grepTool: 1 }))).not.toContain('habit-shell-search')
  })

  it('用 shell 改文件到了一定次数才报', () => {
    expect(idsOf(h({ shellEditSrc: 300 }))).toContain('habit-shell-write')
    expect(idsOf(h({ shellEditSrc: 3 }))).not.toContain('habit-shell-write')
  })

  // ★ 长会话不 compact 要两个条件都满足:短会话不 compact 很正常,不该报。
  it('只有「会话确实长」且「确实没 compact」时才提 compact', () => {
    const long = Array.from({ length: 20 }, (_, i) => i + 1) // p90 = 19 轮
    expect(idsOf(h({ turns: long, compacted: 0 }))).toContain('habit-no-compact')
    expect(idsOf(h({ turns: long, compacted: 10 }))).not.toContain('habit-no-compact')
    expect(idsOf(h({ turns: [1, 1, 2, 2, 3], compacted: 0 }))).not.toContain('habit-no-compact')
  })

  it('深夜占比高就报,白天干活不报', () => {
    expect(idsOf(h({ hours: { '23': 200, '0': 100, '14': 500 } }))).toContain('habit-night')
    expect(idsOf(h({ hours: { '10': 500, '14': 500 } }))).not.toContain('habit-night')
  })

  // ★ 好消息也要说 —— 只报警的面板会被关掉,而且做对的事要被指名,否则不知道该保住什么。
  it('出错率低给一条 good,高了才转成 warn', () => {
    const good = habitAdvice(h({ toolUses: 1000, toolErrors: 10 }), ctx).find((a) => a.id === 'habit-low-error')
    expect(good?.tone).toBe('good')
    const bad = habitAdvice(h({ toolUses: 1000, toolErrors: 200 }), ctx).find((a) => a.id === 'habit-error-rate')
    expect(bad?.tone).toBe('warn')
  })

  it('API 报错单独归成 info —— 那不是用法问题', () => {
    const a = habitAdvice(h({ apiErrors: 224 }), ctx).find((x) => x.id === 'habit-api-errors')
    expect(a?.tone).toBe('info')
  })

  // 不劝人降档:这条只报事实,tone 必须是 info 而不是 warn。
  it('xhigh 占比高只报事实,不劝降档', () => {
    const a = habitAdvice(h({ effort: { xhigh: 500, high: 500 } }), ctx).find((x) => x.id === 'habit-effort')
    expect(a?.tone).toBe('info')
    expect(a?.body).not.toMatch(/应该|建议你.*降/)
  })

  it('每条建议都有 head 和 body,没有空话', () => {
    const out = habitAdvice(
      h({ shellGrep: 900, grepTool: 100, shellEditSrc: 300, rereads: 900, toolUses: 1000, toolErrors: 10 }),
      ctx
    )
    expect(out.length).toBeGreaterThan(2)
    for (const a of out) {
      expect(a.head.length).toBeGreaterThan(4)
      expect(a.body.length).toBeGreaterThan(10)
    }
  })
})

describe('projectPathHint', () => {
  it('还原成 ~ 开头的路径提示', () => {
    expect(projectPathHint('-Users-zhangsan-workspace-selena')).toBe('~/workspace/selena')
  })

  it('不是 Users 开头的按绝对路径给', () => {
    expect(projectPathHint('-opt-src-thing')).toBe('/opt/src/thing')
  })
})

describe('usageAdvice', () => {
  const day = (over: Partial<UsageDay> = {}): UsageDay => ({
    date: '2026-08-01',
    ...emptyBucket(),
    ...emptyParts(),
    ...over
  })
  const slice = (over: Partial<UsageSlice>): UsageSlice => ({
    key: 'k',
    label: 'k',
    ...emptyBucket(),
    ...emptyParts(),
    ...over
  })
  const base = (over: Partial<Parameters<typeof usageAdvice>[0]> = {}): Parameters<typeof usageAdvice>[0] => ({
    source: 'claude-code',
    total: { ...emptyBucket(), ...emptyParts(), requests: 1000 },
    days: [],
    projects: [],
    models: [],
    context: { p50: 0, p75: 0, p90: 0, p99: 0 },
    savedUsd: 0,
    ...over
  })

  // ★ 请求太少时占比和命中率都只是噪声 —— 拿它们下结论是编。
  it('样本太少时只说样本太少', () => {
    const a = usageAdvice(base({ total: { ...emptyBucket(), ...emptyParts(), requests: 3 } }))
    expect(a).toHaveLength(1)
    expect(a[0]!.id).toBe('too-few')
  })

  it('缓存读占大头时把它排在第一条', () => {
    const a = usageAdvice(
      base({
        total: {
          ...emptyBucket(),
          ...emptyParts(),
          requests: 1000,
          usd: 100,
          usdCacheRead: 70,
          usdOutput: 20,
          usdCacheWrite: 10
        },
        context: { p50: 184_000, p75: 335_000, p90: 541_000, p99: 929_000 }
      })
    )
    expect(a[0]!.id).toBe('context-dominates')
    expect(a[0]!.head).toContain('70%')
    expect(a[0]!.body).toContain('184 K')
  })

  it('命中率高时给一条好消息,并带上省了多少', () => {
    const a = usageAdvice(
      base({
        total: { ...emptyBucket(), ...emptyParts(), requests: 1000, cacheRead: 980, input: 20, usd: 1 },
        savedUsd: 17_334
      })
    )
    const good = a.find((x) => x.id === 'cache-working')
    expect(good?.tone).toBe('good')
    expect(good?.head).toContain('$17,334')
  })

  // ★ 倍数按实付现算,不能写死 —— 缓存读的折扣因模型而异(Opus 5.5 省 19 倍,Opus 5 只省 9 倍)。
  it('「多花约 N 倍」按实付的缓存读现算', () => {
    const a = usageAdvice(
      base({
        total: { ...emptyBucket(), ...emptyParts(), requests: 1000, cacheRead: 980, input: 20, usd: 1, usdCacheRead: 0.2 },
        savedUsd: 3.8
      })
    )
    expect(a.find((x) => x.id === 'cache-working')?.body).toContain('多花约 19 倍')
  })

  it('有价格未知的请求时,项目占比的金额写成下限', () => {
    const a = usageAdvice(
      base({
        total: { ...emptyBucket(), ...emptyParts(), requests: 1000, usd: 100, unpricedRequests: 50 },
        projects: [slice({ key: 'p', label: 'p', usd: 80, requests: 900, unpricedRequests: 10 })]
      })
    )
    expect(a.find((x) => x.id === 'top-project')?.body).toContain('≥ $80')
  })

  it('命中率低时给警告,并说清三个常见原因', () => {
    const a = usageAdvice(
      base({ total: { ...emptyBucket(), ...emptyParts(), requests: 1000, cacheRead: 10, input: 990, usd: 1 } })
    )
    const warn = a.find((x) => x.id === 'cache-cold')
    expect(warn?.tone).toBe('warn')
    expect(warn?.body).toContain('CLAUDE.md')
  })

  it('高低命中率的两条建议互斥,不会同时出现', () => {
    for (const cacheRead of [10, 500, 980]) {
      const a = usageAdvice(
        base({
          total: { ...emptyBucket(), ...emptyParts(), requests: 1000, cacheRead, input: 1000 - cacheRead, usd: 1 },
          savedUsd: 1
        })
      )
      const ids = a.map((x) => x.id)
      expect(ids.includes('cache-working') && ids.includes('cache-cold')).toBe(false)
    }
  })

  // ★ 用哪个模型是用户的取舍 —— 这里只报占比,不能出现劝人换便宜模型的话。
  it('模型分布只报事实,不劝降级', () => {
    const a = usageAdvice(
      base({
        total: { ...emptyBucket(), ...emptyParts(), requests: 1000, usd: 100 },
        models: [
          slice({ key: 'claude-opus-5', usd: 99, requests: 900 }),
          slice({ key: 'claude-haiku-4-5', usd: 1, requests: 100 })
        ]
      })
    )
    const mix = a.find((x) => x.id === 'model-mix')
    expect(mix).toBeTruthy()
    const text = `${mix!.head}${mix!.body}`
    expect(text).not.toMatch(/应该|建议改|换成|省钱|降级/)
  })

  it('只有一个模型时不提模型分布', () => {
    const a = usageAdvice(
      base({
        total: { ...emptyBucket(), ...emptyParts(), requests: 1000, usd: 100 },
        models: [slice({ key: 'claude-opus-5', usd: 100, requests: 1000 })]
      })
    )
    expect(a.find((x) => x.id === 'model-mix')).toBeUndefined()
  })

  it('项目集中度不高时不提项目', () => {
    const a = usageAdvice(
      base({
        total: { ...emptyBucket(), ...emptyParts(), requests: 1000, usd: 100 },
        projects: [slice({ key: 'a', label: 'a', usd: 30 }), slice({ key: 'b', label: 'b', usd: 25 })]
      })
    )
    expect(a.find((x) => x.id === 'top-project')).toBeUndefined()
  })

  it('缓存写全是 1h 档时解释溢价', () => {
    const a = usageAdvice(
      base({ total: { ...emptyBucket(), ...emptyParts(), requests: 1000, cacheWrite1h: 62_838_838, usd: 1 } })
    )
    expect(a.find((x) => x.id === 'cache-ttl')?.body).toContain('2×')
  })

  it('每条建议都有 head 和 body,没有空串', () => {
    const a = usageAdvice(
      base({
        total: {
          ...emptyBucket(),
          ...emptyParts(),
          requests: 1000,
          cacheRead: 980,
          cacheWrite1h: 20,
          usd: 100,
          usdCacheRead: 70,
          usdOutput: 20,
          usdCacheWrite: 10
        },
        savedUsd: 500,
        projects: [slice({ key: 'a', label: 'a', usd: 90, requests: 900 })],
        models: [slice({ key: 'm1', usd: 90 }), slice({ key: 'm2', usd: 10 })],
        days: [day(), day(), day(), day()]
      })
    )
    expect(a.length).toBeGreaterThan(3)
    for (const x of a) {
      expect(x.head.trim()).not.toBe('')
      expect(x.body.trim()).not.toBe('')
      expect(`${x.head}${x.body}`).not.toContain('NaN')
      expect(`${x.head}${x.body}`).not.toContain('Infinity')
    }
  })
})

describe('OpenAI 的模型', () => {
  const M = 1_000_000
  const t = { input: M, output: M, cacheRead: M, cacheWrite1h: M, cacheWrite5m: M }

  it('输入里没命中的 / 30 分钟写 / 12 小时写 / 命中 / 输出 各按自己的价;超过 272K 整条按长档', () => {
    // gpt-6.2-sol:2 + 2.5 + 5 + 0.1 + 10;长档 4 + 5 + 10 + 0.2 + 15
    const sum = (long: boolean): number => {
      const p = partsOf('gpt-6.2-sol', t, long)!
      return p.usdOutput + p.usdCacheWrite + p.usdCacheRead
    }
    expect(sum(false)).toBeCloseTo(19.6, 9)
    expect(sum(true)).toBeCloseTo(34.2, 9)
    expect(longPromptAbove('gpt-6.2-sol')).toBe(272_000)
  })

  it('价目表里没有的说价格未知,不按相近的型号估', () => {
    for (const id of ['gpt-5.3-codex', 'gpt-6-terra', 'gpt-6.2', 'gpt-6.2-sol-mini']) expect(partsOf(id, t)).toBeNull()
  })
})

describe('建议里的规则文件名跟着来源走', () => {
  const cold = { ...emptyBucket(), ...emptyParts(), input: 900_000, cacheRead: 100_000, requests: 50, usd: 100, usdOutput: 1, usdCacheRead: 90, usdCacheWrite: 9 }
  const text = (source: UsageSource): string =>
    JSON.stringify(usageAdvice({ source, total: cold, days: [], projects: [], models: [], context: { p50: 300_000, p75: 1, p90: 1, p99: 1 } } as unknown as Parameters<typeof usageAdvice>[0]))
  it('Codex 说 AGENTS.md,Claude Code 说 CLAUDE.md', () => {
    expect(text('codex')).toContain('AGENTS.md')
    expect(text('codex')).not.toContain('CLAUDE.md')
    expect(text('claude-code')).toContain('CLAUDE.md')
    expect(text('cursor')).toContain('AGENTS.md')
    expect(text('cursor')).not.toContain('CLAUDE.md')
  })
})
