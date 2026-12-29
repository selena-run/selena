// 版式原型(README §3.5):同一份 DashModel 的几种排法,设置页里挑。每个版式都有竖版(600×800)和横版(800×600),
// 横版和经典版一样转成两张 600×800 推上设备(render-set.ts)。
//
// 共同的规矩照经典版(layout.ts):竖版最底 20px 归 msg.sh;横版左右各留 LANDSCAPE_MX(msg.sh 那 20px 转过去落在
// 横版的最左或最右);墨水屏不许 emoji / 图标字体,图标都是几何画的;量字宽靠注入的 measure。
//
// 不放「还有 N 分钟」这类倒计时:没有要刷屏的变化就不推,倒计时会在屏上一停几小时,
// 停住的倒计时比没有更坏。

import {
  BLACK,
  BOLD,
  BOTTOM,
  Canvas,
  checkbox,
  COL_GAP,
  DARK,
  dashSvg,
  dashSvgLandscape,
  drawEvents,
  drawHeader,
  drawNote,
  drawTodos,
  eventsHeight,
  fmtTemp,
  GRAY,
  LANDSCAPE_BOTTOM,
  LANDSCAPE_H,
  LANDSCAPE_MX,
  LANDSCAPE_W,
  M,
  MEDIUM,
  NOTE_H,
  r,
  REGULAR,
  RULE,
  sectionHeader,
  staleFirst,
  THIN,
  weatherIcon,
  WEEKDAYS,
  type Col,
  type Measure,
  type TodoLook
} from './layout'
import type { LayoutId } from './layout-ids'
import type { DashEvent, DashModel, DashQuota, DashTodo } from './model'
import { KINDLE_W as W } from './png'

export type LayoutFn = (m: DashModel, family: string, measure: Measure) => string

// ── 共用小件 ────────────────────────────────────────────────────────────────

function dateParts(m: DashModel): { yy: number; mm: number; dd: number; wd: string } {
  const [yy, mm, dd] = m.date.split('-').map(Number)
  return { yy, mm, dd, wd: WEEKDAYS[new Date(yy, mm - 1, dd).getDay()] }
}

/** 折行:每行尽量长;英文数字不从词中间断(找得到空格就退到空格);最后一行放不下截成「…」。 */
export function wrap(c: Canvas, s: string, size: number, weight: number, maxW: number, maxLines: number): string[] {
  const chars = Array.from(s.trim())
  const lines: string[] = []
  let i = 0
  while (i < chars.length && lines.length < maxLines) {
    if (lines.length === maxLines - 1) {
      lines.push(c.fit(chars.slice(i).join(''), size, weight, maxW))
      break
    }
    let lo = 1
    let hi = chars.length - i
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (c.w(chars.slice(i, i + mid).join(''), size, weight) <= maxW) lo = mid
      else hi = mid - 1
    }
    let n = lo
    const word = /[A-Za-z0-9]/
    if (i + n < chars.length && word.test(chars[i + n]) && word.test(chars[i + n - 1])) {
      const sp = chars.slice(i, i + n).lastIndexOf(' ')
      if (sp > 0) n = sp + 1
    }
    lines.push(chars.slice(i, i + n).join('').trimEnd())
    i += n
    while (chars[i] === ' ') i++
  }
  return lines
}

/** 天气的「低 ~ 高 · 湿度 · 空气 · 风」那一串,放不下的整项不要(同经典版,「低 ~ 高」也一样)。`first` 是排在最前、必留的几项。 */
function weatherParts(c: Canvas, m: DashModel, size: number, maxW: number, first: string[] = []): string {
  const w = m.weather
  if (!w) return ''
  const parts = [...first]
  const more = [...(w.low !== null && w.high !== null ? [`${fmtTemp(w.low)} ~ ${fmtTemp(w.high)}`] : []), ...w.details]
  for (const d of more) {
    if (c.w([...parts, d].join(' · '), size) > maxW) break
    parts.push(d)
  }
  return c.fit(parts.join(' · '), size, REGULAR, maxW)
}

function icon(c: Canvas, kind: NonNullable<DashModel['weather']>['icon'], x: number, y: number, size: number): void {
  c.raw(`<g transform="translate(${r(x)} ${r(y)})">${weatherIcon(kind, size)}</g>`)
}

/** 一行天气:图标 + 温度 + 「城市 · 天气 · 低~高 · 细节」。没有天气就写为什么没有。 */
function weatherInline(c: Canvas, m: DashModel, col: Col, cy: number, big = 30): void {
  const w = m.weather
  if (!w) {
    c.text(col.x0, cy, c.fit(m.weatherNote ?? '', 20, REGULAR, col.x1 - col.x0), { size: 20, fill: DARK })
    return
  }
  const sz = Math.round(big * 1.4)
  icon(c, w.icon, col.x0 - 2, cy - sz / 2, sz)
  let x = col.x0 + sz + 6
  const t = fmtTemp(w.temp)
  c.text(x, cy, t, { size: big, weight: BOLD })
  x += c.w(t, big, BOLD) + 14
  const head = [w.city, w.condition].filter(Boolean).join(' · ')
  c.text(x, cy, weatherParts(c, m, 22, col.x1 - x, head ? [head] : []), { size: 22 })
}

/**
 * 三行天气(温度大字 / 城市天气 / 低高细节),`end` 右对齐、`middle` 居中。`b1` 是第一行基线。
 * 返回最后一行的基线。
 */
function weatherStack(c: Canvas, m: DashModel, col: Col, b1: number, align: 'end' | 'middle', tempSize: number, iconSize: number): number {
  const w = m.weather
  const maxW = col.x1 - col.x0
  const ax = align === 'end' ? col.x1 : (col.x0 + col.x1) / 2
  if (!w) {
    const lines = wrap(c, m.weatherNote ?? '', 18, REGULAR, maxW, 2)
    lines.forEach((l, i) => c.text(ax, b1 + i * 24, l, { size: 18, fill: DARK, anchor: align, v: 'baseline' }))
    return b1 + (lines.length - 1) * 24
  }
  const t = fmtTemp(w.temp)
  const tw = c.w(t, tempSize, BOLD)
  const total = iconSize + 8 + tw
  // 温度大字的中线大约在基线上方 0.36 个字号
  const iy = b1 - 0.36 * tempSize - iconSize / 2
  if (align === 'end') {
    c.text(col.x1, b1, t, { size: tempSize, weight: BOLD, anchor: 'end', v: 'baseline' })
    if (total <= maxW) icon(c, w.icon, col.x1 - total, iy, iconSize)
  } else {
    const gx = ax - Math.min(total, maxW) / 2
    if (total <= maxW) icon(c, w.icon, gx, iy, iconSize)
    c.text(total <= maxW ? gx + iconSize + 8 : ax, b1, t, { size: tempSize, weight: BOLD, anchor: total <= maxW ? 'start' : 'middle', v: 'baseline' })
  }
  const head = [w.city, w.condition].filter(Boolean).join(' · ')
  c.text(ax, b1 + 30, c.fit(head, 22, BOLD, maxW), { size: 22, weight: BOLD, anchor: align, v: 'baseline' })
  c.text(ax, b1 + 56, weatherParts(c, m, 20, maxW), { size: 20, fill: DARK, anchor: align, v: 'baseline' })
  return b1 + 56
}

/** 进度条:2px 黑框,里面留 2px 白缝再填黑。 */
function bar(c: Canvas, x0: number, y0: number, x1: number, y1: number, pct: number): void {
  c.raw(`<rect x="${r(x0 + 1)}" y="${r(y0 + 1)}" width="${r(x1 - x0 - 2)}" height="${r(y1 - y0 - 2)}" fill="none" stroke="${BLACK}" stroke-width="2"/>`)
  const fw = ((x1 - x0 - 8) * Math.max(0, Math.min(pct, 100))) / 100
  if (fw >= 1) c.rect(x0 + 4, y0 + 4, x0 + 4 + fw, y1 - 4)
}

/**
 * 额度的「重置 12:40」那截(「已用 N%」和右边的大百分比重复,去掉)。「数据旧了」挪到最前:
 * 放不下时截掉的是重置时间,不是「这个数是旧的」—— 后者截没了,人会照着一个旧百分比做决定。
 */
export const quotaRest = (q: DashQuota): string =>
  staleFirst(q.detail)
    .split(' · ')
    .filter((p) => !/^已用 \d+%$/.test(p))
    .join(' · ')

const QROW = 30
export const quotaRowsHeight = (qs: DashQuota[]): number => (qs.length ? THIN + 6 + Math.min(qs.length, 2) * QROW : 0)

/** 额度收成每项一行:名字 | 进度条 | 百分比 | 重置时间(含「数据旧了」)。 */
function drawQuotaRows(c: Canvas, qs: DashQuota[], col: Col, y: number): number {
  if (!qs.length) return y
  c.rect(col.x0, y, col.x1, y + THIN)
  y += THIN + 6
  const width = col.x1 - col.x0
  const names = qs.slice(0, 2).map((q) => c.fit(q.name, 20, BOLD, width * 0.34))
  const nameW = Math.max(...names.map((n) => c.w(n, 20, BOLD)))
  const pctW = c.w('100%', 20, BOLD)
  // 进度条至少留 80px,剩下的都给「重置 / 数据旧了」那截
  const restMax = width - nameW - 14 - pctW - 10 - 80 - 14
  qs.slice(0, 2).forEach((q, i) => {
    const cy = y + QROW / 2
    c.text(col.x0, cy, names[i], { size: 20, weight: BOLD })
    const rest = quotaRest(q)
    const restS = rest ? c.fit(rest, 18, REGULAR, restMax) : ''
    const pctX = col.x1 - (restS ? c.w(restS, 18) + 14 : 0)
    if (restS) c.text(col.x1, cy, restS, { size: 18, fill: DARK, anchor: 'end' })
    c.text(pctX, cy, `${Math.round(q.pct)}%`, { size: 20, weight: BOLD, anchor: 'end' })
    const bx0 = col.x0 + nameW + 14
    const bx1 = pctX - pctW - 10
    if (bx1 - bx0 >= 30) bar(c, bx0, cy - 8, bx1, cy + 8, q.pct)
    y += QROW
  })
  return y
}

const QSTACK_H = 66
const QSTACK_GAP = 8
const quotaStackHeight = (qs: DashQuota[]): number => {
  const n = Math.min(qs.length, 2)
  return n ? n * QSTACK_H + (n - 1) * QSTACK_GAP : 0
}

/** 窄栏里的额度:每项三行(名字+百分比 / 进度条 / 重置时间),上下摞。 */
function drawQuotaStack(c: Canvas, qs: DashQuota[], col: Col, y: number): number {
  for (const q of qs.slice(0, 2)) {
    const pctS = `${Math.round(q.pct)}%`
    c.text(col.x1, y + 12, pctS, { size: 22, weight: BOLD, anchor: 'end' })
    c.text(col.x0, y + 12, c.fit(q.name, 20, BOLD, col.x1 - col.x0 - c.w(pctS, 22, BOLD) - 10), { size: 20, weight: BOLD })
    bar(c, col.x0, y + 26, col.x1, y + 44, q.pct)
    c.text(col.x0, y + 56, c.fit(staleFirst(q.detail), 18, REGULAR, col.x1 - col.x0), { size: 18, fill: DARK })
    y += QSTACK_H + QSTACK_GAP
  }
  return y - QSTACK_GAP
}

// ── 日历页 ──────────────────────────────────────────────────────────────────

function calendarPortrait(m: DashModel, family: string, measure: Measure): string {
  const c = new Canvas(family, measure)
  const full: Col = { x0: M, x1: W - M }
  const d = dateParts(m)
  const big = 128
  const base = 122
  const day = String(d.dd)
  c.text(full.x0 - 2, base, day, { size: big, weight: BOLD, v: 'baseline' })
  const tx = full.x0 - 2 + c.w(day, big, BOLD) + 16
  const wd = `星期${d.wd}`
  const ym = `${d.yy}年${d.mm}月`
  const upd = `更新于 ${m.updated}`
  c.text(tx, base - 62, wd, { size: 40, weight: BOLD, v: 'baseline' })
  c.text(tx, base - 28, ym, { size: 24, weight: MEDIUM, fill: DARK, v: 'baseline' })
  c.text(tx, base, upd, { size: 18, fill: GRAY, v: 'baseline' })
  const wx0 = tx + Math.max(c.w(wd, 40, BOLD), c.w(ym, 24, MEDIUM), c.w(upd, 18)) + 24
  weatherStack(c, m, { x0: wx0, x1: full.x1 }, base - 60, 'end', 52, 60)
  // 撕页日历的上沿:一粗一细两道线
  const ry = base + 16
  c.rect(full.x0, ry, full.x1, ry + RULE)
  c.rect(full.x0, ry + RULE + 4, full.x1, ry + RULE + 5)
  let y = ry + RULE + 5 + 12

  const noteY = m.note ? BOTTOM - NOTE_H : BOTTOM
  const qh = quotaRowsHeight(m.quotas)
  const qY = noteY - 6 - qh
  const bodyEnd = qh ? qY - 10 : noteY - 6
  const maxEvents = 5
  const below = 10 + eventsHeight(m.events, maxEvents)
  y = drawTodos(c, m.todos, full, y, bodyEnd - below - y, 8)
  const yb = Math.max(bodyEnd - below, y)
  drawEvents(c, m.events, full, yb + 10, maxEvents)
  if (qh) drawQuotaRows(c, m.quotas, full, qY)
  if (m.note) drawNote(c, m.note, full, noteY)
  return c.svg()
}

function calendarLandscape(m: DashModel, family: string, measure: Measure): string {
  const c = new Canvas(family, measure, LANDSCAPE_W, LANDSCAPE_H)
  const panel: Col = { x0: LANDSCAPE_MX, x1: LANDSCAPE_MX + 232 }
  const cx = (panel.x0 + panel.x1) / 2
  const d = dateParts(m)
  c.text(cx, 40, `${d.yy}年${d.mm}月`, { size: 24, weight: BOLD, anchor: 'middle', v: 'baseline' })
  c.text(cx, 164, String(d.dd), { size: 150, weight: BOLD, anchor: 'middle', v: 'baseline' })
  c.text(cx, 210, `星期${d.wd}`, { size: 34, weight: BOLD, anchor: 'middle', v: 'baseline' })
  c.text(cx, 238, `更新于 ${m.updated}`, { size: 18, fill: GRAY, anchor: 'middle', v: 'baseline' })
  c.rect(panel.x0, 254, panel.x1, 254 + THIN)
  weatherStack(c, m, panel, 306, 'middle', 48, 56)
  const qh = quotaStackHeight(m.quotas)
  if (qh) {
    const qY = LANDSCAPE_BOTTOM - qh
    c.rect(panel.x0, qY - 12, panel.x1, qY - 12 + THIN)
    drawQuotaStack(c, m.quotas, panel, qY)
  }
  const vx = panel.x1 + 16
  c.rect(vx, 20, vx + THIN, LANDSCAPE_BOTTOM)

  const main: Col = { x0: vx + THIN + 16, x1: LANDSCAPE_W - LANDSCAPE_MX }
  const noteY = m.note ? LANDSCAPE_BOTTOM - NOTE_H : LANDSCAPE_BOTTOM
  const bodyEnd = noteY - 6
  const maxEvents = 6
  const below = 10 + eventsHeight(m.events, maxEvents)
  const top = 14
  const y = drawTodos(c, m.todos, main, top, bodyEnd - below - top, Number.MAX_SAFE_INTEGER)
  drawEvents(c, m.events, main, Math.max(bodyEnd - below, y) + 10, maxEvents, true)
  if (m.note) drawNote(c, m.note, main, noteY)
  return c.svg()
}

const WRAP_TODO: TodoLook = { row: 27, font: 22, box: 22 }

/**
 * 窄栏里的待办:标题最多折两行,而不是一行截成「给 grafana…」。行数按高度定,放不下的照经典版写「+N 项」。
 * `yEnd` 是这一块能画到的最低处。
 */
function drawTodosWrapped(c: Canvas, todos: DashTodo[], col: Col, y: number, yEnd: number, look: TodoLook = WRAP_TODO): number {
  const { font, row: lineH, box } = look
  const small = font - 2
  const ndone = todos.filter((t) => t.done).length
  y += sectionHeader(c, col, y, '今日待办', todos.length ? `${ndone}/${todos.length} 完成` : '')
  y += 4
  if (!todos.length) {
    c.text(col.x0, y + 16, '今天没有待办', { size: font, fill: DARK })
    return y + 32
  }
  const tx = col.x0 + box + 12
  const moreH = 32
  let i = 0
  for (; i < todos.length; i++) {
    const t = todos[i]
    const done = Boolean(t.done)
    const overdue = Boolean(t.overdue) && !done
    const wt = overdue ? BOLD : REGULAR
    // 右边的钟点 / 逾期标签先量出来,标题两行都让出这么宽(上下对齐,读着不跳)
    let right = col.x1
    const lab = '逾期'
    const labW = overdue ? c.w(lab, small, BOLD) + 14 : 0
    if (overdue) right -= labW + 10
    const dueWt = overdue ? BOLD : MEDIUM
    if (t.due && !done) right -= c.w(t.due, small, dueWt) + 14
    const lines = done ? [c.fit(t.text, font, wt, right - tx)] : wrap(c, t.text, font, wt, right - tx, 2)
    const h = lines.length * lineH + 6
    const last = i === todos.length - 1
    if (y + h + (last ? 0 : moreH) > yEnd) break
    const cy = y + 3 + lineH / 2
    checkbox(c, col.x0, cy, done, box)
    let rx = col.x1
    if (overdue) {
      const lh = small + 8
      c.raw(`<rect x="${r(rx - labW)}" y="${r(cy - lh / 2)}" width="${r(labW)}" height="${lh}" rx="4" fill="${BLACK}"/>`)
      c.text(rx - labW / 2, cy, lab, { size: small, weight: BOLD, fill: '#fff', anchor: 'middle' })
      rx -= labW + 10
    }
    if (t.due && !done) c.text(rx, cy, t.due, { size: small, weight: dueWt, fill: overdue ? BLACK : DARK, anchor: 'end' })
    lines.forEach((l, k) => {
      const ly = cy + k * lineH
      c.text(tx, ly, l, { size: font, weight: wt, fill: done ? GRAY : BLACK })
      if (done) c.rect(tx, ly, tx + c.w(l, font, wt), ly + THIN, GRAY)
    })
    y += h
  }
  const hidden = todos.slice(i)
  if (hidden.length) {
    const hd = hidden.filter((t) => t.done).length
    let msg = `+${hidden.length} 项`
    if (hd === hidden.length) msg += '(均已完成)'
    else if (hd) msg += `(${hd} 项已完成)`
    c.text(tx, y + 16, msg, { size: 20, weight: MEDIUM, fill: DARK })
    y += moreH
  }
  return y
}

// ── 时间轴 ──────────────────────────────────────────────────────────────────

/** 两行表头:左边日期 / 更新于,右边温度 / 天气。返回粗线下沿。 */
function header2(c: Canvas, m: DashModel, col: Col, y: number): number {
  const d = dateParts(m)
  const b1 = y + 34
  const b2 = y + 62
  const date = `${d.mm}月${d.dd}日 星期${d.wd}`
  c.text(col.x0, b1, date, { size: 30, weight: BOLD, v: 'baseline' })
  c.text(col.x0, b2, `更新于 ${m.updated}`, { size: 18, fill: GRAY, v: 'baseline' })
  const left = col.x0 + c.w(date, 30, BOLD) + 24
  const w = m.weather
  if (w) {
    const t = fmtTemp(w.temp)
    c.text(col.x1, b1, t, { size: 30, weight: BOLD, anchor: 'end', v: 'baseline' })
    const head = [w.city, w.condition].filter(Boolean).join(' · ')
    const sub = weatherParts(c, m, 20, col.x1 - left, head ? [head] : [])
    c.text(col.x1, b2, sub, { size: 20, fill: DARK, anchor: 'end', v: 'baseline' })
    const ix = col.x1 - c.w(t, 30, BOLD) - 8 - 40
    if (ix >= left) icon(c, w.icon, ix, b1 - 11 - 20, 40)
  } else {
    c.text(col.x1, b2, c.fit(m.weatherNote ?? '', 18, REGULAR, col.x1 - left), { size: 18, fill: DARK, anchor: 'end', v: 'baseline' })
  }
  const ry = y + 74
  c.rect(col.x0, ry, col.x1, ry + RULE)
  return ry + RULE
}

const toMin = (hm: string): number => {
  const [h, mi] = hm.split(':').map(Number)
  return h * 60 + mi
}

/** 没写结束时刻的日程在轴上画多长。 */
const DEFAULT_LEN = 30
/** 块最矮多高(一行字),短会也看得清。 */
const BLOCK_MIN_H = 26
const AXIS_LABEL_W = 30

export interface Block {
  e: DashEvent
  y0: number
  y1: number
  lane: number
  lanes: number
}

/**
 * 把有钟点的日程摆到轴上:按开始排序,块的实际高度(含最矮高度撑出来的部分)互相重叠的进同一簇,
 * 簇里按列(lane)分;一簇的列数决定这簇每块的宽度。
 */
export function placeBlocks(events: DashEvent[], startMin: number, ppm: number, ya: number, yb: number): Block[] {
  // 分列按真实钟点算重叠(一场 10:00 结束、下一场 10:00 开始不算);最矮高度只是为了写得下字,不制造「冲突」
  const timed = events
    .filter((e) => !e.allDay && e.start)
    .map((e) => {
      const s = toMin(e.start)
      return { e, s, en: e.end ? toMin(e.end) : s + DEFAULT_LEN, lane: 0, lanes: 1 }
    })
    .sort((a, b) => a.s - b.s || b.en - a.en)
  let cluster: typeof timed = []
  let clusterEnd = 0
  const laneEnds: number[] = []
  const close = (): void => {
    const n = Math.max(1, ...cluster.map((b) => b.lane + 1))
    for (const b of cluster) b.lanes = n
    cluster = []
    laneEnds.length = 0
  }
  for (const b of timed) {
    if (cluster.length && b.s >= clusterEnd) close()
    let lane = laneEnds.findIndex((end) => end <= b.s)
    if (lane < 0) lane = laneEnds.length
    laneEnds[lane] = b.en
    b.lane = lane
    cluster.push(b)
    clusterEnd = cluster.length === 1 ? b.en : Math.max(clusterEnd, b.en)
  }
  if (cluster.length) close()
  const yOf = (min: number): number => ya + (min - startMin) * ppm
  return timed.map((b) => {
    const y0 = Math.min(yOf(b.s), yb - BLOCK_MIN_H)
    // 往下撑到最矮高度,但不压到在它结束之后开始的下一场(不管哪一列,宽窄不同的块也不叠)
    const next = timed.filter((o) => o.s >= b.en).map((o) => yOf(o.s))
    const y1 = Math.min(yb, ...next, Math.max(yOf(b.en), y0 + BLOCK_MIN_H))
    return { e: b.e, y0, y1, lane: b.lane, lanes: b.lanes }
  })
}

function drawTimeline(c: Canvas, m: DashModel, col: Col, y: number, yEnd: number): void {
  const ev = m.events
  const endedN = ev.filter((e) => e.phase === 'ended').length
  y += sectionHeader(c, col, y, '今日日程', ev.length ? `${ev.length} 项 · 剩 ${ev.length - endedN}` : '')
  y += 6
  const allDay = ev.filter((e) => e.allDay)
  for (const e of allDay.slice(0, 2)) {
    const cy = y + 12
    c.text(col.x0, cy, '全天', { size: 18, weight: BOLD, fill: e.phase === 'ended' ? GRAY : BLACK })
    c.text(col.x0 + AXIS_LABEL_W + 14, cy, c.fit(e.title, 18, REGULAR, col.x1 - col.x0 - AXIS_LABEL_W - 14), { size: 18, fill: e.phase === 'ended' ? GRAY : BLACK })
    y += 24
  }
  if (allDay.length > 2) {
    c.text(col.x0 + AXIS_LABEL_W + 14, y + 12, `另 ${allDay.length - 2} 项全天`, { size: 18, weight: MEDIUM, fill: DARK })
    y += 24
  }
  if (allDay.length) y += 4

  const timed = ev.filter((e) => !e.allDay && e.start)
  const starts = timed.map((e) => toMin(e.start))
  const ends = timed.map((e) => (e.end ? toMin(e.end) : toMin(e.start) + DEFAULT_LEN))
  const startMin = Math.max(0, Math.min(9 * 60, ...starts.map((s) => Math.floor(s / 60) * 60)))
  const endMin = Math.min(24 * 60, Math.max(18 * 60, ...ends.map((e) => Math.ceil(e / 60) * 60)))
  // 刻度字是居中画在整点线上的,上下各留半个字高
  const ya = y + 10
  const yb = yEnd - 10
  const ppm = (yb - ya) / (endMin - startMin)
  const stepH = ppm * 60 >= 26 ? 1 : ppm * 60 >= 13 ? 2 : 3
  const bx0 = col.x0 + AXIS_LABEL_W + 8
  for (let h = startMin / 60; h <= endMin / 60; h++) {
    const hy = ya + (h * 60 - startMin) * ppm
    if (h % stepH === 0) c.text(col.x0, hy, String(h).padStart(2, '0'), { size: 16, weight: MEDIUM, fill: GRAY })
    c.rect(bx0, hy, col.x1, hy + 1, '#ccc')
  }
  if (!timed.length) {
    c.text((bx0 + col.x1) / 2, (ya + yb) / 2, allDay.length ? '没有定了钟点的日程' : '今天没有日程', { size: 20, fill: DARK, anchor: 'middle' })
  }
  const blocks = placeBlocks(ev, startMin, ppm, ya, yb)
  const laneGap = 4
  for (const b of blocks) {
    const lw = (col.x1 - bx0 - laneGap * (b.lanes - 1)) / b.lanes
    const x0 = bx0 + b.lane * (lw + laneGap)
    const x1 = x0 + lw
    const h = b.y1 - b.y0
    const cur = b.e.phase === 'current'
    const ended = b.e.phase === 'ended'
    const ink = ended ? GRAY : BLACK
    // 块与块上下留 1px 白缝:相邻的两场会不糊成一块。进行中的用 4px 粗框而不是涂黑:
    // 墨水屏上大块黑底残影明显(§3.3),一场一个半小时的会涂黑就是 200×60 的一块
    const y0 = b.y0 + 1
    const y1 = b.y1 - 1
    const sw = cur ? 4 : 2
    c.raw(`<rect x="${r(x0 + sw / 2)}" y="${r(y0 + sw / 2)}" width="${r(x1 - x0 - sw)}" height="${r(y1 - y0 - sw)}" fill="#fff" stroke="${ended ? GRAY : BLACK}" stroke-width="${sw}"/>`)
    const tw = x1 - x0 - 14
    const wt = cur ? BOLD : ended ? REGULAR : MEDIUM
    const time = b.e.end ? `${b.e.start}–${b.e.end}` : b.e.start
    if (h >= 48) {
      c.text(x0 + 7, y0 + 14, c.fit(b.e.title, 18, wt, tw), { size: 18, weight: wt, fill: ink })
      const sub = [time, b.e.location].filter(Boolean).join(' · ')
      c.text(x0 + 7, y0 + 35, c.fit(sub, 16, REGULAR, tw), { size: 16, fill: ink })
    } else {
      const lead = b.e.start
      const lwid = c.w(lead, 16, MEDIUM) + 6
      const cy = (y0 + y1) / 2
      if (tw - lwid >= 40) {
        c.text(x0 + 7, cy, lead, { size: 16, weight: MEDIUM, fill: ink })
        c.text(x0 + 7 + lwid, cy, c.fit(b.e.title, 18, wt, tw - lwid), { size: 18, weight: wt, fill: ink })
      } else {
        c.text(x0 + 7, cy, c.fit(b.e.title, 18, wt, tw), { size: 18, weight: wt, fill: ink })
      }
    }
  }
  // 「现在」:一条粗黑线 + 左边一个三角(只在今天的轴范围内画;钟点就是「更新于」那一刻)
  const now = toMin(m.updated)
  if (now >= startMin && now <= endMin) {
    const ny = ya + (now - startMin) * ppm
    c.raw(`<polygon points="${r(bx0 - 9)},${r(ny - 7)} ${r(bx0)},${r(ny)} ${r(bx0 - 9)},${r(ny + 7)}" fill="${BLACK}"/>`)
    c.rect(bx0, ny - 1.5, col.x1, ny + 1.5)
  }
}

function timelinePortrait(m: DashModel, family: string, measure: Measure): string {
  const c = new Canvas(family, measure)
  const full: Col = { x0: M, x1: W - M }
  const y = header2(c, m, full, 8) + 12
  const noteY = m.note ? BOTTOM - NOTE_H : BOTTOM
  const qh = quotaRowsHeight(m.quotas)
  const qY = noteY - 6 - qh
  const bodyEnd = qh ? qY - 12 : noteY - 6
  const axis: Col = { x0: full.x0, x1: full.x0 + 250 }
  const side: Col = { x0: axis.x1 + COL_GAP, x1: full.x1 }
  drawTimeline(c, m, axis, y, bodyEnd)
  drawTodosWrapped(c, m.todos, side, y, bodyEnd)
  if (qh) drawQuotaRows(c, m.quotas, full, qY)
  if (m.note) drawNote(c, m.note, full, noteY)
  return c.svg()
}

function timelineLandscape(m: DashModel, family: string, measure: Measure): string {
  const c = new Canvas(family, measure, LANDSCAPE_W, LANDSCAPE_H)
  const full: Col = { x0: LANDSCAPE_MX, x1: LANDSCAPE_W - LANDSCAPE_MX }
  const y = header2(c, m, full, 6) + 10
  const noteY = m.note ? LANDSCAPE_BOTTOM - NOTE_H : LANDSCAPE_BOTTOM
  const qh = quotaRowsHeight(m.quotas)
  const qY = noteY - 6 - qh
  const bodyEnd = qh ? qY - 10 : noteY - 6
  const axis: Col = { x0: full.x0, x1: full.x0 + 330 }
  const side: Col = { x0: axis.x1 + COL_GAP, x1: full.x1 }
  drawTimeline(c, m, axis, y, bodyEnd)
  drawTodosWrapped(c, m.todos, side, y, bodyEnd)
  if (qh) drawQuotaRows(c, m.quotas, full, qY)
  if (m.note) drawNote(c, m.note, full, noteY)
  return c.svg()
}

// ── 专注 ────────────────────────────────────────────────────────────────────

const BIG_TODO: TodoLook = { row: 40, font: 26, box: 26 }

/**
 * 「现在 / 下一个」挑哪一场:有钟点的优先(全天的「述职周」这种一整天都是「进行中」,占着大字卡片没意义),
 * 其中进行中的优先,否则最早一场还没开始的;一场有钟点的都没有了才轮到全天的。
 */
export function focusEvent(events: DashEvent[]): DashEvent | undefined {
  const timed = events.filter((e) => !e.allDay)
  return timed.find((e) => e.phase === 'current') ?? timed.find((e) => e.phase === 'upcoming') ?? events.find((e) => e.phase !== 'ended')
}

/** 和焦点那场同时在进行的(冲突):卡片里点名,不然会以为只有一场。 */
const concurrentWith = (events: DashEvent[], ev: DashEvent | undefined): DashEvent[] =>
  ev && ev.phase === 'current' && !ev.allDay ? events.filter((e) => e !== ev && e.phase === 'current' && !e.allDay) : []

/** 「之后」列表里放哪些:全天的(没结束的、不是焦点那场)在前,然后焦点之后还没开始的。 */
function laterOf(events: DashEvent[]): DashEvent[] {
  const ev = focusEvent(events)
  return [...events.filter((e) => e !== ev && e.allDay && e.phase !== 'ended'), ...events.filter((e) => e !== ev && !e.allDay && e.phase === 'upcoming')]
}

/** 大字卡片:左边一道粗黑条,黑底白字的标签,标题最多两行。返回卡片下沿。 */
function drawFocusCard(c: Canvas, m: DashModel, col: Col, y: number, titleSize: number): number {
  const ev = focusEvent(m.events)
  const x = col.x0 + 22
  const maxW = col.x1 - x
  const top = y
  if (!ev) {
    const msg = m.events.length ? '今天的日程都结束了' : '今天没有日程'
    c.text(x, y + 30, msg, { size: 28, weight: MEDIUM, fill: DARK })
    y += 60
  } else {
    const lab = ev.phase === 'current' ? '进行中' : '下一个'
    const lw = c.w(lab, 20, BOLD) + 16
    c.raw(`<rect x="${r(x)}" y="${r(y + 4)}" width="${r(lw)}" height="28" rx="4" fill="${BLACK}"/>`)
    c.text(x + lw / 2, y + 18, lab, { size: 20, weight: BOLD, fill: '#fff', anchor: 'middle' })
    y += 32 + 10
    const lh = Math.round(titleSize * 1.28)
    for (const line of wrap(c, ev.title, titleSize, BOLD, maxW, 2)) {
      c.text(x, y + lh / 2, line, { size: titleSize, weight: BOLD })
      y += lh
    }
    y += 4
    const time = ev.allDay ? '全天' : ev.end ? `${ev.start}–${ev.end}` : ev.start
    c.text(x, y + 18, time, { size: 28, weight: MEDIUM })
    if (ev.location) {
      const tx = x + c.w(time, 28, MEDIUM) + 18
      c.text(tx, y + 18, c.fit(ev.location, 22, REGULAR, col.x1 - tx), { size: 22, fill: DARK })
    }
    y += 40
    const also = concurrentWith(m.events, ev)
    if (also.length) {
      const first = also[0]
      const tail = also.length > 1 ? ` 等 ${also.length} 场` : ''
      const head = `同时 ${first.start}`
      // measure 量的是墨迹右沿,末尾空格量不进去:间距自己加
      const hw = c.w(head, 20, BOLD) + 10
      c.text(x, y + 14, head, { size: 20, weight: BOLD })
      c.text(x + hw, y + 14, c.fit(first.title, 20, REGULAR, maxW - hw - c.w(tail, 20)) + tail, { size: 20, fill: DARK })
      y += 32
    }
  }
  c.rect(col.x0, top, col.x0 + 8, y)
  return y
}

/** 「之后」:焦点那场之后还没开始的,最多 `maxRows` 行(放不下最后一行写「另 N 项」)。 */
function drawLater(c: Canvas, m: DashModel, col: Col, y: number, maxRows: number): number {
  const later = laterOf(m.events)
  if (!later.length || maxRows < 1) return y
  const shown = later.length <= maxRows ? later : later.slice(0, maxRows - 1)
  const hidden = later.length - shown.length
  y += sectionHeader(c, col, y, '之后', '')
  y += 2
  const timeW = Math.max(c.w('00:00', 22, MEDIUM), c.w('全天', 22, MEDIUM))
  for (const e of shown) {
    const cy = y + 16
    c.text(col.x0, cy, e.allDay ? '全天' : e.start, { size: 22, weight: MEDIUM })
    const tx = col.x0 + timeW + 16
    let right = col.x1
    if (e.location) {
      const loc = c.fit(e.location, 20, REGULAR, 140)
      c.text(right, cy, loc, { size: 20, fill: DARK, anchor: 'end' })
      right -= c.w(loc, 20) + 14
    }
    c.text(tx, cy, c.fit(e.title, 22, REGULAR, right - tx), { size: 22 })
    y += 32
  }
  if (hidden) {
    c.text(col.x0, y + 16, `另 ${hidden} 项`, { size: 20, weight: MEDIUM, fill: DARK })
    y += 32
  }
  return y
}

const laterRowsFor = (m: DashModel): number => laterOf(m.events).length

function focusPortrait(m: DashModel, family: string, measure: Measure): string {
  const c = new Canvas(family, measure)
  const full: Col = { x0: M, x1: W - M }
  let y = drawHeader(c, m, full, 8)
  weatherInline(c, m, full, y + 30)
  y += 62
  y = drawFocusCard(c, m, full, y, 38) + 16
  y = drawLater(c, m, full, y, Math.min(3, laterRowsFor(m))) + (laterRowsFor(m) ? 10 : 0)
  const noteY = m.note ? BOTTOM - NOTE_H : BOTTOM
  const qh = quotaRowsHeight(m.quotas)
  const qY = noteY - 6 - qh
  const bodyEnd = qh ? qY - 10 : noteY - 6
  drawTodos(c, m.todos, full, y, bodyEnd - y, Number.MAX_SAFE_INTEGER, BIG_TODO)
  if (qh) drawQuotaRows(c, m.quotas, full, qY)
  if (m.note) drawNote(c, m.note, full, noteY)
  return c.svg()
}

function focusLandscape(m: DashModel, family: string, measure: Measure): string {
  const c = new Canvas(family, measure, LANDSCAPE_W, LANDSCAPE_H)
  const full: Col = { x0: LANDSCAPE_MX, x1: LANDSCAPE_W - LANDSCAPE_MX }
  const left: Col = { x0: full.x0, x1: full.x0 + 320 }
  const right: Col = { x0: left.x1 + COL_GAP, x1: full.x1 }
  const top = header2(c, m, full, 6) + 12
  const noteY = m.note ? LANDSCAPE_BOTTOM - NOTE_H : LANDSCAPE_BOTTOM
  const qh = quotaRowsHeight(m.quotas)
  const qY = noteY - 6 - qh
  const bodyEnd = qh ? qY - 10 : noteY - 6
  const y = drawFocusCard(c, m, left, top, 34) + 14
  const laterRoom = Math.floor((bodyEnd - y - 34) / 32)
  drawLater(c, m, left, y, Math.min(laterRoom, laterRowsFor(m)))
  drawTodosWrapped(c, m.todos, right, top, bodyEnd, { row: 30, font: 24, box: 24 })
  if (qh) drawQuotaRows(c, m.quotas, full, qY)
  if (m.note) drawNote(c, m.note, full, noteY)
  return c.svg()
}

// ── 锁屏页 ──────────────────────────────────────────────────────────────────
//
// 电脑锁屏时换上去的那张:只有日期和天气,底下写明为什么是空的 —— 不写的话,回来看见会以为今天没有待办。

export const LOCK_TITLE = '电脑已锁屏'
export const LOCK_HINT = '待办和日程已隐藏,解锁后恢复'

/** 一把锁:圆角锁身 + 锁梁 + 白锁孔。(x, y) 是左上角。 */
function padlock(c: Canvas, x: number, y: number, s: number): void {
  const lw = s * 0.12
  const x0 = x + s * 0.27
  const x1 = x + s * 0.73
  const rad = (x1 - x0) / 2
  c.raw(`<path d="M${r(x0)} ${r(y + s * 0.5)}V${r(y + lw / 2 + rad)}A${r(rad)} ${r(rad)} 0 0 1 ${r(x1)} ${r(y + lw / 2 + rad)}V${r(y + s * 0.5)}" fill="none" stroke="${BLACK}" stroke-width="${r(lw)}"/>`)
  c.raw(`<rect x="${r(x + s * 0.12)}" y="${r(y + s * 0.45)}" width="${r(s * 0.76)}" height="${r(s * 0.55)}" rx="${r(s * 0.08)}" fill="${BLACK}"/>`)
  c.raw(`<circle cx="${r(x + s / 2)}" cy="${r(y + s * 0.72)}" r="${r(s * 0.08)}" fill="#fff"/>`)
}

/** 日期一摞:年月 / 大日期 / 星期,居中。`base` 是大日期的基线。 */
function lockDate(c: Canvas, m: DashModel, cx: number, base: number, big: number): void {
  const d = dateParts(m)
  c.text(cx, base - big * 0.95, `${d.yy}年${d.mm}月`, { size: 28, weight: BOLD, anchor: 'middle', v: 'baseline' })
  c.text(cx, base, String(d.dd), { size: big, weight: BOLD, anchor: 'middle', v: 'baseline' })
  c.text(cx, base + 62, `星期${d.wd}`, { size: 40, weight: BOLD, anchor: 'middle', v: 'baseline' })
}

/** 锁 + 两行说明 + 更新于,居中;`y` 是锁的上沿。 */
function lockNotice(c: Canvas, m: DashModel, cx: number, y: number): void {
  padlock(c, cx - 22, y, 44)
  c.text(cx, y + 80, LOCK_TITLE, { size: 28, weight: BOLD, anchor: 'middle', v: 'baseline' })
  c.text(cx, y + 114, LOCK_HINT, { size: 20, fill: DARK, anchor: 'middle', v: 'baseline' })
  c.text(cx, y + 144, `更新于 ${m.updated}`, { size: 18, fill: GRAY, anchor: 'middle', v: 'baseline' })
}

function lockPortrait(m: DashModel, family: string, measure: Measure): string {
  const c = new Canvas(family, measure)
  const full: Col = { x0: M, x1: W - M }
  const cx = W / 2
  lockDate(c, m, cx, m.weather ? 270 : 330, 200)
  if (m.weather) {
    c.rect(full.x0, 372, full.x1, 372 + THIN)
    weatherStack(c, m, full, 446, 'middle', 52, 60)
  }
  c.rect(full.x0, 548, full.x1, 548 + THIN)
  lockNotice(c, m, cx, 584)
  return c.svg()
}

function lockLandscape(m: DashModel, family: string, measure: Measure): string {
  const c = new Canvas(family, measure, LANDSCAPE_W, LANDSCAPE_H)
  const full: Col = { x0: LANDSCAPE_MX, x1: LANDSCAPE_W - LANDSCAPE_MX }
  const mid = LANDSCAPE_W / 2
  const right: Col = { x0: mid + 20, x1: full.x1 }
  const rx = (right.x0 + right.x1) / 2
  lockDate(c, m, (full.x0 + mid - 20) / 2, 350, 220)
  c.rect(mid - 1, 60, mid + 1, LANDSCAPE_H - 60)
  if (m.weather) {
    weatherStack(c, m, right, 170, 'middle', 52, 60)
    c.rect(right.x0, 284, right.x1, 284 + THIN)
  }
  lockNotice(c, m, rx, m.weather ? 330 : 228)
  return c.svg()
}

export const LOCK_PAGE: { portrait: LayoutFn; landscape: LayoutFn } = { portrait: lockPortrait, landscape: lockLandscape }

// ── 注册表 ──────────────────────────────────────────────────────────────────

export const LAYOUTS: Record<LayoutId, { portrait: LayoutFn; landscape: LayoutFn }> = {
  classic: { portrait: (m, f, me) => dashSvg(m, f, me), landscape: dashSvgLandscape },
  calendar: { portrait: calendarPortrait, landscape: calendarLandscape },
  timeline: { portrait: timelinePortrait, landscape: timelineLandscape },
  focus: { portrait: focusPortrait, landscape: focusLandscape }
}
