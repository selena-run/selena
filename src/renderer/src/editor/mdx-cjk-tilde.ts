// 备注(MDXEditor)的 `**` / `~` 规则跟聊天对齐:中文标点收尾的加粗认得出来,单个 `~` 不划线(2026-12-16)。
//
// MDXEditor 4.2.3 的 corePlugin(plugins/core/index.js 的 init)写死了:
//   · 解析 `addSyntaxExtension$: [gfmStrikethrough(), …]` —— 不带参数,`singleTilde` 默认 true,
//     于是 `69~98 和 ~删~` 里的 `~删~` 被划掉;
//   · 没有 cjk-friendly,`**适合做，但要收窄范围。**只做` 的收尾 `**` 前是全角标点、后是汉字,
//     CommonMark 判它不能收尾 → 整段原样显示星号;
//   · 序列化 `addToMarkdownExtension$: [gfmStrikethroughToMarkdown(), …]`,它的 unsafe 规则
//     `{ character: '~', inConstruct: 'phrasing' }` 见 `~` 就转义。
// 后两条不只是显示问题 —— 备注只要改一个字保存,文件就被改写:
//   `**…。**只做` → `\*\*…。\*\*只做`(加粗永久变星号字面量)、`69~98` → `69\~98`、`~删~` → `~~删~~`。
//
// 做法:init 里把 core 塞进去的那两项**换掉**,不是追加。
//   · 解析:micromark 合并扩展时,后加的构造排在前面、失败了再试后面的(micromark-util-combine-
//     extensions 的 constructs())。cjk 版 `singleTilde:false` 拒掉单个 `~` 后,core 那个照样会接,
//     所以只追加等于没修(离线量过:追加版 `~删~` 照样是 delete)。
//   · 序列化:mdast-util-to-markdown 的 unsafe 是逐个扩展拼起来的,没有「删掉一条」的口子,同理只能换。
//     换上去的 unsafe 只在 `~` 挨着另一个 `~` 时才转义(单个 `~` 在 singleTilde:false 下本来就不会
//     成删除线)。before/after 必须写成零宽断言:compilePattern 把它们拼成**会吃字符**的分组,
//     `~~~` 里相邻两次匹配互相吃掉,中间那个 `~` 就漏了 —— `delete("~x~")` 会序列化成 `~~~x\~~~`,
//     再读回来成了代码围栏。
//   · 另加 cjk-friendly 的 `*`/`_` 解析与序列化(后者负责收尾 `**` 旁边的字不被编码成 `&#x…;`)。
// 规则跟聊天时间线的 CHAT_REMARK_PLUGINS(md-chat-remark.ts)是同一套包、同一个 singleTilde:false。
//
// ⚠️ `toMarkdownExtensions$` 在 @mdxeditor/editor 的运行时导出里有,类型声明里被标成
//    「Excluded from this release type」,所以走命名空间取 + 运行时校验。升级后它要是没了,
//    init 直接抛错 —— 宁可备注整块报错被发现,也别静默退回「保存就改写原文」。
import * as mdx from '@mdxeditor/editor'
import { realmPlugin, syntaxExtensions$ } from '@mdxeditor/editor'
import type { NodeRef } from '@mdxeditor/gurx'
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly'
import { gfmStrikethroughCjkFriendly } from 'micromark-extension-cjk-friendly-gfm-strikethrough'
import { cjkFriendlyToMarkdown } from 'mdast-util-to-markdown-cjk-friendly'
import { cjkFriendlyGfmStrikethroughToMarkdown } from 'mdast-util-to-markdown-cjk-friendly-gfm-strikethrough'

type SyntaxExt = ReturnType<typeof cjkFriendlyExtension>
type ToMdExt = ReturnType<typeof cjkFriendlyGfmStrikethroughToMarkdown>
type Unsafe = NonNullable<ToMdExt['unsafe']>[number]

const TILDE = 126 // codes.tilde

/** 解析扩展:去掉认 `~` 的那个(core 的 gfmStrikethrough),换上 cjk 版删除线 + cjk 版强调 */
export function swapSyntaxExtensions(list: readonly SyntaxExt[]): SyntaxExt[] {
  const kept = list.filter((e) => !(e.text && TILDE in e.text))
  return [...kept, gfmStrikethroughCjkFriendly({ singleTilde: false }), cjkFriendlyExtension()]
}

/** `~` 只在挨着另一个 `~` 时转义:单个 `~` 在 singleTilde:false 下不会成删除线,转义它就是白改原文 */
function narrowTildeUnsafe(list: readonly Unsafe[]): Unsafe[] {
  return list.flatMap((u) =>
    u.character === '~' && !u.before && !u.after && !u.atBreak
      ? [
          { ...u, before: '(?<=~)' },
          { ...u, after: '(?=~)' }
        ]
      : [u]
  )
}

export function notesStrikethroughToMarkdown(): ToMdExt {
  const ext = cjkFriendlyGfmStrikethroughToMarkdown()
  return { ...ext, unsafe: narrowTildeUnsafe(ext.unsafe ?? []) }
}

/** 序列化扩展:去掉带 delete handler 的那个(core 的 gfmStrikethroughToMarkdown),换上自己的 */
export function swapToMarkdownExtensions(list: readonly ToMdExt[]): ToMdExt[] {
  const kept = list.filter((e) => !e.handlers?.delete)
  return [...kept, notesStrikethroughToMarkdown(), cjkFriendlyToMarkdown()]
}

/** 取运行时有、类型声明里被藏掉的 cell(mdx-stray-lt.ts 也用) */
export function hiddenCell<T>(name: string): NodeRef<T> {
  const ref = (mdx as unknown as Record<string, unknown>)[name]
  if (ref === undefined) throw new Error(`mdx-cjk-tilde: @mdxeditor/editor 不再导出 ${name},备注的自写插件(mdx-cjk-tilde / mdx-stray-lt)失效,需要跟着升级改`)
  return ref as NodeRef<T>
}

export const mdxCjkTildePlugin = realmPlugin({
  init(realm) {
    // corePlugin 永远排第一个 init,到这里 core 那两项已经在 cell 里了;解析/序列化都发生在
    // postInit 之后(core 的 postInit 才建编辑器、导入初始 markdown),所以在 init 里换来得及。
    const toMd$ = hiddenCell<ToMdExt[]>('toMarkdownExtensions$')
    realm.pub(syntaxExtensions$, swapSyntaxExtensions(realm.getValue(syntaxExtensions$)))
    realm.pub(toMd$, swapToMarkdownExtensions(realm.getValue(toMd$)))
  }
})
