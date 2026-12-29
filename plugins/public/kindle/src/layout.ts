// 看板模型 → 600×800 的 SVG。版面照 reference/render.py(那张在真机上显示过的 dash.png)一块一块移过来,
// 坐标、字号、字重、行高都沿用,只改了两处:
//  · 最底下 20px(y ≥ 780)一律不放东西 —— msg.sh 在那一行打状态字,参考版的备注行被盖掉了一半(README §3.2);
//  · 天气第二行没有降水概率(核心的天气源不给),换成湿度 / 空气 / 风。
//
// 量字宽靠注入的 `measure`(子进程里是 resvg 现量的),单测可以塞一个按字数估的假量具。

import { drawPeek, drawSit, PEEK_SIZES, peekLeft, type Ledge, type Room } from './buddy'
import type { DashEvent, DashIcon, DashModel, DashQuota, DashTodo, DashWeather } from './model'
import { KINDLE_H as H, KINDLE_W as W } from './png'
import { xmlEscape } from './raster'

export type Measure = (text: string, size: number, weight?: number) => number

/** 一栏的左右边(各区块都只在这两条线之间画)。 */
export interface Col {
  x0: number
  x1: number
}

export const M = 20
export const BLACK = '#000'
export const DARK = '#444'
export const GRAY = '#777'
export const RULE = 3
export const THIN = 2
export const REGULAR = 400
export const MEDIUM = 500
export const BOLD = 700
/** 能画到的最低处:下面 20px 归 msg.sh,再留 2px 缝。 */
export const BOTTOM = H - 22
/** 两栏之间、两格额度之间的缝。 */
export const COL_GAP = 28
export const WEEKDAYS = '日一二三四五六'

export interface TextOpts {
  size: number
  weight?: number
  fill?: string
  /** 横向:start 左对齐 / end 右对齐 / middle 居中。 */
  anchor?: 'start' | 'end' | 'middle'
  /** 纵向:middle = y 是字的中线(Pillow 的 *m),baseline = y 是基线(Pillow 的 *s)。 */
  v?: 'middle' | 'baseline'
}

export class Canvas {
  readonly parts: string[] = []
  constructor(
    readonly family: string,
    readonly measure: Measure,
    readonly width = W,
    readonly height = H
  ) {}

  rect(x0: number, y0: number, x1: number, y1: number, fill = BLACK): void {
    this.parts.push(`<rect x="${r(x0)}" y="${r(y0)}" width="${r(x1 - x0)}" height="${r(y1 - y0)}" fill="${fill}"/>`)
  }

  raw(s: string): void {
    this.parts.push(s)
  }

  text(x: number, y: number, s: string, o: TextOpts): void {
    if (!s) return
    const attrs = [`x="${r(x)}"`, `y="${r(y)}"`, `font-size="${o.size}"`, `font-weight="${o.weight ?? REGULAR}"`, `fill="${o.fill ?? BLACK}"`]
    if (o.anchor && o.anchor !== 'start') attrs.push(`text-anchor="${o.anchor}"`)
    if ((o.v ?? 'middle') === 'middle') attrs.push('dominant-baseline="central"')
    this.parts.push(`<text ${attrs.join(' ')} xml:space="preserve">${xmlEscape(s)}</text>`)
  }

  w(s: string, size: number, weight = REGULAR): number {
    return this.measure(s, size, weight)
  }

  /** 超宽就截断加「…」。二分找最长的前缀,每一步现量一次。 */
  fit(s: string, size: number, weight: number, maxW: number): string {
    if (maxW <= 0) return ''
    if (this.w(s, size, weight) <= maxW) return s
    const chars = Array.from(s)
    let lo = 0
    let hi = chars.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (this.w(chars.slice(0, mid).join('').trimEnd() + '…', size, weight) <= maxW) lo = mid
      else hi = mid - 1
    }
    return lo ? chars.slice(0, lo).join('').trimEnd() + '…' : ''
  }

  svg(): string {
    const { width: w, height: h } = this
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="${xmlEscape(this.family)}"><rect width="${w}" height="${h}" fill="#fff"/>${this.parts.join('')}</svg>`
  }
}

export const r = (n: number): string => String(Math.round(n * 100) / 100)

// ── 天气图标(几何画的;墨水屏规格不许 emoji / 图标字体)─────────────────────────────

/**
 * 云 = 三个圆 + 圆角底座的并集,只描外轮廓:先整片涂黑、描一圈 2×线宽的黑边,再把同样的形状涂白盖回去,
 * 剩下的就是外面那一圈。白的那层同时遮住背后的太阳。
 */
function cloud(s: number, ox: number, oy: number, scale: number, lw: number): string {
  const shapes: string[] = []
  const c = (cx: number, cy: number, rad: number): void => {
    shapes.push(`<circle cx="${r((ox + cx * scale) * s)}" cy="${r((oy + cy * scale) * s)}" r="${r(rad * scale * s)}"/>`)
  }
  c(0.3, 0.6, 0.16)
  c(0.52, 0.46, 0.22)
  c(0.73, 0.6, 0.15)
  const x0 = (ox + 0.14 * scale) * s
  const y0 = (oy + 0.56 * scale) * s
  const x1 = (ox + 0.88 * scale) * s
  const y1 = (oy + 0.76 * scale) * s
  shapes.push(`<rect x="${r(x0)}" y="${r(y0)}" width="${r(x1 - x0)}" height="${r(y1 - y0)}" rx="${r((y1 - y0) / 2)}"/>`)
  const all = shapes.join('')
  return `<g fill="${BLACK}" stroke="${BLACK}" stroke-width="${r(lw * 2)}">${all}</g><g fill="#fff">${all}</g>`
}

function sun(s: number, cx: number, cy: number, rad: number, lw: number): string {
  const out = [`<circle cx="${r(cx * s)}" cy="${r(cy * s)}" r="${r(rad * s - lw / 2)}" fill="none" stroke="${BLACK}" stroke-width="${r(lw)}"/>`]
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4
    const r0 = (rad + 0.07) * s
    const r1 = (rad + 0.17) * s
    out.push(`<line x1="${r(cx * s + r0 * Math.cos(a))}" y1="${r(cy * s + r0 * Math.sin(a))}" x2="${r(cx * s + r1 * Math.cos(a))}" y2="${r(cy * s + r1 * Math.sin(a))}" stroke="${BLACK}" stroke-width="${r(lw)}" stroke-linecap="round"/>`)
  }
  return out.join('')
}

export function weatherIcon(kind: DashIcon, size: number): string {
  const s = size
  const lw = Math.max(2, 0.045 * s)
  const line = (x1: number, y1: number, x2: number, y2: number): string =>
    `<line x1="${r(x1 * s)}" y1="${r(y1 * s)}" x2="${r(x2 * s)}" y2="${r(y2 * s)}" stroke="${BLACK}" stroke-width="${r(lw)}" stroke-linecap="round"/>`
  const dot = (x: number, y: number): string => `<circle cx="${r(x * s)}" cy="${r(y * s)}" r="${r(0.035 * s)}" fill="${BLACK}"/>`
  switch (kind) {
    case 'sunny':
      return sun(s, 0.5, 0.5, 0.22, lw)
    case 'partly_cloudy':
      return sun(s, 0.36, 0.36, 0.15, lw) + cloud(s, 0.2, 0.2, 0.8, lw)
    case 'rain':
      return cloud(s, 0, -0.14, 1, lw) + [0.32, 0.5, 0.68].map((x) => line(x, 0.7, x - 0.08, 0.9)).join('')
    case 'snow':
      return cloud(s, 0, -0.14, 1, lw) + ([[0.3, 0.74], [0.5, 0.74], [0.7, 0.74], [0.4, 0.88], [0.6, 0.88]] as const).map(([x, y]) => dot(x, y)).join('')
    case 'sleet':
      return cloud(s, 0, -0.14, 1, lw) + line(0.3, 0.7, 0.22, 0.9) + line(0.62, 0.7, 0.54, 0.9) + dot(0.46, 0.76) + dot(0.78, 0.76)
    case 'fog':
      return cloud(s, 0, -0.14, 1, lw) + line(0.18, 0.74, 0.82, 0.74) + line(0.28, 0.86, 0.72, 0.86)
    case 'thunder': {
      const pts = [[0.54, 0.62], [0.4, 0.8], [0.5, 0.8], [0.44, 0.96], [0.62, 0.74], [0.52, 0.74], [0.58, 0.62]].map(([x, y]) => `${r(x * s)},${r(y * s)}`).join(' ')
      return cloud(s, 0, -0.14, 1, lw) + `<polygon points="${pts}" fill="${BLACK}"/>`
    }
    default:
      return cloud(s, 0, 0, 1, lw)
  }
}

// ── 各区块 ─────────────────────────────────────────────────────────────────────

const HEADER_H = 32
interface Heading {
  title: string
  meta: string
}
const todosHeading = (t: DashTodo[]): Heading => ({ title: '今日待办', meta: t.length ? `${t.filter((x) => x.done).length}/${t.length} 完成` : '' })
const eventsHeading = (e: DashEvent[]): Heading => ({ title: '今日日程', meta: e.length ? `${e.length} 项 · 剩 ${e.filter((x) => x.phase !== 'ended').length}` : '' })

/** 标题条里那条粗横线在哪;标题和小字挤满了时 x1 ≤ x0。 */
function headingRule(c: Canvas, col: Col, y: number, { title, meta }: Heading): Ledge {
  return { x0: col.x0 + c.w(title, 24, BOLD) + 12, x1: meta ? col.x1 - c.w(meta, 20, MEDIUM) - 12 : col.x1, y: y + HEADER_H / 2 - Math.floor(RULE / 2) }
}

/** 标题 + 粗横线 + 右侧小字。返回占用高度。 */
export function sectionHeader(c: Canvas, col: Col, y: number, title: string, meta: string): number {
  const cy = y + HEADER_H / 2
  c.text(col.x0, cy, title, { size: 24, weight: BOLD })
  if (meta) c.text(col.x1, cy, meta, { size: 20, weight: MEDIUM, fill: DARK, anchor: 'end' })
  const rule = headingRule(c, col, y, { title, meta })
  if (rule.x1 > rule.x0) c.rect(rule.x0, rule.y, rule.x1, rule.y + RULE)
  return HEADER_H
}

export function drawHeader(c: Canvas, m: DashModel, col: Col, y: number): number {
  const [yy, mm, dd] = m.date.split('-').map(Number)
  const wd = WEEKDAYS[new Date(yy, mm - 1, dd).getDay()]
  const base = y + 34
  c.text(col.x0, base, `${yy}年${mm}月${dd}日 星期${wd}`, { size: 30, weight: BOLD, v: 'baseline' })
  c.text(col.x1, base, `更新于 ${m.updated}`, { size: 20, fill: DARK, anchor: 'end', v: 'baseline' })
  const ry = base + 12
  c.rect(col.x0, ry, col.x1, ry + RULE)
  return ry + RULE
}

export const fmtTemp = (v: number | null): string => (v === null ? '--' : `${Math.round(v)}°`)

const WEATHER_ICON = 70
export const weatherHeight = (m: DashModel): number => (m.weather ? 74 : 36)

/** 图标和大字温度右边那两行:从哪开始、第一行写什么、第二行打头的(低温 ~ 高温)。 */
function weatherText(c: Canvas, w: DashWeather, col: Col): { tx: number; cx: number; line1: string; range: string[] } {
  const tx = col.x0 + WEATHER_ICON + 8
  return {
    tx,
    cx: tx + c.w(fmtTemp(w.temp), 58, BOLD) + 22,
    line1: [w.city, w.condition].filter(Boolean).join(' · '),
    // 国内天气的习惯:低温 ~ 高温
    range: w.low !== null && w.high !== null ? [`${fmtTemp(w.low)} ~ ${fmtTemp(w.high)}`] : []
  }
}

/** 收窄到这一栏里,天气的要紧部分还放得下吗(少几项细节不算;温度取不到时「几点的预报」算要紧的)。 */
function weatherFits(c: Canvas, w: DashWeather, col: Col): boolean {
  const { cx, line1, range } = weatherText(c, w, col)
  const need = w.temp === null ? [...range, ...w.details.slice(0, 1)] : range
  return Math.max(c.w(line1, 26, BOLD), c.w(need.join(' · '), 22)) <= col.x1 - cx
}

export function drawWeather(c: Canvas, m: DashModel, col: Col, y: number): number {
  const w = m.weather
  const h = weatherHeight(m)
  if (!w) {
    c.text(col.x0, y + 18, m.weatherNote ?? '', { size: 20, fill: DARK })
    return y + h
  }
  const icon = WEATHER_ICON
  c.raw(`<g transform="translate(${col.x0 - 4} ${y + (h - icon) / 2})">${weatherIcon(w.icon, icon)}</g>`)
  const { tx, cx, line1, range } = weatherText(c, w, col)
  c.text(tx, y + h / 2, fmtTemp(w.temp), { size: 58, weight: BOLD })
  const maxW = col.x1 - cx
  c.text(cx, y + 20, c.fit(line1, 26, BOLD, maxW), { size: 26, weight: BOLD })
  const parts = [...range]
  // 细节一项一项往上加,放不下的整项不要 —— 截成「西…」半个词比少一项更难读
  for (const d of w.details) {
    if (c.w([...parts, d].join(' · '), 22) > maxW) break
    parts.push(d)
  }
  c.text(cx, y + 54, c.fit(parts.join(' · '), 22, REGULAR, maxW), { size: 22 })
  return y + h
}

export const TODO_ROW = 32

/** `s` 是框的边长;22 是竖版原来的尺寸,大字版式按比例放大(勾的折线跟着缩放)。 */
export function checkbox(c: Canvas, x: number, cy: number, done: boolean, s = 22): void {
  const y0 = cy - s / 2
  const k = s / 22
  c.raw(`<rect x="${r(x + 1.5)}" y="${r(y0 + 1.5)}" width="${s - 3}" height="${s - 3}" fill="none" stroke="${BLACK}" stroke-width="3"/>`)
  if (done) c.raw(`<polyline points="${r(x + 4 * k)},${r(y0 + 11 * k)} ${r(x + 9 * k)},${r(y0 + 16 * k)} ${r(x + 18 * k)},${r(y0 + 5 * k)}" fill="none" stroke="${BLACK}" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>`)
}

/** 待办行的字号 / 行高。默认就是竖版原来那套;「专注」版式用大一号的。 */
export interface TodoLook {
  row: number
  /** 标题字号;钟点、「逾期」、「+N 项」比它小 2。 */
  font: number
  box: number
}
export const TODO_LOOK: TodoLook = { row: TODO_ROW, font: 22, box: 22 }

export function drawTodos(c: Canvas, todos: DashTodo[], col: Col, y: number, availH: number, maxRows: number, look: TodoLook = TODO_LOOK): number {
  const { row, font, box } = look
  const small = font - 2
  const head = todosHeading(todos)
  y += sectionHeader(c, col, y, head.title, head.meta)
  y += 4
  if (!todos.length) {
    c.text(col.x0, y + row / 2, '今天没有待办', { size: font, fill: DARK })
    return y + row
  }
  const rows = Math.max(1, Math.min(maxRows, Math.floor((availH - 36) / row)))
  const shown = todos.length <= rows ? todos : todos.slice(0, rows - 1)
  const hidden = todos.slice(shown.length)
  const indent = box + 12
  for (const t of shown) {
    const cy = y + row / 2
    const done = Boolean(t.done)
    const overdue = Boolean(t.overdue) && !done
    checkbox(c, col.x0, cy, done, box)
    const tx = col.x0 + indent
    let right = col.x1
    if (overdue) {
      const lab = '逾期'
      const lw = c.w(lab, small, BOLD) + 14
      const lh = small + 8
      c.raw(`<rect x="${r(right - lw)}" y="${r(cy - lh / 2)}" width="${r(lw)}" height="${lh}" rx="4" fill="${BLACK}"/>`)
      c.text(right - lw / 2, cy, lab, { size: small, weight: BOLD, fill: '#fff', anchor: 'middle' })
      right -= lw + 10
    }
    if (t.due && !done) {
      const wt = overdue ? BOLD : MEDIUM
      c.text(right, cy, t.due, { size: small, weight: wt, fill: overdue ? BLACK : DARK, anchor: 'end' })
      right -= c.w(t.due, small, wt) + 14
    }
    const wt = overdue ? BOLD : REGULAR
    const text = c.fit(t.text, font, wt, right - tx)
    c.text(tx, cy, text, { size: font, weight: wt, fill: done ? GRAY : BLACK })
    if (done) c.rect(tx, cy, tx + c.w(text, font, wt), cy + THIN, GRAY)
    y += row
  }
  if (hidden.length) {
    const hd = hidden.filter((t) => t.done).length
    let msg = `+${hidden.length} 项`
    if (hd === hidden.length) msg += '(均已完成)'
    else if (hd) msg += `(${hd} 项已完成)`
    c.text(col.x0 + indent, y + row / 2, msg, { size: small, weight: MEDIUM, fill: DARK })
    y += row
  }
  return y
}

export const EVENT_ROW = 30

export function eventsHeight(events: DashEvent[], maxRows: number): number {
  const n = events.length ? Math.min(events.length, maxRows) : 1
  return 32 + 4 + n * EVENT_ROW
}

/** `startOnly`:时间列只写开始时刻(横版右栏窄,省下的宽度给标题)。 */
export function drawEvents(c: Canvas, events: DashEvent[], col: Col, y: number, maxRows: number, startOnly = false): number {
  const head = eventsHeading(events)
  y += sectionHeader(c, col, y, head.title, head.meta)
  y += 4
  if (!events.length) {
    c.text(col.x0, y + EVENT_ROW / 2, '今天没有日程', { size: 22, fill: DARK })
    return y + EVENT_ROW
  }
  let shown: DashEvent[]
  if (events.length <= maxRows) {
    shown = events
  } else {
    // 放不下时:先丢最早的已结束日程,仍放不下再截掉末尾,最后一行留给「另 N 项」
    const slots = maxRows - 1
    const drop = new Set<number>()
    for (let i = 0; i < events.length; i++) {
      if (events.length - drop.size <= slots) break
      if (events[i].phase === 'ended') drop.add(i)
    }
    shown = events.filter((_, i) => !drop.has(i)).slice(0, slots)
  }
  const hidden = events.filter((e) => !shown.includes(e))
  const timeW = startOnly ? Math.max(c.w('00:00', 20, MEDIUM), c.w('全天', 20, MEDIUM)) : c.w('00:00–00:00', 20, MEDIUM)
  for (const e of shown) {
    const cy = y + EVENT_ROW / 2
    const ended = e.phase === 'ended'
    const current = e.phase === 'current'
    const ink = ended ? GRAY : BLACK
    let x = col.x0
    if (current) c.raw(`<polygon points="${x},${cy - 8} ${x + 10},${cy} ${x},${cy + 8}" fill="${BLACK}"/>`)
    x += 14
    const tstr = e.allDay ? '全天' : e.end && !startOnly ? `${e.start}–${e.end}` : e.start
    c.text(x, cy, tstr, { size: 20, weight: current ? BOLD : MEDIUM, fill: ink })
    x += timeW + 14
    let right = col.x1
    if (e.location) {
      const loc = c.fit(e.location, 20, REGULAR, 150)
      c.text(right, cy, loc, { size: 20, fill: ended ? GRAY : DARK, anchor: 'end' })
      right -= c.w(loc, 20) + 14
    }
    const wt = current ? BOLD : REGULAR
    c.text(x, cy, c.fit(e.title, 22, wt, right - x), { size: 22, weight: wt, fill: ink })
    y += EVENT_ROW
  }
  if (hidden.length) {
    const he = hidden.filter((e) => e.phase === 'ended').length
    let msg = `另 ${hidden.length} 项`
    if (he === hidden.length) msg += '(均已结束)'
    else if (he) msg += `(${he} 项已结束)`
    c.text(col.x0 + 14, y + EVENT_ROW / 2, msg, { size: 20, weight: MEDIUM, fill: DARK })
    y += EVENT_ROW
  }
  return y
}

export const QUOTA_H = RULE + 8 + 84

/**
 * 额度说明里的「数据旧了」挪到最前:格子窄、放不下时截掉的是重置时间,不是「这个数是旧的」——
 * 后者被截成「…」,人会照着一个早就重置过的百分比做决定。不旧时原样返回。
 */
export function staleFirst(detail: string): string {
  const parts = detail.split(' · ')
  if (!parts.includes('数据旧了')) return detail
  return ['数据旧了', ...parts.filter((p) => p !== '数据旧了')].join(' · ')
}

export function drawQuotas(c: Canvas, quotas: DashQuota[], col: Col, y: number): number {
  // 版面紧,额度区不单独放标题条,条目名本身写清楚
  c.rect(col.x0, y, col.x1, y + RULE)
  y += RULE + 8
  const qs = quotas.slice(0, 2)
  const colW = (col.x1 - col.x0 - COL_GAP * (qs.length - 1)) / qs.length
  qs.forEach((q, i) => {
    const x0 = col.x0 + i * (colW + COL_GAP)
    const x1 = x0 + colW
    const pctS = `${Math.round(q.pct)}%`
    c.text(x1, y + 14, pctS, { size: 26, weight: BOLD, anchor: 'end' })
    c.text(x0, y + 14, c.fit(q.name, 22, BOLD, colW - c.w(pctS, 26, BOLD) - 10), { size: 22, weight: BOLD })
    // 进度条:3px 黑框 + 黑色填充,中间留 2px 白缝(墨水屏上更清楚)
    const by0 = y + 32
    const by1 = y + 52
    c.raw(`<rect x="${r(x0 + 1.5)}" y="${r(by0 + 1.5)}" width="${r(x1 - x0 - 3)}" height="${r(by1 - by0 - 3)}" fill="none" stroke="${BLACK}" stroke-width="3"/>`)
    const fw = ((x1 - x0 - 10) * Math.max(0, Math.min(q.pct, 100))) / 100
    if (fw >= 1) c.rect(x0 + 5, by0 + 5, x0 + 5 + fw, by1 - 5)
    c.text(x0, y + 70, c.fit(staleFirst(q.detail), 20, REGULAR, colW), { size: 20, fill: DARK })
  })
  return y + 84
}

export const NOTE_H = 36

export function drawNote(c: Canvas, note: string, col: Col, y: number): void {
  c.rect(col.x0, y, col.x1, y + THIN)
  c.text(col.x0, y + 19, c.fit(note, 20, MEDIUM, col.x1 - col.x0), { size: 20, weight: MEDIUM })
}

export interface LayoutOpts {
  maxTodos?: number
  maxEvents?: number
}

/**
 * 天气那一行,连同今天的角色(m.buddy)。别的区块都排完了才画:有空白(`rooms`,挨个试)角色就坐在那里,
 * 都不够才趴到天气下面那条标题横线(`ledge`)上,天气让出它的宽度 —— 细节少写几项;连要紧的都放不下就不画角色。
 */
function drawWeatherAndBuddy(c: Canvas, m: DashModel, col: Col, y: number, rooms: Room[], ledge: Ledge): void {
  const sitting = m.buddy && rooms.some((room) => drawSit(c, m, room))
  if (m.buddy && !sitting && m.weather) {
    for (const k of PEEK_SIZES) {
      const left = peekLeft(ledge, y, k)
      if (left === null) continue
      const narrow = { x0: col.x0, x1: left - 8 }
      if (!weatherFits(c, m.weather, narrow)) continue
      drawPeek(c, m, ledge, k)
      drawWeather(c, m, narrow, y)
      return
    }
  }
  drawWeather(c, m, col, y)
}

/** 整张看板。`family` 是字体家族名(SVG 根上写一次,各段文字继承)。 */
export function dashSvg(m: DashModel, family: string, measure: Measure, o: LayoutOpts = {}): string {
  const c = new Canvas(family, measure)
  const full: Col = { x0: M, x1: W - M }
  const maxTodos = o.maxTodos ?? 8
  const maxEvents = o.maxEvents ?? 5
  const weatherY = drawHeader(c, m, full, 8) + 6
  const todosY = weatherY + weatherHeight(m) + 6
  const noteY = m.note ? BOTTOM - NOTE_H : BOTTOM
  let below = 8 + eventsHeight(m.events, maxEvents)
  if (m.quotas.length) below += 8 + QUOTA_H
  const y = drawTodos(c, m.todos, full, todosY, noteY - 6 - below - todosY, maxTodos)
  // 日程、额度贴底排,待办区多出来的空白留在待办下方
  const eventsY = Math.max(noteY - 6 - below, y) + 8
  const yb = drawEvents(c, m.events, full, eventsY, maxEvents)
  if (m.quotas.length) drawQuotas(c, m.quotas, full, yb + 8)
  if (m.note) drawNote(c, m.note, full, noteY)
  drawWeatherAndBuddy(c, m, full, weatherY, [{ x0: full.x0, top: y, ledge: headingRule(c, full, eventsY, eventsHeading(m.events)) }], headingRule(c, full, todosY, todosHeading(m.todos)))
  return c.svg()
}

// ── 横版(README §3.4)───────────────────────────────────────────────────────────

export const LANDSCAPE_W = H
export const LANDSCAPE_H = W
/**
 * 横版左右边距。转回 600×800 后,msg.sh 那 20px 落在横版的最左(键盘在左)或最右(键盘在右)一条,
 * 两个方向共用一张横版,所以两边都留。28 而不是 24:天气图标比栏左沿再往外挂 4px(竖版照 render.py 的),
 * 24 的话图标正好贴着那 20px 的边,没有余量。
 */
export const MSG_STRIP = 20
export const LANDSCAPE_MX = 28
/** 横版最低能画到哪:底边转回去是帧缓冲的左/右边,不归 msg.sh,留一点白就行。 */
export const LANDSCAPE_BOTTOM = LANDSCAPE_H - 12

/**
 * 800×600 横版:日期、天气、额度、备注照竖版那样通栏;中间待办和日程左右分栏,两栏各自按剩下的高度排满。
 * 额度两格的缝和两栏的缝一样宽,上下对齐。
 */
export function dashSvgLandscape(m: DashModel, family: string, measure: Measure): string {
  const c = new Canvas(family, measure, LANDSCAPE_W, LANDSCAPE_H)
  const full: Col = { x0: LANDSCAPE_MX, x1: LANDSCAPE_W - LANDSCAPE_MX }
  const colW = (full.x1 - full.x0 - COL_GAP) / 2
  const left: Col = { x0: full.x0, x1: full.x0 + colW }
  const right: Col = { x0: left.x1 + COL_GAP, x1: full.x1 }
  const weatherY = drawHeader(c, m, full, 8) + 6
  const y = weatherY + weatherHeight(m) + 6
  const noteY = m.note ? LANDSCAPE_BOTTOM - NOTE_H : LANDSCAPE_BOTTOM
  let colBottom = noteY - 6
  if (m.quotas.length) {
    colBottom -= QUOTA_H + 8
    drawQuotas(c, m.quotas, full, colBottom + 8)
  }
  const availH = colBottom - y
  // 两栏的行数都由高度定(不像竖版那样给上限):横过来就是为了多放几行
  const todosEnd = drawTodos(c, m.todos, left, y, availH, Number.MAX_SAFE_INTEGER)
  const eventsEnd = drawEvents(c, m.events, right, y, Math.max(1, Math.floor((availH - 36) / EVENT_ROW)), true)
  if (m.note) drawNote(c, m.note, full, noteY)
  // 坐在额度上面那条线上;没有额度就是备注那条,都没有就在屏底自己带一条
  const floor = m.quotas.length ? colBottom + 8 : noteY
  const room = (col: Col, top: number): Room => ({ x0: col.x0, top, ledge: { ...col, y: floor }, bare: !m.quotas.length && !m.note })
  drawWeatherAndBuddy(c, m, full, weatherY, [room(right, eventsEnd), room(left, todosEnd)], headingRule(c, right, y, eventsHeading(m.events)))
  return c.svg()
}

// ── 横放转到头的提示(README §3.4)─────────────────────────────────────────────────
//
// 设备上的 msg.sh 只会按帧缓冲的方向打 ASCII,横拿着看是竖着走的一行。所以提示条在这边画进横版、
// 跟着整套图推上去(landscape_*_edge),keys.sh 按到头时整张换上去 3 秒。字是固定的,内容跟着横版走。

export const EDGE_HINT = '已经转到头了 · 按另一个翻页键转回去'
/** 盖在横版最底下的那一条有多高(含上下留白);整条替换掉横版的最后这么多行。 */
export const EDGE_STRIP_H = 96
const EDGE_BAR_H = 64

/** 800×EDGE_STRIP_H 的一条:黑底白字,左右让开 msg.sh 那条边(LANDSCAPE_MX),最底下留 LANDSCAPE_BOTTOM 那点白。 */
export function edgeHintSvg(family: string, measure: Measure): string {
  const c = new Canvas(family, measure, LANDSCAPE_W, EDGE_STRIP_H)
  const y1 = EDGE_STRIP_H - (LANDSCAPE_H - LANDSCAPE_BOTTOM)
  const y0 = y1 - EDGE_BAR_H
  c.rect(LANDSCAPE_MX, y0, LANDSCAPE_W - LANDSCAPE_MX, y1)
  c.text(LANDSCAPE_W / 2, (y0 + y1) / 2, EDGE_HINT, { size: 28, weight: BOLD, fill: '#fff', anchor: 'middle' })
  return c.svg()
}
