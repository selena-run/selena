// **`⌃Q`:下一个键照字面插进去** —— 等着的那一段。哪个键是哪个字符在 emacs/quoted-char.ts。
//
// ── 等着的时候键盘整个归它 ──────────────────────────────────────────────────
// 下一记可能是任何键:⌃G、Esc、⌃X、⌥M、⌘ 之外的什么都要。所以主进程的快捷键先停掉(和设置页录键同
// 一个开关,取消链、切标签那几道也看它),输入法也一直摘着 —— 不然第一个字母会变成拼音。
//
// 打了一位八进制数字之后主进程那边就还回去:后面按的 ⌃X、⌥M 都是「数字打完了,接着干别的」,
// 得有人真去干。那几记不会到页面里来,靠主进程的通知收尾。渲染层这半边仍然占着,⌃G 才到得了这儿。
//
// ── 怎么算不要了 ────────────────────────────────────────────────────────────
// Esc 和 ⌃G 都是字面字符(Emacs 也是),取消不了。点一下鼠标、按 ⌘、切走焦点就不等了,都会说一声。

import { message, currentMessage } from './echo'
import type { Arg } from './emacs/prefix-arg'
import { charOfKey, charOfOctal, isHiddenControl, nameOfChar, octalDigit, visibleChar } from './emacs/quoted-char'
import { answeredChar, yankPending } from './kill-ring'
import { composingKey, keepParked, parkTextInput } from './leader-ime'
import { keepUsedArg, MODIFIERS, onCommandArrive, pressingForCommand, sayNoText } from './prefix-arg'
import { ONE_LINE } from './text-edit'
import { eventSignature, kbRef, shortcutCaptureRef } from './ui-shared'

/** 往哪种地方插:代码编辑器、几行的框、单行的框。 */
export type QuoteIn = 'code' | 'field' | 'line'

/** 这个字符在那儿放不下的话,为什么。 */
function refusal(ch: string, where: QuoteIn): string | null {
  // 主进程看文件开头有没有 NUL 来认二进制(fs-core.ts),存进去这份文件就再也打不开了。
  if (ch === '\0') return 'NUL 没有插:文件里有它就会被当成二进制,再也打不开'
  if (ch === '\n' && where === 'line') return ONE_LINE
  if (where !== 'code' && isHiddenControl(ch)) return `${nameOfChar(ch)} 在这种输入框里看不见,没有插 —— 代码编辑器里可以`
  return null
}

const ASK = '照字面插入:按下一个键(数字是八进制编码,点一下鼠标就不插了)'

function askOctal(digits: string): string {
  const ch = charOfOctal(digits)
  return `照字面插入:八进制 ${digits} ${ch === null ? '不是哪个字符的编码' : `= ${nameOfChar(ch)}`} · 回车插进去`
}

/** 正等着的那一次怎么收场。 */
let stop: (() => void) | null = null

/**
 * 等下一记键,拿到的字符交给 `put`。插不了的说为什么,不交。放宏时用录下来的那个字符,当场就插。
 * 参数是 0 或负数时不用等:插不出 0 个。
 */
export function quoteNext(arg: Arg, where: QuoteIn, put: (ch: string) => void): void {
  if (arg.n < 1) return sayNoText(arg.n)
  const insert = (ch: string): void => {
    const why = refusal(ch, where)
    if (why) return message(why)
    put(ch)
    if (!visibleChar(ch)) message(`插入了${nameOfChar(ch)}`)
  }
  const ready = answeredChar()
  if (ready !== null) return insert(ready)
  stop?.()
  yankPending(
    new Promise<void>((done) => {
      waitKey((ch) => {
        insert(ch)
        keepUsedArg(arg)
      }, done)
    })
  )
}

function waitKey(insert: (ch: string) => void, done: () => void): void {
  let octal = ''
  let said = ''
  const off = new AbortController()
  const say = (): void => {
    said = octal ? askOctal(octal) : ASK
    message(said, { sticky: true })
  }
  /** 键盘全还回去,再做 `then`。提示还挂着就撤掉。 */
  const end = (then?: () => void): void => {
    if (off.signal.aborted) return
    off.abort()
    offArrive()
    offLeader()
    giveBack()
    window.api.shortcuts.setCapture(false)
    shortcutCaptureRef.current = false
    stop = null
    if (currentMessage() === said) message('')
    then?.()
    done()
  }
  /** 数字打完了:插它说的那个字符。一位都没打就是不插了。 */
  const settle = (why: string): void =>
    end(() => {
      const ch = octal ? charOfOctal(octal) : null
      if (ch !== null) insert(ch)
      else message(octal ? `八进制 ${octal} 不是哪个字符的编码,没有插` : why)
    })

  const onKey = (e: KeyboardEvent): void => {
    if (pressingForCommand()) return
    const take = (): void => {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    // ⌘ 一按下就收:后面那记(⌘C、⌘Tab、⌘1)要照常走主进程那边。
    if (e.key === 'Meta' || e.metaKey) return settle('⌘ 打不出字符,没有插')
    if (MODIFIERS.has(e.key)) return
    if (composingKey(e) || e.key === 'Process') return settle('这一记被输入法接走了,没有插')
    if (e.repeat) return take() // ⌃Q 按住没松
    const digit = octalDigit(e)
    if (digit !== null) {
      take()
      if (!octal) window.api.shortcuts.setCapture(false)
      octal += digit
      parkTextInput({ composing: false }) // 前缀键那边的监听见了键就把输入法还回去,再摘一次
      return say()
    }
    if (octal) {
      // ⏎ 只是「打完了」。Esc / ⌃G 在 Emacs 里也先插再退,退出这一下在这儿没有别的可退,别漏给外面那层。
      // 别的键插完接着做它自己的事。
      if (['Enter', 'Escape'].includes(e.key) || eventSignature(e) === kbRef.current.cancel) take()
      return settle('')
    }
    const ch = charOfKey(e)
    if (ch === null) return settle('这个键没有对应的字符,没有插')
    take()
    end(() => insert(ch))
  }

  stop = () => end()
  const giveBack = keepParked()
  window.api.shortcuts.setCapture(true)
  shortcutCaptureRef.current = true
  window.addEventListener('keydown', onKey, { capture: true, signal: off.signal })
  window.addEventListener('pointerdown', () => settle('不插了'), { capture: true, signal: off.signal })
  // 焦点走了就没处可插,打了几位数字也一样。
  const lost = (): void => end(() => message('光标不在那儿了,没有插'))
  window.addEventListener('blur', lost, { signal: off.signal })
  document.addEventListener('focusin', lost, { signal: off.signal })
  const offArrive = onCommandArrive(() => settle('不插了'))
  // 打着数字时按了前缀键。还没打数字的不看:⌃X z 重复过来的,连按态那一声这会儿才到。
  const offLeader = window.api.shortcuts.onLeader((view) => {
    if (view && octal) settle('')
  })
  say()
}
