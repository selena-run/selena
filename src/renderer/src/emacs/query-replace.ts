// **逐个问的替换**的纯逻辑:找出每一处、记哪几处换了、算出要改哪些字。照 Emacs 的
// `query-replace-regexp`;收键、画高亮在 ../query-replace.ts。
//
// 每一处都在**开始那一刻的正文**上找好,之后只记「这处换没换」。换进去的字于是不会又被当成要找的
// (把 a 换成 aa 不会没完没了),回上一处、撤一步也只是改一下记号。

export interface Ask {
  from: string
  to: string
  /** 按正则找;不是就照原样找。 */
  regexp: boolean
  /** 从搜索里接过来的:照它找的那样找(整词、大小写怎么分都在里头),不再从 `from` 编。 */
  search?: RegExp
}

interface Hit {
  /** 在**开始那一刻的正文**里的起止。 */
  from: number
  to: number
  put: string
}

export interface Round {
  readonly text: string
  readonly hits: readonly Hit[]
  /** 每一处换了没有,和 hits 一一对上。 */
  readonly done: readonly boolean[]
  /** 停在第几处。 */
  readonly at: number
  readonly over: boolean
}

export type Answer = 'yes' | 'no' | 'all' | 'last' | 'stay' | 'back' | 'undo' | 'quit' | 'help'

// 空格不算「换」:用户的 .spacemacs 里 `use-SPC-as-y` 是 nil。
const ANSWERS: Readonly<Record<string, Answer>> = {
  y: 'yes',
  n: 'no',
  Backspace: 'no',
  Delete: 'no',
  '!': 'all',
  '.': 'last',
  ',': 'stay',
  '^': 'back',
  u: 'undo',
  q: 'quit',
  Enter: 'quit',
  '?': 'help'
}

export const answerOf = (key: string): Answer | null => ANSWERS[key] ?? null

export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 全小写时不分大小写(Emacs 的 case-fold)。正则里的 `\S` `\W` 不算大写。写坏的正则在这儿抛。 */
export function matcher({ from, regexp, search }: Ask): RegExp {
  const src = search?.source ?? (regexp ? from : escapeRegExp(from))
  const fold = search?.ignoreCase ?? !/\p{Lu}/u.test(regexp ? from.replace(/\\./g, '') : from)
  const flags = fold ? 'gim' : 'gm'
  try {
    return new RegExp(src, `${flags}u`) // 带 u,`.` 才不会只吃掉半个表情
  } catch {
    return new RegExp(src, flags) // u 模式不认多余的反斜杠(`\-`),退回宽松的那种
  }
}

/** 把 `\1` `$1` `\&` `$&` `\n` 换成它们代表的字。没有那一组的原样留着,看得见才知道写错了。 */
function expand(to: string, m: RegExpExecArray): string {
  return to.replace(/\\([\d&nt\\])|\$([1-9&$])/g, (all: string, a?: string, b?: string) => {
    const c = a ?? b!
    if (c === 'n') return '\n'
    if (c === 't') return '\t'
    if (c === '\\' || c === '$') return c
    const group = c === '&' ? 0 : Number(c)
    return group < m.length ? (m[group] ?? '') : all
  })
}

const WORD = /[\p{L}\p{N}]/u

/**
 * 大小写跟着被换掉的那几个字走(Emacs 的 `case-replace`,出厂就开):foo → bar 的时候,
 * Foo 换成 Bar,FOO 换成 BAR。判法照 `replace-match`。
 */
function likeOld(old: string, put: string): string {
  let lower = false
  let upper = false
  let inner = false // 有不止一个字母的词
  let smallHead = false // 有哪个词不是大写打头
  let inWord = false
  for (const c of old) {
    const up = c !== c.toLowerCase()
    const low = !up && c !== c.toUpperCase()
    if (up) upper = true
    if (low) lower = true
    if (inWord && (up || low)) inner = true
    if (!inWord && !up) smallHead = true
    inWord = WORD.test(c)
  }
  if (inner ? !lower : !smallHead && upper) return put.toUpperCase()
  if (inner && !smallHead) return put.replace(/(?<![\p{L}\p{N}])\p{L}/gu, (c) => c.toUpperCase())
  return put
}

/** 在 `text` 的 `[from, to)` 里找齐。`fit` 是这块地方放不下的字怎么办(单行框里的换行)。 */
export function startRound(text: string, ask: Ask, from: number, to: number, fit = (s: string): string => s): Round {
  const asked = matcher(ask)
  // 段尾停在一行中间时多看一个字、但不许占用它:不然 `$` `\b` 会把段尾当成行尾、词尾。
  const part = to < text.length
  const re = part ? new RegExp(`(?:${asked.source})(?=[\\s\\S])`, asked.flags) : asked
  const hay = part ? text.slice(0, to + 1) : text
  const hits: Hit[] = []
  re.lastIndex = from
  let last = -1
  for (let m = re.exec(hay); m; m = re.exec(hay)) {
    const end = m.index + m[0].length
    if (!m[0]) re.lastIndex += (hay.codePointAt(end) ?? 0) > 0xffff ? 2 : 1
    // 紧挨着上一处的空匹配不算,不然 `x*` 会在每个 x 后面多换一次
    if (!m[0] && end === last) continue
    last = end
    const put = ask.regexp ? expand(ask.to, m) : ask.to
    hits.push({ from: m.index, to: end, put: fit(re.ignoreCase ? likeOld(m[0], put) : put) })
  }
  return { text, hits, done: hits.map(() => false), at: 0, over: hits.length === 0 }
}

/** 走一步。走不了的给一句为什么。 */
export function answer(r: Round, a: Exclude<Answer, 'help'>): Round | string {
  const mark = (from: number, to: number, on: boolean): boolean[] => r.done.map((d, i) => (i >= from && i < to ? on : d))
  const next = (done: readonly boolean[]): Round =>
    r.at + 1 < r.hits.length ? { ...r, done, at: r.at + 1 } : { ...r, done, over: true }
  switch (a) {
    case 'yes':
      return next(mark(r.at, r.at + 1, true))
    case 'no':
      return next(r.done)
    case 'all':
      return { ...r, done: mark(r.at, r.hits.length, true), at: r.hits.length - 1, over: true }
    case 'last':
      return { ...r, done: mark(r.at, r.at + 1, true), over: true }
    case 'stay':
      return { ...r, done: mark(r.at, r.at + 1, true) }
    case 'back':
      return r.at > 0 ? { ...r, at: r.at - 1 } : '前面没有了,这是第一处'
    // 停着的这一处换过就撤它,没有就往前找最近换过的一处
    case 'undo': {
      const at = r.done.lastIndexOf(true, r.at)
      return at < 0 ? '还没有换过' : { ...r, done: mark(at, at + 1, false), at }
    }
    case 'quit':
      return { ...r, over: true }
  }
}

export const doneCount = (r: Round): number => r.done.filter(Boolean).length

/** 第 i 处此刻是哪几个字。 */
export const wordsAt = (r: Round, i: number): string =>
  r.done[i] ? r.hits[i].put : r.text.slice(r.hits[i].from, r.hits[i].to)

/** 停着的那一处,在**此刻**的正文里的起止。 */
export function spotNow(r: Round): { from: number; to: number } {
  let { from } = r.hits[r.at]
  for (let i = 0; i < r.at; i++) from += wordsAt(r, i).length - (r.hits[i].to - r.hits[i].from)
  return { from, to: from + wordsAt(r, r.at).length }
}

/** 此刻的正文该长什么样。 */
export function textNow(r: Round): string {
  let out = ''
  let seen = 0
  r.hits.forEach((h, i) => {
    if (!r.done[i]) return
    out += r.text.slice(seen, h.from) + h.put
    seen = h.to
  })
  return out + r.text.slice(seen)
}

export interface Edit {
  from: number
  to: number
  text: string
}

/** 从 `a` 走到 `b` 要改哪几段。位置都按 `a` 那时的正文算,从前往后,互不重叠。 */
export function editsBetween(a: Round, b: Round): Edit[] {
  const out: Edit[] = []
  let shift = 0
  a.hits.forEach((h, i) => {
    const old = wordsAt(a, i)
    if (a.done[i] !== b.done[i]) out.push({ from: h.from + shift, to: h.from + shift + old.length, text: wordsAt(b, i) })
    shift += old.length - (h.to - h.from)
  })
  return out
}

/** 照着改一遍。 */
export function applyEdits(text: string, edits: readonly Edit[]): string {
  let out = ''
  let seen = 0
  for (const e of edits) {
    out += text.slice(seen, e.from) + e.text
    seen = e.to
  }
  return out + text.slice(seen)
}
