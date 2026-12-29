import { describe, expect, it, vi } from 'vitest'
import { makeTodayWeather, parseSojson, weatherLabel, WEATHER_FAIL_TTL_MS, WEATHER_TTL_MS, type TodayWeatherDeps } from './weather-today'

// 2026-12-21 从 t.weather.sojson.com/api/weather/city/101010100 抓的真实回包(删掉了用不到的字段和后几天)。
const REAL = {
  message: 'success感谢又拍云(upyun.com)提供CDN赞助',
  status: 200,
  date: '20261221',
  time: '2026-12-21 19:26:49',
  cityInfo: { city: '北京市', citykey: '101010100', parent: '北京', updateTime: '14:45' },
  data: {
    shidu: '28%',
    pm25: 33.0,
    pm10: 49.0,
    quality: '优',
    wendu: '1.2',
    ganmao: '各类人群可自由活动',
    forecast: [
      { date: '21', high: '高温 4℃', low: '低温 -8℃', ymd: '2026-12-21', week: '星期一', sunrise: '07:32', sunset: '16:52', aqi: 92, fx: '西风', fl: '1级', type: '晴', notice: '愿你拥有比阳光明媚的心情' },
      { date: '22', high: '高温 2℃', low: '低温 -9℃', ymd: '2026-12-22', week: '星期二', aqi: 60, fx: '北风', fl: '3级', type: '多云' }
    ]
  }
}

describe('parseSojson', () => {
  it('★ 真实回包 → 结构化;城市去掉「市」,温度取整', () => {
    expect(parseSojson(REAL, '2026-12-21')).toEqual({
      city: '北京',
      temp: 1,
      condition: '晴',
      high: 4,
      low: -8,
      humidity: 28,
      wind: '西风 1级',
      aqi: 92,
      quality: '优',
      forecast: [
        { date: '2026-12-21', condition: '晴', high: 4, low: -8 },
        { date: '2026-12-22', condition: '多云', high: 2, low: -9 }
      ]
    })
  })

  it('★ 预报只给今天起的,按日期排;没有日期 / 没有天气现象的扔掉', () => {
    const f = [{ ymd: '2026-12-23', type: '小雪', high: '高温 -1℃' }, { ymd: '2026-12-21', type: '晴' }, { ymd: '2026-12-22', type: '阴' }, { type: '晴' }, { ymd: '2026-12-24' }]
    expect(parseSojson({ status: 200, cityInfo: { city: '北京市' }, data: { forecast: f } }, '2026-12-22')!.forecast).toEqual([
      { date: '2026-12-22', condition: '阴', high: null, low: null },
      { date: '2026-12-23', condition: '小雪', high: -1, low: null }
    ])
  })

  it('★ 挑 forecast 里 ymd 等于今天的那条(过了零点、数据源还没更新时第一条是昨天)', () => {
    expect(parseSojson(REAL, '2026-12-22')).toMatchObject({ condition: '多云', high: 2, low: -9, wind: '北风 3级', aqi: 60 })
  })

  it('没有今天那条就退回第一条', () => {
    expect(parseSojson(REAL, '2027-01-01')).toMatchObject({ condition: '晴' })
  })

  it('取不到的字段给 null / 空串,不编', () => {
    const j = { status: 200, cityInfo: { city: '江宁区' }, data: { forecast: [{ ymd: '2026-12-21', type: '小雨' }] } }
    expect(parseSojson(j, '2026-12-21')).toEqual({ city: '江宁区', temp: null, condition: '小雨', high: null, low: null, humidity: null, wind: '', aqi: null, quality: '', forecast: [{ date: '2026-12-21', condition: '小雨', high: null, low: null }] })
  })

  it.each([[null], [{}], [{ status: 403 }], [{ status: 200, data: {} }]])('不是一份能用的回包 = null:%j', (j) => {
    expect(parseSojson(j, '2026-12-21')).toBeNull()
  })

  it('weatherLabel 同欢迎页原来那句:「晴 1°C」;温度没有就只有天气', () => {
    const w = parseSojson(REAL, '2026-12-21')
    if (!w) throw new Error('真回包解析不出来')
    expect(weatherLabel(w)).toBe('晴 1°C')
    expect(weatherLabel({ ...w, temp: null })).toBe('晴')
  })
})

function harness(ymd: () => string = () => '2026-12-21') {
  const clock = { t: Date.parse('2026-12-21T02:00:00Z') }
  const deps = {
    prefs: vi.fn((): ReturnType<TodayWeatherDeps['prefs']> => ({ pinned: null, allowAuto: true })),
    autoDetectCode: vi.fn(async (): Promise<string | null> => '101010100'),
    fetchByCode: vi.fn(async (_code: string): Promise<unknown> => REAL),
    now: () => clock.t,
    ymd
  }
  return { get: makeTodayWeather(deps), deps, clock }
}

describe('makeTodayWeather', () => {
  it('★ 没钉城市 + 关了定位 = off,一个请求都不发', async () => {
    const { get, deps } = harness()
    deps.prefs.mockReturnValue({ pinned: null, allowAuto: false })
    expect(await get()).toEqual({ ok: false, reason: 'off' })
    expect(deps.autoDetectCode).not.toHaveBeenCalled()
    expect(deps.fetchByCode).not.toHaveBeenCalled()
  })

  it('★ 钉了城市:不管定位开关、不做 IP 定位,城市名用用户起的', async () => {
    const { get, deps } = harness()
    deps.prefs.mockReturnValue({ pinned: { name: '朝阳', code: '101010300' }, allowAuto: false })
    const r = await get()
    expect(r).toMatchObject({ ok: true, weather: { city: '朝阳', condition: '晴' } })
    expect(deps.autoDetectCode).not.toHaveBeenCalled()
    expect(deps.fetchByCode).toHaveBeenCalledWith('101010300')
  })

  it('★ 30 分钟内同一份,过了再取;同时来的几次只发一次', async () => {
    const { get, deps, clock } = harness()
    const [a, b] = await Promise.all([get(), get()])
    expect(a).toBe(b)
    expect(deps.fetchByCode).toHaveBeenCalledTimes(1)
    clock.t += WEATHER_TTL_MS - 1
    await get()
    expect(deps.fetchByCode).toHaveBeenCalledTimes(1)
    clock.t += 1
    await get()
    expect(deps.fetchByCode).toHaveBeenCalledTimes(2)
  })

  it('★ 失败只缓存 5 分钟;定位失败 / 回包坏 / 抛错都是 unavailable', async () => {
    const { get, deps, clock } = harness()
    deps.autoDetectCode.mockResolvedValueOnce(null)
    expect(await get()).toEqual({ ok: false, reason: 'unavailable' })
    clock.t += WEATHER_FAIL_TTL_MS - 1
    expect(await get()).toEqual({ ok: false, reason: 'unavailable' })
    expect(deps.autoDetectCode).toHaveBeenCalledTimes(1)
    clock.t += 1
    deps.fetchByCode.mockResolvedValueOnce({ status: 500 })
    expect(await get()).toEqual({ ok: false, reason: 'unavailable' })
    clock.t += WEATHER_FAIL_TTL_MS
    deps.fetchByCode.mockRejectedValueOnce(new Error('boom'))
    expect(await get()).toEqual({ ok: false, reason: 'unavailable' })
    clock.t += WEATHER_FAIL_TTL_MS
    expect(await get()).toMatchObject({ ok: true })
  })

  it('★ 换了钉的城市 / 过了零点,缓存当场作废', async () => {
    let day = '2026-12-21'
    const { get, deps } = harness(() => day)
    await get()
    deps.prefs.mockReturnValue({ pinned: { name: '上海', code: '101020100' }, allowAuto: true })
    await get()
    expect(deps.fetchByCode).toHaveBeenLastCalledWith('101020100')
    day = '2026-12-22'
    await get()
    expect(deps.fetchByCode).toHaveBeenCalledTimes(3)
  })
})
