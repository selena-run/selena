import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// ─────────────────────────────────────────────────────────────────────────────
// 时间线 → 段:桥接 / 断开 / 平滑 / 门槛 / 本地时间换算 / 坏行容忍。
// ─────────────────────────────────────────────────────────────────────────────
//
// 时间一律用 `new Date(y, mo, d, h, mi)` 构造**本地**时间再取 ISO,不写死 UTC 串 —— 换算钉的就是
// "本地 m ↔ ISO" 这一对,写死 UTC 的话在别的时区跑就是另一个测试了。

const userData = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => userData.dir },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  powerMonitor: { getSystemIdleTime: () => 0, getSystemIdleState: () => 'active' }
}))

import {
  AWAY_MIN_MINUTES,
  BRIDGE_MAX_MINUTES,
  MIN_SEGMENT_MINUTES,
  coerceMinuteLine,
  contextKey,
  contextOf,
  minuteMs,
  readDay,
  segmentDay
} from './activity-timeline'
import { minuteKey, type MinuteLine } from './activity-sampler'
import type { ClockEntry } from '../shared/tasks'

const at = (h: number, mi: number, s = 0): number => new Date(2026, 9, 27, h, mi, s).getTime()
const iso = (h: number, mi: number, s = 0): string => new Date(at(h, mi, s)).toISOString()
const p2 = (n: number): string => String(n).padStart(2, '0')
const m = (h: number, mi: number): string => `2026-10-27T${p2(h)}:${p2(mi)}`
/** 本地 h:from .. h:to(含)的每一分钟,都是同一个 Sample。分钟可以跨小时(按总分钟数算)。 */
function run(fromMin: number, toMin: number, s: Record<string, unknown>): MinuteLine[] {
  const out: MinuteLine[] = []
  for (let x = fromMin; x <= toMin; x++) out.push({ m: m(Math.floor(x / 60), x % 60), ...s } as MinuteLine)
  return out
}
const T = (h: number, mi: number): number => h * 60 + mi
const A = { k: 'selena', p: 'pA' }
const C = { k: 'selena', p: 'pC' }
const B = (title?: string): Record<string, unknown> => ({ k: 'browser', app: 'Chrome', host: 'github.com', ...(title ? { title } : {}) })
const LATE = at(23, 0)
const clock = (start: number, end: number | null): ClockEntry => ({
  id: `c${start}`,
  taskId: 'x',
  start: new Date(start).toISOString(),
  end: end === null ? null : new Date(end).toISOString()
})
const seg = (lines: MinuteLine[], clocks: ClockEntry[] = [], ignored: Array<{ start: string; end: string }> = [], now = LATE) =>
  segmentDay(lines, clocks, ignored, now)

describe('应用的窗口标题', () => {
  it('同一个 App 换了窗口仍是一段,标题按出现时长排进 titles', () => {
    const app = (title: string) => ({ k: 'app', app: 'iTerm2', bid: 'com.googlecode.iterm2', title })
    const out = seg([...run(T(9, 0), T(9, 4), app('短的')), ...run(T(9, 5), T(9, 20), app('长的'))])
    expect(out).toHaveLength(1)
    expect(out[0].titles).toEqual(['长的', '短的'])
  })
})

describe('本地时间 ↔ 毫秒', () => {
  it('m 按本地时间理解,和采样器的 minuteKey 互为反函数', () => {
    expect(minuteMs('2026-10-27T09:05')).toBe(at(9, 5))
    expect(minuteKey(at(9, 5))).toBe('2026-10-27T09:05')
    // 一天里任意一分钟往返一遍都不变
    for (let x = 0; x < 1440; x += 37) expect(minuteMs(minuteKey(at(0, x)))).toBe(at(0, x))
  })
  it('不存在的本地分钟(13 月 / 24 点 / 61 分 / 格式不对)⇒ null,而不是被 Date 悄悄进位', () => {
    for (const bad of ['2026-13-01T00:00', '2026-10-27T24:00', '2026-10-27T10:61', '2026-02-30T10:00', '2026-10-27 10:00', '2026-10-27T10:00:00']) {
      expect(minuteMs(bad)).toBeNull()
    }
  })
  it('段的 start/end 是本地分钟换出来的 ISO,id 是开始那一分钟的本地 key', () => {
    const [s] = seg(run(T(10, 0), T(10, 9), A))
    expect(s).toMatchObject({ id: '2026-10-27T10:00', start: iso(10, 0), end: iso(10, 10), minutes: 10 })
  })
})

describe('contextOf / contextKey', () => {
  it('离开 / 钟 / unknown 不可归属', () => {
    expect(contextOf({ m: m(1, 0), k: 'away' })).toBeNull()
    expect(contextOf({ m: m(1, 0), k: 'unknown' })).toBeNull()
    expect(contextOf({ m: m(1, 0), k: 'clock', task: 't', origin: 'manual' })).toBeNull()
  })
  it('各种上下文的形状;host 空串不带', () => {
    expect(contextOf({ m: m(1, 0), k: 'selena', p: 'p1' })).toEqual({ kind: 'selena', projectId: 'p1' })
    expect(contextOf({ m: m(1, 0), k: 'browser', app: 'Chrome', host: 'a.com', title: 'x' })).toEqual({ kind: 'browser', app: 'Chrome', host: 'a.com' })
    expect(contextOf({ m: m(1, 0), k: 'browser', app: 'Firefox', host: '' })).toEqual({ kind: 'browser', app: 'Firefox' })
    expect(contextOf({ m: m(1, 0), k: 'im', label: '某某 IM' })).toEqual({ kind: 'im', label: '某某 IM' })
    expect(contextOf({ m: m(1, 0), k: 'im' })).toEqual({ kind: 'im' })
    expect(contextOf({ m: m(1, 0), k: 'vc', topic: '临时会' })).toEqual({ kind: 'vc', topic: '临时会' })
    expect(contextOf({ m: m(1, 0), k: 'vc' })).toEqual({ kind: 'vc' })
    expect(contextOf({ m: m(1, 0), k: 'app', app: 'Xcode', bid: 'com.apple.dt.Xcode' })).toEqual({ kind: 'app', app: 'Xcode', bundleId: 'com.apple.dt.Xcode' })
  })
  it('相等键:浏览器按 host(不分浏览器),没 host 退回浏览器本身;App 优先 bundle id', () => {
    expect(contextKey({ kind: 'selena', projectId: 'p1' })).toBe('selena:p1')
    expect(contextKey({ kind: 'browser', app: 'Chrome', host: 'a.com' })).toBe(contextKey({ kind: 'browser', app: 'Safari', host: 'a.com' }))
    expect(contextKey({ kind: 'browser', app: 'Firefox' })).toBe('browser-app:Firefox')
    // 两个不同的 IM 是两件事;没名字的(0.1.3 之前的旧行)自成一键。
    expect(contextKey({ kind: 'im', label: 'A' })).toBe('im:A')
    expect(contextKey({ kind: 'im', label: 'A' })).not.toBe(contextKey({ kind: 'im', label: 'B' }))
    expect(contextKey({ kind: 'im' })).toBe('im:')
    expect(contextKey({ kind: 'vc', topic: 'a' })).toBe(contextKey({ kind: 'vc' }))
    expect(contextKey({ kind: 'app', app: 'Xcode', bundleId: 'b' })).toBe('app:b')
    expect(contextKey({ kind: 'app', app: 'Xcode' })).toBe('app:Xcode')
  })
})

describe('segmentDay:桥接与断开', () => {
  it(`中间缺行 ≤${BRIDGE_MAX_MINUTES} 分钟 ⇒ 桥过去,缺的分钟也算进段里`, () => {
    const s = seg([...run(T(10, 0), T(10, 4), A), ...run(T(10, 7), T(10, 11), A)])
    expect(s).toHaveLength(1)
    expect(s[0]).toMatchObject({ start: iso(10, 0), end: iso(10, 12), minutes: 12 })
  })
  it('unknown 和缺行一样可以桥', () => {
    const s = seg([...run(T(10, 0), T(10, 4), A), ...run(T(10, 5), T(10, 6), { k: 'unknown' }), ...run(T(10, 7), T(10, 11), A)])
    expect(s).toHaveLength(1)
  })
  it('缺 3 分钟就断开', () => {
    const s = seg([...run(T(10, 0), T(10, 4), A), ...run(T(10, 8), T(10, 12), A)])
    expect(s.map((x) => x.id)).toEqual(['2026-10-27T10:00', '2026-10-27T10:08'])
  })
  it('离开哪怕一分钟也断开,不桥', () => {
    const s = seg([...run(T(10, 0), T(10, 4), A), ...run(T(10, 5), T(10, 5), { k: 'away' }), ...run(T(10, 6), T(10, 10), A)])
    expect(s).toHaveLength(2)
    expect(s[0].end).toBe(iso(10, 5))
  })
  it('被钟盖住的分钟去掉、而且断开(哪怕那几分钟没有行)', () => {
    const lines = [...run(T(10, 0), T(10, 4), A), ...run(T(10, 7), T(10, 11), A)]
    const s = seg(lines, [clock(at(10, 5), at(10, 6))])
    expect(s).toHaveLength(2)
  })
  it('钟和一分钟有任何交叠,这一分钟就整个算钟的 —— 段不会和钟交叠', () => {
    const s = seg(run(T(10, 0), T(10, 20), A), [clock(at(10, 10, 30), at(10, 12))])
    expect(s.map((x) => [x.start, x.end])).toEqual([
      [iso(10, 0), iso(10, 10)],
      [iso(10, 12), iso(10, 21)]
    ])
  })
  it('开着的钟 end 视为 now', () => {
    const s = segmentDay(run(T(10, 0), T(10, 39), A), [clock(at(10, 20), null)], [], at(10, 40, 5))
    expect(s.map((x) => [x.start, x.end])).toEqual([[iso(10, 0), iso(10, 20)]])
  })
  it('ignored 区间和钟一样:盖住的去掉、两侧断开', () => {
    const s = seg(run(T(10, 0), T(10, 20), A), [], [{ start: iso(10, 9), end: iso(10, 10) }])
    expect(s.map((x) => x.minutes)).toEqual([9, 11])
  })
  it('别的日子 / 坏时间戳的钟不影响', () => {
    const bad: ClockEntry = { id: 'z', taskId: 'x', start: 'garbage', end: null }
    const s = seg(run(T(10, 0), T(10, 9), A), [clock(at(10, 0) - 86_400_000, at(10, 10) - 86_400_000), bad])
    expect(s).toHaveLength(1)
    expect(s[0].minutes).toBe(10)
  })
})

describe('segmentDay:平滑', () => {
  it('短段被两侧同一个上下文夹着 ⇒ 三段并成一段,标题证据留着', () => {
    const s = seg([...run(T(10, 0), T(10, 9), A), ...run(T(10, 10), T(10, 10), B('PR #12')), ...run(T(10, 11), T(10, 20), A)])
    expect(s).toHaveLength(1)
    expect(s[0]).toMatchObject({ context: { kind: 'selena', projectId: 'pA' }, minutes: 21, titles: ['PR #12'] })
  })
  it('夹着但中间隔着可桥的空当也算', () => {
    const s = seg([...run(T(10, 0), T(10, 9), A), ...run(T(10, 11), T(10, 11), B('x')), ...run(T(10, 13), T(10, 20), A)])
    expect(s).toHaveLength(1)
    expect(s[0]).toMatchObject({ start: iso(10, 0), end: iso(10, 21) })
  })
  it('两侧不同 ⇒ 并进紧挨着的前一段', () => {
    const s = seg([...run(T(10, 0), T(10, 9), A), ...run(T(10, 10), T(10, 11), B('文档')), ...run(T(10, 12), T(10, 21), C)])
    expect(s.map((x) => [x.context, x.minutes, x.titles])).toEqual([
      [{ kind: 'selena', projectId: 'pA' }, 12, ['文档']],
      [{ kind: 'selena', projectId: 'pC' }, 10, []]
    ])
  })
  it('前一段不挨着(隔着离开)⇒ 并进紧挨着的后一段,段从短段那一分钟开始', () => {
    const s = seg([...run(T(10, 0), T(10, 9), A), { m: m(10, 10), k: 'away' }, ...run(T(10, 11), T(10, 11), B('y')), ...run(T(10, 12), T(10, 21), C)])
    expect(s[1]).toMatchObject({ id: '2026-10-27T10:11', start: iso(10, 11), minutes: 11, titles: ['y'], context: { kind: 'selena', projectId: 'pC' } })
  })
  it('前后都不挨着 ⇒ 丢掉', () => {
    const s = seg([{ m: m(10, 0), k: 'away' }, ...run(T(10, 1), T(10, 2), B()), { m: m(10, 3), k: 'away' }])
    expect(s).toEqual([])
  })
  it('一串来回切的碎片最后并成一段,而不是几十段', () => {
    const lines: MinuteLine[] = run(T(10, 0), T(10, 9), A)
    for (let x = T(10, 10); x < T(10, 30); x++) lines.push(...run(x, x, x % 2 ? A : B(`t${x % 3}`)))
    lines.push(...run(T(10, 30), T(10, 39), A))
    const s = seg(lines)
    expect(s).toHaveLength(1)
    expect(s[0].minutes).toBe(40)
  })
})

describe('segmentDay:门槛、标题、now', () => {
  it(`短于 ${MIN_SEGMENT_MINUTES} 分钟的段不进卡,正好 ${MIN_SEGMENT_MINUTES} 分钟的进`, () => {
    const s = seg([...run(T(10, 0), T(10, 3), A), { m: m(10, 4), k: 'away' }, ...run(T(10, 5), T(10, 9), C)])
    expect(s.map((x) => [x.context, x.minutes])).toEqual([[{ kind: 'selena', projectId: 'pC' }, 5]])
  })
  it('标题去重、按出现分钟数降序(平局按先出现)、最多 5 条', () => {
    const counts: Array<[string, number]> = [
      ['一', 1],
      ['二', 3],
      ['三', 2],
      ['四', 2],
      ['五', 1],
      ['六', 4],
      ['七', 1]
    ]
    const lines: MinuteLine[] = []
    let x = T(11, 0)
    for (const [t, n] of counts) for (let i = 0; i < n; i++) lines.push(...run(x, x++, B(t)))
    const [s] = seg(lines)
    expect(s.titles).toEqual(['六', '二', '三', '四', '一'])
  })
  it('end 不越过 now 所在的那一分钟(这一分钟还没过完)', () => {
    const s = segmentDay(run(T(10, 0), T(10, 30), A), [], [], at(10, 25, 30))
    expect(s[0].end).toBe(iso(10, 25))
  })
  it('minutes 永远等于 (end - start) / 60000 —— 落账用的是 start/end', () => {
    const lines = [...run(T(9, 0), T(9, 20), A), ...run(T(9, 22), T(9, 40), B('a')), ...run(T(9, 41), T(9, 41), C), ...run(T(9, 43), T(10, 5), C)]
    const segs = seg(lines, [clock(at(9, 30, 10), at(9, 33))])
    expect(segs.length).toBeGreaterThan(1) // 循环体真的跑过,不是对空数组断言
    for (const s of segs) {
      expect(s.minutes).toBe((Date.parse(s.end) - Date.parse(s.start)) / 60_000)
    }
  })
  it('同一个 m 出现多次取最后一行;乱序也行', () => {
    const lines = run(T(10, 0), T(10, 9), A).reverse()
    lines.push({ m: m(10, 9), k: 'away' })
    const s = seg(lines)
    expect(s[0]).toMatchObject({ start: iso(10, 0), end: iso(10, 9) })
  })
})

describe('手机段(锁着电脑、手机 app 在前台)', () => {
  const PA = { k: 'phone', p: 'pA' }
  const P0 = { k: 'phone' }
  const AW = { k: 'away' }

  it('contextOf / contextKey:带项目和不带项目是两个键,和桌面 selena 段也不是同一个键', () => {
    expect(contextOf({ m: m(1, 0), k: 'phone', p: 'pA' })).toEqual({ kind: 'phone', projectId: 'pA' })
    expect(contextOf({ m: m(1, 0), k: 'phone' })).toEqual({ kind: 'phone' })
    expect(contextKey({ kind: 'phone', projectId: 'pA' })).toBe('phone:pA')
    expect(contextKey({ kind: 'phone' })).toBe('phone:')
    expect(contextKey({ kind: 'phone', projectId: 'pA' })).not.toBe(contextKey({ kind: 'selena', projectId: 'pA' }))
  })

  it('coerceMinuteLine:p 可选,类型不对只丢 p', () => {
    expect(coerceMinuteLine({ m: m(1, 0), k: 'phone', p: 'pA' })).toEqual({ m: m(1, 0), k: 'phone', p: 'pA' })
    expect(coerceMinuteLine({ m: m(1, 0), k: 'phone', p: 42 })).toEqual({ m: m(1, 0), k: 'phone' })
  })

  // ★ 这一期的主线:夜里锁着电脑在手机上干了 40 分钟,原来整段是「离开」(还会被规则建议丢掉),
  //   现在是一段可归属的手机段,而且它把两边的离开切开 —— 中间不再是一整段离开。
  it('夹在两段离开中间的手机分钟成段上卡,离开段被它切开', () => {
    const s = seg([...run(T(21, 0), T(21, 19), AW), ...run(T(21, 20), T(21, 59), PA), ...run(T(22, 0), T(22, 19), AW)])
    expect(s.map((x) => [x.context.kind, x.start, x.minutes])).toEqual([
      ['away', iso(21, 0), 20],
      ['phone', iso(21, 20), 40],
      ['away', iso(22, 0), 20]
    ])
    expect(s[1].context).toEqual({ kind: 'phone', projectId: 'pA' })
  })

  it('手机上回列表看了两分钟再进同一个项目 ⇒ 平滑成一段', () => {
    const s = seg([...run(T(21, 0), T(21, 9), PA), ...run(T(21, 10), T(21, 11), P0), ...run(T(21, 12), T(21, 21), PA)])
    expect(s.map((x) => [x.context, x.minutes])).toEqual([[{ kind: 'phone', projectId: 'pA' }, 22]])
  })

  it('被钟盖住的手机分钟不上卡(会议钟在走时拿手机,那段已经记在会议上)', () => {
    const s = seg(run(T(21, 0), T(21, 29), PA), [clock(at(21, 0), at(21, 30))])
    expect(s).toEqual([])
  })
})

describe('segmentDay:离开电脑的长段(手机补空闲时间)', () => {
  const AW = { k: 'away' }
  const awayOf = (s: ReturnType<typeof seg>) => s.filter((x) => x.context.kind === 'away')

  it(`离开正好 ${AWAY_MIN_MINUTES} 分钟 ⇒ 上卡,按时间排在两段工作中间;少一分钟不上`, () => {
    const at15 = seg([...run(T(10, 0), T(10, 9), A), ...run(T(10, 10), T(10, 10) + AWAY_MIN_MINUTES - 1, AW), ...run(T(10, 25), T(10, 34), C)])
    expect(at15.map((x) => [x.context.kind, x.start, x.minutes])).toEqual([
      ['selena', iso(10, 0), 10],
      ['away', iso(10, 10), AWAY_MIN_MINUTES],
      ['selena', iso(10, 25), 10]
    ])
    expect(at15[1].context).toEqual({ kind: 'away' }) // 全是采样器记的离开,没有推出来的分钟
    const at14 = seg([...run(T(10, 0), T(10, 9), A), ...run(T(10, 10), T(10, 10) + AWAY_MIN_MINUTES - 2, AW), ...run(T(10, 24), T(10, 33), C)])
    expect(awayOf(at14)).toEqual([])
    expect(at14).toHaveLength(2) // 两段工作都还在 —— 少的只是离开那段
  })

  it('两行之间整段没有行(合盖 / Selena 没开)也算离开,unsampled 记下推出来的分钟数', () => {
    const s = seg([...run(T(10, 0), T(10, 9), A), ...run(T(10, 10), T(10, 19), AW), ...run(T(10, 40), T(10, 49), A)])
    expect(awayOf(s)).toEqual([
      { id: '2026-10-27T10:10', start: iso(10, 10), end: iso(10, 40), minutes: 30, context: { kind: 'away', unsampled: 20 }, titles: [] }
    ])
  })

  it('第一行之前、最后一行之后不算(早上开机前 / 晚上合盖后不是中途走开)', () => {
    const s = segmentDay([...run(T(10, 0), T(10, 9), A)], [], [], at(23, 0))
    expect(s.map((x) => x.context.kind)).toEqual(['selena'])
  })

  it('钟 / ignored 盖住的离开照样去掉,两侧各自按门槛判', () => {
    const lines = [...run(T(10, 0), T(10, 9), A), ...run(T(10, 10), T(10, 49), AW), ...run(T(10, 50), T(10, 59), A)]
    // 会议的钟盖住 10:30–10:35 ⇒ 10:10–10:30(20)、10:35–10:50(15)两段
    expect(awayOf(seg(lines, [clock(at(10, 30), at(10, 35))])).map((x) => [x.start, x.minutes])).toEqual([
      [iso(10, 10), 20],
      [iso(10, 35), 15]
    ])
    // 钟盖住中间 20 分钟 ⇒ 两边各 10 分钟,都不够
    expect(awayOf(seg(lines, [clock(at(10, 20), at(10, 40))]))).toEqual([])
    // 丢过的不再出现
    expect(awayOf(seg(lines, [], [{ start: iso(10, 10), end: iso(10, 50) }]))).toEqual([])
    // 对照:什么都不盖时是一整段 40 分钟
    expect(awayOf(seg(lines)).map((x) => x.minutes)).toEqual([40])
  })

  it('中间回来过一分钟 ⇒ 两段离开,不桥', () => {
    const s = seg([...run(T(10, 0), T(10, 9), A), ...run(T(10, 10), T(10, 29), AW), ...run(T(10, 30), T(10, 30), C), ...run(T(10, 31), T(10, 50), AW), ...run(T(10, 51), T(11, 0), A)])
    expect(awayOf(s).map((x) => [x.start, x.minutes])).toEqual([
      [iso(10, 10), 20],
      [iso(10, 31), 20]
    ])
  })

  it('离开段和工作段 id 不撞、minutes 与 start/end 一致', () => {
    const s = seg([...run(T(9, 0), T(9, 20), A), ...run(T(9, 21), T(9, 50), AW), ...run(T(10, 20), T(10, 40), C)])
    expect(new Set(s.map((x) => x.id)).size).toBe(s.length)
    expect(awayOf(s)).toHaveLength(1)
    for (const x of s) expect(x.minutes).toBe((Date.parse(x.end) - Date.parse(x.start)) / 60_000)
  })
})

describe('readDay(文件内容 UNTRUSTED)', () => {
  beforeAll(() => {
    userData.dir = mkdtempSync(join(tmpdir(), 'selena-tl-'))
    mkdirSync(join(userData.dir, 'activity'))
    const rows = [
      JSON.stringify({ m: m(10, 2), k: 'selena', p: 'p1' }),
      JSON.stringify({ m: m(10, 0), k: 'browser', app: 'Chrome', host: 'a.com', title: 7, extra: 'drop me' }),
      '{"m":"2026-10-27T10:01","k":"sel', // 写到一半断电
      'not json',
      JSON.stringify([1, 2]),
      JSON.stringify({ m: m(10, 3), k: 'selena' }), // 缺 p
      JSON.stringify({ m: '2026-10-27T25:00', k: 'lark' }), // 不存在的时刻
      JSON.stringify({ m: m(10, 4), k: 'martian' }), // 不认识的种类
      JSON.stringify({ m: '2026-10-26T10:05', k: 'lark' }), // 别的日子
      JSON.stringify({ m: m(10, 2), k: 'lark' }), // 同一分钟后写的那行赢;0.1.3 之前写的 lark 读成没名字的 im
      '',
      JSON.stringify({ m: m(10, 6), k: 'clock', task: 't1', origin: 'weird' })
    ]
    writeFileSync(join(userData.dir, 'activity', '2026-10-27.jsonl'), rows.join('\n'))
  })
  afterAll(() => rmSync(userData.dir, { recursive: true, force: true }))

  it('坏行跳过、可选字段类型不对只丢那个字段、按 m 排序、同 m 取最后', () => {
    expect(readDay('2026-10-27')).toEqual([
      { m: m(10, 0), k: 'browser', app: 'Chrome', host: 'a.com' },
      { m: m(10, 2), k: 'im' },
      { m: m(10, 6), k: 'clock', task: 't1', origin: 'manual' }
    ])
  })
  it('文件不存在 ⇒ []', () => {
    expect(readDay('2026-10-01')).toEqual([])
  })
  it('day 不是 YYYY-MM-DD ⇒ [](防路径穿越)', () => {
    writeFileSync(join(userData.dir, 'evil.jsonl'), JSON.stringify({ m: m(10, 0), k: 'lark' }))
    expect(readDay('../evil')).toEqual([])
    expect(readDay('2026-10-27/../../evil')).toEqual([])
    expect(readDay('')).toEqual([])
  })
  it('coerceMinuteLine 只认识采样器写得出的形状', () => {
    expect(coerceMinuteLine(null)).toBeNull()
    expect(coerceMinuteLine({ m: m(1, 0), k: 'app' })).toBeNull()
    expect(coerceMinuteLine({ m: m(1, 0), k: 'app', app: 'X', bid: '' })).toEqual({ m: m(1, 0), k: 'app', app: 'X' })
    expect(coerceMinuteLine({ m: m(1, 0), k: 'app', app: 'X', title: '~/a' })).toEqual({ m: m(1, 0), k: 'app', app: 'X', title: '~/a' })
    // 旧时间线里的锁屏界面读成离开
    expect(coerceMinuteLine({ m: m(1, 0), k: 'app', app: 'loginwindow', bid: 'com.apple.loginwindow' })).toEqual({ m: m(1, 0), k: 'away' })
    expect(coerceMinuteLine({ m: m(1, 0), k: 'browser', app: 'Chrome', tab: 'denied' })).toEqual({ m: m(1, 0), k: 'browser', app: 'Chrome', tab: 'denied' })
  })
  it('IM:带名字的新行 / 名字类型不对只丢名字 / 0.1.3 之前的 lark 行读成没名字的 im', () => {
    expect(coerceMinuteLine({ m: m(1, 0), k: 'im', label: '某某 IM' })).toEqual({ m: m(1, 0), k: 'im', label: '某某 IM' })
    expect(coerceMinuteLine({ m: m(1, 0), k: 'im', label: 3 })).toEqual({ m: m(1, 0), k: 'im' })
    expect(coerceMinuteLine({ m: m(1, 0), k: 'lark' })).toEqual({ m: m(1, 0), k: 'im' })
  })
})
