// stateDiagram-v2 的自环标签(`A --> A: 一段很长的说明文字`)不参与 dagre 的整体避让 ——
// 和 mermaid-edgelabel.ts/mermaid-jog.ts 同一类"三方包渲染粗糙处",但**这一处不能照抄
// "画完之后在 SVG 字符串里动几何"那条路**,见下面「为什么不能事后拼接」。
//
// ── 病根 ────────────────────────────────────────────────────────────────────────
// dagre-wrapper 给状态图布局时,普通边标签会占一个真实的 dagre "虚拟节点"参与排布,自环标签
// 不会——它只是贴着自环弧线摆在节点旁边,位置和大小从不进 dagre 的节点间距协商。实测
// (`e2e/labs/_statediagram-overlap-probe.mjs`,composer 滚动折叠那张状态机图):自环标签
// "滚动中但键盘可见或正在消失(硬例外)"是 200×72 的框,和另外两条普通边标签重叠
// 1778px²/2859px²、离相邻节点只差 2px——自环标签越长(多行 `<br/>`),越容易撞上去。
//
// ── 为什么不能事后拼接 ──────────────────────────────────────────────────────────
// `widenEdgeLabels`/`deJogSvg` 敢在画完之后动 SVG 字符串,是因为改动**有安全边界**:撑宽一个
// 已经顶到上限的框,新框落在 mermaid 自己留的 `diagramPadding` 空白里;挪线保证新线落在原
// 折线张成的矩形内部,那片本来就是空的。这次的重叠对象是**另一条边标签/另一个节点的既定
// 位置**——纠正它要么把标签挪去一个"不保证空"的方向,要么把节点也跟着挪(等于在重新布局)。
// 没有"挪过去那片本来是空的"这种几何保证,事后硬挪大概率在别的图上把没撞的东西挪穿。
//
// ── 真正安全的修法:不事后拼,让 dagre 重新布一次局 ──────────────────────────────────
// mermaid 自己把 `state.rankSpacing`/`state.nodeSpacing` 这两个 dagre 开关透出来了。
// 扫过一遍(同一张图,6 组取值):rankSpacing 从默认(≈dagre 内置 50)一路加到 200,
// 重叠面积单调下降、200 时清零(`.wave-probe/overlap-sweep.mjs` 2026-10-16 实测)。代价是
// 图变高(454px → 1054px,约 2.3 倍)——这个代价换的是"不会重叠",而且只有真检测到重叠的
// stateDiagram-v2 才会触发,不会让没这个问题的图平白变高。
//
// 这个文件只管**纯计算**那一半(从 SVG 字符串里量重叠),可以不碰 DOM、在 node 环境下单测
// (理由同 mermaid-jog.ts:两端共用,vitest 默认 `environment: 'node'`,
// jsdom 也画不了 mermaid)。**带着升级参数重渲一次**那一半必须碰 mermaid
// 实例(`m.initialize()`/`m.render()`),接在 `shared/mermaid.ts` 的 `render()` 里。
//
// ── 判据 / 取舍 ─────────────────────────────────────────────────────────────────
// 只查 `.node` 和 `.edgeLabel` 两类框的两两相交(节点和节点之间的重叠不用查——dagre 本来就
// 保证节点互不重叠,这正是它的职责)。几何算法照抄 ⟨transform 累加 + 矩形求交⟩,数据全部来自
// SVG 里已经写好的 `transform="translate(x, y)"` 和 `width/height`——不用量 DOM,mermaid
// 自己已经把算好的数字写进了 SVG 文本。
// 只认 `<rect>` 形状的节点(圆形的起止伪状态没有标签,不参与这类重叠,跳过不影响这个 bug;
// 菱形/多边形节点这个坐标系算不出 bbox,也跳过)——和 `deJogSvg` 一样「看不懂就跳过那一条」,
// 跳过只会漏判,不会把原本没问题的图错判成重叠。
// 面积阈值 20px² 只是滤掉浮点误差级别的贴边,`MIN_OVERLAP_AREA`(100px²)才是"判定为需要
// 修"的门槛——两条标签边缘蹭到一两像素不算事,实测的真实故障是三位数到四位数 px²。

export type Box = { x0: number; y0: number; x1: number; y1: number }

/** 低于这个面积的相交判"贴边噪声",不算重叠。 */
export const MIN_OVERLAP_AREA = 100

function num(s: string): number {
  return parseFloat(s)
}

/** 块内第一个 `<g class="label" transform="translate(dx, dy)">` 的偏移,找不到就 `[0, 0]`。 */
function labelOffset(body: string): [number, number] {
  const m = /<g class="label"[^>]*transform="translate\(([-\d.]+),\s*([-\d.]+)\)"/.exec(body)
  return m ? [num(m[1]), num(m[2])] : [0, 0]
}

/**
 * 从渲染好的 SVG 里抠出所有 `.node`(只认 `<rect>` 形状)和 `.edgeLabel` 的绝对包围盒。
 * 认不出的形状/结构直接跳过——漏掉几个框只会少查几对,不会算出错的框。
 */
export function extractBoxes(svg: string): { nodes: { text: string; box: Box }[]; edgeLabels: { text: string; box: Box }[] } {
  const nodes: { text: string; box: Box }[] = []
  const NODE_RE = /<g class="node\b[^"]*"[^>]*transform="translate\(([-\d.]+),\s*([-\d.]+)\)"[^>]*>((?:(?!<g class="node\b)[\s\S])*?)<\/g><\/g>/g
  for (const m of svg.matchAll(NODE_RE)) {
    const [tx, ty] = [num(m[1]), num(m[2])]
    const body = m[3]
    const rect = /<rect\b[^>]*\bx="([-\d.]+)"[^>]*\by="([-\d.]+)"[^>]*\bwidth="([-\d.]+)"[^>]*\bheight="([-\d.]+)"/.exec(body)
    if (!rect) continue // 圆形(起止伪状态)/多边形这套坐标系算不出来,跳过
    const [rx, ry, rw, rh] = [num(rect[1]), num(rect[2]), num(rect[3]), num(rect[4])]
    const text = (/<span class="nodeLabel[^"]*">([\s\S]*?)<\/span>/.exec(body)?.[1] ?? '').replace(/<[^>]+>/g, '').trim()
    nodes.push({ text, box: { x0: tx + rx, y0: ty + ry, x1: tx + rx + rw, y1: ty + ry + rh } })
  }

  const edgeLabels: { text: string; box: Box }[] = []
  const EDGE_RE = /<g class="edgeLabel"[^>]*transform="translate\(([-\d.]+),\s*([-\d.]+)\)"[^>]*>((?:(?!<g class="edgeLabel\b)[\s\S])*?)<\/g><\/g>/g
  for (const m of svg.matchAll(EDGE_RE)) {
    const [tx, ty] = [num(m[1]), num(m[2])]
    const body = m[3]
    const fo = /<foreignObject width="([-\d.]+)" height="([-\d.]+)"/.exec(body)
    if (!fo) continue
    const [w, h] = [num(fo[1]), num(fo[2])]
    const [dx, dy] = labelOffset(body)
    const text = body.replace(/<[^>]+>/g, '').trim()
    if (!text) continue // 空标签(没写文字的转场)不参与重叠判定
    edgeLabels.push({ text, box: { x0: tx + dx, y0: ty + dy, x1: tx + dx + w, y1: ty + dy + h } })
  }

  return { nodes, edgeLabels }
}

function overlapArea(a: Box, b: Box): number {
  const x = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0))
  const y = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))
  return x * y
}

/** 这张图里有没有判定为"重叠"的 节点↔边标签 或 边标签↔边标签 对。节点↔节点不用查,见头注。 */
export function hasOverlap(svg: string, minArea = MIN_OVERLAP_AREA): boolean {
  const { nodes, edgeLabels } = extractBoxes(svg)
  const all = [...nodes, ...edgeLabels]
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if (overlapArea(all[i].box, all[j].box) >= minArea) return true
    }
  }
  return false
}
