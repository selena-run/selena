import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { PNG } from 'pngjs'
import { describe, expect, it } from 'vitest'
import { findCjkFonts, type FontFs } from './fonts'
import { checkKindlePng, encodeGray8, KINDLE_H, KINDLE_W, rgbaToGray16 } from './png'
import { createRaster, xmlEscape } from './raster'

/** 一张已知内容的灰度图:左半黑、右半按行渐变,外加几处单点。 */
function sample(w = KINDLE_W, h = KINDLE_H): Uint8Array {
  const g = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = x < w / 2 ? 0 : ((y % 16) * 17) & 0xff
  g[0] = 255
  g[w * h - 1] = 119
  return g
}

describe('encodeGray8', () => {
  it('pngjs 解得回来:600×800、color type 0、位深 8,每个像素原样', () => {
    const g = sample()
    const png = encodeGray8(g, KINDLE_W, KINDLE_H)
    const d = PNG.sync.read(png)
    expect([d.width, d.height]).toEqual([KINDLE_W, KINDLE_H])
    expect(png[24]).toBe(8)
    expect(png[25]).toBe(0)
    for (let i = 0; i < g.length; i++) {
      if (d.data[i * 4] !== g[i]) throw new Error(`像素 ${i}:${d.data[i * 4]} ≠ ${g[i]}`)
    }
  })

  it('长度对不上就抛,不交出一张错位的图', () => {
    expect(() => encodeGray8(new Uint8Array(10), KINDLE_W, KINDLE_H)).toThrow(/对不上/)
  })
})

describe('checkKindlePng(同 show.sh 的几条)', () => {
  const good = encodeGray8(sample(), KINDLE_W, KINDLE_H)

  it('合规的图 = null', () => {
    expect(checkKindlePng(good)).toBeNull()
  })

  it('不是 PNG / 尺寸不对 / 彩色 / 截断,各报各的原因', () => {
    expect(checkKindlePng(Buffer.from('GIF89a' + 'x'.repeat(100)))).toBe('not-png')
    expect(checkKindlePng(encodeGray8(sample(800, 600), 800, 600))).toBe('size 800x600 (need 600x800)')
    const rgb = new PNG({ width: KINDLE_W, height: KINDLE_H })
    expect(checkKindlePng(PNG.sync.write(rgb, { colorType: 2 }))).toMatch(/^mode bitdepth=8 colortype=2/)
    expect(checkKindlePng(good.subarray(0, good.length - 1))).toBe('truncated (no IEND)')
    expect(checkKindlePng(good.subarray(0, 200))).toBe('truncated (no IEND)')
  })
})

describe('rgbaToGray16', () => {
  const px = (...rgba: number[]): number => rgbaToGray16(Uint8Array.from(rgba), 1, 1)[0]

  it('全透明 = 白底;黑 = 0;白 = 255', () => {
    expect(px(0, 0, 0, 0)).toBe(255)
    expect(px(0, 0, 0, 255)).toBe(0)
    expect(px(255, 255, 255, 255)).toBe(255)
  })

  it('就近量化到 17 的倍数:#777 留在 119,#808080 落到 136,半透明黑合到白底上', () => {
    expect(px(0x77, 0x77, 0x77, 255)).toBe(119)
    expect(px(128, 128, 128, 255)).toBe(136)
    expect(px(0, 0, 0, 128)).toBe(119) // 255 × (1 − 128/255) ≈ 127 → 119
  })

  it('按亮度加权,不是三通道平均:纯红比纯绿暗', () => {
    expect(px(255, 0, 0, 255)).toBe(68) // 76.2 → 68
    expect(px(0, 255, 0, 255)).toBe(153) // 149.7 → 153
  })

  it('任何输入出来都只有 16 个值', () => {
    const rgba = new Uint8Array(256 * 4)
    for (let i = 0; i < 256; i++) rgba.set([i, (i * 7) & 255, (i * 13) & 255, (i * 5) & 255], i * 4)
    const levels = new Set(rgbaToGray16(rgba, 256, 1))
    for (const v of levels) expect(v % 17).toBe(0)
  })
})

describe('findCjkFonts', () => {
  const fakeFs = (files: string[]): FontFs => ({
    exists: (p) => files.includes(p),
    readdir: (p) => {
      const pre = p.endsWith('/') ? p : p + '/'
      return [...new Set(files.filter((f) => f.startsWith(pre)).map((f) => f.slice(pre.length).split('/')[0]))]
    }
  })
  const PF = '/System/Library/AssetsV2/com_apple_MobileAsset_Font8/86ba2c91.asset/AssetData/PingFang.ttc'

  it('macOS 27 的实际布局:PingFang 在 AssetsV2 的可下载字体里,能找到', () => {
    expect(findCjkFonts('darwin', fakeFs([PF, '/System/Library/Fonts/Hiragino Sans GB.ttc']))).toEqual({ family: 'PingFang SC', files: [PF] })
  })

  it('AssetsV2 里只有别的字体 → 退到 Hiragino Sans GB', () => {
    const other = '/System/Library/AssetsV2/com_apple_MobileAsset_Font8/aa.asset/AssetData/STHEITI.ttf'
    expect(findCjkFonts('darwin', fakeFs([other, '/System/Library/Fonts/Hiragino Sans GB.ttc']))).toEqual({ family: 'Hiragino Sans GB', files: ['/System/Library/Fonts/Hiragino Sans GB.ttc'] })
  })

  it('一个家族的几个字重都收进来;一个都没有 = null', () => {
    const n = (w: string): string => `/usr/share/fonts/opentype/noto/NotoSansCJK-${w}.ttc`
    expect(findCjkFonts('linux', fakeFs([n('Bold'), n('Regular')]))?.files).toEqual([n('Regular'), n('Bold')])
    expect(findCjkFonts('darwin', fakeFs([]))).toBeNull()
    expect(findCjkFonts('win32', fakeFs([n('Regular')]))).toBeNull()
  })
})

describe('xmlEscape', () => {
  it('五个字符都转', () => {
    expect(xmlEscape(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;')
  })
})

// 真跑 resvg-wasm:要这台机器上有中文字体(Linux 节点有 Noto CJK,Mac 有 PingFang)。没有就跳过,不假装测过。
const pick = findCjkFonts()
describe.skipIf(!pick)(`createRaster(真 resvg-wasm + ${pick?.family ?? '无字体'})`, () => {
  const wasm = readFileSync(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'))
  const fonts = (pick?.files ?? []).map((f) => readFileSync(f))
  const svg = (body: string, w = KINDLE_W, h = KINDLE_H): string => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#fff"/>${body}</svg>`

  it('整张图过得了 show.sh,中文真的画出了墨(不是豆腐块也不是空白)', async () => {
    const r = await createRaster(wasm, fonts, pick?.family ?? '')
    const blank = PNG.sync.read(r.png(svg('')))
    const withText = PNG.sync.read(r.png(svg(`<text x="20" y="60" font-size="40">今日待办</text>`)))
    expect(checkKindlePng(r.png(svg('')))).toBeNull()
    const ink = (p: PNG): number => {
      let n = 0
      for (let i = 0; i < p.data.length; i += 4) if (p.data[i] < 128) n++
      return n
    }
    expect(ink(blank)).toBe(0)
    // 4 个 40px 的汉字,墨点数千量级;豆腐块(.notdef 方框)只有边框,远少于这个数
    expect(ink(withText)).toBeGreaterThan(1500)
  })

  it('measure:汉字大约 1em 宽;越长越宽;空白串是 0', async () => {
    const r = await createRaster(wasm, fonts, pick?.family ?? '')
    const one = r.measure('今日待办', 20)
    expect(one).toBeGreaterThan(70)
    expect(one).toBeLessThan(85)
    expect(r.measure('今日待办今日待办', 20)).toBeGreaterThan(one * 1.8)
    expect(r.measure('Review <PR> & "x"', 20)).toBeGreaterThan(0)
    expect(r.measure('   ', 20)).toBe(0)
  })

  it('SVG 不是 600×800 直接抛', async () => {
    const r = await createRaster(wasm, fonts, pick?.family ?? '')
    expect(() => r.png(svg('', 800, 600))).toThrow(/800×600/)
  })
})
