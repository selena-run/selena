// 锁屏页 / 离线页:当天的角色 + 一句话 + 钟点 + 往后几天的预报。这里只排版;怎么切成段、设备上怎么自己拼见 scene-pack.ts。
//
// 钟点单独画(clock*):一天 288 个时刻只有它在变。竖版的钟那几行(CLOCK_P)整行只有钟,和当天画什么无关,
// 底图不许往那几行里画东西 —— scene.test.ts 守着。

import type { PluginWeatherDay } from '../../../../src/plugin-api'
import { cute, fontOf, heroOf, skyOf, type SceneFont } from './hero'
import { BLACK, BOLD, Canvas, DARK, GRAY, LANDSCAPE_H, LANDSCAPE_W, MEDIUM, WEEKDAYS, weatherIcon, type Measure } from './layout'
import { iconFor } from './model'
import { KINDLE_W } from './png'
import { sceneArt, type Hero, type Mood, type Sky } from './scene-art'
import { NO_DATE, SAY, SPARE } from './scene-text'

export type SceneDay = PluginWeatherDay

const parse = (ymd: string): [number, number, number] => {
  const [y, m, d] = ymd.split('-').map(Number)
  return [y, m - 1, d]
}
export const addDays = (ymd: string, n: number): string => {
  const [y, m, d] = parse(ymd)
  return new Date(Date.UTC(y, m, d + n)).toISOString().slice(0, 10)
}

export interface Scene {
  /** null = 离线包里没有今天了(太久没连电脑):不写日期,也没有预报。 */
  date: string | null
  mood: Mood
  /** 从 `date` 那天起的预报,可以是空的。 */
  days: SceneDay[]
  /** 预报下面那行小字。 */
  note: string
}

const heroFor = (s: Scene): Hero => (s.date ? heroOf(s.date) : 'blob')
const skyFor = (s: Scene): Sky => skyOf(s.days[0]?.date === s.date ? s.days[0]?.condition : undefined)
export const sceneFont = (s: Scene): SceneFont => fontOf(heroFor(s))

export function sayOf(hero: Hero, mood: Mood, sky: Sky): string {
  const t = SAY[hero][mood]
  return t[sky] ?? t.any
}
const SUB: Record<Mood, string> = { sleep: '待办和日程藏好了，解锁就回来', away: '待办和日程藏好了，插上线就回来' }

const deg = (v: number | null): string => (v === null ? '--' : String(Math.round(v)))

/** 往后几天,一天一格;今天那格描粗。 */
function forecast(c: Canvas, s: Scene, x0: number, x1: number, y: number, max: number): void {
  const list = s.days.slice(0, max)
  const w = (x1 - x0) / max
  // 预报快用完时不够排满:居中,别挤在左边
  const from = x0 + (w * (max - list.length)) / 2
  list.forEach((d, i) => {
    const cx = from + w * (i + 0.5)
    const [yy, mm, dd] = parse(d.date)
    const today = d.date === s.date
    c.raw(`<rect x="${cx - w / 2 + 5}" y="${y}" width="${w - 10}" height="112" rx="16" fill="none" stroke="${today ? BLACK : GRAY}" stroke-width="${today ? 3 : 2}"/>`)
    c.text(cx, y + 26, today ? '今天' : `周${WEEKDAYS[new Date(yy, mm, dd).getDay()]} ${dd}`, { size: 20, weight: today ? BOLD : MEDIUM, anchor: 'middle', v: 'baseline' })
    c.raw(`<g transform="translate(${cx - 24} ${y + 28})">${weatherIcon(iconFor(d.condition), 48)}</g>`)
    c.text(cx, y + 100, `${deg(d.low)} ~ ${deg(d.high)}°`, { size: 20, weight: MEDIUM, anchor: 'middle', v: 'baseline' })
  })
}

function dateText(s: Scene): string {
  if (!s.date) return NO_DATE
  const [y, m, d] = parse(s.date)
  return `${m + 1}月${d}日 星期${WEEKDAYS[new Date(y, m, d).getDay()]}`
}

const art = (s: Scene, x: number, y: number, k: number): string => `<g transform="translate(${x} ${y}) scale(${k})">${sceneArt(heroFor(s), s.mood, skyFor(s))}</g>`

// ── 竖版 ────────────────────────────────────────────────────────────────────

/** 竖版钟那几行 [y0, y1):只有钟,底图在这几行是白的。 */
export const CLOCK_P = { y0: 72, y1: 216 }

export function portraitBase(s: Scene, family: string, measure: Measure): string {
  const c = new Canvas(family, measure)
  const font = sceneFont(s)
  cute(c, font, 300, 56, dateText(s), 34)
  c.raw(art(s, 48, 222, 1.05))
  cute(c, font, 300, 594, sayOf(heroFor(s), s.mood, skyFor(s)), 36)
  c.text(300, 628, SUB[s.mood], { size: 20, fill: DARK, anchor: 'middle', v: 'baseline' })
  if (s.days.length) forecast(c, s, 20, 580, 644, 4)
  c.text(300, s.days.length ? 775 : 706, s.note, { size: s.days.length ? 16 : 20, fill: GRAY, anchor: 'middle', v: 'baseline' })
  return c.svg()
}

/** 竖版的钟,只有那几行高。 */
export function portraitClock(font: SceneFont, hhmm: string, family: string, measure: Measure): string {
  const c = new Canvas(family, measure, KINDLE_W, CLOCK_P.y1 - CLOCK_P.y0)
  cute(c, font, 300, 204 - CLOCK_P.y0, hhmm, 160)
  return c.svg()
}

// ── 横版 ────────────────────────────────────────────────────────────────────

const LCX = 210
/**
 * 横版的钟,小时和分钟各占几列(横版的一列 = 设备上的一行)。冒号钉在 LCX,归分钟那边:小时右对齐、分钟左对齐,
 * 这样两边各自换,不用 288 张都存。
 */
export const CLOCK_L = { x0: 24, xm: 199, x1: 400 }

export function landscapeBase(s: Scene, family: string, measure: Measure): string {
  const c = new Canvas(family, measure, LANDSCAPE_W, LANDSCAPE_H)
  const font = sceneFont(s)
  cute(c, font, LCX, 74, dateText(s), 32)
  c.raw(`<path d="M44 240H384" stroke="${GRAY}" stroke-width="3" stroke-dasharray="1 11" stroke-linecap="round"/>`)
  const say = sayOf(heroFor(s), s.mood, skyFor(s))
  const [a, b] = say.length > 11 && say.includes('，') ? say.split('，') : [say, '']
  cute(c, font, LCX, 300, a, 32)
  if (b) cute(c, font, LCX, 344, b, 32)
  c.text(LCX, b ? 384 : 340, SUB[s.mood], { size: 20, fill: DARK, anchor: 'middle', v: 'baseline' })
  if (s.days.length) forecast(c, s, 28, 772, 428, 5)
  c.text(400, s.days.length ? 574 : 490, s.note, { size: s.days.length ? 16 : 20, fill: GRAY, anchor: 'middle', v: 'baseline' })
  c.raw(art(s, 398, 116, 0.79))
  return c.svg()
}

/** 横版的钟,只画小时或只画分钟(带冒号);整张 800×600,白底,盖到底图上时取深的那个。 */
export function landscapeClock(font: SceneFont, part: 'h' | 'm', v: string, family: string, measure: Measure): string {
  const c = new Canvas(family, measure, LANDSCAPE_W, LANDSCAPE_H)
  const size = font === 'k' ? 120 : 138
  // 站酷的冒号窄,霞鹜的字宽里自带空
  const gap = 0.13 * size
  if (part === 'h') cute(c, font, LCX - gap, 204, v, size, 'end')
  else {
    cute(c, font, LCX, 204, ':', size)
    cute(c, font, LCX + gap, 204, v, size, 'start')
  }
  return c.svg()
}

// ── 死图 ────────────────────────────────────────────────────────────────────
//
// 离线包拼不出来时用的(还没推过、这台显示不了),跟设备脚本一起部署(device/dash/away/,tools/render-away.ts 画)。
// 锁屏和断开共用;不知道会挂多久,所以不写时间、日期、天气。

const SPARE_SUB = '待办和日程藏好了，电脑回来就恢复'

export function sparePortrait(family: string, measure: Measure): string {
  const c = new Canvas(family, measure)
  c.raw(`<g transform="translate(48 180) scale(1.05)">${sceneArt('blob', 'sleep', 'plain')}</g>`)
  cute(c, 'l', 300, 580, SPARE, 40)
  c.text(300, 624, SPARE_SUB, { size: 22, fill: DARK, anchor: 'middle', v: 'baseline' })
  return c.svg()
}

export function spareLandscape(family: string, measure: Measure): string {
  const c = new Canvas(family, measure, LANDSCAPE_W, LANDSCAPE_H)
  c.raw(`<g transform="translate(160 80)">${sceneArt('blob', 'sleep', 'plain')}</g>`)
  cute(c, 'l', 400, 456, SPARE, 40)
  c.text(400, 500, SPARE_SUB, { size: 22, fill: DARK, anchor: 'middle', v: 'baseline' })
  return c.svg()
}
