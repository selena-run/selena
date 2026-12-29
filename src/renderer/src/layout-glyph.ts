// 布局图标的几何 —— 按**四块面板此刻的开合**画分隔线(2026-11-04)。
//
// 标题栏原来是「三颗预设 + 四颗面板开关」七枚并排(约 300px),2026-11-04 合成一颗:
// 按钮上的图标就是此刻的布局,点开浮层里再选预设 / 单开某一块。于是图标不能再只认三条
// 预设 —— 「自定」状态(比如只开了终端)也得画得准,否则按钮显示的是一张假图。
//
// 规则(一块面板 ↔ 一根线):
//   · 工具条开 ⇒ 顶边横线;终端也开时这根线再往里收 1 格(上下两块"通宽面板"画得比中段窄,
//     这是 2026-10-22 那次给「全开」定的读法,这里推广成"顶和底同时在场就收")。
//   · 终端开   ⇒ 底边横线。
//   · 历史栏 / 右侧面板 ⇒ 竖线,只框住顶线和底线之间那一段(上下两块是通宽的,不被竖线切开)。
//     两块都开:左右各一根(5.5 / 10.5);只开右侧:居中一根(右侧面板默认就是半屏,
//     这是「开发」那张图的读法);只开历史栏:左边那一根。
//
// ⚠️ 三条预设各自代进去,必须**逐字**还原成改之前写死的那三张图(layout-glyph.test.ts 钉着)。
//    那三张是一像素一像素调过的,推广不许把它们改掉一格。插件皮的布局图标按 `data-glyph-variant`
//    逐个组合自己画(各皮的线宽不同),不走这里。

import type { PanelId } from '../../shared/panels'

export type PanelOpen = Record<PanelId, boolean>

/** `stroke` 1px 的 path,线心落在 .5 上。 */
export function layoutLinesVector(o: PanelOpen): string[] {
  const out: string[] = []
  const topY = o.terminal ? 4.5 : 5.5
  const bottomY = 11.5
  if (o.toolbar) out.push(`M1.5 ${topY}H14.5`)
  if (o.terminal) out.push(`M1.5 ${bottomY}H14.5`)
  const y0 = o.toolbar ? topY : 1.5
  const y1 = o.terminal ? bottomY : 14.5
  for (const x of verticalXs(o, { left: 5.5, mid: 8, right: 10.5 })) out.push(`M${x} ${y0}V${y1}`)
  return out
}

function verticalXs(o: PanelOpen, at: { left: number; mid: number; right: number }): number[] {
  if (o.history && o.right) return [at.left, at.right]
  if (o.right) return [at.mid]
  if (o.history) return [at.left]
  return []
}
