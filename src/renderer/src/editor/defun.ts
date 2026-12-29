// **这份文件里有哪些函数,各从第几行到第几行** —— `C-M-a` / `C-M-e` / `C-M-h` 用。
//
// 范围问语言服务要;没有语言服务、它只说得出名字在哪一行、或者迟迟不答,就按缩进猜。
// 一律按整行算:真 Emacs 也是停在行首的(29.3,C 和 Python 都试过),选中整个函数时
// 才不会落下 `export` 或者行首的缩进。

import type * as monacoNs from 'monaco-editor'
import type { LspSymbol } from '../../../shared/lsp'
import { siteForModel } from './code-nav'

type Model = monacoNs.editor.ITextModel

/** 第几行到第几行,1-based,两头都算。`fn`:函数、方法;不是的那些是类、接口这种「里面还装着函数」的。 */
export interface Defun {
  from: number
  to: number
  fn: boolean
}

type At = Pick<monacoNs.IPosition, 'lineNumber' | 'column'>

const size = (d: Defun): number => d.to - d.from
const smallest = (list: readonly Defun[]): Defun | undefined =>
  list.reduce<Defun | undefined>((a, b) => (a && size(a) <= size(b) ? a : b), undefined)
const inside = (d: Defun, home: Defun | undefined): boolean => !home || (d.from >= home.from && d.to <= home.to)

/** 行首不算进了这个函数:停在开头再按一次 `C-M-a`,是去上一个。 */
const past = (d: Defun, p: At): boolean => d.from < p.lineNumber || (d.from === p.lineNumber && p.column > 1)

/** 往上:所在函数的第一行;不在函数里就是同一层的上一个,再没有就是外面那层的类。没有给 null。 */
export function defunStart(all: readonly Defun[], p: At): number | null {
  const begun = all.filter((d) => past(d, p))
  const home = smallest(begun.filter((d) => d.to >= p.lineNumber))
  if (home?.fn) return home.from
  // 收尾最晚的那个就是挨着的那个;一样晚的是一个套着一个,要外面那个。
  const prev = begun
    .filter((d) => d.to < p.lineNumber && inside(d, home))
    .reduce<Defun | undefined>((a, b) => (a && (a.to > b.to || (a.to === b.to && size(a) >= size(b))) ? a : b), undefined)
  return (prev ?? home)?.from ?? null
}

/** 光标说的是哪个函数:这一行开头的、所在的、同一层的下一个、外面那层的类。`C-M-e` 去它的末尾,`C-M-h` 选它。 */
export function defunNear(all: readonly Defun[], p: At): Defun | null {
  const widest = (line: number, home?: Defun): Defun | undefined =>
    all
      .filter((d) => d.from === line && inside(d, home))
      .reduce<Defun | undefined>((a, b) => (a && size(a) >= size(b) ? a : b), undefined)
  const here = widest(p.lineNumber)
  if (here) return here
  const home = smallest(all.filter((d) => past(d, p) && d.to >= p.lineNumber))
  if (home?.fn) return home
  const next = Math.min(...all.filter((d) => d.from > p.lineNumber && inside(d, home)).map((d) => d.from))
  return widest(next, home) ?? home ?? null
}

/** 往下:同一层下一个的第一行(`⌃U - ⌃⌥A`),这一层没有了就到外面那层找。没有给 null。 */
export function defunNext(all: readonly Defun[], p: At): number | null {
  for (let at = p; ; ) {
    const d = defunNear(all, at)
    if (!d || d.from > p.lineNumber) return d?.from ?? null
    at = { lineNumber: d.to + 1, column: 1 }
  }
}

/** 往上:前一个的最后一行(`⌃U - ⌃⌥E`)。套在别的函数、别的类里的不算,除非光标也在那个类里。没有给 null。 */
export function defunEnd(all: readonly Defun[], p: At): number | null {
  const done = all.filter((d) => d.to + 1 < p.lineNumber || (d.to + 1 === p.lineNumber && p.column > 1))
  const hidden = (d: Defun): boolean =>
    all.some((o) => size(o) > size(d) && inside(d, o) && (o.fn || !past(o, p) || o.to < p.lineNumber))
  const ends = done.filter((d) => !hidden(d)).map((d) => d.to)
  return ends.length ? Math.max(...ends) : null
}

// ── 从哪儿来:语言服务 ───────────────────────────────────────────────────────

/** LSP 的 SymbolKind(1-based,见 shared/lsp.ts 的 `LspSymbol.kind`)。 */
const FUNCTIONS: ReadonlySet<number> = new Set([6, 9, 12]) // Method · Constructor · Function
const HOMES: ReadonlySet<number> = new Set([2, 3, 5, 10, 11, 19, 23]) // Module · Namespace · Class · Enum · Interface · Object(Rust 的 impl)· Struct
const HOLDERS: ReadonlySet<number> = new Set([7, 8, 13, 14]) // Property · Field · Variable · Constant

/** 配好对的一段括号里面(最多套五层)。配不上就是读过头了:`(<a onClick={() => …} />)` 不是参数表。 */
const BALANCED = Array.from({ length: 5 }).reduce<string>((deep) => `(?:[^()[\\]{}]|[([{]${deep}[)\\]}])*`, '[^()[\\]{}]*')

/**
 * `const f = () => {`、`onClick: async (e) => {`、`const F = memo(function F() {`、`get x() {` ——
 * 语言服务报的是变量或字段,得看它是不是一个函数。从名字读起,中间允许隔着一段类型标注。
 */
const FUNCTION_VALUE = new RegExp(
  String.raw`^(?:\w+\s+)*[gs]et\s+[^\s=:([{]+\s*\(|` +
    String.raw`^[^=:({[]*(?::(?:=>|[^=()[\]{}]|[([{]${BALANCED}[)\]}])*?=(?!>)|[=:])\s*` +
    String.raw`(?:(?:React\.)?[\w$]+(?:<[^()]*>)?\(\s*)*(?:async\b\s*)?` +
    String.raw`(?:function\b|[\w$]+\s*=>|(?:<[^()]*?>\s*)?\(${BALANCED}\)\s*(?::[^=]*?)?=>)`
)

/** 符号表里的函数和类。`null` = 这份符号表用不上(没有,或者只说得出名字在哪儿)。 */
export function defunsFromSymbols(
  symbols: readonly LspSymbol[],
  textIn: (range: NonNullable<LspSymbol['range']>) => string
): Defun[] | null {
  if (!symbols.some((s) => s.range && s.range.endLine > s.range.startLine)) return null
  return symbols.flatMap(({ name, kind, range }) => {
    // 直接写在参数里的匿名函数(tsserver 给的名字是「useEffect() callback」)不算一个函数。
    if (!range || name.endsWith(') callback')) return []
    const many = range.endLine > range.startLine
    const fn = FUNCTIONS.has(kind) || (many && HOLDERS.has(kind) && FUNCTION_VALUE.test(textIn(range).slice(0, 2000)))
    if (!fn && !HOMES.has(kind)) return []
    return [{ from: range.startLine, to: many && range.endColumn === 1 ? range.endLine - 1 : range.endLine, fn }]
  })
}

// ── 从哪儿来:缩进 ───────────────────────────────────────────────────────────

/** 接着上一段的,不是另起一段:收尾的括号、单独一行的 `{`、`else`、`end`…… */
const GOES_ON = /^(?:[)\]}{]|(?:end|fi|done|esac|else|elif|elsif|except|finally|catch)\b)/
const COMMENT = /^(?:\/\/|\/\*|\*|#|--|;)/
const HOME_WORD = /\b(?:class|interface|struct|enum|trait|impl|module|namespace)\b/
/** 缩进着的那些行里,哪些是一个函数或类的开头。 */
const HEADER =
  /^(?:[\w@]+\s+)*(?:function|def|defp|fn|func|fun|sub|proc|class|interface|struct|enum|trait|impl|module|namespace)\b|^(?!(?:if|for|while|switch|catch|with|return|using|lock)\b)[\w$][\w$.:<>,*&~\s-]*\([^()]*\)[^;=()]*\{$/

/**
 * 按缩进猜:顶格的一行,一直到下一个同样缩进的行之前;缩进着的只认看着像函数、像类的开头。
 * 分不出 `const table = {` 和函数 —— 没有语言服务的地方,顶格的一整块也算一个。
 */
export function defunsByIndent(lines: readonly string[]): Defun[] {
  const depth = lines.map((l) => (l.trim() ? /^\s*/.exec(l)![0].replace(/\t/g, '    ').length : -1))
  return lines.flatMap((line, i) => {
    const text = line.trim()
    if (!text || COMMENT.test(text) || GOES_ON.test(text) || (depth[i] > 0 && !HEADER.test(text))) return []
    let end = i
    for (let j = i + 1; j < lines.length; j++) {
      if (depth[j] < 0) continue
      if (depth[j] < depth[i] || (depth[j] === depth[i] && !GOES_ON.test(lines[j].trim()))) break
      end = j
    }
    return end > i ? [{ from: i + 1, to: end + 1, fn: !HOME_WORD.test(text) }] : []
  })
}

// ── 合起来 ──────────────────────────────────────────────────────────────────

/** 语言服务多久不答就先按缩进来。它迟到的那份照样记下,下一次用得上。 */
const WAIT_MS = 1500

const known = new WeakMap<Model, { version: number; all: readonly Defun[] }>()

/** 问过的当场给:连着按的时候一下都不能等。没问过才是 Promise。 */
export function defunsOf(model: Model): readonly Defun[] | Promise<readonly Defun[]> {
  const version = model.getVersionId()
  const hit = known.get(model)
  if (hit?.version === version) return hit.all
  const keep = (all: readonly Defun[]): readonly Defun[] => {
    known.set(model, { version, all })
    return all
  }
  const lines = model.getLinesContent()
  const site = siteForModel(model)
  if (!site) return keep(defunsByIndent(lines))
  const ask = window.api.lsp
    .symbols({ path: site.path, text: model.getValue(), projectId: site.projectId })
    .then((r) => {
      const all = defunsFromSymbols(r.symbols, (at) =>
        lines.slice(at.startLine - 1, Math.min(at.endLine, at.startLine + 40)).join('\n').slice(at.startColumn - 1)
      )
      if (all) return keep(all)
      const guess = defunsByIndent(lines)
      // 语言服务还没起来的那种,下一次接着问。
      return r.problems.length ? guess : keep(guess)
    })
    .catch(() => defunsByIndent(lines))
  const late = new Promise<readonly Defun[]>((done) => setTimeout(() => done(defunsByIndent(lines)), WAIT_MS))
  return Promise.race([ask, late])
}
