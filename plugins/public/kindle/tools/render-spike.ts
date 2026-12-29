// 渲染试验(P0):在**这台机器**上用系统中文字体渲一张测试图,验三件事 ——
//   1. 找得到中文字体(fonts.ts 的候选单对不对),顺带列出字体目录里实际有什么;
//   2. resvg-wasm 经 esbuild 的 binary loader 打进单文件后跑得起来(和插件产物同一条路);
//   3. 出的图过得了 show.sh 的那几条校验,字号 / 字重 / 灰阶 / 线宽在墨水屏规格下看得清。
//
// 跑法(仓库根目录;产物别放进名叫 out/ 的目录,Mac 的验证镜像会排除它):
//   npx esbuild plugins/public/kindle/tools/render-spike.ts --bundle --platform=node --format=cjs \
//     --loader:.wasm=binary --outfile=.selena-out/kindle/spike.cjs && node .selena-out/kindle/spike.cjs
// 出图在 .selena-out/kindle/spike.png。

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import wasm from '@resvg/resvg-wasm/index_bg.wasm'
import { findCjkFonts } from '../src/fonts'
import { checkKindlePng, GRAY_STEP, KINDLE_H, KINDLE_W } from '../src/png'
import { createRaster, xmlEscape } from '../src/raster'

const OUT = '.selena-out/kindle'

/** 读目录,不在 / 读不了就当空的。 */
function ls(d: string): string[] {
  try {
    return readdirSync(d)
  } catch {
    return []
  }
}

function listFonts(): void {
  const pat = /PingFang|Hiragino|STHeiti|Heiti|Songti|Noto.*CJK|Source.*Han/i
  const mb = (p: string): string => (statSync(p).size / 1e6).toFixed(1) + 'MB'
  for (const d of ['/System/Library/Fonts', '/System/Library/Fonts/Supplemental', '/Library/Fonts', `${process.env.HOME}/Library/Fonts`, '/usr/share/fonts/opentype/noto']) {
    for (const n of ls(d).filter((x) => pat.test(x))) console.log(`  ${d}/${n}  ${mb(join(d, n))}`)
  }
  for (const root of ['/System/Library/AssetsV2', '/System/Library/Assets']) {
    for (const k of ls(root).filter((x) => x.includes('Font'))) {
      let n = 0
      for (const a of ls(join(root, k))) {
        const dir = join(root, k, a, 'AssetData')
        const files = ls(dir)
        n += files.length
        for (const f of files.filter((x) => pat.test(x))) console.log(`  ${join(dir, f)}  ${mb(join(dir, f))}`)
      }
      console.log(`  (${root}/${k}:共 ${n} 个字体文件)`)
    }
  }
}

function testSvg(family: string, truncate: (s: string, size: number, maxW: number, weight?: number) => string): string {
  const ff = xmlEscape(family)
  const parts: string[] = []
  const text = (x: number, y: number, size: number, weight: number, fill: string, s: string): void => {
    parts.push(`<text x="${x}" y="${y}" font-family="${ff}" font-size="${size}" font-weight="${weight}" fill="${fill}">${xmlEscape(s)}</text>`)
  }
  text(20, 56, 40, 700, '#000', '12月21日 周一 09:05')
  text(380, 56, 22, 400, '#444', '晴 -2°C 4/-8')
  parts.push(`<rect x="20" y="72" width="560" height="3" fill="#000"/>`)
  let y = 112
  for (const [size, weight] of [[20, 400], [22, 400], [22, 500], [24, 600], [28, 700]] as const) {
    text(20, y, size, weight, '#000', `${size}px/${weight} 今日待办 · Review 支付网关 PR #482 ✓`)
    y += size + 16
  }
  const long = '给 grafana 报警规则补 runbook 链接,顺便把限流阈值的说明写进 wiki'
  text(20, y, 22, 400, '#000', truncate(long, 22, 560))
  parts.push(`<rect x="579" y="${y - 22}" width="2" height="28" fill="#000"/>`)
  y += 40
  text(20, y, 22, 400, '#777', '已完成(#777,规格里最浅的字灰)')
  y += 40
  for (let i = 0; i < 16; i++) {
    const g = (i * GRAY_STEP).toString(16).padStart(2, '0')
    parts.push(`<rect x="${20 + i * 35}" y="${y}" width="33" height="40" fill="#${g}${g}${g}" stroke="#000" stroke-width="1"/>`)
  }
  y += 64
  for (const w of [2, 3, 4]) {
    parts.push(`<rect x="20" y="${y}" width="560" height="${w}" fill="#000"/>`)
    y += 16
  }
  // 几何图标(规格:不用 emoji / 图标字体)
  parts.push(`<circle cx="40" cy="${y + 24}" r="14" fill="none" stroke="#000" stroke-width="3"/>`)
  parts.push(`<path d="M30 ${y + 24} l7 7 l13 -15" fill="none" stroke="#000" stroke-width="3"/>`)
  text(66, y + 32, 22, 400, '#000', '画出来的对勾,不是字形')
  // 最底下 20px 留给 msg.sh:画一条细线标出边界,线下面不放东西
  parts.push(`<rect x="0" y="${KINDLE_H - 22}" width="${KINDLE_W}" height="2" fill="#bbb"/>`)
  text(20, KINDLE_H - 30, 20, 400, '#444', '更新于 09:05 · 底部 20px 留空')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${KINDLE_W}" height="${KINDLE_H}" viewBox="0 0 ${KINDLE_W} ${KINDLE_H}"><rect width="100%" height="100%" fill="#fff"/>${parts.join('')}</svg>`
}

async function main(): Promise<void> {
  console.log(`node ${process.versions.node} · ${process.platform}/${process.arch} · wasm ${(wasm.length / 1e6).toFixed(2)}MB`)
  console.log('字体目录里和中文有关的:')
  listFonts()
  const pick = findCjkFonts()
  if (!pick) {
    console.log('✗ fonts.ts 的候选单在这台机器上一个都没找到')
    process.exit(2)
  }
  console.log(`选中:${pick.family} ←`, pick.files.join('、'))
  let t = performance.now()
  const bufs = pick.files.map((f) => readFileSync(f))
  console.log(`读字体 ${(performance.now() - t).toFixed(0)}ms,共 ${(bufs.reduce((a, b) => a + b.length, 0) / 1e6).toFixed(1)}MB`)
  t = performance.now()
  const raster = await createRaster(wasm, bufs, pick.family)
  console.log(`initWasm ${(performance.now() - t).toFixed(0)}ms`)

  let measures = 0
  const truncate = (s: string, size: number, maxW: number, weight = 400): string => {
    measures++
    if (raster.measure(s, size, weight) <= maxW) return s
    let lo = 0
    let hi = s.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      measures++
      if (raster.measure(s.slice(0, mid) + '…', size, weight) <= maxW) lo = mid
      else hi = mid - 1
    }
    return s.slice(0, lo) + '…'
  }
  t = performance.now()
  const svg = testSvg(pick.family, truncate)
  const tSvg = performance.now() - t
  t = performance.now()
  const png = raster.png(svg)
  const tPng = performance.now() - t
  console.log(`拼 SVG(含 ${measures} 次量字宽)${tSvg.toFixed(0)}ms · 光栅化 + 编码 ${tPng.toFixed(0)}ms · PNG ${(png.length / 1024).toFixed(1)}KB`)
  const bad = checkKindlePng(png)
  console.log(bad ? `✗ show.sh 会拒:invalid ${bad}` : '✓ 过 show.sh 的校验(600×800 / 8bit / 灰度 / IEND)')
  // 再跑 20 次看稳态耗时和内存
  t = performance.now()
  for (let i = 0; i < 20; i++) raster.png(svg)
  console.log(`稳态每张 ${((performance.now() - t) / 20).toFixed(1)}ms · RSS ${(process.memoryUsage().rss / 1e6).toFixed(0)}MB`)
  mkdirSync(OUT, { recursive: true })
  writeFileSync(join(OUT, 'spike.png'), png)
  console.log(`→ ${OUT}/spike.png`)
}

main().catch((e: unknown) => {
  console.error(e)
  process.exit(1)
})
