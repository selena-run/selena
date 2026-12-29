// 两个 GitHub 认、CommonMark/GFM 规范里没有的写法(2026-12-17)。只给电脑端的 md 管线
// (聊天时间线、秘书 / 方案 tab、md 文件预览);手机端不接(它的样式表里没有这两样)。
//
//   ① 提示块:`> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]` 开头的引用块
//      → `<div class="markdown-alert markdown-alert-note">` + 一行标题。类名和 GitHub 输出一字不差,
//      判据也照 GitHub:标记必须是引用块第一段的**第一行、独占一行**(后面紧跟换行或者段落结束),
//      大小写不敏感;不认识的类型(`[!FOO]`)原样是一个普通引用块。
//   ② 高亮:`==字==` → `<mark>`。GitHub 其实不认这个(Obsidian / Typora / MDXEditor 认),但待办备注
//      那块编辑器(MDXEditor)会**写出**这种标记 —— 同一段文字贴进聊天 / 存成 .md 预览,不该一边是
//      高亮一边是两对等号。
//      ⚠️ 这是在**文本节点上**按正则切的,不是 micromark 的分词器:`==` 中间夹了别的标记
//      (`==**粗**==`)就不认 —— 两对 `==` 落在不同的文本节点里。代码里的 `==`(`a == b`)天然不碰:
//      代码不是文本节点。`a == b == c` 这种两边带空格的也不认(规则同删除线:左 `==` 后面、右 `==`
//      前面不能是空白),免得把正文里的比较式吃掉。
//
// 两个插件都要排在 remark-breaks **前面**:提示块的标记后面那个换行要在它变成 `<br>` 之前切掉。
import { visit, SKIP } from 'unist-util-visit'
import type { Root, Paragraph, PhrasingContent, Text } from 'mdast'

const ALERT_TITLES = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution'
} as const

const ALERT_RE = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n|$)/i

export function remarkGithubAlerts() {
  return (tree: Root): void => {
    visit(tree, 'blockquote', (node) => {
      const first = node.children[0]
      if (first?.type !== 'paragraph') return
      const lead = first.children[0]
      if (lead?.type !== 'text') return
      const m = ALERT_RE.exec(lead.value)
      if (!m) return
      // 标记独占一行:要么后面还有字(换行之后),要么这一段只有这个标记。`[!NOTE] 正文` 同一行的不认。
      const rest = lead.value.slice(m[0].length)
      // 正则里 `$` 那一支 = 这个文本节点到头了:后面只许是硬换行(`[!NOTE]  ` / `[!NOTE]\`)或者什么都没有。
      if (!m[0].endsWith('\n') && first.children.length > 1 && first.children[1].type !== 'break') return
      const kind = m[1].toLowerCase() as keyof typeof ALERT_TITLES
      if (rest) lead.value = rest
      else first.children.shift()
      // 标记那一行吃完之后,这一段可能以一个硬换行开头(`[!NOTE]  ` 行尾两空格),一并去掉。
      if (first.children[0]?.type === 'break') first.children.shift()
      if (!first.children.length) node.children.shift()
      const title: Paragraph = {
        type: 'paragraph',
        children: [{ type: 'text', value: ALERT_TITLES[kind] }],
        data: { hProperties: { className: ['markdown-alert-title'] } }
      }
      node.children.unshift(title)
      node.data = {
        ...node.data,
        hName: 'div',
        hProperties: { ...node.data?.hProperties, className: ['markdown-alert', `markdown-alert-${kind}`] }
      }
    })
  }
}

/** `==x==`:左 `==` 后面、右 `==` 前面都不是空白,中间不跨行、不含 `==`。 */
const MARK_RE = /==(?=[^\s=])((?:(?!==)[^\n])*?[^\s=])==/g

/** mdast 里没有登记 mark 节点;借 `data.hName` 让 remark-rehype 画成 `<mark>`,类型名给 md-visible 等遍历者看。 */
export interface MarkNode {
  type: 'mark'
  children: PhrasingContent[]
  data: { hName: 'mark' }
}

export function remarkMark() {
  return (tree: Root): void => {
    visit(tree, 'text', (node: Text, index, parent) => {
      if (!parent || index === undefined || !node.value.includes('==')) return
      const out: PhrasingContent[] = []
      let last = 0
      for (const m of node.value.matchAll(MARK_RE)) {
        const at = m.index ?? 0
        if (at > last) out.push({ type: 'text', value: node.value.slice(last, at) })
        const mark: MarkNode = { type: 'mark', children: [{ type: 'text', value: m[1] }], data: { hName: 'mark' } }
        out.push(mark as unknown as PhrasingContent)
        last = at + m[0].length
      }
      if (!out.length) return
      if (last < node.value.length) out.push({ type: 'text', value: node.value.slice(last) })
      ;(parent.children as PhrasingContent[]).splice(index, 1, ...out)
      // 新插进去的节点里没有可再切的 `==`(mark 里面那段是切剩的),跳过它们。
      return [SKIP, index + out.length]
    })
  }
}
