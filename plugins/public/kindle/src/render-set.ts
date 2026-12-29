// 一次刷新画出的整套图(P4):三个方向各一张上设备的 600×800、两个横向各一张「转到头了」的提示图,
// 外加一张不转的 800×600 横版给设置页预览。
//
// 三张一起推到 Kindle(device.ts 的 pushSet),设备上按键换方向时直接显示对应那张,不用等 Mac 重画 ——
// 按下去一两秒就转过来,而不是等下一个 5 分钟。横版只排一次,两个横向是同一份像素转出来的。

import { EDGE_STRIP_H, edgeHintSvg, LANDSCAPE_H, LANDSCAPE_W } from './layout'
import type { LayoutId } from './layout-ids'
import { LAYOUTS, LOCK_PAGE } from './layouts'
import type { DashModel } from './model'
import { encodeGray8, KINDLE_H, KINDLE_W, rotateToDevice } from './png'
import type { Raster } from './raster'
import type { RenderSet } from './render-wire'

export function renderSet(raster: Raster, model: DashModel, layout: LayoutId = 'classic'): RenderSet {
  // 锁屏页不分版式
  const l = model.locked ? LOCK_PAGE : (LAYOUTS[layout] ?? LAYOUTS.classic)
  const portrait = raster.png(l.portrait(model, raster.family, raster.measure))
  const land = raster.gray(l.landscape(model, raster.family, raster.measure), LANDSCAPE_W, LANDSCAPE_H)
  // 转到头的提示:同一张横版,最底下那几行换成提示条
  const edge = land.slice()
  edge.set(raster.gray(edgeHintSvg(raster.family, raster.measure), LANDSCAPE_W, EDGE_STRIP_H), (LANDSCAPE_H - EDGE_STRIP_H) * LANDSCAPE_W)
  const turned = (g: Uint8Array, o: 'landscape_left' | 'landscape_right'): Buffer => encodeGray8(rotateToDevice(g, LANDSCAPE_W, LANDSCAPE_H, o), KINDLE_W, KINDLE_H)
  return {
    device: {
      portrait,
      landscape_left: turned(land, 'landscape_left'),
      landscape_right: turned(land, 'landscape_right'),
      landscape_left_edge: turned(edge, 'landscape_left'),
      landscape_right_edge: turned(edge, 'landscape_right')
    },
    landscape: encodeGray8(land, LANDSCAPE_W, LANDSCAPE_H)
  }
}
