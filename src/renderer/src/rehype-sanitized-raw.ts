// 聊天时间线(react-markdown)里的原始 HTML:**按 HTML 画出来,过一道 DOMPurify**。
//
// 2026-12-17 之前时间线不接 rehype-raw,她回话里的 `<details>` / `<kbd>` / `<sub>` / `<br>` 全是
// 字面文字;同一段话在秘书抽屉 / 方案 tab(ui-shared.tsx 的 renderMarkdown = parseMarkdown +
// DOMPurify.sanitize)里却是真的标签。用户要「html 全支持」,口径就对齐那一边:**能画的标签全画,
// 过滤规则和 renderMarkdown 逐字一样 —— DOMPurify 默认配置**(script、on* 事件、javascript: 链接
// 摘掉,其余放行)。
//
// 为什么不是 rehype-raw + rehype-sanitize:rehype-sanitize 的默认 schema 是 GitHub 那份白名单
// (摘 style、摘大半标签),要「和秘书/方案一样」就得手写一份放宽的 schema —— 那是在重写一个
// DOMPurify,两边的规则迟早分叉。这里直接用同一个 DOMPurify:
//
//   hast(raw 节点保持原样)──toHtml(allowDangerousHtml)──▶ 一整段 HTML 字符串
//     ──DOMPurify.sanitize──▶ 干净的 HTML ──hast-util-raw(parse5)──▶ hast
//
// 一次 parse5 同时完成了 rehype-raw 的那件事(`<details>` 开、`</details>` 关分在两个 raw 节点里,
// 要拼回一整段才嵌得对 —— 所以不能逐个 raw 节点单独过滤)。
//
// 代价:
//   · 转一圈之后 hast 节点没有 position。时间线的 MD_COMPONENTS / rehypeFileMentions 都不读它
//     (2026-12-17 核过);以后谁要按 position 对齐源码,得知道这一档的消息拿不到。
//   · **没有 raw 节点的消息原样放过**,一个字都不转 —— 绝大多数回话没有 HTML,流式每个 token 都重渲,
//     不能让它们白付一次序列化 + 解析。
import DOMPurify from 'dompurify'
import { toHtml } from 'hast-util-to-html'
import { raw } from 'hast-util-raw'
import type { Root, Nodes } from 'hast'

function hasRaw(n: Nodes): boolean {
  if (n.type === 'raw') return true
  return 'children' in n && n.children.some((c) => hasRaw(c as Nodes))
}

/** 纯函数那一半,单测直接打它(DOMPurify 需要 window,测试文件走 jsdom)。 */
export function sanitizeRawTree(tree: Root): Root {
  if (!hasRaw(tree)) return tree
  const html = toHtml(tree, { allowDangerousHtml: true })
  const clean = DOMPurify.sanitize(html)
  const out = raw({ type: 'root', children: [{ type: 'raw', value: clean }] }) as Root
  tree.children = out.children
  return tree
}

export function rehypeSanitizedRaw() {
  return (tree: Root): void => {
    sanitizeRawTree(tree)
  }
}
