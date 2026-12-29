// 边标签(边上那行字,比如 `-->|callout POST /v1/check-request|`)也会探出框外 ——
// 和 mermaid.ts 里 `flowchart.wrappingWidth` 治的那条(节点标签)是**同一类缺口的另一处**,
// 但这处没有配置能关:见下面「病根」。纯字符串 → 字符串,不碰 DOM,写法照抄 mermaid-jog.ts
// 的先例(deJogSvg 也是这个形状)。
//
// ── 病根 ────────────────────────────────────────────────────────────────────────
// dagre 和 elk 两条布局路都一样(`addHtmlSpan()`,mermaid.core 的 chunk-GMAD6QVW.mjs 和
// layout-elk 的 chunk-ECTCQN36.mjs 逐字同一份实现):先把标签 div 设成 `white-space: nowrap`
// 量出"不换行想要多宽",如果这个宽度**够到了** 200px 这个上限,就把 div 切成
// `white-space: break-spaces; width: 200px` 强制换行——但切完之后**不会再量一次**换行
// 有没有真的把每一行都塞进 200px 以内。像 `/v1/check-request` 这种没有空格、折不开的一段,
// 换行也救不了,照样探出 200px 那道边。
//
// 节点标签能用 `flowchart.wrappingWidth` 把这道 200px 的线挪宽(见 shared/mermaid.ts),
// 是因为 `labelHelper()` 真的会去读这项配置;边标签走的是 `insertEdgeLabel()`,给
// `createText()` 传的 `width` **写死是 `undefined`**(只有 markdown 边标签例外),而
// `createText` 的参数默认值又是 `width = 200`——`undefined` 会触发默认值,所以这道 200px
// 的线在边标签这条路上**压根不认 `flowchart.wrappingWidth`**,没有配置项能关掉它。
//
// ── 为什么在这儿而不是照抄 wrappingWidth 那条路子去 patch 三方包 ───────────────────────
// patch-package 这条路要往 node_modules 里的两份 bundle(mermaid 和
// @mermaid-js/layout-elk)各打一份源码补丁,version bump 就可能悄悄失效、还多一份要维护的
// 构建期依赖。这儿只做**画完之后把已经溢出的标签框撑宽**——和 mermaid-jog.ts 治连线台阶
// 是同一个哲学:布局一个字不动,只在最后一步纠正一个已知的三方包粗糙处。
//
// ── 判据 ────────────────────────────────────────────────────────────────────────
// 只认 `class="labelBkg"`(`addHtmlSpan` 只在 `addSvgBackground: true` 时才打这个 class ——
// `insertEdgeLabel` 传的是 true,`labelHelper` 给纯文本节点传的是 false,所以这个 class
// **专属边标签**,不会误伤节点框)+ `white-space: break-spaces`(mermaid 自己的判据:量出来
// 的宽度真的顶到了上限才会切换成这个值,没顶到上限的短标签——"是"/"否"那种——维持
// `nowrap`,压根不匹配下面这条正则,原样放过)+ 宽度精确等于 `from`(写死的默认值,不是
// `flowchart.wrappingWidth` 已经生效过的值——markdown 边标签会认那项配置,生效过就不该
// 再撑一次,所以只认 200 这个精确值)。

/** 边标签沿用的旧宽度(mermaid `createText()` 的写死默认值,见上面「病根」)。 */
export const EDGE_LABEL_FROM = 200
/** 撑宽到的新宽度。和 shared/mermaid.ts 的 `flowchart.wrappingWidth` 取同一个值 ——
 *  两处治的是同一类文本(蛇形/点号连接的技术标识符),没有理由给不同的余量。 */
export const EDGE_LABEL_TO = 320

/**
 * 撑宽已经顶到 `from` 上限的边标签框。**看不懂 / 没顶到上限就原样放过**,原则和
 * `deJogSvg` 一样:哪一条不认识就跳过那一条,不因为一条解析不出来就搭上整张图。
 *
 * 只改三处,而且**每处都是字面量替换,不做算术拼接**——唯一的例外是外层 `<g class="label">`
 * 的 `transform="translate(-100, y)"`,它必须重新对中(mermaid 自己就是拿
 * `-bbox.width/2` 算的这个数,见 layout-elk 的 `computeLabelTransform()`),所以那一处按
 * `from/2 → to/2` 的差值挪一次,其余全是原样保留:
 *  ① `<foreignObject width="{from}"` → `width="{to}"`
 *  ② `max-width: {from}px` → `max-width: {to}px`
 *  ③ `width: {from}px;` → `width: {to}px;`(注意末尾带分号,不然会连 `max-width:` 那处也吃进去)
 */
export function widenEdgeLabels(svg: string, from = EDGE_LABEL_FROM, to = EDGE_LABEL_TO): string {
  const halfShift = to / 2 - from / 2
  const re = new RegExp(
    `<g class="label"([^>]*)transform="translate\\(-${from / 2}, ([-\\d.]+)\\)"([^>]*)>` +
      `<foreignObject width="${from}"([^>]*>)` +
      `((?:(?!</foreignObject>)[\\s\\S])*?class="labelBkg"[\\s\\S]*?)` +
      `</foreignObject></g>`,
    'g'
  )
  return svg.replace(re, (whole, attrsA: string, y: string, attrsB: string, foRest: string, divRest: string) => {
    if (!/white-space:\s*break-spaces/.test(divRest)) return whole
    const newX = -(from / 2 + halfShift)
    const newDivRest = divRest
      .replace(`max-width: ${from}px`, `max-width: ${to}px`)
      .replace(`width: ${from}px;`, `width: ${to}px;`)
    return (
      `<g class="label"${attrsA}transform="translate(${newX}, ${y})"${attrsB}>` +
      `<foreignObject width="${to}"${foRest}` +
      `${newDivRest}</foreignObject></g>`
    )
  })
}
