// 把光标送进待办备注(MDXEditor),停在**末尾**接着写。
//
// 编辑器自带的 `focus(…, { defaultSelection: 'rootEnd' })` 只在它还没有选区的时候才管用:光标进去过一次、
// 又回清单的,再送进去会停在上次那个位置。所以自己摆。只动选区不动内容 —— 看一眼不算改,不落盘。
//
// 两种视图各走各的:排版视图是 Lexical;「Markdown 源码」那一档是一个 CodeMirror。

import { $getRoot, $getSelection, $isRangeSelection, getNearestEditorFromDOMNode } from 'lexical'

/** 在末尾接上这几个字。只在 editor.update 里叫。 */
function $typeAtEnd(text: string): void {
  // 末尾是代码块、表格时光标停在它们后面的空处,往那儿放字它自己会另起一段。
  $getRoot().selectEnd()
  text.split('\n').forEach((line, i) => {
    const at = $getSelection()
    if (i && $isRangeSelection(at)) at.insertParagraph()
    if (line) $getSelection()?.insertText(line)
  })
}

/**
 * 送进去,连同等的时候先打好的那几个字(`typed`)。还没画好就什么都不动,回 false。
 *
 * `typed` 只补给排版视图:源码那一档要人自己切过去,那时编辑器早就在了,没有「等」这一说。
 */
function focusEnd(box: HTMLElement, typed = ''): boolean {
  const body = box.querySelector<HTMLElement>('.tv-mdx-body')
  // 排版视图里的代码块也是 CodeMirror,在正文里头;在外头的那个才是源码视图。
  const source = [...box.querySelectorAll<HTMLElement>('.cm-content')].find((el) => !body?.contains(el))
  if (source) {
    source.focus()
    // 替人按一下「到文末」:它的正文只画眼前那一截,从页面选区上摆到不了真正的末尾。
    const mac = /Mac/.test(navigator.platform)
    source.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', code: 'End', keyCode: 35, metaKey: mac, ctrlKey: !mac, cancelable: true }))
    return source.contains(document.activeElement)
  }
  const editor = getNearestEditorFromDOMNode(body)
  if (!body || !editor) return false
  body.focus({ preventScroll: true })
  // 还没接上(或者这段备注排不了版、正文藏着):什么都别动,等的那边盯着这块 DOM 的变化。
  if (document.activeElement !== body) return false
  // 先拿到焦点再摆:它只在自己拿着焦点时才把光标滚进眼里。
  editor.update(() => (typed ? $typeAtEnd(typed) : void $getRoot().selectEnd()), { discrete: true })
  return true
}

/**
 * 编辑器还没接住光标的那一会儿,把打的字先收着。
 *
 * 不收的话它们会落到清单上:按完 z 接着打 `hao`,`a` 就开了录入框。带 ⌘ ⌃ ⌥ 的、Esc、输入法组字中的不碰。
 */
function holdTyping(): { typed: () => string; release: () => void } {
  let typed = ''
  const onKey = (e: KeyboardEvent): void => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape' || e.key === 'Shift' || e.key === 'CapsLock') return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (e.key === 'Enter') typed += '\n'
    else if (e.key === 'Backspace') typed = [...typed].slice(0, -1).join('')
    else if ([...e.key].length === 1) typed += e.key
  }
  window.addEventListener('keydown', onKey, true)
  return { typed: () => typed, release: () => window.removeEventListener('keydown', onKey, true) }
}

/** 等多久还没画出来就算没成。平常几十毫秒。 */
const READY_MS = 1000

/**
 * 把光标送到备注末尾。`box` = 包着整个备注编辑器的那块。
 *
 * 编辑器分几趟才画完,刚摊开详情的那一刻 `box` 还是空的 —— 画好了立刻送,不等下一帧;人按完 z 接着就打的
 * 那几个字先收着,光标到位了一起补上。没送成的话 `done(false)`。返回「不等了」。
 */
export function focusNotesEnd(box: HTMLElement, done: (ok: boolean) => void): () => void {
  if (focusEnd(box)) {
    done(true)
    return () => {}
  }
  const hold = holdTyping()
  const seen = new MutationObserver(() => {
    if (!focusEnd(box, hold.typed())) return
    stop()
    done(true)
  })
  const late = setTimeout(() => {
    stop()
    done(false)
  }, READY_MS)
  const stop = (): void => {
    seen.disconnect()
    hold.release()
    clearTimeout(late)
  }
  seen.observe(box, { childList: true, subtree: true })
  return stop
}
