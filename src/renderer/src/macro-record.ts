// **录宏:人打的字、浏览器自己接住的那几记键。**
//
// 命令在执行的地方自己记(noteMacroStep),这儿补上不经过命令的那些:打字、退格、粘贴、方向键、
// mac 文本框自带的 ⌃F ⌃B。代码编辑器有自己的一份(editor/macro-editor.ts)。
//
// ── 打的字从结果上认 ────────────────────────────────────────────────────────
// 不攒 keydown:组字、自动更正、听写都不是一记键一个字。undo-ring.ts 每看到一次改动就报一声
// 「改之前 / 改之后」,两边一比就是打进去的字;组字只在落定时报一次,拼音不会混进来。
//
// ── 记不下来的当场说 ────────────────────────────────────────────────────────
// 点鼠标除外(它不是键盘上的事),别的只要会让重放走样,就在按下的那一刻回显一句。等到放的时候
// 才发现少了一步,人已经想不起来当时按了什么。
//
// 底栏、M-x、helm 那几块叠上来的框不听:它们最后跑的那条命令自己会记。

import { arrowCommand } from './editor/emacs-keys'
import { emacsCommandFor, macroListening, noteMacroStep, noteMacroText, notInMacro } from './emacs-keys'
import { pageScreenDir } from './emacs-scroll'
import { isearchActive } from './isearch'
import { listNavKey } from './list-nav'
import { textHandle } from './macro-play'
import { hasTextMark } from './point'
import { MODIFIERS, argPending, usedArg } from './prefix-arg'
import { isEmacsPointAction } from '../../shared/store'
import { isTextField, watchTyping } from './undo-ring'
import { currentLayer } from './use-keymap'
import type { UndoSnapshot } from './emacs/undo-ring'

const inside = (e: Event, css: string): boolean => e.target instanceof Element && !!e.target.closest(css)
const skipped = (e: Event): boolean => !macroListening() || isearchActive() || inside(e, '[data-layer-transparent]')

const count = (s: string): number => [...s].length

/** 浏览器改了一次字,换成宏里的写法(`\b` 退格、`\x7f` 往后删)。认不出给 null。 */
export function typedText(type: string, pre: UndoSnapshot, now: UndoSnapshot): string | null {
  const [from, to] = [pre.selectionStart, pre.selectionEnd]
  const caret = now.selectionStart
  if (type === 'deleteContentBackward') return '\b'.repeat(from < to ? 1 : count(pre.value.slice(caret, from)))
  if (type === 'deleteContentForward') {
    return '\x7f'.repeat(from < to ? 1 : count(pre.value.slice(to, to + pre.value.length - now.value.length)))
  }
  const tail = pre.value.slice(to)
  if (!type.startsWith('insert') || now.value !== now.value.slice(0, caret) + tail) return null
  if (now.value.startsWith(pre.value.slice(0, from))) return now.value.slice(from, caret)
  if (from < to) return null
  // 自动更正:光标前面那几个字换成了别的。
  let same = 0
  while (same < from && now.value[same] === pre.value[same]) same++
  return '\b'.repeat(count(pre.value.slice(same, from))) + now.value.slice(same, caret)
}

const AS_COMMAND = {
  deleteWordBackward: 'backward-kill-word',
  deleteWordForward: 'kill-word'
} as const

function onTyping(el: Element, type: string, pre: UndoSnapshot, now: UndoSnapshot): void {
  if (!macroListening() || isearchActive() || el.closest('[data-layer-transparent]')) return
  // 剪、粘贴由下面的剪贴板事件记。
  if (type === 'insertFromPaste' || type === 'deleteByCut') return
  if (type in AS_COMMAND) return noteMacroStep(AS_COMMAND[type as keyof typeof AS_COMMAND], 1)
  const text = typedText(type, pre, now)
  if (text === null) notInMacro('这样改字')
  else noteMacroText(text)
}

/** 剪、复制的那一刻有没有选中着字。⚠️ 要在捕获阶段看:编辑器收到剪切当场就把字拿走了。 */
let picked = false
function onClipboardCapture(e: Event): void {
  if (skipped(e)) return
  const [from, to] = textHandle()?.region() ?? [0, 0]
  picked = from < to
}

function onClipboard(e: Event): void {
  if (skipped(e)) return
  const code = inside(e, '.monaco-editor')
  if (!code && !isTextField(e.target) && !inside(e, '.chat__log')) return
  // 界面自己接过去的(粘了张图、粘的像密钥)不是把字放进来。Monaco 恒自己接,那是正常的粘贴。
  if (e.defaultPrevented && !code) return notInMacro('这样粘贴')
  if (e.type === 'paste') return noteMacroStep('yank', 1)
  if (!picked) notInMacro('没用标记选中就剪切、复制')
  else noteMacroStep(e.type === 'cut' ? 'kill-region' : 'kill-ring-save', 1)
}

/** 没人接的一记键落在输入框里:浏览器自己会挪光标的那些。 */
function onNativeKey(e: KeyboardEvent, el: HTMLTextAreaElement | HTMLInputElement): void {
  if (e.key === 'Enter' && el instanceof HTMLInputElement) return notInMacro('单行框里的回车')
  if (e.key === 'Tab') return notInMacro('用 Tab 换到别处')
  if (e.metaKey && e.key.toLowerCase() === 'a') return notInMacro('全选')
  if (/^(Arrow|Page)/.test(e.key) && (e.shiftKey || hasTextMark(el))) return notInMacro('用方向键选字')
  // 单行框里的上下没有「下一行」可走;Home / End 在 mac 的文本框里不挪光标。
  const arrow = e.key.startsWith('Arrow') ? arrowCommand(e) : null
  if (arrow && el instanceof HTMLInputElement && /-line$/.test(arrow) && !e.metaKey) return notInMacro('单行框里的上下键')
  const id = arrow ?? emacsCommandFor(e, 'composer')
  if (id && isEmacsPointAction(id)) noteMacroStep(id, 1)
}

const ROW = { next: 'next-line', prev: 'previous-line' } as const

function onBubble(e: KeyboardEvent): void {
  // 还在攒 ⌃U 的数:这一记是参数的一部分,记在后面那条命令上。
  if (e.isComposing || argPending() || skipped(e) || MODIFIERS.has(e.key)) return
  if (inside(e, '.monaco-editor, .xterm, [contenteditable="true"]')) return
  const took = e.defaultPrevented
  const field = isTextField(e.target)
  const page = pageScreenDir(e)
  if (page) {
    if (took) noteMacroStep(page > 0 ? 'page-down' : 'page-up', 1, usedArg())
    else if (field) notInMacro('这儿翻屏') // 草稿纸、提交信息框:系统自己翻,光标也跟着走
    return
  }
  if (!took && field) {
    if (e.target === document.activeElement) onNativeKey(e, e.target)
    return
  }
  // 输入区的每一记自己会记(发送、翻历史、候选)。
  if (inside(e, '[data-focus-region="composer"]')) return
  // 带了 ⌃U、或者正选着的方向键和 ⌫,当成命令跑过、也记过了(emacs-field-fallback.ts 的 runBrowserKey)。
  if (field && isTextField(e.target)) {
    if (arrowCommand(e) ? usedArg() || hasTextMark(e.target) : usedArg() && /^(Backspace|Delete)$/.test(e.key)) return
  }
  // 列表里的 ⌃N ⌃P 是面板自己走的行,没经过记账的那几个入口;对话记录里的经过了。
  const own = took && !field && !inside(e, '.chat__log')
  const row = own && e.ctrlKey ? listNavKey(e) : null
  const cmd = row ? ROW[row] : own ? emacsCommandFor(e, currentLayer()) : null
  if (cmd) noteMacroStep(cmd, 1, usedArg())
  else if (!e.metaKey && !e.ctrlKey && !e.altKey && (took || /^(Enter|Tab| )$/.test(e.key))) notInMacro('面板里的单键')
}

/** 这几处按的键一概记不下来:终端那头有自己的程序,密码不该留下来,富文本没有「第几个字」可言。 */
const DEAF = [
  ['.xterm', '终端里按的键'],
  ['input[type="password"]', '密码框里打的字'],
  ['[contenteditable="true"]', '备注里打的字']
] as const

function onCapture(e: KeyboardEvent): void {
  if (skipped(e) || inside(e, '.monaco-editor') || MODIFIERS.has(e.key)) return
  const hit = DEAF.find(([css]) => inside(e, css))
  if (hit) notInMacro(hit[1])
}

/**
 * 开始听,返回停下。
 *
 * ⚠️ 每次开始录才挂:冒泡那道要排在输入框的统一兜底(emacs-field-fallback.ts)后面,
 *    「没人接」才是真的没人接。
 */
export function watchMacroInput(): () => void {
  const off = new AbortController()
  const { signal } = off
  // 带光标的列表、就地改名的框会拦住不让键往上冒:在拦下它的那个节点上接着听
  // (同 emacs-field-fallback.ts)。
  let path = new AbortController()
  const follow = (e: KeyboardEvent): void => {
    path.abort()
    path = new AbortController()
    const onStopped = (): void => {
      if (e.cancelBubble) onBubble(e)
    }
    for (const node of e.composedPath())
      if (node !== window) node.addEventListener('keydown', onStopped, { signal: path.signal })
  }
  window.addEventListener('keydown', onCapture, { capture: true, signal })
  window.addEventListener('keydown', follow, { capture: true, signal })
  window.addEventListener('keydown', onBubble, { signal })
  for (const type of ['cut', 'copy', 'paste']) {
    window.addEventListener(type, onClipboardCapture, { capture: true, signal })
    window.addEventListener(type, onClipboard, { signal })
  }
  const offTyping = watchTyping(onTyping)
  return () => {
    off.abort()
    path.abort()
    offTyping()
  }
}
