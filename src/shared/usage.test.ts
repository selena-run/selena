import { describe, expect, it, vi } from 'vitest'
import {
  compareUsageRecency,
  formatReset,
  fresherUsage,
  isUsageStale,
  pickUsageLegs,
  reconcileUsage,
  resetPrecision,
  tightestLeg,
  usageDetailPct,
  usageHint,
  usageLegShortLabel,
  usagePillPct,
  usageStampMs,
  USAGE_AUTHORITY_TRUST_MS
} from './usage'
import type { AccountUsage, UsageWindow } from './agent'

const w = (key: string, label: string, utilization: number): UsageWindow => ({
  key,
  label,
  utilization,
  resetsAt: null
})

const usage = (windows: UsageWindow[], over: Partial<AccountUsage> = {}): AccountUsage => ({
  available: true,
  subscriptionType: 'team',
  windows,
  ...over
})

const FIVE = w('five_hour', 'Session · 5 小时', 16)
const WEEK = w('seven_day', 'Weekly · 7 天', 45)

/** 一份快照里 7 天那格的利用率 —— 顶栏跳的就是这个数。 */
const weekOf = (u: AccountUsage | null): number | null =>
  u?.windows.find((x) => x.key === 'seven_day')?.utilization ?? null

describe('tightestLeg —— 电脑端 pill 上那唯一一格显示谁', () => {
  it('取利用率更高的那个(先撞上的那道墙)', () => {
    expect(tightestLeg([FIVE, WEEK])?.key).toBe('seven_day')
    expect(tightestLeg([w('five_hour', '5h', 88), WEEK])?.key).toBe('five_hour')
  })

  it('★ 平手取前面那个(5 小时)—— 短窗口的重置来得更快,更值得盯', () => {
    const a = w('five_hour', '5h', 40)
    const b = w('seven_day', '7d', 40)
    expect(tightestLeg([a, b])?.key).toBe('five_hour')
  })

  it('只有一格就是它;空数组返回 null(而不是编一个假窗口)', () => {
    expect(tightestLeg([WEEK])).toEqual(WEEK)
    expect(tightestLeg([])).toBeNull()
  })

  it('★ 顺序无关 —— 服务端数组顺序没有契约', () => {
    expect(tightestLeg([WEEK, FIVE])?.key).toBe('seven_day')
  })
})

describe('pickUsageLegs', () => {
  it('两格都在 → 5 小时在前、7 天在后', () => {
    expect(pickUsageLegs(usage([FIVE, WEEK])).map((x) => x.key)).toEqual(['five_hour', 'seven_day'])
  })

  it('服务端把顺序倒过来发,pill 上的顺序也不动', () => {
    // 数组顺序没有契约。位置会变的话「左边那个是 5 小时」这条肌肉记忆就废了。
    expect(pickUsageLegs(usage([WEEK, FIVE])).map((x) => x.key)).toEqual(['five_hour', 'seven_day'])
  })

  it('per-model 的周窗口不占格子 —— 它们只进下拉', () => {
    const extra = [FIVE, WEEK, w('seven_day_opus', 'Weekly · Opus', 8), w('model:Fable', 'Weekly · Fable', 3)]
    expect(pickUsageLegs(usage(extra)).map((x) => x.key)).toEqual(['five_hour', 'seven_day'])
  })

  it('订阅不返回 seven_day → 退回单格,不画一格假的 0%', () => {
    expect(pickUsageLegs(usage([FIVE]))).toEqual([FIVE])
  })

  it('只有 seven_day → 单格,不把同一个窗口画两遍', () => {
    const legs = pickUsageLegs(usage([WEEK]))
    expect(legs).toEqual([WEEK])
    expect(legs).toHaveLength(1)
  })

  it('两个标准窗口都没有 → 拿第一个顶上,整颗 pill 不消失', () => {
    const odd = w('seven_day_opus', 'Weekly · Opus', 8)
    expect(pickUsageLegs(usage([odd, w('model:Fable', 'Weekly · Fable', 3)]))).toEqual([odd])
  })

  it('没数据 / 不可用 / 空窗口 → 不显示', () => {
    expect(pickUsageLegs(null)).toEqual([])
    expect(pickUsageLegs(usage([FIVE], { available: false }))).toEqual([])
    expect(pickUsageLegs(usage([]))).toEqual([])
  })
})

// §10 第 3 条(2026-08-31 拍板):槽位能单独钉模型之后,「7 天」不再是唯一的周额度墙——
// 钉死用 Opus 的槽位撞的其实是 seven_day_opus,pill 却可能还在说"7 天 45%"(一片绿),
// 而那个槽位每次都失败。`pinnedModelIds` 把"当前生效的那些模型"喂进来,让对应窗口
// 有机会被 tightestLeg 选中。
describe('pickUsageLegs — pinnedModelIds(§10 第 3 条)', () => {
  it('★ 不传(或传空数组)⇒ 行为和以前一模一样,per-model 窗口不占格子', () => {
    const extra = [FIVE, WEEK, w('seven_day_opus', 'Weekly · Opus', 8), w('model:Fable', 'Weekly · Fable', 3)]
    expect(pickUsageLegs(usage(extra)).map((x) => x.key)).toEqual(['five_hour', 'seven_day'])
    expect(pickUsageLegs(usage(extra), []).map((x) => x.key)).toEqual(['five_hour', 'seven_day'])
  })

  it("'all':每个窗口都算墙 —— 快满的是 30 天那格时不能只说 5 小时", () => {
    const month = w('codex_43200m', '30 天', 95)
    const legs = pickUsageLegs(usage([month, WEEK, FIVE]), 'all')
    expect(legs.map((x) => x.key)).toEqual(['five_hour', 'seven_day', 'codex_43200m'])
    expect(tightestLeg(legs)).toEqual(month)
  })

  it('★ 钉了 Opus 系模型 ⇒ seven_day_opus 也纳入候选,tightestLeg 能选中它', () => {
    const opusWall = w('seven_day_opus', 'Weekly · Opus', 96) // 真正紧张的那道墙
    const legs = pickUsageLegs(usage([FIVE, WEEK, opusWall]), ['claude-opus-5'])
    expect(legs.map((x) => x.key)).toEqual(['five_hour', 'seven_day', 'seven_day_opus'])
    expect(tightestLeg(legs)?.key).toBe('seven_day_opus') // pill 说的是"你实际会先撞上的"
  })

  it('钉了网关那种带前缀的名字(tencent/claude-opus-4-6)一样认得出"opus"这个族', () => {
    const opusWall = w('seven_day_opus', 'Weekly · Opus', 96)
    const legs = pickUsageLegs(usage([FIVE, WEEK, opusWall]), ['tencent/claude-opus-4-6'])
    expect(legs.map((x) => x.key)).toContain('seven_day_opus')
  })

  it('没有专属固定键的族(Fable)走 model:<展示名> 那条路', () => {
    const fableWall = w('model:Fable', 'Weekly · Fable', 70)
    const legs = pickUsageLegs(usage([FIVE, WEEK, fableWall]), ['claude-fable-5'])
    expect(legs.map((x) => x.key)).toContain('model:Fable')
  })

  it('钉的模型服务端没发对应窗口(套餐没有这一档)⇒ 不纳入,不编一个假窗口', () => {
    const legs = pickUsageLegs(usage([FIVE, WEEK]), ['claude-opus-5'])
    expect(legs.map((x) => x.key)).toEqual(['five_hour', 'seven_day'])
  })

  it('钉的是非 Anthropic 小模型(deepseek/qwen 等网关模型)⇒ 认不出族名,不纳入', () => {
    const legs = pickUsageLegs(usage([FIVE, WEEK, w('seven_day_opus', 'Weekly · Opus', 96)]), ['deepseek-v4-flash'])
    expect(legs.map((x) => x.key)).toEqual(['five_hour', 'seven_day'])
  })

  it('同一个窗口被多个钉住的模型命中也只出现一次(去重)', () => {
    const legs = pickUsageLegs(usage([FIVE, WEEK, w('seven_day_opus', 'Weekly · Opus', 96)]), [
      'claude-opus-5',
      'tencent/claude-opus-4-6-1m'
    ])
    expect(legs.filter((x) => x.key === 'seven_day_opus')).toHaveLength(1)
  })
})

describe('usageLegShortLabel', () => {
  it('两个标准窗口给短名', () => {
    expect(usageLegShortLabel(FIVE)).toBe('5 小时')
    expect(usageLegShortLabel(WEEK)).toBe('7 天')
  })

  it('别的窗口沿用服务端的 label', () => {
    expect(usageLegShortLabel(w('model:Fable', 'Weekly · Fable', 3))).toBe('Weekly · Fable')
  })
})

describe('usageHint', () => {
  it('pill 上没有文字标签,tooltip 得说清谁是谁', () => {
    expect(usageHint([FIVE, WEEK])).toBe('账号用量 —— 5 小时 16% · 7 天 45%')
  })

  it('退化成单格时也是一句完整的话', () => {
    expect(usageHint([FIVE])).toBe('账号用量 —— 5 小时 16%')
  })

  it('tooltip 带一位小数(pill 上只有整数,小数在这儿看)', () => {
    expect(usageHint([w('five_hour', 'Session · 5 小时', 16.4), w('seven_day', 'Weekly · 7 天', 99.1)])).toBe(
      '账号用量 —— 5 小时 16.4% · 7 天 99.1%'
    )
  })
})

describe('usagePillPct —— pill 上的整数', () => {
  it('向下取整:99.1 不能说成 100(服务端的 utilization 就是向上取整的,那正是要躲的)', () => {
    expect(usagePillPct(99.1)).toBe(99)
    expect(usagePillPct(99.9)).toBe(99)
    expect(usagePillPct(0.9)).toBe(0)
    expect(usagePillPct(45)).toBe(45)
  })

  it('夹在 0..100', () => {
    expect(usagePillPct(120)).toBe(100)
    expect(usagePillPct(-3)).toBe(0)
  })
})

describe('usageDetailPct —— tooltip / 下拉的一位小数', () => {
  it('一位小数', () => {
    expect(usageDetailPct(99.1)).toBe('99.1')
    expect(usageDetailPct(0.9)).toBe('0.9')
    expect(usageDetailPct(15.64)).toBe('15.6')
  })

  it('整的不写 .0 —— 退回会话那条路只有整数,写「100.0」是冒充精度', () => {
    expect(usageDetailPct(100)).toBe('100')
    expect(usageDetailPct(19)).toBe('19')
    expect(usageDetailPct(18.96)).toBe('19')
  })

  it('夹在 0..100', () => {
    expect(usageDetailPct(130)).toBe('100')
    expect(usageDetailPct(-1)).toBe('0')
  })
})

describe('formatReset', () => {
  const at = (msFromNow: number): string => new Date(Date.now() + msFromNow).toISOString()

  it('分钟档:5 小时那格要读得出还剩几分钟', () => {
    vi.useFakeTimers()
    try {
      expect(formatReset(at(20 * 60_000), 'minute')).toBe('20 分钟后重置')
      expect(formatReset(at(90 * 60_000), 'minute')).toBe('1 小时 30 分钟后重置')
      expect(formatReset(at(120 * 60_000), 'minute')).toBe('2 小时后重置')
      expect(formatReset(at(30_000), 'minute')).toBe('不到 1 分钟后重置')
    } finally {
      vi.useRealTimers()
    }
  })

  it('小时档:7 天那格给到天/小时就够', () => {
    vi.useFakeTimers()
    try {
      expect(formatReset(at(3 * 3600_000), 'hour')).toBe('3 小时后重置')
      expect(formatReset(at(51 * 3600_000), 'hour')).toBe('2 天 3 小时后重置')
      expect(formatReset(at(48 * 3600_000), 'hour')).toBe('2 天后重置')
      expect(formatReset(at(30 * 60_000), 'hour')).toBe('不到 1 小时后重置')
    } finally {
      vi.useRealTimers()
    }
  })

  it('过点了说「即将重置」,不显示负数', () => {
    expect(formatReset(at(-60_000), 'minute')).toBe('即将重置')
  })

  it('没有时间 / 时间不认识 → 空串(那一行整条不画)', () => {
    expect(formatReset(null, 'hour')).toBe('')
    expect(formatReset('不是时间', 'hour')).toBe('')
  })
})

describe('resetPrecision', () => {
  it('只有 5 小时那格精确到分钟', () => {
    expect(resetPrecision(FIVE)).toBe('minute')
    expect(resetPrecision(WEEK)).toBe('hour')
    expect(resetPrecision(w('model:Fable', 'Weekly · Fable', 3))).toBe('hour')
  })
})

describe('reconcileUsage —— 一次「用不了」不该把 pill 抹掉', () => {
  const good = usage([FIVE, WEEK])
  const bad: AccountUsage = { available: false, subscriptionType: null, windows: [] }

  it('拿到可用数据就直接用,并把连败清零', () => {
    expect(reconcileUsage(null, good, 0)).toEqual({ usage: good, misses: 0 })
    expect(reconcileUsage(good, good, 2)).toEqual({ usage: good, misses: 0 })
  })

  // null = 这次压根没问出来(没有会话 / IPC 失败),它没说任何话 —— 不算一次"说不可用"。
  it('null 保持现状,且不计入连败', () => {
    expect(reconcileUsage(good, null, 1)).toEqual({ usage: good, misses: 1 })
    expect(reconcileUsage(null, null, 0)).toEqual({ usage: null, misses: 0 })
  })

  // ★ 这条就是那个 bug:旧代码 `if (!u) return` 只挡 null,available:false 照单全收,
  //   于是网络抖一下顶栏那颗 pill 就没了。
  it('之前是好的、这次说用不了 —— 保住旧值,pill 不闪', () => {
    const r = reconcileUsage(good, bad, 0)
    expect(r.usage).toBe(good)
    expect(r.misses).toBe(1)
  })

  it('连着到第 3 次才认', () => {
    let state: { usage: AccountUsage | null; misses: number } = { usage: good, misses: 0 }
    state = reconcileUsage(state.usage, bad, state.misses)
    expect(state.usage).toBe(good)
    state = reconcileUsage(state.usage, bad, state.misses)
    expect(state.usage).toBe(good)
    state = reconcileUsage(state.usage, bad, state.misses)
    expect(state.usage).toBe(bad) // 第 3 次:认了
    expect(state.misses).toBe(0) // 归零,别带着旧账
  })

  it('中间好了一次,连败就重新数', () => {
    let state = reconcileUsage(good, bad, 0)
    expect(state.misses).toBe(1)
    state = reconcileUsage(state.usage, good, state.misses)
    expect(state.misses).toBe(0)
    state = reconcileUsage(state.usage, bad, state.misses)
    expect(state.usage).toBe(good) // 又从头数,还在宽限期内
  })

  // ★ API key / Bedrock 用户**永远**是 available:false,pill 本来就该消失 ——
  //   不能因为"保住旧值"把一颗永远不会更新的 pill 挂在那儿。
  it('从来没有过可用数据时,直接如实显示用不了', () => {
    expect(reconcileUsage(null, bad, 0)).toEqual({ usage: bad, misses: 0 })
    expect(reconcileUsage(bad, bad, 0)).toEqual({ usage: bad, misses: 0 })
  })
})

// ★ 2026-08-19 那个「7 天在 69% 和 62% 之间来回跳」的现场,照原样搭出来:
//   一段长驻会话冻在上一个 5 小时块里,每轮和新鲜值 1:1 交替。
//   数字取自应用自己落盘的 47 条 selena:usage(leveldb 000734.log),旧那份每次一模一样。
describe('新鲜度 —— 一份几小时前的旧快照不能盖掉当前值', () => {
  const NOW = Date.parse('2026-08-19T08:10:00Z')
  const snap = (fiveResets: string, five: number, week: number): AccountUsage =>
    usage([
      { key: 'five_hour', label: 'Session · 5 小时', utilization: five, resetsAt: fiveResets },
      { key: 'seven_day', label: 'Weekly · 7 天', utilization: week, resetsAt: '2026-08-22T11:59:59.958486+00:00' }
    ])
  // 当前那格:08:50Z 重置。冻住那份:03:50Z —— 上一个 5 小时块,现场那份还缺 model:Fable。
  const FRESH = snap('2026-08-19T08:49:59.958465+00:00', 27, 70)
  const FROZEN = snap('2026-08-19T03:50:00.000000+00:00', 6, 62)

  it('usageStampMs 用 5 小时那格的 resetsAt 当水位线,没有那格就判不了', () => {
    expect(usageStampMs(FRESH)).toBe(Date.parse('2026-08-19T08:49:59.958Z'))
    expect(usageStampMs(usage([WEEK]))).toBeNull() // 只有 7 天:无法判断
    expect(usageStampMs(null)).toBeNull()
    expect(usageStampMs(usage([{ ...FIVE, resetsAt: '不是时间' }]))).toBeNull()
  })

  it('isUsageStale:重置时刻早就过去了才算过期,刚过点的不算(服务端懒触发)', () => {
    expect(isUsageStale(FROZEN, NOW)).toBe(true)
    expect(isUsageStale(FRESH, NOW)).toBe(false)
    // 过点 3 分钟 —— 合法(懒触发 + probeUsage 那 5 分钟缓存都落在这道线以内)
    expect(isUsageStale(FRESH, Date.parse('2026-08-19T08:53:00Z'))).toBe(false)
    // 过点 11 分钟 —— 超过 USAGE_STALE_SLACK_MS,认它过期
    expect(isUsageStale(FRESH, Date.parse('2026-08-19T09:01:00Z'))).toBe(true)
    expect(isUsageStale(usage([WEEK]), NOW)).toBe(false) // 判不了 = 没意见,不能当"旧"
  })

  it('★ 交替进来的旧快照被丢掉,pill 不再 69↔62 跳', () => {
    let state: { usage: AccountUsage | null; misses: number } = { usage: null, misses: 0 }
    for (let i = 0; i < 4; i++) {
      state = reconcileUsage(state.usage, FRESH, state.misses, NOW)
      expect(state.usage).toBe(FRESH)
      state = reconcileUsage(state.usage, FROZEN, state.misses, NOW)
      expect(state.usage).toBe(FRESH) // ← 旧代码这里会变成 FROZEN
    }
  })

  it('丢掉旧快照不算一次"说不可用" —— 别让它把宽限期耗光', () => {
    const r = reconcileUsage(FRESH, FROZEN, 2, NOW)
    expect(r.misses).toBe(2)
  })

  // 手上什么都没有时也照样丢:pill 空着几十秒(下一轮 45s / probeUsage 新起进程),
  // 好过拿一个几小时前的余量骗人做今天的安排。
  it('prev 是 null 也不收自证过期的快照', () => {
    expect(reconcileUsage(null, FROZEN, 0, NOW)).toEqual({ usage: null, misses: 0 })
  })

  it('不接受比手上这份更旧的快照(挡住还在宽限期内、但确实往回退的)', () => {
    const t = (iso: string, week: number): AccountUsage => snap(iso, 20, week)
    const later = t('2026-08-19T08:50:00.000000+00:00', 70)
    const earlier = t('2026-08-19T08:05:00.000000+00:00', 62) // 只旧 45 分钟,过期闸放它过
    expect(isUsageStale(earlier, NOW)).toBe(false)
    expect(reconcileUsage(later, earlier, 0, NOW).usage).toBe(later)
    // 反过来要收 —— 否则窗口一翻新值就永远进不来
    expect(reconcileUsage(earlier, later, 0, NOW).usage).toBe(later)
  })

  it('同一个块里的微秒抖动不算往回退(实测 08:49:59.63 vs 08:50:00.35)', () => {
    const a = snap('2026-08-19T08:50:00.351747+00:00', 29, 70)
    const b = snap('2026-08-19T08:49:59.632883+00:00', 29, 70)
    expect(reconcileUsage(a, b, 0, NOW).usage).toBe(b) // 差 0.7s,照收
  })

  it('resetsAt 全是 null 的快照照收 —— 判不了新鲜度不等于旧', () => {
    const plain = usage([FIVE, WEEK])
    expect(reconcileUsage(plain, plain, 0, NOW).usage).toBe(plain)
    expect(reconcileUsage(FRESH, plain, 0, NOW).usage).toBe(plain)
  })
})

// ★ 2026-08-21:**同一个症状复发** —— 顶栏 7 天那格在 90% 和 92% 之间跳。
//   上面那道闸(自证过期 + 比水位线)一道都没拦住,因为这回那份旧快照和当前那份**在同一个
//   5 小时块里**:两者的 `resetsAt` 只差 0.2 秒,而水位线的分辨率就是一个块。
//
//   现场(应用自己落盘的 60 条 selena:usage,leveldb 000775.log,追加写 = 时间顺序):
//   · 冻住那份每次一模一样 —— `5h=9% / 7d=90%`,`resetsAt` 是**整秒** `07:00:00.000Z`,
//     而且缺 `model:Fable`。整秒 + 缺模型窗口 = 它是从响应头推出来的,不是 `/usage` 的正文;
//     而整秒是**往上抹**的,于是 07:00:00.000 > 06:59:59.83 —— 它看起来还更新。
//   · 当前那份在同一小时里从 `5h=13% / 7d=91%` 一路爬到 `5h=24% / 7d=92%`,`resetsAt` 带微秒。
//   来源是一段**闲置会话**:会话的用量视图只在它自己发请求时才更新,人不跟那个标签页说话,
//   它就一直答同一个数(所以 get_usage 是纯内存读、不走网络 —— 那也是 readUsage 现在敢
//   "问遍所有会话"的依据)。
//
// 变异验证(要真跑一遍确认变红):把 compareUsageRecency 改成恒返回 0 → 本块 3 条红。
describe('新鲜度 · 同一个块里 —— 靠"同代内利用率只增不减"分辨谁更旧', () => {
  // 现场时间:那个 5 小时块还没到点(07:00Z 重置,当时是 03:34Z),所以两份都不自证过期。
  const NOW = Date.parse('2026-08-21T03:34:00Z')
  /**
   * 一份快照。`at` 是 5 小时那格的 `resetsAt`(当天的时刻),7 天那格在原始数据里**正好晚
   * 5 小时**(06:59:59.829680 / 11:59:59.829698),所以这里由它推出来 —— 只差微秒位,
   * 对"同代 / 单调"这两条判据没有影响。
   */
  const snap = (five: number, week: number, at: string, fable: boolean): AccountUsage =>
    usage([
      { key: 'five_hour', label: 'Session · 5 小时', utilization: five, resetsAt: `2026-08-21T${at}+00:00` },
      {
        key: 'seven_day',
        label: 'Weekly · 7 天',
        utilization: week,
        resetsAt: new Date(Date.parse(`2026-08-21T${at}Z`) + 5 * 3600_000 + 24 * 3600_000).toISOString()
      },
      ...(fable ? [{ key: 'model:Fable', label: 'Weekly · Fable', utilization: 0, resetsAt: null }] : [])
    ])
  // ⚠️ 冻住那份的水位线是**整秒** `07:00:00.000Z` —— 比当前那份的 `06:59:59.8x` **晚** 0.2 秒。
  //    这一步就是旧判据栽进去的地方。
  const FROZEN = snap(9, 90, '07:00:00.000', false)
  /** 那一小时里当前那份的真实序列(节选)。 */
  const LIVE: Array<[number, number, string]> = [
    [13, 91, '06:59:59.829680'],
    [14, 91, '06:59:59.852501'],
    [16, 91, '06:59:59.818593'],
    [17, 91, '06:59:59.966487'],
    [18, 91, '06:59:59.951436'],
    [19, 91, '06:59:59.831309'],
    [20, 92, '06:59:59.796375'],
    [21, 92, '06:59:59.832997'],
    [22, 92, '06:59:59.839389'],
    [24, 92, '07:00:00.242831'], // 这份的水位线比整秒那份还晚 —— 单调性判据不受影响
    [24, 92, '06:59:59.984613']
  ]

  it('★ 冻住那份的水位线更晚、但利用率更低 —— 判它更旧', () => {
    const live = snap(24, 92, '06:59:59.984613', true)
    expect(usageStampMs(FROZEN)).toBeGreaterThan(usageStampMs(live) as number) // 旧判据被骗的地方
    expect(isUsageStale(FROZEN, NOW)).toBe(false) // 过期闸也判不出来(同一个块)
    expect(compareUsageRecency(FROZEN, live)).toBeLessThan(0)
    expect(compareUsageRecency(live, FROZEN)).toBeGreaterThan(0)
    expect(fresherUsage(FROZEN, live)).toBe(live)
    expect(fresherUsage(live, FROZEN)).toBe(live)
  })

  it('★ 把落盘的真实序列放回去重放:7 天那格再也不往回退', () => {
    let state: { usage: AccountUsage | null; misses: number } = { usage: null, misses: 0 }
    let backwards = 0
    const seen: number[] = []
    for (const [five, week, frac] of LIVE) {
      for (const incoming of [snap(five, week, frac, true), FROZEN]) {
        const before = state.usage
        state = reconcileUsage(state.usage, incoming, state.misses, NOW)
        const b = weekOf(before)
        const a = weekOf(state.usage)
        if (b != null && a != null && a < b) backwards++
        seen.push(a as number)
      }
    }
    expect(backwards).toBe(0) // 旧逻辑这里是 11 次(每个 LIVE 一次)
    expect(new Set(seen.filter((x) => x === 90)).size).toBe(0) // 90 一次都没被显示出来
    expect(weekOf(state.usage)).toBe(92)
  })

  it('重置**过**了照收 —— 代次判据必须压过单调性,否则窗口一翻新值永远进不来', () => {
    const before = snap(24, 92, '06:59:59.984613', true) // 06:59:59 那一代
    // 下一代:5 小时那格重置回 0%,`resetsAt` 整整晚 5 小时。利用率掉下去了,但它是新的。
    const after = usage([
      { key: 'five_hour', label: 'Session · 5 小时', utilization: 0, resetsAt: '2026-08-21T11:59:59.984613+00:00' },
      { key: 'seven_day', label: 'Weekly · 7 天', utilization: 92, resetsAt: '2026-08-22T11:59:59.984613+00:00' }
    ])
    expect(compareUsageRecency(after, before)).toBeGreaterThan(0)
    expect(reconcileUsage(before, after, 0, NOW).usage).toBe(after)
  })

  it('两边都有的窗口才比 —— 少一个窗口不能当"更旧"的证据(换套餐也会少窗口)', () => {
    const withFable = snap(20, 92, '06:59:59.796375', true)
    const withoutFable = snap(20, 92, '06:59:59.796375', false)
    expect(compareUsageRecency(withFable, withoutFable)).toBe(0)
    expect(compareUsageRecency(withoutFable, withFable)).toBe(0)
  })

  it('两个窗口指向相反的方向 —— 不判(0),按原样收下', () => {
    const a = snap(20, 92, '06:59:59.796375', false)
    const b = snap(24, 90, '06:59:59.796375', false) // 5h 更高但 7d 更低:说不清
    expect(compareUsageRecency(a, b)).toBe(0)
    expect(reconcileUsage(a, b, 0, NOW).usage).toBe(b)
  })

  it('resetsAt 缺一边的窗口整个跳过 —— 判不出代次就无从知道中间有没有重置过', () => {
    const dated = snap(24, 92, '06:59:59.984613', false)
    const undated = usage([
      { key: 'five_hour', label: 'Session · 5 小时', utilization: 9, resetsAt: null },
      { key: 'seven_day', label: 'Weekly · 7 天', utilization: 90, resetsAt: null }
    ])
    expect(compareUsageRecency(dated, undated)).toBe(0)
    expect(compareUsageRecency(null, dated)).toBe(0)
  })
})

// readUsage 一圈问下来没一份新鲜的时候,挑哪一份交出去(见 main/agent-ipc.ts)。
describe('权威快照(fetchedAt)—— 2026-12-02 重置券现场', () => {
  // 周六 20:00(+08)重置的那一代 7 天;券把它从 100 清回去,resets_at 不变。
  const WEEK_RESET = '2026-12-05T12:00:00.845622+00:00'
  const NOW = Date.parse('2026-12-02T06:10:00Z')
  const week = (u: number): UsageWindow => ({ key: 'seven_day', label: 'Weekly · 7 天', utilization: u, resetsAt: WEEK_RESET })
  const five = (u: number): UsageWindow => ({ key: 'five_hour', label: 'Session · 5 小时', utilization: u, resetsAt: '2026-12-02T10:30:00.845599+00:00' })
  /** CLI 记下的权威那份。 */
  const direct = (wk: number, at = NOW - 30_000): AccountUsage => usage([five(16), week(wk)], { fetchedAt: at })
  /** 闲置会话退回的响应头快照:券前冻住的值、而且**不带 five_hour**(CLI `ppr` 的形状)。 */
  const frozenHeaders = usage([week(91)])

  it('单调性会选错:没有第 0 级时,冻住的 91 比真值 19 "更新"', () => {
    const { fetchedAt: _drop, ...plain } = direct(19)
    expect(compareUsageRecency(frozenHeaders, plain, NOW)).toBeGreaterThan(0)
  })

  it('权威快照压过会话答的那份 —— 哪怕它的数小得多', () => {
    expect(compareUsageRecency(direct(19), frozenHeaders, NOW)).toBeGreaterThan(0)
    expect(compareUsageRecency(frozenHeaders, direct(19), NOW)).toBeLessThan(0)
  })

  it('reconcileUsage:pill 手上是冻住的 91,权威 19 到了 —— 收下', () => {
    expect(weekOf(reconcileUsage(frozenHeaders, direct(19), 0, NOW).usage)).toBe(19)
  })

  it('reconcileUsage:手上是权威 19,冻住的 91 又来了 —— 不收', () => {
    const d = direct(19)
    expect(reconcileUsage(d, frozenHeaders, 0, NOW).usage).toBe(d)
  })

  it('两份都是权威的 —— 只看 fetchedAt,数字掉了也照收(券)', () => {
    const before = direct(100, NOW - 120_000)
    const after = direct(6, NOW - 30_000)
    expect(compareUsageRecency(after, before, NOW)).toBeGreaterThan(0)
    expect(compareUsageRecency(before, after, NOW)).toBeLessThan(0)
    expect(weekOf(reconcileUsage(before, after, 0, NOW).usage)).toBe(6)
  })

  it('权威快照老过信任期 —— 不再压人,退回原来的两级判据', () => {
    const old = direct(19, NOW - USAGE_AUTHORITY_TRUST_MS - 1)
    expect(compareUsageRecency(frozenHeaders, old, NOW)).toBeGreaterThan(0)
  })
})

describe('fresherUsage', () => {
  const at = (iso: string): AccountUsage =>
    usage([{ key: 'five_hour', label: '5h', utilization: 10, resetsAt: iso }])
  const bad: AccountUsage = { available: false, subscriptionType: null, windows: [] }

  it('null 让位', () => {
    const a = at('2026-08-19T08:50:00Z')
    expect(fresherUsage(null, a)).toBe(a)
    expect(fresherUsage(a, null)).toBe(a)
    expect(fresherUsage(null, null)).toBeNull()
  })

  it('能用的优先 —— 一段报"用不了"的会话不该压掉真有数的那段', () => {
    const a = at('2026-08-19T03:50:00Z') // 旧,但能用
    expect(fresherUsage(bad, a)).toBe(a)
    expect(fresherUsage(a, bad)).toBe(a)
  })

  it('都能用时取样更晚的优先;判不出时间的让给判得出的', () => {
    const older = at('2026-08-19T03:50:00Z')
    const newer = at('2026-08-19T08:50:00Z')
    expect(fresherUsage(older, newer)).toBe(newer)
    expect(fresherUsage(newer, older)).toBe(newer)
    const noStamp = usage([WEEK])
    expect(fresherUsage(noStamp, newer)).toBe(newer)
    expect(fresherUsage(newer, noStamp)).toBe(newer)
    expect(fresherUsage(noStamp, noStamp)).toBe(noStamp)
  })
})
