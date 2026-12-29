// 一屏段落树的「看法」:哪些折着、point 在哪、往哪走。纯逻辑,照 magit-section.el 的写法。
import { isSection, lineText, type Line, type Section } from './buffer'

export interface Row {
  /** 所在的最里层的段。 */
  s: Section
  k: 'head' | 'line' | 'raw'
  /** `b` 或 `raw` 里的下标。 */
  i: number
  line?: Line
  text: string
}

/** 界面上的位置:第几行(可见行)、第几列。 */
export interface Point { row: number; col: number }

export class View {
  readonly root: Section
  readonly up = new Map<Section, Section>()
  readonly id = new Map<Section, string>()
  private readonly byId = new Map<string, Section>()
  /** 段 → 折着没有。没记的用段自己的默认值。跨刷新保留,所以按身份存、不按对象存。 */
  readonly hidden: Map<string, boolean>
  /** 看得见的行。 */
  rows: Row[] = []
  /** 所有行(含折着的),以及每段的 start / content / end:magit 的走动全按这三个位置算,折叠就是盖掉 [content, end)。 */
  private all: Row[] = []
  private pos = new Map<Section, { st: number; ct: number | null; en: number }>()
  /** 行 → 可见行号(折着的归到盖住它的那段标题)。 */
  private vis: number[] = []
  /** 可见行号 → 行。 */
  private full: number[] = []

  constructor(root: Section, hidden: Map<string, boolean> = new Map()) {
    this.root = root
    this.hidden = hidden
    const walk = (s: Section, id: string): void => {
      this.id.set(s, id)
      this.byId.set(id, s)
      const st = this.all.length
      if (s.h.length) this.all.push({ s, k: 'head', i: 0, text: lineText(s.h) })
      const ct = this.all.length
      s.raw?.forEach((t, i) => this.all.push({ s, k: 'raw', i, text: t }))
      const seen = new Map<string, number>()
      s.b?.forEach((x, i) => {
        if (!isSection(x)) { this.all.push({ s, k: 'line', i, line: x, text: lineText(x.s) }); return }
        const own = `${x.t}\u0001${x.v ?? ''}`, n = seen.get(own) ?? 0
        seen.set(own, n + 1)
        this.up.set(x, s)
        walk(x, `${id}\u0002${own}${n ? `\u0001${n}` : ''}`)
      })
      this.pos.set(s, { st, ct: s.h.length && !s.nf && (s.b || hasBody(s) || s.hdr !== undefined) ? ct : null, en: this.all.length })
    }
    walk(root, root.t)
    this.layout()
  }

  /** 折叠变了之后重排可见行。 */
  layout(): void {
    this.rows = []; this.full = []; this.vis = []
    const cover = new Map<number, number>()
    for (const [s, p] of this.pos) if (p.ct !== null && p.en > p.ct && this.isHidden(s)) cover.set(p.ct, Math.max(cover.get(p.ct) ?? 0, p.en))
    for (let l = 0, until = 0; l < this.all.length; l++) {
      until = Math.max(until, cover.get(l) ?? 0)
      if (l >= until) { this.rows.push(this.all[l]); this.full.push(l) }
      this.vis.push(Math.max(0, this.rows.length - 1))
    }
  }

  isHidden(s: Section): boolean { return this.hidden.get(this.id.get(s)!) ?? !!s.hide }
  set(s: Section, v: boolean): void { this.hidden.set(this.id.get(s)!, v) }
  find(id: string): Section | undefined { return this.byId.get(id) }
  private seen(l: number): boolean { return this.full[this.vis[l]] === l }
  /** 段的第一行 / 最后一行(可见行号);标题都看不见给 -1。 */
  start(s: Section): number { const p = this.pos.get(s)!; return p.en > p.st && this.seen(p.st) ? this.vis[p.st] : -1 }
  end(s: Section): number { return this.start(s) < 0 ? -1 : this.vis[this.pos.get(s)!.en - 1] }
  /** 有没有可折的正文(决定左边画不画折叠标记)。 */
  foldable(s: Section): boolean { const p = this.pos.get(s)!; return p.ct !== null && (p.en > p.ct || !!s.lazy) }
  path(s: Section): Section[] { const p: Section[] = []; for (let x: Section | undefined = s; x; x = this.up.get(x)) p.unshift(x); return p }
  depth(s: Section): number { return this.path(s).length - 1 }
  at(row: number): Section { return this.rows[row]?.s ?? this.root }

  // ── 走动 ────────────────────────────────────────────────────────────────────
  // 返回新的可见行号;走不动就抛那句 magit 原话。col 是 point 所在的列。

  private goto(s: Section): number { return this.vis[this.pos.get(s)!.st] ?? 0 }
  private sibling(s: Section, dir: 1 | -1): Section | undefined {
    const up = this.up.get(s)
    if (!up) return undefined
    const l = kids(up)
    return l[l.indexOf(s) + dir]
  }
  /** point 正好压在段的最后一个字符上(段尾的空行就是这样)。 */
  private atTail(s: Section, row: number, col: number): boolean {
    const l = this.full[row]
    return l === this.pos.get(s)!.en - 1 && col >= this.all[l].text.length
  }
  private last(s: Section): Section { let x = s; for (let k = kids(x); k.length && !this.isHidden(x); k = kids(x)) x = k.at(-1)!; return x }

  forward(row: number, col = 0): number {
    if (row >= this.rows.length) throw new Error('No next section')
    let s = this.at(row)
    if (s === this.root) return Math.min(row + 1, this.rows.length - 1)
    let next: Section | undefined = this.isHidden(s) || this.atTail(s, row, col) ? undefined : kids(s)[0]
    while (!next) {
      next = this.sibling(s, 1)
      if (next) break
      const up = this.up.get(s)
      if (!up) throw new Error('No next section')
      s = up
    }
    return this.goto(next)
  }
  backward(row: number, col = 0): number {
    if (row <= 0 && !col) throw new Error('No previous section')
    const s = this.at(row), k = kids(s)
    if (k.length && this.rows[row] && this.atTail(s, row, col)) return this.goto(k.at(-1)!)
    if (s === this.root) return Math.max(0, row - 1)
    if (col || this.full[row] !== this.pos.get(s)!.st) return this.goto(s)
    const p = this.sibling(s, -1)
    if (p) return this.goto(this.last(p))
    return this.goto(this.up.get(s)!)
  }
  parentRow(row: number): number {
    const up = this.up.get(this.at(row))
    if (!up) throw new Error('No parent section')
    return this.goto(up)
  }
  nextSibling(row: number, col = 0): number { const n = this.sibling(this.at(row), 1); return n ? this.goto(n) : this.forward(row, col) }
  prevSibling(row: number, col = 0): number { if (this.at(row) === this.root) return Math.max(0, row - 1); const n = this.sibling(this.at(row), -1); return n ? this.goto(n) : this.backward(row, col) }

  // ── 折叠 ────────────────────────────────────────────────────────────────────

  private showDeep(s: Section, depth: number | null): void {
    for (const c of kids(s)) {
      this.set(c, false)
      if (depth === null) this.showDeep(c, null)
      else if (depth > 0) this.showDeep(c, depth - 1)
      else this.set(c, true)
    }
  }
  private showHeadings(s: Section): void {
    for (const c of kids(s)) { this.set(c, false); if (kids(c).length || this.pos.get(c)!.ct === null) this.showHeadings(c) }
  }
  private hiddenBody(s: Section): boolean { const k = kids(s); return k.length ? k.some((c) => this.hiddenBody(c)) : this.pos.get(s)!.ct !== null && this.isHidden(s) }

  /** 重排,point 落进了折起来的正文就退到那段的标题。 */
  private settle(row: number): number { const l = this.full[row] ?? 0; this.layout(); return this.vis[l] ?? 0 }

  toggle(row: number): number {
    const s = this.at(row)
    if (s === this.root) throw new Error('Cannot hide root section')
    this.set(s, !this.isHidden(s))
    return this.settle(row)
  }
  show(s: Section, row: number): number { this.set(s, false); return this.settle(row) }

  cycle(row: number): number {
    const s = this.at(row)
    if (s === this.root) return this.cycleAll(row)
    const k = kids(s)
    if (this.isHidden(s)) { this.set(s, false); for (const c of k) this.set(c, true) }
    else if (k.some((c) => this.isHidden(c)) && k.some((c) => kids(c).length)) this.showHeadings(s)
    else if (k.some((c) => this.hiddenBody(c))) this.showDeep(s, null)
    else this.set(s, true)
    return this.settle(row)
  }
  cycleAll(row: number): number {
    const k = kids(this.root)
    if (k.some((c) => this.isHidden(c)) && k.some((c) => kids(c).length)) this.showHeadings(this.root)
    else if (k.some((c) => this.hiddenBody(c))) this.showDeep(this.root, null)
    else for (const c of k) this.set(c, true)
    return this.settle(row)
  }

  /** `1`–`4`:只动 point 周围(或选中的几段)。 */
  level(row: number, level: number, region: Section[] | null): number {
    let s = this.at(row)
    for (const sec of region ?? [s]) {
      s = sec
      for (let i = this.depth(s); i > level; i--) s = this.up.get(s)!
      const i = this.depth(s)
      if (i < level) { this.showDeep(s, level - i - 1); this.set(s, false) } else this.set(s, true)
    }
    this.layout()
    return this.goto(s)
  }
  /** `M-1`–`M-4`:整屏。 */
  levelAll(row: number, level: number): number {
    let s = this.at(row)
    const was = s
    while (this.depth(s) > level) s = this.up.get(s)!
    const l = s === was ? this.full[row] ?? 0 : this.pos.get(s)!.st
    this.showDeep(this.root, level - 1)
    this.layout()
    return this.vis[l] ?? 0
  }

  // ── 搜索 ────────────────────────────────────────────────────────────────────

  /** 从 `from` 往前 / 往后找一处(折着的也找),找到就把盖住它的段打开。`wrap` 从头再来。 */
  search(find: (text: string, from: number, dir: 1 | -1) => number, from: Point, dir: 1 | -1, wrap = false): Point | null {
    const n = this.all.length, at = wrap ? (dir > 0 ? 0 : n - 1) : this.full[from.row] ?? 0
    for (let l = at; l >= 0 && l < n; l += dir) {
      const t = this.all[l].text
      const col = find(t, l === at && !wrap ? from.col : dir > 0 ? 0 : t.length, dir)
      if (col < 0) continue
      if (!this.seen(l)) {
        for (let s: Section | undefined = this.all[l].s; s; s = this.up.get(s)) if (this.pos.get(s)!.ct !== null) this.set(s, false)
        this.layout()
      }
      return { row: this.vis[l], col }
    }
    return null
  }

  // ── 选区 ────────────────────────────────────────────────────────────────────

  /** 两头都站在标题上、又是同级:选中的是整段。 */
  region(a: number, b: number): Section[] | null {
    const [p, q] = a <= b ? [a, b] : [b, a]
    if (p === q) return this.rows[p]?.k === 'head' && this.up.has(this.at(p)) ? [this.at(p)] : null
    if (this.rows[p]?.k !== 'head' || this.rows[q]?.k !== 'head') return null
    const s = this.at(p), e = this.at(q), up = this.up.get(s)
    if (!up || up !== this.up.get(e)) return null
    const l = kids(up)
    return l.slice(l.indexOf(s), l.indexOf(e) + 1)
  }
  /** 两头都在同一块 hunk 的正文里:选中的是几行。下标是 `raw` 的。 */
  hunkLines(a: number, b: number): [number, number] | null {
    const p = this.rows[Math.min(a, b)], q = this.rows[Math.max(a, b)]
    return p?.k === 'raw' && q?.k === 'raw' && p.s === q.s && p.s.t === 'hunk' ? [p.i, q.i] : null
  }

  // ── 刷新之后 point 该去哪 ────────────────────────────────────────────────────

  /** magit-section-goto-successor:原来那段还在就回去,不在就去它的邻居。 */
  static successor(old: View, p: Point, now: View): Point {
    if (!now.rows.length) return { row: 0, col: 0 }
    const r = old.rows[p.row]
    if (!r) return { row: 0, col: 0 }
    const same = now.find(old.id.get(r.s)!)
    if (same && now.start(same) >= 0) {
      const at = now.start(same) + (p.row - old.start(r.s))
      return now.rows[at]?.s === same ? { row: at, col: p.col } : { row: now.start(same), col: 0 }
    }
    const go = (s: Section): Section | null => {
      const swap = ({ staged: 'unstaged', unstaged: 'staged', unpushed: 'unpulled', unpulled: 'unpushed' } as Record<string, string>)[s.t]
      const twin = swap ? kids(now.root).find((x) => x.t === swap) : undefined
      if (twin) return twin
      const up = old.up.get(s)
      if (!up) return null
      const l = kids(up), i = l.indexOf(s)
      for (const n of [l[i + 1], l[i - 1]]) { const f = n && now.find(old.id.get(n)!); if (f && now.start(f) >= 0) return f }
      const f = now.find(old.id.get(up)!)
      return f && f !== now.root && now.start(f) >= 0 ? f : go(up)
    }
    const s = go(r.s)
    return { row: s ? now.start(s) : 0, col: 0 }
  }
}

export const kids = (s: Section): Section[] => s.b?.filter(isSection) ?? []
export const hasBody = (s: Section): boolean => !!s.raw?.length || !!s.b?.length || !!s.lazy
