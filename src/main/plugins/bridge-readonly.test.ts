// 0.1.2 的三个只读能力:usage.read / workcal.read / weather.read。钉桥这一层 —— 能力名、字段白名单、参数校验。
// 天气的解析和缓存在 weather-today.test.ts;额度「不发请求」靠 deps.usage 只读 usage-latest(index.ts 接线),这里钉形状。
import { describe, expect, it } from 'vitest'
import { setup } from './__fixtures__/bridge-kit'
import type { AccountUsage } from '../../shared/agent'

const T0 = Date.parse('2026-12-20T10:00:00Z') // 同 bridge-kit 的时钟

describe('usage.get', () => {
  it('★ 挂在 usage.read 下;还没收到过 = null', async () => {
    const { b, run } = setup({ p: ['usage.read'] })
    expect(b.api['usage.get']!.cap).toBe('usage.read')
    expect(await run('p', 'usage.get', null)).toBeNull()
  })

  it('★ 只交公开字段:窗口逐格重建,AccountUsage 的其余字段(订阅档位等)不漏', async () => {
    const { run, deps } = setup({ p: ['usage.read'] })
    const usage = {
      available: true,
      subscriptionType: 'max',
      fetchedAt: T0 - 30_000,
      windows: [
        { key: 'five_hour', label: 'Session · 5 小时', utilization: 12.5, resetsAt: '2026-12-20T12:00:00Z', internal: 'x' },
        { key: 'model:Fable', label: 'Fable · 7 天', utilization: 82, resetsAt: null }
      ]
    } as unknown as AccountUsage
    deps.usage.mockReturnValue({ usage, at: T0 - 5_000 })
    expect(await run('p', 'usage.get', null)).toEqual({
      available: true,
      windows: [
        { key: 'five_hour', label: 'Session · 5 小时', utilization: 12.5, resetsAt: '2026-12-20T12:00:00Z' },
        { key: 'model:Fable', label: 'Fable · 7 天', utilization: 82, resetsAt: null }
      ],
      fetchedAt: T0 - 30_000,
      receivedAt: T0 - 5_000,
      stale: false
    })
  })

  it('★ stale 用核心同一把尺子:5 小时窗口的重置时刻已经过去 10 分钟以上 = 过期;会话答的那份 fetchedAt 是 null', async () => {
    const { run, deps } = setup({ p: ['usage.read'] })
    const old = { available: true, subscriptionType: null, windows: [{ key: 'five_hour', label: '5h', utilization: 9, resetsAt: '2026-12-20T09:00:00Z' }] } as AccountUsage
    deps.usage.mockReturnValue({ usage: old, at: T0 })
    expect(await run('p', 'usage.get', null)).toMatchObject({ stale: true, fetchedAt: null })
  })
})

describe('workcal.day', () => {
  it('★ 挂在 workcal.read 下;不给日期 = 今天;workday 由 kind 推(补班算上班)', async () => {
    const { b, run, deps } = setup({ p: ['workcal.read'] })
    expect(b.api['workcal.day']!.cap).toBe('workcal.read')
    const today = new Date(T0)
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    expect(await run('p', 'workcal.day', {})).toEqual({
      date: ymd,
      workday: true,
      kind: 'work',
      source: 'official',
      spans: [
        { start: 600, end: 750 },
        { start: 840, end: 1140 }
      ]
    })
    expect(deps.workday).toHaveBeenLastCalledWith(T0)

    deps.workday.mockReturnValueOnce({ info: { kind: 'makeup', name: '元旦', source: 'official' }, spans: [] })
    expect(await run('p', 'workcal.day', { date: '2027-01-04' })).toMatchObject({ date: '2027-01-04', workday: true, kind: 'makeup', name: '元旦' })
    deps.workday.mockReturnValueOnce({ info: { kind: 'holiday', name: '元旦', source: 'official' }, spans: [] })
    expect(await run('p', 'workcal.day', { date: '2027-01-01' })).toMatchObject({ workday: false, kind: 'holiday' })
  })

  it('★ 给了日期:按那天本地正午去问(跨不了日),回的 date 原样', async () => {
    const { run, deps } = setup({ p: ['workcal.read'] })
    await run('p', 'workcal.day', { date: '2026-03-08' })
    const ms = deps.workday.mock.lastCall![0] as number
    const d = new Date(ms)
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours()]).toEqual([2026, 3, 8, 12])
  })

  it.each([['2026-2-1'], ['2026-02-30'], ['20260201'], [20260201], ['2026-13-01']])('★ 日期不对就拒,不悄悄换成别的日子:%s', async (date) => {
    const { run, deps } = setup({ p: ['workcal.read'] })
    await expect(run('p', 'workcal.day', { date })).rejects.toThrow('YYYY-MM-DD')
    expect(deps.workday).not.toHaveBeenCalled()
  })
})

describe('weather.today', () => {
  it('★ 挂在 weather.read 下;关了定位 / 取不到 原样交 reason', async () => {
    const { b, run, deps } = setup({ p: ['weather.read'] })
    expect(b.api['weather.today']!.cap).toBe('weather.read')
    expect(await run('p', 'weather.today', null)).toEqual({ ok: false, reason: 'off' })
    deps.weather.mockResolvedValueOnce({ ok: false, reason: 'unavailable' })
    expect(await run('p', 'weather.today', null)).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('★ 取到了:天气字段拍平 + fetchedAt,多余字段不交', async () => {
    const { run, deps } = setup({ p: ['weather.read'] })
    const weather = { city: '北京', temp: 1, condition: '晴', high: 4, low: -8, humidity: 28, wind: '西风 1级', aqi: 92, quality: '优', code: '101010100', forecast: [{ date: '2026-12-21', condition: '晴', high: 4, low: -8, notice: '多余' }] }
    deps.weather.mockResolvedValueOnce({ ok: true, weather, fetchedAt: 123 })
    expect(await run('p', 'weather.today', null)).toEqual({
      ok: true,
      city: '北京',
      temp: 1,
      condition: '晴',
      high: 4,
      low: -8,
      humidity: 28,
      wind: '西风 1级',
      aqi: 92,
      quality: '优',
      forecast: [{ date: '2026-12-21', condition: '晴', high: 4, low: -8 }],
      fetchedAt: 123
    })
  })
})
