// ```mermaid 代码块 → 真正的图,**手机端这一半**(2026-08-23 用户:"目前手机端不支持
// mermaid 图的展示,支持一下")。
//
// 画图那一步在 `@shared/mermaid`,和电脑端是同一份 —— 同一条回话在两块屏上不能是两张图。
// 这个文件只做「把图塞回这段 DOM 里」,而手机端这一半和电脑端**结构不同**,不能共用:
// md.ts 的 `addCodeCopy` 已经把每个 `pre` 包进了一层 `.codeblock` + 一颗复制键,要换掉的
// 是里面那个 `pre`,而那颗键得留着(她画的图常常是要贴进文档里的,只能看不能拿是半个功能)。
//
// ━━ 三件手机端独有的事 ━━
//
// ① **源码就是 `code` 的 textContent,不做任何还原。** 2026-12-16 之前 md.ts 的过滤是"解析之前
//    把 `<` 全变成 `&lt;`",代码里的 `<` 读出来是字面的 `&lt;`,这里得先逐字还原一次(类图的
//    `<|--`、标签里的 `<br/>` 全靠它)。现在过滤挪到了 mdast 层(shared/markdown.ts 的
//    remarkHtmlAsText),代码块原样进 DOM,那步还原连同它"字面 `&lt;` 会被改成 `<`"的代价一起删了。
//    mermaid.test.ts 那条"喂给 mermaid 的是原样源码"钉的就是这件事。
//
// ② **流式期间不画**(`.is-run` 里的一个都不碰)。她一边写你一边收,`flowchart LR\n A --`
//    这种残缺中间态每个 token 都会经过一次 —— 电脑端靠缓存扛住了,手机上不行:第一次遇到
//    图就等于在流式中途去拉那 1.1MB 的 chunk,而且每一帧都要往 DOM 里换一次节点。
//    等这条消息落定(`is-run` 一摘,syncRows 会把这行重建)再画,手机上这点延迟看不出来。
//
// ③ **按需加载,冷启动一个字节都不下。** 真正拉包的是 `@shared/mermaid` 里那句动态
//    import(它 import 的是 mermaid 那个包),所以这个文件和它自己照常静态 import 就行
//    (两个文件加起来两三 KB),
//    冷启动包里多出来的只有这点胶水。**但下面那句 `querySelectorAll` 的前置判断不能省** ——
//    没有图的时候一次 `import()` 都不许发生,那 1.1MB 的 chunk 只在真有图时才上路。
//    这条由 `boundary.test.ts` 的冷启动闸守着(mermaid 的 chunk 不在 index.html 里)。

import { mermaidSvg } from '@shared/mermaid'

/** 这一屏是不是暗色。手机端没有手动主题开关,只跟系统(style.css 里也只有那一条媒体查询)。 */
export function isDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

/**
 * 系统主题一变,把**已经画出来的**那些图重画一遍。
 *
 * 少了这一条的表现:白天画的图晚上还是白底的一块,在深色对话里像一张贴纸(mermaid 的配色是
 * **烤进 SVG** 的,改 CSS 变量救不回来 —— 这也是 `mermaidSvg` 的缓存键里带主题的原因)。
 *
 * ⚠️ **第一次真的画图时才挂**,不是模块加载时:没有图的会话里连监听都不该有,而且那时
 *    重画一遍纯属白干。挂一次就够(`wired`),`hydrateMermaid` 每次重画都会调到这儿。
 * 源码从图自己身上的 `data-mermaid-src` 读 —— 直接就能再喂给 mermaid,不需要再找回原来那个代码块。
 */
let wired = false

function watchTheme(root: ParentNode): void {
  if (wired) return
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
  if (!mq?.addEventListener) return
  wired = true
  const doc = (root as Element).ownerDocument ?? document
  mq.addEventListener('change', () => {
    const dark = isDark()
    for (const fig of Array.from(doc.querySelectorAll<HTMLElement>('.md-mermaid[data-mermaid-src]'))) {
      const src = fig.dataset.mermaidSrc ?? ''
      void mermaidSvg(src, dark).then((r) => {
        // 画不出来就**留着上一张**:主题切换不是重新校验源码的时机,那时把一张好图换成
        // 一行红字只会让人以为"切个深色把图弄坏了"。
        if (r.svg && fig.isConnected) fig.innerHTML = r.svg
      })
    }
  })
}

/**
 * 把 `root` 里所有 ```mermaid 代码块换成图。**永不抛**;画不出来的保留代码块 + 一行红字。
 *
 * @param alive 每步之间回问一次「这次调用还算数吗」—— 对话那块每来一个 token 就重画一次,
 *   一次慢渲染回来时那些节点可能早就被换掉了(判据用 `isConnected`,调用方不必自己记)。
 */
export async function hydrateMermaid(root: ParentNode, alive: () => boolean = () => true): Promise<void> {
  // 便宜的前置判断:99% 的重画里没有图,不该为它们付一次 dynamic import 的钱
  // (import() 即使不 await 也会去拉那个 chunk)。
  const all = Array.from(root.querySelectorAll<HTMLElement>('pre > code.language-mermaid'))
  // 流式那条消息里的先不动(见文件头 ②)。
  const codes = all.filter((c) => !c.closest('.is-run'))
  if (!codes.length) return

  watchTheme(root)
  const dark = isDark()
  for (const code of codes) {
    const pre = code.parentElement
    if (!pre || !pre.isConnected) continue
    const src = code.textContent ?? ''
    if (!src.trim()) continue
    const out = await mermaidSvg(src, dark)
    if (!alive() || !pre.isConnected) return
    if (!out.svg) {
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
    // 复制键取原文靠的就是这个属性(copy.ts):`pre` 已经被换掉了,那颗键旁边再也没有
    // 代码可读。不写它的话表现是"点了复制,粘出来是空的"。
    wrap.setAttribute('data-mermaid-src', src)
    // 外面那层 `.codeblock` 标一下:图不需要代码块那身等宽底色和内边距(样式见 style.css)。
    pre.parentElement?.classList.add('codeblock--mermaid')
    pre.replaceWith(wrap)
  }
}
