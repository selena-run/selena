// 聊天时间线那几处 <ReactMarkdown> 的 remark 插件清单 —— **只有这一份**。
//
// 单独成文件是因为它有两个消费者,而它们必须看到同一棵 mdast:
//   · chat-views.tsx 的 MD_REMARK:真的把她的回话画出来;
//   · md-visible.ts:swoop 按「屏幕上看得见的字」切候选行(2026-12-04 之前是按 markdown 源文本切,
//     `**会议**纪要` 搜「会议纪要」0 条 —— 人看得见的是渲染后的字,搜的却是源码)。
// 两边插件一分叉(比如这边加了 singleTilde、那边没加),swoop 列出来的行就和屏幕上的对不上,
// 而且不报错。
//
// 各插件为什么在、为什么是这个顺序,见 chat-views.tsx 的 MD_REMARK 那段注释和
// shared/markdown.ts 的 buildProcessor(秘书/方案 tab 那条管线多一个标题锚点)。
//
// remarkBreaks(2026-12-17):段内单换行画成 `<br>`。以前时间线按 CommonMark 把单换行吃成空格,
// 同一条回话在秘书抽屉 / 方案 tab(shared/markdown.ts 的 chatProcessor,一直挂着 breaks)和
// 手机上是一行一条,在时间线里糊成一段 —— 模型吐的单换行通常真是想换行(一行一条的列举)。
// 文件预览(.md 文件)仍按 CommonMark,那是另一条管线(buildProcessor(false)),不受这里影响。
// 排最后:它把 text 节点里的 `\n` 拆成 break,前面几个插件产出的文字也要一起拆。
import type { PluggableList } from 'unified'
import type { Root } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkFrontmatter from 'remark-frontmatter'
import { FRONTMATTER_KINDS, looksLikeFrontmatter } from '../../shared/markdown'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'
import remarkBreaks from 'remark-breaks'
import { remarkFixAutolinkTrail } from '../../shared/md-autolink-trail'
import { remarkCodeUrlLinks } from '../../shared/md-code-url'
import { remarkMathDesktop } from '../../shared/md-math'
import { remarkGithubAlerts, remarkMark } from '../../shared/md-gfm-extras'
import { remarkEmojiShortcodes, remarkSubSup } from '../../shared/md-subsup-emoji'

export const CHAT_REMARK_PLUGINS: PluggableList = [
  [remarkGfm, { singleTilde: false }],
  remarkCjkFriendly,
  [remarkCjkFriendlyGfmStrikethrough, { singleTilde: false }],
  remarkFixAutolinkTrail,
  // 整段是一个地址的行内代码包成链接(2026-12-21,md-code-url.ts)。秘书 / 方案那档同挂,文件预览不挂。
  remarkCodeUrlLinks,
  // `$$…$$` / `\(…\)` 公式(2026-12-17),和 shared/markdown.ts 的 chatProcessor 同一个插件。
  remarkMathDesktop,
  // `> [!NOTE]` 提示块、`==高亮==`(2026-12-17)。必须在 remarkBreaks 前面(见 md-gfm-extras.ts 文件头)。
  remarkGithubAlerts,
  remarkMark,
  // `H~2~O` / `2^10^` 上下标、`:smile:` emoji 短码(2026-12-17,防误判规则见 md-subsup-emoji.ts 文件头)。
  remarkSubSup,
  remarkEmojiShortcodes,
  remarkBreaks
]

// —— 开头是 front matter 的那种回话(2026-12-17)——
//
// 闸在 shared/markdown.ts 的 looksLikeFrontmatter(秘书/方案 tab 的 parseMarkdown 用同一个)。
// 过了闸才换这份清单:remark-frontmatter 把开头那块认成 yaml/toml 节点,再就地换成同语言的
// `code` 节点 —— 于是它走的就是普通代码块那条路(CodeBlock 的复制按钮、高亮、md-visible 按代码块
// 逐行收字),不用在五处 <ReactMarkdown> 上各挂一份 remark-rehype handler。
// (react-markdown 默认把 yaml/toml 节点**整个丢掉**:mdast-util-to-hast 给它们登记的是 ignore。)
// 文件预览/秘书那边画成 `pre.md-frontmatter > code.language-yaml`,这边是 `pre > code.language-yaml`,
// 样式表里没有单给 .md-frontmatter 的规则,看起来一样。
function remarkFrontmatterAsCode() {
  return (tree: Root): void => {
    const first = tree.children[0] as Root['children'][number] | undefined
    if (!first || (first.type !== 'yaml' && (first.type as string) !== 'toml')) return
    const value = 'value' in first ? String(first.value) : ''
    tree.children[0] = { type: 'code', lang: first.type, meta: null, value, position: first.position }
  }
}

export const CHAT_REMARK_PLUGINS_FM: PluggableList = [
  [remarkFrontmatter, [...FRONTMATTER_KINDS]],
  remarkFrontmatterAsCode,
  ...CHAT_REMARK_PLUGINS
]

/** 这段文字该用哪份清单:开头像样的 front matter → 带 front matter 的那份;否则就是 CHAT_REMARK_PLUGINS 本身。 */
export function chatRemarkPlugins(md: string): PluggableList {
  return looksLikeFrontmatter(md) ? CHAT_REMARK_PLUGINS_FM : CHAT_REMARK_PLUGINS
}
