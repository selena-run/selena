// 哪些围栏语言是 Graphviz / Vega / D2 / Plotly 图 —— 纯数据,给要**静态**引用它的地方(聊天的 CodeBlock、
// MarkdownView 的前置判断)用。真正干活的 diagram-blocks.ts 是动态加载的,不能被静态 import,
// 不然就进了主 chunk(vite 还会警告「既动态又静态」)。

export type DiagramKind = 'graphviz' | 'vegalite' | 'd2' | 'plotly'

/** 围栏语言 → 哪种图。`vega` 是完整的 Vega spec(不经 Vega-Lite 编译),同一个引擎。 */
export const DIAGRAM_LANG: Readonly<Record<string, DiagramKind>> = {
  dot: 'graphviz',
  graphviz: 'graphviz',
  'vega-lite': 'vegalite',
  vegalite: 'vegalite',
  vega: 'vegalite',
  d2: 'd2',
  // 三维曲面 / 点云(plotly gl3d)。只认这一个名字,不加别名(方案稿 设计文档 §4.1)
  plotly: 'plotly'
}

/** 失败提示里怎么称呼它。 */
export const DIAGRAM_LABEL: Readonly<Record<DiagramKind, string>> = {
  graphviz: 'Graphviz',
  vegalite: 'Vega-Lite',
  d2: 'D2',
  plotly: 'Plotly'
}

const FENCE_RE = new RegExp(`class="language-(?:${Object.keys(DIAGRAM_LANG).join('|')})"`)

/** 这段 HTML 里有没有要画的图(便宜的前置判断,省掉一次 dynamic import)。 */
export const hasDiagramFence = (html: string): boolean => FENCE_RE.test(html)
