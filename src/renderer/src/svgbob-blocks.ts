// ```svgbob 代码块 → 内联 SVG,**渲染层这一半**。
//
// 真正跑引擎的那一半在 `src/main/svgbob.ts`(主进程,458 KB 的 wasm)—— 和 mermaid **正好
// 相反**:mermaid 必须在渲染层(它要挂进真 DOM 量文字宽度),svgbob 是纯字符串→字符串,
// 于是放在唯一能被手机端复用的那一端。理由展开在 main/svgbob.ts 文件头。
//
// 这个文件只剩两件事:缓存,和「把图塞回这段 DOM 里」。
//
// 为什么是**渲染后在 DOM 上后处理**而不是在 marked 里加 renderer:和 mermaid-blocks.ts 同一条
// 理由 —— 管线是 marked → DOMPurify.sanitize → dangerouslySetInnerHTML,而渲染是**异步**的
// (这儿还多一趟 IPC),marked 的 renderer 必须同步返回字符串。顺序也一样:先让 sanitize 处理
// **作者写的** markdown(不可信),再由我们自己把 SVG 插进去。
//
// ⚠️ 那串 SVG **不过 DOMPurify**,和 mermaid 一样。它不是用户输入的转发:内容由主进程的
//    svgbob 引擎生成,里面只有 `<rect>/<line>/<path>/<text>/<marker>`,文本节点由 svgbob 自己
//    转义(shapeSvg 只删 `<style>`、改 id、加 textLength,不引入新标签)。真正的不可信输入是
//    那段 ASCII 源码,它作为**字符串**进 wasm,出来的是几何坐标。

import { looksLikeDiagram } from '../../shared/svgbob-normalize'

/** 画成了给 svg;没画给 skip(里面是给人看的原因)。和 shared/api/diagram.ts 的返回同形。 */
export type SvgbobResult = { svg: string; skip?: undefined } | { svg?: undefined; skip: string }

/**
 * 画过的图缓存,**键里不带主题**。
 *
 * 这一点和 mermaid 不同,而且是这条管线主动挣来的:svgbob 的输出被 `shapeSvg` 剥掉了自带
 * 的 `<style>`,配色全在 styles.css 的 `.md-svgbob` 里走 `currentColor` / CSS 变量。所以
 * **换主题不需要重画**,同一串 SVG 在深浅两色下都对。mermaid 做不到(配色烤进 SVG)。
 *
 * 存 Promise 而不是结果:「还在画」和「画完了」是同一件东西,同一张图被并发问到时
 * 第二个人搭上第一个人的车,省一趟 IPC。失败(skip)也缓存 —— 聊天流式渲染时同一个残缺
 * 片段会被反复问到,不缓存就是每帧一趟往返。
 */
const cache = new Map<string, Promise<SvgbobResult>>()

/**
 * 一段 ASCII → SVG。**永不抛**,主进程那边挂了也走 `skip`。
 *
 * 不需要像 mermaid 那样串行(那儿是因为 mermaid 是全局单例、渲染中途会让出事件循环往
 * body 上挂临时容器)。这儿每次调用之间毫无共享状态,并发是安全的。
 */
export function svgbobSvg(src: string): Promise<SvgbobResult> {
  let p = cache.get(src)
  if (!p) {
    p = window.api.diagram
      .svgbob(src)
      .catch((e: unknown) => ({ skip: 'IPC 失败:' + (e instanceof Error ? e.message : String(e)) }))
    cache.set(src, p)
  }
  return p
}

/** 认哪些围栏。`bob` 是 svgbob 上游文档里的惯用写法,一起收着。 */
const FENCE = 'pre > code.language-svgbob, pre > code.language-bob'

/**
 * **没声明语言**的代码块 —— 里面可能是一张 ASCII 图,得先探测(`looksLikeDiagram`)。
 *
 * 为什么要收这一类:真实世界的 ASCII 图基本不标语言(README、RFC、`--help` 输出,以及本仓库
 * 的 `设计文档:55`)。只认 ```svgbob 等于这条管线对存量文档全部失效,而
 * 「渲染既有 ASCII」恰恰是它最主要的用途 —— 让模型去**生成** ASCII 反而是我们不推荐的
 * (见 main/agent-system-prompt.ts 的 DIAGRAM_RULE:只教 mermaid)。
 *
 * `text`/`txt`/`plain`/`plaintext`/`ascii` 一起收:它们都是「这就是一段纯文本」的写法,语义上
 * 和不写一样。**不收 `console`/`sh`/`log`** —— 那些是明确声明过"我是终端输出/命令"的,
 * 作者已经表过态,不该由我们改判。
 */
const MAYBE = [
  'pre > code:not([class])',
  ...['text', 'txt', 'plain', 'plaintext', 'ascii'].map((l) => `pre > code.language-${l}`)
].join(', ')

/**
 * `root` 里所有 ```svgbob 代码块换成图。**永不抛**;画不出来的**保留代码块** + 一行灰字。
 *
 * 为什么灰字不是红字(mermaid 那条路用的是红字):那边是**语法错**,写的人得改;这边多数
 * 情况是「svgbob 画不了这种东西」(目录树、内容比框宽),源码本身没错、当代码块看也挺好。
 * 用红字会把一次正常的降级说成故障。
 *
 * 没声明语言的代码块也扫一遍(`MAYBE`),但走**静默**降级:探测不像图就当没看见,探测像图
 * 结果画砸了也一个字都不提示。理由是作者压根没说这是图,是我们自作主张 —— 自作主张失败时
 * 挂一行"这张图没画成",等于对着一段本来就该是代码块的文本报一个不存在的故障。
 *
 * @param alive 每步之间回问一次「这次调用还算数吗」——html 变了 / 组件卸载了就中途停手。
 */
export async function renderSvgbobBlocks(root: HTMLElement, alive: () => boolean): Promise<void> {
  const declared = new Set(root.querySelectorAll<HTMLElement>(FENCE))
  const codes = [...declared, ...root.querySelectorAll<HTMLElement>(MAYBE)]
  if (!codes.length) return

  for (const code of codes) {
    const pre = code.parentElement
    if (!pre || !pre.isConnected) continue
    // textContent 而不是 innerHTML:marked 把 `<`、`&` 转义过了,svgbob 要原文。
    // 对这条管线尤其要命 —— ASCII 图里 `-->`、`<|` 都是图元。
    const src = code.textContent ?? ''
    if (!src.trim()) continue
    // 没声明语言的先过探测。这一步是纯字符串运算,不发 IPC —— 一篇文档里几十个代码块
    // 逐个往主进程问一遍是纯粹的浪费,而绝大多数都不是图。
    const auto = !declared.has(code)
    if (auto && !looksLikeDiagram(src)) continue
    const out = await svgbobSvg(src)
    if (!alive() || !pre.isConnected) return
    if (!out.svg) {
      if (!auto && !pre.previousElementSibling?.classList.contains('md-svgbob-skip')) {
        const tip = document.createElement('div')
        tip.className = 'md-svgbob-skip'
        tip.textContent = '这张图没画成:' + out.skip
        pre.parentElement?.insertBefore(tip, pre)
      }
      continue
    }
    const wrap = document.createElement('div')
    wrap.className = 'md-svgbob'
    wrap.innerHTML = out.svg
    // 源码留一份在属性里,右键「检查」还能看到原始 ASCII(照 .md-mermaid 的做法)。
    wrap.setAttribute('data-svgbob-src', src)
    pre.replaceWith(wrap)
  }
}
