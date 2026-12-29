// 节点文字和节点底色撞成同一档亮度 —— 和 mermaid-edgelabel.ts/mermaid-jog.ts 同一个家族:
// 布局/配色原意一个字不动,只在画完之后纠正一个已知的三方包粗糙处。纯字符串 → 字符串,
// 不碰 DOM(理由同 mermaid-jog.ts 头注:两端共用,且 vitest 默认 `environment: 'node'`,
// 不想为这一个文件背上 jsdom——jsdom 画 mermaid
// 会静默给假阴性)。
//
// ── 病根 ────────────────────────────────────────────────────────────────────────
// `style NodeId fill:#e8e8f0` 这类作者自己写的样式指令,mermaid 只会把 `fill` 钉到节点的
// 形状元素(`<rect style="fill:#e8e8f0 !important">`)上 —— 节点文字的颜色永远来自画在
// SVG 头部的一条**全局**规则(`.label text,span{fill:#ccc;color:#ccc;}`,所有节点共用同一个
// `primaryTextColor`)。只有作者在 `style` 指令里**同时**写了 `color:`,mermaid 才会把它钉到
// `<g class="label">`、`foreignObject` 里的 `<div>`、以及最内层 `<span class="nodeLabel">`
// 三处(实测确认,见下面「判据」)。
//
// 也就是说:只要作者挑的 `fill` 和当前主题的默认文字色亮度接近 —— 深色皮上随手写一个浅灰
// 底(`#e8e8f0`)、浅色皮上随手写一个深底 —— 文字和底色就会撞在同一档亮度上,肉眼看不清。
// 这**不挑内容**,挑的是"这次随手选的十六进制碰巧离默认文字色多近",没法靠"写 prompt 提醒
// 下次记得加 color:"根治——每次要配的颜色都不一样,没人会每次都去算对比度。
//
// ── 为什么是渲染后纠正,不是喂规则给生成图的那一侧 ─────────────────────────────────────
// 和 mermaid-edgelabel.ts 同一个理由:没有「下游记得遵守」这种机制能保证生效,唯一能保证
// 生效的地方是画完之后、送进 DOM 之前这一步。
//
// ── 判据 ────────────────────────────────────────────────────────────────────────
// 只认 `<g class="node ...">...</g>` 这个整块(节点之间是平级的 `<g class="nodes">` 直接
// 子节点,不会互相嵌套,所以块内第一次出现的 `</g></g>` 就是「形状的兄弟 `<g class="label">`
// 闭合 + 节点自己闭合」—— 复合形状/图标节点结构更深,这条正则吃不到头就不匹配,原样放过,
// 和 `deJogSvg` 一样「看不懂就跳过那一条」)。块内:
//  ① 形状元素的 `style="..."` 里必须真的含 `fill:`(默认节点的 `style=""` 是空的,
//     这正是区分"作者自己写过 style/classDef"和"走默认配色"的信号——默认配色是 mermaid
//     自己算出来的配对色,不用管)。
//  ② 这个节点当前生效的文字色:`<span class="nodeLabel">` 自己若已经有 `color:`(作者自己
//     写了,或者是上一遍跑过这个函数留下的)就用那个;没有就退回 SVG 全局 `<style>` 里的
//     默认文字色(`span{fill:X;color:Y}` 这条规则,所有未覆盖的节点都在用它)。两边都找不到
//     就跳过——宁可漏改,不要在看不懂的地方瞎猜一个基准色。
//  ③ 算 WCAG 相对亮度对比度,够(≥ `MIN_CONTRAST`)就放过;不够就在**最内层**
//     `<span class="nodeLabel" style="...">` 上钉 `color:#000`/`#fff`(挑和这个 fill 对比度
//     更高的那个,用 `!important`)——不追求好看,这一层只保底"看得清",好看交给
//     skins/mermaid-theme.ts 那套默认配色。
//     ⚠️ **必须钉在 span 自己身上,钉在外层 `<g class="label">` 上没用**:SVG 全局那条
//     `span{color:#ccc}` 规则**直接命中这个 span 本身**,不是从祖先继承下来的——CSS 级联里
//     "元素自己被直接选中的声明"永远赢过"从祖先继承来的值",跟祖先那条是不是 `!important`
//     无关。2026-10-16 写这个文件时真在浏览器里量过:只钉 `<g class="label">` 的
//     `getComputedStyle(span).color` 纹丝不动,还是 `#ccc`。

/** 低于这个对比度就判定"看不清",强制纠正。3.0 是 WCAG"非文字 UI 部件"那档下限,
 *  不是正文排版的 4.5——这层只保底不看瞎,不是来评判配色好不好看的。 */
export const MIN_CONTRAST = 3.0

/** 一个节点块:整块原文 + 形状 `style` 捕获组 + 块内容捕获组(含形状之后、块尾之前的一切)。 */
const NODE_RE = /<g class="node\b[^"]*"[^>]*>((?:(?!<g class="node\b)[\s\S])*?)<\/g><\/g>/g

/** 把 `#abc`/`#aabbcc`/`rgb(a,b,c)`/`rgba(a,b,c,d)` 解成 `[r,g,b]`(0~255)。认不出就 null。 */
function parseRgb(color: string): [number, number, number] | null {
  const c = color.trim()
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(c)
  if (hex3) return [hex3[1], hex3[2], hex3[3]].map((h) => parseInt(h + h, 16)) as [number, number, number]
  const hex6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c)
  if (hex6) return [hex6[1], hex6[2], hex6[3]].map((h) => parseInt(h, 16)) as [number, number, number]
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(c)
  if (rgb) return [+rgb[1], +rgb[2], +rgb[3]]
  return null
}

/** sRGB 相对亮度(WCAG 2.x 公式),和 `skins/mermaid-theme.ts` 的 `luminance()` 同一条算法——
 *  这儿单独抄一份而不是共享,是因为那边读的是 `--mmd-*` CSS 变量字符串,这边读的是已经解好的
 *  `[r,g,b]`,两边入参形状不一样,硬凑一个公用函数反而要塞一层转换。 */
function relLuminance([r, g, b]: [number, number, number]): number {
  const c = [r, g, b].map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

function contrastRatio(a: string, b: string): number | null {
  const ca = parseRgb(a)
  const cb = parseRgb(b)
  if (!ca || !cb) return null
  const la = relLuminance(ca)
  const lb = relLuminance(cb)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/** 从 `style="..."` 属性值里挑 `fill:`/`color:` 的值,带不带 `!important` 都认。 */
function pickProp(style: string, prop: 'fill' | 'color'): string | null {
  const m = new RegExp(`${prop}:\\s*([^;"]+?)\\s*(?:!important)?\\s*(?:;|$)`, 'i').exec(style)
  return m ? m[1].trim() : null
}

/** SVG 全局默认文字色——所有没被作者单独覆盖的节点都在吃这一条(`span{fill:X;color:Y}`)。
 *  找不到就 null,调用方据此决定要不要跳过。 */
function defaultTextColor(svg: string): string | null {
  const m = /\bspan\{fill:([^;]+);color:([^;}]+)[;}]/.exec(svg)
  return m ? m[2].trim() : null
}

/**
 * 修低对比度的节点文字。**看不懂 / 算不出对比度就原样放过**,原则和 `deJogSvg` 一样:
 * 哪一条不认识就跳过那一条,不因为一条解析不出来就搭上整张图。
 */
export function fixNodeContrast(svg: string, minContrast = MIN_CONTRAST): string {
  if (!svg.includes('<g class="node')) return svg
  const fallbackInk = defaultTextColor(svg)

  return svg.replace(NODE_RE, (whole, body: string) => {
    const shapeStyleM = /style="([^"]*fill:[^"]*)"/.exec(body)
    if (!shapeStyleM) return whole // 没被作者 style 过的默认节点,配色是配好对的,不用管
    const fill = pickProp(shapeStyleM[1], 'fill')
    if (!fill) return whole

    // 文字真正吃哪个颜色,是 `<span class="nodeLabel">` 自己的——即使外层 `<g class="label">`
    // 挂了 `color:... !important`,SVG 全局那条 `span{color:#ccc}` 规则**直接命中这个 span
    // 本身**(不是继承来的),直接命中、哪怕不带 `!important`,也会赢过祖先元素继承下来的值
    // (CSS 级联对"元素自己被选中"和"从父元素继承"不是同一个优先级档位,改祖先没用——
    // 这条是 2026-10-16 写这支函数时在真浏览器里栽了一次坑才confirm的,别改回去只钉 `<g>`)。
    const spanRe = /<span class="nodeLabel"(?:\s+style="([^"]*)")?>/
    const spanM = spanRe.exec(body)
    if (!spanM) return whole // 结构比预想的深(复合/图标/markdown 节点),不认就放过

    const currentInk = pickProp(spanM[1] ?? '', 'color') ?? pickProp(shapeStyleM[1], 'color') ?? fallbackInk
    if (!currentInk) return whole // 找不到基准色,宁可漏改也不瞎猜

    const ratio = contrastRatio(fill, currentInk)
    if (ratio === null || ratio >= minContrast) return whole

    const fillLum = relLuminance(parseRgb(fill)!)
    const forced = fillLum > 0.5 ? '#000' : '#fff'
    const newStyle = (spanM[1] ?? '').replace(/color:[^;"]*(?:!important)?;?/gi, '') + `color:${forced} !important;`
    const newSpanTag = `<span class="nodeLabel" style="${newStyle}">`
    const newBody = body.slice(0, spanM.index) + newSpanTag + body.slice(spanM.index + spanM[0].length)
    return whole.replace(body, newBody)
  })
}
