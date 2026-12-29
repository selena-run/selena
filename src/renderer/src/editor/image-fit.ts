// ─────────────────────────────────────────────────────────────────────────────
// 图片 / SVG 预览的**视图状态模型** —— 纯函数,单测钉死。
// ─────────────────────────────────────────────────────────────────────────────
//
// ── 为什么要重来一套比例,而不是接着用 `useWheelZoom` 的 `scale` ────────────────
// 老的图片预览是 `max-width:100%; max-height:100%; object-fit:contain`(styles.css),
// 捏合那层 `transform: scale()` 叠在 **contain 之后的显示尺寸**上。于是角标写「100%」时,
// 一张 4000px 宽的图在 800px 面板里其实是原图的 20% —— 那个数**不是**用户理解的那个数,
// 而「原图大小」这颗按钮在那套坐标里根本没法表达。
//
// 这里把唯一的量纲定成 **z = 显示宽 / 原图宽**(相对原图 CSS 像素的真实比例):
//   · 工具栏(适配三档 / ± / 1:1)算出一个 z,由 `<img>` 的 `width`/`height` 直接承载;
//   · 捏合与双指轻点仍旧走 `useWheelZoom` 那层 transform,当作**临时叠加**的 s;
//   · 屏幕上真实的比例 = z × s,读数照这个算。
// 两层不混用同一格状态,是因为 transform 那层带着一整套以光标为不动点的动画和真机踩坑记录
//(preview-zoom.tsx 文件头),不值得为了统一量纲去动它。
//
// ⚠️ 布局尺寸走 width/height 而不是"布局按原图像素、缩放全靠 transform":后者在缩小档
//    (一张 8000px 的图缩到 10%)会让滚动容器按 **8000px 的布局宽**算可滚区,右下角空出
//    一大片可以滚进去的白 —— transform 不改变布局这件事在这儿是负担,不是好处。

/** 适配档。`free` = 用户用 ± 或捏合自己定的倍率,不随面板尺寸变。 */
export type FitMode = 'whole' | 'width' | 'height' | 'actual' | 'free'

/** 预览底色。透明图标在单一底色上看不出 alpha,白色图标在浅棋盘上近乎隐形 —— 三档都要。 */
export type PreviewBg = 'checker' | 'light' | 'dark'

export interface Size {
  w: number
  h: number
}

/**
 * ± 走的档位。取值照常见图片工具(Preview / Photoshop / 浏览器)那一路:低段稀、1 附近密、
 * 高段再稀。
 *
 * 上限 16 倍**不是**沿用捏合那层的 8:那 8 是"contain 之后再放大 8 倍",而这里是相对原图 ——
 * 一枚 16×16 的图标要在 400px 的面板里看清楚描边,需要的正是 16 倍以上这一段。
 * 下限 5% 兜的是另一头:手机截图 / 长图那类几千像素高的东西,整张塞进一块窄面板。
 */
export const ZOOM_STOPS = [0.05, 0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 1, 1.5, 2, 3, 4, 6, 8, 12, 16] as const

export const Z_MIN = ZOOM_STOPS[0]
export const Z_MAX = ZOOM_STOPS[ZOOM_STOPS.length - 1]

export function clampZ(z: number): number {
  if (!Number.isFinite(z) || z <= 0) return 1
  return Math.min(Z_MAX, Math.max(Z_MIN, z))
}

/**
 * 某一档适配对应的真实比例。
 *
 * ⚠️ 尺寸量不到(图还没 load、面板还没排版)时一律回 1,**不回 0** —— 0 会让 `<img>` 的
 *    width 算成 0px,那是一块彻底看不见的图,而"图裂了"和"还没量到"在界面上分不开。
 *
 * ⚠️ 三档都**允许放大**(小图会被撑满)。这跟"打开一枚图标默认是 1:1"不矛盾:默认哪一档
 *    由 `initialMode` 决定,而用户**主动点**「完整显示」时,一枚 16×16 的图标当然该撑满 ——
 *    点了没反应才是坏的。
 */
export function fitScale(mode: FitMode, nat: Size, view: Size): number {
  if (nat.w <= 0 || nat.h <= 0 || view.w <= 0 || view.h <= 0) return 1
  switch (mode) {
    case 'whole':
      return clampZ(Math.min(view.w / nat.w, view.h / nat.h))
    case 'width':
      return clampZ(view.w / nat.w)
    case 'height':
      return clampZ(view.h / nat.h)
    default:
      // actual / free 不由尺寸决定 —— free 的 z 是用户自己定的那个数,调用方不该问到这儿来。
      return 1
  }
}

/**
 * 打开一份图时停在哪一档。
 *
 * 整张按原图像素放得下 ⇒ `actual`(1:1)。用户 2026-09-24 拍的板:「保持原始像素」——
 * 一枚 16×16 的图标被自动撑满整块面板是失真的,它本来就该是那么小的一枚;想看大按 + 或
 * 切「完整显示」。放不下的大图才 `whole`,否则第一眼是一张图的左上角一块,读不出这是什么。
 */
export function initialMode(nat: Size, view: Size): FitMode {
  if (nat.w <= 0 || nat.h <= 0 || view.w <= 0 || view.h <= 0) return 'whole'
  return nat.w <= view.w && nat.h <= view.h ? 'actual' : 'whole'
}

/**
 * 现在是不是正停在某个适配档上。
 *
 * 适配那颗按钮画**当前**模式的图标(三态循环按钮的通例),于是得回答一个多出来的问题:
 * `actual`(点了 1:1)和 `free`(手动缩放过)不是三档里的任何一档,那时候画什么?答案是画
 * 「完整显示」——它正是点下去会得到的那一档,同时**不加高亮**。所以 `is-active` 在这颗上
 * 的含义是「画面尺寸此刻还跟着面板走」,一放大就灭,这正是用户需要知道的那一位。
 */
export function isFit(mode: FitMode): mode is 'whole' | 'width' | 'height' {
  return mode === 'whole' || mode === 'width' || mode === 'height'
}

/** 适配档那颗按钮的循环序。`actual` / `free` 进来都从「完整显示」重新起。 */
export function nextFit(mode: FitMode): FitMode {
  if (mode === 'whole') return 'width'
  if (mode === 'width') return 'height'
  return 'whole'
}

/** 底色那颗按钮的循环序。 */
export function nextBg(bg: PreviewBg): PreviewBg {
  if (bg === 'checker') return 'light'
  if (bg === 'light') return 'dark'
  return 'checker'
}

/**
 * ± 一下:跳到**严格**下一档。
 *
 * ⚠️ 严格是关键。当前 z 是适配档算出来的任意实数(比如 0.33333),用「最近的一档」会在
 *    0.33 上原地打转 —— 点了没反应。
 */
export function zoomStep(z: number, dir: 1 | -1): number {
  const cur = clampZ(z)
  if (dir > 0) {
    for (const s of ZOOM_STOPS) if (s > cur + 1e-6) return s
    return Z_MAX
  }
  for (let i = ZOOM_STOPS.length - 1; i >= 0; i--) {
    if (ZOOM_STOPS[i] < cur - 1e-6) return ZOOM_STOPS[i]
  }
  return Z_MIN
}

/** 还能不能再点一下 —— 到顶/到底的按钮要置灰,不然是一颗点了没反应的按钮。 */
export function canZoom(z: number, dir: 1 | -1): boolean {
  const cur = clampZ(z)
  return dir > 0 ? cur < Z_MAX - 1e-6 : cur > Z_MIN + 1e-6
}

/**
 * 读数。
 *
 * 小于 10% 时给一位小数:那一段的整数百分比会把 5% 和 9% 之间的六七档压成同一个数,
 * 而读数跳不动正是"点了没反应"的样子(宁可多一位,也别给一个会被误读的数)。
 */
export function fmtPercent(z: number): string {
  const pct = z * 100
  if (pct < 10) return `${Math.round(pct * 10) / 10}%`
  return `${Math.round(pct)}%`
}

/** `<img>` 上写的布局尺寸。取整是为了别让一张图落在半像素上糊一层。 */
export function displaySize(nat: Size, z: number): Size {
  return { w: Math.max(1, Math.round(nat.w * z)), h: Math.max(1, Math.round(nat.h * z)) }
}

/** 原图尺寸那行小字。量不到(无固有尺寸的 SVG)时不编一个数出来。 */
export function fmtNatural(nat: Size): string {
  return nat.w > 0 && nat.h > 0 ? `${nat.w}×${nat.h}` : ''
}
