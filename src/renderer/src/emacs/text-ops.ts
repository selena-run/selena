// **⌥M x 那一组命令,一条 id 对应一种改法。** 纯函数:正文和选区进来,改法出去。输入框、草稿纸和代码
// 编辑器都从这儿问(接法在 ../text-ops-run.ts),各条自己的算法在旁边那几个文件里。

import type { TextAction } from '../../../shared/store'
import { alignBy, alignByChar, alignOp, type Rule } from './align'
import { multiLineOp } from './args-lines'
import { dragChars, dragLines } from './drag'
import type { EditPatch } from './edit-ops'
import { inflectOp, type Style } from './inflect'
import { sortLinesReverse } from './line-ops'
import type { Arg } from './prefix-arg'
import { rigidOp } from './rigid'
import { randomizeLines, randomizeWords, sortByColumn } from './shuffle'
import { eachSel, isPicked, nothing, type One, type Sel, type TextEnv, type TextResult } from './text-op'
import { wordEdge } from './word'

export interface TextCall {
  arg: Arg
  /** 上一下换写法写上去的那几段(见 inflect.ts)。 */
  last?: readonly (readonly [number, number])[]
  /** align-repeat 问来的那条正则。 */
  rule?: Rule
  /** ⌥T 那份对调词的算法:往后(负 = 往前)越过 `n` 个词。词不够给 null。 */
  swap: (v: string, at: number, n: number) => EditPatch | null
  random?: () => number
}

/** 这几条只是进连按态,自己什么都不改。 */
export const isTextEntry = (cmd: TextAction): boolean => cmd.endsWith('-transient')

/** 整块挪缩进的那几条。 */
export const isRigid = (cmd: string): boolean => cmd.startsWith('indent-rigidly')

const REPEAT = 'align-repeat-'
const INFLECT = 'string-inflection-'

/** 光标那个词换到旁边去,光标在词里的位置不变。 */
function dragWord(v: string, s: Sel, n: number, swap: TextCall['swap']): One | string {
  const patch = swap(v, s.at, n)
  if (!patch) return `${n > 0 ? '后面' : '前面'}没有能对换的词`
  const at = (patch.caret ?? patch.from + patch.insert.length) - (wordEdge(v, s.at, 'forward') - s.at)
  return { cuts: [[patch.from, patch.to, patch.insert]], sel: { at, mark: at } }
}

/** 有选区就只管选中的那几处:旁边光标没选中东西的不动。 */
const onlyPicked = (sels: readonly Sel[], one: (s: Sel) => One | string) => {
  const some = sels.some(isPicked)
  return (s: Sel): One | string => (some && !isPicked(s) ? { cuts: [], sel: s } : one(s))
}

export function textOp(v: string, sels: readonly Sel[], cmd: TextAction, env: TextEnv, call: TextCall): TextResult {
  const { arg } = call
  const each = (keep: boolean, one: (s: Sel) => One | string): TextResult => eachSel(v, sels, keep, onlyPicked(sels, one))
  // 没选中就管整份的那几条,几个光标是同一件事,算一遍就够。
  const whole = (one: (s: Sel) => One | string): TextResult => {
    const some = sels.some(isPicked)
    return eachSel(v, sels, false, (s) => (some ? isPicked(s) : s === sels[0]) ? one(s) : { cuts: [], sel: s })
  }

  if (cmd.startsWith(REPEAT)) return each(false, (s) => alignByChar(v, s, env.tab, cmd.slice(REPEAT.length), arg.given))
  if (cmd.startsWith(INFLECT)) {
    const done = each(true, (s) => inflectOp(v, s, env.lang, cmd.slice(INFLECT.length) as Style, call.last))
    return { ...done, keep: true }
  }
  switch (cmd) {
    case 'indent-rigidly':
      return rigidOp(v, sels, env, { by: arg.given ? arg.n : 0 })
    case 'indent-rigidly-left':
      return rigidOp(v, sels, env, { by: -1 })
    case 'indent-rigidly-right':
      return rigidOp(v, sels, env, { by: 1 })
    case 'indent-rigidly-left-to-tab-stop':
      return rigidOp(v, sels, env, { stop: -1 })
    case 'indent-rigidly-right-to-tab-stop':
      return rigidOp(v, sels, env, { stop: 1 })
    case 'align':
    case 'align-current':
      return each(false, (s) => alignOp(v, s, env, cmd === 'align-current', arg.given))
    case 'align-repeat': {
      const { rule } = call
      return rule ? each(false, (s) => alignBy(v, s, env.tab, rule)) : nothing(sels, '')
    }
    case 'sort-lines-reverse':
      return whole((s) => sortLinesReverse(v, s))
    case 'sort-lines-by-column':
    case 'sort-lines-by-column-reverse':
      return whole((s) => sortByColumn(v, s, env.tab, arg.given || cmd !== 'sort-lines-by-column'))
    case 'randomize-lines':
      return whole((s) => randomizeLines(v, s, call.random))
    case 'randomize-words':
      return whole((s) => randomizeWords(v, s, call.random))
    case 'drag-stuff-down':
    case 'drag-stuff-up':
      return dragLines(v, sels, cmd === 'drag-stuff-down' ? arg.n : -arg.n)
    case 'drag-stuff-left':
    case 'drag-stuff-right': {
      const n = cmd === 'drag-stuff-right' ? arg.n : -arg.n
      if (!n) return nothing(sels, '参数是 0,什么都没动')
      return each(true, (s) => (isPicked(s) ? dragChars(v, s, n) : dragWord(v, s, n, call.swap)))
    }
    case 'multi-line':
      return each(false, (s) => multiLineOp(v, s, env, arg.given))
    default:
      return nothing(sels, '')
  }
}
