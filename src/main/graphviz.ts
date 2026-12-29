// ```dot / ```graphviz → SVG。**真正跑 Graphviz 的地方**,在主进程(2026-12-17)。
//
// ━━ 为什么在主进程 ━━
// 引擎是 `@viz-js/viz`(Graphviz 编成的 wasm,base64 内嵌在 1.2 MB 的 JS 里)。渲染层跑不了:
// 生产版 CSP 是 `script-src 'self'`,**没有 `wasm-unsafe-eval`**,WebAssembly 编译直接被拦。
// 主进程是 Node,没有 CSP。和 svgbob 同一个理由、同一个落点(见 ./svgbob.ts 文件头),
// 也同样是纯字符串 → 字符串,将来手机端要画走 HTTP 问这里就行。
//
// ━━ 会不会把主进程按住 ━━
// 布局是**同步**的 wasm 调用。这台 Linux 节点实测:200 节点 / 400 边(约 1 万字符)107 ms,
// 400 节点 / 1200 边(3 万字符)1.4 s。所以 diagram-ipc.ts 在入口按字符数封顶(`GRAPHVIZ_MAX`),
// 超了不画、说原因。真要画更大的图得挪进 worker / utilityProcess,眼下没有这个需求。
//
// ━━ 这里只管「画出来」,不管「安全」 ━━
// Graphviz 会把作者写的属性原样带进 SVG:`URL=` / `href=` 变成 `<a xlink:href=…>`(可以是
// `javascript:`)、`tooltip=` 变成 `<title>`、`class=` / `id=` 原样落地。消毒在**渲染层**做
// (diagram-blocks.ts 过 DOMPurify 的 SVG 配置、拆掉 `<a>`)—— 那儿才有 DOM、才是插进页面的地方。
// 这里只做两件跟安全无关的整理,见 `tidyGraphvizSvg`。

import type { Viz } from '@viz-js/viz'

/** 画成了给 svg;画不出来给 err(Graphviz 自己的报错原文,通常是「syntax error in line 3 near '}'」)。 */
export type GraphvizResult = { svg: string; err?: undefined } | { svg?: undefined; err: string }

/** 源码上限(字符)。理由见文件头「会不会把主进程按住」。 */
export const GRAPHVIZ_MAX = 12_000

/**
 * 默认字体:Graphviz 按**它自己内置的字体度量表**估字宽来排版(wasm 里没有真字体),认得
 * Helvetica / Times / Courier 三族。默认是 Times —— 衬线体放在我们的界面里很扎眼,而只改 CSS
 * 的 font-family 又会让「排版按 Times 估、显示用无衬线」两边对不上,字顶出框。所以在**排版这一步**
 * 就换成 Helvetica:估的和画的是同一族。中文两边都是回退字体,实测按 1em 估,不溢出。
 * 作者自己写了 `fontname=` 的照他的(这里给的是 `-N/-E/-G` 那种默认值,源码里的属性优先)。
 */
const FONT = 'Helvetica,Arial,sans-serif'

let vizP: Promise<Viz> | null = null

/** 头一次画图时才加载引擎(实测 instance() 约 10 ms),之后常驻。加载失败下次再试。 */
function getViz(): Promise<Viz> {
  vizP ??= import('@viz-js/viz').then((m) => m.instance())
  vizP.catch(() => {
    vizP = null
  })
  return vizP
}

/** 32 位 FNV-1a,给 id 前缀用。不求密码学,只求同页两张图不撞。 */
function fnv(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

/**
 * 输出整理。**纯函数**,单测钉住。
 *   ① 剥掉 `<?xml?>` / `<!DOCTYPE>` / 注释 —— 要塞进 innerHTML 的是一个 `<svg>` 元素,不是一份文件;
 *   ② **所有 id 加前缀**:Graphviz 的 id 是 `graph0` / `node1` / `edge1` / 渐变的 `l_0`,同一页两张图
 *      必撞;作者还能自己写 `id=` 去撞应用里的元素。按源码哈希加前缀,`url(#…)` / `href="#…"`
 *      引用一起改(渐变填色靠它)。
 */
export function tidyGraphvizSvg(svg: string, src: string): string {
  const pre = `gv${fnv(src)}-`
  return svg
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\bid="([^"]*)"/g, (_m, id: string) => `id="${pre}${id}"`)
    .replace(/url\(#([^)]+)\)/g, (_m, id: string) => `url(#${pre}${id})`)
    .replace(/\b(xlink:href|href)="#([^"]*)"/g, (_m, a: string, id: string) => `${a}="#${pre}${id}"`)
    .trim()
}

/** 一段 DOT → SVG。**永不抛**:引擎加载不了、语法错,都走 `err`。 */
export async function renderGraphviz(src: string): Promise<GraphvizResult> {
  let viz: Viz
  try {
    viz = await getViz()
  } catch (e) {
    return { err: '加载 Graphviz 引擎失败:' + (e instanceof Error ? e.message : String(e)) }
  }
  try {
    const r = viz.render(src, {
      format: 'svg',
      graphAttributes: { fontname: FONT },
      nodeAttributes: { fontname: FONT },
      edgeAttributes: { fontname: FONT }
    })
    if (r.status !== 'success') {
      const msg = r.errors.find((x) => x.level === 'error')?.message ?? r.errors[0]?.message ?? '未知错误'
      return { err: msg.trim().split('\n')[0] }
    }
    return { svg: tidyGraphvizSvg(r.output, src) }
  } catch (e) {
    return { err: e instanceof Error ? e.message : String(e) }
  }
}
