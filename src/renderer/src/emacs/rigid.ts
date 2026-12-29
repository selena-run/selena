// **整块挪缩进**(⌥M x ⇥ 的 indent-rigidly)。纯函数。
//
// 做法照 Emacs:从行中间选起的那一行不算,后面每一行各加各减,减到顶格为止;只有空白的行清成空行。
// 有意不同的一处:光标、标记停在行首空白里时跟着后面的字走。Emacs 把它们甩到行首,于是按第二下时末一行就
// 掉出选区不动了。

import { columnOf } from './columns'
import { lineEnd, lineStart, type Cut } from './edit-ops'
import { eachSel, headOf, isPicked, nothing, tailOf, type Sel, type TextEnv, type TextResult } from './text-op'

/** 缩进到第 `col` 列要写哪些空白。 */
const pad = (col: number, env: TextEnv): string =>
  env.tabs ? '\t'.repeat(Math.floor(col / env.tab)) + ' '.repeat(col % env.tab) : ' '.repeat(col)

interface Line {
  from: number
  /** 行首空白到哪儿为止。 */
  code: number
  blank: boolean
  col: number
}

/** 行首落在选区里的那几行。 */
function linesIn(v: string, s: Sel, tab: number): Line[] {
  const [from, to] = [headOf(s), tailOf(s)]
  const out: Line[] = []
  for (let a = lineStart(v, from) === from ? from : lineEnd(v, from) + 1; a < to; a = lineEnd(v, a) + 1) {
    const code = a + /^[ \t]*/.exec(v.slice(a, lineEnd(v, a)))![0].length
    out.push({ from: a, code, blank: code === lineEnd(v, a), col: columnOf(v.slice(a, code), code - a, tab) })
  }
  return out
}

/** 从这一列往一边,下一个制表位差几列。 */
const toStop = (col: number, dir: 1 | -1, stop: number): number =>
  dir > 0 ? stop - (col % stop) : col <= 0 ? -stop : -((col - 1) % stop) - 1

export type Shift = { by: number } | { stop: 1 | -1 }

/** 选中的几行一起往左(负)往右挪。`stop` = 挪到制表位,照最靠左的那行数。 */
export function rigidOp(v: string, sels: readonly Sel[], env: TextEnv, how: Shift): TextResult {
  if (!sels.some(isPicked)) return nothing(sels, '没有选中文字')
  if ('by' in how && !how.by) return nothing(sels, '参数是 0,什么都没动')
  const done = eachSel(v, sels, true, (s) => {
    if (!isPicked(s)) return { cuts: [], sel: s }
    const lines = linesIn(v, s, env.tab)
    const code = lines.filter((l) => !l.blank)
    if (!lines.length) return '选中的是一行里的一段,没有整行可以挪 —— 从行首选起'
    const by = 'by' in how ? how.by : toStop(code.length ? Math.min(...code.map((l) => l.col)) : 0, how.stop, env.stop)
    const cuts = lines.map((l): Cut => {
      return [l.from, l.code, l.blank ? '' : pad(Math.max(0, l.col + by), env)]
    })
    const place = (at: number): number => {
      let moved = 0
      for (const [a, b, text] of cuts) {
        if (at > b || (at === b && b > a)) moved += text.length - (b - a)
        else if (at > a) return a + moved + Math.max(0, text.length - (b - at))
      }
      return at + moved
    }
    return { cuts, sel: { at: place(s.at), mark: place(s.mark) } }
  })
  if (done.cuts.length || done.say) return done
  return nothing(sels, ('by' in how ? how.by : how.stop) < 0 ? '已经顶格了' : '选中的几行都是空的')
}
