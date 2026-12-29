// **「一个词」和「一个字」到底从哪儿到哪儿** —— 整个渲染层只有这一份。纯函数,没有 DOM。
//
// 用它的:⌥F ⌥B(输入框 / 编辑器 / 对话记录)、⌥D ⌥⌫(加上富文本框)、⌥U ⌥L ⌥C ⌥T,以及
// ⌃D ⌃T 的「一个字」、isearch 的整词(⌥S W)。词界一旦有第二份,表现就是「⌥F 走到这儿,⌥D 却剪掉更多一点」——
// 翻任何一个文件都看不出来的那一种。
//
// 照的是真 Emacs 的 forward-word:字母数字(任何文字)是词,标点和下划线断开,**换文字就断**
// (「看git状态」是三个词),而连着的汉字不拆 —— 中文没有空格,拆不出来,Emacs 也不拆。
//
// 有意和它不一样的几处:
//   · 肤色、一家三口这类拼出来的表情算一个字;Emacs 会切开,留下半个
//   · 「日々」「〇」归汉字;全角字母归拉丁字母
//   · 全角冒号、间隔号、`%`、`$` 是标点;Emacs 的文本模式把这四个算成词,停的地方没道理
//   · 撇号只有夹在字母中间才算词(don't);Emacs 文本里连引号也算,代码里一律不算

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
/** 只看这么宽的一小段去认一个字 —— 最长的国旗、家庭表情也就十几二十个码元。 */
const SPAN = 64
/** `v[i]` 和后一个码元一定各是各的字(拉丁字母、常用汉字)—— 不必每一格都去问 Segmenter。 */
const apart = (v: string, i: number): boolean => plain(v.charCodeAt(i)) && plain(v.charCodeAt(i + 1)) && v[i] !== '\r'
const plain = (c: number): boolean => c < 0x300 || (c >= 0x4e00 && c <= 0x9fff)

/** `i` 后面那个字的末尾(到头给 `v.length`)。 */
export function nextGrapheme(v: string, i: number): number {
  if (i + 1 >= v.length) return v.length
  if (apart(v, i)) return i + 1
  for (const s of segmenter.segment(v.slice(i, i + SPAN))) return i + s.segment.length
  return v.length
}

/** `i` 前面那个字的开头(到头给 0)。 */
export function prevGrapheme(v: string, i: number): number {
  if (i <= 1) return 0
  if (apart(v, i - 2)) return i - 1
  const from = Math.max(0, i - SPAN)
  let last = from
  for (const s of segmenter.segment(v.slice(from, i))) last = from + s.index
  return last
}

const LATIN = /\p{Script=Latin}/u
const EMOJI = /\p{Emoji_Presentation}|\uFE0F/u
const WORD = /^[\p{L}\p{M}\p{Nd}\p{Nl}²³¹]/u
/** 认得出「换文字了」的那几种;别的(拉丁字母、数字……)算同一类。 */
const SCRIPTS: readonly (readonly [string, RegExp])[] = [
  ['漢', /^[\p{Script=Han}々〇]/u],
  ['ー', /^[ーｰﾞﾟ]/u],
  ['あ', /^\p{Script=Hiragana}/u],
  ['ア', /^\p{Script=Katakana}/u],
  ['한', /^\p{Script=Hangul}/u],
  ['α', /^\p{Script=Greek}/u],
  ['я', /^\p{Script=Cyrillic}/u]
]
/** 换了文字也不断的几对:「食べる」「コーヒー」是一个词,而「ひら漢字」在汉字前断开。 */
const JOINED = new Set(['漢あ', '漢ア', '漢ー', 'アあ', 'あー', 'アー', 'ーあ', 'ーア'])

/** `v[i, j)` 这个字是哪一类;不是词的一部分给 null。 */
function kindOf(v: string, i: number, j: number): string | null {
  const g = v.slice(i, j)
  if (g < '\x80') {
    if (/^[a-z\d]/i.test(g)) return 'a'
    return g === "'" && LATIN.test(v[i - 1] ?? '') && LATIN.test(v[j] ?? '') ? 'a' : null
  }
  if (EMOJI.test(g)) return '😀'
  if (!WORD.test(g)) return null
  return SCRIPTS.find(([, re]) => re.test(g))?.[0] ?? 'a'
}

/**
 * 从 `from` 往 `dir` 走一个词:跳过不是词的,再走到这个词的那一头。换行也只是「不是词的」。
 * 那个方向没有词了就走到头。
 */
export function wordEdge(v: string, from: number, dir: 'forward' | 'backward'): number {
  const fwd = dir === 'forward'
  const end = fwd ? v.length : 0
  let i = from
  let prev: string | null = null
  while (i !== end) {
    const j = fwd ? nextGrapheme(v, i) : prevGrapheme(v, i)
    const k = fwd ? kindOf(v, i, j) : kindOf(v, j, i)
    if (prev && (!k || (k !== prev && !JOINED.has(fwd ? prev + k : k + prev)))) break
    prev = k
    i = j
  }
  return i
}

const body = (re: RegExp): string => re.source.replace('^', '')

/** `k` 这类字和哪些字挨着时还在同一个词里(写成正则)。 */
function sameWord(k: string, side: 'before' | 'after'): string {
  if (k === '😀') return EMOJI.source
  const joined = SCRIPTS.filter(([n]) => n === k || JOINED.has(side === 'before' ? n + k : k + n)).map(([, re]) => body(re))
  if (k !== 'a') return joined.join('|')
  const other = SCRIPTS.map(([, re]) => body(re)).join('|')
  return `(?!${other})${body(WORD)}|(?<=${LATIN.source})'(?=${LATIN.source})`
}

/**
 * 「整词」搜 `q` 的正则(要带 `u`),照 Emacs 的 `word-search-regexp`:两头得是词界,词与词之间隔着什么都行
 * (`foo bar` 找得到 `foo, bar` 和断在行尾的那处)。`open` = 最后那个词还没打完,尾巴先不要求是词界。
 */
export function wordSearch(q: string, open: boolean): string {
  const gap = `[^${body(WORD).slice(1)}+`
  let out = ''
  let first: string | null = null
  let last: string | null = null
  for (let i = 0, j: number; i < q.length; i = j) {
    j = nextGrapheme(q, i)
    const k = kindOf(q, i, j)
    if (i === 0) first = k
    if (k) out += q.slice(i, j)
    else if (i === 0 || last) out += gap
    last = k
  }
  const head = first ? `(?<!${sameWord(first, 'before')})` : ''
  return head + out + (last && !open ? `(?!${sameWord(last, 'after')})` : '')
}
