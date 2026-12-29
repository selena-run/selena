// **按括号 / 引号整段走**(⌃⌥F ⌃⌥B ⌃⌥N ⌃⌥P ⌃⌥U ⌃⌥D,以及剪、选用的「一段」)。纯函数,没有 DOM;
// 输入框、草稿纸、代码编辑器用的是同一份。
//
// 「一段」= 一对括号连里头的东西、一对引号连里头的东西,或者一个词(下划线、$ 算词的一部分)。
// 夹在中间的标点直接跳过。落点照真 Emacs 的 scan-sexps / scan-lists。
//
// ⚠️ 只看文字,不认语法。代价:
//   · 引号只在同一行里配对(写话时撇号和引号是同一个键,放宽到跨行会把半篇文章当成一段字)。
//     跨行的模板字符串、三引号,里头的括号照样算数
//   · 注释里落单的括号(`// 1) 先这样`)会让外面那一层配错。前面有反斜杠的不算括号

import { lineEnd, lineStart, PAIRS } from './edit-ops'
import type { Arg } from './prefix-arg'

export type SexpAction = 'forward-sexp' | 'backward-sexp' | 'forward-list' | 'backward-list' | 'backward-up-list' | 'down-list'

/** 一小块。`side`:1 = 左括号,-1 = 右括号,0 = 词或者整段引号。 */
interface Token {
  from: number
  to: number
  side: 1 | -1 | 0
}

/** 弯引号有左右之分,当括号处理;单的那种和撇号是同一个字,不认。 */
const BRACKETS = PAIRS + '“”'
const QUOTES = '"\'`'
/** 依次:带反斜杠的一个字(跳过)、一个词(夹在字母中间的撇号算在里头)、一个标点。 */
const TOKEN = /\\.|[\p{L}\p{M}\p{N}_$]+(?:['’][\p{L}\p{M}\p{N}_$]+)*|[^\s]/gu

/** `[lo, hi)` 这一截(不跨行)里有哪些块,从左到右。 */
function tokensIn(v: string, lo: number, hi: number): Token[] {
  const text = v.slice(lo, hi)
  const out: Token[] = []
  const re = new RegExp(TOKEN)
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const [s] = m
    const from = lo + m.index
    if (s[0] === '\\') continue
    if (QUOTES.includes(s)) {
      const end = closingQuote(text, m.index)
      if (end < 0) continue
      re.lastIndex = end + 1
      out.push({ from, to: lo + end + 1, side: 0 })
    } else if (BRACKETS.includes(s)) out.push({ from, to: from + 1, side: BRACKETS.indexOf(s) % 2 ? -1 : 1 })
    else if (/[\p{L}\p{M}\p{N}_$]/u.test(s)) out.push({ from, to: from + s.length, side: 0 })
  }
  return out
}

function closingQuote(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === text[open]) return i
  }
  return -1
}

/** `[lo, hi)` 这一截,引号里头的字换成占位的(长度不变):那里面的逗号、括号是别人的。 */
export function blankQuotes(v: string, lo: number, hi: number): string {
  let out = ''
  let done = lo
  for (let s = lo; s < hi; s = lineEnd(v, s) + 1) {
    for (const t of tokensIn(v, s, Math.min(hi, lineEnd(v, s)))) {
      if (t.side || !QUOTES.includes(v[t.from])) continue
      out += v.slice(done, t.from + 1) + '\0'.repeat(t.to - t.from - 2)
      done = t.to - 1
    }
  }
  return out + v.slice(done, hi)
}

/** 光标在引号里头的话,是哪一段引号(含两头的引号);套着的取最里面那层。 */
function quotedAt(v: string, at: number): Token | null {
  let found: Token | null = null
  for (let lo = lineStart(v, at), hi = lineEnd(v, at); ; ) {
    const t = tokensIn(v, lo, hi).find((t) => !t.side && t.from < at && at < t.to && QUOTES.includes(v[t.from]))
    if (!t) return found
    found = t
    lo = t.from + 1
    hi = t.to - 1
  }
}

/** 从 `at` 往一个方向,一块一块给出来。一行一行地拆,配上了就不用看剩下的。 */
function* walk(v: string, at: number, back: boolean, inside: Token | null): Generator<Token> {
  let lo = inside ? inside.from + 1 : lineStart(v, at)
  let hi = inside ? inside.to - 1 : lineEnd(v, at)
  for (;;) {
    const line = tokensIn(v, lo, hi).filter((t) => (back ? t.from < at : t.to > at))
    yield* back ? line.reverse() : line
    if (inside || (back ? lo === 0 : hi === v.length)) return
    if (back) lo = lineStart(v, (hi = lo - 1))
    else hi = lineEnd(v, (lo = hi + 1))
  }
}

/** 从 `at` 走一段该落在哪儿;走不了就给一句为什么。`back` = 往前面走(不给就照命令的名字)。 */
export function sexpTo(v: string, at: number, cmd: SexpAction, back = cmd.startsWith('backward')): number | string {
  const up = cmd === 'backward-up-list'
  const down = cmd === 'down-list'
  const anything = cmd === 'forward-sexp' || cmd === 'backward-sexp'
  const inside = quotedAt(v, at)
  const where = back ? '前面' : '后面'
  let depth = 0
  for (const t of walk(v, at, back, inside)) {
    const far = back ? t.from : t.to
    if (t.side === 0) {
      if (anything && depth === 0) return far
    } else if (t.side === (back ? -1 : 1)) {
      if (down) return far
      depth++
    } else if (depth === 0) return up ? far : down ? '这一层里没有更里面的括号了' : `这层括号里${where}没有了`
    else if (--depth === 0 && !up) return far
  }
  if (up) return !inside ? '外面没有括号了' : back ? inside.from : inside.to
  if (down) return `${where}没有括号可以进去`
  if (depth) return '这个括号没有另一半'
  if (inside) return `引号里${where}没有了`
  const end = back ? 0 : v.length
  return end === at ? `已经到${back ? '开头' : '末尾'}了` : end
}

/**
 * 走 `n` 段(负数往反方向),给落点和没走够时的一句话(走够了是空串)。
 *
 * 整段整段走的(⌃⌥F ⌃⌥N 那几条)要么走够、要么不动,只有走到文末 / 文头算走够;进出括号的
 * (⌃⌥U ⌃⌥D)走到哪一层算哪一层。都是 Emacs 的规矩。
 */
export function sexpsTo(v: string, at: number, cmd: SexpAction, n: number): { to: number; say: string } {
  const back = cmd.startsWith('backward') !== n < 0
  const layers = cmd === 'backward-up-list' || cmd === 'down-list'
  let to = at
  for (let i = Math.abs(n); i > 0; i--) {
    const next = sexpTo(v, to, cmd, back)
    if (typeof next === 'number') {
      to = next
      continue
    }
    if (layers || to === at) return { to, say: next }
    return to === (back ? 0 : v.length) ? { to, say: '' } : { to: at, say: `${next},不够 ${Math.abs(n)} 段` }
  }
  return { to, say: '' }
}

/**
 * 从 `at` 往一个方向碰到的第一块,挨着 `at` 的那一头。停在一个词中间的算这个词(往后给词头,往前给词尾);
 * 一块都没有给正文那一头。
 */
export function sexpNear(v: string, at: number, back: boolean): number {
  const first = walk(v, at, back, quotedAt(v, at)).next()
  if (first.done) return back ? 0 : v.length
  return back ? first.value.to : first.value.from
}

/** `⌃⌥⎵` 往哪头要几段:没给数字时,mark 在光标前面(`before`)就往前,照 Emacs。 */
export const markSexpCount = (arg: Arg, before: boolean): number => (!arg.given && before ? -1 : arg.n)
