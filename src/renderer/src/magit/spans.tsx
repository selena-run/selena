import { memo } from 'react'
import type { Span } from '../../../shared/magit/buffer'

/** 盖在文字上的一层:光标、选区、搜索命中、行内改动 …(`[from, to)`)。 */
export interface Mark { from: number; to: number; c: string }

const cls = (face: string): string => (face ? face.split(' ').map((f) => `f-${f}`).join(' ') : '')

/** 一行带 face 的文字,按标记切碎。 */
export const Spans = memo(function Spans({ spans, marks = [] }: { spans: Span[]; marks?: Mark[] }): React.JSX.Element {
  const out: React.JSX.Element[] = []
  let n = 0
  const put = (text: string, face: string, at: number): void => {
    const cuts = new Set([0, text.length])
    for (const m of marks) for (const p of [m.from - at, m.to - at]) if (p > 0 && p < text.length) cuts.add(p)
    const l = [...cuts].sort((a, b) => a - b), bits: React.ReactNode[] = []
    for (let i = 0; i < l.length - 1; i++) {
      const on = marks.filter((m) => m.from < at + l[i + 1] && m.to > at + l[i]), t = text.slice(l[i], l[i + 1])
      bits.push(on.length ? <span key={i} className={on.map((m) => m.c).join(' ')}>{t}</span> : t)
    }
    // 标记套在 face 里面:徽标、药丸被光标切开时底子仍是完整的一块。
    out.push(<span key={out.length} className={cls(face) || undefined}>{bits}</span>)
  }
  for (const s of spans) {
    const [t, f] = typeof s === 'string' ? [s, ''] : s
    if (t) put(t, f, n)
    n += t.length
  }
  // 行尾之后的光标没有字可压,补一格空白。
  const tail = marks.filter((m) => m.from >= n)
  if (tail.length) out.push(<span key="end" className={tail.map((m) => m.c).join(' ')}> </span>)
  return <>{out}</>
}, (a, b) => a.spans === b.spans && JSON.stringify(a.marks) === JSON.stringify(b.marks))
