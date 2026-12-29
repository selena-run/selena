// 反引号里的 URL 也能点 —— `` `http://devhost:8181` `` 包成 `[`http://devhost:8181`](http://devhost:8181)`。
//
// 2026-12-21 扫历史会话(节点上 480 个会话、8109 个助手文本块):写在反引号里的 URL 有 105 处,
// 其中 77 处整段反引号就是一个地址 —— 她就是在给你一个地址,只是习惯性地加了代码格式。CommonMark
// 里行内代码不做自动链接,于是这些全是死字;裸写的 URL 反倒只有 104 处。
//
// 在 mdast 层包一层 link(而不是在 hast / 组件里换标签):
//   · 产出的就是普通 `<a href><code>…</code></a>`,点击、右键菜单、localhost 进右侧预览全由
//     link-open.tsx 的 LinkLayer 接管,不用另写打开逻辑;
//   · 聊天时间线(md-chat-remark.ts)和秘书 / 方案那档(markdown-desktop.ts)是两条管线,
//     remark 插件两边都能挂,一份判据。
//
// 只认"整段就是一个可用地址"的,宁缺毋滥:
//   · 带空白的不认 —— `curl http://…`、`POST https://…` 是命令,不是地址;
//   · 占位记号不认 —— `<后缀>`、`{id}`、`$HOST`、`*`、`…`:点过去是个错地址,比不能点更坏;
//   · 已经在链接里的(`[`x`](u)`)不动;
//   · 不带协议的只认 `localhost:端口` / `127.0.0.1:端口`(本机起的服务,点了进右侧预览),
//     别的 `host:port` 分不清是地址还是 `ssh` 目标、配置值,不认。
// md 文件预览(markdown-desktop.ts 的 fileProcessor)**不挂**:文档里加了代码格式的 URL 多是
// 示例接口,GitHub 也不把行内代码做成链接,文件预览跟它保持一致。

import type { InlineCode, Link, Parent, Root } from 'mdast'

const LOCAL_NO_SCHEME = /^(?:localhost|127\.0\.0\.1):\d{2,5}(?:[/?#]\S*)?$/i

/** 一段行内代码的文字 → 该链去哪;不是"整段就是一个可用地址"时回 null。 */
export function codeUrlHref(raw: string): string | null {
  const t = raw.trim()
  if (!t || /\s/.test(t)) return null
  // 占位 / 通配 / 省略 / 模板记号;`[` `]` 一并挡掉(IPv6 字面量地址极少单独出现,挡掉可接受)。
  if (/[<>{}[\]$*`"'\\|^]|…|\.\.\./.test(t)) return null
  const href = /^https?:\/\//i.test(t) ? t : LOCAL_NO_SCHEME.test(t) ? `http://${t}` : null
  if (!href) return null
  // 主机名带中文的多半是占位(`https://git.你的域名`,历史会话里真出现过),真的中文域名在聊天里极少。
  // 要在 new URL 之前看:它会把主机名转成 punycode(`xn--…`)。
  const rawHost = /^[a-z]+:\/\/([^/?#:]*)/i.exec(href)?.[1] ?? ''
  if (/[^\x00-\x7f]/.test(rawHost)) return null
  try {
    const u = new URL(href)
    if (!u.hostname) return null
    // RFC 2606 / 6761 保留的示例域名:点过去不会是她想给你的那个地址。
    if (/(?:^|\.)example\.(?:com|org|net)$|\.(?:example|invalid|test)$/i.test(u.hostname)) return null
  } catch {
    return null
  }
  return href
}

function walk(node: Parent, inLink: boolean): void {
  const kids = node.children
  for (let i = 0; i < kids.length; i++) {
    const child = kids[i]
    if (child.type === 'inlineCode' && !inLink) {
      const href = codeUrlHref(child.value)
      if (href) {
        const link: Link = { type: 'link', url: href, title: null, children: [child as InlineCode], position: child.position }
        kids[i] = link
      }
      continue
    }
    if ('children' in child) walk(child as Parent, inLink || child.type === 'link' || child.type === 'linkReference')
  }
}

/** remark 插件:整段是一个地址的行内代码包成链接,见文件头。 */
export function remarkCodeUrlLinks() {
  return (tree: Root): void => {
    walk(tree, false)
  }
}
