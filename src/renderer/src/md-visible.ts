// 一段聊天 markdown → **屏幕上看得见的字**,按行切好。纯函数,不碰 DOM。
//
// 给 swoop 用(swoop.ts 的 textOf / swoopLines)。2026-12-04 之前 swoop 搜的是 markdown
// **源文本**:她回话里的 `**会议**纪要`,屏幕上是「会议纪要」,搜「会议纪要」0 条 —— 加粗、行内
// 代码、链接、删除线,任何一处标记把词拆开就搜不到;反过来链接的 URL、`**` 本身这些看不见的
// 字却搜得到。人只看得见渲染后的字,所以按渲染后的字搜。
//
// 为什么不直接取 DOM 的 textContent:聊天是虚拟滚动的,滚出窗口的那些格**不在 DOM 里**,
// 而 swoop 要列的正是整条对话;再者每敲一个键全量扫 DOM 正是 swoop 第一版被推翻的原因
// (swoop.ts 文件头第 ① 条)。所以拿**和渲染同一份插件**的 remark 解析出 mdast,按 react-markdown
// 会画出来的样子取字 —— 插件清单是 md-chat-remark.ts 那一份,两边不会各走各的。
//
// 「画出来什么字」逐类对照的是 react-markdown v10 + 本仓 MD_COMPONENTS 的实际行为:
//   · 段落 / 标题 / 表格的一行 → 一行;段内单换行也是 <br>(聊天挂了 remark-breaks,它把 text 里的
//     `\n` 拆成 break 节点),和硬换行(行尾两空格 / 反斜杠)一样另起一行;
//   · 加粗 / 斜体 / 删除线 / 链接 → 只剩里面的字(链接的 URL 不上屏);图片 → 没有字(alt 不上屏);
//   · 行内代码 → 原样;代码块 → 逐行原样;
//   · ```mermaid / ```svgbob / 被认成框图的裸代码块 → **一个字都不收**:屏幕上是一张图,源码看不见。
//     判据和 ui-shared.tsx 的 mermaidSourceOf / svgbobSourceOf 是同一套(含 looksLikeDiagram);
//   · `$$…$$` 块级公式 → 不收字(同图);行内公式 → TeX 源码(近似,见 visit 里 math 那两支);
//   · 原始 HTML → **标签里的字**(2026-12-17 起时间线按 HTML 画,见 rehype-sanitized-raw.ts):标签本身、
//     注释、<script>/<style> 的内容不上屏;<br> 和块级标签断行;常见实体解码。这是按单个 html 节点
//     近似的 —— 折着的 <details> 里那段字也照收(屏幕上要点开才看得见),跨好几个节点的
//     <script> 也只摘得掉节点内的那段。swoop 用,宁可多列一行,不漏屏幕上有的字;
//   · 表格的格与格之间屏幕上是分开的两格,这里用两个空格隔开 —— 不让一个查询串跨格命中。
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import type { Nodes, Root } from 'mdast'
import { looksLikeDiagram } from '../../shared/svgbob-normalize'
import { CHAT_REMARK_PLUGINS, CHAT_REMARK_PLUGINS_FM, chatRemarkPlugins } from './md-chat-remark'
import { DIAGRAM_LANG } from './diagram-langs'

const processor = unified().use(remarkParse).use(CHAT_REMARK_PLUGINS).freeze()
// 开头是 front matter 的那种(闸和清单都在 md-chat-remark.ts):换这一份,和 chat-views 选清单的判据同一个函数。
const processorFm = unified().use(remarkParse).use(CHAT_REMARK_PLUGINS_FM).freeze()
const processorFor = (md: string) => (chatRemarkPlugins(md) === CHAT_REMARK_PLUGINS ? processor : processorFm)

/** 屏幕上是一张图、不是代码的那几种代码块(和 ui-shared.tsx 的 fencedSourceOf 那几处、diagram-langs.ts 一致)。 */
const DIAGRAM_LANGS = new Set(['mermaid', 'svgbob', 'bob', ...Object.keys(DIAGRAM_LANG)])
const PLAIN_LANGS = new Set(['text', 'txt', 'plain', 'plaintext', 'ascii'])

function isDiagram(lang: string | null | undefined, value: string): boolean {
  if (!value.trim()) return false // 空的图块 fencedSourceOf 不认,照代码块画(也没有字)
  const l = (lang ?? '').trim()
  if (DIAGRAM_LANGS.has(l)) return true
  return (l === '' || PLAIN_LANGS.has(l)) && looksLikeDiagram(value)
}

const HTML_BLOCK_TAGS =
  'address|article|aside|blockquote|details|dialog|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|' +
  'h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|thead|tfoot|tr|td|th|ul'
const HTML_BREAK_RE = new RegExp(`<br\\s*/?>|</?(?:${HTML_BLOCK_TAGS})\\b[^>]*>`, 'gi')
const HTML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' }

/** 一段原始 HTML 在屏幕上的字(近似,见文件头「原始 HTML」那条)。 */
export function htmlVisibleText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(HTML_BREAK_RE, '\n')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] !== '#') return HTML_ENTITIES[e.toLowerCase()] ?? m
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m
    })
}

/** 表格同一行里格与格之间的分隔(见文件头最后一条)。 */
const CELL_GAP = '  '

function walk(root: Root): string[] {
  const out: string[] = []
  let cur = ''
  const flush = (): void => {
    const t = cur.trim()
    if (t) out.push(t)
    cur = ''
  }
  // 脚注:正文里的 [^x] 画成**按首次引用顺序编的号**(1、2、…,不是标签本身),定义不在原处,
  // 统一挪到文末一个「Footnotes」小节(remark-rehype 的默认标题;本仓没有 sr-only 样式,所以
  // 这行字真在屏幕上),每条定义末尾跟回跳箭头 ↩(同一脚注被引用第 k 次多一个 ↩k)。
  const defs = new Map<string, Nodes>()
  for (const c of root.children) if (c.type === 'footnoteDefinition') defs.set(c.identifier, c)
  const fnNum = new Map<string, number>()
  const fnRefs = new Map<string, number>()
  const visit = (n: Nodes): void => {
    switch (n.type) {
      case 'text':
        // remark-breaks 已把段内 `\n` 拆成 break;这里剩下的 `\n` 只可能来自别的插件产出的文字,按空格算。
        cur += n.value.replace(/\n/g, ' ')
        return
      case 'inlineCode':
        cur += n.value
        return
      case 'break':
        flush()
        return
      case 'footnoteReference': {
        if (!defs.has(n.identifier)) return
        if (!fnNum.has(n.identifier)) fnNum.set(n.identifier, fnNum.size + 1)
        fnRefs.set(n.identifier, (fnRefs.get(n.identifier) ?? 0) + 1)
        cur += String(fnNum.get(n.identifier))
        return
      }
      case 'image':
      case 'imageReference':
      case 'footnoteDefinition':
      case 'definition':
      case 'thematicBreak':
        return
      case 'html':
        // 块级标签 / <br> 处断行,其余标签摘掉;行内的嵌在当前行里(见文件头)。
        for (const [i, line] of htmlVisibleText(n.value).split('\n').entries()) {
          if (i > 0) flush()
          cur += line
        }
        return
      // 公式(md-math.ts):块级公式屏幕上是一张排好的式子,和图一样不收字;行内的收 TeX 源码 ——
      // 屏幕上的字和源码对不上(`\frac{1}{2}` 画成 ½),但变量名(`x`、`n`)多半对得上,而且不收的话
      // 两边的正文会被拼在一起。
      case 'math':
        flush()
        return
      case 'inlineMath':
        cur += n.value
        return
      case 'code':
        flush()
        if (!isDiagram(n.lang, n.value)) for (const line of n.value.split('\n')) out.push(line.trim())
        return
      case 'paragraph':
      case 'heading':
        flush()
        for (const c of n.children) visit(c)
        flush()
        return
      case 'tableRow':
        flush()
        n.children.forEach((cell, i) => {
          if (i > 0) cur += CELL_GAP
          for (const c of cell.children) visit(c)
        })
        flush()
        return
      default:
        if ('children' in n) {
          for (const c of n.children as Nodes[]) visit(c)
        } else if ('value' in n && typeof n.value === 'string') {
          cur += n.value
        }
    }
  }
  visit(root)
  flush()
  if (fnNum.size) {
    out.push('Footnotes')
    // fnNum 的插入顺序就是编号顺序;定义里再引用新脚注会在遍历中追加,Map 迭代照样走得到。
    for (const id of fnNum.keys()) {
      const before = out.length
      const def = defs.get(id) as Nodes & { children: Nodes[] }
      for (const c of def.children) visit(c)
      flush()
      const k = fnRefs.get(id) ?? 1
      const arrows = Array.from({ length: k }, (_, i) => (i ? `↩${i + 1}` : '↩')).join(' ')
      if (out.length > before) out[out.length - 1] += ' ' + arrows
      else out.push(arrows)
    }
  }
  return out.filter(Boolean)
}

/** 一份 markdown 里的各级标题:屏幕上那行字、第几级、源文本里第几行(从 1 数)。没字的不收。 */
export function headingsOf(md: string): { text: string; depth: number; line: number }[] {
  const out: { text: string; depth: number; line: number }[] = []
  const p = processorFor(md)
  const visit = (n: Nodes): void => {
    if (n.type === 'heading') {
      const text = walk({ type: 'root', children: [n] }).join(' ')
      if (text) out.push({ text, depth: n.depth, line: n.position?.start.line ?? 1 })
    } else if ('children' in n) for (const c of n.children as Nodes[]) visit(c)
  }
  visit(p.runSync(p.parse(md)) as Root)
  return out
}

/**
 * 解析结果按原文缓存:swoop 每打开一次就把整条对话重切一遍,而她的老回话一个字都不会再变。
 * 流式中的那条每次文本都不同,自然不命中;上限防的是一个超长会话把它撑得没边。
 */
const cache = new Map<string, string[]>()
const CACHE_MAX = 4000

/** 一段聊天 markdown 渲染后看得见的字,按行(空行不要,首尾空白去掉)。 */
export function visibleLines(md: string): string[] {
  if (!md) return []
  const hit = cache.get(md)
  if (hit) return hit
  let lines: string[]
  try {
    const p = processorFor(md)
    lines = walk(p.runSync(p.parse(md)) as Root)
  } catch {
    // 解析器出意外不该让整块面板没得搜 —— 退回源文本(老行为)。
    lines = md
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  }
  if (cache.size >= CACHE_MAX) cache.clear()
  cache.set(md, lines)
  return lines
}
