// md 预览里「双击一块就地改」的地基(阶段 1)——**一个顶层块在源文本里是哪一段**,
// 以及渲染出来的哪个元素对应它。接线在 ui-shared.tsx 的 MarkdownView(`onEdit`)。
//
// 阶段 0(任务框,md-task-toggle.ts)证明了这条路走得通:记住源区间,改的时候只替换那一段
// **原文**,用户没碰过的字节一个都不重写。这里把同一件事从"一个字符"放大到"一整块"。
//
// ── 为什么不把 HTML 反推回 markdown ──
// turndown 那条路会把整篇重写一遍:`*` 列表变 `-`、表格对齐被重排、front matter 丢失、
// mermaid 块变成一坨普通代码。在一个 git 仓库里那是灾难性的 diff 噪音 —— 改一个错别字,
// 整份文件全红。所以这里**只认源区间**,渲染出来的 HTML 只用来回答"你双击的是第几块"。
//
// ── 为什么能靠"顺序对齐"而不是给每个块打 id ──
// 给块打 id 要改 `shared/markdown.ts` 的 renderer,而那份是**和手机端共用**的解析器
// (见那个文件的头注释)。为了桌面端一个功能往公共解析器里塞属性,代价不对等。
// 顶层 token 的顺序和顶层 DOM 元素的顺序本来就是一一对应的,对齐 + 一道类型闸就够了 ——
// 这和阶段 0 拿 checkbox 顺序对齐是同一套办法,连"对不上就整篇只读"的收尾都一样。
//
// ── 实测过的对齐率(2026-09-24,本仓 74 份 .md)──
//   · `raw` 拼起来等于原文:74/74
//   · 块数和顶层元素数相等且类型全对:73/74
// 唯一对不上的是 设计文档,里面有三处 `<details>` 包着 markdown:
// marked 把 `<details><summary>…` 和 `</details>` 切成**两个甚至三个**独立的顶层 token
// (中间那截 markdown 内容会被切成自己的 paragraph/list/… token,和两个 html token 是**平级
// 的三个兄弟**),而浏览器解析 innerHTML 时会把中间那些块**嵌进** `<details>` 里 —— 它们在
// 真实 DOM 里不再是顶层元素,顺序对齐从此整体错位。
//
// 2026-09-30 补上了 `<details>` 这一种:见下面 `blockSpans` 里"容器"那一段——开合标签之间
// 不管夹了几个 token,一律揉成**一个**顶层块(类型 `details`),不递归拆开。双击这一整块的
// 任何角落都能命中它(`.contains()`,md-block-edit.tsx),里面如果还嵌着表格/列表,
// `cellAt`/`itemAt` 一样能再往里切一层(它们认的是 `closest('td,th'|'li')`,不看嵌套深度)——
// 唯一退化的是"details 里一段裸段落"只能整块一起改,而不是那一段单独改,这和本来就没有更细
// 粒度可切的普通段落是同一档待遇。
//
// 2026-12-31 补上了 `<p …>` 这一种(GitHub 上 README 居中的页眉都这么写):一个 token 里开合都全、
// 里面只有行内标签的,渲染出来就是一个 P,按段落对。别的容器标签(`<div>`、自定义组件…)还是**整篇放弃**——
// 这道闸的规矩没变:见过的、验过的才敢猜,没见过的宁可不猜。

import { marked, type Tokens } from 'marked'
import { frontmatterEnd } from '../../shared/markdown'

/** 一个顶层块:`[start, end)` 是它在源文本里的字节区间(含块尾那串换行),`type` 是 marked 的 token 类型。 */
export type BlockSpan = { start: number; end: number; type: string }

/**
 * token 类型 → 它渲染出来该是什么元素。**表里没有的类型一律放弃整篇** ——
 * 这是白名单不是黑名单:marked 的 token 类型会随版本增加,而"没见过的类型"的正确
 * 处理方式是不编辑,不是猜。
 *
 * `code` 那一支放宽到 DIV 是为了**渲染后的后处理**:```mermaid / ```svgbob 的 `<pre>` 会被
 * 换成 `div.md-mermaid` / `div.md-svgbob` / `div.md-diagram`(mermaid-blocks.ts 的 `pre.replaceWith(wrap)`)。
 * 这不是"顺手放宽" —— 对齐每次渲染后都要重跑一遍,而那时候图早就换上去了,不放宽的表现是
 * "有图的文档一律不能块编辑"。
 */
const TAG: Record<string, RegExp> = {
  paragraph: /^P$/,
  heading: /^H[1-6]$/,
  list: /^(?:UL|OL)$/,
  blockquote: /^BLOCKQUOTE$/,
  code: /^(?:PRE|DIV)$/,
  table: /^TABLE$/,
  hr: /^HR$/,
  details: /^DETAILS$/,
  // `> [!NOTE]` 提示块(shared/md-gfm-extras.ts):marked 认成 blockquote,渲染出来是 div.markdown-alert。
  alert: /^DIV$/,
  // 文件开头的 front matter(2026-12-12)。marked 不认它(会切成 hr + setext 标题两个 token),
  // 所以不交给 marked:`blockSpans` 先按渲染那边**同一个** micromark 扩展把它整段切出来,
  // 剩下的才 lex。渲染成 `pre.md-frontmatter`(shared/markdown.ts 的 frontmatterHandler)。
  frontmatter: /^PRE$/
}

/** 渲染后**不产出任何元素**的 html token:HTML 注释(`<!-- -->`)。它们在 DOM 里是 Comment 节点,不进 children。 */
const isEmptyHtml = (raw: string): boolean => raw.replace(/<!--[\s\S]*?-->/g, '').trim() === ''

/** `<details …>` 开标签(允许属性),marked 的 html token raw 可能带前导空白(块内缩进 ≤3 格)。 */
const DETAILS_OPEN_RE = /^<details(?:[\s>]|$)/i
/** 这个 html token 的 raw 里是不是已经**自带**收尾(同一个 token 里开合都全了)。 */
const DETAILS_CLOSE_ANYWHERE_RE = /<\/details\s*>/i
/** 一个 html token 是不是以 `</details>` 收尾标签开头 —— 判"这个 token 是不是收尾"用这个。 */
const DETAILS_CLOSE_RE = /^<\/details\s*>/i

/** 整个 html token 就是一个 `<p …>…</p>`,里面只有行内标签 = 渲染出来恰好一个 P。
 *  行内标签是白名单:块级标签(包括又一个 `<p>`)会让浏览器提前收掉这个 P,元素数就对不上了。 */
const INLINE_P_RE =
  /^ {0,3}<p(?:\s[^<>]*)?>(?:[^<]|<\/?(?:a|b|strong|i|em|img|br|code|kbd|sub|sup|span|picture|source)(?:\s[^<>]*)?\/?>)*<\/p>\s*$/i

/** 段落的第一行是 `$$`(后面可跟 meta,但不许再有 `$`)= 一个公式块的开头 fence(micromark-extension-math 的判据)。 */
const MATH_FENCE_RE = /^ {0,3}\${2,}[^$\n]*\n/

/** 引用块第一行就是 `[!NOTE]` 这类标记(独占一行)= 渲染成提示块。判据同 md-gfm-extras.ts 的 ALERT_RE。 */
const ALERT_RE = /^ {0,3}> ?\[!(?:note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i

/** 后处理插在 `<pre>` **前面**的那条提示(图画不出来 / 不像图 / 公式排不出来),和插在某一块
 *  **后面**的评论卡(text-comment.tsx 的 SLOT_CLS)。它们不对应任何 token,对齐时要跳过。 */
const isAside = (el: Element): boolean =>
  el.classList.contains('md-mermaid-err') ||
  el.classList.contains('md-svgbob-skip') ||
  el.classList.contains('md-math-err') ||
  el.classList.contains('md-diagram-err') ||
  el.classList.contains('rvchat-slot')

/**
 * 源文本 → 每个顶层块的区间。**自检没过返回 null**(= 这份文档整篇不可块编辑)。
 *
 * null 的三种由来,都是"宁可不给"那一侧:
 *   ① 有非空的 html token(`<details>` 和只含行内标签的 `<p>` 除外,见文件头);
 *   ② 冒出白名单外的 token 类型;
 *   ③ `raw` 和原文对不上 —— 理论上不该发生(raw 是原文的切片),但这条是整套映射的地基,
 *      塌了就什么都不该做。逐块 `startsWith` 比一次性拼接省一份内存,强度一样。
 *
 * ⚠️ 解析选项必须和渲染那一步**逐字相同**(shared/markdown.ts 的 `parseMarkdown(md, true)`,
 *    文件预览走的是 `breaks: false`)。切块本身不吃 `breaks`,但两边一旦分岔,以后谁改了
 *    渲染那边的开关,这里会**静默**跟不上。
 */
export function blockSpans(src: string): BlockSpan[] | null {
  const out: BlockSpan[] = []
  let at = 0
  // front matter 整段算一块,连着它后面那串空行(同别的块:块尾的换行归这一块,见 blockText)。
  const fmEnd = frontmatterEnd(src)
  if (fmEnd >= 0) {
    at = fmEnd
    while (src[at] === '\n' || src[at] === '\r') at++
    out.push({ start: 0, end: at, type: 'frontmatter' })
  }
  const tokens = marked.lexer(src.slice(at), { gfm: true, breaks: false })
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]
    if (!src.startsWith(t.raw, at)) return null // ③
    const start = at

    // 容器:`<details>` 开标签开的一个 html token,且**这个 token 自己没带收尾**——后面
    // 不管跟着几个 token(是什么类型都行,平级混杂正是问题所在),一路吃到匹配的
    // `</details>` 收尾为止,整段揉成一个类型为 `details` 的块。找不到收尾(吃到文档尾都没
    // 等到)按①处理:整篇放弃,不猜。
    if (t.type === 'html' && !isEmptyHtml(t.raw) && DETAILS_OPEN_RE.test(t.raw) && !DETAILS_CLOSE_ANYWHERE_RE.test(t.raw)) {
      let depth = 1
      let end = start + t.raw.length
      let j = i + 1
      while (j < tokens.length && depth > 0) {
        const u = tokens[j]
        if (!src.startsWith(u.raw, end)) return null // ③
        end += u.raw.length
        if (u.type === 'html') {
          if (DETAILS_OPEN_RE.test(u.raw) && !DETAILS_CLOSE_ANYWHERE_RE.test(u.raw)) depth++
          else if (DETAILS_CLOSE_RE.test(u.raw)) depth--
        }
        j++
      }
      if (depth > 0) return null // 没等到匹配的收尾 —— 结构没兜住,整篇放弃
      out.push({ start, end, type: 'details' })
      at = end
      i = j
      continue
    }

    at += t.raw.length
    i++
    if (t.type === 'space' || t.type === 'def') continue // 不产出元素
    if (t.type === 'html') {
      if (isEmptyHtml(t.raw)) continue
      // 单个 token 里开合就全了的 `<details>…</details>`(同一行、中间没有块级内容)
      // 走这里而不是上面那条分支 —— 渲染出来同样是一个 DETAILS 元素。
      if (DETAILS_OPEN_RE.test(t.raw) && DETAILS_CLOSE_ANYWHERE_RE.test(t.raw)) {
        out.push({ start, end: at, type: 'details' })
        continue
      }
      if (INLINE_P_RE.test(t.raw)) {
        out.push({ start, end: at, type: 'paragraph' })
        continue
      }
      return null // ①
    }
    if (!TAG[t.type]) return null // ②
    // `$$` 公式块(shared/md-math.ts)marked 不认,lex 成一个段落;渲染那边是 `pre` → 排好之后
    // `div.md-math`,按 code 那一支对(PRE|DIV)。只认「第一行就是开头那道 `$$`」的段落 ——
    // `$$a+b$$` 写在一行里是行内公式,渲染出来还在 `<p>` 里。公式里有空行的话 marked 会切成好几段、
    // 渲染那边只有一块,数目对不上 ⇒ alignBlocks 返回 null,整篇不可块编辑(宁可不给)。
    if (t.type === 'blockquote' && ALERT_RE.test(t.raw)) {
      out.push({ start, end: at, type: 'alert' })
      continue
    }
    if (t.type === 'paragraph' && MATH_FENCE_RE.test(t.raw)) {
      out.push({ start, end: at, type: 'code' })
      continue
    }
    out.push({ start, end: at, type: t.type })
  }
  return at === src.length ? out : null // ③(结尾少了一截)
}

/**
 * 把 `spans` 和正文里的顶层元素一一对上。对不上返回 null(= 整篇不可块编辑)。
 *
 * @param host 正文那一层(`dangerouslySetInnerHTML` 直接写进去的那个元素)。
 *
 * 这一步是**每次渲染后都要重跑**的,不能只在首次对一次:React 对 `dangerouslySetInnerHTML`
 * 是无条件重写,拿在手里的元素引用一次重渲染就全废了(整段在 MarkdownView 的注释上)。
 */
export function alignBlocks(host: Element, spans: BlockSpan[]): HTMLElement[] | null {
  const kids = [...host.children].filter((el) => !isAside(el))
  if (kids.length !== spans.length) return null
  const out: HTMLElement[] = []
  for (const [i, el] of kids.entries()) {
    if (!TAG[spans[i].type].test(el.tagName)) return null
    out.push(el as HTMLElement)
  }
  return out
}

/**
 * 这一块**给人看、给人改**的那段原文 —— 去掉块尾那串空行(它们属于排版,不属于这一块)。
 *
 * 不 trim 开头:缩进在 markdown 里是有意义的(嵌套列表、缩进代码块),剪掉会改变语义。
 */
export function blockText(src: string, span: BlockSpan): string {
  return src.slice(span.start, span.end).replace(/\n+$/, '')
}

/**
 * 用 `next` 换掉这一块,返回新的整份源文本。`next` 是空白 ⇒ 返回 null(**当取消**,不写)。
 *
 * 块尾原来那串换行**原样留着**:那是这一块和下一块之间的空行,不是这一块的内容。用户在框里
 * 看不到它、改不着它,所以提交时也不该因为它的存在与否而改变文档的段落结构。
 *
 * ⚠️ 空输入当取消、**不**当"删掉这一块":删块要顺带规整前后的空行(否则留下 `\n\n\n` 或者
 *    把两段粘在一起),那是块间操作,属于下一期。在这儿顺手做一个半吊子的,等于给用户一条
 *    会把排版弄脏的路。
 */
export function replaceBlock(src: string, span: BlockSpan, next: string): string | null {
  if (!next.trim()) return null
  const raw = src.slice(span.start, span.end)
  const tail = raw.slice(raw.replace(/\n+$/, '').length)
  return src.slice(0, span.start) + next.replace(/\s+$/, '') + tail + src.slice(span.end)
}

/**
 * `old` 里的这一段,在 `now` 里挪了多少个字。null = 说不准(改到了它身上,或者认不出是哪一段)。
 *
 * 按**整行**比:一格、一条的后面还接着同一行的字,只比到它的末尾,「foo」变成「foobar」会被当成没动过。
 * 两头各垫一个换行,文件的头和尾就不用另说。
 */
export function spanShift(old: string, now: string, { start, end }: { start: number; end: number }): number | null {
  const o = `\n${old}\n`
  const n = `\n${now}\n`
  const from = o.lastIndexOf('\n', start)
  const to = end > start && o[end] === '\n' ? end + 1 : o.indexOf('\n', end + 1) + 1
  if (n.startsWith(o.slice(0, to))) return 0
  if (n.endsWith(o.slice(from))) return n.length - o.length
  // 前后都动过:这几行在两份里都只有一处,才敢说就是它。
  const own = o.slice(from, to)
  const at = n.indexOf(own)
  return at >= 0 && at === n.lastIndexOf(own) && o.indexOf(own) === o.lastIndexOf(own) ? at - from : null
}

// ── 表格:块里再切一层 ────────────────────────────────────────────────────────────
// 表格是最不适合"整块改"的那种块 —— 改一个字要在一大坨 `|` 里数列。所以它多切一层:
// 双击一格只改那一格。切法和上面是同一套路数(记源区间、对不上就退回去),只是尺度小一级。
//
// ── 这一层必须先认下来的三件事(2026-09-24 拿 marked v18 实测) ──
//   · `\|` 在 token 的 text 里是**反转义过的**(`b\|c` → `b|c`)⇒ 自检比对前要归一化;
//   · 行内代码里的 `|` **照样切格子**(`` `x|y` `` 被切成两格)⇒ 切分只认反斜杠,别去数反引号;
//   · 一行的格子数和表头**对不上时会被补空/截断** ⇒ 渲染出来的 `<td>` 数恒等于列数,
//     和源里那一行有几格是两回事。所以 `rows[i]` 的长度是**源里的真实格数**,调用方按
//     DOM 下标取不到就老老实实退回整块编辑 —— 补出来的那个空 td 在源文本里没有落点。

/** 一个单元格在源文本里的区间(两侧空白已经去掉)。空格子是**零宽**的,替换 = 往那儿插。 */
export type CellSpan = { start: number; end: number }

/** 这一行里**没被 `\` 转义**的 `|` 的下标。 */
const barsIn = (line: string): number[] => {
  const out: number[] = []
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') i++
    else if (line[i] === '|') out.push(i)
  }
  return out
}

/** 一行 → 每格的区间(相对 `line`)。行首/行尾那两根**可选的**边界 `|` 会被摘掉。 */
function cellsInLine(line: string): CellSpan[] {
  const s = line.search(/\S/)
  if (s < 0) return []
  const e = line.replace(/\s+$/, '').length // 最后一个非空白的下一位
  const bars = barsIn(line).filter((b) => b >= s && b < e)
  let from = s
  let to = e
  if (bars[0] === s) {
    from = s + 1
    bars.shift()
  }
  if (bars.length && bars[bars.length - 1] === e - 1) {
    to = e - 1
    bars.pop()
  }
  if (from > to) return []
  // 哨兵切段:第 i 段 = `(cuts[i], cuts[i+1])`。
  const cuts = [from - 1, ...bars, to]
  const out: CellSpan[] = []
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i] + 1
    const b = cuts[i + 1]
    const seg = line.slice(a, b)
    if (!seg.trim()) {
      // 整段都是空白 ⇒ 这是个**空格子**,区间零宽(替换 = 往那儿插)。落点紧跟在左边那个
      // 空格之后 —— 不这么定的话 lead 和 trail 会各自吃掉整段,落点跑到右边界上,插出来
      // 是 `| 1 |  补上|`(左边两个空格、右边贴着竖线)。
      const at = a + Math.min(1, seg.length)
      out.push({ start: at, end: at })
      continue
    }
    const lead = seg.length - seg.replace(/^\s+/, '').length
    const trail = seg.length - seg.replace(/\s+$/, '').length
    out.push({ start: a + lead, end: b - trail })
  }
  return out
}

/** 分隔行(`| --- | :-: |`)。**只认 ASCII 的 `-`** —— `├──┼──┤` 那种画出来的框线不是表格。 */
const DELIM_RE = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/
/** 围栏代码块的开头/结尾。里面画的"表格"是给人看的文本,不是表格。 */
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/

/**
 * 全文里每一张 GFM 表格的区间,按文档顺序。
 *
 * ⚠️ 这一层**故意不看顶层块**。表格很常见地缩在列表项里:
 *
 *     - **B 分类打标**:
 *
 *       | 判定 | 输出 |
 *       | --- | --- |
 *       | URI 写操作 | `httpDo.log` |
 *
 * 那时顶层 token 是 `list`(实测过,2026-09-25),可它**确确实实渲染成了 `<table>`**,人也
 * 确确实实能双击到真的 `<td>`。按块类型判就会得出"这不是表格"——表现是列表里的表格永远
 * 只能整块改,而整块就是那一长串列表原文(用户 2026-09-25 报的就是这个)。
 *
 * 扫描不求精确,求**不漏**:多扫出来的会被 `tableCells` 的自检毙掉,而数量对不上时调用方
 * 整篇退回整块编辑(见 md-block-edit.tsx 的 `cellAt`)。判据是 GFM 自己的规矩 —— 表头行的
 * 格数必须和分隔行**精确相等**,靠这一条把 setext 标题(`正文` + `---`)挡在外面。
 */
export function tableRegions(src: string): BlockSpan[] {
  const lines = src.split('\n')
  const at: number[] = []
  let p = 0
  for (const l of lines) {
    at.push(p)
    p += l.length + 1
  }
  const out: BlockSpan[] = []
  let fence: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const fm = lines[i].match(FENCE_RE)
    if (fence !== null) {
      if (fm && lines[i].trim().startsWith(fence)) fence = null
      continue
    }
    if (fm) {
      fence = fm[1]
      continue
    }
    const head = lines[i]
    const delim = lines[i + 1]
    if (!head.includes('|') || delim === undefined || !DELIM_RE.test(delim.trim())) continue
    if (cellsInLine(head).length !== cellsInLine(delim).length) continue // GFM:两行的格数必须相等
    let j = i + 2
    while (j < lines.length && lines[j].includes('|') && !FENCE_RE.test(lines[j])) j++
    out.push({ start: at[i], end: at[j - 1] + lines[j - 1].length, type: 'table' })
    i = j - 1
  }
  return out
}

/**
 * 表格块 → 每个单元格的源区间。`rows[0]` 是表头,**对齐行(`| --- |`)不算一行** —— 它不是格子。
 * 自检没过返回 null(= 这张表只能整块编辑)。
 *
 * 自检拿 marked 自己切的结果对账:表头的格数必须**精确相等**(它定义了列数),每一格的文本
 * 归一化之后必须逐字相同。我这套切法漏掉任何一种写法(边界 pipe 可有可无、转义、全角空格
 * 之类),都会在这儿当场对不上,而不是把用户的表格改花。
 */
export function tableCells(src: string, span: BlockSpan): CellSpan[][] | null {
  if (span.type !== 'table') return null
  const raw = src.slice(span.start, span.end)
  const rows: CellSpan[][] = []
  let at = span.start
  for (const [i, line] of raw.split('\n').entries()) {
    if (i !== 1 && line.trim()) {
      rows.push(cellsInLine(line).map((c) => ({ start: at + c.start, end: at + c.end })))
    }
    at += line.length + 1
  }
  // ⚠️ 自检之前必须**把公共缩进剥掉**:表格缩在列表项里时每行前面都挂着空格,原样喂给
  //    lexer 会被当成别的东西(4 个空格就是缩进代码块),自检于是恒假 —— 表现是"列表里的
  //    表格永远只能整块改"。切格子那一步不受影响,`cellsInLine` 自己跳前导空白。
  const solid = raw.split('\n').filter((l) => l.trim())
  if (!solid.length) return null
  const indent = Math.min(...solid.map((l) => l.length - l.trimStart().length))
  const flat = raw
    .split('\n')
    .map((l) => l.slice(indent))
    .join('\n')
  // marked 的 Token 是个大联合,`type` 窄化之后拿到的仍是带索引签名的那一支 ⇒ header/rows
  // 会退化成 any[]。显式断言一下,让下面那圈比对是有类型的。
  const first = marked.lexer(flat, { gfm: true, breaks: false })[0]
  if (!first || first.type !== 'table') return null
  const tok = first as Tokens.Table
  const want: string[][] = [tok.header.map((h) => h.text), ...tok.rows.map((r) => r.map((c) => c.text))]
  if (want.length !== rows.length || want[0].length !== rows[0]?.length) return null
  for (const [i, row] of rows.entries()) {
    // 补空/截断的那些格子 want 和 rows 各有各的长度,只比对得上的那一段。
    for (let j = 0; j < Math.min(row.length, want[i].length); j++) {
      if (src.slice(row[j].start, row[j].end).replace(/\\\|/g, '|') !== want[i][j]) return null
    }
  }
  return rows
}

/**
 * 换掉一格。**不返回 null** —— 把一格清空是合法的(不像把一整块清空),表格的形状不会变。
 *
 * 两处静默的归一化,都是"不这么做就会把表格写坏":
 *   · 裸的 `|` 转义成 `\|`,否则它会在原地多切出一格。先反转义再转义 ⇒ 幂等(用户把框里
 *     原样的 `a\|b` 提交回去,写出来还是 `a\|b`);
 *   · 换行(多半来自粘贴)压成空格 —— GFM 的单元格跨不了行,留着就是把这张表劈成两半。
 */
export function replaceCell(src: string, cell: CellSpan, next: string): string {
  const v = next
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\\\|/g, '|')
    .replace(/\|/g, '\\|')
  return src.slice(0, cell.start) + v + src.slice(cell.end)
}

// ── 列表:块里再切一层 ──────────────────────────────────────────────────────────
// 和表格是同一个毛病:一个二十条的清单,整块改就是把二十行塞进一个框。双击哪一条只改哪一条。
//
// 切法**不走 marked**,走行扫描(和 tableRegions 同一个理由,外加一个更硬的):marked 会把
// 列表项的内容**去缩进之后再 lex**,于是 `item.tokens` 里那些 raw 和源文本对不上下标 ——
// 嵌套列表往下一层就彻底断了。而列表项的开头在源文本里就是一行的开头,行扫描反而是准的。
//
// ⚠️ 只给**一行写完**的项。项里还有别的东西(续行、缩进的子段落、代码块)就返回 null,那一条
//    退回整块编辑。给半条会更糟:框里显示的是第一行,而屏幕上那一条明明还有后半截 ——
//    人以为自己在改整条,实际只改了开头。子列表**不算**"别的东西":子项自己是另外几个 li,
//    各改各的,父项那一行就是它自己的内容。

/** 一行是不是列表项的开头。标记后面必须有内容 —— `- ` 这种空项在源文本里没有落点。 */
const ITEM_RE = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+(?=\S)/

/**
 * 第 `i` 行那一项是不是"一行写完的"。
 *
 * 往下看到第一处能定性的地方为止:下一项开始了 ⇒ 到此为止;缩进更深 ⇒ 那是这一项的续行/子块;
 * 缩进没变深 ⇒ 中间隔了空行就是列表结束了,没隔空行就是**懒续行**(markdown 允许不缩进接着写)。
 */
function oneLineItem(lines: string[], i: number, indent: number): boolean {
  let blank = false
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j]
    if (!l.trim()) {
      blank = true
      continue
    }
    if (ITEM_RE.test(l)) return true
    if (l.length - l.trimStart().length > indent) return false
    return blank
  }
  return true
}

/**
 * 全文里每一个列表项的**内容区间**(不含标记和缩进),按文档顺序 —— 和 `querySelectorAll('li')`
 * 一一对应。`null` = 这一项不止一行,不给项级编辑(见上面那段 ⚠️)。
 *
 * 和表格那一层一样**不看顶层块**:列表可以缩在别的列表里、可以跟表格混着。调用方靠"数量对得上"
 * 这一条闸决定信不信这份对应(`> - 引用里的项` 这种我扫不出来,那时数量就对不上,整篇退回)。
 */
export function listItems(src: string): (CellSpan | null)[] {
  const lines = src.split('\n')
  const at: number[] = []
  let p = 0
  for (const l of lines) {
    at.push(p)
    p += l.length + 1
  }
  const out: (CellSpan | null)[] = []
  let fence: string | null = null
  for (const [i, line] of lines.entries()) {
    const fm = line.match(FENCE_RE)
    if (fence !== null) {
      if (fm && line.trim().startsWith(fence)) fence = null
      continue
    }
    if (fm) {
      fence = fm[1]
      continue
    }
    const m = line.match(ITEM_RE)
    if (!m) continue
    out.push(
      oneLineItem(lines, i, m[1].length)
        ? { start: at[i] + m[0].length, end: at[i] + line.replace(/\s+$/, '').length }
        : null
    )
  }
  return out
}

/**
 * 换掉一项的内容。清空 ⇒ null(当取消:空的列表项在源文本里没有落点,连标记都该跟着走,
 * 而那是"删掉这一条",另一件事)。
 *
 * 换行压成空格 —— 这一层只认"一行写完的项",留着换行就是把那一条劈成两条。
 *
 * ⚠️ 这里**没有** `structureKept` 那道闸,不是漏了:换行一压,写回去的就永远是标记后面的
 *    一行文本,而"标记 + 一行文本"在 markdown 里恒等于原来那一条。剩下唯一会变形的写法是
 *    人主动敲 `- 买菜` 当内容 —— 那会变成一条子项。那是 markdown 本来的意思,不是我该替他
 *    改掉的东西(替他转义成 `\-` 就是往文件里写他没敲过的字节,整套设计的第一条就是不干这个)。
 */
export function replaceItem(src: string, span: CellSpan, next: string): string | null {
  const v = next.replace(/\s+/g, ' ').trim()
  return v ? src.slice(0, span.start) + v + src.slice(span.end) : null
}

/** 这一块尾巴上那串换行。**属于位置,不属于块** —— 见 moveBlock 里换位时它为什么留在原地。 */
const tailOf = (src: string, span: BlockSpan): string => {
  const raw = src.slice(span.start, span.end)
  return raw.slice(raw.replace(/\n+$/, '').length)
}

/**
 * 改完之后**重新 lex 一遍**,块的类型序列必须正好是预期的那串,否则返回 null(这次操作不做)。
 *
 * 为什么非有这道闸:块与块之间在 markdown 里是**会互相黏的**。最典型的是
 *
 *     - 一
 *
 *     隔在中间的一段
 *
 *     - 二
 *
 * 把中间那段删掉,剩下的两个列表会合并成**一个** list —— 源文本上只是少了一段,渲染出来却是
 * 另一份文档。同类的还有:两段相邻的代码块、heading 后面紧跟 `---`(变成 setext 标题)、
 * 表格和它上面那段贴到一起。这些耦合我数不全,也不想数 —— 与其逐条猜,不如做完拿 lexer
 * 自己去验:**结构没保住就不做**。代价是一次 lexer,而这是人点一下按钮的节奏。
 */
const structureKept = (next: string, want: string[]): boolean => {
  const after = blockSpans(next)
  return after !== null && after.length === want.length && after.every((s, i) => s.type === want[i])
}

/**
 * 删掉第 `i` 块,返回新的整份源文本。结构没保住(见 `structureKept`)返回 null。
 *
 * ── 接缝那串空行 ──
 * 光把 `[start, end)` 切掉是不够的,因为**不是每种块都把尾换行含在 raw 里**:段落的 raw 是
 * `"正文。\n\n"`(连空行一起),标题的却只有 `"# 标题"` —— 那两个换行被 marked 切成了独立的
 * space token,不属于任何块。于是同一个"切掉"在两种块上的结果完全不同:删段落刚好,删标题
 * 会在文档开头留下一串空行,或者把上下两块**粘成一块**。
 *
 * 所以接缝要单独规整,规矩就三条:中间 ⇒ 恰好一个空行;删的是首块 ⇒ 前面一行不留;删的是
 * 末块 ⇒ 末尾留一个换行(POSIX 的行尾,别让文件以半行结束)。
 */
export function removeBlock(src: string, spans: BlockSpan[], i: number): string | null {
  const span = spans[i]
  if (!span) return null
  const left = src.slice(0, span.start)
  const right = src.slice(span.end)
  const next = !left.trim()
    ? right.replace(/^\n+/, '') // 删的是首块:后面那串空行跟着一起走
    : !right.trim()
      ? left.replace(/\n+$/, '\n') // 删的是末块:尾巴收成一个换行
      : `${left.replace(/\n+$/, '')}\n\n${right.replace(/^\n+/, '')}`
  const want = spans.filter((_, k) => k !== i).map((s) => s.type)
  return structureKept(next, want) ? next : null
}

/**
 * 在第 `i` 块的**前面**(`dir` = -1)或**后面**(`dir` = +1)插一段新的正文。结构没保住 ⇒ null。
 *
 * ⚠️ 插进去的只能是**一个段落**,不接受任意 markdown。理由在 `structureKept` 那道闸上:它要
 *    一串预期的块类型才能比,而"这段文本会 lex 成几块、都是什么类型"只有 lex 一遍才知道 ——
 *    那就成了拿结果去对结果,闸等于没有。想插别的(标题、表格)就先插一段、再在框里改它,
 *    那条路上每一步都有闸看着。
 *
 * ⚠️ 也不能插**空**段落:markdown 里没有"空段落"这种东西,`\n\n\n\n` lex 出来什么都没有,
 *    插完人在屏幕上看不到任何变化(而文件已经被改了)。所以必须带一段占位文字,框打开时
 *    整段选中 —— 敲第一个字就把它顶掉。
 *
 * 接缝规矩和 `removeBlock` 是同一套:中间 ⇒ 恰好一个空行;插在文首 ⇒ 前面不留空行;
 * 插在文末 ⇒ 末尾留一个换行。
 */
export function insertBlock(
  src: string,
  spans: BlockSpan[],
  i: number,
  dir: -1 | 1,
  text = '新的一段'
): string | null {
  const span = spans[i]
  if (!span || !text.trim()) return null
  const at = dir < 0 ? span.start : span.end
  const left = src.slice(0, at)
  const right = src.slice(at)
  const next =
    (left.trim() ? `${left.replace(/\n+$/, '')}\n\n` : '') +
    text.trim() +
    (right.trim() ? `\n\n${right.replace(/^\n+/, '')}` : '\n')
  const want = spans.map((s) => s.type)
  want.splice(dir < 0 ? i : i + 1, 0, 'paragraph')
  return structureKept(next, want) ? next : null
}

/**
 * 把第 `i` 块和它上/下那一块换位(`dir` = -1 上移 / +1 下移)。到头了、或结构没保住 ⇒ null。
 *
 * ⚠️ 换的是**去掉尾换行之后的那段文本**,两块尾巴上原有的换行**留在原地不动**。
 *    听着绕,但反过来想就顺了:那串换行是"这个位置和下一个位置之间隔多远",不是"这一块自带
 *    的东西"。标题的 raw 压根不含它(见 removeBlock 上面那段),连着搬只会把两种块的差异
 *    搬到别处去 —— 表现是把标题移到文末以后,它和上一段之间的空行没了。
 */
export function moveBlock(src: string, spans: BlockSpan[], i: number, dir: -1 | 1): string | null {
  const j = i + dir
  if (!spans[i] || !spans[j]) return null
  const [lo, hi] = dir < 0 ? [spans[j], spans[i]] : [spans[i], spans[j]]
  const next =
    src.slice(0, lo.start) +
    blockText(src, hi) +
    tailOf(src, lo) +
    src.slice(lo.end, hi.start) + // 两块之间原本隔着的东西(空行、HTML 注释)原样留着
    blockText(src, lo) +
    tailOf(src, hi) +
    src.slice(hi.end)
  const want = spans.map((s) => s.type)
  ;[want[i], want[j]] = [want[j], want[i]]
  return structureKept(next, want) ? next : null
}
