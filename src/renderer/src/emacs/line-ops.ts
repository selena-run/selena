// **按行整理的那几条**(sort-lines、delete-duplicate-lines、json-pretty-print、count-words……)——
// 只算「改哪一段、改成什么、底栏说什么」。纯函数,没有 DOM;输入框、草稿纸、代码编辑器共用。
//
// 选中了就管选中的那几行(半行也算整行),没选中就是整份。做法照真 Emacs 29.3,有意不同的两处:
//   · 去重时最后一行也重复的话,连它前面的换行一起去掉,文末不凭空多一个换行
//   · 排版 JSON 只动空白,数字和转义原样留着 —— 解出来再写回去的话,长整数(工单号那种)会悄悄变样

import type { LineAction } from '../../../shared/store'
import { lineEnd, lineStart, patchOf, type Cut, type EditPatch } from './edit-ops'
import { headOf, tailOf, type One, type Sel } from './text-op'
import { wordEdge } from './word'

export interface LineResult {
  /** `null` = 不用改。 */
  patch: EditPatch | null
  /** 底栏说的那一句。改没改、改了几行都要说:在几千行里排完序,画面上可能什么都看不出来。 */
  say: string
}

/** 同一行、同一列:行的次序整个换过之后,光标没有「原来那个字」可跟。 */
function sameSpot(v: string, at: number, out: string): number {
  let s = 0
  for (let n = v.slice(0, at).split('\n').length; n > 1; n--) s = lineEnd(out, s) + 1
  return Math.min(s + at - lineStart(v, at), lineEnd(out, s))
}

function reorder(v: string, from: number, to: number, at: number, how: (lines: string[]) => string[]): EditPatch | null {
  const insert = how(v.slice(from, to).split('\n')).join('\n')
  if (insert === v.slice(from, to)) return null
  return { from, to, insert, caret: sameSpot(v, at, v.slice(0, from) + insert + v.slice(to)) }
}

/** 每一行里,前面出现过一模一样的就去掉。 */
function dropRepeats(v: string, from: number, to: number): Cut[] {
  const seen = new Set<string>()
  const cuts: Cut[] = []
  for (let s = from; s <= to; ) {
    const e = Math.min(to, lineEnd(v, s))
    const line = v.slice(s, e)
    if (seen.has(line)) cuts.push([s - 1, e, ''])
    seen.add(line)
    s = e + 1
  }
  return cuts
}

/** 只动空白的 JSON 排版,缩进两格。不合法就抛 `JSON.parse` 的那个错。草稿纸工具菜单里的「格式化」也用它。 */
export function prettyJson(text: string): string {
  JSON.parse(text)
  let [out, depth, prev] = ['', 0, '']
  for (const [tok] of text.matchAll(/"(?:[^"\\]|\\.)*"|[[\]{},:]|[^\s"[\]{},:]+/g)) {
    const closes = tok === ']' || tok === '}'
    const opened = prev === '[' || prev === '{'
    if (closes) depth--
    if (closes ? !opened : opened || prev === ',') out += `\n${'  '.repeat(depth)}`
    out += tok === ':' ? ': ' : tok
    if (tok === '[' || tok === '{') depth++
    prev = tok
  }
  return out
}

function countWords(v: string): number {
  // 末尾垫一个换行:走过了它就是后面没有词了,不会和「最后一个词正好在末尾」混起来。
  const text = `${v}\n`
  for (let i = 0, n = 0; ; n++) {
    i = wordEdge(text, i, 'forward')
    if (i > v.length) return n
  }
}

/**
 * 选中的那几行(没选中就是整份)从哪儿到哪儿。选区停在下一行行首的,那一行不算;整份以换行结尾的,
 * 后面那个空行也不算。
 */
export function rowsAt(v: string, from: number, to: number): [number, number] {
  if (from === to) return [0, v.length - (v.endsWith('\n') ? 1 : 0)]
  return [lineStart(v, from), v[to - 1] === '\n' ? to - 1 : lineEnd(v, to)]
}

/** 反着排(⌥M x l S,和带了 ⌃U 的排序)。 */
export function sortLinesReverse(v: string, s: Sel): One | string {
  const [a, b] = rowsAt(v, headOf(s), tailOf(s))
  const lines = v.slice(a, b).split('\n').length
  const patch = reorder(v, a, b, s.at, (l) => l.sort().reverse())
  if (!patch) return lines > 1 ? `这 ${lines} 行本来就是反着排好的` : '只有一行,不用排'
  const at = patch.caret ?? s.at
  return { cuts: [[a, b, patch.insert]], sel: { at, mark: at }, say: `${lines} 行反着排好了` }
}

/** `v` 里选中着 `[from, to)`、光标在 `at` 时,这一条该怎么改、怎么说。`n` = ⌃U 的数字(复制几份)。 */
export function lineOp(v: string, from: number, to: number, cmd: LineAction, at = to, n = 1): LineResult {
  const picked = from < to
  const [a, b] = rowsAt(v, from, to)
  const lines = v.slice(a, b).split('\n').length

  switch (cmd) {
    case 'sort-lines': {
      const patch = reorder(v, a, b, at, (l) => l.sort())
      return { patch, say: patch ? `${lines} 行排好了` : lines > 1 ? `这 ${lines} 行本来就是排好的` : '只有一行,不用排' }
    }
    case 'reverse-region': {
      const patch = reorder(v, a, b, at, (l) => l.reverse())
      return { patch, say: patch ? `${lines} 行倒过来了` : '倒过来还是一样的' }
    }
    case 'delete-duplicate-lines': {
      const cuts = dropRepeats(v, a, b)
      return { patch: patchOf(v, cuts, at), say: cuts.length ? `去掉了 ${cuts.length} 行重复的` : '没有重复的行' }
    }
    case 'duplicate-line': {
      if (n < 1) return { patch: null, say: `复制不出 ${n} 份,什么都没动` }
      const [s, e] = picked ? [a, b] : [lineStart(v, at), lineEnd(v, at)]
      const insert = `\n${v.slice(s, e)}`.repeat(n)
      return { patch: { from: e, to: e, insert, caret: at }, say: picked && lines > 1 ? `复制了 ${lines} 行` : '' }
    }
    case 'delete-trailing-whitespace': {
      // 整份都管时,文末多出来的空行也收掉(Emacs 也收),留一个换行。
      const tail = picked ? '' : (/\n\s*$/.exec(v)?.[0] ?? '')
      const end = picked ? b : v.length - tail.length
      const cuts: Cut[] = [...v.slice(a, end).matchAll(/[^\S\n]+$/gm)].map((m) => [a + m.index, a + m.index + m[0].length, ''])
      const trimmed = cuts.length
      if (tail.length > 1) cuts.push([end, v.length, '\n'])
      const what = [trimmed ? `${trimmed} 行的行尾空白` : '', tail.length > 1 ? '文末的空行' : ''].filter(Boolean)
      return { patch: patchOf(v, cuts, at), say: what.length ? `去掉了${what.join('和')}` : '行尾没有空白' }
    }
    case 'json-pretty-print': {
      const [s, e] = picked ? [from, to] : [0, v.length]
      const lead = /^\s*/.exec(v.slice(s, e))?.[0].length ?? 0
      const body = v.slice(s, e).trim()
      if (!body) return { patch: null, say: '这里还没有字' }
      try {
        const insert = prettyJson(body)
        const done = insert === body
        return {
          patch: done ? null : { from: s + lead, to: s + lead + body.length, insert, caret: s + lead },
          say: done ? '这段 JSON 已经是排好的' : `JSON 排好了,一共 ${insert.split('\n').length} 行`
        }
      } catch (err) {
        return { patch: null, say: `${picked ? '选中的这段' : '整份内容'}不是合法的 JSON:${(err as Error).message}` }
      }
    }
    case 'count-words': {
      const text = picked ? v.slice(from, to) : v
      if (!text) return { patch: null, say: '这里还没有字' }
      const chars = [...text.replace(/\s+/g, '')].length
      const rows = text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
      return { patch: null, say: `${picked ? '选中了' : '一共'} ${rows} 行 ${countWords(text)} 词 ${chars} 字(字数不算空白)` }
    }
    default: {
      const never: never = cmd
      return never
    }
  }
}
