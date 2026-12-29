// 钉的是「抹平小台阶」这支纯函数 —— 见 mermaid-jog.ts 头上那段病因。
//
// 用的路径是**从真 mermaid 里抠出来的**,不是手编的:用户 2026-09-10 那张图在 ELK 下
// 画出来的 B→D 那条边(e2e/labs/_mermaid-edge-stub.mjs 跑出来的 `d`)。手编的路径证明不了
// 「解析 mermaid 的 `d` 解析对了」,而那恰恰是这支函数最容易悄悄坏掉的一半。

import { describe, expect, it } from 'vitest'

import { deJogPath, deJogSvg, dropJogs, pathToPoints, roundedPath, smoothRamp, type Pt } from './mermaid-jog'

/** 用户那张图里「是」那条边,菱形 → relay.exp。中间 (376,132) 那个拐点就是那个台阶。 */
const REAL =
  'M333.263671875,124.90039062500001L346.35691701949486,129.26480567316494Q355.84375,132.42708333333331 365.84375,132.42708333333331' +
  'L370.4505208333333,132.42708333333331Q375.84375,132.42708333333331 375.84375,137.8203125' +
  'L375.84375,137.8203125Q375.84375,143.21354166666666 381.2369791666667,143.21354166666666' +
  'L548.625,143.21354166666666L658.3351821881345,143.21354166666666Q665.40625,143.21354166666666 665.40625,136.14247385480118' +
  'L665.40625,105.28460947853213Q665.40625,98.21354166666666 672.4773178118655,98.21354166666666L681.40625,98.21354166666666'

/**
 * 另一种台阶:「长—短—长」。设计文档 第 6 张图的 T→E 那条边,
 * 折线是 (208,712) →29→ (217,740) →26→ (217,766) →186→ (403,766) →80→ (403,846)。
 * 中间那 26px 删不得 —— 删掉 (217,766) 会把后面那条 186px 的横线整根拽歪。
 */
const REAL_RAMP =
  'M207.54296875000003,712.00390625L212.85211121848727,727.9313336554618Q216.90625,740.09375 216.90625,752.9140625' +
  'L216.90625,758.6633071881345Q216.90625,765.734375 223.97731781186548,765.734375' +
  'L395.5070571881345,765.734375Q402.578125,765.734375 402.578125,772.8054428118655L402.578125,845.734375'

const round = (pts: Pt[]): Pt[] => pts.map(([x, y]) => [Math.round(x), Math.round(y)])

/** `pathToPoints` + 「解析不出来就是用例写错了」。省掉一串 `!`。 */
function points(d: string): Pt[] {
  const p = pathToPoints(d)
  if (!p) throw new Error('这条 d 应该解析得出来:' + d)
  return p
}

describe('pathToPoints', () => {
  it('把真 mermaid 的 d 还原成折线:Q 的控制点是拐点,圆角进出口不是', () => {
    // 圆角把一个拐点写成 `L 进口 Q 拐点 出口`。按 L 的端点数会多出一倍的假拐点,
    // 那样任何路径都"到处是短段",整支函数就会去改本来好好的线。
    expect(round(points(REAL))).toEqual([
      [333, 125],
      [356, 132],
      [376, 132],
      [376, 143],
      [665, 143],
      [665, 98],
      [681, 98]
    ])
  })

  it('直线段(没有 Q)每个 L 都算', () => {
    expect(pathToPoints('M0,0L10,0')).toEqual([
      [0, 0],
      [10, 0]
    ])
  })

  it('看不懂就 null —— dagre 画的三次贝塞尔必须原样放过', () => {
    // 台阶是 ELK 正交路由的毛病,dagre 一处都没有(语料实测 0/235)。它的 `C` 落到这儿
    // 只可能是我们把它解析错了,那时**什么都不做**才是对的。
    expect(pathToPoints('M336,124L345,127C355,131,375,139,389,143')).toBeNull()
    expect(pathToPoints('M0,0A5,5 0 0 1 10,10')).toBeNull()
    expect(pathToPoints('')).toBeNull()
    expect(pathToPoints('M0,0')).toBeNull()
    expect(pathToPoints('M0,0L abc,0')).toBeNull()
  })
})

describe('dropJogs', () => {
  it('用户那条边:两个台阶拐点都删掉,首尾一动不动', () => {
    const pts = round(points(REAL))
    const out = dropJogs(pts)
    expect(out).toEqual([
      [333, 125], // 贴着菱形的落点 —— 永远不动
      [376, 143],
      [665, 143],
      [665, 98],
      [681, 98] // 箭头尖 —— 永远不动
    ])
  })

  it('删是迭代的:第一轮删完,邻居才变成"两边都短"', () => {
    // (376,132) 的两边是 20/11,先删它;删完 (356,132) 的两边才从 24/20 变成 24/23,
    // 第二轮才轮到它。只扫一遍的话 (356,132) 会留下来,那截引线还是折的。
    const pts = round(points(REAL))
    expect(dropJogs(pts).length).toBe(pts.length - 2)
  })

  it('一边长一边短的拐角不动 —— 那是正常的进出引线', () => {
    const pts: Pt[] = [
      [0, 0],
      [10, 0], // 左边 10(短),右边 200(长)
      [10, 200]
    ]
    expect(dropJogs(pts)).toEqual(pts)
  })

  it('两边都长的拐角不动 —— 那是真绕行,不是台阶', () => {
    const pts: Pt[] = [
      [0, 0],
      [200, 0],
      [200, 200]
    ]
    expect(dropJogs(pts)).toEqual(pts)
  })

  it('首尾点永不删,哪怕整条边比阈值还短', () => {
    const pts: Pt[] = [
      [0, 0],
      [5, 0],
      [5, 5]
    ]
    // 中间那个拐点两边都是 5,该删;删完只剩首尾两点,不能再少。
    expect(dropJogs(pts)).toEqual([
      [0, 0],
      [5, 5]
    ])
  })

  it('删掉的拐角,弦一定还在原来那两段张成的矩形里', () => {
    // 这是整个做法敢上的**唯一**理由:弦落在 L 形的内侧,而内侧本来就是空的
    // (原来那两段走的是矩形的两条边)。所以不可能撞上原本没撞的东西。
    const pts: Pt[] = [
      [0, 0],
      [20, 0],
      [20, 11],
      [300, 11]
    ]
    const out = dropJogs(pts)
    expect(out).toEqual([
      [0, 0],
      [20, 11],
      [300, 11]
    ])
    for (const [x, y] of out) {
      expect(x).toBeGreaterThanOrEqual(0)
      expect(x).toBeLessThanOrEqual(300)
      expect(y).toBeGreaterThanOrEqual(0)
      expect(y).toBeLessThanOrEqual(11)
    }
  })
})

describe('smoothRamp', () => {
  it('长—短—长:两个拐点各沿自己的长边挪开,台阶变成一段 24px 宽的坡', () => {
    const pts: Pt[] = [
      [0, 0],
      [100, 0],
      [100, 11],
      [400, 11]
    ]
    expect(smoothRamp(pts, 12)).toEqual([
      [0, 0],
      [88, 0], // 沿 BA 退 12
      [112, 11], // 沿 CD 进 12
      [400, 11]
    ])
  })

  it('挪出来的斜边还落在原折线张成的矩形里 —— 和 dropJogs 同一条安全性质', () => {
    const pts: Pt[] = [
      [0, 0],
      [100, 0],
      [100, 11],
      [400, 11]
    ]
    for (const [x, y] of smoothRamp(pts, 12)) {
      expect(x).toBeGreaterThanOrEqual(0)
      expect(x).toBeLessThanOrEqual(400)
      expect(y).toBeGreaterThanOrEqual(0)
      expect(y).toBeLessThanOrEqual(11)
    }
  })

  it('挪多少被长边的一半夹住,不许吃到相邻拐角的地盘', () => {
    // 左腿只有 30,ramp=40 挪不了那么多,被夹到 30/2=15;右腿 370 富余,40 照挪不误。
    // 两边各夹各的,不互相牵连。
    const pts: Pt[] = [
      [0, 0],
      [30, 0],
      [30, 11],
      [400, 11]
    ]
    expect(smoothRamp(pts, 40)[1]).toEqual([15, 0])
    expect(smoothRamp(pts, 40)[2]).toEqual([70, 11])
  })

  it('中间那段不短就不碰 —— 那是正常的换道,不是台阶', () => {
    const pts: Pt[] = [
      [0, 0],
      [100, 0],
      [100, 90],
      [400, 90]
    ]
    expect(smoothRamp(pts, 12)).toEqual(pts)
  })

  it('外侧也短就不碰 —— 那是 dropJogs 的活', () => {
    const pts: Pt[] = [
      [0, 0],
      [10, 0], // 左腿只有 10
      [10, 11],
      [400, 11]
    ]
    expect(smoothRamp(pts, 12)).toEqual(pts)
  })

  it('首尾两点永不动', () => {
    const pts: Pt[] = [
      [0, 0],
      [100, 0],
      [100, 11],
      [400, 11]
    ]
    const out = smoothRamp(pts, 12)
    expect(out[0]).toEqual(pts[0])
    expect(out.at(-1)).toEqual(pts.at(-1))
  })

  it('ramp=0 / 点太少 都是原样(但回的是拷贝,不许改到入参)', () => {
    const pts: Pt[] = [
      [0, 0],
      [100, 0],
      [100, 11],
      [400, 11]
    ]
    expect(smoothRamp(pts, 0)).toEqual(pts)
    expect(smoothRamp(pts, 0)).not.toBe(pts)
    const three: Pt[] = [
      [0, 0],
      [100, 0],
      [100, 11]
    ]
    expect(smoothRamp(three, 12)).toEqual(three)
    smoothRamp(pts, 12)
    expect(pts[1]).toEqual([100, 0])
  })

  it('真边:抹完之后中间再没有短于 26 的段', () => {
    const out = smoothRamp(dropJogs(points(REAL_RAMP)))
    for (let i = 1; i < out.length - 2; i++) {
      expect(Math.hypot(out[i + 1][0] - out[i][0], out[i + 1][1] - out[i][1])).toBeGreaterThanOrEqual(26)
    }
  })
})

describe('roundedPath', () => {
  it('和 mermaid 自己画的一模一样 —— 同一张图里只有几条边走我们这条路', () => {
    // 拿真路径原样跑一遍:折线没变,吐出来的 d 就该和 mermaid 原来那串等价。
    // 差一点点(圆角半径、切角长度)都会让被改过的那几条边和邻居长得不一样。
    const pts = points(REAL)
    const again = roundedPath(pts)
    const back = points(again)
    expect(round(back)).toEqual(round(pts))
    // 抠一个 90° 拐角对数:mermaid 的 cut = min(5/sin(45°), len/2) = 7.0710678…
    const one = roundedPath([
      [0, 0],
      [100, 0],
      [100, 100]
    ])
    expect(one).toContain('L92.92893218813452,0')
    expect(one).toContain('Q100,0 100,7.071067811865475')
  })

  it('共线的中间点不加圆角(照 mermaid 的 angle < eps 那条分支)', () => {
    expect(
      roundedPath([
        [0, 0],
        [50, 0],
        [100, 0]
      ])
    ).toBe('M0,0L50,0L100,0')
  })

  it('两个点就是一条直线', () => {
    expect(
      roundedPath([
        [0, 0],
        [10, 10]
      ])
    ).toBe('M0,0L10,10')
  })
})

describe('deJogSvg', () => {
  const link = (d: string): string =>
    `<path d="${d}" id="x-L_A_B_0" class="edge-thickness-normal flowchart-link" data-points="AAA"></path>`

  it('只动 flowchart-link,节点边框和箭头 marker 一根汗毛都不碰', () => {
    const marker = '<path d="M 0 0 L 10 5 L 0 10 z" class="arrowMarkerPath"></path>'
    const node = '<path d="M0,0L5,0L5,5L0,5Z" class="basic label-container"></path>'
    const out = deJogSvg(marker + node + link(REAL))
    expect(out).toContain(marker)
    expect(out).toContain(node)
    expect(out).not.toContain(REAL)
  })

  it('不改 data-points —— 那是 mermaid 记的布局原文,留着好排查', () => {
    expect(deJogSvg(link(REAL))).toContain('data-points="AAA"')
  })

  it('没台阶可抹就原样返回同一个字符串', () => {
    const flat = link('M0,0L100,0')
    expect(deJogSvg(flat)).toBe(flat)
  })

  it('一条边看不懂,不影响另一条', () => {
    const bad = link('M0,0C1,1,2,2,3,3')
    const out = deJogSvg(bad + link(REAL))
    expect(out).toContain('M0,0C1,1,2,2,3,3')
    expect(out).not.toContain(REAL)
  })
})

describe('deJogPath', () => {
  it('抹完之后,那条边上再没有"两边都短"的拐角', () => {
    const out = points(deJogPath(REAL))
    for (let i = 1; i < out.length - 1; i++) {
      const a = Math.hypot(out[i][0] - out[i - 1][0], out[i][1] - out[i - 1][1])
      const b = Math.hypot(out[i + 1][0] - out[i][0], out[i + 1][1] - out[i][1])
      expect(Math.max(a, b)).toBeGreaterThanOrEqual(26)
    }
  })

  it('两端点分毫不动 —— 动了就会脱开节点 / 箭头改朝向', () => {
    const before = points(REAL)
    const after = points(deJogPath(REAL))
    expect(after[0]).toEqual(before[0])
    expect(after.at(-1)).toEqual(before.at(-1))
  })

  it('长—短—长 那条边也治得了(dropJogs 一个点都删不掉,靠的是 smoothRamp)', () => {
    const before = points(REAL_RAMP)
    expect(dropJogs(before)).toEqual(before) // 删不掉
    const after = points(deJogPath(REAL_RAMP))
    expect(after.length).toBe(before.length) // 点数不变,只是挪了位置
    expect(after[0]).toEqual(before[0])
    expect(after.at(-1)).toEqual(before.at(-1))
    for (let i = 1; i < after.length - 2; i++) {
      expect(Math.hypot(after[i + 1][0] - after[i][0], after[i + 1][1] - after[i][1])).toBeGreaterThanOrEqual(26)
    }
  })

  it('顺序不能反:先删短—短,再摊长—短—长', () => {
    // 反过来的话斜坡会先把短段变成两条斜的中长段,dropJogs 就认不出它了。
    // 用户那条边同时含两种,正好能钉住这个顺序:结果必须是 dropJogs 先跑的那个。
    expect(round(points(deJogPath(REAL)))).toEqual([
      [333, 125],
      [376, 143],
      [665, 143],
      [665, 98],
      [681, 98]
    ])
  })
})
