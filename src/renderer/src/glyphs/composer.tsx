// 输入框一带:添加文件(加号)、拉大/收回、slash 菜单的「热门」火苗。
// 从 ../glyphs.tsx 拆出来的(A6,2026-10-31)。外面一律仍从 `./glyphs` 引 —— 那个文件只做
// re-export,画法规约(16 网格)也留在它的文件头。这里新加图标照那份规约画,
// 并在那边的 re-export 里登记;要让外观插件能换它,给 `Svg` 一个 `glyph` 名(`shared/glyph-slots.ts`)。

import { Multi, Svg } from '../ui-shared'


/** 加号 —— 十字以 8.5 为中心:两条线因此都落在 .5 上,1 倍屏与 Retina 都满墨。 */
function IconPlus() {
  return (
    <Svg glyph="plus" underlay>
      <path d="M8.5 3.5v10" />
      <path d="M3.5 8.5h10" />
    </Svg>
  )
}
/*
 * 输入框右上角那颗**常态**角标(照微信)曾经也是一枚图标(`IconGrowHint`,一道 9 半径的弧),
 * 现在**不是图标了** —— 它得和输入框的右上圆角同心贴合,而一枚 16 网格的 SVG 弧半径和圆心
 * 都是它自己的,怎么摆都差着一截。改成一段边框画的弧,半径跟着 `--r-md` 走:
 * 见 styles.css 的 `.composer__grow-idle`。这段留着,免得下一个人再画一遍那枚图标。
 */
/**
 * 「把输入框拉大」—— 两个**朝外**的直角 + 各自的对角箭头(macOS 全屏那一族)。
 *
 * 直角落在 .5 上(1 倍屏一行满墨,同文件头那条约定)。两个角选**左下 / 右上**而不是左上/右下:
 * 输入框是朝下长高的,而这颗角标钉在右上 —— ↗↙ 这条对角线正好指着"上边界往上、下边界往下"。
 */
function IconGrow({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="grow" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
      <Multi
        v={
          <>
            <path d="M9.5 2.5h4v4" />
            <path d="M13.5 2.5 8.5 7.5" />
            <path d="M6.5 13.5h-4v-4" />
            <path d="M2.5 13.5 7.5 8.5" />
          </>
        }
      />
    </svg>
  )
}
/** 「把输入框收回去」—— 同一族,两个直角**朝内**(箭头指回中心)。 */
function IconShrink({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="shrink" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
      <Multi
        v={
          <>
            <path d="M13.5 6.5h-4v-4" />
            <path d="M9.5 6.5 14 2" />
            <path d="M2.5 9.5h4v4" />
            <path d="M6.5 9.5 2 14" />
          </>
        }
      />
    </svg>
  )
}

/**
 * 火苗 —— slash 菜单里「这条你用过 / 热门」的记号(比过稿)。
 *
 * ⚠️ **这枚的坐标一个都不是手画的。** 2026-09-17 用户看完三版手画稿的结论是「整体看下来
 * 还是 emoji 更好看」—— 问题不在画工,在猜造型:比稿页里我甚至已经写对了 emoji 火焰的三个
 * 识别特征(尖偏左 / 左缘火舌 / 底宽圆),照着画出来的还是不像。所以改成**描**:
 *
 *     e2e/labs/_emoji-outline-extract.mjs
 *     canvas 渲染 🔥 到 256px → 取 alpha → Moore 邻域描外轮廓(650 点)
 *     → Douglas-Peucker 抽稀(ε=0.2 → 33 点) → Catmull-Rom 转三次贝塞尔 → 归一化到 16 网格
 *
 * 描的是 **Apple Color Emoji**(用户 mac 上的那一枚,他在 Noto / Apple 两版并排后选的)。
 * 那一趟提取跑在他本人机器上(run_on_host);Noto 版在比稿页里留着做对照,两版最实质的
 * 差别是**尖偏左 1.39 格(Noto)对 0.50 格(Apple)**,以及 Apple 顶部有两个分叉。
 * ⚠️ 别按包围盒绝对值下"哪个更窄长"的结论:宽高比 0.787 / 0.786 几乎一样,而且两版都归一化
 *    到 14 格高,那点差在最终 path 里根本不存在(我一度这么说过,是错的)。
 *
 * ⚠️ **没有线稿版** —— 矢量那组就是实块(path 上自带 fill/stroke/fillRule,盖掉 `Svg` 壳的
 *    线稿默认值)。火焰是个实心造型,1px 轮廓版在 12px 下只剩一圈看不懂的线(比稿页 §四
 *    的 A 线稿版那格就是实拍)。
 */
function IconFlame({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="flame" size={size}>
      <Multi
        v={
          <path
            fill="currentColor"
            stroke="none"
            fillRule="evenodd"
            d="M7.52 1.00C7.81 1.16 8.66 1.57 9.22 2.02C9.79 2.47 10.55 3.22 10.92 3.72C11.30 4.22 11.40 4.41 11.47 5.01C11.53 5.61 11.23 6.86 11.33 7.32C11.43 7.78 11.89 7.76 12.08 7.80C12.27 7.83 12.38 7.69 12.49 7.52C12.59 7.35 12.52 6.46 12.69 6.78C12.86 7.09 13.41 8.68 13.50 9.43C13.60 10.17 13.52 10.66 13.23 11.26C12.95 11.86 12.03 12.69 11.81 13.03C11.58 13.37 11.78 13.26 11.87 13.30C11.96 13.35 12.59 13.12 12.35 13.30C12.11 13.48 11.15 14.11 10.45 14.39C9.74 14.67 8.93 14.95 8.14 15.00C7.34 15.05 6.47 14.95 5.69 14.66C4.91 14.37 3.88 13.55 3.45 13.23C3.02 12.92 3.06 12.78 3.11 12.76C3.15 12.73 3.56 13.06 3.72 13.10C3.88 13.13 4.21 13.28 4.06 12.96C3.91 12.64 3.10 11.69 2.83 11.19C2.57 10.70 2.50 10.47 2.50 9.97C2.50 9.47 2.63 8.74 2.83 8.20C3.04 7.67 3.55 6.83 3.72 6.78C3.89 6.72 3.76 7.58 3.85 7.86C3.94 8.15 4.07 8.36 4.26 8.48C4.45 8.59 4.84 8.58 5.01 8.54C5.18 8.51 5.21 8.60 5.28 8.27C5.35 7.94 5.25 7.26 5.42 6.57C5.59 5.88 6.02 4.56 6.30 4.13C6.58 3.70 6.90 4.11 7.12 3.99C7.33 3.87 7.52 3.87 7.59 3.38C7.66 2.89 7.54 1.46 7.52 1.07C7.51 0.67 7.24 0.84 7.52 1.00Z"
          />
        }
      />
    </Svg>
  )
}

/**
 * 会话级「全放行」—— 摩托车,"狂飙"(2026-11-30 定的,
 * 候选「乙 · 实心车身」)。挂在模型键「仔细」后面和当前标签标题前,只在开着时出现。
 *
 * ⚠️ 矢量版**不走 16 格的 `Svg` 壳**:比稿画在 24 视窗、2px 描边,他是看着那一版挑的。套进
 *    16 视窗 1px 描边的壳,同样 14px 渲染出来线宽只剩 0.875px,车身那块会散。所以自己开 svg。
 *
 * 和自行车拉开的关键是**座椅+油箱那一块是闭合实心的**(比稿第一版只有轮子 + 细线,12–14px 下
 * 读成自行车)。
 */
function IconMoto({ size = 14 }: { size?: number }) {
  return (
    <svg data-glyph="moto"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <Multi
        v={
          // 后轮(5,17) 前轮(19,17);闭合实心车身(座椅 → 油箱 → 车头);摇臂;前叉;车把。
          <>
            <circle cx="5" cy="17" r="3" />
            <circle cx="19" cy="17" r="3" />
            <path fill="currentColor" d="M3 11h5.5l2-2.5h4l2.5 3.5-3.5 3H9z" />
            <path d="M5 17l4-2" />
            <path d="M16 12l3 5" />
            <path d="M14.5 8.5 14 6h2.5" />
          </>
        }
      />
    </svg>
  )
}

export {
  IconPlus, IconGrow, IconShrink, IconFlame, IconMoto
}
