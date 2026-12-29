// **逐个问的替换**(Emacs 的 query-replace-regexp):底栏问「换什么 / 换成什么」,再一处一处问换不换。
// ⌃⌥⇧5 按正则找;搜索(isearch)中途按 ⌥⇧5,接着换正在找的那个词。
//
// 找出哪几处、记哪几处换了在 emacs/query-replace.ts;输入框和草稿纸的落点在这儿,代码编辑器的在
// editor/editor-replace.ts(那边是 lazy chunk,由它自己引过来)。
//
// ── 问话的工夫不让输入法接键 ────────────────────────────────────────────────
// 开着中文输入法按 y,拼音会打进正文里。Chromium 只在可编辑的元素上开输入法,所以这段时间把框设成
// 只读:光标和选中的那段照样画着,按键直接到这儿。

import { CANCEL_LEVEL, registerCancel } from './cancel-stack'
import { caretClientRect } from './caret-rect'
import { message } from './echo'
import { notInMacro, runLocalCommandAtFocus } from './emacs-keys'
import {
  answer,
  answerOf,
  applyEdits,
  doneCount,
  editsBetween,
  escapeRegExp,
  matcher,
  spotNow,
  startRound,
  textNow,
  wordsAt,
  type Ask,
  type Edit,
  type Round
} from './emacs/query-replace'
import { moveMarks, shiftSpots, type Splice } from './emacs/mark-ring'
import { onIsearchStart, pushSite, siteNow, takeIsearch, type Sought } from './isearch'
import { noteOtherCommand } from './kill-ring'
import { commandFocus } from './local-command'
import { readString } from './minibuffer'
import { clearTextMark, scrollByRendered } from './point'
import { MODIFIERS, onCommandArrive, pressingForCommand } from './prefix-arg'
import { writeValue } from './text-edit'
import { fieldMarks, noteSweep, pushFieldMark, setFieldMarks } from './text-mark'
import { eventSignature, kbRef } from './ui-shared'
import { checkpointBeforeEdit, isTextField } from './undo-ring'

/** 要改的那份正文。位置都是「第几个字」,换行一律算一个字。 */
export interface ReplaceSurface {
  root: HTMLElement
  locked: boolean
  text: () => string
  at: () => number
  region: () => readonly [from: number, to: number]
  /** 这块地方放不下的字怎么办(单行框里的换行)。 */
  fit?: (put: string) => string
  /** 把焦点拿过来,不让输入法接键;`from`(头一处从哪儿找起)进 mark 的历史。返回还原。 */
  hold: (from: number) => () => void
  /** 整轮算**一步**撤销。`all` = 从开始那一刻到换完这几处,一共改了哪些。 */
  edit: (edits: readonly Edit[], all: readonly Edit[]) => void
  /** 点亮这一处,滚到看得见的地方。 */
  show: (from: number, to: number) => void
  /** 收掉高亮,光标停在这儿。 */
  rest: (at: number) => void
}

const splices = (edits: readonly Edit[]): Splice[] => edits.map(({ from, to, text }) => ({ from, to, size: text.length }))

function fieldSurface(el: HTMLTextAreaElement | HTMLInputElement): ReplaceSurface {
  const from = el.selectionStart ?? 0
  const to = el.selectionEnd ?? 0
  const before = el.value
  let started = false
  return {
    root: el,
    locked: el.readOnly || el.disabled,
    text: () => el.value,
    at: () => from,
    region: () => [from, to],
    fit: el instanceof HTMLInputElement ? (s) => s.replace(/[\r\n]/g, ' ') : undefined,
    hold: (at) => {
      clearTextMark(el) // 不收的话换完再动一下光标,又从 ⌃⎵ 那处选起来了
      pushFieldMark(el, at) // 换到老远之后,⌃U ⌃⎵ 回得来
      el.focus({ preventScroll: true })
      el.readOnly = true
      return () => {
        el.readOnly = false
      }
    },
    edit: (edits, all) => {
      // 只记这一次:撤一下回到开始之前,光标也回到那时候的地方。
      if (!started) {
        el.setSelectionRange(from, to)
        checkpointBeforeEdit(el)
        started = true
      }
      const marks = fieldMarks(el)
      writeValue(el, applyEdits(el.value, edits), 0, 0)
      setFieldMarks(el, moveMarks(marks, (p) => shiftSpots(p, splices(edits)))) // text-mark.ts 自己推不出是哪几处
      noteSweep(el, { before, after: el.value, spots: splices(all) })
    },
    show: (a, b) => {
      el.setSelectionRange(a, b)
      if (!(el instanceof HTMLTextAreaElement)) return
      const box = el.getBoundingClientRect()
      const { y, lineHeight } = caretClientRect(el, a)
      if (y < box.top || y + lineHeight > box.bottom) scrollByRendered(el, y - box.top - (box.height - lineHeight) / 2)
    },
    rest: (at) => el.setSelectionRange(at, at)
  }
}

let stop: (() => void) | null = null

onIsearchStart(() => stop?.())

/** 正在一处一处地问。 */
export const replacing = (): boolean => stop !== null

/** 上一次换的那一对:第一句空着回车就再来一次。 */
let last: Ask | null = null

const brief = (s: string): string => {
  const line = s.replace(/\r?\n/g, '⏎')
  return line.length > 24 ? `${line.slice(0, 24)}…` : line
}

async function askPair(word?: Sought): Promise<Ask | null> {
  const historyKey = 'query-replace'
  const regexp = word?.regexp ?? true
  const broken = (s: string): string => {
    try {
      matcher({ from: s, to: '', regexp })
      return ''
    } catch (e) {
      return `这条正则写坏了:${e instanceof Error ? e.message : String(e)}`
    }
  }
  let from = word?.text ?? ''
  let wrong = broken(from)
  while (!from || wrong) {
    const got = await readString({
      prompt: '逐个替换:换掉什么',
      initial: from,
      hint: wrong || (last ? `空着回车 = 再来一次「${brief(last.from)}」→「${brief(last.to)}」` : `${regexp ? '按正则' : '照原样'}找,全小写时不分大小写`),
      okLabel: '下一步',
      allowEmpty: true,
      historyKey
    })
    if (got === null) return null
    if (!got) {
      if (!last) message('没写要换掉什么')
      return last
    }
    from = got
    wrong = broken(from)
  }
  const to = await readString({
    prompt: `把「${brief(from)}」换成`,
    hint: regexp ? '空着 = 删掉;\\1 或 $1 是第一个括号里的字' : '空着 = 删掉',
    okLabel: '一处一处问',
    allowEmpty: true,
    historyKey
  })
  if (to === null) return null
  return (last = { from, to, regexp, search: (from === word?.text && word.search) || undefined })
}

/** `word` = 正在搜的那个词,从停着的那一处换起。有字就不问第一句。 */
export async function replaceOn(s: ReplaceSurface, word?: Sought): Promise<void> {
  stop?.()
  if (s.locked) return message('这里是只读的,改不了')
  const [a, b] = s.region()
  const picked = a < b
  const from = picked ? a : (word?.at ?? s.at())
  const text = s.text()
  const ask = await askPair(word)
  if (!ask) return
  if (!s.root.isConnected || s.text() !== text) return message('问话的工夫正文变了,一处都没换')
  const r = startRound(text, ask, from, picked ? b : text.length, s.fit)
  if (!r.over) return walk(s, r, from)
  const above = picked ? 0 : startRound(text, ask, 0, from).hits.length
  message(`${picked ? '选中的这段里' : '光标往后'}没有「${brief(ask.from)}」${above ? `,前面有 ${above} 处 —— 回到开头再来` : ''}`)
}

const HELP =
  'y 换 · n / 退格 跳过 · ! 后面全换 · . 换完这处就停 · , 先换上看看 · ^ 回上一处 · u 撤掉换过的 · q / 回车 停(换过的都留着)'

function question(r: Round): string {
  const nth = `${r.at + 1}/${r.hits.length}`
  const { put } = r.hits[r.at]
  if (r.done[r.at]) return `${nth} 这处${put ? `已经换成「${brief(put)}」` : '已经删掉'}了(y 下一处,u 撤掉,q 停,? 还能按什么)`
  const old = brief(wordsAt(r, r.at))
  const what = !put ? `删掉「${old}」` : old ? `把「${old}」换成「${brief(put)}」` : `在这儿加上「${brief(put)}」`
  return `${nth} ${what}?(y 换,n 跳过,! 后面全换,q 停,? 还能按什么)`
}

function walk(s: ReplaceSurface, first: Round, from: number): void {
  let r = first
  noteOtherCommand() // 前后剪的字别接成一条
  pushSite(siteNow())
  const release = s.hold(from)

  const show = (say = question(r)): void => {
    const spot = spotNow(r)
    s.show(spot.from, spot.to)
    message(say, { sticky: true })
  }
  const end = (say = `换了 ${doneCount(r)} 处`): void => {
    stop = null
    for (const f of offs) f()
    release()
    if (s.text() === textNow(r)) s.rest(spotNow(r).to)
    message(say)
  }

  const onKey = (e: KeyboardEvent): void => {
    if (e.isComposing || e.keyCode === 229 || pressingForCommand() || MODIFIERS.has(e.key)) return
    // Esc / ⌃G 归取消链,登记在下面。
    const sig = eventSignature(e)
    if (e.key === 'Escape' || (sig && sig === kbRef.current.cancel)) return
    if (!s.root.contains(document.activeElement)) return end() // 正文没了(标签关了),这一记不是答它的
    const eat = (): void => {
      e.preventDefault()
      e.stopImmediatePropagation() // 回显区也在这一层听着,不拦的话它会把刚说的那句擦掉
    }
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey
    const a = plain ? answerOf(e.key) : null
    // 别的命令:停下,这一记照它本来的意思走(⌃/ 撤掉整轮、方向键、翻屏)。
    if (!a && !(plain && e.key.length === 1)) {
      end()
      const now = document.activeElement
      if (!now || now === e.target) return
      eat() // 焦点刚从垫着的那块还给正文,这一记得替它送过去
      now.dispatchEvent(new KeyboardEvent('keydown', e))
      return
    }
    eat()
    // 打错的字不许落进正文:停在哪一处人在看着,字却会插进去。
    if (!a || a === 'help') return show(HELP)
    if (s.text() !== textNow(r)) return end(`正文刚被别处改了,停在这儿 —— 换了 ${doneCount(r)} 处`)
    const to = answer(r, a)
    if (typeof to === 'string') return show(to)
    const edits = editsBetween(r, to)
    r = to
    if (edits.length) s.edit(edits, editsBetween(first, to))
    if (r.over) end()
    else show()
  }
  // 点了别处、焦点被别的东西拿走:这一轮到此为止。切去别的程序再回来不算,焦点还在这儿。
  const onAway = (): void => void setTimeout(() => {
    if (stop === end && !s.root.contains(document.activeElement)) end()
  })
  const onPointer = (): void => end()

  window.addEventListener('keydown', onKey, true)
  window.addEventListener('pointerdown', onPointer, true)
  s.root.addEventListener('focusout', onAway)
  const offs = [
    () => window.removeEventListener('keydown', onKey, true),
    () => window.removeEventListener('pointerdown', onPointer, true),
    () => s.root.removeEventListener('focusout', onAway),
    // 主进程送来的命令(⌃X U、M-x 挑的)没有一记按键可听,得在它执行之前把正文还回去。
    onCommandArrive(() => end()),
    // 和底栏同一档:接下来的键都归它读,开着的查找框、全屏得排在它后面。
    registerCancel(CANCEL_LEVEL.MINIBUFFER, () => (end(), true))
  ]
  stop = end
  show()
}

/**
 * 从光标所在的地方开始。`regexp` 是直接按 ⌃⌥⇧5 的那种。
 *
 * 搜着的时候按不再问「换掉什么」(还没打字除外),从正停着的那一处算起;正则、整词、大小写怎么分都跟着
 * 搜索那边走。搜的是字面的词而按了 ⌃⌥⇧5,换成的那半边照样能用 `$&`。
 */
export function queryReplace(regexp: boolean): void {
  const search = takeIsearch()
  if (search) {
    const { target } = search
    if (target.kind === 'text') return message('这里是只读的,改不了')
    if (!regexp) notInMacro('一处一处换的') // ⌥⇧5 没有一条命令可记;⌃⌥⇧5 的由主进程记
    const word: Sought = {
      ...search,
      text: regexp && !search.regexp ? escapeRegExp(search.text) : search.text,
      regexp: regexp || search.regexp
    }
    return target.kind === 'model' ? target.replace(word) : void replaceOn(fieldSurface(target.el), word)
  }
  if (runLocalCommandAtFocus('query-replace', null) !== 'unknown') return
  const el = commandFocus()
  if (isTextField(el)) return void replaceOn(fieldSurface(el))
  message('先把光标放到代码、输入框或者草稿纸里')
}
