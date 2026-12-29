// 每个版式原型 × 几份样例模型,竖版 + 横版各出一张,写到 .selena-out/kindle-layouts/ 给人比稿。
// 另拼一张总览(各版式竖版并排、横版并排,缩到一半)。
// 跑法(仓库根):
//   npx esbuild plugins/public/kindle/tools/render-layouts.ts --bundle --platform=node --format=cjs --target=node22 \
//     --loader:.wasm=binary --loader:.ttf=binary --outfile=.selena-out/kindle-layouts/run.cjs && node .selena-out/kindle-layouts/run.cjs

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import wasm from '@resvg/resvg-wasm/index_bg.wasm'
import { findCjkFonts } from '../src/fonts'
import { LAYOUT_IDS, LAYOUT_LABEL } from '../src/layout-ids'
import type { DashModel } from '../src/model'
import { checkKindlePng, encodeGray8, KINDLE_H, KINDLE_W } from '../src/png'
import { createRaster } from '../src/raster'
import { renderSet } from '../src/render-set'
import { SAMPLE_BUSY, SAMPLE_EMPTY, SAMPLE_FULL, SAMPLE_LOCK } from '../src/samples'

// 锁屏页不分版式,单独各出一张(lock-*.png;没天气的是 lock-noweather-*.png)。
async function main(): Promise<void> {
  const pick = findCjkFonts()
  if (!pick) throw new Error('没找到中文字体')
  const raster = await createRaster(wasm, pick.files.map((f) => readFileSync(f)), pick.family)
  const out = join(process.cwd(), '.selena-out/kindle-layouts')
  mkdirSync(out, { recursive: true })
  for (const [name, m] of [['lock', SAMPLE_LOCK], ['lock-noweather', { ...SAMPLE_LOCK, weather: null }]] as const) {
    const set = renderSet(raster, m, 'classic')
    writeFileSync(join(out, `${name}-portrait.png`), set.device.portrait)
    writeFileSync(join(out, `${name}-landscape.png`), set.landscape)
  }
  const cases: [string, DashModel][] = [['full', SAMPLE_FULL], ['busy', SAMPLE_BUSY], ['empty', SAMPLE_EMPTY]]
  for (const [name, m] of cases) {
    const ports: string[] = []
    const lands: string[] = []
    for (const id of LAYOUT_IDS) {
      const t0 = performance.now()
      const set = renderSet(raster, m, id)
      const ms = (performance.now() - t0).toFixed(0)
      const bad = checkKindlePng(set.device.portrait) ?? checkKindlePng(set.device.landscape_left) ?? checkKindlePng(set.landscape, KINDLE_H, KINDLE_W)
      writeFileSync(join(out, `${id}-${name}-portrait.png`), set.device.portrait)
      writeFileSync(join(out, `${id}-${name}-landscape.png`), set.landscape)
      console.log(`${id} ${name}: ${ms}ms ${bad ?? 'ok'}`)
      ports.push(set.device.portrait.toString('base64'))
      lands.push(set.landscape.toString('base64'))
    }
    // 总览:竖版一排 4 张(每张 300×400),横版两排两张(每张 400×300),各带版式名
    const gap = 16
    const lab = 28
    const sheetW = 4 * 300 + 5 * gap
    const pRowH = lab + 400 + gap
    const lRowH = lab + 300 + gap
    const sheetH = gap + pRowH + 2 * lRowH
    const cells: string[] = []
    LAYOUT_IDS.forEach((id, i) => {
      const x = gap + i * (300 + gap)
      cells.push(`<text x="${x}" y="${gap + 20}" font-size="20" font-weight="700">${LAYOUT_LABEL[id]}</text>`)
      cells.push(`<rect x="${x - 1}" y="${gap + lab - 1}" width="302" height="402" fill="none" stroke="#888" stroke-width="1"/>`)
      cells.push(`<image x="${x}" y="${gap + lab}" width="300" height="400" href="data:image/png;base64,${ports[i]}"/>`)
      const lx = gap + (i % 2) * (400 + gap * 3)
      const ly = gap + pRowH + Math.floor(i / 2) * lRowH
      cells.push(`<text x="${lx}" y="${ly + 20}" font-size="20" font-weight="700">${LAYOUT_LABEL[id]} · 横放</text>`)
      cells.push(`<rect x="${lx - 1}" y="${ly + lab - 1}" width="402" height="302" fill="none" stroke="#888" stroke-width="1"/>`)
      cells.push(`<image x="${lx}" y="${ly + lab}" width="400" height="300" href="data:image/png;base64,${lands[i]}"/>`)
    })
    const sheet = `<svg xmlns="http://www.w3.org/2000/svg" width="${sheetW}" height="${sheetH}" font-family="${pick.family}"><rect width="${sheetW}" height="${sheetH}" fill="#fff"/>${cells.join('')}</svg>`
    writeFileSync(join(out, `sheet-${name}.png`), encodeGray8(raster.gray(sheet, sheetW, sheetH), sheetW, sheetH))
  }
}

main().catch((e: unknown) => {
  console.error(e)
  process.exit(1)
})
