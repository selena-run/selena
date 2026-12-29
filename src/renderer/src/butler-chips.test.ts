import { describe, it, expect } from 'vitest'
import {
  CHIP_POOL,
  CHIP_SLOTS,
  chipPoolWith,
  pluginChipDefs,
  HALF_LIFE_DAYS,
  chipSeedOf,
  decayedWeight,
  labelOf,
  noteUse,
  pickChips,
  slotOf,
  type ChipCtx,
  type ChipDef,
  type ChipUses
} from './butler-chips'

/**
 * 秘书简报那排快捷 chips 的抽样。
 *
 * 这里守的是三条**互相拉扯**的性质,任何一条单独满足都很容易、凑齐才是这次改造的意义:
 *   ① 常点的那颗多数时候在(否则"按频率"是假的);
 *   ② 冷门的仍然有机会露面(否则新加一颗永远出不来 —— 纯排序的锁死);
 *   ③ 同一个种子必出同一排(否则手指底下那排会重排)。
 */

const MAC: ChipCtx = { now: new Date('2026-08-04T10:30:00+08:00'), proposals: 0 }
const ctxAt = (iso: string, over: Partial<ChipCtx> = {}): ChipCtx => ({ ...MAC, now: new Date(iso), ...over })

/** 「放点音乐」现在是自带的 music 插件交来的(有播放脚本时才交)。 */
const MUSIC = { key: 'music/play', label: '放点音乐' }
/** 飞书插件交来的三颗(授权了才交;次序和插件 chips() 一致)。 */
const LARK = [
  { key: 'lark/scan', label: '扫飞书找待办' },
  { key: 'lark/sync-calendar', label: '同步会议' },
  { key: 'lark/awaiting-reply', label: '谁在等我回' }
]
/**
 * 他钉下的格子(1 起)—— 升级时由 main/butler-legacy.ts 从原来写死的那张表迁进他的设置(4.8)。
 * 这里抄一份而不是 import:渲染层的测试不该依赖主进程模块,而且迁移表本来就不许再改。
 */
const PINS = { 'lark/scan': 2, 'music/play': 3, 'lark/sync-calendar': 4 }
/** 他那台机器上的真实池子:音乐 + 飞书都在,三颗钉着。 */
const POOL_FULL = chipPoolWith([...LARK, MUSIC], PINS)
/** 只能放音乐、没装飞书插件的机器。 */
const POOL_MUSIC = chipPoolWith([MUSIC], PINS)

/** 造一个不带时段加分的干净池子 —— 测频率时不希望 bonus 掺进来。 */
const flatPool = (n: number): ChipDef[] =>
  Array.from({ length: n }, (_, i) => ({ id: `c${i}`, label: `chip${i}`, kind: 'ask' as const, payload: 'x' }))

/** 把某颗 chip 点 k 次(每次都在同一时刻 —— 只看权重累加,不掺衰减)。 */
function clicked(id: string, times: number, at = MAC.now.getTime()): ChipUses {
  let uses: ChipUses = {}
  for (let i = 0; i < times; i++) uses = noteUse(uses, id, at)
  return uses
}

describe('时段与种子', () => {
  // 四档的界:12:30(午休)、19:00(下班)、20:00(加班到此为止)。晚上那一小时和深夜分开 ——
  // 加班时「放点音乐」说得通,半夜两点不。
  it('12:30 / 19:00 / 20:00 是三条界,晚上与深夜不是同一档', () => {
    expect(slotOf(new Date('2026-08-04T10:10:00'))).toBe('morning')
    expect(slotOf(new Date('2026-08-04T12:29:00'))).toBe('morning')
    expect(slotOf(new Date('2026-08-04T12:30:00'))).toBe('afternoon')
    expect(slotOf(new Date('2026-08-04T18:59:00'))).toBe('afternoon')
    expect(slotOf(new Date('2026-08-04T19:00:00'))).toBe('evening')
    expect(slotOf(new Date('2026-08-04T19:59:00'))).toBe('evening')
    expect(slotOf(new Date('2026-08-04T20:00:00'))).toBe('night')
    expect(slotOf(new Date('2026-08-04T23:59:00'))).toBe('night')
  })

  it('同一时段内种子恒定,跨过边界/跨天才变', () => {
    const a = chipSeedOf(new Date('2026-08-04T10:00:00'))
    expect(chipSeedOf(new Date('2026-08-04T12:00:00'))).toBe(a) // 同一个上午
    expect(chipSeedOf(new Date('2026-08-04T14:00:00'))).not.toBe(a) // 换时段
    expect(chipSeedOf(new Date('2026-08-05T10:00:00'))).not.toBe(a) // 换天
    // 19:30(加班)和 20:30(深夜)不是同一批。
    expect(chipSeedOf(new Date('2026-08-04T20:30:00'))).not.toBe(chipSeedOf(new Date('2026-08-04T19:30:00')))
  })
})

describe('衰减', () => {
  it('没记账 = 0 权重(全池等概率的那种)', () => {
    expect(decayedWeight(undefined, Date.now())).toBe(0)
  })

  it('一个半衰期之后剩一半', () => {
    const at = Date.parse('2026-07-01T10:00:00Z')
    const later = at + HALF_LIFE_DAYS * 86_400_000
    expect(decayedWeight({ w: 4, at }, at)).toBeCloseTo(4, 6)
    expect(decayedWeight({ w: 4, at }, later)).toBeCloseTo(2, 6)
  })

  it('点一次 = 旧权重衰减到现在再 +1(不是裸计数)', () => {
    const at = Date.parse('2026-07-01T10:00:00Z')
    const now = at + HALF_LIFE_DAYS * 86_400_000
    const uses = noteUse({ c0: { w: 4, at } }, 'c0', now)
    expect(uses.c0.w).toBeCloseTo(3, 6) // 4 → 衰减成 2 → +1
    expect(uses.c0.at).toBe(now)
  })

  it('落盘值坏掉(负数/NaN)当成没点过,不会把分数算成 NaN', () => {
    expect(decayedWeight({ w: -5, at: Date.now() }, Date.now())).toBe(0)
    expect(decayedWeight({ w: Number.NaN, at: Date.now() }, Date.now())).toBe(0)
    expect(decayedWeight({ w: 3, at: Number.NaN }, Date.now())).toBe(0)
  })
})

describe('抽样', () => {
  it('同一个种子 + 同一份记账 ⇒ 同一排(手指底下不会重排)', () => {
    const pool = flatPool(9)
    const uses = clicked('c3', 3)
    const a = pickChips(pool, uses, 'seed-A', MAC).map((c) => c.id)
    const b = pickChips(pool, uses, 'seed-A', MAC).map((c) => c.id)
    expect(b).toEqual(a)
  })

  it('换了种子就会换一批(不是每次都同一排)', () => {
    const pool = flatPool(9)
    const seeds = ['2026-08-04|morning', '2026-08-04|afternoon', '2026-08-04|evening', '2026-08-05|morning']
    const rows = seeds.map((s) => pickChips(pool, {}, s, MAC).map((c) => c.id).join(','))
    expect(new Set(rows).size).toBeGreaterThan(1)
  })

  it('永不超过槽位数,且一排里不重复', () => {
    for (const s of ['a', 'b', 'c', 'd', 'e']) {
      const row = pickChips(flatPool(9), {}, s, MAC)
      expect(row.length).toBeLessThanOrEqual(CHIP_SLOTS)
      expect(new Set(row.map((c) => c.id)).size).toBe(row.length)
    }
  })

  it('池子比槽位少时全都出(不会补空)', () => {
    const row = pickChips(flatPool(2), {}, 'seed', MAC)
    expect(row.map((c) => c.id)).toEqual(expect.arrayContaining(['c0', 'c1']))
    expect(row).toHaveLength(2)
  })

  // ① 常点的那颗多数时候在。判据是**跨很多个种子的出场率**,不是某一个种子 ——
  // 单个种子上被噪声挤掉是这套算法的**正常行为**(那正是②要的),写成"必在"就等于要求锁死。
  it('点得多的那颗出场率明显更高', () => {
    const pool = flatPool(9)
    const uses = clicked('c7', 6)
    let hot = 0
    let cold = 0
    for (let i = 0; i < 300; i++) {
      const row = pickChips(pool, uses, `s${i}`, MAC).map((c) => c.id)
      if (row.includes('c7')) hot++
      if (row.includes('c0')) cold++
    }
    expect(hot).toBeGreaterThan(cold * 1.5)
    expect(hot).toBeGreaterThan(150) // 半数以上的时段里它都在
  })

  // ② 冷门仍有机会 —— 这条是"新加一颗永远出不来"那个坑的回归闸。
  it('从没点过的那颗也会露面(不是被高频永久压死)', () => {
    const pool = flatPool(9)
    // 除了 c0,其余全被点得很热。
    let uses: ChipUses = {}
    for (let i = 1; i < 9; i++) uses = { ...uses, ...clicked(`c${i}`, 8) }
    let seen = 0
    for (let i = 0; i < 300; i++) {
      if (pickChips(pool, uses, `s${i}`, MAC).some((c) => c.id === 'c0')) seen++
    }
    expect(seen).toBeGreaterThan(0)
  })

  // ③ 新加进池子的那颗要**先被看见一次**(NEW_BONUS)。这条是实测撞出来的回归闸:
  // 「放点音乐」上线当晚一次都没露面,而它初始权重 0 —— 光靠 PRIOR 的"不比别人差"不够。
  it('从没点过的新面孔,比"很久以前点过一次"的更容易露面', () => {
    const pool = flatPool(9)
    const monthAgo = MAC.now.getTime() - 30 * 86_400_000
    // c1..c8 都是"一个月前点过一次"(衰减后权重 ≈0.23),c0 从没点过。
    const uses: ChipUses = {}
    for (let i = 1; i < 9; i++) uses[`c${i}`] = { w: 1, at: monthAgo }
    let fresh = 0
    let stale = 0
    for (let i = 0; i < 300; i++) {
      const row = pickChips(pool, uses, `s${i}`, MAC).map((c) => c.id)
      if (row.includes('c0')) fresh++
      if (row.includes('c1')) stale++
    }
    expect(fresh).toBeGreaterThan(stale)
  })

  it('新面孔加成压不过真高频(点过好几次的仍然领先)', () => {
    const pool = flatPool(9)
    const uses = clicked('c8', 5) // 其余 8 颗都是"新面孔"
    let hot = 0
    let fresh = 0
    for (let i = 0; i < 300; i++) {
      const row = pickChips(pool, uses, `s${i}`, MAC).map((c) => c.id)
      if (row.includes('c8')) hot++
      if (row.includes('c0')) fresh++
    }
    expect(hot).toBeGreaterThan(fresh)
  })

  it('增删池子里的一颗,不会把其余每颗的抽签结果整体挪位', () => {
    const pool = flatPool(9)
    const seed = 'stable'
    const before = pickChips(pool, {}, seed, MAC, 8).map((c) => c.id)
    const dropped = flatPool(9).filter((c) => c.id !== before[before.length - 1])
    const after = pickChips(dropped, {}, seed, MAC, 8).map((c) => c.id)
    // 断言的是**共有项的相对次序不变**(噪声按 `seed|id` 独立取,不是一条流水随机数)。
    // 不能断言"两排相等":池子少一颗、槽位没变,原本落榜的那颗会补进来 —— 那是对的。
    expect(after.filter((id) => before.includes(id))).toEqual(before.filter((id) => after.includes(id)))
  })
})

describe('pin 与条件槽', () => {
  it('pin 的那颗一定在,而且落在它指定的位置', () => {
    const pool: ChipDef[] = [...flatPool(8), { id: 'pinned', label: 'P', kind: 'act', pin: 1 }]
    for (let i = 0; i < 60; i++) {
      const row = pickChips(pool, {}, `s${i}`, MAC).map((c) => c.id)
      expect(row).toContain('pinned')
      expect(row[1]).toBe('pinned')
    }
  })

  // 第 2 格是「她替你看着」的手动入口(e2e G6 守的同一条性质):没有候选时是插件的扫描,
  // 有候选时让给核心的「看待裁决 · N」—— 两种情形那一格都不空、也不换别人。
  it('真实池子里:第 2 格恒是扫描 / 待裁决那颗', () => {
    for (let i = 0; i < 60; i++) {
      expect(pickChips(POOL_FULL, {}, `s${i}`, MAC)[1].id).toBe('lark/scan')
      const busy = ctxAt('2026-08-04T10:30:00', { proposals: 2 })
      const row = pickChips(POOL_FULL, {}, `s${i}`, busy).map((c) => c.id)
      expect(row[1]).toBe('scan-inbox')
      // 让出去的那颗这一排不出,也不掉进抽样跑到别的格子里。
      expect(row).not.toContain('lark/scan')
    }
  })

  it('同一格两颗钉:池子里排前的赢,输的那颗不进抽样', () => {
    const a: ChipDef = { id: 'a', label: 'A', kind: 'act', pin: 1 }
    const b: ChipDef = { id: 'b', label: 'B', kind: 'act', pin: 1 }
    for (let i = 0; i < 60; i++) {
      const row = pickChips([...flatPool(8), a, b], {}, `s${i}`, MAC).map((c) => c.id)
      expect(row[1]).toBe('a')
      expect(row).not.toContain('b')
      expect(row).toHaveLength(CHIP_SLOTS)
    }
  })

  // 没装任何插件:扫描入口不存在,待裁决空着时那一格不留洞,照常抽样填满。
  it('没有插件、没有候选时这排照样满', () => {
    for (let i = 0; i < 60; i++) {
      const row = pickChips(CHIP_POOL, {}, `s${i}`, MAC).map((c) => c.id)
      expect(row).toHaveLength(CHIP_SLOTS)
      expect(row).not.toContain('scan-inbox')
    }
  })

  // 用户 2026-08-11 点名的两颗:"这两个功能我比较常用,放在红线这儿吧"。他要的不是"多数
  // 时候在"(抽样只给得起这个),是**每次伸手都在同一个位置** —— 所以断言的是恒在 + 定位。
  it('真实池子:「放点音乐」「同步会议」每个时段都在,而且位置固定', () => {
    for (const iso of ['2026-08-04T03:00:00', '2026-08-04T10:30:00', '2026-08-04T15:00:00', '2026-08-04T19:30:00', '2026-08-04T22:30:00']) {
      const ctx = ctxAt(iso)
      const row = pickChips(POOL_FULL, {}, chipSeedOf(ctx.now), ctx).map((c) => c.id)
      expect(row[1], iso).toBe('lark/scan')
      expect(row[2], iso).toBe('music/play')
      expect(row[3], iso).toBe('lark/sync-calendar')
    }
  })

  it('高频的那颗也挤不掉 pin(pin 不参加抽样,不是"分数很高")', () => {
    let uses: ChipUses = {}
    for (const id of ['today-review', 'recent-work', 'day-wrap', 'note-task']) uses = { ...uses, ...clicked(id, 20) }
    for (let i = 0; i < 60; i++) {
      const row = pickChips(POOL_FULL, uses, `s${i}`, MAC).map((c) => c.id)
      expect(row).toContain('music/play')
      expect(row).toContain('lark/sync-calendar')
    }
  })

  // 放不了音乐的机器上(插件没交那颗 / 插件关了)那颗整个不进池 —— 后面 pin 的「同步会议」不能
  // 因此错位或留个空洞。
  it('放不了音乐时,「同步会议」照旧在最后一槽,这排也不缺颗', () => {
    for (let i = 0; i < 60; i++) {
      const row = pickChips(chipPoolWith(LARK, PINS), {}, `s${i}`, ctxAt('2026-08-04T10:00:00')).map((c) => c.id)
      expect(row).toHaveLength(CHIP_SLOTS)
      expect(row[row.length - 1]).toBe('lark/sync-calendar')
      expect(row).not.toContain('music/play')
    }
  })

  it('「看待裁决 · N」只在有候选时出现', () => {
    const chip = CHIP_POOL.find((c) => c.id === 'scan-inbox')!
    expect(chip.show?.(ctxAt('2026-08-04T10:00:00', { proposals: 0 }))).toBe(false)
    expect(chip.show?.(ctxAt('2026-08-04T10:00:00', { proposals: 3 }))).toBe(true)
    expect(labelOf(chip, ctxAt('2026-08-04T10:00:00', { proposals: 3 }))).toBe('看待裁决 · 3')
  })

})

describe('插件交来的 chip', () => {
  it('一律是 act,不带话;pin 只认用户钉的,插件自己的建议不算', () => {
    // suggestSlot 是插件交来的建议(PluginChipView 上有),这里刻意带上:它不能变成 pin。
    const wants = { key: 'other/x', label: '别的', suggestSlot: 1 }
    const defs = pluginChipDefs([MUSIC, wants], PINS)
    expect(defs.map((d) => [d.id, d.kind, d.payload, d.pin])).toEqual([
      ['music/play', 'act', undefined, 2],
      ['other/x', 'act', undefined, undefined]
    ])
    // 没钉过(新装)= 谁都不钉。
    expect(pluginChipDefs([MUSIC, wants]).map((d) => d.pin)).toEqual([undefined, undefined])
  })

  it('钉位格号越界 / 不是整数就当没钉(落盘值 UNTRUSTED)', () => {
    for (const bad of [0, CHIP_SLOTS + 1, 2.5, -1, NaN]) {
      expect(pluginChipDefs([MUSIC], { 'music/play': bad })[0].pin, String(bad)).toBeUndefined()
    }
    expect(pluginChipDefs([MUSIC], { 'music/play': CHIP_SLOTS })[0].pin).toBe(CHIP_SLOTS - 1)
  })

  it('撞了内置 id / 重复的 key 不收(记账按 id 索引,撞了就串账)', () => {
    const defs = pluginChipDefs([{ key: 'scan-inbox', label: '冒名' }, MUSIC, MUSIC])
    expect(defs.map((d) => d.id)).toEqual(['music/play'])
  })

  it('没被钉住的插件 chip 和内置的一起抽样,不挤掉 pin 的那几颗', () => {
    const pool = chipPoolWith([...LARK, MUSIC, { key: 'other/x', label: '别的' }], PINS)
    let seen = 0
    for (let i = 0; i < 200; i++) {
      const row = pickChips(pool, {}, `s${i}`, MAC).map((c) => c.id)
      expect(row.slice(1)).toEqual(['lark/scan', 'music/play', 'lark/sync-calendar'])
      if (row.includes('other/x')) seen++
    }
    // 只剩一个抽样位、池子里好几颗候选:出现过,但不是每次。
    expect(seen).toBeGreaterThan(0)
    expect(seen).toBeLessThan(200)
  })

  // 改过 id 的那几颗借旧 id 的记账 —— 挪到 main 读旧 sidecar 时接(butler-legacy.ts,butler.test.ts 守)。
})

// 用户的原话是"没有看到放点音乐" —— 那颗刚做好的功能在界面上根本没出现(概率上正常:3 个
// 抽样槽 / 8 颗候选)。这组守的就是"新加的东西一定被看见一次",它必须是**确定性**的:任何
// 提高分数的做法都只是提高概率,而"被看见"是它拿到第一次点击的前提。
describe('新面孔的保底位(debut)', () => {
  const withSince = (n: number, since: string): ChipDef[] =>
    flatPool(n).map((c, i) => (i === n - 1 ? { ...c, since } : c))
  const TODAY = '2026-08-04'

  it('刚进池子的那颗每个种子都在,而且在最后一槽', () => {
    const pool = withSince(9, TODAY)
    for (let i = 0; i < 80; i++) {
      const row = pickChips(pool, {}, `s${i}`, MAC).map((c) => c.id)
      expect(row).toContain('c8')
      expect(row[row.length - 1]).toBe('c8')
    }
  })

  it('点过一次就退出保底位(此后靠频率和运气,和别人一样)', () => {
    const pool = withSince(9, TODAY)
    const uses = clicked('c8', 1)
    let seen = 0
    for (let i = 0; i < 80; i++) {
      if (pickChips(pool, uses, `s${i}`, MAC).some((c) => c.id === 'c8')) seen++
    }
    expect(seen).toBeLessThan(80) // 不再是"每次都在"
  })

  it('过了保底期(7 天)就不再占位 —— 一颗你从不点的东西不该永久占着一个槽', () => {
    const pool = withSince(9, '2026-07-20') // 15 天前
    let seen = 0
    for (let i = 0; i < 80; i++) {
      if (pickChips(pool, {}, `s${i}`, MAC).some((c) => c.id === 'c8')) seen++
    }
    expect(seen).toBeLessThan(80)
  })

  it('同一天进来好几颗时只放一颗(不然这排就成了公告板),按池子顺序排队', () => {
    const pool = flatPool(9).map((c, i) => (i >= 6 ? { ...c, since: TODAY } : c))
    const row = pickChips(pool, {}, 'seed', MAC).map((c) => c.id)
    const newcomers = row.filter((id) => ['c6', 'c7', 'c8'].includes(id))
    // 保底位只给 c6(池子里最靠前的那颗);c7/c8 仍可能靠抽样进来,但不会都被保底。
    expect(row[row.length - 1]).toBe('c6')
    expect(newcomers.length).toBeLessThanOrEqual(3)
  })

  it('保底位不会让同一颗出现两次', () => {
    const pool = withSince(9, TODAY)
    for (let i = 0; i < 40; i++) {
      const row = pickChips(pool, {}, `s${i}`, MAC).map((c) => c.id)
      expect(new Set(row).size).toBe(row.length)
      expect(row.length).toBeLessThanOrEqual(CHIP_SLOTS)
    }
  })

  it('真实池子:「放点音乐」每个时段都在(pin 的)', () => {
    for (const iso of ['2026-08-04T03:00:00', '2026-08-04T10:30:00', '2026-08-04T15:00:00', '2026-08-04T19:30:00', '2026-08-04T22:30:00']) {
      const ctx = ctxAt(iso)
      const row = pickChips(POOL_MUSIC, {}, chipSeedOf(ctx.now), ctx).map((c) => c.id)
      expect(row, iso).toContain('music/play')
    }
  })

  it('pin 的那颗仍然在(保底位不许把扫描入口挤掉)', () => {
    for (let i = 0; i < 60; i++) {
      const row = pickChips(chipPoolWith(LARK, PINS), {}, `s${i}`, MAC).map((c) => c.id)
      expect(row[1]).toBe('lark/scan')
      expect(row).toHaveLength(CHIP_SLOTS)
    }
  })
})

describe('时段加分', () => {
  /** 某个时刻、某颗 chip 在 N 个种子里的出场次数(用来比"应景"到底有没有效)。 */
  const hits = (id: string, iso: string): number => {
    let n = 0
    for (let i = 0; i < 200; i++) {
      // 用他那台机器的池子:pin 三格、只剩一个抽样位,保底位不生效 —— 否则 8-04 进池的「今天干了啥」
      // 在保底位上每次都在,加分比不出来(pin 少的机器上就是这样,那是保底位的本意)。
      if (pickChips(POOL_FULL, {}, `s${i}`, ctxAt(iso)).some((c) => c.id === id)) n++
    }
    return n
  }

  it('「梳理今天」上午比深夜更常出', () => {
    expect(hits('today-review', '2026-08-04T10:00:00')).toBeGreaterThan(hits('today-review', '2026-08-04T02:00:00'))
  })

  it('「今天干了啥」晚上比上午更常出', () => {
    expect(hits('day-wrap', '2026-08-04T19:30:00')).toBeGreaterThan(hits('day-wrap', '2026-08-04T10:00:00'))
  })

  it('加分只是偏好不是硬开关 —— 不应景的时刻照样有机会', () => {
    expect(hits('day-wrap', '2026-08-04T10:00:00')).toBeGreaterThan(0)
  })
})

describe('池子本身的收录判据', () => {
  it('id 不重复(记账按 id 索引,撞了就串账)', () => {
    expect(new Set(CHIP_POOL.map((c) => c.id)).size).toBe(CHIP_POOL.length)
  })

  // 两头都量:插件全在时要明显大于槽位;一个插件都没有时,不钉的内置颗也得比槽位多两颗以上。
  it('池子明显大于槽位 —— 否则"随机"只是每次少一颗', () => {
    expect(POOL_FULL.length).toBeGreaterThanOrEqual(CHIP_SLOTS * 2)
    expect(CHIP_POOL.filter((c) => typeof c.pin !== 'number').length).toBeGreaterThanOrEqual(CHIP_SLOTS + 2)
  })

  it('ask / fill 必须带话,act 不带(点了要当场有下文)', () => {
    for (const c of CHIP_POOL) {
      if (c.kind === 'act') expect(c.payload).toBeUndefined()
      else expect(c.payload && c.payload.length > 0).toBe(true)
    }
  })

  it('文案 ≤ 6 个字(一行放得下 4 颗)', () => {
    for (const c of CHIP_POOL) {
      if (typeof c.label === 'string') expect(c.label.length).toBeLessThanOrEqual(6)
    }
  })

  // 内置的只钉第 2 格(结构性的入口,见 ChipDef.pin);插件 chip 的钉位归用户,上限不由这里管。
  // 共用第 2 格的是「看待裁决」和用户钉在那儿的插件 chip:内置那颗必须带 show,没候选时让出来。
  it('内置只钉第 2 格,而且那颗带 show(没候选时让给用户钉在同格的插件 chip)', () => {
    expect(CHIP_POOL.filter((c) => typeof c.pin === 'number').map((c) => [c.id, c.pin])).toEqual([['scan-inbox', 1]])
    expect(CHIP_POOL.find((c) => c.id === 'scan-inbox')?.show).toBeTypeOf('function')
  })

  it('用户钉在第 2 格的插件 chip:有候选时让给「看待裁决」,没候选时它在', () => {
    const none = pickChips(POOL_FULL, {}, 's', ctxAt('2026-08-04T10:00:00', { proposals: 0 })).map((c) => c.id)
    const some = pickChips(POOL_FULL, {}, 's', ctxAt('2026-08-04T10:00:00', { proposals: 2 })).map((c) => c.id)
    expect(none[1]).toBe('lark/scan')
    expect(some[1]).toBe('scan-inbox')
    expect(some).not.toContain('lark/scan')
  })
})
