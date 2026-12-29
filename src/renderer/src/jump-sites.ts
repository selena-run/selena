// 「我此刻在哪儿」与「把我送回那儿」—— 跳转栈的 DOM 那一半。
//
// 规则与数据结构在 renderer/emacs/jump-ring.ts(纯函数,有单测);这里只做两件碰 DOM 的事:
// **采集**当前位置、**恢复**到某个位置。
//
// 采集读的还是 `data-focus-region` 锚点 —— 和 layer-report、前缀键 j 组的 focusRegion
// 同一套(ui-shared.tsx:397 写着理由:类名会因为改样式而改,锚点不会)。
// 到这里它已经是**第三个**消费方了,这也是当初把它做成显式锚点而不是类名的回报。
//
// ⚠️ 但**「我在看哪份文档」不能只问区域**:两块真正看文档的面板都不在任何区域里面
// (「代码」tab 的 md 预览是 `data-focus-region="editor"` 那一列的**兄弟**,右侧标签条那块
// FilePreviewPane 压根没有区域)。2026-09-08 之前只问区域,于是在那两块面板上采到的位置
// 是全空的一条 —— 那两颗 ←→ 点了没有任何反应。第二问在 docHostNear 上,整段理由在那儿。
//
// ── 文档位置(2026-09-07)────────────────────────────────────────────────────
// md 预览里的位置**不是**"某个区域 + 某个像素值",而是「哪份文档 + 哪一节」:
//   · 一份文档里点两个锚点是**两个**位置,而 sameSite 不比 scrollTop ⇒ 不记下"哪一节"
//     的话,文档内跳转会被去重当场吞掉(整段在 JumpSite.anchor 的 ①);
//   · scrollTop 在这块面板上不稳 —— 捏合缩放、mermaid 异步出图、换皮肤改字号,同一个
//     像素值就指到别处去了(② )。
// 两个问题的答案是同一个东西:那一节标题的 slug。它从**渲染好的 DOM** 里读(md-toc.ts 的
// activeHeadingId,和右缘那条悬浮目录高亮的是同一条),所以和正文里的 id 天然一致。
//
// ── html 预览(2026-09-08)──────────────────────────────────────────────────
// `data-doc-path` 现在也挂在 **html 预览那层外壳**上(`.editor__htmlzoom`,两块面板都挂),
// 于是"我在看哪份文档"这一问对 html 一样答得出来 —— md 正文里 `[比稿](x.html)` 跳进去之后
// 退得回来,靠的就是这一条。
//
// ── html 内部那一格(2026-09-08 补上)──────────────────────────────────────────
// 那个 iframe 是 `sandbox="allow-scripts"`(不给 allow-same-origin)的**不透明源**,从这边
// 一个字都读不到 —— 锚点、scrollTop 都不行(`activeHeadingId` 扫的是同文档子树,iframe 里
// 的标题天然扫不到)。所以 html 曾经只到「哪一份 html」这个粒度。
//
// 现在换成**让它自己报**:主进程往 html 响应里注一段脚本(shared/preview-bridge.ts),它
// 用 postMessage 报「我在哪一节 / 滚到哪儿」,父侧(editor/html-doc-bridge.ts)把那两个数
// 落到外壳的 `data-doc-anchor` / `data-doc-scroll` 上。于是这个文件仍然**只读 DOM**:
//   · 采集:那两个属性在 ⇒ 位置来自它们(md 那一支照旧 activeHeadingId + scrollTop);
//   · 恢复:那两个属性在 ⇒ 不自己滚,派一个 {@link DOC_GOTO_EVENT} 出去,由父侧转给 iframe。
// ★ 这**没有**拆沙箱墙:墙是 allow-same-origin(给了它就能 fetch 工作区里别的文件再发出去),
//   这条链路一个字都没碰它,通信全走跨源窗口之间唯一被允许的那条缝。整段在 shared/preview-bridge.ts。
//
// **iframe 内部换文件**(index.html 里点一张架构图)2026-09-09 也接上了,但不是在这个文件里:
// 父侧那个 hook 把那一跳**接住**,换成一次正常的「打开这份文件」(和 md 正文里点文件链接同
// 一条路)。于是到这儿的时候外壳上的 `data-doc-path` 已经是新那份了,采集/恢复都不必知道
// 刚才发生过什么。整段在 editor/html-doc-bridge.ts 的第二条 ★。
//
// ⚠️ 剩下的具名边界:桥没跑起来(页面自带 CSP 禁内联脚本)时,html 自动退回「哪一份文件」
// 那一档 —— 也就是这一段之前的行为。

import { editsBetween, shiftSpot, type JumpSite, type SiteEdit } from './emacs/jump-ring'
import { localRunnerAt } from './local-command'
import { activeHeadingId } from './md-toc'
import { placeAt, pointOf, pointVisible, recenterPoint, scrollerFor, setPoint, type PointScope } from './point'
import { focusRegion } from './ui-shared'

// ── 和 editor/html-doc-bridge.ts 之间的那份 DOM 契约 ───────────────────────────
// 契约放在**消费方**这边(同 `data-doc-path` 的说明放在 ui-shared 的 `@param path` 上):
// 这个文件是唯一读这两个属性、也是唯一派那个事件的地方。
//
// ⚠️ 2026-09-30 起**不止 html 那座桥在报**:CodeEditor(monaco-views.tsx)也这么报,理由是
// 同一个坑 —— Monaco 自己管虚拟滚动,包它的那层 div 天生没有真实的 `scrollTop`(同 iframe
// 是不透明源,只是坑的成因不同:那边是跨源看不见,这边是同文档但滚动值本来就不落在 DOM 上)。
// 它没有"跨文档"那道墙,直接调 API 就行,不用 postMessage 那一跳,但读写的属性/事件是同一套。

/** 「那座桥报上来的当前锚点」(不带 `#`)。**属性在不在** = 那座桥活着没活着。 */
export const DOC_ANCHOR_ATTR = 'data-doc-anchor'
/** 「那座桥报上来的滚动量」。只在 {@link DOC_ANCHOR_ATTR} 也在时有意义。 */
export const DOC_SCROLL_ATTR = 'data-doc-scroll'
/** 恢复位置时派给那层外壳的事件(`detail` 是 {@link DocGoto})。html 那座桥把它转成一条
 *  postMessage;CodeEditor 同文档,直接监听同一个事件名就行。 */
export const DOC_GOTO_EVENT = 'selena:doc-goto'
/**
 * 「滚到这儿去」。锚点优先,`scrollTop` 是锚点不在了的兜底 —— 哪个能用只有那座桥自己答得上。
 *
 * 后三个只有代码编辑器用:先放光标再摆滚动,光标不在这一屏里(文件变短了、上头插了一大段)
 * 就以光标为准。`focus` 由它自己接 —— 「代码」那块区域的壳是 `display: contents`,聚焦不了,
 * focusRegion 送不进去。
 */
export interface DocGoto {
  anchor?: string
  scrollTop?: number
  line?: number
  column?: number
  focus?: boolean
}

// ── 环里那份文件被改了 ────────────────────────────────────────────────────────
// 编辑器知道改了什么,环住在 App 里;中间只隔这一个口子(同 configureIsearch 的先例)。
let siteShift: (projectId: string, file: string, edits: readonly SiteEdit[]) => void = () => {}
export function configureSiteShift(fn: typeof siteShift): void {
  siteShift = fn
}
/**
 * 环里的行号照着这份文件的**哪一版**。同一份文件可以同时开在两处(「代码」标签藏着一份、
 * 右侧又单独摊着一份),一次改动两处先后都会来报 —— 后到的那次照这一版比,行号才不会挪两遍。
 */
const siteText = new Map<string, string>()

/** 正在往那儿去、还没落下的那一处。它已经从环里弹出来了,路上文件重载了也得跟着挪。 */
let inFlight: { site: JumpSite } | null = null

function shiftAll(projectId: string, file: string, edits: readonly SiteEdit[]): void {
  if (!edits.length) return
  siteShift(projectId, file, edits)
  if (inFlight?.site.projectId === projectId && inFlight.site.file === file) {
    inFlight.site = shiftSpot(inFlight.site, edits)
  }
}

/** 编辑器里敲字,改了这几处;`text` 是改完的全文。整段理由在 jump-ring.ts 的 shiftSites 上头。 */
export function noteDocEdited(projectId: string, file: string, edits: readonly SiteEdit[], text: string): void {
  siteText.set(JSON.stringify([projectId, file]), text)
  shiftAll(projectId, file, edits)
}

/**
 * 这份文件整份换成了 `text`:磁盘重载给 `was`(换之前的),刚打开不给。
 * 回的是行号真的挪了哪几处 —— 别处已经报过这一版就是空的。
 */
export function noteDocText(projectId: string, file: string, text: string, was = text): SiteEdit[] {
  const key = JSON.stringify([projectId, file])
  const from = siteText.get(key) ?? was
  if (from === text) return []
  siteText.set(key, text)
  const edits = editsBetween(from, text)
  shiftAll(projectId, file, edits)
  return edits
}

/** 一块区域里**真正在滚的**那个元素。锚点自己不一定是滚动容器(常常是它的某个后代)。 */
function scrollerIn(anchor: Element | null): Element | null {
  if (!anchor) return null
  if (anchor.scrollHeight > anchor.clientHeight + 1) return anchor
  // 只往下找一层深度优先里第一个能滚的 —— 再深就开始猜了,而猜错的表现是"回去了但位置不对"。
  for (const el of anchor.querySelectorAll('*')) {
    if (el.scrollHeight > el.clientHeight + 1) return el
  }
  return null
}

/**
 * 这块区域里正显示着的那份**文档** —— md 预览的滚动容器,或 html 预览那层外壳
 * (`data-doc-path` 挂在那两层上,见 ui-shared.tsx 的 `@param path` 与文件头 html 那段)。
 * 没有就 null。
 *
 * ⚠️ **不走 {@link scrollerIn}。** 那个函数在 editor 区域里会命中 DOM 序更早的**文件树**
 * (它自己也是个滚动容器),于是记下来的是文件树滚到哪儿了。`data-doc-path` 恰好挂在文档
 * 那块的滚动容器上,直接问它既准又省一次全区域遍历。
 *
 * ⚠️ 分栏(monaco-views 的左右两栏)时同屏可能有两份文档,这里取 DOM 序第一个 —— 和
 * `scrollerIn` 里"再深就开始猜了"同一档分寸。要做准得先有"哪一栏是活跃栏"这个概念,
 * 而那是另一件事。
 */
function docHostIn(anchor: Element | null): Element | null {
  if (!anchor) return null
  if (anchor.hasAttribute('data-doc-path')) return anchor
  return anchor.querySelector('[data-doc-path]')
}

/**
 * 这些候选里第一个**看得见的**(全都看不见就给第一个)。
 *
 * 同屏可能有好几份文档:后台项目那几块 EditorPane 是常驻挂载的(`.editor.is-hidden`),
 * 按 DOM 序取会取到一份**屏幕上没有**的文档。
 * jsdom 不做布局(getClientRects 恒为空)⇒ 退回第一个,单测因此仍然确定。
 */
function firstVisible(els: Element[]): Element | null {
  return els.find(isShown) ?? els[0] ?? null
}

/**
 * 真的在屏幕上。
 *
 * ⚠️ 光问 `getClientRects()` 不够(2026-12-15 实测):`.editor.is-hidden` 早就不是
 * `display:none` 了,是 `visibility:hidden + content-visibility:hidden`(styles.css 那条
 * 规则上写着为什么)—— 矩形照样有。被右侧标签盖住的「代码」tab 里那份文档于是被当成
 * 「摊在眼前」,restoreSite 不开文件也不把面板摆出来,⌥, / 工具条 ← 落到它上面屏幕纹丝不动。
 * checkVisibility 两样都认;老内核没有这个方法 ⇒ 退回只看矩形。
 */
export function isShown(el: Element): boolean {
  if (el.getClientRects().length === 0) return false
  return el.checkVisibility?.({ visibilityProperty: true }) ?? true
}

/**
 * 从焦点**往上走**,找它身处的那份文档 —— 焦点自己在正文里(点了链接)时是最近的
 * 那一份;焦点在**工具条按钮**上时是同一块面板里的那一份(往上一层就是 `.editor__main`)。
 *
 * ⚠️ 这一问是 2026-09-08 补的,补的是「预览文档上那两颗 ←→ 点了没有任何反应」:
 * `data-focus-region="editor"` 只挂在「代码」tab 的**左列文件树**上
 * (editor/index.tsx:1652 —— ⌥M j e 认的是它),md 预览住在它的**兄弟** `.editor__main`
 * 里;右侧标签条那块 FilePreviewPane 更是压根没有区域。于是只按"焦点那块区域里摊着一份
 * 文档"去找,在**两块真正看文档的面板上都必然落空** —— 采集到的 JumpSite 是 region /
 * file / anchor / scrollTop 全空的一条,而全空的后果有两条,都是静默的:
 *   · sameSite 恒等 ⇒ pushJump 的去重把同一份文档里每一次锚点跳转都吞掉;
 *   · restoreSite 无事可做 ⇒ 那两颗按钮和 ⌥,/⌥. 点了一点反应都没有(按钮照旧画出来,
 *     因为环里确实有过一条空位置)。
 *
 * 为什么不改成「把区域锚点挪到整块面板上」:那个锚点同时是 keymap 的层名和 ⌥M j e 的
 * 落点(layer-report / focusRegion),挪它会顺带改掉键盘行为。"我在看哪份文档"是这个
 * 文件自己的问题,在这儿答。
 *
 * ⚠️ **爬不出焦点所在的那块区域。** 焦点在对话里而右侧标签条上正摊着一份文档时,继续往上
 * 爬会爬到公共祖先、把那份**只是恰好在旁边**的文档当成"我在哪儿" —— 于是从对话里点一个
 * 文件名跳走之后,⌥, 回的是那份文档而不是对话里的那一处。区域是更强的意图,到它为止。
 */
function docHostNear(active: Element | null): Element | null {
  for (let el: Element | null = active; el; el = el.parentElement) {
    if (el.hasAttribute('data-doc-path')) return el
    const inside = [...el.querySelectorAll('[data-doc-path]')]
    if (inside.length) return firstVisible(inside)
    // 焦点确实在某块区域里 ⇒ 那块区域已经被 docHostIn 问过了(它里面没有文档),到此为止。
    if (el.hasAttribute('data-focus-region')) return null
  }
  return null
}

/** 焦点在 `el` 时眼前那份文档的滚动容器。两问的先后见 {@link currentSite}。 */
export function docAtFocus(el: Element | null): Element | null {
  return docHostIn(el?.closest('[data-focus-region]:not([data-focus-region="filetree"])') ?? null) ?? docHostNear(el)
}

/**
 * 那份文档此刻在 DOM 上的滚动容器(按项目相对路径找)。
 *
 * ⚠️ **遍历比对,不拼选择器。** 路径里可能有引号、反斜杠、方括号,拼进 `[data-doc-path="…"]`
 * 就是一个随文件名而定的注入面;而同屏的文档面板就那么几个,遍历一次不值钱。
 * (同 link-open.tsx 的 anchorJump 里那条纪律,那边挡的是数字开头的 slug。)
 *
 * ⚠️ **看得见的优先。** 同一个相对路径可能同时摊在好几处:后台项目那几块 EditorPane 是常驻
 * 挂载的(`display:none`),而 `README.md` 这种名字在两个项目里都有。取 DOM 序第一个的话,
 * `placeAtAnchor` 会去滚一个屏幕上根本没有的元素、还返回 true(于是重试收工)—— 表现是
 * "跳过去了但画面一动不动"。判据同 {@link firstVisible}。
 */
function docHostFor(file: string): Element | null {
  const hits: Element[] = []
  for (const el of document.querySelectorAll('[data-doc-path]')) {
    if (el.getAttribute('data-doc-path') === file) hits.push(el)
  }
  return firstVisible(hits)
}

/**
 * 摊着的是不是记下那时的**同一种看法**。md 的源码和预览共用一个 `data-doc-path`,而光标只在
 * 源码里有、小节只在预览里有 —— 看法不对就得重开一遍(带不带行号决定开成哪一种,见 landOnSite)。
 */
function sameView(host: Element, site: JumpSite): boolean {
  return localRunnerAt(host) ? !site.anchor : !site.line
}

/** 那个位置的文档**此刻就摊在眼前**吗(不含藏起来的常驻面板,见 {@link isShown})。 */
function showingSite(site: JumpSite): boolean {
  const host = site.file ? docHostFor(site.file) : null
  return !!host && isShown(host) && sameView(host, site)
}

/**
 * 一份**已经找到**的文档此刻停在哪儿 —— currentSite 的文档支和 {@link captureDocPosition}
 * 共用这一段(后者不问焦点,只按路径直接找文档,给"离开了记一笔"这类场景用)。
 *
 * 桥活着(html 预览 / CodeEditor,都自己往 {@link DOC_ANCHOR_ATTR}/{@link DOC_SCROLL_ATTR}
 * 上报)⇒ 位置来自那两个数;否则走"md 同文档"那一套(标题 slug + 原生 scrollTop)。
 * **判据是属性在不在**,不是"这是不是 html/代码" —— 页面自带 CSP 把内联脚本拦下时属性不会
 * 出现,那时候就该退回下面那一档(整段在文件头 html 那节)。
 */
type DocPosition = Pick<JumpSite, 'anchor' | 'scrollTop' | 'line' | 'column'>

function positionOfDoc(doc: Element): DocPosition {
  const reported = doc.hasAttribute(DOC_ANCHOR_ATTR)
  // 代码编辑器的光标不在 DOM 里,问管着它的那一个(renderer/local-command.ts)。
  const at = localRunnerAt(doc)?.where?.(true)
  return {
    line: at?.line,
    column: at?.column,
    anchor: reported ? doc.getAttribute(DOC_ANCHOR_ATTR) || undefined : (activeHeadingId(doc) ?? undefined),
    // scrollTop 是 anchor 落空时的兜底(没有标题的文档、或者那一节后来被删了)。
    // md 这一支:这一层自己就是滚动容器,不必再 scrollerIn 一遍。
    // html/代码 这一支:**记那座桥自己报的**那个数,不是外壳的(外壳只有放大到溢出才非 0)。
    scrollTop: reported ? Number(doc.getAttribute(DOC_SCROLL_ATTR)) || 0 : Math.round(doc.scrollTop)
  }
}

/**
 * 这份**文档**(项目相对路径)此刻停在哪儿 —— 不问焦点在哪儿,直接按路径找。
 *
 * 给 FilePreviewPane 那类"这块面板要卸载了,先记一笔;下次挂出来同一份文档时摆回去"用
 * (2026-09-30,右侧预览两个优化的第 2 条)。跳转环那套 `currentSite` 答的是"焦点此刻在
 * 哪儿",而卸载那一刻焦点往往已经不在这块面板里了(用户点去了别的标签)—— 答不出"这块面板
 * 刚才停在哪儿"这一问,所以另开一个不依赖焦点的口子。找不到那份文档(还没渲染出来 / 这个
 * 文件类型压根没接这座桥)就 null。
 */
export function captureDocPosition(file: string): DocPosition | null {
  const doc = docHostFor(file)
  return doc ? positionOfDoc(doc) : null
}

/**
 * 此刻在哪儿。
 *
 * 三支:**文档**(md 预览 ⇒ 哪份文档 + 哪一节;html 预览 ⇒ 桥报上来的那一节;代码编辑器 ⇒
 * 第几行第几列)、**能放光标的地方**(对话记录 ⇒ 光标落在哪一句;输入框 ⇒ 光标 / 选区)、
 * 和**其余**(只有滚动位置)。
 */
export function currentSite(projectId: string, tabId?: string): JumpSite {
  const active = document.activeElement
  // 跳过文件树那一层,记它外面的代码编辑器:⌥M j e 之后焦点就在树行上,而那一层自己接不住焦点
  // (display:contents),也认不出「手上是哪个文件」—— 记下它的话 ⌥, 一声不响地回不来。
  const anchor = active?.closest?.('[data-focus-region]:not([data-focus-region="filetree"])') ?? null
  const region = anchor?.getAttribute('data-focus-region') ?? ''
  // ① 文档。判据是"眼前摊着一份渲染预览"(md 或 html),不是 `region === 'editor'` ——
  //    文档面板长在别的区域里(右侧标签条的 file 标签)、或者**根本不在任何区域里**
  //    (「代码」tab 的 md / html 预览,见 docHostNear 上那段)时,这一支都不该跟着失效。
  //    两问的先后:先问焦点所在那块区域里有没有(区域是更强的意图),再从焦点往上找。
  const doc = docHostIn(anchor) ?? docHostNear(active)
  if (doc) {
    return {
      region,
      projectId,
      tabId,
      // 空串不是合法的文档路径(而 baseDir 的空串是合法的 —— 那是项目根),所以 `||` 就行。
      file: doc.getAttribute('data-doc-path') || undefined,
      ...positionOfDoc(doc)
    }
  }
  // ② 其余。当前打开的文件 = 文件树里选中那一行的 `data-rel`(项目相对路径)。
  //    ⚠️ 属性名是 **data-rel** 不是 data-path —— 见 editor/index.tsx:211。
  //    ⚠️ 只在焦点所在那一列里找:每个项目各有一块常驻面板,整页找会拿到别的项目选中的文件。
  const file =
    region === 'editor'
      ? (anchor?.querySelector('.ftree__row.is-selected')?.getAttribute('data-rel') ?? undefined)
      : undefined
  // 那份文件正摊在右边 ⇒ 记它自己停在哪儿。左列滚到哪儿是另一回事:restoreSite 会把这个数交给
  // 代码,拿左列的顶上去,正看着的那一屏就丢了。
  const opened = file ? captureDocPosition(file) : null
  if (opened) return { region, projectId, tabId, file, ...opened }
  const scroller = scrollerOfRegion(region, anchor)
  // 光标滚出屏幕了就不算数 —— 人用滚轮翻页时它一动不动,记下的会是一个早就没在看的地方
  // (理由同 point.ts 的 pointVisible)。
  const point = region === 'chat' && pointVisible(anchor as PointScope) ? pointOf(anchor as PointScope) : null
  return {
    region,
    projectId,
    tabId,
    file,
    ...(point && { point }),
    ...(active instanceof HTMLTextAreaElement && anchor && { caret: [active.selectionStart, active.selectionEnd] as const }),
    scrollTop: scroller ? Math.round(scroller.scrollTop) : undefined
  }
}

/**
 * 那块区域真正在滚的元素。对话记录是反过来的:区域是 `.chat__log`,滚的是**外面**那层
 * `.chat__body` —— 往里找会找到某张卡片里的横滚代码块,记下的数和「读到哪儿」毫无关系。
 */
function scrollerOfRegion(region: string, anchor: Element | null): Element | null {
  return region === 'chat' && anchor ? scrollerFor(anchor as PointScope) : scrollerIn(anchor)
}

/**
 * 此刻在哪儿 —— 但按**指定的那块面板**答,不按键盘焦点答。
 *
 * 给"动作本身就指明了在哪块面板上"的那几条路用:预览上横扫(`from` = 扫的那块预览)、
 * 文件树点开一份文件(`from` = 那块 EditorPane)。这几条都**不挪键盘焦点**,而
 * {@link currentSite} 只看焦点 ⇒ 焦点留在输入框里时答出来的是「输入框」。
 *
 * ⚠️ 2026-12-09 用户报「前进后退有时莫名不生效」,真 Electron 复现出的两条都出在这儿:
 *   · 点链接 a → b,点一下输入框,回预览横扫后退 ⇒ 回到 a 没错,但 jumpStep 把「输入框」当
 *     当前位置压进了 forward;再横扫前进落到「输入框」上,预览一动不动,b 从环里丢了;
 *   · 文件树点开 a、再点开 b ⇒ 环里一条都没有("没有更早的位置了")。
 *
 * 取法和 currentSite 的文档支同一套(data-doc-path + positionOfDoc),只是起点换成 `from`:
 *   ① `from` 自己在某份文档里 ⇒ 那一份;
 *   ② `from` 是整块面板(包着文档)⇒ 里面看得见的那一份;
 *   ③ 面板里没有渲染预览(纯代码编辑器以外的情形,比如图片/空白)⇒ 那块 EditorPane 文件树
 *      里选中的那一行;
 *   都没有 ⇒ 退回 currentSite(按焦点)。
 *
 * region 取 `from` 所在的那块区域(「代码」tab 的预览不在任何区域里 ⇒ 空串,于是
 * restoreSite 不会去抢焦点 —— 横扫本来就不该把焦点从输入框里拽走)。
 */
export function currentSiteAt(projectId: string, tabId: string | undefined, from: Element | null): JumpSite {
  if (!from) return currentSite(projectId, tabId)
  const region = from.closest('[data-focus-region]')?.getAttribute('data-focus-region') ?? ''
  const doc = from.closest('[data-doc-path]') ?? firstVisible([...from.querySelectorAll('[data-doc-path]')])
  if (doc) {
    return { region, projectId, tabId, file: doc.getAttribute('data-doc-path') || undefined, ...positionOfDoc(doc) }
  }
  const pane = from.closest('.editor')
  const file = pane?.querySelector('.ftree__row.is-selected')?.getAttribute('data-rel') ?? undefined
  if (file) return { region, projectId, tabId, file }
  return currentSite(projectId, tabId)
}

/** 定位重试的上限。同 focusRegion:按**时间**算不按帧数(rAF 在窗口不可见时会降到 1Hz)。 */
const SEEK_TIMEOUT_MS = 1500

/**
 * 把视口摆到那一节上。找到了返回 true,**还没渲染出来**返回 false(调用方下一帧再试)。
 *
 * 为什么要重试而不是"等两帧":`openFile` 那一步要过一趟 IPC 读文件、再渲染一整份 markdown
 * (还可能异步出 mermaid 图)。两帧之内基本不可能完成 —— 那正是"回去了但停在文档开头"的
 * 由来。上限按时间算,理由同 focusRegion。
 */
function placeAtAnchor(site: JumpSite): boolean {
  if (!site.file || !site.anchor) return false
  const doc = docHostFor(site.file)
  if (!doc) return false // 那份文档还没摊出来
  // ⚠️ **遍历比对,不拼选择器。** GitHub 规则出来的 slug 常以数字开头(`11-实施…`),
  //    `querySelector('#11-…')` 是非法选择器、当场抛 SyntaxError(同 link-open.tsx 的
  //    anchorJump;那边还解释了为什么 CSS.escape 在这儿也是错的)。
  const el = Array.from(doc.querySelectorAll('[id]')).find((n) => n.id === site.anchor)
  if (!el) return false
  el.scrollIntoView({ block: 'start' })
  return true
}

/** 把滚动位置放回去。同样是"找到了才算数",找不到说明那块面板还没挂出来。 */
function placeAtScrollTop(site: JumpSite): boolean {
  if (site.scrollTop === undefined) return false
  // 文档有确定的滚动容器;其余区域仍然靠 scrollerIn 从 focus-region 锚点往下找。
  const scroller =
    (site.file ? docHostFor(site.file) : null) ??
    scrollerOfRegion(site.region, site.region ? document.querySelector(`[data-focus-region="${site.region}"]`) : null)
  if (!scroller) return false
  scroller.scrollTop = site.scrollTop
  return true
}

/**
 * 那份文档的位置在**另一个 document 里**(html 预览的 iframe)⇒ 只能请它自己滚。
 *
 * 派事件而不是在这儿 postMessage:这个文件不认识 iframe(它只读 DOM),而"哪个 iframe、
 * 桥活没活、消息长什么样"是父侧那个 hook 的事(editor/html-doc-bridge.ts)。
 * 那边收到之后会做一件这里做不到的事:iframe 还没 load 完就先攒着,`load` 之后补发。
 */
function askDocGoto(host: Element, site: JumpSite, focus: boolean): void {
  const detail: DocGoto = {
    anchor: site.anchor,
    scrollTop: site.scrollTop,
    ...(site.line && { line: site.line, column: site.column, focus })
  }
  host.dispatchEvent(new CustomEvent<DocGoto>(DOC_GOTO_EVENT, { detail }))
}

/** 对话记录:光标放回那一句,再摆滚动 —— 放下的光标不在这一屏里就以光标为准(上头长高了)。 */
function placeInChat(log: PointScope, site: JumpSite, focus: boolean): void {
  // 只是看一眼(follow)时焦点还在列表的输入框里 —— placeAt 会动活选区,那一格就打不了字了。
  if (site.point) (focus ? placeAt : setPoint)(log, site.point)
  if (site.scrollTop !== undefined) scrollerFor(log).scrollTop = site.scrollTop
  if (site.point && !pointVisible(log)) recenterPoint(log)
}

/** rAF 轮询直到 `place` 成功或超时;超时后跑一次 `fallback`(有的话)。 */
function seek(place: () => boolean, fallback?: () => void): void {
  const deadline = performance.now() + SEEK_TIMEOUT_MS
  const tick = (): void => {
    if (place()) return
    if (performance.now() < deadline) {
      requestAnimationFrame(tick)
      return
    }
    fallback?.()
  }
  // ⚠️ **至少等一帧再开始。** focusRegion 里的 `focus()` 会把聚焦的元素滚进视口 ——
  //    同一帧里设的位置会被它当场覆盖掉(这条在拆出 `focus` 开关之前就在这儿)。
  requestAnimationFrame(tick)
}

/**
 * 回到某个位置。
 *
 * 顺序是**先摆出来再送焦点最后恢复位置** —— 反过来的话位置会被随后的 focus() 顶掉
 * (浏览器会把聚焦的元素滚进视口)。
 *
 * `openFile` 由 App 注入(它握着 per-project 的编辑器桥)。回不去时安静收场 ——
 * 那个文件可能已经被删了,而"回去"是尽力而为的操作,不该为它弹一个错误框。
 *
 * @param opts.focus 要不要把焦点也送过去。**必传,没有默认值**:
 *   · `true` —— ⌥, / ⌥. 那条路。焦点跟过去才算"回到那儿"了。
 *   · `false` —— 历史列表的**预览**(helm 的 follow-mode)。那儿绝对不能抢焦点:焦点一
 *     离开 helm 的输入框,上下键就按不动了,列表当场失效。给了默认值的话,漏传一次就是
 *     这个后果,所以这个参数刻意不给默认。
 *
 * @param opts.ready 「**目标那块面板已经就位了吗**」。不给 = 一律认为就位(老行为)。
 *
 *   为什么需要它:切对话(`focusChatTab`)是异步的 —— 跨项目那条还要先走一趟 IPC。而
 *   `.chat__log[data-focus-region="chat"]` 这个选择器在切之前**也命中**(旧那份对话的
 *   时间线),于是送焦点和恢复滚动会落在一个马上就要被卸载的元素上,`seek` 还会因为
 *   "找到了"而立刻收工:表现是"对话切过去了,但停在顶上、键盘焦点也没跟过去"。
 *   DOM 这一层答不了"哪条对话是活的",所以这个谓词由 App 传进来(它读 stateRef)。
 *
 * @param opts.mountRow 长对话只画眼前那几屏 —— 让对话那一层把这一格先挂出来,挂好了调 `done`
 *   (`null` = 这一处没记光标,只有滚动要摆)。不给 = 那一格必在 DOM 里。
 */
export function restoreSite(
  site: JumpSite,
  openFile: (projectId: string, file: string) => void,
  opts: {
    focus: boolean
    ready?: () => boolean
    mountRow?: (scope: PointScope, row: string | null, done: () => void) => void
  }
): void {
  const ready = opts.ready ?? ((): boolean => true)
  // 立刻发:它自己就是"让目标就位"的动作之一(桥没挂载时会 pending 住)。
  //
  // ⚠️ **已经摊在眼前的那份文档不再开一遍**(2026-09-09,用户报的第 2 条:"后退或前进时
  //    有时颜色会变成浅色")。`openFile` 那条路会一路走到 doOpen 的 `setPreviewKey(k+1)`,
  //    也就是把 html 预览那个 iframe **整个重挂** = 一次真的重新导航;而重挂之后有个约
  //    280ms 的窗口里画面是 `--preview-paper`(白纸,见 editor/preview-paper.ts 的实测),
  //    深色主题下就是"闪一下浅色"。同一份文档里前后跳(index 的两节之间、或者历史列表里
  //    按上下键 follow)本来一次导航都不需要 —— 位置由下面那套 anchor/goto 负责。
  //
  //    为什么要连 `ready()` 一起问:那个谓词答的是"项目/对话已经切过去了吗"。没切过去的
  //    时候眼前这份同名文档可能是**另一个项目**的(`README.md` 到处都有),那时必须照旧
  //    openFile,让它落到目标项目自己的编辑器桥上(切换完成后由 pending 兑现)。
  const showing = ready() && showingSite(site)
  const going = (inFlight = { site })
  if (site.file && !showing) openFile(site.projectId, site.file)
  // 焦点只送一次 —— 重试是为了等目标就位,不是每帧抢一次焦点(用户此刻可能已经点去别处了)。
  let focused = false
  // goto 也只发一次:桥那侧会攒着等 iframe 就绪,这边每帧发一遍就是 90 条重复消息。
  let asked = false
  const land = (): boolean => {
    if (!ready()) return false
    // 输入框:区域那层壳不能聚焦,焦点直接给能打字的那一格。选区先摆好再给焦点 —— 浏览器
    // 在 focus 那一下把选区滚进视野。只是看一眼(follow)时没什么可摆的。
    if (site.caret) {
      if (!opts.focus) return true
      const boxes = [...document.querySelectorAll(`[data-focus-region="${site.region}"]`)]
      const box = firstVisible(boxes)
      if (!box) return false
      const ta = box.querySelector('textarea')
      if (ta) {
        ta.setSelectionRange(...site.caret)
        ta.focus()
        return true
      }
      // 那一格已经收掉了(提交信息、评论框)⇒ 下面照纯区域办,焦点回到这块区域。
    }
    // 顺序仍然是**先送焦点再恢复位置**:focus() 会把聚焦的元素滚进视口,反过来的话
    // 刚设好的位置当场被顶掉(focusRegion 找得到元素时是同步 focus,所以同一 tick 里
    // 这个先后是真的先后)。
    if (opts.focus && site.region && !focused) {
      focused = true
      focusRegion(site.region)
    }
    // 那份文档摊出来了、而且是 html 预览那一档(桥活着)⇒ 请它自己滚,发出去就算落地:
    // 锚点还在不在、页面里到底谁在滚,只有 iframe 里那段脚本答得上(见 askDocGoto)。
    // ⚠️ **`host` 为 null 时不能置 asked**:那说明面板还没挂出来(openFile 刚发出去),
    //    得继续等 —— 置了就等于把这次恢复丢了。
    const host = site.file ? docHostFor(site.file) : null
    if (host?.hasAttribute(DOC_ANCHOR_ATTR) && sameView(host, site)) {
      if (!asked) {
        asked = true
        askDocGoto(host, going.site, opts.focus)
      }
      return true
    }
    // 有行号的只能由编辑器自己落;壳先挂出来、桥还没接上(或者还在从预览切回源码)的那一两帧
    // 里等着,别拿壳的 scrollTop 去设(它恒为 0,设了也白设,还会被当成已经落地)。
    if (site.line) return false
    if (site.region === 'chat') {
      const log = document.querySelector<PointScope>('[data-focus-region="chat"]')
      if (!log) return false
      const place = (): void => placeInChat(log, site, opts.focus)
      if (opts.mountRow) opts.mountRow(log, site.point?.row ?? null, place)
      else place()
      return true
    }
    // 有 anchor 就优先按节定位(落空 ⇒ 继续等,超时后由 fallback 退回 scrollTop);
    // 没 anchor 的位置(代码编辑器、没有标题的文档、桥没跑起来的 html)直接走 scrollTop 那条。
    if (site.anchor) return placeAtAnchor(site)
    if (site.scrollTop !== undefined) return placeAtScrollTop(site)
    // 纯区域位置(「输入框」/「对话记录」这类):送完焦点就算落地了,没有位置可恢复。
    return true
  }
  // 有行号的不走这一步:那个像素数是代码编辑器里的,拿去滚预览或别的文件没有意义。
  seek(land, () => void (site.line || placeAtScrollTop(site)))
}
