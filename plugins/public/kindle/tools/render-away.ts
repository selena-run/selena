// 画离线包拼不出来时用的那三张死图(README §7.8),写到 device/dash/away/。改了 scene.ts 的 spare* 才要重跑,跑完要重新 deploy。
// 跑法(仓库根):
//   npx esbuild plugins/public/kindle/tools/render-away.ts --bundle --platform=node --format=cjs --target=node22 \
//     --loader:.wasm=binary --loader:.ttf=binary --outfile=.selena-out/kindle-away/run.cjs && node .selena-out/kindle-away/run.cjs

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import wasm from '@resvg/resvg-wasm/index_bg.wasm'
import { findCjkFonts } from '../src/fonts'
import lxgw from '../src/fonts/LXGWMarkerGothic-subset.ttf'
import { LANDSCAPE_H, LANDSCAPE_W } from '../src/layout'
import { checkKindlePng, encodeGray8, KINDLE_H, KINDLE_W, rotateToDevice } from '../src/png'
import { createRaster } from '../src/raster'
import { spareLandscape, sparePortrait } from '../src/scene'

async function main(): Promise<void> {
  const pick = findCjkFonts()
  if (!pick) throw new Error('没找到中文字体')
  const raster = await createRaster(wasm, [...pick.files.map((f) => readFileSync(f)), lxgw], pick.family)
  const land = raster.gray(spareLandscape(raster.family, raster.measure), LANDSCAPE_W, LANDSCAPE_H)
  const turned = (o: 'landscape_left' | 'landscape_right'): Buffer => encodeGray8(rotateToDevice(land, LANDSCAPE_W, LANDSCAPE_H, o), KINDLE_W, KINDLE_H)
  const out = join(process.cwd(), 'plugins/public/kindle/device/dash/away')
  mkdirSync(out, { recursive: true })
  const set = {
    portrait: raster.png(sparePortrait(raster.family, raster.measure)),
    landscape_left: turned('landscape_left'),
    landscape_right: turned('landscape_right')
  }
  for (const [k, v] of Object.entries(set)) {
    const bad = checkKindlePng(v)
    if (bad) throw new Error(`${k}:${bad}`)
    writeFileSync(join(out, `${k}.png`), v)
    console.log(`${k}.png ${v.length} 字节`)
  }
}

main().catch((e: unknown) => {
  console.error(e)
  process.exit(1)
})
