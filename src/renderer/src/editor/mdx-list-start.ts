// 有序列表的起始编号(`9. 10.`)在备注(MDXEditor)里进出都不丢(2026-12-13)。
//
// MDXEditor 4.2.3 的 listsPlugin 两头都把 mdast 的 `start` 丢了:
//   · 导入 plugins/lists/MdastListVisitor.js:`$createListNode(listType)`,没传 start → 一律从 1 数;
//   · 导出 plugins/lists/LexicalListVisitor.js:`addAndStepInto('list', { ordered, spread })`,没写 start
//     → remark 序列化时又从 1. 开始写。
// 于是备注里写「9. 10.」显示成 ①②,保存一次文件里也变成 1. 2.(内容被改,不只是显示)。
// Lexical 的 ListNode 本身是认 start 的(`$createListNode(type, start)`,DOM 上写 `start` 属性,
// 子项 value 也按它排),缺的只是 MDXEditor 这两步转换。
//
// 做法:同 testNode / testLexicalNode 再注册一对 priority 更高的 visitor(两边都按 priority 降序
// 取第一个命中的,库自己的是 0),其余逐字照抄库里那两个,只多带一个 start。
//
// ⚠️ 住在 `editor/` 下、直接 import `@lexical/list`:理由同 mdx-emacs-kill.ts 文件头 ——
//    它是 `@mdxeditor/editor` 的直接依赖(不是 peer),MDXEditor 自己的自定义插件就这么写。
import type { ElementNode } from 'lexical'
import { $createListItemNode, $createListNode, $isListItemNode, $isListNode, type ListNode } from '@lexical/list'
import type { List } from 'mdast'
import {
  addExportVisitor$,
  addImportVisitor$,
  realmPlugin,
  type LexicalExportVisitor,
  type MdastImportVisitor
} from '@mdxeditor/editor'

export const MdastListStartVisitor: MdastImportVisitor<List> = {
  testNode: 'list',
  priority: 1,
  visitNode({ mdastNode, lexicalParent, actions }) {
    const listType = mdastNode.children.some((e) => typeof e.checked === 'boolean') ? 'check' : mdastNode.ordered ? 'number' : 'bullet'
    // `0.` 开头也是合法的有序列表,所以是 ?? 不是 ||
    const lexicalNode = $createListNode(listType, listType === 'number' ? (mdastNode.start ?? 1) : 1)
    if ($isListItemNode(lexicalParent)) {
      const dedicatedParent = $createListItemNode()
      dedicatedParent.append(lexicalNode)
      lexicalParent.insertAfter(dedicatedParent)
    } else {
      ;(lexicalParent as ElementNode).append(lexicalNode)
    }
    actions.visitChildren(mdastNode, lexicalNode)
  }
}

export const LexicalListStartVisitor: LexicalExportVisitor<ListNode, List> = {
  testLexicalNode: $isListNode,
  priority: 1,
  visitLexicalNode({ lexicalNode, actions }) {
    const ordered = lexicalNode.getListType() === 'number'
    const start = lexicalNode.getStart()
    // 从 1 开始的不写 start:和库原来的产物逐字一样,不让存量备注因为这次改动整篇变 diff
    actions.addAndStepInto('list', { ordered, spread: false, ...(ordered && start !== 1 ? { start } : {}) })
  }
}

export const mdxListStartPlugin = realmPlugin({
  init(realm) {
    realm.pubIn({
      [addImportVisitor$]: MdastListStartVisitor,
      [addExportVisitor$]: LexicalListStartVisitor
    })
  }
})
