// 一个窗口:header line、正文(定高虚拟化)、mode line。
import { useEffect, useLayoutEffect, useRef } from 'react'
import { age, diffFace, type Margin, type Section } from '../../../shared/magit/buffer'
import { majorMode } from '../../../shared/magit/menu'
import type { Row } from '../../../shared/magit/view'
import { dress, graphMarks } from './dress'
import type { Host } from './host'
import { ROW, type Buf, type Pane } from './model'
import { refineHunk, type Range } from './refine'
import { Spans, type Mark } from './spans'

const OVER = 12
const cache = new WeakMap<string[], Map<number, Range[]>>()
const refined = (raw: string[]): Map<number, Range[]> => {
  let m = cache.get(raw)
  if (!m) cache.set(raw, (m = refineHunk(raw)))
  return m
}

const two = (n: number): string => String(n).padStart(2, '0')
function when(t: number, style: Buf['margin']['style']): string {
  if (style === 'date') {
    const d = new Date(t * 1000)
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())} `
  }
  const [n, u] = age(t, undefined, style === 'age-abbreviated')
  return style === 'age' ? `${String(n).padStart(2)} ${u.padEnd(7)}` : `${String(n).padStart(2)}${u}`
}
function MarginText({ b, m, stat }: { b: Buf; m: Margin | undefined; stat: [number, number, number] | null | undefined }): React.JSX.Element | null {
  if (!m) return null
  if (b.margin.stat) {
    const [f, a, d] = stat ?? [0, 0, 0]
    return <><span className="f-magit-diffstat-added">{(a ? `${a}+` : '').padStart(5)}</span><span className="f-magit-diffstat-removed">{` ${(d ? `${d}-` : '').padStart(5)}`}</span>{(f ? String(f) : '').padStart(4)}</>
  }
  const w = b.margin.author, who = m.a.length > w ? `${m.a.slice(0, w - 1)}…` : m.a.padEnd(w)
  return <>{b.margin.details && <span className="f-magit-log-author">{who} </span>}<span className="f-magit-log-date">{when(m.t, b.margin.style)}</span></>
}

/** 鼠标点在这一行的第几个字符。 */
function colAt(e: { clientX: number; clientY: number }, line: Element): number {
  const r = document.caretRangeFromPoint(e.clientX, e.clientY), text = line.querySelector('.mg-text')
  if (!r || !text || !text.contains(r.startContainer)) return 0
  const pre = document.createRange()
  pre.selectNodeContents(text)
  pre.setEnd(r.startContainer, r.startOffset)
  return pre.toString().length
}

export function BufferView({ host, pane, i, focused }: { host: Host; pane: Pane; i: number; focused: boolean; version: number }): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null), b = pane.buf, v = b.view, on = i === host.sel
  const paneRef = useRef(pane)
  paneRef.current = pane

  useEffect(() => {
    const el = box.current!
    const fit = (): void => host.sized(paneRef.current, el.clientHeight)
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [host])
  useLayoutEffect(() => {
    const el = box.current!
    if (Math.abs(el.scrollTop - b.top) >= 1) el.scrollTop = b.top
  })
  // 光标走到右边看不见的地方时,横着跟过去。
  useLayoutEffect(() => {
    const el = box.current!, cur = el.querySelector('.mg-cur')
    if (!on || !cur) return
    if (!b.p.col) { el.scrollLeft = 0; return }
    const c = cur.getBoundingClientRect(), r = el.getBoundingClientRect(), side = cur.closest('.mg-row')?.querySelector('.mg-margin')?.clientWidth ?? 0
    if (c.right > r.right - side - 8) el.scrollLeft += c.right - (r.right - side - 8) + 40
    else if (c.left < r.left + 20) el.scrollLeft -= r.left + 20 - c.left + 40
  }, [on, b, b.p])

  const at = v.at(b.p.row), row = v.rows[b.p.row]
  const area = b.active && b.mark && b.kind === 'magit' ? v.region(b.mark.row, b.p.row) : null
  const picked = new Set<Section>(area ?? [])
  const part = b.active && b.mark && !area && at.t === 'hunk' ? v.hunkLines(b.mark.row, b.p.row) : null
  const [curA, curZ] = at === v.root ? [-1, -1] : [v.start(at), v.end(at)]
  const sel = b.active && b.mark && !area ? (b.mark.row < b.p.row || (b.mark.row === b.p.row && b.mark.col <= b.p.col) ? [b.mark, b.p] : [b.p, b.mark]) : null
  const hit = on ? host.search?.hit : null

  const from = Math.max(0, Math.floor(b.top / ROW) - OVER), to = Math.min(v.rows.length, Math.ceil((b.top + pane.h) / ROW) + OVER)
  const line = (r: Row, n: number): React.JSX.Element => {
    const s = r.s, d = dress(r), marks: Mark[] = [...d.marks, ...graphMarks(v.rows, n)], c = ['mg-row']
    const cur = n >= curA && n <= curZ, inArea = picked.size > 0 && v.path(s).some((x) => picked.has(x))
    if (inArea) c.push(r.k === 'head' && picked.has(s) ? 'is-picked' : 'is-cur')
    else if (cur && !picked.size) c.push('is-cur')
    // 改名 / 改权限那一块两行都是标题,平时不带底色。
    if (s.t === 'hunk' && !s.raw) c.push('h-mode')
    else if (r.k === 'head') c.push(`h-${s.t}`)
    if (d.c) c.push(d.c)
    if (r.k === 'raw' && s.t === 'hunk') {
      c.push(`f-${diffFace(r.text, s.cmb)}`)
      if (part && s === at) c.push(r.i < part[0] || r.i > part[1] ? 'is-dim' : `is-part${r.i === part[0] ? ' is-part-a' : ''}${r.i === part[1] ? ' is-part-z' : ''}`)
      if (b.refine === 'all' || (b.refine === 'one' && s === at)) for (const x of refined(s.raw!).get(r.i) ?? []) marks.push({ ...x, c: 'mg-refine' })
      const ws = /^\+.*?([ \t]+)$/.exec(r.text)
      if (ws) marks.push({ from: r.text.length - ws[1].length, to: r.text.length, c: 'mg-trail' })
    }
    if (r.k === 'raw' && s.t === 'chunk' && r.i === 0 && b.style) c.push(`mg-blame-${b.style}`)
    if (r.k === 'head' && b.marks.has(s.v ?? '')) c.push('is-marked')
    if (sel && !part && n >= sel[0].row && n <= sel[1].row) {
      const a = n === sel[0].row ? sel[0].col : 0, z = n === sel[1].row ? sel[1].col : r.text.length + 1
      if (z > a) marks.push({ from: a, to: z, c: 'mg-sel' })
    }
    if (hit?.row === n) marks.push({ from: hit.from, to: hit.to, c: 'mg-hit' })
    if (n === b.p.row) marks.push({ from: b.p.col, to: b.p.col + ((r.text.codePointAt(b.p.col) ?? 0) > 0xffff ? 2 : 1), c: on && focused ? 'mg-cur' : 'mg-cur mg-cur--off' })
    const fold = r.k === 'head' && v.foldable(s) && !s.nf, m = r.k === 'line' ? r.line?.m : r.k === 'head' ? s.m : undefined
    return (
      <div key={n} className={c.join(' ')} data-row={n}>
        <span className={`mg-fringe${fold ? ' is-fold' : ''}`} data-fold={fold || undefined}>{fold ? (v.isHidden(s) ? '›' : '⌄') : ''}</span>
        <span className="mg-text"><Spans spans={d.spans} marks={marks} /></span>
        {b.margin.on && <span className="mg-margin"><MarginText b={b} m={m} stat={s.v ? host.stats.get(s.v) : null} /></span>}
      </div>
    )
  }

  const place = (e: React.MouseEvent): { row: number; col: number } | null => {
    const l = (e.target as Element).closest?.('.mg-row')
    if (l) return { row: Number((l as HTMLElement).dataset.row), col: colAt(e, l) }
    const y = e.clientY - box.current!.getBoundingClientRect().top + box.current!.scrollTop
    return y >= 0 ? { row: Math.min(v.rows.length - 1, Math.floor(y / ROW)), col: 0 } : null
  }
  const down = (e: React.MouseEvent): void => {
    if (e.button || !(e.target as Element).closest('.mg-canvas, .mg-body')) return
    if (e.target === box.current && e.nativeEvent.offsetX > box.current.clientWidth) return
    e.preventDefault()
    box.current!.closest<HTMLElement>('.magit')?.focus({ preventScroll: true })
    const p = place(e)
    if (!p) return
    if ((e.target as HTMLElement).dataset.fold) { host.fold(i, p.row); return }
    host.click(i, p.row, p.col, e.shiftKey)
    if (e.detail === 2) { const r = host.buf.view.rows[p.row]; if (r?.k === 'head') host.fold(i, host.buf.view.start(r.s)) ; return }
    const move = (x: MouseEvent): void => {
      const l = document.elementFromPoint(x.clientX, x.clientY)?.closest?.('.mg-row')
      if (l && box.current?.contains(l)) host.drag(Number((l as HTMLElement).dataset.row), colAt(x, l))
    }
    const up = (): void => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up) }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <div className={`mg-pane${on ? ' is-on' : ''} mg-pane--${b.kind === 'magit' ? b.req.mode : b.kind}`} data-title={b.title}>
      {(b.pick || b.header) && <div className="mg-header">{b.pick ? b.pick.hint : b.header}</div>}
      <div className="mg-body" ref={box} onMouseDown={down} onScroll={(e) => host.scrolled(i, e.currentTarget.scrollTop)}>
        {/* 首行可以停在比「内容贴底」更靠下的地方,画布得撑到够滚过去;不够的话浏览器停在半路,画的却是后面的行,上半屏就空了。 */}
        <div className="mg-canvas" style={{ height: Math.max(v.rows.length * ROW, b.top && b.top + pane.h) }}>
          <div style={{ height: from * ROW }} />
          {v.rows.slice(from, to).map((r, k) => line(r, from + k))}
        </div>
        {b.error && !b.sec && <div className="mg-error f-error">{b.error}</div>}
      </div>
      <ModeLine host={host} pane={pane} on={on} line={row ? b.p.row + 1 : 1} />
    </div>
  )
}

export function ModeLine({ host, pane, on, line }: { host: Host; pane: Pane; on: boolean; line?: number }): React.JSX.Element {
  const b = pane.buf, all = b.view.rows.length * ROW, past = b.top + pane.h >= all
  const pos = b.top < 1 ? (past ? 'All' : 'Top') : past ? 'Bot' : `${Math.floor((b.top / (all - pane.h)) * 100)}%`
  const name = { edit: 'Git-Commit', todo: 'Git Rebase', text: 'Special', compare: 'Ediff', magit: '' }[b.kind] || majorMode(b.req.mode).replace(/-mode$/, '').replace(/(^|-)(\w)/g, (_, d, c) => (d ? ' ' : '') + c.toUpperCase())
  const busy = [...host.running.values()]
  return (
    <div className={`mg-modeline${on ? ' is-on' : ''}`}>
      <span className="mg-modeline__name">{b.title}</span>
      {b.kind !== 'edit' && b.kind !== 'compare' && <span>{pos} ({line},{b.p.col})</span>}
      <span>({name}{b.locked ? ' Locked' : ''})</span>
      {busy.length > 0 && <span className="mg-modeline__busy">{busy.map((c) => `git ${c}`).join(', ')}…</span>}
    </div>
  )
}
