// Markdown 的**解析**这一步:电脑端和手机端只有这一份配置。
//
// 为什么值得共用:两边渲染的是**同一段回话**(手机就是电脑那份会话的另一块屏)。
// `gfm`/`breaks` 这两个开关一旦分叉,同一条消息在两块屏上换行都不一样,而没人说得清
// 哪个是对的 —— 和 `chat-lines`「四条路只有一套转换」是同一条规矩。
//
// ⚠️ 这儿只管解析,不管安全 —— remark/rehype 的 raw HTML 通道原样放行,`parseMarkdown`
//    吐出来的是**脏 HTML**。往 DOM 里塞之前必须先经过一道,而两端选的那道不一样(有意的):
//
//      · 电脑端(ui-shared.tsx):解析完 **DOMPurify.sanitize**。那儿要渲染的是方案 tab 和
//        用户自己的 .md 预览 —— markdown 里内嵌 HTML 是正当用法,不该被打成字面文字。
//      · 手机端(mobile/src/md.ts):解析**之前**把 `<` 转义掉,一个标签都进不来,于是不需要
//        DOMPurify。代价是她回话里贴的 HTML 会显示成字面文字 —— 在手机上那反而是想要的。
//
// 别在这儿加"顺手 sanitize 一下"的便利封装:那会让手机端把 DOMPurify 又拖回去。
// 同理,电脑端独有的扩展语法(公式/提示块/高亮)住在 markdown-desktop.ts,从 `buildProcessor` 的
// `extra` 塞进来 —— 公共配置仍只有这一份,但手机冷启动包不必背 remark-math。
//
// —— 2026-09-30:从 marked 换成 remark/rehype ——
//
// 根因是 `<details>` 这类**容器型**原始 HTML:marked 的 token 流是扁平的,`<details>` 和
// `<summary>` 只是两个独立的 html token,渲染出来的 DOM 却是嵌套的 —— 这个"流是平的、
// 真实 DOM 是嵌套的"落差,砸中了两处下游:桌面端「双击块编辑」的对齐算法(md-blocks.ts,
// 靠 marked 的扁平 token 流和顶层 DOM 元素按文档序对齐)、以及标题位置的精确追踪
// (md-task-toggle.ts 干脆放弃了 token 树,手写逐行正则扫描)。remark 的 mdast 在任意深度
// 都带精确的 `position.start/end.offset`,`rehype-raw` 用 parse5(真正的 HTML5 解析器)
// 重新解析原始 HTML 片段,`<details>`/`<summary>` 这类容器天然被正确嵌套 —— 这正是 marked
// 的 token 模型结构性做不到的。
//
// 桌面端聊天时间线(chat-views.tsx)其实早就在用 react-markdown(=remark 的一层皮),
// 只是没接 rehype-raw,所以聊天里的 `<details>` 一直是被转义成字面文字、不是这次要修的口子。
// 这次改的是 shared 这一份 —— 桌面端「文件预览 / 双击块编辑」和手机端两处共用的那份。
//
// 体积代价记在 `mobile/src/boundary.test.ts` 的 `MAX_EAGER_KB` —— 手机端此前刻意绕开
// remark 全家桶就是为了这道体积闸,这次是照用户指示把那道闸也一起抬。

import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'
import remarkBreaks from 'remark-breaks'
import remarkFrontmatter from 'remark-frontmatter'
import remarkRehype from 'remark-rehype'
import rehypeRaw from 'rehype-raw'
import { toHtml } from 'hast-util-to-html'
import { visit } from 'unist-util-visit'
import type { Root as MdastRoot, Heading, PhrasingContent } from 'mdast'
import type { Root as HastRoot, Element as HastElement } from 'hast'
import type { Options as RemarkRehypeOptions } from 'remark-rehype'
import type { Pluggable } from 'unified'
import { remarkFixAutolinkTrail } from './md-autolink-trail'

// —— 标题的 `id`:文档内锚点(`[§11](#11-实施…)`)唯一的落点 ——
//
// 2026-08-31 用户报「预览文档中的链接为什么点击不跳转」(设计文档 顶部那两条
// 「先读这一节」的跳转)。根因就在这一层:**marked 从 v5 起不再给标题生成 `id`**,
// remark/rehype 同样不内置这件事(标准 remark-rehype 的默认标题处理器也不挂 id)——
// 于是这条规则原样搬过来,没有因为换了解析器就变了。
//
// ⚠️ slug 规则必须和 **GitHub 一致**,不许"顺手宽松一点":那些 .md 不是只给 Selena 看的,
//    在 Selena 里跳得动、推上去在 GitHub / VSCode 预览里跳不动是更难查的坏法。

/**
 * 一个标题文本 → GitHub 那套 anchor slug(`github-slugger` 的规则,逐条对齐):
 *
 *  ① 转小写(中文无变化);
 *  ② 删掉**除** Unicode 字母 / 数字 / 组合记号 / `_` / `-` / 空格 **以外**的一切 ——
 *     标点、`§`(U+00A7,符号类)、emoji 全删。设计文档 那两条锚点栽的正是这一条:
 *     手写成 `#§11-…` 而 GitHub 会把 `§` 删掉;
 *  ③ 空格 → `-`。注意②只删字符**不留位置**,所以 `骨架 + 一个` 会得到两个连字符
 *     (`+` 删掉,两侧的空格各变一个 `-`)—— 这不是 bug,GitHub 就是这么出的。
 *
 * HTML 实体(`&amp;`、`&nbsp;`)在②之前整条删掉:不删的话 `&` 和 `;` 被删、中间的
 * `amp` 是字母会留下来,凭空混进 id 里。
 *
 * 返回空串 = 这个标题里没有一个能进 slug 的字符(比如纯 emoji 标题)⇒ 调用方不挂 id。
 */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/&[#\w]+;/g, '')
    .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '')
    .replace(/ /g, '-')
}

/**
 * 标题的**纯文本**(内联标记剥掉):`## **a** \`b\`` 的 slug 判据是 `a b`,不是带 `**` 的原文。
 * 逻辑和旧版 `inlineText`(基于 marked token 树)一致,只是这次走的是 mdast 的 children。
 *
 * `html` 那一支要剥标签(`## <b>x</b>` 在 GitHub 上是 `x`;不剥的话 `b` 是字母会留下)。
 */
function inlineText(nodes: PhrasingContent[] | undefined): string {
  if (!nodes?.length) return ''
  let out = ''
  for (const n of nodes) {
    if (n.type === 'break') out += ' '
    else if (n.type === 'html') out += n.value.replace(/<[^>]*>/g, '')
    else if ('children' in n && n.children) out += inlineText(n.children as PhrasingContent[])
    else if ('value' in n && typeof n.value === 'string') out += n.value
  }
  return out
}

/**
 * remark 插件:给每个标题挂 GitHub 风格的 `id`(经 `data.hProperties` 传给 remark-rehype)。
 *
 * 重名标题按 GitHub 的办法让位:第二次出现的挂 `-1`、第三次 `-2` —— 计数器**必须**建在
 * 返回的 transformer 函数体内,不能建在这个 attacher 里:unified 的 processor 是冻结
 * 复用的(见下面 `buildProcessor`),attacher 只在搭管线那一刻跑一次,而 transformer 是
 * 每次 `runSync` 都会重新调用的那个函数 —— 建在这儿才能保证「每份文档从零开始」。
 */
function remarkHeadingIds() {
  return (tree: MdastRoot): void => {
    const slugSeen = new Map<string, number>()
    visit(tree, 'heading', (node: Heading) => {
      const base = headingSlug(inlineText(node.children))
      if (!base) return
      const used = slugSeen.get(base) ?? 0
      slugSeen.set(base, used + 1)
      const id = used ? `${base}-${used}` : base
      node.data = { ...node.data, hProperties: { ...node.data?.hProperties, id } }
    })
  }
}

/**
 * markdown → **未过滤**的 HTML。调用方负责过滤(见文件头)。
 *
 * @param source 这段 markdown 是**磁盘上的一个 .md 文件**吗?
 *
 * 这个开关只切"软折行算不算换行",而两种场景的正确答案是**相反**的(2026-08-21 用户报
 * 「md 预览右侧大量空白,调宽面板不重排」):
 *
 *   · 聊天正文 → 单个换行当 `<br>`(`remark-breaks`)。模型吐的单换行通常真是想换行
 *     (一行一条的列举),按 CommonMark 把它吃掉会糊成一段。
 *   · **文件预览 → 按 CommonMark 原样**(单换行=空格)。人写 .md 时习惯在 80 列手动折行,
 *     开着 `remark-breaks` 会把每一处软折行都变成 `<br>` —— 行长被**源文件**定死,面板
 *     拖多宽都不重排,右边留一大片空白。GitHub / VSCode 渲染 .md 时单换行都是空格,这儿
 *     必须跟它们一致:那份文件不是只给 Selena 看的。
 *
 * 两条 processor 在模块加载时各建一次、冻结复用(见下面 `buildProcessor`)—— 手机端
 * `mdHtml` 是流式热点(每来一个 token 就重解析正在长的那一条,见 mobile/src/md.ts),
 * 每次调用现搭一条 unified 管线(装 5 个插件)的开销测出来能把「块编辑对齐率」那份跑
 * 76 份仓内 .md 的测试拖到超时 —— 复用冻结的 processor 之后同一份测试跑不到 1 秒。
 *
 * 顶层块之间用 `\n` 连接、末尾补一个 `\n` —— 这是照抄 marked 的输出习惯(下游一些代码按
 * "每个顶层块占一行"这个假设写,例如 `md-blocks.ts` 的块对齐),而 `hast-util-to-html`
 * 默认不会在兄弟块之间插入任何空白。
 */
// —— front matter(2026-12-12)——
//
// `---\ntitle: x\n---` 开头的 .md 以前被画成一条 `<hr>` + 一个 `<h2>title: x</h2>`(后一行
// `---` 把前一行变成 setext 标题),还顺带往悬浮目录里塞了一条假标题。现在认成 front matter,
// 画成一个 `pre.md-frontmatter > code.language-yaml`(toml 同理)。
//
// 为什么**画出来**而不是藏掉(VS Code 预览是藏的):藏掉就是"文件里有、屏幕上没有"——
// 而且这块在预览里能双击就地改(md-blocks.ts 认它是一块),藏了就够不着了。GitHub 是画成
// 一张表,但那得解析 YAML,嵌套值怎么摆又是一套规则;原样的代码块不会误读任何一个值。
//
// ⚠️ **只有文件预览无条件开**(`source = true`)。front matter 是"文件"的概念;聊天那条管线
//    要是也无条件开,她哪条回话恰好以 `---` 起头、隔一行又一个 `---`,就会被吃成一块 yaml。
//    电脑端聊天/秘书/方案 tab 是**过了 `looksLikeFrontmatter` 那道闸**才开(见下);手机端不开。
export const FRONTMATTER_KINDS = ['yaml', 'toml'] as const

type MdHandler = NonNullable<NonNullable<RemarkRehypeOptions['handlers']>['yaml']>

const frontmatterHandler: MdHandler = (state, node) => {
  const value = 'value' in node && typeof node.value === 'string' ? node.value : ''
  const code: HastElement = {
    type: 'element',
    tagName: 'code',
    properties: { className: [`language-${node.type}`] },
    children: [{ type: 'text', value: value ? value + '\n' : '' }]
  }
  const pre: HastElement = { type: 'element', tagName: 'pre', properties: { className: ['md-frontmatter'] }, children: [code] }
  state.patch(node, pre)
  return pre
}

/** `toml` 不在 mdast 登记过的节点类型里,写成 Record<string> 才放得进 handlers。 */
const FRONTMATTER_HANDLERS: Record<string, MdHandler> = { yaml: frontmatterHandler, toml: frontmatterHandler }

/** 只解析 front matter 的那条管线:md-blocks.ts 拿它问"开头那块 front matter 到哪儿为止"。 */
const fmOnly = unified().use(remarkParse).use(remarkFrontmatter, [...FRONTMATTER_KINDS]).freeze()

/**
 * 这份**文件**开头的 front matter 在源文本里到哪儿为止(收尾那行 fence 的行尾,不含换行);
 * 没有就返回 -1。判据就是渲染用的同一个 micromark 扩展,不另写正则 —— 两边规则一分叉,
 * 块对齐就静默错位(md-blocks.ts 头注释讲的那种)。
 *
 * 只有开头是 `---` / `+++` 才真去解析:绝大多数 .md 第一个字符就排除了,不付整篇解析的钱。
 */
export function frontmatterEnd(md: string): number {
  if (!md.startsWith('---') && !md.startsWith('+++')) return -1
  const first = fmOnly.parse(md).children[0]
  if (!first || !(FRONTMATTER_KINDS as readonly string[]).includes(first.type)) return -1
  return first.position?.end.offset ?? -1
}

// —— 聊天里的 front matter:先过一道「长得真像」的闸(2026-12-17)——
//
// 上面那条 ⚠️ 的顾虑仍然成立:micromark 扩展只看「开头 `---`、后面又有一行 `---`」,中间是什么
// 都收。聊天/秘书/方案 tab 要认,就得先拿源文本判一道 —— **闸不过,整段照原来的插件解析**,
// 一个字节的差别都没有(调用方按这个结果选两份插件清单之一,不是在一棵树上事后改)。
//
// 闸:第一行恰好是 `---`(或 `+++`),之后有同样的收尾行,而且中间**每一个**非空行都长得像
// 配置 —— yaml 的 `key: 值` / `key:` / 缩进续行 / `- 列表项` / `# 注释`,toml 的 `key = 值` /
// `[表]`;第一行有内容的必须是 key 行。key 只认**小写字母或下划线开头**的 ASCII:front matter
// 的键几乎全是 title/date/tags/name/description 这种,而回话里的「Note: …」「注意:…」「**总结**:…」
// 都过不了。代价:`Title: x` 这种大写键的 front matter 在聊天里不认(文件预览照认,那边不过闸)。
const FM_YAML_LINE = /^(?:[a-z_][\w.-]*[ \t]*:(?:[ \t].*)?|[ \t]+\S.*|-[ \t]+\S.*|-|#.*)$/
const FM_TOML_LINE = /^(?:[a-z_][\w.-]*[ \t]*=[ \t]*\S.*|\[\[?[\w.-]+\]\]?|[ \t]+\S.*|#.*)$/
const FM_YAML_KEY = /^[a-z_][\w.-]*[ \t]*:(?:[ \t]|$)/
const FM_TOML_KEY = /^(?:[a-z_][\w.-]*[ \t]*=|\[)/

/** 这段**聊天**文字开头是不是一块像样的 front matter(规则见上)。 */
export function looksLikeFrontmatter(md: string): boolean {
  const fence = md.startsWith('---') ? '---' : md.startsWith('+++') ? '+++' : ''
  if (!fence) return false
  const lines = md.split('\n')
  if (lines[0].trimEnd() !== fence) return false
  const close = lines.findIndex((l, i) => i > 0 && l.trimEnd() === fence)
  if (close < 0) return false
  const body = lines.slice(1, close).map((l) => l.replace(/\r$/, '')).filter((l) => l.trim())
  if (!body.length) return false
  const [line, key] = fence === '---' ? [FM_YAML_LINE, FM_YAML_KEY] : [FM_TOML_LINE, FM_TOML_KEY]
  return key.test(body[0]) && body.every((l) => line.test(l))
}

// —— 手机端那一档:原始 HTML 当字面文字(2026-12-16)——
//
// 手机端不带 DOMPurify(体积,见 mobile/src/md.ts 文件头),以前的过滤是**解析之前**把 `<` 全换成
// `&lt;`。这一手在字符层面做,分不清 `<` 落在哪儿,砸了两处(设计文档 §5):
//   · 代码里:CommonMark 规定代码里**不解码实体**,`Array<T>` 显示成 `Array&lt;T>`——iOS「看完整
//     输出」把整段工具输出包进代码块,于是任何带 `<` 的输出都中招;mermaid/svgbob 源码同理;
//   · `<https://a.com>`:剩下的 `https://a.com>` 被当裸 URL,`>` 被吃进链接,点过去是错的地址。
// 改成在 **mdast 层**做:解析器自己已经分好了哪些是 HTML(`html` 节点),哪些是代码、哪些是
// 尖括号链接 —— 只把 `html` 节点换成文字,其余照常。效果和原来一样是"一个标签都进不来"
// (`html` 是 mdast 里唯一能产出原始标签的节点),而且这一档**不接 rehype-raw、也不开
// allowDangerousHtml**:就算哪天漏了一个 `html` 节点,remark-rehype 默认也是把它丢掉,不是吐出来。
//
// 块级的 HTML(`<details>` 独占一行那种)是 flow 内容,直接换成 text 会变成没有段落的裸字,
// 所以包一层段落 —— 和原来 `&lt;details>` 被解析成一段文字的样子一致。
const FLOW_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition'])

function remarkHtmlAsText() {
  return (tree: MdastRoot): void => {
    visit(tree, 'html', (node, index, parent) => {
      if (!parent || index === undefined) return
      const text = { type: 'text' as const, value: node.value }
      parent.children[index] = (
        FLOW_PARENTS.has(parent.type) ? { type: 'paragraph', children: [text] } : text
      ) as (typeof parent.children)[number]
    })
  }
}

// extra:调用方塞进来的额外 remark 插件,排在公共那几样之后、htmlAsText/breaks 之前。
// 电脑端那几样(公式、提示块、==高亮==)由 markdown-desktop.ts 塞 —— **不在这个文件里 import**:
// 手机端 import 的是这个文件,写在这儿哪怕不开,remark-math 那串也会被打进手机冷启动包
// (2026-12-17 实测 497.0kB,撞了 boundary.test.ts 的 496)。
export function buildProcessor(
  withBreaks: boolean,
  frontmatter = false,
  htmlAsText = false,
  extra: readonly Pluggable[] = [],
) {
  // singleTilde:false —— 删除线只认 `~~x~~`。remark-gfm 默认连单个 `~` 也配对成删除线,
  // 中文回答里 `69~98 → 1649~1678` 这种范围写法会被划掉中段、吃掉两个 `~`。
  // 和 chat-views.tsx 的 MD_REMARK、iOS MarkdownText.escapeSingleTildes 是同一条规则。
  //
  // remarkCjkFriendly(*/**)和 remarkCjkFriendlyGfmStrikethrough(~~)—— CommonMark 的
  // 定界规则规定「左边是标点的 `**`,右边得是空白或标点才能收尾」,中文不打空格,
  // `**适合做，但要收窄范围。**只做` 收不了尾,两个 `**` 原样露出来。这两个插件对
  // 中日韩字符放宽这条,英文行为不变。⚠️ 删除线那个**替换**了 gfm 的 `~~` 分词器,
  // 自己也默认 singleTilde:true —— 不再传一遍 false,上面那条修复就被它悄悄撤销了。
  const p = unified().use(remarkParse)
  if (frontmatter) p.use(remarkFrontmatter, [...FRONTMATTER_KINDS])
  p.use(remarkGfm, { singleTilde: false })
    .use(remarkCjkFriendly)
    .use(remarkCjkFriendlyGfmStrikethrough, { singleTilde: false })
    .use(remarkFixAutolinkTrail)
    .use(remarkHeadingIds)
  if (extra.length) p.use([...extra])
  // 排在 remarkBreaks 前面:块级 HTML 换成的那段文字里的换行,和别的段落一样按 `<br>` 画。
  if (htmlAsText) p.use(remarkHtmlAsText)
  if (withBreaks) p.use(remarkBreaks)
  if (htmlAsText) return p.use(remarkRehype, { handlers: FRONTMATTER_HANDLERS }).freeze()
  return p
    .use(remarkRehype, { allowDangerousHtml: true, handlers: FRONTMATTER_HANDLERS })
    .use(rehypeRaw)
    .freeze()
}

const noHtmlProcessor = buildProcessor(true, false, true)

/**
 * markdown → HTML,**原始 HTML 一律当字面文字**(手机端用,见上面 `remarkHtmlAsText`)。
 * 其余和电脑端 `parseMarkdown(md)`(markdown-desktop.ts,聊天那一档)一样,只差电脑端塞的那几样
 * 扩展语法(公式/提示块/==高亮==,手机上原样显示成字)。输出里不会有 markdown 自己生成之外的标签,
 * 但 `[x](javascript:…)` 这种 href 照样会吐出来 —— 摘 href 是调用方的事(mobile/src/md.ts 的 fixLinks)。
 */
export function parseMarkdownNoHtml(md: string): string {
  return run(noHtmlProcessor, md)
}

/** 冻结 processor 共用的那几步(这里的 noHtml 和 markdown-desktop.ts 的两条)。只认用得到的两个方法,省得为 unified 的泛型签名写一长串。 */
export type Proc = { parse(md: string): MdastRoot; runSync(tree: MdastRoot, file?: string): unknown }

export function run(processor: Proc, md: string): string {
  const mdast = processor.parse(md)
  // 原文一并递进去:有的 transformer 要按位置回看源码(md-math.ts 的 dropPriceLikeMath)。
  const hast = processor.runSync(mdast, md) as HastRoot
  if (!hast.children.length) return ''
  return hast.children.map((n) => toHtml(n)).join('\n') + '\n'
}
