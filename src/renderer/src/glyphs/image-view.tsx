// 图片预览浮动工具条那一族(适配档 / 缩放 / 底色 / 平滑),以及预览配色那枚。
// 从 ../glyphs.tsx 拆出来的(A6,2026-10-31)。外面一律仍从 `./glyphs` 引 —— 那个文件只做
// re-export,画法规约(16 网格)也留在它的文件头。这里新加图标照那份规约画,
// 并在那边的 re-export 里登记;要让外观插件能换它,给 `Svg` 一个 `glyph` 名(`shared/glyph-slots.ts`)。

import { Multi, Svg } from '../ui-shared'


// ── 图片预览浮动工具条那一族(2026-09-24)──────────────────────────────────────
// 九枚一起画,共用两条约定:
//   ① **画的是当前状态**,不是点下去会变成什么 —— 2026-10-29 用户统一的约定,全应用的多态按钮
//      (预览/源码、列表/树 等)都照这条。三态按钮(适配档、底色)因此每一态各要一枚图标,而不是
//      一枚图标配三种高亮。
//   ② 全部横平竖直、整数或 .5 网格,没有一条自由曲线(只有「平滑」那枚例外,它画的就是
//      "不硬边"这件事)。

/** 适配档「完整显示」—— 取景框 + 一条朝两个对角撑出去的双箭头。 */
function IconFitWholeGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="fit-whole" size={size}>
      <Multi
        v={
          <>
            <rect x="1.5" y="2.5" width="13" height="11" rx="1" />
            <path d="M5.5 5.5 10.5 10.5" />
            <path d="M5.5 8v-2.5h2.5" />
            <path d="M10.5 8v2.5h-2.5" />
          </>
        }
      />
    </Svg>
  )
}
/** 适配档「宽度占满」—— 同一个取景框,一条横向双箭头顶向左右两边。 */
function IconFitWidthGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="fit-width" size={size}>
      <Multi
        v={
          <>
            <rect x="1.5" y="2.5" width="13" height="11" rx="1" />
            <path d="M3.5 8h9" />
            <path d="M6 5.5 3.5 8 6 10.5" />
            <path d="M10 5.5 12.5 8 10 10.5" />
          </>
        }
      />
    </Svg>
  )
}
/** 适配档「高度占满」—— 同族,双箭头竖着。 */
function IconFitHeightGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="fit-height" size={size}>
      <Multi
        v={
          <>
            <rect x="1.5" y="2.5" width="13" height="11" rx="1" />
            <path d="M8 4.5v7" />
            <path d="M5.5 7 8 4.5 10.5 7" />
            <path d="M5.5 9 8 11.5 10.5 9" />
          </>
        }
      />
    </Svg>
  )
}
/** 缩小一档 —— `IconPlus` 的同族,只是少了那一竖。 */
function IconMinus() {
  return (
    <Svg glyph="minus" underlay>
      <path d="M3.5 8.5h10" />
    </Svg>
  )
}
/** 底色「棋盘」(看透明通道)—— 一个框,内腔四格填对角两格。 */
function IconBgCheckerGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="bg-checker" size={size}>
      <Multi
        v={
          <>
            <rect x="2.5" y="2.5" width="11" height="11" rx="1" />
            <rect x="3" y="3" width="5" height="5" fill="currentColor" stroke="none" />
            <rect x="8" y="8" width="5" height="5" fill="currentColor" stroke="none" />
          </>
        }
      />
    </Svg>
  )
}
/** 底色「浅」—— 同一个框,内腔空着。 */
function IconBgLightGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="bg-light" size={size}>
      <Multi
        v={<rect x="2.5" y="2.5" width="11" height="11" rx="1" />}
      />
    </Svg>
  )
}
/** 底色「深」—— 同一个框,内腔填实。 */
function IconBgDarkGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="bg-dark" size={size}>
      <Multi
        v={
          <>
            <rect x="2.5" y="2.5" width="11" height="11" rx="1" />
            <rect x="3" y="3" width="10" height="10" fill="currentColor" stroke="none" />
          </>
        }
      />
    </Svg>
  )
}
/** 预览配色(md / html 预览工具栏,editor/preview-theme.tsx)—— 半黑半白的圆,通行的"明暗"记号。
 *  右半边实心是一条闭合路径(半圆弧 + 竖直径),不靠 clipPath:Svg 壳里没有 defs 的位置。 */
function IconContrastGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="contrast" size={size}>
      <Multi
        v={
          <>
            <circle cx="8" cy="8" r="5.5" />
            <path d="M8 2.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor" stroke="none" />
          </>
        }
      />
    </Svg>
  )
}
/** 「按像素放大」(关掉平滑插值)—— 一道阶梯,画的就是硬边本身。 */
function IconStairsGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="stairs" size={size}>
      <Multi
        v={<path d="M2.5 13.5h4v-4h4v-4h3.5" />}
      />
    </Svg>
  )
}
/** 「平滑」—— 同一条对角路线换成一道 S 弯。整套里唯一一处刻意的自由曲线,它画的正是
 *  "不硬边"这件事。 */
function IconSmoothGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="smooth" size={size}>
      <Multi
        v={<path d="M2.5 13.5C7 13.5 5.5 2.5 13.5 2.5" strokeLinecap="round" />}
      />
    </Svg>
  )
}

export {
  IconFitWholeGlyph, IconFitWidthGlyph, IconFitHeightGlyph, IconMinus, IconBgCheckerGlyph,
  IconBgLightGlyph, IconBgDarkGlyph, IconContrastGlyph, IconStairsGlyph, IconSmoothGlyph
}
