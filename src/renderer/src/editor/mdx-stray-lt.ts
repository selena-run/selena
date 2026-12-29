// 备注(MDXEditor)正文里有不成 JSX 标签的 `<` 时,整篇备注打不开 → 只把那几个 `<` 补成 `\<` 再导入(2026-12-16)。
//
// MDXEditor 4.2.3 的 corePlugin 默认按 **MDX** 解析(`mdxJsx()` + `mdxMd()`):`<` 一律当 JSX 标签开头,
// 不成标签就直接抛错。实测 `延迟 x<3 毫秒`、`见 <https://a.com>`、正文里的 `Array<T>`(不在反引号里)
// 都让整块备注空白,只剩一句英文 `Error parsing markdown: …`,只能切到源码模式去改。
// 富文本里打出来的 `<` 不会撞上 —— 编辑器导出时本来就写成 `\<`(mdast-util-mdx-jsx 的 unsafe 规则)。
// 撞上的是从别处进来的原文:源码模式手写的、秘书/工具写进去的、别的编辑器改过的 tasks.json。
//
// 做法:订阅 `markdownProcessingError$`,用编辑器**同一套**解析扩展重解析,按报错位置找到闯祸的那个 `<`,
// 只在它前面补一个 `\`,循环到整篇能解析为止,再走 `setMarkdown$` 导入。
//   · 只碰闯祸的 `<`:`<b>粗</b>`、工具栏打出来的 `<u>` `<sup>` 照旧是标签。
//   · `\<` 在 CommonMark / MDX 里都是字面的 `<`,聊天、手机、iOS 原生排版读出来一样;也正是编辑器自己写 `<` 的写法。
//   · `setMarkdown$` 导入时 core 会把 `muteChange$` 拉起来,不触发 onChange —— **光打开不落盘**;
//     用户改了任何一个字之后,保存下来的才是带 `\<` 的版本。
//   · 修不好(找不到 `<`、补了没进展、超过次数)就什么都不做,退回 MDXEditor 原来的报错界面。
//   · 不关 MDX 解析(`suppressHtmlProcessing`):工具栏的下划线/上下标靠 `<u>` `<sup>` `<sub>` 这类 JSX 存盘,
//     关了以后存量备注里的这些格式就读不回来了。
//
// 定位规则(2026-12-16 离线量过各类报错的形状):
//   · micromark-extension-mdx-jsx 抛的(`x<3`、`<https://…>`、表格里的 `b<c`、行尾断掉的 `a<b`):
//     `place` 是一个点,闯祸的是它之前最近的那个没转义的 `<`;
//   · mdast-util-mdx-jsx 抛的「没闭合」(`Array<T>`):`place` 是整段的范围、有时干脆没有,
//     开标签的位置只写在 reason 里 `(1:9-1:12)`,从那儿取。
//
// 尖括号链接 `<https://a.com>`(2026-12-17):mdxMd() 按**名字**把 micromark 的 `autolink` 构造关掉了
// (`disable: {null: ['autolink', …]}`),于是它只能被上面那套当成闯祸的 `<` 转义成字面文字。
// 这里把同一个构造换个名字重新挂上(`notesAutolink`):disable 只认名字,换了名就不在黑名单里;
// 又因为后加的扩展排在前面先试,`<https://…>` / `<a@b.com>` 会先被它接住成链接,轮不到 mdxJsx 报错。
// 不像协议/邮箱的 `<b>`、`<u>` 它不认(autolink 构造自己就会拒),照旧交给 mdxJsx 当标签。
// 存回去:mdxJsxToMarkdown 强制 `resourceLink: true`(MDX 没有尖括号链接,只能写 `[url](url)`),
// 这里在 toMarkdownOptions$ 里拨回 false —— 选项本身在扩展之后合并,后者赢 —— 于是「文字=地址」的链接
// 照旧写成 `<url>`,人改了别处一个字也不会把它改写成 `[url](url)`。能这么做的前提正是上面那个构造:
// 写出去的 `<url>` 读得回来。toMarkdownOptions$ 跟 toMarkdownExtensions$ 一样在类型声明里被藏掉了。
import { fromMarkdown } from 'mdast-util-from-markdown'
import { autolink } from 'micromark-core-commonmark'
import type { Extension } from 'micromark-util-types'
import { addSyntaxExtension$, markdownProcessingError$, realmPlugin, setMarkdown$, syntaxExtensions$ } from '@mdxeditor/editor'
import { hiddenCell } from './mdx-cjk-tilde'

type Point = { line?: number; column?: number; offset?: number }
type ParseError = { reason?: string; place?: Point | { start?: Point; end?: Point } | null }

/** 第 line 行第 column 列(都从 1 数)在字符串里的下标 */
function offsetOf(md: string, line: number, column: number): number {
  let at = 0
  for (let l = 1; l < line; l++) {
    const nl = md.indexOf('\n', at)
    if (nl < 0) return -1
    at = nl + 1
  }
  return at + column - 1
}

/** 下标 i 上的字符前面有奇数个反斜杠 = 已经被转义了 */
function escaped(md: string, i: number): boolean {
  let n = 0
  for (let j = i - 1; j >= 0 && md[j] === '\\'; j--) n++
  return n % 2 === 1
}

/** 报错指向的那个 `<` 的下标;找不到返回 -1 */
export function culpritLt(md: string, err: ParseError): number {
  const m = /\((\d+):(\d+)-\d+:\d+\)/.exec(err.reason ?? '')
  if (m) {
    const i = offsetOf(md, Number(m[1]), Number(m[2]))
    if (md[i] === '<' && !escaped(md, i)) return i
  }
  const place = err.place
  const point = place && ('start' in place || 'end' in place) ? (place as { end?: Point }).end : (place as Point | null | undefined)
  let from = typeof point?.offset === 'number' ? Math.min(point.offset, md.length - 1) : -1
  for (; from >= 0; from--) if (md[from] === '<' && !escaped(md, from)) return from
  return -1
}

/**
 * 能解析就原样返回;解析不了就逐个给闯祸的 `<` 补 `\`,直到能解析。修不好返回 null。
 * `parse` 解析失败要抛错(fromMarkdown 抛的 VFileMessage)。
 */
export function escapeStrayLt(md: string, parse: (md: string) => void, maxSteps = 200): string | null {
  let cur = md
  for (let step = 0; step <= maxSteps; step++) {
    try {
      parse(cur)
      return cur
    } catch (e) {
      const i = culpritLt(cur, e as ParseError)
      if (i < 0) return null
      cur = cur.slice(0, i) + '\\' + cur.slice(i)
    }
  }
  return null
}

/** 换了名字的 autolink 构造(见文件头「尖括号链接」) */
export const notesAutolink: Extension = { text: { 60: { ...autolink, name: 'notesAutolink' } } }

type Realm = Parameters<NonNullable<Parameters<typeof realmPlugin>[0]['init']>>[0]

function keepAutolinks(realm: Realm): void {
  const opts$ = hiddenCell<Record<string, unknown>>('toMarkdownOptions$')
  const cur = realm.getValue(opts$)
  if (cur?.resourceLink !== false) realm.pub(opts$, { ...cur, resourceLink: false })
}

export const mdxStrayLtPlugin = realmPlugin({
  init(realm) {
    realm.pub(addSyntaxExtension$, notesAutolink)
    keepAutolinks(realm)
  },
  // ⚠️ init 里拨一次不够:core 的 update 每次重渲染都拿 props 把 toMarkdownOptions$ 整个盖回去
  //    (plugins/core/index.js 的 update)。plugin 的 update 按数组顺序跑、core 排第一,所以在这儿再拨一次。
  //    只拨 init 的那一版,真机实测改一个字就落盘成 `[url](url)`。
  update(realm) {
    keepAutolinks(realm)
  },
  // 放 postInit:初始导入发生在 core 的 postInit 里(建编辑器时),那会儿 rootEditor$ 还没发布,
  // 在 init 里订阅收到错误也没法 setMarkdown。core 的 postInit 排第一个,到这里编辑器已经在了。
  postInit(realm) {
    const mdast$ = hiddenCell<NonNullable<Parameters<typeof fromMarkdown>[1]>['mdastExtensions']>('mdastExtensions$')
    const parse = (md: string): void => {
      fromMarkdown(md, { extensions: realm.getValue(syntaxExtensions$), mdastExtensions: realm.getValue(mdast$) })
    }
    const heal = (err: { source: string } | null): void => {
      if (!err) return
      const fixed = escapeStrayLt(err.source, parse)
      if (fixed !== null && fixed !== err.source) realm.pub(setMarkdown$, fixed)
    }
    heal(realm.getValue(markdownProcessingError$))
    // 之后的(源码模式切回富文本、换内容)也接住;错误是在 editor.update 里发布的,挪出去再导入
    realm.sub(markdownProcessingError$, (err) => queueMicrotask(() => heal(err)))
  }
})
