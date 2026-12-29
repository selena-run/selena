// **打乱几行、打乱几个词,和按列排的那两条**(⌥M x l 和 ⌥M x w 里的)。纯函数。

import { columnOf, indexAt } from './columns'
import { lineEnd, lineStart, type Cut } from './edit-ops'
import { rowsAt } from './line-ops'
import { headOf, isPicked, tailOf, type One, type Sel } from './text-op'
import { wordEdge } from './word'

/** 洗牌。只要有不一样的两件,洗出来就和原来不一样:洗了个原样的话,看着像没按到。 */
function shuffled(items: readonly string[], random: () => number): string[] {
  const out = [...items]
  if (new Set(items).size < 2) return out
  do {
    for (let i = out.length - 1; i > 0; i--) {
      const k = Math.floor(random() * (i + 1))
      ;[out[i], out[k]] = [out[k], out[i]]
    }
  } while (out.every((x, i) => x === items[i]))
  return out
}

/** 随机打乱几行。光标停在这几行的末尾,Emacs 就停在那儿。 */
export function randomizeLines(v: string, s: Sel, random: () => number = Math.random): One | string {
  const [a, b] = rowsAt(v, headOf(s), tailOf(s))
  const lines = v.slice(a, b).split('\n')
  if (new Set(lines).size < 2) return lines.length < 2 ? '只有一行,没什么可打乱的' : `这 ${lines.length} 行都一样,打乱了也看不出来`
  return { cuts: [[a, b, shuffled(lines, random).join('\n')]], sel: { at: b, mark: b }, say: `${lines.length} 行打乱了` }
}

/** 随机打乱选中的几个词,标点和空白原地不动。 */
export function randomizeWords(v: string, s: Sel, random: () => number = Math.random): One | string {
  if (!isPicked(s)) return '没有选中文字'
  const text = v.slice(headOf(s), tailOf(s))
  const spots: [number, number][] = []
  for (let i = 0; i < text.length; ) {
    const e = wordEdge(text, i, 'forward')
    const b = wordEdge(text, e, 'backward')
    if (b < i || e <= b) break
    // 走到头了,而末尾没有词。
    if (e === text.length && wordEdge(text, b, 'forward') !== e) break
    spots.push([b, e])
    i = e
  }
  const words = spots.map(([a, b]) => text.slice(a, b))
  if (new Set(words).size < 2) return words.length < 2 ? '选中的文字里不到两个词,没什么可打乱的' : '选中的词都一样,打乱了也看不出来'
  const base = headOf(s)
  const cuts = shuffled(words, random).map((w, i): Cut => [base + spots[i][0], base + spots[i][1], w])
  return { cuts, sel: { at: tailOf(s), mark: tailOf(s) } }
}

/**
 * 按列排:选区两头各在第几列,就拿那几列里的字比,换的是整行。那几列一样的,再比整行。
 *
 * Emacs 这条只在矩形选择里能用。这里没有矩形选择,而选区两头本来就说得清是哪几列。光标停在头一行行首,
 * 和 Emacs 一样。
 */
export function sortByColumn(v: string, s: Sel, tab: number, reverse: boolean): One | string {
  if (!isPicked(s)) return '没有选中文字:从要比的那几列的左上角选到右下角'
  const colOf = (at: number): number => columnOf(v.slice(lineStart(v, at), at), at - lineStart(v, at), tab)
  const [a, b] = [lineStart(v, headOf(s)), lineEnd(v, tailOf(s))]
  const [left, right] = [colOf(s.at), colOf(s.mark)].sort((x, y) => x - y)
  const lines = v.slice(a, b).split('\n')
  if (lines.length < 2) return '只选中了一行,按列排要选两行以上'
  if (left === right) return '选区两头在同一列,看不出按哪几列排 —— 从左上角选到右下角'
  const key = (l: string): string => l.slice(indexAt(l, left, tab), indexAt(l, right, tab))
  const less = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0)
  const done = [...lines].sort((x, y) => (less(key(x), key(y)) || less(x, y)) * (reverse ? -1 : 1))
  const insert = done.join('\n')
  const n = `${lines.length} 行按第 ${left + 1} 到 ${right} 列`
  if (insert === v.slice(a, b)) return `${n}本来就是排好的`
  return { cuts: [[a, b, insert]], sel: { at: a, mark: a }, say: `${n}排好了${reverse ? '(反序)' : ''}` }
}
