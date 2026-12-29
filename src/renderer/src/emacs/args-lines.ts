// **一对括号里的几项:写在一行 / 一项一行,来回换**(⌥M x n,multi-line 包)。纯函数。
//
// 只动各项之间的空白,每一项自己里头的换行、嵌套的括号原样留着(跟着挪缩进)。已经一项一行就并成一行,
// 别的样子都先拆开。拆开时最后一项后面补不补逗号看语言:Go 不补编译不过,Python 照那个包补;
// 别的语言不替人决定。包里 Ruby 也补,这里不补 —— `def f(a, b,)` 是语法错误。
//
// 会改坏意思的就不做:括号里有行注释(并成一行会把后面的注释掉)、花括号里是一句一句的代码。

import { lineComment } from './align'
import { lineStart, type Cut } from './edit-ops'
import { blankQuotes, sexpTo } from './sexp'
import { follow, type One, type Sel, type TextEnv } from './text-op'

const indentAt = (v: string, at: number): string => /^[ \t]*/.exec(v.slice(lineStart(v, at)))![0]

/** 光标外面最近的一对 `()` `[]` `{}`:两个括号各在哪儿。在引号里就先出来。 */
function around(v: string, at: number): [open: number, close: number] | string {
  for (let i = at; ; ) {
    const open = sexpTo(v, i, 'backward-up-list')
    if (typeof open === 'string') return '光标不在括号里'
    i = open
    if (!'([{'.includes(v[open])) continue
    const close = sexpTo(v, open, 'forward-list')
    return typeof close === 'string' ? close : [open, close - 1]
  }
}

/** 泛型的尖括号到哪儿为止(`Map<string, number>` 里的逗号不分项)。不是泛型给 -1。 */
function angleEnd(code: string, i: number): number {
  if (!/[\p{L}\p{N}_]/u.test(code[i - 1] ?? '')) return -1
  let depth = 0
  for (let k = i; k < code.length; k++) {
    if (code[k] === '<') depth++
    else if (code[k] === '>' && !--depth) return k
    else if (/[(){};=]/.test(code[k])) return -1
  }
  return -1
}

/** 最外面那层的标点各在哪儿。 */
function outer(code: string, what: string): number[] {
  const out: number[] = []
  let depth = 0
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) depth--
    else if (ch === '<' && !depth) i = Math.max(i, angleEnd(code, i))
    else if (!depth && what.includes(ch)) out.push(i)
  }
  return out
}

/** 花括号里是一句一句的代码,不是一项一项的:有分号,或者哪一行说完了、下一行另起一句。 */
function isStatements(code: string): boolean {
  if (outer(code, ';').length || /^\s*\|/.test(code)) return true
  return outer(code, '\n').some((i) => {
    const [before, after] = [code.slice(0, i).trimEnd(), code.slice(i).trimStart()]
    return before && after && !/[-,+*/%&|?:=.<>([{]$/.test(before) && !/^[-+*/%&|?:=.,<>)\]}]/.test(after)
  })
}

/** `one` = 不管现在什么样,并成一行(⌃U)。 */
export function multiLineOp(v: string, s: Sel, env: TextEnv, one: boolean): One | string {
  const pair = around(v, s.at)
  if (typeof pair === 'string') return pair
  const [open, close] = pair
  const lo = open + 1
  const code = blankQuotes(v, lo, close)
  if (!code.trim()) return '这对括号里是空的'
  if (new RegExp(`(?<![:\\w$])(?:${lineComment(env.lang)})`).test(code)) return '括号里有行注释,挪了会注释错地方'
  if (v[open] === '{' && isStatements(code)) return '这对花括号里是一句一句的代码,不是用逗号隔开的几项'

  const commas = outer(code, ',')
  const spare = commas.length > 0 && !code.slice(commas.at(-1)! + 1).trim()
  const heads = [0, ...commas.map((i) => i + 1)].slice(0, spare ? -1 : undefined)
  /** 从 `i` 起到有字为止的空白有多长。 */
  const blank = (i: number): number => /^\s*/.exec(code.slice(i))![0].length
  const end = code.trimEnd().length
  const split = heads.every((i) => code.slice(i, i + blank(i)).includes('\n')) && code.slice(end).includes('\n')
  if (one && !code.slice(0, blank(0)).includes('\n') && !heads.some((i) => code.slice(i, i + blank(i)).includes('\n')) && !code.slice(end).includes('\n')) {
    return '已经在一行里了'
  }

  const join = one || split
  const base = indentAt(v, open)
  const step = env.tabs ? '\t' : ' '.repeat(env.stop)
  const brace = v[open] === '{'
  const cuts: Cut[] = []
  for (const [k, i] of heads.entries()) {
    const from = i + blank(i)
    // 空着的一项(`[, b]`)前面不补空格。
    cuts.push([lo + i, lo + from, join ? (k ? ' ' : brace ? ' ' : '') : `\n${base}${step}`])
    // 这一项里头自己换的行:跟着它所在的那一行挪缩进。
    const was = indentAt(v, lo + from)
    const now = join ? base : base + step
    const stop = heads[k + 1] ?? end
    for (let n = code.indexOf('\n', from); n >= 0 && n < stop; n = code.indexOf('\n', n + 1)) {
      const lead = /^[ \t]*/.exec(code.slice(n + 1))![0]
      if (lead.startsWith(was)) cuts.push([lo + n + 1, lo + n + 1 + was.length, now])
    }
  }
  const loneTuple = env.lang === 'python' && v[open] === '(' && heads.length === 1
  const last = spare ? commas.at(-1)! : end
  const comma = join ? spare && loneTuple : spare || env.lang === 'go' || (env.lang === 'python' && heads.length > 1)
  cuts.push([lo + last, close, (comma ? ',' : '') + (join ? (brace ? ' ' : '') : `\n${base}`)])
  const at = follow(cuts, s.at)
  return { cuts, sel: { at, mark: at }, say: '' }
}
