// Inline SVG icon + brand components, extracted from App.tsx (ARCH-BACKLOG ① step 1).
// Pure presentational — the only dependency is <Svg> from ui-shared; no App state, no
// hooks. Named `glyphs` (not `icons`) to avoid colliding with the existing ./icons
// (Material icon-theme) module.
//
// ── 2026-10-31(A6)起这个文件只做 re-export ─────────────────────────────────────
// 原来 3435 行、87 个顶层声明全在这一个文件里;现在按类别搬进 ./glyphs/*.tsx,函数体逐字节没动,
// 外面 17 个文件的 `from './glyphs'` 一个都不用改(导出名清单拆前拆后逐个比过,79 个一个不差)。下面这段画法规约**留在这儿**,因为它管的是所有
// 子文件(子文件文件头都指回这里)。加新图标:画进对应类别的子文件,再到文件末尾登记 re-export。
//
// ⚠️ import 顺序那个坑(设计文档「待办来源」那条):ui-shared 在**模块顶层**读
//    `window.api.platform` 和 localStorage。子文件和原来一样直接 import ui-shared,所以求值顺序
//    没变 —— ui-shared 总在第一个用到 `Svg` 的子文件之前求值完。纯 helper 想要图标时仍然别从这里拿(会把
//    ui-shared 连带拉进来),参照 task-source-glyphs.tsx 另起文件。
//
// ⚠️ 静态扫描的探针原来只读这一个文件,已改成连 ./glyphs/*.tsx 一起读 ——
//    再加别的扫描器也要记得这一层,不然"一枚都没扫到"会被读成"一枚都不缺"。

// 全部画在 16 网格上、线宽 1(画法约定与"为什么必须是 16"见 ui-shared 的 `Svg` 注释)。
// 曾经是 lucide 的 24 网格线图标(缩到 15px 渲染),2026-07-31 照 VSCode 的图标语言重绘。
//
// 别的皮换图标走插件(皮肤插件化第 3/4 期,2026-12-21):每个 <svg> 带 `data-glyph="<名字>"`,
// 外观插件在自己的 src/glyphs/<名字>.svg 里画替身,构建时烤成 mask 规则。核心这边只有这一套画法;
// 像素/倒影两套的画法规约跟着画稿搬进了各自外观插件的 README。


import { createElement, type ComponentType, type ReactNode } from 'react'
import { GlyphToneContext, type GlyphTone } from './ui-shared'
import * as buttonsG from './glyphs/buttons'
import * as inlineG from './glyphs/inline'
import * as actionsG from './glyphs/actions'
import * as gitG from './glyphs/git'
import * as composerG from './glyphs/composer'
import * as documentG from './glyphs/document'
import * as image_viewG from './glyphs/image-view'

// ── 手账皮的马克笔底按语义分色(S2′,2026-12-09)────────────────────────────────
// 机制见 ui-shared 的 `GlyphToneContext`。这张表是**唯一**的颜色决策点:没列的一律桃色
// (视图 / 布局 / 设备 / 工具这一大类,CSS 默认值)。分组口径:
//   lav    文档 / 代码 / 编辑 / 结构 —— 「写下来的东西」
//   butter 提醒 / 能量 / 时间 / 钥匙 —— 「要注意的东西」
//   mint   完成 / 执行 / 新增 / 声音
//   cyan   同步 / 网络 / 分支 / 连接
//   rose   停止 / 关闭
// 只有认 `data-tone` 的外观插件(手账)用得到;核心样式里这层整个 display:none,包一层 Provider 不改任何像素。
const TONE: Record<string, GlyphTone> = {
  // lav
  IconCode: 'lav', IconCodeGlyph: 'lav', IconDocGlyph: 'lav', IconFileGlyph: 'lav', IconFolderGlyph: 'lav',
  IconMemoryGlyph: 'lav', IconPlan: 'lav', IconPencilGlyph: 'lav', IconEditModeGlyph: 'lav',
  IconDiffGlyph: 'lav', IconSaveGlyph: 'lav', IconChatGlyph: 'lav', IconListGlyph: 'lav',
  IconTreeGlyph: 'lav', IconLayersGlyph: 'lav', IconTasks: 'lav',
  // butter
  IconWarnGlyph: 'butter', IconBell: 'butter', IconZap: 'butter', IconSunGlyph: 'butter',
  IconFlame: 'butter', IconInfo: 'butter', IconKeyGlyph: 'butter', IconTokens: 'butter',
  IconClockGlyph: 'butter', IconStopwatchGlyph: 'butter', IconGift: 'butter',
  // mint
  IconCheckGlyph: 'mint', IconStampGlyph: 'mint', IconPlayGlyph: 'mint', IconPlus: 'mint',
  IconDumbbell: 'mint', IconMic: 'mint', IconRocketGlyph: 'mint',
  // cyan
  IconFetchGlyph: 'cyan', IconPullGlyph: 'cyan', IconPushGlyph: 'cyan', IconBranchGlyph: 'cyan',
  IconRefreshGlyph: 'cyan', IconHistoryGlyph: 'cyan', IconGlobeGlyph: 'cyan', IconPlug: 'cyan',
  // rose
  IconStopGlyph: 'rose', IconXGlyph: 'rose',
}

/** 按 TONE 给模块里登记过的组件包一层 Provider;没登记的原样返回(同一个函数对象)。 */
function toned<M extends object>(mod: M): M {
  const out = { ...mod } as Record<string, unknown>
  for (const [name, C] of Object.entries(mod)) {
    const tone = TONE[name]
    if (!tone || typeof C !== 'function') continue
    const Toned = (props: object): ReactNode =>
      createElement(GlyphToneContext.Provider, { value: tone }, createElement(C as ComponentType<object>, props))
    Toned.displayName = name
    out[name] = Toned
  }
  return out as M
}

export const {
  IconHand, IconCode, IconPlug, IconPlan, IconZap, IconTokens, IconDumbbell, IconInfo, IconMic,
  IconGear, IconBell, IconTasks, IconPanelRight, IconPanelLeft, IconMonitor, IconTablet, IconPhone,
  IconGift
} = toned(buttonsG)
export {
  SelenaMark, BrandVine, BrandCoin
} from './glyphs/brand'
export const {
  IconSunGlyph, IconMemoryGlyph, IconCodeGlyph, IconDocGlyph, IconGlobeGlyph, IconClockGlyph,
  IconStopwatchGlyph, IconStampGlyph, IconImageGlyph, IconLayersGlyph, IconKeyGlyph, IconWarnGlyph,
  IconRocketGlyph
} = toned(inlineG)
export const {
  IconSearchGlyph, IconZoomInGlyph, IconVideoGlyph, IconChatGlyph, IconPencilGlyph, IconEditModeGlyph,
  IconPlayGlyph, IconStopGlyph, IconArrowRightGlyph, IconCheckGlyph, IconXGlyph
} = toned(actionsG)
export const {
  IconFetchGlyph, IconPullGlyph, IconPushGlyph, IconBranchGlyph, IconKeyboardGlyph, IconDotsGlyph,
  IconRefreshGlyph, IconRefreshDoubleGlyph, IconCaretDownGlyph, IconArrowUpGlyph, IconArrowDownGlyph, IconListGlyph,
  IconTreeGlyph, IconHistoryGlyph
} = toned(gitG)
export const {
  IconPlus, IconGrow, IconShrink, IconFlame, IconMoto
} = toned(composerG)
export const {
  IconFileGlyph, IconFolderGlyph, IconCartridgeGlyph, IconEyeGlyph, IconPopoutGlyph, IconDiffGlyph,
  IconSaveGlyph
} = toned(documentG)
export const {
  IconFitWholeGlyph, IconFitWidthGlyph, IconFitHeightGlyph, IconMinus, IconBgCheckerGlyph,
  IconBgLightGlyph, IconBgDarkGlyph, IconContrastGlyph, IconStairsGlyph, IconSmoothGlyph
} = toned(image_viewG)
