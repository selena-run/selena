// 待办来源的五枚图标,渲染层这一半 —— 只负责把 `@shared/task-sources` 里的几何变成 JSX。
//
// ⚠️ **几何不在这里**(2026-08-07 搬走的):手机端也要画这同一组图标,而它拼的是 HTML 字符串、
// 也不许 import 渲染层(boundary 单测),所以形状和登记表现在都在 src/shared/task-sources.ts。
// 想改月历的画法请改那儿,两块屏才会一起变。
//
// ⚠️ **为什么不放进 glyphs.tsx** —— 那个模块 import ui-shared,而 ui-shared 在模块顶层读
// `window.api.platform`(preload 桥)和 localStorage。来源登记表在 task-types.ts 里,把
// glyphs 拉进去就等于"导入这个纯 helper 模块必须先有 Electron 环境"(单测当场 TypeError)。
// 这五枚本来也不用 ui-shared 的 `Svg` 外壳(自己写 svg 标签),独立成文件零代价。

import type { ComponentType } from 'react'
import { GLYPH_BOX, GLYPH_SHAPES, type GlyphName, type GlyphShape } from '../../shared/task-sources'

function Shape({ s }: { s: GlyphShape }) {
  if (s.el === 'rect') return <rect x={s.x} y={s.y} width={s.width} height={s.height} rx={s.rx} />
  if (s.el === 'circle') return <circle cx={s.cx} cy={s.cy} r={s.r} />
  // 填充的那种(双星)不描边 —— 见 shared 里 sparkles 的注释。
  return <path d={s.d} {...(s.solid ? { fill: 'currentColor', stroke: 'none' } : {})} />
}

/** 一枚图标 = 一个组件。登记表存的是**组件**(见 task-types 的 SourceMeta),所以这里生成
 *  的是具名函数而不是现成元素。 */
function glyphComponent(name: GlyphName) {
  return function SourceGlyph({ size = 16 }: { size?: number }) {
    return (
      <svg
        width={size}
        height={size}
        viewBox={GLYPH_BOX.viewBox}
        fill="none"
        stroke="currentColor"
        strokeWidth={GLYPH_BOX.strokeWidth}
        strokeLinejoin={GLYPH_BOX.strokeLinejoin}
        aria-hidden
      >
        {GLYPH_SHAPES[name].map((s, i) => (
          <Shape key={i} s={s} />
        ))}
      </svg>
    )
  }
}

export const IconCalendarGlyph = glyphComponent('calendar')
export const IconSparklesGlyph = glyphComponent('sparkles')
export const IconBubblesGlyph = glyphComponent('bubbles')
export const IconPencilGlyph = glyphComponent('pencil')
export const IconDotGlyph = glyphComponent('dot')
/** ↻ —— **不是来源**(见 shared 里 `repeat` 的注释),但和来源图标同一行、同一套网格,所以
 *  同一份几何、同一个渲染路径。清单行的行尾和重复预告的行首都用它。 */
export const IconRepeatGlyph = glyphComponent('repeat')
/** 推子 —— 手机端「明细」那颗键在用(电脑端目前没有对应的入口)。这里登记它只是因为下面
 *  那张表是 `Record<GlyphName, …>`:shared 里加一枚而这儿不配,TS 当场报错。 */
export const IconSlidersGlyph = glyphComponent('sliders')

/** kind → 组件的那张表(task-types 的登记表用它把 shared 的 `glyph` 名变成组件)。
 *  `Record<GlyphName, …>` 是刻意的:shared 里新加一枚图标而这里忘了配,TS 当场报错。 */
export const GLYPH_COMPONENTS: Record<GlyphName, ComponentType<{ size?: number }>> = {
  calendar: IconCalendarGlyph,
  sparkles: IconSparklesGlyph,
  bubbles: IconBubblesGlyph,
  pencil: IconPencilGlyph,
  dot: IconDotGlyph,
  repeat: IconRepeatGlyph,
  sliders: IconSlidersGlyph
}
