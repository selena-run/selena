// svgbob 原始输出 → 能直接插进页面的 SVG。**纯函数,零依赖**,从 `main/svgbob.ts` 抽出来。
//
// 为什么要抽:这部分收拾输出的逻辑和「wasm 引擎放在哪儿跑」无关 —— 桌面端在主进程里用
// `readFileSync` 跑 wasm,iOS 端要在 WKWebView 里用 `fetch` 跑同一个 wasm(见
// `ios/web/svgbob-engine.ts`),但吐出来的原始 SVG 收拾方法是同一套,不该抄两遍。
// `main/svgbob.ts` 继续 re-export 这里的东西,`src/main/svgbob.test.ts` 的 29 条回归基线
// 不用改一行。

import { lineCells, SVGBOB_WASM_1_0, type Quirks } from './svgbob-normalize'

/** 画成了给 svg;没画(闸门拦下 / 引擎挂了)给 skip,里面是**给人看的原因**。永不抛。 */
export type SvgbobResult = { svg: string; skip?: undefined } | { svg?: undefined; skip: string }

/** SVG 文本节点里可能出现的实体。量宽度之前得先还原,不然 `&amp;` 会被当成 5 个字符。 */
const ENTITY: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }
const unentity = (s: string): string => s.replace(/&(amp|lt|gt|quot|#39);/g, (m) => ENTITY[m])

/** 一个短而稳的标签,用来给 SVG 内部的 id 加前缀。同样的源码永远得到同样的标签。 */
export function tagOf(src: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < src.length; i++) {
    h ^= src.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

/** svgbob 的网格:一格 8 px 宽(所以一个汉字 16 px)、一行 16 px 高。 */
const CELL = 8

/** 文本节点里要转回实体的字符。`'` 在文本节点里合法,不用转。 */
const ESCAPE: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' }
const entity = (s: string): string => s.replace(/[&<>]/g, (c) => ESCAPE[c])

/** 一段文字在 SVG 里的落点。`x` 是绝对坐标(px),`text` 已是**未转义**的原文。 */
export type Seg = { x: number; text: string }

/**
 * 把 svgbob 粘在一起的「宽字符 + ASCII」拆回去,并补上它吃掉的那一格空格。**纯函数。**
 *
 * ━━ 它在修什么 ━━
 *
 * `Quirks.eatsCjkSpace`。svgbob 给宽字符补第二格的时候,会把紧随其后的**那一个**空格当成
 * 补位吃掉,于是 `主进程 wasm` 发出来是:
 *
 * ```
 * <text x="26">主</text> <text x="42">进</text> <text x="58">程wasm</text>
 * ```
 *
 * —— `程` 和 `wasm` 同一个节点、中间没有空格,而且 `wasm` 因此整体**左移一格**。
 *
 * ━━ 判据:同一个 `<text>` 内部出现「宽字符紧跟窄字符」的边界 ━━
 *
 * 这个判据不是猜的,是受控实验逼出来的。全部输入 → svgbob 的分段(x 是绝对坐标):
 *
 * | 源码 | svgbob 发出来 | 判 |
 * |---|---|---|
 * | `主进程wasm`(0 空格) | `主@18 进@34 程@50 wasm@66` | 分开发的,**正确**,不碰 |
 * | `主进程 wasm`(1 空格) | `主@18 进@34 程wasm@50` | 宽→窄同段 ⇒ 拆 |
 * | `主进程  wasm`(2 空格) | `主@18 进@34 程@50 wasm@82` | 正确,不碰 |
 * | `wasm 主进程`(ASCII 在前) | `wasm@18 主@58 进@74 程@90` | 正确,反方向没这毛病 |
 * | `a主b` | `a主@18 b@42` | `a主` 是窄→宽,不碰;`b` 已经独立 |
 * | `① a` | `①@18 a@34` | ① 是 ambiguous=**窄**,不中招,与判据自洽 |
 *
 * 要害是**方向性**:`a主`(窄→宽)是 svgbob 正常的合并,拆了就会凭空插进一个空格;只有
 * `程w`(宽→窄)才是吃掉空格的现场。`a主b` 这一行正好是反例证人 —— 它同时含两种边界,而
 * svgbob 自己已经把 `b` 拆出去了,所以宽→窄**根本不会**在正确输出里同段出现。
 *
 * ⚠️ 宽窄用 `lineCells` 判,和归一化器、和 svgbob 用的是同一张宽度表(ambiguous 算 1)。
 *    换一张表就会和后端打架 —— `①` 那行会立刻变成误拆。
 *
 * ━━ 为什么不在源码侧修 ━━
 *
 * 想过在归一化时把单空格改成双空格「喂给它吃」。不行:那样渲染出来是 2 格间距,而作者写的是
 * 1 格 —— 拿一种错换另一种错,还得从行尾扣一格去保住边框对齐。在输出侧拆是唯一能还原作者
 * 意图的做法,而且偏移**不传染**(实测 `进程 458 KB`:`程458` 被粘住左移了,后面独立的
 * `KB@90` 坐标照样是对的),所以只需要管合并段内部。
 */
export function unglueCjk(x: number, text: string): Seg[] {
  const chars = Array.from(text)
  const segs: Seg[] = []
  let cur = ''
  let start = x
  let pen = x // 下一个字符该落在哪
  for (const c of chars) {
    const prev = cur.at(-1)
    if (prev && lineCells(prev) === 2 && lineCells(c) === 1) {
      segs.push({ x: start, text: cur })
      pen += CELL // svgbob 吃掉的那一格,还回去
      start = pen
      cur = c
    } else {
      cur += c
    }
    pen += lineCells(c) * CELL
  }
  if (cur) segs.push({ x: start, text: cur })
  return segs
}

/**
 * 源码里每一段 `"…"` 的**内容**(不含引号)。给 `unglueCjk` 当豁免名单用。
 *
 * ━━ 为什么必须豁免 ━━
 *
 * svgbob 对引号段走的是**另一条码路**:它不逐格分段,而是把引号里的内容当字面量**整段**发成
 * 一个 `<text>`。既然没走分段,也就压根没有「吃掉一个空格」这回事。实测(`svgbob-wasm@1.0.0`):
 *
 * | 源码 | svgbob 发出来 |
 * |---|---|
 * | `"控制面/执行面"` | `控制面/执行面@18` —— 一整段,连 `/` 都没被当成图元 |
 * | `"主进程wasm"` | `主进程wasm@18` |
 * | `"主进程 wasm"` | `主进程 wasm@18` —— 空格好端端地在里面 |
 * | 裸的 `控制面/执行面` | `控@18 制@34 面执@50 行@90 面@106` —— 逐格分段,`/` 被吃成图元 |
 *
 * 麻烦在于**整段发出来的文字里天然会出现「宽→窄」边界**(`面/`、`程w`),而那正是 `unglueCjk`
 * 的判据。不豁免的话它会在那儿硬塞进 8 px,`"控制面/执行面"` 就被拆成 `控制面@18` +
 * `/执行面@74` —— 后半截整体右移一格,顶出边框。这是拿修一个 bug 的手换来另一个 bug。
 *
 * ━━ 为什么用「包含」而不是「相等」 ━━
 *
 * 万一哪天引擎在引号段内部也做了拆分,`<text>` 的内容就只是引号内容的一截,按相等匹配会漏掉。
 * 用 `includes` 的代价是可能**多**豁免一段(同一张图里另有一处非引号文字恰好是某个引号内容的
 * 子串)——那时的后果只是那一处的空格没修回来,退回改动前的样子,不会画错。方向选安全的这边。
 */
function quotedSpans(src: string): string[] {
  return [...src.matchAll(/"([^"\n]*)"/g)].map((m) => m[1]).filter((q) => q.length > 0)
}

/** 发一个 `<text>`,顺便决定要不要给它标 `textLength`(见 `shapeSvg` ③)。 */
function one(attrs: string, text: string, body: string): string {
  if (Array.from(text).length < 2) return `<text${attrs}>${body}</text>`
  return `<text${attrs} textLength="${lineCells(text) * CELL}" lengthAdjust="spacing">${body}</text>`
}

/**
 * svgbob 的原始输出 → 能直接插进页面的 SVG。**纯函数**,单测钉这一个。
 *
 * 三件事:
 *
 * ① **删掉它自己的 `<style>`,根节点加 `class="svgbob"`。** 理由见 `main/svgbob.ts` 文件头。
 *
 * ② **给内部 id 加前缀。** 它的 marker 叫 `arrow`/`diamond`/`circle`/…,是**写死的全局
 *    id**;一页上两张图就是重复 id(非法 HTML),`url(#arrow)` 按文档顺序解析到第一张那个。
 *    定义内容确实完全相同,所以今天不出事 —— 但「A 图的箭头其实在用 B 图的 marker」这种
 *    状态迟早要还债(比如将来给某张图单独换配色),而修掉它只要这几行。
 *
 * ③ **给每段文字标 `textLength`。** 这一条是整件事的要害:svgbob 是按「一格 8 px」的网格
 *    算坐标的,而它假设的字体是 Iosevka Fixed(半格宽),换成其它等宽字体一段 10 个字符的
 *    ASCII 就可能比格子宽,长标签直接顶出框。
 *    标上 `textLength=格数×8` + `lengthAdjust="spacing"`(**只调字距、不拉变字形**)之后,
 *    渲染结果和读者装了什么字体无关 —— 这正是这条管线要解决的那类问题。
 *    汉字**一个都不会被标上**:svgbob 把它们逐字发成独立 `<text>`(`<text x="26">控</text>`),
 *    而下面那道闸是「**少于两个字符就跳过**」——「字距」是字与字之间的东西,一个字没有字距。
 *    ⚠️ 闸的判据是**字符数**不是格数。写成 `cells < 2` 会漏:一个汉字 cells=2,于是每个汉字
 *       都挂上一条既不生效、又多 29 字节的 `textLength`(这批语料里汉字 `<text>` 占大多数)。
 *    宽度用 `lineCells` 量 —— 和归一化器同一套宽度表,两边不会打架。
 *
 * ④ **把被粘住的「汉字+ASCII」拆开。** `Quirks.eatsCjkSpace`,全部理由在 `unglueCjk` 上。
 *    顺序上它必须在 ③ **之前** —— 拆完才知道每段各自多宽,`textLength` 要按拆后的段算。
 *    ⚠️ 引号段要**豁免**,所以这个函数需要看一眼源码,见 `quotedSpans`。
 *
 * @param src 喂给引擎的那份**归一化后**源码(`inspect().text`)。只用来认引号段;传空串
 *   等于「不认识引号」,④ 就会去拆引号里的文字 —— 那是错的,见 `quotedSpans`。
 */
export function shapeSvg(
  raw: string,
  tag: string,
  quirks: Quirks = SVGBOB_WASM_1_0,
  src = ''
): string {
  const quoted = quirks.eatsCjkSpace ? quotedSpans(src) : []
  let s = raw.replace(/<style>[\s\S]*?<\/style>/, '')
  s = s.replace(/^\s*<svg\b/, '<svg class="svgbob"')
  s = s.replace(/\bid="([\w-]+)"/g, `id="${tag}-$1"`).replace(/url\(#([\w-]+)\)/g, `url(#${tag}-$1)`)
  s = s.replace(/<text\b([^>]*)>([^<]*)<\/text>/g, (_m, attrs: string, body: string) => {
    const text = unentity(body)
    // 拆之前先确认拿得到 x —— 拿不到就别动坐标,原样放行比猜一个位置强。
    const xa =
      quirks.eatsCjkSpace && !quoted.some((q) => q.includes(text))
        ? /\bx="(-?\d+(?:\.\d+)?)"/.exec(attrs)
        : null
    const segs = xa ? unglueCjk(parseFloat(xa[1]), text) : [{ x: 0, text }]
    if (segs.length < 2) return one(attrs, text, body)
    // 拆开后每段自带 x,attrs 里原来那个要换掉。
    const rest = attrs.replace(/\s*\bx="[^"]*"/, '')
    return segs.map((g) => one(` x="${g.x}"${rest}`, g.text, entity(g.text))).join('')
  })
  return s.trim()
}
