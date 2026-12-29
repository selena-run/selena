// **mark 与它的历史(mark-ring)** —— 纯函数,没有 DOM。
//
// 一处正文(一个输入框、一段对话、编辑器里的一份文件)各有一份:此刻的 mark、它激活着没有、
// 以前设过的那些。位置是什么由调用方定:输入框和编辑器存字符偏移,对话存 `{row, offset}`。
//
// 「激活」和「有 mark」是两件事:打字、复制、点鼠标只是失活 —— 高亮没了,位置还记着,
// `⌃X ⌃X` 回得去。

import type { Arg } from './prefix-arg'

/** 环里留几条(不算 mark 自己)。照 emacs 的 `mark-ring-max`。 */
export const MARK_RING_MAX = 16

export interface Marks<P> {
  readonly mark: P | null
  /** 激活着 = 接下来的移动都在拉选区。 */
  readonly active: boolean
  /** 以前的 mark,最近的在最前面。 */
  readonly ring: readonly P[]
}

export function noMarks<P>(): Marks<P> {
  return { mark: null, active: false, ring: [] }
}

/** 在 `at` 设一个新 mark,原来那个进环。 */
export function pushMark<P>(m: Marks<P>, at: P, active = false): Marks<P> {
  const ring = m.mark === null ? m.ring : [m.mark, ...m.ring].slice(0, MARK_RING_MAX)
  return { mark: at, active, ring }
}

/**
 * `⌃U ⌃⎵` 跳到 mark 之后,环往前转一格:下一记去更早的那个,转完一圈回到这儿。
 * 跳去哪儿 = 转之前的 `mark`。
 */
export function rotateMarks<P>(m: Marks<P>): Marks<P> {
  if (m.mark === null || m.ring.length === 0) return { ...m, active: false }
  return { mark: m.ring[0], active: false, ring: [...m.ring.slice(1), m.mark] }
}

/** 按过一次之后:新的状态、光标该跳到哪儿(`null` = 不动)、底栏要说的话。 */
export interface MarkStep<P> {
  marks: Marks<P>
  jump: P | null
  say: string
}

export const NO_MARK = '这里还没设过标记'

/** 这个参数让 `⌃⎵` 跳回上一个标记,不是设一个新的。 */
export const popsMark = (arg: Arg): boolean => arg.given && !(arg.bare && arg.n > 4)

/**
 * `⌃⎵`。`at` = 光标,`again` = 紧挨着的上一记也是它。
 *
 * 四种结果照原版:平时是在这儿设一个、开始选;原地再按一次,标记留着、不选了(再按又接着选);
 * 带参数是跳回上一个标记;`⌃U ⌃U ⌃⎵` 又是老老实实设一个。
 */
export function pressSetMark<P>(m: Marks<P>, at: P, arg: Arg, again: boolean): MarkStep<P> {
  const here = JSON.stringify(m.mark) === JSON.stringify(at)
  if (popsMark(arg)) {
    if (m.mark === null) return { marks: m, jump: null, say: NO_MARK }
    return { marks: rotateMarks(m), jump: m.mark, say: here ? '已经在这个标记上了' : '' }
  }
  if (!arg.given && again && m.mark !== null) {
    return { marks: { ...m, active: !m.active }, jump: null, say: m.active ? '标记留在这儿,不选了' : '' }
  }
  // 标记本来就在这儿的话历史里不添一条一样的,不然 ⌃U ⌃⎵ 要多按一下才走得动
  return { marks: here ? { ...m, active: true } : pushMark(m, at, true), jump: null, say: '' }
}

/** `⌃X ⌃X`:光标和标记对调,接着选。带参数时只对调、不选。 */
export function swapMark<P>(m: Marks<P>, at: P, arg: Arg): MarkStep<P> {
  if (m.mark === null) return { marks: m, jump: null, say: NO_MARK }
  return { marks: { ...m, mark: at, active: !arg.given }, jump: m.mark, say: '' }
}

/** 每个位置都过一遍 `f` —— 正文改了之后平移用。 */
export function moveMarks<P>(m: Marks<P>, f: (p: P) => P): Marks<P> {
  return { ...m, mark: m.mark === null ? null : f(m.mark), ring: m.ring.map(f) }
}

/** 剪掉一段,有标记在那段里头:剪之前(`before` 那一版)、剪之后(`after` 那一版)各在哪儿。 */
export interface Squeeze<V> {
  before: V
  after: V
  was: Marks<number>
  now: Marks<number>
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * 从 `at` 那一版撤了一步,撤掉的是哪一刀;`done` 认得出一路退到了头。`cuts` 近的在前。
 *
 * 连着按的几记 ⌫ 是一步撤,首尾接得上的合成一刀;中间又设过标记的不合,那是新位置,别拽回老地方。
 */
export function undoneCut<C extends Squeeze<unknown>>(
  cuts: readonly C[],
  at: C['before'],
  done: (cut: C) => boolean
): Pick<C, 'was' | 'now'> | null {
  // 同一份字可能改到过两回(剪掉、打一个字、又退掉),近的那条走不到头就换下一条起头。
  for (const [i, first] of cuts.entries()) {
    if (first.after !== at) continue
    let last = first
    if (done(first)) return first
    for (const cut of cuts.slice(i + 1)) {
      if (cut.after !== last.before) continue
      if (!same([cut.now.mark, cut.now.ring], [last.was.mark, last.was.ring])) break
      if (done(cut)) return { was: cut.was, now: first.now }
      last = cut
    }
  }
  return null
}

/**
 * 那一刀撤回来了:被挤到开头、这会儿还停在那儿的标记,放回剪之前的地方(emacs 的撤销也这么放)——
 * 不然倒着选的一段剪掉再撤,`⌃X ⌃X` 选不回来。剪完又设到别处的照常按 `shift` 挪;那时新进环的排在前面,
 * 剪的时候就在环里的从后往前对。
 */
export function unsqueeze(
  m: Marks<number>,
  { was, now }: Pick<Squeeze<unknown>, 'was' | 'now'>,
  shift: (p: number) => number
): Marks<number> {
  const moved = moveMarks(m, shift)
  const added = Math.max(0, m.ring.length - now.ring.length)
  return {
    ...m,
    mark: m.mark === now.mark ? was.mark : moved.mark,
    ring: same(m.ring.slice(added), now.ring) ? [...moved.ring.slice(0, added), ...was.ring] : moved.ring
  }
}

/**
 * 这一次改动要不要记下来等着撤:有标记被挤到了开头,光平移就回不去。纯删字的一律记 —— 连着按的几记
 * ⌦ 是一步撤,前几记只让标记往前挪,漏了它们就接不到头。
 */
export function squeezes(m: Marks<number>, { from, to, size }: Splice): boolean {
  const marks = [m.mark, ...m.ring].filter((p) => p !== null)
  return marks.length > 0 && to - from !== size && (!size || marks.some((p) => p > from && p <= to))
}

/** 一次改动:`[from, to)` 换成了 `size` 个字。 */
export interface Splice {
  from: number
  to: number
  size: number
}

/**
 * 正文改过一次之后,原来在 `p` 的位置现在在哪儿。改动在它后面就不动,在它前面就跟着挪,
 * 把它包进去(贴着尾巴也算)就停在改动的开头;换上一样长的一段(改大小写)算没动过。
 * ⚠️ 恰好在它那儿插字时它**留在字的前面**(emacs 的 marker 也是)。换掉一段 = 先删再插,所以同理。
 */
export function shiftPos(p: number, { from, to, size }: Splice): number {
  if (p <= from || to - from === size) return p
  return p > to ? p + size - (to - from) : from
}

/**
 * 逐个替换一趟换了几处:`spots` 按**换之前**的位置从前往后。`back` = 倒着走(撤销)。
 *
 * 和 {@link shiftPos} 差在它是「换」、不是先删再插(emacs 的 `replace-match`):贴着尾巴的跟到新字后面,
 * 夹在里头的停在开头 —— 换上一样长的也是。
 */
export function shiftSpots(p: number, spots: readonly Splice[], back = false): number {
  let d = 0
  for (const s of spots) {
    const grow = s.size - (s.to - s.from)
    const [from, to] = back ? [s.from + d, s.from + d + s.size] : [s.from, s.to]
    // 撤销时补回来的字插在标记后面。
    if (p < to || (back && p === to && !s.size)) return Math.min(p, from) + (back ? -d : d)
    d += grow
  }
  return p + (back ? -d : d)
}

/**
 * 只知道改之前和改之后的样子时,推出改的是哪一段。`caret` = 改完光标停在哪儿:连着一样的字
 * 里插一个、删一个,光看文字分不出是哪一个,而光标就停在改动的末尾。
 */
export function spliceOf(old: string, now: string, caret: number): Splice {
  const max = Math.min(old.length, now.length)
  let tail = 0
  while (tail < Math.min(max, now.length - caret) && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++
  let from = 0
  while (from < max - tail && old[from] === now[from]) from++
  return { from, to: old.length - tail, size: now.length - tail - from }
}
