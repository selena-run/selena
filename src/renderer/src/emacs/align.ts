// **把几行照着某个字对齐**(⌥M x a 那一组:align、align-current、align-repeat 和它按字分的十几条)。纯函数。
//
// 做法照 Emacs 的 align.el:一条规则在每一行里找「该伸缩的那段空白」,各行的第一处算一列、第二处算一列……
// 一列一列对过去,每一列对到「最靠右的那行再空一格」。有意不同的几处:
//   · 汉字按两格数(Emacs 也是),而找规则只在一行之内找:Emacs 在纯文本里会把换行也当空白,逗号在
//     行尾时把下一行的缩进一起动了
//   · 行尾不补空格。Emacs 会补 —— 看不见,而 markdown 里行尾两个空格是换行
//   · 行尾注释挨着最长的那行对齐,不推到第 32 列:这里没有「注释列」这个设置
//   · align 不像 Emacs 那样每种语言一套规则:认的是等号、键值的冒号、逗号、行尾注释四样,
//     哪种语言都是它

import { columnOf, indexAt } from './columns'
import { lineEnd, lineStart, type Cut } from './edit-ops'
import { blankQuotes } from './sexp'
import { headOf, isPicked, tailOf, type One, type Sel, type TextEnv } from './text-op'

/** 一行里一次匹配到的几段空白(连着要靠右对齐的字):`[从, 到)`。 */
type Areas = [from: number, to: number][]

export interface Rule {
  /** 底栏里怎么称呼对齐的那样东西。 */
  name: string
  /** 这一行里有哪几处,从左到右。 */
  find: (line: string) => Areas[]
  /** 空白后面跟着的字一起往右靠(`+=` 和 `=` 的等号对齐、数字的个位对齐)。 */
  justify?: boolean
}

// ── 一行字,上面插着几根跟着字走的签 ──────────────────────────────────────────

interface Pin {
  p: number
  /** 正好插在签上的字,签留在它前面(光标是这样);不给就被推到后面去。 */
  stay?: boolean
}

class Row {
  pins: Pin[] = []
  readonly was: string
  constructor(
    public s: string,
    /** 原文里这一行从第几个字开始。 */
    readonly base: number
  ) {
    this.was = s
  }
  pin(p: number, stay = false): Pin {
    const pin = { p, stay }
    this.pins.push(pin)
    return pin
  }
  put(a: number, b: number, text: string): void {
    this.s = this.s.slice(0, a) + text + this.s.slice(b)
    for (const pin of this.pins) {
      if (pin.p > b) pin.p += text.length - (b - a)
      else if (pin.p >= a) pin.p = pin.stay ? a : a + text.length
    }
  }
  /** 改了的话,从哪儿到哪儿换成了什么。两头一样的不算。 */
  cut(): Cut | null {
    if (this.s === this.was) return null
    let [a, b, c] = [0, this.was.length, this.s.length]
    while (a < b && a < c && this.was[a] === this.s[a]) a++
    while (b > a && c > a && this.was[b - 1] === this.s[c - 1]) {
      b--
      c--
    }
    return [this.base + a, this.base + b, this.s.slice(a, c)]
  }
}

interface Area {
  row: Row
  from: Pin
  to: Pin
  /** 靠右对齐的字从哪儿起。 */
  text?: Pin
}

/** 对齐一列。 */
function alignColumn(areas: Area[], justify: boolean, tab: number): void {
  const col = (a: Area, p: Pin): number => columnOf(a.row.s, p.p, tab)
  let [goal, width] = [0, 0]
  for (const a of areas) {
    goal = Math.max(goal, col(a, a.from))
    if (!justify) continue
    const blank = /^[ \t]*/.exec(a.row.s.slice(a.from.p, a.to.p))![0].length
    if (a.from.p + blank === a.to.p) continue
    a.text = a.row.pin(a.from.p + blank)
    width = Math.max(width, col(a, a.to) - col(a, a.text))
  }
  goal += 1 + width
  for (const a of areas) {
    const { row, from } = a
    const end = a.text ?? a.to
    if (end.p === row.s.length) continue
    const to = a.text ? goal - (col(a, a.to) - col(a, a.text)) : goal
    const now = col(a, end)
    if (now < to) {
      let blank = end.p
      while (blank > 0 && /[ \t]/.test(row.s[blank - 1])) blank--
      row.put(blank, end.p, ' '.repeat(to - columnOf(row.s, blank, tab)))
    } else if (now > to) {
      const start = Math.max(from.p, indexAt(row.s, to, tab))
      row.put(start, end.p, ' '.repeat(Math.max(0, to - columnOf(row.s, start, tab))))
    }
  }
}

/** 一条规则过一遍这几行。 */
function applyRule(rows: readonly Row[], rule: Rule, tab: number, clip: (row: Row) => readonly [number, number]): void {
  const columns: Area[][] = []
  for (const row of rows) {
    let k = 0
    const [lo, hi] = clip(row)
    // 只选中了半行的,没选中的那半不算数。
    for (const areas of rule.find(row.s.slice(lo, hi)))
      for (const [from, to] of areas) (columns[k++] ??= []).push({ row, from: row.pin(lo + from), to: row.pin(lo + to) })
  }
  for (const areas of columns) alignColumn(areas, !!rule.justify, tab)
}

// ── 找在哪儿对齐 ────────────────────────────────────────────────────────────

/** 正则在这一行里的每一处,`groups` 点名哪几组是要伸缩的那段。 */
function matches(line: string, re: RegExp, ...groups: string[]): Areas[] {
  const out: Areas[] = []
  re.lastIndex = 0
  for (let m = re.exec(line); m; m = re.exec(line)) {
    const at = m.indices!.groups!
    out.push(groups.map((g): [number, number] => [...at[g]]))
    if (m[0] === '' && re.lastIndex++ >= line.length) break
  }
  return out
}

/** `source` 的每一处,空白补在它前面;`after` 是补在后面。空的 = 每一段空白自己。写错了的正则给 null。 */
export function repeatRule(source: string, after: boolean, name: string): Rule | null {
  const pad = `(?<pad>[ \\t]${source ? '*' : '+'})`
  try {
    const re = new RegExp(after ? `(?:${source})${pad}` : `${pad}(?:${source})`, 'dgi')
    return { name, find: (line) => matches(line, re, 'pad') }
  } catch {
    return null
  }
}

/** 一张数字表,小数点、美元符号都可有可无。 */
const DECIMAL: Rule = {
  name: '数字',
  justify: true,
  find: (line) => matches(line, /(?<gap>[ \t]*)\$?(?<num>[ \t]+[0-9]+)\.?/dg, 'gap', 'num')
}

/** 引号里头的字换成占位的,`brackets` = 括号里头的也换:那里面的等号、逗号是别人的。 */
function mask(line: string, brackets: boolean): string {
  const quoted = blankQuotes(line, 0, line.length)
  if (!brackets) return quoted
  let depth = 0
  return quoted.replace(/[^]/g, (ch) => {
    if (')]}'.includes(ch)) depth = Math.max(0, depth - 1)
    const inside = depth > 0
    if ('([{'.includes(ch)) depth++
    return inside ? '\0' : ch
  })
}

/** 等号前面连着的运算符:`+=`、`:=`、`??=` 那一族。 */
const COMPOUND = /(?:<<|>>>?|&&|\|\||\?\?|\*\*|\/\/|[-^&*+/|:?%.~])$/

/**
 * 赋值的等号,一行认头一个。`+=`、`:=` 的等号和 `=` 的对齐;比大小的、箭头的不算。
 *
 * 两边都没留空格的也不算:shell 的 `A=1`、标签的 `class="x"`,补上空格就坏了。
 */
const ASSIGN: Rule = {
  name: '等号',
  justify: true,
  find: (line) => {
    const code = mask(line, true)
    for (let i = code.indexOf('='); i > 0; i = code.indexOf('=', i + 1)) {
      const lead = code.slice(0, i).replace(COMPOUND, '')
      if ('=>~'.includes(code[i + 1] || ' ') || '=!<>'.includes(lead.at(-1) || ' ')) {
        while (code[i + 1] === '=') i++
        continue
      }
      const from = lead.trimEnd().length
      const to = i + 1 + /^[ \t]*/.exec(code.slice(i + 1))![0].length
      return !from || (from === lead.length && to === i + 1) ? [] : [[[from, i], [i + 1, to]]]
    }
    return []
  }
}

/** 键值的冒号,值往右对齐。只认行首就是键的:句子中间的冒号不是。 */
const COLON: Rule = {
  name: '冒号',
  find: (line) => {
    const m = /^[ \t]*(?:[-*] )?(?:["'`][^"'`]*["'`]|[^\s:"'`(){},;]+):([ \t]+)[^ \t]/d.exec(line)
    return m ? [[[...m.indices![1]]]] : []
  }
}

const COMMA: Rule = { name: '逗号', find: (line) => matches(mask(line, false), /,(?<pad>[ \t]*)(?=[^ \t])/dg, 'pad') }

const HASH = new Set(['python', 'shell', 'yaml', 'ruby', 'perl', 'dockerfile', 'makefile', 'toml', 'ini', 'elixir', 'r', 'powershell'])
const DASH = new Set(['sql', 'mysql', 'pgsql', 'lua', 'haskell'])

/** 这种语言的行注释怎么起头(正则)。不是代码的地方 `#` 后面要有空格:`#标签` 不是注释。 */
export const lineComment = (lang: string): string =>
  HASH.has(lang) ? '#' : DASH.has(lang) ? '--' : lang ? '\\/\\/' : '\\/\\/|# '

/** 行尾注释前的那段空白。整行都是注释的不算。 */
const comment = (lang: string): Rule => {
  const re = new RegExp(`[^ \\t]([ \\t]+)(?:${lineComment(lang)}|\\/\\*.*\\*\\/$)`, 'd')
  return {
    name: '行尾注释',
    find: (line) => {
      const m = re.exec(mask(line, false))
      return m ? [[[...m.indices![1]]]] : []
    }
  }
}

// ── 命令 ────────────────────────────────────────────────────────────────────

/** 空行,或者只有一个花括号的行:一段到此为止(Emacs 的 align-region-separate)。 */
const isBreak = (line: string): boolean => /^\s*[{}]?\s*$/.test(line)

function rowsOf(v: string, from: number, to: number): Row[] {
  const rows: Row[] = []
  for (let s = lineStart(v, from); s <= to; ) {
    const e = lineEnd(v, s)
    rows.push(new Row(v.slice(s, e), s))
    s = e + 1
  }
  return rows
}

/** 光标所在的那一段从哪儿到哪儿。光标停在隔断上给 null。 */
function sectionAt(v: string, at: number, inside: (line: string) => boolean): [number, number] | null {
  let [a, b] = [lineStart(v, at), lineEnd(v, at)]
  if (!inside(v.slice(a, b))) return null
  while (a > 0 && inside(v.slice(lineStart(v, a - 1), a - 1))) a = lineStart(v, a - 1)
  while (b < v.length && inside(v.slice(b + 1, lineEnd(v, b + 1)))) b = lineEnd(v, b + 1)
  return [a, b]
}

/** `[from, to)` 里的几行,照 `rules` 各对一遍。`split` = 空行隔开的各对各的。 */
function alignIn(v: string, s: Sel, from: number, to: number, split: boolean, tab: number, rulesOf: (rows: Row[]) => Rule[]): One | string {
  const rows = rowsOf(v, from, to)
  if (rows.length > 1 && rows.at(-1)!.base === to) rows.pop() // 选区停在下一行行首,那一行不算
  const last = rows.at(-1)!
  // 光标、标记可能在这几行外面。
  const pinAt = (p: number): Pin | null => {
    const row = rows.find((r) => p >= r.base && p <= r.base + r.s.length)
    return row ? row.pin(p - row.base, true) : null
  }
  const [at, mark] = [pinAt(s.at), pinAt(s.mark)]
  // 头一条规则改过之后,选区的两头也跟着字挪了。
  const [head, tail] = [rows[0].pin(from - rows[0].base, true), last.pin(Math.min(to - last.base, last.s.length))]
  const clip = (row: Row): [number, number] => [row === rows[0] ? head.p : 0, row === last ? tail.p : row.s.length]
  const used = new Set<string>()
  const sections: Row[][] = [[]]
  for (const row of rows) {
    if (split && isBreak(row.s)) sections.push([])
    else sections.at(-1)!.push(row)
  }
  for (const section of sections)
    for (const rule of rulesOf(section)) {
      applyRule(section, rule, tab, clip)
      used.add(rule.name)
    }
  const cuts = rows.map((r) => r.cut()).filter((c): c is Cut => !!c)
  const names = [...used].join('、')
  if (!cuts.length) return names ? `${names}本来就是对齐的` : ''
  const place = (pin: Pin | null, was: number): number => {
    let base = 0
    if (!pin) return was + cuts.reduce((sum, [a, b, t]) => (b <= was ? sum + t.length - (b - a) : sum), 0)
    for (const row of rows) {
      if (row.pins.includes(pin)) return row.base + base + pin.p
      base += row.s.length - row.was.length
    }
    return was
  }
  const n = cuts.length
  return { cuts, sel: { at: place(at, s.at), mark: place(mark, s.mark) }, say: `按${names}对齐了,动了 ${n} 行` }
}

const some = (rows: readonly Row[], rule: Rule): boolean => rows.filter((r) => rule.find(r.s).length).length > 1

/** align 在这一段里用哪几条规则。逗号照 Emacs 要带 ⌃U 才对;别的一样都没有时它就是唯一能对的,直接对。 */
function plainRules(rows: Row[], lang: string, commas: boolean): Rule[] {
  const rules = [ASSIGN, COLON].filter((r) => some(rows, r))
  if (commas ? some(rows, COMMA) : !rules.length && some(rows, COMMA)) rules.push(COMMA)
  const tail = comment(lang)
  if (some(rows, tail)) rules.push(tail)
  return rules
}

const NO_RULE = '这几行里没有能对齐的(认等号、键值的冒号、逗号和行尾注释)'

/** `align`(选中的几行,没选中就是光标这一段)和 `align-current`(总是光标这一段)。 */
export function alignOp(v: string, s: Sel, env: TextEnv, current: boolean, commas: boolean): One | string {
  const rules = (rows: Row[]): Rule[] => plainRules(rows, env.lang, commas)
  if (isPicked(s) && !current) return alignIn(v, s, headOf(s), tailOf(s), true, env.tab, rules) || NO_RULE
  const section = sectionAt(v, s.at, (line) => !isBreak(line))
  if (!section) return '光标在空行上,上下没有要对齐的一段'
  return alignIn(v, s, ...section, false, env.tab, rules) || NO_RULE
}

/** 照一条规则对:选中的几行,没选中就是光标上下连着的、有这样东西的几行。空行隔开的也一起对。 */
export function alignBy(v: string, s: Sel, tab: number, rule: Rule): One | string {
  if (!isPicked(s)) {
    const section = sectionAt(v, s.at, (line) => rule.find(line).length > 0)
    return section ? alignIn(v, s, ...section, false, tab, () => [rule]) : `光标这一行没有${rule.name}`
  }
  const [from, to] = [headOf(s), tailOf(s)]
  if (!rowsOf(v, from, to).some((r) => rule.find(r.s).length)) return `选中的几行里没有${rule.name}`
  return alignIn(v, s, from, to, false, tab, () => [rule])
}

/** 按字分的那些:名字(命令 id 的后半截)→ 正则、底栏里怎么称呼、空白补在后面吗。 */
const REPEATS: Readonly<Record<string, readonly [source: string, name: string, after?: boolean]>> = {
  'math-oper': ['[-+*/]', '加减乘除号'],
  percent: ['%', '「%」'],
  ampersand: ['&', '「&」'],
  'left-paren': ['\\(', '「(」'],
  'right-paren': ['\\)', '「)」'],
  comma: [',', '「,」', true],
  colon: [':', '「:」', true],
  semicolon: [';', '「;」', true],
  equal: ['=', '「=」'],
  'left-square-brace': ['\\[', '「[」'],
  backslash: ['\\\\', '「\\」'],
  'right-square-brace': ['\\]', '「]」'],
  'left-curly-brace': ['\\{', '「{」'],
  bar: ['\\|', '「|」'],
  'right-curly-brace': ['\\}', '「}」']
}

/** 按字分的那些(`what` = 命令名里 align-repeat- 后面的)。`flip` = 带了 ⌃U:空白换到另一侧。 */
export function alignByChar(v: string, s: Sel, tab: number, what: string, flip: boolean): One | string {
  if (what === 'decimal') {
    if (!isPicked(s)) return '没有选中文字'
    return alignIn(v, s, headOf(s), tailOf(s), true, tab, (rows) => (some(rows, DECIMAL) ? [DECIMAL] : [])) || '选中的几行里没有数字'
  }
  const [source, name, after = false] = REPEATS[what]
  return alignBy(v, s, tab, repeatRule(source, after !== flip, name)!)
}
