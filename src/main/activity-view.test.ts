import { describe, expect, it, vi } from 'vitest'

// 只测折叠这一层:读盘(readDay)、项目表、待办引擎都不在这里。
vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }))
vi.mock('./projects', () => ({ listProjects: () => ({ projects: [], currentProjectId: '' }) }))
vi.mock('./tasks', () => ({ getSnapshot: () => ({ tasks: [] }) }))
// activity-timeline 只用 sampler 的 minuteKey(本地分钟 key);sampler 本体会拖进一串 electron 依赖。
vi.mock('./activity-sampler', () => ({
  minuteKey: (ms: number): string => {
    const d = new Date(ms)
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
  }
}))

import type { MinuteLine } from './activity-sampler'
import { annotateLedger, buildTimelineView, type Namer } from './activity-view'
import type { ClockEntry } from '../shared/tasks'

const DAY = '2026-10-28'
const m = (h: number, mi: number): string => `${DAY}T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`
const iso = (h: number, mi: number): string => new Date(2026, 9, 28, h, mi).toISOString()
const namer: Namer = { project: (id) => (id === 'p1' ? 'Selena 主仓' : id), task: (id) => (id === 't1' ? '看合同' : '(已删除的待办)') }
const run = (lines: MinuteLine[]) => buildTimelineView(DAY, lines, namer)

describe('buildTimelineView', () => {
  it('手机分钟:带项目的写「手机 · 项目名」,没开对话的写「手机」,换项目就断开', () => {
    const v = run([
      { m: m(21, 0), k: 'phone', p: 'p1' },
      { m: m(21, 1), k: 'phone', p: 'p1' },
      { m: m(21, 2), k: 'phone' }
    ])
    expect(v.runs.map((r) => [r.kind, r.label, r.minutes])).toEqual([
      ['phone', '手机 · Selena 主仓', 2],
      ['phone', '手机', 1]
    ])
    expect(v.totals).toEqual({ phone: 3 })
  })

  it('空文件 ⇒ 没有段', () => {
    expect(run([])).toEqual({ day: DAY, runs: [], totals: {} })
  })

  it('连续同一状态折成一段,start/end 对得上,分钟数 = 行数', () => {
    const v = run([
      { m: m(10, 0), k: 'app', app: 'Terminal' },
      { m: m(10, 1), k: 'app', app: 'Terminal' },
      { m: m(10, 2), k: 'app', app: 'Terminal' }
    ])
    expect(v.runs).toHaveLength(1)
    expect(v.runs[0]).toMatchObject({ kind: 'app', label: 'Terminal', minutes: 3, start: iso(10, 0), end: iso(10, 3) })
    expect(v.totals).toEqual({ app: 3 })
  })

  it('离开不被桥接也不被丢掉;一分钟的段照样留着', () => {
    const v = run([
      { m: m(10, 0), k: 'app', app: 'Terminal' },
      { m: m(10, 1), k: 'away' },
      { m: m(10, 2), k: 'app', app: 'Terminal' }
    ])
    expect(v.runs.map((r) => [r.kind, r.minutes])).toEqual([['app', 1], ['away', 1], ['app', 1]])
  })

  it('相邻两行差不止一分钟 ⇒ 中间补一段 gap,分钟数 = 缺的那几分钟', () => {
    const v = run([
      { m: m(10, 0), k: 'away' },
      { m: m(10, 4), k: 'away' }
    ])
    expect(v.runs.map((r) => [r.kind, r.minutes])).toEqual([['away', 1], ['gap', 3], ['away', 1]])
    expect(v.runs[1]).toMatchObject({ start: iso(10, 1), end: iso(10, 4), label: '没有采样' })
    expect(v.totals).toEqual({ away: 2, gap: 3 })
  })

  it('第一行之前、最后一行之后不补 gap', () => {
    const v = run([{ m: m(15, 30), k: 'away' }])
    expect(v.runs).toHaveLength(1)
  })

  it('同种类不同标签分开:两个项目各是一段,用项目名不是 id', () => {
    const v = run([
      { m: m(10, 0), k: 'selena', p: 'p1' },
      { m: m(10, 1), k: 'selena', p: 'p2' }
    ])
    expect(v.runs.map((r) => r.label)).toEqual(['Selena 主仓', 'p2'])
  })

  it('普通 App 的窗口标题也带上,同样去重', () => {
    const v = run([
      { m: m(10, 0), k: 'app', app: 'iTerm2', title: 'A' },
      { m: m(10, 1), k: 'app', app: 'iTerm2', title: 'A' },
      { m: m(10, 2), k: 'app', app: 'iTerm2', title: 'B' }
    ])
    expect(v.runs).toHaveLength(1)
    expect(v.runs[0].titles).toEqual(['A', 'B'])
  })

  it('浏览器:有 host 用 host;没 host 说明为什么没拿到;标题去重最多 3 条', () => {
    const v = run([
      { m: m(10, 0), k: 'browser', app: 'Google Chrome', host: 'github.com', title: 'A' },
      { m: m(10, 1), k: 'browser', app: 'Google Chrome', host: 'github.com', title: 'A' },
      { m: m(10, 2), k: 'browser', app: 'Google Chrome', host: 'github.com', title: 'B' },
      { m: m(10, 3), k: 'browser', app: 'Google Chrome', host: 'github.com', title: 'C' },
      { m: m(10, 4), k: 'browser', app: 'Google Chrome', host: 'github.com', title: 'D' },
      { m: m(10, 5), k: 'browser', app: 'Google Chrome', tab: 'denied' },
      { m: m(10, 6), k: 'browser', app: 'Firefox', tab: 'unsupported' },
      { m: m(10, 7), k: 'browser', app: 'Safari' }
    ])
    expect(v.runs[0].titles).toEqual(['A', 'B', 'C'])
    expect(v.runs.slice(1).map((r) => r.label)).toEqual(['Google Chrome · 没授权读标签页', 'Firefox · 读不了标签页', 'Safari · 没拿到标签页'])
  })

  it('钟:用待办标题,带上谁开的;同一件待办不同来源分开', () => {
    const v = run([
      { m: m(10, 0), k: 'clock', task: 't1', origin: 'manual' },
      { m: m(10, 1), k: 'clock', task: 't1', origin: 'inferred' },
      { m: m(10, 2), k: 'clock', task: 'gone', origin: 'meeting' }
    ])
    expect(v.runs.map((r) => [r.label, r.origin])).toEqual([['看合同', 'manual'], ['看合同', 'inferred'], ['(已删除的待办)', 'meeting']])
  })

  it('临时会议带主题;IM 用插件声明的名字(旧行没名字叫「IM」)/ unknown 各自有名字', () => {
    const v = run([
      { m: m(10, 0), k: 'vc', topic: '周会' },
      { m: m(10, 1), k: 'im', label: '某某 IM' },
      { m: m(10, 2), k: 'unknown' }
    ])
    expect(v.runs.map((r) => [r.kind, r.label])).toEqual([['vc', '临时会议 · 周会'], ['im', '某某 IM'], ['unknown', '没采到']])
  })

  it('各状态总分钟数加起来 = 所有段分钟数之和(含 gap)', () => {
    const v = run([
      { m: m(10, 0), k: 'away' },
      { m: m(10, 3), k: 'app', app: 'X' },
      { m: m(10, 4), k: 'app', app: 'X' }
    ])
    const sum = Object.values(v.totals).reduce((a, b) => a + (b ?? 0), 0)
    expect(sum).toBe(v.runs.reduce((a, r) => a + r.minutes, 0))
    expect(sum).toBe(5)
  })
})

describe('annotateLedger', () => {
  // 09:00–09:10 selena · 09:10–09:12 browser · 09:12–09:20 away · 09:20–09:30 app · 09:30–09:32 app(另一个)· 09:32–09:40 im
  const lines: MinuteLine[] = []
  const fill = (from: number, to: number, mk: (mi: number) => MinuteLine): void => {
    for (let i = from; i < to; i++) lines.push(mk(i))
  }
  fill(0, 10, (i) => ({ m: m(9, i), k: 'selena', p: 'p1' }) as MinuteLine)
  fill(10, 12, (i) => ({ m: m(9, i), k: 'browser', app: 'Chrome', host: 'github.com' }) as MinuteLine)
  fill(12, 20, (i) => ({ m: m(9, i), k: 'away' }) as MinuteLine)
  fill(20, 30, (i) => ({ m: m(9, i), k: 'app', app: 'Terminal' }) as MinuteLine)
  fill(30, 32, (i) => ({ m: m(9, i), k: 'app', app: 'Xcode' }) as MinuteLine)
  fill(32, 40, (i) => ({ m: m(9, i), k: 'im' }) as MinuteLine)
  const view = run(lines)
  const clock = (taskId: string, a: [number, number], b: [number, number] | null): ClockEntry => ({ id: taskId + a.join(':'), taskId, start: iso(...a), end: b ? iso(...b) : null })
  const names = (id: string): string => ({ t1: '看合同', t2: '写周报' })[id] ?? '?'
  const ledgers = (v: ReturnType<typeof run>): Array<string | undefined> => v.runs.map((r) => (r.ledger ? r.ledger.k + ('task' in r.ledger ? `:${r.ledger.task}` : '') : undefined))

  it('落在卡段里 ⇒ card;被钟盖住 ⇒ clocked 带待办名;丢过 ⇒ ignored;都不是 ⇒ short;离开不标', () => {
    const v = annotateLedger(
      view,
      [{ start: iso(9, 0), end: iso(9, 12) }], // 卡上一段:selena 并进了后面两分钟浏览器
      [clock('t1', [9, 20], [9, 30])],
      [{ start: iso(9, 32), end: iso(9, 40) }],
      names,
      new Date(2026, 9, 28, 12, 0).getTime()
    )
    expect(ledgers(v)).toEqual(['card', 'card', undefined, 'clocked:看合同', 'short', 'ignored'])
    expect(v.pending).toEqual({ segments: 1, minutes: 12 })
  })

  it('离开那段上了卡 ⇒ card;丢过 ⇒ ignored;都不是照旧不标(短暂走开不是"没算上")', () => {
    const away = { start: iso(9, 12), end: iso(9, 20) }
    expect(annotateLedger(view, [away], [], [], names).runs[2].ledger).toEqual({ k: 'card' })
    expect(annotateLedger(view, [], [], [away], names).runs[2].ledger).toEqual({ k: 'ignored' })
    expect(annotateLedger(view, [{ start: iso(9, 0), end: iso(9, 12) }], [], [], names).runs[2].ledger).toBeUndefined()
  })

  it('card 优先于 clocked:一段只要有一分钟还在卡上就标「待对账」', () => {
    const v = annotateLedger(view, [{ start: iso(9, 25), end: iso(9, 30) }], [clock('t1', [9, 20], [9, 25])], [], names)
    expect(v.runs[3].ledger).toEqual({ k: 'card' })
  })

  it('跨两个钟算给盖得多的那个;开着的钟 end 视为 now', () => {
    const now = new Date(2026, 9, 28, 9, 50).getTime()
    const v = annotateLedger(view, [], [clock('t1', [9, 20], [9, 23]), clock('t2', [9, 23], null)], [], names, now)
    expect(v.runs[3].ledger).toEqual({ k: 'clocked', task: '写周报' })
    // 开着的钟一直盖到 now,后面的 Xcode / IM 也算它的。
    expect(v.runs[4].ledger).toEqual({ k: 'clocked', task: '写周报' })
  })

  it('没有段 ⇒ pending 0 段;没有能对账的行也照样带 pending', () => {
    expect(annotateLedger(view, [], [], [], names).pending).toEqual({ segments: 0, minutes: 0 })
    expect(annotateLedger(run([]), [], [], [], names)).toEqual({ day: DAY, runs: [], totals: {}, pending: { segments: 0, minutes: 0 } })
  })
})
