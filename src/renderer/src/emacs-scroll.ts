// 会话翻页(下一屏 / 上一屏)for the conversation logs. Emacs 的 C-v / M-v 之意,
// 但键位走可改绑的 'page-down' / 'page-up'(设置→快捷键),默认 ⌃V / ⌃⇧V on macOS.
//
// Deliberately NOT routed through main's before-input-event: these are `context`
// bindings — they must stay inert in the native preview, and they only mean anything
// for ONE scroll container at a time. So: a single module-level document listener drives
// a stack of registered targets — the most recently mounted one wins, which makes the
// butler drawer take the keys while it's open and hands them back to the chat log when
// it closes.
//
// Bubble phase on purpose: 设置→快捷键 records in the CAPTURE phase and
// stopPropagation()s, so recording these very keys never scrolls anything behind it.
//
// 挂在 document 不挂 window:window 上有一道 ⌥ 字形闸(alt-glyph-guard.ts)对没人接的 ⌥V 也会
// preventDefault。排在它后面的话,「有面板处理过了」和「只是被它拦下」就分不开。
import { useEffect, type RefObject } from 'react'
import { message } from './echo'
import { pageScrolled } from './follow-hold'
import { isShown } from './jump-sites'
import { commandFocus } from './local-command'
import { takeOptionalArg } from './prefix-arg'
import { eventSignature, kbRef } from './ui-shared'

type Target = RefObject<HTMLElement | null>

/**
 * A registered scroll container.
 *
 * `focusWithin` marks a SIDE-BY-SIDE pane (the task list) as opposed to an overlay
 * (helm / magit / settings). Two things follow from that distinction, and both are the
 * point of this field:
 *   · it only takes the keys while focus actually sits inside that region, and
 *   · it NEVER wins the most-recently-mounted fallback below.
 * Without it, a resident pane that mounts after the chat log would hold the top of the
 * stack for the rest of the session — so ⌃V from the composer would page the task list.
 */
interface Entry {
  ref: Target
  focusWithin?: Target
}

const stack: Entry[] = []

/**
 * 右面板那份文档(md 预览 / 方案 / 记忆)里真正在滚的那一层。拿焦点的是外壳
 * `data-focus-region="doc"`,而外壳挂的是回调 ref、里层又长在 MarkdownView 里面,调用方两样都
 * 交不出 ref 对象 —— 所以按键那一刻从外壳往里找,三种文档不用各登记一遍。
 * html / pdf 预览是 iframe,这边滚不动,自然找不到。
 */
const DOC_SCROLLER = '.editor__mdview, .planview__doc, .notes__body'
export const docScroller = (doc: Element): HTMLElement | null => doc.querySelector<HTMLElement>(DOC_SCROLLER)

/** 焦点在这几块里时照旧翻对话:对话和它的输入框、秘书那边,以及开在对话上面的查找栏。 */
const CHAT_REGIONS = new Set(['chat', 'composer', 'butler-chat', 'find-bar'])

/**
 * Which container this keystroke belongs to. **Focus first, mount order second.**
 *
 * Focus is the honest answer whenever it lands inside a registered region (you are
 * looking at that list, so page that list). It usually doesn't — the composer is not
 * inside the chat log — and that's what the last pass is for: the overlay that mounted
 * last owns the keys, which is what makes the butler drawer take them while it's open.
 *
 * 在焦点前面还有一条:**盖住全屏的浮层(设置 / 通知中心)开着,就归它** —— 它不一定接走焦点,
 * 而背后那几块常驻面板还登记着,只看焦点会翻到遮罩底下去。
 *
 * 返回 null = 焦点在一块没有滚动盒可翻的面板里。宁可不翻,也别把背后那条对话翻走。
 */
function pick(from: HTMLElement | null): HTMLElement | null {
  for (let i = stack.length - 1; i >= 0; i--) {
    const box = stack[i].focusWithin ? null : stack[i].ref.current
    if (box?.closest('[aria-modal="true"]')) return box
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    const { ref, focusWithin } = stack[i]
    // Default the focus scope to the scroll container itself — for an overlay the two
    // are the same element, so this pass costs it nothing.
    const scope = (focusWithin ?? ref).current
    if (from && scope?.contains(from)) return ref.current
  }
  for (
    let r = from?.closest?.<HTMLElement>('[data-focus-region]');
    r;
    r = r.parentElement?.closest<HTMLElement>('[data-focus-region]')
  ) {
    if (r.dataset.focusRegion === 'doc') return docScroller(r)
    if (!CHAT_REGIONS.has(r.dataset.focusRegion ?? '')) return null
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    if (!stack[i].focusWithin) return stack[i].ref.current
  }
  return null
}

/** Overlap between screens, so the line you were reading isn't skipped at the seam. */
const OVERLAP = 48

/**
 * `page-down` / `page-up`(1 / -1)还是别的键(0)—— 拆出来给自己截住按键的那些面板用
 * (helm 的输入框对每一记键都 `e.stopPropagation()`,这条键就永远到不了下面那道监听,
 * 见 helm.tsx 的 onKey)。
 */
export function pageScreenDir(e: KeyboardEvent): 1 | -1 | 0 {
  const sig = eventSignature(e)
  if (!sig) return 0
  const kb = kbRef.current
  return sig === kb['page-down'] ? 1 : sig === kb['page-up'] ? -1 : 0
}

/**
 * 「一屏」有多长(px)—— 视口高减去那一截重叠,给个 40 的下限防着容器还没量出高度。
 *
 * 单独抽出来是因为它有**两个**用处,而这两个必须给出同一个数:一是下面 `pageBy` 直接
 * 加到 `scrollTop` 上,二是那几块带光标的列表拿它去问 list-nav 的 `pageRowIndex`
 * 「翻一屏之后光标落在第几行」。两边各写一份的话,⌃V 挪的光标和 ⌃V 滚的距离会**慢慢
 * 对不上**,而这种偏差在短列表里根本看不出来。
 */
export function pageSpan(el: HTMLElement): number {
  return Math.max(40, el.clientHeight - OVERLAP)
}

/**
 * 真正翻一屏。同一条算法给下面的监听和上面那类"自己翻"的面板共用。
 * 给了 `lines`(⌃U N)就只滚 N 行 —— Emacs 的 `C-u 3 C-v` 是滚三行,不是翻三屏。
 */
export function pageBy(el: HTMLElement, dir: 1 | -1, lines: number | null = null): void {
  const was = el.scrollTop
  el.scrollTop += dir * (lines === null ? pageSpan(el) : lines * (parseFloat(getComputedStyle(el).lineHeight) || 20))
  // 浏览器自己那个 scroll 事件要等下一帧。对话正往外蹦字时,这中间来一个字,跟底的那段还以为人在底上,
  // 当场把刚翻上去的一屏拽回来。真按键那条路 Chromium 会让别的任务等到下一帧之后,撞不上;主进程发消息
  // 来滚的(滚另一侧、M-x、放宏)没有这层保护,所以这里立刻先说一声。
  if (el.scrollTop !== was) el.dispatchEvent(pageScrolled(el.scrollTop > was ? 1 : -1))
}

// ── 滚另一侧(emacs 的 C-M-v / C-M-S-v)────────────────────────────────────────
// 焦点和光标都不动。「另一侧」只有两块:在对话这边按就是右侧面板,在右侧 / 终端里按就是对话。

/**
 * 自己管滚动的那几块(Monaco、magit)由它们自己滚:派到它身上,滚了就 `preventDefault()`。
 * 走 DOM 事件是为了这份文件不碰 monaco —— 它人人都 import,连上那个 12MB 的包就白拆了。
 */
export const SCROLL_OTHER_EVENT = 'selena:scroll-other'
/** `lines` 是 null = 一屏,给了(⌃U N)= 就滚这么多行。 */
export interface ScrollOther {
  dir: 1 | -1
  lines: number | null
}

const askToScroll = (el: Element, how: ScrollOther): boolean =>
  !el.dispatchEvent(new CustomEvent<ScrollOther>(SCROLL_OTHER_EVENT, { detail: how, cancelable: true }))

/** 右侧面板里能滚的东西。对比视图外面那层也叫 `.editor__monaco`,听着的是里面那层。 */
const RIGHT_SCROLLER = [
  '.editor__diff-host',
  '.editor__monaco:not(.editor__diff)',
  DOC_SCROLLER,
  '.csvview__scroll',
  '.editor__imgview',
  '.gitdetail__body'
].join(', ')
/** 网页标签、html / pdf 预览:内容在另一个文档里,这边滚不动它。 */
const RIGHT_FOREIGN = '.preview-site__host, iframe'

const firstShown = (root: ParentNode, sel: string): HTMLElement | undefined =>
  [...root.querySelectorAll<HTMLElement>(sel)].find(isShown)

/** 滚一块普通的滚动盒。到头了说一句。 */
function scrollBox(el: HTMLElement, { dir, lines }: ScrollOther): void {
  if (dir > 0 ? el.scrollTop >= el.scrollHeight - el.clientHeight - 1 : el.scrollTop <= 0) {
    message(dir > 0 ? '另一侧已经到末尾了' : '另一侧已经到开头了')
  } else pageBy(el, dir, lines)
}

/** `n` 是 ⌃U 的参数,没给就是 null。 */
export function scrollOther(toward: 1 | -1, n: number | null): void {
  const back = n !== null && n < 0
  const how: ScrollOther = { dir: back ? (toward > 0 ? -1 : 1) : toward, lines: n === null ? null : Math.abs(n) }
  const from = commandFocus()
  // magit 自己就分窗口,在它里面「另一侧」是它的另一扇。
  const magit = from?.closest('.magit')
  if (magit) return void askToScroll(magit, how)

  const right = document.querySelector('.pane--preview')
  // 焦点在右侧那张原生网页里时,这份文档只剩下一个旧的 activeElement。
  const inSite = !document.hasFocus() && !!right?.querySelector('.preview-site__host')
  const onChatSide = !inSite && (!from || !!from.closest('.pane--chat, [data-focus-region="history"]'))
  const onRight = inSite || !!from?.closest('.pane--preview')
  if (!onChatSide && !onRight && !from?.closest('[data-focus-region="terminal"], [data-focus-region="diag"]')) {
    message('这里没有另一侧可以滚')
    return
  }
  // 右侧铺满(或者文档全屏着)时对话被盖住了,滚一块看不见的等于按了没反应。
  const covered = !!document.querySelector('.pane--preview.is-max, .is-docfull')
  // 右侧没开时,对话的另一侧只剩对话自己 —— 焦点不在对话记录上(输入框、历史栏)才有得滚。
  if (!covered && (!onChatSide || (!right && !from?.closest('[data-focus-region="chat"]')))) {
    const chat = document.querySelector('.chat__log[data-focus-region="chat"]')?.closest<HTMLElement>('.chat__body')
    if (chat) scrollBox(chat, how)
    else message('对话里还没有内容可以滚')
    return
  }
  if (!right || onRight) {
    message(right ? '对话被盖住了,没有另一侧可以滚' : '右侧面板没开,没有另一侧可以滚')
    return
  }
  const box = firstShown(right, RIGHT_SCROLLER)
  if (box) {
    if (!askToScroll(box, how)) scrollBox(box, how)
  } else message(firstShown(right, RIGHT_FOREIGN) ? '右侧是网页或 PDF,键盘滚不动它' : '右侧没有可以滚的内容')
}

function onKey(e: KeyboardEvent): void {
  const dir = pageScreenDir(e)
  if (!dir) return
  // The terminal and Monaco own their own Ctrl keys — never swallow a keystroke there.
  const from = e.target as HTMLElement | null
  if (from?.closest?.('.xterm, .monaco-editor')) return
  const lines = takeOptionalArg() // 翻不翻得成都要取走,不然它溜给下一条命令
  const el = pick(from)
  if (!el) {
    // 不拦:多行文本框(草稿纸、提交信息)在 mac 上自己会把 ⌃V 当成往下一屏,拦了反而翻不动。
    // 别处这一记没有原生动作,不说一句就像键坏了。面板自己已经处理过的(preventDefault)不算。
    if (!e.defaultPrevented && !from?.closest?.('textarea, [contenteditable="true"]')) {
      message('这块面板不能用键盘翻屏')
    }
    return
  }
  e.preventDefault()
  pageBy(el, dir, lines)
}

// DEV ONLY: this listener lives at module scope, so a hot update would leave the PREVIOUS
// module's listener attached — an old copy of onKey, closed over an old (empty) stack and
// old bindings, running ahead of the new one. Drop it on dispose. Stripped from prod builds.
if (import.meta.hot) {
  import.meta.hot.dispose(() => document.removeEventListener('keydown', onKey))
}

/**
 * Page `ref`'s scroll container with the 上一屏 / 下一屏 bindings while `enabled`. Works
 * wherever focus is (typically the composer) — a one-line input has no use for these
 * keys, so they page the transcript above it instead.
 *
 * @param focusWithin Pass this for a pane that sits BESIDE the chat rather than over it
 *   (the task list): the keys are yours only while focus is inside this region, and you
 *   stay out of the mount-order fallback. It's a separate ref because the region you
 *   focus and the box that scrolls need not be the same element — the task pane focuses
 *   `.tv-body` (⌥M a j lands there) while `.tv-stream` inside it is what has `overflow`.
 *   Omit it for overlays, which should keep taking the keys regardless of focus
 *   (设置 / 通知中心这种 `aria-modal` 的,连登记先后都不看,见 `pick`).
 */
export function useEmacsPaging(ref: Target, enabled = true, focusWithin?: Target): void {
  useEffect(() => {
    if (!enabled) return
    // Remove by entry identity, not by `ref`: one ref could be registered twice, and
    // lastIndexOf would then unregister the wrong one (同 use-keymap 的注册项).
    const entry: Entry = { ref, focusWithin }
    stack.push(entry)
    if (stack.length === 1) document.addEventListener('keydown', onKey)
    return () => {
      const i = stack.indexOf(entry)
      if (i >= 0) stack.splice(i, 1)
      if (stack.length === 0) document.removeEventListener('keydown', onKey)
    }
  }, [ref, enabled, focusWithin])
}
