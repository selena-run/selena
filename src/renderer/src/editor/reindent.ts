// **重排缩进**(emacs 的 `C-M-\`):选中的几行,没选中就是整个文件。
//
// Monaco 自带一条同名的,但它靠每种语言的 indentationRules 干活,而 TS / Go / JSON 这些一条规则都没带:
// 按下去什么都不会发生。它的「格式化」又管得太宽,会动空格和换行。所以自己数括号。
//
// 规矩:**拿不准的不动。** 括号里的内容、`case` 底下的内容该缩多少是定死的;一句话断成几行时第二行
// 往后缩多少各人有各人的写法,跟着这句话的第一行一起平移。多行字符串里头一个字都不碰。
// 认不了的({@link BRACED} 之外的、夹着 JSX 标签的)整段不动,说一声。

import type * as monacoNs from 'monaco-editor'

type Editor = monacoNs.editor.IStandaloneCodeEditor
type Model = monacoNs.editor.ITextModel

/**
 * 认得的语言。每一种都拿排好的源码量过,重排一遍只有万分之一的行会变。没量过、或者量出来会乱动的
 * (Swift 的 `case`、C++ 不缩进的 `namespace`)不放进来 —— 说一声没动,好过把排好的改乱。
 */
const BRACED: ReadonlySet<string> = new Set(['typescript', 'javascript', 'json', 'css', 'go'])

/**
 * Monaco 的分词,编辑器挂上的时候取来。⚠️ 别改成静态引入:这个文件在启动那一包里
 * (录宏那边要用 emacs-keys.ts),而 Monaco 那几兆要等真打开文件才装。
 */
let tokenize: typeof monacoNs.editor.tokenize | null = null
export function loadTokenizer(): void {
  void import('../monaco').then((m) => (tokenize = m.default.editor.tokenize))
}

/** 一行。 */
export interface CodeLine {
  /** 现在缩进到第几列。 */
  indent: number
  /** 去掉缩进的代码:注释成了空格,字符串成了引号。空的 = 空行,或者整行都是注释({@link note})。 */
  code: string
  note?: boolean
  /** 一开头就在多行字符串 / 多行注释里头。 */
  inside?: 'string' | 'comment'
  /** 不许动:没选中它。 */
  keep?: boolean
}

/** 一层括号(最外面那层没有括号)。 */
interface Frame {
  open: string
  /** 开括号在第几行。 */
  line: number
  /** 那一行原来缩多少、现在缩多少。 */
  from: number
  to: number
  /** 开括号后面同一行还有字:里面的行跟着那一行平移,不强求正好一格。 */
  loose: boolean
  /** 那一行拿 `?` `|` 这些开头:连右括号那一行也跟着平移(`? [` 的 `]` 常常对齐 `[`)。 */
  hung: boolean
  /** 是 `if (`、`for (`、`while (` 的那个括号。 */
  cond: boolean
  /** 正在 `case …:` 底下:那一行现在缩多少。 */
  label: number | null
  /** 正说着的这一句,第一行在哪儿。 */
  stmt: { from: number; to: number; text: string } | null
  /** 这一层上一行的代码,它是不是接着上一句说的。 */
  prev: string
  more: boolean
  /** 上一行是不带花括号的 `if (…)`:它缩多少,身子就再多一格。 */
  body: number | null
}

/** 拿这些开头的,是接着上一行说;上一行拿这些收尾的,也是。斜杠不算:行首行尾的多半是正则。 */
const LEAD = /^(?:\.(?!\.\.)|[?:=%^&|<>*]|\+(?!\+)|-(?!-)|(?:instanceof|in|as|satisfies|extends|implements|throws|where)\s+[\w({'"])/
const TRAIL = /(?:(?<!\+)\+|(?<!-)-|(?<!\w)\?|[=*%&|^:<.]|=>|(?<![.\w])(?:extends|implements|in|of|instanceof|as|new|await))$/
const LABEL = /^(?:case\b.*|default\s*|public\s*|private\s*|protected\s*):(?![:=])/
/** 逗号后面换行也还是同一句的。 */
const LISTY = /^(?:export\s+)?(?:const|let|var|val|if|guard|while|for)\b/
const COND = /(?:^|\)\s*|\belse\s+)(?:if|for|while)\b[^(]*\($/
const CLASS = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface)\b/
const BARE = /(?:^|[\s}])(?:else|do)$/
/** JS 的正则。Monaco 的分词认不出方括号里带斜杠的那种,里面的半个括号会混进来 —— 补认一遍。 */
const REGEXP = /(?<=(?:^|[=(,:[!&|?{};]|=>|\breturn)\s*)\/(?![*/ ])(?:[^\\/[]|\\.|\[(?:[^\]\\]|\\.)*\])+\/[a-z]*/g

/** 每一行该缩到第几列。`unit` = 一格几列。括号对不上的给 null。 */
export function indentsFor(lines: readonly CodeLine[], unit: number, lang: string): number[] | null {
  const css = lang === 'css' // 选择器会拿 `.` `>` `:` 开头
  const go = lang === 'go' // 行尾没说完才接着说:拿 `*` `<-` 开头的都是新的一句
  const fresh = { loose: false, hung: false, cond: false, label: null, stmt: null, prev: '', more: false, body: null }
  const stack: Frame[] = [{ ...fresh, open: '', line: -1, from: 0, to: -unit }]
  const top = (): Frame => stack[stack.length - 1]
  const inner = (f: Frame): number => (f.label ?? f.to) + unit
  const out = lines.map((l) => l.indent)
  let notes: number[] = [] // 整行的注释:和下一行代码原来对齐的,跟着它走(右括号不算,它前面的注释说的是里面的事)
  let from = 0 // 多行注释从哪一行起的头
  const tails: [line: number, from: number][] = []

  let torn = false
  /**
   * 合上一层。对不上的:这一行里刚开的那些当成认错了(正则里的半个 `[` 会混进来),扔掉再对;还不行就是真对不上。
   */
  const close = (ch: string, line: number): Frame | null => {
    const open = '([{'[')]}'.indexOf(ch)]
    let k = stack.length - 1
    while (k > 0 && stack[k].open !== open && stack[k].line === line) k--
    if (k > 0 && stack[k].open === open) return stack.splice(k)[0]
    torn = true
    return null
  }

  /** 新的一行(不是右括号开头的)该缩到哪儿,顺便记下它是新起的一句还是接着说。 */
  const place = (f: Frame, { indent, code }: CodeLine): number => {
    const went = f.more
    f.more = false
    let want = (f.loose || f.hung) && indent >= f.from + (code[0] === '>' ? 0 : 1) ? f.to + indent - f.from : inner(f)
    if (f.open === '{' && !css && (LABEL.test(code) || (go && /^(?:case\b|\w+:$)/.test(code)))) {
      const rel = indent - f.from
      want = f.to + (rel === 0 || rel === unit ? rel : go ? 0 : unit)
      f.label = want
    } else if (f.body !== null && code[0] !== '{') want = f.body + unit
    else if (f.stmt && !LABEL.test(f.prev)) {
      const rel = indent - f.stmt.from
      const hard = css
        ? f.prev.endsWith(':')
        : TRAIL.test(f.prev) ? !go || !/[:\w]$/.test(f.prev) : !go && LEAD.test(code) && !/[,;{]$/.test(f.prev)
      const soft = css ? !/[;{}]$/.test(f.prev) : f.prev.endsWith(',') && (went || LISTY.test(f.stmt.text))
      // 圆括号、方括号里的几行可以对齐着写,花括号里的不行;一串 `.a()` `.b()` 自己也是对齐的
      const flush = f.open === '(' || f.open === '[' || code[0] === '>' || LEAD.test(f.stmt.text)
      if (rel > 0 ? hard || soft : hard && !flush) {
        f.more = true
        return f.stmt.to + (rel > 0 ? rel : unit)
      }
    }
    f.stmt = { from: indent, to: want, text: code }
    return want
  }

  lines.forEach((line, i) => {
    const { indent, code, keep, inside } = line
    if (inside !== 'comment') from = i
    else if (!keep) tails.push([i, from])
    if (!code) {
      if (!line.note || inside) return
      if (!keep) out[i] = inner(top())
      notes.push(i)
      return
    }
    const closers = /^[)\]}\s]*/.exec(code)?.[0] ?? ''
    const shut = [...closers].flatMap((ch) => (ch.trim() ? (close(ch, i) ?? []) : []))
    let last = shut.at(-1)
    const f = top()
    if (!inside) {
      const [s] = shut // 一连几个右括号,对齐的是第一个
      const want = s ? s.to + (s.hung ? Math.max(0, indent - s.from) : 0) : place(f, line)
      if (!keep) out[i] = want
      else if (f.stmt && !s && !f.more) f.stmt.to = indent
      if (!s) for (const n of notes) if (!lines[n].keep && lines[n].indent === indent) out[n] = out[i]
    }
    notes = []
    f.body = null

    const hung = !css && !go && LEAD.test(code)
    for (let j = closers.length; j < code.length; j++) {
      const ch = code[j]
      if ('([{'.includes(ch)) {
        const [loose, cond] = [!!code.slice(j + 1).trim(), COND.test(code.slice(0, j + 1))]
        // `if (a &&\n    b) {`、`class A\n  implements B {`、Go 的 `if a &&\n\t\tb {`:花括号里的跟着开头那一行,不跟着第二行
        const said = top().stmt
        const begun = go || CLASS.test(said?.text ?? '') ? said : null
        const base = ch === '{' && !loose ? (begun ?? (last && last.line < i && !shut.includes(last) ? last : null)) : null
        stack.push({ ...fresh, open: ch, line: i, from: base?.from ?? indent, to: base?.to ?? out[i], loose, hung: hung && !base, cond })
        last = undefined
      } else if (')]}'.includes(ch)) last = close(ch, i) ?? last
    }
    const now = top()
    now.prev = code.trimEnd()
    if (last?.cond && now.prev.endsWith(')')) now.body = last.to
    else if (BARE.test(now.prev)) now.body = out[i]
  })
  if (torn) return null
  // 多行注释后面那几行和第一行一起平移,里面的排版不动
  for (const [i, head] of tails) out[i] = Math.max(0, lines[i].indent + out[head] - lines[head].indent)
  return out
}

/**
 * 读过一个词,记下反引号字符串读到哪儿了。光看分词认不出「这一行还在字符串里」:行首的 `${` 和行尾的 `}` 都算代码。
 * `nest` 最里面那层:-1 = 在它的字里,别的数 = 在 `${ }` 的代码里、里头还有几个花括号没合上。
 */
function readTicks(nest: number[], part: string, type: string): void {
  if (/^comment|^regexp|escape/.test(type)) return
  const string = type.startsWith('string')
  if (string && nest.at(-1) !== -1 && part[0] !== '`') return // 引号里的反引号
  for (const ch of part) {
    const top = nest.at(-1)
    if (string) {
      if (ch !== '`') continue
      if (top === -1) nest.pop()
      else nest.push(-1)
    } else if (top !== undefined && ch === '{') {
      if (top === -1) nest.push(0)
      else nest[nest.length - 1] = top + 1
    } else if (top !== undefined && ch === '}') {
      if (top > 0) nest[nest.length - 1] = top - 1
      else nest.pop()
    }
  }
}

/** 选中的最后一行要是注释,它跟着下面那行代码走 —— 往下最多找这么多行。 */
const PEEK = 50

/**
 * 从头读到第 `last` 行,再多读到下一行代码。前面没选中的也要读:这几行该缩多少看的是它们外面那层括号。
 */
function read(model: Model, tokens: typeof monacoNs.editor.tokenize, first: number, last: number): CodeLine[] {
  const lang = model.getLanguageId()
  const { tabSize } = model.getOptions()
  const text = model.getLinesContent().slice(0, last + PEEK)
  let open: CodeLine['inside']
  const nest: number[] = []
  const lines = tokens(text.join('\n'), lang).map((parts, n): CodeLine => {
    const line = text[n]
    const lead = line.length - line.trimStart().length
    const kinds = parts.map(({ type }) => (/^comment/.test(type) ? 'comment' : /^(?:string|regexp)/.test(type) ? 'string' : undefined))
    // 反引号的数过;别的(CSS 的引号)看行首:空白就算字符串、或者不是引号,一定是上一行没说完的
    const text0 = nest.at(-1) === -1 || (kinds[0] === 'string' && (lead > 0 || !/^['"`/]/.test(line)))
    const inside = text0 ? 'string' : open === 'comment' && (!line.trim() || kinds[0] === 'comment') ? 'comment' : undefined
    let code = ''
    parts.forEach(({ offset, type }, i) => {
      const part = line.slice(offset, parts[i + 1]?.offset)
      code += kinds[i] ? (kinds[i] === 'comment' ? ' ' : '"').repeat(part.length) : part
      readTicks(nest, part, type)
    })
    if (/script$/.test(lang))
      for (const m of line.matchAll(REGEXP))
        if (code[m.index] === '/') code = code.slice(0, m.index) + '"'.repeat(m[0].length) + code.slice(m.index + m[0].length)
    if (line.trim()) {
      open = kinds[kinds.length - 1]
      // 单行的注释、收了尾的 `/* */` 不往下一行接
      const note = line.slice(code.trimEnd().length)
      if (open === 'comment' && (line.trimEnd().endsWith('*/') || !(inside === 'comment' || note.includes('/*')))) open = undefined
    }
    return {
      indent: columns(line.slice(0, lead), tabSize),
      code: code.slice(lead).trimEnd(),
      note: !!line.trim() && !code.trim(),
      inside,
      keep: n + 1 < first || n >= last
    }
  })
  const next = lines.findIndex((l, n) => n >= last && l.code)
  return lines.slice(0, next < 0 ? last : next + 1)
}

/** JSX 标签:收尾的,和开头的(`<T>(…)`、`<T extends …>` 是泛型)。 */
const TAG = /<\/|\/>|(?:^|[(=?:&|>,{]|\breturn)\s*<[A-Za-z][\w.]*(?:$|>(?!\()|\s+(?!extends\b))/

/** 选中的几行里有没有 JSX。只选了标签的一截也算:从包着它们的那个括号往下看,前面有没有标签起了头。 */
function hasTag(lines: readonly CodeLine[], first: number): boolean {
  let depth = 0
  let from = first - 1
  let head = ''
  scan: for (let i = first - 2; i >= 0; i--) {
    const { code } = lines[i]
    for (let j = code.length - 1; j >= 0; j--) {
      if (')]}'.includes(code[j])) depth++
      else if ('([{'.includes(code[j]) && --depth < 0) {
        from = i + 1
        head = code.slice(j)
        break scan
      }
    }
  }
  return TAG.test(head) || lines.slice(from).some((l) => TAG.test(l.code))
}

const columns = (lead: string, tab: number): number => {
  let n = 0
  for (const ch of lead) n += ch === '\t' ? tab - (n % tab) : 1
  return n
}

/** 重排,返回要说的那一句。只读的由调用方先挡掉。 */
export function reindent(editor: Editor): string {
  const model = editor.getModel()
  const sel = editor.getSelection()
  if (!model || !sel || !BRACED.has(model.getLanguageId())) return '这种文件的缩进规则还不认识,没动'
  if (!tokenize) return '编辑器还没准备好,再按一次'
  const { tabSize, indentSize, insertSpaces } = model.getOptions()
  const first = sel.isEmpty() ? 1 : sel.startLineNumber
  const last = sel.isEmpty() ? model.getLineCount() : sel.endLineNumber - (sel.endColumn === 1 ? 1 : 0)
  const lines = read(model, tokenize, first, last)
  if (/script$/.test(model.getLanguageId()) && hasTag(lines, first)) return '这里面有 JSX 标签,缩进规则认不全,没动'
  const blank = (cols: number): string =>
    insertSpaces ? ' '.repeat(cols) : '\t'.repeat(Math.floor(cols / tabSize)) + ' '.repeat(cols % tabSize)
  const wants = indentsFor(lines, indentSize, model.getLanguageId())
  if (!wants) return '括号对不上,没动'
  const edits = wants.flatMap((want, i) => {
    if (want === lines[i].indent || !model.getLineLength(i + 1)) return []
    const end = model.getLineFirstNonWhitespaceColumn(i + 1) || model.getLineMaxColumn(i + 1)
    return [{ range: { startLineNumber: i + 1, startColumn: 1, endLineNumber: i + 1, endColumn: end }, text: blank(want) }]
  })
  if (!edits.length) return '缩进都是对的'
  editor.executeEdits('emacs', edits)
  return `重排了 ${edits.length} 行`
}
