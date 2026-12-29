// ```plotly 的外部数据 `src`(P2,2026-12-17)—— **纯函数这一半**:解析数据文件、把列填进 trace。
// 读文件、解析相对路径、缓存在 diagram-blocks.ts(那边知道这份 md 在哪个目录、拿哪个项目去读)。
//
// 写法(一个 trace 一个 src,只在 md 文件预览里认,聊天里没有「所在目录」):
//   {"type":"scatter3d","mode":"markers","src":"data/points.csv","x":"lon","y":"lat","z":"depth"}
//   · 路径相对这份 md 所在的目录,和 md 里的相对图片同一套规则(不许走出项目根、不许 URL)。
//   · .csv / .tsv:第一行是列名;数字列变数字,空格子 = 空洞(null),别的原样是字符串(可以当 text)。
//   · .json:`{"列名":[…], …}` 或 `[{"列名":值, …}, …]` 两种;列里可以直接放二维数组(曲面的 z 矩阵)。
//   · trace 里 x / y / z 这类数据字段写**列名**就填那一列;没写的话有同名列(x、y、z…)就用同名列。
//   · 曲面(surface)给的是长表(每行一个点 x, y, z)时,自动铺成网格:x、y 各取不重复的值排序,
//     缺的格子留洞。z 已经是二维的(json 里直接给矩阵)就不铺。
//
// 报错都是给人(和模型)看的一句中文,说清是哪个文件、哪一列、有哪些列可选。

export type Cell = number | string | null
/** 列名 → 一列值。json 里给的二维数组原样放着(曲面 z 矩阵)。 */
export type Table = { cols: Map<string, unknown[]>; rows: number }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

/** 数据字段:写成字符串时当列名。嵌套的写 `marker.color` 这样。 */
export const DATA_KEYS = [
  'x', 'y', 'z', 'u', 'v', 'w', 'i', 'j', 'k', 'value', 'intensity', 'surfacecolor',
  'text', 'hovertext', 'customdata', 'ids', 'marker.color', 'marker.size', 'line.color'
] as const
/** 这几个字段写了字符串却不是列名 —— 一定是写错了(text 之类可以是一句常量,不算)。 */
const MUST_BE_COLUMN = new Set(['x', 'y', 'z', 'u', 'v', 'w', 'i', 'j', 'k', 'value', 'intensity', 'surfacecolor', 'marker.size'])
/** 没写时按同名列自动填的。 */
const AUTO_KEYS = ['x', 'y', 'z', 'u', 'v', 'w', 'i', 'j', 'k', 'value', 'intensity']

/** 曲面铺网格后的格子数上限(和 n 的上限 200×200 同一个量级再放宽)。 */
export const MAX_GRID = 250_000

const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function cell(raw: string): Cell {
  const s = raw.trim()
  if (s === '') return null
  if (NUM_RE.test(s)) return Number(s)
  const low = s.toLowerCase()
  if (low === 'nan' || low === 'null' || low === 'na') return null
  return s
}

/** RFC 4180 的子集:引号包住的格子里可以有分隔符、换行,`""` 是一个引号。第一行是列名。 */
export function parseDelimited(text: string, sep: ',' | '\t', name: string): Table | { err: string } {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const rows: string[][] = []
  let row: string[] = []
  let f = ''
  let q = false
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (q) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          f += '"'
          i++
        } else q = false
      } else f += c
    } else if (c === '"' && f.trim() === '') {
      f = ''
      q = true
    } else if (c === sep) {
      row.push(f)
      f = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++
      row.push(f)
      f = ''
      if (row.length > 1 || row[0].trim() !== '') rows.push(row)
      row = []
    } else f += c
  }
  if (q) return { err: `${name}:有一个引号没闭合` }
  row.push(f)
  if (row.length > 1 || row[0].trim() !== '') rows.push(row)
  if (rows.length === 0) return { err: `${name} 是空的` }
  const head = rows[0].map((h, i) => h.trim() || `列${i + 1}`)
  const cols = new Map<string, unknown[]>()
  const arrs = head.map(() => [] as Cell[])
  for (let r = 1; r < rows.length; r++) for (let c = 0; c < head.length; c++) arrs[c].push(cell(rows[r][c] ?? ''))
  head.forEach((h, i) => {
    if (!cols.has(h)) cols.set(h, arrs[i])
  })
  return { cols, rows: rows.length - 1 }
}

export function tableFromJson(v: unknown, name: string): Table | { err: string } {
  const cols = new Map<string, unknown[]>()
  if (isObj(v)) {
    let rows = 0
    for (const [k, col] of Object.entries(v)) {
      if (!Array.isArray(col)) return { err: `${name}:「${k}」要是一个数组(一列值)` }
      cols.set(k, col)
      rows = Math.max(rows, col.length)
    }
    if (!cols.size) return { err: `${name} 里一列都没有` }
    return { cols, rows }
  }
  if (Array.isArray(v)) {
    if (!v.length) return { err: `${name} 是空数组` }
    const keys: string[] = []
    for (const r of v) {
      if (!isObj(r)) return { err: `${name}:数组的每一项要是一个对象({"列名": 值})` }
      for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k)
    }
    for (const k of keys) cols.set(k, v.map((r) => ((r as Obj)[k] ?? null) as unknown))
    return { cols, rows: v.length }
  }
  return { err: `${name}:要么是 {"列名":[…]},要么是 [{"列名":值}, …]` }
}

/** 按扩展名解析一份数据文件的文本。 */
export function parseDataFile(name: string, text: string): Table | { err: string } {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase()
  if (ext === 'csv') return parseDelimited(text, ',', name)
  if (ext === 'tsv') return parseDelimited(text, '\t', name)
  if (ext === 'json') {
    try {
      return tableFromJson(JSON.parse(text), name)
    } catch (e) {
      return { err: `${name} 不是合法的 JSON(${e instanceof Error ? e.message : String(e)})` }
    }
  }
  return { err: `${name}:只认 .csv / .tsv / .json` }
}

/** 源码里所有 trace 的 `src`(去重,原样)。源码不是 JSON / 没有 src → 空数组。 */
export function sourcesOf(spec: unknown): string[] {
  if (!isObj(spec) || !Array.isArray(spec.data)) return []
  const out: string[] = []
  for (const t of spec.data) if (isObj(t) && typeof t.src === 'string' && !out.includes(t.src)) out.push(t.src)
  return out
}

function getPath(o: Obj, key: string): unknown {
  const [a, b] = key.split('.')
  if (b === undefined) return o[a]
  return isObj(o[a]) ? (o[a] as Obj)[b] : undefined
}
function setPath(o: Obj, key: string, v: unknown): void {
  const [a, b] = key.split('.')
  if (b === undefined) o[a] = v
  else o[a] = { ...(isObj(o[a]) ? (o[a] as Obj) : {}), [b]: v }
}

const listCols = (t: Table): string => [...t.cols.keys()].slice(0, 20).join('、') + (t.cols.size > 20 ? ' …' : '')

/** 长表 → 网格:x、y 各取不重复的值(数字按大小,别的按出现顺序),z[yi][xi],缺的留洞。 */
function pivot(xs: unknown[], ys: unknown[], zs: unknown[], name: string): { x: unknown[]; y: unknown[]; z: unknown[][] } | { err: string } {
  const uniq = (a: unknown[]): unknown[] => {
    const u = [...new Set(a.filter((v) => v !== null && v !== undefined))]
    return u.every((v) => typeof v === 'number') ? (u as number[]).sort((p, q) => p - q) : u
  }
  const ux = uniq(xs)
  const uy = uniq(ys)
  if (ux.length * uy.length > MAX_GRID)
    return { err: `${name}:铺成网格是 ${ux.length} × ${uy.length} 格,超过上限 ${MAX_GRID.toLocaleString('en-US')}(x、y 是不是没取整 / 不在网格上?)` }
  const ix = new Map(ux.map((v, i) => [v, i]))
  const iy = new Map(uy.map((v, i) => [v, i]))
  const z: unknown[][] = uy.map(() => ux.map(() => null))
  for (let r = 0; r < zs.length; r++) {
    const a = ix.get(xs[r])
    const b = iy.get(ys[r])
    if (a !== undefined && b !== undefined) z[b][a] = zs[r] ?? null
  }
  return { x: ux, y: uy, z }
}

/**
 * 把 `tables`(src 原样 → 解析好的表)填进源码:每个带 src 的 trace,数据字段的列名换成那一列,删掉 src。
 * 返回新的 spec 对象(不改入参),或一句报错。包一层 `{ spec }`:spec 自己可能就有个叫 err 的键。
 */
export function inlineSources(spec: unknown, tables: Map<string, Table>): { spec: unknown } | { err: string } {
  if (!isObj(spec) || !Array.isArray(spec.data)) return { spec }
  const data: unknown[] = []
  for (const [i, raw] of spec.data.entries()) {
    if (!isObj(raw) || typeof raw.src !== 'string') {
      data.push(raw)
      continue
    }
    const name = raw.src
    const where = `第 ${i + 1} 个 trace(${name})`
    const tb = tables.get(name)
    if (!tb) return { err: `${where}:数据没读到` }
    const t: Obj = { ...raw }
    delete t.src
    if (t.fn !== undefined) return { err: `${where}:src 和 fn 二选一` }
    for (const key of DATA_KEYS) {
      const v = getPath(t, key)
      if (typeof v !== 'string') continue
      const col = tb.cols.get(v)
      if (col) {
        setPath(t, key, col)
      } else if (MUST_BE_COLUMN.has(key)) return { err: `${where}:没有列「${v}」(${key} 要写列名)。有的列:${listCols(tb)}` }
    }
    for (const key of AUTO_KEYS) {
      if (getPath(t, key) !== undefined) continue
      const col = tb.cols.get(key)
      if (col) {
        setPath(t, key, col)
      }
    }
    const type = t.type ?? 'scatter'
    const need = type === 'surface' ? ['z'] : type === 'scatter' ? ['x', 'y'] : ['x', 'y', 'z']
    const miss = need.filter((k) => t[k] === undefined)
    if (miss.length)
      return { err: `${where}:没指定 ${miss.join(' / ')} 用哪一列(写 "${miss[0]}":"列名",或者把列名改成 ${miss.join(' / ')})。有的列:${listCols(tb)}` }
    // 曲面给的是一列 z(长表):铺成网格。z 本来就是二维(json 矩阵)就不动。
    if (type === 'surface' && Array.isArray(t.z) && !Array.isArray(t.z[0])) {
      if (!Array.isArray(t.x) || !Array.isArray(t.y))
        return { err: `${where}:曲面的长表要有 x、y、z 三列(每行一个点),会自动铺成网格。有的列:${listCols(tb)}` }
      const g = pivot(t.x, t.y, t.z, where)
      if ('err' in g) return g
      // 按列给的 surfacecolor 跟着同样铺(同一套 x、y,不会超限)
      if (Array.isArray(t.surfacecolor) && !Array.isArray(t.surfacecolor[0])) {
        const c = pivot(t.x, t.y, t.surfacecolor, where)
        if (!('err' in c)) t.surfacecolor = c.z
      }
      Object.assign(t, g)
    }
    data.push(t)
  }
  return { spec: { ...spec, data } }
}
