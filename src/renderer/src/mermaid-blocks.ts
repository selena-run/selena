// ```mermaid 代码块 → 内联 SVG,**电脑端这一半**。给 ui-shared.tsx 的 MarkdownView 用。
//
// 画图那一步(主题/缓存/唯一 id/永不抛)在 `shared/mermaid.ts` —— 手机端调的是同一份,
// 同一条回话在两块屏上必须是同一张图。这个文件只剩「把图塞回这段 DOM 里」那一半。
//
// 为什么是**渲染后在 DOM 上后处理**,而不是在 marked 里加个 renderer:
// Selena 的 markdown 管线是 marked → DOMPurify.sanitize → dangerouslySetInnerHTML
// (见 ui-shared.tsx 的 renderMarkdown)。mermaid 的 render() 是**异步**的(它要把图挂到
// 一个临时 DOM 里量文字宽度),而 marked 的 renderer 必须同步返回字符串 —— 塞不进去。
// 而且 mermaid 吐的 SVG 里带 <style> 和一堆 foreignObject,过一遍 DOMPurify 会被削掉
// 一半。所以顺序是:先让 sanitize 处理**作者写的** markdown(不可信),再由我们自己
// 生成 SVG 插进去(可信,mermaid 的 securityLevel 已经做了 XSS 过滤)。

import {
  mermaidSvg as mermaidSvgShared,
  mermaidSvgReady as mermaidSvgReadyShared,
  type MermaidResult
} from '../../shared/mermaid'
import { mermaidPalette } from './skins/mermaid-theme'

export type { MermaidResult } from '../../shared/mermaid'

/**
 * 画一张图,**顺手把当前 skin 的调色板喂进去**。
 *
 * 为什么包一层而不是让两处调用点各自去取调色板:电脑端有两条画图的路(`renderMermaidBlocks`
 * 走 markdown 后处理,`MermaidFigure` 走聊天流式),它们都 `import('./mermaid-blocks')`。
 * 让"皮"这件事只在这个文件里出现一次,新增第三条路时就不会漏 —— 漏了的表现是那条路的图
 * 用内置配色,**不报错**。
 *
 * ⚠️ 每次都重新调 `mermaidPalette()`,不缓存:换皮/换主题之后它必须变(缓存键里编着它的
 *   每一个值,见 shared/mermaid.ts)。取一次的成本是 12 次 getComputedStyle,画图那一步
 *   本身是几十到几百毫秒,不值得优化。
 */
export function mermaidSvg(src: string, dark: boolean, skinPalette = true): Promise<MermaidResult> {
  return mermaidSvgShared(src, dark, skinPalette ? mermaidPalette() : null)
}

/**
 * 这张图**已经画完了吗** —— 画完了就同步给结果,没有就 null(不触发渲染)。
 *
 * 和上面那个一样顺手把当前 skin 的调色板喂进去:键里编着调色板的每一个值,取法不一致就会
 * 查不中(表现是"明明画过却还是闪一下代码块",不报错)。用处见 shared/mermaid.ts 里 `ready`
 * 的头注 —— 重新挂载的那一帧要的是**高度**,等不起一个微任务。
 */
export function mermaidSvgReady(src: string, dark: boolean): MermaidResult | null {
  return mermaidSvgReadyShared(src, dark, mermaidPalette())
}

/**
 * 把 `root` 里所有 `pre > code.language-mermaid` 换成渲染好的图。
 *
 * @param dark 当前是不是暗色(调用方传 isDarkTheme(),这个模块不该自己去读 DOM 主题)
 * @param alive 每步之间回问一次「这次调用还算数吗」。html 变了 / 组件卸载了就中途停手 ——
 *   不然一次慢渲染回来时会往**已经换掉的**那份 DOM 里插图。
 * @param skinPalette 吃不吃当前皮肤的 `--mmd-*` 调色板。`false` = 用 mermaid 内置的
 *   `default` / `dark`(按 `dark` 挑)—— md 预览被钉成浅色纸面 / 深色那两档时走这条:那张纸
 *   不是皮肤的底,皮肤那套色相放上去是两套语言硬撞(同 mermaid-theme.ts 的取舍 ①)。
 */
export async function renderMermaidBlocks(
  root: HTMLElement,
  dark: boolean,
  alive: () => boolean,
  skinPalette = true
): Promise<void> {
  const codes = root.querySelectorAll<HTMLElement>('pre > code.language-mermaid')
  if (!codes.length) return

  for (const code of Array.from(codes)) {
    const pre = code.parentElement
    if (!pre || !pre.isConnected) continue
    // textContent 而不是 innerHTML:marked 把 `-->` 转义成了 `--&gt;`,mermaid 要原文。
    const src = code.textContent ?? ''
    if (!src.trim()) continue
    const out = await mermaidSvg(src, dark, skinPalette)
    if (!alive() || !pre.isConnected) return
    if (!out.svg) {
      // 语法错不是异常情况 —— 边写边预览时每敲一个字都会经过一堆不合法中间态。
      // 保留原始代码块(至少还能读源码),只在上面挂一行错误。
      if (!pre.previousElementSibling?.classList.contains('md-mermaid-err')) {
        const tip = document.createElement('div')
        tip.className = 'md-mermaid-err'
        tip.textContent = 'mermaid 画不出来:' + out.err
        pre.parentElement?.insertBefore(tip, pre)
      }
      continue
    }
    const wrap = document.createElement('div')
    wrap.className = 'md-mermaid'
    wrap.innerHTML = out.svg
    // 源码留一份在属性里,读者右键「检查」还能看到原始 mermaid。
    wrap.setAttribute('data-mermaid-src', src)
    pre.replaceWith(wrap)
  }
}
