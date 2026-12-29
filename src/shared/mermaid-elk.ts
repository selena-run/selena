// `@mermaid-js/layout-elk` 外面包的一层:框里那些**互不相连**的节点,按源码顺序排成一行。
//
// ── 治的是什么 ───────────────────────────────────────────────────────────────
// 分层架构图的常见写法是「一层一个 subgraph,层里并排几个节点,只在层与层之间连线」:
//
//     subgraph S[应用场景]
//       direction TB
//       A[故障定位]
//       B[拦截变更风险]
//       C[支撑服务台]
//     end
//     S --> K
//
// 飞书 / GitHub(都是 dagre)把 A B C 排成一行。我们这儿(ELK)会排成一摞,**而且顺序是乱的**
// (用户 2026-12-28 的截图:源码 A B C D,画出来是 A D / C / B)。
//
// 病根:子图里写了 `direction`,适配层就给它 `hierarchyHandling: SEPARATE_CHILDREN`,单独跑一趟
// ELK;而 ELK 默认 `separateConnectedComponents: true` —— 没有连线的节点各算一个连通分量,
// 分量之间走**装箱**:按面积从小到大、朝 1.6 的宽高比往里塞。没写 `direction` 的子图不走装箱,
// 本来就是一行,但顺序照样是乱的(C A B D)。
//
// 修法是两个 ELK 选项:关掉装箱(回到分层布局,没有连线 ⇒ 全在同一层 ⇒ 一行),再要求按源码
// 顺序。只关装箱不够,实测那张图会排成 C D A B。
//
// ── 为什么要改到 elkjs 的原型上 ──────────────────────────────────────────────
// mermaid 只透出 ELK 的六个开关(mergeEdges / nodePlacementStrategy / …),这两个都不在里面;
// 适配层的「建图」和「跑布局」又写在同一个函数里,没有缝可插。能碰到成品图的地方只有
// `elk.layout(graph)` 的入口。不用 patch-package 的理由见 mermaid-edgelabel.ts 头注释
// (版本一升补丁就可能静默失效)。
//
// ⚠️ 前提是这儿 import 到的 elkjs 和适配层用的是**同一份实例**。所以电脑端外部化的单位是
//    本文件而不是那个包(`electron.vite.config.ts` 的 VENDOR_EXTERNAL_FILES):让 renderer 那趟
//    自己去打 elkjs,就会多出一份 1.4MB 的拷贝,而且补丁打在没人用的那份上 —— 图照画、不报错,
//    只是这个修复没了。`e2e/mermaid-vendor-probe.mjs` 的 MV-4 在真产物里盯这件事。

import layouts from '@mermaid-js/layout-elk'

/** 适配层交给 `elk.layout()` 的图里,我们用得到的那几个字段。 */
export interface ElkGraphNode {
  id: string
  /** 作者在 subgraph 里写的 `direction`;没写就没有。 */
  dir?: string
  width?: number
  children?: ElkGraphNode[]
  edges?: { sources: string[]; targets: string[] }[]
  layoutOptions?: Record<string, unknown>
}

const ROW_OPTIONS = {
  'elk.separateConnectedComponents': 'false',
  'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES'
} as const

/**
 * 一行最宽到多少(px)。再宽就还让 ELK 折行 —— 图在预览里是**缩到栏宽**显示的,十几个节点排成
 * 一行会把字缩到看不清,那时候折行虽然乱一点但还读得了。1200 在 800px 宽的栏里约缩到 2/3,
 * 16px 的字还剩 10px 出头。
 */
export const MAX_ROW_WIDTH = 1200
/** 适配层给子图的 `spacing.baseValue`,也就是同一行里相邻两个节点的间距。 */
const ROW_GAP = 30

/**
 * 给符合条件的子图加上「排成一行」的选项,返回被改过的那些子图。
 *
 * 条件收得很窄,每一条都有原因:
 *  · **直接孩子一根连线都没有。** 有连线的子图本来就该由连线决定怎么分层。
 *  · **不是 `INCLUDE_CHILDREN`**(= 有连线从里面穿出去)。给这种子图加这组选项,ELK 会在内部抛
 *    `Cannot read properties of undefined (reading 'a')` —— 仓库 29 张带子图的图里 16 张会炸。
 *  · **不是 `direction LR/RL`。** 横向布局的「同一层」是一**列**,关掉装箱会排成一根长竖条,
 *    比现在的装箱更差。
 *  · 写了 `direction` 的(= 现在会被装箱的那种)还要两条:**整张图是竖着走的**,而且**一行放得下**
 *    (见 `MAX_ROW_WIDTH`)。整图横着走时几个框是左右接龙的,每个框再摊成一行,宽度就全加到
 *    一起 —— 实测 896px 变成 2121px。没写 `direction` 的不受这两条管:它本来就不装箱,加选项
 *    只改顺序、不改尺寸。
 */
export function rowUpLooseSubgraphs(graph: ElkGraphNode): ElkGraphNode[] {
  const linked = new Set<string>()
  for (const e of graph.edges ?? []) for (const id of [...e.sources, ...e.targets]) linked.add(id)
  const rootDir = graph.layoutOptions?.['elk.direction']
  const vertical = rootDir === 'DOWN' || rootDir === 'UP'
  const touched: ElkGraphNode[] = []
  const visit = (n: ElkGraphNode): void => {
    for (const c of n.children ?? []) {
      visit(c)
      const kids = c.children ?? []
      if (kids.length < 2 || kids.some((k) => linked.has(k.id))) continue
      if (c.layoutOptions?.['elk.hierarchyHandling'] === 'INCLUDE_CHILDREN') continue
      if (c.dir === 'LR' || c.dir === 'RL') continue
      const width = kids.reduce((s, k) => s + (k.width ?? 0), ROW_GAP * (kids.length - 1))
      if (c.dir && (!vertical || width > MAX_ROW_WIDTH)) continue
      c.layoutOptions = { ...c.layoutOptions, ...ROW_OPTIONS }
      touched.push(c)
    }
  }
  visit(graph)
  return touched
}

type Layout = (graph: ElkGraphNode, ...rest: unknown[]) => Promise<unknown>

/** 把 `layout` 包成「先整理松散子图、再排」。加了选项反而排不出来就撤掉、按原样再排一次。 */
export function withLooseRows(layout: Layout): Layout {
  return async function (this: unknown, graph, ...rest) {
    const touched = rowUpLooseSubgraphs(graph)
    if (!touched.length) return layout.call(this, graph, ...rest)
    try {
      return await layout.call(this, graph, ...rest)
    } catch {
      for (const n of touched) for (const k of Object.keys(ROW_OPTIONS)) delete n.layoutOptions![k]
      return layout.call(this, graph, ...rest)
    }
  }
}

let patched: Promise<void> | null = null

function patchElk(): Promise<void> {
  return (patched ??= import('elkjs/lib/elk.bundled.js').then(({ default: ELK }) => {
    // `layout` 定义在基类上,直接赋给子类原型即可:查找先命中这儿。
    const proto = ELK.prototype as unknown as { layout: Layout }
    proto.layout = withLooseRows(proto.layout)
  }))
}

/** 和原包同形状的 loader 表。elkjs 仍然只在真画流程图时才下载。 */
export default layouts.map((l) => ({
  ...l,
  loader: async () => {
    const [mod] = await Promise.all([l.loader(), patchElk()])
    return mod
  }
}))
