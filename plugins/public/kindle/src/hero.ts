// 今天是谁、什么天气、用哪款可爱字:锁屏页 / 离线页(scene.ts)和看板上的角色(buddy.ts)共用,同一天是同一个角色。

import type { Canvas } from './layout'
import { iconFor } from './model'
import type { Hero, Sky } from './scene-art'
import { HERO_ORDER } from './scene-text'

export type SceneFont = 'k' | 'l'
export const FONT_FAMILY: Record<SceneFont, string> = { k: 'ZCOOL KuaiLe', l: 'LXGW Marker Gothic' }
export const fontOf = (h: Hero): SceneFont => (h === 'blob' ? 'l' : 'k')

/** 一整天同一个角色,过零点换下一个。 */
export function heroOf(ymd: string): Hero {
  const [y, m, d] = ymd.split('-').map(Number)
  return HERO_ORDER[(Date.UTC(y, m - 1, d) / 86_400_000) % HERO_ORDER.length]
}

export function skyOf(condition: string | undefined): Sky {
  if (!condition) return 'plain'
  switch (iconFor(condition)) {
    case 'sunny':
      return 'sunny'
    case 'snow':
      return 'snow'
    case 'rain':
    case 'sleet':
    case 'thunder':
      return 'rain'
    default:
      return 'cloudy'
  }
}

/** 一行可爱字,`y` 是基线。内嵌字体只有 scene-text.ts 里出现过的字。 */
export function cute(c: Canvas, font: SceneFont, x: number, y: number, t: string, size: number, anchor: 'start' | 'middle' | 'end' = 'middle'): void {
  c.raw(`<text x="${x}" y="${y}" font-family="${FONT_FAMILY[font]}" font-size="${size}" text-anchor="${anchor}">${t}</text>`)
}
