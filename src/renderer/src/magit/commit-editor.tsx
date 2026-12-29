// 写提交说明的那一屏:透明的 textarea 压在着色层上。
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { Host } from './host'
import type { Buf, Pane } from './model'
import { autofill, paint } from './message'
import { ModeLine } from './buffer-view'
import { Spans } from './spans'

export function CommitEditor({ host, pane, i, focused }: { host: Host; pane: Pane; i: number; focused: boolean; version: number }): React.JSX.Element {
  const b: Buf = pane.buf, e = b.edit!, ref = useRef<HTMLTextAreaElement>(null), box = useRef<HTMLDivElement>(null), on = i === host.sel
  useEffect(() => { if (on && focused) ref.current?.focus({ preventScroll: true }) }, [on, focused, b])
  // host 改了正文(翻历史、插 trailer)才把光标搬过去;人自己打字时由浏览器管。
  useLayoutEffect(() => {
    const el = ref.current!
    if (el.value !== e.text) el.value = e.text
    el.setSelectionRange(e.sel[0], e.sel[1])
    if (e.sel[0] === 0) box.current!.scrollTop = 0
  }, [e, e.jump])
  const wrote = (): void => { const el = ref.current!; host.wrote(b, el.value, [el.selectionStart, el.selectionEnd]) }
  return (
    <div className={`mg-pane mg-pane--edit${on ? ' is-on' : ''}`} data-title={b.title}>
      <div className="mg-body" ref={box} onMouseDown={(x) => { host.select(i); if (x.target !== ref.current) { x.preventDefault(); ref.current?.focus() } }}>
        <div className="mg-edit">
          <pre aria-hidden="true">{paint(e.text, e.cc).map((l, n) => <div key={n}>{l.length ? <Spans spans={l} /> : ' '}</div>)}</pre>
          <textarea ref={ref} defaultValue={e.text} spellCheck={false} aria-label="Commit message"
            onChange={(x) => {
              const el = x.currentTarget, ev = x.nativeEvent as InputEvent
              // auto-fill-mode:敲空格 / 回车时,过了 72 列的那一行在上一个空格处折开。
              if (!ev.isComposing && (ev.data === ' ' || ev.inputType === 'insertLineBreak')) {
                const at = autofill(el.value, el.selectionStart, e.cc), was = el.selectionStart
                if (at !== null) {
                  el.setSelectionRange(at, at + 1)
                  document.execCommand('insertText', false, '\n')
                  el.setSelectionRange(was, was)
                }
              }
              wrote()
            }}
            onSelect={wrote} />
        </div>
      </div>
      <ModeLine host={host} pane={pane} on={on} />
    </div>
  )
}
