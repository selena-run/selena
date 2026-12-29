import { describe, it, expect } from 'vitest'
import { autoDomains, colorwayFor, DEFAULT_EYE, expandFn, hueSat, MAX_FN_N, MAX_NUMBERS, normalizeTitles, preparePlotly, type Prepared } from './plotly-spec'
import { MAX_SCENES, plotlyBox, PLOTLY_DEFAULT_H, PLOTLY_DEFAULT_W, sceneIdsOf } from './plotly-box'

const THEME = { fg: 'rgb(1, 1, 1)', muted: 'rgb(2, 2, 2)', border: 'rgb(3, 3, 3)', accent: 'rgb(200, 0, 0)', font: 'Inter' }

const ok = (spec: unknown): Prepared => {
  const r = preparePlotly(typeof spec === 'string' ? spec : JSON.stringify(spec), THEME)
  if ('err' in r) throw new Error(`应该成功却报错:${r.err}`)
  return r
}
const bad = (spec: unknown): string => {
  const r = preparePlotly(typeof spec === 'string' ? spec : JSON.stringify(spec), THEME)
  if (!('err' in r)) throw new Error('应该报错却成功了')
  return r.err
}

describe('preparePlotly:JSON 与形状', () => {
  it('JSON 坏了报行列', () => {
    expect(bad('{\n  "data": [\n    {"type": "surface",}\n  ]\n}')).toMatch(/第 3 行|line 3/)
  })
  it('不是对象 / 没有 data / data 空', () => {
    expect(bad('[1,2]')).toMatch(/JSON 对象/)
    expect(bad({ layout: {} })).toMatch(/缺 "data"/)
    expect(bad({ data: [] })).toMatch(/缺 "data"/)
    expect(bad({ data: [1] })).toMatch(/第 1 个 trace要是一个对象/)
    expect(bad({ data: [{ type: 'surface', z: [[1]] }], layout: 3 })).toMatch(/"layout" 要是一个对象/)
  })
  it('trace 类型:包里有的放行(含 2D scatter),其他报错并列出能用的', () => {
    for (const type of ['surface', 'scatter3d', 'mesh3d', 'isosurface', 'volume', 'cone', 'streamtube', 'scatter']) ok({ data: [{ type }] })
    expect(bad({ data: [{ type: 'surface' }, { type: 'sankey' }] })).toMatch(/第 2 个 trace:"type":"sankey" 不支持。能用:surface/)
    expect(bad({ data: [{ type: 'bar' }] })).toMatch(/二维图表请用 ```vega-lite/)
    expect(bad({ data: [{ type: 'sankey' }] })).not.toMatch(/vega-lite/)
  })
  it('没写 type:带 z 的报错(多半是漏写了),不带的按 plotly 默认 2D scatter 放行', () => {
    expect(bad({ data: [{ z: [[1, 2]] }] })).toMatch(/没写 type/)
    ok({ data: [{ x: [1, 2], y: [3, 4] }] })
  })
  it('不联网;src 没被展开就到这儿 = 报错(展开在 diagram-blocks 的 resolvePlotlySrc)', () => {
    expect(bad({ data: [{ type: 'scatter3d', src: './a.csv' }] })).toMatch(/src 没有被读进来/)
    expect(bad({ data: [{ type: 'surface', z: [[1]] }], layout: { images: [{ source: 'https://x/y.png' }] } })).toMatch(/layout.images/)
  })
  it('封顶:数据量差一', () => {
    const at = (n: number): unknown => ({ data: [{ type: 'scatter3d', x: Array(n).fill(1), y: [], z: [] }] })
    ok(at(MAX_NUMBERS))
    expect(bad(at(MAX_NUMBERS + 1))).toMatch(/数据太多/)
  })
})

describe('expandFn:函数糖', () => {
  it('展开成 n×n 网格,端点落在范围两头,z[行=y][列=x]', () => {
    const t = expandFn({ fn: 'x - 10*y', x: [-1, 1], y: [0, 2], n: 3, colorscale: 'Viridis' }, 0)
    expect(t.type).toBe('surface')
    expect(t.x).toEqual([-1, 0, 1])
    expect(t.y).toEqual([0, 1, 2])
    expect(t.z).toEqual([
      [-1, 0, 1],
      [-11, -10, -9],
      [-21, -20, -19]
    ])
    expect(t.colorscale).toBe('Viridis') // 其他字段原样留着
    expect('fn' in t || 'n' in t).toBe(false)
  })
  it('n 默认 50,上限差一', () => {
    expect((expandFn({ fn: 'x', x: [0, 1], y: [0, 1] }, 0).x as number[]).length).toBe(50)
    expect((expandFn({ fn: 'x', x: [0, 1], y: [0, 1], n: MAX_FN_N }, 0).x as number[]).length).toBe(MAX_FN_N)
    expect(() => expandFn({ fn: 'x', x: [0, 1], y: [0, 1], n: MAX_FN_N + 1 }, 0)).toThrow(/超过上限/)
    expect(() => expandFn({ fn: 'x', x: [0, 1], y: [0, 1], n: 1.5 }, 0)).toThrow(/整数/)
  })
  it('定义域外留空洞(null);一个有效值都没有就报错', () => {
    const t = expandFn({ fn: 'sqrt(x)', x: [-1, 1], y: [0, 1], n: 3 }, 0)
    expect((t.z as unknown[][])[0]).toEqual([null, 0, 1])
    expect(() => expandFn({ fn: 'sqrt(-1-x^2)', x: [-1, 1], y: [0, 1], n: 3 }, 0)).toThrow(/一个有效值都没有/)
  })
  it('报错带 trace 序号和原文', () => {
    expect(bad({ data: [{ type: 'surface', z: [[1]] }, { type: 'surface', fn: 'sinh2(x)', x: [0, 1], y: [0, 1] }] })).toMatch(
      /第 2 个 trace:fn "sinh2\(x\)" "sinh2" 不认识/
    )
    expect(bad({ data: [{ type: 'scatter3d', fn: 'x', x: [0, 1], y: [0, 1] }] })).toMatch(/fn 只能配 "type":"surface"/)
    expect(bad({ data: [{ fn: 'x', x: [1, 0], y: [0, 1] }] })).toMatch(/范围 \[起, 止\]/)
    expect(bad({ data: [{ fn: 'x', x: [0, 1, 2], y: [0, 1] }] })).toMatch(/范围/)
  })
  it('范围两头可以写常量表达式;写坏了 / 起 ≥ 止 报范围的错', () => {
    const t = expandFn({ fn: 'x', x: ['-pi', 'pi'], y: [0, '2*pi'], n: 3 }, 0)
    expect(t.x).toEqual([-Math.PI, 0, Math.PI])
    expect(t.y).toEqual([0, Math.PI, 2 * Math.PI])
    expect(() => expandFn({ fn: 'x', x: ['x', 1], y: [0, 1] }, 0)).toThrow(/范围/) // 范围里不许有变量
    expect(() => expandFn({ fn: 'x', x: ['pi', 3], y: [0, 1] }, 0)).toThrow(/范围/)
    expect(() => expandFn({ fn: 'x', x: [0, { a: 1 }], y: [0, 1] }, 0)).toThrow(/范围/)
  })
  it('n 可以给 [两个方向]', () => {
    const t = expandFn({ fn: 'x', x: [0, 1], y: [0, 1], n: [4, 2] }, 0)
    expect((t.x as number[]).length).toBe(4)
    expect((t.z as number[][]).length).toBe(2)
    expect(() => expandFn({ fn: 'x', x: [0, 1], y: [0, 1], n: [4] }, 0)).toThrow(/n 要是/)
    expect(() => expandFn({ fn: 'x', x: [0, 1], y: [0, 1], n: [4, MAX_FN_N + 1] }, 0)).toThrow(/超过上限/)
  })
  it('不写 type 的 fn 默认 surface', () => {
    const r = ok({ data: [{ fn: 'x*y', x: [0, 1], y: [0, 1], n: 2 }] })
    expect(r.data[0].type).toBe('surface')
    expect(r.data[0].z).toEqual([
      [0, 0],
      [0, 1]
    ])
  })
})

describe('expandFn:参数曲面', () => {
  const sphere = { x: 'cos(u)*sin(v)', y: 'sin(u)*sin(v)', z: 'cos(v)' }
  it('x / y / z 都是 [行=v][列=u] 的二维网格,值按 u、v 算', () => {
    const t = expandFn({ fn: { x: 'u', y: 'v', z: 'u*10+v' }, u: [0, 2], v: [0, 1], n: [3, 2], opacity: 0.5 }, 0)
    expect(t.type).toBe('surface')
    expect(t.x).toEqual([
      [0, 1, 2],
      [0, 1, 2]
    ])
    expect(t.y).toEqual([
      [0, 0, 0],
      [1, 1, 1]
    ])
    expect(t.z).toEqual([
      [0, 10, 20],
      [1, 11, 21]
    ])
    expect(t.opacity).toBe(0.5)
    for (const k of ['fn', 'n', 'u', 'v']) expect(k in t).toBe(false)
  })
  it('球面:u 走满一圈首尾两列重合(这是不拆半球、没有接缝的原因),每个点都在单位球上', () => {
    const t = expandFn({ fn: sphere, u: [0, '2*pi'], v: [0, 'pi'], n: 9 }, 0)
    const [X, Y, Z] = [t.x, t.y, t.z] as number[][][]
    for (let r = 0; r < 9; r++) {
      expect(X[r][0]).toBeCloseTo(X[r][8], 12)
      expect(Y[r][0]).toBeCloseTo(Y[r][8], 12)
      for (let c = 0; c < 9; c++) expect(Math.hypot(X[r][c], Y[r][c], Z[r][c])).toBeCloseTo(1, 12)
    }
  })
  it('定义域外三个坐标一起留空;一个有效点都没有就报错', () => {
    const t = expandFn({ fn: { x: 'u', y: 'v', z: 'sqrt(u)' }, u: [-1, 1], v: [0, 1], n: [3, 2] }, 0)
    expect((t.x as unknown[][])[0]).toEqual([null, 0, 1])
    expect((t.y as unknown[][])[0]).toEqual([null, 0, 0])
    expect((t.z as unknown[][])[0]).toEqual([null, 0, 1])
    expect(() => expandFn({ fn: { x: 'u', y: 'v', z: 'sqrt(-1-u^2)' }, u: [0, 1], v: [0, 1], n: 2 }, 0)).toThrow(/一个有效点都没有/)
  })
  it('写错的报得出是哪一个', () => {
    expect(bad({ data: [{ type: 'surface', fn: { x: 'u', y: 'v' }, u: [0, 1], v: [0, 1] }] })).toMatch(/正好写 x、y、z/)
    expect(bad({ data: [{ type: 'surface', fn: { ...sphere, w: 'u' }, u: [0, 1], v: [0, 1] }] })).toMatch(/正好写 x、y、z/)
    expect(bad({ data: [{ type: 'surface', fn: { ...sphere, z: 'cos(t)' }, u: [0, 1], v: [0, 1] }] })).toMatch(
      /第 1 个 trace:fn\.z "cos\(t\)" "t" 不认识。能用的变量:u v/
    )
    expect(bad({ data: [{ type: 'surface', fn: { ...sphere, x: 3 }, u: [0, 1], v: [0, 1] }] })).toMatch(/fn\.x 要是一个表达式字符串/)
    expect(bad({ data: [{ type: 'surface', fn: sphere, u: [0, 1] }] })).toMatch(/要写 u、v 的范围/)
    expect(bad({ data: [{ type: 'surface', fn: sphere, x: [0, 1], y: [0, 1] }] })).toMatch(/不要再写 x \/ y \/ z/)
    expect(bad({ data: [{ type: 'scatter3d', fn: sphere, u: [0, 1], v: [0, 1] }] })).toMatch(/fn 只能配 "type":"surface"/)
    expect(bad({ data: [{ type: 'surface', fn: ['u'], u: [0, 1], v: [0, 1] }] })).toMatch(/fn 要是一个字符串/)
  })
  it('n 上限两个方向各管各的;封顶照样管(200×200×3 = 12 万个数,在 30 万以内)', () => {
    expect(() => expandFn({ fn: sphere, u: [0, 1], v: [0, 1], n: MAX_FN_N + 1 }, 0)).toThrow(/超过上限/)
    ok({ data: [{ type: 'surface', fn: sphere, u: [0, 1], v: [0, 1], n: MAX_FN_N }] })
  })
})

describe('主题与尺寸', () => {
  it('作者写的优先,没写的补皮的颜色;透明底', () => {
    const r = ok({ data: [{ type: 'surface', z: [[1]] }], layout: { font: { size: 20 }, scene: { xaxis: { gridcolor: 'red' } } } })
    const l = r.layout as Record<string, any>
    expect(l.paper_bgcolor).toBe('rgba(0,0,0,0)')
    expect(l.font).toEqual({ color: THEME.fg, family: 'Inter', size: 20 })
    expect(l.scene.xaxis.gridcolor).toBe('red')
    expect(l.scene.yaxis.gridcolor).toBe(THEME.border)
    expect(l.colorway[0]).toBe(THEME.accent)
  })
  it('配色:强调色打头,和它色相撞的默认色剔掉(手账昼篇锈红 vs 橙),灰和分得开的留着', () => {
    const rust = colorwayFor('rgb(181, 96, 46)') // 手账昼篇 --accent #b5602e
    expect(rust[0]).toBe('rgb(181, 96, 46)')
    expect(rust).not.toContain('#ff7f0e') // 差 6°
    expect(rust).not.toContain('#8c564b') // 棕,差 12°
    expect(rust).toContain('#d62728') // 红,差 22°,分得开
    expect(rust).toContain('#7f7f7f') // 灰不算撞
    expect(colorwayFor('#ff8cc6')).not.toContain('#e377c2') // 夜篇糖粉 vs 默认粉
    expect(colorwayFor('rgb(98, 71, 201)')).not.toContain('#9467bd') // Selena 紫 vs 默认紫
    expect(colorwayFor('rgb(128, 128, 128)')).toHaveLength(10) // 灰的强调色不筛
    expect(colorwayFor('var(--x)')).toHaveLength(10) // 认不出来不筛
    expect(hueSat('#fff')).toEqual([0, 0])
    expect((ok({ data: [{ type: 'scatter3d' }] }).layout as any).legend.itemsizing).toBe('constant')
  })
  it('作者的颜色不被皮盖掉', () => {
    const r = ok({ data: [{ type: 'surface', z: [[1]] }], layout: { paper_bgcolor: 'white', font: { color: 'black' } } })
    expect((r.layout as any).paper_bgcolor).toBe('white')
    expect((r.layout as any).font.color).toBe('black')
  })
  it('每个用到的 scene 都补配色;2D 坐标轴也补', () => {
    const r = ok({ data: [{ type: 'surface', z: [[1]] }, { type: 'scatter3d', scene: 'scene2' }, { type: 'scatter', xaxis: 'x2', yaxis: 'y2' }] })
    const l = r.layout as Record<string, any>
    expect(l.scene.zaxis.color).toBe(THEME.muted)
    expect(l.scene2.zaxis.color).toBe(THEME.muted)
    expect(l.xaxis2.gridcolor).toBe(THEME.border)
    expect(l.yaxis2.gridcolor).toBe(THEME.border)
  })
  it('机位:没写 eye 的 scene 都往后退到 DEFAULT_EYE;写了 eye 整个照作者的,camera 别的字段保留', () => {
    const r = ok({
      data: [{ type: 'surface', z: [[1]] }, { type: 'scatter3d', scene: 'scene2' }, { type: 'scatter3d', scene: 'scene3' }],
      layout: { scene2: { camera: { eye: { x: 2 } } }, scene3: { camera: { up: { x: 0, y: 1, z: 0 } } } }
    })
    const l = r.layout as Record<string, any>
    expect(l.scene.camera.eye).toEqual(DEFAULT_EYE)
    expect(l.scene2.camera.eye).toEqual({ x: 2 }) // 不补 y / z
    expect(l.scene3.camera).toEqual({ up: { x: 0, y: 1, z: 0 }, eye: DEFAULT_EYE })
    expect(DEFAULT_EYE.x / 1.25).toBeCloseTo(1.3) // plotly 默认 1.25
    // 纯 2D 图不长出 scene
    expect((ok({ data: [{ type: 'scatter', x: [1], y: [1] }] }).layout as any).scene).toBeUndefined()
  })
  it('尺寸:默认 640×480,作者写了照他的并封顶;layout 里的宽高和返回值一致', () => {
    const d = ok({ data: [{ type: 'surface' }] })
    expect([d.w, d.h, (d.layout as any).width, (d.layout as any).height]).toEqual([PLOTLY_DEFAULT_W, PLOTLY_DEFAULT_H, 640, 480])
    const c = ok({ data: [{ type: 'surface' }], layout: { width: 5000, height: 100 } })
    expect([c.w, c.h]).toEqual([1200, 180])
    expect(plotlyBox('{"data":[],"layout":{"width":800}}')).toEqual({ w: 800, h: 480 })
    expect(plotlyBox('{"data":[{"ty')).toBeNull() // 流式中途
  })
})

describe('多 scene(并排对比)', () => {
  const surf = (scene?: string, extra: object = {}): object => ({ type: 'surface', z: [[1, 2], [3, 4]], ...(scene ? { scene } : {}), ...extra })
  type Sc = { domain?: { x: number[]; y: number[] }; title?: unknown }
  const sc = (p: Prepared, id: string): Sc => p.layout[id] as Sc
  const dom = (p: Prepared, id: string): { x: number[]; y: number[] } => {
    const d = sc(p, id).domain
    if (!d) throw new Error(`${id} 没有 domain`)
    return d
  }
  const overlap = (a: number[], b: number[]): boolean => a[0] < b[1] && b[0] < a[1]

  it('并排时 x / y 刻度放疏(nticks),作者定了刻度的轴照他的;单 scene 不动', () => {
    type Ax = { nticks?: number; dtick?: number }
    const ax = (p: Prepared, id: string, a: string): Ax => (p.layout[id] as Record<string, Ax>)[a]
    const two = { data: [surf(), surf('scene2')], layout: { scene2: { xaxis: { dtick: 0.5 } } } }
    const p = preparePlotly(JSON.stringify(two), THEME) as Prepared
    expect(ax(p, 'scene', 'xaxis').nticks).toBe(5)
    expect(ax(p, 'scene', 'yaxis').nticks).toBe(5)
    expect(ax(p, 'scene', 'zaxis').nticks).toBeUndefined()
    expect(ax(p, 'scene2', 'xaxis')).toMatchObject({ dtick: 0.5 })
    expect(ax(p, 'scene2', 'xaxis').nticks).toBeUndefined()
    expect(ax(p, 'scene2', 'yaxis').nticks).toBe(5)
    const one = preparePlotly(JSON.stringify({ data: [surf()] }), THEME) as Prepared
    expect(ax(one, 'scene', 'xaxis').nticks).toBeUndefined()
  })

  it('sceneIdsOf:只数 trace 点名的,按编号排;scene1 当 scene;2D scatter 不算', () => {
    expect(sceneIdsOf([{ type: 'surface', scene: 'scene3' }, { type: 'scatter3d' }, { type: 'mesh3d', scene: 'scene1' }, { x: [1] }, { type: 'scatter', scene: 'scene9' }])).toEqual(['scene', 'scene3'])
    expect(sceneIdsOf([{ type: 'scatter3d', scene: 'scene10' }, { type: 'surface', scene: 'scene2' }])).toEqual(['scene2', 'scene10'])
  })
  it('1 个 scene:什么都不加(单图快照和以前一样)', () => {
    const p = ok({ data: [surf()], layout: { scene: { title: '不认' } } })
    expect(sc(p, 'scene').domain).toBeUndefined()
    expect(p.layout.annotations).toBeUndefined()
    expect((p.data[0] as { colorbar?: unknown }).colorbar).toBeUndefined()
    expect([p.w, p.h]).toEqual([PLOTLY_DEFAULT_W, PLOTLY_DEFAULT_H])
  })
  it('2 / 3 / 4 个:自动 domain 两两不重叠、都在 [0,1] 里;默认尺寸跟着变,plotlyBox 算的一样', () => {
    for (const [n, size] of [
      [2, [960, 480]],
      [3, [1200, 440]],
      [4, [960, 800]]
    ] as const) {
      const ids = ['scene', 'scene2', 'scene3', 'scene4'].slice(0, n)
      const spec = { data: ids.map((id) => surf(id, { showscale: false })) }
      const p = ok(spec)
      expect([p.w, p.h]).toEqual(size)
      expect(plotlyBox(JSON.stringify(spec))).toEqual({ w: size[0], h: size[1] })
      const ds = ids.map((id) => dom(p, id))
      for (const d of ds) for (const v of [...d.x, ...d.y]) expect(v >= 0 && v <= 1).toBe(true)
      for (let i = 0; i < n; i++)
        for (let j = i + 1; j < n; j++) expect(overlap(ds[i].x, ds[j].x) && overlap(ds[i].y, ds[j].y), `${ids[i]} 和 ${ids[j]} 重叠`).toBe(false)
    }
    // 4 个是 2×2:scene、scene2 在上排
    const d4 = autoDomains(4)
    expect(d4[0].y[0]).toBeGreaterThan(d4[2].y[1])
    expect(d4[1].x[0]).toBeGreaterThan(d4[0].x[1])
  })
  it('作者写了尺寸 / 写了任何一个 domain:照他的,不自动排', () => {
    const p = ok({ data: [surf(), surf('scene2')], layout: { width: 700, scene2: { domain: { x: [0.6, 1] } } } })
    expect(p.w).toBe(700)
    expect(sc(p, 'scene').domain).toBeUndefined()
    expect(sc(p, 'scene2').domain).toEqual({ x: [0.6, 1] })
    expect((p.data[0] as { colorbar?: unknown }).colorbar).toBeUndefined()
    // 只写了一部分 domain:没写的那格,小标题按 plotly 的默认分区(沿 x 均分)放,不是整张的正中
    const q = ok({ data: [surf(), surf('scene2')], layout: { scene: { title: '前' }, scene2: { title: '后', domain: { x: [0.6, 1] } } } })
    const xs = (q.layout.annotations as { x: number }[]).map((a) => a.x)
    expect(xs).toEqual([0.25, 0.8])
  })
  it('小标题糖:scene.title → 居中在那格上沿的注释,scene 上删掉;顶边多留地方;作者自己的注释保留', () => {
    const p = ok({ data: [surf(undefined, { showscale: false }), surf('scene2', { showscale: false })], layout: { scene: { title: '前' }, scene2: { title: { text: '后' } }, annotations: [{ text: '我的' }] } })
    const notes = p.layout.annotations as { text: string; x: number; y: number; xref: string }[]
    expect(notes.map((n) => n.text)).toEqual(['我的', '前', '后'])
    const d2 = dom(p, 'scene2')
    expect(notes[2]).toMatchObject({ xref: 'paper', yref: 'paper', x: (d2.x[0] + d2.x[1]) / 2, y: d2.y[1], showarrow: false })
    expect(sc(p, 'scene').title).toBeUndefined()
    expect((p.layout.margin as { t: number }).t).toBe(10 + 28)
    const mine = ok({ data: [surf(), surf('scene2')], layout: { margin: { t: 5 }, scene: { title: '前' } } })
    expect((mine.layout.margin as { t: number }).t).toBe(5)
  })
  it('色条挪到各自那格右边,那格让出地方;作者写了 colorbar.x 的不动;scatter3d 的挂在 marker 上', () => {
    const p = ok({
      data: [surf(), surf('scene2', { colorbar: { x: 0.3, title: '我的' } }), { type: 'scatter3d', scene: 'scene3', x: [1], y: [1], z: [1], marker: { color: [1], showscale: true } }]
    })
    const [d1, d2, d3] = ['scene', 'scene2', 'scene3'].map((id) => dom(p, id))
    const auto = autoDomains(3)
    const cb1 = (p.data[0] as { colorbar: { x: number; xanchor: string; thickness: number } }).colorbar
    expect(d1.x[1]).toBeLessThan(auto[0].x[1])
    expect(cb1.x).toBeGreaterThan(d1.x[1])
    expect(cb1.x).toBeLessThan(auto[0].x[1])
    expect(cb1.xanchor).toBe('left')
    expect(d2.x).toEqual(auto[1].x)
    expect((p.data[1] as { colorbar: unknown }).colorbar).toEqual({ x: 0.3, title: { text: '我的' } })
    const cb3 = (p.data[2] as { marker: { colorbar: { x: number }; color: number[] } }).marker
    expect(cb3.colorbar.x).toBeGreaterThan(d3.x[1])
    expect(cb3.color).toEqual([1])
  })
  it(`超过 ${MAX_SCENES} 个报错`, () => {
    const ids = ['scene', 'scene2', 'scene3', 'scene4', 'scene5']
    expect(bad({ data: ids.map((id) => surf(id)) })).toMatch(/最多 4 个三维 scene 并排,现在有 5 个/)
  })
})

describe('normalizeTitles', () => {
  it('字符串 title 全树转成 {text}(plotly v3 起字符串会被静默丢掉)', () => {
    const r = ok({
      data: [{ type: 'surface', z: [[1]], colorbar: { title: '温度' } }],
      layout: { title: '主标题', scene: { xaxis: { title: 'X 轴' } } }
    })
    expect((r.layout as any).title).toEqual({ text: '主标题' })
    expect((r.layout as any).scene.xaxis.title).toEqual({ text: 'X 轴', font: { color: THEME.fg } })
    expect((r.data[0] as any).colorbar.title).toEqual({ text: '温度' })
    expect(r.title).toBe('主标题')
  })
  it('对象写法原样;不动数字数组', () => {
    const z = [[1, 2]]
    expect(normalizeTitles({ title: { text: 'a' }, z })).toEqual({ title: { text: 'a' }, z })
  })
  it('图标题里的 HTML 标签不进 alt', () => {
    expect(ok({ data: [{ type: 'surface' }], layout: { title: { text: '<b>粗</b>体' } } }).title).toBe('粗体')
  })
})
