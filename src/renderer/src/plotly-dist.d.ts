// plotly.js-gl3d-dist-min 只有一个 UMD 的 .min.js,不带类型(@types/plotly.js 描述的是全量包,而且版本滞后)。
// 这里只写 plotly-render.ts 实际用到的那几个入口(relayout 是查看层的活图在用)。`_fullLayout` 这类下划线字段是**内部结构**,
// 版本钉死在 4.3.1 就是因为要读它们 —— 见 plotly-render.ts 文件头。
declare module 'plotly.js-gl3d-dist-min' {
  export type PlotlyDiv = HTMLDivElement & { _fullLayout?: Record<string, unknown>; layout?: Record<string, unknown> }
  type Fig = { data: Record<string, unknown>[]; layout: Record<string, unknown> }
  const Plotly: {
    newPlot(gd: HTMLElement, data: Fig['data'], layout: Fig['layout'], config?: Record<string, unknown>): Promise<PlotlyDiv>
    react(gd: HTMLElement, data: Fig['data'], layout: Fig['layout'], config?: Record<string, unknown>): Promise<PlotlyDiv>
    relayout(gd: HTMLElement, update: Record<string, unknown>): Promise<PlotlyDiv>
    purge(gd: HTMLElement): void
    toImage(fig: Fig | HTMLElement, opts: { format: 'svg' | 'png'; width?: number; height?: number; scale?: number }): Promise<string>
    version: string
  }
  export default Plotly
}
