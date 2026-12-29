// **对调前后两块**(⌃⌥T 括号段、⌥M x t s 句、⌥M x t p 段)。纯函数,没有 DOM;输入框、草稿纸、代码编辑器共用。
//
// 照 Emacs 的 transpose-subr:先往回走一块、再走回来,得到「前一块」;从它的末尾往后走 n 块,得到「后一截」;
// 两截互换,夹在中间的空白和标点原地不动。`n` 是负数就从「前一块」的开头往回走。一块是什么,用的就是光标
// 那一族按括号、按句、按段走的同一份规则。
//
// 两处有意和 Emacs 不一样(scripts/emacs-oracle/exempt.mjs):
//   · 段:开头那段前面没有空行、末尾那段后面没有换行时,Emacs 照搬,结果是两段粘在一起。这里把空行和
//     换行留在原处,只换文字。
//   · 换不成的时候光标不动。Emacs 会停在它找到一半的地方。

import { paragraphEnd, paragraphStart, sentenceEdge, type EditPatch } from './edit-ops'
import { sexpNear, sexpsTo } from './sexp'

export type TransposeAction = 'transpose-sexps' | 'transpose-sentences' | 'transpose-paragraphs'

/** 从一处往一个方向走 `n` 块:走到哪儿(`far`),走过的这一截挨着出发处的那头在哪儿(`near`)。走不了是 null。 */
type Reach = (at: number, n: number) => { near: number; far: number } | null

type Span = [from: number, to: number]

/** `n` = 往后越过几块(负数往前)。没有两块可换给 null。 */
export function transpose(v: string, at: number, cmd: TransposeAction, n: number): EditPatch | null {
  if (!n) return null
  const reach = REACH[cmd](v)
  const one = reach(at, -1)
  const two = one && reach(n > 0 ? one.near : one.far, n)
  if (!two) return null
  let left: Span = [one.far, one.near]
  let right: Span = [two.near, two.far]
  if (n < 0) [left, right] = [[two.far, two.near], left]
  if (left[1] > right[0]) return null
  if (cmd === 'transpose-paragraphs') keepGaps(v, left, right)
  const [a, b] = left
  const [c, d] = right
  const insert = v.slice(c, d) + v.slice(b, c) + v.slice(a, b)
  const caret = n > 0 ? d : a + d - c
  return caret === at && insert === v.slice(a, d) ? null : { from: a, to: d, insert, caret }
}

/** 只有一段带着空行 / 末尾的换行时,那一个不跟着走。 */
function keepGaps(v: string, left: Span, right: Span): void {
  const lead = ([a, b]: Span): number => /^[ \t]*\n/.exec(v.slice(a, b))?.[0].length ?? 0
  const tail = ([a, b]: Span): number => (b > a && v[b - 1] === '\n' ? 1 : 0)
  const [l, r] = [lead(left), lead(right)]
  if (!l !== !r) {
    left[0] += l
    right[0] += r
  }
  const [x, y] = [tail(left), tail(right)]
  left[1] -= x > y ? 1 : 0
  right[1] -= y > x ? 1 : 0
}

/** 走过去再走回来:回来停下的地方就是近的那头。 */
const thereAndBack = (step: (at: number, back: boolean) => number): Reach => (at, n) => {
  const walk = (p: number, back: boolean): number => {
    for (let i = Math.abs(n); i > 0; i--) p = step(p, back)
    return p
  }
  const far = walk(at, n < 0)
  return { near: walk(far, n > 0), far }
}

const REACH: Record<TransposeAction, (v: string) => Reach> = {
  // 括号不能走过去再走回来:停在一个词中间时,回来的地方不是出发的那一块。先定近的那头,再从那儿走。
  'transpose-sexps': (v) => (at, n) => {
    const near = sexpNear(v, at, n < 0)
    const { to, say } = sexpsTo(v, near, 'forward-sexp', n)
    return say && near !== (n < 0 ? 0 : v.length) ? null : { near, far: to }
  },
  'transpose-sentences': (v) => thereAndBack((at, back) => sentenceEdge(v, at, back ? 'backward' : 'forward')),
  'transpose-paragraphs': (v) => thereAndBack((at, back) => (back ? paragraphStart : paragraphEnd)(v, at))
}
