// **一行里第几个字落在第几列** —— 等宽字体里汉字占两格,制表符跳到下一个制表位,叠在前一个字上的音标不占。
// 纯函数。对齐、挪缩进、按列排序都照它数,不然一夹中文就歪。

import { isWide } from '../../../shared/run-labels'

/** 不占格的:叠加符号、连字符号、变体选择。 */
const NO_WIDTH = /^(?:\p{M}|[\u200b-\u200d]|[\ufe00-\ufe0f])$/u
const EMOJI = /^\p{Emoji_Presentation}$/u

const widthOf = (ch: string, col: number, tab: number): number => {
  if (ch === '\t') return tab - (col % tab)
  if (ch < '\u0300') return 1
  return NO_WIDTH.test(ch) ? 0 : isWide(ch.codePointAt(0) ?? 0) || EMOJI.test(ch) ? 2 : 1
}

/** `line` 的第 `i` 个字之前有几列。 */
export function columnOf(line: string, i: number, tab: number): number {
  let col = 0
  for (const ch of line.slice(0, i)) col += widthOf(ch, col, tab)
  return col
}

/** 第 `want` 列是 `line` 的第几个字。落在宽字或制表符中间的算到它后面;行不够长就是行尾。 */
export function indexAt(line: string, want: number, tab: number): number {
  let [i, col] = [0, 0]
  for (const ch of line) {
    if (col >= want) break
    col += widthOf(ch, col, tab)
    i += ch.length
  }
  return i
}
