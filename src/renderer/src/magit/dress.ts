// 一行怎么打扮:文件标题拆成「状态字 / 目录 / 文件名」、条数、引用徽标、hunk 坐标、加减号、历史图的线条。
//
// 只加类名,**不动文字**:复制、搜索、光标列数都按原文算,少一个字符就和真 magit 对不上了。
import { diffFace, type Span } from '../../../shared/magit/buffer'
import type { Row } from '../../../shared/magit/view'
import { spansOf } from './model'
import type { Mark } from './spans'

export interface Dress {
  spans: Span[]
  marks: Mark[]
  /** 这一行自己的类名。 */
  c?: string
}

const REF = /(^| )magit-(tag|branch-(local|remote|remote-head|current))( |$)/
const COUNT = 'magit-section-child-count'
const FILE = /^(modified|new file|deleted|renamed|unmerged|resolved|merged|changed|removed|submodule|typechange)( +)(.*)$/

/** 引用名画成徽标。`Tag: v1 (7)` 里的 7 也用分支的 face,那是条数,不是引用。 */
export function badges(spans: Span[]): Span[] {
  return spans.map((s, i) => {
    if (typeof s === 'string' || !REF.test(s[1])) return s
    const before = spans[i - 1]
    if (/^\d+$/.test(s[0]) && before && (typeof before === 'string' ? before : before[0]).endsWith('(')) return s
    return [s[0], `${s[1]} ref`]
  })
}

const done = new WeakMap<Row, Dress>()
export function dress(r: Row): Dress {
  let d = done.get(r)
  if (!d) done.set(r, (d = make(r)))
  return d
}

function make(r: Row): Dress {
  const marks: Mark[] = [], text = r.text
  if (r.k === 'raw') {
    if (r.s.t === 'hunk' && /-(added|removed)$/.test(diffFace(text, r.s.cmb))) marks.push({ from: 0, to: r.s.cmb ? 2 : 1, c: 'mg-sign' })
    return { spans: spansOf(r), marks }
  }
  const spans: Span[] = []
  let n = 0
  const src = badges(spansOf(r))
  for (let i = 0; i < src.length; i++) {
    const s = src[i], [t, f] = typeof s === 'string' ? [s, ''] : s, a = src[i + 1], z = src[i + 2]
    // ` (` `3` `)` 三段并成一段,才画得成一颗完整的药丸。
    if (f === COUNT && t === ' (' && typeof a === 'string' && /^\d+$/.test(a) && Array.isArray(z) && z[0] === ')' && z[1] === COUNT) {
      spans.push(' ', [`(${a})`, COUNT])
      marks.push({ from: n + 1, to: n + 2, c: 'mg-paren' }, { from: n + 2 + a.length, to: n + 3 + a.length, c: 'mg-paren' })
      n += a.length + 3
      i += 2
      continue
    }
    if (f === 'magit-diff-file-heading') marks.push(...fileMarks(t, n))
    if (f === 'magit-diff-hunk-heading') {
      const at = /^(@@+).*?\1/.exec(t)
      if (at) marks.push({ from: n, to: n + at[0].length, c: 'mg-at' })
    }
    spans.push(s)
    n += t.length
  }
  const first = spans[0]
  return { spans, marks, c: r.k === 'head' && Array.isArray(first) && first[1] === 'magit-section-heading' ? 'h-title' : undefined }
}

function fileMarks(t: string, at: number): Mark[] {
  const m = FILE.exec(t)
  if (!m) return []
  const out: Mark[] = [{ from: at, to: at + m[1].length, c: `mg-st mg-st--${m[1].split(' ')[0]}` }]
  let n = at + m[1].length + m[2].length
  for (const p of m[3].split(/( -> )/)) {
    const dir = p === ' -> ' ? p.length : p.lastIndexOf('/') + 1
    if (dir) out.push({ from: n, to: n + dir, c: 'mg-dir' })
    if (p.length > dir) out.push({ from: n + dir, to: n + p.length, c: 'mg-base' })
    n += p.length
  }
  return out
}

// ── 历史图 ──────────────────────────────────────────────────────────────────────

interface Graph { off: number; s: string }
const NONE: Graph = { off: 0, s: '' }
const IS_GRAPH = /^(magit-log-graph|ansi-\d+)( |$)/
const graphs = new WeakMap<Row, Graph>()

/** 这一行里属于图的那一截。提交之间的连线行没有 face 可认,就从同一条提交的图开始的那一列往后看。 */
function graphOf(r: Row | undefined): Graph {
  if (!r || r.s.t !== 'commit' || r.k === 'raw') return NONE
  let g = graphs.get(r)
  if (g) return g
  g = NONE
  let off = 0, s = ''
  for (const x of r.s.h) {
    const [t, f] = typeof x === 'string' ? [x, ''] : x
    if (IS_GRAPH.test(f)) s += t
    else if (s) break
    else off += t.length
  }
  if (r.k === 'head') g = { off, s }
  else if (s && !r.text.slice(0, off).trim() && /^[-_/|\\*. ]*$/.test(r.text.slice(off))) g = { off, s: r.text.slice(off) }
  graphs.set(r, g)
  return g
}

const colored = new WeakMap<Row[], boolean>()
/** git 给没给这张图上色(log 的 `-c`)。没给就整张图一个灰。 */
function hasColor(rows: Row[]): boolean {
  let y = colored.get(rows)
  if (y === undefined) colored.set(rows, (y = rows.some((r) => r.s.t === 'commit' && r.k !== 'raw' && spansOf(r).some((s) => Array.isArray(s) && s[1].startsWith('ansi-')))))
  return y
}

const KIND: Record<string, string> = { '|': 'v', '*': 'd', '/': 'f', '\\': 'b', _: 'u', '-': 'h', '.': 'e' }

/** 第 `n` 行历史图的每个字符各画什么线。颜色按列定,主干从头到尾一个色。 */
export function graphMarks(rows: Row[], n: number): Mark[] {
  const g = graphOf(rows[n])
  if (!g.s) return []
  const at = (k: number, c: number): string => graphOf(rows[k]).s[c] ?? ' '
  const lane = (k: number, c: number): number => {
    const ch = at(k, c)
    // 横着走的一截归它拐过去的那条线。
    if (ch === '_') return at(k, c + 2) === '_' || at(k, c + 2) === '/' ? lane(k, c + 2) : (c + 1) / 2
    if (ch === '-' || ch === '.') {
      let e = c
      while (at(k, e) === '-') e++
      return Math.floor(e / 2) + 1
    }
    if (ch !== '/' && ch !== '\\') return Math.floor(c / 2)
    // 斜线横穿一条竖线时沿用上一行那截的颜色,否则看着像竖线并了进去。
    const d = ch === '/' ? 1 : -1, up = at(k - 1, c + 2 * d)
    if ((up === ch && at(k, c + d) === '|') || (up === '_' && ch === '/')) return lane(k - 1, c + 2 * d)
    return Math.floor((c + 1) / 2)
  }
  const tint = hasColor(rows), out: Mark[] = []
  for (let c = 0; c < g.s.length; c++) {
    const k = KIND[g.s[c]]
    if (!k) continue
    let cls = `mg-g mg-g--${k}`
    if (k === 'd') {
      if ('|*'.includes(at(n - 1, c)) || at(n - 1, c + 1) === '/' || at(n - 1, c - 1) === '\\') cls += ' is-up'
      if ('|*'.includes(at(n + 1, c)) || at(n + 1, c - 1) === '/' || at(n + 1, c + 1) === '\\') cls += ' is-down'
    }
    out.push({ from: g.off + c, to: g.off + c + 1, c: tint ? `${cls} mg-l${lane(n, c) % 8}` : cls })
  }
  return out
}
