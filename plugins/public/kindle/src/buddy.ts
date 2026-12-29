// 经典版看板上的角色(README §3.5):有空白就坐着,旁边带一个气泡;没有空白就趴在标题的横线上露个头。
// 待办和日程一行都不为它让。
//
// 画不画、画哪种、说哪句,都只由模型和排完剩下的空白推出来:它自己不会引起一次刷新。

import { cute, fontOf, heroOf, skyOf } from './hero'
import type { Canvas } from './layout'
import type { DashModel } from './model'
import { buddyPeek, buddySit, PEEK_HALF, PEEK_TOP, SIT_FOOT, SIT_HALF } from './scene-art'
import { BUDDY, type BuddyMoment } from './scene-text'

/** 一条横线:角色坐在上面,或者趴在上面。`y` 是上沿。 */
export interface Ledge {
  x0: number
  x1: number
  y: number
}

/** 一块空白:上面到 `top`(上一块内容的下沿),下面是 `ledge`;气泡往左最远到 `x0`。 */
export interface Room {
  x0: number
  top: number
  ledge: Ledge
  /** `ledge` 那里没画线,要自己画一段垫着。 */
  bare?: boolean
}

/** 额度到这个数就提醒省着点。 */
export const QUOTA_LOW_PCT = 90

export function momentOf(m: DashModel): BuddyMoment {
  // 旧了的百分比可能早就重置过,不拿它说事
  if (m.quotas.slice(0, 2).some((q) => q.pct >= QUOTA_LOW_PCT && !q.detail.includes('数据旧了'))) return 'quota'
  const timed = m.events.filter((e) => !e.allDay)
  if (timed.some((e) => e.phase === 'current')) return 'meeting'
  const left = m.todos.filter((t) => !t.done).length
  if (timed.length && timed.every((e) => e.phase === 'ended')) return left ? 'eventsDone' : 'allDone'
  if (m.todos.length && !left) return 'todosDone'
  return m.todos.length || m.events.length ? 'any' : 'free'
}

/** 气泡里的话,一行或两行。 */
export function buddyLines(m: DashModel): string[] {
  const say = BUDDY[heroOf(m.date)][momentOf(m)]
  const t = typeof say === 'string' ? say : (say[skyOf(m.weather?.condition)] ?? say.any)
  const at = t.indexOf('，')
  return at < 0 ? [t] : [t.slice(0, at + 1), t.slice(at + 1)]
}

const SIT_MAX = 142
const SIT_MIN = 92
const GAP = 10
/** 气泡和线之间留的:竖版的线左边是标题字,比线高 12px。 */
const BUBBLE_LIFT = 16
const TAIL = 16

function bubble(c: Canvas, m: DashModel, x0: number, tip: number, room: Room, cy: number): void {
  const lines = buddyLines(m)
  const chars = Math.max(...lines.map((l) => Array.from(l).length))
  const top = room.top + 4
  const bottom = room.ledge.y - BUBBLE_LIFT
  // 放不下就小一号;再放不下就不说话
  const z = [24, 22, 20].find((s) => chars * s + 34 <= tip - TAIL - x0 && lines.length * (s + 7) + 19 <= bottom - top)
  if (!z) return
  const w = chars * z + 34
  const h = lines.length * (z + 7) + 19
  const x1 = tip - TAIL
  const bx = x1 - w
  const mid = Math.min(Math.max(cy, top + h / 2), bottom - h / 2)
  const by = mid - h / 2
  c.raw(
    `<path d="M${bx + 16} ${by}H${x1 - 16}q16 0 16 16V${mid - 6}l${TAIL} 8l${-TAIL} 6V${by + h - 16}q0 16 -16 16H${bx + 16}q-16 0 -16 -16V${by + 16}q0 -16 16 -16Z" fill="#fff" stroke="#000" stroke-width="2.5" stroke-linejoin="round"/>`
  )
  const font = fontOf(heroOf(m.date))
  lines.forEach((l, i) => cute(c, font, bx + w / 2, by + 9 + (i + 0.82) * (z + 7), l, z))
}

/** 坐在 `room.ledge` 的右端;空白不够就不画,回 false。 */
export function drawSit(c: Canvas, m: DashModel, room: Room): boolean {
  const { ledge, top } = room
  const height = Math.min(SIT_MAX, ledge.y - top - GAP)
  if (height < SIT_MIN) return false
  const k = height / SIT_FOOT
  const half = SIT_HALF * k
  const cx = ledge.x1 - half
  if (cx - half < ledge.x0) return false
  c.raw(`<g transform="translate(${cx - 240 * k} ${ledge.y - height}) scale(${k})">${buddySit(heroOf(m.date), skyOf(m.weather?.condition))}</g>`)
  if (room.bare) c.rect(cx - half, ledge.y, ledge.x1, ledge.y + 2)
  bubble(c, m, room.x0, cx - half, room, ledge.y - height / 2)
  return true
}

/** 露头的几个大小,从大往小试:天气那行放不下就小一号。 */
export const PEEK_SIZES = [0.52, 0.46, 0.4]

/** 按 `k` 的大小趴在这条线的右端,左边到哪;线太短、或者头会顶到 `top` = null。 */
export function peekLeft(ledge: Ledge, top: number, k: number): number | null {
  const x0 = ledge.x1 - 2 * PEEK_HALF * k
  return x0 >= ledge.x0 && ledge.y - PEEK_TOP * k >= top ? x0 : null
}

export function drawPeek(c: Canvas, m: DashModel, ledge: Ledge, k: number): void {
  const { body, paws } = buddyPeek(heroOf(m.date), skyOf(m.weather?.condition))
  c.raw(
    `<g transform="translate(${ledge.x1 - PEEK_HALF * k} ${ledge.y + 1}) scale(${k})"><clipPath id="buddy"><rect x="${-PEEK_HALF}" y="${-PEEK_TOP}" width="${2 * PEEK_HALF}" height="${PEEK_TOP}"/></clipPath><g clip-path="url(#buddy)">${body}</g>${paws}</g>`
  )
}
