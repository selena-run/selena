// 集成卡里给「盯着一件正在进行的事」用的块:结论、分段格子条、步骤、对比曲线、代码片段、占满剩余高度的那一格,
// 和贴底的一行输入。和 integ-blocks.tsx 一样只认 shared/integrations.ts 的形状,不认任何一家集成。
import { useState } from 'react'
import type { IntegBlock, IntegDialog, IntegLane, IntegPaneBlock, IntegTone, IntegTrendItem } from '../../shared/integrations'

type B<K extends IntegBlock['kind']> = Extract<IntegBlock, { kind: K }>
const toneCls = (t?: IntegTone): string => (t ? ` integ-tone--${t}` : '')

export function SayBlock({ b }: { b: B<'say'> }): React.JSX.Element {
  return (
    <div className={`integ-say${b.minor ? ' is-minor' : ''}${toneCls(b.tone)}`}>
      <div className="integ-say__h">{b.title}</div>
      {b.text && <div className="integ-say__p">{b.text}</div>}
    </div>
  )
}

/** 一段里超过这么多格就不再一格一个(窄面板上会细得看不见),相同状态的合成一条,按数量占宽。 */
const CELLS_MAX = 16
const CELL_NAME = { done: '已完成', now: '进行中', todo: '没开始', bad: '有问题' } as const

export function laneText(l: IntegLane): string {
  const sum = new Map<keyof typeof CELL_NAME, number>()
  for (const c of l.cells) sum.set(c.state, (sum.get(c.state) ?? 0) + c.n)
  return `${l.label}:${[...sum].map(([s, n]) => `${CELL_NAME[s]} ${n}`).join(',') || '空的'}`
}

export function LanesBlock({ b }: { b: B<'lanes'> }): React.JSX.Element {
  return (
    <ol className="integ-lanes">
      {b.lanes.map((l, i) => {
        const total = l.cells.reduce((a, c) => a + c.n, 0)
        const cells = total <= CELLS_MAX ? l.cells.flatMap((c) => Array.from({ length: c.n }, () => ({ ...c, n: 1 }))) : l.cells
        return (
          <li key={i} className={`integ-lane${l.current ? ' is-now' : ''}${b.stopAfter === i + 1 ? ' is-stop' : ''}`} style={{ flexGrow: Math.max(1, total) }} title={laneText(l)}>
            <div className="integ-lane__bar" role="img" aria-label={laneText(l)}>
              {cells.map((c, j) => (
                <span key={j} className={`integ-cell is-${c.state}${total > CELLS_MAX ? ' is-run' : ''}`} style={{ flexGrow: c.n }} />
              ))}
            </div>
            <div className="integ-lane__t">{l.label}</div>
          </li>
        )
      })}
    </ol>
  )
}

const STEP_MARK = { done: ['✓', '完成'], bad: ['✕', '有问题'], now: ['●', '正在做'], todo: ['○', '还没做'], info: ['·', ''] } as const

export function StepsBlock({ b }: { b: B<'steps'> }): React.JSX.Element {
  return (
    <ol className="integ-todo">
      {b.items.map((s, i) => (
        <li key={i} className={`is-${s.state}`}>
          <i {...(STEP_MARK[s.state][1] ? { role: 'img', 'aria-label': STEP_MARK[s.state][1] } : { 'aria-hidden': true })}>{STEP_MARK[s.state][0]}</i>
          <span>
            {s.text}
            {s.sub && <small>{s.sub}</small>}
          </span>
        </li>
      ))}
    </ol>
  )
}

export function PatchBlock({ b }: { b: B<'patch'> }): React.JSX.Element {
  return (
    <pre className="integ-patch" tabIndex={0}>
      <div>
        {b.lines.map((l, i) => (
          <span key={i} className={l.op ? `is-${l.op}` : undefined}>
            {l.op === 'add' ? '+ ' : l.op === 'del' ? '- ' : '  '}
            {l.text || ' '}
          </span>
        ))}
      </div>
    </pre>
  )
}

// ── 对比曲线 ──────────────────────────────────────────────────────────────

const clockText = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const last = (v: ReadonlyArray<number | null>): number | null => {
  for (let i = v.length - 1; i >= 0; i--) if (v[i] !== null) return v[i]!
  return null
}
const val = (v: number | null | undefined, unit?: string): string => (v === null || v === undefined ? '没有数' : `${v}${unit ? ` ${unit}` : ''}`)

/** 纵轴从 0 起:两条线的高低差就是真实的比例。上限离得不远才放进来,不然线全被压扁在底下。 */
export function trendTop(it: IntegTrendItem): { top: number; limit: boolean } {
  const max = Math.max(0, ...[...it.fresh, ...it.base].filter((v): v is number => v !== null))
  const limit = it.limit !== undefined && it.limit > 0 && it.limit <= max * 1.6
  return { top: Math.max(max, limit ? it.limit! : 0) * 1.08 || 1, limit }
}

/** 折线。没有数的时刻断开;孤零零的一个点画成一小截,不然看不见。 */
export function trendPath(v: ReadonlyArray<number | null>, top: number): string {
  const x = (i: number): number => (v.length < 2 ? 0 : (i / (v.length - 1)) * 100)
  let d = ''
  let pen = false
  v.forEach((n, i) => {
    if (n === null) {
      pen = false
      return
    }
    const p = `${x(i).toFixed(2)} ${(100 - (n / top) * 100).toFixed(2)}`
    d += pen ? `L${p}` : `M${p}`
    if (!pen && (v[i + 1] ?? null) === null) d += 'h0.01'
    pen = true
  })
  return d
}

function Legend({ b }: { b: B<'trend'> }): React.JSX.Element {
  return (
    <>
      <span className="integ-key is-fresh">{b.legend.fresh}</span>
      {b.legend.base && <span className="integ-key">{b.legend.base}</span>}
    </>
  )
}

export function TrendBlock({ b, bare = false }: { b: B<'trend'>; /** 图例由外面画。 */ bare?: boolean }): React.JSX.Element {
  const [hot, setHot] = useState<number | null>(null)
  const n = Math.max(...b.items.map((it) => it.fresh.length))
  const markAt = b.mark ? ((b.mark.at - b.from) / (b.step * (n - 1))) * 100 : -1
  const marked = markAt >= 0 && markAt <= 100
  const i = hot === null ? null : Math.min(hot, n - 1)
  const point = (e: React.PointerEvent<HTMLElement>): void => {
    const r = e.currentTarget.getBoundingClientRect()
    if (r.width > 0) setHot(Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1)))))
  }
  return (
    <div className="integ-trend" style={bare ? { flexGrow: b.items.length } : undefined} onPointerLeave={() => setHot(null)}>
      {!bare && (
        <div className="integ-pane__h">
          <Legend b={b} />
        </div>
      )}
      {b.items.map((it) => {
        const { top, limit } = trendTop(it)
        const fresh = i === null ? last(it.fresh) : it.fresh[i]
        const base = i === null ? last(it.base) : it.base[i]
        const at = i === null ? '' : `${clockText(b.from + i * b.step)}  `
        // 还没有新的那组时(刚开始),大字就是旧的那组。
        const only = fresh === null || fresh === undefined
        return (
          <figure key={it.label} className="integ-curve">
            <figcaption>
              <span>{it.label}</span>
              <b>{at + val(only ? base : fresh, it.unit)}</b>
              <small>{only ? '' : base === null || base === undefined ? '' : `${b.legend.base ?? ''} ${val(base, it.unit)}`}</small>
            </figcaption>
            <div className="integ-curve__plot" onPointerMove={point} onPointerDown={point}>
              <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={`${it.label}:${b.legend.fresh} ${val(last(it.fresh), it.unit)}${b.legend.base ? `,${b.legend.base} ${val(last(it.base), it.unit)}` : ''}`}>
                <line className="is-floor" x1="0" x2="100" y1="100" y2="100" />
                {limit && <line className="is-limit" x1="0" x2="100" y1={100 - (it.limit! / top) * 100} y2={100 - (it.limit! / top) * 100} />}
                {marked && <line className="is-mark" x1={markAt} x2={markAt} y1="0" y2="100" />}
                <path className="is-base" d={trendPath(it.base, top)} />
                <path className="is-fresh" d={trendPath(it.fresh, top)} />
                {i !== null && <line className="is-hot" x1={(i / (n - 1)) * 100} x2={(i / (n - 1)) * 100} y1="0" y2="100" />}
              </svg>
            </div>
          </figure>
        )
      })}
      <div className="integ-axis" aria-hidden="true">
        {!(marked && markAt < 45) && <span style={{ left: 0 }}>{clockText(b.from)}</span>}
        {marked && <span style={markAt > 60 ? { right: `${100 - markAt}%` } : { left: `${markAt}%` }}>{b.mark!.text}</span>}
        {!(marked && markAt > 45) && <span style={{ right: 0 }}>{clockText(b.from + (n - 1) * b.step)}</span>}
      </div>
    </div>
  )
}

function paneChild(b: IntegPaneBlock, i: number): React.JSX.Element {
  if (b.kind === 'steps') return <StepsBlock key={i} b={b} />
  if (b.kind === 'trend') return <TrendBlock key={i} b={b} bare />
  return <PatchBlock key={i} b={b} />
}

export function PaneBlock({ b }: { b: B<'pane'> }): React.JSX.Element {
  const trend = b.blocks.find((x) => x.kind === 'trend')
  // 和曲线放一起时步骤先出,地方不够先收曲线;只有代码的那种,矮到只剩一两行就整块不出。
  const kinds = new Set(b.blocks.map((x) => x.kind))
  const cls = `${kinds.has('steps') ? ' has-steps' : ''}${kinds.has('patch') ? ' has-patch' : ''}`
  return (
    <section className={`integ-pane${cls}`} aria-label={b.title}>
      <div className="integ-pane__in">
        <div className="integ-pane__h">
          <span className="integ-pane__t">{b.title}</span>
          {trend && <Legend b={trend} />}
        </div>
        {b.blocks.map(paneChild)}
      </div>
    </section>
  )
}

export function AskLine({ ask, send }: { ask: NonNullable<IntegDialog['ask']>; send: (text: string) => void }): React.JSX.Element {
  const [text, setText] = useState('')
  return (
    <input
      className="settings__input integ-input integ-ask"
      type="text"
      aria-label={ask.placeholder}
      placeholder={ask.placeholder}
      value={text}
      disabled={ask.disabled}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        // 输入法选字时的回车是上屏,不是发送。
        if (e.key !== 'Enter' || e.nativeEvent.isComposing || !text.trim()) return
        e.preventDefault()
        send(text.trim())
        setText('')
      }}
    />
  )
}
