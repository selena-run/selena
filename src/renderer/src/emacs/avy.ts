// ─────────────────────────────────────────────────────────────────────────────
// 「打两个字符跳过去」的匹配规则 —— emacs 的 avy / ace-pinyin 那一套,正文和界面元素都用它。
// ─────────────────────────────────────────────────────────────────────────────
//
// ## 它跟 shared/pinyin.ts 是**两件事**,别合并
//
// 两边都碰拼音,但语义相反,合起来必然有一边是错的:
//
// |            | shared/pinyin.ts(筛选)          | 本文件(跳转)                    |
// |------------|--------------------------------|--------------------------------|
// | 干什么     | 把长列表**筛短**                | **定位**到屏幕上某个东西        |
// | 输入       | 任意长度的缩写 / 全拼           | **恰好两个字符**                |
// | 汉字怎么算 | 声母整体(`zh`)、也认全拼        | **每字压成单个首字母**(`z`)     |
// | 「周报」   | `zhb` / `zhoubao`(跨字取缩写)   | `zb`(相邻两字的首字母)          |
// | pinyin-pro | `precision: 'start'`            | `pattern: 'first'`              |
//
// 用户 2026-08-13 纠正过一次:`ace-pinyin` 是 avy 的中文扩展,干的是跳转不是筛选 ——
// 「周报」在它那儿就是 `zb`。这张表是那次纠正的落点,改任何一边之前先读它。
//
// ## 匹配的是「相邻两个字符」,不是「词的首字母缩写」
//
// 照 `avy-goto-char-2` 的原义:把文本摊成逐字符的首字母序列,再在里头找**连续**的那两个。
// 所以「写周报」(x z b)能被 `zb` 命中,而「周会纪要」(z h j y)不能 —— 它得打 `zh`。
// 这不是退化,是 avy 好用的原因:你看着屏幕上那两个字,直接打它们的首字母,不用在脑子里
// 先把词拆成缩写。

import { pinyin } from 'pinyin-pro'

/**
 * 候选标签用的键 —— home row,和 emacs 里 `avy-keys` 的默认值同一串。
 *
 * 刻意**不用数字**:数字位被三条标签条的 ⌘1-9 占着(见 store.ts 的 TAB_NUM_FAMILIES),
 * 而跳转浮层开着的时候用户手已经在 home row 上了。
 */
export const AVY_LABEL_KEYS = 'asdfghjkl'

/**
 * 按钮、列表行这类**整块跳**的目标最多看前多少个字符。
 *
 * 焦点只能落在那一块上,指不到里头的哪个字 —— 一行三千字的东西命中 `zb` 只能告诉你"这里头有"。
 * 正文(指得到字的那些)不受这条限制,见 `avySpots`。
 */
export const AVY_TEXT_CAP = 120

/** 能打的:字母、数字、标点。空格不收 —— 屏幕上看不出它有没有打进去。 */
const AVY_KEY_RE = /^[!-@[-~]$/

/** 连着的一串汉字。一串一起查词典,多音字才判得准(「重庆」是 cq)。 */
const HAN_RUN = /[一-鿿]+/g

/**
 * 中文标点按同一颗键的英文标点打(ace-pinyin 用的就是这张表)。左边是键,右边是它管的那几个。
 * 有半角长相的全角标点写成 \uFFxx:字面写出来分不清,写错了也看不见。
 */
const PUNCT: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries({
    '.': '。',
    ',': '\uff0c',
    '?': '\uff1f',
    ':': '\uff1a',
    '!': '\uff01',
    ';': '\uff1b',
    '\\': '、',
    '(': '\uff08',
    ')': '\uff09',
    '<': '《',
    '>': '》',
    '~': '\uff5e',
    '*': '×',
    $: '\u00a5\uffe5',
    "'": '‘’「」',
    '"': '“”『』'
  }).flatMap(([key, marks]) => [...marks].map((c) => [c, key]))
)
const PUNCT_RE = new RegExp(`[${Object.keys(PUNCT).join('')}]`, 'g')

/** 这个键能不能当跳转输入的一位。 */
export function isAvyKey(ch: string): boolean {
  return AVY_KEY_RE.test(ch)
}

/**
 * 文本 → 首字母序列:汉字取拼音首字母,中文标点换成英文的,其余取小写自身。
 *
 * **和原文逐个 UTF-16 单元对齐** —— 正文里命中的下标要拿去量屏幕位置、放光标,错一格就跳歪了。
 * 所以只换得了一换一的:汉字按串查词典(一字一项),小写只管 ASCII(`İ` 小写之后变长)。
 */
export function avyInitials(text: string): string {
  return text
    .replace(/[A-Z]+/g, (s) => s.toLowerCase())
    .replace(PUNCT_RE, (c) => PUNCT[c] ?? c)
    .replace(HAN_RUN, (run) =>
      // 词典里没有的字原样还回来。
      pinyin(run, { pattern: 'first', toneType: 'none', type: 'array' })
        .map((p, i) => (p.length === 1 ? p : run[i]))
        .join('')
    )
}

/** `typed`(一个或两个字符)在这段正文里的每一处。两个字符要**相邻**。 */
export function avySpots(text: string, typed: string): number[] {
  const out: number[] = []
  if (!typed) return out
  const initials = avyInitials(text)
  const want = typed.toLowerCase()
  // 逐格往后找,不跳过整个命中:「哈哈哈」里打 hh 有两处。
  for (let i = initials.indexOf(want); i >= 0; i = initials.indexOf(want, i + 1)) out.push(i)
  return out
}

/** 整块跳的目标:`text` 里有没有**相邻**的两个字符,首字母恰好是 `pair`? */
export function avyMatches(text: string, pair: string): boolean {
  if (pair.length !== 2) return false
  return avyInitials(text.slice(0, AVY_TEXT_CAP)).includes(pair.toLowerCase())
}

/** 打第一个字符时用:还有没有以它开头的候选。用来当场告诉用户"打下去还有没有戏"。 */
export function avyMatchesPrefix(text: string, first: string): boolean {
  if (first.length !== 1) return false
  return avyInitials(text.slice(0, AVY_TEXT_CAP)).includes(first.toLowerCase())
}

/**
 * 一次最多编多少个号。
 *
 * 正文里两个字母撞出上百处不稀奇,再多标签就把字盖满了,也开始要人按三记键。编不上的报条数,
 * 让人换两个字符 —— 画不完又不说,人会以为那几处不匹配。
 */
export const AVY_MAX_HITS = 300

/**
 * `n` 个候选分给 `k` 个键,每个键底下管几个。照 avy 的 `avy-subdiv`:前面的键管得少(标签短),
 * 后面的管得多,差出来的那点给中间一个。
 */
function subdivide(n: number, k: number): number[] {
  let small = 1
  while (small * k * k <= n) small *= k
  const big = small * k
  const wide = Math.floor((n - big) / (big - small))
  const narrow = k - wide - 1
  return [...Array<number>(narrow).fill(small), n - narrow * small - wide * big, ...Array<number>(wide).fill(big)]
}

/**
 * 给 `count` 个候选发标签。照 avy 原版的那棵树:**排在前面的拿短标签**,10 个候选里 8 个只要
 * 按一记。没有一个标签是另一个的前缀,所以标签打完就跳,不用等「后面还有没有」。
 *
 * 长短不一是有意的:正文命中排在前面(见 avy-jump.tsx),十有八九要去的就是它们。
 */
export function assignAvyLabels(count: number, keys: string = AVY_LABEL_KEYS): { labels: string[]; hidden: number } {
  const n = Math.max(0, Math.floor(count))
  const k = keys.length
  if (n === 0 || k < 2) return { labels: [], hidden: n }
  const take = Math.min(n, AVY_MAX_HITS)
  const grow = (size: number, head: string): string[] =>
    size <= k
      ? [...keys.slice(0, size)].map((c) => head + c)
      : subdivide(size, k).flatMap((m, i) => (m === 1 ? [head + keys[i]] : grow(m, head + keys[i])))
  return { labels: grow(take, ''), hidden: n - take }
}
