import { describe, expect, it } from 'vitest'
import { clusterLimbs, cubicBezier, makeTrack, parseTaperPath } from './butler-vine-physics'

// taper() 生成的路径长这样:中心线两侧各偏移半宽,L 正序在前、R 逆序在后,最后 Z。
// 这里手搓一条中心线 y=10、半宽 2、三个点的:整套物理都建在「能把它反解回来」上面。
const FLAT = 'M0,8 5,8 10,8 10,12 5,12 0,12Z'

describe('parseTaperPath', () => {
  it('把闭合路径反解回中心线和半宽', () => {
    const line = parseTaperPath(FLAT)
    expect(line).not.toBeNull()
    expect(line!.n).toBe(3)
    expect(Array.from(line!.c)).toEqual([0, 10, 5, 10, 10, 10])
    expect(Array.from(line!.w)).toEqual([2, 2, 2])
  })

  it('中心线跟着弯,半宽跟着收 —— 锥形的茎也要反解得出来', () => {
    // 中心 (0,0)/(10,5),半宽 3 → 1(竖直法线)
    const line = parseTaperPath('M0,-3 10,4 10,6 0,3Z')
    expect(line).not.toBeNull()
    expect(Array.from(line!.c)).toEqual([0, 0, 10, 5])
    expect(Array.from(line!.w)).toEqual([3, 1])
  })

  it('点数对不上就返回 null,不猜', () => {
    // L 和 R 不等长(5 个点),不是 taper 的产物
    expect(parseTaperPath('M0,0 1,1 2,2 3,3 4,4Z')).toBeNull()
    expect(parseTaperPath('')).toBeNull()
    expect(parseTaperPath('M1,1 2,2Z')).toBeNull()
  })
})

describe('cubicBezier / makeTrack', () => {
  it('linear 的 bezier 就是恒等', () => {
    const e = cubicBezier(0, 0, 1, 1)
    for (const x of [0, 0.25, 0.5, 0.75, 1]) expect(e(x)).toBeCloseTo(x, 4)
  })

  it('CSS 那条缓动:端点精确、中间单调', () => {
    const e = cubicBezier(0.3, 0.8, 0.35, 1)
    expect(e(0)).toBeCloseTo(0, 6)
    expect(e(1)).toBeCloseTo(1, 6)
    let prev = -1
    for (let x = 0; x <= 1.0001; x += 0.05) {
      const y = e(x)
      expect(y).toBeGreaterThanOrEqual(prev)
      prev = y
    }
  })

  it('轨道在关键帧上取到原值,段外被夹住', () => {
    const t = makeTrack(
      [
        [0, -16.5],
        [0.55, 4],
        [0.78, -1.5],
        [1, 0],
      ],
      cubicBezier(0, 0, 1, 1),
    )
    expect(t(0)).toBeCloseTo(-16.5, 6)
    expect(t(0.55)).toBeCloseTo(4, 6)
    expect(t(0.78)).toBeCloseTo(-1.5, 6)
    expect(t(1)).toBeCloseTo(0, 6)
    expect(t(-1)).toBeCloseTo(-16.5, 6) // 夹住,不外推
    expect(t(2)).toBeCloseTo(0, 6)
    // 段间线性插值(linear 缓动下):0 → 0.55 的中点
    expect(t(0.275)).toBeCloseTo((-16.5 + 4) / 2, 4)
  })
})

describe('clusterLimbs', () => {
  const vertical = (x: number, from: number, to: number, drift = 0): [number, number][] => {
    const out: [number, number][] = []
    const steps = Math.max(1, Math.round(to - from))
    for (let i = 0; i <= steps; i++) {
      const f = i / steps
      out.push([x + drift * f, from + (to - from) * f])
    }
    return out
  }

  it('按 x 把垂藤分开,长度从最深的点量', () => {
    const limbs = clusterLimbs([...vertical(6, 44, 120), ...vertical(419, 44, 240)])
    expect(limbs).toHaveLength(2)
    expect(limbs[0].x).toBeCloseTo(6, 0)
    expect(limbs[0].dmax).toBeCloseTo(120 - 42, 0)
    expect(limbs[1].x).toBeCloseTo(419, 0)
    expect(limbs[1].dmax).toBeCloseTo(240 - 42, 0)
  })

  it('藤往哪边弯就往哪边甩 —— tilt 跟着形状走', () => {
    const right = clusterLimbs(vertical(200, 44, 160, +40))
    const left = clusterLimbs(vertical(200, 44, 160, -40))
    expect(right[0].tilt).toBeGreaterThan(0)
    expect(left[0].tilt).toBeLessThan(0)
  })

  it('笔直的藤给一个朝外的初偏,不然它会直挺挺地不动', () => {
    // 左半边的直藤朝左甩、右半边的朝右甩
    expect(clusterLimbs(vertical(20, 44, 150))[0].tilt).toBeLessThan(0)
    expect(clusterLimbs(vertical(400, 44, 150))[0].tilt).toBeGreaterThan(0)
  })

  it('同一条藤的左右缘不会被拆成两条', () => {
    const limbs = clusterLimbs([...vertical(100, 44, 150), ...vertical(103, 44, 150)])
    expect(limbs).toHaveLength(1)
  })
})
