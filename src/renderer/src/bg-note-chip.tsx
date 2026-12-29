/**
 * 后台任务回报的铃铛标签(比稿 设计文档 的「乙」,2026-12-10 用户选定)。
 *
 *  · 叫醒她的那条(place='wake'):是这一轮的第一行 —— groupSections 让它自成一段,手账皮的
 *    「Selena · 时间」那行名字就画在它头上,标签跟在名字后面,前缀「被唤醒」。
 *  · 她忙着时插进来的(place='mid'):在到达处贴同款小标签,尾巴上带到达时刻。
 *  · 相邻的几条已经在数据层并成了一枚(transcript-parse 的 pushBgNote / reducer 的 'bg-note'),
 *    这里只负责把 ×N 画出来。
 *
 * 悬停一会儿就弹浮层(预览),点一下钉住;浮层里一条一行,点开看明细(输出文件 / 附言 / 返回值 /
 * 用量)和「↑ 跳到发起处」—— 发起处靠 `<tool-use-id>` 找到那张工具卡。
 *
 * 数据只吃 `BgNote[]`(shared/bg-note.ts),实时 / 历史走的是同一个形状,所以这里不分来路。
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { bgNoteChip, describeBgNote, type BgNote, type BgTone } from '../../shared/bg-note'
import type { BgNotePlace } from '../../shared/agent-events'
import { AnchoredPopover } from './ui-shared'
import { useFocusReturn } from './focus-return'
import { fmtClock } from './chat-time'

/** 「跳到发起处」要的两件事。ChatTimeline 给;拿不到(秘书抽屉等别处)就不画那颗按钮。 */
export interface BgNoteNav {
  /** 这次工具调用的那张卡在时间线上是哪一行(ChatItem.id);不在这段记录里 ⇒ undefined。 */
  rowOf: (toolUseId: string) => number | undefined
  goto: (rowId: number) => void
}
export const BgNoteNavCtx = createContext<BgNoteNav | null>(null)

/** 悬停多久才弹(扫过去不该弹一片)/ 离开多久才收(从标签挪进浮层要跨过一道缝)。 */
const HOVER_OPEN_MS = 280
const HOVER_CLOSE_MS = 220

/** 小铃铛。铃身填状态色、描边走正文色 —— 倒影皮里状态色彼此很近,形状和字才是主要信息。 */
export function BellIcon({ tone }: { tone: BgTone }): React.JSX.Element {
  return (
    <svg className="bgbell" data-tone={tone} viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path
        className="bgbell__body"
        d="M8 1.9c-2.3 0-3.9 1.8-3.9 4v2.6L2.8 10.9v.9h10.4v-.9l-1.3-2.4V5.9c0-2.2-1.6-4-3.9-4z"
      />
      <path className="bgbell__clap" d="M6.4 13.1a1.6 1.6 0 0 0 3.2 0" />
    </svg>
  )
}

function clock(t: number | undefined): string | null {
  if (t == null) return null
  const d = new Date(t)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function BgNoteChip({ place, notes, at }: { place: BgNotePlace; notes: BgNote[]; at?: number }): React.JSX.Element {
  const chip = bgNoteChip(notes)
  const [btn, setBtn] = useState<HTMLButtonElement | null>(null)
  // null = 收着;'hover' = 悬停预览(移开就收);'pin' = 点过(点外面 / Esc 才收)
  const [open, setOpen] = useState<null | 'hover' | 'pin'>(null)
  const timer = useRef<number | null>(null)
  const clear = (): void => {
    if (timer.current != null) window.clearTimeout(timer.current)
    timer.current = null
  }
  useEffect(() => clear, [])
  // 只认**手真的在动**的悬停:内容在静止的指针底下滚过去(「跳到发起处」一滚、流式往上推)
  // 也会派发 mouseenter,拿它开浮层就是"我什么都没碰,一个浮层自己弹出来了"。
  const enter = (e: React.MouseEvent): void => {
    if (!e.movementX && !e.movementY) return
    if (open) return clear()
    if (timer.current != null) return
    timer.current = window.setTimeout(() => {
      timer.current = null
      setOpen((o) => o ?? 'hover')
    }, HOVER_OPEN_MS)
  }
  const leave = (): void => {
    clear()
    if (open !== 'hover') return
    timer.current = window.setTimeout(() => {
      timer.current = null
      setOpen((o) => (o === 'hover' ? null : o))
    }, HOVER_CLOSE_MS)
  }
  const close = useCallback(() => {
    clear()
    setOpen(null)
  }, [])
  const now = Date.now()
  return (
    <span className={`bgchip bgchip--${place}`} data-tone={chip.tone} data-n={notes.length}>
      <button
        type="button"
        ref={setBtn}
        className={`bgchip__btn${open ? ' is-open' : ''}`}
        aria-expanded={!!open}
        aria-haspopup="dialog"
        onMouseMove={enter}
        onMouseLeave={leave}
        onClick={() => {
          clear()
          setOpen((o) => (o === 'pin' ? null : 'pin'))
        }}
      >
        <BellIcon tone={chip.tone} />
        {place === 'wake' && <span className="bgchip__lbl">被唤醒</span>}
        <span className="bgchip__text">{chip.text}</span>
        {place === 'mid' && at != null && <span className="bgchip__at">{fmtClock(at, now)}</span>}
      </button>
      {open && btn && (
        <AnchoredPopover anchor={btn} onClose={close} className="bgpop" role="dialog">
          <BgPopFrame onMouseEnter={clear} onMouseLeave={leave}>
            <BgNotePopBody notes={notes} place={place} onJumped={close} />
          </BgPopFrame>
        </AnchoredPopover>
      )}
    </span>
  )
}

/**
 * 浮层的里子。单独一层是为了焦点归还(floater-registry 那本册子):浮层自己不抢焦点,但里面那几行
 * 是按钮 —— 点过一行再按 Esc / 点铃铛收起,拿着焦点的按钮被卸载,焦点就掉到 body 上、层栈塌回
 * global。挂载即开,来处在挂载那一拍记下(点开 = 那颗铃铛,悬停弹的 = 原本在哪儿就是哪儿);
 * 「跳到发起处」把焦点交给了那张工具卡,归还的闸②会认出"焦点是别人的"而不抢。
 */
function BgPopFrame({ children, ...on }: { children: React.ReactNode; onMouseEnter: () => void; onMouseLeave: () => void }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useFocusReturn(ref)
  return (
    <div ref={ref} {...on}>
      {children}
    </div>
  )
}

function BgNotePopBody({ notes, place, onJumped }: { notes: BgNote[]; place: BgNotePlace; onJumped: () => void }): React.JSX.Element {
  // 只有一条就直接摊开 —— 再让人点一下才看得到内容,那一下是白点的。
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set(notes.length === 1 ? [0] : []))
  const head =
    place === 'wake'
      ? notes.length > 1
        ? `这 ${notes.length} 条回报叫醒了她`
        : '这条回报叫醒了她'
      : notes.length > 1
        ? `她干活时插进来 ${notes.length} 条回报`
        : '她干活时插进来的回报'
  return (
    <>
      <div className="bgpop__head">{head}</div>
      <div className="bgpop__list">
        {notes.map((n, i) => {
          const v = describeBgNote(n)
          const on = expanded.has(i)
          const pos = v.meta.length ? v.meta.join(' · ') : clock(n.at)
          return (
            <div className={`bgpop__item${on ? ' is-on' : ''}`} key={i} data-tone={v.tone}>
              <button
                type="button"
                className="bgpop__row"
                aria-expanded={on}
                onClick={() =>
                  setExpanded((s) => {
                    const next = new Set(s)
                    if (!next.delete(i)) next.add(i)
                    return next
                  })
                }
              >
                <BellIcon tone={v.tone} />
                <span className="bgpop__title">{v.title}</span>
                <span className="bgpop__what">{v.what}</span>
                {pos && <span className="bgpop__pos">{pos}</span>}
              </button>
              {on && <BgNoteDetail n={n} onJumped={onJumped} />}
            </div>
          )
        })}
      </div>
    </>
  )
}

function BgNoteDetail({ n, onJumped }: { n: BgNote; onJumped: () => void }): React.JSX.Element {
  const nav = useContext(BgNoteNavCtx)
  const row = n.toolUseId && nav ? nav.rowOf(n.toolUseId) : undefined
  const at = clock(n.at)
  const kv: Array<[string, React.ReactNode]> = []
  if (n.event) kv.push(['事件', <span className="bgpop__pre">{n.event}</span>])
  if (n.failures) kv.push(['失败', <span className="bgpop__pre">{n.failures}</span>])
  if (n.note) kv.push(['附言', <span className="bgpop__pre">{n.note}</span>])
  if (n.outputFile) kv.push(['输出', <code className="bgpop__path">{n.outputFile}</code>])
  if (at) kv.push(['到达', at])
  kv.push(['任务', <code className="bgpop__path">{n.taskId}</code>])
  return (
    <div className="bgpop__det">
      {kv.map(([k, v]) => (
        <div className="bgpop__kv" key={k}>
          <span className="bgpop__k">{k}</span>
          <span className="bgpop__v">{v}</span>
        </div>
      ))}
      {n.result && (
        <div className="bgpop__result">
          <div className="bgpop__k">返回</div>
          <pre className="bgpop__pre bgpop__resultbody">{n.result}</pre>
          {n.resultLen != null && <div className="bgpop__cut">只存了前 {n.result.length} 字,原文 {n.resultLen} 字</div>}
        </div>
      )}
      {row != null && nav && (
        <button
          type="button"
          className="bgpop__jump"
          onClick={() => {
            onJumped()
            nav.goto(row)
          }}
        >
          ↑ 跳到发起处
        </button>
      )}
    </div>
  )
}
