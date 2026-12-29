// 拿几份写死的看板模型过一遍 layout → resvg → PNG,出图到 .selena-out/kindle/sample-*.png 给人看版面(含 P4 横版)。
// 跑法(仓库根):
//   npx esbuild plugins/public/kindle/tools/render-sample.ts --bundle --platform=node --format=cjs --target=node22 \
//     --loader:.wasm=binary --outfile=.selena-out/kindle/sample.cjs && node .selena-out/kindle/sample.cjs

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import wasm from '@resvg/resvg-wasm/index_bg.wasm'
import { findCjkFonts } from '../src/fonts'
import { dashSvg, weatherIcon } from '../src/layout'
import type { DashModel } from '../src/model'
import { SAMPLE_EMPTY, SAMPLE_FULL } from '../src/samples'
import { checkKindlePng } from '../src/png'
import { createRaster } from '../src/raster'
import { renderSet } from '../src/render-set'

const ICONS = ['sunny', 'partly_cloudy', 'cloudy', 'rain', 'snow', 'sleet', 'fog', 'thunder'] as const

/** 八个图标排一张:左列 70px(屏上实际尺寸),右列 140px 放大看细节。 */
function iconSheet(): string {
  const cells = ICONS.map((k, i) => {
    const y = 10 + i * 96
    return `<g transform="translate(20 ${y + 8})">${weatherIcon(k, 70)}</g><g transform="translate(${130 + (i % 2) * 230} ${10 + Math.floor(i / 2) * 190})">${weatherIcon(k, 140)}</g><text x="20" y="${y + 92}" font-size="14">${k}</text>`
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800"><rect width="600" height="800" fill="#fff"/>${cells.join('')}</svg>`
}

async function main(): Promise<void> {
  const pick = findCjkFonts()
  if (!pick) throw new Error('没找到中文字体')
  const raster = await createRaster(wasm, pick.files.map((f) => readFileSync(f)), pick.family)
  const out = join(process.cwd(), '.selena-out/kindle')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'sample-icons.png'), raster.png(iconSheet()))
  const cases: [string, DashModel][] = [['full', SAMPLE_FULL], ['empty', SAMPLE_EMPTY]]
  for (const [name, m] of cases) {
    const t0 = performance.now()
    const svg = dashSvg(m, raster.family, raster.measure)
    const t1 = performance.now()
    const png = raster.png(svg)
    const t2 = performance.now()
    const bad = checkKindlePng(png)
    writeFileSync(join(out, `sample-${name}.png`), png)
    writeFileSync(join(out, `sample-${name}.svg`), svg)
    console.log(`${name}: layout ${(t1 - t0).toFixed(1)}ms raster ${(t2 - t1).toFixed(1)}ms ${png.length}B ${bad ?? 'ok'}`)
    // P4:整套(竖 + 横版 + 两张转过的),横版原样给人看,转过的那张核对设备上的样子
    const t3 = performance.now()
    const set = renderSet(raster, m)
    const t4 = performance.now()
    writeFileSync(join(out, `sample-${name}-landscape.png`), set.landscape)
    writeFileSync(join(out, `sample-${name}-device-left.png`), set.device.landscape_left)
    console.log(`${name} set: ${(t4 - t3).toFixed(1)}ms  ${Object.entries(set.device).map(([k, v]) => `${k} ${v.length}B`).join(' ')}`)
  }
}

main().catch((e: unknown) => {
  console.error(e)
  process.exit(1)
})
