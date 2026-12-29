import { beforeAll, describe, expect, it } from 'vitest'
import { buddyLines, momentOf } from './buddy'
import { heroOf } from './hero'
import { dashSvg, dashSvgLandscape, LANDSCAPE_H, LANDSCAPE_W, MSG_STRIP } from './layout'
import type { DashEvent, DashModel, DashTodo, DashWeather } from './model'
import { KINDLE_H, KINDLE_W } from './png'
import type { Raster } from './raster'
import { SAMPLE_FULL } from './samples'
import { PEEK_HALF } from './scene-art'
import { sceneRaster } from './scene-samples'
import { BUDDY, HERO_ORDER } from './scene-text'

let ra: Raster
beforeAll(async () => {
  ra = await sceneRaster()
}, 60_000)

const todos = (n: number, done = 0): DashTodo[] => Array.from({ length: n }, (_, i) => ({ text: `写第 ${i} 份年度总结的提纲,顺便对口径`, due: i % 2 ? '15:00' : undefined, done: i < done || undefined }))
const events = (n: number, phase: DashEvent['phase'] = 'upcoming'): DashEvent[] => Array.from({ length: n }, (_, i) => ({ start: '10:00', end: '11:00', title: `第 ${i} 场支付网关限流方案评审`, location: '3F 大会议室', phase }))
const weather = (condition: string, icon: DashWeather['icon'], o: Partial<DashWeather> = {}): DashWeather => ({ city: '北京', temp: -12, condition, icon, high: -8, low: -15, details: ['湿度 22%', '空气 优', '西北风 2级'], ...o })
const WEATHERS = [weather('晴', 'sunny'), weather('多云', 'partly_cloudy'), weather('小雨', 'rain'), weather('小雪', 'snow')]
const DATES = ['2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29']
const base: DashModel = { date: DATES[0], updated: '14:20', weather: WEATHERS[0], todos: todos(5), events: events(3), quotas: SAMPLE_FULL.quotas }

const FORMS = [
  { name: '竖', draw: dashSvg, w: KINDLE_W, h: KINDLE_H },
  { name: '横', draw: dashSvgLandscape, w: LANDSCAPE_W, h: LANDSCAPE_H }
] as const
type Form = (typeof FORMS)[number]
const svg = (f: Form, m: DashModel): string => f.draw(m, ra.family, ra.measure)
/** 露头的带一个裁剪框,坐着的没有;气泡是唯一用 2.5 描边的。 */
const kind = (s: string): 'peek' | 'sit' | 'none' => (s.includes('clipPath id="buddy"') ? 'peek' : /<g transform="translate\([^)]*\) scale\(/.test(s) ? 'sit' : 'none')
const says = (s: string): string => [...s.matchAll(/<text [^>]*font-family="[^>]*>([^<]*)</g)].map((x) => x[1]).join('')

describe('放得下就坐,放不下就露头,都不挡别的', () => {
  it('四个角色各来空、半满、排满,天气和有没有备注 / 额度错开轮:天气那行以下,原来有墨的地方一个像素都没变;msg.sh 那条边是白的', () => {
    // 排满那档不去掉额度:竖版待办最多 8 行,没有额度就又有空白坐了
    const extras: Partial<DashModel>[] = [{}, { note: '周五前定下 NAS 备份方案' }, { quotas: [] }]
    const counts = [[3, 2], [7, 5], [12, 12]]
    DATES.forEach((date, d) =>
      counts.forEach(([nt, ne], i) => {
        const m: DashModel = { ...base, date, weather: WEATHERS[(d + i) % 4], todos: todos(nt), events: events(ne), ...(i === 2 ? extras[d % 2] : extras[(d + i) % 3]) }
        for (const f of FORMS) {
          const on = svg(f, { ...m, buddy: true })
          const k = kind(on)
          const what = `${f.name} 待办${nt} 日程${ne} ${heroOf(date)} ${m.weather?.condition} ${k}`
          if (i !== 1) expect(k, what).toBe(i ? 'peek' : 'sit')
          const [a, b] = [ra.gray(svg(f, m), f.w, f.h), ra.gray(on, f.w, f.h)]
          for (let j = 0; j < a.length; j++) {
            const [x, y] = [j % f.w, Math.floor(j / f.w)]
            if (b[j] !== 255 && (f.name === '竖' ? y >= KINDLE_H - MSG_STRIP : x < MSG_STRIP || x >= f.w - MSG_STRIP)) throw new Error(`${what}:画到了 msg.sh 那条边 (${x}, ${y})`)
            // 168 以上是表头和天气(露头时重排过);横线本来就让脚和爪子压着
            if (y < 168 || a[j] === 255 || a[j] === b[j] || isRule(a, f.w, x, y)) continue
            throw new Error(`${what}:(${x}, ${y}) 从 ${a[j]} 变成 ${b[j]}`)
          }
        }
      })
    )
  }, 60_000)

  /** 这一点在一条横线上:往左或往右连着 40px 都是黑的。 */
  function isRule(g: Uint8Array, w: number, x: number, y: number): boolean {
    let l = x
    let r = x
    while (l > 0 && g[y * w + l - 1] < 128) l--
    while (r < w - 1 && g[y * w + r + 1] < 128) r++
    return r - l > 60
  }

  it('露头时天气让出宽度:城市、天气、高低温都在,细节少写;字不伸到角色那里', () => {
    for (const f of FORMS) {
      const m: DashModel = { ...base, todos: todos(12), events: events(12) }
      const s = svg(f, { ...m, buddy: true })
      expect(kind(s), f.name).toBe('peek')
      expect(s).toContain('>北京 · 晴<')
      expect(s).toContain('>-15° ~ -8°')
      expect(s).not.toContain('西北风')
      const [, cx, k] = (/<g transform="translate\(([\d.]+) [^)]*\) scale\(([\d.]+)\)"><clipPath/.exec(s) ?? []).map(Number)
      const left = cx - PEEK_HALF * k
      for (const [, x, size, t] of s.matchAll(/<text x="([\d.]+)" y="[\d.]+" font-size="(\d+)"[^>]*>([^<]*(?:北京|~)[^<]*)</g)) expect(Number(x) + ra.measure(t, Number(size), 700), t).toBeLessThanOrEqual(left)
    }
  })

  it('要紧的放不下、或者没有天气:不露头,天气一项不少', () => {
    const full = { ...base, todos: todos(12), events: events(12), buddy: true as const }
    const long = { ...full, weather: weather('雷阵雨伴有冰雹', 'thunder', { city: '克孜勒苏柯尔克孜' }) }
    expect(kind(svg(FORMS[0], { ...full, weather: weather('小雪', 'snow') })), '零下两位数、放不下就小一号').toBe('peek')
    // 温度取不到、拿存着的预报顶上时,「几点的预报」也算要紧的
    const stale = { ...full, weather: weather('小雨', 'rain', { temp: null, details: ['12-25 23:50 的预报'] }) }
    expect(kind(svg(FORMS[0], long))).toBe('none')
    expect(kind(svg(FORMS[0], stale))).toBe('none')
    expect(svg(FORMS[0], stale)).toContain('12-25 23:50 的预报')
    for (const f of FORMS) {
      const s = svg(f, { ...full, weather: null, weatherNote: '天气暂时取不到' })
      expect(kind(s)).toBe('none')
      expect(s).toContain('天气暂时取不到')
    }
  })

  it('没有天气也能坐着说话;坐着时天气一项不少', () => {
    for (const f of FORMS) {
      const none = svg(f, { ...base, todos: [], events: [], weather: null, weatherNote: 'x', buddy: true })
      expect(kind(none)).toBe('sit')
      expect(says(none)).toBe(BUDDY.cat.free)
      const s = svg(f, { ...base, todos: todos(3), events: events(2), buddy: true })
      expect(kind(s)).toBe('sit')
      const row = (v: string): string | undefined => /<text [^>]*>([^<]*~[^<]*)</.exec(v)?.[1]
      expect(row(s)).toBe(row(svg(f, { ...base, todos: todos(3), events: events(2) })))
    }
  })
})

describe('说哪句', () => {
  const m = (o: Partial<DashModel>): DashModel => ({ ...base, quotas: [], ...o })
  const quota = (pct: number, detail = '已用'): DashModel['quotas'] => [{ name: 'Claude 5 小时', pct, detail }]
  it.each([
    ['平时', m({}), 'any'],
    ['有一场正在开', m({ events: [...events(1, 'ended'), ...events(1, 'current')] }), 'meeting'],
    ['全天的日程不算在开会', m({ events: [{ start: '', title: '述职周', allDay: true, phase: 'current' }] }), 'any'],
    ['日程走完,待办还有', m({ events: events(2, 'ended') }), 'eventsDone'],
    ['日程走完,待办也没了', m({ events: events(2, 'ended'), todos: todos(2, 2) }), 'allDone'],
    ['待办清空,后面还有日程', m({ todos: todos(2, 2) }), 'todosDone'],
    ['什么都没有', m({ todos: [], events: [] }), 'free'],
    ['额度快用完,压过开会', m({ quotas: quota(90), events: events(1, 'current') }), 'quota'],
    ['额度还够', m({ quotas: quota(89) }), 'any'],
    ['额度高但数据旧了', m({ quotas: quota(96, '已用 96% · 数据旧了') }), 'any']
  ])('%s', (_n, model, want) => expect(momentOf(model)).toBe(want))

  it('每句最多两行,一行最多 6 个字', () => {
    for (const h of HERO_ORDER) {
      for (const v of Object.values(BUDDY[h])) {
        for (const t of typeof v === 'string' ? [v] : (Object.values(v) as string[])) for (const l of t.split(/(?<=，)/)) expect(Array.from(l).length, t).toBeLessThanOrEqual(6)
        expect(JSON.stringify(v)).not.toMatch(/，[^"]*，/)
      }
    }
  })

  it('跟着天气换说法', () => {
    const at = (w: DashWeather | null): string => buddyLines(m({ date: '2026-12-27', weather: w })).join('')
    expect(at(WEATHERS[2])).toBe('下雨啦，出门带上伞')
    expect(at(null)).toBe('慢慢来，不着急')
  })
})
