// md 预览 / 聊天里代码块的语法高亮(2026-12-12)。
//
// ── 配色怎么跟皮 ────────────────────────────────────────────────────────────────────────
// shiki 的主题里**一个具体颜色都没有**:每类 token 的前景写的是 `var(--hl-*)`(shiki 允许任意
// CSS 颜色串,它自带的 css-variables 主题就是这么做的)。`--hl-*` 落成什么色由 styles.css 按
// `<html data-code-palette>` 决定(见 skins/code-palette.ts):
//   · 皮自带整套 `--code-*` → 就是那套(和编辑器里 Monaco 同一张色表);
//   · 没有 → Monaco 内置 vs / vs-dark 的色;
//   · 正文被钉成纸面(`data-md-theme`)→ GitHub 的语法色。
// 于是换皮/换明暗**不用重新着色**:span 上的 `var()` 自己跟着变。
//
// scope 分类对着 skins/monaco-theme.ts 的 rules 表抄:同一类东西在编辑器里是什么色,这里就是
// 什么色。比稿页
// 用的是同一张表,改这里要一起改那边。
//
// ── 为什么是 shiki + JS 正则引擎 ──────────────────────────────────────────────────────────
// · TextMate 语法(和 VS Code 同源),比 highlight.js / Prism 的分词细得多:皮的那 9 档色才分得出来。
// · JS 引擎而不是 oniguruma:省掉 wasm(~600 KB)和异步实例化;`forgiving` 让个别它翻译不了的
//   正则被跳过而不是整门语言报错(那几处退成素色,可读)。
// · 语法按需 `import()`:每门语言是自己的 chunk,文档里出现了才拉。核心本身也只在第一次遇到
//   带语言的代码块时才被拉进来(这整个文件都由调用方动态 import)。
import { createHighlighterCore, type HighlighterCore, type ThemeRegistration, type ThemedToken } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { bundledLanguagesInfo } from 'shiki/langs'
import { DIAGRAM_LANG } from './diagram-langs'

const V = (k: string): string => `var(--hl-${k})`

/** TextMate scope → `--hl-*` 档。档名就是 `--code-*` 的后缀(bg/fg 之外的那 9 个语法色)。 */
export const SCOPES: Record<string, string[]> = {
  comment: ['comment', 'punctuation.definition.comment'],
  keyword: [
    'keyword',
    'storage.type',
    'storage.modifier',
    'keyword.control',
    'keyword.operator.new',
    'keyword.operator.expression',
    'keyword.operator.word',
    'keyword.operator.logical.python',
    'constant.language',
    'variable.language',
    'entity.name.tag'
  ],
  string: ['string', 'punctuation.definition.string', 'string.template', 'markup.inline.raw'],
  regexp: [
    'string.regexp',
    'constant.character.escape',
    'constant.other.character-class',
    'meta.decorator',
    'punctuation.decorator',
    'entity.name.function.decorator'
  ],
  number: ['constant.numeric', 'constant.other', 'support.constant'],
  type: [
    'entity.name.type',
    'support.type',
    'entity.name.class',
    'support.class',
    'entity.other.inherited-class',
    'entity.name.namespace',
    'entity.other.attribute-name',
    'support.type.primitive'
  ],
  func: [
    'entity.name.function',
    'support.function',
    'meta.function-call entity.name.function',
    'entity.name.command',
    'support.type.property-name',
    'entity.name.tag.yaml'
  ],
  // shell 的参数(`REGION=b`)在 TextMate 里是 string.unquoted.argument —— 编辑器里它是素色,这里也素色
  fg: [
    'variable',
    'variable.parameter',
    'variable.other',
    'meta.object-literal.key',
    'support.variable',
    'string.unquoted.argument'
  ],
  punct: [
    'punctuation',
    'keyword.operator',
    'meta.brace',
    'punctuation.separator',
    'punctuation.terminator',
    'punctuation.accessor'
  ],
  invalid: ['invalid', 'invalid.illegal']
}

const THEME_NAME = 'selena-hl'
const THEME: ThemeRegistration = {
  name: THEME_NAME,
  type: 'light', // 只影响 shiki 自己的默认值;所有颜色都是 var(),明暗由 CSS 定
  colors: { 'editor.foreground': V('fg'), 'editor.background': V('bg') },
  settings: [
    { settings: { foreground: V('fg'), background: V('bg') } },
    ...Object.entries(SCOPES).map(([k, scope]) => ({ scope, settings: { foreground: V(k) } })),
    { scope: ['markup.bold'], settings: { fontStyle: 'bold' } },
    { scope: ['markup.italic'], settings: { fontStyle: 'italic' } }
  ]
}

/** 不着色的语言:图(另有渲染器接手,见 mermaid-blocks / svgbob-blocks)和显式说「纯文本」的。 */
const SKIP = new Set(['mermaid', 'svgbob', 'bob', ...Object.keys(DIAGRAM_LANG), 'text', 'txt', 'plain', 'plaintext', 'ascii', 'ansi'])

/**
 * 超过这么多字就不着色,原样素色。代价是 O(n) 的同步分词 + 每个 token 一个 span;
 * 一份 10 万字的代码块 ≈ 几万个节点,再大就是拿卡顿换颜色,不值。
 */
export const MAX_CHARS = 100_000
/** 单行超过这么长(压缩过的 JS/JSON)后面就不分词了 —— shiki 会把那一行剩下的部分当一个素色 token。 */
const MAX_LINE = 2_000

type LangInfo = (typeof bundledLanguagesInfo)[number]
let langIndex: Map<string, LangInfo> | null = null
function langInfo(name: string): LangInfo | undefined {
  if (!langIndex) {
    langIndex = new Map()
    for (const info of bundledLanguagesInfo) {
      langIndex.set(info.id.toLowerCase(), info)
      for (const a of info.aliases ?? []) langIndex.set(a.toLowerCase(), info)
    }
  }
  return langIndex.get(name.toLowerCase())
}

/**
 * 代码块声明的语言 → 能着色的 shiki 语言 id;`null` = 不着色(没声明 / 在 SKIP 里 / shiki 不认识)。
 * 只认 info string 的第一个词(```ts title="x" 那种),大小写不敏感。
 */
export function resolveLang(declared: string | null | undefined): string | null {
  const name = (declared ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  if (!name || SKIP.has(name)) return null
  return langInfo(name)?.id ?? null
}

/** `<code class="language-ts">` → 'ts'(原样,未解析)。 */
export function declaredLangOf(code: Element): string | null {
  for (const c of code.classList) if (c.startsWith('language-')) return c.slice('language-'.length)
  return null
}

let core: Promise<HighlighterCore> | null = null
let ready: HighlighterCore | null = null
const loaded = new Set<string>()
const loading = new Map<string, Promise<boolean>>()

function highlighter(): Promise<HighlighterCore> {
  core ??= createHighlighterCore({
    themes: [THEME],
    langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true })
  }).then((h) => (ready = h))
  return core
}

/**
 * 确保某门语言能同步着色。返回 false = 加载失败(chunk 拉不到之类),调用方就别再等它。
 * 同一门语言并发调用只拉一次。
 */
export function ensureLang(id: string): Promise<boolean> {
  if (loaded.has(id)) return Promise.resolve(true)
  let p = loading.get(id)
  if (!p) {
    const info = langInfo(id)
    p = info
      ? Promise.all([highlighter(), info.import()])
          .then(async ([h, mod]) => {
            await h.loadLanguage(mod.default)
            loaded.add(id)
            return true
          })
          .catch((err) => {
            console.warn('[code-highlight] 语法加载失败', id, err)
            return false
          })
      : Promise.resolve(false)
    loading.set(id, p)
  }
  return p
}

/** 这门语言现在能不能**同步**着色(聊天那边按它决定这一帧出彩色还是先出素色)。 */
export function isLangReady(id: string): boolean {
  return ready !== null && loaded.has(id)
}

export type HlToken = { text: string; color?: string; fontStyle?: number }
/** 一行一个数组。行与行之间的换行符不在 token 里,渲染时补。 */
export type HlLines = HlToken[][]

/**
 * 同步分词。语言没就绪、太大、或者分出来的字拼不回原文 → `null`(调用方原样留素色)。
 *
 * 最后那道「拼回原文」是保险丝:着色只许换颜色,一个字都不许多、不许少。代码块里的文字是要被
 * 复制走的(聊天 CopyButton 读的是 innerText),shiki 某个版本要是吞了个 `\r` 或者 tab,
 * 宁可不着色也不能让用户复制到一份和原文不同的代码。
 */
export function tokenize(code: string, id: string): HlLines | null {
  if (!ready || !loaded.has(id) || code.length > MAX_CHARS) return null
  // 末尾那个换行是 md 渲染器补的(每个代码块都以 \n 结尾);留着它 shiki 会多吐一行空行。
  const body = code.endsWith('\n') ? code.slice(0, -1) : code
  let lines: ThemedToken[][]
  try {
    lines = ready.codeToTokensBase(body, { lang: id, theme: THEME_NAME, tokenizeMaxLineLength: MAX_LINE })
  } catch (err) {
    console.warn('[code-highlight] 分词失败', id, err)
    return null
  }
  const out: HlLines = lines.map((line) =>
    line.map((t) => ({ text: t.content, color: t.color, fontStyle: t.fontStyle && t.fontStyle > 0 ? t.fontStyle : undefined }))
  )
  const joined = out.map((l) => l.map((t) => t.text).join('')).join('\n') + (body === code ? '' : '\n')
  return joined === code ? out : null
}

const ITALIC = 1
const BOLD = 2
const UNDERLINE = 4

/** token 的内联样式(DOM 和 React 两边共用,保证两处长得一样)。 */
export function tokenStyle(t: HlToken): { color?: string; fontStyle?: string; fontWeight?: string; textDecoration?: string } {
  const s: { color?: string; fontStyle?: string; fontWeight?: string; textDecoration?: string } = {}
  // 素色那档(--hl-fg)不写:让它从 <pre> 继承,少一大半 span 的内联样式
  if (t.color && t.color !== V('fg')) s.color = t.color
  if (t.fontStyle) {
    if (t.fontStyle & ITALIC) s.fontStyle = 'italic'
    if (t.fontStyle & BOLD) s.fontWeight = 'bold'
    if (t.fontStyle & UNDERLINE) s.textDecoration = 'underline'
  }
  return s
}

/** 把一个 `<code>` 的内容换成着好色的 span。返回是否真的换了。 */
export function paintCode(code: HTMLElement, lines: HlLines): boolean {
  const original = code.textContent ?? ''
  const frag = document.createDocumentFragment()
  lines.forEach((line, i) => {
    if (i > 0) frag.append('\n')
    for (const t of line) {
      const st = tokenStyle(t)
      if (!st.color && !st.fontStyle && !st.fontWeight && !st.textDecoration) {
        frag.append(t.text)
        continue
      }
      const span = document.createElement('span')
      Object.assign(span.style, st)
      span.textContent = t.text
      frag.append(span)
    }
  })
  if (original.endsWith('\n')) frag.append('\n')
  code.replaceChildren(frag)
  code.dataset.hl = ''
  return true
}

/** 让出主线程一拍。⚠️ 不用 requestIdleCallback:滚动后 2s 内它会被 Chromium 压住(见 ric-starved 那条)。 */
const yieldToMain = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

/**
 * 给一棵已渲染好的 markdown DOM 里所有带语言的代码块着色(md 预览那条路)。
 *
 * · 每块之间按时间片让一拍:一篇几十个代码块的文档不该把主线程整段堵住。
 * · `alive()` 返回 false 就停 —— innerHTML 被重写(换文本/换主题)之后,手里这些节点已经脱离
 *   文档,再往上写是白干。
 * · 已经着过色的(`data-hl`)跳过,所以重复调用是安全的。
 */
export async function highlightCodeIn(root: HTMLElement, alive: () => boolean): Promise<void> {
  const codes = [...root.querySelectorAll<HTMLElement>('pre > code[class*="language-"]:not([data-hl])')]
  let slice = performance.now()
  for (const code of codes) {
    if (!alive()) return
    const id = resolveLang(declaredLangOf(code))
    if (!id) continue
    const text = code.textContent ?? ''
    if (text.length > MAX_CHARS) continue
    if (!isLangReady(id) && !(await ensureLang(id))) continue
    if (!alive() || !code.isConnected || code.dataset.hl !== undefined) continue
    // 等语法的那段时间里块的内容可能被换掉了(就地编辑);对不上就跳过,下一轮 effect 会再来
    if ((code.textContent ?? '') !== text) continue
    const lines = tokenize(text, id)
    if (lines) paintCode(code, lines)
    if (performance.now() - slice > 12) {
      await yieldToMain()
      slice = performance.now()
    }
  }
}
