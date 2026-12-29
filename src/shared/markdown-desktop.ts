// 电脑端的 markdown → (脏)HTML:`shared/markdown.ts` 那份公共配置,再加电脑端独有的扩展语法 ——
// `$$…$$` / `\(…\)` 公式(md-math.ts;文件预览那档另认单个 `$`)、`> [!NOTE]` 提示块和 `==高亮==`(md-gfm-extras.ts)。
//
// 为什么单独一个文件:手机端 import 的是 markdown.ts。这几样的 import 写在那边,哪怕手机那条
// processor 不开,remark-math 那串也会被打进手机冷启动包(2026-12-17 实测 497.0kB,撞了
// mobile/src/boundary.test.ts 的 496)。手机端不开它们的理由:没有 KaTeX,样式表里也没有提示块
// 和 mark,开了只是把原样的字换成一块没样式的东西。
//
// 安全那道(DOMPurify)仍然是调用方的事,见 markdown.ts 顶部。

import type { Pluggable } from 'unified'
import { buildProcessor, looksLikeFrontmatter, run } from './markdown'
import { remarkMathDesktop } from './md-math'
import { remarkGithubAlerts, remarkMark } from './md-gfm-extras'
import { remarkEmojiShortcodes, remarkSubSup } from './md-subsup-emoji'
import { remarkCodeUrlLinks } from './md-code-url'

// 上下标 / emoji 短码(2026-12-17,md-subsup-emoji.ts):三处都认,聊天时间线那份清单在 md-chat-remark.ts。
// 反引号里的 URL 可点(2026-12-21,md-code-url.ts):只挂聊天那档,文件预览(FILE_EXTRAS)不挂,理由见该文件头。
export const DESKTOP_EXTRAS: readonly Pluggable[] = [
  remarkMathDesktop,
  remarkGithubAlerts,
  remarkMark,
  remarkSubSup,
  remarkEmojiShortcodes,
  remarkCodeUrlLinks
]
// md 文件预览多认单个 `$` 的行内公式(和 GitHub 对齐,理由见 md-math.ts 文件头);聊天那档不认。
const FILE_EXTRAS: readonly Pluggable[] = [
  [remarkMathDesktop, { singleDollar: true }],
  remarkGithubAlerts,
  remarkMark,
  remarkSubSup,
  remarkEmojiShortcodes
]

const chatProcessor = buildProcessor(true, false, false, DESKTOP_EXTRAS)
const fileProcessor = buildProcessor(false, true, false, FILE_EXTRAS)
// 聊天那档开头确实是一块 front matter 时用这条(闸见 markdown.ts 的 looksLikeFrontmatter;
// 闸不过就是原来那条,一个字节不差)。画法和文件预览同一个 handler:`pre.md-frontmatter`。
const chatFmProcessor = buildProcessor(true, true, false, DESKTOP_EXTRAS)

/** `source`:md 文件预览那一档(认 front matter、单换行不折行,CommonMark 原味);否则聊天那一档。 */
export function parseMarkdown(md: string, source = false): string {
  if (source) return run(fileProcessor, md)
  return run(looksLikeFrontmatter(md) ? chatFmProcessor : chatProcessor, md)
}
