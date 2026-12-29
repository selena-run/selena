// **把几行往上往下挪、把一个词往左往右挪**(⌥M x . 那一组,drag-stuff 包)。纯函数。
//
// 没选中挪光标这一行,选中了挪整块(半行也算整行;停在下一行行首的,那一行也算 —— 包就是这样)。
// 挪不了那么远就整个不动。光标、选区跟着走。

import type { Cut } from './edit-ops'
import { headOf, isPicked, tailOf, type Sel, type TextResult } from './text-op'
import { nextGrapheme, prevGrapheme } from './word'

/** 每个选区占的几行(从 0 数),挨着的、重叠的并成一块。 */
function blocksOf(count: number, lineOf: (at: number) => number, sels: readonly Sel[]): [number, number][] {
  const out: [number, number][] = []
  for (const [a, b] of sels.map((s): [number, number] => [lineOf(headOf(s)), lineOf(tailOf(s))]).sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1)
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], Math.min(b, count - 1))
    else out.push([a, Math.min(b, count - 1)])
  }
  return out
}

/** 选区所在的行往下(负 = 往上)挪 `n` 行。 */
export function dragLines(v: string, sels: readonly Sel[], n: number): TextResult {
  const stay = (say: string): TextResult => ({ cuts: [], sels, keep: true, say })
  const lines = v.split('\n')
  const starts: number[] = []
  let base = 0
  for (const l of lines) {
    starts.push(base)
    base += l.length + 1
  }
  // 文末的换行后面那个空行不是一行,换不过去。
  const count = lines.length - (lines.length > 1 && lines.at(-1) === '' ? 1 : 0)
  const lineOf = (at: number): number => {
    let i = starts.length - 1
    while (starts[i] > at) i--
    return i
  }
  if (sels.some((s) => lineOf(headOf(s)) >= count)) return stay('光标在文末的空行上,没有行可以挪')
  const blocks = blocksOf(count, lineOf, sels)
  if (n === 0) return stay('参数是 0,什么都没动')
  const [top, bottom] = [blocks[0][0], blocks.at(-1)![1]]
  if (n > 0 ? bottom >= count - 1 : top === 0) return stay(n > 0 ? '下面没有行了,挪不动' : '上面没有行了,挪不动')
  if (n > 0 ? bottom + n > count - 1 : top + n < 0) {
    return stay(n > 0 ? `下面只有 ${count - 1 - bottom} 行,挪不了 ${n} 行` : `上面只有 ${top} 行,挪不了 ${-n} 行`)
  }
  const order = lines.map((_, i) => i)
  for (let k = Math.abs(n); k > 0; k--) {
    for (const block of n > 0 ? [...blocks].reverse() : blocks) {
      const [a, b] = block
      if (n > 0) order.splice(a, 0, ...order.splice(b + 1, 1))
      else order.splice(b, 0, ...order.splice(a - 1, 1))
      block[0] += Math.sign(n)
      block[1] += Math.sign(n)
    }
  }
  const now: number[] = []
  base = 0
  for (const i of order) {
    now[i] = base
    base += lines[i].length + 1
  }
  const from = order.findIndex((i, k) => i !== k)
  const to = order.findLastIndex((i, k) => i !== k)
  const insert = order.slice(from, to + 1).map((i) => lines[i]).join('\n')
  const cut: Cut = [starts[from], starts[to] + lines[to].length, insert]
  const move = (at: number): number => at - starts[lineOf(at)] + now[lineOf(at)]
  return { cuts: v.slice(cut[0], cut[1]) === insert ? [] : [cut], sels: sels.map((s) => ({ at: move(s.at), mark: move(s.mark) })), keep: true, say: '' }
}

/** 选中的那几个字往右(负 = 往左)挪 `n` 个字。换行也算一个字。 */
export function dragChars(v: string, s: Sel, n: number): { cuts: Cut[]; sel: Sel } | string {
  const [from, to] = [headOf(s), tailOf(s)]
  let far = n > 0 ? to : from
  for (let k = Math.abs(n); k > 0; k--) {
    const next = n > 0 ? nextGrapheme(v, far) : prevGrapheme(v, far)
    if (next === far) return `${n > 0 ? '后面' : '前面'}没有字了,挪不动`
    far = next
  }
  const text = v.slice(from, to)
  const cut: Cut = n > 0 ? [from, far, v.slice(to, far) + text] : [far, to, text + v.slice(far, from)]
  const by = n > 0 ? far - to : far - from
  return isPicked(s) ? { cuts: [cut], sel: { at: s.at + by, mark: s.mark + by } } : '没有选中文字'
}
