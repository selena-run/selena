// 按「行」算位置的几条 —— 纯函数,输入框和代码编辑器共用一份。
//
// 这里的行是**逻辑行**(`\n` 隔开的),不是软换行之后看见的那种。

import { lineEnd } from './edit-ops'
import type { Arg } from './prefix-arg'

/** 从 `at` 那一行往下数 `n` 行(负数往上,0 = 本行)的行首。数过头就停在文末 / 文头。 */
export function lineStart(v: string, at: number, n: number): number {
  let p = v.slice(0, at).lastIndexOf('\n') + 1
  for (; n > 0; n--) {
    const nl = v.indexOf('\n', p)
    if (nl < 0) return v.length
    p = nl + 1
  }
  for (; n < 0 && p > 0; n++) p = v.slice(0, p - 1).lastIndexOf('\n') + 1
  return p
}

/** 从行首 `line` 起的第一个字(跳过缩进)。这一行没有缩进时就是行首。 */
export const codeStart = (v: string, line: number): number => line + (/^[^\S\n]*/.exec(v.slice(line))?.[0].length ?? 0)

/**
 * `⌃U n ⌃A`(`end` = `⌃E`):往下第 n 行(负数往上)的第一个字 / 行尾,数过头就停在末行 / 首行。
 * 他 Emacs 里这两个键是 mwim 的,数字就是几行 —— 原版是 n-1 行。
 */
export function countedEdge(v: string, at: number, n: number, end: boolean): number {
  const line = lineStart(v, lineStart(v, at, n), 0)
  return end ? lineEnd(v, line) : codeStart(v, line)
}

/**
 * `⌃U n ⌥<`(`end` = `⌥>`):离文头(文末)十分之 n 的地方,再到下一个行首。
 * 多出来的那一个字照抄 emacs 的 `beginning-of-buffer`。
 */
export function tenthOf(v: string, n: number, end: boolean): number {
  const d = Math.floor((v.length * n) / 10)
  return lineStart(v, Math.min(v.length, Math.max(0, end ? v.length - d : d + 1)), 1)
}

/**
 * `⌥}`(`dir` = 1)/ `⌥{`(-1):从第 `line` 行起走一段,停在哪一行 —— 段后、段前的那行空行。
 * `null` = 走到文末 / 文头了。只有空白的行也算空行。
 */
export function paragraphLine(
  blank: (line: number) => boolean,
  count: number,
  line: number,
  dir: 1 | -1
): number | null {
  const inside = (i: number): boolean => i >= 0 && i < count
  while (inside(line) && blank(line)) line += dir
  while (inside(line) && !blank(line)) line += dir
  return inside(line) ? line : null
}

/**
 * `⌃L` 之后,光标那一行的上沿该离视口上沿多远。
 *
 * 连按是居中 → 顶 → 底;`⌃U n` 放到第 n 行(0 是最上面,负数从底下数);裸 `⌃U` 居中。
 * 不给 `scroll-margin` 留空(emacs 的默认也是 0)。
 */
export function recenterOffset(arg: Arg, streak: number, view: number, line: number): number {
  const row = arg.given && !arg.bare ? arg.n : arg.given ? null : ([null, 0, -1] as const)[streak % 3]
  if (row === null) return (view - line) / 2
  const room = Math.max(0, view - line)
  return Math.min(room, Math.max(0, row < 0 ? view + row * line : row * line))
}

/**
 * `⌥R` 该到眼前的第几行(0 是最上面)。`rows`:这一屏放得下几行,没写满的也按放得下算。
 *
 * 连按是中 → 顶 → 底;给了数字就是第 n 行,负数从底下数。裸 `⌃U` 也是个数字(4)。
 * 数过头停在最上 / 最下那一行 —— Emacs 会一路走到屏幕外面去,那就不是「眼前的第几行」了。
 */
export function windowRow(arg: Arg, streak: number, rows: number): number {
  const n = arg.given ? arg.n : [Math.floor(rows / 2), 0, -1][streak % 3]
  return Math.max(0, Math.min(rows - 1, n < 0 ? n + rows : n))
}

/** ⌃L 按下去一格都没滚。到位了和滚到头了是两回事,可从外面分不出来,那就两样都说。 */
export const NOT_SCROLLED = '没有滚动:已经到位,或者到头了'

/**
 * `⌃K` 剪哪一段。不带参数剪到行尾,后面只剩空白(或者已经在行尾)就连换行一起;`⌃U n ⌃K` 从光标剪到往下第 n 行的
 * 行首(换行一起走),`⌃U 0` 剪回本行行首,负数再往上带几行。
 */
export function killLineSpan(v: string, at: number, arg: Arg): { from: number; to: number } {
  if (arg.given) {
    const edge = lineStart(v, at, arg.n)
    return { from: Math.min(at, edge), to: Math.max(at, edge) }
  }
  const end = lineEnd(v, at)
  return { from: at, to: /^[ \t]*$/.test(v.slice(at, end)) ? Math.min(v.length, end + 1) : end }
}
