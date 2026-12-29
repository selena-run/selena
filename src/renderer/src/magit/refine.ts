// hunk 里逐词的高亮(magit-diff-refine-hunk)。连着的一段删、紧跟一段加,两边各自找出真正变了的字。
export interface Range { from: number; to: number }

const tokens = (s: string): string[] => s.match(/[\p{L}\p{N}_]+|\s+|[^\s]/gu) ?? []

/** 两串各自「对方没有」的区间。太长就不比了(返回空)。 */
export function refine(a: string, b: string): [Range[], Range[]] {
  const p = tokens(a), q = tokens(b)
  if (p.length * q.length > 400_000) return [[], []]
  const w = q.length + 1, t = new Uint32Array((p.length + 1) * w)
  for (let i = p.length - 1; i >= 0; i--) for (let j = q.length - 1; j >= 0; j--)
    t[i * w + j] = p[i] === q[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1])
  const out: [Range[], Range[]] = [[], []]
  const put = (l: Range[], from: number, len: number): void => {
    const e = l.at(-1)
    if (e?.to === from) e.to += len
    else l.push({ from, to: from + len })
  }
  let i = 0, j = 0, x = 0, y = 0
  while (i < p.length || j < q.length) {
    if (i < p.length && j < q.length && p[i] === q[j]) { x += p[i++].length; y += q[j++].length; continue }
    if (j >= q.length || (i < p.length && t[(i + 1) * w + j] >= t[i * w + j + 1])) { put(out[0], x, p[i].length); x += p[i++].length } else { put(out[1], y, q[j].length); y += q[j++].length }
  }
  return out
}

/** 一块 hunk 的每一行上哪些字要加重。下标是 raw 的行,区间已经算上行首那个标记。 */
export function refineHunk(raw: string[]): Map<number, Range[]> {
  const out = new Map<number, Range[]>()
  for (let i = 0; i < raw.length;) {
    if (raw[i][0] !== '-') { i++; continue }
    const a = i
    while (raw[i]?.[0] === '-') i++
    const b = i
    while (raw[i]?.[0] === '+') i++
    if (b === i) continue
    const body = (f: number, t: number): string => raw.slice(f, t).map((l) => l.slice(1)).join('\n')
    const [del, add] = refine(body(a, b), body(b, i))
    for (const [from, to, ranges] of [[a, b, del], [b, i, add]] as const) {
      let at = 0
      for (let l = from; l < to; l++) {
        const len = raw[l].length - 1
        const hit = ranges.flatMap((r) => (r.from < at + len && r.to > at ? [{ from: Math.max(0, r.from - at) + 1, to: Math.min(len, r.to - at) + 1 }] : []))
        if (hit.length) out.set(l, hit)
        at += len + 1
      }
    }
  }
  return out
}
