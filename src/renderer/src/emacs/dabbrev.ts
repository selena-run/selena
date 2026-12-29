// **⌥/ 按前文补全** 的算法(emacs 的 `dabbrev-expand`)。纯函数,没有 DOM;一轮怎么走、字怎么写回去在
// ../dabbrev.ts。
//
// 词和 ⌥F 走的不是同一种:下划线、连字符也算在里头,`foo-bar_baz` 是一个 —— emacs 的 dabbrev 也这样,
// 要补的多半是标识符和文件名。汉字和别的文字是两种词,连着写也分开;一串汉字不拆,所以句子中间的半截
// 中文补不出来(「先把排期」对不上「排期看板」),emacs 同样对不上。

const HAN = '\\p{Script=Han}'
const OTHER = `(?!${HAN})[\\p{L}\\p{M}\\p{N}_-]`

const TAIL = new RegExp(`(?:${HAN})+$|(?:${OTHER})+$`, 'u')
const STARTS_HAN = new RegExp(`^${HAN}`, 'u')
const REAL = /[\p{L}\p{N}]/u

/** 半个词最长认到这儿;再长的(一行 base64)不是在写词。 */
const STEM_MAX = 200

/** `at` 前面那半个词。没有给空串。 */
export function stemBefore(text: string, at: number): string {
  const stem = TAIL.exec(text.slice(Math.max(0, at - STEM_MAX), at))?.[0] ?? ''
  return REAL.test(stem) ? stem : ''
}

/** `text` 里以 `stem` 开头、又比它长的词,按出现的先后。对的时候不分大小写,给的是原样。 */
export function wordsLike(text: string, stem: string): { at: number; word: string }[] {
  const ch = STARTS_HAN.test(stem) ? HAN : OTHER
  const head = stem.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
  return [...text.matchAll(new RegExp(`(?<!${ch})${head}(?:${ch})+`, 'giu'))].map((m) => ({ at: m.index, word: m[0] }))
}

/** 手上这份正文里的候选:光标前面由近及远,再是光标后面由近及远。光标挨着的这个词自己不算。 */
export function wordsAround(text: string, at: number, stem: string): string[] {
  const all = wordsLike(text, stem)
  const before = all.filter((w) => w.at < at - stem.length).reverse()
  return [...before, ...all.filter((w) => w.at >= at)].map((w) => w.word)
}

/** 名字以 `stem` 开头的文件,给的是带扩展名的整个名字。 */
export function filesLike(paths: readonly string[], stem: string): string[] {
  const low = stem.toLowerCase()
  return paths
    .map((p) => p.slice(p.lastIndexOf('/') + 1))
    .filter((name) => name.length > stem.length && name.toLowerCase().startsWith(low))
}
