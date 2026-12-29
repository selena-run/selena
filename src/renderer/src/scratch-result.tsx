// 草稿纸的**结果抽屉** —— 「可视化」那类只看不改的工具把结果摆在这儿。
//
// 它自己是一层(`scratch-result`),不跟草稿纸共用:纸上每个字母都是打字,这儿 `n` 是下一行、`q` 是
// 收起。键照 Emacs 的只读 buffer 与 magit 的折叠段,登记在 emacs/bare-keys.ts。
//
// 光标就是焦点,落在树的某一行上。图形那一档没有行可走,只剩换画法和收起。

import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { flushSync } from 'react-dom'
import { message } from './echo'
import { emacsCommandFor, noteMacroStep } from './emacs-keys'
import { pageScreenDir, pageSpan } from './emacs-scroll'
import { copyText, oneLine } from './kill-ring'
import { listNavKey, moveActive, moveRowCursor, pageRowIndex, type ListNav } from './list-nav'
import { takeArg, takeOptionalArg } from './prefix-arg'
import { JsonGraphView } from './scratch-json-graph'
import { JsonTreeView, rowValue } from './scratch-json-tree'
import { useKeymap } from './use-keymap'

export type ResultMode = 'tree' | 'graph'

/** 外面(⌃X o、⌃X 0)要动它时走的两件事。null = 没开着。 */
let live: { focus: () => void; close: () => void } | null = null
export const resultDrawer = (): typeof live => live

/** 拿走的是值本身:字符串不带引号,一段对象照 JSON 写开。 */
const asText = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v, null, 2))

export function ResultDrawer(p: {
  label: string
  data: unknown
  mode: ResultMode
  onMode: (m: ResultMode) => void
  onClose: () => void
  /** 草稿纸自己那几条(存、工具菜单、换大小)在这儿照样算数。接住了给 true。 */
  onPadKey: (e: React.KeyboardEvent) => boolean
  onSashDown: (e: ReactPointerEvent<HTMLElement>) => void
  onSashReset: () => void
}): React.JSX.Element {
  const { mode } = p
  const rootRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  /** 光标最后停过的那一行 —— 去正文转一圈再回来,接着它走。 */
  const lastRow = useRef<HTMLElement | null>(null)

  const rows = (): HTMLElement[] => [...(bodyRef.current?.querySelectorAll<HTMLElement>('.jtree__row') ?? [])]
  const rowHere = (): HTMLElement | null => document.activeElement?.closest<HTMLElement>('.jtree__row') ?? null
  const seen = (all: HTMLElement[]): number => (lastRow.current ? all.indexOf(lastRow.current) : -1)
  const land = (row: HTMLElement | undefined): void => {
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  /** 光标所在的那一行;还没落到哪一行上(刚点过空白处)就先落下去。 */
  const landed = (): HTMLElement | null => {
    const here = rowHere()
    if (here) return here
    const all = rows()
    land(all[Math.max(0, seen(all))])
    return rowHere()
  }

  const focus = (): void => {
    if (mode === 'graph' || !landed()) rootRef.current?.focus({ preventScroll: true })
  }
  // 每次渲染都换新的一份:画法一换,`focus` 该落的地方也跟着换。
  useEffect(() => {
    live = { focus, close: p.onClose }
  })
  useEffect(() => () => void (live = null), [])

  const move = (nav: Exclude<ListNav, null>, n: number): void => {
    const all = rows()
    land(all[moveRowCursor(all.indexOf(rowHere()!), seen(all), nav, all.length, n)])
  }
  const page = (dir: 1 | -1, lines: number | null): void => {
    const all = rows()
    const at = Math.max(0, seen(all))
    if (lines !== null) return land(all[moveActive(at, dir > 0 ? 'next' : 'prev', all.length, lines)])
    land(all[pageRowIndex(all.map((r) => r.getBoundingClientRect().top), at, dir, pageSpan(bodyRef.current!))])
  }
  const toggle = (): boolean | void => {
    // 焦点在抬头的按钮上时,⏎ 和空格是按它,TAB 是走到下一颗。
    if (document.activeElement?.closest('button')) return false
    const row = landed()
    if (!row) return false
    if (!row.hasAttribute('aria-expanded')) return message('这一行没有下级')
    row.click()
  }
  const copy = (): void => {
    const sel = getSelection()
    const picked = sel && rootRef.current?.contains(sel.anchorNode) ? sel.toString() : ''
    if (picked) {
      copyText(picked)
      return message(`已复制选中的:${oneLine(picked, 40)}`)
    }
    if (mode === 'graph') return message('图形里没有「这一行」—— 按 v 换成树形再复制')
    const row = landed()
    if (!row) return
    const text = asText(rowValue(row))
    if (!text) return message('这一行的值是空的')
    copyText(text)
    message(`已复制这一行的值:${oneLine(text, 40)}`)
  }
  const setMode = (m: ResultMode): void => {
    // 换完画法原来那一行就不在了,焦点得接着留在抽屉里。
    flushSync(() => p.onMode(m))
    live?.focus()
  }

  const inTree = mode === 'tree'
  const keymap = useKeymap('scratch-result', {
    'toggle-graph': () => setMode(inTree ? 'graph' : 'tree'),
    'copy-item': copy,
    'quit-panel': p.onClose,
    ...(inTree && {
      'next-row': (n: number) => move('next', n),
      'prev-row': (n: number) => move('prev', n),
      'first-row': () => land(rows()[0]),
      'last-row': () => land(rows().at(-1)),
      'toggle-row': toggle
    })
  })

  return (
    <div
      ref={rootRef}
      className="scratch__resultdrawer"
      role="region"
      aria-label={`${p.label} 结果`}
      data-focus-region="scratch-result"
      tabIndex={-1}
      onFocus={(e) => {
        const row = e.target.closest<HTMLElement>('.jtree__row')
        if (row) lastRow.current = row
      }}
      onKeyDown={(e) => {
        if (e.defaultPrevented || p.onPadKey(e)) return
        if (emacsCommandFor(e.nativeEvent, 'scratch-result') === 'kill-ring-save') {
          e.preventDefault()
          noteMacroStep('kill-ring-save', 1)
          return copy()
        }
        const dir = inTree && pageScreenDir(e.nativeEvent)
        if (dir) {
          e.preventDefault()
          return page(dir, takeOptionalArg())
        }
        const nav = inTree && e.ctrlKey && listNavKey(e.nativeEvent) // ⌃N / ⌃P
        if (nav) {
          e.preventDefault()
          return move(nav, takeArg())
        }
        keymap.onKeyDown(e)
      }}
    >
      {/* 分隔条:贴在抽屉朝正文那条边上(贴右时是左边、贴底时是上边,CSS 按方向摆),
          拖动改尺寸,双击回默认。 */}
      <div className="scratch__drawersash" aria-hidden="true" onPointerDown={p.onSashDown} onDoubleClick={p.onSashReset} />
      <div className="scratch__viewhead">
        <span>{p.label}</span>
        <span className="scratch__spacer" />
        {(['tree', 'graph'] as const).map((m) => (
          <button
            key={m}
            type="button"
            className="scratch__viewmode"
            aria-pressed={mode === m}
            title="v 换树形 / 图形"
            onClick={() => p.onMode(m)}
          >
            {m === 'tree' ? '树形' : '图形'}
          </button>
        ))}
        <button type="button" className="scratch__viewclose" aria-label="收起" title="q 收起" onClick={p.onClose}>
          ✕
        </button>
      </div>
      <div className="scratch__viewbody" ref={bodyRef}>
        {inTree ? <JsonTreeView data={p.data} /> : <JsonGraphView data={p.data} />}
      </div>
    </div>
  )
}
