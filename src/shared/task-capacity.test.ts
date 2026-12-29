import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setWorkcal } from './workcal'
import type { OrgTask } from './tasks'
import {
  RANK_STEP,
  allocate,
  blockedMinutes,
  compareInDay,
  dayLoads,
  fmtEffort,
  parseEffort,
  rankBetween,
  rankPatches,
  restOfWeek,
  restOfWeekInfo,
  spanEndDay,
  spanSegmentOn,
  splitEven,
  workdaysFrom,
  type Placed
} from './task-capacity'

const H = 60
const iso = (y: number, mo: number, d: number, h = 0, mi = 0): string => new Date(y, mo - 1, d, h, mi).toISOString()
const MON = new Date(2026, 10, 9).getTime() // 2026-11-09 周一
/** 一段 8 小时(09:00–17:00),等价于原来的「每天容量 480」。 */
const S480 = [{ start: 540, end: 1020 }]

function task(id: string, p: Partial<OrgTask> = {}): OrgTask {
  return { id, title: id, state: 'TODO', tags: [], recurrence: null, createdAt: iso(2026, 11, 1), source: { kind: 'manual' }, ...p } as OrgTask
}

describe('fmtEffort / parseEffort', () => {
  it('写成 m / h / hMMm,不写钟点式', () => {
    expect(fmtEffort(15)).toBe('15m')
    expect(fmtEffort(60)).toBe('1h')
    expect(fmtEffort(150)).toBe('2h30m')
    expect(fmtEffort(65)).toBe('1h05m')
    expect(fmtEffort(-60)).toBe('1h')
  })
  it('认 h / m / 小数 / 钟点式 / 裸数(分钟)', () => {
    expect(parseEffort('2h')).toBe(120)
    expect(parseEffort('1.5h')).toBe(90)
    expect(parseEffort('30m')).toBe(30)
    expect(parseEffort('1:30')).toBe(90)
    expect(parseEffort('2h30m')).toBe(150)
    expect(parseEffort('2h30')).toBe(150)
    expect(parseEffort('45')).toBe(45)
  })
  it('读不懂给 null,不兜底成 0', () => {
    expect(parseEffort('3x')).toBeNull()
    expect(parseEffort('')).toBeNull()
    expect(parseEffort('0m')).toBeNull()
    expect(parseEffort('1:75')).toBeNull()
  })
})

describe('工作日', () => {
  it('未来两周 = 从今天起 10 个工作日,跳过周末', () => {
    const d = workdaysFrom(MON, 10)
    expect(d).toHaveLength(10)
    expect(new Date(d[5] as number).getDate()).toBe(16) // 下周一
    expect(d.every((x) => ![0, 6].includes(new Date(x).getDay()))).toBe(true)
  })
  it('本周 = 今天到周五;周末打开给下一周', () => {
    expect(restOfWeek(new Date(2026, 10, 11).getTime())).toHaveLength(3) // 周三 → 三五
    const sat = restOfWeek(new Date(2026, 10, 14).getTime())
    expect(sat).toHaveLength(5)
    expect(new Date(sat[0] as number).getDate()).toBe(16)
  })
})

describe('blockedMinutes —— 会议区间先合并再求和', () => {
  it('重叠的两场只算一次;没 scheduledEnd 的、只有日期的不算', () => {
    const ts = [
      task('a', { scheduled: iso(2026, 11, 9, 10), scheduledEnd: iso(2026, 11, 9, 11) }),
      task('b', { scheduled: iso(2026, 11, 9, 10, 30), scheduledEnd: iso(2026, 11, 9, 11, 30) }),
      task('c', { scheduled: iso(2026, 11, 9, 14), scheduledEnd: iso(2026, 11, 9, 14, 30) }),
      task('d', { scheduled: iso(2026, 11, 9, 16) }),
      task('e', { scheduled: iso(2026, 11, 9), effortMin: 120 })
    ]
    expect(blockedMinutes(ts, MON)).toBe(90 + 30)
  })
  it('跨午夜的只算当天那一段;include 过滤生效', () => {
    const ts = [task('a', { scheduled: iso(2026, 11, 9, 23), scheduledEnd: iso(2026, 11, 10, 1) })]
    expect(blockedMinutes(ts, MON)).toBe(60)
    expect(blockedMinutes(ts, MON, () => false)).toBe(0)
  })
})

describe('allocate —— 比稿页自检那几步的期望值', () => {
  // 比稿页:CAP 8h,会议 [2.5, 3.5, 1, 4.5, 1.5]h,周四留出 1h → 可排 [5.5, 4.5, 7, 2.5, 6.5]h
  const free = [5.5, 4.5, 7, 2.5, 6.5].map((h) => h * H)
  const P = (id: string, day: number, eff: number, rank: number, span = 1): Placed => ({ id, day, span, effortMin: eff * H, rank })
  const draft = [
    P('1', 0, 3, 0), P('8', 0, 2, 1), P('7', 0, 0.25, 2),
    P('6', 1, 1.5, 0), P('2', 1, 1, 1), P('11', 1, 1, 2),
    P('5', 2, 4, 0), P('3', 2, 2, 1),
    P('4', 3, 5, 0, 2),
    P('10', 4, 1, 0), P('9', 4, 3, 1)
  ]
  it('草案:剩 15m / 1h / 1h / 0 / 0;C 区方案周四 2h30m、周五 2h30m', () => {
    const { share, left } = allocate(draft, free)
    expect(left).toEqual([15, 60, 60, 0, 0])
    expect([...(share.get('4') as Map<number, number>)]).toEqual([[3, 150], [4, 150]])
  })
  // 均分:跨天那件每天照旧 2h30m,不会被挤到别的天;超出落在被塞满的周四 —— 谁塞的谁那天红。
  it('把「on-call 交接」拖到周四 → 跨天那件仍每天 2h30m,超出落在周四', () => {
    const moved = draft.map((t) => (t.id === '11' ? { ...t, day: 3, rank: 1 } : t))
    const { share, left } = allocate(moved, free)
    expect([...(share.get('4') as Map<number, number>)]).toEqual([[3, 150], [4, 150]])
    expect(left[3]).toBe(-60)
    expect(left[4]).toBe(0)
  })
  it('前一天已经满了,跨天那件在那天照样分到 1/N(不会是 0)', () => {
    const { share, left } = allocate([P('full', 0, 8, 0), P('s', 0, 4, 1, 2)], [480, 480])
    expect([...(share.get('s') as Map<number, number>)]).toEqual([[0, 120], [1, 120]])
    expect(left).toEqual([-120, 360])
  })
  it('rank 不影响跨天的分摊量', () => {
    const a = allocate([P('s', 0, 4, 0, 2), P('w', 0, 6, 1)], [480, 480])
    const b = allocate([P('s', 0, 4, 1, 2), P('w', 0, 6, 0)], [480, 480])
    expect(a.share.get('s')).toEqual(b.share.get('s'))
    expect(a.left).toEqual(b.left)
  })
  it('跨出期间的那几段不算进本期,期间里的每天仍是 1/N', () => {
    const { share, left } = allocate([P('x', 3, 10, 0, 4)], [480, 480, 480, 120, 60])
    expect([...(share.get('x') as Map<number, number>)]).toEqual([[3, 150], [4, 150]])
    expect(left).toEqual([480, 480, 480, -30, -90])
  })
})

describe('splitEven', () => {
  it('整除 / 除不尽多出的分钟给前几天 / 加起来恰好等于总数', () => {
    expect(splitEven(600, 2)).toEqual([300, 300])
    expect(splitEven(100, 3)).toEqual([34, 33, 33])
    expect(splitEven(5, 3)).toEqual([2, 2, 1])
    for (const [e, n] of [[1, 4], [479, 7], [1000, 3]] as const) expect(splitEven(e, n).reduce((x, y) => x + y, 0)).toBe(e)
  })
  it('span ≤ 1 / 0 分钟', () => {
    expect(splitEven(90, 1)).toEqual([90])
    expect(splitEven(90, 0)).toEqual([90])
    expect(splitEven(0, 3)).toEqual([0, 0, 0])
  })
})

describe('rank', () => {
  it('rankBetween:两端 / 中点 / 间隙耗尽', () => {
    expect(rankBetween(undefined, undefined)).toBe(0)
    expect(rankBetween(undefined, 10)).toBe(10 - RANK_STEP)
    expect(rankBetween(10, undefined)).toBe(10 + RANK_STEP)
    expect(rankBetween(1, 2)).toBe(1.5)
    expect(rankBetween(1, 1 + 1e-7)).toBeNull()
  })
  it('邻居都有 rank 时只写被拖的那一条', () => {
    const day = [{ id: 'a', rank: 1 }, { id: 'b', rank: 2 }, { id: 'c', rank: 3 }]
    const p = rankPatches(day, 'c', 1)
    expect([...p]).toEqual([['c', 1.5]])
  })
  it('拖进来的新成员(不在列表里)同样只写它', () => {
    const p = rankPatches([{ id: 'a', rank: 1 }, { id: 'b', rank: 2 }], 'z', 0)
    expect([...p]).toEqual([['z', 1 - RANK_STEP]])
  })
  it('邻居里有没 rank 的 → 整天编号(否则插进去的会跑到它们前面)', () => {
    const p = rankPatches([{ id: 'a' }, { id: 'b' }], 'z', 1)
    expect(p.get('a')).toBe(RANK_STEP)
    expect(p.get('z')).toBe(2 * RANK_STEP)
    expect(p.get('b')).toBe(3 * RANK_STEP)
  })
  it('间隙耗尽 → 整天重编号,已经对的那条不写', () => {
    const p = rankPatches([{ id: 'a', rank: RANK_STEP }, { id: 'b', rank: RANK_STEP + 1e-7 }], 'z', 1)
    expect(p.has('a')).toBe(false)
    expect(p.get('z')).toBe(2 * RANK_STEP)
    expect(p.get('b')).toBe(3 * RANK_STEP)
  })
  it('compareInDay:有 rank 的在前;没 rank 的按 优先级 → 创建时间', () => {
    const a = task('a', { rank: 5 })
    const b = task('b', { priority: 'A' })
    const c = task('c', { rank: 1 })
    const d = task('d', { createdAt: iso(2026, 10, 1) })
    expect([a, b, c, d].sort(compareInDay).map((t) => t.id)).toEqual(['c', 'a', 'b', 'd'])
  })
})

describe('跨天的段 / dayLoads', () => {
  it('周四起跨 3 天 = 周四、周五、下周一', () => {
    const t = task('x', { scheduled: iso(2026, 11, 12), spanDays: 3 })
    expect(spanSegmentOn(t, new Date(2026, 10, 12).getTime())).toBe(0)
    expect(spanSegmentOn(t, new Date(2026, 10, 13).getTime())).toBe(1)
    expect(spanSegmentOn(t, new Date(2026, 10, 14).getTime())).toBe(-1)
    expect(spanSegmentOn(t, new Date(2026, 10, 16).getTime())).toBe(2)
  })
  it('容量账 = 容量 − 会议 − 留出 − 已排', () => {
    const days = workdaysFrom(MON, 2)
    const meet = task('m', { scheduled: iso(2026, 11, 9, 10), scheduledEnd: iso(2026, 11, 9, 12) })
    const w1 = task('w1', { scheduled: iso(2026, 11, 9), effortMin: 120 })
    const w2 = task('w2', { scheduled: iso(2026, 11, 10), effortMin: 60 })
    const { loads } = dayLoads({ days, tasks: [w1, w2], blocks: [meet], spans: S480, reserve: new Map([[days[1] as number, 60]]) })
    expect(loads.map((l) => [l.blockMin, l.reserveMin, l.workMin, l.freeMin])).toEqual([
      [120, 0, 120, 240],
      [0, 60, 60, 360]
    ])
  })

  // 2026-11-09 用户截图:周二三条带钟点的(10:00 / 10:30 / 11:20)设了 15m / 1h / 4h,列头仍是
  // 「活 0m · 剩 7h10m」—— 这里第一句只认只有日期的,带钟点的整条被跳过。
  it('带钟点、没结束时刻的待办:预估按单天计进它那天的「活」', () => {
    const days = workdaysFrom(MON, 2)
    const tue = (h: number, mi = 0): string => iso(2026, 11, 10, h, mi)
    const meet = task('m', { scheduled: tue(14), scheduledEnd: tue(14, 50) })
    const a = task('a', { scheduled: tue(10), effortMin: 15 })
    const b = task('b', { scheduled: tue(10, 30), effortMin: 60 })
    // §7(2026-11-11)之后带钟点的也能跨天:240 跨 3 天 → 周二分到 80,后两段在期间外。
    const c = task('c', { scheduled: tue(11, 20), effortMin: 240, spanDays: 3 })
    const { loads, share } = dayLoads({ days, tasks: [a, b, c], blocks: [meet], spans: S480 })
    expect(loads[1]).toMatchObject({ blockMin: 50, workMin: 155, freeMin: 480 - 50 - 155 })
    expect(loads[0]).toMatchObject({ workMin: 0 })
    expect(share.get('c')).toEqual(new Map([[1, 80]]))
  })

  it('期间之前起头的跨天事:期间里的那几段按段号取均分的那一份', () => {
    // 上周五(11-06)起跨 3 天、101m → 周五 34 / 周一 34 / 周二 33;本期从周一看起。
    // 选 101 是为了让「按段号取」和旧的「Math.round(总数/N) 每段一样」分得开(那样会是 34 / 34)。
    const days = workdaysFrom(MON, 2)
    const t = task('s', { scheduled: iso(2026, 11, 6), effortMin: 101, spanDays: 3 })
    const { loads } = dayLoads({ days, tasks: [t], blocks: [], spans: S480 })
    expect(loads.map((l) => l.workMin)).toEqual([34, 33])
  })

  it('有结束时刻的(会议形状)即使带了预估也只按时段算一次,不重复计进「活」', () => {
    const days = workdaysFrom(MON, 1)
    const meet = task('m', { scheduled: iso(2026, 11, 9, 10), scheduledEnd: iso(2026, 11, 9, 11), effortMin: 120 })
    const { loads } = dayLoads({ days, tasks: [meet], blocks: [meet], spans: S480 })
    expect(loads[0]).toMatchObject({ blockMin: 60, workMin: 0, freeMin: 420 })
  })
})

// ── 法定节假日 / 调休(shared/workcal.ts)接进来之后 ────────────────────────────
describe('工作日算术 × 法定节假日', () => {
  const D = (s: string): number => new Date(`${s}T00:00:00`).getTime()
  const Y = (ms: number): string => {
    const d = new Date(ms)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  // 2026 国庆:10-01(四)~10-07(三)放假,09-20(日)、10-10(六)补班。手写一份最小表 —— 这里钉的是算术,
  // 不是数据(数据由 workcal.test.ts 用真文件钉)。
  const y2026 = {
    year: 2026,
    papers: [],
    days: [
      { name: '国庆节', date: '2026-09-20', isOffDay: false },
      ...['01', '02', '03', '04', '05', '06', '07'].map((x) => ({ name: '国庆节', date: `2026-10-${x}`, isOffDay: true })),
      { name: '国庆节', date: '2026-10-10', isOffDay: false }
    ]
  }
  beforeEach(() => setWorkcal({ years: [y2026], overrides: {}, changes: [] }))
  afterEach(() => setWorkcal({ years: [], overrides: {}, changes: [] }))

  it('workdaysFrom 跳过放假、算上补班', () => {
    expect(workdaysFrom(D('2026-09-29'), 5).map(Y)).toEqual(['2026-09-29', '2026-09-30', '2026-10-08', '2026-10-09', '2026-10-10'])
    expect(workdaysFrom(D('2026-09-19'), 2).map(Y)).toEqual(['2026-09-20', '2026-09-21'])
  })

  it('跨天的事跳过假期:09-30 起跨 3 天 = 09-30、10-08、10-09', () => {
    expect(Y(spanEndDay(D('2026-09-30'), 3))).toBe('2026-10-09')
    const t = { scheduled: new Date(D('2026-09-30')).toISOString(), spanDays: 3 }
    expect(spanSegmentOn(t, D('2026-10-08'))).toBe(1)
    expect(spanSegmentOn(t, D('2026-10-01'))).toBe(-1)
  })

  it('「本周」:剩下的全放假就给下一周(含补班的周六)', () => {
    expect(restOfWeekInfo(D('2026-10-01'))).toEqual({ days: ['2026-10-08', '2026-10-09', '2026-10-10'].map(D), next: true })
    expect(restOfWeekInfo(D('2026-09-29'))).toEqual({ days: ['2026-09-29', '2026-09-30'].map(D), next: false })
    // 补班的周日那天打开:当天就是本周的最后一个工作日
    expect(restOfWeekInfo(D('2026-09-20'))).toEqual({ days: [D('2026-09-20')], next: false })
  })

  it('人手标的年假同样被跳过', () => {
    setWorkcal({ years: [y2026], overrides: { '2026-11-23': { off: true, name: '年假' } }, changes: [] })
    expect(workdaysFrom(D('2026-11-23'), 2).map(Y)).toEqual(['2026-11-24', '2026-11-25'])
  })
})
