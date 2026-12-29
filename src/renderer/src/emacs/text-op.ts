// **⌥M x 那一组改字命令共用的形状**:怎么把「一个选区算出来的改法」合成「好几个选区一起改」。纯函数。
//
// 输入框永远只有一个选区;代码编辑器可能有好几个。两边都把 `Sel[]` 喂进来、照 `TextResult` 写回去,
// 于是同一条命令在两处不会各走各的。

import type { Cut } from './edit-ops'

/** 一个选区:光标在 `at`,另一头在 `mark`。没选中时两个一样。 */
export interface Sel {
  at: number
  mark: number
}

/** 这份正文的几样外情。 */
export interface TextEnv {
  /** 制表符显示成几格。 */
  tab: number
  /** 「按制表位」一次几格。 */
  stop: number
  /** 缩进用制表符(Go、Makefile 那种)。 */
  tabs: boolean
  /** 代码是哪种语言(Monaco 的叫法)。不是代码的地方是空串。 */
  lang: string
}

export interface TextResult {
  /** 改哪几段,按原文数,从前往后、互不重叠。空的 = 什么都不用改。 */
  cuts: readonly Cut[]
  /** 改完之后每个选区在哪儿(按改完的文字数)。 */
  sels: readonly Sel[]
  /** 改完选中的那段还亮着,好接着来下一次。 */
  keep: boolean
  /** 底栏说的那一句;空串 = 画面上看得见,不用说。 */
  say: string
}

/** 一个选区自己的改法。 */
export interface One {
  cuts: readonly Cut[]
  sel: Sel
  say?: string
}

export const headOf = (s: Sel): number => Math.min(s.at, s.mark)
export const tailOf = (s: Sel): number => Math.max(s.at, s.mark)
export const isPicked = (s: Sel): boolean => s.at !== s.mark

/** 什么都没改,只说一句。 */
export const nothing = (sels: readonly Sel[], say: string): TextResult => ({ cuts: [], sels, keep: true, say })

/** 改完之后,原来的 `at` 跟着字走到哪儿。正好在插进去的字前面的留在前面(Emacs 的 save-excursion)。 */
export function follow(cuts: readonly Cut[], at: number): number {
  let to = at
  for (const [a, b, text] of cuts) {
    if (at > b || (at === b && b > a)) to += text.length - (b - a)
    else if (at > a) to -= at - a
  }
  return to
}

/** 真的要改的那几段:删掉的和写上的一样就不算。 */
export const realCuts = (v: string, cuts: readonly Cut[]): Cut[] => cuts.filter(([a, b, text]) => v.slice(a, b) !== text)

/** 改完之后,新写上去的那几段从哪儿到哪儿。 */
export function written(cuts: readonly Cut[]): [from: number, to: number][] {
  let by = 0
  return cuts.map(([a, b, text]) => {
    const from = a + by
    by += text.length - (b - a)
    return [from, from + text.length]
  })
}

/**
 * 每个选区各算各的,合成一次改完。改到同一处去的(两个光标在同一个名字上)只改一遍;改法一样的光标
 * 照自己算的站,不一样的跟着字走。`one` 返回一句话 = 这个选区改不了,为什么。
 */
export function eachSel(v: string, sels: readonly Sel[], keep: boolean, one: (s: Sel) => One | string): TextResult {
  const done = sels.map(one)
  const kept: Cut[] = []
  const mine = new Map<number, readonly Cut[]>()
  let latest: readonly Cut[] = []
  const order = sels.map((_, i) => i).sort((a, b) => headOf(sels[a]) - headOf(sels[b]))
  for (const i of order) {
    const d = done[i]
    if (typeof d === 'string') continue
    const cuts = realCuts(v, d.cuts)
    if (cuts.length && cuts[0][0] < (kept.at(-1)?.[1] ?? 0)) {
      if (String(cuts) === String(latest)) mine.set(i, latest)
      continue
    }
    mine.set(i, cuts)
    if (cuts.length) latest = cuts
    kept.push(...cuts)
  }
  const said = done.map((d) => (typeof d === 'string' ? d : (d.say ?? '')))
  if (!kept.length) {
    const say = said.find(Boolean) ?? ''
    // 换过来的和原来一模一样(两个相同的词对换):字不用动,光标还是得走过去,接着按才挪得远。
    return say ? nothing(sels, say) : { cuts: [], sels: done.map((d, i) => (typeof d === 'string' ? sels[i] : d.sel)), keep, say }
  }
  return {
    cuts: kept,
    keep,
    // 有一个改成了就说改成了的那句:另外几个改不了的,画面上看得出来。
    say: said.find((_, i) => mine.get(i)?.length) ?? '',
    sels: sels.map((s, i) => {
      const d = done[i]
      const own = mine.get(i)
      if (typeof d === 'string' || !own) return { at: follow(kept, s.at), mark: follow(kept, s.mark) }
      const ours = new Set(own)
      const others = kept.filter((c) => !ours.has(c))
      const shift = (was: number, now: number): number => now + follow(others, was) - was
      return { at: shift(s.at, d.sel.at), mark: shift(s.mark, d.sel.mark) }
    })
  }
}
