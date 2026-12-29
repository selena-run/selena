// **光标处的那个字符串** —— 在一行代码里认出它,把转义摊开,改完再转义回去(⌥M x e)。
//
// 没有语法树,只按引号认。认不准、摊不开的一律说清为什么、不动手:这一步的结果要写回代码里,
// 猜错一个反斜杠,程序的意思就变了。跨行的字符串不管。

/** 引号里头怎么写。 */
interface Style {
  /** 前面加反斜杠就是它自己的那几个字符。null = 反斜杠也只是个普通字符。 */
  own: string | null
  /** 反斜杠后面是别的字符时:`refuse` 说不认识,`keep` 反斜杠是字面的。 */
  other: 'refuse' | 'keep'
  /** 换行直接写在里头;不然写成 `\n`,连 `\n` 都没有的那种(raw)就放不下。 */
  newline: boolean
  /** 反斜杠是字面的,却又挡得住引号:停在末尾的话,收尾的引号就不算数了。 */
  guards?: true
}

export interface StringLiteral {
  /** 连引号在内,在这一行里从哪儿到哪儿。 */
  from: number
  to: number
  /** 左边那个引号占几个字。 */
  open: number
  /** 摊开之后的内容。 */
  text: string
  /** 光标在摊开的内容里的第几个字。 */
  at: number
  /** 改完的内容 → 引号里该写什么。放不下就说为什么。 */
  put: (text: string) => { raw: string } | { error: string }
}

const FULL: Style = { own: '\\"\'`', other: 'refuse', newline: false }
const RAW: Style = { own: null, other: 'keep', newline: false }
/** Python 的 r"…"、CSS。 */
const GUARDED: Style = { ...RAW, guards: true }
/** 反斜杠不是转义,换行照写。 */
const PLAIN: Style = { ...RAW, newline: true }
/** 单引号里只有 `\\` 和 `\'` 两种写法,`\n` 就是反斜杠加 n。 */
const FEW: Style = { own: "\\'", other: 'keep', newline: true }
const SHELL: Style = { own: '\\"$`', other: 'keep', newline: true }

const SH = /^(ba|z|k|fi)?sh$/
/** 反斜杠加几位数字是字符编号(`\e900`),没有 `\n` 这种写法。 */
const CSS = /^(s?css|sass|less)$/
const NO_BACKSLASH = /^(csv|tsv|ps1|psm1|bat|cmd|vbs?)$/
/** 单引号后面跟着的是一个符号('foo),不是字符串。 */
const LISP = /^(el|lisp|cl|scm|rkt|clj[cs]?|edn)$/
const XML = /^(xml|svg|plist|xsd|xslt?|xaml)$/
const HTML = /^(x?html?|vue|svelte)$/
/** 标签的属性(`title="…"`):名字前头空着、紧跟着等号。写在 JS 里的话 `a="x"` 前头还有个 const。 */
const ATTR = /(?<!\b(?:const|let|var)\s*)(?<=^|\s)[\w:@.-]+=$/
const RAW_SINGLE = /^(toml|ya?ml|sql)$/
const FEW_SINGLE = /^(rb|php|pl|pm|fish)$/
const JS = /^([cm]?[jt]sx?|vue|svelte)$/
/** TypeScript 里没有标签。 */
const JSX = /^([jt]sx|[cm]?js)$/
const CPP = /^(c|h)(c|pp|xx)?$|^mm$/
/** 引号前面这几个字母是字符串的一部分,别的字母后面跟着的 `'` 是撇号(don't)。 */
const PREFIX = /(?<!\w)(?:L|u8|[uU]|[bfr]{1,2}|[BFR]{1,2})$/
/** Rust 里单引号多半是生命周期(`&'a str`),只有这样的才是一个字。 */
const RUST_CHAR = /^'(?:\\.[^']*|[^\\'])'/

/** `i` 处那个引号管着的那一段怎么写。null = 它不是引号。 */
function styleAt(line: string, i: number, ext: string): Style | null | 'unknown' {
  const [quote, before] = [line[i], line.slice(0, i)]
  const prefix = PREFIX.exec(before)?.[0] ?? ''
  if (quote === "'" && /\w$/.test(before) && !prefix) return null
  if (XML.test(ext)) return quote === '`' ? null : PLAIN
  if (quote !== '`' && ATTR.test(before)) {
    if (HTML.test(ext)) return PLAIN
    if (JSX.test(ext)) return RAW
  }
  if (quote === '`') return JS.test(ext) ? FULL : ext === 'go' ? PLAIN : null
  if (quote === "'") {
    if (LISP.test(ext)) return null
    if (ext === 'rs' && !RUST_CHAR.test(line.slice(i))) return null
    if (RAW_SINGLE.test(ext)) return RAW
    if (FEW_SINGLE.test(ext)) return FEW
  }
  if (SH.test(ext)) return quote === "'" ? PLAIN : SHELL
  if (CSS.test(ext)) return GUARDED
  if (NO_BACKSLASH.test(ext)) return RAW
  // r#"…"#、@"…"、R"(…)":收尾的规矩另有一套。
  if (/^(rs|swift)$/.test(ext) && before.endsWith('#')) return 'unknown'
  if (ext === 'cs' && /[@$]$/.test(before)) return 'unknown'
  if (/r/i.test(prefix)) return CPP.test(ext) ? 'unknown' : ext === 'rs' ? RAW : GUARDED
  return FULL
}

/** `i` 处开着的引号到哪儿合上。-1 = 这一行里没合上。 */
function closing(line: string, i: number, delim: string, style: Style): number {
  for (let j = i; j < line.length; j++) {
    if (style.own !== null && line[j] === '\\') j++
    else if (line.startsWith(delim, j)) return j
  }
  return -1
}

const SPACE: Readonly<Record<string, string>> = { n: '\n', t: '\t' }

/** 摊开。认不出的写法原样报上来。 */
function unescape(raw: string, style: Style, quote: string): { text: string } | { odd: string } {
  if (style.own === null) return { text: raw }
  const own = style.own
  let odd = ''
  const text = raw.replace(/\\(.?)/gsu, (all, c: string) => {
    // shell 双引号里 `$x` 是取变量、`\$x` 才是字面的,摊平了就分不清了。
    if (style === SHELL && (c === '$' || c === '`')) odd ||= all
    if (c && (own.includes(c) || c === quote)) return c
    if (style.other === 'keep') return all
    if (!SPACE[c]) odd ||= all
    return SPACE[c] ?? ''
  })
  return odd ? { odd } : { text }
}

function escape(text: string, style: Style, quote: string, delim: string): { raw: string } | { error: string } {
  if (style.own === null) {
    if (!style.newline && text.includes('\n')) return { error: '这种字符串里放不下换行' }
    if (text.includes(delim)) return { error: `这种字符串里放不下 ${delim}` }
    return style.guards && text.endsWith('\\') ? { error: '这种字符串不能用反斜杠结尾' } : { raw: text }
  }
  // 反斜杠本来就是字面的那几种,只有后面跟着特殊字符时才要双写,`\d` 不必变成 `\\d`。
  const own = style.own
  const back = text.replace(/\\/g, (all, i: number) =>
    style.other === 'refuse' || i + 1 === text.length || own.includes(text[i + 1]) ? '\\\\' : all
  )
  const raw = back.replaceAll(quote, `\\${quote}`)
  return { raw: style.newline ? raw : raw.replace(/\n/g, '\\n').replace(/\t/g, '\\t') }
}

/**
 * `line` 里第 `at` 个字那儿的字符串。`ext` 是文件的扩展名(不带点),不在文件里给空串。
 * null = 光标不在字符串上。
 */
export function literalAt(line: string, at: number, ext: string): StringLiteral | { error: string } | null {
  let touching: StringLiteral | { error: string } | null = null
  for (let i = 0; i < line.length && i <= at; i++) {
    const quote = line[i]
    if (!'"\'`'.includes(quote)) continue
    const style = styleAt(line, i, ext)
    if (!style) continue
    const delim = quote !== '`' && line.startsWith(quote.repeat(3), i) ? quote.repeat(3) : quote
    const end = closing(line, i + delim.length, delim, style === 'unknown' ? RAW : style)
    // 没合上的那个引号当它不是:多半是注释里的撇号。
    if (end < 0) continue
    const to = end + delim.length
    if (at <= to) {
      // r"a\"b":真正收尾的不是这个引号。
      const half = style !== 'unknown' && style.guards && line[end - 1] === '\\'
      const lit = style === 'unknown' || half ? { error: '这种写法的字符串摊不开' } : open(line, i, end, delim, style, at)
      // 两个字符串挨着时,光标在里头的那个优先于只是碰着的。
      if (at > i && at < to) return lit
      touching ??= lit
    }
    i = to - 1
  }
  return touching
}

function open(line: string, from: number, end: number, delim: string, style: Style, at: number): StringLiteral | { error: string } {
  const quote = delim[0]
  const start = from + delim.length
  const all = unescape(line.slice(start, end), style, quote)
  if ('odd' in all) return { error: `里头有 ${all.odd},摊不开` }
  // 光标停在一个转义的正中间时,那半个反斜杠不算。
  const left = line.slice(start, Math.max(start, Math.min(at, end)))
  const whole = style.own === null ? left : left.replace(/(\\*)$/, (m) => m.slice(m.length % 2))
  const upto = unescape(whole, style, quote)
  return {
    from,
    to: end + delim.length,
    open: delim.length,
    text: all.text,
    at: 'text' in upto ? upto.text.length : 0,
    put: (text) => escape(text, style, quote, delim)
  }
}
