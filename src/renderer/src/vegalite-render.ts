// ```vega-lite / ```vega → SVG 字符串,**引擎这一半**(2026-12-17)。只由 diagram-blocks.ts 懒加载:
// vega + vega-lite 合起来是个大 chunk,没有这种代码块的文档一个字节都不拉。
//
// ━━ 三道闸(缺一道就是事故)━━
// ① **不 eval**:Vega 默认把 spec 里的表达式(`calculate` / `filter` / 信号)编成 `new Function`,
//    生产版 CSP(`script-src 'self'`,没有 `unsafe-eval`)当场拦下,整张图报错。换成 vega-interpreter
//    (`ast: true` + `expr: expressionInterpreter`)逐节点解释 AST。Node 里拿
//    `--disallow-code-generation-from-strings` 模拟过:不换就 "Code generation from strings disallowed",换了照常出图。
// ② **不联网**:`data.url` / `image` 这类会去拉外部资源。loader 一律拒绝,报一句人话让作者把数据写进
//    `values`。拉不到时 Vega **不抛**,只在 logger 里记一条 warn、画一张空图 —— 所以要自己从 logger 里收。
// ③ **出来的 SVG 还要消毒**:`href` 通道会出 `<a>`。由 diagram-blocks.ts 的 `sanitizeDiagramSvg` 做。
//
// 已知没挡的:spec 可以写一个算到天荒地老的 transform(`sequence` 到 1e9),会把这个渲染进程按住。
// 要挡得挪进 Worker,眼下内容来源是她自己的回话和本地 md 文件,先记账不做(设计文档 §5-⑦)。

import { loader as vegaLoader, logger as vegaLogger, parse, View, Warn, type Spec } from 'vega'
import { compile, type TopLevelSpec } from 'vega-lite'
import { expressionInterpreter } from 'vega-interpreter'
import type { DiagramResult, VegaTheme } from './diagram-blocks'

const NO_URL = '不加载外部数据(data.url / 图片地址):把数据直接写进 spec 的 values 里'

/** spec 写了 `"width": "container"`(静态出图没有容器可量)时换成这个。 */
const DEFAULT_WIDTH = 480

/** 是完整的 Vega spec 还是 Vega-Lite?看 `$schema`;没写就看形状(Vega 有 `marks` 数组,Vega-Lite 有 `mark` / 组合键)。 */
export function isFullVega(spec: Record<string, unknown>): boolean {
  const schema = typeof spec.$schema === 'string' ? spec.$schema : ''
  if (/vega-lite/.test(schema)) return false
  if (/\/vega\/v\d/.test(schema)) return true
  const vlKeys = ['mark', 'layer', 'facet', 'hconcat', 'vconcat', 'concat', 'repeat', 'spec']
  return Array.isArray(spec.marks) && !vlKeys.some((k) => k in spec)
}

/** 皮的颜色 → 两套 config(Vega-Lite 那套管 mark 默认色,Vega 那套管坐标轴 / 图例 / 标题)。作者自己写的 config 优先。 */
function themeConfig(t: VegaTheme): { vl: Record<string, unknown>; vg: Record<string, unknown> } {
  const guides = {
    axis: { domainColor: t.border, gridColor: t.border, tickColor: t.border, labelColor: t.muted, titleColor: t.fg, labelFont: t.font, titleFont: t.font },
    legend: { labelColor: t.muted, titleColor: t.fg, labelFont: t.font, titleFont: t.font },
    title: { color: t.fg, subtitleColor: t.muted, font: t.font, subtitleFont: t.font },
    view: { stroke: t.border }
  }
  return {
    vl: { background: 'transparent', font: t.font, mark: { color: t.accent }, header: { labelColor: t.fg, titleColor: t.fg }, ...guides },
    vg: { background: 'transparent', ...guides }
  }
}

export async function vegaSvg(src: string, theme: VegaTheme): Promise<DiagramResult> {
  let spec: Record<string, unknown>
  try {
    const v: unknown = JSON.parse(src)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { err: 'spec 要是一个 JSON 对象' }
    spec = v as Record<string, unknown>
  } catch (e) {
    return { err: '不是合法的 JSON:' + (e instanceof Error ? e.message : String(e)) }
  }
  if (spec.width === 'container') spec = { ...spec, width: DEFAULT_WIDTH }
  const cfg = themeConfig(theme)
  const errs: string[] = []
  // 加载失败 Vega 记的是 **warn**(`'Loading failed', url, err`)而不是 error,然后画一张空图交差 ——
  // 只收 error 的话作者看到的是一个空框、没有任何解释(单测抓到过)。
  const log = vegaLogger(Warn, undefined, (method, _level, input) => {
    if (method === 'error') errs.push(input.map((x) => (x instanceof Error ? x.message : String(x))).join(' '))
    else if (method === 'warn' && input[0] === 'Loading failed') errs.push(NO_URL)
  })
  try {
    const vgSpec: Spec = isFullVega(spec)
      ? (spec as Spec)
      : compile(spec as unknown as TopLevelSpec, { config: cfg.vl, logger: vegaLogger(Warn, undefined, () => {}) }).spec
    const loader = vegaLoader()
    // 真正的闸是 sanitize:data.url 的 load 会先过它,image mark 只过它。load 那条是第二道,删掉单测不会红(有意冗余)。
    loader.load = () => Promise.reject(new Error(NO_URL))
    loader.sanitize = () => Promise.reject(new Error(NO_URL))
    const view = new View(parse(vgSpec, cfg.vg, { ast: true }), {
      renderer: 'none',
      expr: expressionInterpreter,
      loader,
      logger: log
    })
    const svg = await view.toSVG()
    view.finalize()
    if (errs.length) return { err: errs.find((x) => x.includes(NO_URL)) ? NO_URL : errs[0] }
    return { svg }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { err: msg.includes(NO_URL) ? NO_URL : msg.split('\n')[0] }
  }
}
