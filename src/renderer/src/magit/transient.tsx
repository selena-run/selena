// 按键菜单:贴底通栏,占布局流(把上面的窗口挤矮,不盖住它)。
import { useEffect, useRef } from 'react'
import { DEFAULT_LEVEL, entryTail, LEVELS, type Entry } from '../../../shared/magit/menu'
import { badges } from './dress'
import type { Host } from './host'
import type { MenuState } from './model'
import { Spans } from './spans'

function Key({ e, seq }: { e: Entry; seq: string }): React.JSX.Element {
  const k = e.key
  // 已经按下的半截键淡下去,剩下的才是还要按的。
  const cut = seq && k.trimStart().startsWith(seq) ? k.length - k.trimStart().length + seq.length : 0
  return <span className="mg-key">{cut > 0 && <span className="f-shadow">{k.slice(0, cut)}</span>}{k.slice(cut)}</span>
}

function Item({ host, m, e }: { host: Host; m: MenuState; e: Entry }): React.JSX.Element {
  const far = !!m.seq && !e.key.trimStart().startsWith(m.seq)
  return (
    <button type="button" tabIndex={-1} className={`mg-item${e.inapt || far ? ' is-inapt' : ''}`} data-cmd={e.it.c} data-key={e.it.k}
      onMouseDown={(x) => x.preventDefault()} onClick={() => { if (!e.inapt) host.press(m, e.it) }}>
      {m.leveling && <span className="mg-level">{LEVELS.get(`${m.name} ${e.it.c}`) ?? e.it.l ?? DEFAULT_LEVEL}</span>}
      <Key e={e} seq={m.seq} /> <Spans spans={badges(entryTail(e))} />
    </button>
  )
}

export function Transient({ host, m }: { host: Host; m: MenuState; version: number }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { if (host.menuScroll.n && ref.current) ref.current.scrollTop += host.menuScroll.by * ref.current.clientHeight * 0.9 }, [host.menuScroll, host])
  const col = (rows: (Entry | null)[]): React.JSX.Element[] => rows.map((e, i) => (e ? <Item key={i} host={host} m={m} e={e} /> : <div key={i} className="mg-gap" />))
  return (
    <div className="magit__transient" ref={ref} data-menu={m.name}>
      {host.blocks(m).map((b, i) => (
        <div className="mg-group" key={i}>
          {b.head && <div className="mg-ghead"><Spans spans={badges(b.head)} /></div>}
          <div className={b.side ? 'mg-cols' : undefined}>
            {b.cols.map((c, k) => (
              <div className="mg-col" key={k}>
                {c.head && <div className="mg-ghead"><Spans spans={badges(c.head)} /></div>}
                {col(c.rows)}
              </div>
            ))}
          </div>
        </div>
      ))}
      {(host.common || m.seq === 'C-x') && (
        <div className="mg-group mg-cols mg-common">
          {host.commonRows.map((g) => (
            <div className="mg-col" key={g.head}>
              <div className="mg-ghead"><span>{g.head}</span></div>
              {g.rows.map(([k, d]) => <div className="mg-item" key={k}><span className="mg-key">{k}</span> {d}</div>)}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
