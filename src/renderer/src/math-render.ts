// 公式 → KaTeX 排版(2026-12-17)。**整个文件是懒加载的那一块**:katex 本体 + CSS + 字体大约
// 几百 kB,99% 的消息里没有公式,不该进主 chunk。调用方只在文本里看见 `language-math` 才 import()
// 它(MarkdownView 的后处理 effect、聊天时间线的 MathTex 组件,见 math-view.tsx)。
//
// 解析(哪些写法算公式)在 shared/md-math.ts;这儿只管把 TeX 画出来。
//
// KaTeX 的几个开关:
//   · throwOnError: true —— 画不出来抛错,由调用方决定怎么退:退回 TeX 源码的代码样子 + 一行原因。
//     不用 KaTeX 自己的「红字源码」:那个颜色是写死的内联样式,不跟皮走,流式中途每个残缺 token
//     还会闪一下红;
//   · strict: false —— 公式里夹中文(`\text{} ` 之外)KaTeX 默认往控制台报一条 warning,
//     中文回答里这是常态,不是错;
//   · trust: false(默认)—— `\href`、`\url`、`\htmlClass` 这类能往 DOM 里塞链接/属性的命令不认。
//     公式这一路不该成为绕过 DOMPurify 的后门。
import katex from 'katex'
import 'katex/dist/katex.min.css'

export interface TexResult {
  html?: string
  err?: string
}

/** 同一段公式只排一次:流式每个 token 都重渲整条消息,前面那些早已封口的公式不该重新排。 */
const cache = new Map<string, TexResult>()
const CACHE_MAX = 500

export function texToHtml(src: string, display: boolean): TexResult {
  const key = (display ? 'D' : 'I') + src
  const hit = cache.get(key)
  if (hit) return hit
  let r: TexResult
  try {
    r = { html: katex.renderToString(src, { displayMode: display, throwOnError: true, strict: false }) }
  } catch (e) {
    r = { err: (e instanceof Error ? e.message : String(e)).split('\n')[0] }
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
  cache.set(key, r)
  return r
}

/**
 * MarkdownView(秘书 / 方案 tab / md 文件预览)那条路:innerHTML 写好之后,把里面的公式代码换成排好的式子。
 *
 *   `<code class="language-math math-inline">`         → `<span class="md-math md-math--inline">`
 *   `<pre><code class="language-math math-display">`   → `<div class="md-math md-math--display">`
 *   `<pre><code class="language-math">`(```math 代码块,GitHub 也把它当块级公式) → 同上
 *
 * 画不出来的那块**原样留着**(还是代码的样子),上面挂一行原因 —— 和 mermaid-blocks.ts 同一个做法。
 * 替换后的节点带 `data-tex`,复制/再处理都能拿回源码。
 */
export function renderMathIn(host: HTMLElement, alive: () => boolean): void {
  if (!alive()) return
  for (const code of host.querySelectorAll<HTMLElement>('code.language-math')) {
    const src = code.textContent ?? ''
    if (!src.trim()) continue
    const inline = code.classList.contains('math-inline')
    const target = !inline && code.parentElement?.tagName === 'PRE' ? code.parentElement : code
    const r = texToHtml(src.replace(/\n$/, ''), !inline)
    if (r.err) {
      if (!inline && !target.previousElementSibling?.classList.contains('md-math-err')) {
        const tip = document.createElement('div')
        tip.className = 'md-math-err'
        tip.textContent = `公式排不出来:${r.err}`
        target.parentElement?.insertBefore(tip, target)
      } else if (inline) code.title = `公式排不出来:${r.err}`
      continue
    }
    const box = document.createElement(inline ? 'span' : 'div')
    box.className = `md-math md-math--${inline ? 'inline' : 'display'}`
    box.dataset.tex = src
    box.innerHTML = r.html ?? ''
    target.replaceWith(box)
  }
}
