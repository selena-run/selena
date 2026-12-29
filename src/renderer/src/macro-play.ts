// **放宏:一步怎么放,怎么算没放成。**
//
// 步子的形状在 emacs/kbd-macro.ts,录在 macro-record.ts / isearch.ts / text-swoop.ts,放几遍、
// 停在哪儿怎么说在 useMacros.ts。
//
// ── 哪些算没放成 ────────────────────────────────────────────────────────────
// 照 emacs 里哪些命令会报错(29.3 实测):走到头还在走、行尾已经没字还在剪、没得对调、没得撤、
// 没得粘、没设过标记、搜不到。⌃U 0 F4「放到出错为止」全靠它收场。按词、按段、行首行尾那几条在 emacs 里
// 到头也不报错,这儿一样不算。
//
// 这几条命令自己不说成没成(到头了也答「做了」,见 local-command.ts 的 LocalResult),所以拿正文
// 和光标前后比。交给主进程、再发给某块界面的那些只知道发没发出去;就在手上这份正文里走的
// (上次改动处)照样拿光标比。

import { numberedCommand } from '../../shared/commands'
import {
  isEmacsEditAction,
  isEmacsKillAction,
  isEmacsPointAction,
  isEmacsUndoAction,
  isIsearchAction,
  isLineAction,
  isTextAction
} from '../../shared/store'
import { runContextCommand, whyNot } from './context-commands'
import { breakStreak } from './command-chain'
import { expanded } from './dabbrev'
import { chatLogFor, fromMainProcess, timesFor, type EmacsAction } from './emacs-keys'
import { sentenceEdge } from './emacs/edit-ops'
import { hitsAhead, shiftMark, type MacroStep, type SearchStep } from './emacs/kbd-macro'
import { NO_MARK, popsMark } from './emacs/mark-ring'
import { toArg, type Given } from './emacs/prefix-arg'
import { markSexpCount, sexpsTo, type SexpAction } from './emacs/sexp'
import { isRigid } from './emacs/text-ops'
import { addrAt, allHits, flatIndexOf, flatten, pushSite, siteNow } from './isearch'
import { answerChar, yankHead, yankSettled } from './kill-ring'
import { withTextInput } from './leader-ime'
import { commandFocus, localRunnerAt, type TextHandle } from './local-command'
import { minibufferOpen } from './minibuffer'
import { clearTextMark, landField, landPoint, marked, placeAt, pointOf, pointTo, regionBounds, revealPoint, type PointScope } from './point'
import { carryArg, peekArg } from './prefix-arg'
import { replacing } from './query-replace'
import { replaceIn, UNPAIRED } from './text-edit'
import { fieldMarks, fieldPoint } from './text-mark'
import { endRigid } from './text-ops-run'
import { isTextField } from './undo-ring'

const AT_END = '已经到末尾了'
const AT_TOP = '已经到开头了'
const LOCKED = '这份内容是只读的,改不了'

type Field = HTMLTextAreaElement | HTMLInputElement

// ── 光标所在的那份正文 ──────────────────────────────────────────────────────

/** 输入框。打字走 replaceIn:一次一步撤销,React 也收得到。 */
function fieldText(el: Field): TextHandle {
  const region = (): readonly [number, number] => [el.selectionStart ?? 0, el.selectionEnd ?? 0]
  return {
    locked: el.readOnly || el.disabled,
    text: () => el.value,
    at: () => region()[el.selectionDirection === 'backward' ? 0 : 1],
    region,
    marked: () => fieldMarks(el).mark !== null,
    go: (at) => {
      clearTextMark(el)
      el.setSelectionRange(at, at)
    },
    land: (at, selecting) => {
      const from = fieldPoint(el)
      if (!selecting) clearTextMark(el)
      landField(el, at, from)
      pointTo(el, at)
    },
    type: (text) => {
      let [from, to] = region()
      const width = (at: number): number => ((el.value.codePointAt(at) ?? 0) > 0xffff ? 2 : 1)
      let picked = from < to // 选中着一段:第一下(打字、退格都算)把它换掉
      let put = ''
      let why: string | null = null
      for (const ch of text) {
        const erase = ch === '\b' || ch === '\x7f'
        if (!erase) put += ch
        else if (!picked) {
          if (ch === '\b' && put) put = [...put].slice(0, -1).join('')
          else if (ch === '\b' && from > 0) from -= width(from - 2)
          else if (ch === '\x7f' && to < el.value.length) to += width(to)
          else why = ch === '\b' ? AT_TOP : AT_END
        }
        if (why) break
        picked = false
      }
      if (put || from < to) replaceIn(el, from, to, put)
      return why
    },
    replace: (from, was, text, at) => {
      if (!el.isConnected || !el.value.startsWith(was, from)) return false
      clearTextMark(el)
      replaceIn(el, from, from + was.length, text, at)
      return true
    }
  }
}

/** 对话记录:只读,格与格之间算一个换行(同 isearch 数的那份)。 */
function chatText(box: PointScope): TextHandle {
  const index = (p: Parameters<typeof flatIndexOf>[1] | null): number => (p && flatIndexOf(flatten(box).segs, p)) ?? 0
  return {
    locked: true,
    text: () => flatten(box).text,
    at: () => index(pointOf(box)),
    region: () => {
      const r = regionBounds(box)
      return r ? [index(r.from), index(r.to)] : [index(pointOf(box)), index(pointOf(box))]
    },
    marked: () => marked(box),
    go: (at) => {
      const to = addrAt(flatten(box).segs, at)
      if (!to) return
      placeAt(box, to)
      revealPoint(box)
    },
    land: (at, selecting) => {
      const to = addrAt(flatten(box).segs, at)
      if (!to) return
      landPoint(box, to, pointOf(box), selecting)
      revealPoint(box)
    },
    type: () => LOCKED,
    replace: () => false
  }
}

/**
 * 光标此刻在哪份正文里。哪份都不在(终端、密码框、备注、面板)给 null。
 *
 * 放宏的时候可能正停在「接着按 e」里(⌃X e、⌃X z),输入法摘着,输入框因此临时只读(leader-ime.ts)。
 * 那不是真的只读:`locked` 要在还回去的那一下里问。
 */
export const textHandle = (): TextHandle | null => withTextInput(handleHere)

function handleHere(): TextHandle | null {
  const el = commandFocus()
  const owner = localRunnerAt(el)
  if (owner) return owner.text?.() ?? null
  if (isTextField(el)) return fieldText(el)
  if (el?.closest('input, textarea, [contenteditable="true"]')) return null
  const box = chatLogFor(el)
  return box && chatText(box)
}

// ── 这一条到底做没做成 ──────────────────────────────────────────────────────

interface Seen {
  text: string
  at: number
  /** 选区的另一头;没选就是光标。 */
  mark: number
  /** 设过标记没有。 */
  marked: boolean
}
function see(h: TextHandle): Seen {
  const [at, [from, to]] = [h.at(), h.region()]
  return { text: h.text(), at, mark: to === at ? from : to, marked: h.marked() }
}

const lines = (s: string): number => s.split('\n').length - 1

/** 按括号走没走够。整段走的停在正文两头不算错(本来就在那头也不算),进出括号的一步不够就算 —— Emacs 是这么报的。 */
function shortOf(text: string, at: number, cmd: SexpAction, n: number): string | null {
  const layers = cmd === 'backward-up-list' || cmd === 'down-list'
  if (!layers && at === (cmd.startsWith('backward') !== n < 0 ? 0 : text.length)) return null
  return sexpsTo(text, at, cmd, n).say || null
}

/** 后面够不够 n 句。停在正文末尾还要再走的那一步才算不够:没有句号的半句走得到头。 */
function sentencesLeft(text: string, at: number, n: number): boolean {
  for (let p = at, i = 0; i < n; i++) {
    if (p === text.length) return false
    p = sentenceEdge(text, p, 'forward')
  }
  return true
}

/**
 * 跑完一条命令,正文和光标从 `was` 变成 `now`。按 emacs 算该报错的,返回为什么。
 * 参数是 0 的一概不算:没让它动。
 */
function stuck(pressed: string, given: Given, was: Seen, now: Seen): string | null {
  // 带负数的移动、撤销在这儿就换成了反过来那条;剩下的(剪、删)自己认负数。
  const { cmd, times, arg } = timesFor(pressed as EmacsAction, given)
  const id: string = cmd
  if (arg.n === 0) return null
  const back = arg.n < 0
  const still = was.at === now.at && was.text === now.text
  const end = now.at === now.text.length
  // 往前走的步数要够:⌃U 5 ⌃F 只剩三个字时,emacs 走完那三个照样报错。
  const [a, b] = [Math.min(was.at, now.at), Math.max(was.at, now.at)]
  const short = b - a < times
  switch (id) {
    case 'forward-char':
      return end && short ? AT_END : null
    case 'backward-char':
      return now.at === 0 && short ? AT_TOP : null
    // 末行再往下会先挪到行尾,emacs 里那也算到头。
    case 'next-line':
      return (still || end) && lines(now.text.slice(a, b)) < times ? AT_END : null
    case 'previous-line':
      return (still || now.at === 0) && lines(now.text.slice(a, b)) < times ? AT_TOP : null
    // 往回到头不报错,剪也一样(`arg.n` 是负的,一步都不数)。
    case 'forward-sentence':
    case 'kill-sentence':
      return sentencesLeft(was.text, was.at, arg.n) ? null : AT_END
    case 'page-down':
    case 'page-up':
      return still ? (back === (id === 'page-up') ? AT_END : AT_TOP) : null
    // 剪行带了参数,到头不报错 —— 有多少剪多少。
    case 'kill-line':
      return was.text === now.text && !arg.given ? AT_END : null
    case 'delete-char':
      return was.text === now.text ? (back ? AT_TOP : AT_END) : null
    case 'forward-sexp':
    case 'backward-sexp':
    case 'forward-list':
    case 'backward-list':
    case 'backward-up-list':
    case 'down-list':
    case 'kill-sexp':
      return shortOf(was.text, was.at, id === 'kill-sexp' ? 'forward-sexp' : (id as SexpAction), arg.n)
    // 已经在选了就从 mark 那头接着要。
    case 'mark-sexp':
      return shortOf(was.text, was.mark, 'forward-sexp', markSexpCount(arg, was.mark < was.at))
    case 'exchange-point-and-mark':
      return was.marked ? null : NO_MARK
    case 'set-mark':
      return was.marked || !popsMark(arg) ? null : NO_MARK
    case 'zap-to-char':
      return was.text === now.text ? `${back ? '前面' : '后面'}没有那个字` : null
    case 'transpose-chars':
      return still ? '没有两个字可以对调' : null
    case 'transpose-words':
      return still ? '没有两个词可以对调' : null
    case 'transpose-lines':
      return still ? '只有一行,没有可以对调的' : null
    case 'transpose-sexps':
    case 'transpose-sentences':
    case 'transpose-paragraphs':
      return still ? '光标前后没有两段可以对调' : null
    case 'open-line':
      return still ? '这里断不开一行' : null
    // 份数是负的不算错,emacs 就当没这回事。
    case 'quoted-insert':
      return still && !back ? '那个字符没有插进去' : null
    case 'goto-match-paren':
      return still ? UNPAIRED : null
    case 'dabbrev-expand':
      return expanded() ? null : '没有可以补的词'
    case 'undo':
      return still ? '没有可以撤销的改动了' : null
    case 'redo':
      return still ? '没有可以重做的改动了' : null
    case 'goto-last-change':
      return still ? '再没有改过的地方了' : null
    case 'yank':
      return still && !yankHead() ? '没有可以粘贴的内容' : null
    default:
      return null
  }
}

const changesText = (id: string): boolean =>
  isEmacsEditAction(id) ||
  isEmacsUndoAction(id) ||
  (isEmacsKillAction(id) && id !== 'kill-ring-save' && id !== 'append-next-kill') ||
  (isLineAction(id) && id !== 'count-words') ||
  isTextAction(id) ||
  id === 'comment-line' ||
  id === 'indent-region'

// ── 等 ──────────────────────────────────────────────────────────────────────

/** 等界面画一次。窗口在后台时 rAF 不走,所以另给一个底。 */
const frame = (): Promise<unknown> =>
  Promise.race([new Promise((r) => requestAnimationFrame(r)), new Promise((r) => setTimeout(r, 100))])

/**
 * 底栏正问着话、正一处一处问换不换、M-x 那种叠上来的还拿着焦点,或者 ⌘J 正等着打字母 —— 那几个
 * 字母不录:标签编成什么要看当时屏幕上有什么,照着放会跳到别处去。
 */
export const asking = (): boolean =>
  minibufferOpen() ||
  replacing() ||
  !!document.querySelector('.avy') ||
  !!document.activeElement?.closest('[data-layer-transparent]')

/** 等人把问着的话答完(emacs 的宏里也能停下来等人答)。 */
export async function answered(): Promise<void> {
  while (asking()) await frame()
}

let yielded = 0
/** 就地做完的步子一帧能跑几百条,隔一会儿让一次,⌃G 才按得进来。 */
async function breathe(): Promise<void> {
  if (performance.now() - yielded < 16) return
  await new Promise((r) => setTimeout(r, 0))
  yielded = performance.now()
}

// ── 放一步 ──────────────────────────────────────────────────────────────────

function typing(text: string): string | null {
  const h = textHandle()
  if (!h) return '光标不在能打字的地方'
  // 放到一半又开始录的话,放出来的字不是人打的,不记。
  return h.locked ? LOCKED : fromMainProcess(() => h.type(text))
}

function search(step: SearchStep): string | null {
  const h = textHandle()
  const at = h && hitsAhead(allHits(h.text(), step.text), h.at(), step)[step.n - 1]
  if (!h || at === null || at === undefined) return `${step.dir === 'forward' ? '后面' : '前面'}找不到「${step.text}」了`
  pushSite(siteNow())
  h.land(step.dir === 'forward' && !step.start ? at + step.text.length : at, !!step.mark)
  return null
}

async function command(step: MacroStep & { kind: 'command' }): Promise<string | null> {
  const { id, digit, n = null } = step
  const given: Given = n === null ? null : { ...toArg(n), bare: step.bare ?? false }
  if (isIsearchAction(id)) return '录的时候没记下搜的是什么,得重录一遍'
  if (changesText(id) && textHandle()?.locked) return LOCKED
  const here = id === 'goto-last-change' ? textHandle() : null
  const from = here && see(here)
  carryArg(given)
  const reply = await window.api.shortcuts.replayCommand(digit === undefined ? id : numberedCommand(id, digit))
  if (reply === 'sent') {
    breakStreak()
    // 发给界面的,等它落地(切面板 / 开菜单都要渲染一次),不然下一步会踩在还没变的界面上。
    await frame()
    // 带着数字的要等它到门口把数取走,不然会被下一步的盖掉。在主进程里就做完的那种没人来取。
    for (let i = 0; i < 30 && n !== null && peekArg() !== null; i++) await frame()
    carryArg(null)
    return here && from ? stuck(id, given, from, see(here)) : null
  }
  carryArg(null)
  if (reply === 'refused') return whyNot(id)
  // 翻屏只有编辑器里才判得出到没到头:别处翻的是对话或者文档,跟光标在的这份正文不是一回事。
  const h = /^page-/.test(id) && !localRunnerAt(commandFocus()) ? null : textHandle()
  const was = h && see(h)
  answerChar(step.text ?? null)
  const why = await withTextInput(() => runContextCommand(id, given)) // 同 textHandle:改字的命令不收临时只读的框
  if (!why) await yankSettled()
  answerChar(null)
  if (why) return why
  if (h && was) {
    const stop = stuck(id, given, was, see(h))
    if (stop) return stop
  }
  // 发送、切模式那几条是替人按了一记键,界面要等一次渲染才变。
  if (!(isEmacsPointAction(id) || changesText(id))) {
    breakStreak()
    await frame()
  }
  return null
}

/** 放一步。做成了返回 null,没做成返回为什么。 */
export async function playStep(step: MacroStep): Promise<string | null> {
  await breathe()
  if (step.kind !== 'command') breakStreak()
  if (step.kind !== 'command' || !isRigid(step.id)) endRigid()
  const why = step.kind === 'text' ? typing(step.text) : step.kind === 'search' ? search(step) : await command(step)
  await answered()
  return why
}

// ── 选区里每行放一遍 ────────────────────────────────────────────────────────

export interface LineWalk {
  /** 走到下一行的行首。没有了返回 false。 */
  next: () => boolean
  /** 同 playStep,顺带让记着的几个位置跟着字走。 */
  play: (step: MacroStep) => Promise<string | null>
  /** 光标回到出发的地方。 */
  home: () => void
}

/**
 * 照 emacs 的 `apply-macro-to-region-lines`:每一行的行首放一遍,选区从半行开始的话那一行不算。
 * 下一行、选区末尾、出发的地方都是**跟着字走的位置** —— 宏在这一行里加了行、删了行都对得上。
 *
 * 没有选区、改不了给 null,由调用方说。
 */
export function lineWalk(h: TextHandle): LineWalk | null {
  let [next, end] = h.region()
  let home = h.at()
  if (next === end) return null
  const after = (at: number): number => {
    const nl = h.text().indexOf('\n', at)
    return nl < 0 ? h.text().length : nl + 1
  }
  if (next > 0 && h.text()[next - 1] !== '\n') next = after(next)
  return {
    next: () => {
      if (next >= end) return false
      h.go(next)
      next = after(next)
      return true
    },
    play: async (step) => {
      const was = see(h)
      const why = await playStep(step)
      const now = h.text()
      if (now !== was.text) [next, end, home] = [next, end, home].map((at) => shiftMark(was.text, now, at, was.at))
      return why
    },
    home: () => {
      try {
        h.go(home)
      } catch {
        // 宏把这份文件关掉了,没有地方可回;停在哪一步还得照样说出来
      }
    }
  }
}
