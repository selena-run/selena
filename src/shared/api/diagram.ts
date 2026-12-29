// Bridge contract fragment: the `diagram` namespace of window.api. See ./index.ts.
//
// ```svgbob 代码块 → SVG。渲染在**主进程**(那儿有 458 KB 的 wasm 引擎),渲染层只负责把
// 结果塞回 DOM —— 和 mermaid 正好相反,理由见 src/main/svgbob.ts 文件头。

export interface DiagramApi {
  /**
   * 一段 ASCII 框图 → 内联 SVG。**永不 reject**:画不出来走 `skip`,里面是给人看的原因
   * (「svgbob 画不了目录树…」「第 2 行的内容比框还宽…」)。
   *
   * 「画不出来」在这儿是**常态不是异常**:svgbob 只能画方框和连线,而 ASCII 里能出现的
   * 东西比这多得多(目录树、表格、纯文本对齐)。调用方遇到 `skip` 应当原样留着代码块。
   */
  svgbob: (src: string) => Promise<{ svg: string; skip?: undefined } | { svg?: undefined; skip: string }>
  /**
   * ```dot / ```graphviz → SVG(2026-12-17,主进程跑 Graphviz 的 wasm,理由见 src/main/graphviz.ts)。
   * **永不 reject**:语法错 / 太长 / 引擎挂了都走 `err`(给人看的一行)。
   * ⚠️ 回来的 SVG **还没消毒**(Graphviz 会把作者写的 `URL=` 原样变成 `<a href>`),插进页面前
   *   必须过渲染层的 DOMPurify —— 见 renderer 的 diagram-blocks.ts。
   */
  graphviz: (src: string) => Promise<{ svg: string; err?: undefined } | { svg?: undefined; err: string }>
  /**
   * ```d2 → SVG(2026-12-17,主进程 worker 线程跑 D2 的 wasm,见 src/main/d2.ts)。**永不 reject**。
   * `sketch` 手绘(手账皮);`dark` 只决定手绘纹理用亮纹还是暗纹 —— 颜色由渲染层 CSS 按
   * `fill-N1` / `stroke-B1` 类名接管,不在这里传。回来的 SVG 同样**还没消毒**。
   * `icon:` 的图标主进程已经取回内联成 data URI(只认 icons.terrastruct.com,见 src/main/d2-icons.ts);
   * `iconsMissing` = 这张图里有几个**本该取得到**的图标这次没取到(网络 / 超时)—— 调用方别把这次结果
   * 当成定稿缓存死,下次再问一遍。
   */
  d2: (
    src: string,
    opts: { sketch: boolean; dark: boolean }
  ) => Promise<{ svg: string; err?: undefined; iconsMissing?: number } | { svg?: undefined; err: string }>
}
