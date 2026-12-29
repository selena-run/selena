// **按句、按段、按行、按空白来的那些编辑命令** —— 只算「改哪一段、改成什么、光标停哪儿」。纯函数,没有 DOM。
//
// 输入框 / 草稿纸(text-edit.ts · point.ts · kill-ring.ts)和代码编辑器(editor/emacs-keys.ts)喂进来的是
// 同一串文字(换行一律 `\n`),所以同一个键在两边不会各走各的。
//
// 照的是真 Emacs 29.3(scripts/emacs-oracle 里逐条跑过)。有意不一样的几处:
//   · 句子:「；」「…」后面不用空格也算一句
//   · 并行、并段:中文挨着中文不加空格(Emacs 的 M-^ 会加)
//   · 配对括号:只数同一种括号,中间夹着别的半边不算数;光标紧跟在右括号后面也算在括号上

/** 一次替换。`null` = 这条命令在此刻没什么可做的。 */
export interface EditPatch {
  from: number
  to: number
  insert: string
  /** 改完之后光标在哪儿(按改完的文字数)。不给 = 替换进去那段的末尾。 */
  caret?: number
}

export const lineStart = (v: string, at: number): number => (at <= 0 ? 0 : v.lastIndexOf('\n', at - 1) + 1)
export const lineEnd = (v: string, at: number): number => {
  const nl = v.indexOf('\n', at)
  return nl < 0 ? v.length : nl
}
const isBlank = (s: string): boolean => !/\S/.test(s)
const blankLine = (v: string, s: number): boolean => isBlank(v.slice(s, lineEnd(v, s)))

/** 光标两侧的空格和制表符从哪儿到哪儿。`blank` 换一种就能连换行一起算。 */
function spacesAround(v: string, at: number, blank = /[ \t]/): [number, number] {
  let [a, b] = [at, at]
  while (a > 0 && blank.test(v[a - 1])) a--
  while (b < v.length && blank.test(v[b])) b++
  return [a, b]
}

export type Cut = readonly [from: number, to: number, insert: string]

/** 几处改动合成一次替换,光标跟着字走。`cuts` 从前往后、互不重叠。 */
export function patchOf(v: string, cuts: readonly Cut[], at: number): EditPatch | null {
  const from = cuts[0]?.[0] ?? 0
  let [insert, pos, caret] = ['', from, at]
  for (const [a, b, text] of cuts) {
    insert += v.slice(pos, a) + text
    if (at >= b) caret += text.length - (b - a)
    else if (at > a) caret -= at - a
    pos = b
  }
  return insert === v.slice(from, pos) ? null : { from, to: pos, insert, caret }
}

// ── 段落 ────────────────────────────────────────────────────────────────────

/** 从 `at` 往后,第一段还没走完的文字在哪儿结束(空行隔开的算一段)。后面没字了给文末。 */
function paragraphTextEnd(v: string, at: number): number {
  let end = -1
  for (let s = lineStart(v, at); ; ) {
    const e = lineEnd(v, s)
    if (isBlank(v.slice(s, e))) {
      if (end >= 0) return end
    } else if (e > at) end = e
    if (e === v.length) return end < 0 ? e : end
    s = e + 1
  }
}

/** 反方向:那一段的第一个字在哪儿。 */
function paragraphTextStart(v: string, at: number): number {
  let start = -1
  for (let e = lineEnd(v, at); ; ) {
    const s = lineStart(v, e)
    const indent = v.slice(s, e).search(/\S/)
    if (indent < 0) {
      if (start >= 0) return start
    } else if (s + indent < at) start = s + indent
    if (s === 0) return Math.max(0, start)
    e = s - 1
  }
}

/** `at` 之后那段文字走完的地方:后面那个空行的行首,或者文末。 */
export function paragraphEnd(v: string, at: number): number {
  let s = lineStart(v, at)
  for (let seen = false; ; ) {
    if (!blankLine(v, s)) seen = true
    else if (seen) return s
    const e = lineEnd(v, s)
    if (e === v.length) return e
    s = e + 1
  }
}

/** 反方向:那一段从哪儿起,前面有空行就带上那一个空行。停在一段的开头(前面只有缩进)时,就退到它自己上面那个空行。 */
export function paragraphStart(v: string, at: number): number {
  const here = lineStart(v, at)
  const top = isBlank(v.slice(here, at)) && !blankLine(v, here) && (!here || blankLine(v, lineStart(v, here - 1)))
  const s = top ? here : lineStart(v, paragraphTextStart(v, at))
  return s > 0 ? lineStart(v, s - 1) : 0
}

/** ⌥H 选哪儿:一整段连同前面那个空行(Emacs 就是这样,剪走再粘不用补)。负数往上选。 */
export function paragraphAt(v: string, at: number, n = 1): { from: number; to: number } {
  const walk = (p: number, step: (v: string, p: number) => number): number => {
    for (let i = Math.abs(n); i > 0; i--) p = step(v, p)
    return p
  }
  if (n < 0) {
    const from = walk(at, paragraphStart)
    return { from, to: walk(from, paragraphEnd) }
  }
  const to = walk(at, paragraphEnd)
  return { from: walk(to, paragraphStart), to }
}

// ── 句子 ────────────────────────────────────────────────────────────────────

/**
 * 一句到哪儿为止。前半:英文句号这类后面要跟空白或行尾(`v1.2` 不断),中间可以夹右引号、右括号;
 * 后半:中文标点后面什么都不用跟。段落的头尾也是句子的头尾,在 {@link sentenceEdge} 里。
 */
const SENTENCE_END = /[.?!…‽][\]"'”’)}»›]*(?=\s|$)|[。．？！；…]+/g

/** ⌥E / ⌥A 该停在哪儿。 */
export function sentenceEdge(v: string, at: number, dir: 'forward' | 'backward'): number {
  if (dir === 'forward') {
    const end = paragraphTextEnd(v, at)
    const hit = v.slice(at, end).matchAll(SENTENCE_END).next().value
    return hit ? at + hit.index + hit[0].length : end
  }
  let to = paragraphTextStart(v, at)
  const text = v.slice(to, at)
  const start = to
  for (const hit of text.matchAll(SENTENCE_END)) {
    const next = hit.index + hit[0].length
    const skip = text.slice(next).search(/\S/)
    if (skip >= 0) to = start + next + skip
  }
  return to
}

// ── 括号 ────────────────────────────────────────────────────────────────────

/** 左右左右排着,所以隔壁那个(`k ^ 1`)就是另一半。 */
export const PAIRS = '()[]{}（）［］｛｝「」『』《》【】〈〉〔〕'
const pairAt = (v: string, i: number): number => (i < 0 || i >= v.length ? -1 : PAIRS.indexOf(v[i]))

/** 光标挨着哪个括号:先看光标上的,再看刚走过的那个右括号。都不是给 -1。 */
export function bracketAt(v: string, at: number): number {
  if (pairAt(v, at) >= 0) return at
  return pairAt(v, at - 1) % 2 === 1 ? at - 1 : -1
}

/** `i` 处的括号和谁配对。没有另一半给 -1。 */
export function matchBracket(v: string, i: number): number {
  const k = pairAt(v, i)
  let depth = 0
  for (let j = i; j >= 0 && j < v.length; j += k % 2 ? -1 : 1) {
    if (v[j] === PAIRS[k]) depth++
    else if (v[j] === PAIRS[k ^ 1] && --depth === 0) return j
  }
  return -1
}

// ── 空白 ────────────────────────────────────────────────────────────────────

/** ⌥\;`before`(⌃U)只删光标前面的。 */
export function deleteHorizontalSpace(v: string, at: number, before = false): EditPatch | null {
  const [from, end] = spacesAround(v, at)
  const to = before ? at : end
  return from === to ? null : { from, to, insert: '' }
}

/** ⌥⎵:并成 `n` 个空格,光标停在后面;负数连换行一起收。已经就是这样给 null。 */
export function justOneSpace(v: string, at: number, n = 1): EditPatch | null {
  const [from, to] = spacesAround(v, at, n < 0 ? /[ \t\n]/ : undefined)
  const insert = ' '.repeat(Math.abs(n))
  return at === to && v.slice(from, to) === insert ? null : { from, to, insert }
}

/**
 * ⌃X ⌃O:一串空行只留一个;就一个空行的删掉;停在有字的行上时,删它后面的空行。
 * 一步步照着 Emacs 的 delete-blank-lines 来,文末那两种情形全靠它的次序。
 */
export function deleteBlankLines(v: string, at: number): EditPatch | null {
  const s = lineStart(v, at)
  const next = Math.min(v.length, lineEnd(v, s) + 1)
  // 从 next 起第一行有字的
  const rest = v.slice(next).search(/\S/)
  const after = rest < 0 ? v.length : lineStart(v, next + rest)
  if (!blankLine(v, s)) return next < after ? patchOf(v, [[next, after, '']], at) : null

  const above = v.slice(0, s).trimEnd().length
  const top = above ? lineEnd(v, above) + 1 : 0
  const below = v[lineEnd(v, s)] === '\n' && blankLine(v, next)
  const lone = top === s && !below
  if (lone) return patchOf(v, [[s, next, '']], s) // 光标落在下一行行首
  // 后面一直空到文末:这一行也不留
  const cuts: Cut[] = below && after === v.length ? [[top, v.length, '']] : [[top, s, ''], [next, after, '']]
  const out = patchOf(v, cuts, s)
  return out && { ...out, caret: top }
}

// ── 行 ──────────────────────────────────────────────────────────────────────

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/

/** 两行并到一起,中间补什么:挨着汉字、贴着括号里侧、哪边没字都不补,别的补一个空格。 */
export function joint(prev: string, next: string): string {
  if (!prev || !next || CJK.test(prev) || CJK.test(next)) return ''
  return '([{'.includes(prev) || ')]}'.includes(next) ? '' : ' '
}

/** 把 `nl` 处的换行(连同两侧空白)收掉,一直收到 `body` —— 下一行的正文从那儿起。 */
function seam(v: string, nl: number, body: number): Cut {
  const left = spacesAround(v, nl)[0]
  const char = (i: number): string => (v[i] === '\n' ? '' : (v[i] ?? ''))
  return [left, body, joint(char(left - 1), char(body))]
}

/**
 * ⌥⇧6:这一行并到上一行。选着几行就把它们并成一行;`below`(⌃U)是把下一行并上来。
 * 光标停在接缝上。
 */
export function joinLines(v: string, from: number, to: number, below: boolean): EditPatch | null {
  const cuts: Cut[] = []
  let nl = below ? lineEnd(v, to) : from < to ? lineEnd(v, from) : lineStart(v, from) - 1
  const last = from < to && !below ? to : nl + 1
  const more = (): boolean => nl >= 0 && nl < last && nl < v.length
  while (more()) {
    const start = nl
    let body: number
    do {
      body = spacesAround(v, nl + 1)[1]
      nl = lineEnd(v, body)
    } while (nl === body && more()) // 夹着的空行一起收
    cuts.push(seam(v, start, body))
  }
  const out = patchOf(v, cuts, from)
  return out && { ...out, caret: out.from }
}

/**
 * ⌃X ⌃T:上一行和这一行对调,光标到下一行开头 —— 连按就把一行一路往下送。停在第一行上时当成在第二行。
 * `n` = 把上一行往下送几行,负数往上送;没有那么多行就不做。
 */
export function transposeLines(v: string, at: number, n = 1): EditPatch | null {
  const s = lineStart(v, at) || (n > 0 ? lineEnd(v, 0) + 1 : 0)
  if (!n || !s || s > v.length) return null
  const from = lineStart(v, s - 1)
  const line = v.slice(from, s - 1)
  if (n < 0) {
    let up = from
    for (let i = n; i < 0; i++) {
      if (!up) return null
      up = lineStart(v, up - 1)
    }
    return { from: up, to: s, insert: `${line}\n${v.slice(up, from)}`, caret: up + line.length + 1 }
  }
  let e = s - 1
  for (let i = 0; i < n; i++) {
    if (e === v.length) return null
    e = lineEnd(v, e + 1)
  }
  return { from, to: Math.min(v.length, e + 1), insert: `${v.slice(s, e)}\n${line}\n` }
}

/** ⌃X ⌃U / ⌥M x u:选区转大写 / 小写,光标还在原来那一头。没选中、没有字要改给 null。 */
export function caseRegion(v: string, from: number, to: number, at: number, upper: boolean): EditPatch | null {
  const was = v.slice(from, to)
  const insert = upper ? was.toUpperCase() : was.toLowerCase()
  if (insert === was) return null
  return { from, to, insert, caret: at === from ? from : from + insert.length }
}

/** ⌥Z:从 `at` 起第 `n` 个 `ch` 的后面,负数是往前第几个、停在它前面。小写的不分大小写(Emacs 的规矩)。没有给 -1。 */
export function zapTarget(v: string, at: number, ch: string, n = 1): number {
  const re = new RegExp(ch.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), ch === ch.toLowerCase() ? 'giu' : 'gu')
  if (n < 0) return [...v.slice(0, at).matchAll(re)].at(n)?.index ?? -1
  re.lastIndex = at
  for (let i = 0; i < n; i++) if (!re.exec(v)) return -1
  return re.lastIndex
}

// ── ⌥Q:硬换行并成一段 ──────────────────────────────────────────────────────

/** 列表项的开头:另起一段,不和上一行并。 */
const ITEM = /^(?:[-*+•]\s|\d{1,9}(?:[.)]\s|[、）])|[（(]\d+[)）]|[一二三四五六七八九十]+、)/
/** 自己占一行的:标题、表格、分隔线、标题底下那条线、一整行的标签。 */
const ALONE = /^(?:#{1,6}\s|\||([-*_])\s*(?:\1\s*){2,}$|=+$|<[/!a-zA-Z][^>]*>$)/
const FENCE = /^(?:```|~~~)/

/**
 * 一段里的换行并掉。没选中 = 光标所在那一段(列表里是那一项),选中了 = 碰到的每一段。
 *
 * 照 Markdown 认段落:列表项、标题、表格行各归各;代码块不动;引用行首的 `>` 只留第一行的;
 * 行尾留了两个空格或反斜杠的,是有意换行,也不并。
 * ⚠️ 隔着空行缩进四格的当代码,不动 —— 认错的代价是一段代码被并成一行。
 */
export function unfill(v: string, from: number, to: number, at: number): EditPatch | null {
  const cuts: Cut[] = []
  /** 正在攒的这一段:从哪儿起、引用几层、攒下几处接缝。 */
  let para: { from: number; depth: number; seams: Cut[] } | null = null
  let fence = false
  const close = (end: number): void => {
    if (para && (from === to ? para.from <= at && at <= end : para.from < to && from <= end)) cuts.push(...para.seams)
    para = null
  }
  for (let s = 0, fresh = true; s <= v.length; ) {
    const e = lineEnd(v, s)
    const line = v.slice(s, e)
    const lead = /^\s*(?:>\s?)*\s*/.exec(line)?.[0] ?? ''
    const depth = lead.split('>').length - 1
    const body = line.slice(lead.length)
    const mark = FENCE.test(body)
    const code: boolean = fresh && /^(?: {4}|\t)/.test(line)
    if (fence || mark || !body || code || ALONE.test(body)) {
      close(s - 1)
      if (mark) fence = !fence
      fresh = !body || code
    } else {
      const open = para as { from: number; depth: number; seams: Cut[] } | null
      if (open && open.depth === depth && !ITEM.test(body) && !/(?: {2}|\\)$/.test(v.slice(Math.max(open.from, s - 3), s - 1))) {
        open.seams.push(seam(v, s - 1, s + lead.length))
      } else {
        close(s - 1)
        para = { from: s, depth, seams: [] }
      }
      fresh = false
    }
    s = e + 1
  }
  close(v.length)
  return patchOf(v, cuts, at)
}
