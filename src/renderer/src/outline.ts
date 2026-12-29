// 「跳符号」(⌥G i、⌥M j s,emacs 的 imenu)按光标在哪儿列不同的东西:代码列符号,文档列标题,对话列
// 我的提问。同一种用法:挪到哪条那边就滚到哪条,回车落下,取消回到原处。

import { openHelm } from './helm'
import { outlineSource, type OutlineCandidate } from './helm-sources'
import { pushSite, siteNow } from './isearch'
import { docAtFocus } from './jump-sites'
import { commandFocus } from './local-command'
import { activeHeadingId, collectHeadings } from './md-toc'
import { headingsOf } from './md-visible'
import { message } from './echo'
import { activeCodeNavSite, type CodeNavSite } from './editor/code-nav'

export interface OutlineHost {
  /** 当前对话里我的提问。 */
  prompts: () => void
  /** 光标所在那份代码的符号。 */
  symbols: () => void
}

function pick(
  items: readonly OutlineCandidate[],
  here: string | null,
  show: (id: string, landing: boolean) => void,
  back: () => void
): void {
  // 取消时人还在原处,所以「从哪儿跳走的」到真跳了才记(现在就得问好:列表一开就开始滚了)。
  const from = siteNow()
  void openHelm({
    name: '这份文档的标题',
    placeholder: '标题 —— 上下走是看一眼,回车才真的跳',
    ...(here ? { initialAt: here } : {}),
    sources: [
      outlineSource(items, {
        preview: (id) => show(id, false),
        go: (id) => {
          pushSite(from)
          show(id, true)
        }
      })
    ],
    onCancel: back
  })
}

/** 渲染好的那一份:标题从 DOM 里扫,和右缘那条目录是同一份。 */
function pickInPreview(host: Element, items: ReturnType<typeof collectHeadings>): void {
  const top = host.scrollTop
  pick(
    items.map((h) => ({ ...h, depth: h.depth - 1 })),
    activeHeadingId(host),
    // 遍历比对,不拼选择器:标题的 id 常以数字开头(理由在 jump-sites.ts:placeAtAnchor)。
    (id) => [...host.querySelectorAll('[id]')].find((el) => el.id === id)?.scrollIntoView({ block: 'start' }),
    () => (host.scrollTop = top)
  )
}

/** 源码那一份:落点是行,不重开文件(会吞掉没保存的改动,见 CodeNavSite.reveal)。 */
function pickInSource(site: CodeNavSite): void {
  const items = headingsOf(site.text())
  if (items.length === 0) return message('这份文档里没有标题')
  const at = site.position() ?? { line: 1, column: 1 }
  pick(
    items.map((h) => ({ id: String(h.line), text: h.text, depth: h.depth - 1, meta: `第 ${h.line} 行` })),
    String(items.findLast((h) => h.line <= at.line)?.line ?? items[0].line),
    (id, landing) => site.reveal?.(Number(id), 1, { focus: landing }),
    () => site.reveal?.(at.line, at.column, { focus: false })
  )
}

export function gotoOutline(h: OutlineHost): void {
  const el = commandFocus()
  // 站在输入框里要找的也是上面的对话(和 ⌃S 在那儿找的是当前对话同一个道理)。
  if (el?.closest('[data-focus-region="chat"], [data-focus-region="composer"]')) return h.prompts()
  const doc = docAtFocus(el)
  const heads = doc ? collectHeadings(doc) : []
  if (doc && heads.length > 0) return pickInPreview(doc, heads)
  const site = activeCodeNavSite()
  if (site && /\.(md|mdx|markdown)$/i.test(site.path)) return pickInSource(site)
  h.symbols()
}
