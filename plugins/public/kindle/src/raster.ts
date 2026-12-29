// SVG → Kindle 能吃的那张 PNG。光栅化用 resvg(Rust 写的,编成 wasm 打进插件产物 —— 插件进程是纯 Node,
// 没有画布,也进不了窗口)。
//
// wasm 的字节由调用方传进来,不在这里 import:插件入口用 `import wasm from '@resvg/resvg-wasm/index_bg.wasm'`
// (build-plugins 的 binary loader),单测从 node_modules 里直接读文件 —— vitest 不认 .wasm import。
//
// 实测(Linux 节点,Noto CJK 常规 + 粗两份 ttc 共 39MB):每次 new Resvg 连同字体约 1–2ms,整屏 render 约 2ms,
// 进程 RSS 稳定在 240MB 上下(wasm 内存只涨不缩,但不随次数涨)。所以量字宽就直接一段字建一次,不做缓存。

import { initWasm, Resvg } from '@resvg/resvg-wasm'
import { encodeGray8, KINDLE_H, KINDLE_W, rgbaToGray16 } from './png'

let ready: Promise<void> | null = null

/** initWasm 一个进程只能调一次,第二次会抛。 */
function ensureWasm(wasm: Uint8Array): Promise<void> {
  if (!ready) {
    ready = initWasm(wasm).catch((e: unknown) => {
      ready = null
      throw e
    })
  }
  return ready
}

/** 文本放进 SVG 前转义。 */
export function xmlEscape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c] ?? c)
}

export interface Raster {
  readonly family: string
  /** 整张 SVG(600×800)→ 合规的 8-bit 灰度 PNG。尺寸不对直接抛,不交出一张设备会拒的图。 */
  png(svg: string): Buffer
  /** 整张 SVG → 16 级灰度像素(每像素一字节)。渲出来不是 w×h 就抛。横版先拿像素、转完再编码。 */
  gray(svg: string, w: number, h: number): Uint8Array
  /** 一行字从起点到最右一笔的宽度(px)。截断加「…」时用;空白串是 0。 */
  measure(text: string, size: number, weight?: number): number
}

export async function createRaster(wasm: Uint8Array, fonts: Uint8Array[], family: string): Promise<Raster> {
  await ensureWasm(wasm)
  const opts = { font: { fontBuffers: fonts, loadSystemFonts: false, defaultFontFamily: family, sansSerifFamily: family } }
  const gray = (svg: string, w: number, h: number): Uint8Array => {
    const r = new Resvg(svg, { ...opts, background: '#ffffff' })
    try {
      const img = r.render()
      try {
        if (img.width !== w || img.height !== h) throw new Error(`SVG 渲出来是 ${img.width}×${img.height},要 ${w}×${h}`)
        return rgbaToGray16(img.pixels, img.width, img.height)
      } finally {
        img.free()
      }
    } finally {
      r.free()
    }
  }
  return {
    family,
    gray,
    png(svg) {
      return encodeGray8(gray(svg, KINDLE_W, KINDLE_H), KINDLE_W, KINDLE_H)
    },
    measure(text, size, weight = 400) {
      if (!text.trim()) return 0
      const h = Math.ceil(size * 2)
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(size * text.length * 1.2) + 10}" height="${h}"><text x="0" y="${size * 1.4}" font-family="${xmlEscape(family)}" font-size="${size}" font-weight="${weight}" xml:space="preserve">${xmlEscape(text)}</text></svg>`
      const r = new Resvg(svg, opts)
      try {
        const bb = r.innerBBox()
        if (!bb) return 0
        const w = bb.x + bb.width
        bb.free()
        return w
      } finally {
        r.free()
      }
    }
  }
}
