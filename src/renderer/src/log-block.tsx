// 插件面板卡里的 `log` 块:一条滚动日志。内容不在卡里,向主进程订(快照 + 增量,规则在 shared/log-lines.ts)。
//
// 等高行 + 虚拟列表,不折行、横向滚:折了行高就不一样,跟着底部走时会抖。
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { applyLogDelta, type LogDelta, type LogLine, type LogView } from '../../shared/log-lines'
import type { PluginPanelAt } from '../../shared/plugins'
import { logLineText, logLineToHtml } from './ansi'
import { message } from './echo'
import { windowFor } from './editor/virtual-rows'

/** 面板此刻看得见、主进程也已经知道了。看不见时不订日志。 */
export const PanelLive = createContext(true)

const ROW_H_FALLBACK = 18
const VIEW_H_FALLBACK = 600

/** 一条日志流。`null` = 还没回来,`'none'` = 主进程没有这条流。 */
export function useLogStream(at: PluginPanelAt, stream: string): LogView | null | 'none' {
  const { plugin, panel, projectId } = at
  const live = useContext(PanelLive)
  const [view, setView] = useState<LogView | null | 'none'>(null)
  useEffect(() => {
    if (!live) return
    const me: PluginPanelAt = { plugin, panel, projectId }
    const api = window.api.plugins
    let gone = false
    let cur: LogView | null = null
    /** 快照还没回来时先到的增量,回来之后再接。 */
    let early: LogDelta[] | null = null
    const open = async (): Promise<void> => {
      early = []
      const snap = await api.panelLogOpen(me, stream).catch(() => null)
      if (gone) return
      const waiting = early
      early = null
      if (!snap) return setView('none')
      cur = snap
      for (const d of waiting) if (!take(d)) return
      setView(cur)
    }
    /** 接上一条增量。中间断了就重新要快照,回 false。 */
    const take = (d: LogDelta): boolean => {
      const next = applyLogDelta(cur, d)
      if (!next) {
        void open()
        return false
      }
      cur = next
      return true
    }
    const off = api.onPanelLog((e) => {
      if (e.stream !== stream || e.plugin !== plugin || e.panel !== panel || e.projectId !== projectId) return
      if (early) early.push(e.delta)
      else if (take(e.delta)) setView(cur)
    })
    void open()
    return () => {
      gone = true
      off()
      api.panelLogClose(me, stream)
    }
  }, [plugin, panel, projectId, stream, live])
  return view
}

const lostText = (n: number): string => `(来得太快,这里有 ${n} 行没收下)`
const cutText = (n: number): string => `…(后面还有 ${n} 个字符)`

const Row = memo(function Row({ line }: { line: LogLine }): React.JSX.Element {
  // 同一行的对象在增量之间不变,HTML 只拼一次。
  const html = useMemo(() => ({ __html: logLineToHtml(line.text) }), [line])
  if (line.lost) return <div className="integ-log__row is-gap">{lostText(line.lost)}</div>
  return (
    <div className="integ-log__row">
      <span dangerouslySetInnerHTML={html} />
      {line.cut ? <span className="integ-log__cut">{cutText(line.cut)}</span> : null}
    </div>
  )
})

const plain = (l: LogLine): string => (l.lost ? lostText(l.lost) : logLineText(l.text) + (l.cut ? cutText(l.cut) : ''))

/** 滚到哪儿了。`row` 是视口顶上那一行的**绝对**行号(丢掉的也算),所以前面丢行时看的位置不动。 */
interface Pos {
  gen: number
  stick: boolean
  row: number
}

export function LogBlock({ at, id, title, height }: { at: PluginPanelAt; id: string; title?: string; height?: 'fill' | number }): React.JSX.Element {
  const got = useLogStream(at, id)
  const view = got === 'none' ? null : got
  const rows = useMemo(() => (view ? (view.tail ? [...view.lines, view.tail] : view.lines) : []), [view])
  const dropped = view?.dropped ?? 0
  const gen = view?.gen ?? 0

  const boxRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLPreElement>(null)
  const probeRef = useRef<HTMLSpanElement>(null)
  const [rowH, setRowH] = useState(ROW_H_FALLBACK)
  const [viewH, setViewH] = useState(VIEW_H_FALLBACK)
  const [pos, setPos] = useState<Pos>({ gen: 0, stick: true, row: 0 })
  // 换了一代(清空、插件重启):从头来,重新跟着底部走。
  const stick = pos.stick || pos.gen !== gen

  useLayoutEffect(() => {
    const box = boxRef.current
    const probe = probeRef.current
    if (!box || !probe) return
    const measure = (): void => {
      const h = probe.getBoundingClientRect().height
      if (h > 0) setRowH(h)
      if (box.clientHeight > 0) setViewH(box.clientHeight)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    ro.observe(probe)
    return () => ro.disconnect()
  }, [])

  const pre = useMemo(() => Array.from({ length: rows.length + 1 }, (_, i) => i), [rows.length])
  const bottom = Math.max(0, rows.length * rowH - viewH)
  const top = stick ? bottom : Math.min(bottom, Math.max(0, (pos.row - dropped) * rowH))
  const win = windowFor(pre, rowH, top, viewH, 8)

  // ⚠️ 只在「跟着底部」或者前面的行数 / 行高变了时才写 scrollTop:人正在滚的时候写回去,
  //    会把滚动拽回上一帧的位置。
  const wrote = useRef({ dropped, rowH })
  const lastTop = useRef(0)
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const moved = wrote.current.dropped !== dropped || wrote.current.rowH !== rowH
    wrote.current = { dropped, rowH }
    if (stick) box.scrollTop = box.scrollHeight
    else if (moved) box.scrollTop = top
    else return
    // 自己写的也记上:等它的 scroll 事件的话,同一帧里人往上滚的那一下会被认成往下。
    lastTop.current = box.scrollTop
  }, [rows, dropped, rowH, viewH, stick, top])

  // 挂着的只有眼前这几行,最宽的那行滚出去之后横向滚动范围会缩回来;记住见过的最宽。
  const [minW, setMinW] = useState({ gen: 0, w: 0 })
  useLayoutEffect(() => {
    const w = innerRef.current?.scrollWidth ?? 0
    setMinW((m) => (m.gen !== gen ? { gen, w: 0 } : w > m.w ? { gen, w } : m))
  }, [win.from, win.to, rows, gen])

  const onScroll = (): void => {
    const box = boxRef.current
    if (!box) return
    const t = box.scrollTop
    const up = t < lastTop.current
    lastTop.current = t
    const atEnd = box.scrollHeight - box.clientHeight - t <= 2
    setPos({ gen, stick: atEnd || (stick && !up), row: dropped + t / rowH })
  }
  const release = (): void => {
    const box = boxRef.current
    // 刚往上拨的那一下位移还很小,不先松手的话,紧跟着来的一批日志会把它拽回底部。
    if (box && stick && box.scrollTop > 0) setPos({ gen, stick: false, row: dropped + box.scrollTop / rowH })
  }

  const fill = typeof height !== 'number'
  return (
    <section className={`integ-log${fill ? ' is-fill' : ''}`} aria-label={title ?? '日志'}>
      <div className="integ-log__h">
        <span className="integ-log__t">{title ?? '日志'}</span>
        {dropped > 0 && <span className="integ-sub">前面 {dropped} 行已丢弃</span>}
        <span className="integ-sp" />
        {rows.length > 0 && (
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => {
              window.api.clipboard.writeText(rows.map(plain).join('\n'))
              message(`已复制 ${rows.length} 行`)
            }}
          >
            复制
          </button>
        )}
      </div>
      <div className="integ-log__frame">
        <div
          ref={boxRef}
          className="integ-log__box"
          // 能滚的区域要能用键盘滚。
          tabIndex={0}
          role="log"
          aria-live="off"
          {...(fill ? {} : { style: { height: `calc(${height} * var(--integ-log-row))` } })}
          onScroll={onScroll}
          onWheel={(e) => {
            if (e.deltaY < 0) release()
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') release()
          }}
        >
          <pre
            ref={innerRef}
            className="ansi-block integ-log__pre"
            style={{ paddingTop: win.padTop, paddingBottom: win.padBottom, ...(minW.gen === gen && minW.w ? { minWidth: minW.w } : {}) }}
          >
            {rows.slice(win.from, win.to).map((l, i) => (
              <Row key={dropped + win.from + i} line={l} />
            ))}
          </pre>
          <span ref={probeRef} className="integ-log__row integ-log__probe" aria-hidden>
            0
          </span>
        </div>
        {rows.length === 0 && <div className="integ-log__empty">{got === null ? '读取中…' : got === 'none' ? '这条日志没有接上' : '还没有日志'}</div>}
        {!stick && (
          <button type="button" className="btn btn--sm integ-log__down" onClick={() => setPos({ gen, stick: true, row: 0 })}>
            回到底部
          </button>
        )}
      </div>
    </section>
  )
}
