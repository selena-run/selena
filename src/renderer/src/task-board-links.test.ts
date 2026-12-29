import { describe, expect, it } from 'vitest'
import { DOT, hopPath, routeLinks, type LinkHop } from './task-board-links'

const hop = (id: string, y1: number, y2: number, o: Partial<LinkHop> = {}): LinkHop => ({ id, k: 0, color: '#38f', x1: 200, y1, x2: 220, y2, ...o })

/** path 里的竖段 → [x, yTop, yBottom];横段 → [y, xLeft, xRight]。只认本模块产出的 M/H/A/V 形状。 */
function segs(d: string): { v: [number, number, number][]; h: [number, number, number][] } {
  const toks = d.match(/[MHVA][^MHVA]*/g) ?? []
  let x = 0
  let y = 0
  const v: [number, number, number][] = []
  const h: [number, number, number][] = []
  for (const t of toks) {
    const n = t.slice(1).trim().split(/[\s,]+/).map(Number)
    if (t[0] === 'M') [x, y] = n as [number, number]
    else if (t[0] === 'H') {
      h.push([y, Math.min(x, n[0] as number), Math.max(x, n[0] as number)])
      x = n[0] as number
    } else if (t[0] === 'V') {
      v.push([x, Math.min(y, n[0] as number), Math.max(y, n[0] as number)])
      y = n[0] as number
    } else {
      x = n[5] as number
      y = n[6] as number
    }
  }
  return { v, h }
}

/** 两根线有没有真交叉(一根的竖段穿过另一根的横段内部)。 */
function crosses(a: string, b: string): boolean {
  const A = segs(a)
  const B = segs(b)
  const hit = (V: [number, number, number][], H: [number, number, number][]): boolean =>
    V.some(([x, y0, y1]) => H.some(([y, x0, x1]) => x > x0 + 0.5 && x < x1 - 0.5 && y > y0 + 0.5 && y < y1 - 0.5))
  return hit(A.v, B.h) || hit(B.v, A.h)
}

describe('跨天连接线 · 单根', () => {
  it('同高 → 一条横线,从右沿到左沿', () => {
    expect(hopPath({ x1: 200, y1: 40, x2: 220, y2: 40 }, 210)).toBe('M200 40H220')
    // 亚像素抖动不拐弯
    expect(hopPath({ x1: 200, y1: 40, x2: 220, y2: 41 }, 210)).toBe('M200 40H220')
  })

  it('往下:横 · 圆角 · 竖 · 圆角 · 横,两个弯的方向对', () => {
    expect(hopPath({ x1: 200, y1: 40, x2: 220, y2: 100 }, 210)).toBe('M200 40H204A6 6 0 0 1 210 46V94A6 6 0 0 0 216 100H220')
  })

  it('往上:两个弯的 sweep 反过来', () => {
    expect(hopPath({ x1: 200, y1: 100, x2: 220, y2: 40 }, 210)).toBe('M200 100H204A6 6 0 0 0 210 94V46A6 6 0 0 1 216 40H220')
  })

  it('高差小 / 竖道贴边时圆角收小,不拐出缝', () => {
    // 高差 4 → 半径 2
    expect(hopPath({ x1: 200, y1: 40, x2: 220, y2: 44 }, 210)).toContain('A2 2')
    // 竖道离左沿 3 → 半径 3
    expect(hopPath({ x1: 200, y1: 40, x2: 220, y2: 100 }, 203)).toContain('A3 3')
  })
})

describe('跨天连接线 · 端点', () => {
  it('两端各一颗,圆心离卡沿一个半径(整颗在缝里),高度跟着各自那一端', () => {
    const [p] = routeLinks([hop('a', 40, 100)])
    expect(p?.ends).toEqual([[200 + DOT, 40], [220 - DOT, 100]])
    // 两颗点不重叠、中间还留着线
    expect((p?.ends[1][0] ?? 0) - (p?.ends[0][0] ?? 0)).toBeGreaterThan(2 * DOT)
  })
  it('同高的直线也有端点', () => {
    expect(routeLinks([hop('a', 40, 40)])[0]?.ends).toEqual([[200 + DOT, 40], [220 - DOT, 40]])
  })
})

describe('跨天连接线 · 同一条缝里分竖道(ELK 的 slot 分配)', () => {
  it('同高的不占竖道;进点在出点左边(两周看板换行)的不画', () => {
    const out = routeLinks([hop('a', 40, 40), hop('b', 40, 90, { x1: 900, x2: 20 })])
    expect(out.map((p) => p.id)).toEqual(['a'])
    expect(out[0]?.d).toBe('M200 40H220')
  })

  it('一根要拐弯的 → 竖道在缝正中', () => {
    expect(routeLinks([hop('a', 40, 100)])[0]?.d).toContain('210 46V94')
  })

  it('两根都往下:起点靠上的走右边那条道,两根不交叉', () => {
    const out = routeLinks([hop('hi', 40, 160), hop('lo', 100, 220)])
    const x = (id: string) => Number(/A[\d.]+ [\d.]+ 0 0 \d ([\d.]+)/.exec(out.find((p) => p.id === id)?.d ?? '')?.[1])
    expect(x('hi')).toBeGreaterThan(x('lo'))
    expect(crosses(out[0]?.d ?? '', out[1]?.d ?? '')).toBe(false)
  })

  it('对照:竖道反过来分就会交叉 —— 上一条判据确实分得出好坏', () => {
    const hi = hopPath({ x1: 200, y1: 40, x2: 220, y2: 160 }, 205)
    const lo = hopPath({ x1: 200, y1: 100, x2: 220, y2: 220 }, 215)
    expect(crosses(hi, lo)).toBe(true)
  })

  it('两根都往上:起点靠下的走右边,不交叉', () => {
    const out = routeLinks([hop('a', 160, 40), hop('b', 220, 100)])
    expect(crosses(out[0]?.d ?? '', out[1]?.d ?? '')).toBe(false)
  })

  it('不同缝的各分各的:每条缝里的竖道都均分在自己那条缝里', () => {
    const out = routeLinks([hop('a', 40, 100), hop('b', 40, 100, { x1: 400, x2: 420 })])
    expect(out.find((p) => p.id === 'a')?.d).toContain('210 46')
    expect(out.find((p) => p.id === 'b')?.d).toContain('410 46')
  })
})
