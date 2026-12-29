// **草稿纸的语法高亮** —— 自动猜一眼贴进来的这段文字像哪种语言,给它上色。
//
// ⚠️ 这不是 Monaco,故意的:文件头那份规格书写得很清楚——`dotspacemacs-scratch-mode
// 'text-mode`,**不上 Monaco**。真正的编辑器语义(补全、诊断、折叠、LSP)都不该长在这张纸上,
// 那会让它从"随手记一笔"变成"第二个编辑器"。高亮走的是另一条轻得多的路子:纯函数猜语言、
// 纯函数切词,渲染层(scratch.tsx)拿切好的词铺一层只读的背景字,真正的 `<textarea>` 叠在
// 上面、文字设成透明——用户看到的"高亮"其实是背景,敲字用的还是原生 textarea,光标、选区、
// 输入法、撤销栈一个都没被替换掉。
//
// ⚠️ 猜错语言 / 切错词的后果**只是颜色不对**,不影响任何一个字——这条工具只读不写。
// 正因如此,启发式可以放心地"大多数时候猜对"而不必"每次都对"。

export type ScratchLang =
  'json' | 'yaml' | 'shell' | 'sql' | 'python' | 'js' | 'html' | 'markdown' | 'text'

/** 给草稿纸抬头那枚小徽章用的显示名。`text` 不显示徽章(见 scratch.tsx)。 */
export const SCRATCH_LANG_LABELS: Record<ScratchLang, string> = {
  json: 'JSON',
  yaml: 'YAML',
  shell: 'Shell',
  sql: 'SQL',
  python: 'Python',
  js: 'JS',
  html: 'HTML',
  markdown: 'Markdown',
  text: ''
}

function looksLikeJson(s: string): boolean {
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}

function scoreHtml(s: string): number {
  let sc = 0
  if (/^<!DOCTYPE html/i.test(s)) sc += 5
  if (/<\/[a-zA-Z][\w-]*>/.test(s)) sc += 3
  if (/<[a-zA-Z][\w-]*(\s[^>]*)?\/?>/.test(s)) sc += 1
  return sc
}

function scoreYaml(s: string, lines: string[]): number {
  let sc = 0
  if (/^---\s*$/m.test(s)) sc += 2
  const kvLike = lines.filter((l) => /^\s*[\w.-]+:(\s|$)/.test(l) || /^\s*-\s/.test(l)).length
  if (lines.length && kvLike / lines.length > 0.6) sc += 3
  return sc
}

function scoreShell(s: string, lines: string[]): number {
  let sc = 0
  if (/^#!.*\b(bash|sh|zsh|dash)\b/.test(lines[0] ?? '')) sc += 5
  if (/\$\{[\w:#=/.-]+\}/.test(s)) sc += 1
  if (/\$\([^)]+\)/.test(s)) sc += 1
  if (/\bif\s*\[\s.+\]\s*;\s*then\b/.test(s)) sc += 2
  if (
    /^\s*(export|source|echo|cd|grep|sed|awk|curl|sudo|chmod|chown|mkdir|systemctl|docker|kubectl)\b/m.test(
      s
    )
  ) {
    sc += 2
  }
  return sc
}

function scoreSql(s: string): number {
  let sc = 0
  if (/\b(select|insert\s+into|update|delete\s+from|create\s+table|alter\s+table)\b/i.test(s))
    sc += 3
  if (/\bfrom\b/i.test(s) && /\bselect\b/i.test(s)) sc += 2
  if (/;\s*$/m.test(s)) sc += 1
  return sc
}

function scorePython(s: string, lines: string[]): number {
  let sc = 0
  if (/^\s*def\s+\w+\(.*\)\s*:/m.test(s)) sc += 3
  if (/^\s*(import|from)\s+\w/m.test(s)) sc += 1
  if (/:\s*$/m.test(s)) sc += 1
  if (/\bprint\(/.test(s)) sc += 1
  if (/\belif\b/.test(s)) sc += 1
  if (lines.some((l) => /;\s*$/.test(l))) sc -= 2 // Python 不常用分号收尾,出现就该扣分
  return sc
}

function scoreJs(s: string): number {
  let sc = 0
  if (/\b(function|const|let|var)\s+\w+/.test(s)) sc += 1
  if (/=>/.test(s)) sc += 1
  if (/\bimport\b.*\bfrom\b|\brequire\(/.test(s)) sc += 2
  if (/;\s*$/m.test(s)) sc += 1
  if (/\bconsole\.\w+\(/.test(s)) sc += 1
  return sc
}

function scoreMarkdown(s: string, lines: string[]): number {
  let sc = 0
  if (lines.some((l) => /^#{1,6}\s+\S/.test(l))) sc += 2
  if (lines.some((l) => /^[-*]\s+\S/.test(l))) sc += 1
  if (/\*\*[^*]+\*\*/.test(s)) sc += 1
  if (/```/.test(s)) sc += 2
  return sc
}

/**
 * 打分制:每种语言一个启发式分数,挑最高分的那个——但得过一个门槛(2 分),
 * 否则宁可认怂说「这是纯文本」,也不要硬凑一个不像样的高亮。
 */
export function detectLanguage(input: string): ScratchLang {
  const s = input.trim()
  if (!s) return 'text'
  // JSON 走独立判据(能不能被 JSON.parse 认出来),不进打分——它要么是、要么不是,
  // 没有"像不像"这一说,而且先判它能顺手把"这明明是个对象/数组"从 YAML 的打分里排除掉
  // (下面 scoreYaml 不需要再专门减分防 JSON 误判)。
  if ((s.startsWith('{') || s.startsWith('[')) && looksLikeJson(s)) return 'json'
  const lines = s.split('\n').filter((l) => l.trim() !== '')
  const scores: Array<[ScratchLang, number]> = [
    ['html', scoreHtml(s)],
    ['yaml', scoreYaml(s, lines)],
    ['shell', scoreShell(s, lines)],
    ['sql', scoreSql(s)],
    ['python', scorePython(s, lines)],
    ['js', scoreJs(s)],
    ['markdown', scoreMarkdown(s, lines)]
  ]
  scores.sort((a, b) => b[1] - a[1])
  const [lang, top] = scores[0]
  return top >= 2 ? lang : 'text'
}

// ── 切词 ──────────────────────────────────────────────────────────────────────

export interface Token {
  text: string
  /** 空串 = 普通文字,不上色(渲染层看到空串就不包 `<span>`)。 */
  cls: 'kw' | 'str' | 'num' | 'com' | 'tag' | 'attr' | 'heading' | 'bullet' | 'bold' | 'code' | ''
}

interface LangSpec {
  lineComment?: string
  strings: string[]
  keywords: Set<string>
  caseInsensitiveKeywords?: boolean
}

const SHELL_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'function',
  'in',
  'return',
  'export',
  'local',
  'readonly',
  'declare',
  'echo',
  'exit',
  'break',
  'continue'
])

const SQL_KEYWORDS = new Set([
  'select',
  'insert',
  'into',
  'update',
  'delete',
  'from',
  'where',
  'join',
  'left',
  'right',
  'inner',
  'outer',
  'on',
  'group',
  'by',
  'order',
  'having',
  'limit',
  'offset',
  'create',
  'table',
  'alter',
  'drop',
  'index',
  'view',
  'as',
  'distinct',
  'union',
  'all',
  'not',
  'null',
  'default',
  'primary',
  'key',
  'foreign',
  'references',
  'and',
  'or',
  'in',
  'like',
  'between',
  'is',
  'values',
  'set'
])

const PYTHON_KEYWORDS = new Set([
  'def',
  'class',
  'import',
  'from',
  'as',
  'return',
  'if',
  'elif',
  'else',
  'for',
  'while',
  'in',
  'is',
  'not',
  'and',
  'or',
  'True',
  'False',
  'None',
  'try',
  'except',
  'finally',
  'raise',
  'with',
  'lambda',
  'yield',
  'break',
  'continue',
  'pass',
  'global',
  'nonlocal',
  'assert',
  'del',
  'async',
  'await'
])

const JS_KEYWORDS = new Set([
  'function',
  'const',
  'let',
  'var',
  'return',
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'break',
  'continue',
  'class',
  'extends',
  'new',
  'this',
  'super',
  'import',
  'export',
  'from',
  'as',
  'default',
  'try',
  'catch',
  'finally',
  'throw',
  'typeof',
  'instanceof',
  'of',
  'async',
  'await',
  'yield',
  'null',
  'undefined',
  'true',
  'false',
  'void',
  'delete',
  'interface',
  'type',
  'enum'
])

const LANG_SPECS: Partial<Record<ScratchLang, LangSpec>> = {
  json: { strings: ['"'], keywords: new Set(['true', 'false', 'null']) },
  yaml: {
    lineComment: '#',
    strings: ['"', "'"],
    keywords: new Set(['true', 'false', 'null', 'yes', 'no'])
  },
  shell: { lineComment: '#', strings: ['"', "'"], keywords: SHELL_KEYWORDS },
  sql: {
    lineComment: '--',
    strings: ["'"],
    keywords: SQL_KEYWORDS,
    caseInsensitiveKeywords: true
  },
  python: { lineComment: '#', strings: ['"', "'"], keywords: PYTHON_KEYWORDS },
  js: { lineComment: '//', strings: ['"', "'", '`'], keywords: JS_KEYWORDS }
}

const isWordChar = (c: string | undefined): boolean => !!c && /[A-Za-z0-9_]/.test(c)

/** 一般"代码形状"的语言(json/yaml/shell/sql/python/js)共用同一套按行扫描的切词器。 */
function tokenizeGenericLine(line: string, spec: LangSpec): Token[] {
  const out: Token[] = []
  const n = line.length
  let i = 0
  while (i < n) {
    if (spec.lineComment && line.startsWith(spec.lineComment, i)) {
      out.push({ text: line.slice(i), cls: 'com' })
      break
    }
    const c = line[i]
    if (spec.strings.includes(c)) {
      let j = i + 1
      while (j < n && line[j] !== c) {
        if (line[j] === '\\' && j + 1 < n) j += 1
        j += 1
      }
      j = Math.min(j + 1, n)
      out.push({ text: line.slice(i, j), cls: 'str' })
      i = j
      continue
    }
    if (/[0-9]/.test(c) && !isWordChar(line[i - 1])) {
      let j = i
      while (j < n && /[0-9.]/.test(line[j])) j += 1
      out.push({ text: line.slice(i, j), cls: 'num' })
      i = j
      continue
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i
      while (j < n && isWordChar(line[j])) j += 1
      const word = line.slice(i, j)
      const key = spec.caseInsensitiveKeywords ? word.toLowerCase() : word
      out.push({ text: word, cls: spec.keywords.has(key) ? 'kw' : '' })
      i = j
      continue
    }
    // 标点原样吐出,尽量把连续的一串标点合并成一个 token,少生成几个 span。
    let j = i + 1
    while (
      j < n &&
      !/[A-Za-z_0-9"'`]/.test(line[j]) &&
      !(spec.lineComment && line.startsWith(spec.lineComment, j))
    ) {
      j += 1
    }
    out.push({ text: line.slice(i, j), cls: '' })
    i = j
  }
  return out
}

/** HTML/XML:单独处理,标签名、属性名、属性值(字符串)、注释各上各的色,标签外的文本不上色。 */
function tokenizeHtmlLine(line: string): Token[] {
  const out: Token[] = []
  const n = line.length
  let i = 0
  while (i < n) {
    if (line.startsWith('<!--', i)) {
      const end = line.indexOf('-->', i)
      const j = end === -1 ? n : end + 3
      out.push({ text: line.slice(i, j), cls: 'com' })
      i = j
      continue
    }
    if (line[i] === '<') {
      const m = /^<\/?[a-zA-Z][\w-]*/.exec(line.slice(i))
      if (m) {
        out.push({ text: m[0], cls: 'tag' })
        i += m[0].length
        while (i < n && line[i] !== '>') {
          if (line[i] === ' ') {
            out.push({ text: ' ', cls: '' })
            i += 1
            continue
          }
          const attrM = /^[a-zA-Z][\w-]*/.exec(line.slice(i))
          if (attrM) {
            out.push({ text: attrM[0], cls: 'attr' })
            i += attrM[0].length
            if (line[i] === '=') {
              out.push({ text: '=', cls: '' })
              i += 1
              const q = line[i]
              if (q === '"' || q === "'") {
                let j = i + 1
                while (j < n && line[j] !== q) j += 1
                j = Math.min(j + 1, n)
                out.push({ text: line.slice(i, j), cls: 'str' })
                i = j
              }
            }
            continue
          }
          // 认不出的字符(比如自闭合的 `/`)原样吐出,别卡死在这儿。
          out.push({ text: line[i], cls: '' })
          i += 1
        }
        if (line[i] === '>') {
          out.push({ text: '>', cls: 'tag' })
          i += 1
        }
        continue
      }
    }
    let j = i
    while (j < n && line[j] !== '<') j += 1
    if (j === i) j += 1 // 单独一个 `<` 没配上标签形状,当文字吐出去,别死循环
    out.push({ text: line.slice(i, j), cls: '' })
    i = j
  }
  return out
}

/** Markdown:标题整行一个色;列表项符号单独一色;行内 `` `code` `` 和 `**bold**` 各自识别。 */
function tokenizeMarkdownInline(text: string): Token[] {
  const out: Token[] = []
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), cls: '' })
    out.push({ text: m[0], cls: m[0].startsWith('`') ? 'code' : 'bold' })
    last = m.index + m[0].length
  }
  if (last < text.length) out.push({ text: text.slice(last), cls: '' })
  if (!out.length) out.push({ text: '', cls: '' })
  return out
}

function tokenizeMarkdownLine(line: string): Token[] {
  if (/^#{1,6}\s+\S/.test(line)) return [{ text: line, cls: 'heading' }]
  const bullet = /^(\s*[-*]\s+)(.*)$/.exec(line)
  if (bullet) return [{ text: bullet[1], cls: 'bullet' }, ...tokenizeMarkdownInline(bullet[2])]
  return tokenizeMarkdownInline(line)
}

export function tokenizeLine(line: string, lang: ScratchLang): Token[] {
  if (lang === 'text') return [{ text: line, cls: '' }]
  if (lang === 'html') return tokenizeHtmlLine(line)
  if (lang === 'markdown') return tokenizeMarkdownLine(line)
  const spec = LANG_SPECS[lang]
  if (!spec) return [{ text: line, cls: '' }]
  return tokenizeGenericLine(line, spec)
}

/** 按行切好——渲染层(scratch.tsx)拿这个数组铺背景,`\n` 由渲染层自己在行间补。 */
export function highlightLines(text: string, lang: ScratchLang): Token[][] {
  return text.split('\n').map((line) => tokenizeLine(line, lang))
}
