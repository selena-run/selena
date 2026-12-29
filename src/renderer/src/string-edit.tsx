// **单独改一个字符串**(⌥M x e,Emacs 的 string-edit-at-point)—— 光标处那个字符串摊开放进一个框里改,
// 放回去时重新转义。认引号、摊开、转义在 string-literal.ts,这儿只管框和放回去。
//
// 框报的是 `doc` 层:「写完了 ⌃C ⌃C / 不要了 ⌃C ⌃K」在那一层本来就有(shared/key-aliases.ts),
// 和改一块文档是同一回事。

import { useLayoutEffect, useRef, useState } from 'react'
import { CANCEL_LEVEL } from './cancel-stack'
import { message } from './echo'
import { useFloater } from './floater'
import { killText } from './kill-ring'
import { currentPlace, type TextHandle } from './local-command'
import { textHandle } from './macro-play'
import { literalAt, type StringLiteral } from './string-literal'

/** 正在改的那个字符串。`from` 是它连引号在内从正文的第几个字起,`was` 是它原样。 */
export interface StringEdit {
  handle: TextHandle
  from: number
  was: string
  lit: StringLiteral
}

/** 光标处的字符串;一句话 = 改不了,为什么。 */
export function stringAtPoint(): StringEdit | string {
  const handle = textHandle()
  if (!handle) return '先把光标放到代码或者输入框里的一个字符串上'
  if (handle.locked) return '这份内容是只读的,改不了'
  const [text, at] = [handle.text(), handle.at()]
  const start = text.lastIndexOf('\n', at - 1) + 1
  const end = text.indexOf('\n', at)
  const line = text.slice(start, end < 0 ? undefined : end).replace(/\r$/, '')
  const ext = /\.([^./]+)$/.exec(currentPlace()?.path ?? '')?.[1].toLowerCase() ?? ''
  const lit = literalAt(line, at - start, ext)
  if (!lit) return '光标处没有字符串 —— 跨行的不管'
  if ('error' in lit) return lit.error
  return { handle, from: start + lit.from, was: line.slice(lit.from, lit.to), lit }
}

/** 屏幕上那个框的「放回去」。没开着是 null。 */
let putBack: (() => boolean) | null = null

/** ⌘S 之类要先把框里的字放回去。false = 放不回去,框还开着,为什么写在框里。 */
export const putStringBack = (): boolean => putBack?.() ?? true

/** 框还开着的时候,去关它底下那一份的都说这句。 */
export const STRING_EDIT_UP = '字符串还没改完 —— 先放回去,或者按 Esc 不要了'

export function StringEditor({ edit, onClose }: { edit: StringEdit; onClose: () => void }): React.JSX.Element {
  const { handle, from, was, lit } = edit
  const box = useRef<HTMLTextAreaElement>(null)
  const [why, setWhy] = useState('')
  const drop = (): boolean => {
    const typed = box.current?.value ?? lit.text
    if (typed !== lit.text && typed) {
      killText(typed)
      message('没放回去 —— 框里的字按 ⌃Y 粘得出来')
    }
    onClose()
    return true
  }
  const fl = useFloater({
    id: 'doc',
    open: true,
    layer: { kind: 'region', layer: 'doc' },
    cancel: { level: CANCEL_LEVEL.OVERLAY, run: drop }
  })
  const put = (): boolean => {
    const el = box.current!
    if (el.value !== lit.text) {
      const next = lit.put(el.value)
      if ('error' in next) return (setWhy(next.error), false)
      const caret = lit.put(el.value.slice(0, el.selectionEnd))
      const [open, close] = [was.slice(0, lit.open), was.slice(was.length - lit.open)]
      const at = from + lit.open + ('raw' in caret ? caret.raw.length : 0)
      if (!handle.replace(from, was, open + next.raw + close, at))
        return (setWhy('那个字符串刚在别处改过,放不回去 —— 要留的先复制走'), false)
    }
    onClose()
    return true
  }
  useLayoutEffect(() => {
    putBack = put
    return () => void (putBack = null)
  })
  useLayoutEffect(() => {
    box.current!.focus()
    box.current!.setSelectionRange(lit.at, lit.at)
  }, [lit])
  return (
    <div ref={fl.rootRef} className="perm-overlay" role="dialog" aria-modal="true" aria-label="单独改这个字符串">
      <div className="perm-card stred" data-string-edit="" {...fl.anchorProps}>
        <div className="perm-card__head">
          <p className="perm-card__title">改这个字符串</p>
        </div>
        <p className="perm-card__intro">这里是去掉转义的样子,换行直接敲;放回去时自动转义。</p>
        <textarea
          ref={box}
          className="stred__text"
          aria-label="字符串的内容"
          defaultValue={lit.text}
          spellCheck={false}
          onChange={() => setWhy('')}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return
            e.preventDefault()
            put()
          }}
        />
        {why && <p className="perm-card__flag stred__why" role="alert">{why}</p>}
        <div className="perm-card__actions">
          <button className="btn btn--ghost" type="button" onClick={drop}>
            不要了 Esc
          </button>
          <button className="btn" type="button" onClick={put}>
            放回去 {window.api.platform === 'darwin' ? '⌘↩︎' : 'Ctrl+↩︎'}
          </button>
        </div>
      </div>
    </div>
  )
}
