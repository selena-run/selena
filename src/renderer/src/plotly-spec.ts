// ```plotly 源码 → 能直接交给 Plotly 的 figure:**纯函数这一半**(2026-12-17)。
// 不碰 DOM、不 import plotly,所以能在 node 里单测;画图那一半在 plotly-render.ts。
// 方案稿:设计文档(§4 写法、§6 安全、§8.2 报错文案)。
//
// 这里做五件事,顺序就是下面 `preparePlotly` 的顺序:
//   ① JSON 解析,错了报行列(模型看不到红字,但用户会把红字贴回给它 —— 文案要指到位置)。
//   ② 形状检查:`data` 是 trace 数组;trace 类型必须在 gl3d 包里。plotly 遇到不认识的类型**不抛错,画一张空图**,
//      所以只能在画之前自己查。
//   ③ 拒绝会联网 / 读文件的写法:trace 上的 `src`(P2 才做)、`layout.images`(远程图片)。
//   ④ 函数糖:`{"type":"surface","fn":"sin(x)*cos(y)","x":[-3,3],"y":[-3,3],"n":60}` 展开成 x / y / z 网格;
//      参数曲面 `"fn":{"x":"…","y":"…","z":"…"}` + `"u"` `"v"` 范围(球面、环面),范围两头可以写 `"2*pi"`。
//   ⑤ 封顶 + 主题合并:作者写的 layout 优先,没写的按皮的颜色补。
//   ⑥ 多 scene(并排对比,P2):自动排 domain、每格的小标题、色条贴各自那格(`arrangeScenes`)。

import { boxOfLayout, MAX_SCENES, sceneIdsOf } from './plotly-box'
import { compileExpr, PlotExprError } from './plot-expr'
import type { Cameras } from './plotly-camera'

type Obj = Record<string, unknown>

/** gl3d 分包里实际有的 trace(4.3.1;升级时 plotly-render.test 会对着真包核一遍)。2D `scatter` 放行是用户定的(§10 ③)。 */
export const PLOTLY_TYPES = ['surface', 'scatter3d', 'mesh3d', 'isosurface', 'volume', 'cone', 'streamtube', 'scatter'] as const

/** 这几种是常见的**二维**图,包里没有;报错时顺手指个路。 */
const VEGA_HINT = new Set(['bar', 'heatmap', 'histogram', 'histogram2d', 'pie', 'box', 'violin', 'contour', 'line', 'area', 'scattergl', 'scatterpolar', 'funnel', 'waterfall', 'treemap', 'sunburst'])

/** 函数糖网格边上最多几个点(200 → 4 万个点)。 */
export const MAX_FN_N = 200
const DEFAULT_FN_N = 50
/** 整张图最多多少个数(所有 trace 里所有数组的数值叶子加起来)。数从探针量出来,见方案稿 §3。 */
export const MAX_NUMBERS = 300_000
/** 源码最长多少字符。30 万个数按每个 ~8 字符算 2.4 MB,留点余量。 */
export const MAX_SRC = 3_000_000

export type PlotlyTheme = { fg: string; muted: string; border: string; accent: string; font: string }

export type Prepared = { data: Obj[]; layout: Obj; w: number; h: number; title: string }

/** JSON.parse 的报错补上行列。新版 V8 自己会带 `(line 3 column 14)`,带了就不重复。 */
function jsonError(src: string, e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (/line \d+ column \d+/.test(msg)) return `不是合法的 JSON:${msg}`
  const m = /position (\d+)/.exec(msg)
  if (!m) return `不是合法的 JSON:${msg}`
  const pos = Number(m[1])
  const before = src.slice(0, pos)
  const line = before.split('\n').length
  const col = pos - before.lastIndexOf('\n')
  return `不是合法的 JSON:第 ${line} 行第 ${col} 列附近,${msg}`
}

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

/** 数组里有多少个数值叶子(嵌套数组展开数;字符串、null 不算)。超过 `cap` 就提前停。 */
function countNumbers(v: unknown, cap: number, acc = { n: 0 }): number {
  if (acc.n > cap) return acc.n
  if (typeof v === 'number') acc.n++
  else if (Array.isArray(v)) for (const x of v) countNumbers(x, cap, acc)
  else if (isObj(v)) for (const k of Object.keys(v)) countNumbers(v[k], cap, acc)
  return acc.n
}

/**
 * 范围 `[起, 止]`。两头可以是数,也可以是只含常量的表达式字符串(`"2*pi"`、`"-pi/2"`)—— 参数曲面的范围
 * 几乎都是 π 的倍数,逼模型写 6.283185 既难看又会被截短出接缝。起 < 止,否则返回 null。
 */
function range2(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length !== 2) return null
  const [a, b] = v.map((x) => {
    if (typeof x === 'number') return x
    if (typeof x !== 'string') return NaN
    try {
      return compileExpr(x, [])({})
    } catch {
      return NaN
    }
  })
  if (!Number.isFinite(a) || !Number.isFinite(b) || a >= b) return null
  return [a, b]
}

const linspace = (r: [number, number], n: number): number[] => Array.from({ length: n }, (_, i) => r[0] + ((r[1] - r[0]) * i) / (n - 1))

/** `n`:一个整数(两个方向一样),或者 `[nu, nv]`。 */
function gridN(t: Obj, where: string): [number, number] {
  const raw = t.n === undefined ? DEFAULT_FN_N : t.n
  const pair = Array.isArray(raw) ? raw : [raw, raw]
  if (pair.length !== 2 || pair.some((n) => typeof n !== 'number' || !Number.isInteger(n) || n < 2))
    throw new PlotExprError(`${where}:n 要是 2 以上的整数,或者 [两个整数] 分别给两个方向`)
  for (const n of pair as number[])
    if (n > MAX_FN_N) throw new PlotExprError(`${where}:n=${n} 超过上限 ${MAX_FN_N}(一个方向最多 ${MAX_FN_N} 个点)`)
  return pair as [number, number]
}

function compileIn(where: string, label: string, src: unknown, vars: string[]): ReturnType<typeof compileExpr> {
  if (typeof src !== 'string') throw new PlotExprError(`${where}:${label} 要是一个表达式字符串`)
  try {
    return compileExpr(src, vars)
  } catch (e) {
    throw new PlotExprError(`${where}:${label} "${src}" ${(e as Error).message}`)
  }
}

/**
 * ④ 函数糖展开。返回新的 trace,不改原对象。两种写法,都只配 surface:
 *   · `"fn":"sin(x)*cos(y)"` + `"x":[起,止]` `"y":[起,止]` —— z = f(x, y),单值曲面
 *   · `"fn":{"x":"…","y":"…","z":"…"}` + `"u":[起,止]` `"v":[起,止]` —— 参数曲面,三个表达式关于 u、v。
 *     球面、环面这类闭合曲面用它:一张网格首尾相接,没有拆成两半时赤道上的锯齿接缝
 */
export function expandFn(t: Obj, idx: number): Obj {
  const where = `第 ${idx + 1} 个 trace`
  const type = t.type ?? 'surface'
  if (type !== 'surface') throw new PlotExprError(`${where}:fn 只能配 "type":"surface"(曲面),这里写的是 "${String(type)}"`)
  if (isObj(t.fn)) return expandParametric(t, t.fn, where)
  if (typeof t.fn !== 'string')
    throw new PlotExprError(`${where}:fn 要是一个字符串(z = f(x, y),比如 "sin(x)*cos(y)"),或者 {"x":"…","y":"…","z":"…"}(参数曲面,关于 u、v)`)
  const xr = range2(t.x)
  const yr = range2(t.y)
  if (!xr || !yr) throw new PlotExprError(`${where}:用 fn 时 x、y 要写成范围 [起, 止](起 < 止),比如 "x":[-3,3] 或 "x":["-pi","pi"]`)
  const [nx, ny] = gridN(t, where)
  const f = compileIn(where, 'fn', t.fn, ['x', 'y'])
  const xs = linspace(xr, nx)
  const ys = linspace(yr, ny)
  let finite = 0
  const vars = { x: 0, y: 0 }
  // plotly surface 的 z 是 z[行=y][列=x]
  const z = ys.map((y) =>
    xs.map((x) => {
      vars.x = x
      vars.y = y
      const v = f(vars)
      if (Number.isFinite(v)) {
        finite++
        return v
      }
      return null // 定义域外留空洞,plotly 会断开不画
    })
  )
  if (finite === 0) throw new PlotExprError(`${where}:fn "${t.fn}" 在 x∈[${xr}]、y∈[${yr}] 里一个有效值都没有(全是 NaN / 无穷)`)
  const out: Obj = { ...t, type: 'surface', x: xs, y: ys, z }
  delete out.fn
  delete out.n
  return out
}

function expandParametric(t: Obj, fn: Obj, where: string): Obj {
  const extra = Object.keys(fn).filter((k) => k !== 'x' && k !== 'y' && k !== 'z')
  if (extra.length || !('x' in fn && 'y' in fn && 'z' in fn))
    throw new PlotExprError(`${where}:参数曲面的 fn 要正好写 x、y、z 三个表达式(关于 u、v),比如 {"x":"cos(u)*sin(v)","y":"sin(u)*sin(v)","z":"cos(v)"}`)
  // 把 x / y 当成坐标范围是 z=f(x,y) 那种写法;混着写多半是写串了,别悄悄挑一个
  if (t.x !== undefined || t.y !== undefined || t.z !== undefined)
    throw new PlotExprError(`${where}:参数曲面的范围写在 u、v 上("u":[0,"2*pi"]),trace 上不要再写 x / y / z`)
  const ur = range2(t.u)
  const vr = range2(t.v)
  if (!ur || !vr) throw new PlotExprError(`${where}:参数曲面要写 u、v 的范围 [起, 止](起 < 止),比如 "u":[0,"2*pi"]、"v":[0,"pi"]`)
  const [nu, nv] = gridN(t, where)
  const fx = compileIn(where, 'fn.x', fn.x, ['u', 'v'])
  const fy = compileIn(where, 'fn.y', fn.y, ['u', 'v'])
  const fz = compileIn(where, 'fn.z', fn.z, ['u', 'v'])
  const us = linspace(ur, nu)
  const vs = linspace(vr, nv)
  const X: (number | null)[][] = []
  const Y: (number | null)[][] = []
  const Z: (number | null)[][] = []
  const vars = { u: 0, v: 0 }
  let finite = 0
  // surface 的 x / y / z 都是二维时,三者同形状:行 = v,列 = u
  for (const v of vs) {
    const rx: (number | null)[] = []
    const ry: (number | null)[] = []
    const rz: (number | null)[] = []
    for (const u of us) {
      vars.u = u
      vars.v = v
      const a = fx(vars)
      const b = fy(vars)
      const c = fz(vars)
      // 三个里有一个不是有限数,三个一起留空 —— 和 z=f(x,y) 的空洞一样,plotly 在这里断开不画
      if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) {
        finite++
        rx.push(a)
        ry.push(b)
        rz.push(c)
      } else {
        rx.push(null)
        ry.push(null)
        rz.push(null)
      }
    }
    X.push(rx)
    Y.push(ry)
    Z.push(rz)
  }
  if (finite === 0) throw new PlotExprError(`${where}:参数曲面在 u∈[${ur}]、v∈[${vr}] 里一个有效点都没有(全是 NaN / 无穷)`)
  const out: Obj = { ...t, type: 'surface', x: X, y: Y, z: Z }
  delete out.fn
  delete out.n
  delete out.u
  delete out.v
  return out
}

/**
 * `"title": "X"` → `"title": {"text": "X"}`,整棵树里每个叫 title 的字符串都转。plotly.js 从 v3 起只认对象写法,
 * 字符串会被**静默丢掉**(不报错、标题不见);而模型和老教程里满是字符串写法。plotly 的 schema 里所有叫
 * `title` 的属性(图标题、坐标轴、色标、图例)都是对象,所以全树转是安全的。
 */
export function normalizeTitles<T>(v: T): T {
  if (Array.isArray(v)) return v.map(normalizeTitles) as T
  if (!isObj(v)) return v
  const out: Obj = {}
  for (const k of Object.keys(v)) {
    const x = v[k]
    out[k] = k === 'title' && typeof x === 'string' ? { text: x } : typeof x === 'object' && x !== null && !isNumArray(x) ? normalizeTitles(x) : x
  }
  return out as T
}

/** 纯数字数组不往里走(z 矩阵几万个数,没必要逐个看)。 */
const isNumArray = (x: object): boolean => Array.isArray(x) && x.length > 0 && typeof x[0] === 'number'

/** ⑤ 主题:作者写的优先,没写的补上。深合并只走普通对象,数组整个替换(和 plotly 自己的 template 语义一致)。 */
function deepDefaults(base: Obj, over: Obj): Obj {
  const out: Obj = { ...base }
  for (const k of Object.keys(over)) {
    const b = out[k]
    const o = over[k]
    out[k] = isObj(b) && isObj(o) ? deepDefaults(b, o) : o
  }
  return out
}

/** plotly 默认的十色,第一个换成皮的强调色。 */
const COLORWAY_TAIL = ['#ff7f0e', '#2ca02c', '#d62728', '#9467bd', '#8c564b', '#e377c2', '#7f7f7f', '#bcbd22', '#17becf']

/** 色相差小于这个度数、两边又都有颜色(不是灰),就算「分不开」。手账昼篇 accent 锈红 #b5602e 和橙
 *  #ff7f0e 只差 6°,并排两团点云是一片;红 #d62728 差 22° 还分得开,所以卡在 20。 */
const HUE_CLASH_DEG = 20

/** `rgb(…)` / `#rrggbb` / `#rgb` → [色相°, 饱和度 0..1];认不出来回 null(就不筛)。 */
export function hueSat(css: string): [number, number] | null {
  let rgb: number[] | null = null
  const m = css.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i)
  if (m) rgb = [m[1], m[2], m[3]].map(Number)
  else {
    const h = css.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1]
    if (h) rgb = (h.length === 3 ? h.split('').map((c) => c + c) : h.match(/../g)!).map((x) => parseInt(x, 16))
  }
  if (!rgb || rgb.some((v) => !Number.isFinite(v))) return null
  const [r, g, b] = rgb.map((v) => v / 255)
  const max = Math.max(r, g, b)
  const d = max - Math.min(r, g, b)
  if (d === 0) return [0, 0]
  const hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [(hue * 60 + 360) % 360, d / max]
}

/** 强调色打头,后面去掉和它色相撞的那几支(灰的不算撞)。 */
export function colorwayFor(accent: string): string[] {
  const a = hueSat(accent)
  if (!a || a[1] < 0.25) return [accent, ...COLORWAY_TAIL]
  return [
    accent,
    ...COLORWAY_TAIL.filter((c) => {
      const [h, s] = hueSat(c)!
      const dh = Math.abs(h - a[0])
      return s < 0.25 || Math.min(dh, 360 - dh) >= HUE_CLASH_DEG
    })
  ]
}

/** plotly 默认 eye 1.25 的 1.3 倍。为什么是这个数见 themedLayout。 */
export const DEFAULT_EYE = { x: 1.625, y: 1.625, z: 1.625 }

export function themedLayout(layout: Obj, data: Obj[], t: PlotlyTheme, w: number, h: number): Obj {
  const axis3d = {
    color: t.muted,
    gridcolor: t.border,
    zerolinecolor: t.muted,
    linecolor: t.border,
    showbackground: false,
    backgroundcolor: 'rgba(0,0,0,0)',
    title: { font: { color: t.fg } }
  }
  const axis2d = { color: t.muted, gridcolor: t.border, zerolinecolor: t.border, linecolor: t.border, title: { font: { color: t.fg } } }
  const hasTitle = isObj(layout.title) ? !!layout.title.text : typeof layout.title === 'string' && !!layout.title
  const base: Obj = {
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    font: { color: t.fg, family: t.font },
    colorway: colorwayFor(t.accent),
    // 点云的 marker 常写得很小(2~3),图例跟着缩成看不见的点;图例符号固定大小
    legend: { font: { color: t.fg }, itemsizing: 'constant' },
    margin: { l: 10, r: 10, t: hasTitle ? 48 : 10, b: 10 }
  }
  // 每个 scene(`scene`、`scene2`…)都补一份坐标轴配色:trace 上点名的 + layout 里写了的
  const scenes = new Set<string>()
  const axes2d = new Set<string>()
  for (const tr of data) {
    const type = String(tr.type ?? 'scatter')
    if (type === 'scatter') {
      axes2d.add(axisKey('x', tr.xaxis))
      axes2d.add(axisKey('y', tr.yaxis))
    } else scenes.add(typeof tr.scene === 'string' ? tr.scene : 'scene')
  }
  for (const k of Object.keys(layout)) if (/^scene\d*$/.test(k)) scenes.add(k)
  for (const s of scenes) base[s] = { bgcolor: 'rgba(0,0,0,0)', xaxis: axis3d, yaxis: axis3d, zaxis: axis3d }
  if (axes2d.size) {
    base.margin = { l: 56, r: 16, t: hasTitle ? 48 : 16, b: 48 }
    for (const a of axes2d) base[a] = axis2d
  }
  const merged = deepDefaults(base, layout)
  // 机位默认往后退。plotly 默认 eye (1.25, 1.25, 1.25) 下,z 轴刻度、轴标题和底角的 x / y 刻度
  // 会伸出 scene 的矩形,GL 层画不到矩形外 —— 快照左边、底边被切(加 margin 没用,只是挪切口)。
  // 1.3 倍是 5 张靶图(带色条、长刻度、aspectmode data、点云、参数球面)全部不挨边的最小档,
  // 1.25 倍时带色条的那张底边还挨着;代价是图形缩小 8~18%(e2e/labs/_plotly-zclip-probe.mjs)。
  // 作者写了 eye 就整个照他的,不拿默认值去补他没写的分量。
  for (const s of scenes) {
    const sc = merged[s]
    const cam = isObj(sc) && isObj(sc.camera) ? sc.camera : {}
    if (isObj(sc) && !isObj(cam.eye)) sc.camera = { ...cam, eye: { ...DEFAULT_EYE } }
  }
  merged.width = w
  merged.height = h
  merged.autosize = false
  return merged
}

type Domain = { x: [number, number]; y: [number, number] }

/** 格与格之间留的空(占绘图区的比例)。 */
const GAP = 0.04
/** 每格右边给色条留的像素(条 14 + 刻度字 ~40 + 缝)。 */
const BAR_PX = 64
/** 有小标题时顶边多留的像素。 */
const SCENE_TITLE_PX = 28

/** n 个 scene 的自动 domain(按 ids 的顺序):2、3 个排一行,4 个 2×2(上排 1、2,下排 3、4)。尺寸见 plotly-box 的 MULTI_BOX。 */
export function autoDomains(n: number): Domain[] {
  if (n === 4) {
    const cols: [number, number][] = [
      [0, 0.5 - GAP / 2],
      [0.5 + GAP / 2, 1]
    ]
    const rows: [number, number][] = [
      [0.5 + GAP, 1],
      [0, 0.5 - GAP]
    ]
    return [0, 1, 2, 3].map((i) => ({ x: cols[i % 2], y: rows[Math.floor(i / 2)] }))
  }
  const w = (1 - GAP * (n - 1)) / n
  return Array.from({ length: n }, (_, i) => ({ x: [i * (w + GAP), i === n - 1 ? 1 : i * (w + GAP) + w], y: [0, 1] }))
}

/** 这个 trace 会不会画色条,画的话 colorbar 挂在哪个对象上(scatter3d 在 marker 上)。 */
function barHolder(tr: Obj): 'trace' | 'marker' | null {
  const type = String(tr.type ?? 'scatter')
  if (type === 'scatter3d') return isObj(tr.marker) && tr.marker.showscale === true ? 'marker' : null
  if (tr.showscale === false) return null
  if (type === 'mesh3d') return tr.intensity !== undefined ? 'trace' : null
  return ['surface', 'isosurface', 'volume', 'cone', 'streamtube'].includes(type) ? 'trace' : null
}

const sceneOf = (tr: Obj): string => {
  const m = typeof tr.scene === 'string' ? /^scene(\d*)$/.exec(tr.scene) : null
  return m && m[1] && Number(m[1]) > 1 ? `scene${Number(m[1])}` : 'scene'
}

/**
 * ⑥ 2~4 个 scene 时(1 个时什么都不做,单图的快照和以前逐像素一样):
 *   · 作者一个 domain 都没写 ⇒ 按 `autoDomains` 排开(plotly 默认每个 scene 都占满整张,全叠在一起);
 *   · `"scene2":{"title":"…"}` 小标题糖:plotly 的 scene 没有 title 属性(写了被静默忽略),换成一条
 *     居中在那格上沿的 paper 注释;
 *   · 自动排的时候,每格的色条挪到**那格右边**(plotly 默认所有色条都在整张图最右边,叠成一摞),
 *     那格往左让出 BAR_PX。作者写了 colorbar.x 的照他的,那格也不让。
 * 不改入参,返回新的 data;layout 原地改(调用方传进来的是 themedLayout 新造的那份)。
 */
/** 多 scene 时 x / y 轴刻度的上限个数(plotly 的 nticks 是「最多」,范围 4 的轴出 1 一档、5 个数) */
const SCENE_NTICKS = 5
const TICK_KEYS = ['nticks', 'dtick', 'tickvals', 'tickmode']

export function arrangeScenes(layout: Obj, data: Obj[], ids: string[], t: PlotlyTheme, w: number, authorLayout: Obj): Obj[] {
  if (ids.length < 2) return data
  const auto = !ids.some((id) => isObj(authorLayout[id]) && authorLayout[id].domain !== undefined)
  const margin = isObj(layout.margin) ? layout.margin : {}
  const plotW = Math.max(1, w - Number(margin.l ?? 0) - Number(margin.r ?? 0))
  const doms = autoDomains(ids.length)
  const out = data.map((tr) => ({ ...tr }))
  const notes: Obj[] = []
  ids.forEach((id, i) => {
    const sc = (isObj(layout[id]) ? layout[id] : (layout[id] = {})) as Obj
    let d: Domain
    if (auto) {
      d = { x: [...doms[i].x], y: [...doms[i].y] }
      const bars = out.filter((tr) => sceneOf(tr) === id && barHolder(tr))
      const free = bars.filter((tr) => {
        const h = barHolder(tr) === 'marker' ? (tr.marker as Obj) : tr
        return !(isObj(h.colorbar) && h.colorbar.x !== undefined)
      })
      if (free.length) {
        const cut = Math.min(BAR_PX / plotW, (d.x[1] - d.x[0]) / 3)
        const right = d.x[1]
        d.x[1] = right - cut
        for (const tr of free) {
          const own = barHolder(tr) === 'marker' ? (tr.marker = { ...(tr.marker as Obj) }) : tr
          const cb = isObj(own.colorbar) ? own.colorbar : {}
          own.colorbar = { x: d.x[1] + 4 / plotW, xanchor: 'left', y: (d.y[0] + d.y[1]) / 2, yanchor: 'middle', len: (d.y[1] - d.y[0]) * 0.85, lenmode: 'fraction', thickness: 14, ...cb }
        }
      }
      sc.domain = d
    } else {
      // 没写的那一维按 plotly 自己的默认补(subplot_defaults:gl3d 沿 x 均分成 [i/n, (i+1)/n],y 占满),
      // 小标题才放得到它真画的那格上
      const ad = isObj(sc.domain) ? sc.domain : {}
      const n = ids.length
      d = { x: Array.isArray(ad.x) ? (ad.x as [number, number]) : [i / n, (i + 1) / n], y: Array.isArray(ad.y) ? (ad.y as [number, number]) : [0, 1] }
    }
    // 一格只有单图一半多宽,x / y 还按单图的密度出刻度,底角那排数字就叠成一团(mac 实测 −1.5 −1 −0.5 挤在一起)。
    // 作者自己定了刻度(nticks / dtick / tickvals / tickmode)的轴照他的
    const authorSc = isObj(authorLayout[id]) ? authorLayout[id] : {}
    for (const ax of ['xaxis', 'yaxis'] as const) {
      const a = isObj(authorSc[ax]) ? authorSc[ax] : {}
      if (TICK_KEYS.some((k) => a[k] !== undefined)) continue
      sc[ax] = { ...(isObj(sc[ax]) ? sc[ax] : {}), nticks: SCENE_NTICKS }
    }
    const title = sc.title
    delete sc.title
    const text = isObj(title) && typeof title.text === 'string' ? title.text : ''
    if (text)
      notes.push({
        text,
        xref: 'paper',
        yref: 'paper',
        x: (d.x[0] + d.x[1]) / 2,
        y: d.y[1],
        xanchor: 'center',
        yanchor: 'bottom',
        showarrow: false,
        font: { color: t.fg, size: 14, ...(isObj(title) && isObj(title.font) ? title.font : {}) }
      })
  })
  if (notes.length) {
    layout.annotations = [...(Array.isArray(layout.annotations) ? layout.annotations : []), ...notes]
    // 顶上那排的小标题落在绘图区上沿外面,顶边要留出地方(作者自己写了 margin.t 就照他的)
    const authorT = isObj(authorLayout.margin) ? authorLayout.margin.t : undefined
    if (authorT === undefined) layout.margin = { ...margin, t: Number(margin.t ?? 0) + SCENE_TITLE_PX }
  }
  return out
}

/** trace 里写的 `x2` → layout 里的键 `xaxis2`。 */
function axisKey(letter: 'x' | 'y', v: unknown): string {
  const m = typeof v === 'string' ? new RegExp(`^${letter}(\\d*)$`).exec(v) : null
  return `${letter}axis${m?.[1] ?? ''}`
}

/** 一段 ```plotly 源码 → 能交给 Plotly 的 figure,或一句给人(和模型)看的报错。**不抛**。 */
/**
 * @param maxSrc 源码长度封顶。默认 MAX_SRC(作者手写进代码块的);`src` 读文件展开过的(plotly-data.ts)
 *   不按它卡 —— 每个文件已经被 READ_CAP 卡过,真正兜底的是下面的个数封顶 MAX_NUMBERS。
 */
export function preparePlotly(src: string, theme: PlotlyTheme, cams?: Cameras, maxSrc = MAX_SRC): Prepared | { err: string } {
  if (src.length > maxSrc) return { err: `源码太长(${(src.length / 1e6).toFixed(1)} MB,上限 ${maxSrc / 1e6} MB)` }
  let spec: unknown
  try {
    spec = JSON.parse(src)
  } catch (e) {
    return { err: jsonError(src, e) }
  }
  if (!isObj(spec)) return { err: '要是一个 JSON 对象:{"data": [ … ], "layout": { … }}' }
  if (!Array.isArray(spec.data) || spec.data.length === 0)
    return { err: '缺 "data":要是一个非空数组,每一项是一个 trace,比如 {"type":"surface","z":[[…]]}' }
  if (spec.layout !== undefined && !isObj(spec.layout)) return { err: '"layout" 要是一个对象' }
  const layout: Obj = normalizeTitles({ ...((spec.layout as Obj | undefined) ?? {}) })
  if (layout.images !== undefined) return { err: '不支持 layout.images(会去加载外部图片)' }

  const data: Obj[] = []
  try {
    for (const [i, raw] of spec.data.entries()) {
      const where = `第 ${i + 1} 个 trace`
      if (!isObj(raw)) return { err: `${where}要是一个对象` }
      // 到这儿还带着 src = 没被 diagram-blocks 的 resolvePlotlySrc 展开过(它展开时会删掉);正常走不到
      if (raw.src !== undefined) return { err: `${where}:src 没有被读进来` }
      let t = normalizeTitles(raw)
      if (t.fn !== undefined) t = expandFn(t, i)
      const type = t.type
      if (type === undefined) {
        // plotly 不写 type 默认是 2D scatter —— 带着 z 的多半是想画 3D 却漏写了,别静默画成平面
        if (t.z !== undefined) return { err: `${where}:没写 type。三维的要写明 "type":"surface"(曲面)或 "scatter3d"(散点)` }
      } else if (typeof type !== 'string' || !(PLOTLY_TYPES as readonly string[]).includes(type)) {
        const hint = typeof type === 'string' && VEGA_HINT.has(type) ? ';二维图表请用 ```vega-lite' : ''
        return { err: `${where}:"type":${JSON.stringify(type)} 不支持。能用:${PLOTLY_TYPES.join(' / ')}${hint}` }
      }
      data.push(t)
    }
  } catch (e) {
    return { err: e instanceof Error ? e.message : String(e) }
  }

  const nums = countNumbers(data, MAX_NUMBERS)
  if (nums > MAX_NUMBERS) return { err: `数据太多(超过 ${MAX_NUMBERS.toLocaleString('en-US')} 个数):抽样,或者减小 n` }
  const ids = sceneIdsOf(data)
  if (ids.length > MAX_SCENES) return { err: `最多 ${MAX_SCENES} 个三维 scene 并排,现在有 ${ids.length} 个(${ids.join('、')}):拆成几张图` }

  const { w, h } = boxOfLayout(layout, ids.length)
  const t = layout.title
  const title = (isObj(t) && typeof t.text === 'string' ? t.text : typeof t === 'string' ? t : '').replace(/<[^>]*>/g, '')
  const themed = themedLayout(layout, data, theme, w, h)
  const arranged = arrangeScenes(themed, data, ids, theme, w, layout)
  // 查看层里手转过的视角(plotly-camera.ts)整个盖过作者 / 默认的机位;只盖这张图里确实有的 scene
  if (cams) for (const [id, cam] of Object.entries(cams)) if (isObj(themed[id])) (themed[id] as Obj).camera = structuredClone(cam)
  return { data: arranged, layout: themed, w, h, title }
}
