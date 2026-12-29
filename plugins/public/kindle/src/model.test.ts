import { describe, expect, it } from 'vitest'
import type { OrgTask, PluginTasksView, PluginUsageSnapshot, PluginWeather } from '../../../../src/plugin-api'
import { buildModel, dashKey, eventsOf, iconFor, lockModel, quotasOf, softMoved, softOf, staleWeather, todosOf, type DashModel } from './model'

// 全用本地时刻造,跟跑测试那台机器的时区无关
const at = (d: number, h = 0, m = 0): string => new Date(2026, 11, d, h, m).toISOString()
const NOW = new Date(2026, 11, 21, 10, 0).getTime()

let seq = 0
function task(p: Partial<OrgTask>): OrgTask {
  seq++
  return { id: `t${seq}`, title: `任务${seq}`, state: 'TODO', createdAt: at(1), ...p } as OrgTask
}
const view = (tasks: OrgTask[]): PluginTasksView => ({ tasks, workflow: { active: ['TODO', 'DOING'], done: ['DONE', 'CANCELLED'] } })
const meeting = (p: Partial<OrgTask>): OrgTask => task({ mirror: { event: true }, ...p })

describe('todosOf', () => {
  it('取今天排期的、截止在今天及以前的;滞后的(排期在昨天、没截止)、明天的、做完的旧账不要', () => {
    const list = todosOf(
      view([
        task({ title: '今天的', scheduled: at(21) }),
        task({ title: '昨天截止', deadline: at(19) }),
        task({ title: '滞后', scheduled: at(20) }),
        task({ title: '明天', scheduled: at(22) }),
        task({ title: '早做完了', state: 'DONE', scheduled: at(21), closedAt: at(20, 18) }),
        task({ title: '没排期' })
      ]),
      NOW
    )
    expect(list.map((t) => t.text).sort()).toEqual(['今天的', '昨天截止'].sort())
  })

  it('日程镜像不算待办', () => {
    expect(todosOf(view([meeting({ title: '站会', scheduled: at(21, 9), scheduledEnd: at(21, 9, 30) })]), NOW)).toEqual([])
  })

  it('右侧小字:过期截止 → MM-DD 且标逾期;今天截止带钟点 → HH:MM,不带 → 今天;排期带钟点 → HH:MM', () => {
    const list = todosOf(
      view([
        task({ title: 'a', deadline: at(19) }),
        task({ title: 'b', deadline: at(21, 15) }),
        task({ title: 'c', deadline: at(21) }),
        task({ title: 'd', scheduled: at(21, 12) }),
        task({ title: 'e', scheduled: at(21) })
      ]),
      NOW
    )
    const by = Object.fromEntries(list.map((t) => [t.text, t]))
    expect(by.a).toEqual({ text: 'a', due: '12-19', overdue: true })
    expect(by.b).toEqual({ text: 'b', due: '15:00' })
    expect(by.c).toEqual({ text: 'c', due: '今天' })
    expect(by.d).toEqual({ text: 'd', due: '12:00' })
    expect(by.e).toEqual({ text: 'e' })
  })

  it('排序:逾期 → 带钟点(按钟点)→ 只排到今天(按 rank);做完的留在原位,不挪到最后', () => {
    const list = todosOf(
      view([
        task({ title: '做完12点', state: 'DONE', scheduled: at(21, 12), closedAt: at(21, 9) }),
        task({ title: 'rank2', scheduled: at(21), rank: 2 }),
        task({ title: '15点', scheduled: at(21, 15) }),
        task({ title: '做完rank1.5', state: 'DONE', scheduled: at(21), rank: 1.5, closedAt: at(21, 8) }),
        task({ title: 'rank1', scheduled: at(21), rank: 1 }),
        task({ title: '逾期', deadline: at(18) }),
        task({ title: '11点', deadline: at(21, 11) }),
        // 重复的做完后 scheduled 已推到明天 7:00;按今天那一轮的 7:00 排
        task({ title: '晨跑', recurrence: { every: 1, unit: 'day', from: 'scheduled' }, scheduled: at(22, 7), completions: [at(21, 7, 30)] })
      ]),
      NOW
    )
    expect(list.map((t) => t.text)).toEqual(['逾期', '晨跑', '11点', '做完12点', '15点', 'rank1', '做完rank1.5', 'rank2'])
    expect(list.filter((t) => t.done).map((t) => t.text)).toEqual(['晨跑', '做完12点', '做完rank1.5'])
  })

  it('重复任务今天做过一轮(scheduled 已挪到下一轮)也画成划掉的一行', () => {
    const list = todosOf(view([task({ title: '晨跑', recurrence: { every: 1, unit: 'day', from: 'scheduled' }, scheduled: at(22, 7), completions: [at(21, 7, 30)] })]), NOW)
    expect(list).toEqual([{ text: '晨跑', done: true }])
  })

  it('重复任务今天补勾了上一轮、这一轮还排在今天:是待办,不是做完', () => {
    // 12-23 实例:早上补勾昨晚的「巡检(晚)」,scheduled 推到今晚 18:45
    const list = todosOf(view([task({ title: '巡检(晚)', recurrence: { every: 1, unit: 'day', from: 'scheduled' }, scheduled: at(21, 18, 45), completions: [at(21, 9, 2)] })]), NOW)
    expect(list).toEqual([{ text: '巡检(晚)', due: '18:45' }])
  })

  it('跨天的:起始日在前几天、按工作日铺到今天的算今天(右侧写第几段),铺不到今天的不算', () => {
    // NOW = 12-21 周一;12-17 周四起 3 个工作日 = 17、18、21
    const list = todosOf(
      view([
        task({ title: '续段', scheduled: at(17), spanDays: 3 }),
        task({ title: '续段带钟点', scheduled: at(17, 10, 50), spanDays: 3 }),
        task({ title: '铺不到', scheduled: at(17), spanDays: 2 }),
        task({ title: '今天起', scheduled: at(21), spanDays: 2 }),
        task({ title: '今天起带钟点', scheduled: at(21, 14), spanDays: 2 }),
        task({ title: '续段截止明天', scheduled: at(18), spanDays: 2, deadline: at(22, 19) }),
        task({ title: '续段做完了', state: 'DONE', scheduled: at(18), spanDays: 2, closedAt: at(21, 9) })
      ]),
      NOW
    )
    const by = Object.fromEntries(list.map((t) => [t.text, t]))
    expect(by['铺不到']).toBeUndefined()
    expect(by['续段']).toEqual({ text: '续段', due: '3/3' })
    expect(by['续段带钟点']).toEqual({ text: '续段带钟点', due: '3/3' })
    expect(by['今天起']).toEqual({ text: '今天起', due: '1/2' })
    expect(by['今天起带钟点']).toEqual({ text: '今天起带钟点', due: '14:00' })
    expect(by['续段截止明天']).toEqual({ text: '续段截止明天', due: '2/2' })
    expect(by['续段做完了']).toEqual({ text: '续段做完了', done: true })
  })

  it('排序:续段排在逾期之后、带钟点的之前(排期板上续段压在列顶)', () => {
    const list = todosOf(
      view([
        task({ title: '9点', scheduled: at(21, 9) }),
        task({ title: '续段', scheduled: at(18), spanDays: 2 }),
        task({ title: '逾期', deadline: at(18) }),
        task({ title: '更早的续段', scheduled: at(17), spanDays: 3 })
      ]),
      NOW
    )
    expect(list.map((t) => t.text)).toEqual(['逾期', '更早的续段', '续段', '9点'])
  })
})

describe('eventsOf', () => {
  it('只要今天的镜像日程,按开始排;phase 按现在算', () => {
    const list = eventsOf(
      view([
        meeting({ title: '下午', scheduled: at(21, 14), scheduledEnd: at(21, 15), room: '6F-小会议室(8)' }),
        meeting({ title: '站会', scheduled: at(21, 8, 30), scheduledEnd: at(21, 9) }),
        meeting({ title: '周会', scheduled: at(21, 9, 30), scheduledEnd: at(21, 10, 30) }),
        meeting({ title: '明天的', scheduled: at(22, 9) }),
        task({ title: '普通待办', scheduled: at(21, 11) })
      ]),
      NOW
    )
    expect(list.map((e) => [e.title, e.start, e.end, e.phase])).toEqual([
      ['站会', '08:30', '09:00', 'ended'],
      ['周会', '09:30', '10:30', 'current'],
      ['下午', '14:00', '15:00', 'upcoming']
    ])
    expect(list[2].location).toBeTruthy()
    expect(list[2].location).not.toContain('(8)')
  })

  it('没有结束时刻:开始后一小时内算进行中,过了算结束;全天的不算结束', () => {
    const list = eventsOf(
      view([meeting({ title: '早', scheduled: at(21, 8, 30) }), meeting({ title: '刚开', scheduled: at(21, 9, 30) }), meeting({ title: '全天', scheduled: at(21) })]),
      NOW
    )
    expect(list.map((e) => [e.title, e.phase, e.allDay ?? false, e.start])).toEqual([
      ['全天', 'current', true, ''],
      ['早', 'ended', false, '08:30'],
      ['刚开', 'current', false, '09:30']
    ])
  })
})

describe('quotasOf', () => {
  const snap = (p: Partial<PluginUsageSnapshot> = {}): PluginUsageSnapshot => ({
    available: true,
    windows: [
      { key: 'seven_day', label: '本周', utilization: 62.4, resetsAt: at(24, 9) },
      { key: 'model:Fable', label: 'Fable', utilization: 10, resetsAt: null },
      { key: 'five_hour', label: '5h', utilization: 37, resetsAt: at(21, 12, 40) }
    ],
    fetchedAt: NOW,
    receivedAt: NOW,
    stale: false,
    ...p
  })

  it('只取 5 小时和本周两格,按这个顺序;今天重置写钟点,别天写日期', () => {
    expect(quotasOf(snap(), NOW)).toEqual([
      { name: 'Claude 5 小时', pct: 37, detail: '已用 37% · 重置 12:40' },
      { name: 'Claude 本周', pct: 62.4, detail: '已用 62% · 重置 12-24' }
    ])
  })

  it('过期的数明说「数据旧了」;没额度窗口 / 取不到 → 空', () => {
    expect(quotasOf(snap({ stale: true }), NOW)[0].detail).toContain('数据旧了')
    expect(quotasOf(snap({ available: false, windows: [] }), NOW)).toEqual([])
    expect(quotasOf(null, NOW)).toEqual([])
  })
})

describe('iconFor', () => {
  it.each([
    ['雷阵雨', 'thunder'],
    ['雨夹雪', 'sleet'],
    ['小雪', 'snow'],
    ['中雨', 'rain'],
    ['霾', 'fog'],
    ['晴间多云', 'partly_cloudy'],
    ['多云', 'partly_cloudy'],
    ['晴', 'sunny'],
    ['阴', 'cloudy'],
    ['', 'cloudy']
  ])('%s → %s', (c, icon) => {
    expect(iconFor(c)).toBe(icon)
  })
})

describe('buildModel / dashKey', () => {
  const weather: { ok: true } & PluginWeather = {
    ok: true,
    city: '北京',
    temp: -2,
    condition: '晴',
    high: 4,
    low: -8,
    humidity: 28,
    wind: '西风 1级',
    aqi: 92,
    quality: '良',
    fetchedAt: NOW
  }
  const base = { now: NOW, tasks: view([task({ title: 'x', scheduled: at(21) })]), weather, usage: null }

  it('天气细节按 湿度 / 空气 / 风 拼;天气没开和取不到给不同的说明', () => {
    const m = buildModel(base)
    expect(m.date).toBe('2026-12-21')
    expect(m.updated).toBe('10:00')
    expect(m.weather?.details).toEqual(['湿度 28%', '空气 良', '西风 1级'])
    expect(buildModel({ ...base, weather: { ok: false, reason: 'off' } }).weatherNote).toContain('设置')
    expect(buildModel({ ...base, weather: { ok: false, reason: 'unavailable' } }).weatherNote).toBe('天气暂时取不到')
  })

  it('去重键不随「更新于」变,随内容变;空白备注不进模型', () => {
    const a = buildModel(base)
    const b = buildModel({ ...base, now: NOW + 7 * 60_000 })
    expect(b.updated).not.toBe(a.updated)
    expect(dashKey(b)).toBe(dashKey(a))
    expect(dashKey(buildModel({ ...base, note: '带工牌' }))).not.toBe(dashKey(a))
    expect(buildModel({ ...base, note: '   ' }).note).toBeUndefined()
  })

  it('锁屏模型:只有日期、更新于、天气', () => {
    const m = lockModel(NOW, weather)
    expect(m).toEqual({ date: '2026-12-21', updated: '10:00', weather: buildModel(base).weather, todos: [], events: [], quotas: [], locked: true })
    expect(lockModel(NOW, { ok: false, reason: 'off' }).weather).toBeNull()
  })
})

describe('什么变化值得刷屏', () => {
  const weather: { ok: true } & PluginWeather = { ok: true, city: '北京', temp: -2, condition: '晴', high: 4, low: -8, humidity: 28, wind: '西风 1级', aqi: 92, quality: '良', fetchedAt: NOW }
  const usage = (five: number, o: { resetsAt?: string; stale?: boolean; week?: number } = {}): PluginUsageSnapshot => ({
    available: true,
    windows: [
      { key: 'five_hour', label: '', utilization: five, resetsAt: o.resetsAt ?? new Date(2026, 11, 21, 12, 40).toISOString() },
      { key: 'seven_day', label: '', utilization: o.week ?? 60, resetsAt: new Date(2026, 11, 24, 12).toISOString() }
    ],
    fetchedAt: NOW,
    receivedAt: NOW,
    stale: o.stale ?? false
  })
  const tasks = view([task({ title: 'x', scheduled: at(21) })])
  const build = (w: Partial<PluginWeather> = {}, u = usage(36)): DashModel => buildModel({ now: NOW, tasks, weather: { ...weather, ...w }, usage: u })
  const redraw = (a: DashModel, b: DashModel): boolean => dashKey(a) !== dashKey(b) || softMoved(softOf(a), softOf(b))
  const base = build()

  it.each<[string, DashModel, boolean]>([
    ['湿度', build({ humidity: 60 }), false],
    ['风', build({ wind: '北风 4级' }), false],
    ['湿度取不到了', build({ humidity: null }), false],
    ['气温差 1 度', build({ temp: -1 }), false],
    ['气温差 2 度', build({ temp: 0 }), true],
    ['气温没有了', build({ temp: null }), true],
    ['天气现象', build({ condition: '多云' }), true],
    ['最高温', build({ high: 5 }), true],
    ['空气等级', build({ quality: '优' }), true],
    ['额度差 4 个点', build({}, usage(40)), false],
    ['额度差 5 个点', build({}, usage(41)), true],
    ['本周额度差 5 个点', build({}, usage(36, { week: 65 })), true],
    ['额度掉回去(重置)', build({}, usage(2)), true],
    ['重置时刻换了', build({}, usage(36, { resetsAt: new Date(2026, 11, 21, 17, 40).toISOString() })), true],
    ['额度的数旧了', build({}, usage(36, { stale: true })), true],
    ['额度取不到了', buildModel({ now: NOW, tasks, weather, usage: null }), true]
  ])('%s', (_name, m, want) => {
    expect(redraw(base, m)).toBe(want)
  })

  it('用光了一定刷,哪怕只差 1 个点;到了 100 就不再为它刷', () => {
    expect(redraw(build({}, usage(99)), build({}, usage(100)))).toBe(true)
    expect(redraw(build({}, usage(100)), build({}, usage(100)))).toBe(false)
    expect(redraw(build({}, usage(97)), build({}, usage(99)))).toBe(false)
  })

  it('重置时刻在整分钟两边抖:同一个钟点,不刷', () => {
    const a = build({}, usage(36, { resetsAt: new Date(2026, 11, 21, 12, 39, 59, 830).toISOString() }))
    const b = build({}, usage(36, { resetsAt: new Date(2026, 11, 21, 12, 40, 0, 350).toISOString() }))
    expect(a.quotas[0].detail).toBe('已用 36% · 重置 12:40')
    expect(redraw(a, b)).toBe(false)
  })
})

describe('staleWeather(天气取不到,用存着的预报顶上)', () => {
  const at = new Date(2026, 11, 26, 11, 30).getTime()
  const f = {
    city: '北京',
    at,
    days: [
      { date: '2026-12-26', condition: '晴', high: -1, low: -9 },
      { date: '2026-12-27', condition: '小雨', high: 6, low: 1 }
    ]
  }

  it('当天:用今天那份,没有实况温度,写明几点的预报', () => {
    const w = staleWeather(f, at + 3 * 3600_000)
    expect(w).toMatchObject({ ok: true, city: '北京', temp: null, condition: '晴', high: -1, low: -9 })
    expect(lockModel(at, w).weather).toMatchObject({ icon: 'sunny', details: ['11:30 的预报'] })
  })

  it('隔天:换成那一天的,预报时刻带日期', () => {
    const w = staleWeather(f, new Date(2026, 11, 27, 9).getTime())
    expect(w).toMatchObject({ condition: '小雨', note: '12-26 11:30 的预报' })
  })

  it('存的里没有今天 / 没存过:null', () => {
    expect(staleWeather(f, new Date(2026, 11, 28, 9).getTime())).toBeNull()
    expect(staleWeather(undefined, at)).toBeNull()
  })
})
