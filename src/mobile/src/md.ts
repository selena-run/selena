// 她的回话在手机上也按 markdown 渲染(2026-08-06 用户:"pwa markdown渲染下吧,目前纯文字展示的")。
//
// 解析用 `@shared/markdown`(和电脑端同一份 marked 配置 —— 同一条回话在两块屏上换行必须
// 一样)。这儿加三件手机端独有的事:
//
//  ① **过滤靠转义,不带 DOMPurify**(2026-08-06 用户拍板)。理由是体积:入口有一道
//     120kB 的闸(boundary.test.ts),marked 本身要 40.7kB,再加 DOMPurify 的 28.5kB
//     就是 128.9kB —— 当场撞闸。做法是 `parseMarkdownNoHtml`:原始 HTML 在 mdast 层就被换成
//     字面文字,一个标签都进不来,输出里所有元素都是 markdown 自己生成的那十几种。
//     (2026-12-16 之前是**解析前**把 `<` 全转义成 `&lt;`,分不清 `<` 落在哪儿:代码里的 `<`
//     显示成 `&lt;`、`<https://…>` 变成一个错的链接。整段见 shared/markdown.ts 的 remarkHtmlAsText。)
//  ② **缓存**。`paintChat` 的做法是流式每来一个 token 就把整块 `innerHTML` 重画一遍
//     (那是为了让工具卡/图/时间线只有一套渲染路径)。以前每行只是 `esc()`,重画不值钱;
//     现在每行都要过一遍 markdown 解析 —— 一段 80 行的对话就是每个 token 解析 80 次,
//     手机上直接卡成幻灯片。缓存之后,一次重画里只有**正在长的那一条**是真解析。
//  ③ **链接**。PWA 在主屏图标里是 standalone 的:`<a href>` 一点就把整个应用导航走了
//     (回来是冷启动、正在跑的那段对话的实时连接也断了)。所以 http(s) 一律新窗口,
//     其余(相对路径、file://、她引用的本地文件)**标成不可点** —— 手机上打不开那些东西,
//     渲染成蓝色的链接就是在骗手指。
//
// ⚠️ ①③ **是一套,拆开就漏**:①只挡得住标签,挡不住 `[x](javascript:…)` ——
//    那条 href marked 会原样吐出来,是 `fixLinks`「非 http(s) 就摘掉 href」把它摁死的。
//    md.test.ts 里那两条(`javascript:` / `data-dead`)钉的就是这个,别当成两件事。

import { parseFileMention } from '@shared/file-mention'
import { parseMarkdownNoHtml } from '@shared/markdown'

/**
 * 解析过的行留这么多份。
 *
 * 这个数要盖住"一屏对话的行数",而不是"一段对话的行数":流式那条一秒钟能塞进来几十个
 * 中间态(每多一个 token 就是一个新 key),它们进来一次就再也不会被读第二次。
 */
const CACHE_MAX = 240
const cache = new Map<string, string>()
/** 真正解析过多少次(只在没命中缓存时涨)。测试拿它当判据 —— 见 mdParses。 */
let parses = 0

/**
 * markdown → HTML,带缓存。
 *
 * ⚠️ 是 **LRU 不是 FIFO**(命中时先删再塞回去 = 挪到队尾)。这一条是整个缓存成立的关键:
 * 流式产生的那一串中间态只写不读,永远待在队头先被淘汰;而上面那些**稳定的**行每次重画
 * 都会被读一次、于是一直被顶到队尾活着。写成 FIFO 的话,一条长回话就能把整段对话的
 * 缓存冲干净,缓存等于白加。
 */
export function mdHtml(md: string): string {
  const hit = cache.get(md)
  if (hit !== undefined) {
    cache.delete(md)
    cache.set(md, hit)
    return hit
  }
  parses++
  const html = polish(parseMarkdownNoHtml(md))
  cache.set(md, html)
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  return html
}

/**
 * 到目前为止真正解析过多少次。**只给测试用**。
 *
 * 判据必须是"解析了几次",不能是"缓存里有几条":后者有上限,LRU 和 FIFO 在满了之后
 * 条目数长得一模一样 —— 拿它断言的话,把 LRU 改回 FIFO(缓存等于白加)测试照样绿。
 */
export function mdParses(): number {
  return parses
}

/**
 * 把生成好的 HTML 收拾一遍:链接(`fixLinks`)+ 正文里的文件提及(`markMentions`)。
 *
 * 用 DOM 走一遍而不是正则替换 —— 正则改 HTML 属性是那种"平时对、遇到 `href` 里带引号
 * 就悄悄改错地方"的做法。**两件事共用同一个 template**:各建一个等于每行解析两遍 HTML,
 * 而这个函数在流式里是热点(见上面 mdHtml 的缓存那段)。
 */
function polish(html: string): string {
  // 两样都没有就别为它建文档片段(绝大多数行两样都没有)。
  const hasLink = html.includes('<a')
  const hasCode = html.includes('<code')
  if (!hasLink && !hasCode) return html
  const box = document.createElement('template')
  box.innerHTML = html
  if (hasLink) fixLinks(box.content)
  if (hasCode) {
    markMentions(box.content)
    addCodeCopy(box.content)
  }
  return box.innerHTML
}

/** `<a>` 的收拾:能开的开新窗口,开不了的摘掉 href 并标成死链。 */
function fixLinks(root: DocumentFragment): void {
  for (const a of Array.from(root.querySelectorAll('a'))) {
    const href = a.getAttribute('href') ?? ''
    if (/^https?:\/\//i.test(href)) {
      a.setAttribute('target', '_blank')
      // `noopener` 是必须的(新页面能拿到 window.opener 就能把这一页导航走);
      // `noreferrer` 顺带把 Referer 摘掉 —— 这一页的地址是他家里那台电脑的内网地址。
      a.setAttribute('rel', 'noopener noreferrer')
    } else {
      // 手机上打不开的链接:留着文字,去掉 href,并标出来让 CSS 画成普通文字。
      // 「点了没反应」比「一看就知道点不了」难受得多。
      a.removeAttribute('href')
      a.setAttribute('data-dead', '1')
    }
  }
}

/**
 * 正文里形如文件名的**行内码**打上 `data-mention`(2026-08-10 用户:"会话中文件目前电脑端
 * 可点击打开,pwa 仍然不行")。判据是共用的 `parseFileMention`,和电脑端逐字一样。
 *
 * ⚠️ **这里只标"它长得像个文件名",不决定它可不可点。** 可不可点要看这个名字能不能落到
 * 一条她这段会话真碰过的绝对路径上(`resolveMention`),而那份索引是**会变的** ——
 * 放进这儿就等于把它写进了 mdHtml 的缓存,索引一变缓存全错。所以分两段:
 * 这一段进缓存,落地那一段在每次重画后由 `hydrateMentions` 现做(chat-view.ts)。
 *
 * 代码块里的 `code` 一个都不碰(判据是 parent 为 `pre`,同电脑端的 rehype 插件)——
 * 一段示例代码里出现的文件名不是"她在说这个文件",而且整块都是等宽字,标了也看不出来。
 */
function markMentions(root: DocumentFragment): void {
  for (const code of Array.from(root.querySelectorAll('code'))) {
    if (code.parentElement?.tagName === 'PRE') continue
    const hit = parseFileMention(code.textContent ?? '')
    if (!hit) continue
    code.setAttribute('data-mention', hit.path)
    if (hit.line) code.setAttribute('data-mention-line', String(hit.line))
    if (hit.endLine) code.setAttribute('data-mention-end-line', String(hit.endLine))
    // 逗号写法(`:37,88`)—— 好几行都要高亮,和电脑端 file-mentions.ts 的 data-file-lines 同源。
    if (hit.lines) code.setAttribute('data-mention-lines', hit.lines.join(','))
  }
}

/**
 * 每个代码块右上角一颗复制键(2026-08-10;电脑端一直有,手机端一处复制都没有)。
 *
 * ⚠️ **必须把 `pre` 包进一层 wrapper,不能把按钮塞进 `pre` 里。** `pre` 是
 * `overflow-x: auto` 的滚动容器 —— 按钮放里面的话,代码一横滑,那颗键就跟着滑走了
 * (而长代码恰恰是最需要它的那种)。包一层之后按钮定在**不滚动的**那一层上。
 *
 * 顺带把外边距从 `pre` 挪到 wrapper:`.md` 那节的首尾清零规则(`.md > :first-child`)认的是
 * **直接子元素**,包一层之后 `pre` 就不是了,margin 留在里面会让每个代码块上下各多半行。
 *
 * 按钮里**不放文字**,图标由 CSS 的伪元素画 —— 伪元素不进 `innerText`,所以谁要是以后
 * 改成"从 DOM 取文本来复制",也不会把一个 ⧉ 复制走。
 */
function addCodeCopy(root: DocumentFragment): void {
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    const box = pre.ownerDocument.createElement('div')
    box.className = 'codeblock'
    const btn = pre.ownerDocument.createElement('button')
    btn.type = 'button'
    btn.className = 'mdcopy'
    btn.setAttribute('data-copy', 'code')
    btn.setAttribute('aria-label', '复制')
    pre.replaceWith(box)
    box.append(btn, pre)
  }
}
