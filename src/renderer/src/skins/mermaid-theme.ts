// mermaid 的 per-skin 配色 —— 设计文档 §8 五个非 CSS 表面里的**最后一个**。
//
// 为什么必须单独一层:mermaid 把颜色**烤进 SVG**(它自己生成一段 <style> 塞进 <svg>,
// 里头是算好的十六进制,不是 var())。所以整个 skin 机制对它完全不生效,而且比 xterm/Monaco
// 更硬 —— 那两个至少能在运行时改配置重画当前内容,这个必须**整张图重新生成**。
//
// ── 三条设计取舍 ──────────────────────────────────────────────────────────────
// ① **全有或全无。** 12 个 `--mmd-*` 少一个就整套返回 null,退回 mermaid 内置的
//    `dark` / `default`。和 ANSI 十六色、Monaco 那 20 个同一条纪律(read-token.ts):
//    半套皮色 + 半套内置色是两套色相语言硬撞,比整套用默认更难读。
//    **Selena 一个都不定义** ⇒ 它走 null 这条路,内置主题原样,像素级不变。
//
// ② **`theme: 'base'` + overrides,不是 `theme: 'dark'` + overrides。** mermaid 的
//    `initialize()` 会拿 `themes[theme].getThemeVariables(我们给的 overrides)` 算出**完整**
//    的一百多个变量:先把 overrides 铺上去,再 `updateColors()` 用 `||` 填空,最后**再铺一遍**
//    overrides(mermaid 源码 theme-base.js 的 `calculate()`)。也就是说没列到的变量会被
//    **从我们给的色里推导**出来(`adjust`/`darken`/`invert`),而不是留着 dark 主题那套灰蓝。
//    选 base 而不是 dark,理由和 monaco-theme.ts 的 `inherit: false` 逐字相同。
//
// ③ **`darkMode` 由 `--mmd-bg` 的亮度算,不读 `isDarkTheme()`。** base 主题里有十几处
//    `darkMode ? darken(...) : lighten(...)` 的分支(边标签底、表格奇偶行、cScale 那一排)。
//    而点阵皮是**单态皮**:用户的 `theme` 可能停在 light,`isDarkTheme()` 就会返回 false,
//    于是那十几处全推错方向。用底色自己的相对亮度判,和 theme 轴彻底解耦 —— 这条同时也是
//    §15 ⑩(想删掉 theme 轴)之后不用回来改的写法。
import { tokenColorOrNull } from './read-token'

/** 12 个 token 的短名。全名是 `--mmd-` + 这个。 */
const MMD_TOKENS = [
  'bg', // 图坐在哪张底上(= --panel)。mermaid 拿它推 lineColor/compositeBackground
  'node', // 节点实底
  'node-ink', // 节点里的字
  'node-border', // 节点描边 —— 节点的边界靠它表达,不靠填色(见下面那条 ⚠️)
  'line', // 连线 + 箭头
  'ink', // 图上的自由文字:边标签、子图标题、时序的消息文字
  'label-bg', // 边标签的底(要不透明,把它压着的那根线打断)
  'cluster', // 子图(subgraph / 复合状态)的底
  'cluster-border', // 子图描边 —— **这条是信息**,不是装饰,见下面
  'alt', // 第二档带:时序的激活块、循环带、状态图的交替底
  'note', // 便签底
  'note-ink' // 便签字
] as const

type MmdPalette = Record<(typeof MMD_TOKENS)[number], string>

/** 一张给 mermaid 的调色板:`id` 用来当缓存键,`vars` 直接进 `initialize({themeVariables})`。 */
export type MermaidPalette = { id: string; vars: Record<string, string | boolean> }

/** sRGB 相对亮度(WCAG 2.x 那条公式)。只用来判 `darkMode`(取舍 ③)。 */
function luminance(css: string): number {
  const m = css.match(/(\d+(?:\.\d+)?)/g)
  if (!m || m.length < 3) return 0
  const c = m.slice(0, 3).map((v) => {
    const s = Math.min(1, Math.max(0, parseFloat(v) / 255))
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

/** 读整套 `--mmd-*`。**少一个就 null**(取舍 ①,判法见 read-token.ts 的 ⚠️⚠️)。 */
function readTokens(): MmdPalette | null {
  const out = {} as MmdPalette
  for (const k of MMD_TOKENS) {
    const v = tokenColorOrNull(`--mmd-${k}`)
    if (!v) return null
    out[k] = v
  }
  return out
}

/**
 * 当前 skin 该给 mermaid 的调色板;这支 skin 没定义 `--mmd-*` 就 `null`(⇒ 用内置主题)。
 *
 * **每次要画图都重新调一遍**,别把返回值缓存在组件里 —— 换皮/换主题之后它必须变。
 */
export function mermaidPalette(): MermaidPalette | null {
  const t = readTokens()
  if (!t) return null
  const dark = luminance(t.bg) < 0.5
  return {
    // id 只用来当缓存键和「配置要不要重新 initialize」的判据,所以必须**把所有值都编进去**:
    // 少编一个,那个值改了就会读到上一张缓存的图(而且不报错)。皮名放前面纯粹为了好认。
    id: (document.documentElement.dataset.skin || 'default') + ':' + MMD_TOKENS.map((k) => t[k]).join(','),
    vars: {
      darkMode: dark,
      background: t.bg,

      // ── 主色系:节点 ────────────────────────────────────────────────────────
      // primaryColor 会往下派生成 mainBkg / nodeBkg / actorBkg / stateBkg / personBkg /
      // taskBkgColor / cScale0 —— 也就是「一个盒子的实底」在所有图种里的统一来源。
      primaryColor: t.node,
      primaryTextColor: t['node-ink'], // → nodeTextColor / actorTextColor / labelTextColor / loopTextColor
      primaryBorderColor: t['node-border'], // → nodeBorder / actorBorder / compositeBorder / taskBorderColor

      // ── 第二档:激活块 / 交替带 ─────────────────────────────────────────────
      secondaryColor: t.alt,
      secondaryTextColor: t.ink,
      secondaryBorderColor: t['node-border'],

      // ── 第三档:子图 / 复合状态 ─────────────────────────────────────────────
      tertiaryColor: t.cluster,
      tertiaryTextColor: t.ink, // → titleColor(子图标题)/ errorTextColor
      tertiaryBorderColor: t['cluster-border'],

      // ── 线与字 ────────────────────────────────────────────────────────────
      lineColor: t.line,
      // ⚠️ arrowheadColor 不写就是 `invert(background)`。**但在 mermaid 11 里只有块图
      //   (blockDiagram)读它** —— 流程图的箭头 marker 吃的是 lineColor(实测:去掉这一行,
      //   `.marker` 的 fill 一点没变)。所以这一条是**预防性**的,不是实测出来的缺口:
      //   块图今天没人画,真画了才会看见一个 invert 出来的白箭头。别照着这条注去信
      //   "流程图的箭头靠它"。
      arrowheadColor: t.line,
      textColor: t.ink, // → transitionLabelColor / classText / taskText*
      // 时序图的消息线和消息文字默认**都**吃 textColor,于是线会和字一样亮(实测
      // `.messageLine0` 的 stroke = #fff1e8)。拆开钉:**线一律 --mmd-line、字一律 --mmd-ink**
      // —— 这样"连线是中性灰"这句话在流程图和时序图里都成立,而不是只在流程图里成立。
      signalColor: t.line,
      signalTextColor: t.ink,
      // ⚠️ edgeLabelBackground 不写就是 `darkMode ? darken(secondaryColor, 30) : secondaryColor`。
      //   darken 一个已经很深的 alt 等于黑,边标签就成了压在线上的黑块。显式钉住。
      edgeLabelBackground: t['label-bg'],

      // ── 明确列出来的派生项:不列就会被推成不可读或看不见 ─────────────────────
      clusterBkg: t.cluster,
      clusterBorder: t['cluster-border'],
      // ⚠️ activationBorderColor 不写就是 `darken(secondaryColor, 10)` —— 比激活块自己还深,
      //   压在深底上等于没有边。而「这个参与者此刻在活动」是**信息**,不是装饰:块的填色对底
      //   只有 1.31(点阵皮实测),边框是它唯一被看见的方式。所以指到节点描边那档亮色上。
      //   **实测过**:只摘这一行重新 build,`.activation0` 的 stroke = rgb(16, 23, 45)
      //   (= darken(#1d2b53, 10)),对 --mmd-bg 几乎无对比。和 arrowheadColor 那条不同,
      //   这一条是真缺口。
      activationBorderColor: t['node-border'],
      activationBkgColor: t.alt,

      // ── 便签 ──────────────────────────────────────────────────────────────
      // ⚠️ 这三个**必须**给:theme-base 里 noteBkgColor/noteTextColor 是**写死**的
      //   `#fff5ad` / `#333`(一张浅黄便签),它不参与任何派生 —— 不覆盖的话,任何深色皮
      //   里都会突然出现一张原色便签。
      noteBkgColor: t.note,
      noteTextColor: t['note-ink'],
      noteBorderColor: t['node-border']
    }
  }
}
