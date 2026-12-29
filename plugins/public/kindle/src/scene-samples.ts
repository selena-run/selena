// 单测用的离线包和预报:scene.test.ts(像素)和 device-scripts.test.ts(设备脚本)共用。

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { findCjkFonts } from './fonts'
import { createRaster, type Raster } from './raster'
import type { SceneDay } from './scene'
import type { PackFiles, PackInput } from './render-wire'
import { buildPack } from './scene-pack'

export const SAMPLE_FORECAST: SceneDay[] = [
  { date: '2026-12-26', condition: '晴', high: -1, low: -9 },
  { date: '2026-12-27', condition: '小雨', high: 6, low: 1 },
  { date: '2026-12-28', condition: '小雪', high: 0, low: -7 }
]
export const SAMPLE_PACK: PackInput = {
  start: '2026-12-26',
  days: 2,
  forecast: SAMPLE_FORECAST,
  fetched: '天气预报 12月26日 11:30 取的',
  expired: '预报用完了，连上电脑再更新'
}

/** 系统中文字体(没有就只有内嵌的两款)+ 内嵌的两款可爱字。 */
export async function sceneRaster(): Promise<Raster> {
  const wasm = readFileSync(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'))
  const pick = findCjkFonts()
  const own = ['ZCOOLKuaiLe-subset.ttf', 'LXGWMarkerGothic-subset.ttf'].map((f) => join(__dirname, 'fonts', f))
  return createRaster(wasm, [...(pick?.files ?? []), ...own].map((f) => readFileSync(f)), pick?.family ?? 'ZCOOL KuaiLe')
}

export const samplePack = async (): Promise<PackFiles> => buildPack(await sceneRaster(), SAMPLE_PACK)
