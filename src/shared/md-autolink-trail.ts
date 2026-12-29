// remark-gfm 的字面自动链接(裸 `https://…` URL,不是 `[text](url)` 那种显式语法)有一个
// 遗留到 mdast 里的洞:判断"链接到哪结束"的 `splitUrl`(mdast-util-gfm-autolink-literal)
// 只认一小撮 **ASCII** 拖尾标点(`!"&'),.:;<>?]}`),半角空白之外的任何字符——包括全角标点
// (`（）「」。`)和普通汉字——统统被当成 URL 路径的一部分囫囵吞下去,一路吞到下一个真正的
// 空白/换行为止。
//
// 这在中文语境里几乎必现:中文书写习惯本就不加空格,助手回话里最常见的写法就是
// `…链接不变:https://x/y（第③屏「兴趣图谱」）。` —— URL 后面紧跟的说明文字整段被吞进
// href,点这条链接实际跳去了一个带着这坨中文尾巴的错地址(2026-08-20 用户报的就是这个,
// 附图里那个红框正是被吞进去的部分)。
//
// 上游(mdast-util-gfm-autolink-literal / marked 的裸链接识别)都用同一套"只认 ASCII
// 拖尾标点"的算法,是同一类问题,不是这一份独有的 bug——没法从这边的依赖版本修,只能在
// mdast 出来之后再补一刀。
//
// 修法:字面自动链接有个好认的签名——它只有一个 text 子节点,且那段文字**等于** url
// 本身(`www.` 开头的会被补一个 `http://` 前缀,两种都要认)。
//
// ⚠️ 光这条不够:`[https://x](https://x)` 这种**显式**语法,text 和 url 长得一模一样,
// 单看内容完全没法跟字面自动链接区分开(实测过,单测原本按"内容对不上就是显式语法"
// 写,结果这条显式链接也被一起砍了尾巴)。真正分得开的是**位置**——字面自动链接没有
// `[`/`]`/`(`/`)` 这几个定界符,link 节点自己的 position 和它唯一那个 text 子节点的
// position **完全重合**;显式语法哪怕 text 和 url 一样,link 的 position 也必然比 text
// 宽(至少多包住四个定界符)。所以判据是"位置重合",不是"内容相等"——内容相等只是
// 用来算「www 前缀要不要补」的,不参与"是不是字面自动链接"这个判断。
//
// 命中之后,从 url 尾部把连续的非 ASCII(码点 > 0x7F)字符切下来,退回成跟在 link 节点
// 后面的一个纯文本兄弟节点——按代码点(而不是 UTF-16 code unit)切,免得把代理对(比如
// 尾巴里带的 emoji)从中间切断。

import type { Link, Parent, Root, RootContent, Text } from 'mdast'
import type { Parser, Processor } from 'unified'

/** link 节点和它唯一的 text 子节点,在源码里的位置是否**完全重合**——这就是字面自动
 *  链接的签名(见文件头)。缺位置信息(理论上 remark-parse 默认总会带)时保守地说"不是",
 *  宁可漏修一条字面自动链接,也不能误伤一条显式语法。 */
function isLiteralAutolink(link: Link, only: Text): boolean {
  const lp = link.position
  const tp = only.position
  if (!lp || !tp) return false
  return lp.start.offset === tp.start.offset && lp.end.offset === tp.end.offset
}

/** 把字符串末尾连续的非 ASCII 段切下来。`kept` 留给 URL,`trail` 退回成纯文本。 */
function splitTrailingNonAscii(s: string): { kept: string; trail: string } {
  const chars = Array.from(s) // 按代码点分,别把代理对切断
  let cut = chars.length
  while (cut > 0 && (chars[cut - 1].codePointAt(0) ?? 0) > 0x7f) cut--
  return { kept: chars.slice(0, cut).join(''), trail: chars.slice(cut).join('') }
}

/**
 * 这个 link 节点是不是字面自动链接,是的话就地砍掉尾巴,并把被砍下来的部分作为一个
 * 文本节点返回(调用方负责把它插到这个 link 后面)。不是字面自动链接、或没有非 ASCII
 * 尾巴可砍,一律返回 null——原节点不动。
 */
function trimAutolinkLiteral(link: Link): Text | null {
  if (link.children.length !== 1) return null
  const only = link.children[0]
  if (only.type !== 'text') return null
  if (!isLiteralAutolink(link, only)) return null
  const url = link.url
  const isWwwLiteral = url === `http://${only.value}`
  const { kept, trail } = splitTrailingNonAscii(only.value)
  if (!trail || !kept) return null // 没尾巴可砍,或者整条都非 ASCII(理论上到不了这——见文件头)
  only.value = kept
  link.url = isWwwLiteral ? `http://${kept}` : kept
  return { type: 'text', value: trail }
}

/** `RootContent` 覆盖了 mdast 里几乎所有节点类型,但不是每一种都带 `children`
 *  (`Text`、`Code`、`Html` 等是叶子)——按有没有这个字段窄一下类型,而不是假设都有。 */
function isParent(node: RootContent): node is RootContent & Parent {
  return Array.isArray((node as Partial<Parent>).children)
}

function walk(node: Parent): void {
  const kids = node.children
  for (let i = 0; i < kids.length; i++) {
    const child = kids[i]
    if (child.type === 'link') {
      const trail = trimAutolinkLiteral(child)
      if (trail) kids.splice(i + 1, 0, trail)
    }
    if (isParent(child)) walk(child)
  }
}

// —— 2026-12-16:尾巴不全是非 ASCII 的那种,以及被吞掉的 `**` ——
//
// 用户报的:`**https://example.feishu.cn/docx/fake…0000**《demo-dispatcher 端到端…`
// 渲染成「`**` 原样露出 + 链接一直延到 `demo-dispatcher`」。两个症状一个根:
//   · 被吞的尾巴是 `**《demo-dispatcher` —— 以 ASCII 收尾,上面那刀"只切**末尾连续**的非 ASCII"
//     一个字都切不下来;
//   · 收尾的 `**` 进了 URL,开头那个 `**` 找不到搭档,加粗整个不成立。
// 后一条在 mdast 上补不回来:强调的配对是 micromark 分词时定的,事后去手工配对等于重写一遍
// CommonMark 的定界符算法。所以改成**在解析前**修源码:先按原样解析一遍,找到尾巴里带非 ASCII
// 的字面自动链接,按 position 把它在源码里改写成显式的 `[文字](<url>)`(从**第一个**非 ASCII
// 处切,再按 GFM 的规矩摘掉 URL 末尾的 `*_~.,:;!?'"` 等拖尾标点),然后重新解析。显式链接的
// 边界是语法定死的,`**[…](<…>)**《` 里两个 `**` 自然配对。
//
// 代价:
//   · 重解析后 mdast 的 position 是相对改写后的源码的(每处多 4+ 个字符)。下游没人读 position
//     (2026-12-16 全仓 grep 过,只有 markdown.ts 的 frontmatterEnd,它用的是自己那份解析器)。
//   · URL 路径里直接写的汉字(`https://x/wiki/北京`)会在第一个汉字处断开。聊天里"URL 后面不打
//     空格直接跟中文说明"远比"裸写非 ASCII 路径"常见,模型给的链接几乎都是百分号编码过的。
//   · 域名本身带非 ASCII(`https://例子.cn/…`)切完只剩协议头,不改写,交给上面那刀兜底。

/** URL 末尾要摘掉的 ASCII 拖尾标点(GFM 的那张表 + 强调/删除线定界符)。`)` 另按括号配平判。 */
const TRAIL_PUNCT = new Set(Array.from('!"\'.,:;?]}*_~'))

function stripTrailingPunct(s: string): string {
  let out = s
  for (;;) {
    const last = out.slice(-1)
    if (TRAIL_PUNCT.has(last)) {
      out = out.slice(0, -1)
      continue
    }
    if (last === ')') {
      const open = out.split('(').length - 1
      const close = out.split(')').length - 1
      if (close > open) {
        out = out.slice(0, -1)
        continue
      }
    }
    return out
  }
}

// —— 2026-12-21:被吞的尾巴全是 ASCII ——
//
// `预览地址是 **http://127.0.0.1:5180/**(dev server 还在后台跑)` 渲染成链接一路延到 `(dev`:
// 吞进去的是 `**(dev`,全 ASCII,上面"第一个非 ASCII"那刀切不到;GFM 的拖尾标点规则只摘**末尾**,
// `**` 后面还跟着 `(dev` 也摘不掉。所以切点再加一种:强调/删除线的收尾定界符。
//   · `**` / `~~`:出现在 URL 中间就切。真 URL 里几乎见不到连着两个 `*` 或 `~`,而模型给地址
//     加粗是常态——加粗未必紧贴在 URL 前面(`**地址 http://x/**(…)`),所以不要求前面有开头符。
//   · 单个 `*` / `_` / `~`(及 `__`):只在链接**紧前面**就是同一串定界符时才切
//     (`*http://x/a*(…)`)。`_` 在 URL 里太常见,不能无条件切。
// 代价:URL 路径里真带 `**` / `~~` 的会被切断——没见过这种地址,接受。

const DELIM_CHARS = '*_~'

/** 文字末尾连着的强调/删除线定界符(`**`、`_`、`~~` 这类,只取同一种字符)。 */
export function trailingDelimRun(before: string): string {
  const last = before.slice(-1)
  if (!last || !DELIM_CHARS.includes(last)) return ''
  let i = before.length - 1
  while (i > 0 && before[i - 1] === last) i--
  return before.slice(i)
}

/** URL 文字里第一个该切的位置(code unit 下标);没有就回 text.length。
 *  `opener` 是链接紧前面那串定界符(见上)。从协议头之后开始找,免得切在 `http:` 里。 */
function cutIndex(text: string, opener: string): number {
  let cut = text.length
  const nonAscii = text.search(/[^\x00-\x7f]/)
  if (nonAscii >= 0) cut = nonAscii
  const from = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/i.exec(text)?.[0].length ?? 0
  for (const run of ['**', '~~', opener]) {
    if (!run) continue
    const at = text.indexOf(run, from)
    if (at >= 0 && at < cut) cut = at
  }
  return cut
}

/** 字面自动链接的文字里,从第一个非 ASCII 处(或强调收尾符处,见上)切开、再摘拖尾标点,
 *  剩下的 URL 文字。不需要改或者切完不成样子(只剩协议头)时回 null。 */
export function boundedAutolinkText(text: string, opener = ''): string | null {
  const cut = cutIndex(text, opener)
  if (cut >= text.length) return null
  const kept = stripTrailingPunct(text.slice(0, cut))
  const head = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/i.exec(kept)
  if (!head || kept.length <= head[0].length) return null
  if (/[<>\\\s]/.test(kept)) return null // `<…>` 目的地里放不下这几个,宁可不改
  return kept
}

const ASCII_PUNCT = /[!-/:-@[-`{-~]/g

/** 找出所有需要改写的字面自动链接,返回改写后的源码;一处都没有就原样返回。 */
function rewriteSource(doc: string, tree: Root): string {
  const edits: { start: number; end: number; text: string; href: string }[] = []
  const visit = (node: Parent, inLink: boolean): void => {
    for (const child of node.children) {
      if (child.type === 'link' && !inLink && child.children.length === 1) {
        const only = child.children[0]
        if (only.type === 'text' && isLiteralAutolink(child, only)) {
          const start = child.position!.start.offset!
          const end = child.position!.end.offset!
          const kept =
            doc.slice(start, end) === only.value
              ? boundedAutolinkText(only.value, trailingDelimRun(doc.slice(0, start)))
              : null
          if (kept) {
            const href = child.url === `http://${only.value}` ? `http://${kept}` : kept
            edits.push({ start, end: start + kept.length, text: kept, href })
          }
        }
      }
      if (isParent(child)) visit(child, inLink || child.type === 'link' || child.type === 'linkReference')
    }
  }
  visit(tree, false)
  if (!edits.length) return doc
  let out = doc
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    const label = e.text.replace(ASCII_PUNCT, (c) => `\\${c}`)
    out = `${out.slice(0, e.start)}[${label}](<${e.href}>)${out.slice(e.end)}`
  }
  return out
}

/** remark 插件:排在 `remarkParse` 之后、和 `remarkGfm` 一起用,见文件头。
 *  ① 包一层 parser:解析 → 改写源码 → 重解析(最多几轮,一段被吞的尾巴里可能还藏着下一条 URL);
 *  ② transformer:改写不了的(域名带非 ASCII 等)再按老办法切末尾非 ASCII 兜底。
 *  前面没挂 remarkParse(`this.parser` 为空)时只做 ②。 */
export function remarkFixAutolinkTrail(this: Processor) {
  // remark-parse 产出的就是 mdast Root;unified 这一层只知道是个 unist Node。
  const inner = this.parser as Parser<Root> | undefined
  if (inner) {
    this.parser = (doc, file) => {
      let src = doc
      let tree = inner(src, file)
      for (let i = 0; i < 4; i++) {
        const next = rewriteSource(src, tree)
        if (next === src) break
        src = next
        tree = inner(src, file)
      }
      return tree
    }
  }
  return (tree: Root): void => {
    walk(tree)
  }
}
